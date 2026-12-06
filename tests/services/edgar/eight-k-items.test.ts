/**
 * @fileoverview Tests for the 8-K item-code decode tables — regime selection by
 * code shape, table coverage, the submissions `items` field parser, the 8-K form
 * test, and the shared dataframe columns.
 * @module tests/services/edgar/eight-k-items
 */

import { describe, expect, it } from 'vitest';
import {
  CURRENT_EIGHT_K_ITEMS,
  decodeEightKItem,
  EIGHT_K_ITEM_CODES,
  eightKItemColumns,
  isMaterialEventForm,
  LEGACY_EIGHT_K_ITEMS,
  parseEightKItems,
} from '@/services/edgar/eight-k-items.js';

describe('decodeEightKItem', () => {
  it('decodes a dotted code against the current regime', () => {
    expect(decodeEightKItem('2.02')).toEqual({
      code: '2.02',
      label: 'Results of Operations and Financial Condition',
      regime: 'current',
    });
  });

  it('decodes a bare integer against the legacy regime', () => {
    expect(decodeEightKItem('12')).toEqual({
      code: '12',
      label: 'Results of Operations and Financial Condition',
      regime: 'legacy',
    });
  });

  // The two regimes reuse the same integers for unrelated events, so shape — not
  // the filing date — has to pick the table. Decoding "5" against the current
  // regime, or "5.02" against the legacy one, would silently mislabel the event.
  it('keeps the regimes disjoint: 5 is Other Events, 5.02 is officer departures', () => {
    expect(decodeEightKItem('5')).toMatchObject({ label: 'Other Events', regime: 'legacy' });
    expect(decodeEightKItem('5.02')).toMatchObject({
      label:
        'Departure of Directors or Certain Officers; Election of Directors; Appointment of Certain Officers; Compensatory Arrangements of Certain Officers',
      regime: 'current',
    });
  });

  it('reports a shaped-but-undefined code without inventing a label', () => {
    const decoded = decodeEightKItem('9.99');
    expect(decoded.regime).toBe('current');
    expect(decoded.label).toBeUndefined();
  });

  it('reports an unrecognized shape with neither label nor regime', () => {
    expect(decodeEightKItem('2.02.1')).toEqual({ code: '2.02.1' });
  });

  it('decodes every code in the input enum', () => {
    for (const code of EIGHT_K_ITEM_CODES) {
      const decoded = decodeEightKItem(code);
      expect(decoded.label, `code ${code} has no label`).toBeTruthy();
      expect(decoded.regime, `code ${code} has no regime`).toBeTruthy();
    }
  });

  it('decodes Item 6.10 against the current regime and includes it in the input enum (#312)', () => {
    expect(CURRENT_EIGHT_K_ITEMS['6.10']).toBe('Alternative Filings of Asset-Backed Issuers');
    expect(decodeEightKItem('6.10')).toEqual({
      code: '6.10',
      label: 'Alternative Filings of Asset-Backed Issuers',
      regime: 'current',
    });
    expect(EIGHT_K_ITEM_CODES).toContain('6.10');
  });

  it('exposes both regimes in the enum with no overlap', () => {
    expect(EIGHT_K_ITEM_CODES).toHaveLength(
      Object.keys(CURRENT_EIGHT_K_ITEMS).length + Object.keys(LEGACY_EIGHT_K_ITEMS).length,
    );
    expect(new Set(EIGHT_K_ITEM_CODES).size).toBe(EIGHT_K_ITEM_CODES.length);
  });
});

describe('parseEightKItems', () => {
  it('splits the comma-separated submissions field', () => {
    expect(parseEightKItems('2.02,9.01')).toEqual(['2.02', '9.01']);
  });

  it('trims whitespace and drops empty segments', () => {
    expect(parseEightKItems('5, 7,')).toEqual(['5', '7']);
  });

  it('returns no codes for an absent or blank field', () => {
    expect(parseEightKItems(undefined)).toEqual([]);
    expect(parseEightKItems('')).toEqual([]);
  });
});

/**
 * The form test both item-decoding tools gate on (#277). EDGAR full-text search sends
 * `items` on Form 1-U hits in 1-U's own numbering and on 8-K12B hits in 8-K's, so only
 * 8-K and its amendments are decoded.
 */
describe('isMaterialEventForm', () => {
  it.each([
    ['8-K', true],
    ['8-K/A', true],
    ['8-k/a', true],
    ['8-K12B', false],
    ['8-K12G3', false],
    ['8-K12G3/A', false],
    ['1-U', false],
    ['6-K', false],
    ['10-K', false],
    ['', false],
  ])('%s → %s', (form, expected) => {
    expect(isMaterialEventForm(form)).toBe(expected);
  });
});

/** The dataframe columns both tools stage for a filing's items, so their tables union (#277). */
describe('eightKItemColumns', () => {
  it('joins codes with commas and labels with " | ", taking the first item’s regime', () => {
    expect(eightKItemColumns(['2.02', '9.01'].map(decodeEightKItem))).toEqual({
      item_codes: '2.02,9.01',
      item_labels:
        'Results of Operations and Financial Condition | Financial Statements and Exhibits',
      item_regime: 'current',
    });
  });

  it('reads a legacy filing as legacy', () => {
    expect(eightKItemColumns(['5', '7'].map(decodeEightKItem))).toEqual({
      item_codes: '5,7',
      item_labels:
        'Other Events | Financial Statements, Pro Forma Financial Information and Exhibits',
      item_regime: 'legacy',
    });
  });

  it('labels a code neither table defines with the code itself', () => {
    expect(eightKItemColumns(['9.99', '2.02.1'].map(decodeEightKItem))).toEqual({
      item_codes: '9.99,2.02.1',
      item_labels: '9.99 | 2.02.1',
      item_regime: 'current',
    });
  });

  it('stages empty strings and no regime for a filing EDGAR records no items on', () => {
    expect(eightKItemColumns([])).toEqual({ item_codes: '', item_labels: '', item_regime: null });
  });
});
