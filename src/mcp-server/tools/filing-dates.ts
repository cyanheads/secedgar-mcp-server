/**
 * @fileoverview The date rules a date input is held to (#272). The pattern alone
 * admits a date no calendar has (`2026-13-01`, `2026-02-30`), and no field sees the other
 * bound, so an impossible date or a `filed_after` later than `filed_before` used to reach the
 * handler and come back as an empty success or an upstream error. The checks here are an
 * object `.superRefine()` alone for a window's pair (`filed_after` / `filed_before`, and
 * `traded_after` / `traded_before`) and a field
 * `.refine()` for `report_date` (`calendarDateString`). Neither emits anything to JSON
 * Schema, so every advertised `inputSchema` stays as it was; a failure is the argument
 * parser's `invalid_arguments`, naming the field (an alias the caller sent included),
 * before any request.
 * @module mcp-server/tools/filing-dates
 */

import { z } from '@cyanheads/mcp-ts-core';

/** The `YYYY-MM-DD` shape every date input advertises. */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Days in each month of a common year, January first. */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/**
 * Whether `value` is `YYYY-MM-DD` naming a day of the proleptic Gregorian calendar: month
 * 01–12, day within the month, February 29 in a leap year. Any four-digit year passes,
 * `0001-01-01` and `9999-12-31` included, since an open bound like those answers today.
 * The arithmetic is its own: `Date.UTC` reads years 0–99 as 1900–1999.
 */
export function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const monthDays = MONTH_DAYS[month - 1];
  if (monthDays === undefined || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= (month === 2 && leap ? 29 : monthDays);
}

/**
 * Whether `value` has the `YYYY-MM-DD` shape and names no day. A value off the shape is
 * the pattern's to report, so it never draws a second issue here.
 */
const isImpossibleDate = (value: string): boolean =>
  DATE_PATTERN.test(value) && !isCalendarDate(value);

const notACalendarDate = (value: unknown) => `${String(value)} is not a calendar date`;

/**
 * A required `YYYY-MM-DD` string that must name a real day. `patternMessage` is the
 * message for a value off the shape; the JSON Schema is the bare pattern string's.
 */
export function calendarDateString(patternMessage: string) {
  return z
    .string()
    .regex(DATE_PATTERN, patternMessage)
    .refine((value) => !isImpossibleDate(value), {
      error: (issue) => notACalendarDate(issue.input),
    });
}

/**
 * One bound of a date window, `filed_after` or `traded_before`: optional, `""` read as absent
 * by every handler. Its calendar and window checks are {@link dateWindowCheck}, on the object,
 * since a tool can ignore its dates (`company_search` with `include_filings: false`).
 */
export function filingDateField(description: string) {
  return z
    .union([
      z.literal(''),
      z.string().regex(DATE_PATTERN, 'Expected YYYY-MM-DD').describe('YYYY-MM-DD'),
    ])
    .optional()
    .describe(description);
}

/** The inclusive date bounds a tool's input carries, as the caller sent them. */
type DateBounds<Key extends string> = { [Bound in Key]?: string | undefined };

/** "between A and B" / "on or after A" / "on or before B" for notices; at least one bound is set. */
export function describeWindow(
  filedAfter: string | undefined,
  filedBefore: string | undefined,
): string {
  if (filedAfter && filedBefore) return `between ${filedAfter} and ${filedBefore}`;
  return filedAfter ? `on or after ${filedAfter}` : `on or before ${filedBefore}`;
}

/**
 * Object check for the pair of date inputs named: each bound the caller sent names a real
 * day, and `afterKey`'s is not later than `beforeKey`'s. The window is judged only when both
 * bounds are present and real, so an impossible bound is reported once and never
 * compared as a string, and a bound a tool fills itself (`search_filings`' lone-bound
 * window, #185) is never seen here. Equal bounds are a one-day window.
 */
export function dateWindowCheck<Key extends string>(afterKey: Key, beforeKey: Key) {
  type Bounds = DateBounds<Key>;
  return (bounds: Bounds, ctx: z.core.$RefinementCtx<Bounds>): void => {
    const [after, before] = [bounds[afterKey], bounds[beforeKey]];
    for (const [key, value] of [
      [afterKey, after],
      [beforeKey, before],
    ] as const) {
      if (value && isImpossibleDate(value)) {
        ctx.addIssue({ code: 'custom', path: [key], message: notACalendarDate(value) });
      }
    }
    if (after && before && isCalendarDate(after) && isCalendarDate(before) && after > before) {
      ctx.addIssue({
        code: 'custom',
        path: [afterKey],
        message: `${after} is after ${beforeKey} ${before}; swap the bounds`,
      });
    }
  };
}

/** The {@link dateWindowCheck} of `filed_after` and `filed_before`. */
export const checkFilingDates = dateWindowCheck('filed_after', 'filed_before');
