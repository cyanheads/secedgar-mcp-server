/**
 * @fileoverview `SecClient.tryStreamBytes`: a body handed to a consumer as it arrives, under the
 * pacing, block gate, stall limit, retry ladder, and cancel every other read has. Pins what the
 * consumer adds to them: the read waits for it, a fresh one takes each attempt, its early stop is
 * not a failure, and its own error leaves as it came. `globalThis.fetch` is stubbed and the clock
 * faked, so nothing reaches sec.gov.
 * @module tests/services/edgar/sec-client.stream-bytes
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    userAgent: 'test test@example.com',
    rateLimitRps: 10,
    rateLimitCooldownSeconds: 600,
  }),
}));

import { CallScope } from '@/services/edgar/call-scope.js';
import type { TakeChunk } from '@/services/edgar/response-body.js';
import { SecClient } from '@/services/edgar/sec-client.js';

const URL = 'https://www.sec.gov/Archives/edgar/data/1024478/000102447826000095/report.pdf';
const CANCELLED = 'client cancelled';

const scope = () => new CallScope(new AbortController().signal);
const decode = (chunk: Uint8Array) => new TextDecoder().decode(chunk);

/**
 * A 200 that hands out `chunks` one per read, then ends (`close`), breaks (`break`), or goes
 * silent (`stall`). `highWaterMark: 0` pulls only on a read, so `pulled` counts the reads made.
 */
function body(chunks: string[], end: 'break' | 'close' | 'stall' = 'close') {
  const state = { cancelled: false, pulled: 0 };
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = chunks[state.pulled];
          if (chunk !== undefined) {
            state.pulled++;
            controller.enqueue(new TextEncoder().encode(chunk));
          } else if (end === 'close') controller.close();
          else if (end === 'break') {
            controller.error(Object.assign(new TypeError('reset'), { code: 'ECONNRESET' }));
          }
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
    { status: 200 },
  );
  return { response, state };
}

/** Answer each request from `answers` in order, recording when each started. */
function stub(...answers: Array<number | Response>) {
  const starts: number[] = [];
  const queue = [...answers];
  vi.stubGlobal('fetch', async () => {
    starts.push(Date.now());
    const next = queue.shift();
    if (next === undefined) throw new Error('fetch called more times than the test expects');
    return typeof next === 'number' ? new Response(`status ${next}`, { status: next }) : next;
  });
  return starts;
}

/** Settle `promise` while the fake clock runs, and return its value or its rejection. */
async function settle<T>(promise: Promise<T>, ms = 30_000): Promise<T | { rejected: unknown }> {
  const settled = promise.catch((rejected: unknown) => ({ rejected }));
  await vi.advanceTimersByTimeAsync(ms);
  return settled;
}

let client: SecClient;

beforeEach(() => {
  vi.useFakeTimers();
  client = new SecClient();
});

afterEach(() => {
  client.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SecClient.tryStreamBytes', () => {
  it('hands over every chunk in order and says the body was whole', async () => {
    const answer = body(['%PDF', '-1.7', ' end']);
    stub(answer.response);
    const got: string[] = [];

    const result = await settle(
      client.tryStreamBytes(URL, scope(), () => (chunk) => {
        got.push(decode(chunk));
        return false;
      }),
    );

    expect(result).toEqual({ whole: true });
    expect(got).toEqual(['%PDF', '-1.7', ' end']);
  });

  it('reads no further chunk until the consumer is done with the last', async () => {
    const answer = body(['a', 'b', 'c']);
    stub(answer.response);
    const waiting: Array<() => void> = [];

    const read = client.tryStreamBytes(
      URL,
      scope(),
      () => () => new Promise((resolve) => waiting.push(() => resolve(false))),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answer.state.pulled).toBe(1);

    waiting.shift()?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answer.state.pulled).toBe(2);

    waiting.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    waiting.shift()?.();
    await expect(read).resolves.toEqual({ whole: true });
  });

  it('never counts a slow consumer as SEC stalling, nor charges the call for it', async () => {
    const starts = stub(body(['a', 'b']).response);
    const call = scope();

    const result = await settle(
      client.tryStreamBytes(URL, call, () => async () => {
        await new Promise((resolve) => setTimeout(resolve, 60_000));
        return false;
      }),
      130_000,
    );

    expect(result).toEqual({ whole: true });
    expect(starts).toHaveLength(1);
    expect(call.spentMs).toBe(0);
  });

  it('ends at the chunk the consumer stops on, releases the connection, and sends nothing more', async () => {
    const answer = body(['first entry', 'second entry', 'third entry']);
    const starts = stub(answer.response);
    const got: string[] = [];

    const result = await settle(
      client.tryStreamBytes(URL, scope(), () => async (chunk) => {
        got.push(decode(chunk));
        return true;
      }),
    );

    expect(result).toEqual({ whole: false });
    expect(got).toEqual(['first entry']);
    expect(answer.state).toEqual({ cancelled: true, pulled: 1 });
    expect(starts).toHaveLength(1);
  });

  it.each<[string, (error: Error) => () => TakeChunk | Promise<TakeChunk>, number]>([
    [
      'the consumer throws on a chunk',
      (error) => () => () => {
        throw error;
      },
      1,
    ],
    ['the consumer rejects on a chunk', (error) => () => () => Promise.reject(error), 1],
    [
      'begin throws',
      (error) => () => {
        throw error;
      },
      0,
    ],
    ['begin rejects', (error) => () => Promise.reject(error), 0],
  ])('rejects with the same error, unretried, when %s', async (_when, consumer, pulled) => {
    const answer = body(['a', 'b']);
    const starts = stub(answer.response);
    const call = scope();
    const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });

    const result = await settle(client.tryStreamBytes(URL, call, consumer(full)));

    expect((result as { rejected: unknown }).rejected).toBe(full);
    expect(starts).toHaveLength(1);
    expect(answer.state).toEqual({ cancelled: true, pulled });
    expect(call.spentMs).toBe(0);
  });

  it('starts a fresh consumer on each attempt, so a broken one leaves nothing in the next', async () => {
    const starts = stub(
      body(['one', 'two'], 'break').response,
      503,
      body(['ONE', 'TWO', 'THREE']).response,
    );
    const attempts: string[][] = [];

    const result = await settle(
      client.tryStreamBytes(URL, scope(), () => {
        const got: string[] = [];
        attempts.push(got);
        return (chunk) => {
          got.push(decode(chunk));
          return false;
        };
      }),
    );

    expect(result).toEqual({ whole: true });
    // The 503 has no body to hand over, so no consumer starts for it.
    expect(attempts).toEqual([
      ['one', 'two'],
      ['ONE', 'TWO', 'THREE'],
    ]);
    expect(starts).toHaveLength(3);
  });

  it('fails as sec_unreachable once every attempt’s body breaks', async () => {
    const starts = stub(
      body(['a'], 'break').response,
      body(['a'], 'break').response,
      body(['a'], 'break').response,
    );

    const { rejected } = (await settle(client.tryStreamBytes(URL, scope(), () => () => false))) as {
      rejected: McpError;
    };

    expect(rejected).toBeInstanceOf(McpError);
    expect(rejected.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(rejected.data).toMatchObject({ reason: 'sec_unreachable', retryable: true });
    expect(starts).toHaveLength(3);
  });

  it('gives up on a body silent for 15 s and retries it', async () => {
    const silent = body(['a'], 'stall');
    const starts = stub(silent.response, body(['whole']).response);
    const at = Date.now();
    let last = '';

    const result = await settle(
      client.tryStreamBytes(URL, scope(), () => (chunk) => {
        last = decode(chunk);
        return false;
      }),
    );

    expect(result).toEqual({ whole: true });
    expect(last).toBe('whole');
    expect(silent.state.cancelled).toBe(true);
    // 15 s of silence, then the first backoff.
    expect(starts.map((start) => start - at)).toEqual([0, 16_000]);
  });

  it('answers null on a 404 without starting a consumer', async () => {
    stub(404);
    const begin = vi.fn(() => () => false);

    expect(await settle(client.tryStreamBytes(URL, scope(), begin))).toBeNull();
    expect(begin).not.toHaveBeenCalled();
  });

  it('starts a consumer for an empty body, which is whole', async () => {
    stub(new Response(null, { status: 200 }));
    const begin = vi.fn(() => () => false);

    expect(await settle(client.tryStreamBytes(URL, scope(), begin))).toEqual({ whole: true });
    expect(begin).toHaveBeenCalledOnce();
  });

  it.each([
    ['during a read', 1_000, 0],
    ['while the consumer works', 1_000, 5_000],
  ])(
    'ends with the caller’s reason on a cancel %s, unretried, with the connection released',
    async (_when, cancelAtMs, workMs) => {
      const caller = new AbortController();
      const answer = body(['a'], 'stall');
      const starts = stub(answer.response);
      const take = vi.fn(async () => {
        if (workMs) await new Promise((resolve) => setTimeout(resolve, workMs));
        return false;
      });
      setTimeout(() => caller.abort(CANCELLED), cancelAtMs);

      const read = client.tryStreamBytes(URL, new CallScope(caller.signal), () => take);

      expect(await settle(read, 10_000)).toEqual({ rejected: CANCELLED });
      expect(starts).toHaveLength(1);
      expect(take).toHaveBeenCalledOnce();
      expect(answer.state.cancelled).toBe(true);
    },
  );

  it('sends through the shared pacer and the 429 gate', async () => {
    const starts = stub(body(['a']).response, body(['b']).response, 429);
    const at = Date.now();
    const begin = vi.fn(() => () => false);
    const stream = () => client.tryStreamBytes(URL, scope(), begin);

    await settle(Promise.all([stream(), stream()]));
    const limited = (await settle(stream())) as { rejected: McpError };
    const refused = (await settle(stream())) as { rejected: McpError };

    expect(starts.slice(0, 2).map((start) => start - at)).toEqual([0, 100]);
    expect(limited.rejected.data).toMatchObject({ reason: 'rate_limited' });
    expect(refused.rejected.message).toContain('request not sent');
    expect(starts).toHaveLength(3);
    expect(begin).toHaveBeenCalledTimes(2);
  });
});
