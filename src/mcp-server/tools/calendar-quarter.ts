/**
 * @fileoverview Calendar quarters as the two 13F tools read them (#272): the `quarter` input
 * (#280), its quarter-end date (a 13F-HR's period of report), and the end of the quarter
 * after it, which closes that report's filing window. Both tools ask which quarter's reports
 * are due by now (#330).
 * @module mcp-server/tools/calendar-quarter
 */

import { z } from '@cyanheads/mcp-ts-core';

/** Calendar quarter ends (MM-DD), Q1 through Q4. */
const QUARTER_ENDS: readonly string[] = ['03-31', '06-30', '09-30', '12-31'];

/** `YYYY-QN` with N 1–4, the letter in either case. */
const QUARTER_PATTERN = /^\d{4}-[Qq][1-4]$/;

/**
 * The 13F tools' `quarter` input: optional, `""` read as omitted. The schema advertises the
 * pattern without enforcing it, so a tool can report a malformed quarter under its own error
 * reason. Zod's own pattern check would fail the call as `invalid_arguments` first. Each tool
 * checks the value with {@link parseQuarter}.
 */
export function quarterField(description: string) {
  return z
    .union([
      z.literal(''),
      z.string().describe('YYYY-QN').meta({ pattern: QUARTER_PATTERN.source }),
    ])
    .optional()
    .describe(description);
}

/** The dates bounding one calendar quarter's 13F reports. */
export interface CalendarQuarter {
  /** Quarter-end date, YYYY-MM-DD: the period of report a 13F-HR for the quarter carries. */
  end: string;
  /** End of the following quarter, YYYY-MM-DD: the close of the quarter's filing window. */
  nextEnd: string;
}

/** The quarter `quarter` names (`2025-Q4`, `2025-q4`), or undefined for any other string. */
export function parseQuarter(quarter: string): CalendarQuarter | undefined {
  if (!QUARTER_PATTERN.test(quarter)) return;
  const year = quarter.slice(0, 4);
  const index = Number(quarter.slice(-1)) - 1;
  return {
    end: `${year}-${QUARTER_ENDS[index]}`,
    nextEnd:
      index === 3
        ? `${String(Number(year) + 1).padStart(4, '0')}-${QUARTER_ENDS[0]}`
        : `${year}-${QUARTER_ENDS[index + 1]}`,
  };
}

/** The `YYYY-QN` quarter a quarter-end date closes, `parseQuarter`'s inverse; undefined for any other date. */
export function quarterOf(periodEnd: string): string | undefined {
  const index = QUARTER_ENDS.indexOf(periodEnd.slice(5));
  return /^\d{4}-\d{2}-\d{2}$/.test(periodEnd) && index >= 0
    ? `${periodEnd.slice(0, 4)}-Q${index + 1}`
    : undefined;
}

/** `date` (YYYY-MM-DD) moved by whole days, in UTC. */
export function addDays(date: string, days: number): string {
  const moved = new Date(`${date}T00:00:00Z`);
  moved.setUTCDate(moved.getUTCDate() + days);
  return moved.toISOString().slice(0, 10);
}

/**
 * The newest quarter that ended at least `days` days before `today` (YYYY-MM-DD), as
 * `YYYY-QN`: with a 13F filing deadline for `days`, the newest quarter whose reports are due.
 */
export function latestClosedQuarter(today: string, days: number): string {
  const cutoff = addDays(today, -days);
  const year = Number(cutoff.slice(0, 4));
  // Suffixes ascend, so the last one at or before the cutoff is the newest closed quarter.
  const quarter = QUARTER_ENDS.findLastIndex((suffix) => `${year}-${suffix}` <= cutoff) + 1;
  return quarter > 0 ? `${year}-Q${quarter}` : `${year - 1}-Q4`;
}
