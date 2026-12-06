/**
 * @fileoverview The submissions-feed reads behind the #269 caveat: each filer's
 * newest XBRL annual report, read best-effort beside a tool call's own XBRL reads
 * under `taxonomy: "ifrs-full"`, so `get_snapshot`, `compare_companies`, and
 * `get_financials` can say when SEC's XBRL data holds none of that report's
 * statement facts. A tool-layer module: `concept-series` cannot import the service.
 * @module mcp-server/tools/annual-report-reads
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from '@/config/server-config.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { type AnnualReport, newestXbrlAnnualReport } from '@/services/edgar/concept-series.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { getEdgarMirror } from '@/services/edgar/mirror/index.js';
import type { CompanyFactsResponse, ConceptTaxonomy } from '@/services/edgar/types.js';

/**
 * How long the reads may run once the call's own reads have settled, beyond the
 * pacer spacing each read can still wait behind: room for answered requests, so a
 * slow or silent SEC adds at most this much to a call that is otherwise done.
 */
export const ANNUAL_REPORT_GRACE_MS = 3_000;

/** The spacing the service's pacer keeps between request starts. */
function pacerGapMs(): number {
  return Math.ceil(1000 / getServerConfig().rateLimitRps);
}

/**
 * Best-effort reads of filers' newest XBRL annual reports (#269), one submissions
 * feed per filer, only under `ifrs-full` — where SEC's XBRL data lacks IFRS annual
 * reports filed from late March 2026 — and never in strict mirror mode, which sends
 * nothing to SEC for these tools. Build it right after starting the call's own
 * reads; with the local mirror on they start once those settle instead, since a
 * point read for a filer the store holds reads the same feed into the service's
 * cache first. Each request is a side read (#283): it waits behind the call's own
 * reads and every other primary read queued in the pacer, so under contention it can
 * wait out the deadline unsent and the call answers without the caveat, logging the
 * same warning as a failed read. Each gets one attempt under a scope of its own — the
 * caller's signal beside a deadline armed when the call's own reads settle — so a
 * failure, a 404, or a stall only leaves a filer without a report, while the
 * caller's cancel still fails the call.
 */
export class AnnualReportReads {
  readonly #ctx: Context;
  /** The filers to read, empty when the call reads none. */
  readonly #ciks: readonly string[];
  readonly #deadline = new AbortController();
  readonly #scope: CallScope;
  #reads: Array<Promise<AnnualReport | undefined>> | undefined;
  /** Epoch ms the deadline fires at; 0 until the call's own reads settle. */
  #deadlineAt = 0;
  /** Set when the call's own reads failed and these were ended unwanted, which logs nothing. */
  #abandoned = false;

  constructor(ciks: readonly string[], taxonomy: ConceptTaxonomy, ctx: Context) {
    this.#ctx = ctx;
    const mirror = getEdgarMirror();
    const read = taxonomy === 'ifrs-full' && !(mirror && !getServerConfig().mirrorFallbackLive);
    this.#ciks = read ? ciks : [];
    this.#scope = new CallScope(AbortSignal.any([ctx.signal, this.#deadline.signal]), {
      singleAttempt: true,
      sideRead: true,
    });
    if (!mirror) this.#start();
  }

  /**
   * Awaits `own`, the call's own reads, then gives these reads until the deadline:
   * {@link ANNUAL_REPORT_GRACE_MS} plus the pacer spacing of each one, which may
   * still be queued behind them. Returns `own`'s value beside the report of each
   * filer whose read answered in time. When `own` rejects, these reads end at once
   * and its reason is thrown once they have settled, so nothing is left running.
   */
  async settle<T>(own: Promise<T>): Promise<[T, ReadonlyMap<string, AnnualReport>]> {
    const [ownRead] = await Promise.allSettled([own]);
    if (ownRead.status === 'rejected') {
      this.#abandoned = true;
      this.#deadline.abort(new DOMException('The call’s own reads failed', 'AbortError'));
      await Promise.allSettled(this.#reads ?? []);
      throw ownRead.reason;
    }
    const reports = new Map<string, AnnualReport>();
    if (this.#ciks.length === 0) return [ownRead.value, reports];
    const reads = this.#start();
    this.#deadlineAt = Date.now() + ANNUAL_REPORT_GRACE_MS + reads.length * pacerGapMs();
    const settled = (await this.#beforeDeadline(() => Promise.allSettled(reads))) ?? [];
    this.#ctx.signal.throwIfAborted();
    for (const [index, read] of settled.entries()) {
      const cik = this.#ciks[index];
      if (cik && read.status === 'fulfilled' && read.value) reports.set(cik, read.value);
    }
    return [ownRead.value, reports];
  }

  /**
   * One filer's companyfacts, read under the same scope and deadline after
   * {@link settle} — `get_financials`, whose own reads are companyconcept reads;
   * `undefined` when the read fails, finds nothing, or the deadline has passed.
   * The deadline takes one more pacer gap, since this read queues behind the
   * feed read as each feed read queues behind the one before it.
   */
  async companyFacts(cik: string): Promise<CompanyFactsResponse | undefined> {
    if (this.#deadlineAt > Date.now()) this.#deadlineAt += pacerGapMs();
    const read = await this.#beforeDeadline(() =>
      this.#absorb(getEdgarApiService().tryGetCompanyFacts(cik, this.#scope), cik, 'companyfacts'),
    );
    return read ?? undefined;
  }

  /** Starts each filer's feed read once, returning the reads. */
  #start(): Array<Promise<AnnualReport | undefined>> {
    this.#reads ??= this.#ciks.map((cik) =>
      this.#absorb(
        getEdgarApiService()
          .getSubmissions(cik, this.#scope)
          .then((submissions) => newestXbrlAnnualReport(submissions.filings.recent)),
        cik,
        'submissions',
      ),
    );
    return this.#reads;
  }

  /** Runs `work` with the deadline armed for what is left of it; nothing starts once it has passed. */
  async #beforeDeadline<T>(work: () => Promise<T>): Promise<T | undefined> {
    const leftMs = this.#deadlineAt - Date.now();
    if (leftMs <= 0) return;
    const timer = setTimeout(() => {
      this.#deadline.abort(new DOMException('Annual-report read deadline passed', 'TimeoutError'));
    }, leftMs);
    try {
      return await work();
    } finally {
      clearTimeout(timer);
    }
  }

  /** `read`'s value, or `undefined` on any failure but the caller's cancel, which rethrows. */
  async #absorb<T>(read: Promise<T>, cik: string, endpoint: string): Promise<T | undefined> {
    try {
      return await read;
    } catch (error) {
      if (this.#ctx.signal.aborted) throw error;
      if (!this.#abandoned) {
        this.#ctx.log.warning('annual-report read failed', {
          cik,
          endpoint,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
  }
}
