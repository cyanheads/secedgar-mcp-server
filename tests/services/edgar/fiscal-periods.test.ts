/**
 * @fileoverview The fiscal quarters SEC's data gives no value for: which concepts' quarters
 * add up, the warning `fetch_frames` gives about filers a quarterly frame misses, and the
 * gaps the per-company tools name by date and reason.
 * @module tests/services/edgar/fiscal-periods
 */

import { describe, expect, it } from 'vitest';
import {
  fiscalQ4Caveats,
  quarterGapCaveats,
  quarterGaps,
  quarterSum,
} from '@/services/edgar/fiscal-periods.js';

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

describe('quarterGaps', () => {
  const quarter = (start: string, end: string) => ({ start, end });
  /** A June filer's reported quarters: the fourth is the 10-K's alone. */
  const june = [
    quarter('2024-07-01', '2024-09-30'),
    quarter('2024-10-01', '2024-12-31'),
    quarter('2025-01-01', '2025-03-31'),
    quarter('2025-07-01', '2025-09-30'),
  ];
  const sources = { closedThrough: '2025-09-30', since: '2024-01-01', withheld: [] };

  it.each([
    ['never', [], 'never'],
    ['unknown', [], 'unknown'],
    ['always', [], 'unbounded'],
    ['always', [quarter('2025-04-01', '2025-06-30')], 'restated'],
  ] as const)(
    'gives a gap in a line whose quarters add up %s its reason',
    (sum, withheld, reason) => {
      expect(quarterGaps(june, { ...sources, sum, withheld })).toEqual([
        { start: '2025-04-01', end: '2025-06-30', reason },
      ]);
    },
  );

  it('counts a year the filer closed after its newest quarter', () => {
    const gaps = quarterGaps(june.slice(0, 3), {
      ...sources,
      closedThrough: '2025-06-30',
      sum: 'never',
    });
    expect(gaps).toEqual([{ start: '2025-04-01', end: '2025-06-30', reason: 'never' }]);
  });

  it('leaves out a gap before the window, and finds none in a 52/53-week calendar', () => {
    expect(quarterGaps(june, { ...sources, since: '2025-07-01', sum: 'never' })).toEqual([]);
    const weeks = [quarter('2025-09-01', '2025-11-23'), quarter('2025-11-24', '2026-02-15')];
    expect(quarterGaps(weeks, { ...sources, closedThrough: '2026-02-15', sum: 'always' })).toEqual(
      [],
    );
  });

  it('finds none in a series with no quarter', () => {
    expect(quarterGaps([], { ...sources, sum: 'always' })).toEqual([]);
  });
});

describe('quarterGapCaveats', () => {
  const gap = { start: '2025-04-01', end: '2025-06-30' };
  const earlier = { start: '2024-04-01', end: '2024-06-30' };
  const release =
    "(8-K item 2.02, listed by secedgar_get_material_events, or a foreign private issuer's 6-K).";

  it('shares a caveat between lines with the same gaps for the same reason, and no others', () => {
    const caveats = quarterGapCaveats([
      { concept: 'eps_basic', gaps: [{ ...gap, reason: 'never' }] },
      { concept: 'capex', gaps: [{ ...gap, reason: 'restated' }] },
      { concept: 'eps_diluted', gaps: [{ ...gap, reason: 'never' }] },
      { concept: 'revenue', gaps: [] },
    ]);

    expect(caveats).toEqual([
      {
        concepts: ['eps_basic', 'eps_diluted'],
        caveat: `SEC's XBRL data holds no quarterly value for 2025-04-01 to 2025-06-30. The quarters of eps_basic and eps_diluted do not add up to the year, so it is not derived from longer periods. Look for it in the earnings release ${release}`,
      },
      {
        concepts: ['capex'],
        caveat: `SEC's XBRL data holds no quarterly value for 2025-04-01 to 2025-06-30. Reported periods bound it, but their filings do not show one reporting basis (a value was restated between them, or no period is in both), so it is not derived. Look for it in the earnings release ${release}`,
      },
    ]);
  });

  it('names several gaps in one caveat', () => {
    const [caveat] = quarterGapCaveats([
      {
        concept: 'revenue',
        gaps: [
          { ...earlier, reason: 'unbounded' },
          { ...gap, reason: 'unbounded' },
        ],
      },
    ]);
    expect(caveat?.caveat).toBe(
      `SEC's XBRL data holds no quarterly value for 2024-04-01 to 2024-06-30 and 2025-04-01 to 2025-06-30. No two reported periods bound any of them, so they are not derived. Look for them in the earnings releases ${release}`,
    );
  });
});
