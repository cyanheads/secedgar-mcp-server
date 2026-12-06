/**
 * @fileoverview The submissions-feed reads behind the #269 caveat, at their own seam:
 * `AnnualReportReads` over the real `EdgarApiService`, with fake timers and
 * `globalThis.fetch` stubbed. Which taxonomies and mirror modes read, when the reads
 * start, the one attempt each gets, the deadline that ends them, the chained
 * companyfacts read, and the two failures never absorbed — the caller's cancel and the
 * call's own reads failing. The reads are side reads, yielding their pacer slots to
 * primary reads (#283). The tools' tests pin only the wiring.
 * @module tests/mcp-server/tools/annual-report-reads
 */

import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({
  userAgent: 'test test@example.com',
  rateLimitRps: 10,
  rateLimitCooldownSeconds: 600,
  tickerCacheTtl: 3600,
  mirrorFallbackLive: true,
}));
const mirror = vi.hoisted(() => ({ current: undefined as object | undefined }));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => mirror.current }));

import {
  ANNUAL_REPORT_GRACE_MS,
  AnnualReportReads,
} from '@/mcp-server/tools/annual-report-reads.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService, initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import type { CompanyFactsResponse } from '@/services/edgar/types.js';
import { feed } from '../../support/submissions-feed.js';

const padded = (cik: string) => cik.padStart(10, '0');

/** Filer 1's feed: its 2026 20-F, a 20-F/A after it, and a 6-K after that. */
const FEED_1 = feed([
  ['6-K', '2026-08-01', '2026-06-30', 'accn-6k', 1],
  ['20-F/A', '2026-07-01', '2025-12-31', 'accn-20fa', 1],
  ['20-F', '2026-04-16', '2025-12-31', 'accn-1-2026', 1],
  ['20-F', '2025-04-17', '2024-12-31', 'accn-1-2025', 1],
]);
const REPORT_1 = {
  accessionNumber: 'accn-1-2026',
  filingDate: '2026-04-16',
  form: '20-F',
  reportDate: '2025-12-31',
};
const FEED_2 = feed([['40-F', '2026-03-26', '2025-12-31', 'accn-2-2026', 1]]);
const REPORT_2 = {
  accessionNumber: 'accn-2-2026',
  filingDate: '2026-03-26',
  form: '40-F',
  reportDate: '2025-12-31',
};
const FACTS: CompanyFactsResponse = { facts: { dei: {} } };

/** How SEC answers one read: a 200 with `body`, an HTTP status, or never — until the request is aborted. */
type Answer = { delayMs: number; body?: unknown; status?: number } | 'never';

/**
 * Stub SEC: each filer's submissions and companyfacts read answers per `answers`, keyed
 * `submissions <cik>` / `companyfacts <cik>` (unpadded). Records each request as `sent <key>`
 * and each answer as `answered <key>`, beside every request's signal and the requests still
 * unsettled.
 */
function stubSec(answers: Record<string, Answer>) {
  const events: string[] = [];
  const signals: AbortSignal[] = [];
  let pending = 0;
  vi.stubGlobal('fetch', (input: string, init: RequestInit = {}) => {
    const read = /^\/(submissions|api\/xbrl\/companyfacts)\/CIK(\d{10})\.json$/.exec(
      new URL(input).pathname,
    );
    if (!read) return Promise.reject(new Error(`unrouted fetch: ${input}`));
    const key = `${read[1] === 'submissions' ? 'submissions' : 'companyfacts'} ${Number(read[2])}`;
    const answer = answers[key];
    if (!answer) return Promise.reject(new Error(`unrouted fetch: ${input}`));
    events.push(`sent ${key}`);
    if (init.signal) signals.push(init.signal);
    pending++;
    return new Promise<Response>((resolve, reject) => {
      const settle = () => {
        pending--;
        init.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        clearTimeout(timer);
        settle();
        reject(init.signal?.reason);
      };
      init.signal?.addEventListener('abort', onAbort, { once: true });
      const timer =
        answer === 'never'
          ? undefined
          : setTimeout(() => {
              settle();
              events.push(`answered ${key}`);
              resolve(
                answer.status === undefined
                  ? Response.json(answer.body)
                  : new Response(`status ${answer.status}`, { status: answer.status }),
              );
            }, answer.delayMs);
    });
  });
  return { events, signals, pending: () => pending };
}

/** A promise the test settles. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Follows a promise without awaiting it: `state()` is `pending` until it settles. */
function track<T>(promise: Promise<T>) {
  let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
  let value: T | undefined;
  let reason: unknown;
  promise.then(
    (v) => {
      state = 'fulfilled';
      value = v;
    },
    (r: unknown) => {
      state = 'rejected';
      reason = r;
    },
  );
  return { state: () => state, value: () => value, reason: () => reason };
}

const warnings = (ctx: ReturnType<typeof createMockContext>) =>
  (ctx.log as MockContextLogger).calls.filter((c) => c.level === 'warning').map((c) => c.data);

beforeEach(() => {
  vi.useFakeTimers();
  config.rateLimitRps = 10;
  config.mirrorFallbackLive = true;
  mirror.current = undefined;
  initEdgarApiService();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AnnualReportReads — which calls read (#269)', () => {
  it('reads each filer’s newest original XBRL annual report under ifrs-full, starting beside the call’s own reads', async () => {
    const sec = stubSec({
      'submissions 1': { delayMs: 50, body: FEED_1 },
      'submissions 2': { delayMs: 50, body: FEED_2 },
    });
    const ctx = createMockContext();
    const own = deferred<string>();

    const reads = new AnnualReportReads([padded('1'), padded('2')], 'ifrs-full', ctx);
    const settling = reads.settle(own.promise);
    await vi.advanceTimersByTimeAsync(1_000);
    // Both reads went out, and answered, while the call's own reads were still out.
    expect(sec.events).toEqual([
      'sent submissions 1',
      'answered submissions 1',
      'sent submissions 2',
      'answered submissions 2',
    ]);
    own.resolve('own value');

    const [value, reports] = await settling;
    expect(value).toBe('own value');
    expect(reports).toEqual(
      new Map([
        [padded('1'), REPORT_1],
        [padded('2'), REPORT_2],
      ]),
    );
  });

  it('reads nothing under us-gaap', async () => {
    const sec = stubSec({ 'submissions 1': { delayMs: 0, body: FEED_1 } });
    const reads = new AnnualReportReads([padded('1')], 'us-gaap', createMockContext());

    const [, reports] = await reads.settle(Promise.resolve('own'));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(reports.size).toBe(0);
    expect(sec.events).toEqual([]);
  });

  it('sends nothing in strict mirror mode', async () => {
    mirror.current = {};
    config.mirrorFallbackLive = false;
    const sec = stubSec({ 'submissions 1': { delayMs: 0, body: FEED_1 } });
    const reads = new AnnualReportReads([padded('1')], 'ifrs-full', createMockContext());

    const [, reports] = await reads.settle(Promise.resolve('own'));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(reports.size).toBe(0);
    expect(sec.events).toEqual([]);
  });

  it('with the mirror on and live reads allowed, starts the reads once the call’s own reads settle', async () => {
    mirror.current = {};
    const sec = stubSec({ 'submissions 1': { delayMs: 50, body: FEED_1 } });
    const own = deferred<string>();
    const reads = new AnnualReportReads([padded('1')], 'ifrs-full', createMockContext());

    const settling = reads.settle(own.promise);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sec.events).toEqual([]);
    own.resolve('own');
    await vi.advanceTimersByTimeAsync(100);

    expect(sec.events).toEqual(['sent submissions 1', 'answered submissions 1']);
    expect((await settling)[1]).toEqual(new Map([[padded('1'), REPORT_1]]));
  });
});

describe('AnnualReportReads — failures leave the answer as without them (#269)', () => {
  it.each([
    ['503', 503],
    ['404', 404],
  ])(
    'sends one request for a read SEC answers %s, leaving no report and logging one warning',
    async (_, status) => {
      const sec = stubSec({ 'submissions 1': { delayMs: 50, status } });
      const ctx = createMockContext();
      const reads = new AnnualReportReads([padded('1')], 'ifrs-full', ctx);

      const settling = track(reads.settle(Promise.resolve('own')));
      // Settled on the one answer, with no retry backoff after it.
      await vi.advanceTimersByTimeAsync(60);

      expect(settling.state()).toBe('fulfilled');
      expect(settling.value()?.[1].size).toBe(0);
      expect(sec.events).toEqual(['sent submissions 1', 'answered submissions 1']);
      expect(warnings(ctx)).toEqual([
        expect.objectContaining({ cik: padded('1'), endpoint: 'submissions' }),
      ]);
    },
  );

  it('keeps the reads that answered in time and ends the rest at the grace plus one pacer gap per read, counted from when the call’s own reads settle', async () => {
    config.rateLimitRps = 2;
    initEdgarApiService();
    const sec = stubSec({
      'submissions 1': { delayMs: 200, body: FEED_1 },
      'submissions 2': 'never',
    });
    const own = deferred<string>();
    const reads = new AnnualReportReads(
      [padded('1'), padded('2')],
      'ifrs-full',
      createMockContext(),
    );

    const settling = track(reads.settle(own.promise));
    await vi.advanceTimersByTimeAsync(1_000);
    own.resolve('own');
    // 3 s of grace plus 500 ms (2 requests a second) for each of the two reads.
    const deadlineMs = ANNUAL_REPORT_GRACE_MS + 2 * 500;
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(settling.state()).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);

    expect(settling.state()).toBe('fulfilled');
    expect(settling.value()).toEqual(['own', new Map([[padded('1'), REPORT_1]])]);
    expect(sec.events).toEqual([
      'sent submissions 1',
      'answered submissions 1',
      'sent submissions 2',
    ]);
    expect(sec.pending()).toBe(0);
  });

  it('rethrows the caller’s cancel rather than reading it as a failed read', async () => {
    const sec = stubSec({ 'submissions 1': 'never' });
    const caller = new AbortController();
    const ctx = createMockContext({ signal: caller.signal });
    const reads = new AnnualReportReads([padded('1')], 'ifrs-full', ctx);

    const settling = track(reads.settle(Promise.resolve('own')));
    await vi.advanceTimersByTimeAsync(500);
    caller.abort('client cancelled');
    await vi.advanceTimersByTimeAsync(0);

    expect(settling.state()).toBe('rejected');
    expect(settling.reason()).toBe('client cancelled');
    expect(sec.signals.map((s) => s.reason)).toEqual(['client cancelled']);
    expect(sec.pending()).toBe(0);
    expect(warnings(ctx)).toEqual([]);
  });

  it('ends the reads at once when the call’s own reads fail, then throws that failure, logging nothing', async () => {
    const sec = stubSec({ 'submissions 1': 'never', 'submissions 2': 'never' });
    const ctx = createMockContext();
    const own = deferred<string>();
    const reads = new AnnualReportReads([padded('1'), padded('2')], 'ifrs-full', ctx);

    const settling = track(reads.settle(own.promise));
    await vi.advanceTimersByTimeAsync(500);
    expect(sec.events).toEqual(['sent submissions 1', 'sent submissions 2']);
    const failure = new Error('SEC EDGAR answered HTTP 403');
    own.reject(failure);
    await vi.advanceTimersByTimeAsync(0);

    expect(settling.state()).toBe('rejected');
    expect(settling.reason()).toBe(failure);
    expect(sec.pending()).toBe(0);
    expect(warnings(ctx)).toEqual([]);
  });
});

describe('AnnualReportReads.companyFacts — the chained read (#269)', () => {
  /** Settle the feed read of filer 1, its report found, at 100 ms. */
  async function settled(answers: Record<string, Answer>, ctx = createMockContext()) {
    const sec = stubSec({ 'submissions 1': { delayMs: 100, body: FEED_1 }, ...answers });
    const reads = new AnnualReportReads([padded('1')], 'ifrs-full', ctx);
    const settling = reads.settle(Promise.resolve('own'));
    await vi.advanceTimersByTimeAsync(100);
    expect((await settling)[1].get(padded('1'))).toEqual(REPORT_1);
    return { sec, reads, ctx };
  }

  it('reads the filer’s companyfacts after its feed', async () => {
    const { sec, reads } = await settled({ 'companyfacts 1': { delayMs: 50, body: FACTS } });

    const read = reads.companyFacts(padded('1'));
    await vi.advanceTimersByTimeAsync(200);

    expect(await read).toEqual(FACTS);
    expect(sec.events).toEqual([
      'sent submissions 1',
      'answered submissions 1',
      'sent companyfacts 1',
      'answered companyfacts 1',
    ]);
  });

  it('answers undefined after one request SEC answers 503, logging one warning', async () => {
    const { sec, reads, ctx } = await settled({ 'companyfacts 1': { delayMs: 50, status: 503 } });

    const read = track(reads.companyFacts(padded('1')));
    await vi.advanceTimersByTimeAsync(60);

    expect(read.state()).toBe('fulfilled');
    expect(read.value()).toBeUndefined();
    expect(sec.events.filter((e) => e === 'sent companyfacts 1')).toHaveLength(1);
    expect(warnings(ctx)).toEqual([
      expect.objectContaining({ cik: padded('1'), endpoint: 'companyfacts' }),
    ]);
  });

  /**
   * At one request a second the chained read waits a full pacer gap behind the feed read,
   * as each feed read waits behind the one before it, so the deadline takes one more gap.
   */
  it('gives the read one more pacer gap on the deadline, ending it there and not before', async () => {
    config.rateLimitRps = 1;
    initEdgarApiService();
    // Own reads settled at 0: the deadline was 3 s of grace plus one 1 s gap for the feed read.
    const { sec, reads } = await settled({ 'companyfacts 1': 'never' });

    const read = track(reads.companyFacts(padded('1')));
    await vi.advanceTimersByTimeAsync(ANNUAL_REPORT_GRACE_MS + 2 * 1_000 - 100 - 1);
    expect(sec.events.at(-1)).toBe('sent companyfacts 1');
    expect(read.state()).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);

    expect(read.state()).toBe('fulfilled');
    expect(read.value()).toBeUndefined();
    expect(sec.pending()).toBe(0);
  });

  it('keeps a companyfacts answer that lands inside that extra gap', async () => {
    config.rateLimitRps = 1;
    initEdgarApiService();
    // Sent at 1 s (one gap after the feed read), answered at 4.5 s: past 3 s + one gap, inside 3 s + two.
    const { reads } = await settled({ 'companyfacts 1': { delayMs: 3_500, body: FACTS } });

    const read = reads.companyFacts(padded('1'));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await read).toEqual(FACTS);
  });

  it('sends nothing once the deadline has passed', async () => {
    const sec = stubSec({
      'submissions 1': 'never',
      'companyfacts 1': { delayMs: 0, body: FACTS },
    });
    const reads = new AnnualReportReads([padded('1')], 'ifrs-full', createMockContext());
    const settling = reads.settle(Promise.resolve('own'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await settling)[1].size).toBe(0);

    const read = reads.companyFacts(padded('1'));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await read).toBeUndefined();
    expect(sec.events).toEqual(['sent submissions 1']);
  });

  it('rethrows the caller’s cancel', async () => {
    const caller = new AbortController();
    const ctx = createMockContext({ signal: caller.signal });
    const { sec, reads } = await settled({ 'companyfacts 1': 'never' }, ctx);

    const read = track(reads.companyFacts(padded('1')));
    await vi.advanceTimersByTimeAsync(500);
    caller.abort('client cancelled');
    await vi.advanceTimersByTimeAsync(0);

    expect(read.state()).toBe('rejected');
    expect(read.reason()).toBe('client cancelled');
    expect(sec.pending()).toBe(0);
  });
});

describe('AnnualReportReads — side reads (#283)', () => {
  const sent = (events: readonly string[]) => events.filter((e) => e.startsWith('sent '));
  const otherCall = () => new CallScope(new AbortController().signal);

  it('lets another call’s read, asked after the feed read, start ahead of it', async () => {
    const sec = stubSec({
      'companyfacts 3': { delayMs: 10, body: FACTS },
      'companyfacts 4': { delayMs: 10, body: FACTS },
      'companyfacts 5': { delayMs: 10, body: FACTS },
      'submissions 1': { delayMs: 10, body: FEED_1 },
    });
    const ctx = createMockContext();
    const ownScope = new CallScope(ctx.signal);
    // The call's own reads, then its feed read; another call's read arrives 50 ms in.
    const own = Promise.all(
      [padded('3'), padded('4')].map((cik) =>
        getEdgarApiService().tryGetCompanyFacts(cik, ownScope),
      ),
    );
    const reads = new AnnualReportReads([padded('1')], 'ifrs-full', ctx);
    const settling = reads.settle(own);
    await vi.advanceTimersByTimeAsync(50);
    const other = getEdgarApiService().tryGetCompanyFacts(padded('5'), otherCall());
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sent(sec.events)).toEqual([
      'sent companyfacts 3',
      'sent companyfacts 4',
      'sent companyfacts 5',
      'sent submissions 1',
    ]);
    expect(await other).toEqual(FACTS);
    expect((await settling)[1]).toEqual(new Map([[padded('1'), REPORT_1]]));
  });

  it('ends a feed read still waiting behind other calls’ reads at the deadline unsent, answering without the report and logging one warning', async () => {
    const load = Array.from({ length: 60 }, (_, i) => String(i + 10));
    const sec = stubSec({
      'submissions 1': { delayMs: 0, body: FEED_1 },
      ...Object.fromEntries(
        load.map((cik) => [`companyfacts ${cik}`, { delayMs: 0, body: FACTS }]),
      ),
    });
    const ctx = createMockContext();
    const queued = load.map((cik) =>
      getEdgarApiService().tryGetCompanyFacts(padded(cik), otherCall()),
    );
    const reads = new AnnualReportReads([padded('1')], 'ifrs-full', ctx);

    const settling = track(reads.settle(Promise.resolve('own')));
    // 3 s of grace plus one 100 ms gap for the one read; 60 reads take 6 s to start.
    await vi.advanceTimersByTimeAsync(ANNUAL_REPORT_GRACE_MS + 100);

    expect(settling.state()).toBe('fulfilled');
    expect(settling.value()).toEqual(['own', new Map()]);
    expect(warnings(ctx)).toEqual([
      expect.objectContaining({ cik: padded('1'), endpoint: 'submissions' }),
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(queued);
    expect(sent(sec.events)).toEqual(load.map((cik) => `sent companyfacts ${cik}`));
  });
});
