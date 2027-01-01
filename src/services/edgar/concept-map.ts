/**
 * @fileoverview Static mapping of friendly financial concept names to XBRL tags,
 * and the lookup every concept input goes through: a name or alias in any case or
 * separator form, a camelCase spelling of one, a standard formula, or a raw tag.
 * @module services/edgar/concept-map
 */

import { tokenizeTagText } from './company-tags.js';
import { trigramScorer } from './trigram-similarity.js';
import type { ConceptMapping, ConceptTaxonomy, TagSelection } from './types.js';

/**
 * Friendly name → XBRL tag mapping. Tags are tried in order for companyconcept
 * lookups, and index 0 is the preferred total when two tags report the same
 * frame (#44).
 *
 * `ifrsTags` is the `ifrs-full` counterpart, used when a caller asks for that
 * taxonomy. Every entry is confirmed present in the live companyfacts of at
 * least one 20-F IFRS filer — an IFRS element existing in the taxonomy is not
 * evidence that filers tag it. A concept with no confirmed IFRS element carries
 * no `ifrsTags` and is reported as a gap rather than mapped to a guess.
 *
 * `aliases` are taken from the label, never invented: the label keyed like a
 * name (`&` as `and`), or that minus its sign qualifier (`(Benefit)`, `(Loss)`).
 * A spelling with a second reading stays out — `eps` (basic or diluted), `total_debt` (`debt` is
 * noncurrent long-term debt only), `cost_of_revenue` (a `cogs` fallback tag that totals
 * differently for service filers), `ppe` (gross or net) (#240).
 */
const CONCEPT_MAP: Record<string, ConceptMapping> = {
  revenue: {
    group: 'income_statement',
    /**
     * ASC 606 splits the top line by whether assessed sales/excise tax is included.
     * The Including variant is the reported total for food, beverage, and tobacco
     * filers, whose ASC 606 election presents revenue gross of tax; without it those
     * filers fall through to the deprecated tags at the end of the array and return
     * a series that stops in 2018 (#98).
     *
     * It sits behind `Revenues`, not ahead of it, because the two do not agree for
     * every filer and `Revenues` was already winning those frames: a brewer tags
     * gross sales under one element and net-of-excise sales under the other, so
     * promoting the Including variant over `Revenues` swaps the definition partway
     * back through the history and prints a year-over-year step that is a tag
     * change, not a business fact. Behind `Revenues` it only fills frames no
     * current tag covers, which is the case #98 is about. Excluding stays at index
     * 0 so a filer reporting both variants still resolves to the net total (#44).
     */
    tags: [
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'Revenues',
      'RevenueFromContractWithCustomerIncludingAssessedTax',
      'SalesRevenueNet',
      'SalesRevenueGoodsNet',
    ],
    relatedTags: [
      {
        tag: 'RevenuesNetOfInterestExpense',
        note: 'Revenue after interest expense, often the top line for banks and brokers.',
      },
    ],
    /**
     * IFRS tag verified against Spotify (SPOT, 20-F IFRS filer).
     * Tag-array order is semantically meaningful — index 0 is the preferred total.
     * `Revenue` (IAS 1 top-line total) leads over `RevenueFromContractsWithCustomers`
     * (an IFRS 15 component line that Spotify also reports for CY2024 at a fraction
     * of the consolidated total). The priority-aware frame dedup in get-financials
     * enforces this order when both tags report the same frame (#44).
     */
    ifrsTags: ['Revenue', 'RevenueFromContractsWithCustomers'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Revenue',
  },
  net_income: {
    group: 'income_statement',
    tags: ['NetIncomeLoss'],
    /**
     * `ProfitLoss` adds the noncontrolling interests' share, so it stays out of
     * `tags` (#36), but some filers tag only it (Illinois Tool Works, PNC, Truist)
     * and others moved their net income to it (Broadcom, Ford) (#258).
     */
    relatedTags: [
      {
        tag: 'ProfitLoss',
        note: 'Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total.',
      },
    ],
    /**
     * Mirrors equity's IFRS split: `ProfitLossAttributableToOwnersOfParent` is the
     * counterpart of `NetIncomeLoss` (parent-attributable) and leads, with
     * `ProfitLoss`, which includes noncontrolling interests, as the fallback for
     * filers that tag only the total. Both verified in BHP's and Spotify's 20-F facts.
     */
    ifrsTags: ['ProfitLossAttributableToOwnersOfParent', 'ProfitLoss'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Net Income (Loss)',
  },
  operating_income: {
    group: 'income_statement',
    tags: ['OperatingIncomeLoss'],
    ifrsTags: ['ProfitLossFromOperatingActivities'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Operating Income (Loss)',
  },
  gross_profit: {
    group: 'income_statement',
    tags: ['GrossProfit'],
    ifrsTags: ['GrossProfit'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Gross Profit',
  },
  eps_basic: {
    group: 'per_share',
    tags: ['EarningsPerShareBasic'],
    ifrsTags: ['BasicEarningsLossPerShare'],
    taxonomy: 'us-gaap',
    unit: 'USD/shares',
    label: 'Earnings Per Share (Basic)',
    aliases: ['earnings_per_share_basic'],
  },
  eps_diluted: {
    group: 'per_share',
    tags: ['EarningsPerShareDiluted'],
    ifrsTags: ['DilutedEarningsLossPerShare'],
    taxonomy: 'us-gaap',
    unit: 'USD/shares',
    label: 'Earnings Per Share (Diluted)',
    aliases: ['earnings_per_share_diluted'],
  },
  shares_diluted: {
    group: 'per_share',
    // The EPS denominator, so it sits with the EPS lines it divides. A duration
    // concept (the period's weighted average), reported in the `shares` unit.
    tags: ['WeightedAverageNumberOfDilutedSharesOutstanding'],
    // Confirmed in the 20-F companyfacts of Spotify (SPOT) and SAP.
    ifrsTags: ['AdjustedWeightedAverageShares'],
    taxonomy: 'us-gaap',
    unit: 'shares',
    label: 'Weighted-Average Diluted Shares',
    aliases: ['weighted_average_diluted_shares'],
  },
  dividends_per_share: {
    group: 'per_share',
    /**
     * A ladder, declared first. Filers split between the two tags and some switch
     * (P&G framed CashPaid through fiscal 2024 and Declared from fiscal 2023), and
     * where both are reported they agree: of 1,589 CY2019–CY2025 annual filer-years,
     * 1,220 to the half cent and 142 more within 5%, a dividend declared in one year
     * and paid the next. So the ladder reads a switcher as one series, where
     * `coverage` would keep only the tag with more periods and cut P&G at fiscal
     * 2024. Declared leads on breadth (1,246 CY2024 filers against 575), and its
     * frame is the one secedgar_fetch_frames reads (#278).
     *
     * A fill is the filer's own figure under the other tag, so a filer that tags one
     * of the two at another scale carries that into the series (Permian Resources'
     * CY2022 CashPaid is a dollar total), and so does a mis-scaled leader (LTC
     * Properties' Declared is its monthly dividend, its CashPaid the year's). Of 494
     * CY2019–CY2025 fills, 21 sit ten times or more from the filer's nearest Declared
     * year, with the wrong side as often the leader as the fill, or neither (NVIDIA's
     * split restatement). The payload shows two tags disagreeing, not which is right,
     * so no fill is dropped; each value names its source tag.
     */
    tags: ['CommonStockDividendsPerShareDeclared', 'CommonStockDividendsPerShareCashPaid'],
    /**
     * The recognised distribution leads as Declared's counterpart (SAP, British
     * American Tobacco, BHP, AstraZeneca), and the paid one answers the filers that
     * tag only it (HSBC, Sanofi, GSK, Shell, BP, Novo Nordisk). Of twelve 20-F filers
     * tagging either, one series takes a mis-scaled fill: British American Tobacco's
     * CY2015–CY2017, paid figures tagged in pence as GBP. The element for a dividend
     * proposed after the period is next year's final dividend, so it stays out.
     */
    ifrsTags: [
      'DividendsRecognisedAsDistributionsToOwnersPerShare',
      'DividendsPaidOrdinarySharesPerShare',
    ],
    taxonomy: 'us-gaap',
    unit: 'USD/shares',
    label: 'Dividends Per Share',
  },
  assets: {
    group: 'balance_sheet',
    tags: ['Assets'],
    // IFRS tag verified against Spotify (SPOT, 20-F IFRS filer).
    ifrsTags: ['Assets'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Total Assets',
    aliases: ['total_assets'],
  },
  liabilities: {
    group: 'balance_sheet',
    tags: ['Liabilities'],
    ifrsTags: ['Liabilities'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Total Liabilities',
    aliases: ['total_liabilities'],
  },
  equity: {
    group: 'balance_sheet',
    tags: ['StockholdersEquity'],
    relatedTags: [
      {
        tag: 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest',
        note: 'Total equity including noncontrolling interests; the primary line for filers with material minority interests.',
      },
    ],
    /**
     * Mirrors the us-gaap split: `EquityAttributableToOwnersOfParent` is the IFRS
     * counterpart of `StockholdersEquity` (parent-attributable) and leads, with the
     * `Equity` roll-up — which includes noncontrolling interests, the counterpart of
     * the relatedTag above — as the fallback for filers that tag only the total.
     */
    ifrsTags: ['EquityAttributableToOwnersOfParent', 'Equity'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: "Stockholders' Equity",
    aliases: ['stockholders_equity'],
  },
  cash: {
    group: 'balance_sheet',
    tags: ['CashAndCashEquivalentsAtCarryingValue'],
    relatedTags: [
      {
        tag: 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
        note: 'Total including restricted cash (the ASU 2016-18 cash-flow reconciliation total); the primary line for many banks and filers with restricted cash.',
      },
    ],
    ifrsTags: ['CashAndCashEquivalents'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Cash and Cash Equivalents',
    aliases: ['cash_and_cash_equivalents'],
  },
  debt: {
    group: 'balance_sheet',
    /**
     * `LongTermDebt` includes current maturities and `LongTermDebtNoncurrent` does
     * not; of the 1,215 CY2024Q4I filers framing both, 935 frame different values.
     * A ladder of the two answered one quantity for one filer and the other for the
     * next, and spliced a filer's series (Pfizer's lone 2020 `LongTermDebt` fact,
     * 4.0B, took the year from its 37.1B noncurrent figure), so the total is a
     * related tag (#36, #270). Filers that tag only it (banks, whose balance sheets
     * are unclassified, AbbVie, Boeing) get the related-tag pointer rather than a
     * value; AT&T and Home Depot, whose noncurrent figures stop in 2012 and 2010, a
     * series ending there with the pointer. `long_term_debt` stays an alias: it
     * resolved here.
     */
    tags: ['LongTermDebtNoncurrent'],
    relatedTags: [
      {
        tag: 'LongTermDebt',
        note: 'Long-term debt including current maturities; the primary line for filers with an unclassified balance sheet (banks) and others that tag only the total.',
      },
    ],
    /**
     * 20-F filers tag `LongtermBorrowings` as the noncurrent caption: for SAP, Shell,
     * BP, British American Tobacco, Rio Tinto, and Novo Nordisk, CY2025Q4I
     * `LongtermBorrowings` plus current borrowings equals `Borrowings` exactly.
     * `Borrowings` includes the current portion, so it is no fallback.
     */
    ifrsTags: ['LongtermBorrowings'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Long-Term Debt (Excluding Current Maturities)',
    aliases: ['long_term_debt'],
  },
  shares_outstanding: {
    group: 'entity_info',
    tags: ['EntityCommonStockSharesOutstanding'],
    taxonomy: 'dei',
    unit: 'shares',
    label: 'Shares Outstanding',
  },
  operating_cash_flow: {
    group: 'cash_flow',
    tags: ['NetCashProvidedByUsedInOperatingActivities'],
    relatedTags: [
      {
        tag: 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations',
        note: 'Continuing operations only — excludes discontinued operations; some filers report only this variant.',
      },
    ],
    ifrsTags: ['CashFlowsFromUsedInOperatingActivities'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Operating Cash Flow',
  },
  capex: {
    group: 'cash_flow',
    /**
     * `PaymentsToAcquireProductiveAssets` is the successor several large filers
     * moved to (NVIDIA, Amazon, and Visa report capex only under it). It sits
     * behind the PP&E tag, not ahead of it: it also counts software and other
     * intangibles, and of the 75 filers reporting both for CY2025, 36 report a
     * larger productive-assets figure. Behind the leader it only fills frames the
     * PP&E-only tag does not report (#125, the #98 precedent).
     */
    tags: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets'],
    ifrsTags: ['PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Capital Expenditures',
    aliases: ['capital_expenditures'],
  },
  depreciation_amortization: {
    group: 'cash_flow',
    tags: ['DepreciationDepletionAndAmortization', 'DepreciationAndAmortization', 'Depreciation'],
    /**
     * Exact counterpart first, approximations behind it: the combined D&A line
     * matching `DepreciationDepletionAndAmortization` at index 0 above, then the
     * variant that folds impairment in with it, then depreciation alone. The
     * middle one runs wider than both its neighbours — it is a fallback for filers
     * that report no separate D&A line, not a widest-first lead. IFRS filers split
     * across all three rather than converging on one, so all three are needed for
     * cross-filer coverage.
     */
    ifrsTags: [
      'DepreciationAndAmortisationExpense',
      'DepreciationAmortisationAndImpairmentLossReversalOfImpairmentLossRecognisedInProfitOrLoss',
      'DepreciationExpense',
    ],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Depreciation & Amortization',
    aliases: ['depreciation_and_amortization'],
  },
  /**
   * `NotesPayable` is the combined current and noncurrent notes payable total.
   * `LongTermNotesPayable` excludes the current portion and disagreed with
   * `NotesPayable` for 87 of 101 CY2024Q4I filers framing both, so both component
   * tags sit in `relatedTags` rather than `tags` (#313, following #291). A filer
   * reporting both is pointed to both, in the order listed, and told they add up to the
   * combined amount (#319) — what the elements mean, not a promise about one filer's
   * total: they add up to it exactly for 60 of 82 CY2024Q4I filers framing all three.
   * Distinct from `debt`: `LongTermDebt` is total long-term debt (already `debt`'s
   * related tag), so it stays out of both `tags` and `relatedTags` (#292).
   *
   * No `ifrsTags`: IFRS presents borrowings as one caption and has no balance-sheet
   * element for the notes/debt split this concept expresses. Left unmapped rather than
   * pointed at a borrowings total that would silently answer a different question — the
   * concept comes back as a gap under `ifrs-full`, which is the honest result.
   */
  notes_payable: {
    group: 'balance_sheet',
    tags: ['NotesPayable'],
    relatedTags: [
      {
        tag: 'LongTermNotesPayable',
        note: 'Noncurrent notes payable only — excludes current maturities.',
      },
      {
        tag: 'NotesPayableCurrent',
        note: 'Current notes payable only — excludes noncurrent maturities.',
      },
    ],
    relatedTagsAreParts: true,
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Notes Payable',
  },

  // Income statement
  cogs: {
    group: 'income_statement',
    /**
     * `CostOfGoodsSold` was deprecated in the 2018 taxonomy and survives only as
     * the last fallback, for filers whose history predates the replacement tags.
     * When it wins, the resolved series carries SEC's `(Deprecated …)` label and
     * the reading tools raise a staleness caveat off it (#98).
     */
    tags: ['CostOfGoodsAndServicesSold', 'CostOfRevenue', 'CostOfGoodsSold'],
    ifrsTags: ['CostOfSales'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Cost of Goods Sold',
    aliases: ['cost_of_goods_sold'],
  },
  rd_expense: {
    group: 'income_statement',
    tags: ['ResearchAndDevelopmentExpense'],
    // The element name is identical in both taxonomies, but the lookup is
    // namespace-scoped, so ifrs-full needs its own entry to resolve.
    ifrsTags: ['ResearchAndDevelopmentExpense'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Research & Development Expense',
    aliases: ['research_and_development_expense'],
  },
  sga_expense: {
    group: 'income_statement',
    tags: ['SellingGeneralAndAdministrativeExpense'],
    // Same element name in ifrs-full, and IFRS filers do report the combined
    // caption. The narrower `AdministrativeExpense` is deliberately not a
    // fallback — it excludes selling costs and would understate the line.
    ifrsTags: ['SellingGeneralAndAdministrativeExpense'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Selling, General & Administrative Expense',
    aliases: ['selling_general_and_administrative_expense'],
  },
  interest_expense: {
    group: 'income_statement',
    /**
     * `InterestExpenseNonoperating` is the income-statement caption filers moved
     * to (NVIDIA and Microsoft report interest expense only under it). It sits
     * behind both older tags: it disagrees with `InterestExpense` for 26 of 53
     * CY2025 filers reporting both and with `InterestExpenseDebt` for 47 of 67,
     * so there it only fills frames neither covers and moves no value either
     * resolves (#125, the #98 precedent).
     *
     * `InterestExpenseOperating` is the caption banks present interest expense
     * under — JPMorgan, Bank of America, and Wells Fargo report it alone from
     * 2024. It goes last by the same rule: among CY2025Q2 filers reporting both,
     * it matches `InterestExpense` for 33 of 37 but `InterestExpenseNonoperating`
     * for 0 of 4, so ahead of that tag it would replace values it resolves (#147).
     */
    tags: [
      'InterestExpense',
      'InterestExpenseDebt',
      'InterestExpenseNonoperating',
      'InterestExpenseOperating',
    ],
    /**
     * `InterestExpense` leads because it is the exact counterpart of the us-gaap
     * tag. `FinanceCosts` is the IAS 1 income-statement caption and is broader —
     * it also carries discount unwinding and other financing charges — so it is
     * the fallback for filers that report no separate interest line, not the
     * preferred total. A filer reporting both resolves to the narrower, exact one.
     */
    ifrsTags: ['InterestExpense', 'FinanceCosts'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Interest Expense',
  },
  pretax_income: {
    group: 'income_statement',
    /**
     * A priority ladder. The first tag is the face-of-statement pre-tax line; the
     * second excludes equity-method income, and 217 of the 381 CY2025 filers
     * reporting it report only it. Of the 164 reporting both, 108 agree, so the
     * statement line leads and the narrower one fills the frames it lacks.
     */
    tags: [
      'IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest',
      'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments',
    ],
    // Confirmed in the 20-F companyfacts of Spotify (SPOT) and SAP.
    ifrsTags: ['ProfitLossBeforeTax'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Pre-Tax Income (Loss)',
    aliases: ['pre_tax_income'],
  },
  tax_expense: {
    group: 'income_statement',
    tags: ['IncomeTaxExpenseBenefit'],
    /**
     * IFRS names its income-statement tax caption for continuing operations
     * because IAS 1 presents discontinued operations net of tax on a separate
     * line — so this element is the whole tax expense shown on the face of the
     * statement, not a partial one. It is the only tax element IFRS filers tag.
     */
    ifrsTags: ['IncomeTaxExpenseContinuingOperations'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Income Tax Expense (Benefit)',
    aliases: ['income_tax_expense'],
  },
  stock_based_compensation: {
    group: 'income_statement',
    tags: ['ShareBasedCompensation', 'AllocatedShareBasedCompensationExpense'],
    /**
     * The only concept whose IFRS tags are alternates rather than a priority
     * ladder, so it is the only one carrying `ifrsTagSelection: 'coverage'`.
     *
     * IFRS 2 filers split between the employee-scheme element and the IFRS 2.51(a)
     * expense total, and the two invert between filers: SAP reports the total as
     * its real line (an 11-period series reaching EUR 1,695M) and the employee
     * element as a two-period fringe worth EUR 46M, while Sanofi reports the exact
     * opposite (employee element EUR 245M across CY2015-CY2022, total a fringe
     * under EUR 2M across CY2016-CY2019). No fixed order is right for both: with
     * the employee element leading, SAP's series switches definition mid-history;
     * with the total leading, four of Sanofi's years collapse to a hundredth of
     * the reported expense. TSM and HSBC never tag the employee element and had no
     * value at all under a single-tag mapping (#101).
     *
     * The equity-settled split of the total is deliberately absent. Every filer
     * checked that tags it also tags the total, at or below it, so it would only
     * ever contend for a frame the total already covers — and the map's rule is
     * that an element earns a place by being some filer's real line, not by
     * existing (#99).
     *
     * Coverage picks the right one in both directions here because the fringe
     * disclosures are short: 2 periods against 11 for SAP, 4 against 8 for
     * Sanofi. It stays scoped to `ifrsTags` because the us-gaap pair is not
     * alternates — `AllocatedShareBasedCompensationExpense` is the disaggregated
     * line and out-covers `ShareBasedCompensation` for filers including Alphabet,
     * IBM, Tesla, and P&G, so coverage there would demote the total.
     */
    ifrsTags: [
      'ExpenseFromSharebasedPaymentTransactionsWithEmployees',
      'ExpenseFromSharebasedPaymentTransactionsInWhichGoodsOrServicesReceivedDidNotQualifyForRecognitionAsAssets',
    ],
    ifrsTagSelection: 'coverage',
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Stock-Based Compensation',
  },

  // Balance sheet
  current_assets: {
    group: 'balance_sheet',
    tags: ['AssetsCurrent'],
    ifrsTags: ['CurrentAssets'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Current Assets',
  },
  current_liabilities: {
    group: 'balance_sheet',
    tags: ['LiabilitiesCurrent'],
    ifrsTags: ['CurrentLiabilities'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Current Liabilities',
  },
  inventory: {
    group: 'balance_sheet',
    tags: ['InventoryNet', 'InventoryGross'],
    ifrsTags: ['Inventories'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Inventory',
  },
  accounts_receivable: {
    group: 'balance_sheet',
    tags: [
      'AccountsReceivableNetCurrent',
      'ReceivablesNetCurrent',
      'AccountsReceivableGrossCurrent',
    ],
    /**
     * IFRS filers split between a trade-only caption and the combined
     * trade-and-other one; both are needed for cross-filer coverage.
     * `CurrentTradeReceivables` leads because it is the counterpart of
     * `AccountsReceivableNetCurrent` at index 0 above — the combined caption also
     * carries prepayments, deposits, and tax receivables, and for a filer
     * reporting both it runs roughly half again as large, so leading with it
     * would answer the same concept with a different quantity under each taxonomy.
     */
    ifrsTags: ['CurrentTradeReceivables', 'TradeAndOtherCurrentReceivables'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Accounts Receivable (Net)',
    aliases: ['accounts_receivable_net'],
  },
  accounts_payable: {
    group: 'balance_sheet',
    tags: ['AccountsPayableCurrent'],
    ifrsTags: ['TradeAndOtherCurrentPayables'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Accounts Payable',
  },
  ppe_net: {
    group: 'balance_sheet',
    tags: ['PropertyPlantAndEquipmentNet'],
    /**
     * The finance-lease-inclusive total is the primary line for 390 CY2025Q4I
     * filers that report no `PropertyPlantAndEquipmentNet` (Alphabet, Meta, and
     * Tesla among them), but it adds finance-lease right-of-use assets — a
     * different definition, so it stays out of `tags` (#36).
     */
    relatedTags: [
      {
        tag: 'PropertyPlantAndEquipmentAndFinanceLeaseRightOfUseAssetAfterAccumulatedDepreciationAndAmortization',
        note: 'Net PP&E plus finance-lease right-of-use assets; the primary line for filers that present the two together.',
      },
    ],
    /**
     * Confirmed in the 20-F companyfacts of Spotify (SPOT) and SAP. The IFRS
     * right-of-use-inclusive element is the counterpart of the related tag above,
     * not of `PropertyPlantAndEquipmentNet`, so it stays out for the same reason;
     * a filer that moved to it (SAP, after CY2022) reads as a stopped series.
     */
    ifrsTags: ['PropertyPlantAndEquipment'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Property, Plant & Equipment (Net)',
    aliases: ['property_plant_and_equipment_net'],
  },
  goodwill: {
    group: 'balance_sheet',
    tags: ['Goodwill'],
    ifrsTags: ['Goodwill'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Goodwill',
  },
  intangible_assets: {
    group: 'balance_sheet',
    /**
     * `IntangibleAssetsNetExcludingGoodwill` is the combined net intangibles total
     * matching `ifrsTags` (`IntangibleAssetsOtherThanGoodwill`). `FiniteLivedIntangibleAssetsNet`
     * excludes indefinite-lived intangibles and disagreed with the total for 729 of
     * 1,666 CY2024Q4I filers framing both, so both component tags sit in `relatedTags`
     * rather than `tags` (#291, following #270). The two add up to the total exactly for
     * 239 of 295 CY2024Q4I filers framing all three (#319).
     */
    tags: ['IntangibleAssetsNetExcludingGoodwill'],
    relatedTags: [
      {
        tag: 'FiniteLivedIntangibleAssetsNet',
        note: 'Finite-lived intangible assets only — excludes indefinite-lived intangibles.',
      },
      {
        tag: 'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
        note: 'Indefinite-lived intangible assets (excluding goodwill) only — excludes finite-lived intangibles.',
      },
    ],
    relatedTagsAreParts: true,
    ifrsTags: ['IntangibleAssetsOtherThanGoodwill'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Intangible Assets (Net)',
    aliases: ['intangible_assets_net'],
  },

  // Banking (#417). The loan tags differ even for the same bank on the same date.
  deposits: {
    group: 'banking',
    label: 'Deposits',
    description: 'All deposit liabilities under US GAAP. IFRS covers deposits from customers.',
    tags: ['Deposits'],
    ifrsTags: ['DepositsFromCustomers'],
    taxonomy: 'us-gaap',
    unit: 'USD',
  },
  net_interest_income: {
    group: 'banking',
    label: 'Net Interest Income (Expense)',
    aliases: ['net_interest_income_expense'],
    description:
      'Interest income less interest expense, including for nonbanks. The amount is negative when expense exceeds income.',
    tags: ['InterestIncomeExpenseNet'],
    ifrsTags: ['InterestRevenueExpense'],
    taxonomy: 'us-gaap',
    unit: 'USD',
  },
  noninterest_income: {
    group: 'banking',
    label: 'Noninterest Income',
    tags: ['NoninterestIncome'],
    taxonomy: 'us-gaap',
    unit: 'USD',
  },
  noninterest_expense: {
    group: 'banking',
    label: 'Noninterest Expense',
    tags: ['NoninterestExpense'],
    taxonomy: 'us-gaap',
    unit: 'USD',
  },
  loans_net: {
    group: 'banking',
    label: 'Loans (Net)',
    description:
      'US GAAP financing receivables after the credit loss allowance, excluding accrued interest. IFRS covers loans and advances to customers.',
    tags: ['FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLoss'],
    ifrsTags: ['LoansAndAdvancesToCustomers'],
    relatedTags: [
      {
        tag: 'NotesReceivableNet',
        note: 'Net financing receivables excluding those covered by loss sharing agreements. May cover only notes.',
      },
      {
        tag: 'LoansAndLeasesReceivableNetReportedAmount',
        note: 'Net portfolio loans and leases excluding those covered by loss sharing agreements.',
      },
      {
        tag: 'LoansAndLeasesReceivableNetReportedAmountCoveredAndNotCovered',
        note: 'Net portfolio loans and leases including those covered by loss sharing agreements.',
      },
    ],
    taxonomy: 'us-gaap',
    unit: 'USD',
  },
  // Cash flow
  dividends_paid: {
    group: 'cash_flow',
    tags: ['PaymentsOfDividends', 'PaymentsOfDividendsCommonStock'],
    ifrsTags: ['DividendsPaid', 'DividendsPaidClassifiedAsFinancingActivities'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Dividends Paid',
  },
  share_repurchases: {
    group: 'cash_flow',
    tags: [
      'PaymentsForRepurchaseOfCommonStock',
      'PaymentsForRepurchaseOfEquity',
      'StockRepurchasedAndRetiredDuringPeriodValue',
    ],
    /**
     * `PaymentsToAcquireOrRedeemEntitysShares` leads: it is the IAS 7 financing
     * outflow for buying back own shares however they are then treated, the
     * counterpart of `PaymentsForRepurchaseOfCommonStock` at index 0 above.
     * `PurchaseOfTreasuryShares` counts only the shares a filer holds in treasury,
     * so a filer that cancels repurchased shares tags it zero — or at the value of
     * an employee-scheme purchase — while running a buyback of a wholly different
     * size, and leading with it would report that zero as the buyback.
     */
    ifrsTags: ['PaymentsToAcquireOrRedeemEntitysShares', 'PurchaseOfTreasuryShares'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Share Repurchases',
  },
  investing_cash_flow: {
    group: 'cash_flow',
    tags: ['NetCashProvidedByUsedInInvestingActivities'],
    relatedTags: [
      {
        tag: 'NetCashProvidedByUsedInInvestingActivitiesContinuingOperations',
        note: 'Continuing operations only — excludes discontinued operations; some filers report only this variant.',
      },
    ],
    ifrsTags: ['CashFlowsFromUsedInInvestingActivities'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Investing Cash Flow',
  },
  financing_cash_flow: {
    group: 'cash_flow',
    tags: ['NetCashProvidedByUsedInFinancingActivities'],
    relatedTags: [
      {
        tag: 'NetCashProvidedByUsedInFinancingActivitiesContinuingOperations',
        note: 'Continuing operations only — excludes discontinued operations; some filers report only this variant.',
      },
    ],
    ifrsTags: ['CashFlowsFromUsedInFinancingActivities'],
    taxonomy: 'us-gaap',
    unit: 'USD',
    label: 'Financing Cash Flow',
  },
};

/**
 * Every catalog name and alias, each to its mapping. A `Map`, so an input such
 * as `constructor` or `__proto__` reads nothing off `Object.prototype`, and a key
 * two entries claim fails at load rather than resolving to whichever came last.
 */
const CONCEPT_INDEX = new Map<string, ConceptMapping>();
for (const [name, mapping] of Object.entries(CONCEPT_MAP)) {
  for (const key of [name, ...(mapping.aliases ?? [])]) {
    if (CONCEPT_INDEX.has(key)) throw new Error(`Concept key '${key}' is claimed twice.`);
    CONCEPT_INDEX.set(key, mapping);
  }
}

/** The catalog key an input compares as: trimmed, lowercased, `-` and spaces as `_`. */
function catalogKey(input: string): string {
  return input.trim().toLowerCase().replace(/[- ]/g, '_');
}

/**
 * Exact single-word TitleCase shape (`Equity`, `Cash`, `Revenue`, `Assets`, …).
 * Real XBRL elements such as `ifrs-full:Equity` and `us-gaap:Cash` carry this
 * shape, so they resolve as raw tags first rather than case-folding into a
 * friendly concept (#293). Lowercase, ALL-CAPS (`REVENUE`), mixed-case (`capEx`),
 * spaced (`Net Income`), and `lowerCamelCase` (`operatingIncome`) do not match.
 */
const SINGLE_WORD_TITLE_CASE = /^[A-Z][a-z0-9]+$/;

/** A lowercase letter or digit followed by an uppercase letter: one camelCase hump. */
const CAMEL_HUMP = /([a-z0-9])([A-Z])/g;

/**
 * The catalog key of an input split at its camelCase humps (`operatingIncome` →
 * `operating_income`), for an input that opens lowercase. No item element in
 * us-gaap, ifrs-full, dei, or srt opens lowercase, so the split never reads a raw
 * tag as a catalog name, while an uppercase-initial one would (`InterestExpense`
 * as the four-tag `interest_expense`, `SharesOutstanding` as a `dei` tag).
 */
function camelCaseKey(input: string): string | undefined {
  const trimmed = input.trim();
  return /^[a-z]/.test(trimmed) ? catalogKey(trimmed.replace(CAMEL_HUMP, '$1_$2')) : undefined;
}

/**
 * An input's entry in a table keyed like the catalog: by its catalog key, and
 * only on a miss by its camelCase key, so every spelling that resolved before
 * still does (`capEx` is `capex`, never `cap_ex`).
 */
function lookup<T>(table: ReadonlyMap<string, T>, input: string): T | undefined {
  const value = table.get(catalogKey(input));
  if (value !== undefined) return value;
  const split = camelCaseKey(input);
  return split === undefined ? undefined : table.get(split);
}

/**
 * Resolve a concept input to its mapping. Accepts a friendly name or alias in
 * any case or separator form (`Net Income`, `NET_INCOME`, `REVENUE`,
 * `capital_expenditures`) or split from camelCase (`operatingIncome`), with
 * surrounding whitespace ignored. Exact single-word TitleCase inputs (`Equity`,
 * `Cash`, `Revenue`) return undefined so they read as raw XBRL tags first (#293).
 * Returns undefined if the input names no catalog concept.
 */
export function resolveConcept(input: string): ConceptMapping | undefined {
  if (SINGLE_WORD_TITLE_CASE.test(input.trim())) return undefined;
  return lookup(CONCEPT_INDEX, input);
}

/**
 * The shape of every item element in the us-gaap, ifrs-full, dei, and srt
 * taxonomies — the only elements that carry facts. SEC matches tags
 * case-sensitively (`netincomeloss` 404s where `NetIncomeLoss` answers), so an
 * input of any other shape can name nothing SEC holds, and it never reaches a
 * request URL, where tags are interpolated as path segments (#128).
 */
const XBRL_TAG_SHAPE = /^[A-Z][A-Za-z0-9]*$/;

/**
 * Standard combinations of catalog concepts, keyed like the catalog. Each is
 * answered with its formula rather than near-name suggestions, which for these
 * names are noise (`free_cash_flow` scores highest against the other two
 * cash-flow totals) or empty (`ebitda`). `total_debt` is deliberately absent:
 * `debt` excludes current maturities and the catalog has no current-portion or
 * short-term borrowings concept, so any formula would understate it. A catalog
 * name is resolved before this table is read, so a future catalog entry of the
 * same name wins.
 */
const DERIVATIONS: ReadonlyMap<string, string> = new Map([
  ['free_cash_flow', 'operating_cash_flow − capex'],
  ['ebitda', 'operating_income + depreciation_amortization'],
  ['working_capital', 'current_assets − current_liabilities'],
]);

/** Minimum Dice score for a catalog name to be suggested — the company-name threshold. */
const SUGGESTION_THRESHOLD = 0.3;
/** Maximum number of catalog names suggested for one unknown input. */
const SUGGESTION_LIMIT = 3;

/**
 * Up to three catalog names nearest an input's key: first the concepts holding all its
 * words ({@link wordMatches}), since `net_sales` is `revenue` by its `SalesRevenueNet` tag
 * where letters alone name only `net_income`, then the closest by letters. Those are scored
 * on the friendly name and on the label (words, not underscores) and kept at the higher of
 * the two, ties broken by name. The label is what reaches `capex` from `capital_spending`,
 * which scores 0.24 against the name alone. Aliases are not scored, so they move no suggestion.
 */
function nearestConcepts(key: string): string[] {
  const scoreName = trigramScorer(key);
  const scoreLabel = trigramScorer(key.replace(/_/g, ' '));
  const byLetters = Object.entries(CONCEPT_MAP)
    .map(([name, mapping]) => ({
      name,
      score: Math.max(scoreName(name), scoreLabel(mapping.label.toLowerCase())),
    }))
    .filter((candidate) => candidate.score >= SUGGESTION_THRESHOLD)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((candidate) => candidate.name);
  const byWords = wordMatches(key, listConcepts()).map((entry) => entry.name);
  // Punctuation alone should not put net_interest_income ahead of "Net Income!".
  const exact = normalizeForSearch(key).replaceAll(' ', '_');
  if (byWords.includes(exact)) byWords.unshift(exact);
  return [...new Set([...byWords, ...byLetters])].slice(0, SUGGESTION_LIMIT);
}

/** Closing sentence of every unknown-concept hint. */
const UNKNOWN_CONCEPT_TAIL =
  'List every supported name with secedgar_search_concepts; a raw XBRL tag is an element name in UpperCamelCase, such as NetIncomeLoss.';

/** A concept input that is neither a catalog name nor shaped like an XBRL element name. */
export interface UnknownConcept {
  /** The input as supplied, trimmed. */
  concept: string;
  /** How to build it from catalog concepts, when it is a standard combination of them. */
  derivation?: string | undefined;
  /** Up to three nearest catalog names. Empty when a derivation applies or nothing is close. */
  suggestions: string[];
}

/** The concept-specific part of a hint, lowercase-first so it can follow a concept name. */
function unknownConceptDetail({ derivation, suggestions }: UnknownConcept): string {
  const parts = [
    ...(derivation ? [`derive it as ${derivation} from those concepts`] : []),
    ...(suggestions.length === 1 ? [`the closest supported name is ${suggestions[0]}`] : []),
    ...(suggestions.length > 1 ? [`closest supported names are ${suggestions.join(', ')}`] : []),
  ];
  return parts.join('; ') || 'no supported name is close';
}

/**
 * Recovery text for one unknown concept: its derivation or its suggestions,
 * then the pointer to secedgar_search_concepts. Every surface that reports an
 * unknown concept words it with this.
 */
export function unknownConceptHint(unknown: UnknownConcept): string {
  return [unknownConceptLead(unknown), UNKNOWN_CONCEPT_TAIL].filter(Boolean).join(' ');
}

/** One unknown concept's derivation or suggestions as a sentence, `undefined` when it has neither. */
export function unknownConceptLead(unknown: UnknownConcept): string | undefined {
  if (!unknown.derivation && unknown.suggestions.length === 0) return;
  const detail = unknownConceptDetail(unknown);
  return `${detail[0]?.toUpperCase()}${detail.slice(1)}.`;
}

/**
 * Classify a concept input before any company resolution or SEC request.
 * Returns undefined for anything {@link resolveConcept} resolves and for
 * anything shaped like an XBRL element name — a well-formed tag the filer does
 * not report stays the tool's own no-data answer (#45). Everything else is
 * unknown, with its derivation or nearest catalog names (#128).
 */
export function findUnknownConcept(input: string): UnknownConcept | undefined {
  if (resolveConcept(input)) return;
  const concept = input.trim();
  /**
   * Read before the tag-shape test so `EBITDA` gets its formula: no us-gaap,
   * ifrs-full, dei, or srt element is named like any derivation key, so a
   * tag-shaped spelling of one could only ever 404.
   */
  const derivation = lookup(DERIVATIONS, input);
  if (!derivation && XBRL_TAG_SHAPE.test(concept)) return;

  const suggestions = derivation ? [] : nearestConcepts(camelCaseKey(input) ?? catalogKey(input));
  return { concept, ...(derivation ? { derivation } : {}), suggestions };
}

/**
 * Message and recovery hint for failing on one or more unknown concepts, so
 * every tool words the failure the same way. One concept carries its own hint;
 * several name each concept's detail in turn, then the shared closing sentence.
 */
export function describeUnknownConcepts(unknowns: readonly UnknownConcept[]): {
  hint: string;
  message: string;
} {
  const [only] = unknowns;
  if (only && unknowns.length === 1) {
    return {
      message: `${only.concept ? `'${only.concept}'` : 'An empty concept'} is neither a supported concept name nor an XBRL tag.`,
      hint: unknownConceptHint(only),
    };
  }
  return {
    message: `None of the requested concepts is a supported concept name or an XBRL tag: ${unknowns
      .map((u) => `'${u.concept}'`)
      .join(', ')}.`,
    hint: `${unknowns.map((u) => `${u.concept} — ${unknownConceptDetail(u)}`).join('; ')}. ${UNKNOWN_CONCEPT_TAIL}`,
  };
}

/** What a caller-supplied concept resolves to before any lookup runs. */
export interface ConceptTarget {
  /** Human-readable label — the mapping's label, or the raw tag itself. */
  label: string;
  /** How a filer reporting several of these tags resolves to one of them. */
  tagSelection: TagSelection;
  /** Tags to try in priority order. Index 0 is the preferred total. */
  tags: string[];
  /** Taxonomy to look the tags up under. */
  taxonomy: ConceptTaxonomy;
  /** Expected unit of measure. Absent for raw XBRL tags. */
  unit?: string;
}

/**
 * Resolve a concept input plus a requested taxonomy into the taxonomy and tag
 * list to query. A `dei`-mapped concept (`shares_outstanding`) keeps `dei`
 * under both `us-gaap` and `ifrs-full` — cover-page facts are filed under `dei`
 * by US GAAP and IFRS filers alike (#301) — while an explicit `dei` request on
 * a `us-gaap` concept still queries `dei`. Under `ifrs-full`, a `us-gaap`
 * mapping uses its confirmed IFRS variants when it has them and falls back to
 * its standard tags otherwise. Any other input passes through, trimmed, as a
 * raw XBRL tag under the requested taxonomy — callers reject what
 * `findUnknownConcept` flags before this runs.
 */
export function resolveConceptTarget(
  input: string,
  requestedTaxonomy: ConceptTaxonomy,
): ConceptTarget {
  const mapping = resolveConcept(input);
  if (!mapping) {
    const tag = input.trim();
    return { label: tag, tagSelection: 'priority', tags: [tag], taxonomy: requestedTaxonomy };
  }

  const taxonomy =
    requestedTaxonomy === 'us-gaap' ||
    (requestedTaxonomy === 'ifrs-full' && mapping.taxonomy === 'dei')
      ? mapping.taxonomy
      : requestedTaxonomy;
  /** Defined only when IFRS was asked for and the mapping has confirmed variants — they carry their own selection. */
  const ifrsTags =
    taxonomy === 'ifrs-full' && mapping.ifrsTags?.length ? mapping.ifrsTags : undefined;
  return {
    label: mapping.label,
    tagSelection: (ifrsTags ? mapping.ifrsTagSelection : undefined) ?? 'priority',
    tags: ifrsTags ?? mapping.tags,
    taxonomy,
    unit: mapping.unit,
  };
}

/** Friendly fallback target when a single-word TitleCase raw tag carries no facts (#293). */
export interface TitleCaseFallback {
  /** Canonical friendly concept name in `CONCEPT_MAP` (e.g. `'revenue'`, `'cash'`). */
  friendlyName: string;
  /** Resolved target for the friendly concept under the requested taxonomy. */
  target: ConceptTarget;
}

/**
 * Friendly-concept fallback for an exact single-word TitleCase input (`Equity`,
 * `Cash`, `Revenue`, …) that was tried as a raw XBRL tag first (#293). Returns
 * `undefined` when the input is not single-word TitleCase, has no matching
 * catalog concept, or its friendly target under `requestedTaxonomy` maps to the
 * exact same single `[tag]` under the same taxonomy (`Assets`, `Liabilities`,
 * `Goodwill`), preventing a redundant second lookup/404.
 */
export function resolveTitleCaseFallback(
  input: string,
  requestedTaxonomy: ConceptTaxonomy,
): TitleCaseFallback | undefined {
  const trimmed = input.trim();
  if (!SINGLE_WORD_TITLE_CASE.test(trimmed)) return undefined;
  const friendlyName = trimmed.toLowerCase();
  if (!CONCEPT_INDEX.has(friendlyName)) return undefined;
  const target = resolveConceptTarget(friendlyName, requestedTaxonomy);
  if (
    target.taxonomy === requestedTaxonomy &&
    target.tags.length === 1 &&
    target.tags[0] === trimmed
  ) {
    return undefined;
  }
  return { friendlyName, target };
}

/**
 * Every tag a catalog name covers, the preferred one first, those of both taxonomies alike: for
 * a reader of one filing, which holds only its filer's own. `undefined` for any other input, a
 * single TitleCase word included ({@link resolveConcept}).
 */
export function conceptTags(
  input: string,
): Array<{ tag: string; taxonomy: ConceptTaxonomy }> | undefined {
  const mapping = resolveConcept(input);
  return (
    mapping && [
      ...mapping.tags.map((tag) => ({ tag, taxonomy: mapping.taxonomy })),
      ...(mapping.ifrsTags ?? []).map((tag) => ({ tag, taxonomy: 'ifrs-full' as const })),
    ]
  );
}

/** The catalog as written, name to mapping. */
export function getAllConcepts(): Record<string, ConceptMapping> {
  return CONCEPT_MAP;
}

/** Entry returned by search/list operations — friendly name paired with its mapping. */
export interface ConceptEntry extends ConceptMapping {
  name: string;
}

/**
 * Return every concept entry as a flat, stable-ordered array (by group, then alphabetical by name).
 */
export function listConcepts(): ConceptEntry[] {
  return Object.entries(CONCEPT_MAP)
    .map(([name, mapping]) => ({ name, ...mapping }))
    .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
}

/** Normalize a string for fuzzy matching: lowercase, collapse non-alphanumerics to spaces. */
function normalizeForSearch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Every spelling a concept is searched by: its name, aliases, label, and tags. */
function searchedSpellings(entry: ConceptEntry): string[] {
  return [
    entry.name,
    ...(entry.aliases ?? []),
    entry.label,
    ...entry.tags,
    ...(entry.ifrsTags ?? []),
    ...(entry.relatedTags ?? []).map((related) => related.tag),
  ];
}

/**
 * The most words a spelling may have for its words to count in {@link wordMatches}. A
 * longer element name mentions other lines (the pre-tax income tag names noncontrolling
 * interest), so `interest income` would find it.
 */
const MAX_SPELLING_WORDS = 9;

/**
 * The entries with one spelling that holds every word of the query, in any order
 * (`diluted eps`, `net sales`). A query word matches the start of a spelling's word
 * (`stock comp`), or the whole word when it is one or two letters. An `&` inside a word
 * is dropped, so `R&D`, `SG&A`, and `PP&E` read as the `rd`, `sga`, and `ppe` of the names.
 */
function wordMatches(query: string, entries: readonly ConceptEntry[]): ConceptEntry[] {
  const words = normalizeForSearch(query.replace(/(?<=\w)&(?=\w)/g, ''))
    .split(' ')
    .filter(Boolean);
  if (words.length === 0) return [];
  return entries.filter((entry) =>
    searchedSpellings(entry).some((spelling) => {
      const tokens = tokenizeTagText(spelling);
      if (tokens.length > MAX_SPELLING_WORDS) return false;
      return words.every((word) =>
        tokens.some((token) => (word.length < 3 ? token === word : token.startsWith(word))),
      );
    }),
  );
}

/**
 * Search concepts by substring against friendly name, aliases, label, and XBRL
 * tags, or, when none holds the query whole, by its words ({@link wordMatches}).
 * An alias is searched on its own: a label spelling `&` holds no `and`.
 * Passing a raw XBRL tag will reverse-lookup the friendly mapping(s).
 * Empty/whitespace query returns all entries.
 *
 * When `taxonomy` is `'ifrs-full'`, only concepts that have `ifrsTags` are
 * returned (they are the only ones with confirmed IFRS-friendly-name support).
 */
export function searchConcepts(query: string, taxonomy?: string): ConceptEntry[] {
  const needle = normalizeForSearch(query);
  let entries = listConcepts();

  // For ifrs-full, narrow to concepts that have confirmed IFRS tag mappings.
  if (taxonomy === 'ifrs-full') {
    entries = entries.filter((e) => e.ifrsTags && e.ifrsTags.length > 0);
  }

  if (!needle) return entries;

  const whole = entries.filter((entry) =>
    searchedSpellings(entry).some((spelling) => normalizeForSearch(spelling).includes(needle)),
  );
  return whole.length > 0 ? whole : wordMatches(query, entries);
}
