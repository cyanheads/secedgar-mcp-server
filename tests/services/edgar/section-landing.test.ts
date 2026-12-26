/**
 * @fileoverview Tests for `resolveSection` over the ways callers name a section: a financial
 * statement by its everyday name, the MD&A by its initials, and an Item by its number with a
 * Part, a title, or a paragraph around it. The tier order for headings and lines is tested
 * through the tool, in get-filing.tool.test.ts.
 * @module tests/services/edgar/section-landing
 */

import { describe, expect, it } from 'vitest';
import { detectHeadings } from '@/services/edgar/filing-headings.js';
import { resolveSection } from '@/services/edgar/section-landing.js';

/** Where `section` lands in `text`, the way `secedgar_get_filing` asks. */
const land = (text: string, section: string) =>
  resolveSection({ headings: detectHeadings(text), links: [], text }, section, false);

/** Ten rows of a statement, under the units line and date header filers print. */
const FIGURES = [
  '(In millions)',
  '\t2025\t2024',
  ...Array.from(
    { length: 10 },
    (_, i) => `Line item ${'ABCDEFGHIJ'[i]}\t$\t${1000 + i}\t$\t${900 + i}`,
  ),
].join('\n');

/** A 10-K: an index of its statements, prose naming them, then each over its figures. */
const ANNUAL = [
  'Item 7. Management’s Discussion and Analysis of Financial Condition and Results of Operations',
  'Amounts on our balance sheet changed little.',
  'Item 8. Financial Statements and Supplementary Data',
  'Consolidated Statements of Operations for the years ended December 31, 2025 and 2024',
  'Consolidated Balance Sheets as of December 31, 2025 and 2024',
  'Consolidated Balance Sheets\t\t46',
  'Condensed Statements of Operations',
  FIGURES,
  'CONSOLIDATED STATEMENTS OF OPERATIONS AND COMPREHENSIVE LOSS (Unaudited)',
  FIGURES,
  'Consolidated Statement of Financial Position\tExample Corp',
  FIGURES,
  'Example Corp and subsidiaries consolidated statements of cash flows',
  FIGURES,
  'Notes to Consolidated Financial Statements',
  FIGURES,
].join('\n');

describe('a financial statement by its everyday name', () => {
  it.each([
    [
      'income statement',
      'CONSOLIDATED STATEMENTS OF OPERATIONS AND COMPREHENSIVE LOSS (Unaudited)',
    ],
    [
      'Statement of Earnings',
      'CONSOLIDATED STATEMENTS OF OPERATIONS AND COMPREHENSIVE LOSS (Unaudited)',
    ],
    ['balance sheet', 'Consolidated Statement of Financial Position'],
    ['consolidated balance sheets', 'Consolidated Statement of Financial Position'],
    ['cash flow statement', 'Example Corp and subsidiaries consolidated statements of cash flows'],
    [
      'statement of cash flows',
      'Example Corp and subsidiaries consolidated statements of cash flows',
    ],
  ])('%s', (section, title) => {
    expect(land(ANNUAL, section)).toEqual({
      offset: ANNUAL.indexOf(title),
      source: 'statement',
      title,
    });
  });

  it('takes the statement of the company alone when no consolidated one is printed', () => {
    const text = `Overview\n\nIncome Statements\n${FIGURES}`;

    expect(land(text, 'income statement')).toMatchObject({ offset: text.indexOf('Income') });
  });

  it('reads the notes and Item 8 as themselves, not as a statement', () => {
    expect(land(ANNUAL, 'notes to consolidated financial statements')).toEqual({
      offset: ANNUAL.indexOf('Notes to Consolidated'),
      source: 'line',
    });
    expect(land(ANNUAL, 'financial statements')).toMatchObject({
      offset: ANNUAL.indexOf('Item 8.'),
      source: 'heading',
    });
  });

  it('is not found where the document only mentions the statement', () => {
    expect(land('Overview\nSee our balance sheet for details.', 'balance sheet')).toBeUndefined();
  });
});

describe('the MD&A by its initials', () => {
  it.each(['MD&A', 'md & a', 'MDA', 'Management Discussion and Analysis'])('%s', (section) => {
    expect(land(ANNUAL, section)).toEqual({ offset: 0, source: 'heading' });
  });

  it('falls back to a line printing the initials', () => {
    const text = 'Overview\n\nMD&A\n\nProse.';

    expect(land(text, 'MD&A')).toEqual({ offset: text.indexOf('MD&A'), source: 'line' });
  });
});

/** A 10-Q, whose Items number from 1 in each Part. */
const QUARTERLY = [
  'PART I — FINANCIAL INFORMATION',
  'Item 1. Financial Statements',
  'Statement prose.',
  'Item 2. Management’s Discussion and Analysis',
  'Discussion prose.',
  'PART II — OTHER INFORMATION',
  'Item 1. Legal Proceedings',
  'Legal prose.',
  'Item 1A. Risk Factors',
  'Risk prose.',
].join('\n');

describe('an Item by its number, with more around it', () => {
  it.each([
    ['Part I, Item 1', 'Item 1. Financial', 'Item 1 of Part I'],
    ['Part II, Item 1', 'Item 1. Legal', 'Item 1 of Part II'],
    ['part ii item 1a - risk factors', 'Item 1A.', 'Item 1A of Part II'],
    ['PART II — ITEM 1A', 'Item 1A.', 'Item 1A of Part II'],
    ['item1a', 'Item 1A.', 'Item 1A'],
    ['Item 1(a)', 'Item 1A.', 'Item 1A'],
    ['Item 2 MD&A', 'Item 2.', 'Item 2'],
    ['Item 2(b)', 'Item 2.', 'Item 2'],
  ])('%s', (section, heading, readAs) => {
    expect(land(QUARTERLY, section)).toMatchObject({ offset: QUARTERLY.indexOf(heading), readAs });
  });

  it.each([
    'Part I, Item 1A', // only Part II has one
    'Part II, Item 2',
    'Part III, Item 10',
    'item 3a',
    'item 1.0',
    'item 12',
  ])('finds nothing for %s', (section) => {
    expect(land(QUARTERLY, section)).toBeUndefined();
  });

  /** With no heading for the Part, an Item numbered twice could be either. */
  it('guesses no Part the document does not print', () => {
    const text = QUARTERLY.replaceAll(/^PART I+ .*$/gm, '');

    expect(land(text, 'Part II, Item 1')).toBeUndefined();
    expect(land(text, 'Part II, Item 1A')).toMatchObject({ readAs: 'Item 1A' });
  });
});
