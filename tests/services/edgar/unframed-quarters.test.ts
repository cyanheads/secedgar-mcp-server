/**
 * @fileoverview The quarters SEC gives no frame (#358), over recorded companyfacts. Expected
 * values are the filers' own: Microsoft, Costco, and 3M print them in the earnings release
 * for the quarter.
 * @module tests/services/edgar/unframed-quarters
 */

import { describe, expect, it } from 'vitest';
import { resolveConceptTarget } from '@/services/edgar/concept-map.js';
import {
  seriesFromCompanyFacts,
  type TagPrioritizedUnit,
} from '@/services/edgar/concept-series.js';
import {
  companyQuarterlySeries,
  companyRecastDates,
  quarterlySeries,
  recastDates,
} from '@/services/edgar/unframed-quarters.js';
import { recordedFacts } from '../../support/recorded-series.js';

function quartersOf(ticker: string, concept: string) {
  const facts = recordedFacts(ticker);
  const target = resolveConceptTarget(concept, 'us-gaap');
  const series = seriesFromCompanyFacts(facts, target.taxonomy, target.tags, target.tagSelection);
  if (!series) throw new Error(`${ticker} reports no ${concept}`);
  return companyQuarterlySeries(facts, target, series, companyRecastDates(facts, 'us-gaap'));
}

const values = ({ rows }: ReturnType<typeof quartersOf>) => rows.map((r) => [r.period, r.val]);

/** A fact from `[start, end, val, form, filed, accn]`, under one tag. */
const fact = (
  tag: string,
  unit: string,
  [start, end, val, form, filed, accn]: readonly [string, string, number, string, string, string],
  frame?: string,
): TagPrioritizedUnit => ({
  accn,
  end,
  filed,
  form,
  fp: null,
  fy: null,
  start,
  tag,
  tagIndex: 0,
  unit,
  val,
  ...(frame ? { frame } : {}),
});

describe('quarterlySeries', () => {
  it('derives the fiscal fourth quarter as the year less nine months, and marks it', () => {
    const quarters = quartersOf('MSFT', 'revenue');

    expect(values(quarters)).toEqual([
      ['CY2026Q3', 92_279e6],
      ['CY2026Q2', 90_007e6],
      ['CY2026Q1', 82_886e6],
      ['CY2025Q4', 81_273e6],
      ['CY2025Q3', 77_673e6],
      ['CY2025Q2', 76_441e6],
      ['CY2025Q1', 70_066e6],
      ['CY2024Q4', 69_632e6],
      ['CY2024Q3', 65_585e6],
    ]);
    expect(quarters.rows.filter((r) => r.derivedFrom).map((r) => r.period)).toEqual([
      'CY2026Q2',
      'CY2025Q2',
    ]);
    expect(quarters.rows[1]).toMatchObject({
      start: '2026-04-01',
      end: '2026-06-30',
      form: '10-K',
      accn: '0001193125-26-323660',
      derivedFrom: {
        longer: { val: 331_839e6, start: '2025-07-01', end: '2026-06-30' },
        shorter: { val: 241_832e6, start: '2025-07-01', end: '2026-03-31' },
      },
    });
    expect(quarters.rows[1]).not.toHaveProperty('frame');
    expect(quarters.gapsSince('2024-01-01')).toEqual([]);
  });

  it('never derives a per-share value, and names the quarters it leaves out', () => {
    const quarters = quartersOf('MSFT', 'eps_diluted');

    expect(quarters.rows.some((r) => r.derivedFrom)).toBe(false);
    expect(quarters.gapsSince('2024-01-01')).toEqual([
      { start: '2025-04-01', end: '2025-06-30', reason: 'never' },
      { start: '2026-04-01', end: '2026-06-30', reason: 'never' },
    ]);
  });

  it('returns a reported 12-week quarter another holds the calendar key of, under its own dates', () => {
    expect(values(quartersOf('COST', 'revenue')).slice(0, 5)).toEqual([
      ['CY2026Q4', 75_767e6],
      ['CY2026Q3', 95_723e6],
      ['CY2026Q1', 70_527e6],
      ['2025-11-24/2026-02-15', 69_597e6],
      ['CY2025Q4', 67_307e6],
    ]);
  });

  it('gives a derived quarter the key SEC gives the reported one, so concepts line up', () => {
    const revenue = quartersOf('COST', 'revenue').rows.map((r) => [r.period, r.end]);
    const cash = quartersOf('COST', 'operating_cash_flow').rows.map((r) => [r.period, r.end]);
    expect(cash).toEqual(revenue);
  });

  it('derives a first quarter from the half year and second quarter one filing reports', () => {
    const quarters = quartersOf('XOM', 'revenue');

    expect(values(quarters)).toEqual([
      ['CY2026Q3', 113_164e6],
      ['CY2026Q2', 116_017e6],
      ['CY2026Q1', 85_138e6],
      ['CY2025Q3', 85_294e6],
      ['CY2025Q2', 81_506e6],
      ['CY2025Q1', 83_130e6],
    ]);
    expect(quarters.gapsSince('2025-01-01')).toEqual([
      { start: '2025-10-01', end: '2025-12-31', reason: 'unbounded' },
    ]);
  });

  it('derives nothing across a restatement, and says those quarters are bounded', () => {
    // Honeywell recast capital expenditures for two separations, in October 2025 and mid-2026.
    const quarters = quartersOf('HON', 'capex');

    expect(quarters.rows.filter((r) => r.end >= '2025-01-01').map((r) => r.period)).toEqual([
      'CY2026Q1',
      'CY2025Q3',
      'CY2025Q1',
    ]);
    expect(quarters.gapsSince('2025-01-01')).toEqual([
      { start: '2025-04-01', end: '2025-06-30', reason: 'restated' },
      { start: '2025-10-01', end: '2025-12-31', reason: 'restated' },
      { start: '2026-04-01', end: '2026-09-30', reason: 'restated' },
    ]);
  });

  it('leaves out a derived value the quarters beside it are no longer on the basis of', () => {
    // The original 2023 year less nine months is 8,013M, among quarters recast without health care.
    const { rows } = quartersOf('MMM', 'revenue');
    expect(rows.find((r) => r.end === '2023-12-31')).toMatchObject({ val: 6_002e6 });
    expect(rows.some((r) => r.val === 8_013e6)).toBe(false);
  });

  it('keeps a derived per-share dividend at the precision it is reported in', () => {
    const dividend = (...row: Parameters<typeof fact>[2]) =>
      fact('DividendsDeclaredPerShare', 'USD/shares', row);
    const facts = [
      dividend('2024-01-01', '2024-12-31', 0.9, '10-K', '2025-02-10', 'k24'),
      dividend('2024-01-01', '2024-12-31', 0.9, '10-K', '2026-02-10', 'k25'),
      dividend('2025-01-01', '2025-09-30', 0.71, '10-Q', '2025-11-01', 'q3'),
      dividend('2025-01-01', '2025-12-31', 0.94, '10-K', '2026-02-10', 'k25'),
    ];
    expect(quarterlySeries([], facts, []).rows.map((r) => r.val)).toEqual([0.23]);
  });

  describe('two filings of one tag', () => {
    const cash = (...row: Parameters<typeof fact>[2]) =>
      fact('NetCashProvidedByUsedInOperatingActivities', 'USD', row);
    const nineMonths = cash('2025-01-01', '2025-09-30', 700e6, '10-Q', '2025-11-01', 'q3');
    const year = cash('2025-01-01', '2025-12-31', 1_000e6, '10-K', '2026-02-10', 'k25');
    const priorYear = cash('2024-01-01', '2024-12-31', 800e6, '10-K', '2025-02-10', 'k24');
    const repeated = cash('2024-01-01', '2024-12-31', 800e6, '10-K', '2026-02-10', 'k25');
    const recast = cash('2024-01-01', '2024-12-31', 640e6, '10-K', '2026-02-10', 'k25');

    it.each([
      [
        'derives when the later repeats an earlier period unchanged',
        [priorYear, repeated],
        [],
        [300e6],
      ],
      ['derives nothing when the later changes one', [priorYear, recast], [], []],
      ['derives nothing when the later repeats none', [priorYear], [], []],
      [
        'derives nothing when the filer recast its own year',
        [priorYear, repeated],
        ['2026-02-10'],
        [],
      ],
    ])('%s', (_case, prior, recasts, derived) => {
      const { rows } = quarterlySeries([], [...prior, nineMonths, year], recasts);
      expect(rows.map((r) => r.val)).toEqual(derived);
    });
  });
});

describe('recastDates', () => {
  const income = (...row: Parameters<typeof fact>[2]) => fact('NetIncomeLoss', 'USD', row);
  /** Johnson & Johnson's first half of 2016, as filed that year. */
  const firstQuarter = income('2016-01-04', '2016-04-03', 4_292e6, '10-Q', '2016-05-10', 'q1');
  const secondQuarter = income('2016-04-04', '2016-07-03', 3_997e6, '10-Q', '2016-08-04', 'q2');
  const half = (val: number) => income('2016-01-04', '2016-07-03', val, '10-Q', '2016-08-04', 'q2');

  it('dates a report whose half year is not its two quarters as filed', () => {
    expect(recastDates([firstQuarter, secondQuarter, half(8_454e6)])).toEqual(['2016-08-04']);
  });

  it('finds none when they add up, give or take rounding', () => {
    expect(recastDates([firstQuarter, secondQuarter, half(8_289e6)])).toEqual([]);
    expect(recastDates([firstQuarter, secondQuarter, half(8_290e6)])).toEqual([]);
  });
});
