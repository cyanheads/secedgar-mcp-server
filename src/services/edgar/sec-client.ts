/**
 * @fileoverview The one way requests reach SEC: paced starts, the ten-minute rate-limit
 * block, retry with backoff inside the call's failure budget, and body reads. It knows
 * nothing about companies or filings; `EdgarApiService` builds those on it.
 * @module services/edgar/sec-client
 */

import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  httpErrorFromResponse,
  httpStatusToErrorCode,
  type Pacer,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { sleep, untilAborted } from './abort-waits.js';
import type { CallScope } from './call-scope.js';
import { eftsBackendFailure } from './efts-errors.js';
import { gzipInit } from './gzip-body.js';
import {
  discardBody,
  errorBodyHead,
  type HeadCutoff,
  readBody,
  readBytes,
  type StreamedBody,
  streamBytes,
  type TakeChunk,
} from './response-body.js';
import {
  ATTEMPT_HEADERS_TIMEOUT_MS,
  type Attempt,
  type BodyOutcome,
  BUDGET_SPENT,
  type BudgetSpent,
  cutByBudget,
  type EftsBackendError,
  type FailedAttempt,
  type LadderEnd,
  ladderEndText,
  MAX_ATTEMPTS,
  parseJson,
  secUnreachable,
  type UnansweredAttempt,
} from './sec-attempt.js';
import { SIDE_READ_MAX_WAIT_GAPS, SideReadTier } from './side-read-tier.js';

const BASE_BACKOFF_MS = 1000;
/**
 * Statuses worth a retry. 429 is deliberately absent: SEC holds a rate-limit block
 * until the request rate has stayed under the threshold for ten minutes, so the
 * ~3s retry budget cannot outlast it and every retry restarts the clock the caller
 * is waiting on (#112). An attempt that gets no HTTP response at all (#173), and
 * one whose body fails to read after its headers (#181), retry on the same ladder.
 */
const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);

/**
 * `data.reason` once SEC answered the last attempt with a 500, 502, 503, or 504,
 * whatever the earlier attempts got (#233). Declared and set retryable beside
 * `sec_unreachable`, under one code for all four: a 504 is SEC's gateway failing,
 * as this service's own header timeout is (#173), not this request timing out.
 */
const SEC_UNAVAILABLE_REASON = 'sec_unavailable';

/**
 * `data.reason` on every SEC rate-limit failure — the upstream 429 and a call
 * refused locally while the cool-down after one runs — so a caller branches the
 * same way on either (#116). Both also set `data.retryable: true` (#122): the
 * tools declare the reason retryable, and the framework copies that onto a
 * service throw only at the tool boundary, so the error carries it itself to hold
 * wherever it surfaces.
 */
const RATE_LIMITED_REASON = 'rate_limited';

/**
 * This server's view of SEC's rate-limit block (#116). SEC stops serving an IP
 * until its request rate has stayed under the limit for ten minutes, and every
 * request sent meanwhile restarts that clock, so after a 429 nothing may go out:
 * - `open` — send normally.
 * - `closed` — refuse every call locally until `reopensAt`; the first call after
 *   that instant becomes the probe.
 * - `probing` — the probe is in flight; every other call waits on `settled`, then
 *   re-reads the gate. `settled` carries the probe's attempt when it got no HTTP
 *   response, which every waiter counts as one of its own (#173). A probe whose own
 *   call is cancelled settles with nothing, so a waiter probes in its place (#179).
 */
type BlockGate =
  | { readonly state: 'open' }
  | { readonly state: 'closed'; readonly reopensAt: number }
  | { readonly state: 'probing'; readonly settled: Promise<UnansweredAttempt | undefined> };

const OPEN_GATE: BlockGate = { state: 'open' };

/** A call cleared to send: the gate it was admitted under, and — for the probe — how to settle it. */
interface Admission {
  gate: BlockGate;
  /**
   * Present on the probe only: the probe's attempt, or `undefined` when none was
   * made — it threw first, or its call was cancelled.
   */
  releaseProbe?: (outcome: Attempt | BudgetSpent | undefined) => void;
}

/**
 * Recovery hint for both the upstream 429 and the local refusal. The message
 * carries the seconds remaining too, so a client reading only `content[]` sees
 * the wait as well as one reading `data.retryAfter`.
 */
function rateLimitHint(retryAfterSeconds: number): string {
  return `SEC is rate-limiting this server's IP. It resumes serving an IP only after its request rate has stayed below 10 requests/second for 10 minutes, and any request sent meanwhile restarts that clock, so this server sends nothing to SEC until the cool-down ends — retry in ${retryAfterSeconds} seconds. A shared outbound IP can trigger the block even while this server stays under the limit.`;
}

/** How one request reads its answer. */
interface ReadOptions {
  /**
   * The transient backend failure a whole 2xx body relays, which fails the attempt
   * like a 5xx — or `undefined` for a body to return. Opt-in per request: only EDGAR
   * full-text search answers its backend's failures this way (#206).
   */
  readonly backendFailure?: (text: string, url: string) => EftsBackendError | undefined;
  /** Read only the body's head (`tryGetFilingDocumentHead`). */
  readonly cutoff?: HeadCutoff;
}

/** The pacer's name, which its `RequestCancelled` message on disposal carries. */
const PACER_NAME = 'sec-edgar';

export class SecClient {
  /**
   * One queue for every SEC request in the process, spacing starts at the configured rate.
   * Side reads reach it through {@link sideReads}.
   */
  private readonly pacer: Pacer;
  /** Holds best-effort side reads back while primary reads are queued in the pacer (#283). */
  private readonly sideReads: SideReadTier;
  private readonly cooldownMs: number;
  private gate: BlockGate = OPEN_GATE;

  constructor() {
    const config = getServerConfig();
    this.cooldownMs = config.rateLimitCooldownSeconds * 1000;
    /**
     * Start spacing only. No concurrency cap, so a slow response never holds the
     * next start back; no wait budget, so an ordinary burst drains at the
     * configured rate instead of being shed; and no pacer cooldown — the pacer's
     * gate would hold queued calls until it reopened and then release them all,
     * where SEC's block needs local refusals and a single probe (the block gate).
     */
    const minStartGapMs = Math.ceil(1000 / config.rateLimitRps);
    this.pacer = createPacer({ name: PACER_NAME, minStartGapMs });
    this.sideReads = new SideReadTier(SIDE_READ_MAX_WAIT_GAPS * minStartGapMs);
  }

  /**
   * Stop the pacer: queued requests and waiting side reads reject with
   * `RequestCancelled`, and so does any request made afterwards. Requests already
   * sent are left to finish.
   */
  dispose(): void {
    this.pacer.dispose();
    this.sideReads.refuseWaiting(() =>
      requestCancelled(`The ${PACER_NAME} pacer has been disposed.`),
    );
  }

  /**
   * Fetch and parse JSON, throwing on non-OK responses and on a body that is not JSON.
   * `backendFailure` names the 200 bodies that fail an attempt (#206).
   */
  async fetchJson<T>(
    url: string,
    scope: CallScope,
    options?: Pick<ReadOptions, 'backendFailure'>,
  ): Promise<T> {
    const text = await this.rawFetch(url, true, scope, options);
    if (text === null) {
      throw notFound(`SEC EDGAR API returned 404 for ${url}`, { url, status: 404 });
    }
    return parseJson<T>(url, text);
  }

  /** Fetch JSON, returning `null` on 404 and throwing on other non-OK responses. */
  async tryFetchJson<T>(url: string, scope: CallScope): Promise<T | null> {
    const text = await this.rawFetch(url, true, scope);
    return text === null ? null : parseJson<T>(url, text);
  }

  /** Fetch raw text content (HTML filing documents). */
  async fetchText(url: string, scope: CallScope): Promise<string> {
    const text = await this.rawFetch(url, false, scope);
    if (text === null) {
      throw notFound(`SEC EDGAR returned 404 for ${url}`, { url, status: 404 });
    }
    return text;
  }

  /** Fetch raw text content, returning `null` on 404 and throwing on other failures. */
  tryFetchText(url: string, scope: CallScope): Promise<string | null> {
    return this.rawFetch(url, false, scope);
  }

  /** Fetch the head of a text document, up to `cutoff`: `null` on 404, throwing on other failures. */
  tryFetchTextHead(url: string, scope: CallScope, cutoff: HeadCutoff): Promise<string | null> {
    return this.rawFetch(url, false, scope, { cutoff });
  }

  /** {@link fetchBody} for a body kept as the bytes SEC sent: `null` on 404. */
  tryFetchBytes(url: string, scope: CallScope): Promise<Uint8Array | null> {
    return this.fetchBody(url, false, scope, (response) => readBytes(response, scope));
  }

  /**
   * {@link fetchBody} for a body handed to a consumer as its bytes arrive, never held whole:
   * `null` on 404, else whether the consumer got all of it. `begin` runs once for each attempt
   * SEC answers with a 2xx and returns what takes that attempt's chunks, so it is where a
   * consumer drops what an earlier, broken attempt left. A consumer that stops the read early
   * has read its fill, not failed. An error it throws ends the request as that error: never
   * retried, and never relabeled as SEC's.
   */
  tryStreamBytes(
    url: string,
    scope: CallScope,
    begin: () => TakeChunk | Promise<TakeChunk>,
  ): Promise<StreamedBody | null> {
    return this.fetchBody(url, false, scope, (response) => streamBytes(response, scope, begin));
  }

  /** {@link fetchBody} for a body read as text, only its head when `cutoff` is given. */
  private rawFetch(
    url: string,
    acceptJson: boolean,
    scope: CallScope,
    options: ReadOptions = {},
  ): Promise<string | null> {
    return this.fetchBody(url, acceptJson, scope, async (response) => {
      const readFrom = Date.now();
      const charset = acceptJson ? 'utf-8' : 'declared';
      const body = await readBody(response, scope, charset, options.cutoff);
      if (body.kind === 'body_failed') return body;
      const error = options.backendFailure?.(body.text, url);
      return error === undefined
        ? { kind: 'read', value: body.text }
        : { kind: 'backend_failed', error, waitedMs: Date.now() - readFrom };
    });
  }

  /**
   * Paced fetch with retry/backoff. Returns what `read` makes of the body on 2xx and
   * `null` on 404. A body the ladder has no use for — a
   * 404's, a retried 5xx's, a 429's, one that lands as the caller cancels — is
   * cancelled unread (#188); an error the last attempt earns carries a bounded head
   * of its body on its `cause`, for the log only, read like any other (#202, #244).
   * The body is read inside the ladder (#181): a 5xx, an attempt that got no HTTP
   * response, a 2xx whose body failed to read, and a 2xx whose whole body `read` says
   * relays a transient failure of the search backend (#206) all retry up to
   * `MAX_ATTEMPTS` attempts (one under a
   * single-attempt scope, #258), and then
   * the last attempt decides — a 5xx throws `sec_unavailable` (#233), a backend
   * failure `efts_degraded_response`, the other two `sec_unreachable`. Other
   * non-OK statuses throw at once, as does the local refusal while SEC's
   * rate-limit block is active, the pacer's `RequestCancelled`, and a side read's
   * refusal while it waits for its turn (#283) — those are `McpError`s from
   * `send()`, never retried.
   *
   * Every failed attempt and every backoff is charged to the call's failure budget,
   * and the ladder ends early once the budget cannot cover another backoff and
   * attempt (#179). Once the caller's signal has fired, whatever rejects is rethrown
   * untouched — a queued request leaves the pacer unsent, and an attempt in flight,
   * a body read, or a backoff sleep ends at once — never retried or classified.
   */
  private async fetchBody<T>(
    url: string,
    acceptJson: boolean,
    scope: CallScope,
    read: (response: Response) => Promise<BodyOutcome<T>>,
  ): Promise<T | null> {
    scope.signal.throwIfAborted();
    const headers: Record<string, string> = { 'User-Agent': getServerConfig().userAgent };
    if (acceptJson) headers.Accept = 'application/json';

    /** The previous attempt's failure, which a request the budget stops before its next attempt ends with. */
    let failed: FailedAttempt | undefined;
    const attempts = scope.singleAttempt ? 1 : MAX_ATTEMPTS;
    for (let attempt = 1; ; attempt++) {
      const outcome = scope.remainingMs > 0 ? await this.send(url, headers, scope) : BUDGET_SPENT;
      if (scope.signal.aborted) {
        // An answer that lands as the caller cancels is not read.
        if (outcome.kind === 'answered') await discardBody(outcome.response);
        scope.signal.throwIfAborted();
      }
      if (outcome.kind === 'budget_spent') {
        // Spent before this attempt could go out — by an earlier request, or by a
        // concurrent one while this retry waited for its slot. A 5xx it ends with had
        // its body released before the backoff, so the error is built without one.
        if (failed === undefined) throw endedByBudget(secUnreachable(url, outcome));
        throw await this.ladderFailure(
          url,
          failed,
          { attempt: attempt - 1, attempts, budgetStopped: true },
          null,
        );
      }

      let last: FailedAttempt = outcome;
      if (outcome.kind === 'answered') {
        const { response } = outcome;
        if (response.status === 404) {
          await discardBody(response);
          return null;
        }
        if (response.ok) {
          const body = await read(response);
          if (body.kind === 'read') return body.value;
          last = body;
        }
      }

      const transient = last.kind !== 'answered' || RETRYABLE_STATUSES.has(last.response.status);
      if (!transient) {
        throw await this.ladderFailure(
          url,
          last,
          { attempt, attempts, budgetStopped: false },
          scope,
        );
      }

      // A failed body read adds its own wait to the wait for the headers.
      const readWaitMs =
        last.kind === 'body_failed' || last.kind === 'backend_failed' ? last.waitedMs : 0;
      scope.charge(outcome.waitedMs + readWaitMs);
      const backoffMs = BASE_BACKOFF_MS * 2 ** (attempt - 1);
      if (attempt < attempts && scope.remainingMs > backoffMs) {
        if (last.kind === 'answered') await discardBody(last.response);
        scope.charge(backoffMs);
        await sleep(backoffMs, scope.signal);
        failed = last;
        continue;
      }
      const cut = cutByBudget(last);
      const error = await this.ladderFailure(
        url,
        last,
        { attempt, attempts, budgetStopped: attempt < attempts || cut },
        scope,
      );
      // A wait this call's budget cut spends what is left of it, so no attempt follows one:
      // a first attempt cut short means SEC failed none of this request's attempts.
      throw attempt === 1 && cut ? endedByBudget(error) : error;
    }
  }

  /**
   * The error a request's last attempt earned: `sec_unreachable` for no response or
   * an unreadable body; `efts_degraded_response` for a body relaying a failure of the
   * search backend (#206); `sec_unavailable` for a 500, 502, 503, or 504, its message
   * naming the attempt the ladder ended on and, when the failure budget stopped it,
   * the budget (#179, #233); for any other HTTP answer, its status-classified
   * `McpError`, with the 403 and 429 hints. Every HTTP answer keeps the status
   * mapping's `data`: `url`, `status`, and SEC's `Retry-After` when it sends one.
   *
   * An HTTP answer's body is read under `scope` for the error's diagnostic
   * (`errorBodyHead`, #202), which rides the error's `cause` to the log and never its
   * `data` (#244) — except a 429's, and the one `scope` is `null` for: a retried 5xx
   * whose body was released before its backoff. Either is built without a body, the
   * 429's cancelled unread (#188).
   */
  private async ladderFailure(
    url: string,
    last: FailedAttempt,
    end: LadderEnd,
    scope: CallScope | null,
  ): Promise<McpError> {
    if (last.kind === 'backend_failed') return eftsBackendFailure(url, last.error, end);
    if (last.kind !== 'answered') return secUnreachable(url, last, end);

    const { response } = last;
    const { status } = response;
    const host = new URL(url).hostname;
    const data: Record<string, unknown> = { url };
    if (status === 403) {
      data.recovery = {
        hint: `${host} may be blocking requests. Check EDGAR_USER_AGENT format ("AppName contact@email.com") or retry later.`,
      };
    } else if (status === 429) {
      // send() closed the gate on this response, so the wait is the full cool-down.
      const retryAfter = this.cooldownSecondsRemaining();
      data.reason = RATE_LIMITED_REASON;
      data.retryable = true;
      data.retryAfter = retryAfter;
      data.recovery = { hint: rateLimitHint(retryAfter) };
    } else if (RETRYABLE_STATUSES.has(status)) {
      data.reason = SEC_UNAVAILABLE_REASON;
      data.retryable = true;
      data.recovery = {
        hint: `SEC EDGAR (${host}) answered the last attempt with HTTP ${status} — a failure on SEC's side, not a problem with the request. Retry the same call in a minute.`,
      };
    }
    // A 429's body is SEC's full HTML block page; the hint above carries everything
    // actionable, so the markup is not read (#112).
    let body: string | undefined;
    if (scope === null || status === 429) {
      await discardBody(response);
    } else {
      body = await errorBodyHead(response, scope);
    }
    const error = await httpErrorFromResponse(response, {
      service: 'SEC EDGAR',
      data,
      captureBody: false,
      ...(body !== undefined && { cause: errorBodyCause(status, body) }),
    });
    if (!RETRYABLE_STATUSES.has(status)) return error;
    const { close, onAttempt } = ladderEndText(end);
    return serviceUnavailable(
      `SEC EDGAR (${host}) answered HTTP ${status} on ${onAttempt}${close}`,
      error.data,
      { cause: error },
    );
  }

  /**
   * One attempt through the block gate, the side-read tier, and the pacer, under the
   * caller's signal. A primary read joins the pacer at once; a side read (#283) waits
   * in the tier for its turn, leaving unsent when its signal fires, a 429 closes the
   * gate, the service is disposed, or the tier's wait bound passes. A 429 closes the
   * gate before the response is handed back, so no call admitted after it sends. A
   * `fetch` rejection comes back as an unanswered attempt, and so does a probe this
   * call waited on that got no HTTP response; an attempt the spent failure budget kept
   * from going out comes back as `budget_spent`. The gate's refusal, the pacer's
   * `RequestCancelled`, and the tier's refusals throw, and so does the caller's cancel,
   * with its own reason — then a probe settles as having got no answer.
   */
  private async send(
    url: string,
    headers: Record<string, string>,
    scope: CallScope,
  ): Promise<Attempt | BudgetSpent> {
    const admission = await this.admit(scope);
    if ('kind' in admission) return admission;
    let outcome: Attempt | BudgetSpent | undefined;
    try {
      // Released at dispatch, or on leaving the pacer unsent.
      const release = scope.sideRead
        ? (this.sideReads.tryTurn() ?? (await this.sideReads.waitTurn(scope.signal)))
        : this.sideReads.queuePrimary();
      try {
        // A 429 may have closed the gate while this side read waited for its turn, after
        // the refusal of the side reads still waiting had passed it by.
        if (scope.sideRead && this.gate !== admission.gate) throw this.cooldownRefusal();
        outcome = await this.pacer.run(
          () => {
            release();
            // Re-read at dispatch: a 429 may have landed while this call waited for its
            // slot, and a call queued before the block must not go out inside it.
            if (this.gate !== admission.gate) throw this.cooldownRefusal();
            return fetchUntilHeaders(url, headers, scope);
          },
          { signal: scope.signal },
        );
      } finally {
        release();
      }
      if (outcome.kind === 'answered' && outcome.response.status === 429) this.closeGate();
      return outcome;
    } finally {
      admission.releaseProbe?.(outcome);
    }
  }

  /**
   * Wait until this call may send, or throw the local refusal while the
   * cool-down runs. The first call after the cool-down becomes the probe; every
   * call behind it waits for the probe to resolve and then reads the gate again —
   * unless the probe got no HTTP response, which each waiter takes as its own
   * unanswered attempt, its wait on the probe charged to its own budget. Otherwise
   * calls queued behind a silent SEC would probe one at a time, 15 s each, and the
   * last of N would wait about 45·N s (#173). A waiter whose call is cancelled
   * leaves with the caller's reason and leaves the gate as it found it (#179).
   */
  private async admit(scope: CallScope): Promise<Admission | UnansweredAttempt> {
    for (;;) {
      const gate = this.gate;
      if (gate.state === 'open') return { gate };
      if (gate.state === 'probing') {
        const waitedFrom = Date.now();
        const unanswered = await untilAborted(gate.settled, scope.signal);
        if (unanswered) return { ...unanswered, waitedMs: Date.now() - waitedFrom };
        continue;
      }
      if (gate.reopensAt > Date.now()) throw this.cooldownRefusal();

      const { promise: settled, resolve: settle } = Promise.withResolvers<
        UnansweredAttempt | undefined
      >();
      const probe: BlockGate = { state: 'probing', settled };
      this.gate = probe;
      return {
        gate: probe,
        releaseProbe: (outcome) => {
          /**
           * A probe 429 has already closed the gate for a full cool-down. Any other
           * reply means SEC is serving again, even when its body then fails to read —
           * the probe settles at headers, and only its own call retries the body
           * (#181). No reply at all (a network error, or no headers within the
           * per-attempt cap) proves nothing about the block, so the gate stays shut
           * for the next call to probe in its place. Nor does a probe whose own call
           * was cancelled, or never sent for a spent budget: it settles with nothing,
           * so no waiter counts it as one of its own attempts (#179).
           */
          if (this.gate === probe) {
            this.gate =
              outcome?.kind === 'answered' ? OPEN_GATE : { state: 'closed', reopensAt: Date.now() };
          }
          settle(outcome?.kind === 'unanswered' ? outcome : undefined);
        },
      };
    }
  }

  /**
   * Close the gate for the full cool-down on SEC's 429, refusing at once every side
   * read still waiting for its turn (#283); a call already queued in the pacer is
   * refused at its slot.
   */
  private closeGate(): void {
    this.gate = { state: 'closed', reopensAt: Date.now() + this.cooldownMs };
    this.sideReads.refuseWaiting(() => this.cooldownRefusal());
  }

  /** The error for a call made while the cool-down runs — nothing was sent. */
  private cooldownRefusal(): McpError {
    const retryAfter = this.cooldownSecondsRemaining();
    return rateLimited(
      `SEC EDGAR request not sent: SEC is rate-limiting this server's IP, and requests are held for another ${retryAfter}s so the block can clear.`,
      {
        reason: RATE_LIMITED_REASON,
        retryable: true,
        retryAfter,
        recovery: { hint: rateLimitHint(retryAfter) },
      },
    );
  }

  /** Whole seconds until the gate reopens — never below 1, since a caller told to wait 0s is refused again. */
  private cooldownSecondsRemaining(): number {
    const gate = this.gate;
    const remainingMs = gate.state === 'closed' ? gate.reopensAt - Date.now() : 0;
    return Math.max(1, Math.ceil(remainingMs / 1000));
  }
}

/**
 * An error response's diagnostic body ({@link errorBodyHead}) as the `cause` of the
 * error built from that response (#244). The call's failure log record writes every
 * cause's `data` under the call's `requestId`, and no client envelope carries a cause.
 * On the error's own `data` the body would reach the caller as given: the framework
 * keeps off the wire only a body its own capture read, and that capture has no stall
 * bound or signal (#202).
 */
function errorBodyCause(status: number, body: string): McpError {
  return new McpError(
    httpStatusToErrorCode(status) ?? JsonRpcErrorCode.InternalError,
    `SEC EDGAR's HTTP ${status} response body.`,
    { body },
  );
}

/**
 * One `fetch` under the caller's signal, aborted when no response headers arrive
 * within the lesser of {@link ATTEMPT_HEADERS_TIMEOUT_MS} and the call's failure
 * budget left (#179) — or, with no budget left, not sent at all. The timer is
 * cleared once `fetch` settles, so the body read is never bounded by it. `fetch`
 * rejects with whatever reason the signal carries, so the timeout is recognized by
 * the reason's identity; once the caller's signal has fired, the rejection is
 * rethrown as it came. A controller and `setTimeout` rather than
 * `AbortSignal.timeout()` or `AbortSignal.any()`, as the framework's
 * `fetchWithTimeout` does: those can fail on a realm mismatch under Bun.
 */
async function fetchUntilHeaders(
  url: string,
  headers: Record<string, string>,
  scope: CallScope,
): Promise<Attempt | BudgetSpent> {
  scope.signal.throwIfAborted();
  const capMs = Math.min(ATTEMPT_HEADERS_TIMEOUT_MS, scope.remainingMs);
  if (capMs <= 0) return BUDGET_SPENT;
  const controller = new AbortController();
  const deadline = new DOMException(`No response headers within ${capMs}ms.`, 'TimeoutError');
  const timer = setTimeout(() => controller.abort(deadline), capMs);
  const cancel = () => controller.abort(scope.signal.reason);
  scope.signal.addEventListener('abort', cancel, { once: true });
  const dispatchedAt = Date.now();
  try {
    const response = await globalThis.fetch(url, gzipInit({ headers, signal: controller.signal }));
    return { kind: 'answered', response, waitedMs: Date.now() - dispatchedAt };
  } catch (rejection) {
    if (scope.signal.aborted) throw rejection;
    return {
      kind: 'unanswered',
      capMs,
      rejection,
      timedOut: controller.signal.reason === deadline,
      waitedMs: Date.now() - dispatchedAt,
    };
  } finally {
    clearTimeout(timer);
    scope.signal.removeEventListener('abort', cancel);
  }
}

/**
 * The failures the call's own failure budget caused, SEC failing none of the request's
 * attempts (#179): a request the spent budget kept from being sent, and one whose only
 * attempt the budget cut short of its own 15 s wait. A filer is never marked failed for one
 * (`markFilerFailed`, #234). Tracked here rather than on `data`, which reaches the caller.
 */
const budgetEndedFailures = new WeakSet<McpError>();

/** `error`, recorded as one the call's own failure budget caused ({@link budgetEndedFailures}). */
function endedByBudget(error: McpError): McpError {
  budgetEndedFailures.add(error);
  return error;
}

/** Whether the call's own failure budget caused `error`, SEC failing none of the request's attempts (#179). */
export function isBudgetEnded(error: unknown): boolean {
  return error instanceof McpError && budgetEndedFailures.has(error);
}
