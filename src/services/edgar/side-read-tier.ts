/**
 * @fileoverview Holds best-effort side reads back while primary reads are queued in the SEC
 * request pacer (#283).
 * @module services/edgar/side-read-tier
 */

import { timeout } from '@cyanheads/mcp-ts-core/errors';
import { seconds } from './sec-attempt.js';

/**
 * How many pacer start gaps a side read may wait for its turn before it leaves unsent
 * (#283). Every waiter settles by it whatever its own signal, so sustained primary load
 * cannot pile side reads up, and it scales with `EDGAR_RATE_LIMIT_RPS`.
 */
export const SIDE_READ_MAX_WAIT_GAPS = 100;

/** A side read waiting for its turn. */
interface SideReadWaiter {
  readonly onAbort: () => void;
  readonly reject: (reason: unknown) => void;
  readonly resolve: (release: () => void) => void;
  readonly signal: AbortSignal;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * The tier in front of the FIFO pacer that lets best-effort side reads yield to primary
 * reads (#283). A side read is handed to the pacer only while no primary read is queued
 * there, and one at a time, so a primary read arriving behind waiting side reads starts
 * ahead of all of them, behind at most the one already handed over. A side read that leaves
 * while it waits — its signal fires, a 429 closes the block gate, the service is disposed,
 * or {@link SIDE_READ_MAX_WAIT_GAPS} gaps pass — sends nothing and costs no slot.
 */
export class SideReadTier {
  /** Primary reads handed to the pacer and not yet dispatched or withdrawn. */
  #primariesQueued = 0;
  /** Set while a side read holds the turn: handed to the pacer, not yet dispatched or withdrawn. */
  #turnTaken = false;
  readonly #waiting: SideReadWaiter[] = [];
  readonly #maxWaitMs: number;

  constructor(maxWaitMs: number) {
    this.#maxWaitMs = maxWaitMs;
  }

  /** Counts a primary read as queued in the pacer until the returned release, idempotent, runs. */
  queuePrimary(): () => void {
    this.#primariesQueued++;
    return this.#release(() => {
      this.#primariesQueued--;
    });
  }

  /**
   * The turn's release when the turn is free and no primary read is queued, else
   * `undefined`. Synchronous, as a primary read joins the pacer, so a side read asking
   * while the pacer holds no primary read is never overtaken by one asking just after it.
   */
  tryTurn(): (() => void) | undefined {
    return this.#open() ? this.#take() : undefined;
  }

  /**
   * Waits, in arrival order, for the turn. Rejects with `signal`'s reason when it fires,
   * and with a `Timeout` once {@link SIDE_READ_MAX_WAIT_GAPS} gaps pass, never having sent.
   */
  waitTurn(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers<() => void>();
    const onAbort = () => this.#drop(waiter, signal.reason);
    const timer = setTimeout(
      () =>
        this.#drop(
          waiter,
          timeout(
            `SEC EDGAR request not sent: this best-effort read waited ${seconds(this.#maxWaitMs)} s for a pacer slot while other requests held it.`,
          ),
        ),
      this.#maxWaitMs,
    );
    timer.unref?.();
    const waiter: SideReadWaiter = { resolve, reject, signal, onAbort, timer };
    signal.addEventListener('abort', onAbort, { once: true });
    this.#waiting.push(waiter);
    return promise;
  }

  /** Rejects every waiting side read with `error()` — none of them sent. */
  refuseWaiting(error: () => unknown): void {
    for (const waiter of this.#waiting.splice(0)) {
      this.#detach(waiter);
      waiter.reject(error());
    }
  }

  #open(): boolean {
    return !this.#turnTaken && this.#primariesQueued === 0;
  }

  #take(): () => void {
    this.#turnTaken = true;
    return this.#release(() => {
      this.#turnTaken = false;
    });
  }

  /** A once-only release: `undo`, then the turn to the next waiter if that opened it. */
  #release(undo: () => void): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      undo();
      this.#pass();
    };
  }

  /** Hands the turn to the longest waiter once it is open. */
  #pass(): void {
    if (!this.#open()) return;
    const next = this.#waiting.shift();
    if (!next) return;
    this.#detach(next);
    next.resolve(this.#take());
  }

  #drop(waiter: SideReadWaiter, reason: unknown): void {
    const index = this.#waiting.indexOf(waiter);
    if (index === -1) return;
    this.#waiting.splice(index, 1);
    this.#detach(waiter);
    waiter.reject(reason);
  }

  #detach(waiter: SideReadWaiter): void {
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener('abort', waiter.onAbort);
  }
}
