/**
 * @fileoverview Tests for the shared frame-aligned series resolution — the tag
 * priority and restatement rules extracted from `get_financials` so the
 * snapshot and comparison tools produce identical numbers.
 * @module tests/services/edgar/concept-series
 */

import { describe, expect, it, vi } from 'vitest';
import {
  annualReportGapCaveat,
  companyFactsUnits,
  conceptLineCaveats,
  type FramedUnit,
  hasFramedValue,
  type MissingPeriodType,
  matchesPeriodType,
  newerTaxonomy,
  newestReportedPeriod,
  newestXbrlAnnualReport,
  preferredTagIndex,
  type QuarterReader,
  type RelatedTagPeriod,
  type RelatedTagReading,
  rankSeriesUnits,
  relatedTagPeriodCaveats,
  relatedTagPeriods,
  relatedTagReadings,
  relatedTagsAhead,
  relatedTagsFor,
  resolveFrameSeries,
  resolveFrameSeriesByUnit,
  resolveYtdSeriesByUnit,
  seriesFromCompanyFacts,
  seriesStalenessCaveats,
  type TagPrioritizedUnit,
  taxonomyRetry,
  totalPartsFor,
  type YtdUnit,
} from '@/services/edgar/concept-series.js';
import {
  filerFiscalYearEnds,
  filerFiscalYearEndsWithComparatives,
  fiscalYearEnds,
  isProxyForm,
  isQuarterlyForm,
  isYearToDate,
} from '@/services/edgar/fact-periods.js';
import { revenueSubsetCaveat } from '@/services/edgar/revenue-subset.js';
import type {
  CompanyConceptUnit,
  CompanyFactsResponse,
  FilingsRecent,
} from '@/services/edgar/types.js';

function unit(overrides: Partial<TagPrioritizedUnit>): TagPrioritizedUnit {
  const tagIndex = overrides.tagIndex ?? 0;
  return {
    accn: '0000320193-24-000001',
    end: '2024-09-28',
    filed: '2024-11-01',
    form: '10-K',
    fp: 'FY',
    fy: 2024,
    tag: `Tag${tagIndex}`,
    tagIndex,
    unit: 'USD',
    val: 1,
    ...overrides,
  };
}

describe('resolveFrameSeries', () => {
  it('drops entries with no frame', () => {
    const resolved = resolveFrameSeries([
      unit({ frame: 'CY2024', val: 10 }),
      unit({ val: 999 }), // no frame — a non-standard period
    ]);
    expect([...resolved.keys()]).toEqual(['CY2024']);
    expect(resolved.get('CY2024')?.val).toBe(10);
  });

  it('returns an empty map when nothing carries a frame', () => {
    expect(resolveFrameSeries([unit({ val: 1 }), unit({ val: 2 })]).size).toBe(0);
  });

  it('lets the lower tag index win a same-frame collision', () => {
    const resolved = resolveFrameSeries([
      unit({ frame: 'CY2024', val: 606, tagIndex: 1 }),
      unit({ frame: 'CY2024', val: 15673, tagIndex: 0 }),
    ]);
    expect(resolved.get('CY2024')?.val).toBe(15673);
  });

  it('does not let a later filing from a lower-priority tag displace the preferred total', () => {
    const resolved = resolveFrameSeries([
      unit({ frame: 'CY2024', val: 15673, tagIndex: 0, filed: '2025-02-01' }),
      unit({ frame: 'CY2024', val: 606, tagIndex: 1, filed: '2025-06-01' }),
    ]);
    expect(resolved.get('CY2024')?.val).toBe(15673);
  });

  it('lets the later filed date win within one tag (restatement)', () => {
    const resolved = resolveFrameSeries([
      unit({ frame: 'CY2024', val: 100, filed: '2024-11-01' }),
      unit({ frame: 'CY2024', val: 200, filed: '2025-01-15' }),
    ]);
    expect(resolved.get('CY2024')?.val).toBe(200);
  });

  it('strips the internal tag index from resolved values', () => {
    const resolved = resolveFrameSeries([unit({ frame: 'CY2024' })]);
    expect(resolved.get('CY2024')).not.toHaveProperty('tagIndex');
  });

  it('passes every reported field of the winning fact through unchanged', () => {
    const resolved = resolveFrameSeries([
      unit({
        accn: '0000320193-24-000123',
        end: '2024-09-28',
        filed: '2024-11-01',
        form: '10-K',
        fp: 'FY',
        frame: 'CY2024',
        fy: 2024,
        start: '2023-10-01',
        val: 391_035_000_000,
      }),
    ]);
    expect(resolved.get('CY2024')).toMatchObject({
      accn: '0000320193-24-000123',
      end: '2024-09-28',
      filed: '2024-11-01',
      form: '10-K',
      fp: 'FY',
      frame: 'CY2024',
      fy: 2024,
      start: '2023-10-01',
      val: 391_035_000_000,
    });
  });
});

/**
 * The SAP/Sanofi shape from #101 in miniature: two tags, one covering a long
 * run and the other a two-period fringe, with which is which flipping between
 * filers. Declared order cannot answer that; period count can.
 */
describe('resolveFrameSeries under coverage selection (#101)', () => {
  const sapShaped: TagPrioritizedUnit[] = [
    unit({ frame: 'CY2019', end: '2019-12-31', val: 79, tagIndex: 0 }),
    unit({ frame: 'CY2020', end: '2020-12-31', val: 46, tagIndex: 0 }),
    unit({ frame: 'CY2019', end: '2019-12-31', val: 1835, tagIndex: 1 }),
    unit({ frame: 'CY2020', end: '2020-12-31', val: 1084, tagIndex: 1 }),
    unit({ frame: 'CY2021', end: '2021-12-31', val: 1334, tagIndex: 1 }),
    unit({ frame: 'CY2022', end: '2022-12-31', val: 1431, tagIndex: 1 }),
  ];

  it('lets the wider-covering tag take frames the declared leader also reports', () => {
    const resolved = resolveFrameSeries(sapShaped, 'coverage');
    expect(resolved.get('CY2020')?.val).toBe(1084);
    expect(resolved.get('CY2019')?.val).toBe(1835);
  });

  it('leaves the declared leader in place under the default priority selection', () => {
    const resolved = resolveFrameSeries(sapShaped);
    expect(resolved.get('CY2020')?.val).toBe(46);
  });

  it('resolves the inverse filer the other way from the same rule', () => {
    // Sanofi: the declared leader IS the real line and the fringe sits behind it.
    const sanofiShaped: TagPrioritizedUnit[] = [
      unit({ frame: 'CY2019', end: '2019-12-31', val: 252, tagIndex: 0 }),
      unit({ frame: 'CY2020', end: '2020-12-31', val: 274, tagIndex: 0 }),
      unit({ frame: 'CY2021', end: '2021-12-31', val: 244, tagIndex: 0 }),
      unit({ frame: 'CY2022', end: '2022-12-31', val: 245, tagIndex: 0 }),
      unit({ frame: 'CY2019', end: '2019-12-31', val: 1.7, tagIndex: 1 }),
    ];
    const resolved = resolveFrameSeries(sanofiShaped, 'coverage');
    expect(resolved.get('CY2019')?.val).toBe(252);
  });

  it('drops the losing tag entirely rather than filling the winner’s gaps', () => {
    /**
     * Ferrari's shape: the two elements overlap on CY2021-CY2022 and disagree
     * there, so splicing the loser's later years onto the winner would print a
     * step that is a tag switch rather than a business fact.
     */
    const ferrariShaped: TagPrioritizedUnit[] = [
      unit({ frame: 'CY2020', end: '2020-12-31', val: 17_401, tagIndex: 0 }),
      unit({ frame: 'CY2021', end: '2021-12-31', val: 11_689, tagIndex: 0 }),
      unit({ frame: 'CY2022', end: '2022-12-31', val: 16_172, tagIndex: 0 }),
      unit({ frame: 'CY2021', end: '2021-12-31', val: 13_895, tagIndex: 1 }),
      unit({ frame: 'CY2022', end: '2022-12-31', val: 20_860, tagIndex: 1 }),
      unit({ frame: 'CY2023', end: '2023-12-31', val: 29_939, tagIndex: 1 }),
    ];
    const resolved = resolveFrameSeries(ferrariShaped, 'coverage');
    expect([...resolved.keys()].sort()).toEqual(['CY2020', 'CY2021', 'CY2022']);
    expect(resolved.get('CY2022')?.val).toBe(16_172);
  });

  it('breaks a coverage tie on the declared order', () => {
    const resolved = resolveFrameSeries(
      [
        unit({ frame: 'CY2024', val: 15673, tagIndex: 0 }),
        unit({ frame: 'CY2024', val: 606, tagIndex: 1 }),
      ],
      'coverage',
    );
    expect(resolved.get('CY2024')?.val).toBe(15673);
  });

  it('still resolves a restatement within the winning tag', () => {
    const resolved = resolveFrameSeries(
      [
        unit({ frame: 'CY2024', val: 100, filed: '2024-11-01', tagIndex: 1 }),
        unit({ frame: 'CY2024', val: 200, filed: '2025-01-15', tagIndex: 1 }),
        unit({ frame: 'CY2023', val: 90, tagIndex: 1 }),
        unit({ frame: 'CY2024', val: 5, tagIndex: 0 }),
      ],
      'coverage',
    );
    expect(resolved.get('CY2024')?.val).toBe(200);
  });
});

/**
 * Since the pay-versus-performance rule a DEF 14A re-tags five fiscal years of
 * `NetIncomeLoss`, and SEC frames the latest-filed fact for a period — so the
 * proxy row holds the annual frame, often rounded, mis-scaled, or sign-flipped.
 */
describe('resolveFrameSeries — proxy-held frames (#123)', () => {
  const FY2021 = { start: '2021-01-01', end: '2021-12-31' };

  /** Merck's CY2021 shape: the DEF 14A holds the frame, two 10-Ks carry the period. */
  const merckShaped = (): TagPrioritizedUnit[] => [
    unit({
      ...FY2021,
      accn: '0001193125-26-147704',
      filed: '2026-04-08',
      form: 'DEF 14A',
      fp: null,
      frame: 'CY2021',
      fy: null,
      val: 12_345_000_000,
    }),
    unit({
      ...FY2021,
      accn: '0000310158-22-000010',
      filed: '2022-02-25',
      form: '10-K',
      fp: 'FY',
      fy: 2021,
      val: 13_049_000_000,
    }),
    unit({
      ...FY2021,
      accn: '0000310158-24-000009',
      filed: '2024-02-27',
      form: '10-K',
      fp: 'FY',
      fy: 2023,
      val: 13_049_000_000,
    }),
  ];

  it('swaps a proxy frame holder for the latest-filed fact from another form, keeping the frame', () => {
    const resolved = resolveFrameSeries(merckShaped());
    expect(resolved.get('CY2021')).toMatchObject({
      ...FY2021,
      accn: '0000310158-24-000009',
      filed: '2024-02-27',
      form: '10-K',
      fp: 'FY',
      frame: 'CY2021',
      fy: 2023,
      val: 13_049_000_000,
    });
  });

  it('never replaces a frame held by any other form — an 8-K recast carries the restatement', () => {
    // Bank of America CY2013: the 2016 8-K recast differs from the 10-K before it.
    const resolved = resolveFrameSeries([
      unit({
        start: '2013-01-01',
        end: '2013-12-31',
        filed: '2016-11-01',
        form: '8-K',
        frame: 'CY2013',
        val: 10_539_000_000,
      }),
      unit({
        start: '2013-01-01',
        end: '2013-12-31',
        filed: '2016-02-24',
        form: '10-K',
        val: 11_431_000_000,
      }),
    ]);
    expect(resolved.get('CY2013')).toMatchObject({ form: '8-K', val: 10_539_000_000 });
  });

  it('matches the twin on tag, unit key, start, and end — keeping the proxy value when none qualifies', () => {
    const proxy = unit({ ...FY2021, form: 'DEF 14A', frame: 'CY2021', val: 1 });
    const resolved = resolveFrameSeries([
      proxy,
      unit({ ...FY2021, unit: 'EUR', val: 2 }), // other unit key
      unit({ ...FY2021, tagIndex: 1, val: 3 }), // other tag
      unit({ ...FY2021, start: '2021-04-01', val: 4 }), // other start
      unit({ ...FY2021, end: '2021-12-30', val: 5 }), // other end
      unit({ ...FY2021, form: 'PRE 14A', filed: '2026-05-01', val: 6 }), // another proxy
    ]);
    expect(resolved.get('CY2021')).toMatchObject({ form: 'DEF 14A', val: 1 });
  });

  it('corrects a proxy-held frame within its own tag before cross-tag priority runs', () => {
    const resolved = resolveFrameSeries([
      unit({ ...FY2021, form: 'DEF 14A', frame: 'CY2021', val: 12_345 }),
      unit({ ...FY2021, form: '10-K', filed: '2022-02-25', val: 13_049 }),
      unit({ ...FY2021, tagIndex: 1, form: '10-K', frame: 'CY2021', val: 99 }),
    ]);
    expect(resolved.get('CY2021')).toMatchObject({ tag: 'Tag0', form: '10-K', val: 13_049 });
  });

  it('never hands a proxy-held frame to a lower tag when its own tag has no twin', () => {
    const resolved = resolveFrameSeries([
      unit({ ...FY2021, form: 'DEF 14A', frame: 'CY2021', val: 12_345 }),
      unit({ ...FY2021, tagIndex: 1, form: '10-K', frame: 'CY2021', val: 99 }),
    ]);
    expect(resolved.get('CY2021')).toMatchObject({ tag: 'Tag0', val: 12_345 });
  });

  it('leaves quarterly and instant frames held by periodic forms untouched', () => {
    const resolved = resolveFrameSeries([
      unit({ start: '2024-07-01', end: '2024-09-30', form: '10-Q', frame: 'CY2024Q3', val: 5 }),
      unit({ start: '2024-07-01', end: '2024-09-30', form: '10-K', filed: '2025-02-01', val: 6 }),
      unit({ end: '2024-12-31', form: '10-K', frame: 'CY2024Q4I', val: 7 }),
      unit({ end: '2024-12-31', form: '10-K/A', filed: '2025-06-01', val: 8 }),
    ]);
    expect(resolved.get('CY2024Q3')?.val).toBe(5);
    expect(resolved.get('CY2024Q4I')?.val).toBe(7);
  });

  it('applies inside the winning tag under coverage selection too', () => {
    const resolved = resolveFrameSeries(
      [...merckShaped(), unit({ tagIndex: 1, frame: 'CY2019', val: 1 })],
      'coverage',
    );
    expect(resolved.get('CY2021')?.val).toBe(13_049_000_000);
  });
});

describe('isProxyForm (#123)', () => {
  it.each(['DEF 14A', 'PRE 14A', 'DEFA14A', 'DEFR14A', 'DEFM14A', 'PRER14A', 'DEF 14C', 'PRE 14C'])(
    'treats %s as a Schedule 14A/14C proxy form',
    (form) => {
      expect(isProxyForm(form)).toBe(true);
    },
  );

  it.each(['10-K', '10-K/A', '10-Q', '8-K', '20-F', '40-F', '6-K', 'S-1', '10-KT'])(
    'treats %s as a reporting form',
    (form) => {
      expect(isProxyForm(form)).toBe(false);
    },
  );
});

/**
 * SEC frames any roughly year-long duration as `CY####`, including a
 * trailing-twelve-month figure a 10-Q discloses; when that 10-Q fact is the
 * latest filed, it holds the annual frame for a year the filer has not closed.
 */
describe('resolveFrameSeries — quarterly-report-held annual frames (#142)', () => {
  /** Amazon's shape: FY2025 from the 10-K, then a Q2-2026 10-Q TTM framed CY2026. */
  const fy2025 = unit({
    start: '2025-01-01',
    end: '2025-12-31',
    filed: '2026-02-06',
    form: '10-K',
    frame: 'CY2025',
    val: 77_670_000_000,
  });
  const ttm2026 = unit({
    start: '2025-07-01',
    end: '2026-06-30',
    filed: '2026-07-31',
    form: '10-Q',
    fp: 'Q2',
    fy: 2026,
    frame: 'CY2026',
    val: 135_281_000_000,
  });

  it('leaves a 10-Q trailing-twelve-month frame out of the annual series', () => {
    const resolved = resolveFrameSeries([fy2025, ttm2026]);
    expect([...resolved.keys()]).toEqual(['CY2025']);
    expect(resolved.get('CY2025')?.val).toBe(77_670_000_000);
  });

  it('treats a 10-QT the same way', () => {
    const resolved = resolveFrameSeries([fy2025, { ...ttm2026, form: '10-QT' }]);
    expect(resolved.has('CY2026')).toBe(false);
  });

  it('answers the frame with a same-period fact from an annual report when one exists', () => {
    // Walmart CY2012: a 10-Q repeats the fiscal-year dividend the 10-K reported.
    const resolved = resolveFrameSeries([
      unit({
        start: '2012-02-01',
        end: '2013-01-31',
        filed: '2013-06-07',
        form: '10-Q',
        fp: 'Q1',
        frame: 'CY2012',
        val: 1.59,
      }),
      unit({
        start: '2012-02-01',
        end: '2013-01-31',
        filed: '2013-03-26',
        form: '10-K',
        val: 1.59,
      }),
    ]);
    expect(resolved.get('CY2012')).toMatchObject({ form: '10-K', filed: '2013-03-26' });
  });

  it('keeps a closed fiscal year that only a later 10-Q reports', () => {
    // Merck's AccountsReceivableSale CY2020 sits in its Q3-2021 10-Q alone; the
    // period ends on the filer's fiscal-year end, so it is a real annual value.
    const resolved = resolveFrameSeries([
      unit({ start: '2019-01-01', end: '2019-12-31', form: '10-K', frame: 'CY2019', val: 1 }),
      unit({
        start: '2020-01-01',
        end: '2020-12-31',
        filed: '2021-11-05',
        form: '10-Q',
        fp: 'Q3',
        frame: 'CY2020',
        val: 2,
      }),
    ]);
    expect(resolved.get('CY2020')).toMatchObject({ form: '10-Q', val: 2 });
  });

  it('keeps a 10-Q-held year when the series shows no fiscal-year end to test it against', () => {
    const resolved = resolveFrameSeries([
      unit({
        start: '2020-01-01',
        end: '2020-12-31',
        filed: '2021-11-05',
        form: '10-Q',
        frame: 'CY2020',
        val: 2,
      }),
    ]);
    expect(resolved.get('CY2020')?.val).toBe(2);
  });

  it('matches a 52/53-week fiscal-year end within a week', () => {
    // Costco closes its year on the Sunday nearest August 31.
    const resolved = resolveFrameSeries([
      unit({ start: '2023-09-04', end: '2024-09-01', form: '10-K', frame: 'CY2024', val: 1 }),
      unit({
        start: '2022-08-29',
        end: '2023-09-03',
        filed: '2024-03-13',
        form: '10-Q',
        frame: 'CY2023',
        val: 2,
      }),
    ]);
    expect(resolved.get('CY2023')?.val).toBe(2);
  });

  it('leaves out a 10-Q full-year figure for a year that had not ended when it was filed', () => {
    const resolved = resolveFrameSeries([
      fy2025,
      unit({
        start: '2026-01-01',
        end: '2026-12-31',
        filed: '2026-07-31',
        form: '10-Q',
        frame: 'CY2026',
        val: 9,
      }),
    ]);
    expect(resolved.has('CY2026')).toBe(false);
  });

  it('keeps a June fiscal-year 10-K framed CY2026', () => {
    const resolved = resolveFrameSeries([
      unit({
        start: '2025-07-01',
        end: '2026-06-30',
        filed: '2026-07-29',
        form: '10-K',
        frame: 'CY2026',
        val: 104,
      }),
    ]);
    expect(resolved.get('CY2026')).toMatchObject({ form: '10-K', val: 104 });
  });

  it('leaves 10-Q quarterly and instant frames alone', () => {
    const resolved = resolveFrameSeries([
      fy2025,
      unit({
        start: '2026-04-01',
        end: '2026-06-30',
        filed: '2026-07-31',
        form: '10-Q',
        frame: 'CY2026Q2',
        val: 3,
      }),
      unit({ end: '2026-06-30', filed: '2026-07-31', form: '10-Q', frame: 'CY2026Q2I', val: 4 }),
    ]);
    expect(resolved.get('CY2026Q2')?.val).toBe(3);
    expect(resolved.get('CY2026Q2I')?.val).toBe(4);
  });

  it('lets a lower tag fill the frame once the leader’s TTM is left out', () => {
    const resolved = resolveFrameSeries([
      fy2025,
      ttm2026,
      unit({
        start: '2025-07-01',
        end: '2026-06-30',
        filed: '2026-07-29',
        form: '10-K',
        frame: 'CY2026',
        tagIndex: 1,
        val: 5,
      }),
    ]);
    expect(resolved.get('CY2026')).toMatchObject({ tag: 'Tag1', val: 5 });
  });
});

/** A fact as a companyfacts or companyconcept payload serves it — no tag of its own. */
function fact(overrides: Partial<CompanyConceptUnit>): CompanyConceptUnit {
  const { tag: _tag, tagIndex: _tagIndex, unit: _unit, ...served } = unit(overrides);
  return served;
}

/**
 * Amazon's `EffectOfExchangeRateOnCashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents`
 * as companyfacts serves it: four facts, all from one Q1-2022 10-Q, two of them
 * April–March trailing-twelve-month figures SEC framed CY2020 and CY2021.
 */
const amazonFxFacts: CompanyConceptUnit[] = (
  [
    ['2020-04-01', '2021-03-31', 'CY2020', 809_000_000],
    ['2021-01-01', '2021-03-31', 'CY2021Q1', -293_000_000],
    ['2021-04-01', '2022-03-31', 'CY2021', -55_000_000],
    ['2022-01-01', '2022-03-31', 'CY2022Q1', 16_000_000],
  ] as const
).map(([start, end, frame, val]) =>
  fact({
    start,
    end,
    frame,
    val,
    accn: '0001018724-22-000013',
    filed: '2022-04-29',
    form: '10-Q',
    fp: 'Q1',
    fy: 2022,
  }),
);

/**
 * Deere's `RestructuringAndRelatedCostIncurredCost`: two November–October fiscal
 * years and an unframed nine-month figure, all from one Q3-2010 10-Q.
 */
const deereRestructuringFacts: CompanyConceptUnit[] = (
  [
    ['2007-11-01', '2008-10-31', 'CY2008', 49_000_000],
    ['2008-11-01', '2009-10-31', 'CY2009', 48_000_000],
    ['2009-11-01', '2010-07-31', undefined, 9_000_000],
  ] as const
).map(([start, end, frame, val]) =>
  fact({
    start,
    end,
    ...(frame ? { frame } : {}),
    val,
    accn: '0001104659-10-046204',
    filed: '2010-08-27',
    form: '10-Q',
    fp: 'Q3',
    fy: 2010,
  }),
);

describe('fiscalYearEnds (#148)', () => {
  it('takes each annual report’s latest year-long end that closed before it was filed', () => {
    const ends = fiscalYearEnds([
      {
        USD: [
          fact({ accn: 'k-2023', start: '2023-01-01', end: '2023-12-31', filed: '2024-02-02' }),
          fact({ accn: 'k-2023', start: '2022-01-01', end: '2022-12-31', filed: '2024-02-02' }),
          // A forward-looking year-long figure in the same report ends after filing.
          fact({ accn: 'k-2023', start: '2024-01-01', end: '2024-12-31', filed: '2024-02-02' }),
          fact({ accn: 'k-2021', start: '2021-01-01', end: '2021-12-31', filed: '2022-02-04' }),
        ],
      },
    ]);
    expect(ends).toEqual(['2021-12-31', '2023-12-31']);
  });

  it('reads every tag and unit, keeping each end once', () => {
    const ends = fiscalYearEnds([
      { USD: [fact({ accn: 'k', start: '2023-01-01', end: '2023-12-31', filed: '2024-02-02' })] },
      {
        // A 53-week figure in another tag of the same report ends latest.
        shares: [fact({ accn: 'k', start: '2023-01-02', end: '2024-01-03', filed: '2024-02-02' })],
        'USD/shares': [
          fact({
            accn: 'k-amended',
            form: '10-K/A',
            start: '2023-01-02',
            end: '2024-01-03',
            filed: '2024-05-01',
          }),
        ],
      },
    ]);
    expect(ends).toEqual(['2024-01-03']);
  });

  it.each(['10-K', '10-K/A', '10-KT', '10-KT/A', '20-F', '20-F/A', '40-F', '40-F/A'])(
    'counts a %s',
    (form) => {
      expect(
        fiscalYearEnds([
          { USD: [fact({ form, start: '2023-04-01', end: '2024-03-31', filed: '2024-06-20' })] },
        ]),
      ).toEqual(['2024-03-31']);
    },
  );

  it('ignores quarterly reports, proxies, current reports, and spans that are not a year', () => {
    const yearLong = { start: '2023-01-01', end: '2023-12-31', filed: '2024-04-30' };
    expect(
      fiscalYearEnds([
        {
          USD: [
            fact({ ...yearLong, form: '10-Q' }),
            fact({ ...yearLong, form: 'DEF 14A' }),
            fact({ ...yearLong, form: '8-K' }),
            fact({ form: '10-K', start: '2023-07-01', end: '2023-12-31', filed: '2024-02-02' }),
            fact({ form: '10-K', end: '2023-12-31', filed: '2024-02-02' }),
          ],
        },
      ]),
    ).toEqual([]);
  });

  it('skips a unit served as an object instead of an array (#141)', () => {
    expect(fiscalYearEnds([{ USD: {} }])).toEqual([]);
  });
});

describe('filerFiscalYearEndsWithComparatives (#167, #171)', () => {
  /** A companyfacts payload holding one tag per entry of `byTag`, in USD unless a units map is given. */
  const payload = (
    byTag: Record<string, CompanyConceptUnit[] | Record<string, unknown>>,
  ): CompanyFactsResponse => ({
    facts: {
      'us-gaap': Object.fromEntries(
        Object.entries(byTag).map(([tag, values]) => [
          tag,
          { label: tag, units: Array.isArray(values) ? { USD: values } : values },
        ]),
      ) as CompanyFactsResponse['facts'][string],
    },
  });

  /** Microsoft's first XBRL 10-K restates fiscal 2009 and 2008 beside its own fiscal 2010. */
  const firstXbrl = payload({
    Revenues: [
      fact({ accn: 'k-2010', start: '2007-07-01', end: '2008-06-30', filed: '2010-07-30' }),
      fact({ accn: 'k-2010', start: '2008-07-01', end: '2009-06-30', filed: '2010-07-30' }),
      fact({ accn: 'k-2010', start: '2009-07-01', end: '2010-06-30', filed: '2010-07-30' }),
      fact({ accn: 'k-2011', start: '2009-07-01', end: '2010-06-30', filed: '2011-07-28' }),
      fact({ accn: 'k-2011', start: '2010-07-01', end: '2011-06-30', filed: '2011-07-28' }),
    ],
  });

  it('adds the comparative years each report restates to its own year', () => {
    expect(filerFiscalYearEndsWithComparatives(firstXbrl)).toEqual([
      '2008-06-30',
      '2009-06-30',
      '2010-06-30',
      '2011-06-30',
    ]);
  });

  it('leaves the #148 set at each report’s own year for the same payload', () => {
    expect(filerFiscalYearEnds(firstXbrl)).toEqual(['2010-06-30', '2011-06-30']);
  });

  it('leaves out a year-long figure ending off the report’s fiscal calendar', () => {
    const ends = filerFiscalYearEndsWithComparatives(
      payload({
        Revenues: [
          fact({ accn: 'k', start: '2009-01-01', end: '2009-12-31', filed: '2011-02-20' }),
          // A trailing year to 09-30 in a December filer's 10-K, and one ending 9 days off.
          fact({ accn: 'k', start: '2008-10-01', end: '2009-09-30', filed: '2011-02-20' }),
          fact({ accn: 'k', start: '2009-12-23', end: '2010-12-22', filed: '2011-02-20' }),
          fact({ accn: 'k', start: '2010-01-01', end: '2010-12-31', filed: '2011-02-20' }),
          // A forward-looking year ends after the report was filed.
          fact({ accn: 'k', start: '2011-01-01', end: '2011-12-31', filed: '2011-02-20' }),
        ],
      }),
    );
    expect(ends).toEqual(['2009-12-31', '2010-12-31']);
  });

  it('keeps a 52/53-week filer’s comparatives that drift within a week', () => {
    const ends = filerFiscalYearEndsWithComparatives(
      payload({
        Revenues: [
          fact({ accn: 'k', start: '2021-09-26', end: '2022-09-24', filed: '2024-11-01' }),
          fact({ accn: 'k', start: '2022-09-25', end: '2023-09-30', filed: '2024-11-01' }),
          fact({ accn: 'k', start: '2023-10-01', end: '2024-09-28', filed: '2024-11-01' }),
        ],
      }),
    );
    expect(ends).toEqual(['2022-09-24', '2023-09-30', '2024-09-28']);
  });

  it('reads annual reports only, across every tag and unit, skipping a unit served as an object (#141)', () => {
    const ends = filerFiscalYearEndsWithComparatives(
      payload({
        Revenues: [
          fact({ form: '10-Q', start: '2021-01-01', end: '2021-12-31', filed: '2022-04-30' }),
          fact({ form: '10-Q', start: '2022-01-01', end: '2022-12-31', filed: '2022-04-30' }),
        ],
        Assets: { USD: {} },
        EarningsPerShareDiluted: {
          'USD/shares': [
            fact({ accn: 'f', form: '20-F', start: '2022-01-01', end: '2022-12-31' }),
            fact({ accn: 'f', form: '20-F', start: '2023-01-01', end: '2023-12-31' }),
          ].map((f) => ({ ...f, filed: '2024-04-30' })),
        },
      }),
    );
    expect(ends).toEqual(['2022-12-31', '2023-12-31']);
  });

  it('returns nothing for a payload with no annual report', () => {
    expect(filerFiscalYearEndsWithComparatives({ facts: {} })).toEqual([]);
  });
});

describe('resolveFrameSeries — a 10-Q-held year tested against the filer’s fiscal-year ends (#148)', () => {
  const asUnits = (served: readonly CompanyConceptUnit[]): TagPrioritizedUnit[] =>
    served.map((f) => ({ ...f, tag: 'Tag0', tagIndex: 0, unit: 'USD' }));

  it('leaves out a trailing-twelve-month frame no fiscal-year end of the filer matches', () => {
    const resolved = resolveFrameSeries(asUnits(amazonFxFacts), 'priority', () => [
      '2020-12-31',
      '2021-12-31',
    ]);
    expect([...resolved.keys()]).toEqual(['CY2021Q1', 'CY2022Q1']);
  });

  it('keeps a closed fiscal year that lands within a week of one (Deere’s 52/53-week years)', () => {
    const resolved = resolveFrameSeries(asUnits(deereRestructuringFacts), 'priority', () => [
      '2008-10-31',
      '2009-11-01',
      '2010-10-31',
    ]);
    expect([...resolved].map(([frame, u]) => [frame, u.val])).toEqual([
      ['CY2008', 49_000_000],
      ['CY2009', 48_000_000],
    ]);
  });

  it('keeps the frame untested when the filer has no annual-report accession', () => {
    const resolved = resolveFrameSeries(asUnits(amazonFxFacts), 'priority', () => []);
    expect(resolved.get('CY2021')?.val).toBe(-55_000_000);
    expect(resolved.get('CY2020')?.val).toBe(809_000_000);
  });

  it('keeps the frame untested when the filer’s ends are not at hand', () => {
    expect(resolveFrameSeries(asUnits(amazonFxFacts), 'priority', () => undefined).size).toBe(4);
    expect(resolveFrameSeries(asUnits(amazonFxFacts)).size).toBe(4);
  });

  it('asks for the filer’s ends only for a holder its own tag and unit cannot test', () => {
    const filerYearEnds = vi.fn(() => ['2021-12-31']);
    // Testable in its own series (Merck's AccountsReceivableSale shape), answered
    // by a 10-K twin, and a year still open when filed: none needs the filer.
    resolveFrameSeries(
      [
        unit({ start: '2019-01-01', end: '2019-12-31', form: '10-K', frame: 'CY2019' }),
        unit({
          start: '2020-01-01',
          end: '2020-12-31',
          filed: '2021-11-05',
          form: '10-Q',
          frame: 'CY2020',
        }),
        unit({
          start: '2021-01-01',
          end: '2021-12-31',
          filed: '2022-04-29',
          form: '10-Q',
          frame: 'CY2021',
          tagIndex: 1,
        }),
        unit({
          start: '2021-01-01',
          end: '2021-12-31',
          filed: '2022-02-04',
          form: '10-K',
          tagIndex: 1,
        }),
        unit({
          start: '2022-01-01',
          end: '2022-12-31',
          filed: '2022-07-29',
          form: '10-Q',
          frame: 'CY2022',
          tagIndex: 2,
        }),
      ],
      'priority',
      filerYearEnds,
    );
    expect(filerYearEnds).not.toHaveBeenCalled();

    resolveFrameSeries(asUnits(amazonFxFacts), 'priority', filerYearEnds);
    expect(filerYearEnds).toHaveBeenCalled();
  });

  it('tests within each unit key: a unit with its own year-long fact never asks', () => {
    const filerYearEnds = vi.fn(() => ['2021-12-31']);
    const byUnit = resolveFrameSeriesByUnit(
      [
        ...asUnits(amazonFxFacts).map((u) => ({ ...u, unit: 'EUR' })),
        unit({ start: '2020-04-01', end: '2021-03-31', form: '20-F', frame: 'CY2020', val: 7 }),
        unit({
          start: '2021-04-01',
          end: '2022-03-31',
          filed: '2022-04-29',
          form: '10-Q',
          frame: 'CY2021',
          val: 8,
        }),
      ],
      'priority',
      filerYearEnds,
    );
    expect([...(byUnit.get('EUR')?.keys() ?? [])]).toEqual(['CY2021Q1', 'CY2022Q1']);
    // USD's own 20-F year ends 03-31, so its 10-Q-held CY2021 is a closed year.
    expect(byUnit.get('USD')?.get('CY2021')?.val).toBe(8);
    // Once per EUR annual holder; never for USD's.
    expect(filerYearEnds).toHaveBeenCalledTimes(2);
  });
});

describe('seriesFromCompanyFacts — the filer’s fiscal-year ends from the payload (#148)', () => {
  const fxTag =
    'EffectOfExchangeRateOnCashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents';
  const amazonFacts: CompanyFactsResponse = {
    cik: 1018724,
    entityName: 'AMAZON COM INC',
    facts: {
      'us-gaap': {
        NetIncomeLoss: {
          label: 'Net Income (Loss)',
          units: {
            USD: [
              fact({
                accn: '0001018724-22-000005',
                start: '2021-01-01',
                end: '2021-12-31',
                filed: '2022-02-04',
                frame: 'CY2021',
                val: 33_364_000_000,
              }),
            ],
          },
        },
        [fxTag]: { label: 'Effect of Exchange Rate', units: { USD: amazonFxFacts } },
      },
    },
  };

  it('leaves Amazon’s April–March trailing-twelve-month frames out, keeping the quarters', () => {
    const series = seriesFromCompanyFacts(amazonFacts, 'us-gaap', [fxTag]);
    expect(series?.series.map((u) => u.frame)).toEqual(['CY2022Q1', 'CY2021Q1']);
    expect(
      seriesFromCompanyFacts(amazonFacts, 'us-gaap', ['NetIncomeLoss'])?.series.map((u) => u.frame),
    ).toEqual(['CY2021']);
  });

  it('keeps Deere’s November–October years, which end on its 10-K year ends', () => {
    const deereFacts: CompanyFactsResponse = {
      cik: 315189,
      entityName: 'DEERE & CO',
      facts: {
        'us-gaap': {
          NetIncomeLoss: {
            label: 'Net Income (Loss)',
            units: {
              USD: (
                [
                  ['2007-11-01', '2008-10-31', '2010-12-17', 'CY2008'],
                  ['2008-11-01', '2009-10-31', '2011-12-19', 'CY2009'],
                ] as const
              ).map(([start, end, filed, frame]) =>
                fact({ accn: `de-${frame}`, start, end, filed, frame }),
              ),
            },
          },
          RestructuringAndRelatedCostIncurredCost: {
            label: 'Restructuring',
            units: { USD: deereRestructuringFacts },
          },
        },
      },
    };
    const series = seriesFromCompanyFacts(deereFacts, 'us-gaap', [
      'RestructuringAndRelatedCostIncurredCost',
    ]);
    expect(series?.series.map((u) => [u.frame, u.val])).toEqual([
      ['CY2009', 48_000_000],
      ['CY2008', 49_000_000],
    ]);
  });

  it('keeps the untested frames for a filer with no annual-report accession', () => {
    const quarterlyOnly: CompanyFactsResponse = {
      ...amazonFacts,
      facts: { 'us-gaap': { [fxTag]: { label: 'FX', units: { USD: amazonFxFacts } } } },
    };
    expect(
      seriesFromCompanyFacts(quarterlyOnly, 'us-gaap', [fxTag])?.series.map((u) => u.frame),
    ).toEqual(['CY2021', 'CY2022Q1', 'CY2020', 'CY2021Q1']);
  });
});

describe('resolveFrameSeries — one unit per series (#146)', () => {
  /** An annual fact ending on Harmony's 30 June fiscal year end. */
  const fy = (year: number, overrides: Partial<TagPrioritizedUnit>) =>
    unit({
      frame: `CY${year}`,
      start: `${year - 1}-07-01`,
      end: `${year}-06-30`,
      form: '20-F',
      ...overrides,
    });

  it('keeps a convenience translation out of a reporting-currency series', () => {
    // Harmony's Revenue: ZAR from CY2017, a USD translation for CY2016–CY2018
    // filed on one 20-F/A before the ZAR facts for the same years.
    const resolved = resolveFrameSeries([
      fy(2016, { unit: 'USD', val: 1_264, filed: '2018-11-23' }),
      fy(2017, { unit: 'USD', val: 1_416, filed: '2018-11-23' }),
      fy(2018, { unit: 'USD', val: 1_584, filed: '2018-11-23' }),
      fy(2017, { unit: 'ZAR', val: 19_494, filed: '2019-10-24' }),
      fy(2018, { unit: 'ZAR', val: 20_452, filed: '2020-10-29' }),
      fy(2019, { unit: 'ZAR', val: 26_912, filed: '2021-10-29' }),
    ]);
    expect([...resolved].map(([frame, u]) => [frame, u.val, u.unit])).toEqual([
      ['CY2017', 19_494, 'ZAR'],
      ['CY2018', 20_452, 'ZAR'],
      ['CY2019', 26_912, 'ZAR'],
    ]);
  });

  it('takes the unit of the newest value over the unit with more periods', () => {
    // Prudential plc moved its presentation currency from GBP to USD.
    const resolved = resolveFrameSeries([
      ...[2015, 2016, 2017, 2018].map((year) =>
        unit({ frame: `CY${year}`, end: `${year}-12-31`, unit: 'GBP', filed: '2019-03-14' }),
      ),
      ...[2017, 2018, 2019].map((year) =>
        unit({ frame: `CY${year}`, end: `${year}-12-31`, unit: 'USD', filed: '2019-03-01' }),
      ),
    ]);
    expect([...resolved.keys()]).toEqual(['CY2017', 'CY2018', 'CY2019']);
    expect(new Set([...resolved.values()].map((u) => u.unit))).toEqual(new Set(['USD']));
  });

  it('breaks a tie on the newest value by the number of framed periods', () => {
    // A 20-F's USD convenience translation covers fewer years than the CNY series.
    const resolved = resolveFrameSeries([
      ...[2023, 2024, 2025].map((year) =>
        unit({ frame: `CY${year}`, end: `${year}-03-31`, unit: 'CNY', val: year }),
      ),
      ...[2024, 2025].map((year) =>
        unit({ frame: `CY${year}`, end: `${year}-03-31`, unit: 'USD', filed: '2026-01-01' }),
      ),
    ]);
    expect([...resolved.values()].map((u) => [u.frame, u.unit])).toEqual([
      ['CY2023', 'CNY'],
      ['CY2024', 'CNY'],
      ['CY2025', 'CNY'],
    ]);
  });

  it('breaks a full tie alphabetically, whatever the payload order or filing date', () => {
    // SAP's AverageForeignExchangeRate: every pair framed for the same years.
    const resolved = resolveFrameSeries([
      unit({ frame: 'CY2025', end: '2025-12-31', unit: 'USD/EUR', val: 1.13, filed: '2026-03-01' }),
      unit({ frame: 'CY2025', end: '2025-12-31', unit: 'AUD/EUR', val: 1.75, filed: '2026-02-01' }),
    ]);
    expect(resolved.get('CY2025')).toMatchObject({ unit: 'AUD/EUR', val: 1.75 });
  });

  it('resolves a tag reported under one unit exactly as before', () => {
    const units = [
      unit({ frame: 'CY2024', val: 100, filed: '2024-11-01' }),
      unit({ frame: 'CY2024', val: 200, filed: '2025-01-15' }),
      unit({ frame: 'CY2023', end: '2023-09-30', val: 90, tagIndex: 1 }),
    ];
    expect([...resolveFrameSeries(units)].map(([frame, u]) => [frame, u.val])).toEqual([
      ['CY2024', 200],
      ['CY2023', 90],
    ]);
  });

  it('returns an empty map when no unit carries a frame', () => {
    expect(resolveFrameSeries([unit({ unit: 'USD' }), unit({ unit: 'EUR' })]).size).toBe(0);
  });
});

describe('resolveFrameSeriesByUnit (#146)', () => {
  const FY2021 = { start: '2021-01-01', end: '2021-12-31' };

  it('resolves every unit key on its own, a unit with no frame included', () => {
    const byUnit = resolveFrameSeriesByUnit([
      unit({ frame: 'CY2024', unit: 'USD', val: 1 }),
      unit({ frame: 'CY2024', unit: 'EUR', val: 2 }),
      unit({ unit: 'pure', val: 3 }), // no frame
    ]);
    expect([...byUnit.keys()]).toEqual(['USD', 'EUR', 'pure']);
    expect(byUnit.get('USD')?.get('CY2024')?.val).toBe(1);
    expect(byUnit.get('EUR')?.get('CY2024')?.val).toBe(2);
    expect(byUnit.get('pure')?.size).toBe(0);
  });

  it('applies tag priority inside each unit, so a lower tag fills that unit’s gaps only', () => {
    const byUnit = resolveFrameSeriesByUnit([
      unit({ frame: 'CY2024', unit: 'USD', val: 10, tagIndex: 0 }),
      unit({ frame: 'CY2024', unit: 'USD', val: 11, tagIndex: 1 }),
      unit({ frame: 'CY2023', end: '2023-09-30', unit: 'EUR', val: 12, tagIndex: 1 }),
    ]);
    expect(byUnit.get('USD')?.get('CY2024')).toMatchObject({ val: 10, tag: 'Tag0' });
    expect([...(byUnit.get('USD')?.keys() ?? [])]).toEqual(['CY2024']);
    expect(byUnit.get('EUR')?.get('CY2023')).toMatchObject({ val: 12, tag: 'Tag1' });
  });

  it('keeps the proxy-holder twin inside the holder’s own unit', () => {
    const byUnit = resolveFrameSeriesByUnit([
      unit({ ...FY2021, form: 'DEF 14A', frame: 'CY2021', filed: '2026-04-08', val: 1 }),
      unit({ ...FY2021, unit: 'EUR', form: '10-K', frame: 'CY2021', filed: '2022-02-25', val: 2 }),
    ]);
    // No USD twin: the proxy value stands, never borrowed from the EUR 10-K.
    expect(byUnit.get('USD')?.get('CY2021')).toMatchObject({ form: 'DEF 14A', val: 1 });
    expect(byUnit.get('EUR')?.get('CY2021')).toMatchObject({ form: '10-K', val: 2 });
  });

  it('drops a coverage loser’s units along with the tag', () => {
    const byUnit = resolveFrameSeriesByUnit(
      [
        unit({ frame: 'CY2024', unit: 'EUR', tagIndex: 0 }),
        unit({ frame: 'CY2023', end: '2023-09-30', unit: 'EUR', tagIndex: 1 }),
        unit({ frame: 'CY2024', unit: 'EUR', tagIndex: 1 }),
        unit({ frame: 'CY2024', unit: 'USD', tagIndex: 0 }),
      ],
      'coverage',
    );
    expect([...byUnit.keys()]).toEqual(['EUR']);
    expect([...(byUnit.get('EUR')?.values() ?? [])].map((u) => u.tag)).toEqual(['Tag1', 'Tag1']);
  });
});

describe('rankSeriesUnits (#146)', () => {
  const series = (...frames: Array<[string, string]>) =>
    new Map(frames.map(([frame, end]) => [frame, { ...unit({ end }), frame }]));

  it('orders units by newest value, then framed periods, then name, leaving out empty ones', () => {
    const ranked = rankSeriesUnits(
      new Map([
        ['USD', series(['CY2024', '2024-12-31'])],
        ['pure', new Map()],
        ['JPY', series(['CY2025', '2025-12-31'])],
        ['EUR', series(['CY2024', '2024-12-31'], ['CY2023', '2023-12-31'])],
        ['AUD', series(['CY2024', '2024-12-31'])],
      ]),
    );
    expect(ranked).toEqual(['JPY', 'EUR', 'AUD', 'USD']);
  });

  it('returns no unit when nothing carried a frame', () => {
    expect(rankSeriesUnits(new Map([['USD', new Map()]]))).toEqual([]);
  });

  it('ranks year-to-date series by the same rule (#284)', () => {
    const byUnit = resolveYtdSeriesByUnit([
      unit({ ...span('2024-01-01', 181), form: '10-Q', unit: 'USD' }),
      unit({ ...span('2025-01-01', 180), form: '10-Q', unit: 'EUR' }),
    ]);
    expect(rankSeriesUnits(byUnit)).toEqual(['EUR', 'USD']);
  });
});

/** `{ start, end }` for a duration of `days` from `start`. */
function span(start: string, days: number): { start: string; end: string } {
  const end = new Date(Date.parse(start) + days * 86_400_000).toISOString().slice(0, 10);
  return { start, end };
}

describe('isYearToDate (#284)', () => {
  /**
   * SEC frames 91 ± 30 days as a quarter and 365 ± 30 as a year, so the band is
   * what neither can be. Inside it sit every fiscal calendar's year-to-date
   * lengths: Costco's 24 and 36 weeks (167, 251, 252), calendar halves and nine
   * months (180, 181, 272, 273), June-year-end Microsoft's (183, 274), and the
   * 53-week years of Apple and Intel (188, 279); 205 is a lone mis-tagged fact.
   */
  it.each([122, 167, 180, 181, 183, 188, 205, 251, 252, 272, 273, 274, 279, 334])(
    'takes a %i-day interim duration',
    (days) => {
      expect(isYearToDate({ ...unit({ form: '10-Q' }), ...span('2024-09-01', days) })).toBe(true);
    },
  );

  it.each([61, 89, 109, 121, 335, 364, 371])(
    'leaves out a %i-day duration, one SEC would frame as a quarter or a year or none',
    (days) => {
      expect(isYearToDate({ ...unit({ form: '10-Q' }), ...span('2024-09-01', days) })).toBe(false);
    },
  );

  it.each(['10-Q', '10-Q/A', '10-QT', '10-QT/A', '6-K', '6-K/A'])(
    'takes a half-year from a %s',
    (form) => {
      expect(isYearToDate({ ...unit({ form }), ...span('2025-01-01', 180) })).toBe(true);
    },
  );

  it.each(['10-K', '10-K/A', '10-KT', '20-F', '40-F', '8-K', 'DEF 14A', 'S-1'])(
    'leaves out a half-year from a %s',
    (form) => {
      expect(isYearToDate({ ...unit({ form }), ...span('2025-01-01', 180) })).toBe(false);
    },
  );

  it('leaves out an instant', () => {
    expect(isYearToDate(unit({ form: '10-Q', end: '2025-06-30' }))).toBe(false);
  });
});

describe('resolveYtdSeriesByUnit (#284)', () => {
  const H1_2025 = { start: '2025-01-01', end: '2025-06-30' };
  const NINE_2025 = { start: '2025-01-01', end: '2025-09-30' };
  const q = (overrides: Partial<TagPrioritizedUnit>) =>
    unit({ form: '10-Q', fp: 'Q2', ...overrides });

  it('keys each value by its interval, the latest filing of one tag winning', () => {
    const byUnit = resolveYtdSeriesByUnit([
      q({ ...H1_2025, val: 4_696, fy: 2025, filed: '2025-07-24', accn: 'fy25' }),
      q({ ...H1_2025, val: 4_696, fy: 2026, filed: '2026-07-23', accn: 'fy26' }),
      q({ ...NINE_2025, val: 10_934, fp: 'Q3', filed: '2025-10-23', accn: 'q3' }),
    ]);
    const usd = byUnit.get('USD');
    expect([...(usd?.keys() ?? [])]).toEqual(['2025-01-01/2025-06-30', '2025-01-01/2025-09-30']);
    expect(usd?.get('2025-01-01/2025-06-30')).toEqual({
      ...H1_2025,
      accn: 'fy26',
      filed: '2026-07-23',
      form: '10-Q',
      fp: 'Q2',
      fy: 2026,
      period: '2025-01-01/2025-06-30',
      tag: 'Tag0',
      unit: 'USD',
      val: 4_696,
    });
  });

  it('keeps a restatement’s later value, not the original', () => {
    const byUnit = resolveYtdSeriesByUnit([
      q({ ...H1_2025, val: 100, filed: '2025-07-24' }),
      q({ ...H1_2025, val: 120, filed: '2026-07-23' }),
    ]);
    expect(byUnit.get('USD')?.get('2025-01-01/2025-06-30')?.val).toBe(120);
  });

  it('reads the ladder per interval: the leader wins a shared one, a lower tag fills the rest', () => {
    // Apple's capex: two intervals under both tags, one only under the successor.
    const byUnit = resolveYtdSeriesByUnit([
      q({ start: '2013-09-29', end: '2014-03-29', val: 3_367, tagIndex: 0, filed: '2014-04-24' }),
      q({ start: '2013-09-29', end: '2014-03-29', val: 3_400, tagIndex: 1, filed: '2015-04-28' }),
      q({ start: '2013-09-29', end: '2014-06-28', val: 5_745, tagIndex: 1, filed: '2014-07-23' }),
      q({ start: '2013-09-29', end: '2014-06-28', val: 5_745, tagIndex: 0, filed: '2014-07-23' }),
      q({ start: '2016-09-25', end: '2017-04-01', val: 6_300, tagIndex: 1, filed: '2017-05-03' }),
    ]);
    expect([...(byUnit.get('USD')?.values() ?? [])].map((u) => [u.period, u.val, u.tag])).toEqual([
      ['2013-09-29/2014-03-29', 3_367, 'Tag0'],
      ['2013-09-29/2014-06-28', 5_745, 'Tag0'],
      ['2016-09-25/2017-04-01', 6_300, 'Tag1'],
    ]);
  });

  it('reads only the frame-ranked winner under coverage, whatever the losers hold', () => {
    const byUnit = resolveYtdSeriesByUnit(
      [
        // Tag1 covers more standard periods; Tag0 holds more year-to-date intervals.
        unit({ frame: 'CY2024', end: '2024-12-31', tagIndex: 1 }),
        unit({ frame: 'CY2023', end: '2023-12-31', tagIndex: 1 }),
        unit({ frame: 'CY2024', end: '2024-12-31', tagIndex: 0 }),
        q({ ...H1_2025, val: 1, tagIndex: 0 }),
        q({ ...NINE_2025, val: 2, tagIndex: 0 }),
        q({ ...H1_2025, val: 3, tagIndex: 1 }),
      ],
      'coverage',
    );
    expect([...(byUnit.get('USD')?.values() ?? [])].map((u) => [u.period, u.val])).toEqual([
      ['2025-01-01/2025-06-30', 3],
    ]);
  });

  it('resolves every unit key on its own, a unit with no year-to-date value included', () => {
    const byUnit = resolveYtdSeriesByUnit([
      q({ ...H1_2025, unit: 'USD', val: 1 }),
      q({ ...H1_2025, unit: 'EUR', val: 2 }),
      unit({ frame: 'CY2024', end: '2024-12-31', unit: 'JPY' }),
    ]);
    expect([...byUnit.keys()]).toEqual(['USD', 'EUR', 'JPY']);
    expect(byUnit.get('EUR')?.get('2025-01-01/2025-06-30')?.val).toBe(2);
    expect(byUnit.get('JPY')?.size).toBe(0);
  });

  it('leaves out quarter- and year-long copies, annual-report durations, and instants', () => {
    const byUnit = resolveYtdSeriesByUnit([
      q({ start: '2025-01-01', end: '2025-03-31' }),
      q({ start: '2025-04-01', end: '2026-03-31' }),
      unit({ ...H1_2025, form: '10-K' }),
      q({ end: '2025-06-30' }),
    ]);
    expect(byUnit.get('USD')?.size).toBe(0);
  });
});

describe('isQuarterlyForm (#142)', () => {
  it.each(['10-Q', '10-Q/A', '10-QT', '10-QT/A'])('treats %s as a quarterly report', (form) => {
    expect(isQuarterlyForm(form)).toBe(true);
  });
  it.each(['10-K', '10-KT', '8-K', 'DEF 14A', '20-F', '6-K'])(
    'treats %s as another form',
    (form) => {
      expect(isQuarterlyForm(form)).toBe(false);
    },
  );
});

describe('preferredTagIndex', () => {
  it('returns the lowest declared index under priority selection', () => {
    expect(
      preferredTagIndex([
        unit({ frame: 'CY2024', tagIndex: 2 }),
        unit({ frame: 'CY2023', tagIndex: 1 }),
      ]),
    ).toBe(1);
  });

  it('returns the widest-covering index under coverage selection', () => {
    expect(
      preferredTagIndex(
        [
          unit({ frame: 'CY2024', tagIndex: 0 }),
          unit({ frame: 'CY2024', tagIndex: 1 }),
          unit({ frame: 'CY2023', tagIndex: 1 }),
        ],
        'coverage',
      ),
    ).toBe(1);
  });

  it('ranks a tag with no standard periods last rather than dropping it', () => {
    expect(
      preferredTagIndex(
        [unit({ tagIndex: 0 }), unit({ frame: 'CY2024', tagIndex: 1 })],
        'coverage',
      ),
    ).toBe(1);
  });

  it('returns undefined when no tag reported anything', () => {
    expect(preferredTagIndex([], 'coverage')).toBeUndefined();
  });
});

describe('matchesPeriodType', () => {
  it('matches annual against full-year duration frames only', () => {
    expect(matchesPeriodType('CY2024', 'annual')).toBe(true);
    expect(matchesPeriodType('CY2024Q2', 'annual')).toBe(false);
    expect(matchesPeriodType('CY2024Q2I', 'annual')).toBe(false);
  });

  it('matches quarterly against both duration and instant quarter frames', () => {
    expect(matchesPeriodType('CY2024Q2', 'quarterly')).toBe(true);
    expect(matchesPeriodType('CY2024Q2I', 'quarterly')).toBe(true);
    expect(matchesPeriodType('CY2024', 'quarterly')).toBe(false);
  });

  it('matches everything under all', () => {
    for (const frame of ['CY2024', 'CY2024Q2', 'CY2024Q2I']) {
      expect(matchesPeriodType(frame, 'all')).toBe(true);
    }
  });
});

const facts: CompanyFactsResponse = {
  cik: 320193,
  entityName: 'Apple Inc.',
  facts: {
    'us-gaap': {
      Revenues: {
        label: 'Revenues',
        description: 'Total revenue',
        units: {
          USD: [
            unit({ frame: 'CY2023', end: '2023-09-30', val: 383285 }),
            unit({ frame: 'CY2024', end: '2024-09-28', val: 391035 }),
          ].map(({ tagIndex: _t, ...u }) => u),
        },
      },
      SalesRevenueNet: {
        label: 'Sales Revenue, Net',
        units: {
          USD: [unit({ frame: 'CY2024', end: '2024-09-28', val: 1 })].map(
            ({ tagIndex: _t, ...u }) => u,
          ),
        },
      },
    },
  },
};

describe('seriesFromCompanyFacts', () => {
  it('resolves the first reporting tag and sorts newest first', () => {
    const resolved = seriesFromCompanyFacts(facts, 'us-gaap', ['Revenues', 'SalesRevenueNet']);
    expect(resolved?.tag).toBe('Revenues');
    expect(resolved?.label).toBe('Revenues');
    expect(resolved?.description).toBe('Total revenue');
    expect(resolved?.unit).toBe('USD');
    expect(resolved?.series.map((s) => s.frame)).toEqual(['CY2024', 'CY2023']);
  });

  it('applies tag priority across tags sharing a frame', () => {
    const resolved = seriesFromCompanyFacts(facts, 'us-gaap', ['Revenues', 'SalesRevenueNet']);
    // Both tags report CY2024; index 0 (Revenues) must win.
    expect(resolved?.series.find((s) => s.frame === 'CY2024')?.val).toBe(391035);
  });

  it('skips a leading tag the filer does not report and records every tag tried', () => {
    const resolved = seriesFromCompanyFacts(facts, 'us-gaap', ['NotReported', 'Revenues']);
    expect(resolved?.tag).toBe('Revenues');
    expect(resolved?.tagsTried).toEqual(['NotReported', 'Revenues']);
  });

  it('returns undefined for an unknown taxonomy', () => {
    expect(seriesFromCompanyFacts(facts, 'ifrs-full', ['Revenue'])).toBeUndefined();
  });

  it('lists every value under the tags as filed, each naming its tag, position, and unit', () => {
    const payload: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          Leader: {
            label: 'Leader',
            units: { USD: [fact({ val: 1 })], EUR: [fact({ frame: 'CY2024', val: 2 })] },
          },
          Fallback: { label: 'Fallback', units: { USD: [fact({ val: 3 })] } },
        },
      },
    };
    const listed = companyFactsUnits(payload, 'us-gaap', ['Leader', 'NotReported', 'Fallback']);
    expect(listed.map(({ tag, tagIndex, unit: key, val }) => [tag, tagIndex, key, val])).toEqual([
      ['Leader', 0, 'USD', 1],
      ['Leader', 0, 'EUR', 2],
      ['Fallback', 2, 'USD', 3],
    ]);
    expect(companyFactsUnits(payload, 'ifrs-full', ['Leader'])).toEqual([]);
  });

  it('lets a lower tag fill the frames the leader does not report (priority ladder)', () => {
    const ladder: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          Revenues: {
            label: 'Revenues',
            units: { USD: [unit({ frame: 'CY2024', end: '2024-12-31', val: 500 })] },
          },
          SalesRevenueNet: {
            label: 'Sales Revenue, Net',
            units: {
              USD: [
                unit({ frame: 'CY2023', end: '2023-12-31', val: 400 }),
                unit({ frame: 'CY2024', end: '2024-12-31', val: 499 }),
              ],
            },
          },
        },
      },
    };
    const resolved = seriesFromCompanyFacts(ladder, 'us-gaap', ['Revenues', 'SalesRevenueNet']);
    expect(resolved?.series.map((s) => [s.frame, s.val])).toEqual([
      ['CY2024', 500],
      ['CY2023', 400],
    ]);
  });

  it('resolves a proxy-held annual frame to the 10-K fact (#123)', () => {
    const proxyHeld: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          NetIncomeLoss: {
            label: 'Net Income (Loss) Attributable to Parent',
            units: {
              USD: [
                unit({
                  start: '2021-01-01',
                  end: '2021-12-31',
                  accn: '0001193125-26-147704',
                  filed: '2026-04-08',
                  form: 'DEF 14A',
                  frame: 'CY2021',
                  val: 12_345_000_000,
                }),
                unit({
                  start: '2021-01-01',
                  end: '2021-12-31',
                  accn: '0000310158-22-000010',
                  filed: '2022-02-25',
                  form: '10-K',
                  val: 13_049_000_000,
                }),
              ],
            },
          },
        },
      },
    };
    const resolved = seriesFromCompanyFacts(proxyHeld, 'us-gaap', ['NetIncomeLoss']);
    expect(resolved?.series[0]).toMatchObject({
      frame: 'CY2021',
      form: '10-K',
      accn: '0000310158-22-000010',
      val: 13_049_000_000,
    });
  });

  it('names each value’s tag and lets the line follow the newest value (#125)', () => {
    /** NVIDIA's capex shape: the PP&E tag stops in 2020, the successor runs on. */
    const successor: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          PaymentsToAcquirePropertyPlantAndEquipment: {
            label: 'Payments to Acquire Property, Plant, and Equipment',
            description: 'PP&E only.',
            units: {
              USD: [
                unit({ frame: 'CY2019', end: '2020-01-26', val: 489_000_000 }),
                unit({ frame: 'CY2020', end: '2021-01-31', val: 1_128_000_000 }),
              ],
            },
          },
          PaymentsToAcquireProductiveAssets: {
            label: 'Payments to Acquire Productive Assets',
            description: 'Capex, software, and other intangibles.',
            units: {
              USD: [
                unit({ frame: 'CY2020', end: '2021-01-31', val: 1_130_000_000 }),
                unit({ frame: 'CY2025', end: '2026-01-25', val: 6_042_000_000 }),
              ],
            },
          },
        },
      },
    };
    const resolved = seriesFromCompanyFacts(successor, 'us-gaap', [
      'PaymentsToAcquirePropertyPlantAndEquipment',
      'PaymentsToAcquireProductiveAssets',
    ]);
    expect(resolved?.series.map((s) => [s.frame, s.val, s.tag])).toEqual([
      ['CY2025', 6_042_000_000, 'PaymentsToAcquireProductiveAssets'],
      ['CY2020', 1_128_000_000, 'PaymentsToAcquirePropertyPlantAndEquipment'],
      ['CY2019', 489_000_000, 'PaymentsToAcquirePropertyPlantAndEquipment'],
    ]);
    expect(resolved).toMatchObject({
      tag: 'PaymentsToAcquireProductiveAssets',
      label: 'Payments to Acquire Productive Assets',
      description: 'Capex, software, and other intangibles.',
      unit: 'USD',
    });
  });

  it('leaves the label empty when SEC serves the tag without one, never the raw tag', () => {
    const unlabeled: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          InterestExpenseNonoperating: {
            units: { USD: [unit({ frame: 'CY2025', end: '2025-12-31', val: 259 })] },
          },
        },
      },
    };
    const resolved = seriesFromCompanyFacts(unlabeled, 'us-gaap', ['InterestExpenseNonoperating']);
    expect(resolved?.tag).toBe('InterestExpenseNonoperating');
    expect(resolved?.label).toBe('');
  });

  it('reads a tag framed under two unit keys as one unit, never the later filing per frame (#146)', () => {
    // SAP's shape: PP&E framed in EUR (the reporting currency) and, for one
    // year, in a USD convenience translation filed after the EUR fact. Frames
    // compete within one unit, so the later USD filing no longer takes CY2017Q4I.
    const twoUnits: CompanyFactsResponse = {
      facts: {
        'ifrs-full': {
          PropertyPlantAndEquipment: {
            label: 'Property, plant and equipment',
            units: {
              EUR: [
                unit({ frame: 'CY2016Q4I', end: '2016-12-31', filed: '2018-02-28', val: 2_580 }),
                unit({ frame: 'CY2017Q4I', end: '2017-12-31', filed: '2018-02-28', val: 2_967 }),
              ],
              USD: [
                unit({ frame: 'CY2017Q4I', end: '2017-12-31', filed: '2019-02-28', val: 3_567 }),
              ],
            },
          },
        },
      },
    };
    const resolved = seriesFromCompanyFacts(twoUnits, 'ifrs-full', ['PropertyPlantAndEquipment']);
    expect(resolved?.series.map((s) => [s.frame, s.val, s.unit])).toEqual([
      ['CY2017Q4I', 2_967, 'EUR'],
      ['CY2016Q4I', 2_580, 'EUR'],
    ]);
    expect(resolved?.unit).toBe('EUR');
  });

  it('returns undefined when no candidate tag is reported', () => {
    expect(seriesFromCompanyFacts(facts, 'us-gaap', ['Goodwill'])).toBeUndefined();
  });

  it('describes the series by the winning tag, not the first one present (#101)', () => {
    // SalesRevenueNet covers one period against Revenues' two, so under coverage
    // the declared leader loses and the label/unit must follow the winner.
    const wide: CompanyFactsResponse = {
      ...facts,
      facts: {
        'us-gaap': {
          SalesRevenueNet: facts.facts['us-gaap']?.Revenues as never,
          Revenues: facts.facts['us-gaap']?.SalesRevenueNet as never,
        },
      },
    };
    const resolved = seriesFromCompanyFacts(
      wide,
      'us-gaap',
      ['Revenues', 'SalesRevenueNet'],
      'coverage',
    );
    expect(resolved?.tag).toBe('SalesRevenueNet');
    expect(resolved?.label).toBe('Revenues');
    expect(resolved?.series.map((s) => s.frame)).toEqual(['CY2024', 'CY2023']);
    expect(resolved?.tagsTried).toEqual(['Revenues', 'SalesRevenueNet']);
  });
});

describe('newestReportedPeriod (#102)', () => {
  it('returns the newest standard period the filer reports across the catalog', () => {
    expect(newestReportedPeriod(facts, 'us-gaap')).toBe('2024-09-28');
  });

  it('returns an empty string when the filer reports nothing under the taxonomy', () => {
    expect(newestReportedPeriod(facts, 'ifrs-full')).toBe('');
  });

  it('ignores the dei cover-page namespace', () => {
    /**
     * Toyota's shape: the us-gaap statements stop years back after a migration
     * to IFRS while the cover page keeps filing. Counting `dei` would put every
     * us-gaap line behind a cover-page date and flag the whole profile at once.
     */
    const migrated: CompanyFactsResponse = {
      ...facts,
      facts: {
        ...facts.facts,
        dei: {
          EntityCommonStockSharesOutstanding: {
            label: 'Entity Common Stock, Shares Outstanding',
            units: {
              shares: [unit({ frame: 'CY2026Q1I', end: '2026-03-31', val: 100 })].map(
                ({ tagIndex: _t, ...u }) => u,
              ),
            },
          },
        },
      },
    };
    expect(newestReportedPeriod(migrated, 'us-gaap')).toBe('2024-09-28');
  });

  it('ignores values carrying no standard calendar frame', () => {
    const unframedOnly: CompanyFactsResponse = {
      ...facts,
      facts: {
        'us-gaap': {
          Revenues: {
            label: 'Revenues',
            units: { USD: [{ ...unit({ end: '2030-01-01' }), tagIndex: undefined } as never] },
          },
        },
      },
    };
    expect(newestReportedPeriod(unframedOnly, 'us-gaap')).toBe('');
  });
});

const framed = (frame: string, end: string): FramedUnit => ({ ...unit({ end }), frame });

/** A nine-month year-to-date value, which SEC frames under no period (#284). */
const ytdNewest: YtdUnit = {
  ...unit({ start: '2026-01-01', end: '2026-09-30', form: '10-Q', fp: 'Q3' }),
  start: '2026-01-01',
  period: '2026-01-01/2026-09-30',
};

/** A period end that is current relative to any reference used below. */
const CURRENT = framed('CY2024', '2024-12-31');

describe('seriesStalenessCaveats — retired tag (#98)', () => {
  it('flags a tag whose taxonomy label carries SEC’s retirement stamp', () => {
    const caveats = seriesStalenessCaveats(
      'SalesRevenueGoodsNet',
      'Sales Revenue, Goods, Net (Deprecated 2018-01-31)',
      CURRENT,
      { date: '2025-06-30', kind: 'current-date' },
    );
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('SalesRevenueGoodsNet');
    expect(caveats[0]).toContain('2018-01-31');
    expect(caveats[0]).toContain('secedgar_search_concepts');
  });

  it('generalizes past the revenue pair to any retired tag', () => {
    // cogs carries the same shape: CostOfGoodsSold is its lowest-priority
    // fallback and was retired on the same date.
    expect(
      seriesStalenessCaveats(
        'CostOfGoodsSold',
        'Cost of Goods Sold (Deprecated 2018-01-31)',
        CURRENT,
        {
          date: '2025-06-30',
          kind: 'current-date',
        },
      ),
    ).toHaveLength(1);
  });

  it('stays silent for a current tag reporting through the reference', () => {
    expect(
      seriesStalenessCaveats(
        'RevenueFromContractWithCustomerIncludingAssessedTax',
        'Revenue from Contract with Customer, Including Assessed Tax',
        CURRENT,
        { date: '2025-06-30', kind: 'current-date' },
      ),
    ).toEqual([]);
  });

  it('does not fire on an unrelated mention of the word', () => {
    // The signal is SEC's parenthesized stamp with a date, not the bare word.
    expect(
      seriesStalenessCaveats('SomeTag', 'Deprecated Plan Obligations, Net', CURRENT, {
        date: '2025-06-30',
        kind: 'current-date',
      }),
    ).toEqual([]);
  });
});

describe('seriesStalenessCaveats — current tag whose series stops (#102)', () => {
  const STOPPED = framed('CY2022', '2022-12-31');

  it('flags a current tag two full years behind the filer’s newest reported period', () => {
    const caveats = seriesStalenessCaveats(
      'ExpenseFromSharebasedPaymentTransactionsWithEmployees',
      'Expense from share-based payment transactions with employees',
      STOPPED,
      { date: '2025-12-31', kind: 'reported-period' },
    );
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('CY2022');
    expect(caveats[0]).toContain('2022-12-31');
    expect(caveats[0]).toContain('3.0 years');
    expect(caveats[0]).toContain('the newest period this filer reports (ending 2025-12-31)');
    expect(caveats[0]).toContain('is a current tag');
    // The caller already holds the whole profile, so it is not sent back to it.
    expect(caveats[0]).not.toContain('secedgar_get_snapshot');
    expect(caveats[0]).toContain('secedgar_search_concepts');
  });

  it('names today when that is the only reference available', () => {
    const caveats = seriesStalenessCaveats('Revenues', 'Revenues', STOPPED, {
      date: '2026-07-26',
      kind: 'current-date',
    });
    expect(caveats[0]).toContain('today (2026-07-26)');
    // A single-concept read has no filer-wide view, so the snapshot is the step up.
    expect(caveats[0]).toContain('secedgar_get_snapshot');
  });

  it('fires exactly at the two-year floor and stays silent one day short', () => {
    // 2022-12-31 + 730 days = 2024-12-30.
    expect(
      seriesStalenessCaveats('Revenues', 'Revenues', STOPPED, {
        date: '2024-12-30',
        kind: 'reported-period',
      }),
    ).toHaveLength(1);
    expect(
      seriesStalenessCaveats('Revenues', 'Revenues', STOPPED, {
        date: '2024-12-29',
        kind: 'reported-period',
      }),
    ).toEqual([]);
  });

  it('stays silent for a filer one fiscal year plus a filing window behind', () => {
    // The floor has to clear this: a 20-F filer's newest annual period sits a
    // year back until the next report lands, four months after year end.
    expect(
      seriesStalenessCaveats('Revenue', 'Revenue', framed('CY2024', '2024-12-31'), {
        date: '2026-04-29',
        kind: 'current-date',
      }),
    ).toEqual([]);
  });

  it('stays silent when the reference precedes the series', () => {
    expect(
      seriesStalenessCaveats('Revenues', 'Revenues', framed('CY2025', '2025-12-31'), {
        date: '2024-01-01',
        kind: 'reported-period',
      }),
    ).toEqual([]);
  });

  it('stays silent when the series carries no standard period at all', () => {
    expect(
      seriesStalenessCaveats('Revenues', 'Revenues', undefined, {
        date: '2026-07-26',
        kind: 'current-date',
      }),
    ).toEqual([]);
  });

  it('names a year-to-date newest value by its interval (#284)', () => {
    const [caveat] = seriesStalenessCaveats('Revenues', 'Revenues', ytdNewest, {
      date: '2030-01-01',
      kind: 'current-date',
    });
    expect(caveat).toContain(
      'This series ends at 2026-01-01/2026-09-30, period ending 2026-09-30 — 3.3 years before today (2030-01-01).',
    );
  });

  it('reports a retired tag once, not twice in different words', () => {
    // Both causes apply — the tag is retired AND the series stopped eight years
    // back. The retirement stamp names the concrete cause, so it wins alone.
    const caveats = seriesStalenessCaveats(
      'SalesRevenueGoodsNet',
      'Sales Revenue, Goods, Net (Deprecated 2018-01-31)',
      framed('CY2017', '2017-12-31'),
      { date: '2026-07-26', kind: 'current-date' },
    );
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('retired from the taxonomy');
    expect(caveats[0]).not.toContain('is a current tag');
  });
});

const PROFIT_LOSS_NOTE =
  'Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total.';

describe('relatedTagsFor (#258)', () => {
  it('gives a catalog name its related tags under us-gaap', () => {
    expect(relatedTagsFor('net_income', 'us-gaap')).toEqual([
      { tag: 'ProfitLoss', note: PROFIT_LOSS_NOTE },
    ]);
    expect(relatedTagsFor('equity', 'us-gaap').map((r) => r.tag)).toEqual([
      'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest',
    ]);
  });

  it('gives none under ifrs-full or dei, whose reads never take a us-gaap element', () => {
    expect(relatedTagsFor('net_income', 'ifrs-full')).toEqual([]);
    expect(relatedTagsFor('net_income', 'dei')).toEqual([]);
  });

  it('gives a raw tag none', () => {
    expect(relatedTagsFor('NetIncomeLoss', 'us-gaap')).toEqual([]);
  });

  it('gives each entry its tag and note alone, whatever else the catalog marks (#319)', () => {
    for (const concept of ['notes_payable', 'intangible_assets', 'net_income']) {
      const related = relatedTagsFor(concept, 'us-gaap');
      expect(related.length, concept).toBeGreaterThan(0);
      for (const entry of related) expect(Object.keys(entry).sort()).toEqual(['note', 'tag']);
    }
  });
});

describe('totalPartsFor (#319)', () => {
  it('gives the two parts of a concept whose related tags add up to its total', () => {
    expect(totalPartsFor('notes_payable', 'us-gaap')).toEqual([
      'LongTermNotesPayable',
      'NotesPayableCurrent',
    ]);
    expect(totalPartsFor('intangible_assets', 'us-gaap')).toEqual([
      'FiniteLivedIntangibleAssetsNet',
      'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
    ]);
  });

  it('gives none for a concept whose related tag is another definition, a raw tag, or another taxonomy', () => {
    for (const concept of ['net_income', 'cash', 'debt', 'equity', 'ppe_net', 'revenue']) {
      expect(totalPartsFor(concept, 'us-gaap'), concept).toEqual([]);
    }
    expect(totalPartsFor('NotesPayable', 'us-gaap')).toEqual([]);
    expect(totalPartsFor('notes_payable', 'ifrs-full')).toEqual([]);
    expect(totalPartsFor('intangible_assets', 'ifrs-full')).toEqual([]);
  });
});

describe('relatedTagReadings (#258)', () => {
  const FY2021 = { start: '2021-01-01', end: '2021-12-31' };
  const fxTag =
    'EffectOfExchangeRateOnCashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents';
  const payload: CompanyFactsResponse = {
    facts: {
      'us-gaap': {
        // Merck's shape: a DEF 14A holds the CY2021 frame, a later 10-K carries the period.
        ProfitLoss: {
          label: 'Profit Loss',
          units: {
            USD: [
              fact({
                ...FY2021,
                accn: 'proxy',
                filed: '2026-04-08',
                form: 'DEF 14A',
                fp: null,
                frame: 'CY2021',
                fy: null,
                val: 12_345,
              }),
              fact({
                ...FY2021,
                accn: 'ten-k',
                filed: '2024-02-27',
                form: '10-K',
                fp: 'FY',
                fy: 2023,
                val: 13_049,
              }),
            ],
          },
        },
        // Amazon's shape: two of four facts are trailing-twelve-month frames from a 10-Q.
        [fxTag]: { label: 'FX', units: { USD: amazonFxFacts } },
        NetIncomeLoss: {
          label: 'Net Income (Loss)',
          units: {
            USD: [
              fact({
                accn: '0001018724-22-000005',
                start: '2021-01-01',
                end: '2021-12-31',
                filed: '2022-02-04',
                frame: 'CY2021',
              }),
            ],
          },
        },
        UnframedOnly: { label: 'Unframed', units: { USD: [fact({ end: '2026-06-30' })] } },
      },
    },
  };

  it('reads each related tag’s newest value by the series rules: the filer’s own report, no trailing-twelve-month frame', () => {
    const readings = relatedTagReadings(payload, [
      { tag: 'ProfitLoss', note: 'n1' },
      { tag: fxTag, note: 'n2' },
    ]);
    expect(
      readings.map(({ tag, note, newest }) => [tag, note, newest.frame, newest.end, newest.accn]),
    ).toEqual([
      ['ProfitLoss', 'n1', 'CY2021', '2021-12-31', 'ten-k'],
      [fxTag, 'n2', 'CY2022Q1', '2022-03-31', '0001018724-22-000013'],
    ]);
  });

  it('carries the tag’s whole series in every unit, newest first, beside its facts as filed (#342)', () => {
    const twoUnits: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          ProfitLoss: {
            label: 'Profit Loss',
            units: {
              USD: [
                fact({ start: '2021-01-01', end: '2021-12-31', frame: 'CY2021', val: 21 }),
                fact({ start: '2023-01-01', end: '2023-12-31', frame: 'CY2023', val: 23 }),
                fact({ start: '2022-01-01', end: '2022-12-31', val: 22 }),
              ],
              ZAR: [fact({ start: '2022-01-01', end: '2022-12-31', frame: 'CY2022', val: 400 })],
            },
          },
        },
      },
    };
    const [reading] = relatedTagReadings(twoUnits, [{ tag: 'ProfitLoss', note: 'n' }]);
    expect(reading?.newest).toMatchObject({ frame: 'CY2023', unit: 'USD', val: 23 });
    expect(reading?.series.map(({ frame, unit: key, val }) => [frame, key, val])).toEqual([
      ['CY2023', 'USD', 23],
      ['CY2022', 'ZAR', 400],
      ['CY2021', 'USD', 21],
    ]);
    // The unframed 2022 value is among the facts only.
    expect(reading?.facts.map(({ tag, unit: key, val }) => [tag, key, val])).toEqual([
      ['ProfitLoss', 'USD', 21],
      ['ProfitLoss', 'USD', 23],
      ['ProfitLoss', 'USD', 22],
      ['ProfitLoss', 'ZAR', 400],
    ]);
  });

  it('leaves out a tag the filer does not report and one with no framed value', () => {
    expect(
      relatedTagReadings(payload, [
        { tag: 'NotReported', note: 'n' },
        { tag: 'UnframedOnly', note: 'n' },
      ]),
    ).toEqual([]);
  });
});

describe('conceptLineCaveats (#258)', () => {
  const reading = (tag: string, frame: string, end: string): RelatedTagReading => ({
    tag,
    note: PROFIT_LOSS_NOTE,
    facts: [],
    newest: framed(frame, end),
    series: [framed(frame, end)],
  });
  const PROFIT_LOSS = reading('ProfitLoss', 'CY2026Q2', '2026-06-30');
  /** The pointer's close; a quarter the annual default does not return names the period type (#258). */
  const close = (quarter?: string) =>
    `ProfitLoss has a different definition and is never substituted for this concept: ${PROFIT_LOSS_NOTE} Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it${quarter ? ` (period_type "quarterly" reaches ${quarter})` : ''}.`;
  const tail = close('CY2026Q2');

  it('names the related tag when the concept’s own tags hold no standard-period value', () => {
    expect(conceptLineCaveats(undefined, [PROFIT_LOSS])).toEqual([
      `None of this concept’s tags carries a standard-period value for this filer, but it reports ProfitLoss through CY2026Q2 (period ending 2026-06-30). ${tail}`,
    ]);
  });

  it('names it in place of the staleness caveats when the series ends before it', () => {
    expect(
      conceptLineCaveats(framed('CY2024', '2024-12-31'), [PROFIT_LOSS], ['generic staleness']),
    ).toEqual([
      `This series ends at CY2024 (period ending 2024-12-31), but this filer reports ProfitLoss through CY2026Q2 (period ending 2026-06-30). ${tail}`,
    ]);
  });

  it('keeps the staleness caveats, or nothing, when the series reaches every related tag', () => {
    const sameEnd = framed('CY2026Q2', '2026-06-30');
    expect(conceptLineCaveats(sameEnd, [PROFIT_LOSS], ['generic staleness'])).toEqual([
      'generic staleness',
    ]);
    expect(conceptLineCaveats(sameEnd, [PROFIT_LOSS])).toEqual([]);
    expect(conceptLineCaveats(framed('CY2026Q3', '2026-09-30'), [PROFIT_LOSS])).toEqual([]);
    expect(conceptLineCaveats(undefined, [], ['generic staleness'])).toEqual(['generic staleness']);
  });

  it('names the quarterly period type only for a quarter the call it recommends would not return by default', () => {
    // The recommended call defaults to annual whatever the concept's own series ends on: Ford's
    // NetIncomeLoss ends at a quarter, and its ProfitLoss quarter needs period_type to be read.
    // An annual or instant frame is in the annual default.
    expect(
      conceptLineCaveats(framed('CY2025Q2', '2025-06-30'), [PROFIT_LOSS])[0]?.endsWith(tail),
    ).toBe(true);
    expect(
      conceptLineCaveats(framed('CY2024', '2024-12-31'), [
        reading('ProfitLoss', 'CY2025', '2025-12-31'),
      ])[0]?.endsWith(close()),
    ).toBe(true);
    expect(
      conceptLineCaveats(framed('CY2024Q4I', '2024-12-31'), [
        reading('ProfitLoss', 'CY2026Q2I', '2026-06-30'),
      ])[0]?.endsWith(close()),
    ).toBe(true);
    expect(
      conceptLineCaveats(framed('CY2024Q4I', '2024-12-31'), [PROFIT_LOSS])[0]?.endsWith(tail),
    ).toBe(true);
  });

  it('names a year-to-date newest value by its interval, and drops the pointer once it reaches the tag (#284)', () => {
    expect(
      conceptLineCaveats(ytdNewest, [reading('ProfitLoss', 'CY2026Q4', '2026-12-31')]),
    ).toEqual([
      `This series ends at 2026-01-01/2026-09-30 (period ending 2026-09-30), but this filer reports ProfitLoss through CY2026Q4 (period ending 2026-12-31). ${close('CY2026Q4')}`,
    ]);
    expect(conceptLineCaveats(ytdNewest, [PROFIT_LOSS], ['generic staleness'])).toEqual([
      'generic staleness',
    ]);
  });

  it('names every related tag past the series in catalog order, the quarterly reach of each, and no sum for tags that are not parts (#319)', () => {
    const several = (readings: RelatedTagReading[]) =>
      conceptLineCaveats(framed('CY2023', '2023-12-31'), readings, ['generic staleness']);
    const note = PROFIT_LOSS_NOTE;

    expect(
      several([
        reading('EarlierTag', 'CY2025', '2025-12-31'),
        reading('StoppedTag', 'CY2022', '2022-12-31'),
        reading('LaterTag', 'CY2026Q1', '2026-03-31'),
        reading('MiddleTag', 'CY2025Q3', '2025-09-30'),
      ]),
    ).toEqual([
      `This series ends at CY2023 (period ending 2023-12-31), but this filer reports EarlierTag through CY2025 (period ending 2025-12-31), LaterTag through CY2026Q1 (period ending 2026-03-31), and MiddleTag through CY2025Q3 (period ending 2025-09-30). Each has a different definition, and none is substituted for this concept. EarlierTag: ${note} LaterTag: ${note} MiddleTag: ${note} Pass "EarlierTag", "LaterTag", or "MiddleTag" as concept to secedgar_get_financials, or all in concepts to secedgar_compare_companies, to read them (period_type "quarterly" reaches CY2026Q1 for LaterTag and CY2025Q3 for MiddleTag).`,
    ]);
    // With one left past the series, the wording is the single tag's, as before.
    expect(
      several([
        reading('StoppedTag', 'CY2022', '2022-12-31'),
        reading('ProfitLoss', 'CY2026Q2', '2026-06-30'),
      ]),
    ).toEqual([
      `This series ends at CY2023 (period ending 2023-12-31), but this filer reports ProfitLoss through CY2026Q2 (period ending 2026-06-30). ${tail}`,
    ]);
  });
});

/**
 * The two concepts whose related tags are the parts of their total. Sentences are literals:
 * every tool that carries the pointer quotes them from here.
 */
describe('conceptLineCaveats — the parts of a total (#319)', () => {
  const instant = (tag: string, frame: string, end: string): FramedUnit => ({
    ...framed(frame, end),
    tag,
  });
  /** The concept's catalog tags as a filer reports them; a tag given no period is left out. */
  const reported = (
    concept: string,
    newest: Record<string, [frame: string, end: string]>,
  ): RelatedTagReading[] =>
    relatedTagsFor(concept, 'us-gaap').flatMap((related) => {
      const at = newest[related.tag];
      if (!at) return [];
      const last = instant(related.tag, ...at);
      return [{ ...related, facts: [], newest: last, series: [last] }];
    });
  const pointer = (
    concept: string,
    own: FramedUnit | undefined,
    newest: Record<string, [string, string]>,
  ) =>
    conceptLineCaveats(
      own,
      reported(concept, newest),
      ['generic staleness'],
      totalPartsFor(concept, 'us-gaap'),
    );

  const NOTES =
    'Each has a different definition, and none is substituted for this concept. LongTermNotesPayable: Noncurrent notes payable only — excludes current maturities. NotesPayableCurrent: Current notes payable only — excludes noncurrent maturities. The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both. Pass "LongTermNotesPayable" or "NotesPayableCurrent" as concept to secedgar_get_financials, or both in concepts to secedgar_compare_companies, to read them.';

  it('names both parts and their sum when the total holds nothing, the parts ending apart (Oracle)', () => {
    expect(
      pointer('notes_payable', undefined, {
        // The shorter-reaching part leads: catalog order, not recency.
        LongTermNotesPayable: ['CY2026Q2I', '2026-05-31'],
        NotesPayableCurrent: ['CY2026Q3I', '2026-08-31'],
      }),
    ).toEqual([
      `None of this concept’s tags carries a standard-period value for this filer, but it reports LongTermNotesPayable through CY2026Q2I (period ending 2026-05-31) and NotesPayableCurrent through CY2026Q3I (period ending 2026-08-31). ${NOTES}`,
    ]);
  });

  it('names both parts when the total stops while they continue', () => {
    expect(
      pointer('notes_payable', framed('CY2022Q4I', '2022-12-31'), {
        LongTermNotesPayable: ['CY2026Q3I', '2026-09-30'],
        NotesPayableCurrent: ['CY2026Q3I', '2026-09-30'],
      }),
    ).toEqual([
      `This series ends at CY2022Q4I (period ending 2022-12-31), but this filer reports LongTermNotesPayable through CY2026Q3I (period ending 2026-09-30) and NotesPayableCurrent through CY2026Q3I (period ending 2026-09-30). ${NOTES}`,
    ]);
  });

  it('names one part alone, with no sum, when the other is unreported or ends with the total', () => {
    const CURRENT_ONLY =
      'NotesPayableCurrent has a different definition and is never substituted for this concept: Current notes payable only — excludes noncurrent maturities. Pass "NotesPayableCurrent" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it.';
    expect(
      pointer('notes_payable', undefined, { NotesPayableCurrent: ['CY2024Q4I', '2024-11-30'] }),
    ).toEqual([
      `None of this concept’s tags carries a standard-period value for this filer, but it reports NotesPayableCurrent through CY2024Q4I (period ending 2024-11-30). ${CURRENT_ONLY}`,
    ]);
    expect(
      pointer('notes_payable', framed('CY2022Q4I', '2022-12-31'), {
        LongTermNotesPayable: ['CY2022Q4I', '2022-12-31'],
        NotesPayableCurrent: ['CY2024Q4I', '2024-12-31'],
      }),
    ).toEqual([
      `This series ends at CY2022Q4I (period ending 2022-12-31), but this filer reports NotesPayableCurrent through CY2024Q4I (period ending 2024-12-31). ${CURRENT_ONLY}`,
    ]);
  });

  it('names both intangible parts and their sum (PepsiCo)', () => {
    expect(
      pointer('intangible_assets', undefined, {
        FiniteLivedIntangibleAssetsNet: ['CY2024Q4I', '2024-12-28'],
        IndefiniteLivedIntangibleAssetsExcludingGoodwill: ['CY2024Q4I', '2024-12-28'],
      }),
    ).toEqual([
      'None of this concept’s tags carries a standard-period value for this filer, but it reports FiniteLivedIntangibleAssetsNet through CY2024Q4I (period ending 2024-12-28) and IndefiniteLivedIntangibleAssetsExcludingGoodwill through CY2024Q4I (period ending 2024-12-28). Each has a different definition, and none is substituted for this concept. FiniteLivedIntangibleAssetsNet: Finite-lived intangible assets only — excludes indefinite-lived intangibles. IndefiniteLivedIntangibleAssetsExcludingGoodwill: Indefinite-lived intangible assets (excluding goodwill) only — excludes finite-lived intangibles. The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both. Pass "FiniteLivedIntangibleAssetsNet" or "IndefiniteLivedIntangibleAssetsExcludingGoodwill" as concept to secedgar_get_financials, or both in concepts to secedgar_compare_companies, to read them.',
    ]);
  });

  it('keeps the staleness caveats when the total reaches both parts', () => {
    expect(
      pointer('notes_payable', framed('CY2026Q3I', '2026-09-30'), {
        LongTermNotesPayable: ['CY2026Q3I', '2026-09-30'],
        NotesPayableCurrent: ['CY2026Q2I', '2026-06-30'],
      }),
    ).toEqual(['generic staleness']);
  });
});

describe('relatedTagsAhead (#258, #319)', () => {
  const reading = (tag: string, frame: string, end: string): RelatedTagReading => ({
    tag,
    note: 'n',
    facts: [],
    newest: framed(frame, end),
    series: [framed(frame, end)],
  });
  const earlier = reading('EarlierTag', 'CY2025', '2025-12-31');
  const later = reading('LaterTag', 'CY2026Q1I', '2026-03-31');

  it('takes every reported related tag, in the order given, when the concept’s own tags hold nothing', () => {
    expect(relatedTagsAhead(undefined, [earlier, later])).toEqual([earlier, later]);
    expect(relatedTagsAhead(undefined, [later, earlier])).toEqual([later, earlier]);
    expect(relatedTagsAhead(undefined, [])).toEqual([]);
  });

  it('takes only those ending after the concept’s own newest period', () => {
    expect(relatedTagsAhead(framed('CY2024', '2024-12-31'), [earlier, later])).toEqual([
      earlier,
      later,
    ]);
    expect(relatedTagsAhead(framed('CY2025', '2025-12-31'), [earlier, later])).toEqual([later]);
    expect(relatedTagsAhead(framed('CY2026Q1', '2026-03-31'), [earlier, later])).toEqual([]);
  });
});

/** One reported value: its frame (`''` for none), dates, and form. */
type PeriodRow = readonly [frame: string, start: string | undefined, end: string, form?: string];

const periodFact = ([frame, start, end, form = '10-K']: PeriodRow): CompanyConceptUnit => {
  const annual = form === '10-K' || form === 'DEF 14A';
  return fact({
    accn: `${form} ${end}`,
    end,
    filed: annual ? `${Number(end.slice(0, 4)) + 1}-03-01` : `${end.slice(0, 4)}-12-31`,
    form,
    val: 7,
    ...(frame ? { frame } : {}),
    ...(start ? { start } : {}),
  });
};

describe('relatedTagPeriods (#395)', () => {
  const RELATED = [
    { tag: 'A', note: 'note A.' },
    { tag: 'B', note: 'note B.' },
  ];
  const YEAR_2024: PeriodRow = ['CY2024', '2024-01-01', '2024-12-31'];
  const YEAR_2025: PeriodRow = ['CY2025', '2025-01-01', '2025-12-31'];
  const Q3_2026: PeriodRow = ['CY2026Q3', '2026-07-01', '2026-09-30', '10-Q'];
  const HALF_2026: PeriodRow = ['', '2026-01-01', '2026-06-30', '10-Q'];

  const payload = (
    tags: Record<string, readonly PeriodRow[] | Record<string, readonly PeriodRow[]>>,
  ): CompanyFactsResponse => ({
    facts: {
      'us-gaap': Object.fromEntries(
        Object.entries(tags).map(([tag, rows]) => [
          tag,
          {
            label: tag,
            units: Object.fromEntries(
              Object.entries(
                Array.isArray(rows)
                  ? { USD: rows as readonly PeriodRow[] }
                  : (rows as Record<string, readonly PeriodRow[]>),
              ).map(([key, values]) => [key, values.map(periodFact)]),
            ),
          },
        ]),
      ),
    },
  });
  /** The concept's own tag is `Own`; its quarters are the framed ones unless a test derives some. */
  const periodsOf = (
    facts: CompanyFactsResponse,
    missing: MissingPeriodType,
    { quarters, unit: asked }: { quarters?: QuarterReader; unit?: string } = {},
  ) =>
    relatedTagPeriods(
      companyFactsUnits(facts, 'us-gaap', ['Own']),
      facts,
      RELATED,
      missing,
      quarters ??
        ((series) =>
          [...series]
            .filter(({ frame }) => /^CY\d{4}Q\d$/.test(frame))
            .map((value) => ({ ...value, period: value.frame }))),
      asked,
    ).map(({ defaultUnit, end, period, tag, unit: key }) => [tag, period, end, key, defaultUnit]);

  it('gives each tag’s newest period of the type, however current the concept’s own values are', () => {
    const facts = payload({ Own: [Q3_2026], A: [YEAR_2024, YEAR_2025, Q3_2026], B: [YEAR_2024] });
    expect(periodsOf(facts, 'annual')).toEqual([
      ['A', 'CY2025', '2025-12-31', 'USD', true],
      ['B', 'CY2024', '2024-12-31', 'USD', true],
    ]);
  });

  it('gives none for a tag with only the other type, or one the filer does not report', () => {
    expect(periodsOf(payload({ Own: [Q3_2026], A: [Q3_2026] }), 'annual')).toEqual([]);
    expect(periodsOf(payload({ Own: [YEAR_2025], A: [YEAR_2025] }), 'quarterly')).toEqual([]);
    expect(periodsOf(payload({ Own: [YEAR_2025], A: [YEAR_2025] }), 'ytd')).toEqual([]);
  });

  it('gives none when the concept’s own tags hold the type, in the unit it is read in or another', () => {
    expect(periodsOf(payload({ Own: [YEAR_2024, Q3_2026], A: [YEAR_2025] }), 'annual')).toEqual([]);
    expect(
      periodsOf(payload({ Own: { USD: [Q3_2026], CNY: [YEAR_2024] }, A: [YEAR_2025] }), 'annual'),
    ).toEqual([]);
  });

  it('reads a proxy-held year as the filer’s own', () => {
    const facts = payload({
      Own: [Q3_2026],
      A: [
        ['CY2025', '2025-01-01', '2025-12-31', 'DEF 14A'],
        ['', '2025-01-01', '2025-12-31'],
      ],
    });
    expect(periodsOf(facts, 'annual')).toEqual([['A', 'CY2025', '2025-12-31', 'USD', true]]);
  });

  it('counts a year only a 10-Q holds when the payload shows it closes a fiscal year, and not when nothing can', () => {
    const inTenQ: PeriodRow = ['CY2025', '2025-01-01', '2025-12-31', '10-Q'];
    // Filed the following spring, as a comparative.
    const heldByTenQ = (tags: Record<string, readonly PeriodRow[]>) => {
      const facts = payload(tags);
      for (const value of facts.facts['us-gaap']?.A?.units.USD ?? []) value.filed = '2026-05-01';
      return facts;
    };
    expect(periodsOf(heldByTenQ({ Own: [Q3_2026], A: [inTenQ] }), 'annual')).toEqual([]);
    expect(
      periodsOf(heldByTenQ({ Own: [Q3_2026], A: [inTenQ], Other: [YEAR_2024] }), 'annual'),
    ).toEqual([['A', 'CY2025', '2025-12-31', 'USD', true]]);
    // A trailing twelve months to June in a December filer is no fiscal year.
    const trailing: PeriodRow = ['CY2025', '2025-07-01', '2026-06-30', '10-Q'];
    const facts = payload({ Own: [Q3_2026], A: [trailing], Other: [YEAR_2024] });
    expect(periodsOf(facts, 'annual')).toEqual([]);
  });

  it('counts a balance as annual on a fiscal-year end alone, and never a duration SEC frames as an instant', () => {
    const facts = payload({
      Own: [['CY2026Q3I', undefined, '2026-09-30', '10-Q']],
      A: [
        ['CY2026Q3I', undefined, '2026-09-30', '10-Q'],
        ['CY2025Q4I', undefined, '2025-12-31'],
      ],
      // NETSTREIT's shape: its first period, 2019-12-23 to 2019-12-31, is framed CY2019Q4I.
      B: [['CY2025Q4I', '2025-12-23', '2025-12-31']],
      Other: [YEAR_2025],
    });
    expect(periodsOf(facts, 'annual')).toEqual([['A', 'CY2025Q4I', '2025-12-31', 'USD', true]]);
    // With no annual report to give the year ends, no balance is known to be one.
    const { Other: _, ...rest } = facts.facts['us-gaap'] ?? {};
    expect(periodsOf({ facts: { 'us-gaap': rest } }, 'annual')).toEqual([]);
  });

  it('takes quarters from the reader, a derived one included', () => {
    const facts = payload({ Own: [YEAR_2025], A: [YEAR_2025, Q3_2026] });
    const read: string[][] = [];
    const quarters: QuarterReader = (series, behind) => {
      const rows = [...series];
      read.push([rows.map(({ frame }) => frame).join(), behind.map(({ end }) => end).join()]);
      return rows.some(({ frame }) => frame === 'CY2026Q3')
        ? [
            { ...unit({ end: '2026-09-30' }), period: 'CY2026Q3' },
            { ...unit({ end: '2026-12-31' }), period: 'CY2026Q4' },
          ]
        : [];
    };
    expect(periodsOf(facts, 'quarterly', { quarters })).toEqual([
      ['A', 'CY2026Q4', '2026-12-31', 'USD', true],
    ]);
    // The concept's own line first, then the one related tag reported.
    expect(read).toEqual([
      ['CY2025', '2025-12-31'],
      ['CY2025,CY2026Q3', '2025-12-31,2026-09-30'],
    ]);
  });

  it('gives a year-to-date value by its interval, from a tag with no framed value at all', () => {
    const facts = payload({
      Own: [YEAR_2025],
      A: [HALF_2026, ['', '2026-01-01', '2026-09-30', '10-Q']],
    });
    expect(periodsOf(facts, 'ytd')).toEqual([
      ['A', '2026-01-01/2026-09-30', '2026-09-30', 'USD', true],
    ]);
  });

  describe('a tag reported in several units', () => {
    const facts = payload({
      Own: { CNY: [Q3_2026] },
      // CNY is newer, so it is the unit a call that names none reads.
      A: { USD: [YEAR_2024], CNY: [YEAR_2025, Q3_2026] },
      B: { USD: [YEAR_2025] },
    });

    it('reads its default unit when the caller names none, or one no tag has the type in', () => {
      const byDefault = [
        ['A', 'CY2025', '2025-12-31', 'CNY', true],
        ['B', 'CY2025', '2025-12-31', 'USD', true],
      ];
      expect(periodsOf(facts, 'annual')).toEqual(byDefault);
      expect(periodsOf(facts, 'annual', { unit: 'EUR' })).toEqual(byDefault);
    });

    it('reads the caller’s unit where any tag has the type in it, and only those tags', () => {
      expect(periodsOf(facts, 'annual', { unit: 'USD' })).toEqual([
        ['A', 'CY2024', '2024-12-31', 'USD', false],
        ['B', 'CY2025', '2025-12-31', 'USD', true],
      ]);
      expect(periodsOf(facts, 'annual', { unit: 'CNY' })).toEqual([
        ['A', 'CY2025', '2025-12-31', 'CNY', true],
      ]);
    });

    it('gives none when the unit a call would read lacks the type', () => {
      // The newest value is a USD quarter, so a call for the year that names no unit fails.
      const split = payload({ Own: [Q3_2026], A: { USD: [Q3_2026], CNY: [YEAR_2025] } });
      expect(periodsOf(split, 'annual')).toEqual([]);
    });
  });
});

describe('relatedTagPeriodCaveats (#395)', () => {
  const held = (
    tag: string,
    period: string,
    end: string,
    overrides: Partial<RelatedTagPeriod> = {},
  ): RelatedTagPeriod => ({
    tag,
    note: `note ${tag}.`,
    period,
    end,
    unit: 'USD',
    defaultUnit: true,
    ...overrides,
  });
  const pointer = (tag: string, frame: string, end: string): RelatedTagReading => ({
    tag,
    note: `note ${tag}.`,
    facts: [],
    newest: framed(frame, end),
    series: [framed(frame, end)],
  });
  const A = held('A', 'CY2025', '2025-12-31');
  const FULL_A =
    'None of this concept’s tags carries an annual value for this filer, but it reports annual A through CY2025 (period ending 2025-12-31). A has a different definition and is never substituted for this concept: note A. Pass "A" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "annual" to read it.';

  it('names the tag, its newest period, its definition, and the call that reads it', () => {
    expect(relatedTagPeriodCaveats('annual', [A])).toEqual([FULL_A]);
    expect(relatedTagPeriodCaveats('quarterly', [held('A', 'CY2026Q3', '2026-09-30')])).toEqual([
      'None of this concept’s tags carries a quarterly value for this filer, but it reports quarterly A through CY2026Q3 (period ending 2026-09-30). A has a different definition and is never substituted for this concept: note A. Pass "A" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "quarterly" to read it.',
    ]);
  });

  it('keeps a quarterly call for an already defined annual tag beside a new one (#404)', () => {
    const quarters = ['A', 'B'].map((tag) => held(tag, 'CY2025Q3', '2025-09-30'));
    const [caveat] = relatedTagPeriodCaveats('quarterly', quarters, { defined: [A] });
    expect(caveat).toContain('quarterly A through CY2025Q3');
    expect(caveat).not.toContain('note A.');
    expect(caveat).toContain('note B.');
    expect(caveat).toContain('Pass "A" or "B"');
    expect(caveat).toContain('period_type: "quarterly"');
  });

  it('says nothing when no tag has the type', () => {
    expect(relatedTagPeriodCaveats('annual', [])).toEqual([]);
  });

  it('names no comparison for a year-to-date value, which secedgar_compare_companies has none of', () => {
    expect(
      relatedTagPeriodCaveats('ytd', [held('A', '2026-01-01/2026-09-30', '2026-09-30')]),
    ).toEqual([
      'None of this concept’s tags carries a year-to-date value for this filer, but it reports year-to-date A through 2026-01-01/2026-09-30 (period ending 2026-09-30). A has a different definition and is never substituted for this concept: note A. Pass "A" as concept to secedgar_get_financials with period_type: "ytd" to read it.',
    ]);
  });

  it('says what an annual balance is, and gives the sum of a total’s parts', () => {
    const parts = relatedTagsFor('notes_payable', 'us-gaap').map((related) =>
      held(related.tag, 'CY2025Q4I', '2025-12-31', related),
    );
    expect(
      relatedTagPeriodCaveats('annual', parts, {
        parts: totalPartsFor('notes_payable', 'us-gaap'),
      }),
    ).toEqual([
      'None of this concept’s tags carries an annual value (one dated on a fiscal-year end) for this filer, but it reports annual LongTermNotesPayable through CY2025Q4I (period ending 2025-12-31) and annual NotesPayableCurrent through CY2025Q4I (period ending 2025-12-31). Each has a different definition, and none is substituted for this concept. LongTermNotesPayable: Noncurrent notes payable only — excludes current maturities. NotesPayableCurrent: Current notes payable only — excludes noncurrent maturities. The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both. Pass "LongTermNotesPayable" or "NotesPayableCurrent" as concept to secedgar_get_financials, or both in concepts to secedgar_compare_companies, with period_type: "annual" to read them.',
    ]);
  });

  describe('beside a newer-tag pointer', () => {
    it.each([
      ['quarterly', 'CY2025Q3', '2025-09-30'],
      ['ytd', '2025-01-01/2025-09-30', '2025-09-30'],
    ] as const)('keeps the %s call after the annual definition (#404)', (type, period, end) => {
      const [text] = relatedTagPeriodCaveats(type, [held('A', period, end)], {
        pointed: [pointer('A', 'CY2025', '2025-12-31')],
      });
      expect(text).toContain(`period_type: "${type}"`);
      expect(text).not.toContain('note A.');
      if (type === 'ytd') expect(text).not.toContain('secedgar_compare_companies');
    });

    it('keeps a unit override off other tags’ calls (#404)', () => {
      const [text] = relatedTagPeriodCaveats(
        'quarterly',
        [
          held('A', 'CY2025Q3', '2025-09-30', { defaultUnit: false, unit: 'EUR' }),
          held('B', 'CY2025Q3', '2025-09-30'),
        ],
        { pointed: [pointer('A', 'CY2025', '2025-12-31')] },
      );
      expect(text).toContain(
        'Pass "A" as concept to secedgar_get_financials with period_type: "quarterly" and unit: "EUR"',
      );
      expect(text).toContain(
        'Pass "B" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "quarterly" to read it.',
      );
      expect(text).not.toContain('note A.');
    });

    it('keeps the same frame in another unit reachable (#404)', () => {
      const [text] = relatedTagPeriodCaveats(
        'annual',
        [{ ...A, defaultUnit: false, unit: 'EUR' }],
        {
          pointed: [pointer('A', 'CY2025', '2025-12-31')],
          unit: 'EUR',
        },
      );
      expect(text).toContain('period_type: "annual" and unit: "EUR"');
      expect(text).not.toContain('secedgar_compare_companies');
      expect(text).not.toContain('note A.');
    });

    it('gives a tag the pointer names its period alone', () => {
      expect(
        relatedTagPeriodCaveats('annual', [A], {
          pointed: [pointer('A', 'CY2026Q3', '2026-09-30')],
        }),
      ).toEqual([
        'None of this concept’s tags carries an annual value for this filer, but it reports annual A through CY2025 (period ending 2025-12-31).',
      ]);
    });

    it('says nothing of a period the pointer gives too', () => {
      expect(
        relatedTagPeriodCaveats('annual', [A], { pointed: [pointer('A', 'CY2025', '2025-12-31')] }),
      ).toEqual([]);
    });

    it('defines only the tags the pointer leaves out', () => {
      expect(
        relatedTagPeriodCaveats('annual', [A, held('B', 'CY2024', '2024-12-31')], {
          pointed: [pointer('A', 'CY2026Q3', '2026-09-30')],
        }),
      ).toEqual([
        'None of this concept’s tags carries an annual value for this filer, but it reports annual A through CY2025 (period ending 2025-12-31) and annual B through CY2024 (period ending 2024-12-31). B has a different definition and is never substituted for this concept: note B. Pass "B" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "annual" to read it.',
      ]);
    });
  });

  it('names the unit the call takes when it is not the tag’s default, which a comparison cannot read', () => {
    const inUsd = held('A', 'CY2025', '2025-12-31', { defaultUnit: false });
    expect(relatedTagPeriodCaveats('annual', [inUsd], { unit: 'USD' })).toEqual([
      'None of this concept’s tags carries an annual value for this filer, but it reports annual A through CY2025 (period ending 2025-12-31). A has a different definition and is never substituted for this concept: note A. Pass "A" as concept to secedgar_get_financials with period_type: "annual" and unit: "USD" to read it.',
    ]);
  });

  it('says which unit the value is in when it is not the one asked for', () => {
    expect(relatedTagPeriodCaveats('annual', [A], { unit: 'CNY' })[0]).toContain(
      'it reports annual A through CY2025 (period ending 2025-12-31) in USD. A has a different',
    );
  });

  it('names a tag whose read failed as unknown, beside one that answered or alone', () => {
    expect(relatedTagPeriodCaveats('annual', [A], { unread: ['B'] })).toEqual([
      FULL_A,
      'Reading B, another related tag of this concept, failed, so whether it has annual values too is unknown. Retry to check.',
    ]);
    expect(relatedTagPeriodCaveats('ytd', [], { unread: ['B'] })).toEqual([
      'Reading B, a related tag of this concept, failed, so whether it has year-to-date values is unknown. Retry to check.',
    ]);
  });
});

describe('hasFramedValue (#164)', () => {
  it('is true only for a concept with a frame-aligned value', () => {
    expect(
      hasFramedValue({ label: 'x', units: { USD: [fact({ frame: 'CY2024' }), fact({})] } }),
    ).toBe(true);
    expect(hasFramedValue({ label: 'x', units: { USD: [fact({})] } })).toBe(false);
    expect(hasFramedValue({ label: 'x', units: {} })).toBe(false);
    expect(hasFramedValue(undefined)).toBe(false);
  });

  it('skips a unit whose values are not an array (#141)', () => {
    expect(hasFramedValue({ label: 'x', units: { USD: 'not-an-array' as never } })).toBe(false);
  });
});

/**
 * Companyfacts namespaces read from the payload in hand: a concept the requested
 * taxonomy holds no framed value for resolves under another one the tool accepts (#164, #271).
 */
describe('taxonomyRetry (#164, #271)', () => {
  const year = (end: string) => fact({ frame: `CY${end.slice(0, 4)}`, end });
  /** TSMC's shape: ifrs-full statements and a dei cover fact, nothing under us-gaap. */
  const ifrsFiler: CompanyFactsResponse['facts'] = {
    dei: {
      EntityCommonStockSharesOutstanding: {
        label: 'Shares Outstanding',
        units: { shares: [fact({ frame: 'CY2026Q1I', end: '2026-03-31' })] },
      },
    },
    'ifrs-full': {
      Revenue: { label: 'Revenue', units: { TWD: [year('2024-12-31')] } },
      ProfitLossAttributableToOwnersOfParent: {
        label: 'Profit',
        units: { TWD: [year('2024-12-31')] },
      },
    },
  };
  const BOTH = ['us-gaap', 'ifrs-full'] as const;

  it('names the input, namespace, and first ladder tag carrying a framed value for a friendly name', () => {
    expect(taxonomyRetry('revenue', 'us-gaap', ifrsFiler, BOTH)).toEqual({
      input: 'ifrs-full',
      taxonomy: 'ifrs-full',
      tag: 'Revenue',
    });
    expect(taxonomyRetry(' net_income ', 'us-gaap', ifrsFiler, BOTH)).toEqual({
      input: 'ifrs-full',
      taxonomy: 'ifrs-full',
      tag: 'ProfitLossAttributableToOwnersOfParent',
    });
  });

  it('names the namespace a raw tag is reported under', () => {
    expect(taxonomyRetry('Revenue', 'us-gaap', ifrsFiler, BOTH)).toEqual({
      input: 'ifrs-full',
      taxonomy: 'ifrs-full',
      tag: 'Revenue',
    });
  });

  it('returns undefined for shares_outstanding under ifrs-full because it already resolves to dei (#301)', () => {
    expect(taxonomyRetry('shares_outstanding', 'ifrs-full', ifrsFiler, BOTH)).toBeUndefined();
  });

  it('names nothing when the requested taxonomy already holds a framed value', () => {
    const both: CompanyFactsResponse['facts'] = {
      ...ifrsFiler,
      'us-gaap': { Revenues: { label: 'Revenues', units: { USD: [year('2020-12-31')] } } },
    };
    expect(taxonomyRetry('revenue', 'us-gaap', both, BOTH)).toBeUndefined();
    expect(taxonomyRetry('Revenues', 'us-gaap', both, BOTH)).toBeUndefined();
  });

  it('names one when the requested taxonomy reports the tag without a framed value', () => {
    const unframed: CompanyFactsResponse['facts'] = {
      ...ifrsFiler,
      'us-gaap': { Revenues: { label: 'Revenues', units: { USD: [fact({})] } } },
    };
    expect(taxonomyRetry('revenue', 'us-gaap', unframed, BOTH)?.tag).toBe('Revenue');
  });

  it('names nothing when no accepted taxonomy answers', () => {
    expect(taxonomyRetry('assets', 'us-gaap', ifrsFiler, BOTH)).toBeUndefined();
    expect(taxonomyRetry('Revenue', 'us-gaap', ifrsFiler, ['us-gaap'])).toBeUndefined();
  });
});

describe('newerTaxonomy (#271)', () => {
  const year = (end: string) => fact({ frame: `CY${end.slice(0, 4)}`, end });
  const BOTH = ['us-gaap', 'ifrs-full'] as const;
  /** Toyota's shape: us-gaap statements through fiscal 2020, ifrs-full ones after. */
  const migrated: CompanyFactsResponse = {
    facts: {
      'us-gaap': { Revenues: { label: 'Revenues', units: { JPY: [year('2020-03-31')] } } },
      'ifrs-full': { Revenue: { label: 'Revenue', units: { JPY: [year('2025-03-31')] } } },
    },
  };

  it('names the other taxonomy when its newest reported period is later, with both periods', () => {
    expect(newerTaxonomy(migrated, 'us-gaap', BOTH)).toEqual({
      input: 'ifrs-full',
      newest: '2025-03-31',
      requestedNewest: '2020-03-31',
    });
    expect(newerTaxonomy(migrated, 'ifrs-full', BOTH)).toBeUndefined();
  });

  it('gives an empty requestedNewest when the requested taxonomy holds nothing', () => {
    const ifrsOnly: CompanyFactsResponse = { facts: { 'ifrs-full': migrated.facts['ifrs-full']! } };
    expect(newerTaxonomy(ifrsOnly, 'us-gaap', BOTH)).toEqual({
      input: 'ifrs-full',
      newest: '2025-03-31',
      requestedNewest: '',
    });
  });

  it('never counts dei, so a cover fact does not point an IFRS profile at us-gaap', () => {
    const withCover: CompanyFactsResponse = {
      facts: {
        'ifrs-full': migrated.facts['ifrs-full']!,
        dei: {
          EntityCommonStockSharesOutstanding: {
            label: 'Shares Outstanding',
            units: { shares: [fact({ frame: 'CY2026Q1I', end: '2026-03-31' })] },
          },
        },
      },
    };
    expect(newerTaxonomy(withCover, 'ifrs-full', BOTH)).toBeUndefined();
  });

  it('compares only the inputs accepted', () => {
    expect(newerTaxonomy(migrated, 'us-gaap', ['us-gaap'])).toBeUndefined();
  });
});

/** A submissions feed's `recent` window from rows of form, filing date, period, accession, and `isXBRL`. */
function recentRows(
  rows: ReadonlyArray<
    readonly [form: string, filed: string, period: string, accn: string, xbrl: 0 | 1]
  >,
): FilingsRecent {
  return {
    accessionNumber: rows.map((r) => r[3]),
    filingDate: rows.map((r) => r[1]),
    form: rows.map((r) => r[0]),
    isXBRL: rows.map((r) => r[4]),
    primaryDocDescription: rows.map(() => ''),
    primaryDocument: rows.map(() => ''),
    reportDate: rows.map((r) => r[2]),
  };
}

describe('newestXbrlAnnualReport (#269)', () => {
  const TSM_20F = ['20-F', '2026-04-16', '2025-12-31', '0001628280-26-025362', 1] as const;

  it('takes the newest original annual report flagged isXBRL, past the 6-Ks filed after it', () => {
    // TSMC's feed: 6-Ks newest-first, then the 20-F, then the prior year's.
    const recent = recentRows([
      ['6-K', '2026-11-25', '2026-10-31', '0001046179-26-000805', 0],
      TSM_20F,
      ['20-F', '2025-04-17', '2024-12-31', '0001193125-25-083423', 1],
    ]);
    expect(newestXbrlAnnualReport(recent)).toEqual({
      accessionNumber: '0001628280-26-025362',
      filingDate: '2026-04-16',
      form: '20-F',
      reportDate: '2025-12-31',
    });
  });

  it.each(['10-K', '10-KT', '20-F', '40-F'])('accepts a %s', (form) => {
    const recent = recentRows([[form, '2026-03-01', '2025-12-31', 'a-1', 1]]);
    expect(newestXbrlAnnualReport(recent)?.form).toBe(form);
  });

  it('never takes an amendment, a 6-K, or another form flagged isXBRL', () => {
    // An isXBRL 20-F/A can tag only its cover page; a flagged 6-K need not tag statements.
    const recent = recentRows([
      ['20-F/A', '2026-10-31', '2026-06-30', 'amend', 1],
      ['10-K/A', '2026-10-20', '2026-06-30', 'amend-k', 1],
      ['6-K', '2026-07-21', '2026-06-30', 'six-k', 1],
      ['20-FR', '2026-07-01', '2026-06-30', 'reg', 1],
      ['40-F/A', '2026-06-01', '2026-03-31', 'amend-f', 1],
      ['20-F', '2025-10-30', '2025-06-30', 'original', 1],
    ]);
    expect(newestXbrlAnnualReport(recent)?.accessionNumber).toBe('original');
  });

  it('passes over an original not flagged isXBRL, and a row with no period', () => {
    // DRDGOLD's 2023 shape: the 20-F unflagged, its XBRL filed on the 20-F/A.
    const recent = recentRows([
      ['20-F', '2026-10-02', '', 'no-period', 1],
      ['20-F/A', '2023-10-31', '2023-06-30', 'amend', 1],
      ['20-F', '2023-10-30', '2023-06-30', 'unflagged', 0],
      ['20-F', '2022-10-28', '2022-06-30', 'flagged', 1],
    ]);
    expect(newestXbrlAnnualReport(recent)?.accessionNumber).toBe('flagged');
  });

  it('orders by filing date, not by feed position', () => {
    const recent = recentRows([
      ['10-K', '2024-02-01', '2023-12-31', 'older', 1],
      ['10-K', '2026-02-01', '2025-12-31', 'newer', 1],
      ['10-K', '2025-02-01', '2024-12-31', 'middle', 1],
    ]);
    expect(newestXbrlAnnualReport(recent)?.accessionNumber).toBe('newer');
  });

  it('is undefined for a feed with no flagged annual report, or no isXBRL column', () => {
    expect(newestXbrlAnnualReport(recentRows([]))).toBeUndefined();
    expect(
      newestXbrlAnnualReport(recentRows([['6-K', '2026-01-01', '2025-12-31', 'x', 1]])),
    ).toBeUndefined();
    const { isXBRL: _dropped, ...unflagged } = recentRows([TSM_20F]);
    expect(newestXbrlAnnualReport(unflagged)).toBeUndefined();
  });
});

describe('annualReportGapCaveat (#269)', () => {
  const REPORT = {
    accessionNumber: '0001628280-26-025362',
    filingDate: '2026-04-16',
    form: '20-F',
    reportDate: '2025-12-31',
  };
  const CAVEAT =
    "SEC's XBRL data holds none of the statement facts of this filer's newest annual report, the 20-F for the period ending 2025-12-31, filed 2026-04-16 (accession 0001628280-26-025362), so the newest values here come from earlier filings. Read that 20-F's statements with secedgar_get_filing.";
  const year = (end: string, accn: string) =>
    fact({ frame: `CY${end.slice(0, 4)}`, end, accn, start: `${end.slice(0, 4)}-01-01` });
  /** TSMC's payload: ifrs-full statements through FY2024, and one dei cover fact from the 2026 20-F. */
  const tsmFacts: CompanyFactsResponse = {
    facts: {
      dei: {
        EntityCommonStockSharesOutstanding: {
          label: 'Shares Outstanding',
          units: {
            shares: [fact({ frame: 'CY2026Q1I', end: '2026-02-28', accn: REPORT.accessionNumber })],
          },
        },
      },
      'ifrs-full': {
        Revenue: {
          label: 'Revenue',
          units: { TWD: [year('2024-12-31', '0001193125-25-083423')] },
        },
      },
    },
  };

  it('names the report when its period is newer than the payload’s and no statement fact carries it', () => {
    expect(annualReportGapCaveat(tsmFacts, REPORT, '2024-12-31')).toBe(CAVEAT);
  });

  it('fires when the payload holds no statement period at all', () => {
    expect(annualReportGapCaveat(tsmFacts, REPORT, '')).toBe(CAVEAT);
  });

  it('is silent once the payload reaches the report’s period (SAP’s shape)', () => {
    expect(annualReportGapCaveat(tsmFacts, REPORT, '2025-12-31')).toBeUndefined();
    expect(annualReportGapCaveat(tsmFacts, REPORT, '2026-03-31')).toBeUndefined();
  });

  it.each(['ifrs-full', 'us-gaap'])(
    'is silent when a %s fact carries the report, whatever the reference',
    (namespace) => {
      // A line the filer dropped, or a move to us-gaap, is not SEC lacking the filing.
      const carried: CompanyFactsResponse = {
        facts: {
          ...tsmFacts.facts,
          [namespace]: {
            ...tsmFacts.facts[namespace],
            SomeExtensionLine: {
              label: 'Line',
              units: { TWD: [fact({ end: '2025-12-31', accn: REPORT.accessionNumber })] },
            },
          },
        },
      };
      expect(annualReportGapCaveat(carried, REPORT, '2024-12-31')).toBeUndefined();
    },
  );

  it('reads past a unit that is not an array (#141)', () => {
    const malformed: CompanyFactsResponse = {
      facts: {
        ...tsmFacts.facts,
        'us-gaap': { Revenues: { label: 'Revenues', units: { USD: {} as never } } },
      },
    };
    expect(annualReportGapCaveat(malformed, REPORT, '2024-12-31')).toBe(CAVEAT);
  });
});

describe('revenueSubsetCaveat (#290)', () => {
  const dates = { start: '2025-01-01', end: '2025-12-31' };
  const ASC606 = 'RevenueFromContractWithCustomerExcludingAssessedTax';
  const revUnit = (overrides: Partial<TagPrioritizedUnit>, framed = true): TagPrioritizedUnit => {
    const base = unit({
      tag: 'Revenues',
      tagIndex: 1,
      unit: 'USD',
      start: '2025-01-01',
      end: '2025-12-31',
      filed: '2026-02-19',
      form: '10-K',
      fp: 'FY',
      fy: 2025,
      ...(framed ? { frame: 'CY2025' } : {}),
      ...overrides,
    });
    if (!framed) delete base.frame;
    return base;
  };

  it.each([
    ['aligned', { val: 80 }, true],
    ['other start', { start: '2025-02-01', val: 80 }, false],
    ['other end', { end: '2025-12-20', val: 80 }, false],
    ['equal sum', { val: 60 }, false],
    ['negative interest', { val: -50 }, false],
  ] as const)(
    'compares both component tags only on the same interval: %s (#410)',
    (_label, net, warn) => {
      const alt = revenueSubsetCaveat(
        'revenue',
        'us-gaap',
        [{ ...dates, period: 'CY2025', tag: ASC606, unit: 'USD', val: 100 }],
        {
          kind: 'facts',
          facts: {
            facts: {
              'us-gaap': {
                NoninterestIncome: { label: '', units: { USD: [revUnit({ val: 40 })] } },
                InterestIncomeExpenseNet: {
                  label: '',
                  units: { USD: [revUnit(net)], EUR: [revUnit({ val: 999 })] },
                },
              },
            },
          },
        },
      );
      if (warn) expect(alt).toContain('120 USD');
      else expect(alt).toBeUndefined();
    },
  );

  it('does not treat two absent start dates as the same duration (#410)', () => {
    const point = { end: '2025-12-31', period: 'CY2025', tag: ASC606, unit: 'USD', val: 100 };
    const broader = revUnit({ val: 500 });
    delete broader.start;
    expect(
      revenueSubsetCaveat('revenue', 'us-gaap', [point], { kind: 'units', units: [broader] }),
    ).toBeUndefined();
  });

  it('fires when Revenues strictly exceeds ASC 606 in the same unit and period (units and facts sources)', () => {
    const point = { ...dates, period: 'CY2025', tag: ASC606, unit: 'USD', val: 2_436_000_000 };
    const fromUnits = revenueSubsetCaveat('revenue', 'us-gaap', [point], {
      kind: 'units',
      units: [revUnit({ val: 77_084_000_000 })],
    });
    const fromFacts = revenueSubsetCaveat('REVENUE', 'us-gaap', [point], {
      kind: 'facts',
      facts: {
        facts: {
          'us-gaap': {
            Revenues: { label: 'Revenues', units: { USD: [revUnit({ val: 77_084_000_000 })] } },
          },
        },
      },
    });
    expect(fromUnits).toBe(fromFacts);
    expect(fromUnits).toContain('CY2025');
    expect(fromUnits).toContain('77,084,000,000 USD');
    expect(fromUnits).toContain('2,436,000,000 USD');
    expect(fromUnits).toContain('"Revenues"');
  });

  it('stays silent when Revenues is equal, smaller, absent, or in another unit', () => {
    const point = { ...dates, period: 'CY2025', tag: ASC606, unit: 'USD', val: 23_437_000_000 };
    expect(
      revenueSubsetCaveat('revenue', 'us-gaap', [point], {
        kind: 'units',
        units: [revUnit({ val: 23_437_000_000 })],
      }),
    ).toBeUndefined();
    expect(
      revenueSubsetCaveat('revenue', 'us-gaap', [point], {
        kind: 'units',
        units: [revUnit({ val: 91_000_000 })],
      }),
    ).toBeUndefined();
    expect(
      revenueSubsetCaveat('revenue', 'us-gaap', [point], { kind: 'units', units: [] }),
    ).toBeUndefined();
    expect(
      revenueSubsetCaveat('revenue', 'us-gaap', [point], {
        kind: 'units',
        units: [revUnit({ unit: 'EUR', val: 99_000_000_000 })],
      }),
    ).toBeUndefined();
  });

  it('stays silent for non-us-gaap, raw tags, non-revenue concepts, or non-ASC606 winners', () => {
    const point = { ...dates, period: 'CY2025', tag: ASC606, unit: 'USD', val: 100 };
    const source = { kind: 'units' as const, units: [revUnit({ val: 500 })] };
    expect(revenueSubsetCaveat('revenue', 'ifrs-full', [point], source)).toBeUndefined();
    expect(revenueSubsetCaveat('revenue', 'dei', [point], source)).toBeUndefined();
    expect(revenueSubsetCaveat(ASC606, 'us-gaap', [point], source)).toBeUndefined();
    expect(revenueSubsetCaveat('net_income', 'us-gaap', [point], source)).toBeUndefined();
    expect(
      revenueSubsetCaveat('revenue', 'us-gaap', [{ ...point, tag: 'Revenues' }], source),
    ).toBeUndefined();
  });

  it('applies holder-form rules to Revenues before comparing (drops 10-Q TTM, swaps proxy twin)', () => {
    // 10-Q TTM annual frame ending off fiscal year-end (06-30 vs 12-31) drops out -> no caveat
    const ttm = revUnit({
      start: '2024-07-01',
      end: '2025-06-30',
      filed: '2025-08-01',
      form: '10-Q',
      frame: 'CY2025',
      val: 999_000_000_000,
    });
    const priorYear = revUnit({
      start: '2024-01-01',
      end: '2024-12-31',
      filed: '2025-02-15',
      form: '10-K',
      frame: 'CY2024',
      val: 50_000_000_000,
    });
    expect(
      revenueSubsetCaveat(
        'revenue',
        'us-gaap',
        [
          {
            start: '2024-07-01',
            end: '2025-06-30',
            period: 'CY2025',
            tag: ASC606,
            unit: 'USD',
            val: 100_000_000,
          },
        ],
        { kind: 'units', units: [ttm, priorYear] },
      ),
    ).toBeUndefined();

    // Proxy-held Revenues (inflated) swapped back to 10-K twin equal to ASC 606 -> no caveat
    const proxy = revUnit({
      form: 'DEF 14A',
      filed: '2026-04-01',
      val: 999_000_000_000,
    });
    const twin10K = revUnit(
      {
        form: '10-K',
        filed: '2026-02-19',
        val: 100_000_000,
      },
      false,
    );
    expect(
      revenueSubsetCaveat(
        'revenue',
        'us-gaap',
        [{ ...dates, period: 'CY2025', tag: ASC606, unit: 'USD', val: 100_000_000 }],
        { kind: 'units', units: [proxy, twin10K] },
      ),
    ).toBeUndefined();
  });

  it('compares year-to-date intervals when ytd is true and skips malformed non-array units (#141)', () => {
    const ytdPoint = {
      start: '2025-01-01',
      end: '2025-06-30',
      period: '2025-01-01/2025-06-30',
      tag: ASC606,
      unit: 'USD',
      val: 1_200_000_000,
    };
    const ytdRev = revUnit(
      {
        start: '2025-01-01',
        end: '2025-06-30',
        filed: '2025-08-05',
        form: '10-Q',
        val: 38_000_000_000,
      },
      false,
    );
    expect(
      revenueSubsetCaveat('revenue', 'us-gaap', [ytdPoint], {
        kind: 'units',
        units: [ytdRev],
        ytd: true,
      }),
    ).toContain('2025-01-01/2025-06-30');

    expect(
      revenueSubsetCaveat(
        'revenue',
        'us-gaap',
        [{ ...dates, period: 'CY2025', tag: ASC606, unit: 'USD', val: 100 }],
        {
          kind: 'facts',
          facts: {
            facts: { 'us-gaap': { Revenues: { label: 'Revenues', units: { USD: {} as never } } } },
          },
        },
      ),
    ).toBeUndefined();
  });

  it('returns at most one caveat for the first triggering point in snapshot order', () => {
    const q1 = {
      start: '2026-01-01',
      end: '2026-03-31',
      period: 'CY2026Q1',
      tag: ASC606,
      unit: 'USD',
      val: 600_000_000,
    };
    const fy = { ...dates, period: 'CY2025', tag: ASC606, unit: 'USD', val: 2_436_000_000 };
    const caveat = revenueSubsetCaveat('revenue', 'us-gaap', [q1, fy], {
      kind: 'facts',
      facts: {
        facts: {
          'us-gaap': {
            Revenues: {
              label: 'Revenues',
              units: {
                USD: [
                  revUnit({
                    frame: 'CY2026Q1',
                    start: '2026-01-01',
                    end: '2026-03-31',
                    form: '10-Q',
                    val: 600_000_000,
                  }),
                  revUnit({ frame: 'CY2025', val: 77_084_000_000 }),
                ],
              },
            },
          },
        },
      },
    });
    // Q1 matched equally, so the snapshot falls through and flags the shown CY2025 annual point.
    expect(caveat).toContain('CY2025');
  });
});
