/**
 * @fileoverview Fetch 13F-HR quarterly institutional holdings by parsing the SEC EDGAR
 * information table XML, composed with the quarter's 13F-HR/A amendments (#198).
 * Institution lookup only — `company` is the 13F filer.
 * The reverse direction (which institutions hold an issuer) is secedgar_find_holders,
 * which searches the information tables by CUSIP and returns filer CIKs to feed back
 * into this tool (#81).
 * @module mcp-server/tools/definitions/get-institutional-holdings
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import {
  latestClosedQuarter,
  parseQuarter,
  quarterField,
  quarterOf,
} from '@/mcp-server/tools/calendar-quarter.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import { formatUsd, groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { readTickers, tickerField } from '@/mcp-server/tools/position-tickers.js';
import { readFilerFeed, resolveFiler } from '@/mcp-server/tools/resolve-filer.js';
import { resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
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
import { AND } from '@/services/edgar/fiscal-periods.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import {
  parseThirteenFCoverPage,
  type ThirteenFCoverPage,
} from '@/services/edgar/ownership-parser.js';
import {
  ARCHIVE_PAGE_SCAN_CAP,
  type ArchivePageSource,
  SubmissionsArchiveWalk,
} from '@/services/edgar/submissions-archive.js';
import {
  type ComparedHoldingOut,
  type ComposedHoldings,
  type CompositionStep,
  comparePositions,
  composeHoldings,
  compositionOrder,
  consolidatePositions,
  type FiledTable,
  forPeriod,
  type HoldingOut,
  isNotice,
  isReport,
  latestPeriod,
  positionKey,
  readInfoTable,
  type ThirteenFRow,
  thirteenFRows,
  toHoldingRows,
  totalValue,
} from '@/services/edgar/thirteen-f.js';
import type { FilingsRecent, SubmissionsResponse } from '@/services/edgar/types.js';

/**
 * Periodic and current reports that mark an operating company (not an institutional manager),
 * a foreign issuer's among them (#396): one newly listed has filed nothing but 6-Ks.
 * A filer with any of these and no 13F-HR is misrouted here — the caller wants
 * secedgar_get_financials / secedgar_search_filings, not a 13F (#86).
 */
const OPERATING_COMPANY_FORMS = [
  '10-K',
  '10-K/A',
  '10-Q',
  '10-Q/A',
  '8-K',
  '8-K/A',
  '20-F',
  '20-F/A',
  '40-F',
  '40-F/A',
  '6-K',
  '6-K/A',
];

/**
 * The newest original 13F-HR among `rows` that closes a calendar quarter, which is the filing
 * this tool reads for that quarter. A 13F-HR/A or a 13F-NT never counts, since this tool
 * answers no quarter from either (#133, #198).
 */
function newestReport(rows: ThirteenFRow[]): { quarter: string; row: ThirteenFRow } | undefined {
  const row = latestPeriod(rows.filter((r) => isReport(r) && quarterOf(r.reportDate)));
  const quarter = row && quarterOf(row.reportDate);
  return quarter ? { quarter, row } : undefined;
}

/** How to follow a notice to the managers whose 13F-HRs carry the holdings. */
const noticeRecovery = (notice: ThirteenFRow) =>
  `Read notice ${notice.accessionNumber} with secedgar_get_filing — its cover page lists the managers reporting these holdings — then call this tool with one of those managers' CIKs.`;

/**
 * Days after a quarter ends by which its 13F reports are on EDGAR: the 45-day deadline, up to
 * 3 more when it falls on a weekend that Presidents Day extends, and next-day posting.
 */
const REPORTS_POSTED_DAYS = 50;

/**
 * Why the holdings read for a call without a quarter are out of date, or undefined when they
 * are not (#330). `rows` are the 13F rows read, `complete` whether they reach every filing
 * since `period` ended. States what is on file, never why a manager filed nothing.
 */
function currencyNotice(
  rows: ThirteenFRow[],
  period: string,
  complete: boolean,
): string | undefined {
  const lead = `These holdings are as of ${period} and are not current:`;

  const later = rows.filter((r) => r.reportDate > period);
  const report = latestPeriod(later.filter(isReport));
  const notice = latestPeriod(later.filter(isNotice));
  // The manager's own report answers a period it also filed a notice for, as in `forPeriod`.
  const newest =
    report && report.reportDate >= (notice?.reportDate ?? '')
      ? report
      : (notice ?? latestPeriod(later));
  if (newest) {
    const onFile = `${lead} a ${newest.form} for the later period ${newest.reportDate} is on file (accession ${newest.accessionNumber}, filed ${newest.filingDate})`;
    if (isNotice(newest)) {
      return `${onFile}, so other managers now report this manager's holdings. ${noticeRecovery(newest)}`;
    }
    const quarter = isReport(newest) ? quarterOf(newest.reportDate) : undefined;
    return `${onFile}. ${quarter ? `Pass quarter "${quarter}" to read it.` : 'Read it with secedgar_get_filing.'}`;
  }

  const today = new Date().toISOString().slice(0, 10);
  const due = latestClosedQuarter(today, REPORTS_POSTED_DAYS + 1);
  // By quarter, not by date: a report dated 2008-03-30 is its filer's 2008-Q1 report.
  const covered = `${period.slice(0, 4)}-Q${Math.ceil(Number(period.slice(5, 7)) / 3)}`;
  if (due <= covered) return;
  const ended = `${due} ended more than ${REPORTS_POSTED_DAYS} days ago`;
  return complete
    ? `${lead} no later 13F is on file for any period after that, and ${ended}.`
    : `${lead} ${ended}. No 13F for a later period was found, but the filings read do not cover every one since then, so one may be on file.`;
}

/** Other managers a combination report's notice names before counting the rest. */
const NAMED_MANAGERS = 3;

/**
 * What a combination report leaves to other managers' filings, or undefined for any other
 * report type (#336). A holdings report that lists managers anyway gets no notice: SEC's own
 * rendering shows that list for combination reports and notices only.
 */
function combinationNotice(cover: ThirteenFCoverPage | undefined): string | undefined {
  if (cover?.reportType !== '13F COMBINATION REPORT') return;
  const managers = cover.otherManagersReporting ?? [];
  const named = managers
    .slice(0, NAMED_MANAGERS)
    .map((m) => `${escapeMarkdownInline(m.name)}${m.cik ? ` (CIK ${m.cik})` : ''}`);
  if (managers.length > named.length) {
    named.push(`${managers.length - named.length} more in other_managers_reporting`);
  }
  const rest = named.length > 0 ? `: ${AND.format(named)}` : ', and the page names none of them';
  return `This report carries only part of the manager's holdings: its cover page is marked 13F COMBINATION REPORT, so other managers' 13F filings carry the rest${rest}.`;
}

/**
 * That composed filings withhold positions, and whether a NEW HOLDINGS amendment, which is how
 * they are published later, is composed in (#336). An amendment never shows that it lists all
 * of them, so the notice stands beside one.
 */
function omissionNotice(omitting: string[], added: string[]): string | undefined {
  if (omitting.length === 0) return;
  return `The cover page of ${omitting.join(', ')} says positions were omitted under a confidential treatment request, so a security absent here may still be held. ${
    added.length > 0
      ? `NEW HOLDINGS amendments composed in: ${added.join(', ')}. They may add omitted positions, but nothing says they add all of them.`
      : 'No NEW HOLDINGS amendment is composed in to add any of them.'
  }`;
}

/**
 * What a put or call row's value is, for composed rows that hold any. Form 13F has a manager
 * enter an option in terms of the securities underlying it, so Scion's 2025-Q3 table lists
 * $912.1M of Palantir puts, the market value of 5,000,000 shares and not what the puts cost.
 */
function optionNotice(rows: HoldingOut[]): string | undefined {
  const options = rows.filter((r) => r.put_call);
  if (options.length === 0) return;
  const value = totalValue(options);
  const amount = value === undefined ? '' : `, ${formatUsd(value)} of total_market_value_usd`;
  return `${options.length} of the ${rows.length} composed rows ${options.length === 1 ? 'is a put or call' : 'are puts or calls'}${amount}. Form 13F values an option at its underlying shares, so that is not what the manager paid or could lose.`;
}

/**
 * Which filings' values were read from their own prices in the unit the form didn't ask for, and why.
 * The reading is an inference that moves every value by a factor of a thousand, so the answer states it.
 */
function unitNotice({ inDollars, inThousands }: ComposedHoldings): string | undefined {
  const sentences: string[] = [];
  if (inThousands.length > 0) {
    const each = inThousands.map(
      (f) => `${f.accession} (median $${f.price.toPrecision(2)} a share)`,
    );
    sentences.push(
      `Values read as thousands of dollars and scaled to whole dollars: ${each.join(', ')}. The form has required whole dollars since 2023-01-03, but as filed these would price most of the filing's shares under a dollar.`,
    );
  }
  if (inDollars.length > 0) {
    const each = inDollars.map((f) => `${f.accession} (median $${f.price.toFixed(2)} a share)`);
    sentences.push(
      `Values read as whole dollars and left as filed: ${each.join(', ')}. The form asked for thousands of dollars before 2023-01-03, but in thousands these would price at least half of the filing's shares at $3,000 or more.`,
    );
  }
  return sentences.join(' ') || undefined;
}

const OPTIONAL_LOOKUP_FAILURE_CODES = new Set<JsonRpcErrorCode>([
  JsonRpcErrorCode.ServiceUnavailable,
  JsonRpcErrorCode.Timeout,
  JsonRpcErrorCode.Forbidden,
  JsonRpcErrorCode.RateLimited,
  JsonRpcErrorCode.NotFound,
]);

/** SEC lookup failures that can leave optional disclosure unavailable. */
function optionalLookupFailure(err: unknown): err is McpError {
  return err instanceof McpError && OPTIONAL_LOOKUP_FAILURE_CODES.has(err.code);
}

/** Human-readable cause for a degraded optional comparison lookup, without internal text. */
function describeComparisonFailure(err: McpError, scope: CallScope): string {
  switch (err.code) {
    case JsonRpcErrorCode.RateLimited:
      return 'SEC EDGAR rate-limited requests';
    case JsonRpcErrorCode.Timeout:
      return 'the SEC EDGAR request timed out';
    case JsonRpcErrorCode.Forbidden:
      return 'SEC EDGAR returned HTTP 403';
    case JsonRpcErrorCode.NotFound:
      return 'SEC EDGAR returned HTTP 404';
    default:
      return scope.remainingMs === 0
        ? "this call's SEC failure budget was spent"
        : 'SEC EDGAR was unavailable';
  }
}

/** One composed quarter's amendments, covers, and rows. */
interface ComposedQuarter {
  amendmentSearchComplete: boolean;
  amendments: Array<z.infer<typeof amendmentSchema>>;
  baseCover: ThirteenFCoverPage | undefined;
  blocked: boolean;
  composed: ComposedHoldings;
  composedCovers: Array<{ accession: string; cover: ThirteenFCoverPage | undefined }>;
  omitting: Array<{ accession: string; cover: ThirteenFCoverPage | undefined }>;
}

/**
 * Discover same-period 13F-HR/A amendments, read their cover pages, and compose them onto
 * `original` under `scope`. Operational SEC failures degrade cleanly while caller
 * cancellation on `cancelSignal` always rethrows.
 */
async function composeQuarterAmendments(opts: {
  api: ReturnType<typeof getEdgarApiService>;
  archiveSource: ArchivePageSource;
  cancelSignal: AbortSignal;
  cik: string;
  discoveredRows: ThirteenFRow[];
  filingMeta: ThirteenFRow;
  initialBlocked?: boolean;
  originalCover: ThirteenFCoverPage | undefined;
  original: FiledTable;
  period: string | undefined;
  scope: CallScope;
  submissions: SubmissionsResponse;
  walk: SubmissionsArchiveWalk | undefined;
}): Promise<ComposedQuarter> {
  const {
    api,
    archiveSource,
    cancelSignal,
    cik,
    discoveredRows,
    filingMeta,
    original: originalFiled,
    originalCover,
    period,
    scope,
    submissions,
  } = opts;
  let { walk } = opts;
  let amendmentSearchComplete = Boolean(period);
  let blocked = opts.initialBlocked ?? false;

  if (period) {
    walk ??= new SubmissionsArchiveWalk(
      archiveSource,
      submissions,
      { filedAfter: period, order: 'oldest-first' },
      scope,
    );
    if (blocked) {
      amendmentSearchComplete = false;
    } else {
      try {
        for await (const { block } of walk) discoveredRows.push(...thirteenFRows(block));
        amendmentSearchComplete = !walk.truncated;
      } catch (err) {
        cancelSignal.throwIfAborted();
        if (!optionalLookupFailure(err)) throw err;
        amendmentSearchComplete = false;
        blocked = err.code === JsonRpcErrorCode.RateLimited || scope.remainingMs === 0;
      }
    }
  }

  const samePeriod = [
    ...new Map(
      discoveredRows
        .filter((r) => r.form === '13F-HR/A' && period && r.reportDate === period)
        .map((r) => [r.accessionNumber, r]),
    ).values(),
  ].sort((a, b) => b.filingDate.localeCompare(a.filingDate));

  const entries: Array<{
    cover: ThirteenFCoverPage | undefined;
    step: CompositionStep;
    unavailableReason: UnavailableReason;
  }> = [];
  for (const amendment of samePeriod) {
    let cover: ThirteenFCoverPage | undefined;
    let unavailableReason: UnavailableReason = 'lookup_stopped';
    if (!blocked) {
      try {
        const header = await api.tryGetFilingDocument(
          cik,
          amendment.accessionNumber,
          'primary_doc.xml',
          scope,
        );
        if (header) cover = parseThirteenFCoverPage(header);
        unavailableReason = header ? 'unreadable_header' : 'missing_header';
      } catch (err) {
        cancelSignal.throwIfAborted();
        if (!optionalLookupFailure(err)) throw err;
        unavailableReason = 'lookup_failed';
        blocked = err.code === JsonRpcErrorCode.RateLimited || scope.remainingMs === 0;
      }
    }
    entries.push({
      cover,
      step: {
        accession: amendment.accessionNumber,
        kind: cover?.amendmentType,
        row: amendment,
        status: 'superseded',
      },
      unavailableReason,
    });
  }

  const original: CompositionStep = {
    accession: filingMeta.accessionNumber,
    kind: 'original',
    row: filingMeta,
    status: 'superseded',
  };
  const steps = [original, ...entries.map((e) => e.step)].sort((a, b) =>
    compositionOrder(a.row, b.row),
  );
  const composed = await composeHoldings(steps, originalFiled, async (step, amends) => {
    if (blocked) return;
    try {
      const read = await readInfoTable(api, cik, step.accession, scope);
      // An amendment exists to change rows: an empty table is unreadable, never a
      // restatement that blanks the quarter.
      if (read.kind !== 'ok' || read.holdings.length === 0) return;
      return toHoldingRows(read.holdings, step.accession, step.row.filingDate, amends);
    } catch (err) {
      cancelSignal.throwIfAborted();
      if (!optionalLookupFailure(err)) throw err;
      blocked = err.code === JsonRpcErrorCode.RateLimited || scope.remainingMs === 0;
      return;
    }
  });
  const amendments: Array<z.infer<typeof amendmentSchema>> = entries.map((e) => ({
    accession_number: e.step.accession,
    filing_date: e.step.row.filingDate,
    applied_as: e.step.status,
    ...(e.cover?.amendmentType
      ? { amendment_type: e.cover.amendmentType }
      : { amendment_type: 'UNAVAILABLE' as const, unavailable_reason: e.unavailableReason }),
  }));

  const covers = new Map([
    [filingMeta.accessionNumber, originalCover],
    ...entries.map((e) => [e.step.accession, e.cover] as const),
  ]);
  const composedCovers = composed.accessions.map((accession) => ({
    accession,
    cover: covers.get(accession),
  }));
  const baseCover = composedCovers[0]?.cover;
  const omitting = composedCovers.filter((c) => c.cover?.confidentialOmitted);

  return {
    amendments,
    amendmentSearchComplete,
    baseCover,
    blocked,
    composed,
    composedCovers,
    omitting,
  };
}

/** Result of comparing the primary quarter's consolidated positions against `compare_to`. */
interface ComparisonState {
  accessions: string[];
  exited: HoldingOut[];
  holdings: ComparedHoldingOut[];
  matchedKeys: ReadonlySet<string>;
  quarter: string;
  reportingPeriod: string | undefined;
  totalMarketValueUsd: number | undefined;
  totalPositions: number;
}

/**
 * Read, compose, and compare an optional `compare_to` quarter (#360). Reuses submissions,
 * memoized archive pages, and the primary call's cancellation/failure budget, yielding pacer
 * slots to primary reads via `sideRead`. Operational SEC failures degrade cleanly to notices
 * while caller cancellation always rethrows.
 */
async function readQuarterComparison(opts: {
  api: ReturnType<typeof getEdgarApiService>;
  archiveSource: ArchivePageSource;
  callScope: CallScope;
  cik: string;
  compareQuarterEnd: string;
  comparedQuarterLabel: string;
  discoveredRows: readonly ThirteenFRow[];
  disclosureBlocked: boolean;
  mainPeriodEnd: string | undefined;
  positions: readonly HoldingOut[];
  submissions: SubmissionsResponse;
}): Promise<{ comparison?: ComparisonState; notices: string[] }> {
  const {
    api,
    archiveSource,
    callScope,
    cik,
    compareQuarterEnd,
    comparedQuarterLabel,
    discoveredRows,
    disclosureBlocked,
    mainPeriodEnd,
    positions,
    submissions,
  } = opts;
  const cantCompare = (reason: string) => ({
    notices: [`Could not compare against ${comparedQuarterLabel}: ${reason}.`],
  });

  if (compareQuarterEnd === mainPeriodEnd) {
    return {
      notices: [
        `Comparison skipped: compare_to "${comparedQuarterLabel}" is the same quarter as this report (${mainPeriodEnd}).`,
      ],
    };
  }
  if (disclosureBlocked || callScope.remainingMs === 0) {
    return cantCompare(
      "SEC EDGAR rate-limited or spent this call's failure budget before the comparison could be read",
    );
  }

  const compareScope = new CallScope(callScope.signal, { sideRead: true, singleAttempt: true });
  compareScope.charge(callScope.spentMs);

  const compareDiscoveredRows = [...discoveredRows];
  const knownForCompare = [
    ...new Map(compareDiscoveredRows.map((r) => [r.accessionNumber, r])).values(),
  ].sort((a, b) => compositionOrder(b, a));
  let { report: compareMeta, notice: compareNotice } = forPeriod(
    knownForCompare,
    compareQuarterEnd,
  );
  let compareWalk: SubmissionsArchiveWalk | undefined;

  if (!compareMeta && !compareNotice) {
    compareWalk = new SubmissionsArchiveWalk(
      archiveSource,
      submissions,
      { filedAfter: compareQuarterEnd, order: 'oldest-first' },
      compareScope,
    );
    try {
      for await (const { block } of compareWalk) {
        const rows = thirteenFRows(block);
        compareDiscoveredRows.push(...rows);
        ({ report: compareMeta, notice: compareNotice } = forPeriod(rows, compareQuarterEnd));
        if (compareMeta || compareNotice) break;
      }
    } catch (err) {
      callScope.signal.throwIfAborted();
      if (!optionalLookupFailure(err)) throw err;
      return cantCompare(describeComparisonFailure(err, compareScope));
    }
  }

  if (!compareMeta) {
    if (compareNotice) {
      return cantCompare(
        `the manager filed a ${compareNotice.form} notice (accession ${compareNotice.accessionNumber}, filed ${compareNotice.filingDate}) instead of a 13F-HR, so other managers reported its holdings for that quarter`,
      );
    }
    if (compareWalk?.truncated) {
      return cantCompare(
        `no 13F-HR was found in the recent submissions window or the ${compareWalk.pagesRead} archive pages read before the ${ARCHIVE_PAGE_SCAN_CAP}-page cap stopped the search`,
      );
    }
    return cantCompare('no 13F-HR is on file for that quarter');
  }

  let compareTable: Awaited<ReturnType<typeof readInfoTable>>;
  try {
    compareTable = await readInfoTable(api, cik, compareMeta.accessionNumber, compareScope);
  } catch (err) {
    callScope.signal.throwIfAborted();
    if (!optionalLookupFailure(err)) throw err;
    return cantCompare(describeComparisonFailure(err, compareScope));
  }

  if (compareTable.kind !== 'ok') {
    switch (compareTable.kind) {
      case 'no_index':
        return cantCompare(`filing ${compareMeta.accessionNumber} index could not be fetched`);
      case 'no_document':
        return cantCompare(`filing ${compareMeta.accessionNumber} has no XML information table`);
      case 'no_table':
        return cantCompare(
          `information table '${compareTable.document}' in ${compareMeta.accessionNumber} could not be fetched`,
        );
      case 'unparseable':
        return cantCompare(
          `information table XML in ${compareMeta.accessionNumber} could not be parsed`,
        );
    }
  }

  // A position exited since was held in this quarter, so this quarter's files name its ticker. They
  // are asked for once the comparison is known to be possible, beside its remaining reads.
  const tickerRead = readTickers(api, compareQuarterEnd, callScope);

  let compareCover: ThirteenFCoverPage | undefined;
  let compareCoverBlocked = false;
  try {
    const comparePrimaryXml = await api.tryGetFilingDocument(
      cik,
      compareMeta.accessionNumber,
      'primary_doc.xml',
      compareScope,
    );
    if (comparePrimaryXml) compareCover = parseThirteenFCoverPage(comparePrimaryXml);
  } catch (err) {
    callScope.signal.throwIfAborted();
    if (!optionalLookupFailure(err)) throw err;
    compareCoverBlocked =
      err.code === JsonRpcErrorCode.RateLimited || compareScope.remainingMs === 0;
  }

  const compareOriginal = toHoldingRows(
    compareTable.holdings,
    compareMeta.accessionNumber,
    compareMeta.filingDate,
  );
  const compareComposed = await composeQuarterAmendments({
    api,
    archiveSource,
    cancelSignal: callScope.signal,
    cik,
    discoveredRows: compareDiscoveredRows,
    filingMeta: compareMeta,
    initialBlocked: compareCoverBlocked,
    originalCover: compareCover,
    original: compareOriginal,
    period: compareMeta.reportDate || compareCover?.reportingPeriod,
    scope: compareScope,
    submissions,
    walk: compareWalk,
  });

  const comparePositionsList = consolidatePositions(compareComposed.composed.rows);
  const compared = comparePositions(positions, comparePositionsList);
  const notices: string[] = [];

  if (compareComposed.baseCover?.reportType === '13F COMBINATION REPORT') {
    notices.push(
      `Comparison quarter ${comparedQuarterLabel} (${compareComposed.composed.accessions[0]}) is a 13F COMBINATION REPORT, so other managers report part of its holdings and apparent additions may reflect partial coverage.`,
    );
  }
  if (compareComposed.omitting.length > 0) {
    notices.push(
      `Comparison quarter ${comparedQuarterLabel} (${compareComposed.omitting.map((c) => c.accession).join(', ')}) omits positions under a confidential treatment request, so apparent new positions may have been held then.`,
    );
  }
  const compareUnits = unitNotice(compareComposed.composed);
  if (compareUnits) notices.push(`Comparison quarter ${comparedQuarterLabel}: ${compareUnits}`);
  const compareNotApplied = compareComposed.amendments.filter(
    (a) => a.applied_as === 'not_applied',
  );
  if (compareNotApplied.length > 0) {
    notices.push(
      `Comparison quarter ${comparedQuarterLabel} had same-period amendments not applied (${compareNotApplied.map((a) => a.accession_number).join(', ')}); inspect with secedgar_get_filing.`,
    );
  }
  if (!compareComposed.amendmentSearchComplete) {
    notices.push(
      `Amendment discovery for comparison quarter ${comparedQuarterLabel} is incomplete (archive search bounded at ${ARCHIVE_PAGE_SCAN_CAP} pages or unavailable), so additional amendments may exist.`,
    );
  }
  const exited = await tickerRead.applyTo(compared.exited, 'exited positions');
  if (exited.notice) notices.push(exited.notice);

  return {
    comparison: {
      accessions: compareComposed.composed.accessions,
      exited: exited.rows,
      holdings: compared.holdings,
      matchedKeys: compared.matchedKeys,
      quarter: comparedQuarterLabel,
      reportingPeriod: compareCover?.reportingPeriod ?? (compareMeta.reportDate || undefined),
      totalMarketValueUsd: totalValue(compareComposed.composed.rows),
      totalPositions: comparePositionsList.length,
    },
    notices,
  };
}

/** Shared base row schema reused by `holdings[]` and `exited_positions[]`. */
const baseHoldingSchema = z
  .object({
    issuer_name: z.string().describe('Name of the issuer whose securities are held.'),
    title_of_class: z
      .string()
      .optional()
      .describe('Security class (COM, CL A, ETF). Absent if unreported.'),
    cusip: z.string().optional().describe('CUSIP. Absent if unreported.'),
    ticker: tickerField,
    market_value_usd: z
      .number()
      .optional()
      .describe(
        'Whole USD at report date; values filed in thousands are scaled. On a put or call, the value of the underlying shares. Absent if unreported.',
      ),
    shares_or_principal_amount: z
      .number()
      .optional()
      .describe('Shares or debt principal. Absent if unreported.'),
    shares_or_principal_type: z
      .enum(['SH', 'PRN'])
      .optional()
      .describe('SH shares; PRN debt principal. Absent if unreported.'),
    put_call: z
      .enum(['Put', 'Call'])
      .optional()
      .describe('Present only on a put or call option position.'),
    investment_discretion: z
      .enum(['SOLE', 'DFND', 'OTR'])
      .optional()
      .describe('SOLE sole, DFND shared/advised, OTR other. Absent if unreported or consolidated.'),
    source_accession_numbers: z
      .array(z.string())
      .describe('Accessions the row came from, in application order.'),
  })
  .describe('One row from the 13F information table.');

const comparedHoldingSchema = baseHoldingSchema
  .extend({
    compared_shares_or_principal_amount: z
      .number()
      .optional()
      .describe(
        'Prior shares or principal in compare_to. Absent if uncompared, new, or unreported; splits, CUSIP changes, and class-title renames look like trades.',
      ),
    compared_market_value_usd: z
      .number()
      .optional()
      .describe(
        'Prior whole-USD market value in compare_to. Absent if uncompared, new, or unreported.',
      ),
  })
  .describe('One holding row; carries compared_* fields when compare_to matches.');

/** Format a whole-USD amount with both compact and exact forms for `content[]`. */
const formatUsdWithExact = (usd: number) => `${formatUsd(usd)} (${formatUsd(usd, 'exact')})`;

/** Format one holding or exited-position entry into CommonMark-safe lines. */
function formatHoldingLines(h: z.infer<typeof baseHoldingSchema>, lines: string[]): void {
  lines.push('');
  const valueStr =
    h.market_value_usd !== undefined ? formatUsdWithExact(h.market_value_usd) : 'value N/A';
  const sharesStr =
    h.shares_or_principal_amount !== undefined
      ? `${groupedDigits(h.shares_or_principal_amount)} ${h.shares_or_principal_type ?? 'shares'}`
      : 'shares N/A';
  const putCallStr = h.put_call ? ` [${h.put_call}]` : '';
  const cusipStr = h.cusip ? ` CUSIP ${h.cusip}` : '';
  const tickerStr = h.ticker ? ` ticker ${escapeMarkdownInline(h.ticker)}` : '';
  const classStr = h.title_of_class ? ` (${escapeMarkdownInline(h.title_of_class)})` : '';
  const discStr = h.investment_discretion ? ` | discretion: ${h.investment_discretion}` : '';

  lines.push(
    `**${escapeMarkdownInline(h.issuer_name)}**${classStr}${cusipStr}${tickerStr}${putCallStr}`,
  );
  lines.push(
    `${sharesStr} | ${valueStr}${discStr} | source: ${h.source_accession_numbers.join(', ')}`,
  );
}

const amendmentIdentity = z.object({
  accession_number: z.string().describe('Accession for secedgar_get_filing.'),
  filing_date: z.string().describe('Filing date (YYYY-MM-DD).'),
  applied_as: z
    .enum(['restatement', 'new_holdings', 'superseded', 'not_applied'])
    .describe('Composition role.'),
});
const amendmentSchema = z.discriminatedUnion('amendment_type', [
  amendmentIdentity
    .extend({
      amendment_type: z.enum(['RESTATEMENT', 'NEW HOLDINGS']).describe('Cover-page type.'),
    })
    .describe('Typed amendment.'),
  amendmentIdentity
    .extend({
      amendment_type: z.literal('UNAVAILABLE').describe('Type could not be read.'),
      unavailable_reason: z
        .enum(['missing_header', 'unreadable_header', 'lookup_failed', 'lookup_stopped'])
        .describe('Why the type is unavailable; inspect with secedgar_get_filing.'),
    })
    .describe('Untyped amendment.'),
]);
type UnavailableReason = Extract<
  z.infer<typeof amendmentSchema>,
  { amendment_type: 'UNAVAILABLE' }
>['unavailable_reason'];

/** `limit`: a page holds at most 500 holdings rows (#197). */
const holdingsLimit = limitClamp({
  tool: 'secedgar_get_institutional_holdings',
  field: 'limit',
  min: 1,
  cap: 500,
  bound: 1000,
  shape: (n) => n.default(20),
  description:
    'Maximum number of holdings rows to return. 13F filings from large institutions can contain thousands of positions. Default 20.',
});

export const getInstitutionalHoldingsTool = tool('secedgar_get_institutional_holdings', {
  title: 'Get Institutional Holdings',
  description:
    'Read an institutional manager\'s 13F-HR information table for a quarter. company is the filer: a 10-digit CIK, ticker, or name; names outside the ticker file use EDGAR entity search, and ambiguous names return candidates. For managers holding an issuer, use secedgar_find_holders and pass its filer_cik here. Positions carry issuer, CUSIP, ticker, shares, whole-USD market value, option designation, and the accessions they came from. Same-period 13F-HR/A amendments are composed in acceptance order: a RESTATEMENT replaces the rows, a NEW HOLDINGS amendment adds its rows or, when it repeats half of them, replaces them, and each amendment reports how it was applied. By default, sub-lines consolidate into positions sorted by value; consolidate=false preserves raw filing order, each filing\'s rows after the last. Pass compare_to ("YYYY-QN", requires consolidate=true) to show prior shares/value on matched rows and exited_positions. Page with limit, offset and returned next_offset. When canvas is available, the full composed positions are staged as df_<id>: inspect with secedgar_dataframe_describe, then aggregate or join on cusip + reporting_period with secedgar_dataframe_query. Managers below $100M in 13(f) securities may not file. Use secedgar_search_filings with forms=["13F-HR"] for broader search.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'invalid_quarter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The quarter or compare_to input is not "YYYY-QN" with N from 1 to 4',
      recovery:
        'Pass quarter and compare_to as "YYYY-QN" with N from 1 to 4 (e.g. "2025-Q4"), or omit them.',
      retryable: false,
    },
    {
      reason: 'compare_requires_consolidate',
      code: JsonRpcErrorCode.ValidationError,
      when: 'compare_to is set while consolidate is false',
      recovery:
        'Set consolidate to true (the default) when passing compare_to, or omit compare_to for raw sub-lines.',
      retryable: false,
    },
    {
      reason: 'company_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The company input does not resolve to a known company or institution',
      recovery: 'Use secedgar_company_search to find the correct CIK or full entity name.',
    },
    {
      reason: 'ambiguous_entity',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The name resolves to multiple EDGAR entities (e.g. several filers sharing a legal name)',
      recovery: 'Retry with the exact 10-digit CIK of the intended filer from the matches list.',
    },
    {
      reason: 'no_filings_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No 13F-HR matches — the entity files none, none exists for the requested quarter in the recent submissions window or the archive pages searched, with no quarter the recent window holds only 13F-HR/A amendments, or the manager filed a 13F-NT notice instead (for the requested quarter, or as its only recent 13F filing when no quarter is given)',
      recovery:
        'Use secedgar_search_filings with forms=["13F-HR"] for broader search, or check that the entity is an institutional investment manager.',
    },
    {
      reason: 'no_info_table',
      code: JsonRpcErrorCode.NotFound,
      when: 'The 13F-HR filing was found but the information table XML document could not be located',
      recovery:
        'Use secedgar_get_filing with the accession number to inspect the filing documents directly.',
    },
    ...SEC_UPSTREAM_ERRORS,
    EFTS_DEGRADED_ERROR,
  ],

  input: z.object({
    company: z
      .string()
      .min(1)
      .describe(
        'The 13F filer, never the portfolio company: a 10-digit CIK (most reliable; "0000315066" is FMR LLC), ticker, or name. A name shared by several filers returns the candidates. An operating company files no 13F: secedgar_find_holders lists who holds one.',
      ),
    quarter: quarterField(
      'Quarter, "YYYY-QN" (e.g. "2025-Q4"), matched against each 13F-HR\'s period of report; Q4 2025 is filed about Jan–Mar 2026. Omit for the latest in the recent submissions window, flagged when out of date; older ones are read from the archive. A quarter covered by a 13F-NT notice fails, naming it.',
    ),
    compare_to: quarterField(
      'Quarter ("YYYY-QN") to compare against; requires consolidate=true. Adds compared shares/value on matched rows (absent when new) and exited_positions. Splits, CUSIP changes, and class-title renames look like trades.',
    ),
    limit: holdingsLimit.schema(true),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Row to start the page at, 0-based, over the ordered position list. Pass the next_offset from the previous response to read the next page — the filing is parsed whole and sliced, so paging is stable and gap-free. An offset at or past the position count returns an empty page.',
      ),
    consolidate: z
      .boolean()
      .default(true)
      .describe(
        'True (default): sub-lines of one security (CUSIP + class + put/call) are summed and sorted by market value, so `limit` returns the largest distinct holdings. False: raw information-table rows in filing order, one per discretion/manager sub-line, with investment_discretion.',
      ),
  }),
  // Other tools' spellings of the company parameter, and this tool's former one (#115).
  inputAliases: { ticker: 'company', cik: 'company', ticker_or_cik: 'company' },

  output: z.object({
    filer_name: z.string().describe('Institutional filer name (the 13F submitter).'),
    filer_cik: z.string().describe('CIK of the 13F filer, zero-padded to 10 digits.'),
    reporting_period: z
      .string()
      .optional()
      .describe('Cover-page quarter end (YYYY-MM-DD). Absent if omitted.'),
    filing_date: z.string().describe('Original 13F-HR filing date (YYYY-MM-DD).'),
    accession_number: z.string().describe('Original 13F-HR accession for secedgar_get_filing.'),
    report_type: z
      .string()
      .optional()
      .describe(
        'Cover-page report type, as filed. "13F COMBINATION REPORT": other managers report part of the holdings.',
      ),
    other_managers_reporting: z
      .array(
        z
          .object({
            name: z.string().describe('Manager name, as filed.'),
            cik: z.string().optional().describe('Zero-padded CIK. Absent if not filed.'),
            file_number: z.string().optional().describe('Form 13F file number.'),
          })
          .describe('One other manager.'),
      )
      .optional()
      .describe('Managers the cover page lists as reporting holdings absent here.'),
    confidential_omitted: z
      .boolean()
      .optional()
      .describe(
        'True if a composed filing omits positions under a confidential treatment request. Absent if not stated.',
      ),
    amendments: z
      .array(amendmentSchema.describe('Same-period 13F-HR/A.'))
      .optional()
      .describe('Known amendments, newest filed first. Absent if none.'),
    amendment_search_complete: z
      .boolean()
      .optional()
      .describe('False if archive discovery was bounded or unavailable.'),
    composed_accessions: z
      .array(z.string())
      .describe('Accessions whose rows form holdings, in application order.'),
    total_holdings_in_filing: z.number().describe('Original 13F-HR raw row count.'),
    total_holdings_composed: z
      .number()
      .describe('Composed raw row count before consolidation or paging.'),
    total_positions: z
      .number()
      .optional()
      .describe('Distinct positions before paging. Only with consolidate=true.'),
    total_market_value_usd: z
      .number()
      .optional()
      .describe(
        'market_value_usd summed over every composed row, not this page. Absent if none has a value.',
      ),
    offset: z.number().describe('Row the returned page starts at, 0-based.'),
    next_offset: z
      .number()
      .optional()
      .describe('Offset for the next page. Absent on the last page.'),
    holdings: z
      .array(comparedHoldingSchema)
      .describe(
        '`limit` rows from `offset`: positions by value when consolidate=true, else raw rows in application order.',
      ),
    compared_quarter: z
      .string()
      .optional()
      .describe('Normalized compare_to quarter (YYYY-QN). Absent if uncompared.'),
    compared_reporting_period: z
      .string()
      .optional()
      .describe('Comparison quarter end (YYYY-MM-DD). Absent if uncompared.'),
    compared_accessions: z
      .array(z.string())
      .optional()
      .describe('Accessions composed for compare_to, in application order. Absent if uncompared.'),
    compared_total_positions: z
      .number()
      .optional()
      .describe(
        'Distinct consolidated positions in compare_to before paging. Absent if uncompared.',
      ),
    compared_total_market_value_usd: z
      .number()
      .optional()
      .describe(
        'market_value_usd summed over every composed compare_to row. Absent if uncompared or unreported.',
      ),
    exited_positions_total: z
      .number()
      .optional()
      .describe(
        'Positions held in compare_to and absent in the primary quarter. Absent if uncompared.',
      ),
    exited_positions: z
      .array(baseHoldingSchema)
      .optional()
      .describe(
        'Page of compare_to positions absent now, by value descending. Splits, CUSIP changes, and class-title renames look like exits.',
      ),
    dataset: datasetSchema
      .optional()
      .describe(
        'Composed positions, shaped by consolidate; join on cusip + reporting_period, or a secedgar_fetch_frames table on ticker. Absent without canvas or holdings.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Report currency, completeness, missing tickers, comparison caveats, amendment composition, discovery, paging, and dataframe guidance.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when the inline holdings[] was capped by limit.'),
    shown: z.number().optional().describe('Number of holdings shown inline.'),
    cap: z.number().optional().describe('The limit cap applied.'),
    resolvedAs: resolvedAsField,
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  async handler(input, ctx) {
    const limit = holdingsLimit.apply(input.limit, ctx);
    const api = getEdgarApiService();
    const callScope = new CallScope(ctx.signal);

    // The requested quarter's period end, checked before the company is resolved, since a
    // name the ticker file misses reaches EDGAR entity search (#272). "" reads as omitted.
    const quarter = input.quarter ? parseQuarter(input.quarter) : undefined;
    if (input.quarter && !quarter) {
      throw ctx.fail(
        'invalid_quarter',
        `Invalid quarter "${input.quarter}" — use "YYYY-QN" format, e.g. "2025-Q4".`,
      );
    }
    const compareQuarter = input.compare_to ? parseQuarter(input.compare_to) : undefined;
    if (input.compare_to && !compareQuarter) {
      throw ctx.fail(
        'invalid_quarter',
        `Invalid compare_to "${input.compare_to}" — use "YYYY-QN" format, e.g. "2025-Q4".`,
      );
    }
    if (compareQuarter && !input.consolidate) {
      throw ctx.fail(
        'compare_requires_consolidate',
        `compare_to ("${input.compare_to}") requires consolidate=true so positions match one-to-one across quarters.`,
      );
    }
    const periodEnd = quarter?.end;
    const comparedQuarterLabel = compareQuarter ? quarterOf(compareQuarter.end) : undefined;

    // Several filers match this name: list them for disambiguation by CIK, never auto-resolve
    // to the top hit (#73).
    const due =
      quarter ?? parseQuarter(latestClosedQuarter(new Date().toISOString().slice(0, 10), 45));
    const { candidates, total, feed } = await resolveFiler(api, input.company, callScope, due);
    if (candidates.length > 1 || total?.lowerBound) {
      const { shown, showing, data } = ambiguousMatches(candidates, { total });
      const list = shown.map((c) => `${c.cik}${c.name ? ` (${c.name})` : ''}`).join(', ');
      throw ctx.fail(
        'ambiguous_entity',
        `'${input.company}' ${candidates.length === 1 ? 'has one confirmed candidate in an incomplete search' : 'matches multiple EDGAR entities'}: ${list}. Retry with the exact 10-digit CIK.${showing}`,
        data,
      );
    }
    const [match] = candidates;
    if (!match) {
      const note = nonUsListingNote(input.company.trim());
      throw ctx.fail(
        'company_not_found',
        `Entity '${input.company}' not found.${note ? ` ${note}` : ''}`,
      );
    }
    if (match.reading) ctx.enrich({ resolvedAs: match.reading });

    const submissions = feed ?? (await readFilerFeed(api, match, callScope));
    if (!submissions) {
      throw ctx.fail(
        'company_not_found',
        `No 13F filer found for CIK ${match.cik}. If this looks like an accession-number prefix, it's the filer/agent, not the issuer — use secedgar_company_search to find the institution.`,
      );
    }

    // Memoize archive pages within one tool call so the primary walk and an optional
    // compare_to walk never fetch the same archive page twice.
    const archiveBlocks = new Map<string, FilingsRecent>();
    const archiveSource: ArchivePageSource = {
      async fetchArchivePage(name, scope) {
        const cached = archiveBlocks.get(name);
        if (cached) return cached;
        const block = await api.fetchArchivePage(name, scope);
        archiveBlocks.set(name, block);
        return block;
      },
    };

    // Each 13F-HR carries a reportDate (the period-end), so a requested quarter is
    // matched exactly. No quarter → the latest period; with a quarter, a miss is reported,
    // never silently the latest filing.
    const recentRows = thirteenFRows(submissions.filings.recent);
    const discoveredRows = [...recentRows];
    // A 13F-HR or a notice either one marks a 13F manager; only an entity whose rows
    // read hold neither gets the #86 classification below.
    let filesThirteenF = recentRows.length > 0;
    let filingMeta: ThirteenFRow | undefined;
    let notice: ThirteenFRow | undefined;
    let walk: SubmissionsArchiveWalk | undefined;

    if (!periodEnd) {
      filingMeta = latestPeriod(recentRows.filter(isReport));
      // A manager whose recent filings are notices only: name its newest notice rather
      // than calling it a non-filer (#133).
      if (!filingMeta) notice = latestPeriod(recentRows.filter(isNotice));
    } else {
      ({ report: filingMeta, notice } = forPeriod(recentRows, periodEnd));
      // A quarter the recent window does not reach: a 13F-HR is filed after its period
      // ends, so read the archive forward in time from the page covering the quarter
      // end and stop on the first page holding a report or notice for it (#117, #133).
      // A quarter ending on or after the window's oldest filing selects no page.
      if (!filingMeta && !notice) {
        walk = new SubmissionsArchiveWalk(
          archiveSource,
          submissions,
          { filedAfter: periodEnd, order: 'oldest-first' },
          callScope,
        );
        for await (const { block } of walk) {
          const rows = thirteenFRows(block);
          discoveredRows.push(...rows);
          filesThirteenF ||= rows.length > 0;
          ({ report: filingMeta, notice } = forPeriod(rows, periodEnd));
          if (filingMeta || notice) break;
        }
      }
    }

    if (!filingMeta) {
      if (notice) {
        // The manager filed a notice for this quarter — or, asked for no quarter, files
        // only notices: another manager's 13F-HR carries its holdings, so there is no
        // information table here to read (#133).
        const scope = input.quarter
          ? `for quarter "${input.quarter}"`
          : 'in its recent submissions window';
        throw ctx.fail(
          'no_filings_found',
          `No 13F-HR filed by '${input.company}' (${submissions.name}) ${scope} — it filed a ${notice.form} notice (accession ${notice.accessionNumber}, period ${notice.reportDate}, filed ${notice.filingDate}) instead: its holdings for that quarter are reported by other managers in their own 13F-HR filings.`,
          {
            recovery: {
              hint: noticeRecovery(notice),
            },
            notice_accession_number: notice.accessionNumber,
            notice_form: notice.form,
            notice_period: notice.reportDate,
          },
        );
      }
      if (!filesThirteenF) {
        // Entity files no 13F-HR or notice at all. Classify from the recent-form list (#86): an
        // entity filing one of OPERATING_COMPANY_FORMS is an operating company, not an
        // institutional manager — route the caller to the tools that fit. Use the submissions identity
        // so it works for CIKs absent from the ticker cache too.
        const recentForms = new Set(submissions.filings.recent.form);
        const operatingForms = OPERATING_COMPANY_FORMS.filter((f) => recentForms.has(f));
        if (operatingForms.length > 0) {
          // The message names the CIK and every suggested tool, so content[] carries what
          // `data` does (#254).
          const ticker = submissions.tickers[0];
          const ids = ticker ? `${ticker}, CIK ${match.cik}` : `CIK ${match.cik}`;
          throw ctx.fail(
            'no_filings_found',
            `No 13F-HR filings found for '${input.company}' — resolves to ${submissions.name} (${ids}), an operating company (files ${operatingForms.join(', ')}), not an institutional investment manager. To find which managers hold it, use secedgar_find_holders; for financials use secedgar_get_financials; to search its filings use secedgar_search_filings.`,
            {
              recovery: {
                hint: `${submissions.name} is an operating company, not a 13F filer. Use secedgar_find_holders with issuer "${input.company}" to list its institutional holders.`,
              },
              resolved_cik: match.cik,
              resolved_name: submissions.name,
              suggestions: [
                {
                  tool: 'secedgar_find_holders',
                  description: `Institutional managers reporting a position in ${submissions.name}`,
                },
                {
                  tool: 'secedgar_get_financials',
                  description: `Historical XBRL financials for ${submissions.name}`,
                },
                {
                  tool: 'secedgar_search_filings',
                  description: `Full-text search ${submissions.name}'s SEC filings`,
                },
              ],
            },
          );
        }
        // No operating-company signal (e.g. a filing agent or an unusual filer) — a true
        // unknown, so keep the generic recovery.
        throw ctx.fail(
          'no_filings_found',
          `No 13F-HR filings found for '${input.company}' (resolves to ${submissions.name}). This entity is not a 13F institutional filer.`,
        );
      }
      // 13F filings exist, but no 13F-HR for the requested quarter (#31) — or, asked for no
      // quarter, the recent window holds amendments only. A real 13F filer, so the miss names
      // it and the newest 13F-HR among the rows already read; it sends no request (#254).
      const scope = input.quarter
        ? `for quarter "${input.quarter}"`
        : 'in its recent submissions window';
      const searched =
        walk && walk.pagesRead > 0
          ? ` Searched the recent submissions window and ${walk.pagesRead} archive page${walk.pagesRead === 1 ? '' : 's'} filed from ${walk.scannedThrough} forward${walk.truncated ? `; the ${ARCHIVE_PAGE_SCAN_CAP}-page cap stopped the search before later pages` : ''}.`
          : '';
      const newest = newestReport(discoveredRows);
      const newestSentence = newest
        ? ` The newest 13F-HR found covers ${newest.quarter}, filed ${newest.row.filingDate}.`
        : '';
      // Calls the caller can send back as written, rendered as code in content[].
      const retryCall = newest && JSON.stringify({ company: match.cik, quarter: newest.quarter });
      const listCall = JSON.stringify({
        query: match.cik,
        forms: newest ? ['13F-HR'] : ['13F-HR', '13F-NT'],
      });
      throw ctx.fail(
        'no_filings_found',
        `No 13F-HR filings found for '${input.company}' (${submissions.name}, CIK ${match.cik}) ${scope}.${searched}${newestSentence}`,
        {
          recovery: {
            hint: retryCall
              ? `Call this tool with ${retryCall} for the newest 13F-HR found, or list this filer's 13F-HR filings and their periods with secedgar_company_search ${listCall}.`
              : `List this filer's 13F-HR and 13F-NT filings and their periods with secedgar_company_search ${listCall}, then call this tool with a quarter one of its 13F-HR filings covers.`,
          },
          resolved_cik: match.cik,
          resolved_name: submissions.name,
          ...(newest && { latest_quarter: newest.quarter }),
        },
        { literals: retryCall ? [retryCall, listCall] : [listCall] },
      );
    }

    // Read beside the tables. A row SEC dates with no period waits for the cover page's.
    let tickerRead = filingMeta.reportDate
      ? readTickers(api, filingMeta.reportDate, callScope)
      : undefined;

    // The original's information table is required: a failure here fails the call.
    const originalTable = await readInfoTable(
      api,
      match.cik,
      filingMeta.accessionNumber,
      callScope,
    );
    switch (originalTable.kind) {
      case 'ok':
        break;
      case 'no_index':
        throw ctx.fail(
          'no_info_table',
          `Filing ${filingMeta.accessionNumber} index could not be fetched.`,
        );
      case 'no_document':
        throw ctx.fail(
          'no_info_table',
          `Filing ${filingMeta.accessionNumber} (filed ${filingMeta.filingDate}) has no XML information table among its documents, so its holdings cannot be parsed; the documents it does carry are listed in available_documents.`,
          {
            accession_number: filingMeta.accessionNumber,
            available_documents: originalTable.documents,
          },
        );
      case 'no_table':
        throw ctx.fail(
          'no_info_table',
          `Information table document '${originalTable.document}' could not be fetched.`,
        );
      case 'unparseable':
        throw ctx.fail(
          'no_info_table',
          `Failed to parse information table XML for filing ${filingMeta.accessionNumber}.`,
        );
    }

    // Pull reporting period and filing-manager name from the primary_doc.xml cover page.
    // The CIK resolver only knows names for ticker-listed entities, but most 13F filers
    // are investment managers that aren't listed — the cover page is the reliable source.
    const primaryXml = await api.tryGetFilingDocument(
      match.cik,
      filingMeta.accessionNumber,
      'primary_doc.xml',
      callScope,
    );
    const originalCover = primaryXml ? parseThirteenFCoverPage(primaryXml) : undefined;
    const filerName = originalCover?.filerName;
    const reportingPeriod = originalCover?.reportingPeriod;

    const original = toHoldingRows(
      originalTable.holdings,
      filingMeta.accessionNumber,
      filingMeta.filingDate,
    );

    /** Discovery is optional enrichment after the original is readable. Resume an
     * archive walk that found the original so later-filed amendments are included.
     * Every request shares the primary operation's failure budget and cancellation.
     */
    const amendmentPeriod = filingMeta.reportDate || reportingPeriod;
    tickerRead ??= readTickers(api, amendmentPeriod, callScope);
    const mainQuarter = await composeQuarterAmendments({
      api,
      archiveSource,
      cancelSignal: callScope.signal,
      cik: match.cik,
      discoveredRows,
      filingMeta,
      originalCover,
      original,
      period: amendmentPeriod,
      scope: callScope,
      submissions,
      walk,
    });
    const {
      amendments,
      amendmentSearchComplete,
      baseCover,
      blocked: disclosureBlocked,
      composed,
      composedCovers,
      omitting,
    } = mainQuarter;

    const positions = input.consolidate ? consolidatePositions(composed.rows) : composed.rows;
    const notApplied = amendments.filter((a) => a.applied_as === 'not_applied');

    // Optional cross-quarter comparison (#360).
    const { comparison, notices: comparisonNotices } =
      compareQuarter && comparedQuarterLabel
        ? await readQuarterComparison({
            api,
            archiveSource,
            callScope,
            cik: match.cik,
            compareQuarterEnd: compareQuarter.end,
            comparedQuarterLabel,
            discoveredRows,
            disclosureBlocked,
            mainPeriodEnd: periodEnd ?? amendmentPeriod,
            positions,
            submissions,
          })
        : { comparison: undefined, notices: [] };

    const { notice: tickerNotice, rows: allHoldings } =
      await tickerRead.applyTo<ComparedHoldingOut>(
        comparison ? comparison.holdings : positions,
        input.consolidate ? 'positions' : 'rows',
      );

    const amendmentNotice = [
      ...(amendments.length > 0
        ? [
            `Holdings and dataframe compose the original 13F-HR with its same-period amendments, applied in acceptance order: a RESTATEMENT replaces the rows, and NEW HOLDINGS adds to them or, when it repeats half the positions or more, replaces them. Amendments, newest filed first: ${amendments.map((a) => `${a.accession_number} (filed ${a.filing_date}, ${a.amendment_type}${a.amendment_type === 'UNAVAILABLE' ? `: ${a.unavailable_reason}` : ''}, ${a.applied_as})`).join('; ')}. Rows come from ${composed.accessions.join(', ')}, in that order.`,
          ]
        : []),
      ...(notApplied.length > 0
        ? [
            `Not applied, since the type or information table could not be read: ${notApplied.map((a) => a.accession_number).join(', ')} — inspect with secedgar_get_filing.`,
          ]
        : []),
      ...(!amendmentSearchComplete
        ? [
            `Amendment discovery is incomplete: the submissions archive search was bounded at ${ARCHIVE_PAGE_SCAN_CAP} pages or unavailable, or the report period is missing. Additional amendments may exist.`,
          ]
        : []),
    ].join(' ');

    // Register the full parsed position set to the canvas (the inline holdings list
    // is a preview capped at `limit`). Denormalize the filer/period metadata onto
    // every row so the dataframe self-joins across quarters and filers on cusip +
    // reporting_period without a separate lookup. Best-effort: a canvas failure
    // leaves the inline response intact.
    let dataset: { name: string; row_count: number; expires_at: string } | undefined;
    const bridge = getCanvasBridge();
    const hasStageableRows =
      allHoldings.length > 0 || (comparison !== undefined && comparison.exited.length > 0);
    if (bridge && hasStageableRows) {
      const baseMeta = {
        filer_cik: match.cik,
        filer_name: filerName ?? match.name ?? null,
        reporting_period: reportingPeriod ?? null,
        filing_date: filingMeta.filingDate,
        accession_number: filingMeta.accessionNumber,
      };
      const toStagedRow = (p: HoldingOut) => ({
        ...baseMeta,
        issuer_name: p.issuer_name,
        cusip: p.cusip ?? null,
        ticker: p.ticker ?? null,
        title_of_class: p.title_of_class ?? null,
        shares_or_principal_amount: p.shares_or_principal_amount ?? null,
        shares_or_principal_type: p.shares_or_principal_type ?? null,
        market_value_usd: p.market_value_usd ?? null,
        put_call: p.put_call ?? null,
        investment_discretion: p.investment_discretion ?? null,
        source_accession_numbers: p.source_accession_numbers,
      });
      const stagedRows = comparison
        ? [
            ...allHoldings.map((p) => ({
              ...toStagedRow(p),
              compared_reporting_period: comparison.reportingPeriod ?? null,
              compared_shares_or_principal_amount: p.compared_shares_or_principal_amount ?? null,
              compared_market_value_usd: p.compared_market_value_usd ?? null,
              status: comparison.matchedKeys.has(positionKey(p)) ? 'held' : 'new',
            })),
            ...comparison.exited.map((p) => ({
              ...toStagedRow(p),
              shares_or_principal_amount: null,
              market_value_usd: null,
              compared_reporting_period: comparison.reportingPeriod ?? null,
              compared_shares_or_principal_amount: p.shares_or_principal_amount ?? null,
              compared_market_value_usd: p.market_value_usd ?? null,
              status: 'exited',
            })),
          ]
        : allHoldings.map(toStagedRow);

      const registered = await bridge.registerDataframe(ctx, {
        rows: stagedRows,
        typeWhenAllNull: {
          shares_or_principal_amount: 'BIGINT',
          market_value_usd: 'BIGINT',
          ...(comparison && {
            compared_shares_or_principal_amount: 'BIGINT',
            compared_market_value_usd: 'BIGINT',
          }),
        },
        sourceTool: 'secedgar_get_institutional_holdings',
        queryParams: {
          company: input.company,
          cik: match.cik,
          quarter: input.quarter,
          ...(comparison && {
            compare_to: comparison.quarter,
            compared_accessions: comparison.accessions,
          }),
          consolidate: input.consolidate,
          accession_number: filingMeta.accessionNumber,
          composed_accessions: composed.accessions,
        },
      });
      if (registered) dataset = toDatasetField(registered);
    }

    // Offset paging over the whole ordered position list — the retrieval path for
    // rows past `limit` when no canvas is available to hold the full set (#94). The
    // information table is parsed whole, so slicing it is contiguous and stable.
    const pageEnd = input.offset + limit;
    const holdings = allHoldings.slice(input.offset, pageEnd);
    const exitedPage = comparison ? comparison.exited.slice(input.offset, pageEnd) : undefined;
    const maxPagedRows = comparison
      ? Math.max(allHoldings.length, comparison.exited.length)
      : allHoldings.length;
    const nextOffset = pageEnd < maxPagedRows ? pageEnd : undefined;
    const pageHasRows = holdings.length > 0 || (exitedPage?.length ?? 0) > 0;

    // One chain, because `notice` is last-wins across notice/truncated: each arm
    // composes the staged-dataframe pointer into its own string rather than
    // emitting a second notice that would clobber the first (#104). What limits the
    // holdings as an answer comes before how to page them.
    const notices = [
      // A caller that names a quarter asked for that period; one that names none asked for
      // the current holdings.
      !periodEnd && amendmentPeriod
        ? currencyNotice(discoveredRows, amendmentPeriod, amendmentSearchComplete)
        : undefined,
      combinationNotice(baseCover),
      omissionNotice(
        omitting.map((c) => c.accession),
        composedCovers
          .filter((c) => c.cover?.amendmentType === 'NEW HOLDINGS')
          .map((c) => c.accession),
      ),
      unitNotice(composed),
      optionNotice(composed.rows),
      tickerNotice,
      amendmentNotice || undefined,
      ...comparisonNotices,
    ].filter((n) => n !== undefined);
    if (!pageHasRows && input.offset > 0) {
      notices.push(
        `Offset (${input.offset}) is at or past the ${maxPagedRows} ${comparison ? 'positions and exited positions' : 'positions in this filing'}. Lower the offset to page back into the holdings.${dataset ? ` ${dataframeGuidance(dataset)}` : ''}`,
      );
    } else if (!pageHasRows) {
      notices.push(
        'The information table for this filing contained no holdings rows. This may be a 13F-NT (notice-only) filing or an amendment. Use secedgar_search_filings with forms=["13F-HR"] to find the correct filing.',
      );
    } else if (dataset) {
      notices.push(dataframeGuidance(dataset));
    } else if (nextOffset !== undefined) {
      const unit = input.consolidate ? 'positions' : 'rows';
      notices.push(
        comparison && exitedPage && exitedPage.length > 0
          ? `Showing ${holdings.length} of ${allHoldings.length} ${unit} and ${exitedPage.length} of ${comparison.exited.length} exited_positions; pass offset: ${nextOffset} to read the next page.`
          : `Showing ${holdings.length} of ${allHoldings.length} ${unit}; pass offset: ${nextOffset} to read the next page.`,
      );
    }
    if (pageHasRows && nextOffset !== undefined) {
      ctx.enrich.truncated({
        shown: holdings.length,
        cap: limit,
        ...(notices.length > 0 && { guidance: notices.join(' ') }),
      });
    } else if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Institutional holdings retrieved', {
      cik: match.cik,
      accessionNumber: filingMeta.accessionNumber,
      totalHoldings: original.rows.length,
      composedRows: composed.rows.length,
      composedAccessions: composed.accessions.length,
      totalPositions: positions.length,
      returned: holdings.length,
      ...(comparison && {
        comparedQuarter: comparison.quarter,
        comparedPositions: comparison.totalPositions,
        exitedPositions: comparison.exited.length,
      }),
      datasetName: dataset?.name,
    });

    return {
      filer_name: filerName ?? match.name ?? input.company,
      filer_cik: match.cik,
      reporting_period: reportingPeriod,
      filing_date: filingMeta.filingDate,
      accession_number: filingMeta.accessionNumber,
      report_type: baseCover?.reportType,
      other_managers_reporting: baseCover?.otherManagersReporting,
      confidential_omitted: omitting.length > 0 || baseCover?.confidentialOmitted,
      amendments: amendments.length > 0 ? amendments : undefined,
      amendment_search_complete: amendmentSearchComplete,
      composed_accessions: composed.accessions,
      total_holdings_in_filing: original.rows.length,
      total_holdings_composed: composed.rows.length,
      total_positions: input.consolidate ? positions.length : undefined,
      total_market_value_usd: totalValue(composed.rows),
      offset: input.offset,
      next_offset: nextOffset,
      holdings,
      ...(comparison && {
        compared_quarter: comparison.quarter,
        compared_reporting_period: comparison.reportingPeriod,
        compared_accessions: comparison.accessions,
        compared_total_positions: comparison.totalPositions,
        compared_total_market_value_usd: comparison.totalMarketValueUsd,
        exited_positions_total: comparison.exited.length,
        exited_positions: exitedPage,
      }),
      dataset,
    };
  },

  format: (result) => {
    const period = result.reporting_period ? ` (period: ${result.reporting_period})` : '';
    const countLine =
      result.total_positions !== undefined
        ? `Showing ${result.holdings.length} of ${result.total_positions} positions (consolidated from ${result.total_holdings_composed} info-table rows)`
        : `Showing ${result.holdings.length} of ${result.total_holdings_composed} info-table rows`;
    // Filer and issuer names and the class title render through escapeMarkdownInline, so a
    // CommonMark parse reads back the structuredContent value (#221).
    const lines: string[] = [
      `**13F-HR Holdings** — ${escapeMarkdownInline(result.filer_name)} (CIK ${result.filer_cik})`,
      `Filed: ${result.filing_date}${period} | Accession: ${result.accession_number}`,
      countLine,
      `Composed from: ${result.composed_accessions.join(', ')} (${result.total_holdings_composed} rows; original 13F-HR: ${result.total_holdings_in_filing})`,
    ];
    if (result.total_market_value_usd !== undefined) {
      lines.push(
        `Total market value, all rows: ${formatUsdWithExact(result.total_market_value_usd)}`,
      );
    }
    if (result.compared_quarter !== undefined) {
      const cmpPeriod = result.compared_reporting_period
        ? ` (period: ${result.compared_reporting_period})`
        : '';
      lines.push(`Compared to: ${result.compared_quarter}${cmpPeriod}`);
      if (result.compared_accessions) {
        lines.push(`Compared accessions: ${result.compared_accessions.join(', ')}`);
      }
      if (result.compared_total_positions !== undefined) {
        const cmpVal =
          result.compared_total_market_value_usd !== undefined
            ? ` | total market value: ${formatUsdWithExact(result.compared_total_market_value_usd)}`
            : '';
        lines.push(`Compared positions: ${result.compared_total_positions}${cmpVal}`);
      }
      if (result.exited_positions_total !== undefined) {
        lines.push(
          `Exited positions: showing ${result.exited_positions?.length ?? 0} of ${result.exited_positions_total}`,
        );
      }
    }
    if (result.report_type) lines.push(`Report type: ${escapeMarkdownInline(result.report_type)}`);
    if (result.other_managers_reporting) {
      const managers = result.other_managers_reporting.map((m) => {
        const ids = [m.cik && `CIK ${m.cik}`, m.file_number && `file ${m.file_number}`];
        const idText = ids.filter(Boolean).join(', ');
        return `${escapeMarkdownInline(m.name)}${idText && ` (${escapeMarkdownInline(idText)})`}`;
      });
      lines.push(`Other managers reporting: ${managers.join('; ')}`);
    }
    if (result.confidential_omitted !== undefined) {
      lines.push(`Positions confidentially omitted: ${result.confidential_omitted ? 'yes' : 'no'}`);
    }
    const exitedShown = result.exited_positions?.length ?? 0;
    lines.push(
      exitedShown > 0
        ? `Page offset: ${result.offset} (${result.holdings.length} holdings, ${exitedShown} exited shown)`
        : `Page offset: ${result.offset} (${result.holdings.length} shown)`,
    );
    for (const amendment of result.amendments ?? []) {
      lines.push(
        `Amendment: ${amendment.accession_number}, filed ${amendment.filing_date}, ${amendment.amendment_type}${amendment.amendment_type === 'UNAVAILABLE' ? ` (${amendment.unavailable_reason})` : ''} — applied as ${amendment.applied_as}${amendment.applied_as === 'not_applied' ? '; inspect with secedgar_get_filing' : ''}.`,
      );
    }
    if (result.amendment_search_complete !== undefined)
      lines.push(
        result.amendment_search_complete
          ? 'Amendment discovery complete within submissions coverage.'
          : 'Amendment discovery incomplete; additional amendments may exist.',
      );
    if (result.next_offset !== undefined) {
      lines.push(`Next offset: ${result.next_offset} — pass as offset to read the next page.`);
    }

    for (const h of result.holdings) {
      formatHoldingLines(h, lines);
      if (result.compared_quarter !== undefined) {
        const cmpParts: string[] = [];
        if (h.compared_shares_or_principal_amount !== undefined) {
          cmpParts.push(
            `${groupedDigits(h.compared_shares_or_principal_amount)} ${h.shares_or_principal_type ?? 'shares'}`,
          );
        }
        if (h.compared_market_value_usd !== undefined) {
          cmpParts.push(formatUsdWithExact(h.compared_market_value_usd));
        }
        lines.push(
          cmpParts.length > 0
            ? `Compared (${result.compared_quarter}): ${cmpParts.join(' | ')}`
            : `Compared (${result.compared_quarter}): no prior figures (new or unreported)`,
        );
      }
    }

    if (result.exited_positions && result.exited_positions.length > 0) {
      lines.push('');
      lines.push(
        `**Exited Positions** (held in ${result.compared_quarter ?? 'compared quarter'}, absent in primary quarter)`,
      );
      for (const exited of result.exited_positions) {
        formatHoldingLines(exited, lines);
      }
    }

    if (result.dataset) {
      const shownCount = result.holdings.length + (result.exited_positions?.length ?? 0);
      const note =
        result.dataset.row_count > shownCount
          ? ` — showing ${shownCount} of ${result.dataset.row_count} positions inline; full set on the dataframe`
          : '';
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${note} — query with secedgar_dataframe_query.`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_get_institutional_holdings` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createGetInstitutionalHoldingsTool(options: LimitClampOptions) {
  return withLimitClamps(getInstitutionalHoldingsTool, [holdingsLimit], options);
}
