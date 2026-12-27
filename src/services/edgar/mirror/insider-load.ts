/**
 * @fileoverview Loads one of SEC's insider transactions data sets into the insider layer: its Form 4s
 * and 4/As, their owners, and their transaction rows. Forms 3 and 5 are left out. What a trade's
 * footnotes say of its holders and its price is read here, since their text is not kept.
 * @module services/edgar/mirror/insider-load
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { TradeOwner } from '../insider-trade.js';
import type { DataSetLoadArgs } from './data-set-mirror.js';
import { columnIndexes, readTables, type TableSlice } from './data-set-tables.js';
import {
  type FiledRow,
  filedTicker,
  hundredths,
  type InsiderFiling,
  inOwnerOrder,
  isOpenMarket,
  type OpenMarketRow,
  openMarketTrade,
  tradeOwner,
} from './insider-filing.js';
import { InsiderWriter } from './insider-store.js';
import { dataSetDate } from './sec-data-sets.js';

/** Rows one write transaction takes: a few milliseconds. */
const WRITE_ROWS = 500;

/**
 * Columns whose footnotes say who holds a row's shares: with `NATURE_OF_OWNERSHIP_FN`, which goes
 * with its nature, `HOLDER_FOOTNOTE_FIELDS` as the data set names them.
 */
const HOLDER_FOOTNOTE_COLUMNS = [
  'SECURITY_TITLE_FN',
  'TRANS_SHARES_FN',
  'SHRS_OWND_FOLWNG_TRANS_FN',
  'DIRECT_INDIRECT_OWNERSHIP_FN',
] as const;

/** A transaction row with the ids of the footnotes it cites. */
interface CitingRow<Row extends FiledRow = FiledRow> {
  accession: string;
  holderNotes: string[];
  /** The file's row key, which rises in the order the filing lists its rows. The file itself has them in no order. */
  key: number;
  natureNotes: string[];
  priceNotes: string[];
  row: Row;
}

/** How one row says its shares are held, and the footnotes it cites on that. */
interface StatedNature {
  nature: string | undefined;
  notes: string[];
}

/**
 * The nature of ownership of each row, put back where the filing has it. SEC's file moves a filing's
 * natures up to its first rows, so a direct row listed ahead of an indirect one gets the other's. Only
 * indirect rows state one, so a filing's natures belong to its indirect rows, in order: true of every
 * Form 4 in three quarters of 2026 that lists both kinds, 2,297 of them with natures moved.
 */
class FiledNatures {
  private readonly filings = new Map<
    string,
    { indirect: number[]; settled: boolean; stated: Array<StatedNature & { key: number }> }
  >();

  add({ accession, key, natureNotes, row: { indirect, nature } }: CitingRow): void {
    const states = nature !== undefined || natureNotes.length > 0;
    if (!indirect && !states) return;
    const filing = this.filings.get(accession) ?? { indirect: [], settled: false, stated: [] };
    this.filings.set(accession, filing);
    if (indirect) filing.indirect.push(key);
    if (states) filing.stated.push({ key, nature, notes: natureNotes });
  }

  /** Call once every row has been added. */
  of({ accession, key, natureNotes, row }: CitingRow): StatedNature {
    const asFiled = { nature: row.nature, notes: natureNotes };
    const filing = this.filings.get(accession);
    if (!filing || filing.indirect.length !== filing.stated.length) return asFiled;
    if (!filing.settled) {
      filing.indirect.sort((a, b) => a - b);
      filing.stated.sort((a, b) => a.key - b.key);
      filing.settled = true;
    }
    return filing.stated[filing.indirect.indexOf(key)] ?? { nature: undefined, notes: [] };
  }
}

/** What a filing's rows need of it once it is stored. */
type LoadedFiling = Pick<InsiderFiling, 'issuerCik' | 'issuerName'> & { id: number };

function* batches<T>(rows: readonly T[]): Generator<T[]> {
  for (let i = 0; i < rows.length; i += WRITE_ROWS) yield rows.slice(i, i + WRITE_ROWS);
}

/** A cell's text: SEC quotes one that holds a quotation mark, as CSV does. */
const unquoted = (cell: string) =>
  cell.startsWith('"') && cell.endsWith('"') && cell.length > 1
    ? cell.slice(1, -1).replaceAll('""', '"')
    : cell;

const unreadable = (accession: string, what: string) =>
  serviceUnavailable(`SEC's insider data set gives ${accession} an unreadable ${what}`);

/** A figure, absent when the filing states none. */
function figure(cell: string, accession: string): number | undefined {
  if (cell === '') return;
  const value = Number(cell);
  if (Number.isNaN(value)) throw unreadable(accession, `figure, ${cell}`);
  return hundredths(value);
}

/** The Form 4s and 4/As of a slice of `SUBMISSION.tsv`, still without owners. */
function filingsIn(slice: TableSlice): InsiderFiling[] {
  const at = columnIndexes(slice, [
    'ACCESSION_NUMBER',
    'DATE_OF_ORIG_SUB',
    'DOCUMENT_TYPE',
    'FILING_DATE',
    'ISSUERCIK',
    'ISSUERNAME',
    'ISSUERTRADINGSYMBOL',
    'PERIOD_OF_REPORT',
  ]);
  return slice.rows.flatMap((cells): InsiderFiling | [] => {
    const cell = (index: number) => unquoted(cells[index] as string);
    const form = cell(at.DOCUMENT_TYPE);
    if (form !== '4' && form !== '4/A') return [];
    const accession = cell(at.ACCESSION_NUMBER);
    const filed = dataSetDate(cell(at.FILING_DATE));
    if (!filed) throw unreadable(accession, 'filing date');
    const issuerCik = cell(at.ISSUERCIK).padStart(10, '0');
    return {
      accession,
      form,
      filed,
      period: dataSetDate(cell(at.PERIOD_OF_REPORT)),
      amends: dataSetDate(cell(at.DATE_OF_ORIG_SUB)),
      issuerCik,
      issuerName: cell(at.ISSUERNAME),
      issuerTicker: filedTicker(cell(at.ISSUERTRADINGSYMBOL), issuerCik),
      owners: [],
    };
  });
}

/** The owners of a slice of `REPORTINGOWNER.tsv`, each with its filing's accession number. */
function ownersIn(slice: TableSlice): Array<[accession: string, owner: TradeOwner]> {
  const at = columnIndexes(slice, [
    'ACCESSION_NUMBER',
    'RPTOWNERCIK',
    'RPTOWNERNAME',
    'RPTOWNER_RELATIONSHIP',
    'RPTOWNER_TITLE',
  ]);
  return slice.rows.map((cells) => {
    const cell = (index: number) => unquoted(cells[index] as string);
    const roles = cell(at.RPTOWNER_RELATIONSHIP).split(',');
    return [
      cell(at.ACCESSION_NUMBER),
      tradeOwner({
        cik: cell(at.RPTOWNERCIK),
        name: cell(at.RPTOWNERNAME),
        is_director: roles.includes('Director'),
        is_officer: roles.includes('Officer'),
        is_ten_percent_owner: roles.includes('TenPercentOwner'),
        is_other: roles.includes('Other'),
        officer_title: cell(at.RPTOWNER_TITLE),
      }),
    ];
  });
}

/** The rows of a slice of `NONDERIV_TRANS.tsv` or `DERIV_TRANS.tsv`. */
function rowsIn(slice: TableSlice, derivative: boolean): CitingRow[] {
  const keyColumn = derivative ? 'DERIV_TRANS_SK' : 'NONDERIV_TRANS_SK';
  const at = columnIndexes(slice, [
    keyColumn,
    'ACCESSION_NUMBER',
    'DIRECT_INDIRECT_OWNERSHIP',
    'NATURE_OF_OWNERSHIP',
    'NATURE_OF_OWNERSHIP_FN',
    'SECURITY_TITLE',
    'SHRS_OWND_FOLWNG_TRANS',
    'TRANS_CODE',
    'TRANS_DATE',
    'TRANS_PRICEPERSHARE',
    'TRANS_PRICEPERSHARE_FN',
    'TRANS_SHARES',
    ...HOLDER_FOOTNOTE_COLUMNS,
  ]);
  return slice.rows.map((cells) => {
    const cell = (index: number) => unquoted(cells[index] as string);
    // Ids come as "F1" or "F1,F2".
    const notes = (index: number) =>
      cell(index)
        .split(',')
        .flatMap((id) => id.trim() || []);
    const accession = cell(at.ACCESSION_NUMBER);
    return {
      accession,
      key: Number(cell(at[keyColumn])),
      holderNotes: HOLDER_FOOTNOTE_COLUMNS.flatMap((column) => notes(at[column])),
      natureNotes: notes(at.NATURE_OF_OWNERSHIP_FN),
      priceNotes: notes(at.TRANS_PRICEPERSHARE_FN),
      row: {
        code: cell(at.TRANS_CODE),
        derivative,
        indirect: cell(at.DIRECT_INDIRECT_OWNERSHIP) === 'I',
        nature: cell(at.NATURE_OF_OWNERSHIP) || undefined,
        price: figure(cell(at.TRANS_PRICEPERSHARE), accession),
        shares: figure(cell(at.TRANS_SHARES), accession),
        sharesAfter: figure(cell(at.SHRS_OWND_FOLWNG_TRANS), accession),
        title: cell(at.SECURITY_TITLE),
        traded: dataSetDate(cell(at.TRANS_DATE)),
      },
    };
  });
}

/** Store every Form 4 with its owners. */
async function* loadFilings(
  { load, path, signal }: DataSetLoadArgs,
  writer: InsiderWriter,
): AsyncGenerator<void, Map<string, LoadedFiling>> {
  const filings = new Map<string, InsiderFiling>();
  const owners = new Map<string, TradeOwner[]>();
  for await (const slice of readTables(path, ['SUBMISSION.tsv', 'REPORTINGOWNER.tsv'], signal)) {
    if (slice.table === 'SUBMISSION.tsv') {
      for (const filing of filingsIn(slice)) filings.set(filing.accession, filing);
    } else {
      for (const [accession, owner] of ownersIn(slice)) {
        const listed = owners.get(accession);
        if (listed) listed.push(owner);
        else owners.set(accession, [owner]);
      }
    }
    yield;
  }

  const loaded = new Map<string, LoadedFiling>();
  for (const batch of batches([...filings.values()])) {
    load.write(() => {
      for (const filing of batch) {
        const { accession, issuerCik, issuerName } = filing;
        const id = writer.filing({ ...filing, owners: inOwnerOrder(owners.get(accession) ?? []) });
        loaded.set(accession, { id, issuerCik, issuerName });
      }
    });
    yield;
  }
  return loaded;
}

/** Store every row but the open-market ones, which it returns to wait for their footnotes. */
async function* loadOtherRows(
  { load, path, signal }: DataSetLoadArgs,
  writer: InsiderWriter,
  filings: ReadonlyMap<string, LoadedFiling>,
): AsyncGenerator<void, CitingRow<OpenMarketRow>[]> {
  const waiting: CitingRow<OpenMarketRow>[] = [];
  const natures = new FiledNatures();
  for await (const slice of readTables(path, ['NONDERIV_TRANS.tsv', 'DERIV_TRANS.tsv'], signal)) {
    const derivative = slice.table === 'DERIV_TRANS.tsv';
    const rows = rowsIn(slice, derivative);
    yield;
    for (const batch of batches(rows)) {
      load.write(() => {
        for (const read of batch) {
          const { row, ...cited } = read;
          const filing = filings.get(cited.accession);
          // A row of a Form 3 or 5.
          if (!filing) continue;
          if (!derivative) natures.add(read);
          if (isOpenMarket(row)) waiting.push({ ...cited, row });
          else writer.otherRow(filing.id, read.key, row);
        }
      });
      yield;
    }
  }
  return waiting
    .sort((a, b) => a.key - b.key)
    .map((trade) => {
      const { nature, notes } = natures.of(trade);
      return { ...trade, natureNotes: notes, row: { ...trade.row, nature } };
    });
}

const noteKey = (accession: string, id: string) => `${accession} ${id}`;

/** The text of every footnote `rows` cite. */
async function* citedNotes(
  { path, signal }: DataSetLoadArgs,
  rows: readonly CitingRow[],
): AsyncGenerator<void, Map<string, string>> {
  const cited = new Set<string>();
  for (const { accession, holderNotes, natureNotes, priceNotes } of rows) {
    for (const ids of [holderNotes, natureNotes, priceNotes]) {
      for (const id of ids) cited.add(noteKey(accession, id));
    }
  }
  yield;
  const texts = new Map<string, string>();
  for await (const slice of readTables(path, ['FOOTNOTES.tsv'], signal)) {
    const at = columnIndexes(slice, ['ACCESSION_NUMBER', 'FOOTNOTE_ID', 'FOOTNOTE_TXT']);
    for (const cells of slice.rows) {
      const key = noteKey(cells[at.ACCESSION_NUMBER] as string, cells[at.FOOTNOTE_ID] as string);
      if (cited.has(key)) texts.set(key, unquoted(cells[at.FOOTNOTE_TXT] as string));
    }
    yield;
  }
  return texts;
}

/** Store everything one data set says of Form 4 trades, yielding after each short step. */
export async function* loadInsiderSet(args: DataSetLoadArgs): AsyncGenerator<void> {
  const writer = new InsiderWriter(args.db, args.load);
  const filings = yield* loadFilings(args, writer);
  const waiting = yield* loadOtherRows(args, writer, filings);
  const notes = yield* citedNotes(args, waiting);
  for (const batch of batches(waiting)) {
    args.load.write(() => {
      for (const { accession, holderNotes, natureNotes, priceNotes, row } of batch) {
        const { id, issuerCik, issuerName } = filings.get(accession) as LoadedFiling;
        const read = (...ids: readonly string[]) =>
          ids.flatMap((noteId) => notes.get(noteKey(accession, noteId)) ?? []);
        writer.trade(
          id,
          issuerCik,
          openMarketTrade(
            row,
            issuerName,
            read(...holderNotes, ...natureNotes),
            read(...priceNotes),
          ),
        );
      }
    });
    yield;
  }
}
