/**
 * @fileoverview Search EDGAR filings since 1993 — EFTS full-text for 2001-present,
 * archive-backed browse (submissions history + quarterly full-index) for pre-2001
 * date ranges, a bounded local document scan for pre-2001 entity-scoped free text,
 * and an auto-split merge for a range straddling the full-text floor.
 * @module mcp-server/tools/definitions/search-filings
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { type CompanySearch, companySearchFor } from '@/mcp-server/tools/company-in-text.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import {
  eightKItemSchema,
  eightKItemText,
} from '@/mcp-server/tools/definitions/get-material-events.tool.js';
import { readEntityToken, resolveSearchScope } from '@/mcp-server/tools/entity-token.js';
import { checkFilingDates, filingDateField } from '@/mcp-server/tools/filing-dates.js';
import {
  foldDoubleQuotes,
  parseFilingQuery,
  phraseNotice,
  queryRefusal,
  queryText,
  textMatcher,
} from '@/mcp-server/tools/filing-query.js';
import {
  type FormNotices,
  formNotices,
  normalizeFormFilter,
} from '@/mcp-server/tools/form-filter.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import {
  ARCHIVE_ERA_END,
  type ArchiveRows,
  collectFullIndexRows,
  collectSubmissionsRows,
  DOCUMENT_SCAN_CAP,
  EDGAR_ARCHIVE_START,
  FULL_INDEX_QUARTER_SCAN_CAP,
  type ScanSummary,
  scanFilingText,
} from '@/mcp-server/tools/search-archive.js';
import {
  EFTS_FULLTEXT_FLOOR,
  fetchEftsRows,
  fullTextFormGroups,
  SPLIT_SEARCH_NOTE,
  searchFormGroups,
  windowHits,
  windowHoldsEveryMatch,
  windowsCoverage,
} from '@/mcp-server/tools/search-full-text.js';
import { searchLocations } from '@/mcp-server/tools/search-locations.js';
import {
  buildFormDistribution,
  collapseEftsHits,
  formMatches,
  hitAccession,
  type SearchFilingsResult,
  type SearchRow,
  searchPage,
  sortRows,
} from '@/mcp-server/tools/search-rows.js';
import {
  EFTS_DEGRADED_ERROR,
  SEC_UPSTREAM_ERRORS,
} from '@/mcp-server/tools/sec-upstream-errors.js';
import { dataframeGuidance } from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { sameCik } from '@/services/edgar/same-cik.js';

/**
 * The deepest `from` EDGAR full-text search answers. It returns 100 documents from
 * `from` whatever `size` asks, within a 10,000-document result window, and refuses
 * any `from` past this with a `ResponseError` body, with or without query terms
 * (#214). `find_holders`' continuation recipe names the same bound.
 */
export const MAX_RELEVANCE_OFFSET = 9_900;

/**
 * The inclusive filing-date window a call searches, or `undefined` when no bound
 * was given (`""` counts as absent). EFTS honors a custom range only with both
 * ends — `startdt` or `enddt` alone returns the same hits as no dates — so a lone
 * bound is paired here, before routing: `filed_after` runs through today (UTC,
 * read per call), and `filed_before` starts where its route's coverage does —
 * the full-text floor from 2001 on, the archive start before it (#185). `filled`
 * marks a window the caller did not spell out, which the full-text path then
 * discloses in `effectiveQuery`.
 */
function dateWindow(
  filedAfter: string | undefined,
  filedBefore: string | undefined,
): { startDate: string; endDate: string; filled: boolean } | undefined {
  if (filedAfter && filedBefore) {
    return { startDate: filedAfter, endDate: filedBefore, filled: false };
  }
  if (filedAfter) {
    return { startDate: filedAfter, endDate: new Date().toISOString().slice(0, 10), filled: true };
  }
  if (filedBefore) {
    const startDate = filedBefore < EFTS_FULLTEXT_FLOOR ? EDGAR_ARCHIVE_START : EFTS_FULLTEXT_FLOOR;
    return { startDate, endDate: filedBefore, filled: true };
  }
  return;
}

/** Assembled-path guidance when the sources held more matches than were read. */
const MORE_MATCHES_BEYOND_ROWS = 'More matches exist beyond the rows fetched — narrow the range.';

/**
 * Shared tail for every row set this tool assembles in memory (the pre-2001 arms
 * and the straddling merge): sort, slice the inline window, recompute the form
 * distribution, register the full set to the canvas (source-tagged), and emit the
 * query echo / boundary notices.
 *
 * **`offset` model.** `offset` indexes the sorted row list assembled by this call
 * — every row the tool holds, across every source it read. The 2001+ full-text
 * path uses document offsets except when combining groups. In an assembled search by
 * date, an offset relative to either source's own window addresses nothing the
 * caller can see.
 *
 * `total` is the assembled filing count. When `totalIsExact` is false the sources
 * held more than was read (an archive cap, a scan cap, or a full-text window short
 * of its document total), so the dataframe is flagged truncated and the truncation
 * notice says to narrow even on the last page, since no offset reaches those rows.
 * `next_offset` names the next page while assembled rows lie past this one (#259).
 */
async function finishAssembledResult(
  ctx: Context,
  args: {
    matched: SearchRow[];
    totalIsExact: boolean;
    /** The full-text side's matching-document count, when a full-text side ran. */
    totalDocuments?: number | undefined;
    notices: FormNotices;
    sort: 'filing_date_desc' | 'filing_date_asc' | 'relevance';
    limit: number;
    offset: number;
    queryParams: Record<string, unknown>;
    effectiveQuery: string;
    coverageNote: string;
    floorNote?: string | undefined;
    zeroHitCriteria: string;
    scan?: ScanSummary | undefined;
  },
): Promise<SearchFilingsResult> {
  const sorted = sortRows(args.matched, args.sort);
  const total = sorted.length;
  const truncated = !args.totalIsExact;
  const pageEnd = args.offset + args.limit;
  const nextOffset = pageEnd < total ? pageEnd : undefined;
  const { results, dataset } = await searchPage(
    ctx,
    sorted,
    sorted.slice(args.offset, pageEnd),
    args.limit,
    truncated,
    args.queryParams,
  );
  const formDistribution = buildFormDistribution(sorted.map((row) => row.form));

  ctx.enrich.echo(args.effectiveQuery);
  if (total === 0) {
    args.notices.noMatch(`No filings matched ${args.zeroHitCriteria}. ${args.coverageNote}`);
  } else if (results.length === 0) {
    // When the sources held more than was read, the coverage note names the way to
    // the rest (a window searched on its own, a capped scan), as the truncation does.
    const notice = [
      `Offset (${args.offset}) exceeds the ${total} filings this search assembled — lower the offset.`,
    ];
    if (truncated) notice.push(args.coverageNote, MORE_MATCHES_BEYOND_ROWS);
    else if (args.floorNote) notice.push(args.floorNote);
    if (dataset) notice.push(dataframeGuidance(dataset));
    args.notices.notice(notice.join(' '));
  } else if (nextOffset !== undefined || truncated) {
    // `notice` is last-wins across notice/truncated, so every applicable clause —
    // coverage, the next page, the fetch boundary, the staged-dataframe pointer — is
    // composed into this one guidance string rather than emitted as competing notices (#104).
    const guidance = [args.coverageNote];
    if (nextOffset !== undefined) guidance.push(`Page on with offset ${nextOffset}.`);
    if (truncated) guidance.push(MORE_MATCHES_BEYOND_ROWS);
    if (dataset) guidance.push(dataframeGuidance(dataset));

    args.notices.truncated({
      shown: results.length,
      cap: args.limit,
      guidance: guidance.join(' '),
    });
  } else if (dataset) {
    args.notices.notice(`${args.coverageNote} ${dataframeGuidance(dataset)}`);
  } else if (args.floorNote) {
    args.notices.notice(args.floorNote);
  }

  return {
    total,
    total_is_exact: args.totalIsExact,
    total_documents: args.totalDocuments,
    next_offset: nextOffset,
    results,
    form_distribution: formDistribution,
    scan: args.scan,
    dataset,
  };
}

/**
 * The company search an unscoped text query stands for, or `undefined` when it names no listed
 * company. It reads the ticker index alone. The search has its answer without it, so an index
 * SEC fails to deliver leaves the notice out; the caller's cancel still ends the call.
 */
async function companyNamed(
  ctx: Context,
  input: {
    query?: string | undefined;
    filed_after?: string | undefined;
    filed_before?: string | undefined;
  },
  forms: string[] | undefined,
): Promise<CompanySearch | undefined> {
  const scope = new CallScope(ctx.signal, { singleAttempt: true, sideRead: true });
  try {
    return await companySearchFor(
      foldDoubleQuotes(input.query ?? ''),
      { forms, filed_after: input.filed_after, filed_before: input.filed_before },
      getEdgarApiService(),
      scope,
    );
  } catch (error) {
    ctx.signal.throwIfAborted();
    ctx.log.warning('Ticker index unavailable for the company notice', { error: String(error) });
    return;
  }
}

/** Whether the row is one of the filings the company search would list. */
const isFiledBy = (
  { cik, form }: SearchFilingsResult['results'][number],
  { company, call }: CompanySearch,
): boolean => sameCik(cik, company.cik) && (!call.forms || formMatches(form ?? '', call.forms));

/** `limit`: a page holds at most 100 filings, one EDGAR full-text window (#197). */
const resultsLimit = limitClamp({
  tool: 'secedgar_search_filings',
  field: 'limit',
  min: 1,
  cap: 100,
  bound: 1000,
  shape: (n) => n.default(20),
  description: 'Results per page.',
});

export const searchFilingsTool = tool('secedgar_search_filings', {
  description:
    'Search EDGAR filings since 1993 by company, text, form and date. Full text from 2001 supports phrases, boolean operators and wildcards. Before 2001, browse the archives by form or filer. Text there requires company or a ticker:AAPL or cik:320193 term in query and scans up to 50 filings locally, which can take several seconds. A range crossing 2001-01-01 merges both sources and labels each row. 8-K rows include decoded items. Inspect extra rows staged as df_<id> with secedgar_dataframe_describe and secedgar_dataframe_query.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  // Agent-facing context for the success path — the query as EDGAR executed it and
  // an optional notice for empty, truncated, or over-offset results. Populated via
  // ctx.enrich so it reaches both structuredContent and content[]; kept out of the
  // domain return.
  enrichment: {
    effectiveQuery: z
      .string()
      .describe(
        'Query as executed, including the scoped CIK, resolved name and any reading, place filter, forms on a browse, inferred dates, and archive coverage before 2001.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Why nothing matched, how to reach filings past this page, that offset passed the filings available, or how OR read words that look like unquoted phrases.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when filings lie past this page: next_offset reaches them, or only narrowing does.',
      ),
    shown: z.number().optional().describe('Results shown inline.'),
    cap: z.number().optional().describe('The limit applied.'),
  },

  errors: [
    {
      reason: 'company_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The company input does not resolve to a filer',
      recovery: 'Check the filer name with secedgar_company_search or set company to its CIK.',
      thrownBy: 'service',
    },
    {
      reason: 'unresolved_ticker',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A ticker: targeting token in the query does not resolve to a known company',
      recovery:
        'Verify the symbol with secedgar_company_search, or target by CIK with cik:<number> instead.',
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_company',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The company input or a ticker: term matches multiple filers',
      recovery:
        'Use ticker: or cik: with a ticker symbol or 10-digit CIK from the matches list for an exact match.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cik',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A cik: term is not a 1–10 digit number or a numeric company exceeds ten digits',
      recovery:
        'Pass a numeric CIK such as cik:320193 — find it with secedgar_company_search if unknown.',
      thrownBy: 'service',
    },
    {
      reason: 'unsupported_entity_scope',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A ticker: or cik: term is negated, repeated or combined with company',
      recovery:
        "Keep one ticker: or cik: token as its own term with no - or NOT before it. To leave a company out, drop the token and skip the result rows whose cik is that company's.",
      thrownBy: 'service',
    },
    {
      reason: 'entity_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'A CIK on a pre-2001 date range has no EDGAR submissions history',
      recovery:
        'Confirm the CIK with secedgar_company_search — an accession-number prefix names the filing agent, not the issuer.',
      thrownBy: 'service',
    },
    {
      reason: 'unsupported_query_syntax',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A range reaching 2001 needs more than one OR group, OR or NOT around a group of required terms, an exclusion or NEAR() pair joined by OR, * outside a required word, or NEAR() between anything but two words; or a range reaching before 2001 holds NEAR()',
      recovery:
        'Run the searches the error lists, one call each, and combine their rows. NEAR() needs a range starting at 2001-01-01 or later.',
    },
    {
      reason: 'missing_criteria',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No company, search terms, targeting token or form filter was provided',
      recovery:
        'Set company, provide search terms, or browse by form type (forms: ["S-1"]) or entity (ticker:AAPL / cik:320193 in the query) — optionally narrowed by date.',
    },
    {
      reason: 'invalid_location',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A place is unknown or location_type has no location list.',
      recovery:
        'Set location to a nonempty list of EDGAR codes, state or country names (e.g. ["CA", "China"]). Name US states individually.',
    },
    {
      reason: 'pre2001_location',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A location filter reaches before the full-text index starts on 2001-01-01.',
      recovery:
        'Search from 2001-01-01 onward or remove location and location_type to include earlier filings.',
    },
    {
      reason: 'pre2001_full_text_unscoped',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date range reaching before 2001-01-01 carries free-text terms with no entity scope — no pre-2001 full-text index exists, and nothing bounds a local scan',
      recovery:
        'Set company or add ticker: or cik: entity scope to the query, drop the text terms and browse by form type (forms: ["10-K"]) and date, or, for a range that reaches 2001, start the range at 2001-01-01.',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: `A search from 2001 onward with one forms group asks for an offset above ${MAX_RELEVANCE_OFFSET}, past the deepest page EDGAR full-text search serves`,
      recovery: `Use an offset of ${MAX_RELEVANCE_OFFSET} or less — a page there with limit 100 reaches EDGAR's 10,000-document cap — or narrow the search with a shorter filed_after/filed_before window, a forms filter, or more specific terms so fewer documents match.`,
      retryable: false,
    },
    ...SEC_UPSTREAM_ERRORS,
    EFTS_DEGRADED_ERROR,
  ],

  input: z
    .object({
      company: z
        .string()
        .trim()
        .min(1, 'Company cannot be blank')
        .optional()
        .describe(
          "Limit to one filer by ticker, name or CIK (1–10 digits). Works alone. Names include unlisted filers via EDGAR's entity index. Use this field or one ticker:/cik: term in query.",
        ),
      query: z
        .union([
          z.literal(''),
          z
            .string()
            .trim()
            .min(1, 'Query cannot be blank')
            .describe(
              'Terms are AND\'d. Supports exact phrases ("material weakness"), one OR group (OR joins only the word or quoted phrase on each side: a OR "b c"), exclusion (-preliminary, NOT preliminary), wildcard suffix (account*), NEAR(5) from 2001 on, and one ticker:AAPL or cik:320193 term, never led by - or NOT.',
            ),
        ])
        .optional()
        .describe(
          'Omit query or pass "" to browse by forms, company or a ticker:/cik: term. Dates alone do not suffice. Full text before 2001 needs company or a token. ticker: reads tickers as secedgar_company_search does.',
        ),
      forms: z
        .array(z.string())
        .optional()
        .describe(
          'Form types to filter to (e.g. ["10-K", "8-K"]); omit for all. "10-K" also matches 10-K/A. "SC 13D"/"SC 13G" became "SCHEDULE 13D"/"SCHEDULE 13G" on 2024-12-18; list both across that date. Forms 3, 4, 5 index by reporting person, with no trades; secedgar_get_insider_transactions parses Form 4.',
        ),
      location: z
        .array(z.string())
        .optional()
        .describe(
          'From 2001, match any party by SEC code, state or country name (["CA", "China"], case-insensitive). Georgia is GA, the country 2Q. Canada includes provinces. Name US states individually. Even with company, another party can match.',
        ),
      location_type: z
        .enum(['business', 'incorporated'])
        .optional()
        .describe('Use business address (default) or place of incorporation. Requires location.'),
      filed_after: filingDateField(
        'Only include filings filed on or after this date (YYYY-MM-DD). Use alone or with filed_before; alone, the search runs through today (UTC).',
      ),
      filed_before: filingDateField(
        'Only include filings filed on or before this date (YYYY-MM-DD). Use alone or with filed_after; alone, the search starts at 2001-01-01, or at 1993-01-01 (the archive start) for a date before 2001.',
      ),
      limit: resultsLimit.schema(true),
      offset: z
        .number()
        .int()
        .min(0)
        .max(9999)
        .default(0)
        .describe(
          `Pass next_offset to page on. It counts documents (a filing can recur; max ${MAX_RELEVANCE_OFFSET}) in all orders from 2001 on. With a base form beside another form's /A, or a range reaching before 2001, it counts filings assembled by this call.`,
        ),
      sort: z
        .enum(['filing_date_desc', 'filing_date_asc', 'relevance'])
        .default('filing_date_desc')
        .describe(
          '"filing_date_desc" (default, newest first), "filing_date_asc" (oldest first), or "relevance" (SEC\'s score). For a browse or pre-2001 rows, relevance means newest first. Mixed forms groups and cross-2001 ranges merge one full-text window per group.',
        ),
    })
    .superRefine(checkFilingDates),
  // This tool's former date spellings, and other spellings in use across tools (#115):
  // company_search names its filing count filing_limit (#212).
  inputAliases: {
    ticker: 'company',
    cik: 'company',
    ticker_or_cik: 'company',
    start_date: 'filed_after',
    date_from: 'filed_after',
    end_date: 'filed_before',
    date_to: 'filed_before',
    form_types: 'forms',
    form_type: 'forms',
    filing_limit: 'limit',
  },

  output: z.object({
    total: z
      .number()
      .describe(
        "Matching filings, one per accession; can exceed the rows returned. A search with terms counts the filings among the full-text documents fetched (100 per request): a lower bound unless total_is_exact. A forms- or entity-only browse from 2001 on gives EDGAR's own count; earlier ranges count rows read.",
      ),
    total_is_exact: z
      .boolean()
      .describe(
        "False when total is a lower bound: a term search's 100-document window missed matches or started past offset 0, EDGAR's 10,000 cap was hit, or a pre-2001 archive or text scan hit its cap.",
      ),
    total_documents: z
      .number()
      .optional()
      .describe(
        "EDGAR's count of matching full-text documents, capped at 10,000; a search counts a filing once per matching document, a browse one document per filing. Absent on pure pre-2001 archive paths.",
      ),
    next_offset: z
      .number()
      .optional()
      .describe(
        "The next page's offset, in offset's unit. Absent on the last page or when only narrowing reaches more.",
      ),
    results: z
      .array(
        z
          .object({
            accession_number: z.string().describe('Accession number for secedgar_get_filing.'),
            form: z
              .string()
              .optional()
              .describe('Form type (e.g. "10-K"). Absent when the index has none.'),
            filing_date: z.string().describe('Date the filing was submitted (YYYY-MM-DD).'),
            period_ending: z
              .string()
              .optional()
              .describe(
                'Period the filing reports on (YYYY-MM-DD). Absent for forms without one (proxy statements, ownership reports).',
              ),
            company_name: z
              .string()
              .describe('Filing entity, with ticker/CIK parentheticals stripped.'),
            cik: z.string().describe('Filing entity CIK, zero-padded to 10 digits.'),
            ticker: z
              .string()
              .optional()
              .describe(
                'Primary ticker; the first class for multi-class issuers (BRK-A / BRK-B). Absent for private filers, foreign filers without a US listing, and display names that omit it.',
              ),
            file_description: z
              .string()
              .optional()
              .describe(
                'SEC description of the first-ranked matching document (e.g., "EX-99.1"). Absent when SEC published none.',
              ),
            matched_documents: z
              .array(
                z
                  .object({
                    name: z
                      .string()
                      .describe(
                        'Document filename. Pass it as secedgar_get_filing document to read it, unless it is a PDF, which holds no readable text there.',
                      ),
                    type: z
                      .string()
                      .optional()
                      .describe(
                        'EDGAR document type (e.g., "EX-99.1"), telling body from exhibit. Absent when the index has none.',
                      ),
                  })
                  .describe('One document of this filing that matched the query.'),
              )
              .optional()
              .describe(
                'Documents of this filing that matched, in rank order; a comma-separated filename column in the dataframe.',
              ),
            items: z
              .array(eightKItemSchema)
              .optional()
              .describe(
                '8-K and 8-K/A rows: items decoded as in secedgar_get_material_events, [] when EDGAR records none; absent on full-index rows. Dataframe: item_codes ("4.02,9.01"), item_labels, item_regime.',
              ),
            other_parties: z
              .array(
                z
                  .object({
                    name: z.string().optional().describe('Name as listed, without ticker and CIK.'),
                    cik: z.string().optional().describe('Party CIK when reported.'),
                    ticker: z.string().optional().describe('First ticker when reported.'),
                  })
                  .describe('Another party. Missing details are unknown.'),
              )
              .optional()
              .describe(
                'EDGAR order does not establish roles. First five if staged, with full JSON arrays in other_party_names, other_party_ciks and other_party_tickers. Absent on archive and single-party rows.',
              ),
            other_party_count: z
              .number()
              .optional()
              .describe('All additional parties, including any beyond the preview.'),
            sic: z
              .string()
              .optional()
              .describe('First reported SIC industry code. Can belong to another party.'),
            location: z
              .string()
              .optional()
              .describe(
                'First business location when available. Can belong to another party and need not be the location matched.',
              ),
            source: z
              .enum(['efts', 'submissions', 'full-index'])
              .optional()
              .describe(
                '"efts" (2001+ full-text), "submissions" (pre-2001 entity history), or "full-index" (pre-2001 quarterly index). A range crossing 2001-01-01 mixes sources; total sums its archive rows and the filings of a 100-document full-text window per forms group.',
              ),
          })
          .describe(
            'One matching filing. period_ending, ticker, file_description, matched_documents, sic, and location are absent on pre-2001 archive rows (source submissions or full-index).',
          ),
      )
      .describe('Matching filings.'),
    form_distribution: z
      .record(z.string(), z.number())
      .optional()
      .describe(
        'Filings in hand by form: every row assembled (what a dataframe holds), not only the page shown. Sums to total when every match is in hand with a form.',
      ),
    scan: z
      .object({
        candidates: z.number().describe('Filings the form and date pre-filter selected.'),
        scanned: z.number().describe('Candidates fetched and matched, at most 50 per call.'),
        matched: z.number().describe('Scanned filings whose text satisfied the query.'),
        capped: z
          .boolean()
          .describe(
            'True when candidates exceeded the 50-document cap; unread filings may match, so narrow forms or dates.',
          ),
      })
      .optional()
      .describe(
        "Pre-2001 entity-scoped free-text path only; each candidate's whole accession .txt is read, so a match may sit in an exhibit.",
      ),
    dataset: datasetSchema
      .extend({
        truncated: z
          .boolean()
          .describe(
            'True when matches exist beyond the staged rows: the full-text window was exceeded, or an archive scan hit its cap.',
          ),
      })
      .optional()
      .describe(
        'Dataframe of every filing assembled when rows or parties exceed the inline preview. Absent if staging is unavailable or fails.',
      ),
  }),

  async handler(input, ctx): Promise<SearchFilingsResult> {
    // Every route below reads this one list, never `input.forms` (#194), and every
    // full-text request takes one of its groups, so a base form beside an /A form keeps
    // both (#286).
    const forms = normalizeFormFilter(input.forms);
    const formGroups = fullTextFormGroups(forms);
    // ...and this applied limit, never the requested one, so a call above the cap answers
    // exactly as the same call at the cap does, the relevance fetch size included (#197).
    const limit = resultsLimit.apply(input.limit, ctx);

    // One reading of the query serves both eras (#333): quotes made straight, the entity
    // token taken out and shape-checked (#61, #243), and the rest parsed. No request yet.
    const { text, token } = readEntityToken(
      foldDoubleQuotes(input.query ?? ''),
      ctx,
      input.company,
    );
    const target = token ?? input.company;
    const parsed = parseFilingQuery(text);

    // Browse mode (#79): EFTS accepts a forms-only or entity-scoped request with no
    // full-text term, but rejects one with neither ("Blank search not valid"). Guard the
    // shape with none of the three here, a query of bare operators or empty groups
    // included. A date range does not stand alone, and neither does a forms list of blanks.
    if (!parsed.root && !parsed.tooDeep && !target && !forms) {
      throw ctx.fail(
        'missing_criteria',
        'A company, full-text query or forms filter is required — a date range alone is not a valid search.',
      );
    }

    // Date-based routing at the EFTS full-text floor (2001-01-01). EFTS only
    // indexes filings from 2001, so a range reaching earlier is served from the
    // archives — entirely, or (when it also reaches 2001 onward) as the older half
    // of a two-source merge split at the floor (#77, #87). A lone bound is paired
    // first, so it routes exactly as the equivalent explicit pair would (#185).
    const dates = dateWindow(input.filed_after, input.filed_before);
    const archiveDates = dates && dates.startDate < EFTS_FULLTEXT_FLOOR ? dates : undefined;
    const readers = {
      archive: archiveDates !== undefined,
      fullText: !dates || dates.endDate >= EFTS_FULLTEXT_FLOOR,
    };
    const location = searchLocations(input.location, input.location_type, (message) =>
      ctx.fail('invalid_location', message),
    );
    if (location && readers.archive) {
      throw ctx.fail(
        'pre2001_location',
        'Location filtering starts on 2001-01-01. EDGAR archive indexes have no place filter.',
      );
    }
    const filter = location
      ? { location: location.locationCodes, location_type: location.locationType }
      : undefined;
    const locationNote =
      location && `${location.locationType} location [${location.locationCodes.join(', ')}]`;
    const split = formGroups.length > 1;
    const sort =
      input.sort === 'relevance' ? undefined : input.sort === 'filing_date_asc' ? 'asc' : 'desc';
    const order = sort ? input.sort : 'sort=relevance';
    // Only one full-text group has a single EDGAR document offset. A merged list
    // (two groups or two eras) pages the filings assembled from offset zero.
    if (!readers.archive && !split && input.offset > MAX_RELEVANCE_OFFSET) {
      throw ctx.fail(
        'offset_out_of_range',
        `Offset ${input.offset} is past the deepest ${order} page EDGAR full-text search serves, offset ${MAX_RELEVANCE_OFFSET}.`,
        { offset: input.offset, max_offset: MAX_RELEVANCE_OFFSET },
      );
    }

    // Syntax a side of the range cannot evaluate fails here, before any request, rather
    // than answering a different query with an exact count (#333).
    const entity = token && `${token.kind}:${token.value}`;
    const refusal = queryRefusal(parsed, readers, entity);
    if (refusal) {
      const { problem, parts, phrases, searches } = refusal;
      const hint = `${input.company ? 'Keep company set when changing query. ' : ''}${location ? 'Keep location and location_type set. ' : ''}${refusal.hint}`;
      throw ctx.fail(
        'unsupported_query_syntax',
        `${problem} ${hint}`,
        { recovery: { hint }, searches },
        // content[] prints each search as code, unescaped, to be sent back as written.
        { literals: [...parts, ...searches, ...(phrases ? [phrases] : [])] },
      );
    }
    const query = queryText(parsed);

    // Resolve the company or token to the CIK for the server-side ciks param (#61).
    const scope = new CallScope(ctx.signal);
    const { entityCik, reading } = target
      ? await resolveSearchScope(target, ctx, scope)
      : { entityCik: undefined, reading: undefined };
    // The scope as effectiveQuery names it on every path: the CIK, and how a ticker spelling
    // EDGAR does not list was read (#235).
    const entityNote = entityCik && `CIK ${entityCik}${reading ? `, ${reading}` : ''}`;

    // Every notice below goes through this, which opens it with a respelled form's reading (#335).
    const notices = formNotices(ctx, input.forms);
    // ...and with how OR read words that may be phrases left unquoted, whatever else it says (#376).
    const unquoted = phraseNotice(parsed, readers, entity);
    if (unquoted)
      notices.open(
        `${unquoted}${input.company ? ' Keep company set when changing query.' : ''}${location ? ' Keep location and location_type set.' : ''}`,
      );

    const hasFreeText = query !== '';
    if (archiveDates) {
      const { startDate, endDate } = archiveDates;
      const straddles = readers.fullText;
      const archiveEnd = straddles ? ARCHIVE_ERA_END : endDate;

      // Free text before 2001 is matched by reading documents, which only an entity
      // scope bounds. Unscoped, the pre-2001 half of the range cannot be served at
      // all — reject rather than answer half a range and call it the answer. Starting
      // at the floor is a way out only for a range that reaches it.
      if (hasFreeText && !entityCik) {
        const ways = straddles
          ? `Set company or add ticker:/cik: entity scope to match those filings by reading them, drop the text terms and browse by form type (forms: ["10-K"]) and date, or start the range at ${EFTS_FULLTEXT_FLOOR}.`
          : 'Set company or add ticker:/cik: entity scope to match those filings by reading them, or drop the text terms and browse by form type (forms: ["10-K"]) and date.';
        throw ctx.fail(
          'pre2001_full_text_unscoped',
          `Full-text search is unavailable before ${EFTS_FULLTEXT_FLOOR} (where the EFTS index starts), so the ${startDate}..${archiveEnd} part of this range has no index to search. ${ways}`,
          straddles
            ? undefined
            : {
                recovery: {
                  hint: 'Set company or add ticker: or cik: entity scope to the query, or drop the text terms and browse by form type (forms: ["10-K"]) and date.',
                },
              },
        );
      }

      let archive: ArchiveRows;
      let scan: ScanSummary | undefined;
      if (entityCik) {
        archive = await collectSubmissionsRows(ctx, scope, {
          entityCik,
          forms,
          startDate,
          endDate: archiveEnd,
        });
        if (hasFreeText) {
          const scanned = await scanFilingText(
            ctx,
            scope,
            sortRows(archive.rows, input.sort),
            textMatcher(parsed),
          );
          archive = { rows: scanned.rows, scanTruncated: archive.scanTruncated };
          scan = scanned.scan;
        }
      } else {
        // Unscoped + no free text → forms are guaranteed present by the missing_criteria guard.
        archive = await collectFullIndexRows(scope, {
          forms: forms ?? [],
          startDate,
          endDate: archiveEnd,
        });
      }

      const efts = straddles
        ? await fetchEftsRows(scope, {
            query,
            formGroups,
            entityCik,
            sort,
            startDate: EFTS_FULLTEXT_FLOOR,
            endDate,
          })
        : undefined;

      // `total` counts both eras' filings: the archive side's is exact within what it
      // scanned, and the full-text side's is exact only when its one window held every
      // matching document — EFTS counts documents, never filings (#124).
      const archiveIncomplete = archive.scanTruncated || (scan?.capped ?? false);
      const eftsWindowIncomplete = efts !== undefined && !efts.totalIsExact;

      const formsNote = forms ? `, forms ${forms.join(', ')}` : '';
      const scopeNote = entityNote || 'full-index browse';
      const archiveSource = entityCik
        ? 'the entity submissions history'
        : 'the quarterly EDGAR full-index';
      const scanNote = scan
        ? ` Read ${scan.scanned} of ${scan.candidates} candidate filings for the text terms${scan.capped ? ` (document cap ${DOCUMENT_SCAN_CAP})` : ''}; ${scan.matched} matched. Each read covers the whole accession .txt, so a match may sit in an attached exhibit rather than the body of the requested form.`
        : '';
      // A merged offset cannot reach documents outside the window(s), regardless of order.
      const windowNote =
        efts && eftsWindowIncomplete
          ? ` The ${EFTS_FULLTEXT_FLOOR}-onward side contributed the ${efts.rows.length} filings of ${efts.windows.length > 1 ? `the first 100-document window of each forms group, ${SPLIT_SEARCH_NOTE} (${windowsCoverage(efts.windows)})` : `one 100-document window of its ${efts.totalDocuments} matching documents`}. The remaining documents are outside the merged rows — search ${EFTS_FULLTEXT_FLOOR} to ${endDate} on its own${efts.windows.length > 1 ? ', one forms group per call,' : ''} to page through the rest.`
          : '';
      const floorNote =
        !entityCik && startDate < EDGAR_ARCHIVE_START
          ? `EDGAR full-index archives start on ${EDGAR_ARCHIVE_START}; dates before ${EDGAR_ARCHIVE_START} were not scanned.`
          : undefined;
      const floorClause = floorNote ? ` ${floorNote}` : '';
      // A capped full-index browse covers only the newest quarters of its range, which
      // the stated dates alone would hide.
      const { quarterCap } = archive;
      const quarterRead = quarterCap
        ? `; quarters read ${quarterCap.read} of ${quarterCap.range}`
        : '';
      const quarterNote = quarterCap
        ? ` The full-index browse read the newest ${FULL_INDEX_QUARTER_SCAN_CAP} of the ${quarterCap.count} quarters in range, ${quarterCap.read}; end the range at ${quarterCap.olderEnd} to read the older ones.`
        : '';

      return await finishAssembledResult(ctx, {
        matched: [...archive.rows, ...(efts?.rows ?? [])],
        totalIsExact: !archiveIncomplete && !eftsWindowIncomplete,
        totalDocuments: efts?.totalDocuments,
        notices,
        sort: input.sort,
        limit,
        offset: input.offset,
        queryParams: {
          query: hasFreeText ? query : undefined,
          entity_cik: entityCik,
          forms,
          filed_after: startDate,
          filed_before: endDate,
          source: straddles ? 'efts+archive' : entityCik ? 'submissions' : 'full-index',
        },
        effectiveQuery: straddles
          ? `${hasFreeText ? `${query} ` : ''}(split at ${EFTS_FULLTEXT_FLOOR}: ${scopeNote}${formsNote}, ${startDate} to ${endDate}${quarterRead})`
          : `${hasFreeText ? `${query} ` : ''}(pre-2001 archive: ${scopeNote}${formsNote}, ${startDate} to ${endDate}${quarterRead})`,
        coverageNote: straddles
          ? `Merged across the ${EFTS_FULLTEXT_FLOOR} boundary — filings from ${EFTS_FULLTEXT_FLOOR} on come from the full-text index, earlier ones from ${archiveSource}. Read each row's source; the EFTS-only fields (period_ending, ticker, file_description, matched_documents, sic, location) are null on archive rows.${windowNote}${floorClause}${quarterNote}${scanNote}`
          : `Served from ${archiveSource} — full-text search covers 2001-present only.${floorClause}${quarterNote}${scanNote}`,
        floorNote,
        zeroHitCriteria: [
          // The notice is authored Markdown, so the caller's text inside it is escaped.
          ...(hasFreeText ? [`"${escapeMarkdownInline(query)}"`] : []),
          ...(entityNote ? [escapeMarkdownInline(entityNote)] : []),
          ...(forms ? [`forms [${escapeMarkdownInline(forms.join(', '))}]`] : []),
          `dates ${startDate} to ${endDate}`,
        ].join(', '),
        scan,
      });
    }

    const fetchFrom = split ? 0 : input.offset;
    const fetchSize = split ? 100 : limit;

    const windows = await searchFormGroups(scope, formGroups, {
      query,
      ciks: entityCik ? [entityCik] : undefined,
      startDate: dates?.startDate,
      endDate: dates?.endDate,
      ...location,
      from: fetchFrom,
      size: fetchSize,
      sort,
    });

    // EFTS scopes by the server-side `ciks` param (set above when entity targeting
    // was used), so no client-side CIK post-filter is involved. A search with terms
    // answers one hit per matching document, so the window collapses to one row per
    // filing and `total` counts those filings — every match when the window held every
    // document, else a lower bound — beside EFTS's own document count (#124). A forms-
    // or entity-only browse matches each filing's primary document alone, so there
    // EFTS's count is the filing count, trusted while the window bears it out with one
    // document per accession. A split search's windows read as one: their matches are
    // disjoint, so their counts sum, and a filing both windows hold collapses to one row,
    // which leaves the browse count untrusted (#286).
    const hits = windowHits(windows, input.sort === 'relevance' && query !== '');
    const totalDocuments = windows.reduce((sum, w) => sum + w.response.hits.total.value, 0);
    const documentsExact = windows.every((w) => w.response.hits.total.relation === 'eq');
    const fetchedDocuments = hits.length;
    const windowComplete = windows.every((w) => windowHoldsEveryMatch(w.response, fetchFrom));
    const collapsed = collapseEftsHits(hits);
    const countsFilings = !query && collapsed.length === fetchedDocuments;
    // Filings of one date keep their rank order (the sort is stable). A split browse has no
    // score to interleave by, so its relevance order is newest first, as one browse's is.
    const rows =
      input.sort === 'relevance' && (query !== '' || !split)
        ? collapsed
        : sortRows(collapsed, input.sort);
    const total = countsFilings ? totalDocuments : rows.length;
    const totalIsExact = countsFilings ? documentsExact : windowComplete;

    // Only the first limit documents contribute inline rows (#124). The full
    // window still supplies their matched documents and the dataframe.
    const pageEnd = input.offset + limit;
    const pageRows = split
      ? rows.slice(input.offset, pageEnd)
      : rows.slice(0, new Set(hits.slice(0, limit).map(hitAccession)).size);
    const documentsPastPage = !documentsExact || pageEnd < totalDocuments;
    const canPage = split
      ? pageEnd < rows.length
      : documentsPastPage && pageEnd <= MAX_RELEVANCE_OFFSET;
    const nextOffset = canPage ? pageEnd : undefined;
    const unreachable = split
      ? !windowComplete
      : documentsPastPage && pageEnd > MAX_RELEVANCE_OFFSET;

    // The filings in hand — the rows the dataframe holds. EFTS's own form_filter
    // aggregation counts documents by root form (amendments folded in), so it
    // describes neither these rows nor `total` (#6, #124).
    const formDistribution = buildFormDistribution(rows.map((row) => row.form));

    const { results, dataset } = await searchPage(ctx, rows, pageRows, limit, !windowComplete, {
      query,
      forms,
      filed_after: dates?.startDate,
      filed_before: dates?.endDate,
      entity_cik: entityCik,
      ...filter,
      source: 'efts',
    });

    ctx.log.info('Filing search completed', {
      query: input.query,
      total,
      totalDocuments,
      resultCount: results.length,
      datasetName: dataset?.name,
    });

    const searched = entityNote
      ? `${query ? `${query} ` : ''}(entity scope: ${entityNote})`
      : query ||
        (forms ? `(browse: forms ${formGroups.flatMap((group) => group ?? []).join(', ')})` : '');
    // A window the caller spelled out is already in their arguments; a filled one is not.
    const effectiveQuery = dates?.filled
      ? `${searched} (filed ${dates.startDate} to ${dates.endDate})`
      : searched;
    ctx.enrich.echo(locationNote ? `${effectiveQuery} (${locationNote})` : effectiveQuery);

    const named = hasFreeText && !entityCik ? await companyNamed(ctx, input, forms) : undefined;
    if (named && !results.every((row) => isFiledBy(row, named))) {
      const { company, call } = named;
      notices.open(
        `${location ? 'This search was not scoped to one filer.' : "This search matched every filer's documents."} If its text means ${escapeMarkdownInline(company.name)} (${company.ticker}), get that company's own filings with ${markdown()
          .inlineCode(JSON.stringify({ ...call, ...filter }))
          .build()}.`,
      );
    }

    const narrowBy = entityCik ? 'dates' : 'dates or entity targeting';

    // EDGAR caps its count at 10,000 and calls it `gte` there: a floor, not the count.
    const documentCount = `${totalDocuments}${documentsExact ? '' : '+'}`;
    if (totalDocuments === 0) {
      // Genuine no-match — EFTS returned zero hits. Echo all active criteria; on the
      // browse path (no query text) lead with the form/entity criteria instead of an
      // empty quoted query. The notice is authored Markdown, so the query and forms are escaped.
      const criteria: string[] = [];
      if (query) criteria.push(`"${escapeMarkdownInline(query)}"`);
      if (entityNote) criteria.push(`entity ${escapeMarkdownInline(entityNote)}`);
      if (forms) criteria.push(`forms [${escapeMarkdownInline(forms.join(', '))}]`);
      if (locationNote) criteria.push(locationNote);
      if (dates) criteria.push(`dates ${dates.startDate} to ${dates.endDate}`);
      const criteriaText = criteria.length > 0 ? criteria.join(', ') : 'the given criteria';
      notices.noMatch(
        `No filings matched ${criteriaText}. Broaden the query, remove the form filter, or widen the date range.`,
      );
    } else if (results.length === 0 && !split) {
      notices.notice(
        countsFilings
          ? `Offset (${input.offset}) is past the ${total} matching filings — lower it.`
          : `Offset (${input.offset}) is past the ${totalDocuments} matching documents — under ${order} offset counts documents, not filings, so lower it.`,
      );
    } else if (results.length === 0) {
      const deeperPaging = `search one forms group per call for EDGAR-side pagination, or narrow the search with ${narrowBy}`;
      const unit = countsFilings ? 'filings' : 'documents';
      const fetchedWindow = `the fetched windows (the first of each forms group, ${SPLIT_SEARCH_NOTE}: ${windowsCoverage(windows)} matching ${unit})`;
      notices.notice(
        (windowComplete
          ? `Offset (${input.offset}) exceeds the ${rows.length} matching filings — lower the offset.`
          : `Offset (${input.offset}) exceeds the ${rows.length} filings in ${fetchedWindow}: ${deeperPaging}.`) +
          (dataset ? ` ${dataframeGuidance(dataset)}` : ''),
      );
    } else if (nextOffset !== undefined || unreachable) {
      // `notice` is last-wins across notice/truncated, so the next page, the window
      // boundary, and the dataframe pointer compose into one guidance string (#104).
      const guidance: string[] = [];
      const ofTotal = `${total}${totalIsExact ? '' : '+'} matching filings`;
      const ofDocuments = `${documentCount} matching documents`;
      if (split) {
        if (nextOffset !== undefined) guidance.push(`Page on with offset ${nextOffset}.`);
        if (unreachable) {
          const reach = `search one forms group per call to page deeper, or narrow with ${narrowBy}`;
          const of = countsFilings
            ? `${rows.length} of ${ofTotal}`
            : `${fetchedDocuments} of ${ofDocuments}`;
          const fetched = `${of}, from the first window of each forms group, ${SPLIT_SEARCH_NOTE}: ${windowsCoverage(windows)}`;
          guidance.push(
            countsFilings
              ? `The rows fetched are ${fetched} — ${reach} to reach the rest.`
              : `total counts the filings among ${fetched} — ${reach} to reach the rest.`,
          );
        }
      } else {
        const fetched = countsFilings
          ? `The rows fetched are the ${rows.length} filings from offset ${input.offset} of ${ofTotal}`
          : `total counts the filings among the ${fetchedDocuments} documents fetched from offset ${input.offset} of ${ofDocuments}`;
        const recur = countsFilings
          ? ''
          : `, which counts documents under ${order}, so a filing can recur on the next page`;
        guidance.push(
          nextOffset === undefined
            ? `${fetched} — EDGAR serves no ${order} page past offset ${MAX_RELEVANCE_OFFSET}, so narrow the search with a shorter filed_after/filed_before window, a forms filter, or more specific terms to reach the rest.`
            : windowComplete
              ? `Page on with offset ${nextOffset}${recur}.`
              : `${fetched} — page on with offset ${nextOffset}${recur}.`,
        );
      }
      if (dataset) guidance.push(dataframeGuidance(dataset));
      notices.truncated({ shown: results.length, cap: limit, guidance: guidance.join(' ') });
    } else if (dataset) {
      notices.notice(dataframeGuidance(dataset));
    }

    return {
      total,
      total_is_exact: totalIsExact,
      total_documents: totalDocuments,
      next_offset: nextOffset,
      results,
      form_distribution: formDistribution,
      dataset,
    };
  },

  format: (result) => {
    // Only the pure pre-2001 archive paths report no document count.
    const exactness = result.total_is_exact
      ? 'exact'
      : result.total_documents === undefined
        ? 'partial — scan cap reached, more may exist'
        : 'lower bound — more may exist beyond what was read';
    const documents =
      result.total_documents === undefined
        ? ''
        : ` — ${result.total_documents}${result.total_documents >= 10_000 ? '+' : ''} matching documents in the full-text index`;
    const lines = [`Found ${result.total} filings (${exactness})${documents}`];
    if (result.next_offset !== undefined) {
      lines.push(`Next offset: ${result.next_offset} — pass as offset to read the next page.`);
    }
    // Names, descriptions, filenames, and locations are SEC text, escaped to read back as written.
    for (const r of result.results) {
      const period = r.period_ending ? ` (period: ${r.period_ending})` : '';
      const desc = r.file_description ? ` — ${escapeMarkdownInline(r.file_description)}` : '';
      const matched = r.matched_documents?.length
        ? ` | matched documents: ${r.matched_documents
            .map((d) => {
              const name = escapeMarkdownInline(d.name);
              return d.type ? `${name} (${escapeMarkdownInline(d.type)})` : name;
            })
            .join(', ')}`
        : '';
      const sic = r.sic ? ` | SIC ${r.sic}` : '';
      const loc = r.location ? ` | ${escapeMarkdownInline(r.location)}` : '';
      const src = r.source ? ` | source: ${r.source}` : '';
      const ident = r.ticker ? `${r.ticker}, CIK ${r.cik}` : `CIK ${r.cik}`;
      lines.push(
        `- ${r.form ?? 'N/A'} ${r.filing_date}${period} — ${escapeMarkdownInline(r.company_name)} (${ident})${sic}${loc}${desc}${matched}${src} [${r.accession_number}]`,
      );
      if (r.other_parties) {
        lines.push(`  - Other parties (${r.other_parties.length} of ${r.other_party_count}):`);
        for (const party of r.other_parties) {
          const details = [party.name, party.ticker, party.cik && `CIK ${party.cik}`].filter(
            (v): v is string => !!v,
          );
          lines.push(`    - ${details.map((value) => escapeMarkdownInline(value)).join(' | ')}`);
        }
      }
      // An 8-K row's items, nested under it; an empty list is EDGAR recording none.
      if (r.items) {
        if (r.items.length === 0) lines.push('  - no items recorded');
        for (const item of r.items) lines.push(`  - ${eightKItemText(item)}`);
      }
    }
    if (result.form_distribution) {
      const dist = Object.entries(result.form_distribution)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
      lines.push(`\nForm distribution: ${dist}`);
    }
    if (result.scan) {
      const cappedNote = result.scan.capped
        ? `Capped — the remaining ${result.scan.candidates - result.scan.scanned} went unread; narrow the form or date filter to reach them.`
        : 'Not capped — every candidate was read.';
      lines.push(
        `\nPre-2001 text scan: read ${result.scan.scanned} of ${result.scan.candidates} candidate filings, ${result.scan.matched} matched. ${cappedNote} Each read covers the whole accession .txt, so a match may sit in an attached exhibit rather than the body of the requested form.`,
      );
    }
    if (result.dataset) {
      const truncatedNote = result.dataset.truncated
        ? ' (truncated — more matches exist beyond the materialized set)'
        : '';
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${truncatedNote} — query with secedgar_dataframe_query.`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_search_filings` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createSearchFilingsTool(options: LimitClampOptions) {
  return withLimitClamps(searchFilingsTool, [resultsLimit], options);
}
