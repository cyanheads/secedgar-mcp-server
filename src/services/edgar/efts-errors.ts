/**
 * @fileoverview The failures EDGAR full-text search relays from its search backend inside a
 * 200 body: how a body is recognized as one, which are worth a retry, and the error thrown.
 * @module services/edgar/efts-errors
 */

import { type McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import {
  cutToErrorLimit,
  type EftsBackendError,
  type LadderEnd,
  ladderEndText,
  parseJson,
} from './sec-attempt.js';

/** `data.reason` when EDGAR full-text search answers a 200 without its results (#61, #206). */
export const EFTS_DEGRADED_REASON = 'efts_degraded_response';

/**
 * The `errorType` values naming a failure to reach EDGAR full-text search's OpenSearch
 * cluster at all — its client's transport errors, which a resend can get past, so a
 * body naming one fails its attempt on the ladder. Every other class fails on its one
 * request: a `ResponseError` is the cluster answering with an error, such as the
 * result window that a `from` past 9,900 overruns (#206).
 */
const TRANSIENT_EFTS_ERRORS = new Set([
  'ConnectionError',
  'TimeoutError',
  'NoLivingConnectionsError',
]);

/** The backend error a parsed EDGAR full-text search body relays in place of its results, if it relays one (#206). */
export function eftsBackendError(body: unknown): EftsBackendError | undefined {
  if (!isRecord(body) || typeof body.errorType !== 'string') return;
  return {
    errorType: body.errorType,
    errorMessage: typeof body.errorMessage === 'string' ? body.errorMessage : undefined,
  };
}

/**
 * The ladder's check on an EDGAR full-text search body read whole: the transient
 * backend error it relays, else `undefined` (#206). Only a body holding the key is
 * parsed here, so a page of hits is not parsed twice; one that does not parse fails
 * on its one request, as the caller's own parse would fail it (#181).
 */
export function transientEftsError(text: string, url: string): EftsBackendError | undefined {
  if (!text.includes('"errorType"')) return;
  const error = eftsBackendError(parseJson<unknown>(url, text));
  return error && TRANSIENT_EFTS_ERRORS.has(error.errorType) ? error : undefined;
}

/**
 * The failure for a 200 relaying a backend error in place of EDGAR full-text search's
 * results (#206). With `end`, a transient one the ladder retried until it ended:
 * `retryable: true`, the message naming the attempt it ended on. Without, any other
 * error, failed on its one request: `retryable: false`, since resending the request
 * unchanged draws the same error. The error's class and message ride typed fields,
 * bounded like an error body and kept out of the message; the body's `trace` (the
 * backend's stack frames) and `requestId` go nowhere — the framework writes its own
 * `data.requestId`.
 */
export function eftsBackendFailure(
  url: string,
  error: EftsBackendError,
  end?: LadderEnd,
): McpError {
  const host = new URL(url).hostname;
  const upstream = {
    upstreamErrorType: cutToErrorLimit(error.errorType) ?? error.errorType,
    ...(error.errorMessage !== undefined && {
      upstreamErrorMessage: cutToErrorLimit(error.errorMessage) ?? error.errorMessage,
    }),
  };
  if (end === undefined) {
    return serviceUnavailable(
      `EDGAR full-text search (${host}) answered with an error from its search backend instead of results.`,
      {
        reason: EFTS_DEGRADED_REASON,
        retryable: false,
        ...upstream,
        recovery: {
          hint: `EDGAR full-text search (${host}) refused to run this search, and resending it unchanged fails the same way — upstreamErrorMessage gives the reason to change.`,
        },
      },
    );
  }
  const { close, onAttempt } = ladderEndText(end);
  return serviceUnavailable(
    `EDGAR full-text search (${host}) answered ${onAttempt} with a failure of its search backend instead of results${close}`,
    {
      reason: EFTS_DEGRADED_REASON,
      retryable: true,
      ...upstream,
      recovery: {
        hint: `EDGAR full-text search (${host}) answered, but its search backend could not run the search — a temporary failure on SEC's side, not a problem with the request. Retry the same call in a minute.`,
      },
    },
  );
}
