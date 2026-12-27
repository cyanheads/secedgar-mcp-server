/**
 * @fileoverview Reverse 13F lookup — which institutions reported holding an issuer. The key is a
 * CUSIP: the caller's, or the one the issuer's ticker carried at the quarter's end (#329). Where
 * the mirror stores the quarter's 13F data sets, every manager that lists the CUSIP comes back
 * ranked by position size (#369, `ranked-holders.ts`). Otherwise the EDGAR full-text index is
 * searched for 13F-HRs within the quarter's filing window, by the issuer's name when no CUSIP is
 * known, and each row chains into secedgar_get_institutional_holdings for the actual position.
 * @module mcp-server/tools/definitions/find-holders
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { internalError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import {
  addDays,
  latestClosedQuarter,
  parseQuarter,
  quarterField,
} from '@/mcp-server/tools/calendar-quarter.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import { MAX_RELEVANCE_OFFSET } from '@/mcp-server/tools/definitions/search-filings.tool.js';
import { groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import {
  emptyRankingText,
  lookUpStoredHolders,
  RANKED_COLUMN_TYPES,
  type RankedBy,
  rankedColumns,
  rankedTable,
  rankHolders,
  unitLabel,
  unrankedNotice,
} from '@/mcp-server/tools/ranked-holders.js';
import { resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
import {
  EFTS_DEGRADED_ERROR,
  SEC_UPSTREAM_ERRORS,
} from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  type RegisterDataframeOptions,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { withoutTrailingTag } from '@/services/edgar/company-names.js';
import { OR } from '@/services/edgar/concept-series.js';
import {
  type CusipHolder,
  type CusipLookup,
  type CusipMiss,
  findIssuerCusip,
  OWNERSHIP_SCHEDULES,
  type UncomparedRow,
} from '@/services/edgar/cusip-issuer.js';
import {
  cleanDisplayName,
  getEdgarApiService,
  pickPreferredTicker,
} from '@/services/edgar/edgar-api-service.js';
import { AND } from '@/services/edgar/fiscal-periods.js';
import type { OtherSecurity } from '@/services/edgar/issuer-cusip.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import type { CikMatch, EftsHit } from '@/services/edgar/types.js';

/**
 * Hits returned by one EFTS request. The endpoint ignores the `size` parameter
 * and always answers with a full page, so paging is done with `from` alone.
 */
const EFTS_PAGE_SIZE = 100;

/**
 * Pages fetched in one call — 500 matching documents. Measured against the Q1 2026
 * filing window (2026-04-01 → 2026-06-30): Apple (CUSIP 037833100) draws 6,652
 * 13F-HR filings, so the budget returns a 500-row sample with the exact total
 * still reported and `dataset.truncated` set; Liberty Live Holdings (530909100)
 * draws 246 and Louisiana-Pacific (546347105) 451, both complete. Five requests
 * at ~0.4s each keeps a call around two seconds and well inside SEC's 10 req/s
 * limit, and the list is unranked either way — a deeper sample buys no ordering
 * the caller can use.
 */
const FETCH_PAGE_BUDGET = 5;

/** Filer rows a call lists inline at most; `limit` clamps here (#197). */
const INLINE_HOLDER_CAP = 100;

/** Days after a quarter end by which a 13F-HR is due. */
const FILING_DEADLINE_DAYS = 45;

/**
 * Time a call gives everything it reads to settle whose its CUSIPs are, retries included: the 13D
 * and 13G filings on them, and the company's listing and filings. The holder search has the call's
 * whole failure budget after it, and the two stay under the MCP SDK client's 60 s default timeout.
 */
const ISSUER_CHECK_MS = 15_000;

/** A ticker-file row: a current registrant, which always carries a name and a ticker. */
type Registrant = CikMatch & { name: string; ticker: string };

const isRegistrant = (entry: CikMatch): entry is Registrant => Boolean(entry.name && entry.ticker);

/**
 * Every current registrant other than `cik` whose registry name, as {@link withoutTrailingTag}
 * reduces it, is `phrase` (case-insensitive). The search matches their holders too, since
 * information tables print neither qualifier (#224). Former names carry no ticker and
 * never count; a CIK listed under several tickers counts once, under the ticker its CIK
 * lookup picks.
 */
function registrantsSharingPhrase(phrase: string, cik: string, entries: CikMatch[]): Registrant[] {
  const target = phrase.toLowerCase();
  const byCik = new Map<string, Registrant>();
  for (const entry of entries) {
    if (!isRegistrant(entry) || entry.cik === cik) continue;
    if (withoutTrailingTag(entry.name).toLowerCase() !== target) continue;
    const existing = byCik.get(entry.cik);
    if (!existing || pickPreferredTicker(existing, entry) === entry) byCik.set(entry.cik, entry);
  }
  return [...byCik.values()];
}

/**
 * The current listing of a company matched by a former name, which comes back in lowercase and
 * without a ticker. `undefined` for a match that already is one, or a company listed no more.
 */
async function currentListing(match: CikMatch, scope: CallScope): Promise<Registrant | undefined> {
  if (match.ticker || !match.name) return;
  const listing = await getEdgarApiService().resolveCik(match.cik, scope);
  return !Array.isArray(listing) && isRegistrant(listing) ? listing : undefined;
}

/** `Name (CIK …)`, or the CIK alone for a fund's registrant, which resolves without a name. */
function companyText(cik: string, name: string | undefined): string {
  return name ? `${name} (CIK ${cik})` : `CIK ${cik}`;
}

/**
 * What a typed ticker's reading adds when its CUSIP is not the security of `current`, the company
 * the ticker resolved to: whose it is, and by what.
 */
function holderText(holder: CusipHolder, current: string): string {
  switch (holder.kind) {
    case 'company':
      return '';
    case 'filed':
      return `; SCHEDULE 13D and 13G filings on that CUSIP name its issuer as ${companyText(holder.issuer.cik, holder.issuer.name)}, not ${current}, the company the ticker is read as now`;
    case 'listed':
      return `; that description names ${companyText(holder.issuer.cik, holder.issuer.name)}, which had the ticker before, not ${current}, the company the ticker is read as now`;
    case 'unknown':
      return '; its issuer is not identified';
    default: {
      const unhandled: never = holder;
      return unhandled;
    }
  }
}

/** The notice for a typed ticker whose CUSIP nothing ties to a company on record for it. */
function unknownIssuerText(
  { security, ticker, unchecked }: Extract<CusipLookup, { kind: 'mapped' }>,
  { holders }: Extract<CusipHolder, { kind: 'unknown' }>,
  current: { cik: string; name: string | undefined },
): string {
  const companies = [
    // A fund's registrant has no name for the description to hold.
    ...(current.name
      ? [
          `${escapeMarkdownInline(current.name)} (CIK ${current.cik}, the company it is read as now)`,
        ]
      : []),
    ...holders.map(
      ({ cik, month, title }) =>
        `${escapeMarkdownInline(title)} (CIK ${cik}, listed under it as late as ${month})`,
    ),
  ];
  return `SEC describes CUSIP ${security.cusip}, which ${ticker} had on ${security.settled}, as ${escapeMarkdownInline(security.description)}. That does not name ${OR.format(companies)}${unchecked ? '' : ', and no SCHEDULE 13D or 13G filing settles its issuer'}. These may be another company's holders, so no issuer is given.${current.name ? ` Pass CIK ${current.cik} as issuer to search that company instead.` : ''}`;
}

/** The notice for an issuer decided without the 13D and 13G filings. */
const UNCHECKED_ISSUER =
  "The search for the SCHEDULE 13D and 13G filings that name a CUSIP's issuer failed, so the issuer was not checked against them: this answer rests on SEC's ticker file and fails-to-deliver descriptions. Retry to have it checked.";

/** The notice for a CUSIP the company's listing since might have settled, and why it stayed open (#362, #365). */
function uncomparedText(
  { reason, security, speaking, ticker }: UncomparedRow,
  month: string,
  company: string,
): string {
  const prefix = `Whether CUSIP ${security.cusip}, which ${escapeMarkdownInline(ticker)} had in ${month}, is ${escapeMarkdownInline(company)}'s could not be checked against the company's listing since:`;
  const symbols = OR.format(speaking.map(escapeMarkdownInline));
  switch (reason) {
    case 'file_failed':
      return `${prefix} SEC's fails-to-deliver files for a later month could not be read. Retry to have it checked.`;
    case 'no_later_fails':
      return `${prefix} SEC's later fails-to-deliver files list no fails for ${symbols}.`;
    case 'not_out':
      return `${prefix} SEC's fails-to-deliver files for a later month are not out yet; they take SEC a few weeks.`;
    case 'half_posted':
      return `${prefix} SEC's newest fails-to-deliver month is only half posted, and no later file read lists fails for ${symbols}; the second half takes SEC a few weeks.`;
    case 'reports_unread':
      return `${prefix} the company's filings could not be searched. Retry to have it checked.`;
    default: {
      const unhandled: never = reason;
      return unhandled;
    }
  }
}

/** Why an issuer has no CUSIP for the quarter's last `month` (YYYY-MM), as a clause (#329). */
function cusipMissText(miss: CusipMiss, month: string): string {
  switch (miss.reason) {
    case 'other_issuer':
      return `SCHEDULE 13D and 13G filings name ${escapeMarkdownInline(miss.issuer.name)} (CIK ${miss.issuer.cik}) as the issuer of CUSIP ${miss.security.cusip}, which ${miss.ticker} had in ${month}`;
    case 'unconfirmed':
      return `SEC's fails-to-deliver data for ${month} lists ${miss.ticker}, a former ticker of this issuer, as ${escapeMarkdownInline(miss.security.description)} (CUSIP ${miss.security.cusip}), but no SCHEDULE 13D or 13G filing read names the issuer on it`;
    case 'no_ticker':
      return "SEC's ticker file lists no ticker for this issuer";
    case 'unknown_spelling':
      return `How SEC's fails-to-deliver files spell ${miss.ticker} is not known here`;
    case 'other_holder':
      return `SEC's ticker file listed ${miss.ticker} for ${escapeMarkdownInline(miss.holder.title)} (CIK ${miss.holder.cik}) as late as ${miss.holder.month}, so its CUSIP in ${month} may be that company's`;
    case 'other_security':
      return `SEC's fails-to-deliver data for ${month} lists ${miss.ticker} as ${escapeMarkdownInline(miss.security.description)} (CUSIP ${miss.security.cusip}, settled ${miss.security.settled}), which does not name this issuer`;
    case 'not_listed':
      return `${miss.filesRead === 1 ? 'The one fails-to-deliver file' : 'The two fails-to-deliver files'} SEC serves for ${month} ${miss.filesRead === 1 ? 'does' : 'do'} not list ${miss.ticker}`;
    case 'no_files':
      return `No half-month fails-to-deliver file for ${month} was found on SEC's site`;
    case 'unread':
      return `SEC's fails-to-deliver files for ${month} could not all be read, so a retry in a minute may find the CUSIP`;
    default: {
      const unhandled: never = miss;
      return unhandled;
    }
  }
}

/** Securities a notice names before it counts the rest: one bank lists 44 notes and funds. */
const OTHER_SECURITIES_SHOWN = 10;

/** The notice naming the issuer's other securities, for an input that named the company alone. */
function otherSecuritiesText(others: readonly OtherSecurity[]): string {
  const shown = others
    .slice(0, OTHER_SECURITIES_SHOWN)
    .map(({ cusip, ticker }) => `${ticker} (${cusip})`);
  const rest = others.length - shown.length;
  return `The issuer's other securities in SEC's data, by CUSIP: ${shown.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}. Pass one as issuer or cusip to search it.`;
}

/** Why no 13F filing may list a CUSIP: the one looked up, or the caller's own. */
function unlistedCause(mapped: Extract<CusipLookup, { kind: 'mapped' }> | undefined): string {
  return mapped
    ? `SEC's data listed ${mapped.ticker} under that CUSIP on ${mapped.security.settled}, but managers report only securities on SEC's 13(f) list, and this one may not be on it.`
    : 'Verify the CUSIP identifies a 13(f)-reportable security and covers the intended share class, or drop cusip to look the issuer up instead.';
}

/** One filer row a search found. */
interface HolderRow {
  accession_number: string;
  filer_cik: string;
  filer_name: string;
  filing_date: string;
  form: string | undefined;
  period_ending: string | undefined;
}

/**
 * A `secedgar_search_filings` call as a code span. The notice is authored Markdown,
 * and outside code a CommonMark client consumes the backslashes that escape the
 * name phrase's quotes, leaving invalid JSON; the span is fenced past any backtick
 * run a registrant name carries (#220).
 */
function searchFilingsCall(args: Record<string, unknown>): string {
  return markdown().inlineCode(JSON.stringify(args)).build();
}

function hitToHolder(hit: EftsHit): HolderRow {
  const displayName = hit._source.display_names?.[0] ?? '';
  return {
    accession_number: hit._source.adsh || hit._id.split(':')[0] || hit._id,
    filer_cik: hit._source.ciks?.[0] ?? '',
    filer_name: cleanDisplayName(displayName),
    filing_date: hit._source.file_date,
    form: hit._source.form ?? undefined,
    period_ending: hit._source.period_ending ?? undefined,
  };
}

/** `limit`: a call lists at most 100 filers inline (#197). */
const holdersLimit = limitClamp({
  tool: 'secedgar_find_holders',
  field: 'limit',
  min: 1,
  cap: INLINE_HOLDER_CAP,
  bound: 1000,
  shape: (n) => n.default(20),
  description:
    'Filer rows returned inline. The full fetched set is materialized as a dataframe when a canvas is available. Default 20.',
});

export const findHoldersTool = tool('secedgar_find_holders', {
  title: 'Find Holders',
  description:
    "Find which institutional managers reported holding an issuer in one quarter, from their 13F-HR information tables. This is the reverse of secedgar_get_institutional_holdings: that tool takes a manager and returns its portfolio, this one takes an issuer and returns its managers. The answer is one of two kinds. Where this server has SEC's 13F data sets for the quarter and the CUSIP is known, ranked_by is given, and every manager is ranked by position size, with its market value and the change from the quarter before. Otherwise it is a search of at most 500 filings, in an order that carries no signal about position size: pass a returned filer_cik plus the same quarter to that other tool to read the actual position. Information tables identify a security by CUSIP: without cusip, the ticker the issuer had then is looked up in SEC fails-to-deliver files for the last month of the quarter, and SCHEDULE 13D and 13G filings on that CUSIP, or its later listing, settle whose it was. When they give the issuer no CUSIP, its name is matched as a phrase against the filing text, which over-matches (unrelated issuers sharing a word) and under-matches (managers writing the name differently). Managers holding under $100M in 13(f) securities are exempt from filing at all. When more managers are found than fit inline, all of them are staged as df_<id> — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'issuer_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: "No cusip was given, and the issuer does not resolve to a known EDGAR company or is a fund ticker SEC's fails-to-deliver files gave no CUSIP for",
      recovery:
        'Confirm the issuer with secedgar_company_search, or pass the cusip parameter to search the information tables directly.',
    },
    {
      reason: 'ambiguous_issuer',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The issuer name matches several EDGAR companies and no cusip was given',
      recovery:
        'Retry with the ticker or the 10-digit CIK of the intended issuer from the matches list.',
    },
    ...SEC_UPSTREAM_ERRORS,
    EFTS_DEGRADED_ERROR,
  ],

  input: z.object({
    issuer: z
      .string()
      .trim()
      .min(1, 'Issuer cannot be blank')
      .describe(
        'The portfolio company: a ticker ("AAPL"), 10-digit CIK, or name, which must identify one company. A ticker searches the security that had it that quarter; a CIK or name, that company\'s main share class. With cusip, it only labels the result.',
      ),
    cusip: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(/^[0-9A-Za-z]{9}$/, 'Expected a 9-character CUSIP or CINS identifier')
          .describe('9-character CUSIP/CINS'),
      ])
      .optional()
      .describe(
        'The issuer\'s 9-character CUSIP ("037833100", Apple common) or CINS ("H1467J104"), searched as given. Omit it to have the ticker\'s looked up. Each share class has its own, so call once per class.',
      ),
    // A malformed quarter fails here as invalid_arguments; this tool declares no reason for one.
    quarter: quarterField(
      'Quarter, "YYYY-QN" (e.g. "2026-Q1"). Omit for the newest quarter past its 45-day filing deadline; the response echoes the quarter and filing window. A quarter still inside its deadline holds only the managers that filed early.',
    ).refine((quarter) => !quarter || parseQuarter(quarter), 'Expected YYYY-QN, e.g. 2026-Q1'),
    limit: holdersLimit.schema(true),
  }),
  // The company-identifier keys other tools take. `issuer` is this tool's only company
  // input (`cusip` is a separate 9-character key), so each maps one-to-one (#152).
  inputAliases: { company: 'issuer', ticker: 'issuer', cik: 'issuer', ticker_or_cik: 'issuer' },

  output: z.object({
    issuer: z.string().describe('The issuer input, echoed.'),
    resolved_issuer_name: z
      .string()
      .optional()
      .describe(
        'EDGAR-conformed name of the issuer searched; for a ticker, the company it was then. Absent when cusip was supplied or the issuer is unknown, and for a fund no 13D or 13G filing names.',
      ),
    resolved_issuer_cik: z
      .string()
      .optional()
      .describe(
        '10-digit CIK of that issuer. Absent when cusip was supplied or the issuer is unknown.',
      ),
    search_mode: z
      .enum(['cusip', 'name'])
      .describe(
        '"cusip" matches the information table\'s identifier, given or looked up; "name" phrase-matches filing text, looser both ways.',
      ),
    search_key: z
      .string()
      .describe(
        'The exact term searched — the CUSIP, or the quoted name minus any trailing qualifier.',
      ),
    quarter: z
      .string()
      .describe('Reporting quarter searched, "YYYY-QN": the requested one or the default.'),
    filed_from: z.string().describe('Start of the filing window searched (YYYY-MM-DD).'),
    filed_to: z
      .string()
      .describe(
        'End of the filing window searched (YYYY-MM-DD). With ranked_by, the last filing date stored.',
      ),
    total_filings: z
      .number()
      .describe(
        'Filings that match, amendments included. A search counts every document in the filing window, whatever its period; with ranked_by, 13F-HR filings for the quarter alone, replaced ones too.',
      ),
    total_is_exact: z
      .boolean()
      .describe('False when total_filings is a lower bound (the index capped the count).'),
    fetched: z
      .number()
      .describe('Filings read: at most 500 of a search, and all of them with ranked_by.'),
    holders_in_quarter: z
      .number()
      .describe(
        'Distinct managers reporting the quarter in the filings read, limit aside. With ranked_by, every manager whose position is above zero.',
      ),
    ranked_by: z
      .enum(['shares', 'principal_amount'])
      .optional()
      .describe(
        "What every holder is ranked by, from SEC's 13F data sets: the unit most managers report the security in. Absent on a search, which ranks nothing and gives no position sizes.",
      ),
    holders: z
      .array(
        z
          .object({
            filer_name: z
              .string()
              .describe('Institutional manager that filed, ticker/CIK parentheticals stripped.'),
            filer_cik: z
              .string()
              .describe(
                'Filer CIK, zero-padded to 10 digits; pass as company to secedgar_get_institutional_holdings.',
              ),
            accession_number: z
              .string()
              .describe('Accession number of the 13F-HR — pass to secedgar_get_filing.'),
            filing_date: z.string().describe('Date the 13F-HR was submitted (YYYY-MM-DD).'),
            form: z
              .string()
              .optional()
              .describe(
                '"13F-HR", or "13F-HR/A" for an amendment. Absent when the index carries no form tag.',
              ),
            shares_or_principal_amount: z
              .number()
              .optional()
              .describe(
                'Size of the position in the unit ranked_by names, amendments applied and options left out. On a ranked answer only.',
              ),
            market_value_usd: z
              .number()
              .optional()
              .describe(
                'Market value of that position in whole USD, scaled up when the filing was read as giving thousands. Absent on a search, and when the filing gives 0.',
              ),
            amount_change: z
              .number()
              .optional()
              .describe(
                'Change in size from the quarter before; the whole position when the manager filed then and held none. Absent when what it held then is unknown: no 13F-HR filed, the other unit reported, or that quarter not stored. Splits are not adjusted for.',
              ),
            figures_disagree: z
              .boolean()
              .optional()
              .describe(
                'True when value over size is more than twice or less than half the median of five or more managers, so one of the two is likely misfiled. Absent otherwise.',
              ),
          })
          .describe('One institutional manager reporting a position in this issuer.'),
      )
      .describe(
        'Filers, one row each with the latest filing that lists the issuer, capped at limit. With ranked_by, largest position first; without it, order says nothing about position size.',
      ),
    dataset: datasetSchema
      .extend({
        truncated: z
          .boolean()
          .describe('True when the fetched sample may omit matching documents.'),
      })
      .optional()
      .describe(
        'Every manager found, keyed by issuer and quarter for joins. Absent if inline fits, canvas is unavailable or staging fails.',
      ),
  }),

  enrichment: {
    ordering: z
      .string()
      .describe('How the holder list is ordered, and what that ordering does not mean.'),
    notice: z
      .string()
      .optional()
      .describe(
        'What the answer covers and leaves out, how its changes read, shared names, empty results, continuation, and dataframe guidance.',
      ),
    truncated: z.boolean().optional().describe('True when the inline holders list was capped.'),
    shown: z.number().optional().describe('Number of filers shown inline.'),
    cap: z.number().optional().describe('The limit cap applied.'),
    resolvedAs: resolvedAsField.describe(
      'How the issuer was read, the CUSIP looked up for it with its settlement date, and whose that CUSIP is when it is not the company the ticker is read as now.',
    ),
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  async handler(input, ctx) {
    const limit = holdersLimit.apply(input.limit, ctx);
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);
    const callerCusip = input.cusip?.toUpperCase() || undefined;

    // The newest quarter past its deadline, so an unqualified call reads one institutions have
    // filed for rather than an empty in-flight one. A lowercase q is written as Q, since staged
    // rows join on quarter.
    const quarter =
      input.quarter?.toUpperCase() ||
      latestClosedQuarter(new Date().toISOString().slice(0, 10), FILING_DEADLINE_DAYS);
    const bounds = parseQuarter(quarter);
    // The schema admits only "YYYY-QN", the form the default is built in too.
    if (!bounds) throw internalError(`Quarter "${quarter}" passed the schema but does not parse.`);
    const quarterEnd = bounds.end;
    // The window runs from the day after the reporting quarter to the end of the
    // next one. It covers the 45-day deadline with room for late filers, and stops
    // before the following quarter's originals start arriving — those report a
    // different period and would otherwise be counted as this quarter's holders.
    const filedFrom = addDays(quarterEnd, 1);
    const filedTo = bounds.nextEnd;

    // With a CUSIP in hand the information tables are matched directly, so no
    // company lookup runs and the issuer input is carried through as a label.
    let resolvedName: string | undefined;
    let resolvedCik: string | undefined;
    let phrase: string | undefined;
    let lookup: CusipLookup | undefined;
    let unknownIssuer: string | undefined;
    let uncompared: string | undefined;
    if (!callerCusip) {
      const resolved = await api.resolveCik(input.issuer, scope);
      const candidates = Array.isArray(resolved) ? resolved : [resolved];
      if (candidates.length > 1) {
        const { shown, showing, data } = ambiguousMatches(candidates);
        const list = shown.map((c) => `${c.ticker ?? c.cik} (${c.name ?? 'Unknown'})`).join(', ');
        throw ctx.fail(
          'ambiguous_issuer',
          `'${input.issuer}' matches multiple EDGAR companies: ${list}.${showing}`,
          data,
        );
      }
      const match = candidates[0];
      const issuerNotFound = (why: string | undefined) =>
        ctx.fail(
          'issuer_not_found',
          `No EDGAR company name found for issuer '${input.issuer}', so there is nothing to match against 13F information tables.${why ? ` ${why}` : ''}`,
        );
      if (!match) throw issuerNotFound(nonUsListingNote(input.issuer.trim()));

      // Information tables carry the CUSIP in force at the quarter's end, so the lookup reads
      // the quarter's last month, never the newest one (#329).
      const month = quarterEnd.slice(0, 7);
      const listed = await api.findCusip(input.issuer, match, month, scope);
      const checkSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(ISSUER_CHECK_MS)]);
      const checkScope = new CallScope(checkSignal, { sideRead: true, singleAttempt: true });
      // Retried, because the company's own CUSIP turns on it and SEC fails one in fifty (#362).
      const reportScope = new CallScope(checkSignal, { sideRead: true });
      /** A read the call answers without: `undefined` when it fails, never for a cancelled call. */
      const optional = async <T>(
        failure: string,
        about: Record<string, string>,
        read: () => Promise<T>,
      ): Promise<T | undefined> => {
        try {
          return await read();
        } catch (error) {
          ctx.signal.throwIfAborted();
          ctx.log.warning(failure, {
            ...about,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
      };
      lookup = await findIssuerCusip(listed, filedTo, {
        laterFails: (settles) =>
          optional('The newest fails-to-deliver files could not be read', { after: month }, () =>
            api.getFailsMonthAfter(month, settles, checkScope),
          ),
        listed: (cik) => api.isListedCik(cik, scope),
        registrants: () => api.getAllEntries(scope),
        reported: (cik) =>
          optional("A company's filings could not be searched", { cik }, () =>
            api.hasReportedBy(cik, quarterEnd, reportScope),
          ),
        schedules: (cusip) =>
          optional(
            'The 13D and 13G filings on a CUSIP could not be searched',
            { cusip },
            async () => {
              const schedules = await api.searchFilings(
                { query: cusip, forms: OWNERSHIP_SCHEDULES, size: EFTS_PAGE_SIZE },
                checkScope,
              );
              return schedules.hits.hits;
            },
          ),
      });
      const renamed = await currentListing(match, scope);
      // A CIK listed no more resolves bare; its last listed name is what an ambiguity prints (#352).
      const delisted =
        match.name === undefined && match.ticker === undefined
          ? api.lastListedName(match.cik)
          : undefined;
      const name = renamed?.name ?? match.name ?? delisted;
      if (lookup.uncompared) {
        uncompared = uncomparedText(lookup.uncompared, month, companyText(match.cik, name));
      }
      const readings = [
        renamed
          ? `${input.issuer} read as a former name of ${renamed.name} (${renamed.ticker})`
          : match.reading,
      ];
      if (lookup.kind === 'mapped') {
        const { earlier, holder, security, ticker } = lookup;
        if (holder.kind === 'company') {
          // A fund's registrant has no name in SEC's ticker file.
          resolvedName = name ?? holder.filedAs;
          resolvedCik = match.cik;
        } else if (holder.kind === 'unknown') {
          unknownIssuer = unknownIssuerText(lookup, holder, { cik: match.cik, name });
        } else {
          // A typed ticker another company had then is searched as that company's.
          resolvedName = holder.issuer.name;
          resolvedCik = holder.issuer.cik;
        }
        readings.push(
          `${ticker}${earlier ? `, the ticker it had in ${month},` : ''} read as CUSIP ${security.cusip} (${security.description}) from SEC fails-to-deliver data settled ${security.settled}${holderText(holder, companyText(match.cik, name))}`,
        );
      } else {
        // A bare CIK and a fund ticker resolve without a name, leaving nothing to
        // phrase-match — that is a miss, not a silent broadening.
        if (!name) {
          throw issuerNotFound(match.ticker && `${cusipMissText(lookup.miss, month)}.`);
        }
        resolvedName = name;
        resolvedCik = match.cik;
        // Information tables print the issuer without the state or country tag EDGAR ends its
        // name with (`US BANCORP \DE\`, #205), and under the name it had then (#352, #354, #356).
        phrase = withoutTrailingTag(api.formerListedNameIn(match.cik, month) || name);
      }
      const resolvedAs = readings.filter(Boolean).join('; ');
      if (resolvedAs) ctx.enrich({ resolvedAs });
    }

    const mapped = lookup?.kind === 'mapped' ? lookup : undefined;
    const cusip = callerCusip ?? mapped?.security.cusip;
    const searchKey = cusip ?? `"${phrase}"`;
    const searchMode = cusip ? ('cusip' as const) : ('name' as const);

    /** What either answer returns of the issuer, the key, and the quarter. */
    const searched = {
      issuer: input.issuer,
      resolved_issuer_name: resolvedName,
      resolved_issuer_cik: resolvedCik,
      search_mode: searchMode,
      search_key: searchKey,
      quarter,
      filed_from: filedFrom,
    };
    /** What the CUSIP lookup says of itself, however its holders are then found. */
    const lookupNotices = [
      unknownIssuer,
      lookup?.unchecked ? UNCHECKED_ISSUER : undefined,
      uncompared,
      lookup && lookup.others.length > 0 ? otherSecuritiesText(lookup.others) : undefined,
    ].filter((text) => text !== undefined);
    /** The issuer, quarter, and filing columns every staged row has. */
    const stagedRow = (row: Omit<HolderRow, 'period_ending'>) => ({
      issuer: input.issuer,
      issuer_cusip: cusip ?? null,
      issuer_cik: resolvedCik ?? null,
      quarter,
      reporting_period: quarterEnd,
      filer_name: row.filer_name,
      filer_cik: row.filer_cik,
      accession_number: row.accession_number,
      filing_date: row.filing_date,
      form: row.form ?? null,
    });
    const stage = async (
      staged: Pick<RegisterDataframeOptions, 'rows' | 'typeWhenAllNull'> & { truncated: boolean },
      window: { filed_to: string; ranked_by?: RankedBy },
    ) => {
      const registered = await getCanvasBridge()?.registerDataframe(ctx, {
        ...staged,
        sourceTool: 'secedgar_find_holders',
        queryParams: {
          issuer: input.issuer,
          cusip,
          quarter,
          filed_from: filedFrom,
          ...window,
          search_mode: searchMode,
        },
      });
      return registered && { ...toDatasetField(registered), truncated: staged.truncated };
    };
    /** Joined into one string, since a call's last notice replaces any before it. */
    const disclose = (found: number, notices: readonly string[]) => {
      if (found > limit) {
        ctx.enrich.truncated({ shown: limit, cap: limit, guidance: notices.join(' ') });
      } else if (notices.length > 0) ctx.enrich.notice(notices.join(' '));
    };

    const store = await lookUpStoredHolders(cusip, quarterEnd, ctx);
    if (store.kind === 'covered') {
      const { coverage, filings } = store.stored;
      const { caveats, holders, ordering, rankedBy } = rankHolders(store.stored, {
        cusipGiven: callerCusip !== undefined,
        shown: limit,
      });
      const filedThrough = coverage.filedThrough;
      const rest = holders.length - limit;
      const dataset =
        rest > 0
          ? await stage(
              {
                rows: holders.map((h) => ({ ...stagedRow(h), ...rankedColumns(h, rankedBy) })),
                typeWhenAllNull: RANKED_COLUMN_TYPES,
                truncated: false,
              },
              { filed_to: filedThrough, ranked_by: rankedBy },
            )
          : undefined;
      const lead: string[] = [];
      if (holders.length === 0) {
        lead.push(emptyRankingText(store.stored, searchKey));
        if (filings === 0) lead.push(unlistedCause(mapped));
      } else if (dataset) {
        lead.push(dataframeGuidance(dataset));
      } else if (rest > 0) {
        lead.push(
          limit < INLINE_HOLDER_CAP
            ? 'Raise limit to see more inline.'
            : `${rest} more managers hold no more than the last one shown, and this server has no dataframe to list them in. Read one with secedgar_get_institutional_holdings, by its CIK and quarter "${quarter}".`,
        );
      }
      ctx.enrich({ ordering });
      disclose(holders.length, [...lead, ...caveats, ...lookupNotices]);
      ctx.log.info('Holders ranked', {
        issuer: input.issuer,
        cusip,
        quarter,
        rankedBy,
        filings,
        ranked: holders.length,
        datasetName: dataset?.name,
      });
      return {
        ...searched,
        filed_to: filedThrough,
        total_filings: filings,
        total_is_exact: true,
        fetched: filings,
        holders_in_quarter: holders.length,
        ranked_by: rankedBy,
        holders: holders.slice(0, limit).map(({ figures_disagree, ...holder }) => ({
          ...holder,
          ...(figures_disagree && { figures_disagree }),
        })),
        dataset,
      };
    }

    // EFTS answers with a full page regardless of the requested size, so the
    // budget is expressed in pages and `from` walks the window.
    /**
     * One row per manager, keyed by filer CIK. A manager that amended its report
     * for this same quarter files twice inside one window — 7 of Cracker Barrel's
     * 256 Q1 2026 filings — and listing it twice would inflate a holder count by
     * a few percent. The later filing's row is kept, and it identifies the manager,
     * not the position: a RESTATEMENT amendment replaces the original, but a NEW
     * HOLDINGS amendment carries only the rows it adds, so neither accession alone
     * holds the quarter's position. The follow-up this tool names is
     * secedgar_get_institutional_holdings with the filer_cik and quarter, which
     * composes the original with its amendments.
     */
    const byFiler = new Map<string, HolderRow>();
    const seen = new Set<string>();
    let total = 0;
    let totalIsExact = true;
    let hitsFetched = 0;
    for (let page = 0; page < FETCH_PAGE_BUDGET; page++) {
      const response = await api.searchFilings(
        {
          query: searchKey,
          forms: ['13F-HR'],
          startDate: filedFrom,
          endDate: filedTo,
          from: page * EFTS_PAGE_SIZE,
          size: EFTS_PAGE_SIZE,
        },
        scope,
      );
      if (page === 0) {
        total = response.hits.total.value;
        totalIsExact = response.hits.total.relation === 'eq';
      }
      const hits = response.hits.hits;
      hitsFetched += hits.length;
      for (const hit of hits) {
        const row = hitToHolder(hit);
        // One filing can match on several documents; the filer is listed once.
        if (seen.has(row.accession_number)) continue;
        seen.add(row.accession_number);
        // Amendments to older quarters keep arriving inside any filing window —
        // roughly 6% of the Q1 2026 window — so the reported period is what
        // decides membership, not the filing date.
        if (row.period_ending !== quarterEnd) continue;
        const existing = byFiler.get(row.filer_cik);
        if (!existing || row.filing_date > existing.filing_date) {
          byFiler.set(row.filer_cik, row);
        }
      }
      if (hits.length < EFTS_PAGE_SIZE || hitsFetched >= total) break;
    }
    const rows = [...byFiler.values()];

    const truncated = hitsFetched < total || !totalIsExact;

    const dataset =
      rows.length > limit
        ? await stage({ rows: rows.map(stagedRow), truncated }, { filed_to: filedTo })
        : undefined;

    /**
     * The budget slices the window in relevance order, so once it binds the
     * result is a sample rather than a short list — an aggregate over it is an
     * aggregate over that sample, which is worth saying before someone counts it.
     */
    const sampleNote = truncated
      ? ` The fetch budget stopped at ${hitsFetched} of ${totalIsExact ? '' : 'at least '}${total} matching documents, and the index served them in that same relevance order, so this is a sample of the holders rather than the first ones by any measure.`
      : '';
    ctx.enrich({
      ordering: `Filers are listed in EDGAR search-relevance order, which reflects text match strength only — it is not a ranking by shares held or market value.${sampleNote} Read a manager's actual position with secedgar_get_institutional_holdings using its filer_cik and quarter "${quarter}".`,
    });

    // The notices are authored Markdown, so the issuer phrase inside them is escaped.
    const searchedTerm =
      searchMode === 'cusip'
        ? `CUSIP ${searchKey}`
        : `the phrase ${escapeMarkdownInline(searchKey)}`;
    const notices: string[] = [];
    const storeNotice = unrankedNotice(store, { cusip, quarter });
    if (storeNotice) notices.push(storeNotice);
    // A zero-hit search has no holders to mix, so only a search that matched reads the
    // in-memory registry for another registrant the phrase names (#224).
    const others =
      phrase !== undefined && resolvedCik !== undefined && total > 0
        ? registrantsSharingPhrase(phrase, resolvedCik, await api.getAllEntries(scope))
        : [];
    if (others.length > 0) {
      const named = AND.format(
        others.map((o) => `${escapeMarkdownInline(o.name)} (CIK ${o.cik}, ${o.ticker})`),
      );
      notices.push(
        `${escapeMarkdownInline(searchKey)} is also the name of ${named}, so these holders can include ${others.length === 1 ? "that company's" : "those companies'"}. Pass cusip to match one issuer.`,
      );
    }
    if (total === 0) {
      const deadline = addDays(quarterEnd, FILING_DEADLINE_DAYS);
      // A name search's own cause is the name-match notice below.
      const cause =
        deadline > new Date().toISOString().slice(0, 10)
          ? ` 13F-HR filings for ${quarter} are not due until ${deadline}, so few or none exist yet — search an earlier quarter.`
          : searchMode === 'cusip'
            ? ` ${unlistedCause(mapped)}`
            : '';
      notices.push(
        `No 13F-HR filings matched ${searchedTerm} filed ${filedFrom} to ${filedTo}.${cause}`,
      );
    } else if (rows.length === 0) {
      notices.push(
        `${total} 13F-HR filings matched ${searchedTerm} in the ${filedFrom} to ${filedTo} window, but none of the ${hitsFetched} fetched report ${quarter} (period ending ${quarterEnd}) — they are amendments restating other quarters. Search the quarter those amendments cover, or a later one.`,
      );
    } else if (rows.length > limit) {
      const guidance = dataset
        ? truncated
          ? `${total} filings matched in the window; the fetch budget of ${FETCH_PAGE_BUDGET * EFTS_PAGE_SIZE} retrieved ${hitsFetched}, resolving to ${rows.length} managers reporting ${quarter}. ${dataframeGuidance(dataset)}`
          : dataframeGuidance(dataset)
        : limit < INLINE_HOLDER_CAP
          ? `Raise limit to see more inline${searchMode === 'name' ? ', or narrow to a single share class with cusip' : ''}.`
          : searchMode === 'name'
            ? 'Narrow to a single share class with cusip.'
            : `Page the remaining managers with secedgar_search_filings ${searchFilingsCall({ query: searchKey, forms: ['13F-HR'], filed_after: filedFrom, filed_before: filedTo, sort: 'relevance', offset: 0, limit: EFTS_PAGE_SIZE })}, keeping period_ending="${quarterEnd}" and deduplicating by CIK.`;
      notices.push(guidance);
    }
    if (lookup?.kind === 'unmapped') {
      notices.push(
        `${cusipMissText(lookup.miss, quarterEnd.slice(0, 7))}. Holders were matched by name instead, which misses managers that write the name differently, so this count is not the holder count; pass cusip for an exact match (secedgar_get_beneficial_owners can return the issuer's in cusips).`,
      );
    }
    notices.push(...lookupNotices);
    if (truncated) {
      const reachable = Math.min(total, 10_000);
      const recipe =
        hitsFetched < reachable
          ? ` Continue with secedgar_search_filings ${searchFilingsCall({ query: searchKey, forms: ['13F-HR'], filed_after: filedFrom, filed_before: filedTo, sort: 'relevance', offset: hitsFetched, limit: Math.min(EFTS_PAGE_SIZE, 10_000 - hitsFetched) })}. Offset counts documents; a filing may recur across pages. Advance offset by 100 documents per full page, up to offset ${MAX_RELEVANCE_OFFSET}, the deepest page EDGAR full-text search serves. forms=["13F-HR"] includes amendments. Filter results by period_ending="${quarterEnd}"; deduplicate across the original sample and subsequent pages by CIK (sample.filer_cik, results.cik), keeping the latest filing_date.`
          : '';
      notices.push(
        `${totalIsExact ? `${total} matching documents` : `At least ${total} matching documents (lower bound)`}; ${reachable} reported documents are reachable within EDGAR's 10000-document paging ceiling.${!totalIsExact || total > 10_000 ? ' Documents beyond that window are unreachable by paging.' : ''}${recipe}`,
      );
    }
    disclose(rows.length, notices);

    ctx.log.info('Holder search completed', {
      issuer: input.issuer,
      searchMode,
      quarter,
      total,
      fetched: hitsFetched,
      inQuarter: rows.length,
      datasetName: dataset?.name,
    });

    return {
      ...searched,
      filed_to: filedTo,
      total_filings: total,
      total_is_exact: totalIsExact,
      fetched: hitsFetched,
      holders_in_quarter: rows.length,
      holders: rows.slice(0, limit),
      dataset,
    };
  },

  format: (result) => {
    // Names and the searched phrase are upstream or caller text, escaped to read back as written.
    const lines = [
      `**13F holders of ${escapeMarkdownInline(result.issuer)}** — ${result.quarter}, filed ${result.filed_from} to ${result.filed_to}`,
    ];
    // A fund ticker resolves to its registrant's CIK without a name, or to neither when SEC's
    // record gives the ticker to a company that quarter (#350).
    if (result.resolved_issuer_cik) {
      lines.push(
        result.resolved_issuer_name
          ? `Resolved issuer: ${escapeMarkdownInline(result.resolved_issuer_name)} (CIK ${result.resolved_issuer_cik})`
          : `Resolved issuer: CIK ${result.resolved_issuer_cik}`,
      );
    }
    lines.push(`Matched by ${result.search_mode}: ${escapeMarkdownInline(result.search_key)}`);
    const exactness = result.total_is_exact ? 'exact count' : 'lower bound';
    if (result.ranked_by) {
      lines.push(
        `Ranked by: ${unitLabel(result.ranked_by)} | Managers: ${groupedDigits(result.holders_in_quarter)}, ${result.holders.length} shown`,
        `Filings for the quarter that list it: ${groupedDigits(result.total_filings)} (${exactness}), ${groupedDigits(result.fetched)} read`,
      );
      if (result.holders.length > 0) {
        lines.push('', ...rankedTable(result.holders, result.ranked_by));
      }
    } else {
      lines.push(
        `${result.total_filings} filings in the window (${exactness}); ${result.fetched} fetched, ${result.holders_in_quarter} managers reporting ${result.quarter}, ${result.holders.length} shown`,
      );
      for (const h of result.holders) {
        lines.push(
          `- ${escapeMarkdownInline(h.filer_name)} (CIK ${h.filer_cik}) — ${h.form ?? '13F-HR'} ${h.filing_date} [${h.accession_number}]`,
        );
      }
    }

    if (result.dataset) {
      const truncatedNote = result.dataset.truncated
        ? ' (truncated — more filers exist beyond the fetch budget)'
        : '';
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${truncatedNote} — query with secedgar_dataframe_query.`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_find_holders` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createFindHoldersTool(options: LimitClampOptions) {
  return withLimitClamps(findHoldersTool, [holdersLimit], options);
}
