/**
 * @fileoverview `SecClient` reading gzip bodies through the runtime's own `fetch`,
 * from a loopback server that compresses as SEC does. A stubbed `fetch` hides what
 * these pin: how the runtime decodes a body, and what it does with one that ends
 * before its gzip stream does under valid HTTP framing. Bun 1.5 hands that back as
 * if it were whole, so the client decodes on Bun itself. Node has no switch that
 * turns its decoding off, so the cut-off cases run on Bun alone.
 * @module tests/services/edgar/sec-client.gzip-body
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import type { McpError } from '@cyanheads/mcp-ts-core/errors';
import { runtimeCaps } from '@cyanheads/mcp-ts-core/utils';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    userAgent: 'test test@example.com',
    rateLimitRps: 10,
    rateLimitCooldownSeconds: 600,
  }),
}));

import { CallScope } from '@/services/edgar/call-scope.js';
import { SecClient } from '@/services/edgar/sec-client.js';

/** Text long enough that half of its gzip stream decodes to a long, plausible document. */
const DOCUMENT = Array.from(
  { length: 20_000 },
  (_, i) => `<p>Item ${i}: ${(i * 7919) % 104_729}</p>`,
).join('\n');
const GZIP = gzipSync(DOCUMENT);

let server: Server;
let origin: string;
let answer: (response: ServerResponse) => void;
let client: SecClient;

/** Answer the next requests with `bytes` as a gzip body, its `Content-Length` matching what is sent. */
function serve(bytes: Uint8Array): void {
  answer = (response) => {
    response.writeHead(200, {
      'content-encoding': 'gzip',
      'content-length': bytes.byteLength,
      'content-type': 'text/html',
    });
    response.end(bytes);
  };
}

/** One attempt per request, so a failed read ends the call without a backoff. */
const singleAttempt = () => new CallScope(new AbortController().signal, { singleAttempt: true });

beforeAll(async () => {
  server = createServer((request, response) => {
    if (!/\bgzip\b/.test(request.headers['accept-encoding'] ?? '')) {
      response.writeHead(406).end();
      return;
    }
    answer(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  client = new SecClient();
  return () => client.dispose();
});

describe('SecClient — gzip bodies off the wire', () => {
  it('returns a whole body decoded, as text, as bytes, and streamed', async () => {
    serve(GZIP);

    expect(await client.fetchText(`${origin}/a.htm`, singleAttempt())).toBe(DOCUMENT);
    const bytes = await client.tryFetchBytes(`${origin}/a.zip`, singleAttempt());
    expect(new TextDecoder().decode(bytes ?? undefined)).toBe(DOCUMENT);
    const chunks: Uint8Array[] = [];
    await client.tryStreamBytes(`${origin}/a.htm`, singleAttempt(), () => (chunk) => {
      chunks.push(chunk);
      return false;
    });
    expect(Buffer.concat(chunks).toString()).toBe(DOCUMENT);
  });

  it('reads past zero bytes padding the end of the gzip stream', async () => {
    serve(Buffer.concat([GZIP, Buffer.alloc(16)]));

    expect(await client.fetchText(`${origin}/a.htm`, singleAttempt())).toBe(DOCUMENT);
  });

  it.runIf(runtimeCaps.isBun).each([
    ['halfway', GZIP.subarray(0, GZIP.byteLength >> 1)],
    ['inside the trailer, after all of its text', GZIP.subarray(0, -4)],
  ])('fails a body cut off %s instead of returning what arrived', async (_where, bytes) => {
    serve(bytes);

    for (const read of [
      () => client.fetchText(`${origin}/a.htm`, singleAttempt()),
      () => client.tryFetchBytes(`${origin}/a.zip`, singleAttempt()),
      () => client.tryStreamBytes(`${origin}/a.zip`, singleAttempt(), () => () => false),
    ]) {
      const error = await read().then(
        () => undefined,
        (rejection: McpError) => rejection,
      );
      expect(error?.data).toMatchObject({ reason: 'sec_unreachable', retryable: true });
      expect(error?.message).toContain('failed to read on its only attempt');
      expect(error?.message).toContain('Z_BUF_ERROR');
    }
  });

  it('releases the connection once a head read has what it needs', async () => {
    const closed = Promise.withResolvers<void>();
    // The rest of the body never comes, so only the client can end the exchange.
    answer = (response) => {
      response.writeHead(200, {
        'content-encoding': 'gzip',
        'content-length': GZIP.byteLength,
        'content-type': 'text/html',
      });
      response.on('close', () => closed.resolve());
      response.write(GZIP.subarray(0, GZIP.byteLength >> 1));
    };

    const head = await client.tryFetchTextHead(`${origin}/a.txt`, singleAttempt(), {
      maxBytes: 1000,
    });

    expect(head?.length).toBeGreaterThanOrEqual(1000);
    expect(DOCUMENT.startsWith(head ?? '-')).toBe(true);
    await closed.promise;
  });
});
