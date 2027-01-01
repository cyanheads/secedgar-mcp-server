/**
 * @fileoverview Find a company or fund, with former names, filer category, business address, phone, EIN and optional filings. A fund name can identify a series. Its filings still cover the trust.
 * Entry point for most SEC EDGAR workflows.
 * @module mcp-server/tools/definitions/company-search
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches, type MatchTotal } from '@/mcp-server/tools/ambiguous-matches.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import { checkFilingDates, filingDateField } from '@/mcp-server/tools/filing-dates.js';
import { formNotices, normalizeFormFilter } from '@/mcp-server/tools/form-filter.js';
import { fundNameMatch } from '@/mcp-server/tools/fund-name-match.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { readFilerFeed } from '@/mcp-server/tools/resolve-filer.js';
import {
  entityIndexMatch,
  resolvedAsField,
  withIndexNamesakes,
  withListedNamesakes,
} from '@/mcp-server/tools/resolved-as.js';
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
import {
  LAST_EXACT_TIER,
  matchesByCik,
  NAME_WORD_CHAR,
  type NameTier,
  nameQuery,
  nameTier,
} from '@/services/edgar/company-names.js';
import { companyProfile } from '@/services/edgar/company-profile.js';
import {
  type EntityNameMatch,
  type EntityNameResolution,
  getEdgarApiService,
  type SubsidiaryParent,
  subsidiaryPhrase,
  suggestCompanies,
} from '@/services/edgar/edgar-api-service.js';
import { isForeignShareListing } from '@/services/edgar/former-listed-names.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import { SubmissionsArchiveWalk } from '@/services/edgar/submissions-archive.js';
import type { CikMatch, FilingsRecent } from '@/services/edgar/types.js';

interface FilingEntry {
  accession_number: string;
  description?: string | undefined;
  filing_date: string;
  form: string;
  primary_document: string;
  report_date?: string | undefined;
}

/** Most filings the inline list holds; a larger `filing_limit` is served at this (#168). */
const INLINE_FILING_CAP = 50;

/**
 * Point a caller at the filings the inline list withheld when neither a dataframe nor a
 * larger `filing_limit` can reach them: a `secedgar_search_filings` call over the same
 * entity, forms, and dates, ending at the oldest filing shown (inclusive, so that day's
 * shown filings repeat and none is skipped). That tool has no `company` key, so the call
 * carries `cik:` scope, and it carries a lower bound even when the caller gave none. One
 * call serves one window of up to 100 filings, so the notice says
 * how to page on (#168). The call is a code span: the notice is authored Markdown, and
 * a caller's form types ride into it as typed, so outside code a CommonMark client
 * would consume their backslashes and Markdown punctuation (#220).
 */
function searchFilingsRecipe(args: {
  cik: string;
  filedAfter: string;
  filedBefore: string;
  forms: string[] | undefined;
}): string {
  const call = {
    query: `cik:${args.cik}`,
    ...(args.forms ? { forms: args.forms } : {}),
    filed_after: args.filedAfter,
    filed_before: args.filedBefore,
    limit: 100,
  };
  const amendments = args.forms ? ', and its forms filter also matches amendments' : '';
  return `The inline list holds at most ${INLINE_FILING_CAP}. Call secedgar_search_filings with ${markdown().inlineCode(JSON.stringify(call)).build()} — it also returns the filings shown here from ${args.filedBefore}${amendments}. Each call returns up to ${call.limit} filings; for older ones, repeat it with filed_before moved to the oldest filing_date it returns.`;
}

/** Format SEC's MMDD fiscal year end string as MM-DD (e.g., "0926" → "09-26"). */
function formatFiscalYearEnd(raw: string): string {
  if (/^\d{4}$/.test(raw)) {
    return `${raw.slice(0, 2)}-${raw.slice(2)}`;
  }
  return raw;
}

/** Zip a submissions parallel-array block (recent window or archive page) into filing rows. */
function zipFilings(block: FilingsRecent): FilingEntry[] {
  const rows: FilingEntry[] = [];
  for (let i = 0; i < block.accessionNumber.length; i++) {
    rows.push({
      accession_number: block.accessionNumber[i] ?? '',
      form: block.form[i] ?? '',
      filing_date: block.filingDate[i] ?? '',
      report_date: block.reportDate[i] || undefined,
      primary_document: block.primaryDocument[i] ?? '',
      description: block.primaryDocDescription[i] || undefined,
    });
  }
  return rows;
}

/** The `ambiguous_company` message, worded as every company-resolving tool words it (#228). */
function ambiguityMessage(query: string, list: string, showing: string): string {
  return `'${query}' matches multiple companies: ${list}. Retry with one of these tickers or 10-digit CIKs.${showing}`;
}

/**
 * The entity-index hits at the best name tier any of them reaches, in SEC's order, or
 * `undefined` when none reaches one (#236). The index matches a name's words in any order,
 * so a hit can reach no tier at all (`Schwab Charles R.` for `Charles Schwab`).
 */
function bestTierHits(
  query: string,
  hits: readonly EntityNameMatch[],
): { tier: NameTier; hits: EntityNameMatch[] } | undefined {
  const forms = nameQuery(query);
  let best: { tier: NameTier; hits: EntityNameMatch[] } | undefined;
  for (const hit of hits) {
    const tier = nameTier(hit.name, forms);
    if (tier === undefined || (best !== undefined && tier > best.tier)) continue;
    if (best?.tier === tier) best.hits.push(hit);
    else best = { tier, hits: [hit] };
  }
  return best;
}

/**
 * SEC's count of an entity-index answer that holds more hits than the 10 it returned —
 * `relation: 'gte'` makes it a floor — or `undefined` for a complete page, whose ambiguity
 * counts its own best-tier hits (#230).
 */
function partialIndexTotal({ matches, total }: EntityNameResolution): MatchTotal | undefined {
  if (total === undefined) return;
  const lowerBound = total.relation === 'gte';
  return lowerBound || total.value > matches.length
    ? { count: total.value, lowerBound }
    : undefined;
}

/** What the subsidiaries-exhibit search returned, or why it did not run (#236). */
type ParentSearch =
  | { ran: true; parents: SubsidiaryParent[] }
  | { ran: false; reason: string | undefined; retryAfter: number | undefined };

/** Codes for SEC failing a request, or refusing it during a rate-limit block. */
const SEC_UNAVAILABLE_CODES = new Set<number>([
  JsonRpcErrorCode.ServiceUnavailable,
  JsonRpcErrorCode.Timeout,
  JsonRpcErrorCode.RateLimited,
]);

/**
 * Search 10-K subsidiaries exhibits for `query`, the miss path's last step (#236). The answer
 * is already `no_match`, and no request follows this one, so SEC failing it (no response, a
 * 5xx once retried, a search-backend failure, a 408 or 425) or refusing it during a
 * rate-limit block leaves that answer standing, saying the search did not run. The
 * caller's cancel and every other failure end the call.
 */
async function searchParents(
  api: ReturnType<typeof getEdgarApiService>,
  query: string,
  scope: CallScope,
): Promise<ParentSearch> {
  try {
    return { ran: true, parents: await api.findSubsidiaryParents(query, scope) };
  } catch (error) {
    const unavailable = error instanceof McpError && SEC_UNAVAILABLE_CODES.has(error.code);
    if (!unavailable || scope.signal.aborted) throw error;
    const reason = error.data?.reason;
    const retryAfter = error.data?.retryAfter;
    return {
      ran: false,
      reason: typeof reason === 'string' ? reason : undefined,
      retryAfter: typeof retryAfter === 'number' ? retryAfter : undefined,
    };
  }
}

/** The JSON arguments of the search call `no_match` names when no subsidiaries exhibit holds it. */
function mentionsSearchArgs(query: string): string {
  return JSON.stringify({ query: subsidiaryPhrase(query) });
}

/** The `no_match` sentence a subsidiaries-exhibit search adds, its leading space included. */
function parentSearchNote(query: string, search: ParentSearch): string {
  if (!search.ran) {
    const reason = search.reason === undefined ? '' : ` (${search.reason})`;
    const when =
      search.retryAfter === undefined ? 'in a minute' : `after ${search.retryAfter} seconds`;
    return ` The search for a 10-K subsidiaries exhibit (EX-21) naming it did not run${reason}; retry the call ${when} to run it.`;
  }
  const { parents } = search;
  if (parents.length === 0) {
    return ` No 10-K subsidiaries exhibit (EX-21) names it either; for filings that mention it, call secedgar_search_filings with ${mentionsSearchArgs(query)}.`;
  }
  const filers = parents
    .map((p) => {
      const id = `${p.ticker === undefined ? '' : `${p.ticker}, `}CIK ${p.cik}`;
      const filer = p.name === undefined ? id : `${p.name} (${id})`;
      return `${filer}, in its 10-K filed ${p.filingDate} (accession ${p.accessionNumber})`;
    })
    .join('; ');
  const whose = parents.length === 1 ? 'that filer' : 'one of these filers';
  return ` '${query}' appears in the subsidiaries exhibit (EX-21) of ${filers}, so it may be a subsidiary of ${whose}.`;
}

/** `filing_limit`: the inline list holds at most 50 filings (#168, #197). */
const filingLimitClamp = limitClamp({
  tool: 'secedgar_company_search',
  field: 'filing_limit',
  min: 1,
  cap: INLINE_FILING_CAP,
  bound: 1000,
  shape: (n) => n.default(10),
  description:
    'Maximum number of filings to return in the inline list; when more match, the notice names where the rest are.',
});

export const companySearchTool = tool('secedgar_company_search', {
  description:
    "Find companies and retrieve entity info with optional recent filings. Entry point for most EDGAR workflows — resolves tickers, names, or CIKs to entity details, with accession numbers to pass to secedgar_get_filing. A name SEC's ticker file misses is looked up in the file's former listings and EDGAR's entity index of every filer, then 10-K subsidiaries exhibits, whose filers the not-found error names as possible parents. When a date or form filter carries the scan past the recent submissions window, the full filtered filing history is also staged as df_<id> — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  // Agent-facing context — notice for empty filings (e.g. filtered form types with
  // no matches) populated via ctx.enrich so it reaches both structuredContent and
  // content[] automatically; no format() entry needed.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when no filings matched, the inline list withheld some (dataframe, filing_limit, or secedgar_search_filings), or the 10-page archive cap left older pages in range unread.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more filings matched than the inline list holds, or the 10-page archive cap left pages in range unread.',
      ),
    shown: z.number().optional().describe('Number of filings returned inline.'),
    cap: z.number().optional().describe('The inline limit applied: `filing_limit`, at most 50.'),
    resolvedAs: resolvedAsField,
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  errors: [
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: "No company matches the query in SEC's ticker file, the former names it records, or EDGAR's entity index of every filer",
      recovery:
        'SEC’s ticker may differ from the exchange symbol. Try the company’s full legal name or 10-digit CIK. A fund may be newer than the annual series file. Try its SEC ticker (e.g. "VOO").',
    },
    {
      reason: 'ambiguous_company',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The company input resolves to multiple entities and the target is ambiguous',
      recovery: 'Use a ticker symbol or 10-digit CIK from the matches list for an exact match.',
    },
    ...SEC_UPSTREAM_ERRORS,
    EFTS_DEGRADED_ERROR,
  ],

  input: z
    .object({
      query: z
        .string()
        .trim()
        .min(1, 'Query cannot be blank')
        .describe(
          'Company or fund ticker ("AAPL", "VOO"), name ("Apple", "Fidelity Contrafund"), or CIK ("320193"). Tickers resolve in feed spellings ("BRK.B", "UEC.N") and former tickers. Names match current and former names; the corporate suffix can be left off, but one you include must match.',
        ),
      include_filings: z
        .boolean()
        .default(true)
        .describe(
          'Include recent filings in the response. Set to false for entity-info-only lookups.',
        ),
      forms: z
        .array(z.string())
        .optional()
        .describe(
          'Filter filings to specific form types (e.g., ["10-K", "10-Q", "8-K"]), matched exactly (case-insensitive) — list an amendment such as "10-K/A" to include it. Without this, returns all form types.',
        ),
      filing_limit: filingLimitClamp.schema(true),
      filed_after: filingDateField(
        "Only include filings filed on or after this date (YYYY-MM-DD). A date filter routes the scan into the older submissions archive pages, so it reaches filings that predate the recent window — the last year or 1,000 filings, whichever holds more (e.g. a company's 2005 10-K).",
      ),
      filed_before: filingDateField(
        'Only include filings filed on or before this date (YYYY-MM-DD). Use alone or with filed_after; together they bound the archive-page scan.',
      ),
    })
    .superRefine((input, ctx) => {
      // An entity-only lookup ignores its dates and answers whatever they hold (#272).
      if (input.include_filings) checkFilingDates(input, ctx);
    }),
  // Other spellings of the form and filing-date parameters in use across tools (#115), and
  // the company-identifier keys other tools take — `query` is this tool's only company
  // input, so each maps one-to-one (#152).
  inputAliases: {
    company: 'query',
    ticker: 'query',
    cik: 'query',
    ticker_or_cik: 'query',
    name: 'query',
    search: 'query',
    form_types: 'forms',
    form_type: 'forms',
    start_date: 'filed_after',
    date_from: 'filed_after',
    end_date: 'filed_before',
    date_to: 'filed_before',
    include_recent_filings: 'include_filings',
  },

  output: z.object({
    cik: z.string().describe('Central Index Key, zero-padded to 10 digits.'),
    name: z.string().describe('SEC-conformed company name.'),
    former_names: z
      .array(
        z
          .object({
            name: z.string().describe('Former SEC name.'),
            from: z
              .string()
              .optional()
              .describe('First date SEC records for the name (YYYY-MM-DD).'),
            to: z.string().optional().describe('Last date SEC records for the name (YYYY-MM-DD).'),
          })
          .describe('One name and its SEC date range.'),
      )
      .optional()
      .describe(
        'SEC name history in source order. Intervals can overlap and do not establish legal change dates.',
      ),
    filer_category: z.string().optional().describe('SEC filing statuses, separated by commas.'),
    business_address: z.string().optional().describe('Business address on the submissions record.'),
    phone: z.string().optional().describe('Business phone as supplied to SEC.'),
    ein: z
      .string()
      .optional()
      .describe('Employer identification number (NN-NNNNNNN), excluding all-zero placeholders.'),
    tickers: z.array(z.string()).describe('Associated ticker symbols.'),
    exchanges: z.array(z.string()).describe('Exchanges where listed.'),
    sic: z.string().describe('SIC industry code.'),
    sic_description: z.string().describe('Human-readable SIC description.'),
    state_of_incorporation: z
      .string()
      .optional()
      .describe(
        'State of incorporation (US two-letter code, e.g. "DE"). Absent for many foreign filers and individuals.',
      ),
    fiscal_year_end: z
      .string()
      .optional()
      .describe(
        'Fiscal year end (MM-DD, e.g. "09-26"). Absent when SEC records none (e.g., private or pre-IPO entities).',
      ),
    series_id: z
      .string()
      .optional()
      .describe(
        'SEC fund series ID (e.g. "S000002839") for a fund ticker or series name. Filings cover the trust.',
      ),
    class_id: z
      .string()
      .optional()
      .describe('SEC fund class ID (e.g. "C000092055") when the ticker identifies a class.'),
    filings: z
      .array(
        z
          .object({
            accession_number: z
              .string()
              .describe(
                'Accession number, dash format (e.g., 0000320193-23-000106). Pass to secedgar_get_filing.',
              ),
            form: z.string().describe('Form type (e.g., 10-K).'),
            filing_date: z.string().describe('Date the filing was submitted (YYYY-MM-DD).'),
            report_date: z
              .string()
              .optional()
              .describe(
                'Period of report (YYYY-MM-DD). Absent for forms without one (proxy statements, ownership reports).',
              ),
            primary_document: z.string().describe('Primary document filename.'),
            description: z
              .string()
              .optional()
              .describe('SEC-provided filing description. Absent when SEC published none.'),
          })
          .describe('One filing record with form type, dates, and primary document.'),
      )
      .optional()
      .describe('Recent filings, filtered by forms if specified.'),
    total_filings: z
      .number()
      .optional()
      .describe(
        'Filings matching the filter across everything scanned; can exceed the inline list.',
      ),
    history_scanned_through: z
      .string()
      .optional()
      .describe(
        'Oldest filing date the scan examined (YYYY-MM-DD), reaching past the recent window only for a date filter or an under-filled forms filter. Absent when nothing was scanned.',
      ),
    older_filings_unexamined: z
      .boolean()
      .optional()
      .describe(
        'Present with history_scanned_through: true when older filings in the requested range went unexamined; false when none did.',
      ),
    dataset: datasetSchema
      .extend({
        truncated: z
          .boolean()
          .describe(
            'True when the archive scan hit its page cap, so older matching filings exist beyond the dataframe.',
          ),
      })
      .optional()
      .describe(
        'Dataframe of the full filtered history, staged only when the scan read archive pages and the history outgrows the inline list.',
      ),
  }),

  async handler(input, ctx) {
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);
    const ambiguous = (matches: readonly CikMatch[], total?: MatchTotal) => {
      const { list, showing, data } = ambiguousMatches(matches, { total });
      return ctx.fail('ambiguous_company', ambiguityMessage(input.query, list, showing), {
        query: input.query,
        ...data,
      });
    };

    const local = [await api.resolveCik(input.query, scope, { nameFallback: false })].flat();
    if (local.length > 1) throw ambiguous(local);
    let [match] = local;
    if (!match) {
      // Every ticker and name on file missed: the names the ticker file used to list companies
      // under (#352) beside EDGAR's entity index, then 10-K subsidiaries exhibits (#236). None
      // holds a non-US listing code (`7203.T`), and a query with no letter or digit names nothing,
      // so neither is looked up.
      const listingNote = nonUsListingNote(input.query);
      const index =
        listingNote || !NAME_WORD_CHAR.test(input.query)
          ? undefined
          : await api.resolveEntityByName(input.query, scope);
      const best = index && bestTierHits(input.query, index.matches);
      const [hit] = best?.hits ?? [];
      const exact = best && best.tier <= LAST_EXACT_TIER ? best.hits : [];
      if (index) {
        const formerlyListed = await api.resolveNameFallback(input.query, scope);
        // Against one company listed by the name, the index's one exact hit is seldom the company
        // meant (#353): for `Skillz` it is an unlisted namesake, for `Dow Chemical` a second
        // registrant. Where none was, or several were, that hit answers, as it does against the
        // registrant of a foreign company's receipts (`AIA Group Ltd/ADR`).
        const [listed, ...others] = formerlyListed;
        const [only] = exact;
        const oneOther =
          listed &&
          others.length === 0 &&
          listed.cik !== only?.cik &&
          !isForeignShareListing(listed);
        if (only && exact.length === 1 && !oneOther) {
          match = withListedNamesakes(entityIndexMatch(input.query, only), formerlyListed);
        } else if (others.length > 0) {
          throw ambiguous(
            matchesByCik<CikMatch>([...formerlyListed, ...exact]),
            partialIndexTotal(index),
          );
        } else if (listed) {
          match = withIndexNamesakes(listed, exact);
        } else if (exact.length > 1) {
          throw ambiguous(exact, partialIndexTotal(index));
        }
      }
      if (!match && index) {
        const named = await fundNameMatch(api, input.query, scope);
        if (best && best.hits.length > 1 && !named?.match && !named?.exact) {
          throw ambiguous(best.hits, partialIndexTotal(index));
        }
        if (named?.ambiguity)
          throw ctx.fail('ambiguous_company', named.ambiguity.message, named.ambiguity.data);
        match = named?.match;
      }
      if (!match) {
        // A lone hit at the prefix or substring tier is a near match, never a resolution (#41);
        // only a name the index has no tiered hit for reaches the exhibits.
        const parentSearch =
          index && !hit ? await searchParents(api, input.query, scope) : undefined;
        const parents = parentSearch?.ran ? parentSearch.parents : [];
        const trigram = suggestCompanies(input.query, await api.getAllEntries(scope));
        const suggestions = hit ? [hit, ...trigram.filter((s) => s.cik !== hit.cik)] : trigram;
        const suggestionNote =
          suggestions.length > 0
            ? ` Near matches: ${suggestions.map((s) => `${s.name ?? s.cik}${s.ticker ? ` (${s.ticker})` : ''}`).join(', ')}.`
            : '';
        // The hint points only at the fields this throw attaches (#153).
        const hint = [
          ...(parents.length > 0
            ? ['Check `data.parents` for the filers whose 10-K subsidiaries exhibit names it.']
            : []),
          ...(suggestions.length > 0 ? ['Check `data.suggestions` for near matches.'] : []),
          ctx.recoveryFor('no_match').recovery.hint,
        ].join(' ');
        throw ctx.fail(
          'no_match',
          `No company found for '${input.query}'.${parentSearch ? parentSearchNote(input.query, parentSearch) : ''}${suggestionNote}${listingNote ? ` ${listingNote}` : ''}`,
          {
            ...(parents.length > 0 && {
              parents: parents.map((p) => ({
                cik: p.cik,
                name: p.name,
                ticker: p.ticker,
                filing_date: p.filingDate,
                accession_number: p.accessionNumber,
              })),
            }),
            ...(suggestions.length > 0 && { suggestions }),
            recovery: { hint },
          },
          // content[] prints the search arguments as code, unescaped, to be sent back as written.
          { literals: [mentionsSearchArgs(input.query)] },
        );
      }
    }
    const submissions = await readFilerFeed(api, match, scope);
    if (!submissions) throw ctx.fail('no_match', `No company found for '${input.query}'.`);
    const notices = formNotices(ctx, input.include_filings ? input.forms : undefined);
    if (
      !match.seriesId &&
      input.query.toUpperCase() !== match.ticker &&
      (submissions.entityType === 'investment' ||
        submissions.entityType === 'investment-company' ||
        submissions.sic === '6722' ||
        submissions.filings.recent.form.includes('NPORT-P'))
    ) {
      const named = await fundNameMatch(api, input.query, scope, match);
      if (named?.notice) notices.open(named.notice);
      if (named?.match) match = named.match;
    }
    if (match.reading) ctx.enrich({ resolvedAs: match.reading });

    ctx.log.info('Company resolved', {
      query: input.query,
      cik: match.cik,
      name: submissions.name,
    });

    let filings: FilingEntry[] | undefined;
    let totalFilings: number | undefined;
    let historyScannedThrough: string | undefined;
    let olderFilingsUnexamined: boolean | undefined;
    let dataset:
      | { name: string; row_count: number; expires_at: string; truncated: boolean }
      | undefined;
    // Oldest filing date among every match — the lower edge of what `total_filings` counted.
    let oldestMatched: string | undefined;
    let archiveCapHit = false;
    let archivePagesRead = 0;

    // Every read of the limit takes the applied value, so a call above the cap answers
    // exactly as the same call at the cap does (#168).
    const filingLimit = filingLimitClamp.apply(input.filing_limit, ctx);
    const filedAfter = input.filed_after || undefined;
    const filedBefore = input.filed_before || undefined;
    const hasDateFilter = Boolean(filedAfter || filedBefore);
    // Blank elements are no filter: they must not trigger the under-fill archive walk (#194).
    const formTypes = normalizeFormFilter(input.forms);

    if (input.include_filings) {
      const matches = (f: FilingEntry) =>
        (!formTypes || formTypes.includes(f.form.toUpperCase())) &&
        (!filedAfter || f.filing_date >= filedAfter) &&
        (!filedBefore || f.filing_date <= filedBefore);

      const recentRows = zipFilings(submissions.filings.recent);
      const recentMatched = recentRows.filter(matches);

      // Walk the older archive pages when the caller targets a date range (which may
      // predate the recent window) or when a form filter under-fills that window (#78).
      const underFill = Boolean(formTypes) && recentMatched.length < filingLimit;
      const bridge = getCanvasBridge();

      const archiveMatched: FilingEntry[] = [];
      const walk = new SubmissionsArchiveWalk(
        api,
        submissions,
        { filedAfter, filedBefore, order: 'newest-first' },
        scope,
      );

      if (hasDateFilter || underFill) {
        for await (const { block } of walk) {
          archiveMatched.push(...zipFilings(block).filter(matches));

          // Under-fill fallback with no canvas: stop once the inline limit is filled —
          // there is no dataframe to complete, so deeper pages aren't worth fetching.
          // (With a canvas, the loop scans on to register the full filtered history.)
          if (
            !hasDateFilter &&
            !bridge &&
            recentMatched.length + archiveMatched.length >= filingLimit
          ) {
            break;
          }
        }
      }
      const scannedBeyondRecent = walk.pagesRead > 0;
      archivePagesRead = walk.pagesRead;
      archiveCapHit = walk.hitScanCap;
      // Oldest date reached — the deepest archive page read, else the recent window's tail.
      historyScannedThrough = walk.scannedThrough ?? recentRows.at(-1)?.filing_date;
      // Window-aware: true only when selected pages overlapping the range went unread (#300).
      olderFilingsUnexamined =
        historyScannedThrough === undefined ? undefined : walk.olderPagesUnread;
      const archiveTruncated = walk.truncated;

      const fullMatched = [...recentMatched, ...archiveMatched].sort((a, b) =>
        b.filing_date.localeCompare(a.filing_date),
      );

      totalFilings = fullMatched.length;
      filings = fullMatched.slice(0, filingLimit);
      oldestMatched = fullMatched.at(-1)?.filing_date;

      // Register the full filtered history to the canvas when the scan reached beyond
      // the recent window and there is more than fits inline — a multi-decade history is
      // SQL shape (filings by form by year). Mirror the ownership tools' preview +
      // full-set pattern; the inline `filings` list stays capped at the applied limit.
      if (bridge && scannedBeyondRecent && fullMatched.length > filingLimit) {
        const registered = await bridge.registerDataframe(ctx, {
          rows: fullMatched.map((f) => ({
            accession_number: f.accession_number,
            form: f.form,
            filing_date: f.filing_date,
            report_date: f.report_date ?? null,
            primary_document: f.primary_document,
            description: f.description ?? null,
          })),
          sourceTool: 'secedgar_company_search',
          queryParams: {
            cik: match.cik,
            forms: formTypes,
            filed_after: filedAfter,
            filed_before: filedBefore,
          },
          truncated: archiveTruncated,
        });
        if (registered) dataset = { ...toDatasetField(registered), truncated: archiveTruncated };
      }
    }

    // When the 10-page archive cap ends the walk with window-overlapping pages unread,
    // disclose truncation and how to continue at every match count (#300).
    const depthNote =
      archiveCapHit && historyScannedThrough
        ? ` The archive scan stopped after ${archivePagesRead} pages, at filings from ${historyScannedThrough}; ${
            hasDateFilter
              ? `narrow the window with filed_before=${historyScannedThrough} to reach older ones.`
              : `pass filed_before=${historyScannedThrough}, or a filed_after / filed_before window, to reach older filings.`
          }`
        : '';

    if (input.include_filings && formTypes && totalFilings === 0) {
      // The notice is authored Markdown, so the caller's form types are escaped.
      const escapedForms = escapeMarkdownInline(formTypes.join(', '));
      if (archiveCapHit) ctx.enrich({ truncated: true });
      notices.noMatch(
        depthNote
          ? `No filings matched form types [${escapedForms}] as far back as the scan reached.${depthNote} Try different form types or remove the filter.`
          : `No filings matched form types [${escapedForms}] for this entity. Try different form types or remove the filter.`,
      );
    } else if (
      filings !== undefined &&
      totalFilings !== undefined &&
      totalFilings > filings.length
    ) {
      // The pointer only rides along when a dataframe was actually registered — it is
      // not, for a history that never left the recent window (#104). Without one, a
      // larger filing_limit reaches the rest only while they fit inline (#168).
      let route: string;
      if (dataset) {
        route = dataframeGuidance(dataset);
      } else if (totalFilings <= INLINE_FILING_CAP) {
        route = 'Raise filing_limit to see more inline.';
      } else {
        // Reaching here means filings exist, so the scan reached some date. A manifest
        // page can start a day after its own rows, so take the older of the two edges.
        const scannedFrom = [historyScannedThrough, oldestMatched]
          .filter((d): d is string => d !== undefined)
          .sort()[0] as string;
        route = searchFilingsRecipe({
          cik: match.cik,
          filedAfter: filedAfter ?? scannedFrom,
          filedBefore: (filings.at(-1) as FilingEntry).filing_date,
          forms: formTypes,
        });
      }
      notices.truncated({
        shown: filings.length,
        cap: filingLimit,
        guidance: `Showing ${filings.length} of ${totalFilings} matching filings. ${route}${depthNote}`,
      });
    } else if (depthNote) {
      ctx.enrich({ truncated: true });
      notices.notice(depthNote.trimStart());
    }

    return {
      cik: match.cik,
      name: submissions.name,
      tickers: submissions.tickers,
      ...companyProfile(submissions),
      exchanges: submissions.exchanges.filter((e): e is string => e !== null),
      sic: submissions.sic,
      sic_description: submissions.sicDescription,
      state_of_incorporation: submissions.stateOfIncorporation || undefined,
      fiscal_year_end: submissions.fiscalYearEnd
        ? formatFiscalYearEnd(submissions.fiscalYearEnd)
        : undefined,
      series_id: match.seriesId,
      class_id: match.classId,
      filings,
      total_filings: totalFilings,
      history_scanned_through: historyScannedThrough,
      older_filings_unexamined: olderFilingsUnexamined,
      dataset,
    };
  },

  format: (result) => {
    // SEC's name, SIC title, and filing descriptions render through escapeMarkdownInline,
    // so content[] reads back the structuredContent value as text (#221).
    const lines = [
      `**${escapeMarkdownInline(result.name)}** (${result.tickers.join(', ') || 'no ticker'})`,
    ];
    // A filer found only in EDGAR's entity index often has no SIC on record (#236).
    const sicTitle = result.sic_description
      ? ` (${escapeMarkdownInline(result.sic_description)})`
      : '';
    const sic = result.sic ? ` | SIC: ${result.sic}${sicTitle}` : '';
    const exchange = result.exchanges.length ? ` | Exchange: ${result.exchanges.join(', ')}` : '';
    lines.push(`CIK: ${result.cik}${sic}${exchange}`);
    if (result.filer_category)
      lines.push(`Filer category: ${escapeMarkdownInline(result.filer_category)}`);
    if (result.business_address)
      lines.push(`Business address: ${escapeMarkdownInline(result.business_address)}`);
    if (result.phone) lines.push(`Phone: ${escapeMarkdownInline(result.phone)}`);
    if (result.ein) lines.push(`EIN: ${result.ein}`);
    for (const entry of result.former_names ?? []) {
      lines.push(
        `Former name (SEC): ${escapeMarkdownInline(entry.name)}${entry.from ? ` from ${entry.from}` : ''}${entry.to ? ` to ${entry.to}` : ''}`,
      );
    }
    if (result.fiscal_year_end) {
      lines.push(`Fiscal year end: ${result.fiscal_year_end}`);
    }
    if (result.state_of_incorporation) {
      lines.push(`State of incorporation: ${result.state_of_incorporation}`);
    }
    if (result.series_id) {
      lines.push(
        `Series ID: ${result.series_id}${result.class_id ? ` | Class ID: ${result.class_id}` : ''}`,
      );
    }
    if (result.filings?.length) {
      lines.push(`\nFilings (${result.filings.length} of ${result.total_filings}):`);
      for (const f of result.filings) {
        const reportDate = f.report_date ? ` (period: ${f.report_date})` : '';
        const desc = f.description ? ` — ${escapeMarkdownInline(f.description)}` : '';
        lines.push(
          `- ${f.form} ${f.filing_date}${reportDate}${desc} — ${f.primary_document} [${f.accession_number}]`,
        );
      }
    }
    if (result.history_scanned_through) {
      // Only a known false claims the requested range complete (#300).
      const older =
        result.older_filings_unexamined === false
          ? 'no unexamined filings in range'
          : 'older filings not examined';
      lines.push(`\nHistory scanned through: ${result.history_scanned_through} (${older}).`);
    }
    if (result.dataset) {
      const truncatedNote = result.dataset.truncated
        ? ' (truncated — older filings exist beyond the scanned pages)'
        : '';
      lines.push(
        `Dataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${truncatedNote} — full filtered history, query with secedgar_dataframe_query.`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_company_search` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createCompanySearchTool(options: LimitClampOptions) {
  return withLimitClamps(companySearchTool, [filingLimitClamp], options);
}
