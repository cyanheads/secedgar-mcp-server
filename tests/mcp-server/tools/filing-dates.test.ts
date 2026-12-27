/**
 * @fileoverview The date rules every filing-date input shares (#272): the Gregorian
 *   calendar test with no year bound, the inverted-window check, which judges only bounds
 *   the caller sent and only once both are real dates, and the field builders, whose
 *   advertised JSON Schema the checks leave untouched. Tool suites prove only their wiring.
 * @module tests/mcp-server/tools/filing-dates
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  calendarDateString,
  checkFilingDates,
  dateWindowCheck,
  filingDateField,
  isCalendarDate,
} from '@/mcp-server/tools/filing-dates.js';

describe('isCalendarDate', () => {
  it.each([
    '2024-02-29',
    '2000-02-29',
    '0001-01-01',
    '0000-02-29',
    '9999-12-31',
    '2026-04-30',
    '2026-12-31',
  ])('accepts %s', (value) => {
    expect(isCalendarDate(value)).toBe(true);
  });

  it.each([
    '2026-13-01',
    '2026-00-15',
    '2026-02-30',
    '2026-02-29',
    '1900-02-29',
    '2026-04-31',
    '2026-01-00',
    '2026-99-99',
    '2026-1-1',
    '20260101',
    '2026-01-01T00:00:00Z',
    '',
  ])('rejects %j', (value) => {
    expect(isCalendarDate(value)).toBe(false);
  });
});

describe('checkFilingDates', () => {
  const schema = z
    .object({
      filed_after: filingDateField('Lower bound.'),
      filed_before: filingDateField('Upper bound.'),
    })
    .superRefine(checkFilingDates);

  /** Each issue as `path: message`, the form the argument parser reports. */
  const issues = (value: Record<string, string>) =>
    schema.safeParse(value).error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`) ?? [];

  it.each([
    [{ filed_after: '2026-02-30' }, ['filed_after: 2026-02-30 is not a calendar date']],
    [{ filed_before: '2026-13-01' }, ['filed_before: 2026-13-01 is not a calendar date']],
    [
      { filed_after: '2026-11-01', filed_before: '2026-10-01' },
      ['filed_after: 2026-11-01 is after filed_before 2026-10-01; swap the bounds'],
    ],
    // Both impossible: the window is not judged, so no third, misleading issue.
    [
      { filed_after: '2026-13-01', filed_before: '2026-02-30' },
      [
        'filed_after: 2026-13-01 is not a calendar date',
        'filed_before: 2026-02-30 is not a calendar date',
      ],
    ],
    // As strings these compare inverted; the impossible bound alone is reported.
    [
      { filed_after: '2026-13-01', filed_before: '2026-01-01' },
      ['filed_after: 2026-13-01 is not a calendar date'],
    ],
  ])('reports %o as %j', (value, expected) => {
    expect(issues(value)).toEqual(expected);
  });

  it('names the fields of the pair it checks', () => {
    const traded = z
      .object({
        traded_after: filingDateField('Lower bound.'),
        traded_before: filingDateField('Upper bound.'),
      })
      .superRefine(dateWindowCheck('traded_after', 'traded_before'));
    const reported = (value: Record<string, string>) =>
      traded.safeParse(value).error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`);

    expect(reported({ traded_after: '2026-11-01', traded_before: '2026-10-01' })).toEqual([
      'traded_after: 2026-11-01 is after traded_before 2026-10-01; swap the bounds',
    ]);
    expect(reported({ traded_after: '', traded_before: '2026-02-30' })).toEqual([
      'traded_before: 2026-02-30 is not a calendar date',
    ]);
  });

  it('leaves a malformed bound to its pattern and judges no window with it', () => {
    const reported = issues({ filed_after: '2026-1-1', filed_before: '2026-01-01' });

    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatch(/^filed_after: /);
    expect(reported[0]).not.toContain('calendar date');
    expect(reported[0]).not.toContain('is after');
  });

  it.each([
    {},
    { filed_after: '', filed_before: '' },
    { filed_after: '2026-10-01', filed_before: '2026-10-01' },
    { filed_after: '2030-01-01' },
    { filed_before: '1992-06-30' },
    { filed_after: '0001-01-01', filed_before: '9999-12-31' },
    { filed_after: '2024-02-29', filed_before: '2024-03-01' },
    { filed_after: '', filed_before: '2000-02-29' },
  ])('accepts %o', (value) => {
    expect(issues(value)).toEqual([]);
  });
});

describe('field builders', () => {
  const advertised = (schema: z.ZodType) => z.toJSONSchema(schema, { io: 'input' });

  it('advertises filingDateField as the plain YYYY-MM-DD union', () => {
    const plain = z
      .union([
        z.literal(''),
        z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
          .describe('YYYY-MM-DD'),
      ])
      .optional()
      .describe('Lower bound.');

    expect(JSON.stringify(advertised(filingDateField('Lower bound.')))).toBe(
      JSON.stringify(advertised(plain)),
    );
  });

  it('advertises calendarDateString as the bare pattern string', () => {
    const plain = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Report date must be YYYY-MM-DD');

    expect(JSON.stringify(advertised(calendarDateString('Report date must be YYYY-MM-DD')))).toBe(
      JSON.stringify(advertised(plain)),
    );
  });

  it.each([
    ['2025-02-30', ['2025-02-30 is not a calendar date']],
    ['2025-2-3', ['Report date must be YYYY-MM-DD']],
    ['2025-12-31', []],
  ])('calendarDateString reports %j as %j', (value, expected) => {
    const result = calendarDateString('Report date must be YYYY-MM-DD').safeParse(value);

    expect(result.error?.issues.map((i) => i.message) ?? []).toEqual(expected);
  });
});
