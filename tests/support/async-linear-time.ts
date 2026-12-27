/**
 * @fileoverview `expectLinearTime` for a call that yields to the event loop while it works.
 * @module tests/support/async-linear-time
 */

import { expect } from 'vitest';

const SMALLEST = 5_000;
const LARGEST = 320_000;

/** Thread CPU microseconds of one call: the least of three, since a pause only ever adds time. */
async function leastMicros(run: (input: string) => Promise<unknown>, input: string) {
  let least = Number.POSITIVE_INFINITY;
  for (let call = 0; call < 3; call++) {
    const start = process.threadCpuUsage();
    await run(input);
    const spent = process.threadCpuUsage(start);
    least = Math.min(least, spent.user + spent.system);
  }
  return Math.max(least, 1);
}

/**
 * Doubles the input from 5,000 to 320,000 characters, checking `budgetNsPerChar` of thread CPU,
 * plus a fixed millisecond for the turns of the event loop, at each size before building the
 * next. The baseline is timed again beside every size, and the least growth across three pairs
 * must stay under four times the span (256 at 64×, where a quadratic cost reaches 4,096). Call it
 * from a test whose timeout is `0`.
 */
export async function expectLinearTimeAsync(
  run: (input: string) => Promise<unknown>,
  build: (chars: number) => string,
  budgetNsPerChar: number,
): Promise<void> {
  const baseline = build(SMALLEST);
  await run(baseline);
  for (let chars = SMALLEST * 2; chars <= LARGEST; chars *= 2) {
    const input = build(chars);
    let growth = Number.POSITIVE_INFINITY;
    let micros = Number.POSITIVE_INFINITY;
    for (let pair = 0; pair < 3; pair++) {
      const base = await leastMicros(run, baseline);
      const spent = await leastMicros(run, input);
      micros = Math.min(micros, spent);
      growth = Math.min(growth, spent / base);
    }
    expect(micros, `${chars} characters`).toBeLessThan(1_000 + (chars * budgetNsPerChar) / 1000);
    expect(growth, `${chars} characters`).toBeLessThan((4 * chars) / SMALLEST);
  }
}
