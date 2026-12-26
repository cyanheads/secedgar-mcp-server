/**
 * @fileoverview `SecClient`'s outbound pacing and its response to SEC's
 * rate-limit block, driven through its fetch methods with
 * `globalThis.fetch` stubbed and the clock faked — nothing reaches sec.gov, and
 * a real 429 would block this IP for ten minutes. Pins the start spacing the
 * configured request rate implies, then the block cycle: a 429 closes a gate
 * that refuses calls locally with a counting-down `retryAfter`, the first call
 * after it reopens is a single probe, a probe 429 closes it again, and a probe
 * answer resumes ordinary pacing (#116). A probe that gets no HTTP response at all
 * proves nothing, so the next call probes in its place, and a no-response retry
 * goes through the gate like a 5xx one (#173). Calls queued behind a silent SEC
 * settle within their 40 s failure budget; a call cancelled in the pacer queue sends
 * nothing, a cancelled probe hands the next waiter the probe at once, charging it
 * nothing, and a waiter cancelled on the probe leaves the gate untouched (#179).
 * Side reads take a pacer slot only while no primary read is queued, one at a time, and
 * one that leaves while waiting — its signal, a 429, disposal, or the wait bound — sends
 * nothing and costs no slot (#283).
 * @module tests/services/edgar/sec-client.rate-limit-block
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 10,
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

const DOC = (n: number) =>
  `https://www.sec.gov/Archives/edgar/data/320193/000032019323000106/doc-${n}.htm`;

/** A fresh call scope that is never cancelled: one tool call's signal and failure budget (#179). */
const scope = () => new CallScope(new AbortController().signal);

/** The reason the MCP SDK aborts a cancelled request with: the `notifications/cancelled` reason string. */
const CANCELLED = 'client cancelled';

const COOLDOWN_MS = 600_000;

/** A response whose resolution the test controls. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

/**
 * A status, a promise returned as-is, an `Error` thrown as the runtime's rejection
 * (no HTTP response), or `'silent'` — no response headers ever (#173).
 */
type Answer = number | Promise<Response> | Error | 'silent';

/** A request that never answers, rejecting with its signal's reason once aborted — as both runtimes do. */
function neverAnswer(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** Bun 1.4.3's own rejection for a reset connection: the code on the error, no `cause`. */
function bunConnectionReset(): Error {
  return Object.assign(
    new TypeError(
      'ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
    ),
    { code: 'ECONNRESET', errno: 0 },
  );
}

/**
 * Stub `fetch` with a queue of answers — a status becomes a fresh `Response`, a
 * promise is returned as-is, an `Error` is thrown, `'silent'` never answers —
 * falling back to 200 once the queue is empty. Records the fake-clock time of
 * every request start.
 */
function stubFetch(...answers: Answer[]) {
  const queue = [...answers];
  const starts: number[] = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    starts.push(Date.now());
    const next = queue.shift() ?? 200;
    if (typeof next === 'number') return new Response(`status ${next}`, { status: next });
    if (next instanceof Error) throw next;
    if (next === 'silent') return neverAnswer(init?.signal);
    return next;
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, starts };
}

/** Settle a call to its rejection (or `undefined` on success) without throwing. */
function settle(promise: Promise<unknown>): Promise<McpError | undefined> {
  return promise.then(
    () => undefined,
    (error: unknown) => error as McpError,
  );
}

function data(error: McpError | undefined): Record<string, unknown> {
  return (error?.data ?? {}) as Record<string, unknown>;
}

function hint(error: McpError | undefined): string | undefined {
  return (data(error).recovery as { hint?: string } | undefined)?.hint;
}

/** Close the gate: one call answered 429 at the current fake time. */
async function closeGateWith429(): Promise<McpError | undefined> {
  return settle(getEdgarApiService().sec.fetchText(DOC(0), scope()));
}

const T0 = new Date('2026-01-05T15:00:00.000Z').getTime();

describe('SecClient — outbound pacing and the rate-limit block (#116)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unmocked fetch')));
    initEdgarApiService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // --- Pacing (unchanged by #116) ---

  describe('pacing', () => {
    it('spaces request starts 1000 / EDGAR_RATE_LIMIT_RPS ms apart', async () => {
      const { starts } = stubFetch();
      const api = getEdgarApiService();

      const calls = [
        api.sec.fetchText(DOC(1), scope()),
        api.sec.fetchText(DOC(2), scope()),
        api.sec.fetchText(DOC(3), scope()),
      ];
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all(calls);

      expect(starts.map((at) => at - T0)).toEqual([0, 100, 200]);
    });

    it('lets a request start while an earlier one is still in flight', async () => {
      const slow = deferred<Response>();
      const { starts } = stubFetch(slow.promise);
      const api = getEdgarApiService();

      const first = api.sec.fetchText(DOC(1), scope());
      const second = api.sec.fetchText(DOC(2), scope());
      await vi.advanceTimersByTimeAsync(150);

      // The second request went out at +100ms, before the first response arrived.
      expect(starts.map((at) => at - T0)).toEqual([0, 100]);
      await expect(second).resolves.toBe('status 200');

      slow.resolve(new Response('slow', { status: 200 }));
      await expect(first).resolves.toBe('slow');
    });

    it('queues an ordinary burst to completion rather than shedding any of it', async () => {
      const { fetchMock, starts } = stubFetch();
      const api = getEdgarApiService();

      const burst = Array.from({ length: 30 }, (_, i) =>
        settle(api.sec.fetchText(DOC(i), scope())),
      );
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await Promise.all(burst)).toEqual(Array(30).fill(undefined));
      expect(fetchMock).toHaveBeenCalledTimes(30);
      expect((starts.at(-1) ?? 0) - T0).toBe(2_900);
    });
  });

  // --- The block gate ---

  describe('while the block is active', () => {
    it('tags the upstream 429 with the rate_limited reason and the full cool-down', async () => {
      stubFetch(429);

      const error = await closeGateWith429();

      expect(error?.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(data(error)).toMatchObject({
        reason: 'rate_limited',
        retryable: true,
        retryAfter: 600,
      });
      expect(hint(error)).toContain('10 minutes');
      expect(hint(error)).toContain('600 seconds');
    });

    it('refuses the next call locally — no request sent — with the same reason', async () => {
      const { fetchMock } = stubFetch(429);
      await closeGateWith429();

      const refused = await settle(getEdgarApiService().sec.fetchText(DOC(1), scope()));

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(refused).toBeInstanceOf(McpError);
      expect(refused?.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(refused?.message).toContain('not sent');
      expect(data(refused)).toMatchObject({
        reason: 'rate_limited',
        retryable: true,
        retryAfter: 600,
      });
      expect(hint(refused)).toContain('10 minutes');
    });

    it('counts retryAfter down to the seconds remaining in the cool-down', async () => {
      const { fetchMock } = stubFetch(429);
      await closeGateWith429();
      const api = getEdgarApiService();

      await vi.advanceTimersByTimeAsync(4 * 60_000);
      const atFourMinutes = await settle(api.sec.fetchText(DOC(1), scope()));
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 59_500);
      const halfSecondLeft = await settle(api.sec.fetchText(DOC(2), scope()));

      expect(data(atFourMinutes).retryAfter).toBe(360);
      expect(hint(atFourMinutes)).toContain('360 seconds');
      // Never 0: a caller told to wait 0 seconds would be refused again.
      expect(data(halfSecondLeft).retryAfter).toBe(1);
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('never sends a request that was already queued when the 429 landed', async () => {
      const { fetchMock } = stubFetch(429);
      const api = getEdgarApiService();

      const calls = [DOC(0), DOC(1), DOC(2)].map((url) => settle(api.sec.fetchText(url, scope())));
      await vi.advanceTimersByTimeAsync(1_000);
      const [upstream, queued1, queued2] = await Promise.all(calls);

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(data(upstream)).toMatchObject({ reason: 'rate_limited', status: 429 });
      for (const refused of [queued1, queued2]) {
        expect(refused?.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(data(refused)).toMatchObject({ reason: 'rate_limited' });
        expect(data(refused).status).toBeUndefined();
      }
    });

    it('does not send a 5xx retry once another call has closed the gate', async () => {
      // Call A draws a 503 and sleeps its 1s backoff; call B draws the 429 meanwhile.
      const { fetchMock } = stubFetch(503, 429);
      const api = getEdgarApiService();

      const a = settle(api.sec.fetchText(DOC(1), scope()));
      const b = settle(api.sec.fetchText(DOC(2), scope()));
      await vi.advanceTimersByTimeAsync(5_000);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(data(await b)).toMatchObject({ reason: 'rate_limited', status: 429 });
      const retryRefused = await a;
      expect(retryRefused?.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(data(retryRefused).status).toBeUndefined();
    });

    it('does not send a network-failure retry once another call has closed the gate (#173)', async () => {
      // Call A gets no HTTP response and sleeps its 1s backoff; call B draws the 429 meanwhile.
      const { fetchMock } = stubFetch(bunConnectionReset(), 429);
      const api = getEdgarApiService();

      const a = settle(api.sec.fetchText(DOC(1), scope()));
      const b = settle(api.sec.fetchText(DOC(2), scope()));
      await vi.advanceTimersByTimeAsync(5_000);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(data(await b)).toMatchObject({ reason: 'rate_limited', status: 429 });
      const retryRefused = await a;
      expect(retryRefused?.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(data(retryRefused)).toMatchObject({ reason: 'rate_limited', retryable: true });
      expect(data(retryRefused).status).toBeUndefined();
    });

    it('does not send a body-failure retry once another call has closed the gate (#181)', async () => {
      // Call A's body breaks after its headers and it sleeps its 1s backoff; call B draws the 429 meanwhile.
      const broken = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(bunConnectionReset());
          },
        }),
        { status: 200 },
      );
      const { fetchMock } = stubFetch(Promise.resolve(broken), 429);
      const api = getEdgarApiService();

      const a = settle(api.sec.fetchText(DOC(1), scope()));
      const b = settle(api.sec.fetchText(DOC(2), scope()));
      await vi.advanceTimersByTimeAsync(5_000);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(data(await b)).toMatchObject({ reason: 'rate_limited', status: 429 });
      const retryRefused = await a;
      expect(retryRefused?.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(data(retryRefused)).toMatchObject({ reason: 'rate_limited', retryable: true });
      expect(data(retryRefused).status).toBeUndefined();
    });
  });

  describe('after the cool-down', () => {
    it('sends one probe and holds every other call until it resolves', async () => {
      const probe = deferred<Response>();
      const { fetchMock, starts } = stubFetch(429, probe.promise);
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const api = getEdgarApiService();

      const calls = [
        api.sec.fetchText(DOC(1), scope()),
        api.sec.fetchText(DOC(2), scope()),
        api.sec.fetchText(DOC(3), scope()),
      ];
      await vi.advanceTimersByTimeAsync(10_000);

      // Only the probe went out; the other two are waiting on it, not refused.
      expect(fetchMock).toHaveBeenCalledTimes(2);

      probe.resolve(new Response('probe ok', { status: 200 }));
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(Promise.all(calls)).resolves.toEqual(['probe ok', 'status 200', 'status 200']);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const [, probeStart, secondStart, thirdStart] = starts;
      expect((secondStart ?? 0) - (probeStart ?? 0)).toBeGreaterThanOrEqual(10_000);
      expect((thirdStart ?? 0) - (secondStart ?? 0)).toBe(100);
    });

    it('closes again for the full cool-down when the probe draws a 429, refusing the waiters', async () => {
      const probe = deferred<Response>();
      const { fetchMock } = stubFetch(429, probe.promise);
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const api = getEdgarApiService();

      const probing = settle(api.sec.fetchText(DOC(1), scope()));
      const waiting = settle(api.sec.fetchText(DOC(2), scope()));
      await vi.advanceTimersByTimeAsync(2_000);
      probe.resolve(new Response('blocked', { status: 429 }));

      const [probeError, waiterError] = await Promise.all([probing, waiting]);
      expect(data(probeError)).toMatchObject({ reason: 'rate_limited', status: 429 });
      expect(data(probeError).retryAfter).toBe(600);
      expect(data(waiterError)).toMatchObject({ reason: 'rate_limited', retryAfter: 600 });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(COOLDOWN_MS - 1_000);
      expect(data(await settle(api.sec.fetchText(DOC(3), scope()))).retryAfter).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('lets the next call probe again when the probe got no HTTP answer, counting it against every waiter', async () => {
      const probe = deferred<Response>();
      const nextProbe = deferred<Response>();
      const { fetchMock } = stubFetch(429, probe.promise, nextProbe.promise);
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const api = getEdgarApiService();

      const calls = [
        api.sec.fetchText(DOC(1), scope()),
        api.sec.fetchText(DOC(2), scope()),
        api.sec.fetchText(DOC(3), scope()),
      ];
      probe.reject(new TypeError('fetch failed'));
      await vi.advanceTimersByTimeAsync(500);

      // The network error proves nothing about the block, and each call waiting on the
      // probe takes it as its own unanswered attempt (#173): nothing else has gone out.
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // After the 1 s backoff one of the three probes again, alone.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      nextProbe.resolve(new Response('answered', { status: 200 }));
      await vi.advanceTimersByTimeAsync(1_000);
      const texts = await Promise.all(calls);
      expect([...texts].sort()).toEqual(['answered', 'status 200', 'status 200']);
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('lets the next call probe when the probe’s attempt gets no response headers in time (#173)', async () => {
      const nextProbe = deferred<Response>();
      const { fetchMock } = stubFetch(429, 'silent', nextProbe.promise);
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const api = getEdgarApiService();

      const calls = [
        api.sec.fetchText(DOC(1), scope()),
        api.sec.fetchText(DOC(2), scope()),
        api.sec.fetchText(DOC(3), scope()),
      ];
      await vi.advanceTimersByTimeAsync(14_900);
      // Only the silent probe has gone out; the other calls wait on it.
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(200);
      // 15 s after dispatch the probe is aborted, and each waiter counts it as its own
      // unanswered attempt: nothing else goes out before the 1 s backoff ends.
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1_000);
      // Then one call probes, alone: a timeout proves nothing, so the gate stays shut.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      // The other two stay held behind that probe rather than going out at the pacing rate.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      nextProbe.resolve(new Response('answered', { status: 200 }));
      await vi.advanceTimersByTimeAsync(1_000);
      const texts = await Promise.all(calls);
      expect([...texts].sort()).toEqual(['answered', 'status 200', 'status 200']);
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('reopens the gate on a probe whose headers arrive even when its body then breaks, retrying the body on the probe’s own call only (#181)', async () => {
      const brokenProbe = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial '));
          },
          pull(controller) {
            controller.error(bunConnectionReset());
          },
        }),
        { status: 200 },
      );
      const { fetchMock, starts } = stubFetch(429, Promise.resolve(brokenProbe));
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const api = getEdgarApiService();

      const calls = [
        api.sec.fetchText(DOC(1), scope()),
        api.sec.fetchText(DOC(2), scope()),
        api.sec.fetchText(DOC(3), scope()),
      ];
      await vi.advanceTimersByTimeAsync(500);

      // SEC answered the probe, so the gate reopened: both waiters went out at the
      // pacing rate instead of waiting out the probe's retry or counting its failure.
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const [, probeStart, ...waiterStarts] = starts;
      expect(waiterStarts.map((at) => at - (probeStart ?? 0))).toEqual([100, 200]);

      // The probe's own call retries the broken body after its 1 s backoff, alone.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      await expect(Promise.all(calls)).resolves.toEqual(['status 200', 'status 200', 'status 200']);
    });

    it('settles every call queued behind a silent SEC within its own three attempts and its 40 s budget (#173, #179)', async () => {
      const { fetchMock } = stubFetch(429, ...Array<Answer>(9).fill('silent'));
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const api = getEdgarApiService();
      const t0 = Date.now();

      const outcomes: Array<{ error: McpError | undefined; settledAfterMs: number }> = [];
      const calls = [DOC(1), DOC(2), DOC(3)].map((url) =>
        settle(api.sec.fetchText(url, scope())).then((error) => {
          outcomes.push({ error, settledAfterMs: Date.now() - t0 });
        }),
      );
      // Probes of 15 s and 15 s with the 1 s and 2 s backoffs between them, then a third cut
      // to the 7 s of the failure budget left: 40 s for every call, where probing in turn
      // would leave the last of three waiting about 135 s.
      await vi.advanceTimersByTimeAsync(40_500);

      // The two waiters count each probe as one of their own attempts, and are charged the
      // time they waited on it, so they settle with the probing call — neither sooner, as if
      // one silent probe were their last, nor later.
      expect(outcomes.map((outcome) => outcome.settledAfterMs)).toEqual([40_000, 40_000, 40_000]);
      await Promise.all(calls);
      for (const { error } of outcomes) {
        expect(error?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(data(error)).toMatchObject({
          reason: 'sec_unreachable',
          retryable: true,
        });
      }
      // One probe at a time, three in all, after the 429 that closed the gate.
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('runs the whole cycle twice and ends on ordinary pacing', async () => {
      const firstProbe = deferred<Response>();
      const secondProbe = deferred<Response>();
      const inFlight = [deferred<Response>(), deferred<Response>(), deferred<Response>()];
      const { fetchMock, starts } = stubFetch(
        429,
        firstProbe.promise,
        secondProbe.promise,
        200,
        ...inFlight.map((d) => d.promise),
      );
      const api = getEdgarApiService();

      // 429 → the gate closes and refuses locally, retryAfter counting down.
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS / 2);
      expect(data(await settle(api.sec.fetchText(DOC(1), scope()))).retryAfter).toBe(300);

      // Reopens → a single probe → it draws a 429 → closed for the full cool-down again.
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS / 2);
      const probe1 = settle(api.sec.fetchText(DOC(2), scope()));
      const waiter1 = settle(api.sec.fetchText(DOC(3), scope()));
      await vi.advanceTimersByTimeAsync(500);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      firstProbe.resolve(new Response('blocked', { status: 429 }));
      expect(data(await probe1)).toMatchObject({ status: 429, retryAfter: 600 });
      expect(data(await waiter1).retryAfter).toBe(600);
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS / 3);
      expect(data(await settle(api.sec.fetchText(DOC(4), scope()))).retryAfter).toBe(400);

      // Reopens → a single probe → it succeeds.
      await vi.advanceTimersByTimeAsync((2 * COOLDOWN_MS) / 3);
      const probe2 = api.sec.fetchText(DOC(5), scope());
      const waiter2 = api.sec.fetchText(DOC(6), scope());
      await vi.advanceTimersByTimeAsync(500);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      secondProbe.resolve(new Response('open', { status: 200 }));
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(Promise.all([probe2, waiter2])).resolves.toEqual(['open', 'status 200']);

      // Ordinary pacing: three slow requests start 100ms apart without waiting on each other.
      const before = starts.length;
      const paced = [7, 8, 9].map((n) => api.sec.fetchText(DOC(n), scope()));
      await vi.advanceTimersByTimeAsync(250);
      const pacedStarts = starts.slice(before);
      expect(pacedStarts).toHaveLength(3);
      expect(pacedStarts.map((at) => at - (pacedStarts[0] ?? 0))).toEqual([0, 100, 200]);
      for (const d of inFlight) d.resolve(new Response('late', { status: 200 }));
      await expect(Promise.all(paced)).resolves.toEqual(['late', 'late', 'late']);
    });
  });

  // --- The caller's signal at the pacer and the gate (#179) ---

  describe('a cancelled call (#179)', () => {
    it('sends nothing for a call cancelled while it waits in the pacer queue, or cancelled before it asks', async () => {
      const caller = new AbortController();
      const starts: number[] = [];
      const fetchMock = vi.fn(async (url: string) => {
        starts.push(Date.now());
        // DOC(3)'s call is queued for its slot 100 ms behind this one, which is in flight.
        if (url === DOC(2)) caller.abort(CANCELLED);
        return new Response(`sent ${url.slice(-9)}`, { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);
      const api = getEdgarApiService();

      const first = api.sec.fetchText(DOC(1), scope());
      const second = api.sec.fetchText(DOC(2), scope());
      let cancelledAt: number | undefined;
      const cancelled = settle(api.sec.fetchText(DOC(3), new CallScope(caller.signal))).then(
        (error) => {
          cancelledAt = Date.now();
          return error;
        },
      );
      const behind = api.sec.fetchText(DOC(5), scope());
      await vi.advanceTimersByTimeAsync(1_000);

      expect((await cancelled) as unknown).toBe(CANCELLED);
      // It left the queue as the cancel landed, not at the slot it was waiting for, and
      // the call behind it took that slot.
      expect((cancelledAt ?? 0) - T0).toBe(100);
      await expect(Promise.all([first, second, behind])).resolves.toEqual([
        'sent doc-1.htm',
        'sent doc-2.htm',
        'sent doc-5.htm',
      ]);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([DOC(1), DOC(2), DOC(5)]);
      expect(starts.map((at) => at - T0)).toEqual([0, 100, 200]);

      expect(
        (await settle(api.sec.fetchText(DOC(4), new CallScope(caller.signal)))) as unknown,
      ).toBe(CANCELLED);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('releases a probe whose own call is cancelled as no answer: a waiter probes next at once, charged nothing', async () => {
      const caller = new AbortController();
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === DOC(0)) return new Response('blocked', { status: 429 });
        if (url === DOC(1)) {
          // The probe: in flight, then its own call is cancelled.
          const pending = neverAnswer(init?.signal);
          caller.abort(CANCELLED);
          return pending;
        }
        return new Response(`sent ${url.slice(-9)}`, { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const api = getEdgarApiService();
      const waiterScope = scope();

      const probe = settle(api.sec.fetchText(DOC(1), new CallScope(caller.signal)));
      const waiter = api.sec.fetchText(DOC(2), waiterScope);
      await vi.advanceTimersByTimeAsync(500);

      expect((await probe) as unknown).toBe(CANCELLED);
      // Not handed to the waiter as one of its no-response attempts: it probes in the
      // probe's place within the pacing gap, with no backoff, and is charged nothing.
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([DOC(0), DOC(1), DOC(2)]);
      await expect(waiter).resolves.toBe('sent doc-2.htm');
      expect(waiterScope.spentMs).toBe(0);

      // The waiter's answer reopened the gate: ordinary pacing resumes.
      await expect(api.sec.fetchText(DOC(3), scope())).resolves.toBe('sent doc-3.htm');
    });

    it('lets a waiter cancelled on the probe leave without touching the gate', async () => {
      const caller = new AbortController();
      const probeAnswer = deferred<Response>();
      const fetchMock = vi.fn(async (url: string) => {
        if (url === DOC(0)) return new Response('blocked', { status: 429 });
        if (url === DOC(1)) {
          // The probe is in flight; the call waiting on it is cancelled.
          caller.abort(CANCELLED);
          return probeAnswer.promise;
        }
        return new Response(`sent ${url.slice(-9)}`, { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);
      await closeGateWith429();
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const api = getEdgarApiService();

      const probing = api.sec.fetchText(DOC(1), scope());
      const cancelled = settle(api.sec.fetchText(DOC(2), new CallScope(caller.signal)));
      await vi.advanceTimersByTimeAsync(0);
      expect((await cancelled) as unknown).toBe(CANCELLED);

      // The gate is still the probe's: a later call waits on it rather than probing.
      const later = api.sec.fetchText(DOC(3), scope());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      probeAnswer.resolve(new Response('probe ok', { status: 200 }));
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(probing).resolves.toBe('probe ok');
      await expect(later).resolves.toBe('sent doc-3.htm');
      // The cancelled waiter never sent.
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([DOC(0), DOC(1), DOC(3)]);
    });
  });

  // --- Side reads behind primary reads (#283) ---

  describe('side reads (#283)', () => {
    /** A side read's scope, as the best-effort callers build it: one attempt, under `signal`. */
    const sideScope = (signal = new AbortController().signal) =>
      new CallScope(signal, { singleAttempt: true, sideRead: true });

    const READ = (name: string) =>
      `https://data.sec.gov/api/xbrl/companyconcept/CIK0000000001/us-gaap/${name}.json`;

    /**
     * Stub `fetch` to answer each read per `answer` (200 by default), recording each
     * request as `<name>@<ms after T0>` in start order.
     */
    function recordSends(answer: (name: string) => Answer = () => 200) {
      const sent: string[] = [];
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        const name = url.slice(url.lastIndexOf('/') + 1, -'.json'.length);
        sent.push(`${name}@${Date.now() - T0}`);
        const next = answer(name);
        if (typeof next === 'number') return new Response(`status ${next}`, { status: next });
        if (next instanceof Error) throw next;
        if (next === 'silent') return neverAnswer(init?.signal);
        return next;
      });
      vi.stubGlobal('fetch', fetchMock);
      return { fetchMock, sent };
    }

    const primary = (name: string, callScope = scope()) =>
      getEdgarApiService().sec.fetchText(READ(name), callScope);
    const side = (name: string, signal?: AbortSignal) =>
      getEdgarApiService().sec.fetchText(READ(name), sideScope(signal));

    /** Settle a call, recording its fake-clock time (ms after T0) beside its rejection. */
    function timed(promise: Promise<unknown>) {
      const outcome: { at?: number; error?: McpError | undefined } = {};
      const settled = settle(promise).then((error) => {
        outcome.at = Date.now() - T0;
        outcome.error = error;
      });
      return Object.assign(outcome, { settled });
    }

    const range = (n: number) => Array.from({ length: n }, (_, i) => i);

    it('starts a primary read arriving behind waiting side reads ahead of all of them', async () => {
      // One call reads 10 companies' facts, then queues 10 feed reads; another call's
      // primary read arrives 5 ms later.
      const { sent } = recordSends();
      const calls = [
        ...range(10).map((i) => primary(`a-primary-${i}`)),
        ...range(10).map((i) => side(`a-side-${i}`)),
      ];
      await vi.advanceTimersByTimeAsync(5);
      calls.push(primary('b-primary'));
      await vi.advanceTimersByTimeAsync(3_000);
      await Promise.all(calls);

      expect(sent).toEqual([
        ...range(10).map((i) => `a-primary-${i}@${i * 100}`),
        'b-primary@1000',
        ...range(10).map((i) => `a-side-${i}@${1_100 + i * 100}`),
      ]);
    });

    it('lets only the one side read already handed to the pacer start ahead of a later primary read', async () => {
      const { sent } = recordSends();
      const calls = [side('side-0'), side('side-1'), side('side-2')];
      await vi.advanceTimersByTimeAsync(50);
      calls.push(primary('primary'));
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all(calls);

      expect(sent).toEqual(['side-0@0', 'side-1@100', 'primary@200', 'side-2@300']);
    });

    it('sends a side read at the next slot when no primary read is waiting, as before', async () => {
      const { sent } = recordSends();
      const calls = [primary('primary'), side('side-0'), side('side-1')];
      await vi.advanceTimersByTimeAsync(9_000);
      calls.push(side('alone'));
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all(calls);

      expect(sent).toEqual(['primary@0', 'side-0@100', 'side-1@200', 'alone@9000']);
    });

    it('sends nothing for a side read whose deadline fires while it waits, and the next request starts one gap after the last real start', async () => {
      const { sent } = recordSends();
      const deadline = new AbortController();
      const calls = [primary('p0'), primary('p1'), primary('p2')];
      const dropped = timed(side('dropped', deadline.signal));
      const behind = side('behind');
      await vi.advanceTimersByTimeAsync(150);
      deadline.abort(new DOMException('Side-read deadline passed', 'TimeoutError'));
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([...calls, behind, dropped.settled]);

      expect(dropped.at).toBe(150);
      expect((dropped.error as unknown as DOMException).name).toBe('TimeoutError');
      expect(sent).toEqual(['p0@0', 'p1@100', 'p2@200', 'behind@300']);
    });

    it('sends nothing for a side read dropped after it was handed to the pacer, and hands the turn on: the next side read starts one gap after the last real start', async () => {
      const { sent } = recordSends();
      const deadline = new AbortController();
      const first = side('s0');
      const dropped = timed(side('s1', deadline.signal));
      const next = side('s2');
      // s0 went out at 0 and s1 was handed to the pacer for the 100 ms slot; s2 waits.
      await vi.advanceTimersByTimeAsync(50);
      deadline.abort(new DOMException('Side-read deadline passed', 'TimeoutError'));
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([first, next, dropped.settled]);

      expect(dropped.at).toBe(50);
      expect(sent).toEqual(['s0@0', 's2@100']);
    });

    it('ends only the cancelled caller’s reads: another caller’s queued primary and side reads go out at the pacing rate', async () => {
      const { sent } = recordSends();
      const a = new AbortController();
      const c = new AbortController();
      const aScope = new CallScope(a.signal);
      // As the best-effort callers build it: the caller's signal beside a deadline of its own.
      const sideOf = (caller: AbortController) =>
        AbortSignal.any([caller.signal, new AbortController().signal]);

      const b = [primary('b-p0'), primary('b-p1')];
      const aOwn = [timed(primary('a-p0', aScope)), timed(primary('a-p1', aScope))];
      const aSide = timed(side('a-s0', sideOf(a)));
      const bSide = [side('b-s0'), side('b-s1')];
      const cSide = timed(side('c-s0', sideOf(c)));
      const bLast = side('b-s2');

      // b-p0, b-p1, a-p0 out at 0/100/200; a-p1 queued for 300; every side read waits.
      await vi.advanceTimersByTimeAsync(250);
      a.abort(CANCELLED);
      await vi.advanceTimersByTimeAsync(0);
      // b-s0 out at 300, b-s1 at 400, c-s0 handed to the pacer for 500; b-s2 waits.
      await vi.advanceTimersByTimeAsync(200);
      c.abort(CANCELLED);
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([...b, ...bSide, bLast, aSide.settled, cSide.settled]);
      await Promise.all(aOwn.map((call) => call.settled));

      expect(aOwn[0]?.error).toBeUndefined();
      expect(aOwn[1]?.error as unknown).toBe(CANCELLED);
      expect(aSide.error as unknown).toBe(CANCELLED);
      expect(cSide.error as unknown).toBe(CANCELLED);
      expect([aOwn[1]?.at, aSide.at, cSide.at]).toEqual([250, 250, 450]);
      expect(sent).toEqual(['b-p0@0', 'b-p1@100', 'a-p0@200', 'b-s0@300', 'b-s1@400', 'b-s2@500']);
    });

    it('refuses the side reads waiting when a 429 closes the gate at once, sending nothing, while queued primary reads are refused at their slots as before', async () => {
      const answer = deferred<Response>();
      const { fetchMock, sent } = recordSends((name) => (name === 'p0' ? answer.promise : 200));
      const p0 = timed(primary('p0'));
      const p1 = timed(primary('p1'));
      const s0 = timed(side('s0'));
      const s1 = timed(side('s1'));
      await vi.advanceTimersByTimeAsync(50);
      answer.resolve(new Response('blocked', { status: 429 }));
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([p0, p1, s0, s1].map((call) => call.settled));

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(sent).toEqual(['p0@0']);
      expect(data(p0.error)).toMatchObject({ reason: 'rate_limited', status: 429 });
      expect([s0.at, s1.at, p1.at]).toEqual([50, 50, 100]);
      for (const refused of [s0.error, s1.error, p1.error]) {
        expect(refused?.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(refused?.message).toContain('not sent');
        expect(data(refused)).toMatchObject({
          reason: 'rate_limited',
          retryable: true,
          retryAfter: 600,
        });
        expect(data(refused).status).toBeUndefined();
      }

      // After the cool-down a side read probes alone, and its answer reopens the gate.
      await vi.advanceTimersByTimeAsync(COOLDOWN_MS);
      const probe = side('probe');
      const waiter = primary('waiter');
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([probe, waiter]);
      expect(sent.slice(1)).toEqual(['probe@601050', 'waiter@601150']);
    });

    it('ends a side read still waiting after 100 pacer gaps, whatever its own signal, unsent', async () => {
      const { sent } = recordSends();
      const load = range(150).map((i) => primary(`p${i}`));
      const starved = timed(side('starved'));
      await vi.advanceTimersByTimeAsync(16_000);
      await Promise.all([...load, starved.settled]);

      // 100 gaps of 100 ms at 10 requests a second.
      expect(starved.at).toBe(10_000);
      expect(starved.error?.code).toBe(JsonRpcErrorCode.Timeout);
      expect(starved.error?.message).toContain('not sent');
      expect(sent).toHaveLength(150);
      expect(sent.at(-1)).toBe('p149@14900');
    });

    it('schedules a fresh service and one primed by other calls the same', async () => {
      /** Two primaries, two side reads, and a primary 50 ms in, as ms after the first start. */
      async function schedule(sent: string[]): Promise<string[]> {
        const from = sent.length;
        const calls = [primary('p0'), primary('p1'), side('s0'), side('s1')];
        await vi.advanceTimersByTimeAsync(50);
        calls.push(primary('p2'));
        await vi.advanceTimersByTimeAsync(2_000);
        await Promise.all(calls);
        const ran = sent.slice(from).map((entry) => entry.split('@') as [string, string]);
        const t0 = Number(ran[0]?.[1]);
        return ran.map(([name, at]) => `${name}@${Number(at) - t0}`);
      }

      const fresh = await schedule(recordSends().sent);
      expect(fresh).toEqual(['p0@0', 'p1@100', 'p2@200', 's0@300', 's1@400']);

      initEdgarApiService();
      const { sent } = recordSends((name) => {
        if (name === 'missing') return 404;
        if (name === 'failing') return 503;
        return 200;
      });
      const caller = new AbortController();
      const deadline = new AbortController();
      const priming = [
        // A side read answered 503, a 404, a primary cancelled in the pacer, a side read
        // dropped while it waits, and one ended at the wait bound behind 120 primaries.
        settle(side('failing')),
        settle(primary('missing')),
        settle(primary('cancelled-p', new CallScope(caller.signal))),
        settle(side('dropped-waiting', deadline.signal)),
        ...range(120).map((i) => settle(primary(`load-${i}`))),
        settle(side('starved')),
      ];
      await vi.advanceTimersByTimeAsync(50);
      caller.abort(CANCELLED);
      deadline.abort(new DOMException('Side-read deadline passed', 'TimeoutError'));
      await vi.advanceTimersByTimeAsync(15_000);
      // A side read handed to the pacer behind a primary that just went out, then dropped.
      const handedOver = new AbortController();
      const handing = [
        settle(primary('prior')),
        settle(side('handed-over', handedOver.signal)),
        settle(side('after-handed-over')),
      ];
      await vi.advanceTimersByTimeAsync(0);
      handedOver.abort(CANCELLED);
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.all([...priming, ...handing]);

      for (const dropped of ['cancelled-p', 'dropped-waiting', 'starved', 'handed-over']) {
        expect(sent.some((entry) => entry.startsWith(`${dropped}@`))).toBe(false);
      }
      expect(sent).toContain('failing@2050');
      expect(await schedule(sent)).toEqual(fresh);
    });

    it('rejects the side reads waiting when the service is disposed, sending none', async () => {
      const slow = deferred<Response>();
      const { sent } = recordSends((name) => (name === 'p0' ? slow.promise : 200));
      const inFlight = primary('p0');
      const queued = timed(primary('p1'));
      const waiting = [timed(side('s0')), timed(side('s1'))];
      await vi.advanceTimersByTimeAsync(50);
      disposeEdgarApiService();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([queued, ...waiting].map((call) => call.settled));

      for (const call of [queued, ...waiting]) {
        expect(call.at).toBe(50);
        expect(call.error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
      }
      expect((await settle(side('after')))?.code).toBe(JsonRpcErrorCode.RequestCancelled);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual(['p0@0']);
      slow.resolve(new Response('finished', { status: 200 }));
      await expect(inFlight).resolves.toBe('finished');
    });
  });

  describe('disposal', () => {
    it('rejects queued requests without sending them and refuses new ones', async () => {
      const slow = deferred<Response>();
      const { fetchMock } = stubFetch(slow.promise);
      const api = getEdgarApiService();

      const inFlight = api.sec.fetchText(DOC(1), scope());
      const queued = [
        settle(api.sec.fetchText(DOC(2), scope())),
        settle(api.sec.fetchText(DOC(3), scope())),
      ];
      // The first request goes out at once; the other two wait for their slots.
      await vi.advanceTimersByTimeAsync(50);
      disposeEdgarApiService();

      for (const error of await Promise.all(queued)) {
        expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
      }
      expect((await settle(api.sec.fetchText(DOC(4), scope())))?.code).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchMock).toHaveBeenCalledOnce();

      // The request already in flight is left to finish.
      slow.resolve(new Response('finished', { status: 200 }));
      await expect(inFlight).resolves.toBe('finished');
    });
  });
});
