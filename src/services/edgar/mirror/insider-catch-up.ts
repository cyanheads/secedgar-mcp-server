/**
 * @fileoverview Keeps the insider layer current between SEC's quarterly data sets: reads each Form 4
 * the daily index lists since the newest one, a day at a time and oldest first. Where a run left off
 * is in the store: which day indexes have been read, and which of their filings are still to be. A
 * filing's rows and its removal from that list commit together, so no filing is read twice, and a day
 * is answered from only once all its filings have been read or counted as unread.
 * @module services/edgar/mirror/insider-catch-up
 */

import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type {
  MirrorLogger,
  SqliteHandle,
  SyncContext,
  SyncPage,
} from '@cyanheads/mcp-ts-core/mirror';
import { CallScope } from '../call-scope.js';
import type { DailyForm4Source, ListedForm4 } from '../daily-form4s.js';
import { shiftDate } from '../fact-periods.js';
import { failureFields } from '../load-failure.js';
import {
  beginLoad,
  type DataSetLoad,
  resumeLoad,
  type StoredDataSet,
  storedDataSets,
} from './data-set-mirror.js';
import { isOpenMarketTrade, readForm4Submission } from './insider-filing.js';
import { InsiderWriter } from './insider-store.js';

export interface CatchUpOptions {
  log?: MirrorLogger | undefined;
  /** Last filing date of the newest data set SEC is known to have posted, whether or not it loaded. */
  newestPosted: string | undefined;
  source: DailyForm4Source;
}

/** Filings in a row that may fail before the run ends: SEC is failing, not one filing. */
const FAILURES_IN_A_ROW = 5;

const HOUR_MS = 60 * 60_000;
/** Longest wait between two tries of a filing SEC keeps failing to serve. */
const MAX_RETRY_HOURS = 24;

const month = (date: string) => Number(date.slice(5, 7));

/** First day of the calendar quarter a date is in. */
const quarterStart = (date: string) =>
  `${date.slice(0, 4)}-${String(month(date) - ((month(date) - 1) % 3)).padStart(2, '0')}-01`;

/** First day of the quarter after the one that starts on `start`. */
const quarterAfter = (start: string) => quarterStart(shiftDate(start, 100));

/** Today in New York, whose days EDGAR's are. */
const edgarToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

const DAILY = ' daily';
const recordName = (start: string) => `${start.slice(0, 4)}q${Math.ceil(month(start) / 3)}${DAILY}`;

/** Whether a record is one of the catch-up's, not one of SEC's files. */
const isDaily = ({ name }: { name: string }) => name.endsWith(DAILY);

/** The catch-up's records that a data set covering these filing dates replaces. */
export const replacedDaily = (
  set: { filedFrom: string; filedTo: string },
  live: readonly StoredDataSet[],
): string[] =>
  live
    .filter((s) => isDaily(s) && s.filed_from >= set.filedFrom && s.filed_from <= set.filedTo)
    .map((s) => s.name);

/**
 * The quarters to read, by first day: each one begun whose file has not replaced it, and each since
 * the newest file SEC has posted. Without knowing that file no quarter is begun, since the one it
 * would read filing by filing may be out whole.
 */
function openQuarters(db: SqliteHandle, newestPosted: string | undefined): string[] {
  const quarters = new Set(storedDataSets(db).flatMap((s) => (isDaily(s) ? s.filed_from : [])));
  if (newestPosted) {
    const today = edgarToday();
    for (
      let start = quarterAfter(quarterStart(newestPosted));
      start <= today;
      start = quarterAfter(start)
    ) {
      quarters.add(start);
    }
  }
  return [...quarters].sort();
}

/** Whether a side read left the queue unsent because callers' requests held it: SEC failed nothing. */
const wasUnsent = (err: unknown) =>
  err instanceof McpError &&
  err.code === JsonRpcErrorCode.Timeout &&
  err.data?.status === undefined;

const isRateLimited = (err: unknown) =>
  err instanceof McpError && err.data?.reason === 'rate_limited';

/** One request, behind every caller's: a side read that gives way however long callers keep SEC busy. */
async function sideRead<T>(
  signal: AbortSignal,
  read: (scope: CallScope) => Promise<T>,
): Promise<T> {
  for (;;) {
    try {
      return await read(new CallScope(signal, { sideRead: true }));
    } catch (err) {
      signal.throwIfAborted();
      if (!wasUnsent(err)) throw err;
    }
  }
}

/** A listed filing whose rows are not stored yet. */
interface UnreadFiling extends Omit<ListedForm4, 'paths'> {
  /** JSON. */
  paths: string;
  tries: number;
}

/** What one quarter's catch-up has read, in the layer's own tables. */
class QuarterProgress {
  private readonly db: SqliteHandle;
  private readonly load: DataSetLoad;
  private readonly writer: InsiderWriter;
  private readonly settle;
  private readonly fail;

  constructor(db: SqliteHandle, load: DataSetLoad) {
    this.db = db;
    this.load = load;
    this.writer = new InsiderWriter(db, load);
    this.settle = db.prepare('DELETE FROM unread_filings WHERE load = ? AND accession = ?');
    this.fail = db.prepare(
      'UPDATE unread_filings SET tries = tries + 1, tried_at = ? WHERE load = ? AND accession = ?',
    );
  }

  /** The time SEC posted each day index read, by day. */
  readIndexes(): Map<string, string> {
    return new Map(
      this.db
        .prepare<{ day: string; posted: string }>(
          'SELECT day, posted FROM daily_indexes WHERE load = ?',
        )
        .all(this.load.id)
        .map(({ day, posted }) => [day, posted]),
    );
  }

  /** Record a day's index and, as unread, each filing it lists that is neither stored nor waiting. */
  addIndex(day: string, posted: string, filings: readonly ListedForm4[]): void {
    const stored = this.db.prepare('SELECT 1 FROM form4_filings WHERE load = ? AND accession = ?');
    const add = this.db.prepare(
      'INSERT OR IGNORE INTO unread_filings(load, accession, form, filed, paths) VALUES (?, ?, ?, ?, ?)',
    );
    const read = this.db.prepare(
      'INSERT INTO daily_indexes(load, day, posted) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET posted = excluded.posted',
    );
    const { id } = this.load;
    this.load.write(() => {
      for (const { accession, filed, form, paths } of filings) {
        if (!stored.get(id, accession)) add.run(id, accession, form, filed, JSON.stringify(paths));
      }
      read.run(id, day, posted);
    });
  }

  /** Filings no request has been made for. */
  untried(): UnreadFiling[] {
    return this.db
      .prepare<UnreadFiling>(
        'SELECT accession, form, filed, paths, tries FROM unread_filings WHERE load = ? AND tries = 0 ORDER BY filed, accession',
      )
      .all(this.load.id);
  }

  /** Filings that failed before, each due again an hour after its first try, two after its second, and so on. */
  dueAgain(): UnreadFiling[] {
    return this.db
      .prepare<UnreadFiling>(
        `SELECT accession, form, filed, paths, tries FROM unread_filings
          WHERE load = ? AND tries > 0 AND tried_at + MIN(tries, ${MAX_RETRY_HOURS}) * ${HOUR_MS} <= ?
          ORDER BY filed, accession`,
      )
      .all(this.load.id, Date.now());
  }

  /** Store a filing and take it off the list. A filing another run has stored meanwhile is left alone. */
  store(filing: UnreadFiling, contents: NonNullable<ReturnType<typeof readForm4Submission>>): void {
    this.load.write(() => {
      if (this.settle.run(this.load.id, filing.accession).changes === 0) return;
      const id = this.writer.filing(contents.filing);
      for (const [n, row] of contents.rows.entries()) {
        if (isOpenMarketTrade(row)) this.writer.trade(id, contents.filing.issuerCik, row);
        else this.writer.otherRow(id, n, row);
      }
    });
  }

  /** Leave a filing for a later run. */
  putOff({ accession }: UnreadFiling): void {
    this.load.write(() => this.fail.run(Date.now(), this.load.id, accession));
  }
}

/**
 * Read `filings` one at a time, yielding after each. One that SEC does not serve, from any of its
 * filers' directories, or that holds no Form 4 is put off, and counts as unread until a later run
 * reads it. A 429 ends the run at once, and so do {@link FAILURES_IN_A_ROW}.
 */
async function* readFilings(
  filings: readonly UnreadFiling[],
  progress: QuarterProgress,
  { signal }: SyncContext,
  { log, source }: CatchUpOptions,
): AsyncGenerator<void> {
  let failures = 0;
  for (const filing of filings) {
    let contents: ReturnType<typeof readForm4Submission>;
    let failure: unknown;
    for (const path of JSON.parse(filing.paths) as string[]) {
      try {
        const text = await sideRead(signal, (scope) => source.submission(path, scope));
        if (text === null) continue;
        contents = readForm4Submission(text, filing);
      } catch (err) {
        signal.throwIfAborted();
        if (isRateLimited(err)) throw err;
        failure = err;
      }
      break;
    }
    if (contents) {
      progress.store(filing, contents);
      failures = 0;
    } else {
      progress.putOff(filing);
      failures += 1;
      const { accession, filed, tries } = filing;
      log?.warning?.('A Form 4 was not read, and is tried again later', {
        accession,
        filed,
        tries: tries + 1,
        ...(failure !== undefined && failureFields(failure)),
      });
      if (failures === FAILURES_IN_A_ROW) {
        throw (
          failure ??
          serviceUnavailable(
            `SEC served none of ${failures} Form 4s in a row, so the insider catch-up stops until its next run.`,
          )
        );
      }
    }
    yield;
  }
}

/** Read what one quarter's daily indexes list and the store lacks. */
async function* readQuarter(
  ctx: SyncContext,
  db: SqliteHandle,
  start: string,
  opts: CatchUpOptions,
): AsyncGenerator<SyncPage> {
  const { signal } = ctx;
  const { log, source } = opts;
  const name = recordName(start);
  /** An empty page renews the sync's lease. */
  const page = (...records: StoredDataSet[]): SyncPage => ({
    records: records.map((r) => ({ ...r })),
    cursor: ctx.cursor,
  });

  let record = storedDataSets(db).find((s) => s.name === name);
  if (!record) {
    // Published before its first day is read, or a run stopped in that day would lose what it read.
    record = {
      name,
      filed_from: start,
      filed_to: shiftDate(start, -1),
      last_modified: '',
      bytes: 0,
      load: beginLoad(db, name).id,
    };
    yield page(record);
  }
  const current = record;
  const progress = new QuarterProgress(db, resumeLoad(db, current.load));

  /** Read every untried filing, then answer from the days they complete. */
  async function* finishDays(): AsyncGenerator<SyncPage> {
    for await (const _ of readFilings(progress.untried(), progress, ctx, opts)) yield page();
    const through = [...progress.readIndexes().keys()].sort().at(-1);
    if (!through || through <= current.filed_to) return;
    current.filed_to = through;
    yield page(current);
  }

  yield* finishDays();
  const listed = await sideRead(signal, (scope) => source.indexes(start, scope));
  const read = progress.readIndexes();
  if (!listed && (read.size > 0 || quarterAfter(start) <= edgarToday())) {
    throw serviceUnavailable(`SEC did not serve its listing of the daily indexes of ${name}.`);
  }
  for (const { day, posted } of listed ?? []) {
    if (read.get(day) === posted) continue;
    const filings = await sideRead(signal, (scope) => source.form4s(day, scope));
    progress.addIndex(day, posted, filings);
    log?.info?.('Reading the Form 4s of a day', { day, listed: filings.length });
    yield* finishDays();
  }
  for await (const _ of readFilings(progress.dueAgain(), progress, ctx, opts)) yield page();
}

/** Read every Form 4 filed since the newest data set. Does nothing on an `init`, which loads files alone. */
export async function* catchUpOnForm4s(
  ctx: SyncContext,
  db: SqliteHandle,
  opts: CatchUpOptions,
): AsyncGenerator<SyncPage> {
  if (ctx.mode === 'init') return;
  for (const start of openQuarters(db, opts.newestPosted)) yield* readQuarter(ctx, db, start, opts);
}
