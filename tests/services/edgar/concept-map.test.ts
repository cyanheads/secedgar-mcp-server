/**
 * @fileoverview Tests for concept-map service — friendly name resolution and full concept listing.
 * @module tests/services/edgar/concept-map
 */

import { describe, expect, it } from 'vitest';
import {
  conceptTags,
  describeUnknownConcepts,
  findUnknownConcept,
  getAllConcepts,
  listConcepts,
  resolveConcept,
  resolveConceptTarget,
  resolveTitleCaseFallback,
  searchConcepts,
  unknownConceptHint,
} from '@/services/edgar/concept-map.js';

describe('resolveConcept', () => {
  it('resolves a known friendly name', () => {
    const mapping = resolveConcept('revenue');
    expect(mapping).toBeDefined();
    expect(mapping!.label).toBe('Revenue');
    expect(mapping!.taxonomy).toBe('us-gaap');
    expect(mapping!.unit).toBe('USD');
    expect(mapping!.tags.length).toBeGreaterThan(0);
    expect(mapping!.tags).toContain('Revenues');
  });

  it('resolves names with hyphens', () => {
    expect(resolveConcept('net-income')).toEqual(resolveConcept('net_income'));
  });

  it('resolves names with spaces', () => {
    expect(resolveConcept('net income')).toEqual(resolveConcept('net_income'));
  });

  it('is case-insensitive for ALL-CAPS and multi-word friendly names', () => {
    expect(resolveConcept('REVENUE')).toEqual(resolveConcept('revenue'));
    expect(resolveConcept('NET_INCOME')).toEqual(resolveConcept('net_income'));
    expect(resolveConcept('Net Income')).toEqual(resolveConcept('net_income'));
  });

  it('returns undefined for unknown names', () => {
    expect(resolveConcept('not_a_real_concept')).toBeUndefined();
  });

  it('returns undefined for raw XBRL tags (not friendly names)', () => {
    expect(resolveConcept('RevenueFromContractWithCustomerExcludingAssessedTax')).toBeUndefined();
  });

  it('resolves dei taxonomy concepts', () => {
    const mapping = resolveConcept('shares_outstanding');
    expect(mapping).toBeDefined();
    expect(mapping!.taxonomy).toBe('dei');
    expect(mapping!.unit).toBe('shares');
  });

  it('resolves concepts with multiple XBRL tags', () => {
    const mapping = resolveConcept('revenue');
    expect(mapping!.tags.length).toBeGreaterThan(1);
  });

  it('resolves concepts with USD/shares unit', () => {
    const mapping = resolveConcept('eps_diluted');
    expect(mapping).toBeDefined();
    expect(mapping!.unit).toBe('USD/shares');
  });

  it('resolves depreciation_amortization with cross-company tag fallbacks', () => {
    const mapping = resolveConcept('depreciation_amortization');
    expect(mapping).toBeDefined();
    expect(mapping!.group).toBe('cash_flow');
    expect(mapping!.tags).toEqual([
      'DepreciationDepletionAndAmortization',
      'DepreciationAndAmortization',
      'Depreciation',
    ]);
  });

  it('covers both ASC 606 assessed-tax variants, net first (#98)', () => {
    // A filer presenting revenue gross of excise/sales tax reports only the
    // Including variant. Without it the walk fell through to tags SEC retired in
    // 2018 and returned a series that stops there. Excluding stays at index 0 so
    // a filer reporting both still resolves to the net total (#44 tag priority).
    const tags = resolveConcept('revenue')!.tags;
    expect(tags).toEqual([
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'Revenues',
      'RevenueFromContractWithCustomerIncludingAssessedTax',
      'SalesRevenueNet',
      'SalesRevenueGoodsNet',
    ]);
  });

  it('keeps the Including variant behind Revenues (#98)', () => {
    // The two disagree for filers that present gross sales and net-of-excise
    // sales under separate elements. Ahead of `Revenues` the Including variant
    // takes over the frames `Revenues` already covered and switches the series
    // definition partway through its history; behind it, it only fills frames no
    // current tag reports, which is the fall-through this concept exists to stop.
    const tags = resolveConcept('revenue')!.tags;
    expect(tags.indexOf('Revenues')).toBeLessThan(
      tags.indexOf('RevenueFromContractWithCustomerIncludingAssessedTax'),
    );
  });

  it('keeps every retired tag behind every current one (#98)', () => {
    // A retired tag is a last-resort fallback for filers whose history predates
    // its replacement. If one ever preceded a current tag it would win the
    // priority walk outright and pin the series to a dead element.
    const retired = new Set(['SalesRevenueNet', 'SalesRevenueGoodsNet', 'CostOfGoodsSold']);
    for (const [name, mapping] of Object.entries(getAllConcepts())) {
      const firstRetired = mapping.tags.findIndex((t) => retired.has(t));
      if (firstRetired === -1) continue;
      const currentAfter = mapping.tags.slice(firstRetired + 1).filter((t) => !retired.has(t));
      expect(currentAfter, `${name} lists a current tag after a retired one`).toEqual([]);
    }
  });

  it('resolves notes_payable to NotesPayable with component tags as relatedTags (#292, #313)', () => {
    const mapping = resolveConcept('notes_payable');
    expect(mapping).toBeDefined();
    expect(mapping!.group).toBe('balance_sheet');
    expect(mapping!.tags).toEqual(['NotesPayable']);
  });
});

describe('resolveConcept — IFRS tag variants', () => {
  it('revenue mapping includes ifrsTags', () => {
    const mapping = resolveConcept('revenue');
    expect(mapping?.ifrsTags).toBeDefined();
    expect(mapping!.ifrsTags).toContain('RevenueFromContractsWithCustomers');
  });

  it('net_income mapping includes ifrsTags', () => {
    const mapping = resolveConcept('net_income');
    expect(mapping?.ifrsTags).toBeDefined();
    expect(mapping!.ifrsTags).toContain('ProfitLoss');
  });

  it('assets mapping includes ifrsTags', () => {
    const mapping = resolveConcept('assets');
    expect(mapping?.ifrsTags).toBeDefined();
    expect(mapping!.ifrsTags).toContain('Assets');
  });

  it('maps every statement group, not just the income statement (#99)', () => {
    // The IFRS roster used to be revenue/net_income/assets, so a caller asking
    // for a balance-sheet, cash-flow, or per-share line under ifrs-full got a
    // gap for a concept the filer does in fact report.
    const expected: Record<string, string> = {
      // balance sheet
      liabilities: 'Liabilities',
      cash: 'CashAndCashEquivalents',
      debt: 'LongtermBorrowings',
      current_assets: 'CurrentAssets',
      current_liabilities: 'CurrentLiabilities',
      inventory: 'Inventories',
      accounts_receivable: 'CurrentTradeReceivables',
      accounts_payable: 'TradeAndOtherCurrentPayables',
      goodwill: 'Goodwill',
      intangible_assets: 'IntangibleAssetsOtherThanGoodwill',
      // income statement
      operating_income: 'ProfitLossFromOperatingActivities',
      gross_profit: 'GrossProfit',
      cogs: 'CostOfSales',
      rd_expense: 'ResearchAndDevelopmentExpense',
      sga_expense: 'SellingGeneralAndAdministrativeExpense',
      stock_based_compensation: 'ExpenseFromSharebasedPaymentTransactionsWithEmployees',
      // cash flow
      operating_cash_flow: 'CashFlowsFromUsedInOperatingActivities',
      investing_cash_flow: 'CashFlowsFromUsedInInvestingActivities',
      financing_cash_flow: 'CashFlowsFromUsedInFinancingActivities',
      capex: 'PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities',
      dividends_paid: 'DividendsPaid',
      share_repurchases: 'PaymentsToAcquireOrRedeemEntitysShares',
      depreciation_amortization: 'DepreciationAndAmortisationExpense',
      // per share
      eps_basic: 'BasicEarningsLossPerShare',
      eps_diluted: 'DilutedEarningsLossPerShare',
      dividends_per_share: 'DividendsRecognisedAsDistributionsToOwnersPerShare',
    };
    for (const [concept, tag] of Object.entries(expected)) {
      expect(resolveConcept(concept)?.ifrsTags?.[0], `${concept} ifrsTags[0]`).toBe(tag);
    }
  });

  it('equity prefers the parent-attributable line, mirroring its us-gaap ordering (#99)', () => {
    // us-gaap tags[0] is StockholdersEquity (parent only) with the
    // NCI-inclusive total as a relatedTag; the IFRS ordering has to match or the
    // two taxonomies would answer the same question with different quantities.
    expect(resolveConcept('equity')?.ifrsTags).toEqual([
      'EquityAttributableToOwnersOfParent',
      'Equity',
    ]);
  });

  it('net_income prefers the parent-attributable line, mirroring its us-gaap ordering', () => {
    // NetIncomeLoss is attributable to the parent; IFRS ProfitLoss includes
    // noncontrolling interests (BHP CY2025: 11,143M against 9,019M attributable to
    // owners), so it is the fallback for filers that tag only the total.
    expect(resolveConcept('net_income')?.ifrsTags).toEqual([
      'ProfitLossAttributableToOwnersOfParent',
      'ProfitLoss',
    ]);
  });

  it('interest_expense prefers the exact tag over the broader IFRS caption (#99)', () => {
    // FinanceCosts also carries discount unwinding and other financing charges,
    // so it is a fallback for filers with no separate interest line — never the
    // winner when the filer reports both.
    expect(resolveConcept('interest_expense')?.ifrsTags).toEqual([
      'InterestExpense',
      'FinanceCosts',
    ]);
  });

  it('accounts_receivable prefers the trade-only caption (#99)', () => {
    // us-gaap tags[0] is AccountsReceivableNetCurrent (trade only). The combined
    // IFRS caption also carries prepayments, deposits, and tax receivables and
    // runs roughly half again as large for a filer reporting both, so it belongs
    // behind the trade-only element, not ahead of it.
    expect(resolveConcept('accounts_receivable')?.ifrsTags).toEqual([
      'CurrentTradeReceivables',
      'TradeAndOtherCurrentReceivables',
    ]);
  });

  it('share_repurchases prefers the financing outflow over the treasury-only line (#99)', () => {
    // A filer that cancels repurchased shares rather than holding them tags
    // PurchaseOfTreasuryShares zero while running a buyback, so leading with it
    // would report zero repurchases for a real one.
    expect(resolveConcept('share_repurchases')?.ifrsTags).toEqual([
      'PaymentsToAcquireOrRedeemEntitysShares',
      'PurchaseOfTreasuryShares',
    ]);
  });

  it('leaves notes_payable unmapped rather than pointing it at a borrowings total (#99)', () => {
    // IFRS presents borrowings as one caption and has no element for the
    // notes/debt split, so the concept is a gap under ifrs-full by design.
    expect(resolveConcept('notes_payable')?.ifrsTags).toBeUndefined();
  });
});

describe('successor tags behind the current leaders (#125)', () => {
  it('appends the productive-assets successor behind the PP&E-only capex tag', () => {
    // The successor also counts software and intangibles, so it only fills the
    // frames the PP&E tag does not report.
    expect(resolveConcept('capex')?.tags).toEqual([
      'PaymentsToAcquirePropertyPlantAndEquipment',
      'PaymentsToAcquireProductiveAssets',
    ]);
  });

  it('appends the nonoperating interest caption behind both existing interest tags', () => {
    expect(resolveConcept('interest_expense')?.tags.slice(0, 3)).toEqual([
      'InterestExpense',
      'InterestExpenseDebt',
      'InterestExpenseNonoperating',
    ]);
  });

  it('appends the banks’ operating interest caption last, behind the nonoperating one (#147)', () => {
    // JPMorgan, Bank of America, and Wells Fargo report interest expense only
    // under InterestExpenseOperating from 2024; last, it fills only the frames
    // none of the three older tags covers.
    expect(resolveConcept('interest_expense')?.tags).toEqual([
      'InterestExpense',
      'InterestExpenseDebt',
      'InterestExpenseNonoperating',
      'InterestExpenseOperating',
    ]);
  });

  it('leaves the capex IFRS counterpart unchanged (interest_expense is pinned under #99)', () => {
    expect(resolveConcept('capex')?.ifrsTags).toEqual([
      'PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities',
    ]);
  });
});

describe('ppe_net, pretax_income, and shares_diluted (#130)', () => {
  it('maps net PP&E as an instant balance-sheet line, keeping the lease-inclusive total out of tags', () => {
    expect(resolveConcept('ppe_net')).toMatchObject({
      group: 'balance_sheet',
      tags: ['PropertyPlantAndEquipmentNet'],
      ifrsTags: ['PropertyPlantAndEquipment'],
      taxonomy: 'us-gaap',
      unit: 'USD',
    });
    expect(resolveConcept('ppe_net')?.relatedTags?.map((r) => r.tag)).toEqual([
      'PropertyPlantAndEquipmentAndFinanceLeaseRightOfUseAssetAfterAccumulatedDepreciationAndAmortization',
    ]);
    expect(resolveConcept('ppe_net')?.relatedTags?.[0]?.note).toMatch(/finance-lease/i);
  });

  it('maps pre-tax income as a two-tag ladder, the equity-method-inclusive caption first', () => {
    expect(resolveConcept('pretax_income')).toMatchObject({
      group: 'income_statement',
      tags: [
        'IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest',
        'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments',
      ],
      ifrsTags: ['ProfitLossBeforeTax'],
      unit: 'USD',
    });
  });

  it('maps the diluted share count beside the EPS it divides, in the shares unit', () => {
    expect(resolveConcept('shares_diluted')).toMatchObject({
      group: 'per_share',
      tags: ['WeightedAverageNumberOfDilutedSharesOutstanding'],
      ifrsTags: ['AdjustedWeightedAverageShares'],
      taxonomy: 'us-gaap',
      unit: 'shares',
    });
  });

  it('lists all three under ifrs-full and resolves them to their IFRS leads', () => {
    const names = searchConcepts('', 'ifrs-full').map((r) => r.name);
    for (const concept of ['ppe_net', 'pretax_income', 'shares_diluted']) {
      expect(names).toContain(concept);
    }
    expect(resolveConceptTarget('ppe_net', 'ifrs-full').tags).toEqual([
      'PropertyPlantAndEquipment',
    ]);
    expect(resolveConceptTarget('pretax_income', 'ifrs-full').tags).toEqual([
      'ProfitLossBeforeTax',
    ]);
    expect(resolveConceptTarget('shares_diluted', 'ifrs-full').tags).toEqual([
      'AdjustedWeightedAverageShares',
    ]);
  });

  it('includes dividends_per_share and all five banking lines (#278, #417)', () => {
    expect(listConcepts()).toHaveLength(42);
    expect(listConcepts().some((c) => c.name === 'dividends_per_share')).toBe(true);
  });
});

/** The ruled note on `debt`'s related tag (#270). */
const DEBT_RELATED_NOTE =
  'Long-term debt including current maturities; the primary line for filers with an unclassified balance sheet (banks) and others that tag only the total.';

describe('debt reads the noncurrent line alone (#270)', () => {
  it('maps debt to LongTermDebtNoncurrent, labeled as excluding current maturities', () => {
    // LongTermDebt includes current maturities and disagrees with the noncurrent
    // figure for most filers reporting both (CY2024Q4I: 935 of 1,215), so a ladder
    // of the two read one quantity for one filer and the other for the next.
    expect(resolveConcept('debt')).toMatchObject({
      group: 'balance_sheet',
      tags: ['LongTermDebtNoncurrent'],
      taxonomy: 'us-gaap',
      unit: 'USD',
      label: 'Long-Term Debt (Excluding Current Maturities)',
    });
  });

  it('names LongTermDebt as a related tag, never a tag it reads', () => {
    expect(resolveConcept('debt')?.relatedTags).toEqual([
      { tag: 'LongTermDebt', note: DEBT_RELATED_NOTE },
    ]);
    expect(resolveConceptTarget('debt', 'us-gaap').tags).toEqual(['LongTermDebtNoncurrent']);
  });

  it('keeps the long_term_debt alias on the same entry', () => {
    expect(resolveConcept('long_term_debt')).toBe(resolveConcept('debt'));
  });

  it('keeps the IFRS long-term borrowings caption, which 20-F filers tag as the noncurrent line', () => {
    expect(resolveConceptTarget('debt', 'ifrs-full').tags).toEqual(['LongtermBorrowings']);
  });

  it('accepts LongTermDebt as a raw tag, so the related-tag pointer is one call away', () => {
    expect(findUnknownConcept('LongTermDebt')).toBeUndefined();
    expect(resolveConceptTarget('LongTermDebt', 'us-gaap')).toEqual({
      label: 'LongTermDebt',
      tagSelection: 'priority',
      tags: ['LongTermDebt'],
      taxonomy: 'us-gaap',
    });
  });

  it('finds only debt when searching LongTermDebt (#270, #292)', () => {
    const names = searchConcepts('LongTermDebt').map((entry) => entry.name);
    expect(names).toEqual(['debt']);
  });

  it('no longer suggests debt for long_term_borrowings, which search still reaches', () => {
    // The longer label scores 0.26 against it, under the 0.3 threshold; the IFRS
    // tag LongtermBorrowings is in the search haystack.
    expect(findUnknownConcept('long_term_borrowings')?.suggestions).toEqual([]);
    expect(searchConcepts('borrowings').map((entry) => entry.name)).toEqual(['debt']);
  });
});

describe('dividends_per_share (#278)', () => {
  it('ladders the declared figure ahead of the cash-paid one, in the per-share unit', () => {
    expect(resolveConcept('dividends_per_share')).toMatchObject({
      group: 'per_share',
      tags: ['CommonStockDividendsPerShareDeclared', 'CommonStockDividendsPerShareCashPaid'],
      taxonomy: 'us-gaap',
      unit: 'USD/shares',
      label: 'Dividends Per Share',
    });
  });

  it('carries no alias and no related tag', () => {
    expect(resolveConcept('dividends_per_share')?.aliases).toBeUndefined();
    expect(resolveConcept('dividends_per_share')?.relatedTags).toBeUndefined();
  });

  it('ladders the IFRS recognised distribution ahead of the paid one, on declared priority', () => {
    expect(resolveConceptTarget('dividends_per_share', 'ifrs-full')).toEqual({
      label: 'Dividends Per Share',
      tagSelection: 'priority',
      tags: [
        'DividendsRecognisedAsDistributionsToOwnersPerShare',
        'DividendsPaidOrdinarySharesPerShare',
      ],
      taxonomy: 'ifrs-full',
      unit: 'USD/shares',
    });
  });

  it.each(['Dividends Per Share', 'DIVIDENDS-PER-SHARE', 'dividendsPerShare'])(
    'resolves the spelling %j',
    (input) => {
      expect(resolveConcept(input)).toBe(resolveConcept('dividends_per_share'));
      expect(findUnknownConcept(input)).toBeUndefined();
    },
  );

  it('is suggested for near spellings, beside dividends_paid for a bare "dividends"', () => {
    expect(findUnknownConcept('dividend_per_share')?.suggestions[0]).toBe('dividends_per_share');
    expect(findUnknownConcept('dividends')?.suggestions).toEqual([
      'dividends_paid',
      'dividends_per_share',
    ]);
  });

  it('is found searching dividend, beside dividends_paid', () => {
    expect(searchConcepts('dividend').map((entry) => entry.name)).toEqual([
      'dividends_paid',
      'dividends_per_share',
    ]);
  });
});

describe('resolveConceptTarget — tag selection (#101)', () => {
  it('gives stock_based_compensation both IFRS elements, employee first', () => {
    // Seven of twelve sampled 20-F filers report the employee element as their
    // real line, so it keeps index 0; TSM and HSBC never tag it and had no value
    // at all until the IFRS 2.51(a) total joined the array.
    expect(resolveConceptTarget('stock_based_compensation', 'ifrs-full').tags).toEqual([
      'ExpenseFromSharebasedPaymentTransactionsWithEmployees',
      'ExpenseFromSharebasedPaymentTransactionsInWhichGoodsOrServicesReceivedDidNotQualifyForRecognitionAsAssets',
    ]);
  });

  it('selects that concept’s IFRS tags by coverage, since the two invert between filers', () => {
    expect(resolveConceptTarget('stock_based_compensation', 'ifrs-full').tagSelection).toBe(
      'coverage',
    );
  });

  it('keeps the us-gaap side of the same concept on declared priority', () => {
    // AllocatedShareBasedCompensationExpense is the disaggregated line and
    // out-covers the total for filers including Alphabet, IBM, Tesla, and P&G,
    // so coverage there would demote ShareBasedCompensation.
    const target = resolveConceptTarget('stock_based_compensation', 'us-gaap');
    expect(target.tags[0]).toBe('ShareBasedCompensation');
    expect(target.tagSelection).toBe('priority');
  });

  it('leaves every other concept on declared priority, under both taxonomies', () => {
    // Coverage ranks a retired tag or a differently-defined sibling ahead of the
    // preferred total whenever the filer maintained it longer — Molson Coors
    // tags eleven years under a 2018-retired revenue element — so it must stay
    // opt-in per concept rather than spreading.
    for (const entry of listConcepts()) {
      if (entry.name === 'stock_based_compensation') continue;
      for (const taxonomy of ['us-gaap', 'ifrs-full'] as const) {
        expect(
          resolveConceptTarget(entry.name, taxonomy).tagSelection,
          `${entry.name} / ${taxonomy}`,
        ).toBe('priority');
      }
    }
  });

  it('treats a raw XBRL tag as a single-tag priority lookup', () => {
    expect(resolveConceptTarget('AccountsPayableCurrent', 'ifrs-full')).toMatchObject({
      tags: ['AccountsPayableCurrent'],
      tagSelection: 'priority',
    });
  });
});

describe('resolveConcept — alternate-definition relatedTags (#36)', () => {
  it('cash surfaces the restricted-cash-inclusive alternate', () => {
    const mapping = resolveConcept('cash');
    expect(mapping?.relatedTags).toBeDefined();
    expect(mapping!.relatedTags!.map((r) => r.tag)).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
    for (const r of mapping!.relatedTags!) expect(r.note).toBeTruthy();
  });

  it('equity surfaces the noncontrolling-interest-inclusive alternate', () => {
    const mapping = resolveConcept('equity');
    expect(mapping!.relatedTags!.map((r) => r.tag)).toContain(
      'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest',
    );
  });

  it('operating/investing/financing cash flow surface their continuing-operations variant', () => {
    for (const name of ['operating_cash_flow', 'investing_cash_flow', 'financing_cash_flow']) {
      const mapping = resolveConcept(name);
      expect(mapping!.relatedTags, `${name} missing relatedTags`).toBeDefined();
      expect(mapping!.relatedTags!.some((r) => /ContinuingOperations$/.test(r.tag))).toBe(true);
    }
  });

  it('keeps alternate tags OUT of tags[] so get_financials never conflates them', () => {
    // The whole reason relatedTags is separate from tags: alternates carry a
    // different definition and must not enter get_financials' fallback chain.
    const cash = resolveConcept('cash');
    expect(cash!.tags).toEqual(['CashAndCashEquivalentsAtCarryingValue']);
    expect(cash!.tags).not.toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
  });

  it('keeps net revenue related only and leaves assets without alternatives (#410)', () => {
    expect(resolveConcept('revenue')?.relatedTags?.map((r) => r.tag)).toEqual([
      'RevenuesNetOfInterestExpense',
    ]);
    expect(resolveConcept('revenue')?.tags).not.toContain('RevenuesNetOfInterestExpense');
    expect(resolveConcept('assets')?.relatedTags).toBeUndefined();
  });

  it('net_income names ProfitLoss, the total including noncontrolling interests, as related only (#258)', () => {
    const netIncome = resolveConcept('net_income');
    expect(netIncome?.tags).toEqual(['NetIncomeLoss']);
    expect(netIncome?.relatedTags).toEqual([
      {
        tag: 'ProfitLoss',
        note: 'Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total.',
      },
    ]);
  });

  it('reverse-lookup: searching an alternate tag finds its base concept', () => {
    const results = searchConcepts('CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents');
    expect(results.some((r) => r.name === 'cash')).toBe(true);
  });
});

describe('searchConcepts — taxonomy filtering', () => {
  it('returns non-empty results for taxonomy ifrs-full', () => {
    const results = searchConcepts('', 'ifrs-full');
    expect(results.length).toBeGreaterThan(0);
  });

  it('returns only concepts with ifrsTags when taxonomy is ifrs-full', () => {
    const results = searchConcepts('', 'ifrs-full');
    for (const r of results) {
      expect(r.ifrsTags).toBeDefined();
      expect(r.ifrsTags!.length).toBeGreaterThan(0);
    }
  });

  it('includes revenue, net_income, assets when taxonomy is ifrs-full', () => {
    const results = searchConcepts('', 'ifrs-full');
    const names = results.map((r) => r.name);
    expect(names).toContain('revenue');
    expect(names).toContain('net_income');
    expect(names).toContain('assets');
  });

  it('includes the balance-sheet and cash-flow concepts under ifrs-full (#99)', () => {
    const names = searchConcepts('', 'ifrs-full').map((r) => r.name);
    for (const concept of ['equity', 'cash', 'inventory', 'operating_cash_flow', 'eps_diluted']) {
      expect(names, `${concept} missing from the ifrs-full roster`).toContain(concept);
    }
  });

  it('excludes concepts with no confirmed IFRS tag when taxonomy is ifrs-full', () => {
    const names = searchConcepts('', 'ifrs-full').map((r) => r.name);
    // notes_payable: no IFRS element for the notes/debt split.
    // shares_outstanding: a dei concept, outside the financial taxonomies.
    expect(names).not.toContain('notes_payable');
    expect(names).not.toContain('shares_outstanding');
  });

  it('matches IFRS tag names in search when taxonomy is ifrs-full', () => {
    const results = searchConcepts('ProfitLoss', 'ifrs-full');
    expect(results.some((r) => r.name === 'net_income')).toBe(true);
  });

  it('returns all concepts when taxonomy is us-gaap (standard behaviour)', () => {
    const allResults = searchConcepts('');
    const usgaapResults = searchConcepts('', 'us-gaap');
    // us-gaap taxonomy filters by mapping.taxonomy === 'us-gaap', which is handled in the tool
    // searchConcepts itself doesn't filter for us-gaap — that is done post-call in the tool handler
    expect(usgaapResults.length).toBe(allResults.length);
  });
});

describe('searchConcepts — by words when no spelling holds the query whole', () => {
  it.each([
    ['diluted eps', ['eps_diluted']],
    ['net sales', ['revenue']],
    ['operating profit', ['operating_income']],
    ['net cash', ['financing_cash_flow', 'investing_cash_flow', 'operating_cash_flow']],
    ['stock comp', ['stock_based_compensation']],
    ['cost of revenue', ['cogs']],
    ['R&D', ['rd_expense']],
    ['SG&A', ['sga_expense']],
    ['PP&E', ['ppe_net']],
    ['interest income', ['net_interest_income', 'noninterest_income']],
  ])('finds %s', (query, names) => {
    expect(searchConcepts(query).map((entry) => entry.name)).toEqual(names);
  });

  it.each(['minority interest', 'M&A', 'deferred revenue', 'total debt', 'free cash flow'])(
    'finds nothing for %s, which no concept is',
    (query) => {
      expect(searchConcepts(query)).toEqual([]);
    },
  );

  it('leaves a query some spelling holds whole to that match alone', () => {
    expect(searchConcepts('income tax').map((entry) => entry.name)).toEqual(['tax_expense']);
    expect(searchConcepts('dividends paid').map((entry) => entry.name)).toEqual(['dividends_paid']);
  });

  it('puts the concept holding every word ahead of one that only looks alike', () => {
    expect(findUnknownConcept('net sales')?.suggestions).toEqual(['revenue', 'net_income']);
  });
});

describe('getAllConcepts', () => {
  it('returns all concept mappings', () => {
    const concepts = getAllConcepts();
    expect(Object.keys(concepts).length).toBeGreaterThan(0);
  });

  it('includes expected concepts', () => {
    const concepts = getAllConcepts();
    const names = Object.keys(concepts);
    expect(names).toContain('revenue');
    expect(names).toContain('net_income');
    expect(names).toContain('assets');
    expect(names).toContain('eps_basic');
    expect(names).toContain('shares_outstanding');
  });

  it('returns mappings with required fields', () => {
    const concepts = getAllConcepts();
    for (const [name, mapping] of Object.entries(concepts)) {
      expect(mapping.label, `${name} missing label`).toBeTruthy();
      expect(mapping.tags.length, `${name} has no tags`).toBeGreaterThan(0);
      expect(mapping.taxonomy, `${name} missing taxonomy`).toBeTruthy();
      expect(mapping.unit, `${name} missing unit`).toBeTruthy();
    }
  });
});

describe('findUnknownConcept (#128)', () => {
  it('passes every catalog name in any case, separator, or padding form', () => {
    for (const { name } of listConcepts()) {
      const spaced = name.replace(/_/g, ' ');
      for (const form of [
        name,
        name.toUpperCase(),
        spaced,
        name.replace(/_/g, '-'),
        ` ${spaced.toUpperCase()}\t`,
      ]) {
        expect(findUnknownConcept(form), JSON.stringify(form)).toBeUndefined();
      }
    }
  });

  it('passes anything shaped like an XBRL element name, under any taxonomy and deprecated ones too', () => {
    for (const tag of [
      'NetIncomeLoss',
      'Revenues',
      'SalesRevenueNet',
      'ProfitLoss',
      'EntityCommonStockSharesOutstanding',
      'A',
      'Tag2024',
      ' NetIncomeLoss ',
    ]) {
      expect(findUnknownConcept(tag), tag).toBeUndefined();
    }
  });

  it('flags lowercase, prefixed, punctuated, path-shaped, and blank input', () => {
    for (const input of [
      'netincomeloss',
      'us-gaap:NetIncomeLoss',
      'Net Income!',
      '../submissions/CIK0000320193',
      'NetIncome/Loss',
      '2024Revenue',
      '',
      '   ',
    ]) {
      expect(findUnknownConcept(input), JSON.stringify(input)).toBeDefined();
    }
  });

  it('echoes the input trimmed', () => {
    expect(findUnknownConcept('  total_debt ')?.concept).toBe('total_debt');
  });

  it('answers a standard combination with its formula instead of suggestions', () => {
    expect(findUnknownConcept('free_cash_flow')).toMatchObject({
      derivation: 'operating_cash_flow − capex',
      suggestions: [],
    });
    expect(findUnknownConcept('Free Cash Flow')?.derivation).toBe('operating_cash_flow − capex');
    expect(findUnknownConcept('EBITDA')?.derivation).toBe(
      'operating_income + depreciation_amortization',
    );
    expect(findUnknownConcept('working-capital')?.derivation).toBe(
      'current_assets − current_liabilities',
    );
    const fcf = findUnknownConcept('free_cash_flow');
    expect(fcf && unknownConceptHint(fcf)).toMatch(
      /^Derive it as operating_cash_flow − capex from those concepts\. .*secedgar_search_concepts/,
    );
  });

  it('builds every formula from catalog names, and no formula shadows one', () => {
    const catalog = new Set(listConcepts().map((c) => c.name));
    for (const name of ['free_cash_flow', 'ebitda', 'working_capital']) {
      expect(catalog.has(name), `${name} is a catalog name`).toBe(false);
      const operands = findUnknownConcept(name)?.derivation?.split(/ [−+] /) ?? [];
      expect(operands).toHaveLength(2);
      for (const operand of operands) expect(catalog.has(operand), operand).toBe(true);
    }
  });

  it('carries no formula for total_debt, whose parts the catalog cannot cover', () => {
    expect(findUnknownConcept('total_debt')?.derivation).toBeUndefined();
    expect(findUnknownConcept('total_debt')?.suggestions).toContain('debt');
  });

  it('suggests capex for capital_spending, reached through its label', () => {
    expect(findUnknownConcept('capital_spending')?.suggestions).toEqual(['capex']);
  });

  it('puts a punctuated catalog name ahead of longer names containing its words', () => {
    expect(findUnknownConcept('Net Income!')?.suggestions[0]).toBe('net_income');
    expect(findUnknownConcept('Net Interest Income?')?.suggestions[0]).toBe('net_interest_income');
  });

  it('suggests nothing below the threshold, and still names secedgar_search_concepts', () => {
    const fcf = findUnknownConcept('fcf');
    expect(fcf?.suggestions).toEqual([]);
    expect(fcf && unknownConceptHint(fcf)).toMatch(
      /^List every supported name with secedgar_search_concepts/,
    );
    expect(findUnknownConcept('../submissions/CIK0000320193')?.suggestions).toEqual([]);
  });

  it('caps suggestions at three, highest score first, ties broken by name', () => {
    // The three cash-flow totals score identically against "cash_flow".
    expect(findUnknownConcept('cash_flow')?.suggestions).toEqual([
      'financing_cash_flow',
      'investing_cash_flow',
      'operating_cash_flow',
    ]);
    expect(findUnknownConcept('netincomeloss')?.suggestions).toEqual([
      'net_income',
      'net_interest_income',
      'operating_income',
    ]);
  });

  it('suggests the newest catalog entries like any other (#130)', () => {
    expect(findUnknownConcept('pretax')?.suggestions).toEqual(['pretax_income']);
    expect(findUnknownConcept('ppe')?.suggestions).toEqual(['ppe_net']);
    expect(findUnknownConcept('diluted_shares')?.suggestions[0]).toBe('shares_diluted');
  });
});

describe('describeUnknownConcepts (#128)', () => {
  it('words one concept with its own hint', () => {
    const unknown = findUnknownConcept('total_debt');
    expect(unknown).toBeDefined();
    expect(describeUnknownConcepts(unknown ? [unknown] : [])).toEqual({
      message: "'total_debt' is neither a supported concept name nor an XBRL tag.",
      hint: 'Closest supported names are assets, debt, liabilities. List every supported name with secedgar_search_concepts; a raw XBRL tag is an element name in UpperCamelCase, such as NetIncomeLoss.',
    });
  });

  it('names each concept in turn when several are unknown', () => {
    const unknowns = ['free_cash_flow', 'total_debt', 'fcf'].flatMap((c) => {
      const u = findUnknownConcept(c);
      return u ? [u] : [];
    });
    const { message, hint } = describeUnknownConcepts(unknowns);
    expect(message).toBe(
      "None of the requested concepts is a supported concept name or an XBRL tag: 'free_cash_flow', 'total_debt', 'fcf'.",
    );
    expect(hint).toBe(
      'free_cash_flow — derive it as operating_cash_flow − capex from those concepts; total_debt — closest supported names are assets, debt, liabilities; fcf — no supported name is close. List every supported name with secedgar_search_concepts; a raw XBRL tag is an element name in UpperCamelCase, such as NetIncomeLoss.',
    );
  });
});

describe('trimming (#128)', () => {
  it('resolves a padded friendly name', () => {
    expect(resolveConcept(' revenue\n')).toBe(resolveConcept('revenue'));
  });

  it('trims a raw tag before it becomes the lookup key', () => {
    expect(resolveConceptTarget('  NetIncomeLoss ', 'us-gaap')).toMatchObject({
      label: 'NetIncomeLoss',
      tags: ['NetIncomeLoss'],
    });
  });
});

describe('unknown-concept wording (#128)', () => {
  it('names a single suggestion in the singular', () => {
    const unknown = findUnknownConcept('capital_spending');
    expect(unknown && unknownConceptHint(unknown)).toMatch(
      /^The closest supported name is capex\. List every supported name/,
    );
  });

  it('says an empty concept is empty rather than quoting nothing', () => {
    const unknown = findUnknownConcept('   ');
    expect(describeUnknownConcepts(unknown ? [unknown] : []).message).toBe(
      'An empty concept is neither a supported concept name nor an XBRL tag.',
    );
  });
});

/** The spellings #240 accepts, each beside the catalog name it reads as. */
const ALIASES: ReadonlyArray<readonly [alias: string, name: string]> = [
  ['capital_expenditures', 'capex'],
  ['cash_and_cash_equivalents', 'cash'],
  ['total_assets', 'assets'],
  ['total_liabilities', 'liabilities'],
  ['stockholders_equity', 'equity'],
  ['long_term_debt', 'debt'],
  ['cost_of_goods_sold', 'cogs'],
  ['depreciation_and_amortization', 'depreciation_amortization'],
  ['research_and_development_expense', 'rd_expense'],
  ['selling_general_and_administrative_expense', 'sga_expense'],
  ['earnings_per_share_basic', 'eps_basic'],
  ['earnings_per_share_diluted', 'eps_diluted'],
  ['weighted_average_diluted_shares', 'shares_diluted'],
  ['property_plant_and_equipment_net', 'ppe_net'],
  ['intangible_assets_net', 'intangible_assets'],
  ['accounts_receivable_net', 'accounts_receivable'],
  ['income_tax_expense', 'tax_expense'],
  ['pre_tax_income', 'pretax_income'],
  ['net_interest_income_expense', 'net_interest_income'],
];

/** The formula table's keys, which no catalog spelling may shadow. */
const DERIVATION_KEYS = ['free_cash_flow', 'ebitda', 'working_capital'];

/** Every key the catalog index holds: each concept's name and its aliases. */
const indexKeys = () =>
  listConcepts().flatMap((entry) =>
    [entry.name, ...(entry.aliases ?? [])].map((key) => ({ key, name: entry.name })),
  );

// Characterization: each of these answered this way before #240 and still does.
describe('spellings #240 leaves as they were', () => {
  it.each([
    ['capEx', 'capex'],
    ['cASH', 'cash'],
    ['eps_Diluted', 'eps_diluted'],
    ['epS_diluted', 'eps_diluted'],
    ['rEVENUE', 'revenue'],
    ['nET_INCOME', 'net_income'],
  ])('resolves the mixed-case catalog name %j to %s', (input, name) => {
    expect(resolveConcept(input)).toBeDefined();
    expect(resolveConcept(input)).toBe(resolveConcept(name));
  });

  it.each([
    'InterestExpense',
    'NotesPayable',
    'SharesOutstanding',
    'GrossProfit',
    'NetIncome',
    'EPSDiluted',
  ])('keeps the uppercase-initial %s a raw tag, never split into a catalog name (#45)', (input) => {
    expect(resolveConcept(input)).toBeUndefined();
    expect(findUnknownConcept(input)).toBeUndefined();
    expect(resolveConceptTarget(input, 'us-gaap')).toEqual({
      label: input,
      tagSelection: 'priority',
      tags: [input],
      taxonomy: 'us-gaap',
    });
  });

  it.each([
    ['total_debt', { concept: 'total_debt', suggestions: ['assets', 'debt', 'liabilities'] }],
    ['total_equity', { concept: 'total_equity', suggestions: ['equity', 'assets', 'liabilities'] }],
    [
      'free_cash_flow',
      { concept: 'free_cash_flow', derivation: 'operating_cash_flow − capex', suggestions: [] },
    ],
    [
      'ebitda',
      {
        concept: 'ebitda',
        derivation: 'operating_income + depreciation_amortization',
        suggestions: [],
      },
    ],
    [
      'ebitDA',
      {
        concept: 'ebitDA',
        derivation: 'operating_income + depreciation_amortization',
        suggestions: [],
      },
    ],
    ['capitalSpending', { concept: 'capitalSpending', suggestions: ['capex'] }],
    ['toString', { concept: 'toString', suggestions: [] }],
    ['hasOwnProperty', { concept: 'hasOwnProperty', suggestions: [] }],
    ['valueOf', { concept: 'valueOf', suggestions: [] }],
  ])('keeps %s unknown with the same formula or suggestions (#128)', (input, expected) => {
    expect(findUnknownConcept(input)).toEqual(expected);
    expect(resolveConcept(input)).toBeUndefined();
  });

  it.each(['__proto__', 'constructor', 'toString'])(
    'finds no concept searching for %s',
    (input) => {
      expect(searchConcepts(input)).toEqual([]);
    },
  );
});

describe('Object.prototype names as concepts (#240)', () => {
  /**
   * The catalog lookup read these off Object.prototype: `constructor` resolved
   * to the Object function and `__proto__` to Object.prototype, so the concept
   * passed as known and its target carried no tags for the tools to read.
   */
  it.each(['__proto__', '__PROTO__', ' __proto__ ', 'constructor', ' constructor\n'])(
    'fails %j as unknown on every lookup path',
    (input) => {
      const concept = input.trim();
      expect(resolveConcept(input)).toBeUndefined();
      expect(findUnknownConcept(input)).toEqual({ concept, suggestions: [] });
      expect(resolveConceptTarget(input, 'us-gaap')).toEqual({
        label: concept,
        tagSelection: 'priority',
        tags: [concept],
        taxonomy: 'us-gaap',
      });
    },
  );

  it.each(['Constructor', 'CONSTRUCTOR'])(
    'passes the tag-shaped %s as a raw tag, like any UpperCamelCase input (#45)',
    (input) => {
      expect(resolveConcept(input)).toBeUndefined();
      expect(findUnknownConcept(input)).toBeUndefined();
      expect(resolveConceptTarget(input, 'us-gaap').tags).toEqual([input]);
    },
  );
});

describe('aliases (#240)', () => {
  it.each(ALIASES)('resolves %s to the %s mapping itself', (alias, name) => {
    const mapping = resolveConcept(name);
    expect(mapping).toBeDefined();
    for (const form of [alias, alias.toUpperCase(), alias.replace(/_/g, ' '), ` ${alias}\t`]) {
      expect(resolveConcept(form), JSON.stringify(form)).toBe(mapping);
      expect(findUnknownConcept(form), JSON.stringify(form)).toBeUndefined();
    }
    expect(resolveConceptTarget(alias, 'us-gaap')).toEqual(resolveConceptTarget(name, 'us-gaap'));
    expect(resolveConceptTarget(alias, 'ifrs-full')).toEqual(
      resolveConceptTarget(name, 'ifrs-full'),
    );
  });

  it('carries exactly these aliases, each on the entry it reads as', () => {
    const listed = indexKeys().filter(({ key, name }) => key !== name);
    expect(listed.map(({ key, name }) => [key, name]).sort()).toEqual(
      [...ALIASES].map((a) => [...a]).sort(),
    );
  });

  it('keys every alias like a catalog name, apart from every other key and every formula', () => {
    const keys = indexKeys().map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const { key, name } of indexKeys()) {
      if (key === name) continue;
      // Lowercase words joined by `_`: the form an input takes once keyed, and
      // never an element name, which has no `_`.
      expect(key).toMatch(/^[a-z]+(?:_[a-z]+)+$/);
      expect(DERIVATION_KEYS).not.toContain(key);
    }
    for (const key of DERIVATION_KEYS) {
      expect(findUnknownConcept(key)?.derivation, key).toBeDefined();
    }
  });

  it('gives every input one reading, whether read as typed or split at its humps', () => {
    /**
     * A lowercase-initial input is looked up as typed, then split at its humps
     * (`operatingIncome` → `operating_income`); the two keys differ only in
     * underscores. So index keys and formula keys that match once their
     * underscores are dropped would give one input two readings.
     */
    const readings = new Map<string, Set<string>>();
    const add = (key: string, reading: string) => {
      const bare = key.replace(/_/g, '');
      readings.set(bare, (readings.get(bare) ?? new Set<string>()).add(reading));
    };
    for (const { key, name } of indexKeys()) add(key, name);
    for (const key of DERIVATION_KEYS) add(key, `formula ${key}`);
    for (const [bare, names] of readings) expect([...names], bare).toHaveLength(1);
  });

  it('finds every catalog name and alias through secedgar_search_concepts', () => {
    for (const { key, name } of indexKeys()) {
      expect(
        searchConcepts(key).map((entry) => entry.name),
        key,
      ).toContain(name);
    }
  });

  it('keeps the catalog at 42 concepts: an alias is a spelling, not an entry', () => {
    expect(listConcepts()).toHaveLength(42);
    expect(searchConcepts('')).toHaveLength(42);
  });
});

describe('camelCase input (#240)', () => {
  it.each([
    ['operatingIncome', 'operating_income'],
    ['epsDiluted', 'eps_diluted'],
    ['stockBasedCompensation', 'stock_based_compensation'],
    ['capitalExpenditures', 'capex'],
    ['cashAndCashEquivalents', 'cash'],
    ['preTaxIncome', 'pretax_income'],
    [' netIncome ', 'net_income'],
  ])('reads %j as %s', (input, name) => {
    expect(resolveConcept(name)).toBeDefined();
    expect(resolveConcept(input)).toBe(resolveConcept(name));
    expect(findUnknownConcept(input)).toBeUndefined();
  });

  it.each([
    ['freeCashFlow', 'operating_cash_flow − capex'],
    ['workingCapital', 'current_assets − current_liabilities'],
  ])('answers %s with its formula', (input, formula) => {
    expect(findUnknownConcept(input)).toEqual({
      concept: input,
      derivation: formula,
      suggestions: [],
    });
  });

  it('scores a camelCase miss on its split form', () => {
    expect(findUnknownConcept('netIncomeLoss')?.suggestions).toEqual([
      'net_income',
      'net_interest_income',
      'noninterest_income',
    ]);
  });
});

describe('the camelCase key — linear in the input’s length (#240)', () => {
  const fill = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

  /**
   * Thread CPU milliseconds one lookup takes, timed over a batch sized to hold
   * the work near 320k characters per measurement, least of five: wall clock is
   * noise under a parallel suite, and a 5k call alone is too short to time.
   */
  function perCallCpuMs(text: string): number {
    const batch = Math.max(1, Math.round(320_000 / text.length));
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 5; round++) {
      const start = process.threadCpuUsage();
      for (let i = 0; i < batch; i++) resolveConcept(text);
      const used = process.threadCpuUsage(start);
      least = Math.min(least, (used.user + used.system) / 1000 / batch);
    }
    return least;
  }

  /**
   * Doubles n from 5,000 to 320,000, checking the CPU bound at each size before
   * building the next, so a quadratic shape fails fast instead of hanging, then
   * holds the 64× span's ratio under 256, where a quadratic scan reaches 4,096.
   */
  function expectLinear(build: (n: number) => string): void {
    const small = build(5_000);
    resolveConcept(small); // warm the JIT
    const t5k = Math.max(perCallCpuMs(small), 0.001);
    let last = t5k;
    for (let n = 10_000; n <= 320_000; n *= 2) {
      last = perCallCpuMs(build(n));
      expect(last, `${n} characters`).toBeLessThan(100);
    }
    expect(last / t5k).toBeLessThan(256);
  }

  // Timeout 0: a sync body can't be interrupted; a wall-clock limit only fails it under load.

  // Each shape opens lowercase, so the plain key misses and the split runs on all of it.
  it.each([
    ['a hump at every other character', (n: number) => fill('aB', n)],
    ['a long digit run', (n: number) => `a${fill('1', n)}`],
    ['one uppercase run', (n: number) => `a${fill('B', n)}`],
    ['one long line ending in a break', (n: number) => `a${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n: number) => `a${fill('  \r\n', n)}B`],
  ])(
    '%s (5k → 320k)',
    (_label, build) => {
      expectLinear(build);
    },
    0,
  );
});

describe('intangible_assets (#291)', () => {
  it('reads IntangibleAssetsNetExcludingGoodwill alone and lists finite/indefinite tags as relatedTags', () => {
    const mapping = resolveConcept('intangible_assets');
    expect(mapping).toMatchObject({
      group: 'balance_sheet',
      tags: ['IntangibleAssetsNetExcludingGoodwill'],
      ifrsTags: ['IntangibleAssetsOtherThanGoodwill'],
      taxonomy: 'us-gaap',
      unit: 'USD',
      label: 'Intangible Assets (Net)',
      aliases: ['intangible_assets_net'],
    });
    expect(mapping?.relatedTags?.map((r) => r.tag)).toEqual([
      'FiniteLivedIntangibleAssetsNet',
      'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
    ]);
    for (const rel of mapping?.relatedTags ?? []) {
      expect(rel.note.length).toBeGreaterThan(20);
    }
    expect(resolveConceptTarget('intangible_assets', 'us-gaap').tags).toEqual([
      'IntangibleAssetsNetExcludingGoodwill',
    ]);
    expect(resolveConceptTarget('intangible_assets', 'ifrs-full').tags).toEqual([
      'IntangibleAssetsOtherThanGoodwill',
    ]);
  });

  it('reverse-maps both related tags to intangible_assets via searchConcepts', () => {
    for (const tag of [
      'FiniteLivedIntangibleAssetsNet',
      'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
    ]) {
      expect(searchConcepts(tag).map((entry) => entry.name)).toContain('intangible_assets');
    }
  });
});

describe('notes_payable (#292, #313)', () => {
  it('maps notes_payable to NotesPayable alone with LongTermNotesPayable and NotesPayableCurrent as relatedTags', () => {
    const mapping = resolveConcept('notes_payable');
    expect(mapping).toMatchObject({
      group: 'balance_sheet',
      tags: ['NotesPayable'],
      taxonomy: 'us-gaap',
      unit: 'USD',
      label: 'Notes Payable',
    });
    expect(mapping?.relatedTags?.map((r) => r.tag)).toEqual([
      'LongTermNotesPayable',
      'NotesPayableCurrent',
    ]);
    for (const rel of mapping?.relatedTags ?? []) {
      expect(rel.note.length).toBeGreaterThan(20);
    }
    expect(mapping?.ifrsTags).toBeUndefined();
    expect(resolveConceptTarget('notes_payable', 'us-gaap').tags).toEqual(['NotesPayable']);
    expect(resolveConceptTarget('notes_payable', 'ifrs-full').tags).toEqual(['NotesPayable']);
  });

  it('reverse-maps NotesPayable, LongTermNotesPayable, and NotesPayableCurrent to notes_payable', () => {
    for (const tag of ['NotesPayable', 'LongTermNotesPayable', 'NotesPayableCurrent']) {
      expect(searchConcepts(tag).map((entry) => entry.name)).toEqual(['notes_payable']);
    }
  });

  it('reverse-maps LongTermDebt to debt only, never notes_payable', () => {
    expect(searchConcepts('LongTermDebt').map((entry) => entry.name)).toEqual(['debt']);
  });
});

describe('concepts whose related tags are the parts of their total (#319)', () => {
  it('marks intangible_assets and notes_payable alone, each with exactly two related tags', () => {
    const marked = Object.entries(getAllConcepts()).filter(([, m]) => m.relatedTagsAreParts);
    expect(marked.map(([name]) => name).sort()).toEqual(['intangible_assets', 'notes_payable']);
    // The sum sentence says "both", so a marked concept lists two parts and nothing else.
    for (const [name, mapping] of marked) expect(mapping.relatedTags, name).toHaveLength(2);
  });

  it('notes what each part leaves out and calls none the primary line', () => {
    expect(resolveConcept('notes_payable')?.relatedTags).toEqual([
      {
        tag: 'LongTermNotesPayable',
        note: 'Noncurrent notes payable only — excludes current maturities.',
      },
      {
        tag: 'NotesPayableCurrent',
        note: 'Current notes payable only — excludes noncurrent maturities.',
      },
    ]);
    expect(resolveConcept('intangible_assets')?.relatedTags).toEqual([
      {
        tag: 'FiniteLivedIntangibleAssetsNet',
        note: 'Finite-lived intangible assets only — excludes indefinite-lived intangibles.',
      },
      {
        tag: 'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
        note: 'Indefinite-lived intangible assets (excluding goodwill) only — excludes finite-lived intangibles.',
      },
    ]);
  });
});

describe('resolveConceptTarget — dei concepts under ifrs-full (#301)', () => {
  it('keeps dei taxonomy for shares_outstanding under ifrs-full, matching us-gaap', () => {
    expect(resolveConceptTarget('shares_outstanding', 'ifrs-full')).toEqual({
      label: 'Shares Outstanding',
      tagSelection: 'priority',
      tags: ['EntityCommonStockSharesOutstanding'],
      taxonomy: 'dei',
      unit: 'shares',
    });
    expect(resolveConceptTarget('shares_outstanding', 'us-gaap')).toEqual(
      resolveConceptTarget('shares_outstanding', 'ifrs-full'),
    );
  });

  it('preserves explicit taxonomy: dei on a us-gaap concept', () => {
    expect(resolveConceptTarget('revenue', 'dei')).toMatchObject({
      taxonomy: 'dei',
      tags: [
        'RevenueFromContractWithCustomerExcludingAssessedTax',
        'Revenues',
        'RevenueFromContractWithCustomerIncludingAssessedTax',
        'SalesRevenueNet',
        'SalesRevenueGoodsNet',
      ],
    });
  });
});

describe('single-word TitleCase raw XBRL tags (#293)', () => {
  const SINGLE_WORD_CONCEPTS = [
    'Equity',
    'Cash',
    'Revenue',
    'Assets',
    'Liabilities',
    'Goodwill',
    'Debt',
    'Capex',
    'Cogs',
    'Inventory',
  ] as const;

  it.each(SINGLE_WORD_CONCEPTS)(
    'keeps exact single-word TitleCase %s as a raw XBRL tag rather than a friendly name',
    (tag) => {
      expect(resolveConcept(tag)).toBeUndefined();
      expect(resolveConcept(` ${tag} `)).toBeUndefined();
      expect(findUnknownConcept(tag)).toBeUndefined();
      expect(resolveConceptTarget(tag, 'us-gaap')).toEqual({
        label: tag,
        tagSelection: 'priority',
        tags: [tag],
        taxonomy: 'us-gaap',
      });
      expect(resolveConceptTarget(tag, 'ifrs-full')).toEqual({
        label: tag,
        tagSelection: 'priority',
        tags: [tag],
        taxonomy: 'ifrs-full',
      });
    },
  );

  it.each([
    ['equity', 'equity'],
    ['REVENUE', 'revenue'],
    ['CASH', 'cash'],
    ['capEx', 'capex'],
    ['Net Income', 'net_income'],
    ['operatingIncome', 'operating_income'],
  ])('keeps non-TitleCase spelling %j resolving to friendly %s unchanged', (input, canonical) => {
    expect(resolveConcept(input)).toBe(resolveConcept(canonical));
    expect(resolveTitleCaseFallback(input, 'us-gaap')).toBeUndefined();
  });

  it('keeps Ebitda as an unknown derivation rather than a raw tag', () => {
    expect(findUnknownConcept('Ebitda')).toEqual({
      concept: 'Ebitda',
      derivation: 'operating_income + depreciation_amortization',
      suggestions: [],
    });
  });

  it('provides a friendly fallback for multi-tag or differently-named single-word TitleCase tags', () => {
    expect(resolveTitleCaseFallback('Equity', 'ifrs-full')).toEqual({
      friendlyName: 'equity',
      target: resolveConceptTarget('equity', 'ifrs-full'),
    });
    expect(resolveTitleCaseFallback('Cash', 'us-gaap')).toEqual({
      friendlyName: 'cash',
      target: resolveConceptTarget('cash', 'us-gaap'),
    });
    expect(resolveTitleCaseFallback('Revenue', 'us-gaap')).toEqual({
      friendlyName: 'revenue',
      target: resolveConceptTarget('revenue', 'us-gaap'),
    });
    expect(resolveTitleCaseFallback('Revenue', 'ifrs-full')).toEqual({
      friendlyName: 'revenue',
      target: resolveConceptTarget('revenue', 'ifrs-full'),
    });
  });

  it.each(['Assets', 'Liabilities', 'Goodwill'] as const)(
    'skips redundant fallback for single-tag %s whose friendly mapping is identical',
    (tag) => {
      expect(resolveTitleCaseFallback(tag, 'us-gaap')).toBeUndefined();
      expect(resolveTitleCaseFallback(tag, 'ifrs-full')).toBeUndefined();
    },
  );

  it('returns undefined fallback for TitleCase tags not matching any catalog concept', () => {
    expect(resolveTitleCaseFallback('Revenues', 'us-gaap')).toBeUndefined();
    expect(resolveTitleCaseFallback('NetIncomeLoss', 'us-gaap')).toBeUndefined();
  });
});

describe('conceptTags', () => {
  it('gives the tags of a name in both taxonomies, the preferred one first', () => {
    const tags = conceptTags('Net-Income') ?? [];
    expect(tags[0]).toEqual({ tag: 'NetIncomeLoss', taxonomy: 'us-gaap' });
    expect(tags).toContainEqual({ tag: 'ProfitLoss', taxonomy: 'ifrs-full' });
    expect(conceptTags('shares_outstanding')?.[0]?.taxonomy).toBe('dei');
  });

  it('gives none for a tag, a bare word a tag could be, or an unknown name', () => {
    for (const input of ['NetIncomeLoss', 'Revenue', 'free_cash_flow', 'constructor', '']) {
      expect(conceptTags(input), input).toBeUndefined();
    }
  });
});
