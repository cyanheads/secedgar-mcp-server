/**
 * @fileoverview Tests for search-concepts tool — XBRL concept discovery.
 * @module tests/mcp-server/tools/definitions/search-concepts.tool
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanvasRegistry, DataCanvas, DuckdbProvider } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSearchConceptsTool,
  searchConceptsTool,
} from '@/mcp-server/tools/definitions/search-concepts.tool.js';
import type { CompanyConceptUnit, CompanyFactsResponse } from '@/services/edgar/types.js';
import { allText, bag, blockAt, blockText, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

vi.mock('@/services/edgar/edgar-api-service.js', () => ({
  getEdgarApiService: vi.fn(),
}));

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';

// Partial mock: only the accessor is stubbed, so the staged-dataframe pointer and the
// `dataset` field are asserted against the shipped wording and shape.
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { CanvasBridge, getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';

const mockApi = {
  resolveCik: vi.fn(),
  tryGetCompanyFacts: vi.fn(),
};

const mockCtx = () => createMockContext({ errors: searchConceptsTool.errors });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
});

describe('searchConceptsTool', () => {
  it('lists the five banking lines with taxonomies and scope (#417)', async () => {
    const r = await runToolContract(searchConceptsTool, { group: 'banking' });
    const out = searchConceptsTool.output.parse(r.structuredContent);
    expect(out.concepts.map((x) => x.name)).toEqual([
      'deposits',
      'loans_net',
      'net_interest_income',
      'noninterest_expense',
      'noninterest_income',
    ]);
    const text = allText(r);
    expect(text).toContain('InterestRevenueExpense');
    expect(text).toContain('DepositsFromCustomers');
    expect(text).toContain('LoansAndAdvancesToCustomers');
    expect(text).toContain('negative');
    expect(searchConceptsTool.input.safeParse({ company: 'BAC', group: 'banking' }).success).toBe(
      false,
    );
  });
  it('returns concepts for a keyword match', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'revenue' });
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.total).toBeGreaterThan(0);
    expect(result.concepts.length).toBe(result.total);
  });

  it('returns full catalog when search is empty', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({});
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.total).toBeGreaterThan(0);
  });

  it('filters by group', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ group: 'income_statement' });
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.total).toBeGreaterThan(0);
    expect(result.concepts.every((c) => c.group === 'income_statement')).toBe(true);
  });

  it('populates enrichment notice when no concepts match', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'zzz_no_match_concept' });
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.total).toBe(0);
    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('zzz_no_match_concept');
  });

  it('escapes the search text inside the authored no-match notice', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'zzz *no* [match](x)' });
    await searchConceptsTool.handler(input, ctx);

    const notice = getEnrichment(ctx).notice;
    expect(typeof notice).toBe('string');
    expect(readCommonMark(String(notice))).toBe(
      'No concepts matched "zzz *no* [match](x)". Omit every input to list the full catalog, or pass company to search all the XBRL tags one filer reports.',
    );
  });

  it.each([
    [
      'a derived figure with its formula',
      { search: 'free cash flow' },
      'No concepts matched "free cash flow". Derive it as operating_cash_flow − capex from those concepts.',
    ],
    [
      'a near miss with the closest name',
      { search: 'capital spending' },
      'No concepts matched "capital spending". The closest supported name is capex.',
    ],
    [
      'a match the filters hide with its name',
      { search: 'revenue', group: 'cash_flow', taxonomy: 'us-gaap' },
      'No concepts matched "revenue" with filters (group=cash_flow, taxonomy=us-gaap). Without them it matches net_interest_income, cogs, revenue.',
    ],
    [
      'filters no concept fits, without a search',
      { group: 'entity_info', taxonomy: 'ifrs-full' },
      'No concepts matched with filters (group=entity_info, taxonomy=ifrs-full). Omit every input',
    ],
  ] as const)('answers %s, on both surfaces', async (_label, input, expected) => {
    const result = await runToolContract(searchConceptsTool, input);

    expect(bag(result.structuredContent).total).toBe(0);
    expect(String(bag(result.structuredContent).notice)).toContain(expected);
    expect(readCommonMark(allText(result))).toContain(expected);
  });

  it('does not populate enrichment notice when concepts are found', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'revenue' });
    await searchConceptsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeUndefined();
  });

  it('formats non-empty results with group headers', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'revenue' });
    const result = await searchConceptsTool.handler(input, ctx);
    const blocks = searchConceptsTool.format!(result);

    expect(blocks).toHaveLength(1);
    expect(blockAt(blocks).type).toBe('text');
    expect(blockText(blocks)).toContain('revenue');
  });

  it('formats empty results without guidance text (enrichment handles it)', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'zzznomatch' });
    const result = await searchConceptsTool.handler(input, ctx);
    const blocks = searchConceptsTool.format!(result);

    expect(blockText(blocks)).toContain('0 concepts');
  });

  it('surfaces related_tags for concepts with an alternate-definition tag (cash) (#36)', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'cash' });
    const result = await searchConceptsTool.handler(input, ctx);

    const cash = result.concepts.find((c) => c.name === 'cash');
    expect(cash?.related_tags?.map((r) => r.tag)).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
  });

  it('lists the bank alternate for revenue and omits related_tags for assets (#36, #410)', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'revenue' });
    const result = await searchConceptsTool.handler(input, ctx);

    const revenue = result.concepts.find((c) => c.name === 'revenue');
    expect(revenue?.related_tags?.map((r) => r.tag)).toEqual(['RevenuesNetOfInterestExpense']);
    const assets = await runToolContract(searchConceptsTool, { search: 'assets' });
    expect(
      searchConceptsTool.output
        .parse(assets.structuredContent)
        .concepts.find((c) => c.name === 'assets')?.related_tags,
    ).toBeUndefined();
  });

  it('lists no related tag under ifrs-full, where none applies (#258)', async () => {
    const search = async (taxonomy: 'us-gaap' | 'ifrs-full') => {
      const input = searchConceptsTool.input.parse({ search: 'net_income', taxonomy });
      return searchConceptsTool.handler(input, mockCtx());
    };

    const usGaap = await search('us-gaap');
    expect(usGaap.concepts.find((c) => c.name === 'net_income')?.related_tags).toEqual([
      {
        tag: 'ProfitLoss',
        note: 'Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total.',
      },
    ]);

    const ifrs = await search('ifrs-full');
    expect(ifrs.concepts.map((c) => c.name)).toContain('net_income');
    expect(ifrs.concepts.filter((c) => c.related_tags !== undefined)).toEqual([]);
    expect(blockText(searchConceptsTool.format!(ifrs))).not.toContain('ProfitLoss` (');
  });

  it('renders the related (alternate definition) line in format text (#36)', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'cash' });
    const result = await searchConceptsTool.handler(input, ctx);
    const blocks = searchConceptsTool.format!(result);

    expect(blockText(blocks)).toContain('related (alternate definition)');
    expect(blockText(blocks)).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
  });
  it('surfaces the IFRS element set, which differs from tags (#99)', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'inventory' });
    const result = await searchConceptsTool.handler(input, ctx);

    const inventory = result.concepts.find((c) => c.name === 'inventory');
    expect(inventory?.tags).toContain('InventoryNet');
    // Without this, an ifrs-full caller reads the us-gaap tags as the whole story.
    expect(inventory?.ifrs_tags).toEqual(['Inventories']);
  });

  it('omits ifrs_tags for a concept with no IFRS equivalent (#99)', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'notes_payable' });
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.concepts.find((c) => c.name === 'notes_payable')?.ifrs_tags).toBeUndefined();
  });

  it('lists the per-share group with EPS, the diluted share count, and dividends per share (#130, #278)', async () => {
    const result = await runToolContract(searchConceptsTool, { group: 'per_share' });
    expect(result.isError).toBeFalsy();
    const output = searchConceptsTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.name)).toEqual([
      'dividends_per_share',
      'eps_basic',
      'eps_diluted',
      'shares_diluted',
    ]);
    const text = blockText(result.content);
    expect(text).toContain('shares_diluted');
    expect(text).toContain('WeightedAverageNumberOfDilutedSharesOutstanding');
  });

  it('finds ppe_net and pretax_income by name and surfaces the PP&E related tag (#130)', async () => {
    const ctx = mockCtx();
    const ppe = await searchConceptsTool.handler(
      searchConceptsTool.input.parse({ search: 'ppe_net' }),
      ctx,
    );
    expect(ppe.concepts.find((c) => c.name === 'ppe_net')?.related_tags?.[0]?.tag).toBe(
      'PropertyPlantAndEquipmentAndFinanceLeaseRightOfUseAssetAfterAccumulatedDepreciationAndAmortization',
    );
    const pretax = await searchConceptsTool.handler(
      searchConceptsTool.input.parse({ search: 'pretax' }),
      ctx,
    );
    expect(pretax.concepts.map((c) => c.name)).toContain('pretax_income');
  });

  it('finds dividends_per_share beside dividends_paid searching dividend, on both surfaces (#278)', async () => {
    const result = await runToolContract(searchConceptsTool, { search: 'dividend' });
    const output = searchConceptsTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.name)).toEqual(['dividends_paid', 'dividends_per_share']);
    expect(output.concepts.find((c) => c.name === 'dividends_per_share')).toEqual({
      name: 'dividends_per_share',
      label: 'Dividends Per Share',
      tags: ['CommonStockDividendsPerShareDeclared', 'CommonStockDividendsPerShareCashPaid'],
      ifrs_tags: [
        'DividendsRecognisedAsDistributionsToOwnersPerShare',
        'DividendsPaidOrdinarySharesPerShare',
      ],
      taxonomy: 'us-gaap',
      unit: 'USD/shares',
      group: 'per_share',
    });
    const text = blockText(result.content);
    expect(text).toContain(
      '- `dividends_per_share` — Dividends Per Share (us-gaap, USD/shares) → `CommonStockDividendsPerShareDeclared`, `CommonStockDividendsPerShareCashPaid`',
    );
    expect(text).toContain(
      'ifrs-full: `DividendsRecognisedAsDistributionsToOwnersPerShare`, `DividendsPaidOrdinarySharesPerShare`',
    );
  });

  it('reverse-maps LongTermDebt to debt only, never notes_payable (#270, #292)', async () => {
    const note =
      'Long-term debt including current maturities; the primary line for filers with an unclassified balance sheet (banks) and others that tag only the total.';
    const result = await runToolContract(searchConceptsTool, { search: 'LongTermDebt' });
    const output = searchConceptsTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.name)).toEqual(['debt']);
    const debt = output.concepts.find((c) => c.name === 'debt');
    expect(debt?.label).toBe('Long-Term Debt (Excluding Current Maturities)');
    expect(debt?.tags).toEqual(['LongTermDebtNoncurrent']);
    expect(debt?.related_tags).toEqual([{ tag: 'LongTermDebt', note }]);
    expect(blockText(result.content)).toContain(
      `related (alternate definition): \`LongTermDebt\` (${note})`,
    );
  });

  it('renders the ifrs-full line in format text (#99)', async () => {
    const ctx = mockCtx();
    const input = searchConceptsTool.input.parse({ search: 'inventory' });
    const result = await searchConceptsTool.handler(input, ctx);
    const blocks = searchConceptsTool.format!(result);

    expect(blockText(blocks)).toContain('ifrs-full: `Inventories`');
  });

  it('reverse-maps finite and indefinite intangible tags to intangible_assets (#291)', async () => {
    for (const tag of [
      'FiniteLivedIntangibleAssetsNet',
      'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
    ]) {
      const result = await runToolContract(searchConceptsTool, { search: tag });
      const output = searchConceptsTool.output.parse(result.structuredContent);
      expect(output.concepts.map((c) => c.name)).toEqual(['intangible_assets']);
      const entry = output.concepts[0];
      expect(entry?.tags).toEqual(['IntangibleAssetsNetExcludingGoodwill']);
      expect(entry?.related_tags?.map((r) => r.tag)).toEqual([
        'FiniteLivedIntangibleAssetsNet',
        'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
      ]);
      expect(blockText(result.content)).toContain(`\`${tag}\``);
    }
  });

  it('reverse-maps NotesPayable, LongTermNotesPayable, and NotesPayableCurrent to notes_payable (#313)', async () => {
    for (const tag of ['NotesPayable', 'LongTermNotesPayable', 'NotesPayableCurrent']) {
      const result = await runToolContract(searchConceptsTool, { search: tag });
      const output = searchConceptsTool.output.parse(result.structuredContent);
      expect(output.concepts.map((c) => c.name)).toEqual(['notes_payable']);
      const entry = output.concepts[0];
      expect(entry?.tags).toEqual(['NotesPayable']);
      expect(entry?.related_tags?.map((r) => r.tag)).toEqual([
        'LongTermNotesPayable',
        'NotesPayableCurrent',
      ]);
      expect(entry?.ifrs_tags).toBeUndefined();
      const text = blockText(result.content);
      expect(text).toContain('`NotesPayable`');
      expect(text).toContain('`LongTermNotesPayable`');
      expect(text).toContain('`NotesPayableCurrent`');
    }
  });
});

describe('searchConceptsTool — related tags that are the parts of a total (#319)', () => {
  it('lists each part with its tag and note alone, on both surfaces', async () => {
    const result = await runToolContract(searchConceptsTool, { search: 'notes_payable' });

    // The raw structuredContent: parsing it would drop a key the schema does not declare.
    const [entry] = bag(result.structuredContent).concepts as Array<Record<string, unknown>>;
    expect(Object.keys(entry ?? {}).sort()).toEqual([
      'group',
      'label',
      'name',
      'related_tags',
      'tags',
      'taxonomy',
      'unit',
    ]);
    expect(entry?.related_tags).toEqual([
      {
        tag: 'LongTermNotesPayable',
        note: 'Noncurrent notes payable only — excludes current maturities.',
      },
      {
        tag: 'NotesPayableCurrent',
        note: 'Current notes payable only — excludes noncurrent maturities.',
      },
    ]);
    expect(blockText(result.content)).toContain(
      'related (alternate definition): `LongTermNotesPayable` (Noncurrent notes payable only — excludes current maturities.); `NotesPayableCurrent` (Current notes payable only — excludes noncurrent maturities.)',
    );
  });
});

describe('searchConceptsTool — the tools its names feed (#129)', () => {
  const conceptTools = [
    'secedgar_get_financials',
    'secedgar_compare_companies',
    'secedgar_fetch_frames',
  ];

  it('names every tool that takes a friendly name, and not get_snapshot, in its description', () => {
    for (const name of conceptTools) expect(searchConceptsTool.description).toContain(name);
    expect(searchConceptsTool.description).not.toContain('secedgar_get_snapshot');
  });

  it('names the same three tools on the name output field', () => {
    const description = searchConceptsTool.output.shape.concepts.element.shape.name.description;
    for (const name of conceptTools) expect(description).toContain(name);
    expect(description).not.toContain('secedgar_get_snapshot');
  });
});

function sampleFact(end: string, val = 100): CompanyConceptUnit {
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

const SVB_COMPANY_FACTS: CompanyFactsResponse = {
  cik: 719739,
  entityName: 'SVB Financial Group',
  facts: {
    dei: {
      EntityCommonStockSharesOutstanding: {
        label: 'Entity Common Stock, Shares Outstanding',
        units: { shares: [sampleFact('2023-01-31', 59_171_883)] },
      },
    },
    'us-gaap': {
      HeldToMaturitySecurities: {
        label: 'Debt Securities, Held-to-maturity',
        units: { USD: [sampleFact('2021-12-31', 98_195), sampleFact('2022-12-31', 91_321)] },
      },
      DebtSecuritiesHeldToMaturityAllowanceForCreditLoss: {
        label: 'Debt Securities, Held-to-maturity, Allowance for Credit Loss',
        units: { USD: [sampleFact('2022-12-31', 42)] },
      },
      HeldToMaturitySecuritiesInUnrealizedLossPositionsQualitativeDisclosureNumberOfPositions: {
        label:
          'Held-to-maturity, Securities in Unrealized Loss Positions, Qualitative Disclosure, Number of Positions',
        units: {
          pure: [sampleFact('2019-12-31', 12)],
          Investment: [sampleFact('2018-12-31', 5)],
        },
      },
      Deposits: {
        label: 'Deposits',
        units: { USD: [sampleFact('2022-12-31', 173_109)] },
      },
      DepositsMoneyMarketDeposits: {
        label: 'Deposits, Money Market Deposits',
        units: { USD: [sampleFact('2022-12-31', 50_000)] },
      },
      NotesReceivableGross: {
        label: 'Financing Receivable, before Allowance for Credit Loss',
        units: { USD: [sampleFact('2022-12-31', 74_250)] },
      },
      ProvisionForOtherCreditLosses: {
        label: 'Provision for Other Credit Losses',
        units: { USD: [sampleFact('2019-12-31', 9)] },
      },
      UnlabeledExtensionTag: {
        units: { USD: [sampleFact('2022-12-31', 1)] },
      },
      ZeroFactTag: {
        label: 'Zero Fact Tag',
        units: {},
      },
    },
    ffd: {
      FeeTableRow: {
        label: 'Fee Table Row',
        units: { USD: [sampleFact('2022-12-31', 1)] },
      },
    },
    srt: {
      ScheduleTag: {
        label: 'Schedule Tag',
        units: { USD: [sampleFact('2022-12-31', 1)] },
      },
    },
  },
};

describe('searchConceptsTool — company-scoped XBRL tag search (#307)', () => {
  it('sets openWorldHint to true while keeping readOnlyHint and idempotentHint', () => {
    expect(searchConceptsTool.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it('omits company/cik/reported_tags keys and sends zero SEC requests when company is omitted', async () => {
    const result = await runToolContract(searchConceptsTool, { search: 'revenue' });
    expect(result.isError).toBeFalsy();
    expect(getEdgarApiService).not.toHaveBeenCalled();

    const structured = result.structuredContent as Record<string, unknown>;
    expect(Object.keys(structured).sort()).toEqual(['concepts', 'total']);
    expect('company' in structured).toBe(false);
    expect('cik' in structured).toBe(false);
    expect('reported_tags' in structured).toBe(false);
  });

  it('searches a filer’s reported tags with camelCase + label tokenization and renders both surfaces identically', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(SVB_COMPANY_FACTS);

    const result = await runToolContract(searchConceptsTool, {
      company: '0000719739',
      search: 'held to maturity',
      taxonomy: 'us-gaap',
    });

    expect(result.isError).toBeFalsy();
    const output = searchConceptsTool.output.parse(result.structuredContent);
    expect(output.company).toBe('SVB Financial Group');
    expect(output.cik).toBe('0000719739');
    expect(output.concepts).toEqual([]);
    expect(output.total).toBe(3);
    expect(output.reported_tags).toEqual([
      {
        taxonomy: 'us-gaap',
        tag: 'HeldToMaturitySecurities',
        label: 'Debt Securities, Held-to-maturity',
        units: ['USD'],
        newest_period_end: '2022-12-31',
        fact_count: 2,
      },
      {
        taxonomy: 'us-gaap',
        tag: 'DebtSecuritiesHeldToMaturityAllowanceForCreditLoss',
        label: 'Debt Securities, Held-to-maturity, Allowance for Credit Loss',
        units: ['USD'],
        newest_period_end: '2022-12-31',
        fact_count: 1,
      },
      {
        taxonomy: 'us-gaap',
        tag: 'HeldToMaturitySecuritiesInUnrealizedLossPositionsQualitativeDisclosureNumberOfPositions',
        label:
          'Held-to-maturity, Securities in Unrealized Loss Positions, Qualitative Disclosure, Number of Positions',
        units: ['Investment', 'pure'],
        newest_period_end: '2019-12-31',
        fact_count: 2,
      },
    ]);

    const text = blockText(result.content);
    expect(text).toContain('SVB Financial Group (CIK 0000719739)');
    expect(text).toContain('us-gaap:HeldToMaturitySecurities');
    expect(text).toContain('Debt Securities, Held-to-maturity');
    expect(text).toContain('Investment, pure; 2 facts, latest 2019-12-31');
    expect(text).toContain('us-gaap:DebtSecuritiesHeldToMaturityAllowanceForCreditLoss');
  });

  it.each([
    ['a former name', { name: 'tesla motors inc' }, 'Tesla, Inc.', 'Tesla, Inc.'],
    ['a listed company', { name: 'INTEL CORP', ticker: 'INTC' }, 'Intel Corporation', 'INTEL CORP'],
  ])('names the filer behind %s as SEC does (#340)', async (_case, match, entityName, name) => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739', ...match });
    mockApi.tryGetCompanyFacts.mockResolvedValue({ ...SVB_COMPANY_FACTS, entityName });

    const result = await runToolContract(searchConceptsTool, { company: 'as typed' });

    expect(searchConceptsTool.output.parse(result.structuredContent).company).toBe(name);
    expect(blockText(result.content)).toContain(`${name} (CIK 0000719739)`);
  });

  it('omits label on unlabeled tags and excludes non-callable namespaces when taxonomy is omitted', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739', name: 'SVB Financial Group' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(SVB_COMPANY_FACTS);

    const result = await runToolContract(searchConceptsTool, { company: '0000719739' });
    expect(result.isError).toBeFalsy();
    const output = searchConceptsTool.output.parse(result.structuredContent);

    const tags = output.reported_tags?.map((t) => t.tag) ?? [];
    expect(tags).toContain('EntityCommonStockSharesOutstanding');
    expect(tags).toContain('UnlabeledExtensionTag');
    expect(tags).not.toContain('FeeTableRow');
    expect(tags).not.toContain('ScheduleTag');
    expect(tags).not.toContain('ZeroFactTag');

    const unlabeled = output.reported_tags?.find((t) => t.tag === 'UnlabeledExtensionTag');
    expect(unlabeled).toEqual({
      taxonomy: 'us-gaap',
      tag: 'UnlabeledExtensionTag',
      units: ['USD'],
      newest_period_end: '2022-12-31',
      fact_count: 1,
    });
    expect('label' in (unlabeled ?? {})).toBe(false);
    expect(blockText(result.content)).toContain(
      '- us-gaap:UnlabeledExtensionTag (USD; 1 fact, latest 2022-12-31)',
    );
  });

  it('ranks exact tag > whole-token > substring', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739', name: 'SVB Financial Group' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(SVB_COMPANY_FACTS);

    const deposits = await runToolContract(searchConceptsTool, {
      company: '0000719739',
      search: 'deposits',
    });
    const depositsOut = searchConceptsTool.output.parse(deposits.structuredContent);
    expect(depositsOut.reported_tags?.map((t) => t.tag)).toEqual([
      'Deposits',
      'DepositsMoneyMarketDeposits',
    ]);

    const creditLoss = await runToolContract(searchConceptsTool, {
      company: '0000719739',
      search: 'credit loss',
    });
    const creditOut = searchConceptsTool.output.parse(creditLoss.structuredContent);
    expect(creditOut.reported_tags?.map((t) => t.tag)).toEqual([
      'DebtSecuritiesHeldToMaturityAllowanceForCreditLoss',
      'NotesReceivableGross',
      'ProvisionForOtherCreditLosses',
    ]);
  });

  it('rejects company combined with group as invalid_arguments before any SEC request in both clamp modes', async () => {
    for (const def of [
      searchConceptsTool,
      createSearchConceptsTool({ clampOversizedLimits: false }),
    ]) {
      const result = await runToolContract(def, {
        company: 'AAPL',
        group: 'income_statement',
      });
      expect(result.isError).toBe(true);
      const err = wireError(result);
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(blockText(result.content)).toContain('group');
    }
    expect(getEdgarApiService).not.toHaveBeenCalled();
  });

  it('accepts ticker, cik, and ticker_or_cik inputAliases for company', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739', name: 'SVB Financial Group' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(SVB_COMPANY_FACTS);

    for (const alias of ['ticker', 'cik', 'ticker_or_cik'] as const) {
      const result = await runToolContract(searchConceptsTool, {
        [alias]: '0000719739',
        search: 'deposits',
      } as never);
      expect(result.isError).toBeFalsy();
      expect(searchConceptsTool.output.parse(result.structuredContent).cik).toBe('0000719739');
    }

    // Alias combined with group is also rejected before any SEC request.
    vi.clearAllMocks();
    const conflict = await runToolContract(searchConceptsTool, {
      ticker: 'AAPL',
      group: 'balance_sheet',
    } as never);
    expect(conflict.isError).toBe(true);
    expect(wireError(conflict).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(getEdgarApiService).not.toHaveBeenCalled();
  });

  it('accepts query as an inputAlias for search in catalog and company modes (#325)', async () => {
    const bySearch = await runToolContract(searchConceptsTool, { search: 'goodwill' });
    const byQuery = await runToolContract(searchConceptsTool, { query: 'goodwill' } as never);
    expect(byQuery.isError).toBeFalsy();
    expect(byQuery.structuredContent).toEqual(bySearch.structuredContent);
    expect(byQuery.content).toEqual(bySearch.content);

    // Passing both canonical `search` and its alias `query` is rejected with -32602.
    const both = await runToolContract(searchConceptsTool, {
      search: 'goodwill',
      query: 'revenue',
    } as never);
    expect(both.isError).toBe(true);
    const bothErr = wireError(both);
    expect(bothErr.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(bothErr.data.reason).toBe('invalid_arguments');
    expect(blockText(both.content)).toContain('query is an alias of search');

    // Preserved when EDGAR_CLAMP_OVERSIZED_LIMITS is off too.
    const unclamped = createSearchConceptsTool({ clampOversizedLimits: false });
    const byQueryUnclamped = await runToolContract(unclamped, { query: 'goodwill' } as never);
    expect(byQueryUnclamped.isError).toBeFalsy();
    expect(byQueryUnclamped.structuredContent).toEqual(bySearch.structuredContent);

    // Company mode with aliased company + aliased search.
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739', name: 'SVB Financial Group' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(SVB_COMPANY_FACTS);
    const companyBySearch = await runToolContract(searchConceptsTool, {
      company: '0000719739',
      search: 'deposits',
    });
    const companyByAliases = await runToolContract(searchConceptsTool, {
      ticker: '0000719739',
      query: 'deposits',
    } as never);
    expect(companyByAliases.isError).toBeFalsy();
    expect(companyByAliases.structuredContent).toEqual(companyBySearch.structuredContent);
    expect(companyByAliases.content).toEqual(companyBySearch.content);
  });

  it('fails company_not_found (with nonUsListingNote), ambiguous_company, and no_company_facts', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const notFound = await runToolContract(searchConceptsTool, { company: '7203.T' });
    expect(notFound.isError).toBe(true);
    const nfErr = wireError(notFound);
    expect(nfErr.data.reason).toBe('company_not_found');
    expect(blockText(notFound.content)).toContain('7203.T');
    expect(blockText(notFound.content)).toContain('EDGAR indexes SEC registrants');

    mockApi.resolveCik.mockResolvedValue([
      { cik: '0000000001', name: 'ALPHA CORP', ticker: 'ALPH' },
      { cik: '0000000002', name: 'ALPHA HOLDINGS', ticker: 'ALPHH' },
    ]);
    const ambiguous = await runToolContract(searchConceptsTool, { company: 'Alpha' });
    expect(ambiguous.isError).toBe(true);
    const ambErr = wireError(ambiguous);
    expect(ambErr.data.reason).toBe('ambiguous_company');
    expect(ambErr.data.total_matches).toBe(2);
    expect(blockText(ambiguous.content)).toContain('0000000001 ALPHA CORP (ALPH)');

    mockApi.resolveCik.mockResolvedValue({ cik: '0000999999', name: 'NO XBRL CORP' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(null);
    const noFacts = await runToolContract(searchConceptsTool, { company: 'NOXBRL' });
    expect(noFacts.isError).toBe(true);
    expect(wireError(noFacts).data.reason).toBe('no_company_facts');

    mockApi.tryGetCompanyFacts.mockResolvedValue({ cik: 999999, entityName: 'EMPTY', facts: {} });
    const emptyFacts = await runToolContract(searchConceptsTool, { company: 'NOXBRL' });
    expect(emptyFacts.isError).toBe(true);
    expect(wireError(emptyFacts).data.reason).toBe('no_company_facts');
  });

  it('populates resolvedAs enrichment when resolveCik supplies a reading', async () => {
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000719739',
      name: 'SVB Financial Group',
      reading: 'SIVB read as a former ticker of SVB Financial Group (CIK 0000719739)',
    });
    mockApi.tryGetCompanyFacts.mockResolvedValue(SVB_COMPANY_FACTS);

    const result = await runToolContract(searchConceptsTool, {
      company: 'SIVB',
      search: 'deposits',
    });
    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(
      'SIVB read as a former ticker of SVB Financial Group (CIK 0000719739)',
    );
    expect(allText(result)).toContain(
      '**Resolved as:** `SIVB read as a former ticker of SVB Financial Group (CIK 0000719739)`',
    );
  });

  it('defaults limit to 50, caps at 100 via limitClamp, and sets truncation enrichment', async () => {
    const manyTags: Record<string, { label: string; units: Record<string, CompanyConceptUnit[]> }> =
      {};
    for (let i = 1; i <= 120; i++) {
      const name = `MetricTag${String(i).padStart(3, '0')}`;
      manyTags[name] = { label: `Metric Tag ${i}`, units: { USD: [sampleFact('2025-12-31', i)] } };
    }
    mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.' });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      cik: 320193,
      entityName: 'Apple Inc.',
      facts: { 'us-gaap': manyTags },
    });

    // Default limit = 50
    const defResult = await runToolContract(searchConceptsTool, { company: 'AAPL' });
    const defStructured = bag(defResult.structuredContent);
    expect(defStructured.total).toBe(120);
    expect((defStructured.reported_tags as unknown[]).length).toBe(50);
    expect(defStructured.truncated).toBe(true);
    expect(defStructured.shown).toBe(50);
    expect(defStructured.cap).toBe(50);
    expect(typeof defStructured.notice).toBe('string');
    expect(blockText(defResult.content)).toContain('(showing 50)');
    expect(allText(defResult)).toContain('Showing 50 of 120 matching reported tags.');

    // Explicit limit = 5
    const fiveResult = await runToolContract(searchConceptsTool, { company: 'AAPL', limit: 5 });
    const fiveStructured = bag(fiveResult.structuredContent);
    expect(fiveStructured.total).toBe(120);
    expect((fiveStructured.reported_tags as unknown[]).length).toBe(5);
    expect(fiveStructured.truncated).toBe(true);
    expect(fiveStructured.shown).toBe(5);
    expect(fiveStructured.cap).toBe(5);

    // Oversized limit = 250 clamped to 100
    const clampedResult = await runToolContract(searchConceptsTool, {
      company: 'AAPL',
      limit: 250,
    });
    const clampedStructured = bag(clampedResult.structuredContent);
    expect(clampedStructured.total).toBe(120);
    expect((clampedStructured.reported_tags as unknown[]).length).toBe(100);
    expect(clampedStructured.truncated).toBe(true);
    expect(clampedStructured.shown).toBe(100);
    expect(clampedStructured.cap).toBe(100);

    // Above bound (1001) rejected
    const overBound = await runToolContract(searchConceptsTool, { company: 'AAPL', limit: 1001 });
    expect(overBound.isError).toBe(true);
    expect(wireError(overBound).code).toBe(JsonRpcErrorCode.InvalidParams);

    // Clamp off rejects 101
    const off = createSearchConceptsTool({ clampOversizedLimits: false });
    const overCapOff = await runToolContract(off, { company: 'AAPL', limit: 101 });
    expect(overCapOff.isError).toBe(true);
    expect(wireError(overCapOff).code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it('escapes Markdown in company name, SEC label, units, and zero-match notice', async () => {
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000123456',
      name: 'ACME *Holdings* [Inc]',
    });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      cik: 123456,
      entityName: 'ACME *Holdings* [Inc]',
      facts: {
        'us-gaap': {
          SpecialMetric: {
            label: 'Special *Metric* [see](x)',
            units: { 'USD_per_[unit]': [sampleFact('2025-12-31', 42)] },
          },
        },
      },
    });

    const hit = await runToolContract(searchConceptsTool, {
      company: 'ACME',
      search: 'special',
    });
    const rendered = readCommonMark(blockText(hit.content));
    expect(rendered).toContain('ACME *Holdings* [Inc] (CIK 0000123456)');
    expect(rendered).toContain('Special *Metric* [see](x)');
    expect(rendered).toContain('USD_per_[unit]');

    const miss = await runToolContract(searchConceptsTool, {
      company: 'ACME',
      search: 'zzz *no* [match](x)',
    });
    const missOut = searchConceptsTool.output.parse(miss.structuredContent);
    expect(missOut.total).toBe(0);
    expect(missOut.reported_tags).toEqual([]);
    const missNotice = String(bag(miss.structuredContent).notice);
    expect(readCommonMark(missNotice)).toContain('zzz *no* [match](x)');
    expect(readCommonMark(missNotice)).toContain('ACME *Holdings* [Inc]');

    const emptyTax = await runToolContract(searchConceptsTool, {
      company: 'ACME',
      taxonomy: 'ifrs-full',
    });
    const emptyTaxOut = searchConceptsTool.output.parse(emptyTax.structuredContent);
    expect(emptyTaxOut.total).toBe(0);
    const emptyTaxNotice = String(bag(emptyTax.structuredContent).notice);
    expect(emptyTaxNotice).toContain('No reported XBRL tags found');
    expect(emptyTaxNotice).toContain('under ifrs-full');
    expect(emptyTaxNotice).not.toContain('(all)');
    expect(emptyTaxNotice).not.toContain('broader keywords');
    expect(emptyTaxNotice).toContain('Omit taxonomy');

    for (const blank of ['', '   ']) {
      const blankSearch = await runToolContract(searchConceptsTool, {
        company: 'ACME',
        taxonomy: 'ifrs-full',
        search: blank,
      });
      const blankNotice = String(bag(blankSearch.structuredContent).notice);
      expect(blankNotice).toContain('No reported XBRL tags found');
      expect(blankNotice).not.toContain('matched ""');
      expect(blankNotice).not.toContain('broader keywords');
      expect(blankNotice).toContain('Omit taxonomy');
    }
  });
});

describe('searchConceptsTool — the whole tag list behind a cut page (#321)', () => {
  /** A filer reporting `count` tags, `MetricTag001` onward. */
  function filerWithTags(count: number): CompanyFactsResponse {
    return {
      cik: 719739,
      entityName: 'SVB Financial Group',
      facts: {
        'us-gaap': Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `MetricTag${String(i + 1).padStart(3, '0')}`,
            { label: `Metric Tag ${i + 1}`, units: { USD: [sampleFact('2022-12-31', i)] } },
          ]),
        ),
      },
    };
  }

  function reports(facts: CompanyFactsResponse) {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739', name: 'SVB FINANCIAL GROUP' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(facts);
  }

  function stubBridge() {
    const bridge = {
      registerDataframe: vi.fn(
        async (_ctx: unknown, opts: { rows: Array<Record<string, unknown>> }) => ({
          tableName: 'df_TEST0_TEST1',
          rowCount: opts.rows.length,
          expiresAt: '2026-12-31T00:00:00.000Z',
          columnSchema: [],
        }),
      ),
    };
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    return bridge;
  }

  const noticeOf = (result: { structuredContent?: unknown }) =>
    bag(result.structuredContent).notice;

  const STAGED = (rows: number) =>
    `Full set staged as df_TEST0_TEST1 (${rows} rows) — use secedgar_dataframe_describe to inspect its columns, then secedgar_dataframe_query to analyze it with SQL.`;

  it.each([
    ['limit 100 against exactly 100 matches', 100, { limit: 100 }],
    ['the default limit against exactly 50 matches', 50, {}],
    ['a limit past the cap that 100 matches fit', 100, { limit: 200 }],
    ['no match at all', 0, { search: 'nothing here' }],
  ])('stages nothing when the list is whole: %s', async (_name, count, args) => {
    const bridge = stubBridge();
    reports(filerWithTags(Math.max(count, 1)));

    const result = await runToolContract(searchConceptsTool, { company: '719739', ...args });

    expect(result.isError).toBeFalsy();
    expect(bridge.registerDataframe).not.toHaveBeenCalled();
    const structured = bag(result.structuredContent);
    expect(Object.keys(structured).sort()).toEqual([
      'cik',
      'company',
      'concepts',
      ...(count === 0 ? ['notice'] : []),
      'reported_tags',
      'total',
    ]);
    expect(structured.total).toBe(count);
    expect(allText(result)).not.toContain('Dataset:');
  });

  it('never cuts or stages the offline catalog, whatever the limit', async () => {
    const bridge = stubBridge();
    const result = await runToolContract(searchConceptsTool, { limit: 1 });

    expect(Number(bag(result.structuredContent).total)).toBeGreaterThan(1);
    expect(bridge.registerDataframe).not.toHaveBeenCalled();
    expect(Object.keys(bag(result.structuredContent)).sort()).toEqual(['concepts', 'total']);
  });

  it('stages every match in rank order, a missing label or period null, and returns the handle on both surfaces', async () => {
    const bridge = stubBridge();
    reports({
      cik: 719739,
      entityName: 'SVB Financial Group',
      facts: {
        'us-gaap': {
          // Alphabetically first, but ranked by tier: whole token, then substring.
          AccruedDeposits: {
            label: 'Accrued Deposits',
            units: { USD: [sampleFact('2020-12-31'), sampleFact('2021-12-31')] },
          },
          BankDepositsheld: { units: { USD: [{ ...sampleFact(''), end: '' }] } },
          Deposits: {
            label: 'Deposits',
            units: { pure: [sampleFact('2019-12-31')], USD: [sampleFact('2022-12-31')] },
          },
          Goodwill: { label: 'Goodwill', units: { USD: [sampleFact('2022-12-31')] } },
        },
      },
    });

    const result = await runToolContract(searchConceptsTool, {
      company: 'SIVB',
      search: 'deposits',
      taxonomy: 'us-gaap',
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const output = searchConceptsTool.output.parse(result.structuredContent);
    expect(output.reported_tags?.map((t) => t.tag)).toEqual(['Deposits']);
    expect(output.dataset).toEqual({
      name: 'df_TEST0_TEST1',
      row_count: 3,
      expires_at: '2026-12-31T00:00:00.000Z',
    });
    expect(blockText(result.content)).toContain(
      'Dataset: df_TEST0_TEST1 (3 rows, expires 2026-12-31T00:00:00.000Z) — query with secedgar_dataframe_query.',
    );

    // The match carries no ticker, so SEC's payload names the filer (#340).
    const filer = { cik: '0000719739', company_name: 'SVB Financial Group' };
    expect(bridge.registerDataframe).toHaveBeenCalledTimes(1);
    expect(bridge.registerDataframe.mock.calls[0]?.[1]).toEqual({
      rows: [
        {
          ...filer,
          rank: 1,
          taxonomy: 'us-gaap',
          tag: 'Deposits',
          label: 'Deposits',
          units: 'USD,pure',
          newest_period_end: '2022-12-31',
          fact_count: 2,
        },
        {
          ...filer,
          rank: 2,
          taxonomy: 'us-gaap',
          tag: 'AccruedDeposits',
          label: 'Accrued Deposits',
          units: 'USD',
          newest_period_end: '2021-12-31',
          fact_count: 2,
        },
        {
          ...filer,
          rank: 3,
          taxonomy: 'us-gaap',
          tag: 'BankDepositsheld',
          label: null,
          units: 'USD',
          newest_period_end: null,
          fact_count: 1,
        },
      ],
      sourceTool: 'secedgar_search_concepts',
      queryParams: { cik: '0000719739', search: 'deposits', taxonomy: 'us-gaap' },
    });
  });

  /** Each lever on and off: the cap, the canvas, and a taxonomy the call already set. */
  it.each([
    [
      'below the cap, staged',
      { args: {}, canvas: true },
      `Showing 50 of 120 matching reported tags. Raise limit (up to 100), or narrow with search or taxonomy, to see more. ${STAGED(120)}`,
    ],
    [
      'below the cap, staged, taxonomy already set',
      { args: { limit: 99, taxonomy: 'us-gaap' }, canvas: true },
      `Showing 99 of 120 matching reported tags. Raise limit (up to 100), or narrow with search, to see more. ${STAGED(120)}`,
    ],
    [
      'below the cap, no canvas',
      { args: { limit: 5 }, canvas: false },
      'Showing 5 of 120 matching reported tags. Raise limit (up to 100), or narrow with search or taxonomy, to see more.',
    ],
    [
      'at the cap, staged',
      { args: { limit: 100 }, canvas: true },
      `Showing 100 of 120 matching reported tags. ${STAGED(120)}`,
    ],
    [
      'clamped to the cap, staged',
      { args: { limit: 200 }, canvas: true },
      `Showing 100 of 120 matching reported tags. ${STAGED(120)}`,
    ],
    [
      'at the cap, no canvas',
      { args: { limit: 100 }, canvas: false },
      'Showing 100 of 120 matching reported tags. Narrow with search or taxonomy to see the rest.',
    ],
    [
      'clamped to the cap, no canvas, taxonomy already set',
      { args: { limit: 200, taxonomy: 'us-gaap' }, canvas: false },
      'Showing 100 of 120 matching reported tags. Narrow with search to see the rest.',
    ],
  ])('names only the levers still open: %s', async (_name, { args, canvas }, notice) => {
    if (canvas) stubBridge();
    reports(filerWithTags(120));

    const result = await runToolContract(searchConceptsTool, {
      company: '719739',
      ...args,
    } as never);

    expect(result.isError).toBeFalsy();
    expect(noticeOf(result)).toBe(notice);
    // The trailer carries the same notice, its Markdown escapes aside.
    expect(readCommonMark(allText(result))).toContain(notice);
    expect('dataset' in bag(result.structuredContent)).toBe(canvas);
  });

  it('promises no dataframe when staging fails, and points to narrowing', async () => {
    const bridge = stubBridge();
    bridge.registerDataframe.mockResolvedValue(undefined as never);
    reports(filerWithTags(120));

    const result = await runToolContract(searchConceptsTool, { company: '719739', limit: 100 });

    expect(bridge.registerDataframe).toHaveBeenCalledTimes(1);
    expect('dataset' in bag(result.structuredContent)).toBe(false);
    expect(allText(result)).not.toContain('secedgar_dataframe');
    expect(noticeOf(result)).toBe(
      'Showing 100 of 120 matching reported tags. Narrow with search or taxonomy to see the rest.',
    );
  });

  it('reads the tags past the cap back out of the staged table by rank', async () => {
    process.env.EDGAR_USER_AGENT ??= 'test test@example.com';
    const exportRoot = mkdtempSync(join(tmpdir(), 'secedgar-search-concepts-'));
    const provider = new DuckdbProvider({
      memoryLimitMb: 256,
      exportRootPath: exportRoot,
      defaultRowLimit: 1000,
      schemaSniffRows: 100,
    });
    const canvas = new DataCanvas(
      provider,
      new CanvasRegistry(provider, {
        ttlMs: 60_000,
        absoluteCapMs: 600_000,
        maxCanvasesPerTenant: 100,
        sweeperIntervalMs: 0,
      }),
    );
    const ctx = createMockContext({ errors: searchConceptsTool.errors, tenantId: 'default' });
    try {
      const bridge = new CanvasBridge(canvas, { listingEnabled: true });
      vi.mocked(getCanvasBridge).mockReturnValue(bridge);
      // The first 120 rows carry no label, past the 100 rows a schema is read from, and the last 120 no period.
      const facts = filerWithTags(643);
      for (const [i, concept] of Object.values(facts.facts['us-gaap'] ?? {}).entries()) {
        if (i < 120) delete concept.label;
        if (i >= 523) concept.units = { USD: [{ ...sampleFact(''), end: '' }] };
      }
      reports(facts);

      const input = searchConceptsTool.input.parse({ company: '719739', limit: 100 });
      const { dataset } = await searchConceptsTool.handler(input, ctx);
      expect(dataset?.row_count).toBe(643);

      const { result } = await bridge.query(
        ctx,
        `SELECT tag, label, units, newest_period_end FROM ${dataset?.name} WHERE rank IN (1, 101, 643) ORDER BY rank`,
      );
      expect(result.rows).toEqual([
        { tag: 'MetricTag001', label: null, units: 'USD', newest_period_end: '2022-12-31' },
        { tag: 'MetricTag101', label: null, units: 'USD', newest_period_end: '2022-12-31' },
        {
          tag: 'MetricTag643',
          label: 'Metric Tag 643',
          units: 'USD',
          newest_period_end: null,
        },
      ]);
    } finally {
      await canvas.shutdown(ctx);
      rmSync(exportRoot, { recursive: true, force: true });
    }
  });
});
