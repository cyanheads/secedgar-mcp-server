/**
 * @fileoverview A mirror layer filled from SEC's quarterly data sets: which files it keeps,
 * how one is loaded, and how a load becomes visible. A file's rows go into the layer's own
 * tables under a new load number, in transactions short enough to run inside a server that is
 * answering callers. They count for nothing until a `data_sets` record names that load, and the
 * framework commits that record under its sync lease, so readers go from the old rows to the
 * new ones in one commit. A load that never got there, stopped or killed, is removed by the
 * next run.
 * @module services/edgar/mirror/data-set-mirror
 */

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { conflict, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  defineMirror,
  type Mirror,
  type MirrorLogger,
  type SqliteHandle,
  type SyncContext,
  type SyncPage,
  sqliteMirrorStore,
} from '@cyanheads/mcp-ts-core/mirror';
import {
  downloadDataSet,
  fetchDataSetPage,
  headDataSet,
  type SecDataSet,
} from './sec-data-sets.js';

/** The primary table of every data-set layer: one record per published file. */
export const DATA_SETS_TABLE = 'data_sets';

/** Data-set downloads report HTTP status, while the shared SEC client can refuse a read locally. */
export const isRateLimited = (err: unknown) =>
  err instanceof McpError && (err.data?.status === 429 || err.data?.reason === 'rate_limited');

/**
 * One published record. Layer rows are visible exactly when their load is some record's `load`.
 * Records named for a `.zip` are SEC's files and are managed here; a layer that keeps rows from
 * elsewhere names their records otherwise and manages them itself.
 */
export interface StoredDataSet {
  bytes: number;
  /** First and last filing date covered, inclusive. */
  filed_from: string;
  filed_to: string;
  /** SEC's `Last-Modified` as ISO 8601; empty when SEC gave none. */
  last_modified: string;
  load: number;
  name: string;
}

/** A number for rows on their way in, and the only way to write them. */
export interface DataSetLoad {
  id: number;
  /**
   * Run `step` in one write transaction. Keep it to a few milliseconds: it blocks every caller
   * of this server. Throws once another run has taken this load for abandoned, writing nothing.
   */
  write<T>(step: () => T): T;
}

/** What a layer gets to load one file. */
export interface DataSetLoadArgs {
  db: SqliteHandle;
  /** First filing date the layer will cover once every file it keeps is loaded. */
  keptFrom: string;
  /** The records that stay published beside this file, in no order. A replaced or expired one is absent. */
  live: readonly StoredDataSet[];
  load: DataSetLoad;
  /** The downloaded zip, for `readTables`. */
  path: string;
  set: SecDataSet;
  signal: AbortSignal;
}

/** Changes to other `data_sets` records that commit with a file's own. */
export interface PublishedWith {
  records?: StoredDataSet[];
  /** Names of records to delete. Their rows are removed once the commit lands. */
  tombstones?: string[];
}

/** What a layer supplies; everything else is shared. */
export interface DataSetLayer {
  /**
   * Runs on every sync after the files, whether or not they loaded, for rows no file has yet.
   * Its pages must echo or advance `ctx.cursor`.
   */
  afterSets?(ctx: SyncContext, db: SqliteHandle): AsyncGenerator<SyncPage>;
  /** Statements that create the layer's tables, run once on a new store. */
  ddl: string;
  /** How many of the newest files to keep. */
  keep: number;
  /** The files `pageUrl` links, newest first. */
  listSets(html: string): SecDataSet[];
  /**
   * Store one file's rows under `args.load.id`. `yield` after each short step: the event loop
   * then serves waiting requests, and a stop takes effect. What it leaves is published as it
   * stands when it returns, so it throws on anything it could not read.
   */
  load(args: DataSetLoadArgs): AsyncIterable<void>;
  /** Stem of the store's file name, and the mirror's name in logs. */
  name: string;
  /** Names to unpublish under the lease before processing new files. */
  obsolete?(stored: readonly StoredDataSet[]): string[];
  pageUrl: string;
  /** Records of the layer's own that `set` replaces or changes. `live` is what stays published otherwise. */
  publishedWith?(set: SecDataSet, live: readonly StoredDataSet[]): PublishedWith;
  /** Delete every row of one load, yielding after each short step. Runs again from the start if it is stopped. */
  removeLoad(db: SqliteHandle, load: number): Iterable<void> | AsyncIterable<void>;
}

export interface DataSetMirrorOptions {
  /** `EDGAR_MIRROR_PATH`: holds the store, and a download while it is read. */
  dir: string;
  log?: MirrorLogger;
  userAgent: string;
}

/**
 * Every load that may have rows. A number is never used twice (`AUTOINCREMENT`), so a run that
 * lost its lease cannot write into its successor's load. `retired` closes one before its rows go.
 */
const LOADS_DDL = `
  CREATE TABLE IF NOT EXISTS loads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    retired INTEGER NOT NULL DEFAULT 0
  );`;

/** The writer for a load that already has its number. */
export function resumeLoad(db: SqliteHandle, id: number): DataSetLoad {
  const open = db.prepare('SELECT 1 FROM loads WHERE id = ? AND retired = 0');
  return {
    id,
    write: (step) =>
      db.transaction(() => {
        if (!open.get(id)) {
          throw conflict('This load was abandoned: another sync has taken the store over.', {
            reason: 'sync_lease_lost',
          });
        }
        return step();
      }, 'immediate'),
  };
}

/** Take a new load number. Its rows stay invisible until a `data_sets` record carries it. */
export function beginLoad(db: SqliteHandle, name: string): DataSetLoad {
  const row = db
    .prepare<{ id: number }>('INSERT INTO loads(name) VALUES (?) RETURNING id')
    .get(name);
  if (!row) throw new Error('SQLite returned no id for a new load.');
  return resumeLoad(db, row.id);
}

/** Every published record. */
export const storedDataSets = (db: SqliteHandle): StoredDataSet[] =>
  db
    .prepare<StoredDataSet>(
      `SELECT name, last_modified, bytes, filed_from, filed_to, load FROM ${DATA_SETS_TABLE}`,
    )
    .all();

const isFile = ({ name }: { name: string }) => name.toLowerCase().endsWith('.zip');

const newestFirst = (a: { filed_to: string }, b: { filed_to: string }) =>
  b.filed_to.localeCompare(a.filed_to);

/**
 * How long a stored file is trusted before SEC is asked whether it was replaced. Under a day, so
 * a job that runs hourly asks once a day however its ticks drift. An `init` always asks.
 */
const RECHECK_AFTER_MS = 23 * 60 * 60_000;

/** The sync generator of one layer. */
async function* syncDataSets(
  ctx: SyncContext,
  layer: DataSetLayer,
  opts: DataSetMirrorOptions,
  db: SqliteHandle,
): AsyncGenerator<SyncPage> {
  const { signal } = ctx;
  const request = { signal, userAgent: opts.userAgent };
  /** A page with no records still renews the lease, and is where the runner ends a run that was stopped or lost it. */
  const page = (rest: Partial<SyncPage> = {}): SyncPage => ({
    records: [],
    cursor: ctx.cursor,
    ...rest,
  });
  async function* steps(work: Iterable<void> | AsyncIterable<void>): AsyncGenerator<SyncPage> {
    for await (const _ of work) {
      await nextTurn();
      yield page();
    }
  }
  const downloadPath = (load: number) => join(opts.dir, `${layer.name}.${load}.partial`);

  /** Remove the rows and any download of loads no record names: replaced, expired, or never finished. */
  async function* removeUnpublished(): AsyncGenerator<SyncPage> {
    yield page();
    const unpublished = db
      .prepare<{ id: number }>(
        `SELECT id FROM loads WHERE id NOT IN (SELECT load FROM ${DATA_SETS_TABLE})`,
      )
      .all();
    for (const { id } of unpublished) {
      db.prepare('UPDATE loads SET retired = 1 WHERE id = ?').run(id);
      await rm(downloadPath(id), { force: true });
      yield* steps(layer.removeLoad(db, id));
      db.prepare('DELETE FROM loads WHERE id = ?').run(id);
    }
  }

  async function* loadSet(set: SecDataSet, keptFrom: string): AsyncGenerator<SyncPage> {
    const record = {
      name: set.name,
      filed_from: set.filedFrom,
      filed_to: set.filedTo,
      last_modified: '',
      bytes: 0,
      load: 0,
    };
    // A file posted again under another name covers the same dates, so it replaces the one it overlaps.
    const published = storedDataSets(db);
    const others = published.filter(
      (s) =>
        s.name !== set.name &&
        !(isFile(s) && s.filed_from <= set.filedTo && s.filed_to >= set.filedFrom),
    );
    const newest = [record, ...others.filter(isFile)].sort(newestFirst).slice(0, layer.keep);
    const extra = layer.publishedWith?.(set, others) ?? {};
    const live = others.filter(
      (s) => !extra.tombstones?.includes(s.name) && (!isFile(s) || newest.includes(s)),
    );

    const load = beginLoad(db, set.name);
    const path = downloadPath(load.id);
    try {
      opts.log?.info?.(`Downloading ${set.name}`, { url: set.url });
      const file = await downloadDataSet(set, { ...request, path });
      yield page();
      opts.log?.info?.(`Loading ${set.name}`, { bytes: file.bytes });
      yield* steps(layer.load({ db, keptFrom, live, load, path, set, signal }));
      record.bytes = file.bytes;
      record.last_modified = file.lastModified ?? '';
      record.load = load.id;
      yield page({
        records: [record, ...(extra.records ?? []).map((r) => ({ ...r }))],
        tombstones: published
          .filter((s) => s.name !== set.name && !live.includes(s))
          .map((s) => s.name),
      });
      opts.log?.info?.(`Published ${set.name}`, { filedFrom: set.filedFrom, filedTo: set.filedTo });
    } finally {
      await rm(path, { force: true });
    }
    yield* removeUnpublished();
  }

  async function* syncFiles(): AsyncGenerator<SyncPage> {
    const listed = layer.listSets(await fetchDataSetPage(layer.pageUrl, request));
    if (listed.length === 0) {
      throw serviceUnavailable(
        `SEC's data-set page links no file the ${layer.name} mirror can read, so nothing changed and the stored rows stand.`,
        { url: layer.pageUrl },
      );
    }
    const stored = new Map(storedDataSets(db).map((s) => [s.name, s]));
    // Stored files count towards the newest `keep` too, so a page missing its newest link reloads nothing older.
    const window = [
      ...listed.map((s) => ({ name: s.name, filed_from: s.filedFrom, filed_to: s.filedTo })),
      ...[...stored.values()].filter((s) => isFile(s) && !listed.some((l) => l.name === s.name)),
    ]
      .sort(newestFirst)
      .slice(0, layer.keep);
    const keptFrom = window.at(-1)?.filed_from ?? '';
    const kept = listed.filter((s) => window.some((w) => w.name === s.name));

    // Newest first: the quarter callers ask for most is answered soonest, and a later stop costs an older one.
    for (const set of kept) {
      if (stored.has(set.name)) continue;
      try {
        yield* loadSet(set, keptFrom);
      } catch (err) {
        remember(err);
      }
    }

    const checkedAt = Date.now();
    if (
      ctx.mode === 'init' ||
      !ctx.checkpoint ||
      checkedAt - Date.parse(ctx.checkpoint) >= RECHECK_AFTER_MS
    ) {
      for (const set of kept) {
        const known = stored.get(set.name);
        if (!known) continue;
        try {
          const posted = await headDataSet(set, request);
          const replaced =
            (posted.lastModified !== undefined && posted.lastModified !== known.last_modified) ||
            (posted.bytes !== undefined && posted.bytes !== known.bytes);
          if (replaced) yield* loadSet(set, keptFrom);
        } catch (err) {
          remember(err);
        }
      }
      if (failure === undefined) yield page({ checkpoint: new Date(checkedAt).toISOString() });
    }
  }

  // A file failure must not cost the layer its other files or its daily catch-up.
  let failure: unknown;
  function remember(err: unknown): void {
    if (isRateLimited(err) || (err instanceof McpError && err.data?.reason === 'sync_lease_lost'))
      throw err;
    failure ??= err;
    if (signal.aborted) throw failure;
  }
  /** The runner checks for abort outside the generator, where an earlier file error is lost. */
  async function* preserveFailure(pages: AsyncGenerator<SyncPage>): AsyncGenerator<SyncPage> {
    for await (const next of pages) {
      if (signal.aborted && failure !== undefined) throw failure;
      yield next;
    }
  }
  const tombstones = layer.obsolete?.(storedDataSets(db));
  if (tombstones?.length) yield page({ tombstones });
  yield* removeUnpublished();
  try {
    yield* preserveFailure(syncFiles());
  } catch (err) {
    remember(err);
  }
  if (layer.afterSets) {
    try {
      yield* preserveFailure(layer.afterSets(ctx, db));
    } catch (err) {
      throw failure ?? err;
    }
  }
  if (failure !== undefined) throw failure;
}

/**
 * The mirror of one data-set layer, stored in `<dir>/<layer.name>.sqlite`. Nothing opens until
 * its first use. `ready()` says only that a run has completed: what the store can answer is in
 * its `data_sets` records, which stand as each file is published.
 */
export function defineDataSetMirror(layer: DataSetLayer, opts: DataSetMirrorOptions): Mirror {
  const store = sqliteMirrorStore({
    path: join(opts.dir, `${layer.name}.sqlite`),
    table: DATA_SETS_TABLE,
    primaryKey: 'name',
    columns: {
      name: 'TEXT',
      last_modified: 'TEXT NOT NULL',
      bytes: 'INTEGER NOT NULL',
      filed_from: 'TEXT NOT NULL',
      filed_to: 'TEXT NOT NULL',
      load: 'INTEGER NOT NULL',
    },
    version: 1,
    migrations: [
      {
        version: 1,
        up: (handle) => {
          handle.exec(LOADS_DDL);
          handle.exec(layer.ddl);
        },
      },
    ],
  });
  return defineMirror({
    name: `edgar-${layer.name}`,
    store,
    sync: async function* (ctx) {
      yield* syncDataSets(ctx, layer, opts, await store.raw());
    },
    ...(opts.log && { logger: opts.log }),
  });
}
