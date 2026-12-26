/**
 * @fileoverview The calendar-quarter parse and input both 13F tools share (#272, #280): which
 *   spellings name a quarter, the quarter-end and next-quarter-end dates, the inverse from a
 *   quarter-end date, and the newest quarter past a deadline. Tool suites prove only their wiring.
 * @module tests/mcp-server/tools/calendar-quarter
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  latestClosedQuarter,
  parseQuarter,
  quarterOf,
} from '@/mcp-server/tools/calendar-quarter.js';
import { findHoldersTool } from '@/mcp-server/tools/definitions/find-holders.tool.js';
import { getInstitutionalHoldingsTool } from '@/mcp-server/tools/definitions/get-institutional-holdings.tool.js';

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

describe('quarterField', () => {
  it.each([
    ['get_institutional_holdings', getInstitutionalHoldingsTool.input],
    ['find_holders', findHoldersTool.input],
  ])('advertises one YYYY-QN pattern on %s (#280)', (_tool, input) => {
    const { properties } = z.toJSONSchema(input, { io: 'input' });
    expect(properties?.quarter).toMatchObject({
      anyOf: [
        { type: 'string', const: '' },
        { type: 'string', pattern: '^\\d{4}-[Qq][1-4]$' },
      ],
    });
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

describe('addDays', () => {
  it.each([
    ['2026-12-31', 1, '2027-01-01'],
    ['2028-02-28', 1, '2028-02-29'],
    ['2026-03-01', -1, '2026-02-28'],
    ['2026-11-01', 0, '2026-11-01'],
  ])('moves %s by %i days to %s', (date, days, moved) => {
    expect(addDays(date, days)).toBe(moved);
  });
});

describe('latestClosedQuarter', () => {
  it.each([
    // 2026-Q3 ends 09-30: day 44 is 11-13, day 45 is 11-14.
    ['2026-11-13', 45, '2026-Q2'],
    ['2026-11-14', 45, '2026-Q3'],
    // 2025-Q4 ends 12-31, so the year turns back until its deadline passes.
    ['2026-01-01', 45, '2025-Q3'],
    ['2026-02-13', 45, '2025-Q3'],
    ['2026-02-14', 45, '2025-Q4'],
    ['2026-02-19', 51, '2025-Q3'],
    ['2026-02-20', 51, '2025-Q4'],
    ['2026-12-31', 0, '2026-Q4'],
  ])('on %s, %i days after the end, answers %s', (today, days, quarter) => {
    expect(latestClosedQuarter(today, days)).toBe(quarter);
  });
});
