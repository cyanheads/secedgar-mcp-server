/**
 * @fileoverview How a data-set layer keeps itself current: which files a run loads, checks, and
 * drops, and that readers see each load whole or not at all, wherever it is stopped. A small
 * two-table layer stands in for the real ones, on the real SQLite store.
 * @module tests/services/edgar/mirror/data-set-mirror
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Mirror, SyncMode } from '@cyanheads/mcp-ts-core/mirror';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginLoad,
  type DataSetLayer,
  type DataSetLoadArgs,
  defineDataSetMirror,
  resumeLoad,
  storedDataSets,
} from '@/services/edgar/mirror/data-set-mirror.js';
import { readTables } from '@/services/edgar/mirror/data-set-tables.js';
import { listForm345Sets } from '@/services/edgar/mirror/sec-data-sets.js';
import { type PostedFile, serveDataSets, tsv, zipOf } from '../../../support/sec-data-sets.js';

const PAGE = 'https://www.sec.gov/data/sets';
const POSTED = 'Mon, 05 Oct 2026 14:00:00 GMT';
const REPOSTED = 'Tue, 17 Nov 2026 14:00:00 GMT';
const quarters = (...names: string[]) => names.map((q) => `${q}_form345.zip`);

/** A posted file holding `values`, one row each. */
const posted = (values: readonly string[], lastModified = POSTED): PostedFile => ({
  lastModified,
  zip: zipOf({
    'HEAD.tsv': tsv(['K'], [['k']]),
    'ROWS.tsv': tsv(
      ['V'],
      values.map((v) => [v]),
    ),
  }),
});

describe('a mirror layer built from data sets', () => {
  let dir: string;
  let mirror: Mirror;
  let files: Map<string, PostedFile>;
  let requests: string[];
  /** Called inside a load after each table, with the number of rows written so far. */
  let during: ((stage: string, args: DataSetLoadArgs) => void | Promise<void>) | undefined;
  let overrides: Partial<DataSetLayer>;
  let loaded: DataSetLoadArgs[];

  const layer = (): DataSetLayer => ({
    name: 'sample',
    pageUrl: PAGE,
    keep: 3,
    ddl: 'CREATE TABLE items(load INTEGER NOT NULL, v TEXT NOT NULL)',
    listSets: (html) => listForm345Sets(html, PAGE),
    async *load(args) {
      loaded.push(args);
      const insert = args.db.prepare('INSERT INTO items(load, v) VALUES (?, ?)');
      for await (const { table, rows } of readTables(
        args.path,
        ['HEAD.tsv', 'ROWS.tsv'],
        args.signal,
      )) {
        if (table === 'ROWS.tsv') {
          for (const [v = ''] of rows) {
            args.load.write(() => insert.run(args.load.id, v));
            yield;
          }
        }
        await during?.(table, args);
      }
    },
    async *removeLoad(db, load) {
      const remove = db.prepare(
        'DELETE FROM items WHERE rowid IN (SELECT rowid FROM items WHERE load = ? LIMIT 2)',
      );
      while (remove.run(load).changes > 0) yield;
    },
    ...overrides,
  });

  const define = () => defineDataSetMirror(layer(), { dir, userAgent: 'test test@example.com' });
  const sync = (mode: SyncMode = 'refresh', signal = new AbortController().signal) =>
    mirror.runSync({ mode, signal });

  /** What a reader of the layer sees: every row of a published load, by file. */
  async function visible(): Promise<Record<string, string[]>> {
    const rows = (await mirror.raw())
      .prepare<{ name: string; v: string }>(
        'SELECT d.name, i.v FROM data_sets d JOIN items i ON i.load = d.load ORDER BY d.filed_to DESC, i.v',
      )
      .all();
    const out: Record<string, string[]> = {};
    for (const { name, v } of rows) {
      const file = name.replace('_form345.zip', '');
      out[file] = [...(out[file] ?? []), v];
    }
    return out;
  }
  /** Rows no reader can see, and files left beside the store. */
  async function leftovers() {
    const db = await mirror.raw();
    const count = (sql: string) => db.prepare<{ n: number }>(sql).get()?.n;
    return {
      rows: count('SELECT COUNT(*) AS n FROM items WHERE load NOT IN (SELECT load FROM data_sets)'),
      loads: count('SELECT COUNT(*) AS n FROM loads WHERE id NOT IN (SELECT load FROM data_sets)'),
      files: readdirSync(dir).filter((name) => name.endsWith('.partial')),
    };
  }
  const NONE = { rows: 0, loads: 0, files: [] };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T09:00:00Z') });
    dir = mkdtempSync(join(tmpdir(), 'data-set-mirror-'));
    during = undefined;
    overrides = {};
    loaded = [];
    files = new Map(
      quarters('2026q3', '2026q2', '2026q1', '2025q4').map((name) => [
        name,
        posted([`${name.slice(0, 6)}-a`, `${name.slice(0, 6)}-b`]),
      ]),
    );
    requests = serveDataSets(PAGE, files);
    mirror = define();
  });

  afterEach(async () => {
    await mirror.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  const THREE = {
    '2026q3': ['2026q3-a', '2026q3-b'],
    '2026q2': ['2026q2-a', '2026q2-b'],
    '2026q1': ['2026q1-a', '2026q1-b'],
  };

  it('loads the newest files it keeps, newest first, and leaves nothing behind', async () => {
    const result = await sync();
    expect(requests).toEqual([
      'GET page',
      ...quarters('2026q3', '2026q2', '2026q1').map((n) => `GET ${n}`),
    ]);
    expect(await visible()).toEqual(THREE);
    expect(await leftovers()).toEqual(NONE);
    expect(result.total).toBe(3);
    expect(storedDataSets(await mirror.raw())).toContainEqual({
      name: '2026q3_form345.zip',
      filed_from: '2026-07-01',
      filed_to: '2026-09-30',
      last_modified: '2026-10-05T14:00:00.000Z',
      bytes: files.get('2026q3_form345.zip')?.zip.byteLength,
      load: 1,
    });
    // The layer is told what will stand beside each file, and where its filing dates will start.
    expect(loaded.map((l) => l.live.map((s) => s.name))).toEqual([
      [],
      quarters('2026q3'),
      quarters('2026q3', '2026q2'),
    ]);
    expect(new Set(loaded.map((l) => l.keptFrom))).toEqual(new Set(['2026-01-01']));
  });

  it('sends one request when nothing is new, and asks once a day whether a file was replaced', async () => {
    await sync();
    requests.length = 0;
    vi.setSystemTime(new Date('2026-12-02T07:00:00Z'));
    await sync();
    expect(requests).toEqual(['GET page']);

    requests.length = 0;
    vi.setSystemTime(new Date('2026-12-02T09:00:00Z'));
    await sync();
    const heads = quarters('2026q3', '2026q2', '2026q1').map((n) => `HEAD ${n}`);
    expect(requests).toEqual(['GET page', ...heads]);

    requests.length = 0;
    await sync();
    expect(requests).toEqual(['GET page']);
    await sync('init');
    expect(requests).toEqual(['GET page', 'GET page', ...heads]);
    expect(await visible()).toEqual(THREE);
  });

  it('loads older files after a corrupt download, then reports the first failure', async () => {
    files.set('2026q3_form345.zip', { ...posted([]), body: () => 'bad' });
    files.set('2026q2_form345.zip', { ...posted([]), status: 503 });
    await expect(sync()).rejects.toThrow(/2026q3_form345.zip download ended/);
    expect(await visible()).toEqual({ '2026q1': THREE['2026q1'] });
    expect(await leftovers()).toEqual(NONE);
  });

  it('keeps a failed download visible as an error when the next file is stopped between pages', async () => {
    const stop = new AbortController();
    files.set('2026q3_form345.zip', { ...posted([]), status: 503 });
    during = () => stop.abort(new DOMException('Budget expired', 'TimeoutError'));
    await expect(sync('refresh', stop.signal)).rejects.toMatchObject({ data: { status: 503 } });
    expect(await visible()).toEqual({});
  });

  it.each([true, false])(
    'preserves the first error at a load page boundary (previous download failed: %s)',
    async (failed) => {
      const stop = new AbortController();
      const budget = new DOMException('Budget expired', 'TimeoutError');
      if (failed) files.set('2026q3_form345.zip', { ...posted([]), status: 503 });
      overrides = {
        async *load() {
          stop.abort(budget);
          yield;
        },
      };
      await mirror.close();
      mirror = define();
      const run = sync('refresh', stop.signal);
      if (failed) await expect(run).rejects.toMatchObject({ data: { status: 503 } });
      else await expect(run).rejects.toBe(budget);
      expect(await visible()).toEqual({});
    },
  );

  it('keeps failed replacements, checks later files and retries before the next daily check', async () => {
    await sync();
    vi.setSystemTime(new Date('2026-12-02T09:00:00Z'));
    files.set('2026q3_form345.zip', { ...posted([]), status: 503 });
    files.set('2026q2_form345.zip', { ...posted([], REPOSTED), body: () => 'bad' });
    files.set('2026q1_form345.zip', posted(['replacement'], REPOSTED));
    await expect(sync()).rejects.toMatchObject({ data: { status: 503 } });
    expect(await visible()).toEqual({ ...THREE, '2026q1': ['replacement'] });
    files.set('2026q3_form345.zip', posted(['third'], REPOSTED));
    files.set('2026q2_form345.zip', posted(['second'], REPOSTED));
    await sync();
    expect(await visible()).toEqual({
      '2026q3': ['third'],
      '2026q2': ['second'],
      '2026q1': ['replacement'],
    });
  });

  it('swaps in a replaced file in one commit, counting no row twice', async () => {
    await sync();
    files.set('2026q2_form345.zip', posted(['2026q2-b', '2026q2-c'], REPOSTED));
    const seen: unknown[] = [];
    during = async () => void seen.push(await visible());
    await sync('init');
    expect(seen).toEqual([THREE, THREE]);
    expect(await visible()).toEqual({ ...THREE, '2026q2': ['2026q2-b', '2026q2-c'] });
    expect(await leftovers()).toEqual(NONE);
    expect(requests.filter((r) => r.startsWith('GET 2026q2'))).toHaveLength(2);
  });

  it('notices a replaced file by its size when its date is unchanged', async () => {
    await sync();
    files.set('2026q1_form345.zip', posted(['2026q1-only']));
    await sync('init');
    expect((await visible())['2026q1']).toEqual(['2026q1-only']);
  });

  it('drops the oldest file in the commit that publishes a new one', async () => {
    await sync();
    files = new Map([['2026q4_form345.zip', posted(['2026q4-a'])], ...files]);
    requests = serveDataSets(PAGE, files);
    const names: string[][] = [];
    during = async () => void names.push(Object.keys(await visible()));
    await sync();
    expect(names).toEqual([
      ['2026q3', '2026q2', '2026q1'],
      ['2026q3', '2026q2', '2026q1'],
    ]);
    expect(Object.keys(await visible())).toEqual(['2026q4', '2026q3', '2026q2']);
    expect(await leftovers()).toEqual(NONE);
    expect(loaded.at(-1)?.live.map((s) => s.name)).toEqual(quarters('2026q3', '2026q2'));
  });

  it('keeps every stored file when the page lists fewer, and reloads nothing older for it', async () => {
    await sync();
    for (const name of quarters('2026q3', '2026q2')) files.delete(name);
    requests = serveDataSets(PAGE, files);
    await sync();
    expect(requests).toEqual(['GET page']);
    expect(await visible()).toEqual(THREE);
  });

  it('fails when the page links no file, leaving the stored ones', async () => {
    await sync();
    files.clear();
    await expect(sync()).rejects.toThrow(/links no file the sample mirror can read/);
    expect(await visible()).toEqual(THREE);
  });

  it.each([
    [
      'a download shorter than its Content-Length',
      () => ({ body: () => files.get('2026q3_form345.zip')?.zip.slice(0, -9) }),
      /ended at/,
    ],
    ['a refused download', () => ({ status: 503 }), /HTTP 503/],
    ['a zip without the table', () => ({ zip: zipOf({ 'HEAD.tsv': 'K\n' }) }), /has no ROWS\.tsv/],
  ])(
    'leaves the stored rows alone after %s, and a later run completes',
    async (_what, broken, message) => {
      files.delete('2026q3_form345.zip');
      files = new Map([...files]);
      requests = serveDataSets(PAGE, files);
      await sync();
      const before = await visible();
      const good = posted(THREE['2026q3']);
      files = new Map([['2026q3_form345.zip', good], ...files]);
      files.set('2026q3_form345.zip', { ...good, ...broken() });
      requests = serveDataSets(PAGE, files);
      await expect(sync()).rejects.toThrow(message);
      expect(await visible()).toEqual(before);
      expect((await leftovers()).files).toEqual([]);

      files.set('2026q3_form345.zip', good);
      await sync();
      expect(await visible()).toEqual(THREE);
      expect(await leftovers()).toEqual(NONE);
    },
  );

  describe('stopped while a replacement loads', () => {
    beforeEach(async () => {
      await sync();
      files.set('2026q3_form345.zip', posted(['new-1', 'new-2', 'new-3'], REPOSTED));
    });
    const AFTER = { ...THREE, '2026q3': ['new-1', 'new-2', 'new-3'] };

    it.each([
      ['during the download', undefined],
      ['after the small table', 'HEAD.tsv'],
      ['after the large table, before it is published', 'ROWS.tsv'],
    ])('%s: the store answers as before and the next run completes it', async (_when, stage) => {
      const stop = new AbortController();
      if (stage) {
        during = (table) => {
          if (table === stage) stop.abort(new Error('stopped'));
        };
      } else {
        const file = files.get('2026q3_form345.zip') as PostedFile;
        files.set('2026q3_form345.zip', {
          ...file,
          body: () =>
            new ReadableStream<Uint8Array>({
              start: (c) => c.enqueue(file.zip.slice(0, 40)),
              pull: () => stop.abort(new Error('stopped')),
            }),
        });
      }
      await expect(sync('init', stop.signal)).rejects.toThrow('stopped');
      expect(await visible()).toEqual(THREE);
      expect((await leftovers()).files).toEqual([]);
      expect((await mirror.status()).ready).toBe(true);

      during = undefined;
      files.set('2026q3_form345.zip', posted(['new-1', 'new-2', 'new-3'], REPOSTED));
      await sync('init');
      expect(await visible()).toEqual(AFTER);
      expect(await leftovers()).toEqual(NONE);
    });

    it('after it is published, with the replaced rows half removed: nothing doubles and the next run finishes', async () => {
      const stop = new AbortController();
      const { removeLoad } = layer();
      overrides = {
        async *removeLoad(db, load) {
          for await (const _ of removeLoad(db, load)) {
            stop.abort(new Error('stopped'));
            yield;
          }
        },
      };
      await mirror.close();
      mirror = define();
      await expect(sync('init', stop.signal)).rejects.toThrow('stopped');
      expect(await visible()).toEqual(AFTER);
      expect((await leftovers()).loads).toBe(1);

      overrides = {};
      await mirror.close();
      mirror = define();
      await sync();
      expect(await visible()).toEqual(AFTER);
      expect(await leftovers()).toEqual(NONE);
    });
  });

  it('clears what a killed process left: its rows, its load, and its download', async () => {
    await sync();
    const db = await mirror.raw();
    const dead = beginLoad(db, '2026q4_form345.zip');
    dead.write(() => db.prepare('INSERT INTO items(load, v) VALUES (?, ?)').run(dead.id, 'half'));
    writeFileSync(join(dir, `sample.${dead.id}.partial`), 'half a zip');
    expect(await visible()).toEqual(THREE);
    await sync();
    expect(await leftovers()).toEqual(NONE);
    expect(await visible()).toEqual(THREE);
  });

  it('refuses writes to a load another run has taken for abandoned, and never reuses its number', async () => {
    await sync();
    const db = await mirror.raw();
    const stale = beginLoad(db, 'stale');
    await sync();
    const step = vi.fn();
    expect(() => stale.write(step)).toThrow(/another sync has taken the store over/);
    expect(() => resumeLoad(db, stale.id).write(step)).toThrow(/another sync/);
    expect(step).not.toHaveBeenCalled();
    expect(beginLoad(db, 'next').id).toBeGreaterThan(stale.id);
  });

  it('replaces a file posted again under a name with the same filing dates', async () => {
    overrides = {
      listSets: (html) =>
        [...html.matchAll(/>([^<>]*\.zip)</g)].map(([, name = '']) => ({
          name,
          url: `${PAGE}/${name}`,
          filedFrom: name.startsWith('2026q3') ? '2026-07-01' : '2026-04-01',
          filedTo: name.startsWith('2026q3') ? '2026-09-30' : '2026-06-30',
        })),
    };
    files = new Map([
      ['2026q3_a.zip', posted(['old'])],
      ['2026q2_a.zip', posted(['q2'])],
    ]);
    requests = serveDataSets(PAGE, files);
    await mirror.close();
    mirror = define();
    await sync();
    files.delete('2026q3_a.zip');
    files.set('2026q3_b.zip', posted(['new']));
    await sync();
    expect(await visible()).toEqual({ '2026q3_b.zip': ['new'], '2026q2_a.zip': ['q2'] });
    expect(await leftovers()).toEqual(NONE);
  });

  describe('a layer that keeps rows of its own beside the files', () => {
    const DAILY = '2026q4 daily';

    it('replaces them in the commit that publishes their quarter’s file', async () => {
      await sync();
      const db = await mirror.raw();
      const daily = beginLoad(db, DAILY);
      daily.write(() => {
        db.prepare('INSERT INTO items(load, v) VALUES (?, ?)').run(daily.id, 'daily');
        db.prepare(
          "INSERT INTO data_sets(name, last_modified, bytes, filed_from, filed_to, load) VALUES (?, '', 0, '2026-10-01', '2026-11-30', ?)",
        ).run(DAILY, daily.id);
      });
      await sync();
      expect((await visible())[DAILY]).toEqual(['daily']);

      const asked: string[][] = [];
      overrides = {
        publishedWith: (set, live) => {
          asked.push(live.map((s) => s.name).sort());
          return set.filedTo === '2026-12-31' ? { tombstones: [DAILY] } : {};
        },
      };
      await mirror.close();
      mirror = define();
      files = new Map([['2026q4_form345.zip', posted(['filed'])], ...files]);
      serveDataSets(PAGE, files);
      const seen: unknown[] = [];
      during = async () => {
        const now = await visible();
        seen.push([now[DAILY], now['2026q4']]);
      };
      await sync();
      expect(asked).toEqual([[DAILY, ...quarters('2026q3', '2026q2', '2026q1')].sort()]);
      expect(seen).toEqual([
        [['daily'], undefined],
        [['daily'], undefined],
      ]);
      expect(loaded.at(-1)?.live.map((s) => s.name)).not.toContain(DAILY);
      expect(await visible()).toEqual({
        '2026q4': ['filed'],
        '2026q3': THREE['2026q3'],
        '2026q2': THREE['2026q2'],
      });
      expect(await leftovers()).toEqual(NONE);
    });

    it('runs its own step after the files, even when one fails, and hands it its cursor back', async () => {
      const cursors: Array<string | undefined> = [];
      let fail = true;
      overrides = {
        async *afterSets(ctx) {
          cursors.push(ctx.cursor);
          yield { records: [], cursor: '2026-12-01:25' };
          if (fail) throw new Error('SEC is down');
        },
      };
      await mirror.close();
      mirror = define();
      await expect(sync()).rejects.toThrow('SEC is down');
      expect(await visible()).toEqual(THREE);

      // The bad file is reported, and the step ran all the same.
      fail = false;
      files.set('2026q3_form345.zip', {
        ...posted(['x'], REPOSTED),
        headers: { 'content-length': '9' },
      });
      vi.setSystemTime(new Date('2026-12-03T09:00:00Z'));
      await expect(sync()).rejects.toThrow(/2026q3_form345\.zip download ended at/);
      expect(cursors).toEqual([undefined, '2026-12-01:25']);
      expect(await visible()).toEqual(THREE);

      // A run stopped among the files never reaches the step, and leaves its place for the next.
      files.set('2026q3_form345.zip', posted(['x'], REPOSTED));
      const stop = new AbortController();
      during = () => stop.abort(new Error('stopped'));
      await expect(sync('refresh', stop.signal)).rejects.toThrow('stopped');
      during = undefined;
      await sync();
      expect(cursors).toEqual([undefined, '2026-12-01:25', '2026-12-01:25']);
      expect((await visible())['2026q3']).toEqual(['x']);
    });
  });

  it('refuses a second sync of the store while one runs, from another process’s handle too', async () => {
    const second = define();
    const refused: unknown[] = [];
    during = async (table) => {
      if (table === 'HEAD.tsv' && refused.length === 0) {
        refused.push(await second.runSync({ mode: 'refresh' }).catch((err: unknown) => err));
      }
    };
    await sync();
    expect(refused).toEqual([expect.objectContaining({ data: { reason: 'sync_locked' } })]);
    expect(await visible()).toEqual(THREE);
    await second.close();
    expect(existsSync(join(dir, 'sample.sqlite'))).toBe(true);
  });
});
