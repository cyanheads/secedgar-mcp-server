/**
 * @fileoverview How one attempt at an SEC request can end, and the error the request's last
 * attempt earns: no response, a body that failed to read or is not the JSON expected, or a
 * wait the call's failure budget cut short.
 * @module services/edgar/sec-attempt
 */

import { type McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { CALL_FAILURE_BUDGET_MS } from './call-scope.js';

/** Attempts one request makes, unless its scope allows a single one (#258). */
export const MAX_ATTEMPTS = 3;

/**
 * How long one attempt may wait for response headers, counted from dispatch, before
 * it is aborted and retried as a no-response failure (#173). Bun applies no connect
 * timeout of its own — an unanswered connect waits out the OS TCP timeout, 75 s on
 * macOS — and neither runtime bounds a server that accepts and never answers, so one
 * attempt could outlast the MCP client's 60 s request timeout alone. Each wait is
 * also clamped to what is left of the call's {@link CALL_FAILURE_BUDGET_MS}, which
 * bounds a whole tool call's failure time (#179). The clock starts once the
 * pacer dispatches the request, so queue time never counts, and stops at headers;
 * the body is bounded only by {@link BODY_IDLE_TIMEOUT_MS}, so a multi-megabyte body
 * that keeps arriving is never cut off. SEC's slowest reads sampled send headers in
 * under 2 s.
 */
export const ATTEMPT_HEADERS_TIMEOUT_MS = 15_000;

/**
 * How long a response body may go without a byte before the read is abandoned and
 * the attempt retried as a body-read failure (#181). Measured between reads, never
 * across the whole body, so a body still arriving, however slowly, is never cut.
 * Without it a stalled body holds the call until undici's 300 s body timeout on
 * Node, and indefinitely on Bun.
 */
export const BODY_IDLE_TIMEOUT_MS = 15_000;

/**
 * One attempt's outcome: SEC's HTTP answer, whatever its status, or none at all — a
 * runtime `fetch` rejection (connection refused or reset, DNS failure, a connect
 * timeout) or no response headers within `capMs`, the lesser of
 * {@link ATTEMPT_HEADERS_TIMEOUT_MS} and the call's failure budget left (#179).
 * `waitedMs` runs from dispatch to headers or to the rejection — for a call that
 * counted a probe's attempt as its own, the time it waited on that probe.
 */
export type Attempt =
  | { readonly kind: 'answered'; readonly response: Response; readonly waitedMs: number }
  | {
      readonly kind: 'unanswered';
      readonly capMs: number;
      readonly rejection: unknown;
      readonly timedOut: boolean;
      readonly waitedMs: number;
    };

export type UnansweredAttempt = Extract<Attempt, { kind: 'unanswered' }>;

/** An attempt never sent because the call's failure budget was already spent (#179). */
export interface BudgetSpent {
  readonly kind: 'budget_spent';
}

export const BUDGET_SPENT: BudgetSpent = { kind: 'budget_spent' };

/**
 * An attempt SEC answered whose body then failed to read (#181): the read rejected —
 * the connection broke off, the chunk framing or the compression was invalid — or no
 * bytes arrived for `capMs` (`stalled`), the lesser of {@link BODY_IDLE_TIMEOUT_MS}
 * and the budget left. `waitedMs` is the failing read's own wait, never the time
 * earlier bytes took to arrive.
 */
export interface BodyFailedAttempt {
  readonly capMs: number;
  readonly kind: 'body_failed';
  readonly rejection: unknown;
  readonly stalled: boolean;
  readonly waitedMs: number;
}

/**
 * A failure EDGAR full-text search relays in a 200 body in place of its payload (#206):
 * `errorType` is the class of the error its OpenSearch client threw, `errorMessage`
 * that error's message, when the body carries one as a string.
 */
export interface EftsBackendError {
  readonly errorMessage: string | undefined;
  readonly errorType: string;
}

/**
 * An attempt whose 200 body read whole but relays a transient failure of the search
 * backend behind it (#206). `waitedMs` is the body read's own time, charged with the
 * wait for the attempt's headers.
 */
export interface BackendFailedAttempt {
  readonly error: EftsBackendError;
  readonly kind: 'backend_failed';
  readonly waitedMs: number;
}

/** An attempt the ladder may retry, or the last one, whose failure decides the error. */
export type FailedAttempt = Attempt | BodyFailedAttempt | BackendFailedAttempt;

/** A 2xx body as a request's reader returns it: what it read, or the failure that fails the attempt. */
export type BodyOutcome<T> =
  { readonly kind: 'read'; readonly value: T } | BodyFailedAttempt | BackendFailedAttempt;

/**
 * Every way SEC gives no complete, readable answer — each ends as `sec_unreachable`,
 * including a request the call's spent failure budget kept from being sent (#179),
 * and a 200 body that is not the JSON the request reads: not JSON at all (#181), or
 * JSON without the shape its readers index (#186).
 */
export type Unreadable =
  | UnansweredAttempt
  | BodyFailedAttempt
  | BudgetSpent
  | { readonly kind: 'unexpected_body'; readonly rejection: unknown };

/**
 * How a request's retry ladder ended: on which attempt of how many its scope allows,
 * and whether the call's failure budget ended it — retries it stopped, or a last
 * wait it cut short (#179).
 */
export interface LadderEnd {
  readonly attempt: number;
  /** `MAX_ATTEMPTS`, or 1 under a single-attempt scope (#258). */
  readonly attempts: number;
  readonly budgetStopped: boolean;
}

/**
 * `data.reason` once SEC gave no complete, readable answer: the last attempt got no
 * HTTP response (#173) or its body failed to read, or a 200 body was not JSON
 * (#181) or lacked the shape its readers index (#186). Declared retryable on every
 * tool that reaches SEC; set on `data.retryable` here for the same reason as
 * `rate_limited` (#122).
 */
const SEC_UNREACHABLE_REASON = 'sec_unreachable';

/**
 * True when the failure budget cut the attempt's last wait short of its own cap —
 * headers or body bytes that might still have come (#179).
 */
export function cutByBudget(last: FailedAttempt): boolean {
  switch (last.kind) {
    case 'answered':
    case 'backend_failed':
      return false;
    case 'unanswered':
      return last.timedOut && last.capMs < ATTEMPT_HEADERS_TIMEOUT_MS;
    case 'body_failed':
      return last.stalled && last.capMs < BODY_IDLE_TIMEOUT_MS;
    default: {
      const unhandled: never = last;
      return unhandled;
    }
  }
}

/** How a failure the call's failure budget ended says so, in its message (#179). */
const BUDGET_STOP_TEXT = `retries stopped at this call's ${CALL_FAILURE_BUDGET_MS / 1000} s budget for SEC failures`;

/** A wait in seconds, to one decimal where it is not whole: `15`, `9.1`. */
export function seconds(ms: number): string {
  return String(Math.round(ms / 100) / 10);
}

/**
 * Parse a 200's body as JSON. Every SEC route read as JSON serves JSON, so a body
 * that does not parse — an HTML error page served as a 200 — fails as
 * `sec_unreachable`, unretried since the body arrived whole; the parser's text,
 * which quotes the body, rides `cause` only (#181). The parse is not a shape check:
 * the submissions readers check theirs (#186).
 */
export function parseJson<T>(url: string, text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (rejection) {
    throw secUnreachable(url, { kind: 'unexpected_body', rejection });
  }
}

/**
 * A 200 whose JSON lacks the shape its readers index, failed before any cache write
 * like a body that is not JSON (#186). `what` names the document expected, for the
 * log's `cause`; the caller sees the message and hint of any unexpected body.
 */
export function unexpectedShape(url: string, what: string): McpError {
  const rejection = new TypeError(`The JSON body does not have the shape of ${what}.`);
  return secUnreachable(url, { kind: 'unexpected_body', rejection });
}

/**
 * The failure once SEC gave no complete, readable answer. For the two ladder cases
 * — no HTTP response (#173), a body that failed to read (#181) — the earlier
 * attempts may have drawn a 5xx or failed the other way, so the message claims only
 * the last. Message and `data` are composed here from the host, the attempt count,
 * and the last attempt's transport code or timeout: the runtime's own text is
 * developer-facing (Bun's advice to pass `verbose: true`, its "Is the computer able
 * to access the url?"), and Bun carries the full request URL on `path` and, for
 * some body failures, in its message. The rejection rides `cause`, which the log
 * records and the caller never sees. A ladder the call's failure budget ended
 * names the attempt it ended on and the budget (#179). A 200 body that is not the
 * JSON its request reads — unparseable (#181), or without the shape its readers
 * index (#186) — gets one message and hint for both.
 */
export function secUnreachable(url: string, last: Unreadable, end?: LadderEnd): McpError {
  const host = new URL(url).hostname;
  const { message, hint } = unreadableText(host, last, end);
  return serviceUnavailable(
    message,
    { reason: SEC_UNREACHABLE_REASON, retryable: true, url, recovery: { hint } },
    last.kind === 'budget_spent' ? undefined : { cause: last.rejection },
  );
}

/** The message and recovery hint for each way SEC's answer was unreadable. */
function unreadableText(
  host: string,
  last: Unreadable,
  end: LadderEnd | undefined,
): { hint: string; message: string } {
  const transportEnding = (rejection: unknown) =>
    `ended with ${transportCode(rejection) ?? 'a network error that carried no code'}`;
  const { close, onAttempt } = ladderEndText(end);
  switch (last.kind) {
    case 'unanswered':
      return {
        message: `No HTTP response from SEC EDGAR (${host}) on ${onAttempt}, which ${last.timedOut ? `got no response headers within ${seconds(last.capMs)} s` : transportEnding(last.rejection)}${close}`,
        hint: `SEC EDGAR (${host}) sent no HTTP response to the last attempt — a network failure between this server and SEC, not a problem with the request. Retry the same call in a minute.`,
      };
    case 'body_failed':
      return {
        message: `The response body from SEC EDGAR (${host}) failed to read on ${onAttempt}, which ${last.stalled ? `got no body bytes for ${seconds(last.capMs)} s` : transportEnding(last.rejection)}${close}`,
        hint: `SEC EDGAR (${host}) answered the last attempt, but its response body broke off or stalled before it finished — a network failure between this server and SEC, not a problem with the request. Retry the same call in a minute.`,
      };
    case 'budget_spent':
      return {
        message: `No request sent to SEC EDGAR (${host}): ${BUDGET_STOP_TEXT}, which its earlier requests spent.`,
        hint: `SEC EDGAR (${host}) failed this call's earlier requests until its budget for SEC failures ran out — a network failure between this server and SEC, not a problem with the request. Retry the same call in a minute.`,
      };
    case 'unexpected_body':
      return {
        message: `SEC EDGAR (${host}) answered, but its response body is not the JSON this request expects.`,
        hint: `SEC EDGAR (${host}) answered with something other than the JSON it serves for this request, such as a temporary error page — not a problem with the request. Retry the same call in a minute.`,
      };
    default: {
      const unhandled: never = last;
      return unhandled;
    }
  }
}

/**
 * Where a ladder's failure says it ended: on the last of its attempts, or — when the
 * call's failure budget ended it — on the attempt it reached, naming the budget (#179).
 * A single-attempt scope's request ends on its only attempt either way (#258).
 */
export function ladderEndText(end: LadderEnd | undefined): { close: string; onAttempt: string } {
  const attempts = end?.attempts ?? MAX_ATTEMPTS;
  const close = end?.budgetStopped ? `; ${BUDGET_STOP_TEXT}.` : '.';
  if (attempts === 1) return { onAttempt: 'its only attempt', close };
  return end?.budgetStopped
    ? { onAttempt: `attempt ${end.attempt} of ${attempts}`, close }
    : { onAttempt: `the last of ${attempts} attempts`, close };
}

/** An identifier-shaped transport code: `ECONNRESET`, `EAI_AGAIN`, `UND_ERR_CONNECT_TIMEOUT`. */
const TRANSPORT_CODE = /^[A-Za-z][A-Za-z0-9_]*$/;

/**
 * The transport code on a `fetch` or body-read rejection. Bun sets it on the
 * rejection itself (`code: 'ECONNRESET'`, `'InvalidHTTPResponse'`, `'ZlibError'`,
 * no `cause`); Node's undici rejects with `TypeError('fetch failed')` or, mid-body,
 * `TypeError('terminated')` and sets it on `cause` — when it has one: its
 * chunk-framing `HTTPParserError` carries none. Read from the field, never the
 * message, whose wording differs by runtime and version.
 */
function transportCode(rejection: unknown): string | undefined {
  const codeOf = (value: unknown) => {
    const code = typeof value === 'object' && value !== null && 'code' in value && value.code;
    return typeof code === 'string' && TRANSPORT_CODE.test(code) ? code : undefined;
  };
  return codeOf(rejection) ?? (rejection instanceof Error ? codeOf(rejection.cause) : undefined);
}

/** Body bytes an error keeps as its diagnostic: the bound `httpErrorFromResponse` applies to the bodies it captures. */
export const ERROR_BODY_LIMIT_BYTES = 500;

const utf8 = new TextEncoder();

/**
 * `text`'s first {@link ERROR_BODY_LIMIT_BYTES} bytes — never a partial code point —
 * and `…`, or `undefined` when the whole of it fits: the bound on every upstream
 * text an error carries (#202, #206).
 */
export function cutToErrorLimit(text: string): string | undefined {
  const bytes = utf8.encode(text);
  if (bytes.byteLength <= ERROR_BODY_LIMIT_BYTES) return;
  // A streaming decode holds back the code point the cut splits instead of emitting U+FFFD.
  const head = new TextDecoder().decode(bytes.subarray(0, ERROR_BODY_LIMIT_BYTES), {
    stream: true,
  });
  return `${head}…`;
}
