/**
 * @fileoverview The insider layer's daily catch-up: which days it reads, what it says it covers while
 * it does, how it goes on after a stop, a kill, or a failure, and how a quarter's file takes over.
 * SEC's page and files are a stubbed `fetch`, and the daily index a source of its own.
 * @module tests/services/edgar/mirror/insider-catch-up
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rateLimited, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallScope } from '@/services/edgar/call-scope.js';
import type { DailyForm4Source } from '@/services/edgar/daily-form4s.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import { FORM_345_SETS_URL } from '@/services/edgar/mirror/sec-data-sets.js';
import { type FormFiling, insiderSet, submissionText } from '../../../support/insider-sets.js';
import { type PostedFile, serveDataSets } from '../../../support/sec-data-sets.js';

const HOUR = 60 * 60_000;

const purchase = (accession: string, filed: string, shares = 1): FormFiling => ({
  accession,
  filed,
  rows: [{ code: 'P', shares, price: 5 }],
});

/** SEC's daily index as a source: days, their filings, and what it fails to serve. */
class FakeDays implements DailyForm4Source {
  readonly days = new Map<string, { filings: FormFiling[]; posted: string }>();
  /** Every request, in order: `list 2026-10-01`, `index 2026-10-02`, `read <path>`. */
  readonly requests: string[] = [];
  /** Called as each request is made; what it throws fails that request. */
  onRequest: ((request: string) => void | Promise<void>) | undefined;
  /** Paths answered 404. */
  readonly missing = new Set<string>();
  /** Paths answered with something that is no Form 4. */
  readonly garbled = new Set<string>();

  post(day: string, filings: FormFiling[], posted = `${day} 22:01`): void {
    this.days.set(day, { filings, posted });
  }

  /** Submissions read, without their directory. */
  get reads(): string[] {
    return this.requests.flatMap((r) => (r.startsWith('read ') ? r.slice(5) : []));
  }

  private async request(request: string, { sideRead, signal }: CallScope): Promise<void> {
    // The SEC client sends nothing for a cancelled scope.
    signal.throwIfAborted();
    expect(sideRead).toBe(true);
    this.requests.push(request);
    await this.onRequest?.(request);
  }

  async indexes(quarter: string, scope: CallScope) {
    await this.request(`list ${quarter}`, scope);
    const next = new Date(quarter);
    next.setUTCMonth(next.getUTCMonth() + 3);
    const inQuarter = [...this.days].filter(
      ([day]) => day >= quarter && Date.parse(day) < next.getTime(),
    );
    if (inQuarter.length === 0) return null;
    return inQuarter
      .map(([day, { posted }]) => ({ day, posted }))
      .sort((a, b) => a.day.localeCompare(b.day));
  }

  async form4s(day: string, scope: CallScope) {
    await this.request(`index ${day}`, scope);
    return (this.days.get(day)?.filings ?? []).map((filing) => ({
      accession: filing.accession,
      filed: filing.filed,
      form: filing.form === '4/A' ? ('4/A' as const) : ('4' as const),
      paths: [`owner/${filing.accession}`, `issuer/${filing.accession}`],
    }));
  }

  async submission(path: string, scope: CallScope) {
    await this.request(`read ${path}`, scope);
    if (this.missing.has(path)) return null;
    if (this.garbled.has(path)) return '<SEC-DOCUMENT>nothing to see';
    const accession = path.slice(path.indexOf('/') + 1);
    for (const { filings } of this.days.values()) {
      const filing = filings.find((f) => f.accession === accession);
      if (filing) return submissionText(filing);
    }
    throw new Error(`unexpected submission ${path}`);
  }
}

describe('the daily catch-up', () => {
  let dir: string;
  let mirror: EdgarMirror;
  let sec: FakeDays;
  let files: Map<string, PostedFile>;
  let dataSetRequests: string[];

  const open = (at = dir, source: DailyForm4Source | null = sec) =>
    new EdgarMirror({
      dir: at,
      userAgent: 'test test@example.com',
      ...(source && { dailyForm4s: source }),
    });
  const refresh = (signal = new AbortController().signal, of = mirror) =>
    of.runRefresh({ layers: ['insiders'], signal });
  const read = async (of = mirror): Promise<string[]> => {
    const accessions: string[] = [];
    for (const code of ['P', 'S'] as const) {
      const query = { code, tradedFrom: '2000-01-01', tradedTo: '2030-12-31' };
      const { signal } = new AbortController();
      for await (const trades of of.insiderTrades({ ...query, signal })) {
        accessions.push(...trades.map((t) => t.accession));
      }
    }
    return accessions;
  };
  const at = (time: string) => vi.setSystemTime(new Date(time));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-06T14:17:00Z') });
    dir = mkdtempSync(join(tmpdir(), 'insider-catch-up-'));
    files = new Map([['2026q3_form345.zip', insiderSet([purchase('q3', '2026-09-30')])]]);
    dataSetRequests = serveDataSets(FORM_345_SETS_URL, files);
    sec = new FakeDays();
    // A Thursday, a Friday, and the Monday after.
    sec.post('2026-10-01', [purchase('thu-1', '2026-10-01'), purchase('thu-2', '2026-10-01')]);
    sec.post('2026-10-02', [purchase('fri-1', '2026-10-02')]);
    sec.post('2026-10-05', [purchase('mon-1', '2026-10-05'), purchase('mon-2', '2026-10-05')]);
    mirror = open();
  });

  afterEach(async () => {
    await mirror.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  const ALL = ['q3', 'thu-1', 'thu-2', 'fri-1', 'mon-1', 'mon-2'];
  const READS = ['thu-1', 'thu-2', 'fri-1', 'mon-1', 'mon-2'].map((a) => `owner/${a}`);

  it('reads every day since the newest data set, oldest first, each filing once', async () => {
    await refresh();
    expect(sec.requests).toEqual([
      'list 2026-10-01',
      'index 2026-10-01',
      'read owner/thu-1',
      'read owner/thu-2',
      'index 2026-10-02',
      'read owner/fri-1',
      'index 2026-10-05',
      'read owner/mon-1',
      'read owner/mon-2',
    ]);
    expect(await read()).toEqual(ALL);
    expect(await mirror.insiderCoverage()).toEqual({
      filedFrom: '2026-07-01',
      filedThrough: '2026-10-05',
      unread: 0,
    });
  });

  it('asks for the listing alone when nothing is new', async () => {
    await refresh();
    sec.requests.length = 0;
    at('2026-10-06T15:17:00Z');
    await refresh();
    expect(sec.requests).toEqual(['list 2026-10-01']);
  });

  it('answers from a day only once all of it is read', async () => {
    const seen: string[] = [];
    sec.onRequest = async (request) => {
      const coverage = await mirror.insiderCoverage();
      seen.push(`${request}: ${coverage?.filedThrough} ${(await read()).length}`);
    };
    await refresh();
    expect(seen).toEqual([
      'list 2026-10-01: 2026-09-30 1',
      'index 2026-10-01: 2026-09-30 1',
      'read owner/thu-1: 2026-09-30 1',
      'read owner/thu-2: 2026-09-30 1',
      'index 2026-10-02: 2026-10-01 3',
      'read owner/fri-1: 2026-10-01 3',
      'index 2026-10-05: 2026-10-02 4',
      'read owner/mon-1: 2026-10-02 4',
      'read owner/mon-2: 2026-10-02 4',
    ]);
  });

  it('gives a day the rows its quarter’s file gives it, amendments across both included', async () => {
    const amended: FormFiling = {
      accession: 'amended',
      form: '4/A',
      filed: '2026-10-05',
      period: '2026-09-30',
      amends: '2026-09-30',
      rows: [{ code: 'P', shares: 2, price: 5, date: '2026-09-30' }],
    };
    const joint: FormFiling = {
      ...purchase('joint', '2026-10-05', 12.345),
      issuer: { cik: '77', name: 'Other "B" Co', ticker: 'N/A' },
      owners: [
        { cik: '9', name: 'Fund, L.P.', roles: 'TenPercentOwner' },
        { cik: '8', name: 'Pat Partner', roles: 'Director' },
      ],
      footnotes: { F1: 'Held by Fund, L.P.' },
      rows: [
        { code: 'P', shares: 12.345, price: 3.456 },
        {
          code: 'S',
          shares: 4,
          price: 0,
          indirect: true,
          nature: 'See footnote',
          notes: { NATURE_OF_OWNERSHIP: 'F1' },
        },
      ],
    };
    sec.post('2026-10-05', [amended, joint]);
    const trades = async () => {
      const all = [];
      for (const code of ['P', 'S'] as const) {
        const query = { code, tradedFrom: '2026-09-01', tradedTo: '2026-12-31' };
        const { signal } = new AbortController();
        for await (const t of mirror.insiderTrades({ ...query, signal })) all.push(...t);
      }
      return all;
    };
    await refresh();
    const daily = await trades();
    // The purchase the quarter's file holds is restated by a 4/A read from the daily index.
    expect(daily.map((t) => t.accession).sort()).toEqual([
      'amended',
      'fri-1',
      'joint',
      'joint',
      'thu-1',
      'thu-2',
    ]);

    at('2027-01-08T14:17:00Z');
    const rounded = {
      ...joint,
      rows: joint.rows?.map((row, i) => (i === 0 ? { ...row, shares: 12.35, price: 3.46 } : row)),
    } as FormFiling;
    files.set(
      '2026q4_form345.zip',
      insiderSet([
        ...(sec.days.get('2026-10-01')?.filings ?? []),
        purchase('fri-1', '2026-10-02'),
        amended,
        rounded,
      ]),
    );
    await refresh();
    expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-12-31');
    expect(await trades()).toEqual(daily);
  });

  describe('going on', () => {
    it('reads no filing twice however often it is stopped between filings', async () => {
      let stops = 0;
      for (;;) {
        const stop = new AbortController();
        const before = sec.requests.length;
        try {
          await mirror.runRefresh({
            layers: ['insiders'],
            signal: stop.signal,
            // The first page after any request of this run ends it.
            onProgress: () => {
              if (sec.requests.length > before) stop.abort();
            },
          });
          break;
        } catch {
          stops++;
        }
      }
      expect(stops).toBeGreaterThan(3);
      expect(sec.reads).toEqual(READS);
      expect(await read()).toEqual(ALL);
      expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-10-05');
    });

    it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])(
      'goes on from a stop during request %i, repeating that request alone',
      async (nth) => {
        const stop = new AbortController();
        sec.onRequest = () => {
          if (sec.requests.length !== nth) return;
          stop.abort(new Error('shutting down'));
          stop.signal.throwIfAborted();
        };
        await expect(refresh(stop.signal)).rejects.toThrow('shutting down');
        const { filedThrough } = (await mirror.insiderCoverage()) ?? {};
        const stored = (await read()).length;
        expect(stored).toBe(
          { '2026-09-30': 1, '2026-10-01': 3, '2026-10-02': 4 }[filedThrough as '2026-09-30'],
        );
        const stoppedAt = sec.requests.at(-1) as string;
        await refresh();
        const repeated = sec.reads.filter((path, i) => sec.reads.indexOf(path) !== i);
        expect(repeated).toEqual(stoppedAt.startsWith('read ') ? [stoppedAt.slice(5)] : []);
        expect(await read()).toEqual(ALL);
      },
    );

    it.each([1, 3, 4, 5, 6, 9])(
      'goes on from the file a kill during request %i leaves',
      async (nth) => {
        const killed = join(dir, 'killed');
        let readBefore: string[] = [];
        sec.onRequest = () => {
          if (sec.requests.length !== nth) return;
          const inFlight = sec.requests.at(-1)?.startsWith('read ') ? 1 : 0;
          readBefore = sec.reads.slice(0, sec.reads.length - inFlight);
          mkdirSync(killed);
          for (const name of ['insiders.sqlite', 'insiders.sqlite-wal']) {
            if (existsSync(join(dir, name))) copyFileSync(join(dir, name), join(killed, name));
          }
        };
        await refresh();
        sec.onRequest = undefined;
        sec.requests.length = 0;
        // The dead run's lease has to lapse first.
        at('2026-10-06T14:27:00Z');
        const next = open(killed);
        try {
          expect((await next.insiderCoverage())?.unread).toBe(0);
          await refresh(undefined, next);
          expect(sec.reads).toEqual(READS.filter((path) => !readBefore.includes(path)));
          expect(await read(next)).toEqual(ALL);
        } finally {
          await next.close();
        }
      },
    );

    it('ends the run on a 429, and the next run goes on', async () => {
      sec.onRequest = (request) => {
        if (request === 'read owner/fri-1') {
          throw rateLimited('SEC is rate-limiting this server.', { reason: 'rate_limited' });
        }
      };
      await expect(refresh()).rejects.toMatchObject({ data: { reason: 'rate_limited' } });
      expect(sec.requests.at(-1)).toBe('read owner/fri-1');
      expect(await mirror.insiderCoverage()).toMatchObject({
        filedThrough: '2026-10-01',
        unread: 0,
      });
      sec.onRequest = undefined;
      sec.requests.length = 0;
      await refresh();
      expect(sec.reads).toEqual(['owner/fri-1', 'owner/mon-1', 'owner/mon-2']);
      expect(await read()).toEqual(ALL);
    });

    it('waits its turn again when callers kept a request from being sent', async () => {
      let refused = 0;
      sec.onRequest = (request) => {
        if (request !== 'read owner/fri-1' || refused++ >= 3) return;
        throw timeout('This read waited 10 s for a pacer slot.');
      };
      await refresh();
      expect(refused).toBe(4);
      expect(await mirror.insiderCoverage()).toMatchObject({
        filedThrough: '2026-10-05',
        unread: 0,
      });
    });

    it('refuses to run beside another process on the same store', async () => {
      const other = open();
      let refusal: unknown;
      sec.onRequest = async (request) => {
        if (request !== 'read owner/thu-2') return;
        const before = sec.requests.length;
        refusal = await refresh(undefined, other).catch((err: unknown) => err);
        expect(sec.requests.length).toBe(before);
      };
      await refresh();
      expect(refusal).toMatchObject({ data: { reason: 'sync_locked' } });
      expect(await read()).toEqual(ALL);
      await other.close();
    });
  });

  describe('filings SEC does not serve', () => {
    const unserved = (accession: string) => {
      sec.missing.add(`owner/${accession}`).add(`issuer/${accession}`);
    };

    it('reads a filing from another filer’s directory when the first answers 404', async () => {
      sec.missing.add('owner/fri-1');
      await refresh();
      expect(sec.reads).toContain('issuer/fri-1');
      expect(await mirror.insiderCoverage()).toMatchObject({ unread: 0 });
      expect(await read()).toEqual(ALL);
    });

    it('counts one as unread, reads the days after it, and gets it once SEC serves it', async () => {
      unserved('thu-1');
      await refresh();
      expect(await mirror.insiderCoverage()).toMatchObject({
        filedThrough: '2026-10-05',
        unread: 1,
      });
      expect(await read()).toEqual(ALL.filter((a) => a !== 'thu-1'));

      sec.requests.length = 0;
      at('2026-10-06T14:47:00Z');
      await refresh();
      expect(sec.reads).toEqual([]);

      sec.missing.clear();
      at('2026-10-06T15:17:00Z');
      await refresh();
      expect(sec.reads).toEqual(['owner/thu-1']);
      expect(await mirror.insiderCoverage()).toMatchObject({ unread: 0 });
      expect(await read()).toEqual(ALL);
    });

    it('asks less and less often for one that keeps failing, never less than daily', async () => {
      unserved('thu-1');
      const asked: number[] = [];
      for (let hour = 0; hour < 24 * 25; hour++) {
        vi.setSystemTime(new Date(Date.parse('2026-10-06T14:17:00Z') + hour * HOUR));
        sec.requests.length = 0;
        await refresh();
        if (sec.reads.some((path) => path.endsWith('thu-1'))) asked.push(hour);
      }
      expect(asked.slice(0, 5)).toEqual([0, 1, 3, 6, 10]);
      const gaps = asked.slice(1).map((hour, i) => hour - (asked[i] ?? 0));
      expect(Math.max(...gaps)).toBe(24);
      expect((await mirror.insiderCoverage())?.unread).toBe(1);
    });

    it('counts a filing it cannot parse the same way', async () => {
      sec.garbled.add('owner/mon-1');
      await refresh();
      expect(await mirror.insiderCoverage()).toEqual({
        filedFrom: '2026-07-01',
        filedThrough: '2026-10-05',
        unread: 1,
      });
      expect(await read()).toEqual(ALL.filter((a) => a !== 'mon-1'));
    });

    it('ends the run after five failures in a row, and the next one goes on past them', async () => {
      const many = Array.from({ length: 12 }, (_, i) =>
        purchase(`many-${String(i).padStart(2, '0')}`, '2026-10-05'),
      );
      sec.post('2026-10-05', many);
      sec.onRequest = (request) => {
        if (request.startsWith('read owner/many')) {
          throw serviceUnavailable('SEC answered HTTP 503.', { reason: 'sec_unavailable' });
        }
      };
      await expect(refresh()).rejects.toMatchObject({ data: { reason: 'sec_unavailable' } });
      expect(sec.reads.filter((path) => path.includes('many'))).toHaveLength(5);
      // The day isn't whole, so it isn't covered, and its failures count for nothing yet.
      expect(await mirror.insiderCoverage()).toMatchObject({
        filedThrough: '2026-10-02',
        unread: 0,
      });

      sec.onRequest = undefined;
      sec.requests.length = 0;
      await refresh();
      expect(sec.reads).toEqual(many.slice(5).map((f) => `owner/${f.accession}`));
      expect(await mirror.insiderCoverage()).toMatchObject({
        filedThrough: '2026-10-05',
        unread: 5,
      });

      at('2026-10-06T15:17:00Z');
      await refresh();
      expect(await mirror.insiderCoverage()).toMatchObject({ unread: 0 });
      expect((await read()).filter((a) => a.startsWith('many'))).toHaveLength(12);
    });
  });

  describe('days', () => {
    it('stops before a day whose index SEC lists and does not serve', async () => {
      sec.onRequest = (request) => {
        if (request === 'index 2026-10-02') throw serviceUnavailable('SEC answered HTTP 503.');
      };
      await expect(refresh()).rejects.toThrow('503');
      expect(sec.requests.at(-1)).toBe('index 2026-10-02');
      expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-10-01');
      sec.onRequest = undefined;
      await refresh();
      expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-10-05');
      expect(sec.reads).toEqual(READS);
    });

    it('reads a day SEC posts after a later one, and what it adds to a day posted again', async () => {
      const friday = sec.days.get('2026-10-02')?.filings ?? [];
      sec.days.delete('2026-10-02');
      await refresh();
      expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-10-05');
      sec.requests.length = 0;

      sec.post('2026-10-02', friday);
      sec.post(
        '2026-10-01',
        [...(sec.days.get('2026-10-01')?.filings ?? []), purchase('thu-3', '2026-10-01')],
        '2026-10-06 21:50',
      );
      const unread: Array<number | undefined> = [];
      sec.onRequest = async (request) => {
        if (request.startsWith('read')) unread.push((await mirror.insiderCoverage())?.unread);
      };
      at('2026-10-07T03:17:00Z');
      await refresh();
      expect(sec.reads).toEqual(['owner/thu-3', 'owner/fri-1']);
      // Both days are covered already, so what they add counts as unread until it is read.
      expect(unread).toEqual([1, 1]);
      expect((await mirror.insiderCoverage())?.unread).toBe(0);
      expect(await read()).toEqual(['q3', 'thu-1', 'thu-2', 'thu-3', 'fri-1', 'mon-1', 'mon-2']);
    });

    it('covers no more than the data set while a new quarter has no index yet', async () => {
      sec.days.clear();
      at('2026-10-01T14:17:00Z');
      await refresh();
      expect(await mirror.insiderCoverage()).toEqual({
        filedFrom: '2026-07-01',
        filedThrough: '2026-09-30',
        unread: 0,
      });
    });

    it('fails when a quarter it has read from loses its listing', async () => {
      await refresh();
      sec.days.clear();
      await expect(refresh()).rejects.toThrow(/did not serve its listing.*2026q4 daily/);
      expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-10-05');
    });

    it('takes the days EDGAR’s clock has, not the server’s', async () => {
      // 22:30 on 30 September in New York, and 1 October in UTC.
      at('2026-10-01T02:30:00Z');
      await refresh();
      expect(sec.requests).toEqual([]);
    });
  });

  describe('quarters', () => {
    it('does not reopen a stored quarter when its link disappears and returns', async () => {
      const q3 = insiderSet([purchase('q3', '2026-09-30')]);
      files.set('2026q2_form345.zip', insiderSet([purchase('q2', '2026-06-30')]));
      sec.post('2026-09-30', [purchase('q3', '2026-09-30')]);
      await refresh();
      files.delete('2026q3_form345.zip');
      sec.requests.length = 0;
      await refresh();
      files.set('2026q3_form345.zip', q3);
      await refresh();
      expect(sec.requests).toEqual(['list 2026-10-01', 'list 2026-10-01']);
      expect(await read()).toEqual(['q2', ...ALL]);
    });

    it('ignores a legacy daily copy before syncing and retires it without reloading the file', async () => {
      await refresh();
      const db = await mirror.insiders.raw();
      // Recreate a second published load left beside the ZIP by an earlier refresh.
      db.exec(`
        INSERT INTO loads(name) VALUES ('2026q3 daily');
        INSERT INTO data_sets(name, filed_from, filed_to, bytes, last_modified, load)
          VALUES ('2026q3 daily', '2026-07-01', '2026-09-30', 0, '', last_insert_rowid());
        INSERT INTO unread_filings(load, accession, form, filed, paths)
          SELECT load, 'old', '4', '2026-09-30', '[]' FROM data_sets WHERE name = '2026q3 daily';
        INSERT INTO form4_filings(load, accession, form, filed, issuer, issuer_name, owners)
          SELECT d.load, f.accession, f.form, f.filed, f.issuer, f.issuer_name, f.owners
          FROM data_sets d, form4_filings f WHERE d.name = '2026q3 daily' AND f.accession = 'q3';
        INSERT INTO trades(filing, issuer, code, traded, title, shares, price, indirect, holder_in_exhibit)
          VALUES (last_insert_rowid(), 1000, 'P', '2026-09-30', 'Common Stock', 1, 5, 0, 0);
      `);
      await mirror.close();
      mirror = open();
      expect((await mirror.insiderCoverage())?.unread).toBe(0);
      expect(await read()).toEqual(ALL);
      dataSetRequests.length = 0;
      sec.requests.length = 0;
      await refresh();
      expect(dataSetRequests).toEqual(['GET page']);
      expect(sec.requests).toEqual(['list 2026-10-01']);
      const reopened = await mirror.insiders.raw();
      expect(reopened.prepare("SELECT * FROM loads WHERE name = '2026q3 daily'").all()).toEqual([]);
      expect(reopened.prepare('SELECT * FROM unread_filings').all()).toEqual([]);
      expect(await read()).toEqual(ALL);
    });

    it.each([
      ['2024q1', '2024-01-01', '2024-06-28', '2024-07-01'],
      ['2023q3', '2023-07-01', '2023-12-29', '2024-01-02'],
    ])(
      'joins daily quarters after %s across days without an index',
      async (q, start, last, first) => {
        files.clear();
        files.set(`${q}_form345.zip`, insiderSet([purchase('zip', start)]));
        sec.days.clear();
        sec.post(last, [purchase('before', last), purchase('unread', last)]);
        sec.garbled.add('owner/unread');
        sec.post(first, [purchase('after', first)]);
        at(`${first}T23:00:00Z`);
        await refresh();
        expect(await mirror.insiderCoverage()).toEqual({
          filedFrom: start,
          filedThrough: first,
          unread: 1,
        });
        expect(await read()).toEqual(['zip', 'before', 'after']);
      },
    );

    it('reports the first file failure even if the daily listing fails afterwards', async () => {
      files.set('2026q3_form345.zip', { ...insiderSet([]), status: 503 });
      sec.onRequest = () => {
        throw new Error('listing failed');
      };
      await expect(refresh()).rejects.toMatchObject({ data: { status: 503 } });
      expect(sec.requests).toEqual(['list 2026-10-01']);
      expect(await mirror.insiderCoverage()).toBeUndefined();
    });

    it('stops immediately on a rate-limited ZIP', async () => {
      files.set('2026q3_form345.zip', { ...insiderSet([]), status: 429 });
      await expect(refresh()).rejects.toMatchObject({ data: { status: 429 } });
      expect(sec.requests).toEqual([]);
    });

    it('retains a download failure when the daily catch-up runs out of time', async () => {
      const stop = new AbortController();
      files.set('2026q3_form345.zip', { ...insiderSet([]), status: 503 });
      sec.onRequest = () => {
        stop.abort(new DOMException('Budget expired', 'TimeoutError'));
        stop.signal.throwIfAborted();
      };
      await expect(refresh(stop.signal)).rejects.toMatchObject({ data: { status: 503 } });
    });

    it('drops a quarter’s daily rows in the commit that publishes its file', async () => {
      sec.missing.add('owner/thu-1').add('issuer/thu-1');
      await refresh();
      expect((await mirror.insiderCoverage())?.unread).toBe(1);

      at('2027-01-08T14:17:00Z');
      sec.post('2027-01-04', [purchase('jan', '2027-01-04')]);
      const everything = [...sec.days.values()].flatMap((d) => d.filings);
      const q4 = everything.filter((f) => f.accession !== 'jan');
      files.set('2026q4_form345.zip', insiderSet(q4));
      const during: number[] = [];
      sec.onRequest = async () => {
        during.push((await read()).length);
      };
      sec.requests.length = 0;
      await refresh();
      expect(sec.requests).toEqual(['list 2027-01-01', 'index 2027-01-04', 'read owner/jan']);
      expect(new Set(during)).toEqual(new Set([ALL.length]));
      expect(await read()).toEqual([...ALL, 'jan']);
      expect(await mirror.insiderCoverage()).toEqual({
        filedFrom: '2026-07-01',
        filedThrough: '2027-01-04',
        unread: 0,
      });
      const db = await mirror.insiders.raw();
      for (const table of ['form4_filings', 'daily_indexes', 'unread_filings']) {
        const left = db
          .prepare<{ n: number }>(
            `SELECT COUNT(*) AS n FROM ${table} WHERE load NOT IN (SELECT load FROM data_sets)`,
          )
          .get();
        expect(left, table).toEqual({ n: 0 });
      }
    });

    it('reads on into the next quarter while SEC has not posted the last one’s file', async () => {
      await refresh();
      at('2027-01-05T14:17:00Z');
      sec.post('2026-12-31', [purchase('dec', '2026-12-31')]);
      sec.post('2027-01-04', [purchase('jan', '2027-01-04')]);
      sec.requests.length = 0;
      await refresh();
      expect(sec.requests).toEqual([
        'list 2026-10-01',
        'index 2026-12-31',
        'read owner/dec',
        'list 2027-01-01',
        'index 2027-01-04',
        'read owner/jan',
      ]);
      expect((await mirror.insiderCoverage())?.filedThrough).toBe('2027-01-04');
      expect(await read()).toEqual([...ALL, 'dec', 'jan']);
    });

    it('keeps its rows while the quarter’s file is posted and cannot be loaded', async () => {
      await refresh();
      at('2027-01-08T14:17:00Z');
      files.set('2026q4_form345.zip', { ...insiderSet([]), status: 503 });
      sec.post('2026-10-06', [purchase('tue', '2026-10-06')]);
      await expect(refresh()).rejects.toThrow();
      expect(await read()).toEqual([...ALL, 'tue']);
      expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-10-06');
    });

    it('never reads a quarter filing by filing whose file is out and failed to load', async () => {
      files.set('2026q3_form345.zip', { ...insiderSet([]), status: 503 });
      files.set('2026q2_form345.zip', insiderSet([purchase('q2', '2026-06-30')]));
      await expect(refresh()).rejects.toThrow();
      expect(sec.requests[0]).toBe('list 2026-10-01');
      expect(sec.requests.filter((r) => r.startsWith('list'))).toEqual(['list 2026-10-01']);
    });

    it('begins no quarter while SEC’s page is down, and goes on with one begun', async () => {
      const page = globalThis.fetch;
      vi.stubGlobal('fetch', async () => new Response('down', { status: 503 }));
      await expect(refresh()).rejects.toThrow();
      expect(sec.requests).toEqual([]);

      vi.stubGlobal('fetch', page);
      await refresh();
      await mirror.close();
      mirror = open();
      vi.stubGlobal('fetch', async () => new Response('down', { status: 503 }));
      sec.post('2026-10-06', [purchase('tue', '2026-10-06')]);
      sec.requests.length = 0;
      await expect(refresh()).rejects.toThrow();
      expect(sec.requests).toEqual(['list 2026-10-01', 'index 2026-10-06', 'read owner/tue']);
      expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-10-06');
    });
  });

  it('leaves the daily index to refreshes: an init loads the files alone', async () => {
    await mirror.runInit({ layers: ['insiders'], signal: new AbortController().signal });
    expect(sec.requests).toEqual([]);
    expect(dataSetRequests).toContain('GET 2026q3_form345.zip');
    expect((await mirror.insiderCoverage())?.filedThrough).toBe('2026-09-30');
  });

  it('ends with the newest file when it is given no daily source', async () => {
    const plain = open(join(dir, 'plain'), null);
    await refresh(undefined, plain);
    expect(sec.requests).toEqual([]);
    expect((await plain.insiderCoverage())?.filedThrough).toBe('2026-09-30');
    await plain.close();
  });
});
