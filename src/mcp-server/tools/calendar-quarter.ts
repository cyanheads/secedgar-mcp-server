/**
 * @fileoverview Calendar quarters as the two 13F tools read them (#272): a `YYYY-QN`
 * quarter, its quarter-end date (a 13F-HR's period of report), and the end of the quarter
 * after it, which closes that report's filing window. `get_institutional_holdings` parses
 * a caller's quarter here; `find_holders`, whose schema already holds its quarter to
 * `YYYY-QN`, reads the dates.
 * @module mcp-server/tools/calendar-quarter
 */

/** Calendar quarter ends (MM-DD), Q1 through Q4. */
export const QUARTER_ENDS: readonly string[] = ['03-31', '06-30', '09-30', '12-31'];

/** `YYYY-QN` with N 1–4, the letter in either case. */
const QUARTER_PATTERN = /^(\d{4})-Q([1-4])$/i;

/** The dates bounding one calendar quarter's 13F reports. */
export interface CalendarQuarter {
  /** Quarter-end date, YYYY-MM-DD: the period of report a 13F-HR for the quarter carries. */
  end: string;
  /** End of the following quarter, YYYY-MM-DD: the close of the quarter's filing window. */
  nextEnd: string;
}

/** The quarter `quarter` names (`2025-Q4`, `2025-q4`), or undefined for any other string. */
export function parseQuarter(quarter: string): CalendarQuarter | undefined {
  const match = QUARTER_PATTERN.exec(quarter);
  if (!match) return;
  const [, year, n] = match;
  const index = Number(n) - 1;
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
