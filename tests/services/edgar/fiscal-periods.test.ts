/**
 * @fileoverview Tests for the shared fiscal-period caveats — the cross-company
 * frame warning `fetch_frames` emits, the per-filer missing-quarter
 * detection `get_financials` / `get_snapshot` / `compare_companies` emit (#95),
 * and the one-quarter-a-year caveat pointing `get_financials` at its year-to-date
 * values (#284).
 * @module tests/services/edgar/fiscal-periods
 */

import { describe, expect, it } from 'vitest';
import {
  type ConceptLine,
  type FramedPeriod,
  fiscalQ4Caveats,
  missingQuarterCaveats,
  quarterSum,
  type SingleQuarterCaveatOptions,
  singleQuarterCaveats,
  type YtdInterval,
} from '@/services/edgar/fiscal-periods.js';

/** Frames for a filer reporting `quarters` each year across `years`. */
function frames(years: number[], quarters: number[]): string[] {
  return years.flatMap((year) => quarters.map((q) => `CY${year}Q${q}`));
}

const revenue: ConceptLine = { concept: 'revenue', tag: 'Revenues', unit: 'USD' };
const epsDiluted: ConceptLine = {
  concept: 'eps_diluted',
  tag: 'EarningsPerShareDiluted',
  unit: 'USD/shares',
};

/** The caveats of one line, whose quarters sum unless `line` says otherwise. */
const missingFor = (quarterFrames: Iterable<string>, line = revenue) =>
  missingQuarterCaveats([{ ...line, frames: quarterFrames }]).map(({ caveat }) => caveat);
const singleFor = (
  framed: Iterable<FramedPeriod>,
  ytd: Iterable<YtdInterval>,
  options?: SingleQuarterCaveatOptions,
  line = revenue,
) => singleQuarterCaveats(line, framed, ytd, options);

/** Whether the four quarters sum to the year, decided by the tag before the unit (#332). */
describe('quarterSum', () => {
  it.each([
    // Dividends per share, whatever unit the filer tagged them in.
    ['CommonStockDividendsPerShareDeclared', 'USD/shares', 'always'],
    ['CommonStockDividendsPerShareCashPaid', 'pure', 'always'],
    ['DividendsRecognisedAsDistributionsToOwnersPerShare', 'EUR/shares', 'always'],
    ['DividendsPaidOrdinarySharesPerShare', 'USD/shares', 'always'],
    // Any other per-share value, in any unit but a share count.
    ['EarningsPerShareBasic', 'USD/shares', 'never'],
    ['EarningsPerShareDiluted', 'pure', 'never'],
    ['DilutedEarningsLossPerShare', 'USD/shares', 'never'],
    ['IncomeLossFromContinuingOperationsPerBasicShare', 'USD/shares', 'never'],
    ['IncomeLossFromExtraordinaryItemsNetOfTaxPerDilutedShare', 'USD', 'never'],
    ['IncomeLossFromContinuingOperationsPerBasicAndDilutedShare', 'USD/shares', 'never'],
    // An average, a maximum, or a minimum.
    ['WeightedAverageNumberOfDilutedSharesOutstanding', 'shares', 'never'],
    ['AdjustedWeightedAverageShares', 'shares', 'never'],
    ['ImpairedFinancingReceivableAverageRecordedInvestment', 'USD', 'never'],
    ['LineOfCreditFacilityMaximumAmountOutstandingDuringPeriod', 'USD', 'never'],
    // Money.
    ['Revenues', 'USD', 'always'],
    ['ProfitLossAttributableToOwnersOfParent', 'EUR', 'always'],
    // Share counts: a flow sums, anything else may not.
    ['StockRepurchasedAndRetiredDuringPeriodShares', 'shares', 'always'],
    [
      'ShareBasedCompensationArrangementByShareBasedPaymentAwardOptionsGrantsInPeriod',
      'shares',
      'always',
    ],
    ['TreasuryStockSharesAcquired', 'shares', 'always'],
    ['SharesPaidForTaxWithholdingForShareBasedCompensation', 'shares', 'always'],
    ['IncrementalCommonSharesAttributableToShareBasedPaymentArrangements', 'shares', 'unknown'],
    ['AntidilutiveSecuritiesExcludedFromComputationOfEarningsPerShareAmount', 'shares', 'unknown'],
    // Everything else.
    ['EffectiveIncomeTaxRateContinuingOperations', 'pure', 'unknown'],
    ['DebtInstrumentInterestRateDuringPeriod', 'pure', 'unknown'],
    ['NumberOfReportableSegments', 'segment', 'unknown'],
  ])('%s in %s: %s', (tag, unit, sum) => {
    expect(quarterSum(tag, unit)).toBe(sum);
  });
});

describe('fiscalQ4Caveats', () => {
  it('flags a duration quarterly period with the affected fiscal-year-ends', () => {
    const caveats = fiscalQ4Caveats('CY2025Q2');
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('calendar Q2');
    expect(caveats[0]).toContain('MSFT Jun-end');
  });

  it('places January year-ends in Q4, where their fiscal Q4 actually falls', () => {
    // WMT's fiscal Q4 runs Nov-Jan, which SEC frames as calendar Q4 — it reports
    // CY####Q1 like any other filer, so listing it under Q1 misdirects the caller.
    expect(fiscalQ4Caveats('CY2025Q4')[0]).toContain('WMT/TGT Jan-end');
    expect(fiscalQ4Caveats('CY2025Q1')[0]).not.toContain('WMT');
  });

  it('stays silent for annual and instant periods', () => {
    expect(fiscalQ4Caveats('CY2025')).toEqual([]);
    expect(fiscalQ4Caveats('CY2025Q2I')).toEqual([]);
  });
});

describe('missingQuarterCaveats (#95)', () => {
  it('names the calendar quarter a June-fiscal-year-end filer never frame-tags', () => {
    // Microsoft's fiscal Q4 (Apr-Jun) is the 10-K residual, so CY####Q2 never appears.
    const caveats = missingFor(frames([2023, 2024, 2025], [1, 3, 4]));
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('Calendar Q2');
    expect(caveats[0]).toContain('10-K residual');
  });

  it('names Q4 for a calendar-fiscal-year filer', () => {
    const caveats = missingFor(frames([2023, 2024], [1, 2, 3]));
    expect(caveats[0]).toContain('Calendar Q4');
  });

  it('stays silent when a single year of data is all there is', () => {
    expect(missingFor(frames([2024], [1, 3, 4]))).toEqual([]);
  });

  it('stays silent when years disagree about which quarter is missing', () => {
    expect(missingFor([...frames([2023], [1, 3, 4]), ...frames([2024], [1, 2, 3])])).toEqual([]);
  });

  it('stays silent when a year inside the recent window reports all four quarters', () => {
    expect(missingFor([...frames([2023], [1, 2, 3, 4]), ...frames([2024], [1, 3, 4])])).toEqual([]);
  });

  it('reads the current tagging regime, not the whole history', () => {
    // SEC frame-tagged all four calendar quarters before ~CY2021 and drops the
    // fiscal-Q4 quarter after. Microsoft's real series has exactly this shape;
    // reading the full history would let the older years mask the live gap.
    const microsoft = [
      ...frames([2015, 2016, 2017, 2018, 2019, 2020], [1, 2, 3, 4]),
      ...frames([2022, 2023, 2024, 2025], [1, 3, 4]),
    ];
    expect(missingFor(microsoft)[0]).toContain('Calendar Q2');
  });

  it('names Q3 for a September-fiscal-year-end filer under the same regime shift', () => {
    const apple = [
      ...frames([2018, 2019, 2020], [1, 2, 3, 4]),
      ...frames([2022, 2023, 2024, 2025], [1, 2, 4]),
    ];
    expect(missingFor(apple)[0]).toContain('Calendar Q3');
  });

  it('stays silent for a series that predates the regime shift entirely', () => {
    expect(missingFor(frames([2015, 2016, 2017, 2018], [1, 2, 3, 4]))).toEqual([]);
  });

  it('names both quarters a two-per-year filer never frame-tags (#100)', () => {
    // Costco's real shape: three tagged quarters a year until ~CY2020, two after.
    // Its fiscal Q2 and fiscal Q4 durations both fall outside the quarters SEC
    // frames, so half the grid is absent — the detector must report the pair
    // rather than treat two tagged quarters as a year too sparse to count. The
    // window must still not reach back to the older three-quarter regime and
    // name a gap that no longer describes the series.
    const costco = [
      ...frames([2017, 2018, 2019, 2020], [1, 3, 4]),
      ...frames([2021, 2022, 2023, 2024, 2025], [1, 4]),
    ];
    const caveats = missingFor(costco);
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('Calendar Q2 and Q3');
    expect(caveats[0]).toContain('10-K residual');
    // The single-quarter derivation advice does not hold for two gaps.
    expect(caveats[0]).not.toContain('minus the three reported quarters');
    expect(caveats[0]).toContain('never one at a time');
  });

  it('reports exactly two absent quarters as a pair, not one of them (#100)', () => {
    const caveats = missingFor(frames([2023, 2024, 2025], [2, 4]));
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('Calendar Q1 and Q3');
    expect(caveats[0]).not.toContain('Calendar Q1 carries');
  });

  it('keeps the singular wording and derivation advice for a single gap (#100)', () => {
    const caveats = missingFor(frames([2023, 2024], [1, 2, 3]));
    expect(caveats[0]).toContain('Calendar Q4 carries');
    expect(caveats[0]).toContain('minus the three reported quarters');
    expect(caveats[0]).not.toContain(' and Q');
  });

  it('stays silent when two-quarter years disagree about which pair is absent (#100)', () => {
    // Together these years cover all four quarters, so nothing is absent from
    // every year — a filer changing its tagging must not produce a caveat.
    expect(missingFor([...frames([2024], [1, 4]), ...frames([2025], [2, 3])])).toEqual([]);
  });

  it('ignores a year too sparse to carry signal (a single tagged quarter)', () => {
    // The 2022 stub is one quarter — below the per-year quorum, so it cannot
    // drag a third quarter into the absent set; 2023-2024 still agree on Q2.
    const caveats = missingFor([...frames([2022], [3]), ...frames([2023, 2024], [1, 3, 4])]);
    expect(caveats[0]).toContain('Calendar Q2 carries');
    expect(caveats[0]).not.toContain('and Q4');
  });

  it('never names more than two absent quarters (#100)', () => {
    // Two years reporting one quarter each would leave three absent; the per-year
    // quorum excludes both, so the window falls below MIN_YEARS and stays silent.
    expect(missingFor([...frames([2024], [1]), ...frames([2025], [1])])).toEqual([]);
  });

  it('ignores annual and instant frames entirely', () => {
    expect(missingFor(['CY2023', 'CY2024', 'CY2023Q3I', 'CY2024Q3I'])).toEqual([]);
  });

  describe('lines whose quarters do not sum (#332)', () => {
    const [one, two] = [frames([2023, 2024], [1, 2, 4]), frames([2023, 2024], [1, 4])];
    const taxRate: ConceptLine = {
      concept: 'tax_rate',
      tag: 'EffectiveIncomeTaxRateContinuingOperations',
      unit: 'pure',
    };

    it.each([
      [
        'one quarter, never',
        one,
        epsDiluted,
        "Use period_type='annual' for the full-year figure. The missing quarter of eps_diluted cannot be derived by subtraction, because its quarterly values do not sum to the annual one. Read it in the earnings release (8-K item 2.02, or a 6-K for a foreign private issuer).",
      ],
      [
        'two quarters, never',
        two,
        epsDiluted,
        "Use period_type='annual' for the full-year figure. The missing quarters of eps_diluted cannot be derived by subtraction, because its quarterly values do not sum to the annual one. Read them in the earnings releases (8-K item 2.02, or a 6-K for a foreign private issuer).",
      ],
      [
        'one quarter, unknown',
        one,
        taxRate,
        "Use period_type='annual' for the full-year figure. tax_rate is not known to add up across quarters, so read its missing quarter in the earnings release (8-K item 2.02, or a 6-K for a foreign private issuer) instead of deriving it by subtraction.",
      ],
      [
        'two quarters, unknown',
        two,
        taxRate,
        "Use period_type='annual' for the full-year figure. tax_rate is not known to add up across quarters, so read its missing quarters in the earnings releases (8-K item 2.02, or a 6-K for a foreign private issuer) instead of deriving them by subtraction.",
      ],
    ])('points at the earnings release: %s', (_case, quarterFrames, line, advice) => {
      const [caveat, ...rest] = missingFor(quarterFrames, line);
      expect(rest).toEqual([]);
      expect(caveat?.endsWith(` ${advice}`)).toBe(true);
      expect(caveat).not.toMatch(/minus|derived together/);
    });
  });

  it('shares a caveat between lines with the same gap and the same answer, and no others (#332)', () => {
    const line = (concept: string, tag: string, unit: string, quarters: number[]) => ({
      concept,
      tag,
      unit,
      frames: frames([2023, 2024], quarters),
    });
    const caveats = missingQuarterCaveats([
      line('revenue', 'Revenues', 'USD', [1, 4]),
      line('dividends_per_share', 'CommonStockDividendsPerShareDeclared', 'USD/shares', [1, 3, 4]),
      line('eps_diluted', 'EarningsPerShareDiluted', 'USD/shares', [1, 4]),
      line('interest_expense', 'InterestExpense', 'USD', [1, 2, 3, 4]),
      line('net_income', 'NetIncomeLoss', 'USD', [1, 4]),
      line('shares_diluted', 'WeightedAverageNumberOfDilutedSharesOutstanding', 'shares', [1, 4]),
    ]);

    expect(caveats.map(({ concepts }) => concepts)).toEqual([
      ['revenue', 'net_income'],
      ['dividends_per_share'],
      ['eps_diluted', 'shares_diluted'],
    ]);
    const absent = caveats.map(({ caveat }) => /^Calendar (.+?) carr/.exec(caveat)?.[1]);
    expect(absent).toEqual(['Q2 and Q3', 'Q2', 'Q2 and Q3']);
    expect(caveats[2]?.caveat).toContain(
      'The missing quarters of eps_diluted and shares_diluted cannot be derived by subtraction, because their quarterly values',
    );
  });
});

describe('singleQuarterCaveats (#284, #289, #302)', () => {
  const qPeriod = (frame: string, start: string, end: string): FramedPeriod => ({
    frame,
    start,
    end,
  });

  /** Tesla's calendar-year operating cash flow: discrete Q1 + 6M and 9M YTDs. */
  const teslaFramed: FramedPeriod[] = [
    qPeriod('CY2026Q1', '2026-01-01', '2026-03-31'),
    qPeriod('CY2025Q1', '2025-01-01', '2025-03-31'),
    qPeriod('CY2024Q1', '2024-01-01', '2024-03-31'),
    qPeriod('CY2023Q1', '2023-01-01', '2023-03-31'),
    { frame: 'CY2025', start: '2025-01-01', end: '2025-12-31' },
    { frame: 'CY2024', start: '2024-01-01', end: '2024-12-31' },
    { frame: 'CY2023', start: '2023-01-01', end: '2023-12-31' },
  ];
  const teslaYtd: YtdInterval[] = [
    { start: '2025-01-01', end: '2025-06-30' },
    { start: '2025-01-01', end: '2025-09-30' },
    { start: '2024-01-01', end: '2024-06-30' },
    { start: '2024-01-01', end: '2024-09-30' },
  ];

  it('points a calendar-year Q1-only series with 6M/9M YTDs at period_type "ytd" with the Q2/Q3/Q4 recipe', () => {
    expect(singleFor(teslaFramed, teslaYtd)).toEqual([
      'Only one quarter a year carries a frame-tagged value in this filer’s recent years: its interim reports give the later quarters only cumulatively, as year-to-date durations SEC does not frame. Pass period_type: "ytd" for them, then derive each fiscal quarter by subtraction — Q2 as the first year-to-date value minus Q1, Q3 as the second minus the first, Q4 as the annual value minus the second.',
    ]);
  });

  it('targets secedgar_get_financials when target is "get_financials" (#302)', () => {
    const caveats = singleFor(teslaFramed, teslaYtd, { target: 'get_financials' });
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('Use secedgar_get_financials with period_type: "ytd" for them');
    expect(caveats[0]).toContain('Q2 as the first year-to-date value minus Q1');
  });

  it.each([
    [
      'the Q2/Q3/Q4 recipe',
      teslaFramed,
      teslaYtd,
      'give the later quarters only cumulatively, as year-to-date durations SEC does not frame',
    ],
    [
      'the half-year recipe',
      [
        qPeriod('CY2025Q2', '2025-04-01', '2025-06-30'),
        qPeriod('CY2024Q2', '2024-04-01', '2024-06-30'),
      ],
      [
        { start: '2025-01-01', end: '2025-06-30' },
        { start: '2024-01-01', end: '2024-06-30' },
      ],
      'pair that discrete quarter with a cumulative half-year (H1) duration SEC does not frame',
    ],
    [
      'no recipe at all',
      [
        qPeriod('CY2025Q3', '2025-07-01', '2025-09-30'),
        qPeriod('CY2024Q3', '2024-07-01', '2024-09-30'),
      ],
      [{ start: '2025-01-01', end: '2025-06-30' }],
      'also include cumulative year-to-date durations SEC does not frame',
    ],
  ])('keeps the ytd pointer alone in place of %s (#332)', (_case, framed, ytd, interim) => {
    expect(singleFor(framed, ytd, undefined, epsDiluted)).toEqual([
      `Only one quarter a year carries a frame-tagged value in this filer’s recent years: its interim reports ${interim}. Pass period_type: "ytd" for them. The other quarters of eps_diluted cannot be derived by subtraction, because its quarterly values do not sum to the annual one. Read them in the earnings releases (8-K item 2.02, or a 6-K for a foreign private issuer).`,
    ]);
  });

  it('stays silent when the concept has no year-to-date facts to point at', () => {
    expect(singleFor(teslaFramed, [])).toEqual([]);
  });

  it('keeps the Q2/Q3/Q4 recipe for an off-calendar September filer whose fiscal Q1 falls in calendar Q4 (AAPL shape)', () => {
    const appleFramed: FramedPeriod[] = [
      qPeriod('CY2025Q4', '2025-09-28', '2025-12-27'),
      qPeriod('CY2024Q4', '2024-09-29', '2024-12-28'),
      qPeriod('CY2023Q4', '2023-10-01', '2023-12-30'),
    ];
    const appleYtd: YtdInterval[] = [
      { start: '2025-09-28', end: '2026-03-28' },
      { start: '2025-09-28', end: '2026-06-27' },
      { start: '2024-09-29', end: '2025-03-29' },
      { start: '2024-09-29', end: '2025-06-28' },
    ];
    const caveats = singleFor(appleFramed, appleYtd);
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('Q2 as the first year-to-date value minus Q1');
    expect(caveats[0]).toContain('Q3 as the second minus the first');
  });

  it('keeps the Q2/Q3/Q4 recipe for a March-fiscal-year-end filer whose fiscal Q1 falls in calendar Q2 (#289)', () => {
    // Keying on calendar quarter number '2' would misclassify this as half-year;
    // date alignment sees quarter.start === ytd.start with two YTD spans/year.
    const marchFyeFramed: FramedPeriod[] = [
      qPeriod('CY2025Q2', '2025-04-01', '2025-06-30'),
      qPeriod('CY2024Q2', '2024-04-01', '2024-06-30'),
    ];
    const marchFyeYtd: YtdInterval[] = [
      { start: '2025-04-01', end: '2025-09-30' },
      { start: '2025-04-01', end: '2025-12-31' },
      { start: '2024-04-01', end: '2024-09-30' },
      { start: '2024-04-01', end: '2024-12-31' },
    ];
    const caveats = singleFor(marchFyeFramed, marchFyeYtd);
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('Q2 as the first year-to-date value minus Q1');
    expect(caveats[0]).not.toContain('Q1 = H1');
  });

  it('emits the half-year recipe (Q1 = H1 − Q2, H2 = FY − H1) for NVS-shaped filers framing Q2 with one H1 YTD per year (#289)', () => {
    const nvsFramed: FramedPeriod[] = [
      qPeriod('CY2025Q2', '2025-04-01', '2025-06-30'),
      qPeriod('CY2024Q2', '2024-04-01', '2024-06-30'),
      qPeriod('CY2023Q2', '2023-04-01', '2023-06-30'),
    ];
    const nvsYtd: YtdInterval[] = [
      { start: '2025-01-01', end: '2025-06-30' },
      { start: '2024-01-01', end: '2024-06-30' },
      { start: '2023-01-01', end: '2023-06-30' },
    ];
    const caveats = singleFor(nvsFramed, nvsYtd);
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('Pass period_type: "ytd" for them');
    expect(caveats[0]).toContain('Q1 = H1 − Q2');
    expect(caveats[0]).toContain('H2 = FY − H1');
    expect(caveats[0]).not.toContain('Q3');
    expect(caveats[0]).not.toContain('second');

    const forCompare = singleFor(nvsFramed, nvsYtd, { target: 'get_financials' });
    expect(forCompare[0]).toContain('Use secedgar_get_financials with period_type: "ytd" for them');
    expect(forCompare[0]).toContain('Q1 = H1 − Q2');
  });

  it('emits the half-year recipe for an off-calendar half-year IFRS filer (June FYE framing Q4 as fiscal Q2) (#289)', () => {
    const junFyeHalfYear: FramedPeriod[] = [
      qPeriod('CY2025Q4', '2025-10-01', '2025-12-31'),
      qPeriod('CY2024Q4', '2024-10-01', '2024-12-31'),
    ];
    const junFyeYtd: YtdInterval[] = [
      { start: '2025-07-01', end: '2025-12-31' },
      { start: '2024-07-01', end: '2024-12-31' },
    ];
    const caveats = singleFor(junFyeHalfYear, junFyeYtd);
    expect(caveats).toHaveLength(1);
    expect(caveats[0]).toContain('Q1 = H1 − Q2');
    expect(caveats[0]).toContain('H2 = FY − H1');
  });

  it('points to period_type "ytd" without a subtraction recipe when dates match neither pattern (#289)', () => {
    // Disjoint dates: Q3 framed, H1 YTD
    const disjoint = singleFor(
      [
        qPeriod('CY2025Q3', '2025-07-01', '2025-09-30'),
        qPeriod('CY2024Q3', '2024-07-01', '2024-09-30'),
      ],
      [
        { start: '2025-01-01', end: '2025-06-30' },
        { start: '2024-01-01', end: '2024-06-30' },
      ],
    );
    expect(disjoint).toHaveLength(1);
    expect(disjoint[0]).toContain('Pass period_type: "ytd" for them');
    expect(disjoint[0]).not.toContain('minus');
    expect(disjoint[0]).not.toContain('−');

    // Only one YTD span per year starting on Q1 (never a 9M span)
    const singleYtdFromQ1 = singleFor(
      [
        qPeriod('CY2025Q1', '2025-01-01', '2025-03-31'),
        qPeriod('CY2024Q1', '2024-01-01', '2024-03-31'),
      ],
      [
        { start: '2025-01-01', end: '2025-06-30' },
        { start: '2024-01-01', end: '2024-06-30' },
      ],
    );
    expect(singleYtdFromQ1).toHaveLength(1);
    expect(singleYtdFromQ1[0]).toContain('Pass period_type: "ytd" for them');
    expect(singleYtdFromQ1[0]).not.toContain('Q3');
    expect(singleYtdFromQ1[0]).not.toContain('Q1 = H1');

    // 9M YTD ending on Q3 (prior gap is 6 months, not 1 quarter — must not emit H1 recipe)
    const nineMonthOnQ3 = singleFor(
      [
        qPeriod('CY2025Q3', '2025-07-01', '2025-09-30'),
        qPeriod('CY2024Q3', '2024-07-01', '2024-09-30'),
      ],
      [
        { start: '2025-01-01', end: '2025-09-30' },
        { start: '2024-01-01', end: '2024-09-30' },
      ],
    );
    expect(nineMonthOnQ3).toHaveLength(1);
    expect(nineMonthOnQ3[0]).toContain('Pass period_type: "ytd" for them');
    expect(nineMonthOnQ3[0]).not.toContain('H1');
    expect(nineMonthOnQ3[0]).not.toContain('minus');
  });

  it('stays silent with a single year of data', () => {
    expect(singleFor([qPeriod('CY2026Q1', '2026-01-01', '2026-03-31')], teslaYtd)).toEqual([]);
  });

  it('stays silent when a recent year carries two quarters', () => {
    expect(
      singleFor(
        [
          qPeriod('CY2024Q1', '2024-01-01', '2024-03-31'),
          qPeriod('CY2024Q3', '2024-07-01', '2024-09-30'),
          qPeriod('CY2025Q1', '2025-01-01', '2025-03-31'),
          qPeriod('CY2026Q1', '2026-01-01', '2026-03-31'),
        ],
        teslaYtd,
      ),
    ).toEqual([]);
  });

  it('reads the current tagging regime, not the whole history', () => {
    // Three quarters a year before the window, one a year inside it.
    const shifted: FramedPeriod[] = [
      ...frames([2016, 2017, 2018], [1, 2, 3]).map((frame) => ({ frame, end: '2018-09-30' })),
      ...teslaFramed,
    ];
    expect(singleFor(shifted, teslaYtd)).toHaveLength(1);
  });

  it('ignores annual and instant frames entirely', () => {
    expect(
      singleFor(
        [
          { frame: 'CY2024', start: '2024-01-01', end: '2024-12-31' },
          { frame: 'CY2025', start: '2025-01-01', end: '2025-12-31' },
          { frame: 'CY2024Q3I', end: '2024-09-30' },
          { frame: 'CY2025Q3I', end: '2025-09-30' },
        ],
        teslaYtd,
      ),
    ).toEqual([]);
  });

  it('never fires on a series the missing-quarter caveat describes, nor the reverse', () => {
    const microsoftFrames = frames([2024, 2025], [1, 3, 4]);
    const microsoftPeriods: FramedPeriod[] = microsoftFrames.map((frame) => ({
      frame,
      end: '2025-09-30',
    }));
    expect(missingFor(microsoftFrames)).toHaveLength(1);
    expect(singleFor(microsoftPeriods, teslaYtd)).toEqual([]);
    expect(missingFor(teslaFramed.map((p) => p.frame))).toEqual([]);
  });
});
