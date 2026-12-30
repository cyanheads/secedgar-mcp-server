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
import {
  buildFormDistribution,
  collapseEftsHits,
  formMatches,
  type SearchFilingsResult,
  type SearchRow,
  sortRows,
  toCanvasRow,
  toInlineResult,
} from '@/mcp-server/tools/search-rows.js';
import {
  EFTS_DEGRADED_ERROR,
  SEC_UPSTREAM_ERRORS,
} from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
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
 * path instead offsets into the filings of a single 100-document EFTS window (or,
 * under sort=relevance, EDGAR's server-side pagination). The assembled-list model is
 * the only one a merge can honor: once archive rows interleave with EFTS rows by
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
  const results = sorted.slice(args.offset, pageEnd).map(toInlineResult);

  const formDistribution = buildFormDistribution(sorted.map((row) => row.form));

  let dataset:
    | { name: string; row_count: number; expires_at: string; truncated: boolean }
    | undefined;
  const bridge = getCanvasBridge();
  if (bridge && total > args.limit) {
    const registered = await bridge.registerDataframe(ctx, {
      rows: sorted.map(toCanvasRow),
      sourceTool: 'secedgar_search_filings',
      queryParams: args.queryParams,
      truncated,
    });
    if (registered) dataset = { ...toDatasetField(registered), truncated };
  }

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
        'The query as executed: "(entity scope: CIK …)" for company or a ticker:/cik: token, with any reading; "(browse: forms …)" for a forms browse; a pre-2001 range\'s archive route, dates, and quarters read if capped; "(filed <after> to <before>)" if given one bound.',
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
      reason: 'pre2001_full_text_unscoped',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date range reaching before 2001-01-01 carries free-text terms with no entity scope — no pre-2001 full-text index exists, and nothing bounds a local scan',
      recovery:
        'Set company or add ticker: or cik: entity scope to the query, drop the text terms and browse by form type (forms: ["10-K"]) and date, or, for a range that reaches 2001, start the range at 2001-01-01.',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: `A sort=relevance search with no date range reaching before 2001 and no base form beside another form's /A asks for an offset above ${MAX_RELEVANCE_OFFSET}, past the deepest page EDGAR full-text search serves`,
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
          `Where the page starts; pass next_offset to page on. It counts documents (a filing can recur; max ${MAX_RELEVANCE_OFFSET}) under sort=relevance on a 2001-onward search with no base form beside another form's /A, else this call's filings. The notice says when only narrowing reaches more.`,
        ),
      sort: z
        .enum(['filing_date_desc', 'filing_date_asc', 'relevance'])
        .default('filing_date_desc')
        .describe(
          '"filing_date_desc" (default, newest first), "filing_date_asc", or "relevance" (SEC\'s score). Date sorts reorder the top 100 hits and can miss newer filings. Narrow by company or ticker:/cik:. For a browse or pre-2001 rows, relevance means newest first.',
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
        "False when total is a lower bound: a term search's 100-document window missed matches (or a relevance page past offset 0), EDGAR's 10,000 cap was hit, or a pre-2001 archive or text scan hit its cap.",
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
            sic: z
              .string()
              .optional()
              .describe('SIC industry code. Absent for filers without one.'),
            location: z
              .string()
              .optional()
              .describe('Business location (state or country code). Absent when SEC has none.'),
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
        'Dataframe of every filing assembled (the full-text window, or the full pre-2001 match set). Absent when the rows fit inline, canvas is unavailable, or staging failed.',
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
    const split = formGroups.length > 1;
    // EFTS scores by relevance and exposes no sort param. Date sorts over-fetch one
    // 100-document window and reorder client-side; split forms groups also fetch each
    // from 0 because a document offset counts one ranked list (#286). Non-split
    // sort=relevance (including entity-scoped via server-side `ciks`) passes `from`
    // directly up to MAX_RELEVANCE_OFFSET (#308).
    const wideFetch = split || input.sort !== 'relevance';

    // The one path that sends `offset` to EDGAR as `from`, which it refuses past
    // MAX_RELEVANCE_OFFSET whatever the query — fail here before resolving any ticker
    // or sending any SEC request (#214, #308).
    if (
      (!dates || dates.startDate >= EFTS_FULLTEXT_FLOOR) &&
      !wideFetch &&
      input.offset > MAX_RELEVANCE_OFFSET
    ) {
      throw ctx.fail(
        'offset_out_of_range',
        `Offset ${input.offset} is past the deepest sort=relevance page EDGAR full-text search serves, offset ${MAX_RELEVANCE_OFFSET}.`,
        { offset: input.offset, max_offset: MAX_RELEVANCE_OFFSET },
      );
    }

    // Syntax a side of the range cannot evaluate fails here, before any request, rather
    // than answering a different query with an exact count (#333).
    const readers = {
      archive: dates !== undefined && dates.startDate < EFTS_FULLTEXT_FLOOR,
      fullText: !dates || dates.endDate >= EFTS_FULLTEXT_FLOOR,
    };
    const entity = token && `${token.kind}:${token.value}`;
    const refusal = queryRefusal(parsed, readers, entity);
    if (refusal) {
      const { problem, parts, phrases, searches } = refusal;
      const hint = input.company
        ? `Keep company set when changing query. ${refusal.hint}`
        : refusal.hint;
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
      notices.open(input.company ? `${unquoted} Keep company set when changing query.` : unquoted);

    const hasFreeText = query !== '';
    if (dates && dates.startDate < EFTS_FULLTEXT_FLOOR) {
      const { startDate, endDate } = dates;
      const straddles = endDate >= EFTS_FULLTEXT_FLOOR;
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
      // The archive side contributes every row it matched; the full-text side contributes the
      // filings of one document window. When that window is short of the document total,
      // the merged list runs out of full-text rows and drops straight into the archive era —
      // a gap in the middle of the date order that neither offset nor the dataframe reaches,
      // since both address the rows this call assembled.
      const windowNote =
        !efts || !eftsWindowIncomplete
          ? ''
          : efts.windows.length > 1
            ? ` The ${EFTS_FULLTEXT_FLOOR}-onward side contributed the ${efts.rows.length} filings of the first 100-document window of each forms group, ${SPLIT_SEARCH_NOTE} (${windowsCoverage(efts.windows)}), so the merged rows jump from the end of those windows straight to ${ARCHIVE_ERA_END} — search ${EFTS_FULLTEXT_FLOOR} to ${endDate} on its own, one forms group per call, to page through the rest.`
            : ` The ${EFTS_FULLTEXT_FLOOR}-onward side contributed the ${efts.rows.length} filings of one 100-document window of its ${efts.totalDocuments} matching documents, so the merged rows jump from the end of that window straight to ${ARCHIVE_ERA_END} — search ${EFTS_FULLTEXT_FLOOR} to ${endDate} on its own to page through the rest.`;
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
          ...(entityCik ? [`CIK ${entityCik}`] : []),
          ...(forms ? [`forms [${escapeMarkdownInline(forms.join(', '))}]`] : []),
          `dates ${startDate} to ${endDate}`,
        ].join(', '),
        scan,
      });
    }

    const fetchFrom = wideFetch ? 0 : input.offset;
    const fetchSize = wideFetch ? 100 : limit;

    const windows = await searchFormGroups(scope, formGroups, {
      query,
      ciks: entityCik ? [entityCik] : undefined,
      startDate: dates?.startDate,
      endDate: dates?.endDate,
      from: fetchFrom,
      size: fetchSize,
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

    // EDGAR pages sort=relevance by document, and the window runs past the page, so a
    // page lists the filings among its own `limit` documents — the window's first rows,
    // since collapsing keeps first-occurrence order. `limit` filings from the whole
    // window would reappear on the next page, `limit` documents on (#124).
    const pageRows = wideFetch
      ? rows.slice(input.offset, input.offset + limit)
      : rows.slice(0, collapseEftsHits(hits.slice(0, limit)).length);
    const results = pageRows.map(toInlineResult);

    // The next page in this path's `offset` unit, named only when that offset returns rows
    // (#259). Under sort=relevance it is a document offset EDGAR serves, short of a total it
    // calls exact — never offset plus the documents fetched, since EDGAR answers up to 100
    // from `from` whatever `size` asks; elsewhere a row of the one window this call sorted.
    // `unreachable` marks matches no offset reaches: past that one window, or past the
    // deepest relevance page EDGAR serves.
    const pageEnd = input.offset + limit;
    const documentsPastPage = !documentsExact || pageEnd < totalDocuments;
    const nextOffset = wideFetch
      ? pageEnd < rows.length
        ? pageEnd
        : undefined
      : documentsPastPage && pageEnd <= MAX_RELEVANCE_OFFSET
        ? pageEnd
        : undefined;
    const unreachable = wideFetch
      ? !windowComplete
      : documentsPastPage && pageEnd > MAX_RELEVANCE_OFFSET;

    // The filings in hand — the rows the dataframe holds. EFTS's own form_filter
    // aggregation counts documents by root form (amendments folded in), so it
    // describes neither these rows nor `total` (#6, #124).
    const formDistribution = buildFormDistribution(rows.map((row) => row.form));

    let dataset:
      | { name: string; row_count: number; expires_at: string; truncated: boolean }
      | undefined;
    const bridge = getCanvasBridge();
    // Materialize the filings already fetched — no additional EFTS calls. Skip when
    // the response fits inline or when there's no canvas.
    if (bridge && rows.length > limit) {
      // Truncated when matches exist beyond the window fetched — the dataframe then
      // holds a sample of the matching filings.
      const truncated = !windowComplete;
      const registered = await bridge.registerDataframe(ctx, {
        rows: rows.map(toCanvasRow),
        sourceTool: 'secedgar_search_filings',
        queryParams: {
          query,
          forms,
          filed_after: dates?.startDate,
          filed_before: dates?.endDate,
          entity_cik: entityCik,
          source: 'efts',
        },
        truncated,
      });
      if (registered) dataset = { ...toDatasetField(registered), truncated };
    }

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
    ctx.enrich.echo(effectiveQuery);

    const named = hasFreeText && !entityCik ? await companyNamed(ctx, input, forms) : undefined;
    if (named && !results.every((row) => isFiledBy(row, named))) {
      const { company, call } = named;
      notices.open(
        `This search matched every filer's documents. If its text means ${escapeMarkdownInline(company.name)} (${company.ticker}), get that company's own filings with ${markdown().inlineCode(JSON.stringify(call)).build()}.`,
      );
    }

    const narrowBy = (): string => {
      if (entityCik) return split ? 'dates' : 'forms or dates';
      return split ? 'dates or entity targeting' : 'forms, dates, or entity targeting';
    };

    // EDGAR caps its count at 10,000 and calls it `gte` there: a floor, not the count.
    const documentCount = `${totalDocuments}${documentsExact ? '' : '+'}`;
    if (totalDocuments === 0) {
      // Genuine no-match — EFTS returned zero hits. Echo all active criteria; on the
      // browse path (no query text) lead with the form/entity criteria instead of an
      // empty quoted query. The notice is authored Markdown, so the query and forms are escaped.
      const criteria: string[] = [];
      if (query) criteria.push(`"${escapeMarkdownInline(query)}"`);
      if (entityCik) criteria.push(`entity CIK ${entityCik}`);
      if (forms) criteria.push(`forms [${escapeMarkdownInline(forms.join(', '))}]`);
      if (dates) criteria.push(`dates ${dates.startDate} to ${dates.endDate}`);
      const criteriaText = criteria.length > 0 ? criteria.join(', ') : 'the given criteria';
      notices.noMatch(
        `No filings matched ${criteriaText}. Broaden the query, remove the form filter, or widen the date range.`,
      );
    } else if (results.length === 0 && !wideFetch) {
      // A relevance page past the last match: EDGAR's `from` counts documents, which on
      // a browse are filings.
      notices.notice(
        countsFilings
          ? `Offset (${input.offset}) is past the ${total} matching filings — lower it.`
          : `Offset (${input.offset}) is past the ${totalDocuments} matching documents — under sort=relevance offset counts documents, not filings, so lower it.`,
      );
    } else if (results.length === 0) {
      // The offset exceeded the client-side window (wideFetch fetches one 100-document
      // window for date sorts, or one per forms group for split searches). The
      // materialized dataframe holds the same window, so SQL paging reaches no further.
      // Non-split date sorts (with or without entity scope) can switch to sort=relevance
      // for EDGAR-side pagination (#308); a split search pages deeper one forms group per call.
      const deeperPaging = split
        ? `search one forms group per call for EDGAR-side pagination under sort=relevance, or narrow the search with ${narrowBy()}`
        : `switch to sort=relevance for EDGAR-side pagination up to 10,000 matching documents, or narrow the search with ${narrowBy()}`;
      const unit = countsFilings ? 'filings' : 'documents';
      const fetchedWindow = split
        ? `the fetched windows (the first of each forms group, ${SPLIT_SEARCH_NOTE}: ${windowsCoverage(windows)} matching ${unit})`
        : `the fetched window (the first ${fetchedDocuments} of ${documentCount} matching ${unit} — date sorts fetch a single window)`;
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
      if (wideFetch) {
        if (nextOffset !== undefined) guidance.push(`Page on with offset ${nextOffset}.`);
        if (unreachable) {
          const reach = split
            ? `search one forms group per call to page deeper under sort=relevance, or narrow with ${narrowBy()}`
            : `switch to sort=relevance to page deeper, or narrow with ${narrowBy()}`;
          const of = countsFilings
            ? `${rows.length} of ${ofTotal}`
            : `${fetchedDocuments} of ${ofDocuments}`;
          const fetched = split
            ? `${of}, from the first window of each forms group, ${SPLIT_SEARCH_NOTE}: ${windowsCoverage(windows)}`
            : `the first ${of}`;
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
          : ', which counts documents under sort=relevance, so a filing can recur on the next page';
        // A page from 0 whose window held every match has nothing to qualify about total.
        guidance.push(
          nextOffset === undefined
            ? `${fetched} — EDGAR serves no sort=relevance page past offset ${MAX_RELEVANCE_OFFSET}, so narrow the search with a shorter filed_after/filed_before window, a forms filter, or more specific terms to reach the rest.`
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
