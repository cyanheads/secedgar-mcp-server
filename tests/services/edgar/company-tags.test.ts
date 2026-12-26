/**
 * @fileoverview Tests for company-tags — companyfacts tag tokenization, tiered matching,
 * metadata extraction, callable-namespace filtering, and linear-time worst-case CPU bounds (#307).
 * @module tests/services/edgar/company-tags
 */

import { describe, expect, it } from 'vitest';
import {
  CALLABLE_TAXONOMIES,
  searchCompanyTags,
  tokenizeTagText,
} from '@/services/edgar/company-tags.js';
import type { CompanyConceptUnit, CompanyFactsResponse } from '@/services/edgar/types.js';
import { expectLinearTime } from '../../support/linear-time.js';

function fact(end: string, val = 100): CompanyConceptUnit {
  return {
    accn: '0000719739-23-000021',
    end,
    filed: '2023-02-24',
    form: '10-K',
    fp: 'FY',
    fy: 2022,
    val,
  };
}

/**
 * Trimmed live-shaped SVB Financial Group (`CIK0000719739.json`, 2026-12-06) + AAPL non-callable
 * namespace (`ffd`) and IFRS sample entries for testing matcher behavior across real upstream shapes.
 */
const SVB_FACTS: CompanyFactsResponse = {
  cik: 719739,
  entityName: 'SVB Financial Group',
  facts: {
    dei: {
      EntityCommonStockSharesOutstanding: {
        label: 'Entity Common Stock, Shares Outstanding',
        units: { shares: [fact('2023-01-31', 59_171_883)] },
      },
    },
    'us-gaap': {
      HeldToMaturitySecurities: {
        label: 'Debt Securities, Held-to-maturity',
        units: { USD: [fact('2021-12-31', 98_195_000_000), fact('2022-12-31', 91_321_000_000)] },
      },
      DebtSecuritiesHeldToMaturityAllowanceForCreditLoss: {
        label: 'Debt Securities, Held-to-maturity, Allowance for Credit Loss',
        units: { USD: [fact('2022-12-31', 42_000_000)] },
      },
      HeldToMaturitySecuritiesInUnrealizedLossPositionsQualitativeDisclosureNumberOfPositions: {
        label:
          'Held-to-maturity, Securities in Unrealized Loss Positions, Qualitative Disclosure, Number of Positions',
        units: {
          pure: [fact('2019-12-31', 12)],
          Investment: [fact('2018-12-31', 5), fact('2019-06-30', 8)],
        },
      },
      Deposits: {
        label: 'Deposits',
        units: { USD: [fact('2022-12-31', 173_109_000_000)] },
      },
      DepositsMoneyMarketDeposits: {
        label: 'Deposits, Money Market Deposits',
        units: { USD: [fact('2022-12-31', 50_000_000_000)] },
      },
      DepositsNegotiableOrderOfWithdrawalNOW: {
        label: 'Deposits, Negotiable Order of Withdrawal (NOW)',
        units: { USD: [fact('2022-12-31', 10_000_000_000)] },
      },
      InterestExpenseTimeDeposits100000OrMore: {
        label: 'Interest Expense, Time Deposits, $100,000 or More',
        units: { USD: [fact('2014-12-31', 1_000_000)] },
      },
      NotesReceivableGross: {
        label: 'Financing Receivable, before Allowance for Credit Loss',
        units: { USD: [fact('2022-12-31', 74_250_000_000)] },
      },
      ProvisionForOtherCreditLosses: {
        label: 'Provision for Other Credit Losses',
        units: { USD: [fact('2019-12-31', 9_000_000)] },
      },
      UnlabeledCustomMetric: {
        units: { USD: [fact('2022-12-31', 1)] },
      },
      BlankLabelMetric: {
        label: '   ',
        units: { USD: [fact('2022-12-31', 2)] },
      },
      ZeroFactTag: {
        label: 'Zero Fact Tag',
        units: {},
      },
      EmptyUnitArrayTag: {
        label: 'Empty Unit Array Tag',
        units: { USD: [] },
      },
    },
    ffd: {
      FeeTableRow: {
        label: 'Fee Table Row',
        units: { USD: [fact('2022-12-31', 100)] },
      },
    },
    srt: {
      ScheduleTag: {
        label: 'Schedule Tag',
        units: { USD: [fact('2022-12-31', 200)] },
      },
    },
  },
};

describe('tokenizeTagText', () => {
  it('splits camelCase tags, acronyms, and digits', () => {
    expect(tokenizeTagText('HeldToMaturitySecurities')).toEqual([
      'held',
      'to',
      'maturity',
      'securities',
    ]);
    expect(tokenizeTagText('DepositsNegotiableOrderOfWithdrawalNOW')).toEqual([
      'deposits',
      'negotiable',
      'order',
      'of',
      'withdrawal',
      'now',
    ]);
    expect(tokenizeTagText('USGovernmentSecurities')).toEqual(['us', 'government', 'securities']);
    expect(tokenizeTagText('InterestExpenseTimeDeposits100000OrMore')).toEqual([
      'interest',
      'expense',
      'time',
      'deposits',
      '100000',
      'or',
      'more',
    ]);
    expect(tokenizeTagText('Impairment1')).toEqual(['impairment', '1']);
  });

  it('splits SEC labels and multi-word queries across punctuation and hyphens', () => {
    expect(tokenizeTagText('Debt Securities, Held-to-maturity')).toEqual([
      'debt',
      'securities',
      'held',
      'to',
      'maturity',
    ]);
    expect(tokenizeTagText('held to maturity')).toEqual(['held', 'to', 'maturity']);
    expect(tokenizeTagText('held_to_maturity')).toEqual(['held', 'to', 'maturity']);
    expect(tokenizeTagText('Interest-bearing Deposits (NOW)')).toEqual([
      'interest',
      'bearing',
      'deposits',
      'now',
    ]);
  });

  it('returns empty array for blank or punctuation-only input', () => {
    expect(tokenizeTagText('')).toEqual([]);
    expect(tokenizeTagText('   \t\n ')).toEqual([]);
    expect(tokenizeTagText('---,./()')).toEqual([]);
  });
});

describe('searchCompanyTags', () => {
  it('exports callable taxonomies matching the tool input enum', () => {
    expect(CALLABLE_TAXONOMIES).toEqual(['us-gaap', 'ifrs-full', 'dei']);
  });

  it('matches multi-word queries against camelCase tags and hyphenated SEC labels', () => {
    const matches = searchCompanyTags(SVB_FACTS, {
      search: 'held to maturity',
      taxonomy: 'us-gaap',
    });

    expect(matches.map((m) => m.tag)).toEqual([
      'HeldToMaturitySecurities',
      'DebtSecuritiesHeldToMaturityAllowanceForCreditLoss',
      'HeldToMaturitySecuritiesInUnrealizedLossPositionsQualitativeDisclosureNumberOfPositions',
    ]);
    expect(matches[0]).toEqual({
      taxonomy: 'us-gaap',
      tag: 'HeldToMaturitySecurities',
      label: 'Debt Securities, Held-to-maturity',
      units: ['USD'],
      newest_period_end: '2022-12-31',
      fact_count: 2,
    });
    // Multi-unit tag: sorted unique units, summed fact_count, max end across units.
    expect(matches[2]).toEqual({
      taxonomy: 'us-gaap',
      tag: 'HeldToMaturitySecuritiesInUnrealizedLossPositionsQualitativeDisclosureNumberOfPositions',
      label:
        'Held-to-maturity, Securities in Unrealized Loss Positions, Qualitative Disclosure, Number of Positions',
      units: ['Investment', 'pure'],
      newest_period_end: '2019-12-31',
      fact_count: 3,
    });
  });

  it('ranks exact tag (1) > whole-token (2) > substring (3)', () => {
    const deposits = searchCompanyTags(SVB_FACTS, { search: 'deposits', taxonomy: 'us-gaap' });
    expect(deposits[0]?.tag).toBe('Deposits');
    expect(deposits.slice(1).map((m) => m.tag)).toEqual([
      'DepositsMoneyMarketDeposits',
      'DepositsNegotiableOrderOfWithdrawalNOW',
      'InterestExpenseTimeDeposits100000OrMore',
    ]);

    // Case-insensitive exact tag match beats longer whole-token matches.
    const exactHtm = searchCompanyTags(SVB_FACTS, {
      search: 'heldtomaturitysecurities',
      taxonomy: 'us-gaap',
    });
    expect(exactHtm[0]?.tag).toBe('HeldToMaturitySecurities');

    // Whole-token match (including label-only match NotesReceivableGross) beats substring match (ProvisionForOtherCreditLosses).
    const creditLoss = searchCompanyTags(SVB_FACTS, {
      search: 'credit loss',
      taxonomy: 'us-gaap',
    });
    expect(creditLoss.map((m) => m.tag)).toEqual([
      'DebtSecuritiesHeldToMaturityAllowanceForCreditLoss',
      'NotesReceivableGross',
      'ProvisionForOtherCreditLosses',
    ]);

    // Partial word multi-token query matches via token-normalized substring (Tier 3).
    const partial = searchCompanyTags(SVB_FACTS, {
      search: 'held to matur',
      taxonomy: 'us-gaap',
    });
    expect(partial.map((m) => m.tag)).toContain('HeldToMaturitySecurities');
  });

  it('excludes zero-fact tags and non-callable namespaces (ffd, srt) when taxonomy is omitted', () => {
    const all = searchCompanyTags(SVB_FACTS, {});
    const tags = all.map((m) => m.tag);

    expect(tags).toContain('EntityCommonStockSharesOutstanding');
    expect(tags).toContain('HeldToMaturitySecurities');
    expect(tags).not.toContain('FeeTableRow');
    expect(tags).not.toContain('ScheduleTag');
    expect(tags).not.toContain('ZeroFactTag');
    expect(tags).not.toContain('EmptyUnitArrayTag');
  });

  it('ranks a tier by latest period, then fact count, then tag, with an undated tag last', () => {
    const reported = (ends: string[]) => ({ units: { USD: ends.map((end) => fact(end)) } });
    const facts: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          LoansAcquired: reported(['2010-12-31', '2009-12-31', '2008-12-31']),
          LoansHeldForSale: reported(['2026-09-30']),
          LoansNet: reported(['2026-09-30', '2026-06-30']),
          LoansGross: reported(['2026-09-30']),
          LoansUndated: reported(['']),
          InterestOnLoans: reported(['2025-12-31']),
        },
      },
    };
    const ranked = [
      'LoansNet',
      'LoansGross',
      'LoansHeldForSale',
      'InterestOnLoans',
      'LoansAcquired',
      'LoansUndated',
    ];

    expect(searchCompanyTags(facts, { search: 'loans' }).map((m) => m.tag)).toEqual(ranked);
    expect(searchCompanyTags(facts).map((m) => m.tag)).toEqual(ranked);
  });

  it('omits label when absent or blank and omits newest_period_end when no fact carries end', () => {
    const facts: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          UnlabeledMetric: {
            units: { USD: [fact('', 10)] },
          },
          BlankLabelMetric: {
            label: '   ',
            units: { USD: [fact('2024-12-31', 20)], shares: [] },
          },
        },
      },
    };
    const matches = searchCompanyTags(facts, {});
    const unlabeled = matches.find((m) => m.tag === 'UnlabeledMetric');
    const blank = matches.find((m) => m.tag === 'BlankLabelMetric');

    expect(unlabeled).toEqual({
      taxonomy: 'us-gaap',
      tag: 'UnlabeledMetric',
      units: ['USD'],
      fact_count: 1,
    });
    expect('label' in (unlabeled ?? {})).toBe(false);
    expect('newest_period_end' in (unlabeled ?? {})).toBe(false);

    expect(blank).toEqual({
      taxonomy: 'us-gaap',
      tag: 'BlankLabelMetric',
      units: ['USD'],
      newest_period_end: '2024-12-31',
      fact_count: 1,
    });
    expect('label' in (blank ?? {})).toBe(false);
  });

  it('does not treat punctuation-only queries as matching every tag', () => {
    expect(searchCompanyTags(SVB_FACTS, { search: '---' })).toEqual([]);
  });

  it('treats empty or whitespace-only search as unfiltered', () => {
    const omitted = searchCompanyTags(SVB_FACTS, {});
    const blank = searchCompanyTags(SVB_FACTS, { search: '   ' });
    expect(blank).toEqual(omitted);
  });
});

describe('company-tags linear-time CPU bounds (#307)', () => {
  const fill = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

  it.each([
    ['repeated opener with no closer', (n: number) => '('.repeat(n)],
    ['nested openers', (n: number) => '('.repeat(Math.floor(n / 2)) + 'A'.repeat(Math.ceil(n / 2))],
    ['overlapping camelCase prefixes', (n: number) => fill('Aa', n)],
    ['uppercase run with lowercase tail', (n: number) => `${'A'.repeat(n)}a`],
    ['section line-break shape', (n: number) => `${fill('§1 x', n)}\ny`],
    ['CRLF whitespace shape', (n: number) => fill('  \r\n', n)],
  ])(
    'tokenizeTagText runs in linear CPU time on %s',
    (_label, build) => {
      expectLinearTime(tokenizeTagText, build, 1_500);
    },
    0,
  );

  it.each([
    ['repeated opener query', (n: number) => '('.repeat(n)],
    ['overlapping camelCase query', (n: number) => fill('Aa', n)],
    ['section line-break query', (n: number) => `${fill('§1 x', n)}\ny`],
    ['CRLF whitespace query', (n: number) => fill('  \r\n', n)],
  ])(
    'searchCompanyTags runs in linear CPU time on %s',
    (_label, build) => {
      expectLinearTime(
        (query) => searchCompanyTags(SVB_FACTS, { search: query, taxonomy: 'us-gaap' }),
        build,
        3_000,
      );
    },
    0,
  );
});
