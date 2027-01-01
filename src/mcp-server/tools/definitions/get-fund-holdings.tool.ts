/**
 * @fileoverview Portfolio holdings of one registered fund, parsed from the NPORT-P report
 * it files each quarter. This is the inverse of the ownership tools: those answer who owns
 * a company, this answers what a fund owns. Routing is the substance of the tool — an
 * NPORT-P covers exactly one fund series, a registrant trust holds many series and files
 * one report per series per period, and the report's series identity appears only inside
 * the document. Series-scoped browse resolves that in one call; a bounded read of each
 * candidate's header is the fallback when it cannot.
 * @module mcp-server/tools/definitions/get-fund-holdings
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import { calendarDateString, isCalendarDate } from '@/mcp-server/tools/filing-dates.js';
import { fixedPoint } from '@/mcp-server/tools/fixed-point.js';
import { formatUsd, groupedDigits } from '@/mcp-server/tools/format-usd.js';
import { fundNameMatch } from '@/mcp-server/tools/fund-name-match.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { readTickers, tickerField } from '@/mcp-server/tools/position-tickers.js';
import { resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
import { SEC_UPSTREAM_ERRORS } from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import {
  getEdgarApiService,
  rawDocumentName,
  type SeriesFilingFeed,
} from '@/services/edgar/edgar-api-service.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import {
  DERIVATIVE_KINDS,
  type DebtTerms,
  type DerivativeKind,
  type DerivativeTerms,
  type NportHeader,
  type NportHolding,
  parseNportHeader,
  parseNportXml,
} from '@/services/edgar/nport-parser.js';
import type { FilingsRecent } from '@/services/edgar/types.js';

/** SEC fund series identifier — the letter S followed by nine digits. */
const SERIES_ID_PATTERN = /^S\d{9}$/i;

/** The amendment's form name, as the submissions feed and the series browse both spell it. */
const NPORT_AMENDMENT = 'NPORT-P/A';

/** Public quarterly portfolio report, plus its amendment. */
const NPORT_FORMS = ['NPORT-P', NPORT_AMENDMENT];

/**
 * Filings requested from the series-scoped browse. EDGAR's company browse serves fixed page
 * sizes (10, 20, 40, 80, 100) and rounds a request down to one of them, so anything between
 * 10 and 39 is served as ten. Forty is one request either way and reaches roughly a decade of
 * quarterly reports, which is what report_date can address.
 */
const SERIES_FEED_COUNT = 40;

/**
 * Ceiling on how many candidate reports a header scan reads, trading completeness for a call
 * that returns. Routing is one scan: the bound comfortably covers a mid-size trust's per-period
 * batch, and a trust large enough to exceed it lists its series in the fund ticker file, which
 * routes without any scan at all. Dating undated reports for `report_date` is the other: it
 * starts at the first report filed since that date, so one published on the usual two-month lag
 * is among its first reads however old it is, and twenty cover about five years of filings.
 */
const SERIES_SCAN_LIMIT = 20;

/**
 * Ceiling on the bytes read from a candidate report before giving up on its header. It binds
 * only on a document that arrives in more than one chunk, because the check runs between
 * reads and the runtime picks the chunk boundary: Bun hands back SEC archive documents in
 * 262,144-byte reads, and `</genInfo>` closes 1,565 bytes into a real report, so a candidate
 * costs one 256 KB read of a document that runs to megabytes. The ceiling is what stops a
 * report carrying no identity block at all from being read to the end.
 */
const HEADER_MAX_BYTES = 65_536;

/** Closing tag of the NPORT-P identity block — everything after it is the report body. */
const HEADER_STOP_AT = '</genInfo>';

/**
 * Bounded deadline for optional EFTS series dating (no `report_date`, or `report_date` already
 * matched in `recent`), matching the side-read pattern (#283): yields pacer slots to primary
 * reads and degrades cleanly if SEC search stalls or queues past this cap (#324).
 */
const EFTS_ENRICHMENT_DEADLINE_MS = 5_000;

/** Registrant series named in a `series_required` error, capped so the message stays readable. */
const SERIES_HINT_LIMIT = 12;

/** One NPORT-P filing considered for the requested series. */
interface NportCandidate {
  accessionNumber: string;
  /** Raw XML document name inside the archive directory. */
  document: string;
  filingDate: string;
  form: string;
  /**
   * Last day of the period the report covers, from the submissions feed, full-text series dating,
   * or the report's own header where `datePeriods` read it. Absent for an unread filing neither
   * source dated.
   */
  reportDate: string | undefined;
}

/** Every NPORT-P row in a submissions recent-filings window, in submission order. */
function nportRows(recent: FilingsRecent): NportCandidate[] {
  const rows: NportCandidate[] = [];
  for (let i = 0; i < recent.form.length; i++) {
    if (!NPORT_FORMS.includes(recent.form[i] ?? '')) continue;
    rows.push({
      accessionNumber: recent.accessionNumber[i] ?? '',
      filingDate: recent.filingDate[i] ?? '',
      form: recent.form[i] ?? '',
      reportDate: recent.reportDate[i] || undefined,
      document: rawDocumentName(recent.primaryDocument[i]),
    });
  }
  return rows;
}

/**
 * Order candidates by the period they report, newest first, with the newest-filed winning a
 * tie. Filing order alone is wrong here: an amendment restating an old period is filed after
 * every report of the periods that followed it, so it would otherwise present a year-old
 * portfolio as the current one.
 */
function byReportPeriod(a: NportCandidate, b: NportCandidate): number {
  return (
    (b.reportDate ?? '').localeCompare(a.reportDate ?? '') ||
    b.filingDate.localeCompare(a.filingDate)
  );
}

/**
 * Read one candidate's identity block, or undefined when SEC has no such document. The read
 * cancels the response body after the header, so a candidate costs one read chunk of a report
 * that runs to megabytes rather than the whole file.
 */
async function readHeader(
  api: ReturnType<typeof getEdgarApiService>,
  scope: CallScope,
  cik: string,
  candidate: NportCandidate,
): Promise<NportHeader | undefined> {
  const head = await api.tryGetFilingDocumentHead(
    cik,
    candidate.accessionNumber,
    candidate.document,
    { maxBytes: HEADER_MAX_BYTES, stopAt: HEADER_STOP_AT },
    scope,
  );
  return head ? parseNportHeader(head) : undefined;
}

/**
 * Read the identity block of up to `limit` candidates in the order given, stopping early once
 * `stopWhen` is satisfied.
 */
async function scanHeaders(
  api: ReturnType<typeof getEdgarApiService>,
  scope: CallScope,
  cik: string,
  candidates: NportCandidate[],
  limit: number,
  stopWhen?: (header: NportHeader) => boolean,
): Promise<{
  scanned: Array<{ candidate: NportCandidate; header: NportHeader }>;
  complete: boolean;
}> {
  const scanned: Array<{ candidate: NportCandidate; header: NportHeader }> = [];
  const budget = candidates.slice(0, limit);
  for (const candidate of budget) {
    const header = await readHeader(api, scope, cik, candidate);
    if (!header) continue;
    scanned.push({ candidate, header });
    if (stopWhen?.(header)) return { scanned, complete: true };
  }
  return { scanned, complete: budget.length === candidates.length };
}

/**
 * Fill in the reporting period of candidates the submissions feed could not date, reading up to
 * `SERIES_SCAN_LIMIT` of their own identity blocks for the reports covering `wanted`. Returns
 * the candidates read, whether or not the read gave a period.
 *
 * The feed dates only the filings inside the registrant's recent window, and a trust filing
 * thousands of reports a year outruns that window in months — so a series feed reaching back
 * years routinely carries reports the window cannot date. Those reports exist and are fetchable,
 * so targeting one must not read as absent.
 *
 * A report is never filed before the period it covers ends, so the scan starts at the first one
 * filed since `wanted` and reads oldest first. Finding a later period before `wanted` does not
 * end it: a late filer's report can follow the next period's. A match does not end it either,
 * since an amendment or a second original of the same period outranks the first. Once an original
 * read after the match covers a later period, only amendments are read: a second original filed
 * after that is missed, and none turned up in 2,386 reports of 109 series.
 *
 * A read SEC fails matters only when no match follows it, because a match filed later outranks
 * whatever that report covers. So the scan holds one failure and throws it at the end unless a
 * match came after it. A second failure while one is held ends the call at once.
 */
async function datePeriods(
  api: ReturnType<typeof getEdgarApiService>,
  scope: CallScope,
  cik: string,
  candidates: NportCandidate[],
  wanted: string,
  latestMatch?: NportCandidate,
): Promise<Set<NportCandidate>> {
  const minFilingDate = latestMatch?.filingDate ?? wanted;
  // The feed lists newest first, so reversing it puts reports filed on one day oldest first too.
  const oldestFirst = candidates
    .filter((c) => !c.reportDate && c.filingDate >= minFilingDate)
    .reverse()
    .sort((a, b) => a.filingDate.localeCompare(b.filingDate));
  const read = new Set<NportCandidate>();
  let matched = latestMatch !== undefined;
  let amendmentsOnly = false;
  let held: { error: unknown } | undefined;
  for (const candidate of oldestFirst) {
    if (read.size === SERIES_SCAN_LIMIT) break;
    const isAmendment = candidate.form === NPORT_AMENDMENT;
    if (amendmentsOnly && !isAmendment) continue;
    read.add(candidate);
    let period: string | undefined;
    try {
      period = (await readHeader(api, scope, cik, candidate))?.report_period_date;
    } catch (error) {
      if (held || scope.signal.aborted) throw error;
      held = { error };
      continue;
    }
    candidate.reportDate = period;
    if (period === wanted) {
      matched = true;
      held = undefined;
    } else if (matched && !isAmendment && period && period > wanted) amendmentsOnly = true;
  }
  if (held) throw held.error;
  return read;
}

/**
 * The sentence counting the reports a failed `report_date` lookup could not list, and why each
 * has no period: filed before the date, so never a match; never read, so possibly one; or read
 * without giving a period. Empty when every report is dated.
 */
function undatedNote(
  candidates: NportCandidate[],
  read: ReadonlySet<NportCandidate>,
  wanted: string,
): string {
  const undated = candidates.filter((c) => !c.reportDate);
  if (undated.length === 0) return '';
  const tooEarly = undated.filter((c) => c.filingDate < wanted).length;
  const noPeriod = undated.filter((c) => read.has(c)).length;
  const unread = undated.length - tooEarly - noPeriod;
  const reasons = [
    tooEarly > 0 && `${tooEarly} filed before ${wanted}, too early to cover it`,
    unread > 0 && `${unread} not read, as the search stops after ${SERIES_SCAN_LIMIT} reports`,
    noPeriod > 0 && `${noPeriod} whose header gave no period`,
  ].filter(Boolean);
  return ` Not listed, period unknown: ${undated.length} of its ${candidates.length} reports (${reasons.join('; ')}).`;
}

interface SeriesDatingOptions {
  api: ReturnType<typeof getEdgarApiService>;
  ctx: Context;
  registrantCik: string;
  scope: CallScope;
  seriesId: string;
  wanted: string | undefined;
}

/**
 * Fill missing `reportDate` values on feed candidates from one EDGAR full-text search (#324).
 *
 * Skips the network call when `submissions.filings.recent` already dates every candidate. Runs
 * under an isolated `singleAttempt` child scope so a search failure never spends the main call's
 * 40 s failure budget; optional enrichment (no `report_date`, or `report_date` already matched in
 * `recent`) additionally marks `sideRead: true` with a bounded 5 s deadline so it yields pacer
 * slots to primary reads (#283). Propagates only caller cancellation and `rate_limited`, degrading
 * every other failure cleanly to `submissions` and `datePeriods` header reads.
 */
async function dateCandidatesFromEfts(
  candidates: NportCandidate[],
  { api, scope, ctx, seriesId, registrantCik, wanted }: SeriesDatingOptions,
): Promise<void> {
  const undatedAccessions = new Set(
    candidates.filter((c) => !c.reportDate).map((c) => c.accessionNumber),
  );
  if (undatedAccessions.size === 0) return;

  const isOptional = !wanted || candidates.some((c) => c.reportDate === wanted);
  const deadline = isOptional ? new AbortController() : undefined;
  const timer = deadline
    ? setTimeout(
        () =>
          deadline.abort(new DOMException('EFTS series dating deadline passed', 'TimeoutError')),
        EFTS_ENRICHMENT_DEADLINE_MS,
      )
    : undefined;
  const eftsScope = new CallScope(
    deadline ? AbortSignal.any([scope.signal, deadline.signal]) : scope.signal,
    { singleAttempt: true, sideRead: isOptional },
  );

  try {
    const response = await api.searchFilings(
      {
        query: `"${seriesId}"`,
        forms: ['NPORT-P'],
        ciks: [registrantCik],
        size: 100,
      },
      eftsScope,
    );
    const hits = response?.hits?.hits;
    if (!Array.isArray(hits)) {
      ctx.log.warning('EFTS series dating returned unexpected response shape', {
        registrantCik,
        seriesId,
        optional: isOptional,
      });
      return;
    }

    const periods = new Map<string, { period: string; isPrimary: boolean }>();
    for (const hit of hits) {
      const source = hit?._source;
      if (!source) continue;
      const accession =
        source.adsh || (typeof hit._id === 'string' ? hit._id.split(':')[0] : '') || '';
      if (!accession || !undatedAccessions.has(accession)) continue;
      const period = source.period_ending;
      if (typeof period !== 'string' || !isCalendarDate(period)) continue;
      const isPrimary = NPORT_FORMS.includes(source.file_type?.trim().toUpperCase() ?? '');
      const existing = periods.get(accession);
      if (!existing || (!existing.isPrimary && isPrimary)) {
        periods.set(accession, { period, isPrimary });
      }
    }

    for (const candidate of candidates) {
      if (!candidate.reportDate) {
        candidate.reportDate = periods.get(candidate.accessionNumber)?.period;
      }
    }
  } catch (err) {
    const isCallerCancel =
      scope.signal.aborted ||
      (!deadline?.signal.aborted &&
        ((err instanceof Error && err.name === 'AbortError') ||
          (err instanceof McpError && err.code === JsonRpcErrorCode.RequestCancelled)));
    const isRateLimited =
      err instanceof McpError &&
      (err.code === JsonRpcErrorCode.RateLimited || err.data?.reason === 'rate_limited');
    if (isCallerCancel || isRateLimited) throw err;

    ctx.log.warning('EFTS series dating failed; continuing with submissions and header fallback', {
      registrantCik,
      seriesId,
      optional: isOptional,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turn series-browse rows into candidates. The browse feed carries no reporting period, so each
 * row is dated from the registrant's submissions window where that window still reaches it, then
 * from one EFTS series query for any older rows it misses (#324).
 */
async function datedCandidates(
  opts: SeriesDatingOptions & {
    filings: SeriesFilingFeed['filings'];
    recent: FilingsRecent;
  },
): Promise<NportCandidate[]> {
  const byAccession = new Map(nportRows(opts.recent).map((row) => [row.accessionNumber, row]));
  const candidates: NportCandidate[] = opts.filings.map((f) => {
    const known = byAccession.get(f.accessionNumber);
    return {
      accessionNumber: f.accessionNumber,
      filingDate: f.filingDate,
      form: f.form,
      reportDate: known?.reportDate,
      document: rawDocumentName(known?.document),
    };
  });
  await dateCandidatesFromEfts(candidates, opts);
  return candidates;
}

/** Distinct series seen across scanned headers, in first-seen order. */
function distinctSeries(
  scanned: Array<{ header: NportHeader }>,
): Array<{ id: string; name: string | undefined }> {
  const seen = new Map<string, string | undefined>();
  for (const { header } of scanned) {
    if (header.series_id && !seen.has(header.series_id)) {
      seen.set(header.series_id, header.series_name);
    }
  }
  return [...seen].map(([id, name]) => ({ id, name }));
}

/** Whole days between two YYYY-MM-DD dates. */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

/**
 * Descending numeric comparator placing missing values last — below any negative short
 * weight or negative market value — and treating two missing values as equal (#294).
 */
function descendingMissingLast(a: number | undefined, b: number | undefined): number {
  if (a === undefined) return b === undefined ? 0 : 1;
  if (b === undefined) return -1;
  return b - a;
}

/**
 * A position's debt and derivative terms as flat dataframe columns (#338). Every row carries
 * every column, null where it states no such term.
 */
function termColumns({ debt, derivative }: NportHolding): Record<string, unknown> {
  return {
    debt_maturity_date: debt?.maturity_date ?? null,
    debt_coupon_kind: debt?.coupon_kind ?? null,
    debt_annualized_rate: debt?.annualized_rate ?? null,
    debt_in_default: debt?.in_default ?? null,
    debt_in_arrears: debt?.in_arrears ?? null,
    debt_paid_in_kind: debt?.paid_in_kind ?? null,
    derivative_kind: derivative?.kind ?? null,
    derivative_kind_description: derivative?.kind_description ?? null,
    derivative_counterparties: derivative?.counterparties?.join('; ') ?? null,
    derivative_reference: derivative?.reference ?? null,
    derivative_payoff_profile: derivative?.payoff_profile ?? null,
    derivative_notional: derivative?.notional ?? null,
    derivative_currency: derivative?.currency ?? null,
    derivative_expires: derivative?.expires ?? null,
    derivative_unrealized_appreciation: derivative?.unrealized_appreciation ?? null,
    derivative_currency_sold: derivative?.currency_sold ?? null,
    derivative_amount_sold: derivative?.amount_sold ?? null,
    derivative_currency_bought: derivative?.currency_bought ?? null,
    derivative_amount_bought: derivative?.amount_bought ?? null,
    derivative_put_call: derivative?.put_call ?? null,
    derivative_written_or_purchased: derivative?.written_or_purchased ?? null,
    derivative_strike: derivative?.strike ?? null,
    derivative_strike_currency: derivative?.strike_currency ?? null,
    derivative_underlying_shares: derivative?.underlying_shares ?? null,
    derivative_underlying_principal: derivative?.underlying_principal ?? null,
  };
}

/**
 * Counts a report's derivatives by kind, most first, and says what their value is not (#338);
 * undefined for a report that holds none. A leveraged fund's exposure sits in rows whose
 * `value_usd` is only their unrealized gain, so every page says so, whatever it lists.
 */
function derivativeNotice(positions: NportHolding[]): string | undefined {
  const counts = new Map<DerivativeKind, number>(DERIVATIVE_KINDS.map((kind) => [kind, 0]));
  for (const { derivative } of positions) {
    if (derivative) counts.set(derivative.kind, (counts.get(derivative.kind) ?? 0) + 1);
  }
  const held = [...counts].filter(([, count]) => count > 0).sort(([, a], [, b]) => b - a);
  if (held.length === 0) return;
  const total = held.reduce((sum, [, count]) => sum + count, 0);
  const kinds = held
    .map(([kind, count]) => `${count} ${kind}${count === 1 || kind === 'other' ? '' : 's'}`)
    .join(', ');
  return `Derivatives in this report: ${kinds} (${total} of ${positions.length} positions). Their value_usd is the mark, not the exposure; see derivative.notional or the currency legs.`;
}

/** A position's debt and derivative terms as `format()` receives them, unstated keys left out. */
type RenderedDebt = Partial<DebtTerms>;
type RenderedDerivative = Partial<DerivativeTerms> & Pick<DerivativeTerms, 'kind'>;

const yesOrNo = (flag: boolean) => (flag ? 'yes' : 'no');

/** `label`, then the amount to its last digit and its currency, whichever are stated. */
function amountPart(
  label: string,
  amount: number | undefined,
  currency?: string | undefined,
): string | undefined {
  if (amount === undefined && currency === undefined) return;
  return [
    label,
    amount !== undefined && groupedDigits(amount),
    currency && escapeMarkdownInline(currency),
  ]
    .filter(Boolean)
    .join(' ');
}

/** `label` and a filer's text, or undefined when it states none. */
function textPart(label: string, text: string | undefined): string | undefined {
  return text === undefined ? undefined : `${label}${escapeMarkdownInline(text)}`;
}

/** The debt line of a rendered position. */
function renderDebt(debt: RenderedDebt): string {
  const terms = [
    textPart('matures ', debt.maturity_date),
    textPart('coupon ', debt.coupon_kind),
    debt.annualized_rate !== undefined && `annualized rate ${groupedDigits(debt.annualized_rate)}%`,
    debt.in_default !== undefined && `in default: ${yesOrNo(debt.in_default)}`,
    debt.in_arrears !== undefined && `in arrears: ${yesOrNo(debt.in_arrears)}`,
    debt.paid_in_kind !== undefined && `paid in kind: ${yesOrNo(debt.paid_in_kind)}`,
  ].filter(Boolean);
  return `Debt: ${terms.length > 0 ? terms.join(' | ') : 'no terms stated'}`;
}

/** What a derivative is written on and with whom, which stands in for a name of "N/A". */
function derivativeParties({ counterparties, reference }: RenderedDerivative): string[] {
  return [
    textPart('reference ', reference),
    textPart('counterparty ', counterparties?.join('; ')),
  ].filter((part) => part !== undefined);
}

/** The derivative line of a rendered position; `parties` are left to its heading when that has them. */
function renderDerivative(derivative: RenderedDerivative, parties: string[]): string {
  const { currency, notional, underlying_principal: principal } = derivative;
  const kind = derivative.kind_description
    ? `${derivative.kind} (${escapeMarkdownInline(derivative.kind_description)})`
    : derivative.kind;
  return [
    `Derivative: ${kind}`,
    ...parties,
    textPart('payoff ', derivative.payoff_profile),
    textPart('', derivative.written_or_purchased),
    textPart('', derivative.put_call),
    principal === undefined
      ? amountPart('notional', notional, currency)
      : amountPart('notional', notional),
    amountPart('sold', derivative.amount_sold, derivative.currency_sold),
    amountPart('bought', derivative.amount_bought, derivative.currency_bought),
    amountPart('strike', derivative.strike, derivative.strike_currency),
    amountPart('underlying shares', derivative.underlying_shares),
    principal !== undefined && amountPart('underlying principal', principal, currency),
    textPart('expires ', derivative.expires),
    amountPart('unrealized appreciation', derivative.unrealized_appreciation),
  ]
    .filter(Boolean)
    .join(' | ');
}

/** `limit`: a page holds at most 100 positions (#197). */
const positionsLimit = limitClamp({
  tool: 'secedgar_get_fund_holdings',
  field: 'limit',
  min: 1,
  cap: 100,
  bound: 1000,
  shape: (n) => n.default(20),
  description:
    'Positions returned inline, largest first by percent of net assets. Default 20. A broad index fund holds thousands, so this is a preview: read the whole portfolio from the dataframe, or page with offset.',
});

export const getFundHoldingsTool = tool('secedgar_get_fund_holdings', {
  title: 'Get Fund Holdings',
  description:
    "List what an ETF or mutual fund holds, parsed from the NPORT-P portfolio report it files with the SEC every quarter. The input is the fund — a ticker like VOO, series name or ID, or the registrant trust — which is the opposite direction from the ownership tools: secedgar_get_institutional_holdings and secedgar_find_holders answer who owns a company, this answers what a fund owns. Each position carries the security name, CUSIP/ISIN/LEI where the filer reports them, ticker, share balance, market value in USD, percent of the fund's net assets, and any debt or derivative terms, alongside fund-level net assets and total assets. Positions are returned largest-first by percent of net assets, one page of limit rows starting at offset; the full report registers as df_<id> when a canvas is available — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query, which is how a fund running to thousands of positions is aggregated or joined against the 13F and insider dataframes. An NPORT-P covers exactly one fund series and a registrant trust files one report per series, so a trust with several funds needs the specific fund named — pass its ticker or series_id. Reports publish roughly two months after the period they cover, so every result is dated: the holdings are the portfolio as of report_period_date, not as of today.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'fund_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The fund input resolves to neither an EDGAR company nor a known fund series',
      recovery: 'Use secedgar_company_search with the fund ticker to get its CIK and series ID.',
    },
    {
      reason: 'ambiguous_fund',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The fund name matches multiple EDGAR companies or series, or only part of a series name',
      recovery: 'Retry with the fund ticker or the 10-digit CIK from the matches list.',
    },
    {
      reason: 'series_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The input resolves to a registrant trust that files reports for more than one fund series',
      recovery: 'Retry with series_id set to one of the listed series, or pass a fund ticker.',
    },
    {
      reason: 'no_filings_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No NPORT-P report exists for this fund, or none was found for the report_date requested',
      recovery:
        'Drop report_date to take the newest report, or use secedgar_search_filings with forms ["NPORT-P"] to see what the registrant has filed.',
    },
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z.object({
    fund: z
      .string()
      .trim()
      .min(1, 'Fund cannot be blank')
      .describe(
        'Fund ticker ("VOO"), series name ("Fidelity Contrafund"), series ID ("S000002839"), or 10-digit CIK. A ticker routes to its series. A CIK names the registrant, which needs series_id when it runs several funds. Partial series names return choices.',
      ),
    series_id: z
      .string()
      .trim()
      .regex(SERIES_ID_PATTERN, 'Series ID must be the letter S followed by nine digits')
      .optional()
      .describe(
        'SEC fund series identifier ("S000002839"), naming which fund of the registrant to report. Takes precedence over any series the fund input implies. Series IDs come back on fund results from secedgar_company_search and in the series list of a series_required error.',
      ),
    report_date: calendarDateString('Report date must be YYYY-MM-DD')
      .optional()
      .describe(
        'Period end to target (YYYY-MM-DD, e.g. "2025-12-31"); omit for the newest. Ends follow the fund\'s fiscal quarters (Direxion: Feb, May, Aug, Nov). A date absent from available_report_periods is still worth requesting: a report the submissions window no longer dates is dated by reading it.',
      ),
    limit: positionsLimit.schema(true),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Position to start the page at, 0-based, over the full ordered holdings list. Pass the returned next_offset to read the next page — the report is parsed whole and sliced, so paging is stable and gap-free.',
      ),
  }),

  output: z.object({
    fund: z.string().describe('The fund input, echoed.'),
    series_id: z
      .string()
      .optional()
      .describe(
        'SEC series ID of the fund. Absent when the registrant files as a single fund with no series.',
      ),
    series_name: z
      .string()
      .optional()
      .describe(
        'Fund name on the report; a single-registrant closed-end fund names itself here, with no series_id. Absent when blank or "N/A".',
      ),
    class_ids: z
      .array(z.string())
      .describe('SEC class IDs covered; one report covers every class of the series.'),
    registrant_cik: z.string().describe('CIK of the registrant trust, zero-padded to 10 digits.'),
    registrant_name: z.string().describe('EDGAR-conformed name of the registrant trust.'),
    report_period_date: z
      .string()
      .optional()
      .describe(
        'Portfolio date (YYYY-MM-DD): positions as of this date, not today. Absent only when the filer omits it.',
      ),
    report_period_end: z
      .string()
      .optional()
      .describe(
        'Fiscal year end the reporting period falls in (YYYY-MM-DD), not the portfolio date.',
      ),
    filing_date: z.string().describe('Date the report was submitted to EDGAR (YYYY-MM-DD).'),
    publication_lag_days: z
      .number()
      .optional()
      .describe(
        'Days from the portfolio date to the filing date. Absent when the report omits its period date.',
      ),
    form: z.string().describe('EDGAR form name — "NPORT-P", or "NPORT-P/A" for an amended report.'),
    accession_number: z.string().describe('Accession number for secedgar_get_filing.'),
    is_final_filing: z
      .boolean()
      .optional()
      .describe(
        'True when the fund marks this its last filing for the series (liquidation or merger). Absent when unstated.',
      ),
    net_assets_usd: z
      .number()
      .optional()
      .describe(
        'Fund net assets in USD at the report date — the denominator of percent_of_net_assets.',
      ),
    total_assets_usd: z
      .number()
      .optional()
      .describe('Fund total assets in USD at the report date.'),
    total_liabilities_usd: z
      .number()
      .optional()
      .describe('Fund total liabilities in USD at the report date.'),
    total_holdings: z.number().describe('Positions in the full report, before offset and limit.'),
    offset: z.number().describe('Position the returned page starts at, 0-based.'),
    next_offset: z
      .number()
      .optional()
      .describe('Offset for the next page. Absent on the last page.'),
    available_report_periods: z
      .array(z.string())
      .describe(
        "Period ends of this fund's reports dated from submissions and full-text search, newest first, about a decade back. If any remain undated, report_date still reads headers.",
      ),
    holdings: z
      .array(
        z
          .object({
            name: z
              .string()
              .describe(
                'Issuer name as reported. Derivatives often report "N/A" and name the instrument in title.',
              ),
            title: z
              .string()
              .optional()
              .describe(
                "The filer's own title for the security, often an abbreviated trading name.",
              ),
            cusip: z
              .string()
              .optional()
              .describe('9-character CUSIP. Absent when the filer omits it.'),
            ticker: tickerField,
            isin: z
              .string()
              .optional()
              .describe('ISIN. Absent when the filer reports another identifier.'),
            lei: z
              .string()
              .optional()
              .describe('Legal Entity Identifier of the issuer, when reported.'),
            balance: z
              .number()
              .optional()
              .describe('Units held, in whatever `units` names (shares, principal, or contracts).'),
            units: z
              .string()
              .optional()
              .describe(
                'What balance counts — NS number of shares, PA principal amount, NC number of contracts, OU other.',
              ),
            currency: z.string().optional().describe('ISO 4217 denomination; value_usd stays USD.'),
            value_usd: z
              .number()
              .optional()
              .describe(
                "Market value in USD at the report date. A derivative's is its mark, not its exposure.",
              ),
            percent_of_net_assets: z
              .number()
              .optional()
              .describe(
                "Percent of the fund's net assets as the filer computes it; negative on short positions, so not bounded at 0.",
              ),
            payoff_profile: z
              .string()
              .optional()
              .describe('"Long", "Short", or "N/A" for instruments with no direction.'),
            asset_category: z
              .string()
              .optional()
              .describe(
                'SEC asset-type code (EC equity-common, EP equity-preferred, DBT debt, RA repurchase agreement, STIV short-term investment vehicle, DE derivative), or the filer\'s own label for Other ("Right").',
              ),
            issuer_category: z
              .string()
              .optional()
              .describe(
                'SEC issuer-type code (CORP corporate, MUN municipal, USGSE US government-sponsored, RF registered fund), or the filer\'s own label for Other ("Future").',
              ),
            country: z.string().optional().describe('ISO 3166 country of investment.'),
            fair_value_level: z
              .union([z.literal(1), z.literal(2), z.literal(3)])
              .optional()
              .describe('Fair value hierarchy level.'),
            restricted: z.boolean().optional().describe('Whether it is a restricted security.'),
            debt: z
              .object({
                maturity_date: z
                  .string()
                  .optional()
                  .describe('YYYY-MM-DD; 9999-12-31 for a perpetual.'),
                coupon_kind: z
                  .string()
                  .optional()
                  .describe('"Fixed", "Floating", "Variable", or "None".'),
                annualized_rate: z.number().optional().describe('Percent a year.'),
                in_default: z.boolean().optional().describe('In default.'),
                in_arrears: z.boolean().optional().describe('Interest payments in arrears.'),
                paid_in_kind: z.boolean().optional().describe('Interest paid in kind.'),
              })
              .optional()
              .describe('Terms of a debt security; empty when the filer states none.'),
            derivative: z
              .object({
                kind: z.enum(DERIVATIVE_KINDS).describe('Instrument kind.'),
                kind_description: z
                  .string()
                  .optional()
                  .describe(
                    'With kind "other": the filer\'s label, or the XML element of a kind SEC does not define.',
                  ),
                counterparties: z.array(z.string()).optional().describe('Counterparty names.'),
                reference: z
                  .string()
                  .optional()
                  .describe('The index, security, or nested instrument it is written on.'),
                payoff_profile: z
                  .string()
                  .optional()
                  .describe('"Long" or "Short", on a future or non-currency forward.'),
                notional: z
                  .number()
                  .optional()
                  .describe('Notional amount, signed as filed; a short swap can be negative.'),
                currency: z
                  .string()
                  .optional()
                  .describe('Currency of notional or underlying_principal.'),
                expires: z
                  .string()
                  .optional()
                  .describe('Expiration, termination, or settlement date (YYYY-MM-DD).'),
                unrealized_appreciation: z
                  .number()
                  .optional()
                  .describe('Unrealized gain; negative for a loss.'),
                currency_sold: z.string().optional().describe('Currency of amount_sold.'),
                amount_sold: z.number().optional().describe('Currency leg sold.'),
                currency_bought: z.string().optional().describe('Currency of amount_bought.'),
                amount_bought: z.number().optional().describe('Currency leg bought.'),
                put_call: z.string().optional().describe('"Put" or "Call".'),
                written_or_purchased: z.string().optional().describe('"Written" or "Purchased".'),
                strike: z.number().optional().describe('Exercise price.'),
                strike_currency: z.string().optional().describe('Currency of strike.'),
                underlying_shares: z
                  .number()
                  .optional()
                  .describe('Shares as filed, not the position size.'),
                underlying_principal: z
                  .number()
                  .optional()
                  .describe('Principal the option is written on.'),
              })
              .optional()
              .describe(
                'Terms of a derivative, which vary by kind: currency forwards and swaps state two legs, options a strike, most others a notional.',
              ),
          })
          .describe('One position from the fund portfolio.'),
      )
      .describe(
        'One page of positions, `limit` rows starting at `offset`, largest first by percent of net assets.',
      ),
    dataset: datasetSchema
      .optional()
      .describe(
        'Dataframe of every position, each row carrying the fund keys; joins 13F and 13D/G dataframes on cusip, secedgar_fetch_frames ones on ticker. Absent when canvas is unavailable or the report had no positions.',
      ),
  }),

  enrichment: {
    as_of: z
      .string()
      .describe(
        'The portfolio date these holdings are reported as of, and the publication lag behind it.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Derivatives in the report by kind; positions without a ticker; guidance when it carried no positions or the page fell past the end.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when the inline holdings list was capped by limit.'),
    shown: z.number().optional().describe('Number of positions shown inline.'),
    cap: z.number().optional().describe('The limit cap applied.'),
    resolvedAs: resolvedAsField,
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  async handler(input, ctx) {
    const limit = positionsLimit.apply(input.limit, ctx);
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);

    // Phase 1 — registrant and series identity, from local indexes only.
    const fundIsSeries = SERIES_ID_PATTERN.test(input.fund);
    let targetSeries = (input.series_id ?? (fundIsSeries ? input.fund : undefined))?.toUpperCase();
    let registrantCik: string | undefined;
    let isBareCikFallback = false;

    if (fundIsSeries) {
      registrantCik = (await api.resolveFundSeries(input.fund, scope))?.cik;
    } else {
      const resolved = await api.resolveCik(input.fund, scope);
      const candidates = Array.isArray(resolved) ? resolved : [resolved];
      if (candidates.length > 1) {
        const { shown, showing, data } = ambiguousMatches(candidates);
        const list = shown.map((c) => `${c.ticker ?? c.cik} (${c.name ?? 'Unknown'})`).join(', ');
        throw ctx.fail(
          'ambiguous_fund',
          `'${input.fund}' matches multiple EDGAR companies: ${list}.${showing}`,
          data,
        );
      }
      let match = candidates[0];
      if (!match) {
        const named = await fundNameMatch(api, input.fund, scope);
        if (named?.ambiguity)
          throw ctx.fail('ambiguous_fund', named.ambiguity.message, named.ambiguity.data);
        match = named?.match;
      }
      if (!match) {
        const note = nonUsListingNote(input.fund.trim());
        throw ctx.fail(
          'fund_not_found',
          `Fund '${input.fund}' not found in EDGAR.${note ? ` ${note}` : ''}`,
          note
            ? {}
            : {
                recovery: {
                  hint: `The fund may be newer than SEC’s annual series file. Try its ticker or series ID. ${ctx.recoveryFor('fund_not_found').recovery.hint}`,
                },
              },
        );
      }
      if (match.reading) {
        const resolvedAs =
          targetSeries && match.seriesId && targetSeries !== match.seriesId
            ? `${match.reading}; holdings use the explicit series_id ${targetSeries}`
            : match.reading;
        ctx.enrich({ resolvedAs });
      }
      registrantCik = match.cik;
      targetSeries ??= match.seriesId?.toUpperCase();
      isBareCikFallback = !match.name && !match.ticker && !input.series_id;
      // A registrant naming no series is only answerable when it runs exactly one fund. The
      // fund ticker file settles that without a request; a trust whose series carry no listed
      // ticker returns nothing here and falls through to the header scan below.
      if (!targetSeries) {
        const listed = await api.listFundSeries(registrantCik, scope);
        let unavailable: string | undefined;
        if (
          listed.length > 1 &&
          match.name &&
          input.fund.toUpperCase() !== match.ticker &&
          !match.reading
        ) {
          const named = await fundNameMatch(api, input.fund, scope, match);
          targetSeries = named?.match?.seriesId;
          if (named?.match?.reading) ctx.enrich({ resolvedAs: named.match.reading });
          unavailable = named?.notice;
        }
        if (listed.length === 1 && listed[0]) {
          targetSeries = listed[0].seriesId;
          isBareCikFallback = false;
        } else if (listed.length > 1 && !targetSeries) {
          const shown = listed.slice(0, SERIES_HINT_LIMIT);
          const list = shown
            .map((s) => `${s.seriesId}${s.ticker ? ` (${s.ticker})` : ''}`)
            .join(', ');
          const more =
            listed.length > shown.length ? ` and ${listed.length - shown.length} more` : '';
          throw ctx.fail(
            'series_required',
            `'${input.fund}' is a registrant with ${listed.length} fund series, each filing its own NPORT-P report. Name one: ${list}${more}.${unavailable ? ` ${unavailable}` : ''}`,
            {
              registrant_cik: registrantCik,
              series: shown.map((s) => ({ series_id: s.seriesId, ticker: s.ticker })),
            },
          );
        }
      }
    }
    // Phase 2 — candidate reports for the fund. Series-scoped browse answers in one call;
    // reading candidate headers is the fallback for a series it does not index.
    let candidates: NportCandidate[] = [];
    let seriesFilings: SeriesFilingFeed['filings'] = [];
    if (targetSeries) {
      const feed = await api.getFundSeriesFilings(
        targetSeries,
        'NPORT-P',
        SERIES_FEED_COUNT,
        scope,
      );
      // The browse feed is keyed on the series, so the registrant it names is the trust that
      // files for this series. It outranks the one the fund input implied, which is a
      // different trust whenever series_id overrides that input.
      registrantCik = feed.registrantCik ?? registrantCik;
      seriesFilings = feed.filings;
    }

    if (!registrantCik) {
      throw ctx.fail(
        'fund_not_found',
        `No EDGAR registrant found for fund series ${targetSeries ?? input.fund}.`,
      );
    }

    // Bare-CIK fallback: a numeric CIK absent from the ticker cache resolves to { cik }
    // with no name/ticker. Convert its submissions 404 to fund_not_found instead of leaking
    // the raw SEC URL (#296); ticker, name, and series-resolved 404s propagate unchanged.
    let submissions: Awaited<ReturnType<typeof api.getSubmissions>>;
    try {
      submissions = await api.getSubmissions(registrantCik, scope);
    } catch (err) {
      if (isBareCikFallback && err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        ctx.log.debug('CIK has no submissions feed', { cik: registrantCik });
        throw ctx.fail(
          'fund_not_found',
          `No EDGAR filer found for CIK ${registrantCik}. Use secedgar_company_search with the fund ticker to find its CIK and series ID.`,
          { ...ctx.recoveryFor('fund_not_found') },
        );
      }
      throw err;
    }

    if (seriesFilings.length > 0 && targetSeries) {
      candidates = await datedCandidates({
        api,
        scope,
        ctx,
        filings: seriesFilings,
        recent: submissions.filings.recent,
        seriesId: targetSeries,
        registrantCik,
        wanted: input.report_date,
      });
    }

    if (candidates.length === 0) {
      const rows = nportRows(submissions.filings.recent);
      if (rows.length === 0) {
        throw ctx.fail(
          'no_filings_found',
          `${submissions.name} (CIK ${registrantCik}) has no NPORT-P portfolio reports in its recent submissions window. Money-market funds report their portfolios on N-MFP instead, and an issuer that is not a registered investment company files neither.`,
        );
      }
      const ordered = [...rows].sort(byReportPeriod);
      if (targetSeries) {
        // Series-scoped browse returned nothing for a series the registrant plainly files
        // for — read headers until the series turns up.
        const { scanned, complete } = await scanHeaders(
          api,
          scope,
          registrantCik,
          ordered,
          SERIES_SCAN_LIMIT,
          (header) => header.series_id?.toUpperCase() === targetSeries,
        );
        const hit = scanned.find((s) => s.header.series_id?.toUpperCase() === targetSeries);
        if (!hit) {
          const bound = complete
            ? `across all ${ordered.length} of its NPORT-P reports`
            : `in the ${scanned.length} most recent of its ${ordered.length} NPORT-P reports (the scan stops there)`;
          throw ctx.fail(
            'no_filings_found',
            `No NPORT-P report for series ${targetSeries} found under ${submissions.name} (CIK ${registrantCik}) ${bound}. A fund launched since the registrant's last reporting period has not filed one yet; otherwise the series may belong to a different registrant.`,
            { registrant_cik: registrantCik },
          );
        }
        candidates = [hit.candidate];
      } else {
        // No series to route on, so read the newest period's reports to learn whose they are.
        // The batch has to be read even when it holds one report: a registrant's NPORT-P
        // history interleaves its series, and series fiscal quarters are staggered, so one
        // report for the newest period does not mean one fund — it means one fund whose
        // quarter ends latest. Several distinct series mean the ticker file lists none of
        // them, so name them rather than picking one silently.
        const newestPeriod = ordered[0]?.reportDate;
        const newestBatch = ordered.filter((row) => row.reportDate === newestPeriod);
        const { scanned, complete } = await scanHeaders(
          api,
          scope,
          registrantCik,
          newestBatch,
          SERIES_SCAN_LIMIT,
        );
        const series = distinctSeries(scanned);
        if (series.length > 1) {
          const list = series
            .slice(0, SERIES_HINT_LIMIT)
            .map((s) => `${s.id}${s.name ? ` (${s.name})` : ''}`)
            .join(', ');
          const bound = complete ? '' : ` — read from the ${scanned.length} newest reports only`;
          throw ctx.fail(
            'series_required',
            `${submissions.name} (CIK ${registrantCik}) files ${newestBatch.length} NPORT-P reports for period ${newestPeriod}, one per fund series. Name one: ${list}${bound}.`,
            {
              registrant_cik: registrantCik,
              series: series.map((s) => ({ series_id: s.id, series_name: s.name })),
            },
          );
        }
        // The report names a series, so route on it: the registrant's own filing list mixes
        // every series it runs, and a report_date drawn from that mixture would answer with
        // whichever fund happens to close its quarter on that date.
        const only = series[0];
        if (only) {
          targetSeries = only.id.toUpperCase();
          const feed = await api.getFundSeriesFilings(
            targetSeries,
            'NPORT-P',
            SERIES_FEED_COUNT,
            scope,
          );
          if (feed.filings.length > 0) {
            candidates = await datedCandidates({
              api,
              scope,
              ctx,
              filings: feed.filings,
              recent: submissions.filings.recent,
              seriesId: targetSeries,
              registrantCik,
              wanted: input.report_date,
            });
          }
        }
        // A registrant that files as a single fund carries no series in the document at all,
        // so its whole NPORT-P history is that one fund's.
        if (candidates.length === 0) candidates = ordered;
      }
    }

    // Phase 3 — pick the report. Ordering is by period reported, so an amendment restating
    // an older period never displaces the current portfolio.
    const wanted = input.report_date;
    let unlisted = '';
    if (wanted) {
      const latestMatch = candidates
        .filter((c) => c.reportDate === wanted)
        .sort((a, b) => b.filingDate.localeCompare(a.filingDate))[0];
      if (
        !latestMatch ||
        candidates.some((c) => !c.reportDate && c.filingDate >= latestMatch.filingDate)
      ) {
        const read = await datePeriods(api, scope, registrantCik, candidates, wanted, latestMatch);
        unlisted = undatedNote(candidates, read, wanted);
      }
    }
    const ordered = [...candidates].sort(byReportPeriod);
    const availablePeriods = [
      ...new Set(ordered.map((c) => c.reportDate).filter((d): d is string => Boolean(d))),
    ];
    const target = wanted ? ordered.find((c) => c.reportDate === wanted) : ordered[0];
    if (!target) {
      throw ctx.fail(
        'no_filings_found',
        `No NPORT-P report for period ${wanted} found under ${submissions.name}. Reported periods: ${availablePeriods.join(', ') || 'none identified'}.${unlisted}`,
        { available_report_periods: availablePeriods },
      );
    }

    // Phase 4 — read the report itself, and beside it the files its positions' tickers come from.
    // A report nothing has dated yet waits for the period it states.
    const datedTickers = target.reportDate ? readTickers(api, target.reportDate, scope) : undefined;
    const xml = await api.tryGetFilingDocument(
      registrantCik,
      target.accessionNumber,
      target.document,
      scope,
    );
    if (!xml) {
      throw ctx.fail(
        'no_filings_found',
        `NPORT-P document '${target.document}' for filing ${target.accessionNumber} could not be fetched.`,
      );
    }
    const report = parseNportXml(xml);

    // Largest position first, so a small limit returns the positions that carry the fund.
    const sorted = [...report.holdings].sort(
      (a, b) =>
        descendingMissingLast(a.percent_of_net_assets, b.percent_of_net_assets) ||
        descendingMissingLast(a.value_usd, b.value_usd),
    );
    const tickerRead = datedTickers ?? readTickers(api, report.report_period_date, scope);
    const { notice: tickerNotice, rows: positions } = await tickerRead.applyTo(sorted, 'positions');

    let dataset: { name: string; row_count: number; expires_at: string } | undefined;
    const bridge = getCanvasBridge();
    if (bridge && positions.length > 0) {
      const registered = await bridge.registerDataframe(ctx, {
        rows: positions.map((p) => ({
          registrant_cik: registrantCik,
          registrant_name: submissions.name,
          series_id: report.series_id ?? null,
          series_name: report.series_name ?? null,
          report_period_date: report.report_period_date ?? null,
          filing_date: target.filingDate,
          accession_number: target.accessionNumber,
          name: p.name,
          title: p.title ?? null,
          cusip: p.cusip ?? null,
          ticker: p.ticker ?? null,
          isin: p.isin ?? null,
          lei: p.lei ?? null,
          balance: p.balance ?? null,
          units: p.units ?? null,
          currency: p.currency ?? null,
          value_usd: p.value_usd ?? null,
          percent_of_net_assets: p.percent_of_net_assets ?? null,
          payoff_profile: p.payoff_profile ?? null,
          asset_category: p.asset_category ?? null,
          issuer_category: p.issuer_category ?? null,
          country: p.country ?? null,
          fair_value_level: p.fair_value_level ?? null,
          restricted: p.restricted ?? null,
          ...termColumns(p),
        })),
        typeWhenAllNull: {
          balance: 'BIGINT',
          value_usd: 'BIGINT',
          percent_of_net_assets: 'BIGINT',
          fair_value_level: 'BIGINT',
          restricted: 'BOOLEAN',
          debt_annualized_rate: 'BIGINT',
          debt_in_default: 'BOOLEAN',
          debt_in_arrears: 'BOOLEAN',
          debt_paid_in_kind: 'BOOLEAN',
          derivative_notional: 'BIGINT',
          derivative_unrealized_appreciation: 'BIGINT',
          derivative_amount_sold: 'BIGINT',
          derivative_amount_bought: 'BIGINT',
          derivative_strike: 'BIGINT',
          derivative_underlying_shares: 'BIGINT',
          derivative_underlying_principal: 'BIGINT',
        },
        sourceTool: 'secedgar_get_fund_holdings',
        queryParams: {
          fund: input.fund,
          series_id: report.series_id,
          registrant_cik: registrantCik,
          report_date: report.report_period_date,
          accession_number: target.accessionNumber,
        },
      });
      if (registered) dataset = toDatasetField(registered);
    }

    const pageEnd = input.offset + limit;
    const holdings = positions.slice(input.offset, pageEnd);
    const nextOffset = pageEnd < positions.length ? pageEnd : undefined;

    const lagDays = report.report_period_date
      ? daysBetween(report.report_period_date, target.filingDate)
      : undefined;
    ctx.enrich({
      as_of: report.report_period_date
        ? `Portfolio as of ${report.report_period_date}, filed ${target.filingDate} — ${lagDays} days later. NPORT-P publishes on a lag, so these are not current-day positions.`
        : `This report states no portfolio date; it was filed ${target.filingDate}. NPORT-P publishes on a lag, so these are not current-day positions.`,
    });

    // One chain, because `notice` is last-wins across notice/truncated: each arm
    // composes what the positions leave out (#338, #373) and the staged-dataframe pointer into
    // its own string rather than emitting a second notice that would clobber the first (#104).
    const aboutPositions = [derivativeNotice(positions), tickerNotice].filter(Boolean).join(' ');
    const staged = dataset && dataframeGuidance(dataset);
    if (holdings.length === 0 && input.offset > 0) {
      ctx.enrich.notice(
        [
          `Offset (${input.offset}) is at or past the ${positions.length} positions in this report. Lower the offset to page back into the portfolio.`,
          aboutPositions,
          staged,
        ]
          .filter(Boolean)
          .join(' '),
      );
    } else if (holdings.length === 0) {
      ctx.enrich.notice(
        `Report ${target.accessionNumber} lists no portfolio positions. A fund that had liquidated by the period end files an empty report — is_final_filing says whether this is one — and secedgar_get_filing on this accession shows the document as filed.`,
      );
    } else if (nextOffset !== undefined) {
      ctx.enrich.truncated({
        shown: holdings.length,
        cap: limit,
        guidance: [aboutPositions, staged ?? `Continue with offset=${nextOffset}.`]
          .filter(Boolean)
          .join(' '),
      });
    } else if (aboutPositions || staged) {
      ctx.enrich.notice([aboutPositions, staged].filter(Boolean).join(' '));
    }

    ctx.log.info('Fund holdings retrieved', {
      registrantCik,
      seriesId: report.series_id,
      accessionNumber: target.accessionNumber,
      reportPeriod: report.report_period_date,
      totalHoldings: positions.length,
      returned: holdings.length,
      datasetName: dataset?.name,
    });

    return {
      fund: input.fund,
      series_id: report.series_id,
      series_name: report.series_name,
      class_ids: report.class_ids,
      registrant_cik: registrantCik,
      registrant_name: submissions.name,
      report_period_date: report.report_period_date,
      report_period_end: report.report_period_end,
      filing_date: target.filingDate,
      publication_lag_days: lagDays,
      form: target.form,
      accession_number: target.accessionNumber,
      is_final_filing: report.is_final_filing,
      net_assets_usd: report.net_assets_usd,
      total_assets_usd: report.total_assets_usd,
      total_liabilities_usd: report.total_liabilities_usd,
      total_holdings: positions.length,
      offset: input.offset,
      next_offset: nextOffset,
      available_report_periods: availablePeriods,
      holdings,
      dataset,
    };
  },

  format: (result) => {
    // Filer-reported names and titles and the echoed fund input render through
    // escapeMarkdownInline, so a CommonMark parse reads back the structuredContent value (#221).
    const label = escapeMarkdownInline(result.series_name ?? result.registrant_name);
    const lines: string[] = [
      `**${label} portfolio** — input "${escapeMarkdownInline(result.fund)}"`,
      `Portfolio as of ${result.report_period_date ?? 'an unstated date'}, filed ${result.filing_date}${
        result.publication_lag_days !== undefined
          ? ` (${result.publication_lag_days} days later)`
          : ''
      } | ${result.form} ${result.accession_number}`,
      `Registrant: ${escapeMarkdownInline(result.registrant_name)} (CIK ${result.registrant_cik})${
        result.series_id ? ` | series ${result.series_id}` : ''
      }${result.class_ids.length > 0 ? ` | classes ${result.class_ids.join(', ')}` : ''}`,
    ];
    if (result.report_period_end) lines.push(`Fiscal year end: ${result.report_period_end}`);
    if (result.is_final_filing !== undefined) {
      lines.push(`Final filing on this series: ${result.is_final_filing ? 'yes' : 'no'}`);
    }

    const money = (label: string, value: number) =>
      `${label} ${formatUsd(value)} (${formatUsd(value, 'exact')})`;
    const assets: string[] = [];
    if (result.net_assets_usd !== undefined)
      assets.push(money('net assets', result.net_assets_usd));
    if (result.total_assets_usd !== undefined)
      assets.push(money('total assets', result.total_assets_usd));
    if (result.total_liabilities_usd !== undefined)
      assets.push(money('total liabilities', result.total_liabilities_usd));
    if (assets.length > 0) lines.push(assets.join(' | '));

    lines.push(
      `Showing ${result.holdings.length} of ${result.total_holdings} positions from offset ${result.offset}.`,
    );
    if (result.next_offset !== undefined) {
      lines.push(`Next offset: ${result.next_offset} — pass as offset to read the next page.`);
    }
    if (result.available_report_periods.length > 0) {
      lines.push(`Reported periods identified: ${result.available_report_periods.join(', ')}`);
    }

    for (const h of result.holdings) {
      lines.push('');
      const ids = [
        h.cusip && `CUSIP ${h.cusip}`,
        h.ticker && `ticker ${escapeMarkdownInline(h.ticker)}`,
        h.isin && `ISIN ${h.isin}`,
        h.lei && `LEI ${h.lei}`,
      ]
        .filter(Boolean)
        .join(' ');
      // A derivative named "N/A" is told apart by what it is on and with whom, so its
      // heading carries both and its terms line leaves them out (#338).
      const parties = h.derivative ? derivativeParties(h.derivative) : [];
      const unnamed = h.name === '' || h.name.toUpperCase() === 'N/A';
      const headed = unnamed ? parties : [];
      lines.push(
        `**${escapeMarkdownInline(h.name)}**${h.title && h.title !== h.name ? ` (${escapeMarkdownInline(h.title)})` : ''}${headed.length > 0 ? ` — ${headed.join(', ')}` : ''}${ids ? ` — ${ids}` : ''}`,
      );
      const value =
        h.value_usd !== undefined
          ? `USD ${formatUsd(h.value_usd)} (${formatUsd(h.value_usd, 'exact')})`
          : 'value N/A';
      const pct =
        h.percent_of_net_assets !== undefined
          ? `${fixedPoint(h.percent_of_net_assets)}% of net assets`
          : 'percent N/A';
      const balance =
        h.balance !== undefined
          ? `${groupedDigits(h.balance)} ${h.units ?? 'units'}`
          : 'balance N/A';
      lines.push(
        `${balance}${h.currency ? ` | denomination: ${h.currency}` : ''} | ${value} | ${pct}`,
      );
      const tags = [
        h.asset_category,
        h.issuer_category,
        h.country,
        h.payoff_profile,
        h.fair_value_level !== undefined && `fair value level ${h.fair_value_level}`,
        h.restricted !== undefined && `restricted: ${yesOrNo(h.restricted)}`,
      ].filter(Boolean);
      if (tags.length > 0) lines.push(tags.join(' | '));
      if (h.debt) lines.push(renderDebt(h.debt));
      if (h.derivative) lines.push(renderDerivative(h.derivative, unnamed ? [] : parties));
    }

    if (result.dataset) {
      const note =
        result.dataset.row_count > result.holdings.length
          ? ` — showing ${result.holdings.length} of ${result.dataset.row_count} positions inline; full portfolio on the dataframe`
          : '';
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${note} — query with secedgar_dataframe_query.`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_get_fund_holdings` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createGetFundHoldingsTool(options: LimitClampOptions) {
  return withLimitClamps(getFundHoldingsTool, [positionsLimit], options);
}
