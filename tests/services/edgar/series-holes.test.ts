/**
 * @fileoverview Tests for the interior holes of an annual series and what fills them
 * (#342), against recorded companyfacts and against constructed facts on both sides of
 * each limit.
 * @module tests/services/edgar/series-holes
 */

import { describe, expect, it } from 'vitest';
import {
  companyFactsUnits,
  type FramedUnit,
  type RelatedTagReading,
  seriesFromCompanyFacts,
  type TagPrioritizedUnit,
} from '@/services/edgar/concept-series.js';
import { filerFiscalYearEndsWithComparatives } from '@/services/edgar/fact-periods.js';
import {
  type AnnualHoleSources,
  type AnnualSeriesRow,
  annualHoleCaveat,
} from '@/services/edgar/series-holes.js';
import { recordedFacts, recordedSeries } from '../../support/recorded-series.js';

/** The hole caveat of a recorded filer's full annual series. */
function recordedHoles(
  ticker: string,
  concept: string,
  overrides: Partial<AnnualHoleSources> = {},
): string | undefined {
  const { facts, related, rows, yearEnds } = recordedSeries(ticker, concept, 'annual');
  return annualHoleCaveat(rows, { facts, related, yearEnds, ...overrides });
}

const CASH_FLOW_TAG = 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations';

function fact(start: string | undefined, end: string, overrides: Partial<TagPrioritizedUnit> = {}) {
  return {
    accn: `accn-${end}`,
    end,
    filed: `${Number(end.slice(0, 4)) + 1}-02-15`,
    form: '10-K',
    fp: 'FY',
    fy: 2020,
    tag: 'OwnTag',
    tagIndex: 0,
    unit: 'USD',
    val: 100,
    ...(start === undefined ? {} : { start }),
    ...overrides,
  } satisfies TagPrioritizedUnit;
}

/** A calendar year's framed row. */
const year = (y: number, overrides: Partial<FramedUnit> = {}): FramedUnit => ({
  ...fact(`${y}-01-01`, `${y}-12-31`),
  frame: `CY${y}`,
  ...overrides,
});
/** A year-end balance. */
const balance = (y: number, monthDay = '12-31'): FramedUnit => ({
  ...fact(undefined, `${y}-${monthDay}`),
  frame: `CY${y}Q4I`,
});

const related = (tag: string, series: FramedUnit[], facts: TagPrioritizedUnit[] = []) =>
  ({
    facts,
    newest: series[0] as FramedUnit,
    note: `${tag} note.`,
    series,
    tag,
  }) satisfies RelatedTagReading;

const holes = (rows: FramedUnit[], sources: Partial<AnnualHoleSources> = {}) =>
  annualHoleCaveat(rows, {
    facts: rows.map((row) => ({ ...row, tagIndex: 0 })),
    related: [],
    ...sources,
  });

describe('annualHoleCaveat on recorded filers (#342)', () => {
  it('names the years a related tag holds, that tag, and its definition', () => {
    const caveat = recordedHoles('TSLA', 'operating_cash_flow');
    expect(caveat).toContain(
      `No annual row covers 2014-01-01 to 2015-12-31, between CY2013 and CY2016. The related tag ${CASH_FLOW_TAG} holds CY2014 and CY2015. It has a different definition and is never substituted for this concept: `,
    );
    expect(caveat).toContain(`Pass "${CASH_FLOW_TAG}" as concept to read it.`);
    expect(caveat).not.toContain('No tag of this concept');
  });

  it('names fiscal years the concept’s own tag reports under no frame, by date and latest filing', () => {
    const caveat = recordedHoles('WDC', 'revenue');
    expect(caveat).toContain(
      'No annual row covers 2011-07-02 to 2012-06-29, between CY2011 and CY2012; 2016-07-02 to 2017-06-30, between CY2016 and CY2017; 2022-07-02 to 2023-06-30, between CY2022 and CY2023.',
    );
    expect(caveat).toContain(
      'SalesRevenueGoodsNet reports 12,478,000,000 USD for 2011-07-02 to 2012-06-29 (10-K filed 2014-08-15, 0000106040-14-000015).',
    );
    // Fiscal 2017 is under both tags; the preferred one's only filing gives a 2016-07-06 start.
    expect(caveat).toContain(
      'RevenueFromContractWithCustomerExcludingAssessedTax reports 19,093,000,000 USD for 2016-07-06 to 2017-06-30 (10-K filed 2019-08-27, 0000106040-19-000058); 6,255,000,000 USD for 2022-07-02 to 2023-06-30 (10-K filed 2025-08-14, 0000106040-25-000038; first reported as 12,318,000,000 USD).',
    );
    expect(caveat).toContain('SEC gives those periods no frame, so no row holds them.');
    // Calendar keys skip these, and no fiscal year is missing there.
    expect(caveat).not.toMatch(/CY2014|CY2019|CY2025/);
  });

  it('names a transition period as less than a full year', () => {
    const caveat = recordedHoles('MOS', 'revenue');
    expect(caveat).toContain('No annual row covers 2013-06-01 to 2013-12-31, between ');
    expect(caveat).toContain(
      '4,765,900,000 USD for 2013-06-01 to 2013-12-31 (214 days, less than a full year; 10-K filed 2016-02-19, 0001618034-16-000025)',
    );
  });

  it('says so when no tag fills the hole', () => {
    expect(recordedHoles('GE', 'sga_expense')).toBe(
      'No annual row covers 2011-01-01 to 2012-12-31, between CY2010 and CY2013. No tag of this concept, or related tag, reports that period in an annual report.',
    );
  });

  it('names the fiscal-year ends no balance falls on, and the ones a related tag holds', () => {
    const caveat = recordedHoles('CAT', 'cash');
    expect(caveat).toContain(
      'No annual row falls on the fiscal-year ends 2010-12-31 to 2019-12-31, between CY2009Q4I and CY2020Q4I.',
    );
    expect(caveat).toContain(
      'The related tag CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents holds 2015-12-31 to 2019-12-31.',
    );
    expect(caveat).toContain(
      'No tag of this concept, or related tag, reports 2010-12-31 to 2014-12-31 in an annual report.',
    );
  });

  it('leaves out the definition another caveat on the line gives', () => {
    const caveat = recordedHoles('CAT', 'net_income', { defined: ['ProfitLoss'] });
    expect(caveat).toMatch(/The related tag ProfitLoss holds CY2011 to CY2020\.$/);
    expect(recordedHoles('CAT', 'net_income')).toContain('noncontrolling interests');
  });

  it('names an unframed balance under the concept’s own tag', () => {
    expect(recordedHoles('WMT', 'cash')).toContain(
      'CashAndCashEquivalentsAtCarryingValue reports 7,781,000,000 USD on 2013-01-31 (10-K filed 2016-03-30, 0000104169-16-000079).',
    );
  });

  it('names a transition period only a related tag’s unframed facts hold', () => {
    const caveat = recordedHoles('MOS', 'operating_cash_flow');
    expect(caveat).toContain(
      `The related tag ${CASH_FLOW_TAG} holds 2013-06-01 to 2013-12-31 (214 days, less than a full year) and CY2014.`,
    );
    expect(caveat).not.toContain('No tag of this concept');
  });

  it('gives the reason a framed fiscal year has no row: another row holds its calendar key', () => {
    const caveat = recordedHoles('WDC', 'interest_expense');
    expect(caveat).toContain(
      'SEC frames 2023-07-01 to 2024-06-28 as CY2023, the key another row holds, so no row holds it.',
    );
  });

  it.each([
    ['INTC', 'revenue'], // 52- and 53-week years
    ['MOS', 'assets'], // the year end moved from May to December
    ['HD', 'revenue'],
  ])('is silent on %s %s, which has no hole', (ticker, concept) => {
    expect(recordedHoles(ticker, concept)).toBeUndefined();
  });
});

describe('annualHoleCaveat rules (#342)', () => {
  it.each([
    ['2021-01-30', 30, false],
    ['2021-01-31', 31, true],
  ])(
    'a year starting %s, %d days after the last one ended, leaves a hole: %s',
    (start, _days, named) => {
      expect(holes([{ ...year(2021), start }, year(2020)]) !== undefined).toBe(named);
    },
  );

  it('is silent on overlapping years, one row, and none', () => {
    expect(holes([{ ...year(2021), start: '2020-12-27' }, year(2020)])).toBeUndefined();
    expect(holes([year(2021)])).toBeUndefined();
    expect(holes([])).toBeUndefined();
  });

  it('finds a hole whatever order the rows are given in', () => {
    expect(holes([year(2018), year(2021), year(2020)])).toBe(
      holes([year(2021), year(2020), year(2018)]),
    );
  });

  it('never calls a fiscal-year end within a week of a balance missing', () => {
    const rows = [balance(2021), balance(2020), balance(2019)];
    const near = ['2019-12-31', '2020-12-24', '2020-12-31', '2021-12-31'];
    expect(holes(rows, { yearEnds: near })).toBeUndefined();
    const apart = ['2019-12-31', '2020-12-23', '2020-12-31', '2021-12-31'];
    expect(holes(rows, { yearEnds: apart })).toContain(
      'the fiscal-year end 2020-12-23, between CY2019Q4I and CY2020Q4I',
    );
  });

  it('counts only an annual report’s facts under the concept’s own tag as a fill', () => {
    const rows = [year(2022), year(2020)];
    const interim = [
      ...rows.map((row) => ({ ...row, tagIndex: 0 })),
      fact('2021-01-01', '2021-06-30', { form: '8-K' }),
      fact('2021-01-01', '2021-12-31', { form: '10-Q' }),
      fact('2021-01-01', '2021-12-31', { form: 'DEF 14A' }),
      fact('2021-01-01', '2021-12-31', { unit: 'EUR' }),
    ];
    expect(holes(rows, { facts: interim })).toContain(
      'No tag of this concept, or related tag, reports that period',
    );
    for (const form of ['10-K', '10-K/A', '10-KT', '20-F', '40-F']) {
      const facts = [...interim, fact('2021-01-01', '2021-12-31', { form, val: 7 })];
      expect(holes(rows, { facts })).toContain(
        `OwnTag reports 7 USD for 2021-01-01 to 2021-12-31 (${form} filed`,
      );
    }
  });

  it('takes the preferred tag, then the latest filing, for a period several report', () => {
    const facts = [
      fact('2021-01-01', '2021-12-31', { filed: '2022-02-15', val: 1 }),
      fact('2021-01-01', '2021-12-31', { filed: '2023-02-15', val: 2 }),
      fact('2021-01-01', '2021-12-31', {
        filed: '2024-02-15',
        tag: 'LowerTag',
        tagIndex: 1,
        val: 3,
      }),
    ];
    const caveat = holes([year(2022), year(2020)], { facts });
    expect(caveat).toContain(
      'OwnTag reports 2 USD for 2021-01-01 to 2021-12-31 (10-K filed 2023-02-15',
    );
    expect(caveat).not.toContain('LowerTag');
  });

  it('prefers the fiscal year to an overlapping trailing year from the same report', () => {
    const facts = [
      fact('2020-10-01', '2021-09-30', { filed: '2024-02-15', val: 9 }),
      fact('2021-01-01', '2021-12-31', { val: 5 }),
    ];
    // The hole runs 2020-01-01 to 2021-12-31, so both sit inside it.
    const caveat = holes([year(2022), year(2019)], { facts });
    expect(caveat).toContain('OwnTag reports 5 USD for 2021-01-01 to 2021-12-31');
    expect(caveat).not.toContain('2021-09-30');
    expect(caveat).toContain('reports 2020-01-01 to 2020-12-31 in an annual report');
  });

  it('names both periods a change of ownership splits a year into', () => {
    const facts = [
      fact('2021-01-01', '2021-05-31', { val: 3 }),
      fact('2021-06-01', '2021-12-31', { val: 4 }),
    ];
    const caveat = holes([year(2022), year(2020)], { facts });
    expect(caveat).toContain(
      '3 USD for 2021-01-01 to 2021-05-31 (151 days, less than a full year; ',
    );
    expect(caveat).toContain(
      '4 USD for 2021-06-01 to 2021-12-31 (214 days, less than a full year; ',
    );
    expect(caveat).not.toContain('No tag of this concept');
  });

  it('says a quarter an annual report tags is framed as one, and leaves the rest of the year open', () => {
    const facts = [fact('2021-01-01', '2021-03-31', { frame: 'CY2021Q1', val: 3 })];
    const caveat = holes([year(2022), year(2020)], { facts });
    expect(caveat).toContain(
      'OwnTag reports 3 USD for 2021-01-01 to 2021-03-31 (90 days, less than a full year; ',
    );
    expect(caveat).toContain(
      'SEC frames 2021-01-01 to 2021-03-31 as CY2021Q1, a quarter, so no annual row holds it.',
    );
    expect(caveat).toContain('reports 2021-04-01 to 2021-12-31 in an annual report');
    expect(caveat).not.toContain('This series reads one tag');
  });

  it('names a related tag only for what the concept’s own tag leaves open, in the unit shown', () => {
    const rows = [year(2023), year(2020)];
    const facts = [fact('2021-01-01', '2021-12-31')];
    const series = [2022, 2021].map((y) => year(y, { tag: 'Related' }));
    expect(holes(rows, { facts, related: [related('Related', series)] })).toContain(
      'The related tag Related holds CY2022.',
    );
    const otherUnit = series.map((row) => ({ ...row, unit: 'EUR' }));
    const caveat = holes(rows, { facts, related: [related('Related', otherUnit)] });
    expect(caveat).not.toContain('The related tag');
    expect(caveat).toContain('reports 2022-01-01 to 2022-12-31 in an annual report');
  });

  it('names every related tag that holds the period, and each definition once', () => {
    const rows = [year(2024), year(2022), year(2020)];
    const caveat = holes(rows, {
      related: [
        related('First', [year(2023), year(2021)]),
        related('Second', [year(2021)]),
        related('Quarterly', [{ ...year(2021), end: '2021-03-31', frame: 'CY2021Q1' }]),
      ],
    });
    expect(caveat).toContain('The related tag First holds CY2021 and CY2023.');
    expect(caveat).toContain('The related tag Second holds CY2021.');
    expect(caveat?.match(/First note\./g)).toHaveLength(1);
    expect(caveat).not.toContain('Quarterly');
  });

  it('says a related tag whose read failed may fill the hole, and never that none does', () => {
    const rows = [year(2022), year(2020)];
    const caveat = holes(rows, { unread: ['FailedTag'] });
    expect(caveat).toContain(
      'No tag read reports that period in an annual report. Reading the related tag FailedTag failed, so whether it holds that period is unknown. Retry to check.',
    );
    // Nothing is left open here, so the failed read changes nothing.
    expect(
      holes(rows, { facts: [fact('2021-01-01', '2021-12-31')], unread: ['FailedTag'] }),
    ).not.toContain('FailedTag');
  });

  it('needs the filer’s fiscal-year ends to find a hole among balances', () => {
    expect(holes([balance(2022), balance(2020)])).toBeUndefined();
    expect(
      holes([balance(2022), balance(2020)], {
        yearEnds: ['2020-12-31', '2021-12-31', '2022-12-31'],
      }),
    ).toBe(
      'No annual row falls on the fiscal-year end 2021-12-31, between CY2020Q4I and CY2022Q4I. No tag of this concept, or related tag, reports that date in an annual report.',
    );
  });

  it('leaves out a value the series sets aside for another tag', () => {
    // Under a coverage selection only one tag contributes, so the other's framed year has no row.
    const rows = [year(2022), year(2020)];
    const facts = [{ ...year(2021, { tag: 'OtherTag', val: 6 }), tagIndex: 1 }];
    const caveat = holes(rows, { facts });
    expect(caveat).toContain('OtherTag reports 6 USD for 2021-01-01 to 2021-12-31');
    expect(caveat).toContain('This series reads one tag and leaves OtherTag out.');
    expect(caveat).not.toContain('no frame');
  });
});

describe('annualHoleCaveat for compare_companies (#344)', () => {
  it('uses cell and in concepts wording while leaving get_financials wording unchanged', () => {
    const tsla = recordedSeries('TSLA', 'operating_cash_flow', 'annual');
    const compare = annualHoleCaveat(tsla.rows, {
      facts: tsla.facts,
      related: tsla.related,
      target: 'compare_companies',
      yearEnds: tsla.yearEnds,
    });
    expect(compare).toContain(
      `No annual cell covers 2014-01-01 to 2015-12-31, between CY2013 and CY2016. The related tag ${CASH_FLOW_TAG} holds CY2014 and CY2015.`,
    );
    expect(compare).toContain(`Pass "${CASH_FLOW_TAG}" in concepts to read it.`);
    expect(compare).not.toContain('as concept');
    expect(compare).not.toContain('No annual row');

    const wdc = recordedSeries('WDC', 'revenue', 'annual');
    const wdcCompare = annualHoleCaveat(wdc.rows, {
      facts: wdc.facts,
      related: wdc.related,
      target: 'compare_companies',
      yearEnds: wdc.yearEnds,
    });
    expect(wdcCompare).toContain(
      'No annual cell covers 2011-07-02 to 2012-06-29, between CY2011 and CY2012;',
    );
    expect(wdcCompare).toContain('SEC gives those periods no frame, so no cell holds them.');
    expect(wdcCompare).not.toMatch(/CY2014|CY2019|CY2025/);

    const wdcInterest = recordedSeries('WDC', 'interest_expense', 'annual');
    const interestCompare = annualHoleCaveat(wdcInterest.rows, {
      facts: wdcInterest.facts,
      related: wdcInterest.related,
      target: 'compare_companies',
      yearEnds: wdcInterest.yearEnds,
    });
    expect(interestCompare).toContain(
      'SEC frames 2023-07-01 to 2024-06-28 as CY2023, the key another cell holds, so no cell holds it.',
    );
    expect(interestCompare).toContain(
      'SEC gives 2016-07-06 to 2017-06-30 no frame, so no cell holds it.',
    );
  });

  it('recognizes aligned-key collisions on balance-sheet instants without false setAside', () => {
    // Late-June 52/53-week filers (WDC, STX) map both 2023-06-30 (CY2023Q2I) and
    // 2024-06-28 (CY2024Q2I) onto CY2023 in compare_companies.
    const payload = recordedFacts('WDC');
    const yearEnds = filerFiscalYearEndsWithComparatives(payload);
    const keyByEnd = new Map<string, string>([
      ['2008-06-27', 'CY2007'],
      ['2009-07-03', 'CY2009'],
      ['2010-07-02', 'CY2010'],
      ['2011-07-01', 'CY2011'],
      ['2012-06-29', 'CY2012'],
      ['2013-06-28', 'CY2012'],
      ['2014-06-27', 'CY2013'],
      ['2015-07-03', 'CY2015'],
      ['2016-07-01', 'CY2016'],
      ['2017-06-30', 'CY2017'],
      ['2018-06-29', 'CY2017'],
      ['2019-06-28', 'CY2018'],
      ['2020-07-03', 'CY2020'],
      ['2021-07-02', 'CY2021'],
      ['2022-07-01', 'CY2022'],
      ['2023-06-30', 'CY2023'],
      ['2024-06-28', 'CY2023'],
      ['2025-06-27', 'CY2024'],
      ['2026-07-03', 'CY2026'],
    ]);
    const series = seriesFromCompanyFacts(payload, 'us-gaap', ['Assets'])?.series ?? [];
    const seen = new Set<string>();
    const aligned: AnnualSeriesRow[] = [];
    for (const unit of series) {
      const period = keyByEnd.get(unit.end);
      if (!period || seen.has(period)) continue;
      seen.add(period);
      aligned.push({ ...unit, period });
    }
    const caveat = annualHoleCaveat(aligned, {
      facts: companyFactsUnits(payload, 'us-gaap', ['Assets']),
      periodOf: (item) => (item.frame ? keyByEnd.get(item.end) : undefined),
      related: [],
      target: 'compare_companies',
      yearEnds,
    });
    expect(caveat).toContain(
      'No annual cell falls on the fiscal-year end 2012-06-29, between CY2011 and CY2012; the fiscal-year end 2017-06-30, between CY2016 and CY2017; the fiscal-year end 2023-06-30, between CY2022 and CY2023.',
    );
    expect(caveat).toContain(
      '2023-06-30 aligns to CY2023 (frame CY2023Q2I), the key another cell holds, so no cell holds it.',
    );
    expect(caveat).not.toContain('This series reads one tag and leaves Assets out.');
    expect(caveat).not.toContain('CY2022Q2I');
  });

  it('still reports genuine setAside and quarterly-framed fills under compare_companies', () => {
    const coverageRows: AnnualSeriesRow[] = [
      { ...year(2022), period: 'CY2022' },
      { ...year(2020), period: 'CY2020' },
    ];
    const setAsideCaveat = annualHoleCaveat(coverageRows, {
      facts: [{ ...year(2021, { tag: 'OtherTag', val: 6 }), tagIndex: 1 }],
      periodOf: (item) => item.frame,
      related: [],
      target: 'compare_companies',
    });
    expect(setAsideCaveat).toContain('This series reads one tag and leaves OtherTag out.');

    const quarterlyCaveat = annualHoleCaveat(coverageRows, {
      facts: [fact('2021-01-01', '2021-03-31', { frame: 'CY2021Q1', val: 3 })],
      periodOf: () => undefined,
      related: [],
      target: 'compare_companies',
    });
    expect(quarterlyCaveat).toContain(
      'SEC frames 2021-01-01 to 2021-03-31 as CY2021Q1, a quarter, so no annual cell holds it.',
    );
  });

  it('inherits unit-aware rounding suppression for unframed own-tag fills (#348)', () => {
    const rows: AnnualSeriesRow[] = [
      { ...year(2022, { unit: 'USD/shares' }), period: 'CY2022' },
      { ...year(2020, { unit: 'USD/shares' }), period: 'CY2020' },
    ];
    const rounded = [
      fact('2021-01-01', '2021-12-31', { filed: '2022-02-15', unit: 'USD/shares', val: 0.39 }),
      fact('2021-01-01', '2021-12-31', { filed: '2023-02-15', unit: 'USD/shares', val: 0.385 }),
    ];
    const suppressed = annualHoleCaveat(rows, { facts: rounded, related: [] });
    expect(suppressed).toContain('OwnTag reports 0.385 USD/shares for 2021-01-01 to 2021-12-31');
    expect(suppressed).not.toContain('first reported as');

    const revised = [
      fact('2021-01-01', '2021-12-31', { filed: '2022-02-15', unit: 'USD/shares', val: 3.7 }),
      fact('2021-01-01', '2021-12-31', { filed: '2023-02-15', unit: 'USD/shares', val: 3.71 }),
    ];
    const kept = annualHoleCaveat(rows, { facts: revised, related: [] });
    expect(kept).toContain('first reported as 3.7 USD/shares');
  });
});
