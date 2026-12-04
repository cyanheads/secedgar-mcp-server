/**
 * @fileoverview The calendar-quarter parse both 13F tools share (#272): which spellings
 *   name a quarter, the quarter-end and next-quarter-end dates, and the inverse from a
 *   quarter-end date. Tool suites prove only their wiring.
 * @module tests/mcp-server/tools/calendar-quarter
 */

import { describe, expect, it } from 'vitest';
import { parseQuarter, quarterOf } from '@/mcp-server/tools/calendar-quarter.js';

describe('parseQuarter', () => {
  it.each([
    ['2026-Q1', '2026-03-31', '2026-06-30'],
    ['2026-Q2', '2026-06-30', '2026-09-30'],
    ['2026-q3', '2026-09-30', '2026-12-31'],
    ['2025-Q4', '2025-12-31', '2026-03-31'],
    ['0001-Q4', '0001-12-31', '0002-03-31'],
  ])('reads %s as ending %s, its filing window closing %s', (quarter, end, nextEnd) => {
    expect(parseQuarter(quarter)).toEqual({ end, nextEnd });
  });

  it.each([
    '',
    '2026Q2',
    'Q2 2026',
    '2026-Q5',
    '2026-Q0',
    '2026-Q02',
    ' 2026-Q2',
    '2026-Q2 ',
    '26-Q2',
  ])('reads %j as no quarter', (quarter) => {
    expect(parseQuarter(quarter)).toBeUndefined();
  });
});

describe('quarterOf', () => {
  it.each([
    ['2026-03-31', '2026-Q1'],
    ['2026-06-30', '2026-Q2'],
    ['2026-09-30', '2026-Q3'],
    ['2025-12-31', '2025-Q4'],
  ])('reads %s as %s', (periodEnd, quarter) => {
    expect(quarterOf(periodEnd)).toBe(quarter);
    expect(parseQuarter(quarter)?.end).toBe(periodEnd);
  });

  it.each(['2025-12-30', '2025-06-31', 'abcd-03-31', '', '2025-03-31T00:00:00Z'])(
    'reads %j as no quarter end',
    (periodEnd) => {
      expect(quarterOf(periodEnd)).toBeUndefined();
    },
  );
});
