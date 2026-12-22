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
  quarterOf,
} from '@/mcp-server/tools/calendar-quarter.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import { formatUsd, groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { entityIndexMatch, resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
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
import { getEdgarApiService, NAME_WORD_CHAR } from '@/services/edgar/edgar-api-service.js';
import { AND } from '@/services/edgar/fiscal-periods.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import {
  type HoldingRow,
  parseInfoTableXml,
  parseThirteenFCoverPage,
  type ThirteenFCoverPage,
} from '@/services/edgar/ownership-parser.js';
import {
  ARCHIVE_PAGE_SCAN_CAP,
  SubmissionsArchiveWalk,
} from '@/services/edgar/submissions-archive.js';
import type { CikMatch, FilingsRecent } from '@/services/edgar/types.js';

/** One holdings row as returned to the caller (post unit-normalization / consolidation). */
interface HoldingOut {
  cusip: string | undefined;
  investment_discretion: 'SOLE' | 'DFND' | 'OTR' | undefined;
  issuer_name: string;
  market_value_usd: number | undefined;
  put_call: 'Put' | 'Call' | undefined;
  shares_or_principal_amount: number | undefined;
  shares_or_principal_type: 'SH' | 'PRN' | undefined;
  /** Accessions the row came from, in application order — several once consolidated. */
  source_accession_numbers: string[];
  title_of_class: string | undefined;
}

/** Sum two optional numbers; undefined only when both are absent. */
function addMaybe(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return;
  return (a ?? 0) + (b ?? 0);
}

/**
 * Collapse info-table sub-lines into distinct positions, keyed by (CUSIP ?? issuer, class,
 * put/call). Sums market value and shares; drops `investment_discretion` — a per-sub-line
 * attribute with no meaning once managers/accounts are rolled up — and unions the source
 * accessions, so a position merged across an original and its amendment names both. Sorted
 * by value descending, so a small `limit` returns the largest distinct holdings.
 */
function consolidatePositions(rows: HoldingOut[]): HoldingOut[] {
  const byPosition = new Map<string, HoldingOut>();
  for (const r of rows) {
    const key = `${r.cusip ?? r.issuer_name}|${r.title_of_class ?? ''}|${r.put_call ?? ''}`;
    const existing = byPosition.get(key);
    if (existing) {
      existing.market_value_usd = addMaybe(existing.market_value_usd, r.market_value_usd);
      existing.shares_or_principal_amount = addMaybe(
        existing.shares_or_principal_amount,
        r.shares_or_principal_amount,
      );
      for (const accession of r.source_accession_numbers) {
        if (!existing.source_accession_numbers.includes(accession)) {
          existing.source_accession_numbers.push(accession);
        }
      }
    } else {
      byPosition.set(key, {
        ...r,
        investment_discretion: undefined,
        source_accession_numbers: [...r.source_accession_numbers],
      });
    }
  }
  return [...byPosition.values()].sort(
    (a, b) => (b.market_value_usd ?? 0) - (a.market_value_usd ?? 0),
  );
}

/**
 * Locate the information table XML document in a 13F filing. The holdings table is the
 * one XML document that is neither the cover page (`primary_doc.xml`) nor an index file —
 * its name varies (infotable.xml, form13fInfoTable.xml, or a numeric name like 53405.xml),
 * and the index `type` field carries only a display icon, so selection is name-based.
 */
function findInfoTableDocument(items: Array<{ name: string }>): string | undefined {
  const candidates = items.filter(
    (it) =>
      /\.xml$/i.test(it.name) &&
      it.name.toLowerCase() !== 'primary_doc.xml' &&
      !it.name.toLowerCase().includes('index'),
  );
  return (
    candidates.find((it) => /informationtable|infotable|form13f/i.test(it.name))?.name ??
    candidates[0]?.name
  );
}

/** Outcome of reading one filing's information table: the parsed rows, or the step that failed. */
type InfoTableRead =
  | { kind: 'ok'; holdings: HoldingRow[] }
  | { kind: 'no_index' }
  | { kind: 'no_document'; documents: string[] }
  | { kind: 'no_table'; document: string }
  | { kind: 'unparseable' };

/**
 * Read a 13F filing's information table: the index, the table document it names, and the
 * parse. Two requests. SEC failures other than a 404 throw from the service.
 */
async function readInfoTable(
  api: ReturnType<typeof getEdgarApiService>,
  cik: string,
  accession: string,
  scope: CallScope,
): Promise<InfoTableRead> {
  const index = await api.tryGetFilingIndex(cik, accession, scope);
  if (!index) return { kind: 'no_index' };
  const document = findInfoTableDocument(index.directory.item);
  if (!document) return { kind: 'no_document', documents: index.directory.item.map((i) => i.name) };
  const xml = await api.tryGetFilingDocument(cik, accession, document, scope);
  if (!xml) return { kind: 'no_table', document };
  try {
    return { kind: 'ok', holdings: parseInfoTableXml(xml).holdings };
  } catch {
    return { kind: 'unparseable' };
  }
}

/**
 * Normalize one accession's parsed rows to whole USD and tag them with their source. SEC's
 * 2022 Form 13F amendments (effective 2023-01-03) switched Information Table Column 4 from
 * thousands of dollars to whole dollars, and an amendment filed after that date reports whole
 * dollars even for a pre-2023 quarter, so the unit follows each accession's own filing date —
 * the literal compliance boundary, and always present (unlike the cover-page period).
 */
function toHoldingRows(
  holdings: HoldingRow[],
  accession: string,
  filingDate: string,
): HoldingOut[] {
  const scale = filingDate < '2023-01-03' ? 1000 : 1;
  return holdings.map((h) => ({
    issuer_name: h.issuer_name,
    title_of_class: h.title_of_class,
    cusip: h.cusip,
    market_value_usd: h.value_reported === undefined ? undefined : h.value_reported * scale,
    shares_or_principal_amount: h.shares_or_principal_amount,
    shares_or_principal_type: h.shares_or_principal_type,
    put_call: h.put_call,
    investment_discretion: h.investment_discretion,
    source_accession_numbers: [accession],
  }));
}

/**
 * Identity of a raw row for the NEW HOLDINGS containment test. Value is left out: its unit
 * changed at 2023-01-03, so a resubmitted row filed across that date differs only in scale.
 */
const rowIdentity = (r: HoldingOut) =>
  `${r.cusip ?? r.issuer_name}|${r.title_of_class ?? ''}|${r.put_call ?? ''}|${r.investment_discretion ?? ''}|${r.shares_or_principal_amount ?? ''}|${r.shares_or_principal_type ?? ''}`;

/**
 * True when `table` repeats every row of `composed`, counting duplicates. A NEW HOLDINGS
 * amendment should list only the added securities, but some filers resubmit the whole table
 * under that type (First Eagle's 2026-Q2 amendment repeats all 614 original rows plus 2);
 * appending it would double the portfolio, so it is applied as the restatement it is.
 */
function repeatsEveryRow(table: HoldingOut[], composed: HoldingOut[]): boolean {
  if (composed.length === 0) return false;
  const counts = new Map<string, number>();
  for (const r of table) counts.set(rowIdentity(r), (counts.get(rowIdentity(r)) ?? 0) + 1);
  for (const r of composed) {
    const left = counts.get(rowIdentity(r)) ?? 0;
    if (left === 0) return false;
    counts.set(rowIdentity(r), left - 1);
  }
  return true;
}

/** How a same-period amendment entered the composed holdings. */
type AppliedAs = z.infer<typeof amendmentIdentity>['applied_as'];

/** One filing in composition order: the original 13F-HR, or a same-period 13F-HR/A. */
interface CompositionStep {
  accession: string;
  /** `undefined` when the amendment's cover-page type could not be read. */
  kind: 'original' | 'RESTATEMENT' | 'NEW HOLDINGS' | undefined;
  row: ThirteenFRow;
  status: AppliedAs;
}

/**
 * Compose a quarter's holdings from its original 13F-HR and same-period amendments, in
 * acceptance order. A RESTATEMENT replaces everything composed before it (earlier NEW
 * HOLDINGS included), and the original counts as one: the base is the last restatement whose
 * table reads, walking back to the original, and nothing before it is read (`superseded`).
 * Each NEW HOLDINGS after the base is read and appended — or applied as a restatement when
 * its table repeats every composed row. An amendment whose type or table cannot be read is
 * `not_applied`; `readTable` returns undefined for it.
 */
async function composeHoldings(
  steps: CompositionStep[],
  originalRows: HoldingOut[],
  readTable: (step: CompositionStep) => Promise<HoldingOut[] | undefined>,
): Promise<{ accessions: string[]; rows: HoldingOut[] }> {
  let base = 0;
  let rows = originalRows;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i] as CompositionStep;
    if (step.kind === 'original') {
      base = i;
      break;
    }
    if (step.kind !== 'RESTATEMENT') continue;
    const table = await readTable(step);
    if (table) {
      base = i;
      rows = table;
      step.status = 'restatement';
      break;
    }
    step.status = 'not_applied';
  }
  for (const step of steps.slice(0, base)) if (!step.kind) step.status = 'not_applied';
  let applied = [steps[base] as CompositionStep];
  for (const step of steps.slice(base + 1)) {
    // A restatement past the base was tried in the backward pass and did not read.
    if (step.kind !== 'NEW HOLDINGS') {
      step.status = 'not_applied';
      continue;
    }
    const table = await readTable(step);
    if (!table) step.status = 'not_applied';
    else if (repeatsEveryRow(table, rows)) {
      for (const earlier of applied) if (earlier.kind !== 'original') earlier.status = 'superseded';
      applied = [step];
      rows = table;
      step.status = 'restatement';
    } else {
      applied.push(step);
      rows = [...rows, ...table];
      step.status = 'new_holdings';
    }
  }
  return { accessions: applied.map((s) => s.accession), rows };
}

/**
 * Periodic-report forms that mark an operating company (not an institutional manager).
 * A filer with any of these and no 13F-HR is misrouted here — the caller wants
 * secedgar_get_financials / secedgar_search_filings, not a 13F (#86).
 */
const OPERATING_COMPANY_FORMS = ['10-K', '10-K/A', '10-Q', '10-Q/A', '8-K', '8-K/A'];

/** The holdings report, and the notice a manager files instead when others report its holdings. */
const HOLDINGS_REPORT_FORM = '13F-HR';
const NOTICE_FORMS = new Set(['13F-NT', '13F-NT/A']);

/** One 13F-HR, 13F-HR/A or 13F-NT notice row from a submissions block. */
interface ThirteenFRow {
  /** EDGAR acceptance timestamp; empty when the block omits it. Orders same-day amendments. */
  acceptanceDateTime: string;
  accessionNumber: string;
  filingDate: string;
  form: string;
  reportDate: string;
}

const isReport = (row: ThirteenFRow) => row.form === HOLDINGS_REPORT_FORM;
const isNotice = (row: ThirteenFRow) => NOTICE_FORMS.has(row.form);

/**
 * Composition order: acceptance time, which separates two amendments filed the same day
 * (Advisors Asset Management's 2020-Q2 restatement and new-holdings amendment, 2026-08-27,
 * a minute apart), then filing date when a block lacks it, then accession. `amendmentNo`
 * is not a key — filers skip numbers.
 */
function compositionOrder(a: ThirteenFRow, b: ThirteenFRow): number {
  return (
    (a.acceptanceDateTime || a.filingDate).localeCompare(b.acceptanceDateTime || b.filingDate) ||
    a.filingDate.localeCompare(b.filingDate) ||
    a.accessionNumber.localeCompare(b.accessionNumber)
  );
}

/**
 * Zip a submissions block (the recent window or an archive page) into its 13F-HR,
 * 13F-HR/A and 13F-NT notice rows, newest filed first. Read off the submissions fetch the
 * tool already holds, which also feeds the 404 handling (#76) and the operating-company
 * classification (#86).
 */
function thirteenFRows(block: FilingsRecent): ThirteenFRow[] {
  const out: ThirteenFRow[] = [];
  for (let i = 0; i < block.form.length; i++) {
    const form = block.form[i] ?? '';
    if (form !== HOLDINGS_REPORT_FORM && form !== '13F-HR/A' && !NOTICE_FORMS.has(form)) continue;
    out.push({
      acceptanceDateTime: block.acceptanceDateTime?.[i] ?? '',
      accessionNumber: block.accessionNumber[i] ?? '',
      filingDate: block.filingDate[i] ?? '',
      form,
      reportDate: block.reportDate[i] ?? '',
    });
  }
  return out;
}

/** The newest-filed 13F-HR and 13F-NT for one period among `rows`. */
function forPeriod(rows: ThirteenFRow[], periodEnd: string) {
  const inPeriod = rows.filter((r) => r.reportDate === periodEnd);
  return {
    report: inPeriod.find(isReport),
    notice: inPeriod.find(isNotice),
  };
}

/**
 * The row for the latest period, the latest filed on a tie. Filing order alone is no guide: a
 * manager can file years of old quarters in one day, after its current report (#330). A row
 * whose period SEC lists as blank ranks below every dated one.
 */
function latestPeriod(rows: ThirteenFRow[]): ThirteenFRow | undefined {
  let latest: ThirteenFRow | undefined;
  for (const row of rows) {
    if (
      !latest ||
      (row.reportDate.localeCompare(latest.reportDate) || compositionOrder(row, latest)) > 0
    ) {
      latest = row;
    }
  }
  return latest;
}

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

/** SEC lookup failures that can leave optional disclosure unavailable. */
function optionalLookupFailure(err: unknown): err is McpError {
  return (
    err instanceof McpError &&
    [
      JsonRpcErrorCode.ServiceUnavailable,
      JsonRpcErrorCode.Timeout,
      JsonRpcErrorCode.Forbidden,
      JsonRpcErrorCode.RateLimited,
      JsonRpcErrorCode.NotFound,
    ].includes(err.code)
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
    'Read an institutional manager\'s 13F-HR information table for a quarter. company is the filer: a 10-digit CIK, ticker, or name; names outside the ticker file use EDGAR entity search, and ambiguous names return candidates. For managers holding an issuer, use secedgar_find_holders and pass its filer_cik here. Positions carry issuer, CUSIP, shares, whole-USD market value, option designation, and the accessions they came from. Same-period 13F-HR/A amendments are composed in acceptance order: a RESTATEMENT replaces the rows, a NEW HOLDINGS amendment adds its rows, and each amendment reports how it was applied. By default, sub-lines consolidate into positions sorted by value; consolidate=false preserves raw filing order, each filing\'s rows after the last. Page with limit, offset and returned next_offset. When canvas is available, the full composed positions are staged as df_<id>: inspect with secedgar_dataframe_describe, then aggregate or join on cusip + reporting_period with secedgar_dataframe_query. Managers below $100M in 13(f) securities may not file. Use secedgar_search_filings with forms=["13F-HR"] for broader search.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'invalid_quarter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The quarter input is not "YYYY-QN" with N from 1 to 4',
      recovery:
        'Pass quarter as "YYYY-QN" with N from 1 to 4 (e.g. "2025-Q4"), or omit it for the newest 13F-HR.',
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
    quarter: z
      .string()
      .optional()
      .describe(
        'Quarter, "YYYY-QN" (e.g. "2025-Q4"), matched against each 13F-HR\'s period of report; Q4 2025 is filed about Jan–Mar 2026. Omit for the latest in the recent submissions window, flagged when out of date; older ones are read from the archive. A quarter covered by a 13F-NT notice fails, naming it.',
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
    offset: z.number().describe('Row the returned page starts at, 0-based.'),
    next_offset: z
      .number()
      .optional()
      .describe('Offset for the next page. Absent on the last page.'),
    holdings: z
      .array(
        z
          .object({
            issuer_name: z.string().describe('Name of the issuer whose securities are held.'),
            title_of_class: z
              .string()
              .optional()
              .describe('Security class (COM, CL A, ETF). Absent if unreported.'),
            cusip: z.string().optional().describe('CUSIP. Absent if unreported.'),
            market_value_usd: z
              .number()
              .optional()
              .describe(
                'Whole USD at report date; values filed before 2023-01-03 scaled from thousands. Absent if unreported.',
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
              .describe(
                'SOLE sole, DFND shared/advised, OTR other. Absent if unreported or consolidated.',
              ),
            source_accession_numbers: z
              .array(z.string())
              .describe('Accessions the row came from, in application order.'),
          })
          .describe('One row from the 13F information table.'),
      )
      .describe(
        '`limit` rows from `offset`: positions by value when consolidate=true, else raw rows in application order.',
      ),
    dataset: datasetSchema
      .optional()
      .describe(
        'Composed positions, shaped by consolidate; join on cusip + reporting_period. Absent without canvas or holdings.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Report currency and completeness, amendment composition, discovery, paging, and dataframe guidance.',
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
    const periodEnd = quarter?.end;

    // Resolve entity to CIK. Ticker/CIK/name go through the ticker cache first; on a
    // name miss, fall back to EFTS entity-autocomplete, which resolves any EDGAR filer —
    // institutional managers, trusts, individuals — that company_tickers.json can never
    // contain (#73). Non-US listing codes and inputs with no letter or digit skip EFTS,
    // and a single hit carries its `resolvedAs` reading via `entityIndexMatch` (#314).
    const resolved = await api.resolveCik(input.company, callScope);
    const localCandidates = Array.isArray(resolved) ? resolved : [resolved];
    let candidates: readonly CikMatch[] = localCandidates;
    let entityTotal: { relation: string; value: number } | undefined;
    let note: string | undefined;
    if (localCandidates.length === 0) {
      const trimmed = input.company.trim();
      note = nonUsListingNote(trimmed);
      if (!note && NAME_WORD_CHAR.test(trimmed)) {
        const entitySearch = await api.resolveEntityByName(trimmed, callScope);
        entityTotal = entitySearch.total;
        const [onlyHit] = entitySearch.matches;
        candidates =
          entitySearch.matches.length === 1 && onlyHit
            ? [entityIndexMatch(trimmed, onlyHit)]
            : entitySearch.matches;
      }
    }

    // Several filers match this name (the ticker cache returned multiple, or EFTS
    // returned distinct entities sharing a legal name) — list them for disambiguation
    // by CIK, never auto-resolve to the top hit (#73). EFTS returns its first 10 hits
    // and counts the rest in its own total, a floor when `relation` is `gte` (#230).
    if (candidates.length > 1) {
      const { shown, showing, data } = ambiguousMatches(candidates, {
        total: entityTotal && {
          count: entityTotal.value,
          lowerBound: entityTotal.relation === 'gte',
        },
      });
      const list = shown.map((c) => `${c.cik}${c.name ? ` (${c.name})` : ''}`).join(', ');
      throw ctx.fail(
        'ambiguous_entity',
        `'${input.company}' matches multiple EDGAR entities: ${list}. Retry with the exact 10-digit CIK.${showing}`,
        data,
      );
    }
    const [match] = candidates;
    if (!match) {
      throw ctx.fail(
        'company_not_found',
        `Entity '${input.company}' not found.${note ? ` ${note}` : ''}`,
      );
    }
    if (match.reading) ctx.enrich({ resolvedAs: match.reading });

    // Bare-CIK fallback: a numeric CIK absent from the ticker cache resolves to { cik }
    // with no name/ticker. getSubmissions 404s for a CIK with no submissions feed — a
    // filer/transmitter CIK (e.g. an accession-number prefix), not a registrant.
    const isBareCikFallback = !match.name && !match.ticker;

    // One submissions read feeds both the bare-CIK 404 recovery (#76) and
    // operating-company classification (#86).
    let submissions: Awaited<ReturnType<typeof api.getSubmissions>>;
    try {
      submissions = await api.getSubmissions(match.cik, callScope);
    } catch (err) {
      if (isBareCikFallback && err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        ctx.log.debug('CIK has no submissions feed', { cik: match.cik });
        throw ctx.fail(
          'company_not_found',
          `No 13F filer found for CIK ${match.cik}. If this looks like an accession-number prefix, it's the filer/agent, not the issuer — use secedgar_company_search to find the institution.`,
        );
      }
      // A cache-hit or name-resolved match that 404s signals an EDGAR-side problem, not
      // a bad query — propagate unchanged, same reasoning as #55.
      throw err;
    }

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
          api,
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
        // entity filing 10-K/10-Q/8-K is an operating company, not an institutional
        // manager — route the caller to the tools that fit. Use the submissions identity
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

    const originalRows = toHoldingRows(
      originalTable.holdings,
      filingMeta.accessionNumber,
      filingMeta.filingDate,
    );

    /** Discovery is optional enrichment after the original is readable. Resume an
     * archive walk that found the original so later-filed amendments are included.
     * Every request shares the primary operation's failure budget and cancellation.
     */
    const amendmentPeriod = filingMeta.reportDate || reportingPeriod;
    let amendmentSearchComplete = Boolean(amendmentPeriod);
    let disclosureBlocked = false;
    if (amendmentPeriod) {
      walk ??= new SubmissionsArchiveWalk(
        api,
        submissions,
        { filedAfter: amendmentPeriod, order: 'oldest-first' },
        callScope,
      );
      try {
        for await (const { block } of walk) discoveredRows.push(...thirteenFRows(block));
        amendmentSearchComplete = !walk.truncated;
      } catch (err) {
        callScope.signal.throwIfAborted();
        if (!optionalLookupFailure(err)) throw err;
        amendmentSearchComplete = false;
        disclosureBlocked =
          err.code === JsonRpcErrorCode.RateLimited || callScope.remainingMs === 0;
      }
    }
    const samePeriod = [
      ...new Map(
        discoveredRows
          .filter(
            (r) => r.form === '13F-HR/A' && amendmentPeriod && r.reportDate === amendmentPeriod,
          )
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
      if (!disclosureBlocked) {
        try {
          const header = await api.tryGetFilingDocument(
            match.cik,
            amendment.accessionNumber,
            'primary_doc.xml',
            callScope,
          );
          if (header) cover = parseThirteenFCoverPage(header);
          unavailableReason = header ? 'unreadable_header' : 'missing_header';
        } catch (err) {
          callScope.signal.throwIfAborted();
          if (!optionalLookupFailure(err)) throw err;
          unavailableReason = 'lookup_failed';
          disclosureBlocked =
            err.code === JsonRpcErrorCode.RateLimited || callScope.remainingMs === 0;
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

    // Compose the quarter. Each amendment table read is two more requests (index and
    // table) on the same CallScope; a 429 or a spent failure budget stops further reads,
    // as it stops the cover reads above, and a caller cancel still fails the call.
    const original: CompositionStep = {
      accession: filingMeta.accessionNumber,
      kind: 'original',
      row: filingMeta,
      status: 'superseded',
    };
    const steps = [original, ...entries.map((e) => e.step)].sort((a, b) =>
      compositionOrder(a.row, b.row),
    );
    const composed = await composeHoldings(steps, originalRows, async (step) => {
      if (disclosureBlocked) return;
      try {
        const read = await readInfoTable(api, match.cik, step.accession, callScope);
        // An amendment exists to change rows: an empty table is unreadable, never a
        // restatement that blanks the quarter.
        if (read.kind !== 'ok' || read.holdings.length === 0) return;
        return toHoldingRows(read.holdings, step.accession, step.row.filingDate);
      } catch (err) {
        callScope.signal.throwIfAborted();
        if (!optionalLookupFailure(err)) throw err;
        disclosureBlocked =
          err.code === JsonRpcErrorCode.RateLimited || callScope.remainingMs === 0;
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

    // What the composed filings say the table leaves out (#336). The first one is the base, the
    // original or the last applied restatement, and it answers for the report; an omission in
    // any of them leaves the composed holdings short.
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
    const positions = input.consolidate ? consolidatePositions(composed.rows) : composed.rows;
    const notApplied = amendments.filter((a) => a.applied_as === 'not_applied');

    const amendmentNotice = [
      ...(amendments.length > 0
        ? [
            `Holdings and dataframe compose the original 13F-HR with its same-period amendments, applied in acceptance order: a RESTATEMENT replaces the rows, NEW HOLDINGS adds them. Amendments, newest filed first: ${amendments.map((a) => `${a.accession_number} (filed ${a.filing_date}, ${a.amendment_type}${a.amendment_type === 'UNAVAILABLE' ? `: ${a.unavailable_reason}` : ''}, ${a.applied_as})`).join('; ')}. Rows come from ${composed.accessions.join(', ')}, in that order.`,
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
    if (bridge && positions.length > 0) {
      const registered = await bridge.registerDataframe(ctx, {
        rows: positions.map((p) => ({
          filer_cik: match.cik,
          filer_name: filerName ?? match.name ?? null,
          reporting_period: reportingPeriod ?? null,
          filing_date: filingMeta.filingDate,
          accession_number: filingMeta.accessionNumber,
          issuer_name: p.issuer_name,
          cusip: p.cusip ?? null,
          title_of_class: p.title_of_class ?? null,
          shares_or_principal_amount: p.shares_or_principal_amount ?? null,
          shares_or_principal_type: p.shares_or_principal_type ?? null,
          market_value_usd: p.market_value_usd ?? null,
          put_call: p.put_call ?? null,
          investment_discretion: p.investment_discretion ?? null,
          source_accession_numbers: p.source_accession_numbers,
        })),
        typeWhenAllNull: { shares_or_principal_amount: 'BIGINT', market_value_usd: 'BIGINT' },
        sourceTool: 'secedgar_get_institutional_holdings',
        queryParams: {
          company: input.company,
          cik: match.cik,
          quarter: input.quarter,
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
    const holdings = positions.slice(input.offset, pageEnd);
    const nextOffset = pageEnd < positions.length ? pageEnd : undefined;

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
      amendmentNotice || undefined,
    ].filter((n) => n !== undefined);
    if (holdings.length === 0 && input.offset > 0) {
      notices.push(
        `Offset (${input.offset}) is at or past the ${positions.length} positions in this filing. ` +
          `Lower the offset to page back into the holdings.` +
          (dataset ? ` ${dataframeGuidance(dataset)}` : ''),
      );
    } else if (holdings.length === 0) {
      notices.push(
        `The information table for this filing contained no holdings rows. ` +
          `This may be a 13F-NT (notice-only) filing or an amendment. ` +
          `Use secedgar_search_filings with forms=["13F-HR"] to find the correct filing.`,
      );
    } else if (dataset) {
      notices.push(dataframeGuidance(dataset));
    }
    if (holdings.length > 0 && nextOffset !== undefined) {
      ctx.enrich.truncated({
        shown: holdings.length,
        cap: limit,
        ...(notices.length > 0 && { guidance: notices.join(' ') }),
      });
    } else if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Institutional holdings retrieved', {
      cik: match.cik,
      accessionNumber: filingMeta.accessionNumber,
      totalHoldings: originalRows.length,
      composedRows: composed.rows.length,
      composedAccessions: composed.accessions.length,
      totalPositions: positions.length,
      returned: holdings.length,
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
      total_holdings_in_filing: originalRows.length,
      total_holdings_composed: composed.rows.length,
      total_positions: input.consolidate ? positions.length : undefined,
      offset: input.offset,
      next_offset: nextOffset,
      holdings,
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
    lines.push(`Page offset: ${result.offset} (${result.holdings.length} shown)`);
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
      lines.push('');
      const valueStr =
        h.market_value_usd !== undefined
          ? `${formatUsd(h.market_value_usd)} (${formatUsd(h.market_value_usd, 'exact')})`
          : 'value N/A';
      const sharesStr =
        h.shares_or_principal_amount !== undefined
          ? `${groupedDigits(h.shares_or_principal_amount)} ${h.shares_or_principal_type ?? 'shares'}`
          : 'shares N/A';
      const putCallStr = h.put_call ? ` [${h.put_call}]` : '';
      const cusipStr = h.cusip ? ` CUSIP ${h.cusip}` : '';
      const classStr = h.title_of_class ? ` (${escapeMarkdownInline(h.title_of_class)})` : '';
      const discStr = h.investment_discretion ? ` | discretion: ${h.investment_discretion}` : '';

      lines.push(`**${escapeMarkdownInline(h.issuer_name)}**${classStr}${cusipStr}${putCallStr}`);
      lines.push(
        `${sharesStr} | ${valueStr}${discStr} | source: ${h.source_accession_numbers.join(', ')}`,
      );
    }

    if (result.dataset) {
      const note =
        result.dataset.row_count > result.holdings.length
          ? ` — showing ${result.holdings.length} of ${result.dataset.row_count} positions inline; full set on the dataframe`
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
