/**
 * @fileoverview The insider layer's tables and what reads them. Every Form 4 is kept with every row:
 * a 4/A filed months later may restate any of them, and a filing that is stored is one that needs no
 * second read. What depends on other filings (which rows a 4/A restates, whether a price is far off
 * the issuer's others) is worked out per issuer as its trades are read, so it never outlives the
 * filings it came from when a quarter's file replaces the rows read before it.
 * @module services/edgar/mirror/insider-store
 */

import { setImmediate as nextTurn } from 'node:timers/promises';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { shiftDate } from '../fact-periods.js';
import { type AmendableRow, pairAmendments, type ScannedForm4 } from '../form4-amendments.js';
import type {
  InsiderCoverage,
  InsiderTrade,
  InsiderTradeQuery,
  TradeOwner,
} from '../insider-trade.js';
import { COMPARED_DAYS, offMedian, type UnpricedReason, unpricedReason } from '../trade-price.js';
import { type DataSetLoad, type StoredDataSet, storedDataSets } from './data-set-mirror.js';
import type { FiledRow, InsiderFiling, OpenMarketTrade } from './insider-filing.js';

/**
 * `trades` holds the open-market rows, `other_rows` the rest, which only help to pair amendments.
 * `owners` and `holders` are JSON. The last two tables belong to the daily catch-up: the day indexes
 * it has read, with the time SEC posted each, and the filings they list that are still to be read.
 */
export const INSIDER_DDL = `
  CREATE TABLE form4_filings (
    id INTEGER PRIMARY KEY,
    load INTEGER NOT NULL,
    accession TEXT NOT NULL,
    form TEXT NOT NULL,
    filed TEXT NOT NULL,
    period TEXT,
    amends TEXT,
    issuer INTEGER NOT NULL,
    issuer_name TEXT NOT NULL,
    issuer_ticker TEXT,
    owners TEXT NOT NULL
  );
  CREATE UNIQUE INDEX form4_filings_load ON form4_filings(load, accession);
  CREATE INDEX form4_filings_issuer ON form4_filings(issuer, form, filed);
  CREATE TABLE trades (
    id INTEGER PRIMARY KEY,
    filing INTEGER NOT NULL,
    issuer INTEGER NOT NULL,
    code TEXT NOT NULL,
    traded TEXT NOT NULL,
    title TEXT NOT NULL,
    shares REAL,
    price REAL,
    shares_after REAL,
    indirect INTEGER NOT NULL,
    nature TEXT,
    holders TEXT,
    holder_in_exhibit INTEGER NOT NULL,
    unpriced TEXT
  );
  CREATE INDEX trades_filing ON trades(filing);
  CREATE INDEX trades_issuer ON trades(issuer, traded);
  CREATE INDEX trades_date ON trades(code, traded, issuer);
  CREATE TABLE other_rows (
    filing INTEGER NOT NULL,
    derivative INTEGER NOT NULL,
    n INTEGER NOT NULL,
    code TEXT NOT NULL,
    traded TEXT,
    title TEXT NOT NULL,
    shares REAL,
    price REAL,
    PRIMARY KEY (filing, derivative, n)
  ) WITHOUT ROWID;
  CREATE TABLE daily_indexes (
    load INTEGER NOT NULL,
    day TEXT NOT NULL,
    posted TEXT NOT NULL,
    PRIMARY KEY (load, day)
  ) WITHOUT ROWID;
  CREATE TABLE unread_filings (
    load INTEGER NOT NULL,
    accession TEXT NOT NULL,
    form TEXT NOT NULL,
    filed TEXT NOT NULL,
    paths TEXT NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    tried_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (load, accession)
  ) WITHOUT ROWID;`;

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** An owner as `form4_filings.owners` keeps it. */
type StoredOwner = [cik: string, name: string, relationship: string, officerOrDirector: 0 | 1];

/** Writes filings and rows under one load. Call it inside `load.write`. */
export class InsiderWriter {
  private readonly insertFiling;
  private readonly insertTrade;
  private readonly insertOther;
  private readonly load: DataSetLoad;

  constructor(db: SqliteHandle, load: DataSetLoad) {
    this.load = load;
    this.insertFiling = db.prepare<{ id: number }>(
      'INSERT INTO form4_filings(load, accession, form, filed, period, amends, issuer, issuer_name, issuer_ticker, owners) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
    );
    this.insertTrade = db.prepare(
      'INSERT INTO trades(filing, issuer, code, traded, title, shares, price, shares_after, indirect, nature, holders, holder_in_exhibit, unpriced) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    this.insertOther = db.prepare(
      'INSERT INTO other_rows(filing, derivative, n, code, traded, title, shares, price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
  }

  /** Store a filing's own facts and return the id its rows go under. */
  filing(filing: InsiderFiling): number {
    const owners = filing.owners.map(
      ({ cik, name, officerOrDirector, relationship }): StoredOwner => [
        cik,
        name,
        relationship,
        officerOrDirector ? 1 : 0,
      ],
    );
    const stored = this.insertFiling.get(
      this.load.id,
      filing.accession,
      filing.form,
      filing.filed,
      filing.period ?? null,
      filing.amends ?? null,
      Number(filing.issuerCik),
      filing.issuerName,
      filing.issuerTicker ?? null,
      JSON.stringify(owners),
    );
    if (!stored) throw new Error('SQLite returned no id for a new filing.');
    return stored.id;
  }

  trade(filing: number, issuerCik: string, trade: OpenMarketTrade): void {
    this.insertTrade.run(
      filing,
      Number(issuerCik),
      trade.code,
      trade.traded,
      trade.title,
      trade.shares ?? null,
      trade.price ?? null,
      trade.sharesAfter ?? null,
      trade.indirect ? 1 : 0,
      trade.nature ?? null,
      trade.holders.length > 0 ? JSON.stringify(trade.holders) : null,
      trade.holderInExhibit ? 1 : 0,
      trade.unpriced ?? null,
    );
  }

  /** `n` rises in the order the filing lists its rows. Trades are written in that order. */
  otherRow(filing: number, n: number, row: FiledRow): void {
    this.insertOther.run(
      filing,
      row.derivative ? 1 : 0,
      n,
      row.code,
      row.traded ?? null,
      row.title,
      row.shares ?? null,
      row.price ?? null,
    );
  }
}

/** Filings one step of {@link removeInsiderLoad} deletes with their rows. */
const REMOVED_FILINGS = 200;

/** Delete one load's rows, a run of filings at a time. */
export function* removeInsiderLoad(db: SqliteHandle, load: number): Generator<void> {
  const next = db.prepare<{ id: number }>('SELECT id FROM form4_filings WHERE load = ? LIMIT ?');
  const removals = [
    'DELETE FROM trades WHERE filing IN (SELECT value FROM json_each(?))',
    'DELETE FROM other_rows WHERE filing IN (SELECT value FROM json_each(?))',
    'DELETE FROM form4_filings WHERE id IN (SELECT value FROM json_each(?))',
  ].map((sql) => db.prepare(sql));
  for (;;) {
    const filings = next.all(load, REMOVED_FILINGS).map(({ id }) => id);
    if (filings.length === 0) break;
    db.transaction(() => {
      for (const removal of removals) removal.run(JSON.stringify(filings));
    });
    yield;
  }
  for (const table of ['daily_indexes', 'unread_filings']) {
    db.prepare(`DELETE FROM ${table} WHERE load = ?`).run(load);
  }
  yield;
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

/** First day of the next quarter, given a quarter's first day. */
export function quarterAfter(start: string): string {
  const date = new Date(start);
  date.setUTCMonth(date.getUTCMonth() + 3);
  return date.toISOString().slice(0, 10);
}

/** Daily records from older stores can coexist with the ZIP that supersedes them. */
export function supersededDaily(sets: readonly StoredDataSet[]): string[] {
  const published = new Set(sets.filter((s) => !isDaily(s)).map((s) => s.filed_from));
  return sets.filter((s) => isDaily(s) && published.has(s.filed_from)).map((s) => s.name);
}

/** The catch-up's records are named by quarter, e.g. `2026q3 daily`. */
export const isDaily = ({ name }: StoredDataSet) => name.endsWith(' daily');

/**
 * The published records that cover filing dates without a gap up to the newest one, newest first. An
 * older record behind a missing quarter is left out, with its rows, so what the layer says it covers
 * and what it answers with are the same filings.
 */
export function coveredSets(db: SqliteHandle): StoredDataSet[] {
  const covered: StoredDataSet[] = [];
  // The catch-up publishes a quarter's record before its first day is read; it covers nothing until then.
  const stored = storedDataSets(db);
  const superseded = supersededDaily(stored);
  const sets = stored
    .filter((set) => set.filed_from <= set.filed_to && !superseded.includes(set.name))
    .sort((a, b) => b.filed_to.localeCompare(a.filed_to));
  for (const set of sets) {
    const after = covered.at(-1);
    // The last day with an index can be several days before the calendar quarter ends.
    if (after && quarterAfter(set.filed_from) !== after.filed_from) break;
    covered.push(set);
  }
  return covered;
}

/** Last filing date answered for each covered load. A day the catch-up is still reading is past it. */
const visibleLoads = (db: SqliteHandle) =>
  new Map(coveredSets(db).map((set) => [set.load, set.filed_to]));

/** What the layer holds, or `undefined` while it holds nothing. */
export function readInsiderCoverage(db: SqliteHandle): InsiderCoverage | undefined {
  return db.transaction(() => {
    const sets = coveredSets(db);
    const [newest] = sets;
    const oldest = sets.at(-1);
    if (!newest || !oldest) return;
    const unread = db.prepare<{ n: number }>(
      'SELECT COUNT(*) AS n FROM unread_filings WHERE load = ? AND filed <= ?',
    );
    return {
      filedFrom: oldest.filed_from,
      filedThrough: newest.filed_to,
      unread: sets.reduce((sum, set) => sum + (unread.get(set.load, set.filed_to)?.n ?? 0), 0),
    };
  });
}

// ---------------------------------------------------------------------------
// Reading trades
// ---------------------------------------------------------------------------

interface StoredFiling {
  accession: string;
  amends: string | null;
  filed: string;
  form: '4' | '4/A';
  id: number;
  load: number;
  owners: string;
  period: string | null;
}

/** An open-market row beside its filing. */
interface StoredTrade {
  accession: string;
  code: 'P' | 'S';
  filed: string;
  filing: number;
  form: '4' | '4/A';
  holder_in_exhibit: number;
  holders: string | null;
  id: number;
  indirect: number;
  issuer_name: string;
  issuer_ticker: string | null;
  load: number;
  nature: string | null;
  owners: string;
  price: number | null;
  shares: number | null;
  shares_after: number | null;
  title: string;
  traded: string;
  unpriced: UnpricedReason | null;
}

const storedOwners = (json: string): TradeOwner[] =>
  (JSON.parse(json) as StoredOwner[]).map(([cik, name, relationship, officerOrDirector]) => ({
    cik,
    name,
    relationship,
    officerOrDirector: officerOrDirector === 1,
  }));

/** A stored row as amendments are paired by; `trade` is its id when it is an open-market row. */
interface PairedRow extends AmendableRow {
  trade: number | undefined;
}

/** Reads one issuer's 4/As and the Form 4s they may amend, for the trades they restate. */
function restatedTrades(db: SqliteHandle) {
  const columns = 'id, load, accession, form, filed, period, amends, owners';
  const amendments = db.prepare<StoredFiling>(
    `SELECT ${columns} FROM form4_filings WHERE issuer = ? AND form = '4/A'`,
  );
  const filedOn = db.prepare<StoredFiling>(
    `SELECT ${columns} FROM form4_filings WHERE issuer = ? AND form = '4' AND filed = ?`,
  );
  const rows = db.prepare<{
    code: string;
    derivative: number;
    price: number | null;
    shares: number | null;
    shares_after: number | null;
    title: string;
    trade: number | null;
    traded: string | null;
  }>(
    `SELECT id AS trade, 0 AS derivative, id AS n, code, traded, title, shares, price, shares_after FROM trades WHERE filing = ?
     UNION ALL
     SELECT NULL, derivative, n, code, traded, title, shares, price, NULL FROM other_rows WHERE filing = ?
     ORDER BY derivative, trade, n`,
  );

  return (issuer: number, visible: ReadonlyMap<number, string>): ReadonlySet<number> => {
    const isVisible = (filing: StoredFiling) => filing.filed <= (visible.get(filing.load) ?? '');
    const amending = amendments.all(issuer).filter(isVisible);
    const dates = new Set(amending.flatMap((filing) => filing.amends ?? []));
    const originals = [...dates].flatMap((date) => filedOn.all(issuer, date)).filter(isVisible);
    if (originals.length === 0) return new Set();
    const scanned = [...amending, ...originals].map(
      (filing): ScannedForm4<PairedRow> => ({
        accession: filing.accession,
        filingDate: filing.filed,
        form: filing.form,
        parsed: {
          date_of_original_submission: filing.amends ?? undefined,
          issuer_cik: String(issuer),
          period_of_report: filing.period ?? undefined,
          reporting_owners: storedOwners(filing.owners),
          transactions: rows.all(filing.id, filing.id).map((row) => ({
            trade: row.trade ?? undefined,
            is_derivative: row.derivative === 1,
            price_per_share: row.price ?? undefined,
            security_title: row.title,
            shares_owned_after: row.shares_after ?? undefined,
            shares_traded: row.shares ?? undefined,
            transaction_code: row.code,
            transaction_date: row.traded ?? undefined,
          })),
        },
      }),
    );
    return new Set(
      pairAmendments(scanned).pairs.flatMap(({ restated }) =>
        [...restated].flatMap((row) => row.trade ?? []),
      ),
    );
  };
}

/**
 * Why each trade's price can't be used, for those of one issuer that have a reason. A stored
 * `over_10000` is judged again from what the row says of its size and security, so a row keeps no
 * verdict of the rule it was loaded under. That comes before the median, which only usable prices make.
 */
function unpricedTrades(trades: readonly StoredTrade[]): ReadonlyMap<StoredTrade, UnpricedReason> {
  const reasons = new Map<StoredTrade, UnpricedReason>();
  const usable = trades.flatMap((trade) => {
    const { title, traded, unpriced } = trade;
    const filed = { price: trade.price ?? undefined, shares: trade.shares ?? undefined, title };
    const reason = unpriced === 'over_10000' ? unpricedReason(filed) : unpriced;
    if (reason) reasons.set(trade, reason);
    return reason || filed.price === undefined
      ? []
      : { ...filed, price: filed.price, trade, traded };
  });
  const { above, below } = offMedian(usable);
  for (const { trade } of [...above, ...below]) reasons.set(trade, 'off_median');
  return reasons;
}

/** Reads the open-market trades of one issuer that match a query, each issuer in one consistent view. */
function issuerTrades(db: SqliteHandle, { code, tradedFrom, tradedTo }: InsiderTradeQuery) {
  const restatedBy = restatedTrades(db);
  const near = db.prepare<StoredTrade>(
    `SELECT t.id, t.filing, t.code, t.traded, t.title, t.shares, t.price, t.shares_after, t.indirect,
            t.nature, t.holders, t.holder_in_exhibit, t.unpriced,
            f.load, f.accession, f.form, f.filed, f.issuer_name, f.issuer_ticker, f.owners
       FROM trades t JOIN form4_filings f ON f.id = t.filing
      WHERE t.issuer = ? AND t.traded BETWEEN ? AND ?
      ORDER BY f.filed, f.accession, t.id`,
  );
  const from = shiftDate(tradedFrom, -COMPARED_DAYS);
  const to = shiftDate(tradedTo, COMPARED_DAYS);

  return (issuer: number): InsiderTrade[] =>
    db.transaction(() => {
      const visible = visibleLoads(db);
      const restated = restatedBy(issuer, visible);
      const trades = near
        .all(issuer, from, to)
        .filter(({ filed, id, load }) => filed <= (visible.get(load) ?? '') && !restated.has(id));
      const unpriced = unpricedTrades(trades);
      const issuerCik = String(issuer).padStart(10, '0');
      const ownersOf = new Map<number, TradeOwner[]>();
      return trades
        .filter((t) => t.code === code && t.traded >= tradedFrom && t.traded <= tradedTo)
        .map((trade): InsiderTrade => {
          const owners = ownersOf.get(trade.filing) ?? storedOwners(trade.owners);
          ownersOf.set(trade.filing, owners);
          const reason = unpriced.get(trade);
          return {
            accession: trade.accession,
            code: trade.code,
            filed: trade.filed,
            form: trade.form,
            holders: trade.holders === null ? [] : (JSON.parse(trade.holders) as string[]),
            indirect: trade.indirect === 1,
            issuerCik,
            issuerName: trade.issuer_name,
            owners,
            shares: trade.shares ?? 0,
            title: trade.title,
            traded: trade.traded,
            ...(trade.holder_in_exhibit === 1 && { holderInExhibit: true }),
            ...(trade.issuer_ticker !== null && { issuerTicker: trade.issuer_ticker }),
            ...(trade.nature !== null && { nature: trade.nature }),
            ...(trade.price !== null && { price: trade.price }),
            ...(trade.shares_after !== null && { sharesAfter: trade.shares_after }),
            ...(reason && { unpriced: reason }),
          };
        });
    });
}

/**
 * The trades a query matches, one array per issuer in CIK order, each trade once unless filings of
 * related owners repeat it. The event loop runs between issuers, so a year of sales holds no other
 * caller up. A file published meanwhile shows from the next issuer on.
 */
export async function* readInsiderTrades(
  db: SqliteHandle,
  query: InsiderTradeQuery,
): AsyncGenerator<InsiderTrade[]> {
  query.signal.throwIfAborted();
  const issuers = db
    .prepare<{ issuer: number }>(
      'SELECT DISTINCT issuer FROM trades WHERE code = ? AND traded BETWEEN ? AND ? ORDER BY issuer',
    )
    .all(query.code, query.tradedFrom, query.tradedTo);
  const read = issuerTrades(db, query);
  for (const { issuer } of issuers) {
    const trades = read(issuer);
    if (trades.length > 0) yield trades;
    await nextTurn();
    query.signal.throwIfAborted();
  }
}
