/**
 * @fileoverview `EdgarApiService.getCusipTickers` (#373): three months of fails-to-deliver files
 * read beside a holdings answer that is whole without them. The config and mirror modules are
 * mocked, `globalThis.fetch` is stubbed and the clock is faked; the observables are the requests
 * sent, when, and what each call is answered.
 * @module tests/services/edgar/edgar-api-service.cusip-tickers
 */

import { logger } from '@cyanheads/mcp-ts-core/utils';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  },
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));

import { CallScope } from '@/services/edgar/call-scope.js';
import {
  disposeEdgarApiService,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';

const PAGE = 'https://www.sec.gov/data-research/sec-markets-data/fails-deliver-data';
const HEADER = 'SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE';
const HALVES = ['202607a', '202607b', '202608a', '202608b', '202609a', '202609b'];

type Answer = (signal: AbortSignal) => Response | Promise<Response>;

/** A half-month file of `<YYYYMMDD>|<CUSIP>|<symbol>` rows. */
const file = (...rows: string[]): Answer => {
  const body = zipSync(
    { 'cnsfails.txt': strToU8([HEADER, ...rows.map((row) => `${row}|1|X|1`), ''].join('\n')) },
    { level: 1 },
  );
  return () => new Response(body);
};
const status =
  (code: number): Answer =>
  () =>
    new Response(`status ${code}`, { status: code });
/** Headers that never come. */
const silent: Answer = (signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
const linking =
  (halves: readonly string[]): Answer =>
  () =>
    new Response(
      halves
        .map((half) => `<a href="/files/data/fails-deliver-data/cnsfails${half}.zip">x</a>`)
        .join(''),
    );

let files: Record<string, Answer[]>;
let page: Answer;
/** Every request, as the half, `page`, or the CIK read, with when it was sent. */
let sent: Array<{ at: number; what: string }>;
const asked = () => sent.map(({ what }) => what);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  vi.spyOn(logger, 'warning').mockImplementation(() => {});
  config.rateLimitRps = 1000;
  sent = [];
  files = Object.fromEntries(HALVES.map((half) => [half, [file()]]));
  files['202609b'] = [file('20260928|037833100|AAPL')];
  page = linking(HALVES);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      if (url.endsWith('/company_tickers.json')) {
        return Response.json({
          0: { cik_str: 1067983, ticker: 'BRK-B', title: 'BERKSHIRE HATHAWAY INC' },
          1: { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' },
        });
      }
      if (url.endsWith('/company_tickers_mf.json')) return Response.json({ data: [] });
      const what =
        url === PAGE
          ? 'page'
          : (/cnsfails(\w+)\.zip$/.exec(url)?.[1] ?? /CIK0*(\d+)\.json$/.exec(url)?.[1]);
      if (what === undefined) throw new Error(`unrouted fetch: ${url}`);
      sent.push({ at: Date.now(), what });
      if (what === 'page') return page(signal);
      if (url.includes('/submissions/')) {
        const columns = {
          accessionNumber: [],
          filingDate: [],
          form: [],
          primaryDocument: [],
          primaryDocDescription: [],
          reportDate: [],
        };
        return Response.json({
          name: 'X',
          tickers: [],
          exchanges: [],
          filings: { recent: columns, files: [] },
        });
      }
      const queue = files[what] ?? [status(404)];
      return ((queue.length > 1 ? queue.shift() : queue[0]) as Answer)(signal);
    }),
  );
  initEdgarApiService();
});

afterEach(() => {
  disposeEdgarApiService();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope = (signal = new AbortController().signal) => new CallScope(signal);

/** One read, and how it settled once it has. */
function read(date = '2026-09-30', caller = scope()) {
  const state: { states?: string[]; ticker?: string | undefined; rejection?: unknown } = {};
  void getEdgarApiService()
    .getCusipTickers(date, caller)
    .then(
      (tickers) => {
        state.states = tickers.months.flatMap((month) => month.files);
        state.ticker = tickers.tickerOf({ cusip: '037833100' });
      },
      (rejection: unknown) => {
        state.rejection = rejection;
      },
    );
  return state;
}

/** One read, `ms` elapsing around it. */
async function settledRead(ms = 100, date?: string) {
  const state = read(date);
  await vi.advanceTimersByTimeAsync(ms);
  return state;
}

describe('getCusipTickers — what is read', () => {
  it('reads the page, then the six files of the three months ending with the date', async () => {
    const state = await settledRead();
    expect(state.ticker).toBe('AAPL');
    expect(state.states).toEqual(Array(6).fill('read'));
    expect(asked()[0]).toBe('page');
    expect(asked().slice(1).sort()).toEqual(HALVES);
  });

  it('reads nothing again within the ticker TTL', async () => {
    await settledRead();
    await vi.advanceTimersByTimeAsync(3_000_000);
    expect((await settledRead()).ticker).toBe('AAPL');
    expect(asked()).toHaveLength(7);
  });

  it('spells a class as SEC’s ticker file does once that file is in memory, asking for none itself', async () => {
    files['202609a'] = [file('20260915|084670702|BRKB')];
    await vi.waitFor(() => getEdgarApiService().getAllEntries(scope()));
    const tickers = getEdgarApiService().getCusipTickers('2026-09-30', scope());
    await vi.advanceTimersByTimeAsync(100);
    expect((await tickers).tickerOf({ cusip: '084670702' })).toBe('BRK-B');
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => /tickers/.test(String(url)))).toHaveLength(
      2,
    );
  });

  it('does not ask for a half-month SEC’s page does not link', async () => {
    page = linking(HALVES.slice(0, 5));
    const state = await settledRead();
    expect(state.states).toEqual(['read', 'read', 'read', 'read', 'read', 'absent']);
    expect(asked()).not.toContain('202609b');
  });

  it('shares a month with a CUSIP lookup', async () => {
    await settledRead();
    const lookup = getEdgarApiService().findCusip(
      'AAPL',
      { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' },
      '2026-09',
      scope(),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect((await lookup).own).toMatchObject({ security: { cusip: '037833100' } });
    expect(asked()).toHaveLength(7);
  });

  it('holds the six months a comparison reads, each the size of SEC’s largest', async () => {
    const months = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'];
    // 17,000 symbols a month: SEC's months of 2026 hold 14,500 to 15,300.
    const rows = Array.from(
      { length: 17_000 },
      (_, i) => `|${String(i).padStart(9, '0')}|S${'ABCDEFGHIJ'.charAt(i % 10)}`,
    );
    files = {};
    for (const month of months) {
      const half = month.replaceAll('-', '');
      files[`${half}a`] = [file()];
      files[`${half}b`] = [file(...rows.map((row) => `${half}28${row}`))];
    }
    page = linking(Object.keys(files));
    await settledRead(200, '2026-09-30');
    await settledRead(200, '2026-06-30');
    expect(asked()).toHaveLength(13);
    await settledRead(200, '2026-09-30');
    await settledRead(200, '2026-06-30');
    expect(asked()).toHaveLength(13);
  });
});

describe('getCusipTickers — files and a page that fail', () => {
  it('reads the usual addresses once the page has been waited for four seconds', async () => {
    page = silent;
    const state = read();
    await vi.advanceTimersByTimeAsync(3_900);
    expect(asked()).toEqual(['page']);
    await vi.advanceTimersByTimeAsync(300);
    expect(state.ticker).toBe('AAPL');
    expect(asked()).toHaveLength(7);
  });

  it('says a file was not found, not that it is not out, when the page is unread', async () => {
    page = status(503);
    files['202609a'] = [status(404)];
    const state = await settledRead();
    expect(state.states).toEqual(['read', 'read', 'read', 'read', 'unfound', 'read']);
  });

  it.each<[string, Answer]>([
    ['never answers', silent],
    ['fails', status(503)],
  ])('settles within ten seconds with the other five files when one %s', async (_label, answer) => {
    files['202607a'] = [answer];
    const state = await settledRead(10_100);
    expect(state.ticker).toBe('AAPL');
    expect(state.states).toEqual(['unread', 'read', 'read', 'read', 'read', 'read']);
  });

  it('settles at ten seconds with no ticker when nothing answers, the page included', async () => {
    page = silent;
    for (const half of HALVES) files[half] = [silent];
    const state = read();
    await vi.advanceTimersByTimeAsync(9_900);
    expect(state).toEqual({});
    await vi.advanceTimersByTimeAsync(200);
    expect(state).toEqual({ states: Array(6).fill('unread'), ticker: undefined });
  });

  it('gives one attempt to a file that fails, and leaves the caller’s failure budget whole', async () => {
    for (const half of HALVES) files[half] = [status(503)];
    const caller = scope();
    const state = read('2026-09-30', caller);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.states).toEqual(Array(6).fill('unread'));
    expect(asked()).toHaveLength(7);
    expect(caller.spentMs).toBe(0);
  });

  it('ends with the caller’s cancel, and leaves the files to the next call', async () => {
    files['202609b'] = [
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve(file('20260928|037833100|AAPL')(new AbortController().signal) as Response),
            5_000,
          ),
        ),
    ];
    const caller = new AbortController();
    const state = read('2026-09-30', scope(caller.signal));
    await vi.advanceTimersByTimeAsync(1_000);
    caller.abort('client cancelled');
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ rejection: 'client cancelled' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await settledRead()).ticker).toBe('AAPL');
    expect(asked()).toHaveLength(7);
  });

  it('takes a month with a failed file as it is for a minute, then reads that month alone again', async () => {
    files['202609a'] = [status(503), file('20260915|594918104|MSFT')];
    expect((await settledRead()).states?.[4]).toBe('unread');
    expect((await settledRead()).states?.[4]).toBe('unread');
    expect(asked()).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await settledRead()).states).toEqual(Array(6).fill('read'));
    expect(asked().slice(7)).toEqual(['202609a', '202609b']);
  });

  it.each([
    [503, 'unread'],
    [404, 'unfound'],
  ] as const)('retries a side read’s HTTP %i on the next CUSIP lookup', async (code, state) => {
    files['202609b'] = [status(code), file('20260928|037833100|AAPL')];
    expect((await settledRead()).states?.[5]).toBe(state);
    expect((await settledRead()).states?.[5]).toBe(state);
    expect(asked()).toHaveLength(7);
    const lookup = getEdgarApiService().findCusip(
      'AAPL',
      { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' },
      '2026-09',
      scope(),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect((await lookup).own).toMatchObject({ security: { cusip: '037833100' } });
  });

  it('sends nothing while SEC’s rate-limit block stands', async () => {
    files['202607a'] = [status(429)];
    await settledRead(1_000);
    const before = asked().length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await settledRead(1_000)).states).toContain('unread');
    expect(asked()).toHaveLength(before);
  });
});

describe('getCusipTickers — beside primary reads', () => {
  it('starts a primary read at most one request behind where it would have started', async () => {
    config.rateLimitRps = 10;
    disposeEdgarApiService();
    initEdgarApiService();
    const api = getEdgarApiService();
    const state = read();
    await vi.advanceTimersByTimeAsync(0);
    // The page has come at once, so one file is with the pacer and five wait their turn.
    expect(asked()).toEqual(['page']);
    const primaries = [1, 2, 3, 4, 5].map((cik) => api.getSubmissions(String(cik), scope()));
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(primaries);

    expect(asked()).toEqual(['page', HALVES[0], '1', '2', '3', '4', '5', ...HALVES.slice(1)]);
    const starts = sent.filter(({ what }) => /^[1-5]$/.test(what)).map(({ at }) => at - from);
    // Behind the page's own slot alone they would start at 100, 200, … 500 ms.
    expect(starts).toEqual([200, 300, 400, 500, 600]);
    expect(state.ticker).toBe('AAPL');
  });
});
