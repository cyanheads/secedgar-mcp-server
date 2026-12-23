/**
 * @fileoverview Tests for restated values and basis breaks in a series (#337), against
 * recorded companyfacts and against constructed facts on both sides of each limit.
 * @module tests/services/edgar/series-revisions
 */

import { describe, expect, it } from 'vitest';
import {
  companyFactsUnits,
  type SourcedUnit,
  seriesFromCompanyFacts,
} from '@/services/edgar/concept-series.js';
import {
  basisBreakCaveat,
  firstReported,
  indexPeriodFacts,
  type SeriesRow,
} from '@/services/edgar/series-revisions.js';
import { recordedFacts, recordedSeries } from '../../support/recorded-series.js';

/** Every marked row of a recorded series as `[period, first value, first accession, first filed]`. */
function marks(ticker: string, concept: string, periodType: 'annual' | 'quarterly', limit = 100) {
  const { facts, rows } = recordedSeries(ticker, concept, periodType);
  const index = indexPeriodFacts(facts);
  return rows.slice(0, limit).flatMap((row) => {
    const first = firstReported(row, index);
    return first ? [[row.period, first.val, first.accn, first.filed]] : [];
  });
}

/** The break caveat over the newest `limit` rows of a recorded series. */
function recordedBreaks(
  ticker: string,
  concept: string,
  periodType: 'annual' | 'quarterly',
  limit = 100,
) {
  const { facts, rows } = recordedSeries(ticker, concept, periodType);
  return basisBreakCaveat(rows.slice(0, limit), indexPeriodFacts(facts), periodType);
}

/** The pairs a caveat names, as `CY2021/CY2022`; `A to B to C` names two. */
const pairs = (caveat: string | undefined) =>
  [...(caveat ?? '').matchAll(/((?:\S+ to )+\S+): \S+ (?:is|was last) /g)].flatMap(([, chain]) => {
    const periods = (chain ?? '').split(' to ');
    return periods.slice(1).map((newer, i) => `${periods[i]}/${newer}`);
  });

const PERIODS = {
  CY2021: { start: '2021-01-01', end: '2021-12-31' },
  CY2022: { start: '2022-01-01', end: '2022-12-31' },
  CY2023Q1: { start: '2023-01-01', end: '2023-03-31' },
  CY2023Q2: { start: '2023-04-01', end: '2023-06-30' },
  CY2022Q4I: { end: '2022-12-31' },
  CY2023Q1I: { end: '2023-03-31' },
} as const;

/** One fact as a filing reported it; `accn` is the filing date unless given. */
function reported(
  period: keyof typeof PERIODS,
  filed: string,
  val: number,
  overrides: Partial<SourcedUnit> = {},
): SourcedUnit {
  return {
    ...PERIODS[period],
    accn: `accn-${filed}`,
    filed,
    form: '10-K',
    fp: 'FY',
    fy: 2023,
    tag: 'Revenues',
    unit: 'USD',
    val,
    ...overrides,
  };
}

/** The series row a period resolves to: its latest-filed fact under `tag`, framed. */
function row(
  period: keyof typeof PERIODS,
  facts: readonly SourcedUnit[],
  tag = 'Revenues',
): SeriesRow {
  const { end } = PERIODS[period];
  const latest = facts
    .filter((fact) => fact.end === end && fact.tag === tag)
    .reduce((a, b) => (b.filed > a.filed ? b : a));
  return { ...latest, frame: period, period };
}

describe('firstReported (#337)', () => {
  it('marks a restated year with the earliest value SEC holds for the same period', () => {
    expect(marks('GE', 'revenue', 'annual')).toContainEqual([
      'CY2022',
      76_555_000_000,
      '0000040545-23-000023',
      '2023-02-10',
    ]);
  });

  it('marks a year restated by a 10-K/A', () => {
    expect(marks('SPCE', 'net_income', 'annual')).toContainEqual([
      'CY2020',
      -273_035_000,
      '0001706946-21-000022',
      '2021-03-01',
    ]);
  });

  it('leaves a series SEC holds only one value of per period unmarked', () => {
    expect(marks('HD', 'revenue', 'annual')).toEqual([]);
  });

  it('reads a value later rounded to millions as the same value', () => {
    // 2018: -976,091,000, then -976,000,000.
    expect(marks('TSLA', 'net_income', 'annual').map(([period]) => period)).not.toContain('CY2018');
  });

  it.each([
    ['thousands to millions', 1_234_567_000, 1_235_000_000, false],
    ['a full million apart, both in millions', 1_234_000_000, 1_235_000_000, true],
    ['a full thousand apart, both in thousands', 1_234_000, 1_235_000, true],
    ['units to thousands', 1_234_567, 1_235_000, false],
    ['more than a million off the rounded value', 1_233_999_000, 1_235_000_000, true],
    ['a per-share value', 1.5, 0.5, true],
    ['a zero, which shows no unit', 0, 400, true],
    ['the same value', 5, 5, false],
  ])('%s: %d then %d is a revision: %s', (_case, first, latest, revised) => {
    const facts = [
      reported('CY2022', '2023-02-01', first),
      reported('CY2022', '2024-02-01', latest),
    ];
    expect(firstReported(row('CY2022', facts), indexPeriodFacts(facts))?.val).toBe(
      revised ? first : undefined,
    );
  });

  it('never reads another tag, another unit, another start, or a proxy statement as an earlier value', () => {
    const latest = reported('CY2022', '2024-02-01', 100);
    const facts = [
      reported('CY2022', '2020-01-01', 1, { tag: 'SalesRevenueNet' }),
      reported('CY2022', '2020-01-02', 2, { unit: 'EUR' }),
      reported('CY2022', '2020-01-03', 3, { start: '2022-07-01' }),
      reported('CY2022', '2020-01-04', 4, { form: 'DEF 14A' }),
      latest,
    ];
    expect(firstReported(row('CY2022', [latest]), indexPeriodFacts(facts))).toBeUndefined();
  });

  it('marks nothing on a value only a proxy statement holds', () => {
    const facts = [reported('CY2022', '2024-04-01', 7, { form: 'DEF 14A' })];
    expect(firstReported(row('CY2022', facts), indexPeriodFacts(facts))).toBeUndefined();
  });

  it('marks a year-to-date row, which carries no frame', () => {
    const facts = [
      reported('CY2023Q2', '2023-08-01', 10, { start: '2023-01-01', form: '10-Q' }),
      reported('CY2023Q2', '2024-08-01', 12, { start: '2023-01-01', form: '10-Q' }),
    ];
    const ytd: SeriesRow = { ...(facts[1] as SourcedUnit), period: '2023-01-01/2023-06-30' };
    expect(firstReported(ytd, indexPeriodFacts(facts))?.val).toBe(10);
  });
});

describe('basisBreakCaveat on recorded filers (#337)', () => {
  it('names the spin-off seam with the restating filing and the like-for-like value', () => {
    const caveat = recordedBreaks('GE', 'revenue', 'annual', 10);
    // The 8-K recast of 2023-04-25 gave 2020 on the new basis, and never 2019.
    expect(pairs(caveat)).toEqual(['CY2019/CY2020', 'CY2021/CY2022']);
    expect(caveat).toContain(
      "CY2021 to CY2022: CY2022 is 58,100,000,000 on CY2021's basis, restated to 29,139,000,000 by the 10-K filed 2025-02-03 (0000040545-25-000015).",
    );
  });

  it('leaves out a revision under 1% (GE CY2007/CY2008, 0.04%)', () => {
    expect(pairs(recordedBreaks('GE', 'revenue', 'annual'))).not.toContain('CY2007/CY2008');
  });

  it('names no pair with a row outside the rows shown', () => {
    expect(marks('GE', 'revenue', 'annual', 3).map(([period]) => period)).toEqual(['CY2023']);
    expect(recordedBreaks('GE', 'revenue', 'annual', 3)).toBeUndefined();
  });

  it('names a quarterly restatement whose neighbor has no counterpart on the new basis', () => {
    const caveat = recordedBreaks('TSLA', 'net_income', 'quarterly');
    expect(pairs(caveat)).toContain('CY2023Q3/CY2024Q1');
    expect(caveat).toMatch(
      /CY2023Q3 to CY2024Q1: CY2024Q1 was last 1,129,000,000, restated to 1,390,000,000 by the /,
    );
  });

  it('reads a split repeated quarter by quarter in the next year’s 10-Qs as one restatement', () => {
    const named = pairs(recordedBreaks('WMT', 'eps_diluted', 'quarterly'));
    expect(named).toContain('CY2022Q3/CY2023Q1');
    expect(named).not.toContain('CY2023Q1/CY2023Q2');
    expect(named).not.toContain('CY2023Q2/CY2023Q3');
  });

  it('names no break where the amendment repeats the neighboring years', () => {
    expect(recordedBreaks('SPCE', 'net_income', 'annual')).toBeUndefined();
  });

  it('is silent on a series never revised', () => {
    expect(recordedBreaks('HD', 'revenue', 'annual')).toBeUndefined();
  });
});

describe('basisBreakCaveat rules (#337)', () => {
  /** CY2021 last reported on 2023-02-01; CY2022 restated from `from` to `to` on 2024-02-01. */
  const seam = (from: number, to: number) => [
    reported('CY2021', '2022-02-01', 90),
    reported('CY2021', '2023-02-01', 90),
    reported('CY2022', '2023-02-01', from),
    reported('CY2022', '2024-02-01', to),
  ];
  const caveat = (
    facts: readonly SourcedUnit[],
    rows: readonly SeriesRow[],
    periodType: 'all' | 'annual' | 'quarterly' | 'ytd' = 'annual',
  ) => basisBreakCaveat(rows, indexPeriodFacts(facts), periodType);
  const years = (facts: readonly SourcedUnit[]) => [row('CY2022', facts), row('CY2021', facts)];

  it.each([
    [100, 101, true],
    [3, 3.03, true],
    [1000, 1009, false],
    [-100, -101, true],
    [100, -100, true],
    [0, 5, true],
  ])('a move from %d to %d is a break: %s', (from, to, named) => {
    const facts = seam(from, to);
    expect(caveat(facts, years(facts)) !== undefined).toBe(named);
  });

  it('is silent when the restating filing, or a later one, reports the neighbor too', () => {
    const sameFiling = [...seam(100, 200), reported('CY2021', '2024-02-01', 90)];
    expect(caveat(sameFiling, years(sameFiling))).toBeUndefined();
    const later = [...seam(100, 200), reported('CY2021', '2024-06-01', 90)];
    expect(caveat(later, years(later))).toBeUndefined();
  });

  it('measures from the first filing to give the revised value, not the latest to repeat it', () => {
    const facts = [
      ...seam(100, 200),
      reported('CY2021', '2024-02-02', 90),
      reported('CY2022', '2025-02-01', 200),
    ];
    // CY2021 was reported after the 2024-02-01 restatement, before the 2025 repeat.
    expect(caveat(facts, years(facts))).toBeUndefined();
  });

  it('gives the last value before the restatement when the neighbor’s filing did not report the period', () => {
    const facts = [
      reported('CY2021', '2022-02-01', 90),
      reported('CY2022', '2023-02-01', 100),
      reported('CY2022', '2023-08-01', 150, { form: '8-K' }),
      reported('CY2022', '2024-02-01', 200),
    ];
    expect(caveat(facts, years(facts))).toContain(
      'CY2022 was last 150, restated to 200 by the 10-K filed 2024-02-01 (accn-2024-02-01).',
    );
  });

  it('names a revised row older than its neighbor', () => {
    const facts = [
      reported('CY2021', '2022-02-01', 100),
      reported('CY2022', '2023-02-01', 90),
      reported('CY2021', '2024-02-01', 200),
    ];
    const text = caveat(facts, years(facts));
    expect(pairs(text)).toEqual(['CY2021/CY2022']);
    expect(text).toContain('CY2021 was last 100, restated to 200 by ');
  });

  it('never compares rows two tags supplied', () => {
    const facts = seam(100, 200).map((fact) =>
      fact.end === '2021-12-31' ? { ...fact, tag: 'SalesRevenueNet' } : fact,
    );
    expect(
      caveat(facts, [row('CY2022', facts), row('CY2021', facts, 'SalesRevenueNet')]),
    ).toBeUndefined();
  });

  /** Two quarters restated `days` apart by separate 10-Qs. */
  const quarters = (secondFiled: string) => [
    reported('CY2023Q1', '2023-05-01', 100, { form: '10-Q' }),
    reported('CY2023Q2', '2023-08-01', 100, { form: '10-Q' }),
    reported('CY2023Q1', '2024-01-01', 50, { form: '10-Q' }),
    reported('CY2023Q2', secondFiled, 50, { form: '10-Q' }),
  ];

  it.each([
    ['2024-12-06', 340, false],
    ['2024-12-07', 341, true],
  ])(
    'two quarters restated by filings on 2024-01-01 and %s, %d days apart, are a break: %s',
    (filed, _days, named) => {
      const facts = quarters(filed);
      const rows = [row('CY2023Q2', facts), row('CY2023Q1', facts)];
      for (const periodType of ['quarterly', 'all'] as const) {
        expect(caveat(facts, rows, periodType) !== undefined).toBe(named);
      }
    },
  );

  it('excuses quarterly restatements only when both quarters were revised', () => {
    const facts = quarters('2024-05-01').filter((fact) => fact.filed !== '2024-01-01');
    expect(
      pairs(caveat(facts, [row('CY2023Q2', facts), row('CY2023Q1', facts)], 'quarterly')),
    ).toEqual(['CY2023Q1/CY2023Q2']);
  });

  it('excuses year-to-date restatements a quarter apart, and never annual ones', () => {
    const ytd = quarters('2024-05-01').map(({ start: _start, ...fact }) => ({
      ...fact,
      start: '2022-10-01',
    }));
    const intervals = ['2023-06-30', '2023-03-31'].map((end): SeriesRow => {
      const latest = ytd.filter((fact) => fact.end === end).at(-1) as SourcedUnit;
      return { ...latest, period: `2022-10-01/${end}` };
    });
    expect(caveat(ytd, intervals, 'ytd')).toBeUndefined();

    const annual = [
      reported('CY2021', '2022-02-01', 100),
      reported('CY2022', '2023-02-01', 100),
      reported('CY2021', '2023-03-01', 50),
      reported('CY2022', '2023-09-01', 50),
    ];
    expect(pairs(caveat(annual, years(annual)))).toEqual(['CY2021/CY2022']);
  });

  it('reads instants a year apart under annual, and quarter ends otherwise', () => {
    const facts = [
      reported('CY2022Q4I', '2023-02-01', 100),
      reported('CY2023Q1I', '2023-05-01', 100, { form: '10-Q' }),
      reported('CY2022Q4I', '2024-01-01', 50),
      reported('CY2023Q1I', '2024-05-01', 50, { form: '10-Q' }),
    ];
    const rows = [row('CY2023Q1I', facts), row('CY2022Q4I', facts)];
    expect(caveat(facts, rows, 'quarterly')).toBeUndefined();
    expect(caveat(facts, rows, 'annual')).toBeDefined();
  });

  it('under all, compares years with years and quarters with quarters', () => {
    const facts = [...seam(100, 200), reported('CY2023Q1', '2023-05-01', 25, { form: '10-Q' })];
    const rows = [row('CY2023Q1', facts), row('CY2022', facts), row('CY2021', facts)];
    expect(pairs(caveat(facts, rows, 'all'))).toEqual(['CY2021/CY2022']);
  });

  describe('a restated period between two that were not', () => {
    /** CY2022Q4I restated to 50 in 2025; the quarters beside it never reported again. */
    const between = (later: SourcedUnit[], extra: SourcedUnit[] = []) => {
      const before = reported('CY2022', '2022-11-01', 90, { end: '2022-09-30' });
      const { start: _start, ...third } = before;
      const facts = [
        third,
        reported('CY2022Q4I', '2023-02-01', 100),
        reported('CY2022Q4I', '2025-02-01', 50),
        ...later,
        ...extra,
      ];
      const oldest: SeriesRow = { ...third, frame: 'CY2022Q3I', period: 'CY2022Q3I' };
      return caveat(facts, [row('CY2023Q1I', facts), row('CY2022Q4I', facts), oldest], 'quarterly');
    };

    it('is described once, naming both neighbors', () => {
      const text = between([
        reported('CY2023Q1I', '2023-05-01', 95, { form: '10-Q' }),
        reported('CY2022Q4I', '2023-05-01', 100, { form: '10-Q' }),
      ]);
      expect(pairs(text)).toEqual(['CY2022Q3I/CY2022Q4I', 'CY2022Q4I/CY2023Q1I']);
      expect(text).toMatch(
        /this tag\. CY2022Q3I to CY2022Q4I to CY2023Q1I: CY2022Q4I is 100 on CY2023Q1I's basis, restated to 50 by the 10-K filed 2025-02-01 \(accn-2025-02-01\)\.$/,
      );
    });

    it('gives both earlier values when one neighbor’s basis and the last report differ', () => {
      const text = between([
        reported('CY2023Q1I', '2023-05-01', 95, { form: '10-Q' }),
        reported('CY2022Q4I', '2023-05-01', 100, { form: '10-Q' }),
        reported('CY2022Q4I', '2024-02-01', 80),
      ]);
      expect(text).toContain(
        "CY2022Q4I is 100 on CY2023Q1I's basis and was last 80, restated to 50 by the ",
      );
    });
  });

  it('names every break in one caveat, oldest first', () => {
    const facts = [
      ...seam(100, 200),
      reported('CY2023Q1', '2023-05-01', 100, { end: '2023-12-31' }),
      reported('CY2023Q1', '2026-02-01', 300, { end: '2023-12-31' }),
    ];
    const newest: SeriesRow = {
      ...reported('CY2023Q1', '2026-02-01', 300, { end: '2023-12-31' }),
      frame: 'CY2023',
      period: 'CY2023',
    };
    expect(pairs(caveat(facts, [newest, ...years(facts)]))).toEqual([
      'CY2021/CY2022',
      'CY2022/CY2023',
    ]);
  });
});

describe('unit-aware half-unit rounding (#348)', () => {
  it('suppresses cent rounding on HPE quarterly dividends_per_share (0.06 vs 0.055)', () => {
    expect(marks('HPE', 'dividends_per_share', 'quarterly')).toEqual([]);
    expect(recordedBreaks('HPE', 'dividends_per_share', 'quarterly')).toBeUndefined();
  });

  it('drops cent-rounded periods on RTX dividends_per_share while keeping genuine 2020 revisions', () => {
    const marked = marks('RTX', 'dividends_per_share', 'quarterly');
    expect(marked.map(([period, first]) => [period, first])).toEqual([
      ['CY2020Q3', 0.475],
      ['CY2020Q2', 0.475],
    ]);
    const caveat = recordedBreaks('RTX', 'dividends_per_share', 'quarterly');
    expect(pairs(caveat)).toEqual(['CY2020Q1/CY2020Q2']);
    expect(caveat).not.toContain('CY2008Q3');
    expect(caveat).not.toContain('CY2009Q1');
  });

  it('suppresses cent and 3-vs-4-decimal rounding on PG quarterly dividends_per_share', () => {
    expect(marks('PG', 'dividends_per_share', 'quarterly')).toEqual([]);
    expect(recordedBreaks('PG', 'dividends_per_share', 'quarterly')).toBeUndefined();
  });

  it('drops billions-rounded Citigroup assets while keeping genuine revisions and CY2021Q2I break', () => {
    const payload = recordedFacts('C');
    const series = seriesFromCompanyFacts(payload, 'us-gaap', ['Assets']);
    const facts = companyFactsUnits(payload, 'us-gaap', ['Assets']);
    const index = indexPeriodFacts(facts);
    const rows = (series?.series ?? []).map((item) => ({ ...item, period: item.frame }));
    const marked = rows.flatMap((item) => {
      const first = firstReported(item, index);
      return first ? [[item.period, item.val, first.val]] : [];
    });
    expect(marked).toEqual([
      ['CY2021Q2I', 2_291_000_000_000, 2_327_868_000_000],
      ['CY2021Q1I', 2_291_000_000_000, 2_314_266_000_000],
      ['CY2014Q4I', 1_842_181_000_000, 1_842_530_000_000],
      ['CY2013Q4I', 1_880_035_000_000, 1_880_382_000_000],
    ]);
    const caveat = basisBreakCaveat(rows, index, 'all');
    expect(pairs(caveat)).toEqual(['CY2021Q2I/CY2021Q3I']);
  });

  it('preserves recorded 1-cent revisions on WMT (3.7 -> 3.71) and C (1 -> 1.01)', () => {
    expect(marks('WMT', 'eps_diluted', 'annual')).toContainEqual([
      'CY2009',
      3.7,
      expect.any(String),
      expect.any(String),
    ]);
    expect(marks('C', 'eps_diluted', 'quarterly')).toContainEqual([
      'CY2013Q3',
      1,
      expect.any(String),
      expect.any(String),
    ]);
  });

  it.each([
    // Cent & mill rounding on /shares units (suppressed)
    ['cent half-unit (HPE)', 'USD/shares', 0.06, 0.055, false],
    ['cent half-unit IEEE-754 (RTX 0.39 -> 0.385)', 'USD/shares', 0.39, 0.385, false],
    ['cent half-unit (RTX 0.43 -> 0.425)', 'USD/shares', 0.43, 0.425, false],
    ['negative cent half-unit symmetric', 'USD/shares', -0.39, -0.385, false],
    ['EUR/shares cent rounding', 'EUR/shares', 0.48, 0.4818, false],
    ['JSON-trimmed whole dollar to sub-cent', 'USD/shares', 1, 1.004, false],
    ['3-vs-4-decimal rounding (PG)', 'USD/shares', 0.663, 0.6629, false],
    ['exact half-mill rounding', 'USD/shares', 0.001, 0.0015, false],
    // Real 1-cent & past-half-unit revisions on /shares units (preserved)
    ['1-cent revision 1.39 -> 1.4', 'USD/shares', 1.39, 1.4, true],
    ['1-cent revision IEEE-754 (WMT 3.7 -> 3.71)', 'USD/shares', 3.7, 3.71, true],
    ['1-cent revision IEEE-754 (JPM 5.34 -> 5.33)', 'USD/shares', 5.34, 5.33, true],
    ['1-cent revision from integer (C 1 -> 1.01)', 'USD/shares', 1, 1.01, true],
    ['negative 1-cent revision (-0.93 -> -0.92)', 'USD/shares', -0.93, -0.92, true],
    ['past half-cent shift (0.05 -> 0.058)', 'USD/shares', 0.05, 0.058, true],
    ['just past half-cent shift (0.05 -> 0.0551)', 'USD/shares', 0.05, 0.0551, true],
    ['past half-mill shift (0.663 -> 0.6636)', 'USD/shares', 0.663, 0.6636, true],
    ['high-priced per-share does not use whole-thousand step', 'USD/shares', 1_000, 1_200, true],
    // Zero carries no rounding unit (preserved)
    ['zero to 400 USD', 'USD', 0, 400, true],
    ['zero to 0.004 USD/shares', 'USD/shares', 0, 0.004, true],
    ['zero to 0.0004 USD/shares', 'USD/shares', 0, 0.0004, true],
    ['0.004 to zero USD/shares', 'USD/shares', 0.004, 0, true],
    // Non-/shares units never get fractional rounding (preserved)
    ['pure ratio 0.06 -> 0.055', 'pure', 0.06, 0.055, true],
    ['FX unit USD/EUR 0.06 -> 0.055', 'USD/EUR', 0.06, 0.055, true],
    // Billions rounding on scale units (both sides of half-billion)
    [
      'billions rounding (C 2,411,834M -> 2,412B)',
      'USD',
      2_411_834_000_000,
      2_412_000_000_000,
      false,
    ],
    ['negative billions rounding symmetric', 'USD', -2_412_000_000_000, -2_411_834_000_000, false],
    ['exact half-billion rounding', 'USD', 2_411_500_000_000, 2_412_000_000_000, false],
    ['1 dollar past half-billion is a revision', 'USD', 2_411_499_999_999, 2_412_000_000_000, true],
    ['past half-billion (2,411,200M -> 2,412B)', 'USD', 2_411_200_000_000, 2_412_000_000_000, true],
    ['past half-billion (1,000M -> 1,800M)', 'USD', 1_000_000_000, 1_800_000_000, true],
  ])('%s (%s: %d -> %d) is a revision: %s', (_label, unit, first, latest, revised) => {
    const facts = [
      reported('CY2022', '2023-02-01', first, { unit }),
      reported('CY2022', '2024-02-01', latest, { unit }),
    ];
    expect(firstReported(row('CY2022', facts), indexPeriodFacts(facts))?.val).toBe(
      revised ? first : undefined,
    );
  });

  it('guards breakBetween against rounding in a 3-filing sequence (0.10 -> 0.055 -> 0.06)', () => {
    // Filing 1 reported 0.10; Filing 2 restated CY2021 to 0.055 alongside CY2022; Filing 3
    // repeated CY2021 rounded to the cent (0.06). CY2021 still carries first_reported 0.10,
    // but CY2021 vs CY2022 shares Filing 2's basis (0.055 vs 0.06 is rounding, not a break).
    const roundedSequence = [
      reported('CY2021', '2022-02-01', 0.1, { unit: 'USD/shares' }),
      reported('CY2021', '2023-02-01', 0.055, { unit: 'USD/shares' }),
      reported('CY2022', '2023-02-01', 0.06, { unit: 'USD/shares' }),
      reported('CY2021', '2024-02-01', 0.06, { unit: 'USD/shares' }),
    ];
    const index = indexPeriodFacts(roundedSequence);
    const rows = [row('CY2022', roundedSequence), row('CY2021', roundedSequence)];
    expect(firstReported(row('CY2021', roundedSequence), index)?.val).toBe(0.1);
    expect(basisBreakCaveat(rows, index, 'annual')).toBeUndefined();

    // Contrast: when Filing 3 moves past half a cent (0.055 -> 0.07), the break fires.
    const realMove = [
      reported('CY2021', '2022-02-01', 0.1, { unit: 'USD/shares' }),
      reported('CY2021', '2023-02-01', 0.055, { unit: 'USD/shares' }),
      reported('CY2022', '2023-02-01', 0.06, { unit: 'USD/shares' }),
      reported('CY2021', '2024-02-01', 0.07, { unit: 'USD/shares' }),
    ];
    const realRows = [row('CY2022', realMove), row('CY2021', realMove)];
    expect(pairs(basisBreakCaveat(realRows, indexPeriodFacts(realMove), 'annual'))).toEqual([
      'CY2021/CY2022',
    ]);
  });
});
