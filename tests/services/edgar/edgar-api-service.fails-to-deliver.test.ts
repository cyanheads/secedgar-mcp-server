/**
 * @fileoverview `EdgarApiService.findCusip`'s read of a month's fails-to-deliver files (#329):
 * one attempt a file, shared by the calls that ask meanwhile, waited on for 10 seconds by each,
 * outside their failure budgets, and cached for the ticker TTL, or for 60 seconds with a file
 * unread; and `getFailsMonthAfter`'s search for the newest files since a month (#362). The config
 * and mirror modules are mocked, `globalThis.fetch` is stubbed and the clock is faked; the
 * observables are the requests sent and what each call is answered.
 * @module tests/services/edgar/edgar-api-service.fails-to-deliver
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
  CACHE_BYTE_LIMITS,
  disposeEdgarApiService,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';
import { FAILS_SECURITY_BYTES } from '@/services/edgar/fails-files.js';
import { SecClient } from '@/services/edgar/sec-client.js';

const PG = { cik: '0000080424', name: 'PROCTER & GAMBLE Co', ticker: 'PG' };
const HEADER = 'SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE';
const PG_ROW = '20260928|742718109|PG|28|PROCTER & GAMBLE;COM NPV|146.23';

/** A zipped half-month file holding `rows`. */
const zipped = (...rows: string[]) =>
  zipSync({ 'cnsfails.txt': strToU8([HEADER, ...rows, ''].join('\n')) }, { level: 1 });
const WITH_PG = zipped(PG_ROW);
const WITHOUT_PG = zipped();

/** Answers one file request; the signal is the request's own. */
type Answer = (signal: AbortSignal) => Response | Promise<Response>;

const bytes =
  (body: Uint8Array<ArrayBuffer>): Answer =>
  () =>
    new Response(body);
const status =
  (code: number): Answer =>
  () =>
    new Response(`status ${code}`, { status: code });
/** Headers that never come. */
const silent: Answer = (signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
/** `body` once `ms` have passed. */
const delayed =
  (ms: number, body: Uint8Array<ArrayBuffer>): Answer =>
  () =>
    new Promise((resolve) => setTimeout(() => resolve(new Response(body)), ms));
/** Headers at once, then one byte every ten seconds for as long as the body is read. */
const trickle: Answer = () => {
  let timer: ReturnType<typeof setInterval> | undefined;
  return new Response(
    new ReadableStream({
      start(controller) {
        timer = setInterval(() => controller.enqueue(new Uint8Array([80])), 10_000);
      },
      cancel: () => clearInterval(timer),
    }),
  );
};

const FAILS_PAGE = 'https://www.sec.gov/data-research/sec-markets-data/fails-deliver-data';
const USUAL_DIRECTORY = '/files/data/fails-deliver-data';

/** SEC's page as it links files, each a path on www.sec.gov. */
const linking =
  (...paths: string[]): Answer =>
  () =>
    new Response(
      `<table>${paths.map((path) => `<tr><td><a href="${path}" download>File</a></td></tr>`).join('')}</table>`,
      { headers: { 'content-type': 'text/html; charset=UTF-8' } },
    );
/** SEC's page linking each half at the address it is served at, and a file no test asks for. */
const linkingAnswered: Answer = (signal) =>
  linking(...Object.keys(answers).map(pathOf), pathOf('200907a'))(signal);

/** What each file answers, by month and half; a queue's last answer repeats. */
let answers: Record<string, Answer[]>;
/** The path a half is served at when it is not the usual one. */
let moved: Record<string, string>;
/** What SEC's page of links answers. */
let page: Answer;
const pathOf = (half: string) => moved[half] ?? `${USUAL_DIRECTORY}/cnsfails${half}.zip`;
/** The files requested, in order. */
let requested: string[];
/** Requests for the page, and for a file at an address SEC does not serve it at. */
let pageReads: number;
let misses: string[];
/** Rows served by `company_tickers_mf.json`. */
let mfTickers: [number, string, string, string][];
/** Total `fetch` calls made. */
let fetchCount: number;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  vi.spyOn(logger, 'warning').mockImplementation(() => {});
  requested = [];
  pageReads = 0;
  misses = [];
  moved = {};
  page = linkingAnswered;
  mfTickers = [];
  fetchCount = 0;
  answers = { '202609a': [bytes(WITHOUT_PG)], '202609b': [bytes(WITH_PG)] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      fetchCount++;
      if (url.endsWith('/company_tickers.json')) {
        return Response.json({ '0': { cik_str: 80424, ticker: 'PG', title: PG.name } });
      }
      if (url.endsWith('/company_tickers_mf.json')) {
        return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: mfTickers });
      }
      if (url === FAILS_PAGE) {
        pageReads++;
        return page(init.signal as AbortSignal);
      }
      const half = /cnsfails(\d{6}[ab])\w*\.zip$/.exec(url)?.[1];
      if (half === undefined) throw new Error(`unrouted fetch: ${url}`);
      if (url !== `https://www.sec.gov${pathOf(half)}`) {
        misses.push(half);
        return new Response('Not Found', { status: 404 });
      }
      requested.push(half);
      const queue = answers[half] ?? [status(404)];
      const answer = (queue.length > 1 ? queue.shift() : queue[0]) as Answer;
      return answer(init.signal as AbortSignal);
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

/** `findCusip` for PG, and how it settled once it has. */
function lookUp(month = '2026-09', caller = scope()) {
  const state: { outcome?: string; rejection?: unknown } = {};
  const settled = getEdgarApiService()
    .findCusip('PG', PG, month, caller)
    .then(
      ({ own }) => {
        state.outcome = 'security' in own ? own.security.cusip : own.reason;
      },
      (rejection: unknown) => {
        state.rejection = rejection;
      },
    );
  return { settled, state };
}

/** One lookup, `ms` elapsing around it. */
async function outcomeOf(ms = 100, month?: string) {
  const { state } = lookUp(month);
  await vi.advanceTimersByTimeAsync(ms);
  return state.outcome;
}

describe('findCusip — sharing and caching a month', () => {
  it('downloads each file once for two calls in a row', async () => {
    expect(await outcomeOf()).toBe('742718109');
    expect(await outcomeOf()).toBe('742718109');
    expect(requested).toEqual(['202609a', '202609b']);
  });

  it('downloads each file once for calls made together', async () => {
    const calls = [lookUp(), lookUp(), lookUp()];
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.map(({ state }) => state.outcome)).toEqual(Array(3).fill('742718109'));
    expect(requested).toEqual(['202609a', '202609b']);
  });

  it('keeps a month for the ticker TTL, then reads it again', async () => {
    await outcomeOf();
    await vi.advanceTimersByTimeAsync(config.tickerCacheTtl * 1000 - 200);
    await outcomeOf();
    expect(requested).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    await outcomeOf();
    expect(requested).toHaveLength(4);
  });

  it('keeps a month SEC serves no file for just as long', async () => {
    answers = {};
    expect(await outcomeOf()).toBe('no_files');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await outcomeOf()).toBe('no_files');
    expect(requested).toHaveLength(2);
  });

  it.each<[string, Answer, string]>([
    ['neither file read', status(503), 'unread'],
    ['one file read', bytes(WITHOUT_PG), 'unread'],
  ])('reads both again after 60 seconds with %s', async (_label, first, outcome) => {
    answers = {
      '202609a': [first, bytes(WITHOUT_PG)],
      '202609b': [status(503), bytes(WITH_PG)],
    };
    expect(await outcomeOf()).toBe(outcome);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(await outcomeOf()).toBe(outcome);
    expect(requested).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcomeOf()).toBe('742718109');
    expect(requested).toHaveLength(4);
  });

  it('drops the month used longest ago past the byte limit', async () => {
    // Two months fit the limit, three do not.
    const symbols = Math.floor(CACHE_BYTE_LIMITS.failsToDeliver / FAILS_SECURITY_BYTES / 2);
    const full = zipped(
      PG_ROW,
      ...Array.from({ length: symbols - 1 }, (_, i) => `20260928|742718109|S${i}|1|X|1`),
    );
    for (const half of ['202603a', '202606a', '202609a']) answers[half] = [bytes(full)];
    for (const month of ['2026-03', '2026-06', '2026-03', '2026-09']) await outcomeOf(100, month);
    expect(requested).toHaveLength(6);

    await outcomeOf(100, '2026-03');
    expect(requested).toHaveLength(6);
    await outcomeOf(100, '2026-06');
    expect(requested.slice(6)).toEqual(['202606a', '202606b']);
  });
});

describe('findCusip — a slow or failing read', () => {
  it.each([500, 503, 403])('gives a file answering %s one attempt', async (code) => {
    answers = { '202609a': [status(code)], '202609b': [status(code)] };
    expect(await outcomeOf(30_000)).toBe('unread');
    expect(requested).toEqual(['202609a', '202609b']);
  });

  it('logs the file and why it failed', async () => {
    answers['202609b'] = [status(503)];
    await outcomeOf();
    expect(vi.mocked(logger.warning)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warning).mock.calls[0]?.[1]).toMatchObject({
      extra: { endpoint: 'cnsfails202609b', status: 503, reason: 'sec_unavailable' },
    });
  });

  it('waits ten seconds and no longer, and leaves the read to the next call', async () => {
    answers['202609b'] = [delayed(12_000, WITH_PG)];
    const first = lookUp();
    await vi.advanceTimersByTimeAsync(9_900);
    expect(first.state).toEqual({});
    await vi.advanceTimersByTimeAsync(200);
    expect(first.state.outcome).toBe('unread');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await outcomeOf()).toBe('742718109');
    expect(requested).toEqual(['202609a', '202609b']);
  });

  it('answers from the file that has come once ten seconds are up', async () => {
    answers = { '202609a': [bytes(WITH_PG)], '202609b': [delayed(12_000, WITHOUT_PG)] };
    const call = lookUp();
    await vi.advanceTimersByTimeAsync(9_900);
    expect(call.state).toEqual({});
    await vi.advanceTimersByTimeAsync(200);
    expect(call.state.outcome).toBe('742718109');
  });

  it('charges the caller’s failure budget nothing', async () => {
    answers = { '202609a': [silent], '202609b': [silent] };
    const caller = scope();
    const call = lookUp('2026-09', caller);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(call.state.outcome).toBe('unread');
    expect(caller.spentMs).toBe(0);
  });

  it('ends a body that never stops trickling in after 60 seconds, for the next call to retry', async () => {
    answers = { '202609a': [trickle, bytes(WITHOUT_PG)], '202609b': [bytes(WITH_PG)] };
    expect(await outcomeOf(59_000)).toBe('742718109');
    expect(await outcomeOf(500)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    // The file that was read answers alone while the month stands.
    expect(await outcomeOf()).toBe('742718109');
    expect(requested).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await outcomeOf()).toBe('742718109');
    expect(requested).toHaveLength(4);
  });
});

describe('findCusip — one caller leaving a shared read', () => {
  it('rejects a cancelled call with its own reason, and still answers the other', async () => {
    answers['202609b'] = [delayed(5_000, WITH_PG)];
    const caller = new AbortController();
    const starter = lookUp('2026-09', scope(caller.signal));
    const joiner = lookUp();
    await vi.advanceTimersByTimeAsync(1_000);
    caller.abort('client cancelled');
    await vi.advanceTimersByTimeAsync(0);
    expect(starter.state).toEqual({ rejection: 'client cancelled' });
    expect(joiner.state).toEqual({});

    await vi.advanceTimersByTimeAsync(4_500);
    expect(joiner.state.outcome).toBe('742718109');
    expect(requested).toEqual(['202609a', '202609b']);
  });

  it('answers a call that joined late after the one that started it stopped waiting', async () => {
    answers['202609b'] = [delayed(12_000, WITH_PG)];
    const starter = lookUp();
    await vi.advanceTimersByTimeAsync(5_000);
    const joiner = lookUp();
    await vi.advanceTimersByTimeAsync(5_500);
    expect(starter.state.outcome).toBe('unread');
    expect(joiner.state).toEqual({});
    await vi.advanceTimersByTimeAsync(2_000);
    expect(joiner.state.outcome).toBe('742718109');
  });

  it('answers a call whose budget is whole when the one that started the read had spent its own', async () => {
    const spent = scope();
    // The ticker index is loaded, so the spent call asks SEC for nothing of its own.
    await outcomeOf(100, '2026-06');
    spent.charge(40_000);
    const starter = lookUp('2026-09', spent);
    const joiner = lookUp();
    await vi.advanceTimersByTimeAsync(100);
    expect(starter.state.outcome).toBe('742718109');
    expect(joiner.state.outcome).toBe('742718109');
  });

  it('starts no read for a call already cancelled', async () => {
    await outcomeOf(100, '2026-06');
    requested = [];
    const caller = new AbortController();
    caller.abort('client cancelled');
    const call = lookUp('2026-09', scope(caller.signal));
    await vi.advanceTimersByTimeAsync(100);
    expect(call.state).toEqual({ rejection: 'client cancelled' });
    expect(requested).toEqual([]);
  });
});

describe('findCusip — SEC’s rate-limit block', () => {
  it('closes the gate on a 429, sending nothing more until it reopens', async () => {
    answers = { '202609a': [status(429)], '202609b': [silent] };
    expect(await outcomeOf(16_000)).toBe('unread');
    requested = [];
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await outcomeOf()).toBe('unread');
    expect(requested).toEqual([]);
  });
});

describe('findCusip — files SEC serves at another address (#373)', () => {
  const NODE_ADD = '/files/node/add/data_distribution';

  it('follows SEC’s page to a half-month the usual address does not serve', async () => {
    moved = { '202003b': `${NODE_ADD}/cnsfails202003b.zip` };
    answers = { '202003a': [bytes(WITHOUT_PG)], '202003b': [bytes(WITH_PG)] };
    expect(await outcomeOf(100, '2020-03')).toBe('742718109');
    expect(requested).toEqual(['202003a', '202003b']);
    expect(misses).toEqual(['202003b']);
    expect(pageReads).toBe(1);
  });

  it('reads the page once for every month, and goes straight to an address it knows', async () => {
    moved = {
      '202002b': `${NODE_ADD}/cnsfails202002b.zip`,
      '202003a': `${NODE_ADD}/cnsfails202003a.zip`,
      '202003b': `${USUAL_DIRECTORY}/cnsfails202003b_0.zip`,
    };
    answers = {
      '202002a': [bytes(WITHOUT_PG)],
      '202002b': [bytes(WITH_PG)],
      '202003a': [bytes(WITHOUT_PG)],
      '202003b': [bytes(WITH_PG)],
    };
    expect(await outcomeOf(100, '2020-02')).toBe('742718109');
    expect(await outcomeOf(100, '2020-03')).toBe('742718109');
    expect(misses).toEqual(['202002b']);
    expect(pageReads).toBe(1);
  });

  it.each<[string, Answer]>([
    ['never answers', silent],
    ['answers 503', status(503)],
    ['links no file', linking('/about')],
  ])('leaves a lookup the usual address serves alone when the page %s', async (_label, answer) => {
    page = answer;
    expect(await outcomeOf(100)).toBe('742718109');
    expect(pageReads).toBe(0);
  });

  it.each<[string, Answer]>([
    ['never answers', silent],
    ['answers 503', status(503)],
    ['answers 404', status(404)],
    ['links no file', linking('/about')],
    [
      'links the address that failed',
      linking(`${USUAL_DIRECTORY}/cnsfails202609a.zip`, `${USUAL_DIRECTORY}/cnsfails202609b.zip`),
    ],
  ])(
    'keeps a 404 unconfirmed while the page %s, and asks again after 60 seconds',
    async (_label, answer) => {
      page = answer;
      answers = {
        '202609a': [status(404), bytes(WITHOUT_PG)],
        '202609b': [status(404), bytes(WITH_PG)],
      };
      const call = lookUp();
      await vi.advanceTimersByTimeAsync(4_500);
      expect(call.state.outcome).toBe('unread');
      expect(await outcomeOf(50_000)).toBe('unread');
      expect(requested).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await outcomeOf()).toBe('742718109');
    },
  );

  it('still asks the usual address for a file posted since the page was read', async () => {
    // Nothing is out for June when the page is read.
    expect(await outcomeOf(100, '2026-06')).toBe('no_files');
    answers['202611b'] = [bytes(WITH_PG)];
    expect(await outcomeOf(100, '2026-11')).toBe('742718109');
    expect(pageReads).toBe(1);
  });

  it('logs a page it cannot read', async () => {
    page = status(503);
    await outcomeOf(100, '2026-06');
    expect(vi.mocked(logger.warning)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warning).mock.calls[0]?.[1]).toMatchObject({
      extra: { endpoint: FAILS_PAGE, status: 503, reason: 'sec_unavailable' },
    });
  });
});

describe('getFailsMonthAfter — the newest files since a month (#362)', () => {
  /** The PG CUSIP in the month found, `none` with no month, and the files asked for on the way. */
  async function newestAfter(month: string, caller = scope()) {
    const found = getEdgarApiService().getFailsMonthAfter(
      month,
      ({ securities }) => securities.has('PG'),
      caller,
    );
    await vi.advanceTimersByTimeAsync(100);
    const fails = await found;
    return { files: fails?.files, pg: fails?.securities.get('PG')?.cusip };
  }
  const NOVEMBER = zipped('20261130|742718999|PG|1|PROCTER & GAMBLE;COM NPV|140.00');

  it('starts at the last whole month', async () => {
    answers['202611a'] = [bytes(NOVEMBER)];
    answers['202611b'] = [bytes(WITHOUT_PG)];
    expect(await newestAfter('2026-06')).toEqual({ files: ['read', 'read'], pg: '742718999' });
    expect(requested).toEqual(['202611a', '202611b']);
  });

  it('takes a month of which only the first half is out', async () => {
    answers['202611a'] = [bytes(NOVEMBER)];
    expect(await newestAfter('2026-06')).toEqual({ files: ['read', 'absent'], pg: '742718999' });
  });

  it('steps back over months that are not out, across a year’s end', async () => {
    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
    answers['202611a'] = [bytes(NOVEMBER)];
    expect((await newestAfter('2026-09')).pg).toBe('742718999');
    expect(requested).toEqual(['202612a', '202612b', '202611a', '202611b']);
  });

  it('steps back from a month whose files do not settle it', async () => {
    answers = {
      '202611a': [bytes(WITHOUT_PG)],
      '202610a': [bytes(WITHOUT_PG)],
      '202610b': [bytes(NOVEMBER)],
    };
    expect(await newestAfter('2026-06')).toEqual({ files: ['read', 'read'], pg: '742718999' });
    expect(requested).toEqual(['202611a', '202611b', '202610a', '202610b']);
  });

  it('gives the newest month out when none settles it, stopping at the month asked about', async () => {
    answers = {
      '202611a': [bytes(WITHOUT_PG)],
      '202610a': [bytes(WITHOUT_PG)],
      '202610b': [bytes(WITHOUT_PG)],
      '202609a': [bytes(NOVEMBER)],
    };
    expect(await newestAfter('2026-09')).toEqual({ files: ['read', 'absent'], pg: undefined });
    expect(requested).toEqual(['202611a', '202611b', '202610a', '202610b']);
  });

  it('stops at a month that failed, which may be the newest', async () => {
    answers = { '202611a': [status(503)], '202611b': [status(503)], '202610b': [bytes(NOVEMBER)] };
    expect(await newestAfter('2026-09')).toEqual({ files: ['unread', 'unread'], pg: undefined });
    expect(requested).toEqual(['202611a', '202611b']);
  });

  it('stops at an unconfirmed 404 even when an older month would settle the check', async () => {
    page = status(503);
    answers = { '202611a': [bytes(WITHOUT_PG)], '202610b': [bytes(NOVEMBER)] };
    expect(await newestAfter('2026-09')).toEqual({ files: ['read', 'unfound'], pg: undefined });
    expect(requested).toEqual(['202611a', '202611b']);
    expect(pageReads).toBe(1);
  });

  it('finds none past three months not out', async () => {
    answers = { '202608b': [bytes(NOVEMBER)] };
    expect(await newestAfter('2026-03')).toEqual({ files: undefined, pg: undefined });
    expect(requested).toEqual(['202611a', '202611b', '202610a', '202610b', '202609a', '202609b']);
  });

  it.each(['2026-11', '2026-12'])(
    'asks for nothing after %s, with no later month whole',
    async (month) => {
      answers['202611a'] = [bytes(NOVEMBER)];
      expect(await newestAfter(month)).toEqual({ files: undefined, pg: undefined });
      expect(requested).toEqual([]);
    },
  );

  it('shares the month with the lookups that read it', async () => {
    answers['202611b'] = [bytes(NOVEMBER)];
    expect(await outcomeOf(100, '2026-11')).toBe('742718999');
    expect((await newestAfter('2026-09')).pg).toBe('742718999');
    expect(requested).toEqual(['202611a', '202611b']);
  });

  it('returns an older unread month instead of a newer whole month that did not settle (#365)', async () => {
    answers = {
      '202611a': [bytes(WITHOUT_PG)],
      '202611b': [bytes(WITHOUT_PG)],
      '202610a': [bytes(WITHOUT_PG)],
      '202610b': [status(503)],
    };
    expect(await newestAfter('2026-09')).toEqual({ files: ['read', 'unread'], pg: undefined });
    expect(requested).toEqual(['202611a', '202611b', '202610a', '202610b']);
  });

  it('returns an older unread month after a newer half-posted month that did not settle (#365)', async () => {
    answers = {
      '202611a': [bytes(WITHOUT_PG)],
      '202610a': [bytes(WITHOUT_PG)],
      '202610b': [status(503)],
    };
    expect(await newestAfter('2026-09')).toEqual({ files: ['read', 'unread'], pg: undefined });
    expect(requested).toEqual(['202611a', '202611b', '202610a', '202610b']);
  });

  it('still returns immediately when a month with an unread half settles the check (#365)', async () => {
    answers = {
      '202611a': [bytes(NOVEMBER)],
      '202611b': [status(503)],
      '202610b': [bytes(WITHOUT_PG)],
    };
    expect(await newestAfter('2026-09')).toEqual({ files: ['read', 'unread'], pg: '742718999' });
    expect(requested).toEqual(['202611a', '202611b']);
  });

  it('returns null when no later month is posted yet (#365)', async () => {
    answers = {};
    const all404 = getEdgarApiService().getFailsMonthAfter(
      '2026-09',
      ({ securities }) => securities.has('PG'),
      scope(),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await all404).toBeNull();

    const noLaterMonth = getEdgarApiService().getFailsMonthAfter(
      '2026-11',
      ({ securities }) => securities.has('PG'),
      scope(),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await noLaterMonth).toBeNull();
  });
});

describe('loadFailsMonth — sideRead isolation', () => {
  const sideScope = (signal = new AbortController().signal) =>
    new CallScope(signal, { sideRead: true, singleAttempt: true });

  it('forwards sideRead: true to SecClient for side-read loads and sideRead: false for primary loads', async () => {
    const seen: Array<{ sideRead: boolean; singleAttempt: boolean; url: string }> = [];
    const orig = SecClient.prototype.tryFetchBytes;
    vi.spyOn(SecClient.prototype, 'tryFetchBytes').mockImplementation(function (
      this: SecClient,
      url,
      callScope,
    ) {
      seen.push({
        sideRead: callScope.sideRead,
        singleAttempt: callScope.singleAttempt,
        url,
      });
      return orig.call(this, url, callScope);
    });

    answers['202611a'] = [bytes(WITHOUT_PG)];
    answers['202611b'] = [bytes(WITH_PG)];
    const side = getEdgarApiService().getFailsMonthAfter(
      '2026-09',
      ({ securities }) => securities.has('PG'),
      sideScope(),
    );
    await vi.advanceTimersByTimeAsync(100);
    await side;

    expect(seen).toHaveLength(2);
    expect(seen.every((s) => s.sideRead && s.singleAttempt)).toBe(true);

    seen.length = 0;
    expect(await outcomeOf(100, '2026-09')).toBe('742718109');
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => !s.sideRead && s.singleAttempt)).toBe(true);
  });

  it('never lets a primary findCusip join an in-flight side-read load, while a later side read joins the primary', async () => {
    // Warm the ticker index so findCusip goes straight to getFailsMonth.
    await outcomeOf(100, '2026-06');
    requested = [];

    answers['202611a'] = [bytes(WITHOUT_PG), bytes(WITHOUT_PG)];
    answers['202611b'] = [delayed(5_000, WITHOUT_PG), bytes(WITH_PG)];

    const side1 = getEdgarApiService().getFailsMonthAfter(
      '2026-09',
      ({ securities }) => securities.has('PG'),
      sideScope(),
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(requested).toEqual(['202611a', '202611b']);

    // Primary findCusip starts its own primary load instead of waiting 5 s on the side read.
    const primary = lookUp('2026-11');
    // Let findCusip resolve its cached ticker index and enter getFailsMonth before side2 joins.
    await Promise.resolve();
    // A second side read joins the now-active primary load rather than launching a 3rd download.
    const side2 = getEdgarApiService().getFailsMonthAfter(
      '2026-09',
      ({ securities }) => securities.has('PG'),
      sideScope(),
    );
    await vi.advanceTimersByTimeAsync(100);

    expect(primary.state.outcome).toBe('742718109');
    expect((await side2)?.securities.get('PG')?.cusip).toBe('742718109');
    expect(requested).toEqual(['202611a', '202611b', '202611a', '202611b']);

    // When the slower side read finishes later, it must not overwrite the primary's clean cache entry.
    await vi.advanceTimersByTimeAsync(5_500);
    await vi.advanceTimersByTimeAsync(100);
    await side1;
    expect(await outcomeOf(100, '2026-11')).toBe('742718109');
    expect(requested.filter((half) => half.startsWith('202611'))).toEqual([
      '202611a',
      '202611b',
      '202611a',
      '202611b',
    ]);
  });

  it('does not cache an unread side-read failure so a subsequent primary findCusip retries immediately', async () => {
    await outcomeOf(100, '2026-06');
    requested = [];

    answers['202611a'] = [bytes(WITHOUT_PG), bytes(WITHOUT_PG)];
    answers['202611b'] = [status(503), bytes(WITH_PG)];

    const side = getEdgarApiService().getFailsMonthAfter(
      '2026-09',
      ({ securities }) => securities.has('PG'),
      sideScope(),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect((await side)?.files).toEqual(['read', 'unread']);
    expect(requested).toEqual(['202611a', '202611b']);

    // Immediately (0 s elapsed, well inside FAILS_RETRY_MS) a primary lookup retries and succeeds.
    expect(await outcomeOf(100, '2026-11')).toBe('742718109');
    expect(requested).toEqual(['202611a', '202611b', '202611a', '202611b']);
  });

  it('still caches a clean side-read month for later primary and side reads', async () => {
    await outcomeOf(100, '2026-06');
    requested = [];

    answers['202611a'] = [bytes(WITHOUT_PG)];
    answers['202611b'] = [bytes(WITH_PG)];

    const side = getEdgarApiService().getFailsMonthAfter(
      '2026-09',
      ({ securities }) => securities.has('PG'),
      sideScope(),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect((await side)?.securities.get('PG')?.cusip).toBe('742718109');
    expect(requested).toEqual(['202611a', '202611b']);

    expect(await outcomeOf(100, '2026-11')).toBe('742718109');
    expect(requested).toEqual(['202611a', '202611b']);
  });
});

describe('isListedCik (#366)', () => {
  it('matches current equity and fund-trust CIKs with zero extra fetches and excludes former-name-only CIKs', async () => {
    mfTickers = [[36405, 'S000002839', 'C000092055', 'VOO']];
    const api = getEdgarApiService();
    const call = scope();

    const entriesPromise = api.getAllEntries(call);
    await vi.advanceTimersByTimeAsync(100);
    const entries = await entriesPromise;
    const fetchesAfterWarm = fetchCount;
    // Real delisted entry in data/former-names.json: present in allEntries with no ticker.
    expect(entries.some((e) => e.cik === '0001618756' && e.ticker === undefined)).toBe(true);

    expect(await api.isListedCik('0000080424', call)).toBe(true);
    expect(await api.isListedCik('80424', call)).toBe(true);
    expect(await api.isListedCik('0000036405', call)).toBe(true);
    expect(await api.isListedCik('0001618756', call)).toBe(false);
    expect(await api.isListedCik('0009999999', call)).toBe(false);
    expect(fetchCount).toBe(fetchesAfterWarm);
  });
});
