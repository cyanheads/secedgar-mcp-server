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
  /** The ticker its CUSIP had in the quarter, once looked up: a 13F table states none (#373). */
  ticker?: string;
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

/** The day Form 13F's values changed from thousands of dollars to whole dollars. */
const WHOLE_DOLLARS_FROM = '2023-01-03';

/**
 * A class that is no share: a warrant or right, as titles abbreviate them (`*W EXP 07/31/202`, `WTS`,
 * `RIGHT`), or an option named here instead of in the put/call column.
 */
const NOT_A_SHARE = /\*W|\bW EXP|\bW(?:ARRAN)?TS?\b|\bRIGHTS?\b|\bRTS?\b|^(?:PUT|CALL)S?$/i;

/** The figures of one information table row that say what unit its value is in. */
export type FiledFigures = Pick<
  HoldingRow,
  | 'put_call'
  | 'shares_or_principal_amount'
  | 'shares_or_principal_type'
  | 'title_of_class'
  | 'value_reported'
>;

/**
 * The price a row puts on one share, as filed. `undefined` for a row that prices none: options,
 * principal, a missing or zero figure, and warrants and rights, which trade for cents. A dealer
 * holding little else (Clear Street Derivatives, 2025-Q2) prices most of its table under a
 * dollar and files in dollars.
 */
export function filedSharePrice(row: FiledFigures): number | undefined {
  const { shares_or_principal_amount: shares, value_reported: value } = row;
  if (row.shares_or_principal_type !== 'SH' || row.put_call || !shares || !value) return;
  return NOT_A_SHARE.test(row.title_of_class ?? '') ? undefined : value / shares;
}

/** The fewest share prices a table's unit is read from. */
const MIN_PRICES = 5;

/** The price `share` of the way up `prices`, by nearest rank. */
function percentile(prices: readonly number[], share: number): number {
  const sorted = Float64Array.from(prices).sort();
  return sorted[Math.ceil(sorted.length * share) - 1] as number;
}

/**
 * Whether a filing's values are in thousands of dollars. The form asked for thousands before
 * 2023-01-03 and asks for whole dollars since. Some filings give the other unit, which shows in
 * `sharePrices` ({@link filedSharePrice}) once there are five.
 *
 * Since 2023 (19% of filings in its first quarter, about 4% by 2026): a portfolio whose median share
 * is under $0.75 and whose 90th percentile is under $1.50 is not one filed in dollars. Against market
 * prices in eight data sets from 2023 to 2026, this finds 94 to 96% of the filings in thousands and
 * reads none of the 65,672 in dollars as one. It misses tables with fewer than five prices, small
 * ones where a tenth of the rows are shares worth over $1,500, and tables that mix units. It also
 * catches the rare table with its value and share columns swapped, whose figures are wrong either way.
 *
 * Before 2023 (2% of filings): in thousands, a median of $3 would put half the rows at $3,000 a share
 * or more. In four quarters of 2016 and 2019 this finds all 309 filings in dollars with five prices
 * and none of the 19,056 in thousands, where even holders of Berkshire's class A come no closer than a
 * quarter of their rows. It also takes five that fit neither unit and are nearer dollars. Four of the
 * 309 give share counts in thousands as well, which no price shows; each filer replaced its own.
 *
 * One price is enough for an amendment when `amendsThousands`, the reading of the table it amends, is
 * the unit the form didn't ask for. Its own prices still decide, since a filer can change units in
 * between: of 15 such amendments, 6 are in dollars beside a table in thousands.
 */
export function filedInThousands(
  sharePrices: readonly number[],
  filingDate: string,
  amendsThousands?: boolean,
): boolean {
  const owesThousands = filingDate < WHOLE_DOLLARS_FROM;
  const amendsOtherUnit = amendsThousands === !owesThousands;
  if (sharePrices.length < (amendsOtherUnit ? 1 : MIN_PRICES)) return owesThousands;
  const median = percentile(sharePrices, 0.5);
  return owesThousands ? median < 3 : median < 0.75 && percentile(sharePrices, 0.9) < 1.5;
}

/** One filing's information table in whole USD. */
export interface FiledTable {
  /** The median price of a share as filed, when that is why a filing that owed thousands was read as whole dollars. */
  dollarsPrice?: number;
  rows: HoldingOut[];
  /** Whether the values were read as thousands of dollars, and scaled. */
  thousands: boolean;
  /** The same as `dollarsPrice`, when that is why a filing that owed whole dollars was read as thousands of them. */
  thousandsPrice?: number;
}

/**
 * Normalize one accession's parsed rows to whole USD and tag them with their source. The unit
 * follows each accession's own filing date, which is always present (unlike the cover-page
 * period), unless its prices show it gave the other one ({@link filedInThousands}): an amendment
 * filed since 2023-01-03 reports whole dollars even for an older quarter. `amends` is the table a NEW
 * HOLDINGS amendment adds to.
 */
export function toHoldingRows(
  holdings: HoldingRow[],
  accession: string,
  filingDate: string,
  amends?: FiledTable,
): FiledTable {
  const prices = holdings.map(filedSharePrice).filter((price) => price !== undefined);
  const thousands = filedInThousands(prices, filingDate, amends?.thousands);
  const scale = thousands ? 1000 : 1;
  const rows = holdings.map((h) => ({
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
  if (thousands === filingDate < WHOLE_DOLLARS_FROM) return { rows, thousands };
  const median = percentile(prices, 0.5);
  return {
    rows,
    thousands,
    ...(thousands ? { thousandsPrice: median } : { dollarsPrice: median }),
  };
}

/**
 * Whether a NEW HOLDINGS amendment repeats the holdings it amends, so that it replaces them. One
 * should list only the added securities, but about half resubmit the whole table under that type,
 * and appending those doubles the portfolio. A repeat shares at least half of the composed
 * positions, by security and kind whatever the amounts, or has the same total value to the
 * dollar: GFS Advisors' 2026-Q1 amendment moved every value to its right CUSIP, so it shares only
 * 62 of 159 positions. In the 266 such amendments of four data sets from 2025 and 2026, additions
 * share at most 42% and every other repeat at least 51%. The line is less clean in older ones: three
 * from early 2019 share 9 to 22% and are added, though they look like replacements.
 */
export function repeatsTable(table: {
  composedPositions: number;
  sameTotalValue: boolean;
  sharedPositions: number;
}): boolean {
  if (table.composedPositions === 0) return false;
  return table.sameTotalValue || table.sharedPositions * 2 >= table.composedPositions;
}

/** A position for {@link repeatsTable}: the security, whether shares or principal, and any option on it. */
const amendedPosition = (r: HoldingOut) =>
  `${(r.cusip ?? r.issuer_name).toUpperCase()}|${r.shares_or_principal_type ?? ''}|${r.put_call ?? ''}`;

const amountsByPosition = (rows: readonly HoldingOut[]) => {
  const amounts = new Map<string, number>();
  for (const r of rows) {
    const key = amendedPosition(r);
    amounts.set(key, (amounts.get(key) ?? 0) + (r.shares_or_principal_amount ?? 0));
  }
  return amounts;
};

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

/** A composed filing whose values were read in the unit its filing date didn't ask for, and its median share price as filed. */
type UnexpectedUnit = { accession: string; price: number };

/** A quarter's holdings from every filing that counts towards them. */
export interface ComposedHoldings {
  /** The filings the rows come from, in the order applied. */
  accessions: string[];
  /** Those from before 2023 read as whole dollars. */
  inDollars: UnexpectedUnit[];
  /** Those since read as thousands of dollars. */
  inThousands: UnexpectedUnit[];
  rows: HoldingOut[];
}

/**
 * Compose a quarter's holdings from its original 13F-HR and same-period amendments, in
 * acceptance order. A RESTATEMENT replaces everything composed before it (earlier NEW
 * HOLDINGS included), and the original counts as one: the base is the last restatement whose
 * table reads, walking back to the original, and nothing before it is read (`superseded`).
 * Each NEW HOLDINGS after the base is read and appended — or applied as a restatement when
 * its table repeats the composed one ({@link repeatsTable}). Appending leaves out a position
 * whose amount equals the composed one: a filer that lists an unchanged holding again adds
 * nothing to it. An amendment whose type or table cannot be read is `not_applied`; `readTable`
 * returns undefined for it. For a NEW HOLDINGS it is given the table amended, for `toHoldingRows`.
 */
export async function composeHoldings(
  steps: CompositionStep[],
  original: FiledTable,
  readTable: (step: CompositionStep, amends?: FiledTable) => Promise<FiledTable | undefined>,
): Promise<ComposedHoldings> {
  let base = 0;
  let baseTable = original;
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
      baseTable = table;
      step.status = 'restatement';
      break;
    }
    step.status = 'not_applied';
  }
  for (const step of steps.slice(0, base)) if (!step.kind) step.status = 'not_applied';
  let { rows } = baseTable;
  let applied = [{ step: steps[base] as CompositionStep, table: baseTable }];
  for (const step of steps.slice(base + 1)) {
    // A restatement past the base was tried in the backward pass and did not read.
    if (step.kind !== 'NEW HOLDINGS') {
      step.status = 'not_applied';
      continue;
    }
    const table = await readTable(step, baseTable);
    if (!table) {
      step.status = 'not_applied';
      continue;
    }
    const composed = amountsByPosition(rows);
    const amended = amountsByPosition(table.rows);
    const total = totalValue(table.rows);
    const repeats = repeatsTable({
      composedPositions: composed.size,
      sharedPositions: [...amended.keys()].filter((key) => composed.has(key)).length,
      sameTotalValue: !!total && total === totalValue(rows),
    });
    if (repeats) {
      for (const { step: earlier } of applied) {
        if (earlier.kind !== 'original') earlier.status = 'superseded';
      }
      baseTable = table;
      applied = [{ step, table }];
      rows = table.rows;
      step.status = 'restatement';
    } else {
      applied.push({ step, table });
      const unchanged = (r: HoldingOut) => {
        const key = amendedPosition(r);
        return amended.get(key) === composed.get(key);
      };
      rows = [...rows, ...table.rows.filter((r) => !unchanged(r))];
      step.status = 'new_holdings';
    }
  }
  const priced = (key: 'dollarsPrice' | 'thousandsPrice') =>
    applied.flatMap(({ step: { accession }, table: { [key]: price } }) =>
      price === undefined ? [] : [{ accession, price }],
    );
  return {
    accessions: applied.map(({ step }) => step.accession),
    rows,
    inDollars: priced('dollarsPrice'),
    inThousands: priced('thousandsPrice'),
  };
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
