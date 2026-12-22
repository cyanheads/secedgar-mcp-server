/**
 * @fileoverview Tests for restated values and basis breaks in a series (#337), against
 * recorded companyfacts and against constructed facts on both sides of each limit.
 * @module tests/services/edgar/series-revisions
 */

import { describe, expect, it } from 'vitest';
import type { SourcedUnit } from '@/services/edgar/concept-series.js';
import {
  basisBreakCaveat,
  firstReported,
  indexPeriodFacts,
  type SeriesRow,
} from '@/services/edgar/series-revisions.js';
import { recordedSeries } from '../../support/recorded-series.js';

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
