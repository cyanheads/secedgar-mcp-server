/**
 * @fileoverview The 13F layer of the mirror: every manager's position in every security, from
 * SEC's Form 13F data sets, so an issuer's holders can be ranked by size. A filing's rows are
 * summed per CUSIP and kind as they load. Each load also settles, over every file then
 * published, which filings an amendment or a second original has displaced, and stores that
 * under its own number, so a reader sees new filings and what they displace in one commit.
 *
 * Positions are clustered by load, then CUSIP. A new file's rows then go in next to each other,
 * a dropped file's come out as one range, and one CUSIP is a few contiguous reads.
 * @module services/edgar/mirror/thirteen-f-layer
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { Mirror, SqliteHandle, SqliteStatement } from '@cyanheads/mcp-ts-core/mirror';
import { shiftDate } from '../fact-periods.js';
import { filedInThousands, filedSharePrice, repeatsTable } from '../thirteen-f.js';
import {
  type DataSetLoad,
  type DataSetLoadArgs,
  type DataSetMirrorOptions,
  defineDataSetMirror,
  type StoredDataSet,
  storedDataSets,
} from './data-set-mirror.js';
import { columnIndexes, readTables } from './data-set-tables.js';
import { dataSetDate, listThirteenFSets, THIRTEEN_F_SETS_URL } from './sec-data-sets.js';

/** The last four quarters, each with the quarter before it. */
const KEPT_SETS = 5;

/**
 * What a row's amount counts, by its index. Shares and principal are never added to each other,
 * nor an option to what it is an option on.
 */
export const POSITION_KINDS = [
  'shares',
  'shares_put',
  'shares_call',
  'principal',
  'principal_put',
  'principal_call',
] as const;
export type PositionKind = (typeof POSITION_KINDS)[number];

/** `SSHPRNAMTTYPE|PUTCALL` as SEC writes them, in {@link POSITION_KINDS} order. */
const KIND_INDEX = new Map(
  ['SH|', 'SH|PUT', 'SH|CALL', 'PRN|', 'PRN|PUT', 'PRN|CALL'].map((filed, i) => [filed, i]),
);

/**
 * `filings.value` is the whole table's value as filed, and `value_scale` turns that and every
 * position's into dollars, or `amending_scale` when the filing amends a table in thousands.
 * `displaced` lists, per load, the filings that no longer count, and `rescaled` those that take
 * another scale than their own. `amendment_positions` repeats the rows of NEW HOLDINGS amendments,
 * to be compared with what they amend each time that is settled.
 */
const DDL = `
  CREATE TABLE filings (
    id INTEGER PRIMARY KEY,
    load INTEGER NOT NULL,
    accession TEXT NOT NULL,
    cik TEXT NOT NULL,
    name TEXT NOT NULL,
    form TEXT NOT NULL,
    amendment_type TEXT NOT NULL,
    filed TEXT NOT NULL,
    period TEXT NOT NULL,
    positions INTEGER NOT NULL DEFAULT 0,
    value INTEGER NOT NULL DEFAULT 0,
    value_scale INTEGER NOT NULL DEFAULT 1,
    amending_scale INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX filings_period ON filings(period, cik, load);
  CREATE INDEX filings_load ON filings(load);
  CREATE TABLE positions (
    load INTEGER NOT NULL,
    cusip TEXT NOT NULL,
    filing INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    value INTEGER NOT NULL,
    PRIMARY KEY (load, cusip, filing, kind)
  ) WITHOUT ROWID;
  CREATE TABLE amendment_positions (
    load INTEGER NOT NULL,
    filing INTEGER NOT NULL,
    cusip TEXT NOT NULL,
    kind INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    value INTEGER NOT NULL,
    PRIMARY KEY (load, filing, cusip, kind)
  ) WITHOUT ROWID;
  CREATE TABLE displaced (
    load INTEGER NOT NULL,
    filing INTEGER NOT NULL,
    PRIMARY KEY (load, filing)
  ) WITHOUT ROWID;
  CREATE TABLE rescaled (
    load INTEGER NOT NULL,
    filing INTEGER NOT NULL,
    value_scale INTEGER NOT NULL,
    PRIMARY KEY (load, filing)
  ) WITHOUT ROWID;`;

/** Days after a quarter ends by which its 13F reports are due. */
const DEADLINE_DAYS = 45;

/** When a period's reports are due, ignoring the few days a weekend or holiday adds. */
const deadline = (periodEnd: string): string => shiftDate(periodEnd, DEADLINE_DAYS);

/** The quarter ends whose deadline falls between two dates, inclusive, earliest first. */
function periodsDue(from: string, to: string): string[] {
  const periods: string[] = [];
  for (let year = Number(from.slice(0, 4)) - 1; year <= Number(to.slice(0, 4)); year++) {
    for (const day of ['03-31', '06-30', '09-30', '12-31']) {
      const due = deadline(`${year}-${day}`);
      if (due >= from && due <= to) periods.push(`${year}-${day}`);
    }
  }
  return periods;
}

/** The quarter end before a quarter end. */
function priorQuarterEnd(periodEnd: string): string {
  const day = new Date(`${periodEnd.slice(0, 7)}-01T00:00:00Z`);
  day.setUTCMonth(day.getUTCMonth() - 2, 0);
  return day.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/** A 13F-HR or 13F-HR/A on its way in. */
interface LoadingFiling {
  filed: string;
  id: number;
  isNewHoldings: boolean;
  /** Set once its rows have started. */
  read: boolean;
}

/** Rows per write transaction: a few milliseconds each. */
const WRITE_ROWS = 1000;
/**
 * Positions held in memory before they are written in key order. Each run then touches a stretch
 * of the table once, where filing order would touch most of it for every filing.
 */
const RUN_ROWS = 200_000;

/** A required cell read as a date or a whole number. */
function requireCell<T>(read: T | undefined, column: string, accession: string): T {
  if (read === undefined || Number.isNaN(read)) {
    throw serviceUnavailable(`SEC's 13F data set gives ${accession} an unreadable ${column}`);
  }
  return read;
}

/** Load the filings a set holds for the periods the store covers. */
async function* loadFilings(
  args: DataSetLoadArgs,
): AsyncGenerator<void, Map<string, LoadingFiling>> {
  const { db, load, path, signal } = args;
  const floor = periodsDue(args.keptFrom, args.set.filedTo)[0] ?? args.set.filedTo;
  const covers = new Map<string, { amendmentType: string; name: string }>();
  const filings = new Map<string, LoadingFiling>();
  const insert = db.prepare<{ id: number }>(
    'INSERT INTO filings(load, accession, cik, name, form, amendment_type, filed, period) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
  );
  for await (const slice of readTables(path, ['COVERPAGE.tsv', 'SUBMISSION.tsv'], signal)) {
    if (slice.table === 'COVERPAGE.tsv') {
      const at = columnIndexes(slice, ['ACCESSION_NUMBER', 'AMENDMENTTYPE', 'FILINGMANAGER_NAME']);
      for (const row of slice.rows) {
        covers.set(row[at.ACCESSION_NUMBER] as string, {
          amendmentType: row[at.AMENDMENTTYPE] as string,
          name: row[at.FILINGMANAGER_NAME] as string,
        });
      }
      continue;
    }
    const at = columnIndexes(slice, [
      'ACCESSION_NUMBER',
      'CIK',
      'FILING_DATE',
      'PERIODOFREPORT',
      'SUBMISSIONTYPE',
    ]);
    for (let i = 0; i < slice.rows.length; i += WRITE_ROWS) {
      load.write(() => {
        for (const row of slice.rows.slice(i, i + WRITE_ROWS)) {
          const form = row[at.SUBMISSIONTYPE] as string;
          if (form !== '13F-HR' && form !== '13F-HR/A') continue;
          const accession = row[at.ACCESSION_NUMBER] as string;
          const filed = requireCell(
            dataSetDate(row[at.FILING_DATE] as string),
            'filing date',
            accession,
          );
          const period = requireCell(
            dataSetDate(row[at.PERIODOFREPORT] as string),
            'period',
            accession,
          );
          if (period < floor) continue;
          const cover = requireCell(covers.get(accession), 'cover page', accession);
          const stored = insert.get(
            load.id,
            accession,
            // SEC pads a CIK to ten digits in most rows, not all.
            (row[at.CIK] as string).padStart(10, '0'),
            cover.name,
            form,
            form === '13F-HR' ? '' : cover.amendmentType,
            filed,
            period,
          ) as { id: number };
          filings.set(accession, {
            id: stored.id,
            filed,
            isNewHoldings: form === '13F-HR/A' && cover.amendmentType === 'NEW HOLDINGS',
            read: false,
          });
        }
      });
      yield;
    }
  }
  return filings;
}

/** Everything a stored position holds beside its load and CUSIP. */
type PositionCells = [filing: number, kind: number, amount: number, value: number];

/** Positions waiting to be written, by CUSIP. */
class PositionRun {
  private readonly insert: SqliteStatement;
  private readonly load: DataSetLoad;
  private byCusip = new Map<string, PositionCells[]>();
  private rows = 0;

  constructor(db: SqliteHandle, load: DataSetLoad) {
    this.load = load;
    this.insert = db.prepare(
      'INSERT INTO positions(load, cusip, filing, kind, amount, value) VALUES (?, ?, ?, ?, ?, ?)',
    );
  }

  get full(): boolean {
    return this.rows >= RUN_ROWS;
  }

  add(cusip: string, ...cells: PositionCells): void {
    const waiting = this.byCusip.get(cusip);
    if (waiting) waiting.push(cells);
    else this.byCusip.set(cusip, [cells]);
    this.rows += 1;
  }

  /** Write every waiting position in key order, yielding after each transaction. */
  *write(): Generator<void> {
    const waiting = this.byCusip;
    this.byCusip = new Map();
    this.rows = 0;
    let batch: Array<[cusip: string, positions: PositionCells[]]> = [];
    let batched = 0;
    const flush = () => {
      this.load.write(() => {
        for (const [cusip, positions] of batch) {
          for (const cells of positions) this.insert.run(this.load.id, cusip, ...cells);
        }
      });
      batch = [];
      batched = 0;
    };
    for (const cusip of [...waiting.keys()].sort()) {
      const positions = waiting.get(cusip) ?? [];
      for (let i = 0; i < positions.length; i += WRITE_ROWS) {
        const part = positions.slice(i, i + WRITE_ROWS);
        batch.push([cusip, part]);
        batched += part.length;
        if (batched < WRITE_ROWS) continue;
        flush();
        yield;
      }
    }
    flush();
    yield;
  }
}

/** One filing's rows, summed per CUSIP and kind as they are read. */
class FilingTable {
  readonly amounts = new Map<
    string,
    { amount: number; cusip: string; kind: number; value: number }
  >();
  readonly prices: number[] = [];
  value = 0;
}

/** Load every kept filing's positions, and what each filing's table says of its unit and size. */
async function* loadPositions(
  args: DataSetLoadArgs,
  filings: ReadonlyMap<string, LoadingFiling>,
): AsyncGenerator<void> {
  const { db, load, path, signal } = args;
  const run = new PositionRun(db, load);
  const describe = db.prepare(
    'UPDATE filings SET positions = ?, value = ?, value_scale = ?, amending_scale = ? WHERE id = ?',
  );
  const insertAmended = db.prepare(
    'INSERT INTO amendment_positions(load, filing, cusip, kind, amount, value) VALUES (?, ?, ?, ?, ?, ?)',
  );
  let accession = '';
  let filing: LoadingFiling | undefined;
  let table = new FilingTable();

  const finish = () => {
    const current = filing;
    if (!current) return;
    const { amounts, prices, value } = table;
    for (const p of amounts.values()) run.add(p.cusip, current.id, p.kind, p.amount, p.value);
    load.write(() => {
      describe.run(
        amounts.size,
        value,
        filedInThousands(prices, current.filed) ? 1000 : 1,
        filedInThousands(prices, current.filed, true) ? 1000 : 1,
        current.id,
      );
      if (!current.isNewHoldings) return;
      for (const p of amounts.values()) {
        insertAmended.run(load.id, current.id, p.cusip, p.kind, p.amount, p.value);
      }
    });
  };

  for await (const slice of readTables(path, ['INFOTABLE.tsv'], signal)) {
    const at = columnIndexes(slice, [
      'ACCESSION_NUMBER',
      'CUSIP',
      'PUTCALL',
      'SSHPRNAMT',
      'SSHPRNAMTTYPE',
      'TITLEOFCLASS',
      'VALUE',
    ]);
    for (const row of slice.rows) {
      const next = row[at.ACCESSION_NUMBER] as string;
      if (next !== accession) {
        finish();
        accession = next;
        filing = filings.get(next);
        table = new FilingTable();
        // A filing's figures are settled at its last row, so its rows must come together.
        if (filing?.read) throw serviceUnavailable(`SEC's 13F data set splits the rows of ${next}`);
        if (filing) filing.read = true;
      }
      if (!filing) continue;
      const type = row[at.SSHPRNAMTTYPE] as string;
      const putCall = row[at.PUTCALL] as string;
      const kind = requireCell(
        KIND_INDEX.get(`${type}|${putCall}`.toUpperCase()),
        'share type or put/call',
        accession,
      );
      const amount = requireCell(Number(row[at.SSHPRNAMT] || Number.NaN), 'amount', accession);
      const value = requireCell(Number(row[at.VALUE] || Number.NaN), 'value', accession);
      const cusip = (row[at.CUSIP] as string).toUpperCase();
      const key = `${cusip}${kind}`;
      const position = table.amounts.get(key);
      if (position) {
        position.amount += amount;
        position.value += value;
      } else {
        table.amounts.set(key, { cusip, kind, amount, value });
      }
      table.value += value;
      const price = filedSharePrice({
        put_call: putCall ? 'Put' : undefined,
        shares_or_principal_amount: amount,
        shares_or_principal_type: type === 'SH' ? 'SH' : 'PRN',
        title_of_class: row[at.TITLEOFCLASS],
        value_reported: value,
      });
      if (price !== undefined) table.prices.push(price);
    }
    if (run.full) yield* run.write();
  }
  finish();
  yield* run.write();
}

/** A filing as {@link settle} reads it back. */
interface SettlingFiling {
  amending_scale: number;
  amendment_type: string;
  form: string;
  id: number;
  load: number;
  positions: number;
  value: number;
  value_scale: number;
}

/**
 * Record, under the new load, every filing that no longer counts once it is published: for each
 * manager and period with several, taken in filing order, an original or a RESTATEMENT displaces
 * what came before it, and so does a NEW HOLDINGS table that repeats it (`repeatsTable`, which
 * `composeHoldings` applies too). The data set gives no acceptance time, and filing date then
 * accession is that order in all but duplicates filed the same day. An amendment with no rows or
 * no type displaces nothing and does not count, unless it is all the manager has filed so far.
 * A NEW HOLDINGS table too short to show its unit takes that of the one it amends, recorded the
 * same way: the two can come in different files, and either file can be replaced.
 */
function* settle({ db, live, load }: DataSetLoadArgs): Generator<void> {
  const loads = JSON.stringify([load.id, ...live.map((s) => s.load)]);
  const groups = db
    .prepare<{ cik: string; period: string }>(
      'SELECT cik, period FROM filings WHERE load IN (SELECT value FROM json_each(?)) GROUP BY period, cik HAVING COUNT(*) > 1',
    )
    .all(loads);
  const inGroup = db.prepare<SettlingFiling>(
    'SELECT id, load, form, amendment_type, positions, value, value_scale, amending_scale FROM filings WHERE period = ? AND cik = ? AND load IN (SELECT value FROM json_each(?)) ORDER BY filed, accession',
  );
  const displace = db.prepare('INSERT INTO displaced(load, filing) VALUES (?, ?)');
  const rescale = db.prepare('INSERT INTO rescaled(load, filing, value_scale) VALUES (?, ?, ?)');
  yield;
  for (const { cik, period } of groups) {
    const filings = inGroup.all(period, cik, loads);
    const scales = yield* countedFilings(db, filings);
    load.write(() => {
      for (const { id, value_scale } of filings) {
        const scale = scales.get(id);
        if (scale === undefined) displace.run(load.id, id);
        else if (scale !== value_scale) rescale.run(load.id, id, scale);
      }
    });
    yield;
  }
}

/** The filings of one manager and period that count, each with its value scale, given all of them in filing order. */
function* countedFilings(
  db: SqliteHandle,
  filings: readonly SettlingFiling[],
): Generator<void, ReadonlyMap<number, number>> {
  let base: SettlingFiling | undefined;
  let baseScale = 1;
  let counted = new Map<number, number>();
  /** Composed amounts of the positions additions have touched; the rest are the base's own. */
  let changed = new Map<string, number>();
  let positions = 0;
  let value = 0;
  const amended = db.prepare<{ amount: number; cusip: string; kind: number; value: number }>(
    'SELECT cusip, kind, amount, value FROM amendment_positions WHERE load = ? AND filing = ?',
  );
  const inBase = db.prepare<{ amount: number }>(
    'SELECT amount FROM positions WHERE load = ? AND cusip = ? AND filing = ? AND kind = ?',
  );
  const startFrom = (filing: SettlingFiling, scale = filing.value_scale) => {
    base = filing;
    baseScale = scale;
    counted = new Map([[filing.id, scale]]);
    changed = new Map();
    positions = filing.positions;
    value = filing.value * scale;
  };
  for (const filing of filings) {
    if (filing.form === '13F-HR' || !base) {
      startFrom(filing);
      continue;
    }
    if (filing.positions === 0) continue;
    if (filing.amendment_type === 'RESTATEMENT') startFrom(filing);
    if (filing.amendment_type !== 'NEW HOLDINGS') continue;

    const table = amended.all(filing.load, filing.id);
    const composed = new Map<string, number>();
    for (const [i, p] of table.entries()) {
      const key = `${p.cusip}${p.kind}`;
      const amount = changed.get(key) ?? inBase.get(base.load, p.cusip, base.id, p.kind)?.amount;
      if (amount !== undefined) composed.set(key, amount);
      if (i % WRITE_ROWS === WRITE_ROWS - 1) yield;
    }
    const scale = baseScale === 1000 ? filing.amending_scale : filing.value_scale;
    const repeats = repeatsTable({
      composedPositions: positions,
      sharedPositions: composed.size,
      sameTotalValue: value > 0 && filing.value * scale === value,
    });
    if (repeats) {
      startFrom(filing, scale);
      continue;
    }
    counted.set(filing.id, scale);
    positions += table.length - composed.size;
    for (const p of table) {
      const key = `${p.cusip}${p.kind}`;
      const before = composed.get(key);
      if (before === p.amount) continue;
      changed.set(key, (before ?? 0) + p.amount);
      value += p.value * scale;
    }
  }
  return counted;
}

/** Delete one load's rows, a stretch of its positions at a time. */
function* removeLoad(db: SqliteHandle, load: number): Generator<void> {
  const boundary = db.prepare<{ cusip: string }>(
    'SELECT cusip FROM positions WHERE load = ? ORDER BY cusip LIMIT 1 OFFSET ?',
  );
  const upTo = db.prepare('DELETE FROM positions WHERE load = ? AND cusip <= ?');
  for (;;) {
    const last = boundary.get(load, WRITE_ROWS * 4);
    if (!last) break;
    upTo.run(load, last.cusip);
    yield;
  }
  for (const table of ['positions', 'amendment_positions', 'displaced', 'rescaled', 'filings']) {
    db.prepare(`DELETE FROM ${table} WHERE load = ?`).run(load);
    yield;
  }
}

/** The 13F layer's mirror, stored in `thirteenf.sqlite`. */
export function defineThirteenFMirror(opts: DataSetMirrorOptions): Mirror {
  return defineDataSetMirror(
    {
      name: 'thirteenf',
      pageUrl: THIRTEEN_F_SETS_URL,
      keep: KEPT_SETS,
      ddl: DDL,
      listSets: listThirteenFSets,
      async *load(args) {
        const filings = yield* loadFilings(args);
        yield* loadPositions(args, filings);
        yield* settle(args);
      },
      removeLoad,
    },
    opts,
  );
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** How much of one quarter the store holds. */
export interface ThirteenFCoverage {
  /** Last filing date loaded. A report or amendment filed since is not in the store. */
  filedThrough: string;
  /** Managers with a 13F-HR for the quarter. */
  managers: number;
  /** The newest quarter end the store covers. */
  newestCovered: string;
  periodEnd: string;
  /** Whether the quarter before is covered too, so that a change against it can be told. */
  priorCovered: boolean;
}

/** One manager's position of one kind in one security, composed from every filing that counts. */
export interface StoredPosition {
  /** The newest filing that lists the position. */
  accession: string;
  /** Shares, principal, or an option's underlying shares, by `kind`. Can be 0. */
  amount: number;
  /** Ten digits. */
  cik: string;
  filed: string;
  form: string;
  kind: PositionKind;
  name: string;
  /** Whole dollars. Absent when a filing gives a value of 0 for an amount above 0. */
  valueUsd: number | undefined;
}

/** Every position in one security at one quarter end, and at the one before. */
export interface StoredHolders {
  coverage: ThirteenFCoverage;
  /** 13F-HR and 13F-HR/A filings for the quarter that list the security, displaced ones included. */
  filings: number;
  /** The quarter before; empty when it is not covered. */
  prior: StoredPosition[];
  /** CIKs with a 13F-HR for the quarter before; empty when it is not covered. */
  priorFilers: ReadonlySet<string>;
  /** In no order. A manager has one per kind it holds. */
  rows: StoredPosition[];
}

/** The published set whose filing dates hold a period's deadline, which is what covers the period. */
const coveringSet = (sets: readonly StoredDataSet[], periodEnd: string) => {
  const due = deadline(periodEnd);
  return sets.find((s) => s.filed_from <= due && s.filed_to >= due);
};

const newestCovered = (sets: readonly StoredDataSet[]) =>
  sets
    .flatMap((s) => periodsDue(s.filed_from, s.filed_to))
    .sort()
    .at(-1);

/** The last filing date reached from `set` without a gap between one file's dates and the next's. */
function filedThrough(sets: readonly StoredDataSet[], set: StoredDataSet): string {
  let last = set.filed_to;
  for (;;) {
    const day = shiftDate(last, 1);
    const following = sets.find((s) => s.filed_from <= day && s.filed_to >= day);
    if (!following) return last;
    last = following.filed_to;
  }
}

/** CIKs that filed a 13F-HR for a period, from published loads alone. */
const filersOf = (db: SqliteHandle, periodEnd: string): string[] =>
  db
    .prepare<{ cik: string }>(
      'SELECT DISTINCT cik FROM filings WHERE period = ? AND load IN (SELECT load FROM data_sets)',
    )
    .all(periodEnd)
    .map((f) => f.cik);

function coverageOf(
  db: SqliteHandle,
  sets: readonly StoredDataSet[],
  periodEnd: string,
): ThirteenFCoverage | undefined {
  const set = coveringSet(sets, periodEnd);
  const newest = newestCovered(sets);
  if (!set || !newest) return;
  return {
    periodEnd,
    filedThrough: filedThrough(sets, set),
    managers: filersOf(db, periodEnd).length,
    newestCovered: newest,
    priorCovered: coveringSet(sets, priorQuarterEnd(periodEnd)) !== undefined,
  };
}

/** What the store holds of the quarter ending `periodEnd`, or `undefined` when it is not covered. */
export const readThirteenFCoverage = (
  db: SqliteHandle,
  periodEnd: string,
): ThirteenFCoverage | undefined =>
  db.transaction(() => coverageOf(db, storedDataSets(db), periodEnd));

/** The newest quarter end the store covers, or `undefined` when it covers none. */
export const readNewestThirteenFPeriod = (db: SqliteHandle): string | undefined =>
  newestCovered(storedDataSets(db));

/** One filing's position in a security, as stored. */
interface HeldRow {
  accession: string;
  amount: number;
  cik: string;
  counts: number;
  filed: string;
  filing: number;
  form: string;
  kind: number;
  name: string;
  period: string;
  value: number;
  value_scale: number;
}

/**
 * Add up each manager's rows of one kind over the filings that count. As in `composeHoldings`, a
 * filing that lists a position at the amount it already has adds nothing to it.
 */
function composePositions(rows: readonly HeldRow[]): StoredPosition[] {
  const byPosition = new Map<string, StoredPosition>();
  for (const row of rows) {
    const kind = POSITION_KINDS[row.kind];
    if (!kind) throw new Error(`The 13F store holds a position of unknown kind ${row.kind}.`);
    const key = `${row.cik}${kind}`;
    const valueUsd = row.value === 0 && row.amount > 0 ? undefined : row.value * row.value_scale;
    const before = byPosition.get(key);
    const { accession, amount, cik, filed, form, name } = row;
    const newest = { accession, cik, filed, form, kind, name };
    if (!before) byPosition.set(key, { ...newest, amount, valueUsd });
    else if (before.amount === amount) byPosition.set(key, { ...before, ...newest });
    else {
      byPosition.set(key, {
        ...newest,
        amount: before.amount + amount,
        valueUsd:
          before.valueUsd === undefined || valueUsd === undefined
            ? undefined
            : before.valueUsd + valueUsd,
      });
    }
  }
  return [...byPosition.values()];
}

/**
 * Every manager's position in `cusip` for the quarter ending `periodEnd`, or `undefined` when
 * that quarter is not covered. No rows means no 13F in the store lists the security then. Read in
 * one transaction, so a file published meanwhile is in all of the answer or none of it.
 */
export function readHolders(
  db: SqliteHandle,
  cusip: string,
  periodEnd: string,
): StoredHolders | undefined {
  return db.transaction(() => {
    const sets = storedDataSets(db);
    const coverage = coverageOf(db, sets, periodEnd);
    if (!coverage) return;
    const prior = priorQuarterEnd(periodEnd);
    // Each load settles which filings count, and at what scale, over every file published with it, so the last one's verdict holds.
    const settled = Math.max(...sets.map((s) => s.load));
    const positions = db.prepare<HeldRow>(
      `SELECT f.id AS filing, f.period, f.cik, f.name, f.accession, f.form, f.filed,
              COALESCE((SELECT r.value_scale FROM rescaled r WHERE r.load = ? AND r.filing = f.id), f.value_scale) AS value_scale,
              p.kind, p.amount, p.value,
              NOT EXISTS (SELECT 1 FROM displaced d WHERE d.load = ? AND d.filing = f.id) AS counts
         FROM positions p JOIN filings f ON f.id = p.filing
        WHERE p.load = ? AND p.cusip = ? AND f.period IN (?, ?)`,
    );
    const held = sets
      // A 13F is filed after its period ends, so older files hold nothing of either quarter.
      .filter((s) => s.filed_to >= prior)
      .flatMap((s) =>
        positions.all(settled, settled, s.load, cusip.toUpperCase(), periodEnd, prior),
      )
      .sort((a, b) => a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession));
    const current = held.filter((r) => r.period === periodEnd);
    const counted = held.filter((r) => r.counts);
    return {
      coverage,
      filings: new Set(current.map((r) => r.filing)).size,
      rows: composePositions(counted.filter((r) => r.period === periodEnd)),
      prior: coverage.priorCovered
        ? composePositions(counted.filter((r) => r.period === prior))
        : [],
      priorFilers: new Set(coverage.priorCovered ? filersOf(db, prior) : []),
    };
  });
}
