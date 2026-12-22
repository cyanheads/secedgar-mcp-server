/**
 * @fileoverview A caller's `forms` filter reads as the form types it names: trimmed,
 * uppercased, blanks dropped, and no filter at all when nothing is left (#194); a spelling
 * EDGAR does not use reads as the one common form it matches, and never as another when EDGAR
 * does use it (#335). The notices are driven through both tools in `form-notices.test.ts`.
 * @module tests/mcp-server/tools/form-filter
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COMMON_FORMS, nearForms, normalizeFormFilter } from '@/mcp-server/tools/form-filter.js';
import { expectLinearTime } from '../../support/linear-time.js';

/**
 * Every form name in EDGAR's quarterly indexes for 1997 Q1, 2005 Q1, 2024 Q4, and 2026 Q4, and
 * in Apple's submissions history from 1994 on.
 */
const EDGAR_FORMS = readFileSync(
  new URL('../../fixtures/edgar-form-names.txt', import.meta.url),
  'utf8',
)
  .trim()
  .split('\n');

describe('normalizeFormFilter', () => {
  it.each([
    ['absent', undefined],
    ['an empty list', []],
    ['one empty element', ['']],
    ['one whitespace-only element', ['   ']],
    ['tabs and line breaks', ['\t', '\r\n', ' \n ']],
    ['several blanks', ['', '  ', '']],
  ])('reads %s as no filter', (_, forms) => {
    expect(normalizeFormFilter(forms)).toBeUndefined();
  });

  it.each([
    [['10-K'], ['10-K']],
    [[' 10-K '], ['10-K']],
    [['\t10-q\n'], ['10-Q']],
    [['10-k'], ['10-K']],
    [['10-k/a'], ['10-K/A']],
    [['', '10-K'], ['10-K']],
    [
      ['8-K', '  ', ' def 14a'],
      ['8-K', 'DEF 14A'],
    ],
    [
      ['sc 13d', 'SCHEDULE 13G'],
      ['SC 13D', 'SCHEDULE 13G'],
    ],
    [
      ['10-K', '10-k'],
      ['10-K', '10-K'],
    ],
  ])('reads %j as %j', (forms, expected) => {
    expect(normalizeFormFilter(forms)).toEqual(expected);
  });

  it('keeps every non-blank element, in order', () => {
    const forms = ['s-1', ' ', 'N-PORT', '4', '', '13F-HR'];
    expect(normalizeFormFilter(forms)).toEqual(['S-1', 'N-PORT', '4', '13F-HR']);
  });

  it('leaves the caller’s list untouched', () => {
    const forms = [' 10-k ', ''];
    normalizeFormFilter(forms);
    expect(forms).toEqual([' 10-k ', '']);
  });

  it.each([
    // A leading "Form", however it joins the name.
    ['Form 4', '4'],
    ['FORM 4/A', '4/A'],
    ['form4', '4'],
    ['Form-4', '4'],
    ['Form 10-K', '10-K'],
    ['Form S-1', 'S-1'],
    ['FormS-1', 'S-1'],
    ['Forms 3', '3'],
    ['Form DEF 14A', 'DEF 14A'],
    ['Form 1-K', '1-K'],
    // One common form once hyphens and spaces are ignored.
    ['10K', '10-K'],
    ['10 k', '10-K'],
    ['10K/A', '10-K/A'],
    ['10-K /A', '10-K/A'],
    ['10‑K', '10-K'],
    ['10–Q', '10-Q'],
    ['DEF14A', 'DEF 14A'],
    ['DEFA 14A', 'DEFA14A'],
    ['13FHR', '13F-HR'],
    ['SC13D', 'SC 13D'],
    ['Schedule13G/A', 'SCHEDULE 13G/A'],
    // SEC's own names, which EDGAR indexes without the hyphen.
    ['10-KSB', '10KSB'],
    ['10-KSB/A', '10KSB/A'],
    ['Form 10-KSB40', '10KSB40'],
    ['10-QSB', '10QSB'],
  ])('reads %s as %s', (typed, form) => {
    expect(normalizeFormFilter([typed])).toEqual([form]);
  });

  it.each([
    // No common form, or several.
    ['13F'],
    ['13D'],
    ['N-PORT'],
    ['S1MEF'],
    ['*S-1*'],
    // Nothing after the word, or no separate word.
    ['FORM'],
    ['FORMS'],
    ['FORM -'],
    ['FORMAT'],
    ['/A'],
  ])('leaves %s as typed', (typed) => {
    expect(normalizeFormFilter([typed])).toEqual([typed]);
  });

  it('leaves every form name EDGAR has used as typed', () => {
    expect(EDGAR_FORMS).toHaveLength(531);
    expect(normalizeFormFilter(EDGAR_FORMS)).toEqual(EDGAR_FORMS);
    // The names called out as easy to mistake for a respelling.
    for (const form of ['10-K405', '10KSB40', 'S-1MEF', 'N-30D', '8-A12B', 'NT N-CEN', 'NT-NCEN']) {
      expect(EDGAR_FORMS).toContain(form);
    }
  });

  it('splits an element on commas, which no form name holds', () => {
    expect(EDGAR_FORMS.filter((form) => form.includes(','))).toEqual([]);
    expect(normalizeFormFilter(['10-K,10-Q', ' 3, 4 ,,Form 5', ','])).toEqual([
      '10-K',
      '10-Q',
      '3',
      '4',
      '5',
    ]);
    expect(normalizeFormFilter([',', ' , '])).toBeUndefined();
  });
});

describe('COMMON_FORMS', () => {
  it('holds only names EDGAR has used, no two alike once hyphens and spaces are ignored', () => {
    expect(COMMON_FORMS.filter((form) => !EDGAR_FORMS.includes(form))).toEqual([]);
    expect(new Set(COMMON_FORMS.map((form) => form.replace(/[ -]/g, ''))).size).toBe(
      COMMON_FORMS.length,
    );
  });
});

describe('nearForms', () => {
  it.each([
    ['13F', ['13F-HR', '13F-NT']],
    ['13F/A', ['13F-HR/A', '13F-NT/A']],
    ['13D', ['SCHEDULE 13D', 'SC 13D']],
    ['N-PORT', ['NPORT-P']],
    ['10-SB', ['10SB12B', '10SB12G']],
    // A common form is nobody's near miss, its amendment included.
    ['10-K', []],
    ['10-K/A', []],
    ['S-1MEF', []],
    ['*S-1*', []],
    ['-', []],
    ['/A', []],
  ])('lists the common forms that start or end with %s', (form, near) => {
    expect(nearForms(form)).toEqual(near);
  });
});

describe('reads a filter in time linear in its length', () => {
  const read = (typed: string) => normalizeFormFilter([typed])?.map(nearForms);

  it.each([
    ['a long digit run', (n: number) => '7'.repeat(n)],
    ['hyphens and spaces after the word', (n: number) => `FORM ${'- '.repeat(n / 2)}4`],
    ['hyphens and spaces throughout', (n: number) => '1 -'.repeat(n / 3)],
    ['commas', (n: number) => '4, '.repeat(n / 3)],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => `4${'  \r\n'.repeat(n / 4)}4`],
  ])(
    '%s (5k → 320k)',
    (_label, build) => {
      expectLinearTime(read, build, 3_000);
    },
    0,
  );
});
