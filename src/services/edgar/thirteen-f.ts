/**
 * @fileoverview The holdings of one 13F quarter: picks a manager's 13F filings out of its
 * submissions rows, reads their information tables in whole USD, and composes the original
 * 13F-HR with its same-period amendments (#198).
 * @module services/edgar/thirteen-f
 */

import type { CallScope } from './call-scope.js';
import type { getEdgarApiService } from './edgar-api-service.js';
import { type HoldingRow, parseInfoTableXml } from './ownership-parser.js';
import type { FilingsRecent } from './types.js';

/** One holdings row in whole USD: a table row, or a position consolidated from several. */
export interface HoldingOut {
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

/** Summed `market_value_usd` of `rows`; undefined when none reports a value. */
export const totalValue = (rows: HoldingOut[]) =>
  rows.reduce<number | undefined>((sum, r) => addMaybe(sum, r.market_value_usd), undefined);

/**
 * Position identity key shared by sub-line consolidation and cross-quarter comparison:
 * `(CUSIP ?? issuer_name, title_of_class, put_call)`. Stock splits, CUSIP changes, and
 * class-title renames change the key and therefore appear as an exit plus a new position.
 */
export const positionKey = (
  r: Pick<HoldingOut, 'cusip' | 'issuer_name' | 'title_of_class' | 'put_call'>,
): string => `${r.cusip ?? r.issuer_name}|${r.title_of_class ?? ''}|${r.put_call ?? ''}`;

/**
 * Collapse info-table sub-lines into distinct positions, keyed by {@link positionKey}.
 * Sums market value and shares; drops `investment_discretion` — a per-sub-line
 * attribute with no meaning once managers/accounts are rolled up — and unions the source
 * accessions, so a position merged across an original and its amendment names both. Sorted
 * by value descending, so a small `limit` returns the largest distinct holdings.
 */
export function consolidatePositions(rows: HoldingOut[]): HoldingOut[] {
  const byPosition = new Map<string, HoldingOut>();
  for (const r of rows) {
    const key = positionKey(r);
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

/** One consolidated primary-quarter holding paired with its comparison-quarter values. */
export interface ComparedHoldingOut extends HoldingOut {
  compared_market_value_usd?: number | undefined;
  compared_shares_or_principal_amount?: number | undefined;
}

/** Result of matching a primary quarter's consolidated positions against a comparison quarter. */
export interface QuarterComparison {
  exited: HoldingOut[];
  holdings: ComparedHoldingOut[];
  /** {@link positionKey} values present in both quarters. */
  matchedKeys: ReadonlySet<string>;
}

/**
 * Match consolidated `current` positions against consolidated `prior` positions on
 * {@link positionKey}. Matched rows carry the prior quarter's shares and market value
 * (omitted when new or unreported); positions held in `prior` and absent in `current`
 * are returned in `exited`, sorted by `market_value_usd` descending.
 */
export function comparePositions(
  current: readonly HoldingOut[],
  prior: readonly HoldingOut[],
): QuarterComparison {
  const priorByKey = new Map<string, HoldingOut>();
  for (const row of prior) priorByKey.set(positionKey(row), row);

  const matchedKeys = new Set<string>();
  const holdings: ComparedHoldingOut[] = current.map((row) => {
    const key = positionKey(row);
    const prev = priorByKey.get(key);
    if (!prev) return row;
    matchedKeys.add(key);
    return {
      ...row,
      ...(prev.shares_or_principal_amount !== undefined && {
        compared_shares_or_principal_amount: prev.shares_or_principal_amount,
      }),
      ...(prev.market_value_usd !== undefined && {
        compared_market_value_usd: prev.market_value_usd,
      }),
    };
  });

  const exited = prior
    .filter((row) => !matchedKeys.has(positionKey(row)))
    .sort((a, b) => (b.market_value_usd ?? 0) - (a.market_value_usd ?? 0));

  return { holdings, exited, matchedKeys };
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

const OPEN_INFO_TABLE = /<(?:([^\s<>/:]+):)?informationTable(?=[\s/>])/i;

/**
 * True when `xml` contains a complete `<...informationTable>` root element — either self-closing
 * (`<informationTable/>`) or paired with a matching closing `</...informationTable>` tag after
 * the opening tag (#360). Rejects non-13F documents and truncated HTTP 200 XML bodies cut off
 * mid-table in linear time.
 */
export function hasCompleteInfoTable(xml: string): boolean {
  const open = OPEN_INFO_TABLE.exec(xml);
  if (!open) return false;
  const afterName = open.index + open[0].length;
  const openEnd = xml.indexOf('>', afterName);
  if (openEnd === -1) return false;
  const nextLt = xml.indexOf('<', afterName);
  if (nextLt !== -1 && nextLt < openEnd) return false;
  if (xml[openEnd - 1] === '/') return true;

  const expectedPrefix = open[1]?.toLowerCase();
  const closePattern = /<\/(?:([^\s<>/:]+):)?informationTable\s*>/gi;
  closePattern.lastIndex = openEnd + 1;
  for (let close = closePattern.exec(xml); close; close = closePattern.exec(xml)) {
    if (close[1]?.toLowerCase() === expectedPrefix) return true;
  }
  return false;
}

/**
 * Read a 13F filing's information table: the index, the table document it names, and the
 * parse. Two requests. SEC failures other than a 404 throw from the service.
 */
export async function readInfoTable(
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
  // The parser never throws, so a non-13F document or a truncated XML body would silently parse
  // as empty or partial rows (#360).
  if (!hasCompleteInfoTable(xml)) return { kind: 'unparseable' };
  return { kind: 'ok', holdings: parseInfoTableXml(xml).holdings };
}

/**
 * Normalize one accession's parsed rows to whole USD and tag them with their source. SEC's
 * 2022 Form 13F amendments (effective 2023-01-03) switched Information Table Column 4 from
 * thousands of dollars to whole dollars, and an amendment filed after that date reports whole
 * dollars even for a pre-2023 quarter, so the unit follows each accession's own filing date —
 * the literal compliance boundary, and always present (unlike the cover-page period).
 */
export function toHoldingRows(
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
type AppliedAs = 'restatement' | 'new_holdings' | 'superseded' | 'not_applied';

/** One filing in composition order: the original 13F-HR, or a same-period 13F-HR/A. */
export interface CompositionStep {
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
export async function composeHoldings(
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

/** The holdings report, and the notice a manager files instead when others report its holdings. */
const HOLDINGS_REPORT_FORM = '13F-HR';
const NOTICE_FORMS = new Set(['13F-NT', '13F-NT/A']);

/** One 13F-HR, 13F-HR/A or 13F-NT notice row from a submissions block. */
export interface ThirteenFRow {
  /** EDGAR acceptance timestamp; empty when the block omits it. Orders same-day amendments. */
  acceptanceDateTime: string;
  accessionNumber: string;
  filingDate: string;
  form: string;
  reportDate: string;
}

export const isReport = (row: ThirteenFRow) => row.form === HOLDINGS_REPORT_FORM;
export const isNotice = (row: ThirteenFRow) => NOTICE_FORMS.has(row.form);

/**
 * Composition order: acceptance time, which separates two amendments filed the same day
 * (Advisors Asset Management's 2020-Q2 restatement and new-holdings amendment, 2026-08-27,
 * a minute apart), then filing date when a block lacks it, then accession. `amendmentNo`
 * is not a key — filers skip numbers.
 */
export function compositionOrder(a: ThirteenFRow, b: ThirteenFRow): number {
  return (
    (a.acceptanceDateTime || a.filingDate).localeCompare(b.acceptanceDateTime || b.filingDate) ||
    a.filingDate.localeCompare(b.filingDate) ||
    a.accessionNumber.localeCompare(b.accessionNumber)
  );
}

/**
 * Zip a submissions block (the recent window or an archive page) into its 13F-HR,
 * 13F-HR/A and 13F-NT notice rows, newest filed first.
 */
export function thirteenFRows(block: FilingsRecent): ThirteenFRow[] {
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
export function forPeriod(rows: ThirteenFRow[], periodEnd: string) {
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
export function latestPeriod(rows: ThirteenFRow[]): ThirteenFRow | undefined {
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
