/**
 * @fileoverview Asserts that a synchronous call runs in time linear in its input's length,
 *   measured in the thread's own CPU time, never wall clock, which counts every moment a
 *   loaded machine deschedules the worker. Run it from a test whose timeout is `0`: vitest
 *   cannot interrupt a synchronous body, so a wall-clock timeout guards no hang and only fails
 *   linear work under load, while the per-size CPU bound here stops a super-linear cost.
 * @module tests/support/linear-time
 */

import { expect } from 'vitest';

const SMALLEST = 5_000;
const LARGEST = 320_000;

/** Characters each measurement covers, so a small input's per-call cost reads above the clock's grain. */
const CHARS_PER_MEASUREMENT = 40_000;

/**
 * Least thread CPU microseconds per call of `run(input)`, over three batches: a
 * garbage-collection pause only ever adds time, so the least is the cost of the work.
 */
function leastMicrosPerCall(run: (input: string) => unknown, input: string): number {
  const reps = Math.max(1, Math.ceil(CHARS_PER_MEASUREMENT / input.length));
  let least = Number.POSITIVE_INFINITY;
  for (let batch = 0; batch < 3; batch++) {
    const start = process.threadCpuUsage();
    for (let i = 0; i < reps; i++) run(input);
    const spent = process.threadCpuUsage(start);
    least = Math.min(least, (spent.user + spent.system) / reps);
  }
  return least;
}

/**
 * Doubles the input from 5,000 to 320,000 characters of `build(n)`, checking `budgetNsPerChar`
 * of thread CPU at each size before building the next, so a quadratic cost fails in seconds
 * instead of hanging on the large sizes. The 5,000-character baseline is timed again beside
 * every larger size, three pairs each, and the least growth across the pairs must stay under
 * four times the span (256 at 64×, where a quadratic cost reaches 4,096): a baseline timed once
 * can land on a faster core than a later size, which reads as growth on linear code.
 */
export function expectLinearTime(
  run: (input: string) => unknown,
  build: (chars: number) => string,
  budgetNsPerChar: number,
): void {
  const baseline = build(SMALLEST);
  run(baseline); // warm the JIT
  for (let chars = SMALLEST * 2; chars <= LARGEST; chars *= 2) {
    const input = build(chars);
    let leastGrowth = Number.POSITIVE_INFINITY;
    let leastMicros = Number.POSITIVE_INFINITY;
    for (let pair = 0; pair < 3; pair++) {
      const base = Math.max(leastMicrosPerCall(run, baseline), 0.001);
      const micros = leastMicrosPerCall(run, input);
      leastMicros = Math.min(leastMicros, micros);
      leastGrowth = Math.min(leastGrowth, micros / base);
    }
    expect(leastMicros, `${chars} characters`).toBeLessThan((chars * budgetNsPerChar) / 1000);
    expect(leastGrowth, `${chars} characters`).toBeLessThan((4 * chars) / SMALLEST);
  }
}
