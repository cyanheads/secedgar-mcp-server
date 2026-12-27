/**
 * @fileoverview Reads SEC response bodies: chunk by chunk under an idle limit and the call's
 * failure budget, as text, as bytes, handed to a consumer as they arrive, or only the head of an
 * error's body.
 * @module services/edgar/response-body
 */

import { type BodyCharset, BodyTextDecoder } from './body-text-decoder.js';
import type { CallScope } from './call-scope.js';
import { decodedBody } from './gzip-body.js';
import {
  BODY_IDLE_TIMEOUT_MS,
  type BodyFailedAttempt,
  type BodyOutcome,
  cutToErrorLimit,
  ERROR_BODY_LIMIT_BYTES,
} from './sec-attempt.js';

/**
 * One attempt's body read: its text, or why it failed and the text read before it
 * did — which only the error-body capture keeps (#202).
 */
type BodyRead =
  | { readonly kind: 'read'; readonly text: string }
  | (BodyFailedAttempt & { readonly text: string });

/** Where a head read stops: once `stopAt`, when given, appears in the text so far, or `maxBytes` have arrived. */
export interface HeadCutoff {
  readonly maxBytes: number;
  readonly stopAt?: string;
}

/**
 * Read one attempt's body as text, whole or up to `cutoff`, through {@link readChunks}.
 * Both cutoff checks run between reads, so neither can cut below one read chunk. A
 * failed read carries the text that arrived before it failed. `charset` picks the
 * decoding ({@link BodyTextDecoder}): UTF-8, or the charset the response declares in its
 * `Content-Type` or a `<meta>` (#273); a head read settles the declared charset on its
 * first chunk, so it stops where it always did.
 */
export async function readBody(
  response: Response,
  scope: CallScope,
  charset: BodyCharset,
  cutoff?: HeadCutoff,
): Promise<BodyRead> {
  const decoder = new BodyTextDecoder(
    charset,
    response.headers.get('content-type'),
    cutoff !== undefined,
  );
  let text = '';
  let bytes = 0;
  const end = await readChunks(response, scope, (chunk) => {
    bytes += chunk.byteLength;
    text += decoder.push(chunk);
    if (cutoff === undefined) return false;
    return (
      bytes >= cutoff.maxBytes || (cutoff.stopAt !== undefined && text.includes(cutoff.stopAt))
    );
  });
  if (end.kind === 'body_failed') return { ...end, text: text + decoder.settle() };
  return { kind: 'read', text: end.whole ? text + decoder.end() : text };
}

/** Read one attempt's whole body as the bytes SEC sent (#329), through {@link readChunks}. */
export async function readBytes(
  response: Response,
  scope: CallScope,
): Promise<BodyOutcome<Uint8Array>> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const end = await readChunks(response, scope, (chunk) => {
    chunks.push(chunk);
    length += chunk.byteLength;
    return false;
  });
  if (end.kind === 'body_failed') return end;
  const value = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    value.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: 'read', value };
}

/** How a streamed body ended: `whole` once every byte was handed over, false when the consumer stopped it. */
export interface StreamedBody {
  readonly whole: boolean;
}

/**
 * Hand one attempt's body to a consumer of its own, through {@link readChunks}. `begin` runs
 * before the first byte is read, so each attempt starts over with a fresh {@link TakeChunk}. Its
 * errors, like the consumer's, leave as they came.
 */
export async function streamBytes(
  response: Response,
  scope: CallScope,
  begin: () => TakeChunk | Promise<TakeChunk>,
): Promise<BodyOutcome<StreamedBody>> {
  let take: TakeChunk;
  try {
    take = await begin();
  } catch (error) {
    await discardBody(response);
    throw error;
  }
  const end = await readChunks(response, scope, take);
  return end.kind === 'body_failed' ? end : { kind: 'read', value: { whole: end.whole } };
}

/**
 * Takes one chunk of a body. The next is not read until it settles, so a slow consumer holds
 * the download back instead of buffering it. Answering `true` ends the read there.
 */
export type TakeChunk = (chunk: Uint8Array) => boolean | Promise<boolean>;

/**
 * Hand one attempt's body, decoded ({@link decodedBody}), to `take` chunk by chunk, until
 * it ends (`whole`) or `take` answers true, failing the read once no bytes arrive for the
 * lesser of {@link BODY_IDLE_TIMEOUT_MS} and the call's failure budget left (#179). The one
 * place an attempt's body is read (#181). The body is cancelled once the read stops, so an
 * early stop, a stall, and the caller's cancel all release the connection without
 * reading the rest; a cancel that fails is not a body failure, since the body is being
 * discarded either way. Once the caller's signal has fired, the read's rejection is
 * rethrown as it came, never a body failure. Only a rejected read is one: what `take` throws
 * is its own failure, a full disk say, and leaves as it came, and the time it takes is never
 * counted as SEC stalling.
 */
async function readChunks(
  response: Response,
  scope: CallScope,
  take: TakeChunk,
): Promise<({ readonly kind: 'read' } & StreamedBody) | BodyFailedAttempt> {
  const body = decodedBody(response);
  if (!body) return { kind: 'read', whole: true };
  const stalled = new DOMException("No body bytes within the read's idle limit.", 'TimeoutError');
  const reader = body.getReader();
  try {
    for (;;) {
      const capMs = Math.min(BODY_IDLE_TIMEOUT_MS, scope.remainingMs);
      const readFrom = Date.now();
      let next: Awaited<ReturnType<typeof nextChunk>>;
      try {
        next = await nextChunk(reader, stalled, capMs, scope.signal);
      } catch (rejection) {
        if (scope.signal.aborted) throw rejection;
        // A stall is this read's own idle marker, recognized by identity.
        return {
          kind: 'body_failed',
          capMs,
          rejection,
          stalled: rejection === stalled,
          waitedMs: Date.now() - readFrom,
        };
      }
      if (next.done) return { kind: 'read', whole: true };
      if (await take(next.value)) return { kind: 'read', whole: false };
    }
  } finally {
    await reader.cancel().catch(() => {
      /* the body is being discarded; a cancel racing its end has nothing to report */
    });
  }
}

/**
 * The body's next read, rejecting with `stalled` once `capMs` pass with no bytes,
 * and with the signal's reason once it fires.
 */
async function nextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stalled: DOMException,
  capMs: number,
  signal: AbortSignal,
) {
  // Checked before the read: a chunk already buffered would otherwise win the race.
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const idle = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(stalled), capMs);
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * The diagnostic head of an error response's body: the whole body up to
 * {@link ERROR_BODY_LIMIT_BYTES}, or that many bytes — never a partial code point —
 * and `…` for a body cut short. Read through {@link readBody}, so a body that stalls
 * after its headers ends at the idle limit or the call's budget left, keeping what
 * arrived, with that wait charged to the budget, and the caller's cancel rethrows at
 * once (#202) — the framework's own capture awaits each read with no bound or
 * signal. `undefined` when a failed read left nothing.
 */
export async function errorBodyHead(
  response: Response,
  scope: CallScope,
): Promise<string | undefined> {
  // Up to 3 bytes of a split code point stay in the decoder, so a read stopped at
  // this cutoff still holds more than the limit as text: a body cut short is never
  // mistaken for a whole one.
  const read = await readBody(response, scope, 'utf-8', { maxBytes: ERROR_BODY_LIMIT_BYTES + 4 });
  if (read.kind === 'body_failed') scope.charge(read.waitedMs);
  const cut = cutToErrorLimit(read.text);
  if (cut !== undefined) return cut;
  if (read.kind === 'read') return read.text;
  return read.text === '' ? undefined : `${read.text}…`;
}

/**
 * Release a body the ladder will not read (#188), so no runtime holds its
 * connection for it. A cancel that fails changes nothing: the body is discarded
 * either way.
 */
export async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {
    /* nothing to report for a body being discarded */
  });
}
