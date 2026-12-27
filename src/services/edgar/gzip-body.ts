/**
 * @fileoverview Decodes SEC's gzip bodies on Bun, so one cut off on the way fails to
 * read. From 1.5, Bun's own `fetch` resolves a compressed body that ends before its
 * gzip stream does with whatever decoded, and a filing or index file read short looks
 * whole. Node's `fetch` does the same and has no switch that turns its decoding off, so
 * there a cut-off gzip body still reads short.
 * @module services/edgar/gzip-body
 */

import { pipeline, Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import { runtimeCaps } from '@cyanheads/mcp-ts-core/utils';

/** The `fetch` init that asks for a body {@link decodedBody} can decode: on Bun, undecoded and in gzip alone. */
export function gzipInit(init: {
  headers: Record<string, string>;
  signal: AbortSignal;
}): RequestInit {
  if (!runtimeCaps.isBun) return init;
  // `decompress` is Bun's own option; with it off, Bun sends no `Accept-Encoding` either.
  const undecoded: RequestInit & { decompress: false } = {
    ...init,
    headers: { ...init.headers, 'Accept-Encoding': 'gzip' },
    decompress: false,
  };
  return undecoded;
}

/**
 * The decoded body of a response fetched under {@link gzipInit}. A gzip stream that ends
 * early fails the read with zlib's `Z_BUF_ERROR`; a failed connection fails it with the
 * runtime's own error; cancelling it cancels the response. Locks `response.body`.
 */
export function decodedBody({ body, headers }: Response): ReadableStream<Uint8Array> | null {
  if (!body || !runtimeCaps.isBun || headers.get('content-encoding')?.toLowerCase() !== 'gzip') {
    return body;
  }
  const gunzip = createGunzip();
  // A failure on either side destroys `gunzip`, which hands it to the reader below.
  pipeline(Readable.fromWeb(body as NodeReadableStream<Uint8Array>), gunzip, () => {});
  return Readable.toWeb(gunzip) as ReadableStream<Uint8Array>;
}
