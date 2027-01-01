/**
 * @fileoverview Tests for get-snapshot — one-call company financial profile
 * resolved from a single companyfacts payload (#84).
 * @module tests/mcp-server/tools/definitions/get-snapshot.tool
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSnapshotTool } from '@/mcp-server/tools/definitions/get-snapshot.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import type { CompanyConceptUnit, CompanyFactsResponse } from '@/services/edgar/types.js';

vi.mock('@/services/edgar/edgar-api-service.js', () => ({
  getEdgarApiService: vi.fn(),
  initEdgarApiService: vi.fn(),
}));
vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({ rateLimitRps: 10, mirrorFallbackLive: true }),
}));

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, bag, blockText, caught, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';
import { recordedFacts } from '../../../support/recorded-series.js';
import { feed } from '../../../support/submissions-feed.js';

function fact(overrides: Partial<CompanyConceptUnit> & { frame: string }): CompanyConceptUnit {
  return {
    accn: '0000320193-24-000123',
    end: '2024-09-28',
    filed: '2024-11-01',
    form: '10-K',
    fp: 'FY',
    fy: 2024,
    val: 1,
    ...overrides,
  };
}

const appleFacts: CompanyFactsResponse = {
  cik: 320193,
  entityName: 'Apple Inc.',
  facts: {
    'us-gaap': {
      RevenueFromContractWithCustomerExcludingAssessedTax: {
        label: 'Revenue from Contract with Customer',
        description: 'Revenue recognized under ASC 606.',
        units: {
          USD: [
            fact({ frame: 'CY2023', end: '2023-09-30', val: 383_285_000_000 }),
            fact({ frame: 'CY2024', end: '2024-09-28', val: 391_035_000_000 }),
            fact({
              frame: 'CY2025Q2',
              start: '2025-03-30',
              end: '2025-06-28',
              val: 94_036_000_000,
              form: '10-Q',
              accn: '0000320193-25-000073',
            }),
          ],
        },
      },
      Assets: {
        label: 'Total Assets',
        units: {
          USD: [
            fact({ frame: 'CY2023Q3I', end: '2023-09-30', val: 352_583_000_000 }),
            fact({ frame: 'CY2024Q3I', end: '2024-09-28', val: 364_980_000_000 }),
          ],
        },
      },
    },
    dei: {
      EntityCommonStockSharesOutstanding: {
        label: 'Shares Outstanding',
        units: {
          shares: [fact({ frame: 'CY2024Q3I', end: '2024-09-28', val: 15_115_823_000 })],
        },
      },
    },
  },
};

const mockApi = {
  resolveCik: vi.fn(),
  tryGetCompanyFacts: vi.fn(),
  getSubmissions: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
  mockApi.tryGetCompanyFacts.mockResolvedValue(appleFacts);
  mockApi.getSubmissions.mockResolvedValue(feed([]));
});

describe('getSnapshotTool', () => {
  it('reads companyfacts once rather than per concept', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });
    await getSnapshotTool.handler(input, ctx);

    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledWith('0000320193', expect.any(CallScope));
    // The scope carries the caller's own signal, so a cancel reaches SEC (#179).
    expect(mockApi.tryGetCompanyFacts.mock.calls[0]?.[1].signal).toBe(ctx.signal);
  });

  it('reports the latest full year and latest quarter for a duration concept', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });
    const result = await getSnapshotTool.handler(input, ctx);

    const revenue = result.lines.find((l) => l.concept === 'revenue');
    expect(revenue?.tag).toBe('RevenueFromContractWithCustomerExcludingAssessedTax');
    expect(revenue?.unit).toBe('USD');
    expect(revenue?.annual).toMatchObject({
      period: 'CY2024',
      value: 391_035_000_000,
      period_end: '2024-09-28',
      form: '10-K',
    });
    expect(revenue?.quarterly).toMatchObject({ period: 'CY2025Q2', value: 94_036_000_000 });
    expect(revenue?.instant).toBeUndefined();
  });

  it('pins every field of a resolved line', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });
    const result = await getSnapshotTool.handler(input, ctx);

    expect(result.lines.find((l) => l.concept === 'revenue')).toMatchObject({
      concept: 'revenue',
      label: 'Revenue from Contract with Customer',
      group: 'income_statement',
      taxonomy: 'us-gaap',
      tag: 'RevenueFromContractWithCustomerExcludingAssessedTax',
      unit: 'USD',
      annual: {
        period: 'CY2024',
        value: 391_035_000_000,
        period_end: '2024-09-28',
        form: '10-K',
        accession_number: '0000320193-24-000123',
      },
      quarterly: {
        period: 'CY2025Q2',
        value: 94_036_000_000,
        period_end: '2025-06-28',
        form: '10-Q',
        accession_number: '0000320193-25-000073',
      },
    });
  });

  it('reports a point-in-time value for a balance-sheet concept', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });
    const result = await getSnapshotTool.handler(input, ctx);

    const assets = result.lines.find((l) => l.concept === 'assets');
    expect(assets?.instant).toMatchObject({ period: 'CY2024Q3I', value: 364_980_000_000 });
    expect(assets?.annual).toBeUndefined();
  });

  it('resolves entity-info concepts under dei regardless of the requested taxonomy', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL', taxonomy: 'us-gaap' });
    const result = await getSnapshotTool.handler(input, ctx);

    const shares = result.lines.find((l) => l.concept === 'shares_outstanding');
    expect(shares?.taxonomy).toBe('dei');
    expect(shares?.unit).toBe('shares');
  });

  it('lists unreported concepts as gaps with the tags tried, never as zeros', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });
    const result = await getSnapshotTool.handler(input, ctx);

    const goodwill = result.gaps.find((g) => g.concept === 'goodwill');
    expect(goodwill?.tags_tried).toEqual(['Goodwill']);
    expect(result.lines.some((l) => l.concept === 'goodwill')).toBe(false);
    // Nothing is invented for a concept the filer does not report.
    expect(result.lines.every((l) => l.annual || l.quarterly || l.instant)).toBe(true);
  });

  it('counts resolved concepts against the full attempted catalog', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });
    const result = await getSnapshotTool.handler(input, ctx);

    expect(result.concepts_resolved).toBe(result.lines.length);
    expect(result.concepts_total).toBe(result.lines.length + result.gaps.length);
    expect(result.concepts_total).toBeGreaterThan(result.concepts_resolved);
  });

  it('lists all 37 general concepts without banking gaps for Apple (#130, #417)', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const result = await getSnapshotTool.handler(
      getSnapshotTool.input.parse({ company: 'AAPL' }),
      ctx,
    );

    expect(result.concepts_total).toBe(37);
    const gapNames = result.gaps.map((g) => g.concept);
    for (const concept of ['ppe_net', 'pretax_income', 'shares_diluted']) {
      expect(gapNames).toContain(concept);
    }
  });

  it.each([true, false])(
    'keeps reported bank lines but gates their gaps on deposits (%s, #417)',
    async (deposits) => {
      const year = (val: number) => ({
        label: '',
        units: { USD: [fact({ frame: 'CY2025', start: '2025-01-01', end: '2025-12-31', val })] },
      });
      mockApi.tryGetCompanyFacts.mockResolvedValue({
        facts: {
          'us-gaap': {
            RevenueFromContractWithCustomerIncludingAssessedTax: year(100),
            InterestIncomeExpenseNet: year(125),
            NoninterestIncome: year(90),
            ...(deposits
              ? {
                  Deposits: {
                    label: '',
                    units: { USD: [fact({ frame: 'CY2025Q4I', end: '2025-12-31', val: 0 })] },
                  },
                }
              : {}),
          },
        },
      });
      const r = await runToolContract(getSnapshotTool, { company: 'AAA' });
      const out = getSnapshotTool.output.parse(r.structuredContent);
      expect(out.concepts_total).toBe(deposits ? 42 : 39);
      expect(out.gaps.filter((x) => x.group === 'banking').map((x) => x.concept)).toEqual(
        deposits ? ['loans_net', 'noninterest_expense'] : [],
      );
      expect(out.lines.find((x) => x.concept === 'net_interest_income')).toMatchObject({
        annual: { value: 125 },
        label: 'Net Interest Income (Expense)',
      });
      expect(out.caveats).toContainEqual(expect.stringContaining('215 USD'));
      expect(allText(r)).toContain('215 USD');
      expect(allText(r).includes('loans_net')).toBe(deposits);
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    },
  );

  it('shows IFRS customer balances and reported currencies, including for a quarterly request (#417)', async () => {
    const balance = (val: number) => ({
      label: '',
      units: { GBP: [fact({ frame: 'CY2025Q4I', end: '2025-12-31', form: '20-F', val })] },
    });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'ifrs-full': {
          DepositsFromCustomers: balance(200),
          LoansAndAdvancesToCustomers: balance(150),
        },
      },
    });
    const r = await runToolContract(getSnapshotTool, {
      company: 'LYG',
      taxonomy: 'ifrs-full',
      period_type: 'quarterly',
    });
    const out = getSnapshotTool.output.parse(r.structuredContent);
    expect(out.lines).toMatchObject([
      { unit: 'GBP', concept: 'deposits', instant: { value: 200 } },
      { unit: 'GBP', concept: 'loans_net', instant: { value: 150 } },
    ]);
    expect(out.concepts_total).toBe(42);
    expect(allText(r)).toContain('ifrs-full:LoansAndAdvancesToCustomers, GBP');
  });

  it('omits the quarterly slot when period_type is annual', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL', period_type: 'annual' });
    const result = await getSnapshotTool.handler(input, ctx);

    const revenue = result.lines.find((l) => l.concept === 'revenue');
    expect(revenue?.annual).toBeDefined();
    expect(revenue?.quarterly).toBeUndefined();
  });

  it('omits the annual slot when period_type is quarterly but keeps instants', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL', period_type: 'quarterly' });
    const result = await getSnapshotTool.handler(input, ctx);

    expect(result.lines.find((l) => l.concept === 'revenue')?.annual).toBeUndefined();
    expect(result.lines.find((l) => l.concept === 'assets')?.instant).toBeDefined();
  });

  describe('quarters SEC gives no frame (#358)', () => {
    const snapshotOf = async (facts: CompanyFactsResponse) => {
      mockApi.tryGetCompanyFacts.mockResolvedValue(facts);
      const result = await runToolContract(getSnapshotTool, { company: 'MSFT' });
      return {
        output: getSnapshotTool.output.parse(result.structuredContent),
        text: readCommonMark(blockText(result.content)),
      };
    };
    /** Microsoft's facts as they stood when its fiscal 2026 10-K was the newest report. */
    const throughFiscalYear = (): CompanyFactsResponse => {
      const { facts, ...rest } = recordedFacts('MSFT');
      const concepts = Object.entries(facts['us-gaap'] ?? {}).map(([tag, concept]) => [
        tag,
        {
          ...concept,
          units: Object.fromEntries(
            Object.entries(concept.units).map(([unit, values]) => [
              unit,
              values.filter(({ filed }) => filed < '2026-10-01'),
            ]),
          ),
        },
      ]);
      return { ...rest, facts: { 'us-gaap': Object.fromEntries(concepts) } };
    };

    it('shows a derived quarter as the latest one, marked, on both surfaces', async () => {
      const { output, text } = await snapshotOf(throughFiscalYear());
      const line = (concept: string) => output.lines.find((l) => l.concept === concept);

      expect(line('revenue')?.quarterly).toMatchObject({
        period: 'CY2026Q2',
        value: 90_007e6,
        period_end: '2026-06-30',
        form: '10-K',
      });
      expect(line('revenue')?.quarterly?.derived_from?.map((d) => d.value)).toEqual([
        331_839e6, 241_832e6,
      ]);
      expect(text).toContain(
        'quarterly CY2026Q2 = 90007000000 | derived, not reported: 331839000000 ',
      );
    });

    it('names a quarter closed since the latest one shown, and only then', async () => {
      const { output } = await snapshotOf(throughFiscalYear());
      expect(output.lines.find((l) => l.concept === 'eps_diluted')?.quarterly?.period).toBe(
        'CY2026Q1',
      );
      expect(output.caveats.filter((c) => c.includes('no quarterly value'))).toEqual([
        expect.stringMatching(
          /^eps_diluted: SEC's XBRL data holds no quarterly value for 2026-04-01 to 2026-06-30\. The quarters of eps_diluted do not add up/,
        ),
      ]);

      const { output: current } = await snapshotOf(recordedFacts('MSFT'));
      expect(current.caveats).toEqual([]);
    });

    it('says once that a new registrant has filed no annual report (#359)', async () => {
      const { output } = await snapshotOf(recordedFacts('XOM'));
      expect(output.caveats).toEqual([
        "This registrant (CIK 0000320193) has no annual report in SEC's XBRL data, so only the periods its quarterly reports cover are here.",
      ]);
    });

    it('deduplicates resolvedAs against newRegistrantCaveat on ticker lookups, keeps earlier-holder hint on CIK/name lookups, and preserves distinct readings (#359)', async () => {
      const earlierHolderReading =
        "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file";
      mockApi.tryGetCompanyFacts.mockResolvedValue(recordedFacts('XOM'));

      // Ticker lookup: reading === earlierHolderReading → omit resolvedAs, keep caveat once.
      mockApi.resolveCik.mockResolvedValue({
        cik: '0002115436',
        earlierHolderCik: '0000034088',
        earlierHolderReading,
        name: 'ExxonMobil Holdings Corp',
        reading: earlierHolderReading,
        ticker: 'XOM',
      });
      const byTicker = await runToolContract(getSnapshotTool, { company: 'XOM' });
      const byTickerOut = getSnapshotTool.output.parse(byTicker.structuredContent);
      expect(bag(byTicker.structuredContent)).not.toHaveProperty('resolvedAs');
      expect(allText(byTicker)).not.toContain('Resolved as:');
      expect(byTickerOut.caveats).toEqual([
        `This registrant (CIK 0002115436) has no annual report in SEC's XBRL data, so only the periods its quarterly reports cover are here. ${earlierHolderReading}. If that is the same company before a reorganization, its earlier periods are under that CIK: retry with company: "0000034088".`,
      ]);

      // CIK/name lookup: reading absent, earlierHolderCik + earlierHolderReading present.
      mockApi.resolveCik.mockResolvedValue({
        cik: '0002115436',
        earlierHolderCik: '0000034088',
        earlierHolderReading,
        name: 'ExxonMobil Holdings Corp',
        ticker: 'XOM',
      });
      const byCik = await runToolContract(getSnapshotTool, { company: '0002115436' });
      expect(bag(byCik.structuredContent)).not.toHaveProperty('resolvedAs');
      expect(getSnapshotTool.output.parse(byCik.structuredContent).caveats[0]).toContain(
        'retry with company: "0000034088"',
      );

      // Distinct non-earlier-holder reading on a new registrant: keep resolvedAs too.
      const venueReading = 'XOM.N read as XOM (ExxonMobil Holdings Corp)';
      mockApi.resolveCik.mockResolvedValue({
        cik: '0002115436',
        earlierHolderCik: '0000034088',
        earlierHolderReading,
        name: 'ExxonMobil Holdings Corp',
        reading: venueReading,
        ticker: 'XOM',
      });
      const distinct = await runToolContract(getSnapshotTool, { company: 'XOM.N' });
      expect(bag(distinct.structuredContent).resolvedAs).toBe(venueReading);
      expect(getSnapshotTool.output.parse(distinct.structuredContent).caveats[0]).toContain(
        'retry with company: "0000034088"',
      );

      // Seasoned filer with an earlier ticker holder: keep resolvedAs, no new-registrant caveat.
      mockApi.tryGetCompanyFacts.mockResolvedValue(recordedFacts('MSFT'));
      mockApi.resolveCik.mockResolvedValue({
        cik: '0000789019',
        earlierHolderCik: '0000756894',
        earlierHolderReading:
          "GOLD was earlier the ticker of BARRICK MINING CORP (B, CIK 0000756894) as late as 2025-04 in SEC's ticker file",
        name: 'MICROSOFT CORP',
        reading:
          "GOLD was earlier the ticker of BARRICK MINING CORP (B, CIK 0000756894) as late as 2025-04 in SEC's ticker file",
        ticker: 'GOLD',
      });
      const seasoned = await runToolContract(getSnapshotTool, { company: 'GOLD' });
      expect(bag(seasoned.structuredContent).resolvedAs).toContain('BARRICK MINING CORP');
      expect(
        getSnapshotTool.output
          .parse(seasoned.structuredContent)
          .caveats.some((c) => c.includes('no annual report')),
      ).toBe(false);
    });

    it('emits accurate annual-mode caveat with quarterly/both retry hint and deduplicates resolvedAs under period_type annual (#359)', async () => {
      const earlierHolderReading =
        "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file";
      mockApi.tryGetCompanyFacts.mockResolvedValue(recordedFacts('XOM'));

      // Ticker lookup with earlier holder under period_type: annual
      mockApi.resolveCik.mockResolvedValue({
        cik: '0002115436',
        earlierHolderCik: '0000034088',
        earlierHolderReading,
        name: 'ExxonMobil Holdings Corp',
        reading: earlierHolderReading,
        ticker: 'XOM',
      });
      const annualTicker = await runToolContract(getSnapshotTool, {
        company: 'XOM',
        period_type: 'annual',
      });
      const annualOut = getSnapshotTool.output.parse(annualTicker.structuredContent);
      expect(annualOut.concepts_resolved).toBe(0);
      expect(annualOut.lines).toEqual([]);
      expect(bag(annualTicker.structuredContent)).not.toHaveProperty('resolvedAs');
      expect(allText(annualTicker)).not.toContain('Resolved as:');
      const expectedAnnualWithHint = `This registrant (CIK 0002115436) has no annual report in SEC's XBRL data, so no annual values are here — retry with period_type: "quarterly" or "both". ${earlierHolderReading}. If that is the same company before a reorganization, its earlier periods are under that CIK: retry with company: "0000034088".`;
      expect(annualOut.caveats).toEqual([expectedAnnualWithHint]);
      expect(readCommonMark(blockText(annualTicker.content))).toContain(
        `Caveat: ${expectedAnnualWithHint}`,
      );

      // Without earlier holder under period_type: annual
      mockApi.resolveCik.mockResolvedValue({
        cik: '0002115436',
        name: 'Recent IPO Corp',
        ticker: 'RIPO',
      });
      const annualNew = await runToolContract(getSnapshotTool, {
        company: 'RIPO',
        period_type: 'annual',
      });
      expect(getSnapshotTool.output.parse(annualNew.structuredContent).caveats).toEqual([
        `This registrant (CIK 0002115436) has no annual report in SEC's XBRL data, so no annual values are here — retry with period_type: "quarterly" or "both".`,
      ]);
    });

    it('sets line.tag and line.label from a fallback tag when its newest value is an unframed or derived quarter (#358)', async () => {
      const migratedFacts: CompanyFactsResponse = {
        cik: 123456,
        entityName: 'MIGRATED CO',
        facts: {
          'us-gaap': {
            RevenueFromContractWithCustomerExcludingAssessedTax: {
              label: 'Revenue from Contract with Customer',
              units: {
                USD: [
                  fact({
                    frame: 'CY2025',
                    start: '2025-01-01',
                    end: '2025-12-31',
                    filed: '2026-02-15',
                    form: '10-K',
                    fp: 'FY',
                    fy: 2025,
                    val: 1_000,
                  }),
                ],
              },
            },
            Revenues: {
              label: 'Revenues',
              units: {
                USD: [
                  {
                    accn: '0000123456-26-000010',
                    start: '2026-01-01',
                    end: '2026-03-31',
                    filed: '2026-05-01',
                    form: '10-Q',
                    fp: 'Q1',
                    fy: 2026,
                    val: 300,
                  },
                  {
                    accn: '0000123456-26-000020',
                    start: '2026-01-01',
                    end: '2026-03-31',
                    filed: '2026-08-01',
                    form: '10-Q',
                    fp: 'Q2',
                    fy: 2026,
                    val: 300,
                  },
                  {
                    accn: '0000123456-26-000020',
                    start: '2026-01-01',
                    end: '2026-06-30',
                    filed: '2026-08-01',
                    form: '10-Q',
                    fp: 'Q2',
                    fy: 2026,
                    val: 650,
                  },
                ],
              },
            },
          },
        },
      };

      const { output, text } = await snapshotOf(migratedFacts);
      const revenue = output.lines.find((l) => l.concept === 'revenue');
      expect(revenue).toMatchObject({
        concept: 'revenue',
        tag: 'Revenues',
        label: 'Revenues',
        annual: { period: 'CY2025', tag: 'RevenueFromContractWithCustomerExcludingAssessedTax' },
        quarterly: { period: 'CY2026Q2', value: 350, tag: 'Revenues' },
      });
      expect(text).toContain('Revenues [revenue → us-gaap:Revenues, USD]');
      expect(text).toContain('tag RevenueFromContractWithCustomerExcludingAssessedTax');
    });
  });

  it('names the concept whose line resolved to a retired XBRL tag (#98)', async () => {
    const retiredTagFiler: CompanyFactsResponse = {
      cik: 91419,
      entityName: 'J M SMUCKER Co',
      facts: {
        'us-gaap': {
          SalesRevenueGoodsNet: {
            label: 'Sales Revenue, Goods, Net (Deprecated 2018-01-31)',
            units: { USD: [fact({ frame: 'CY2017', end: '2018-04-30', val: 7_357_100_000 })] },
          },
        },
      },
    };
    mockApi.resolveCik.mockResolvedValue({ cik: '0000091419', name: 'J M SMUCKER Co' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(retiredTagFiler);

    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'SJM' });
    const result = await getSnapshotTool.handler(input, ctx);

    const stale = result.caveats.find((c) => c.includes('SalesRevenueGoodsNet'));
    expect(stale).toBeDefined();
    // A snapshot resolves the whole catalog at once, so the caveat has to say
    // which line it is about.
    expect(stale).toMatch(/^revenue: /);
  });

  it('raises no staleness caveat for a filer on current tags (#98)', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });
    const result = await getSnapshotTool.handler(input, ctx);

    expect(result.caveats.some((c) => c.includes('retired from the taxonomy'))).toBe(false);
  });

  it('resolves the IFRS share-based-payment alternates by coverage (#101)', async () => {
    const sapFacts: CompanyFactsResponse = {
      cik: 1000184,
      entityName: 'SAP SE',
      facts: {
        'ifrs-full': {
          ExpenseFromSharebasedPaymentTransactionsWithEmployees: {
            label: 'Employee scheme expense',
            units: {
              EUR: [
                fact({ frame: 'CY2019', end: '2019-12-31', val: 79_000_000 }),
                fact({ frame: 'CY2020', end: '2020-12-31', val: 46_000_000 }),
              ],
            },
          },
          ExpenseFromSharebasedPaymentTransactionsInWhichGoodsOrServicesReceivedDidNotQualifyForRecognitionAsAssets:
            {
              label: 'Share-based payment expense',
              units: {
                EUR: [
                  fact({ frame: 'CY2019', end: '2019-12-31', val: 1_835_000_000 }),
                  fact({ frame: 'CY2020', end: '2020-12-31', val: 1_084_000_000 }),
                  fact({ frame: 'CY2025', end: '2025-12-31', val: 1_695_000_000 }),
                ],
              },
            },
        },
      },
    };
    mockApi.resolveCik.mockResolvedValue({ cik: '0001000184', name: 'SAP SE' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(sapFacts);

    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'SAP', taxonomy: 'ifrs-full' });
    const result = await getSnapshotTool.handler(input, ctx);

    const sbc = result.lines.find((l) => l.concept === 'stock_based_compensation');
    expect(sbc?.tag).toBe(
      'ExpenseFromSharebasedPaymentTransactionsInWhichGoodsOrServicesReceivedDidNotQualifyForRecognitionAsAssets',
    );
    expect(sbc?.annual?.value).toBe(1_695_000_000);
  });

  /**
   * A current tag carries no retirement stamp, so a line that simply stops has
   * no tell at all — the gap to the rest of the profile is the only signal.
   */
  describe('stopped-series staleness caveat (#102)', () => {
    const sanofiFacts: CompanyFactsResponse = {
      cik: 1121404,
      entityName: 'Sanofi',
      facts: {
        'ifrs-full': {
          Revenue: {
            label: 'Revenue',
            units: {
              EUR: [
                fact({ frame: 'CY2024', end: '2024-12-31', val: 41_080_000_000 }),
                fact({ frame: 'CY2025', end: '2025-12-31', val: 43_000_000_000 }),
              ],
            },
          },
          ExpenseFromSharebasedPaymentTransactionsWithEmployees: {
            label: 'Employee scheme expense',
            units: {
              EUR: [
                fact({ frame: 'CY2021', end: '2021-12-31', val: 244_000_000 }),
                fact({ frame: 'CY2022', end: '2022-12-31', val: 245_000_000 }),
              ],
            },
          },
        },
      },
    };

    beforeEach(() => {
      mockApi.resolveCik.mockResolvedValue({ cik: '0001121404', name: 'Sanofi' });
      mockApi.tryGetCompanyFacts.mockResolvedValue(sanofiFacts);
    });

    it('names the line that lags the rest of the filer’s reporting', async () => {
      const ctx = createMockContext({ errors: getSnapshotTool.errors });
      const input = getSnapshotTool.input.parse({ company: 'SNY', taxonomy: 'ifrs-full' });
      const result = await getSnapshotTool.handler(input, ctx);

      expect(result.caveats).toHaveLength(1);
      expect(result.caveats[0]).toMatch(/^stock_based_compensation: /);
      expect(result.caveats[0]).toContain('3.0 years');
      expect(result.caveats[0]).toContain(
        'the newest period this filer reports (ending 2025-12-31)',
      );
    });

    it('leaves the line that is current alone', async () => {
      const ctx = createMockContext({ errors: getSnapshotTool.errors });
      const input = getSnapshotTool.input.parse({ company: 'SNY', taxonomy: 'ifrs-full' });
      const result = await getSnapshotTool.handler(input, ctx);

      expect(result.caveats.some((c) => c.startsWith('revenue: '))).toBe(false);
    });

    it('stays silent for a filer that stopped filing altogether', async () => {
      // Every line is equally old, so nothing lags anything — repeating one
      // warning per concept would bury the profile it is attached to.
      mockApi.tryGetCompanyFacts.mockResolvedValue({
        cik: 1121404,
        entityName: 'Dormant Co',
        facts: {
          'ifrs-full': {
            Revenue: {
              label: 'Revenue',
              units: { EUR: [fact({ frame: 'CY2015', end: '2015-12-31', val: 100 })] },
            },
            ExpenseFromSharebasedPaymentTransactionsWithEmployees: {
              label: 'Employee scheme expense',
              units: { EUR: [fact({ frame: 'CY2015', end: '2015-12-31', val: 5 })] },
            },
          },
        },
      } satisfies CompanyFactsResponse);

      const ctx = createMockContext({ errors: getSnapshotTool.errors });
      const input = getSnapshotTool.input.parse({ company: 'SNY', taxonomy: 'ifrs-full' });
      const result = await getSnapshotTool.handler(input, ctx);

      expect(result.caveats).toEqual([]);
    });
  });

  describe('related-tag pointer from the payload in hand (#258)', () => {
    const NCI_EQUITY = 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest';
    /** Illinois Tool Works' shape: net income only as ProfitLoss, equity's own tag last in 2009. */
    const itwFacts: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          ProfitLoss: {
            label: 'Net Income (Loss), Including Portion Attributable to Noncontrolling Interest',
            units: {
              USD: [
                fact({ frame: 'CY2024', start: '2024-01-01', end: '2024-12-31', val: 3_488 }),
                fact({
                  frame: 'CY2026Q3',
                  start: '2026-07-01',
                  end: '2026-09-30',
                  form: '10-Q',
                  fp: 'Q3',
                  val: 905,
                }),
              ],
            },
          },
          StockholdersEquity: {
            label: "Stockholders' Equity Attributable to Parent",
            units: { USD: [fact({ frame: 'CY2009Q3I', end: '2009-09-30', val: 8_240 })] },
          },
          [NCI_EQUITY]: {
            label:
              "Stockholders' Equity, Including Portion Attributable to Noncontrolling Interest",
            units: { USD: [fact({ frame: 'CY2026Q3I', end: '2026-09-30', val: 3_200 })] },
          },
        },
      },
    };

    it('points the net_income gap and the stopped equity line at their related tags, one caveat each, on both surfaces', async () => {
      mockApi.resolveCik.mockResolvedValue({ cik: '0000049826', name: 'ILLINOIS TOOL WORKS INC' });
      mockApi.tryGetCompanyFacts.mockResolvedValue(itwFacts);

      const result = await runToolContract(getSnapshotTool, { company: 'ITW' });
      const structured = result.structuredContent as {
        caveats: string[];
        gaps: Array<{ concept: string }>;
        lines: Array<{ concept: string; instant?: { period: string; value: number } }>;
      };

      const netIncome =
        'net_income: None of this concept’s tags carries a standard-period value for this filer, but it reports ProfitLoss through CY2026Q3 (period ending 2026-09-30). ProfitLoss has a different definition and is never substituted for this concept: Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total. Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it (period_type "quarterly" reaches CY2026Q3).';
      const equity = `equity: This series ends at CY2009Q3I (period ending 2009-09-30), but this filer reports ${NCI_EQUITY} through CY2026Q3I (period ending 2026-09-30). ${NCI_EQUITY} has a different definition and is never substituted for this concept: Total equity including noncontrolling interests; the primary line for filers with material minority interests. Pass "${NCI_EQUITY}" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it.`;
      // Catalog order: the balance sheet precedes the income statement.
      expect(structured.caveats.filter((c) => /^(net_income|equity): /.test(c))).toEqual([
        equity,
        netIncome,
      ]);
      expect(structured.gaps.map((g) => g.concept)).toContain('net_income');
      expect(structured.lines.find((l) => l.concept === 'equity')?.instant).toMatchObject({
        period: 'CY2009Q3I',
        value: 8_240,
      });
      const text = allText(result);
      expect(text).toContain(`\nCaveat: ${escapeMarkdownInline(netIncome)}`);
      expect(text).toContain(`\nCaveat: ${escapeMarkdownInline(equity)}`);
      // From the one companyfacts payload: the mocked service offers no other read.
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    });

    it('reads as before under ifrs-full, which names no us-gaap related tag', async () => {
      mockApi.tryGetCompanyFacts.mockResolvedValue({
        facts: { ...itwFacts.facts, 'ifrs-full': {} },
      } satisfies CompanyFactsResponse);

      const result = await runToolContract(getSnapshotTool, {
        company: 'ITW',
        taxonomy: 'ifrs-full',
      });

      expect(allText(result)).not.toContain('ProfitLoss through');
      expect((result.structuredContent as { caveats: string[] }).caveats).not.toContainEqual(
        expect.stringContaining('different definition'),
      );
    });
  });

  it('reads a proxy-held annual frame as the 10-K fact (#123)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000310158', name: 'Merck & Co., Inc.' });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          NetIncomeLoss: {
            label: 'Net Income (Loss)',
            units: {
              USD: [
                fact({
                  frame: 'CY2025',
                  start: '2025-01-01',
                  end: '2025-12-31',
                  form: 'DEF 14A',
                  accn: '0001193125-26-147704',
                  filed: '2026-04-08',
                  val: 18_300_000_000,
                }),
                // SEC frames only the latest-filed fact, so the 10-K twin carries none.
                {
                  start: '2025-01-01',
                  end: '2025-12-31',
                  accn: '0000310158-26-000012',
                  filed: '2026-02-24',
                  form: '10-K',
                  fp: 'FY',
                  fy: 2025,
                  val: 18_254_000_000,
                },
              ],
            },
          },
        },
      },
    } satisfies CompanyFactsResponse);

    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const result = await getSnapshotTool.handler(
      getSnapshotTool.input.parse({ company: 'MRK' }),
      ctx,
    );
    expect(result.lines.find((l) => l.concept === 'net_income')?.annual).toMatchObject({
      period: 'CY2025',
      value: 18_254_000_000,
      form: '10-K',
      accession_number: '0000310158-26-000012',
    });
  });

  it('names the source tag on every point, and the line tag follows the newest value (#125)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0001045810', name: 'NVIDIA CORP' });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          PaymentsToAcquirePropertyPlantAndEquipment: {
            label: 'Payments to Acquire PP&E',
            units: {
              USD: [
                fact({
                  frame: 'CY2020Q1',
                  start: '2020-01-27',
                  end: '2020-04-26',
                  val: 155_000_000,
                  form: '10-Q',
                }),
                fact({ frame: 'CY2020', end: '2021-01-31', val: 1_128_000_000 }),
              ],
            },
          },
          PaymentsToAcquireProductiveAssets: {
            label: 'Payments to Acquire Productive Assets',
            units: {
              USD: [
                fact({ frame: 'CY2025', end: '2026-01-25', val: 6_042_000_000 }),
                fact({
                  frame: 'CY2026Q1',
                  start: '2026-01-26',
                  end: '2026-04-26',
                  val: 1_700_000_000,
                  form: '10-Q',
                }),
              ],
            },
          },
        },
      },
    } satisfies CompanyFactsResponse);

    const result = await runToolContract(getSnapshotTool, { company: 'NVDA' });
    expect(result.isError).toBeFalsy();
    const output = getSnapshotTool.output.parse(result.structuredContent);
    const capex = output.lines.find((l) => l.concept === 'capex');
    expect(capex).toMatchObject({
      tag: 'PaymentsToAcquireProductiveAssets',
      label: 'Payments to Acquire Productive Assets',
      annual: { period: 'CY2025', value: 6_042_000_000, tag: 'PaymentsToAcquireProductiveAssets' },
      quarterly: {
        period: 'CY2026Q1',
        value: 1_700_000_000,
        tag: 'PaymentsToAcquireProductiveAssets',
      },
    });
    expect(output.caveats.some((c) => c.startsWith('capex: '))).toBe(false);
    expect(blockText(result.content)).toContain(
      '[capex → us-gaap:PaymentsToAcquireProductiveAssets, USD]',
    );
  });

  it('labels a line by the concept when SEC serves its newest tag without a label (#125)', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          InterestExpenseNonoperating: {
            units: { USD: [fact({ frame: 'CY2025', end: '2026-01-25', val: 259_000_000 })] },
          },
        },
      },
    } satisfies CompanyFactsResponse);
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const result = await getSnapshotTool.handler(
      getSnapshotTool.input.parse({ company: 'NVDA' }),
      ctx,
    );

    expect(result.lines.find((l) => l.concept === 'interest_expense')).toMatchObject({
      label: 'Interest Expense',
      tag: 'InterestExpenseNonoperating',
    });
  });

  it('reaches a bank’s current interest expense through the operating caption (#147)', async () => {
    /** JPMorgan's shape: InterestExpense stops at CY2024Q1; SEC serves the successor with `"label":null`. */
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          InterestExpense: {
            label: 'Interest Expense',
            units: {
              USD: [
                fact({
                  frame: 'CY2023',
                  start: '2023-01-01',
                  end: '2023-12-31',
                  val: 81_321_000_000,
                }),
                fact({
                  frame: 'CY2024Q1',
                  start: '2024-01-01',
                  end: '2024-03-31',
                  val: 24_356_000_000,
                  form: '10-Q',
                }),
              ],
            },
          },
          InterestExpenseOperating: {
            label: null as never,
            units: {
              USD: [
                fact({
                  frame: 'CY2023',
                  start: '2023-01-01',
                  end: '2023-12-31',
                  val: 81_321_000_000,
                }),
                fact({
                  frame: 'CY2025',
                  start: '2025-01-01',
                  end: '2025-12-31',
                  val: 97_898_000_000,
                }),
                fact({
                  frame: 'CY2026Q2',
                  start: '2026-04-01',
                  end: '2026-06-30',
                  val: 25_113_000_000,
                  form: '10-Q',
                }),
              ],
            },
          },
          NetIncomeLoss: {
            label: 'Net Income (Loss)',
            units: {
              USD: [
                fact({
                  frame: 'CY2026Q2',
                  start: '2026-04-01',
                  end: '2026-06-30',
                  val: 14_987_000_000,
                  form: '10-Q',
                }),
              ],
            },
          },
        },
      },
    } satisfies CompanyFactsResponse);

    const result = await runToolContract(getSnapshotTool, { company: 'JPM' });
    const output = getSnapshotTool.output.parse(result.structuredContent);
    expect(output.lines.find((l) => l.concept === 'interest_expense')).toMatchObject({
      label: 'Interest Expense',
      tag: 'InterestExpenseOperating',
      unit: 'USD',
      annual: { period: 'CY2025', value: 97_898_000_000, tag: 'InterestExpenseOperating' },
      quarterly: { period: 'CY2026Q2', value: 25_113_000_000, tag: 'InterestExpenseOperating' },
    });
    expect(output.caveats.some((c) => c.startsWith('interest_expense: '))).toBe(false);
    expect(blockText(result.content)).toContain(
      '- Interest Expense [interest_expense → us-gaap:InterestExpenseOperating, USD]',
    );
  });

  it('reads a line in one unit when its tag is also framed in a convenience translation (#146)', async () => {
    /** A 20-F filer's Revenue: ZAR for three years, a later-filed USD translation of two. */
    const year = (y: number, val: number, filed: string) =>
      fact({
        frame: `CY${y}`,
        start: `${y - 1}-07-01`,
        end: `${y}-06-30`,
        val,
        filed,
        form: '20-F',
      });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'ifrs-full': {
          Revenue: {
            label: 'Revenue',
            units: {
              ZAR: [
                year(2023, 49_275_000_000, '2025-10-31'),
                year(2024, 61_379_000_000, '2025-10-31'),
                year(2025, 73_896_000_000, '2025-10-31'),
              ],
              USD: [
                year(2024, 3_300_000_000, '2026-01-15'),
                year(2025, 4_100_000_000, '2026-01-15'),
              ],
            },
          },
        },
      },
    } satisfies CompanyFactsResponse);

    const result = await runToolContract(getSnapshotTool, {
      company: 'HMY',
      taxonomy: 'ifrs-full',
    });
    const output = getSnapshotTool.output.parse(result.structuredContent);
    expect(output.lines.find((l) => l.concept === 'revenue')).toMatchObject({
      unit: 'ZAR',
      annual: { period: 'CY2025', value: 73_896_000_000 },
    });
    expect(output.caveats.some((c) => c.includes('USD'))).toBe(false);
    expect(blockText(result.content)).toContain('[revenue → ifrs-full:Revenue, ZAR]');
  });

  it('renders a point’s tag when it differs from the line’s (#125)', () => {
    const text = blockText(
      getSnapshotTool.format!({
        company: 'X',
        cik: '0000000001',
        taxonomy: 'us-gaap',
        period_type: 'both',
        concepts_resolved: 1,
        concepts_total: 1,
        lines: [
          {
            concept: 'capex',
            label: 'Capex',
            group: 'cash_flow',
            taxonomy: 'us-gaap',
            tag: 'PaymentsToAcquireProductiveAssets',
            unit: 'USD',
            annual: {
              period: 'CY2025',
              value: 1,
              period_end: '2025-12-31',
              form: '10-K',
              accession_number: 'a',
              tag: 'PaymentsToAcquireProductiveAssets',
            },
            quarterly: {
              period: 'CY2024Q1',
              value: 2,
              period_end: '2024-03-31',
              form: '10-Q',
              accession_number: 'b',
              tag: 'PaymentsToAcquirePropertyPlantAndEquipment',
            },
          },
        ],
        gaps: [],
        caveats: [],
      }),
    );
    expect(text).toContain(
      'quarterly CY2024Q1 = 2 | ends 2024-03-31 | 10-Q [b] | tag PaymentsToAcquirePropertyPlantAndEquipment',
    );
    expect(text).toContain('annual CY2025 = 1 | ends 2025-12-31 | 10-K [a]\n');
  });

  it('reports the 10-K year as the latest annual value, not a 10-Q TTM (#142)', async () => {
    const tenK = fact({
      frame: 'CY2025',
      start: '2025-01-01',
      end: '2025-12-31',
      accn: 'ten-k',
      val: 131_819_000_000,
    });
    const ttm = fact({
      frame: 'CY2026',
      start: '2025-07-01',
      end: '2026-06-30',
      filed: '2026-07-31',
      form: '10-Q',
      fp: 'Q2',
      accn: 'ten-q',
      val: 173_028_000_000,
    });
    mockApi.resolveCik.mockResolvedValue({ cik: '0001018724', name: 'AMAZON COM INC' });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          PaymentsToAcquireProductiveAssets: { label: 'Capex', units: { USD: [tenK, ttm] } },
        },
      },
    } satisfies CompanyFactsResponse);

    const result = await runToolContract(getSnapshotTool, {
      company: 'AMZN',
      period_type: 'annual',
    });
    const output = getSnapshotTool.output.parse(result.structuredContent);
    expect(output.lines.find((l) => l.concept === 'capex')?.annual).toMatchObject({
      period: 'CY2025',
      value: 131_819_000_000,
      form: '10-K',
    });
    expect(blockText(result.content)).toContain('annual CY2025 = 131819000000');
  });

  it('throws company_not_found for an unresolvable input', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'XYZNOTREAL' });

    await expect(getSnapshotTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'company_not_found' },
    });
  });

  it('renders the ambiguous_company candidates into the message', async () => {
    mockApi.resolveCik.mockResolvedValue([
      { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' },
      { cik: '0006084276', name: 'Apple Bank for Savings' },
    ]);
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'Apple' });

    const err = await caught(getSnapshotTool.handler(input, ctx));
    expect(err.data.reason).toBe('ambiguous_company');
    expect(err.message).toContain('0000320193 Apple Inc. (AAPL)');
  });

  it('throws no_company_facts when the filer has no XBRL facts', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(null);
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });

    await expect(getSnapshotTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_company_facts' },
    });
  });

  it('renders values, gaps, and provenance into the text surface', async () => {
    const ctx = createMockContext({ errors: getSnapshotTool.errors });
    const input = getSnapshotTool.input.parse({ company: 'AAPL' });
    const result = await getSnapshotTool.handler(input, ctx);
    const text = blockText(getSnapshotTool.format!(result));

    expect(text).toContain('Apple Inc.');
    expect(text).toContain('annual CY2024 = 391035000000');
    expect(text).toContain('0000320193-24-000123');
    expect(text).toContain('Not reported');
    expect(text).toContain('tried: Goodwill');
  });

  // SEC's strings are not the tool's text: content[] escapes them, so a CommonMark parse
  // reads back each structuredContent value. The line label is SEC's companyfacts label
  // whenever SEC serves one. A caveat quoting that label is escaped as it renders, never
  // where it is composed, so structuredContent keeps the label as SEC serves it (#221).
  it('reads back the company name, an SEC line label, and a caveat quoting it as structuredContent carries them (#221)', async () => {
    const company = 'J M SMUCKER *Co* _x_ [a](b) &amp; \\DE\\';
    // SEC's retired-tag label, ending on a backslash ahead of the quote the caveat closes it with.
    const label = 'Sales *Revenue*, `Goods` <b>Net</b> _x_ [a](b) (Deprecated 2018-01-31) \\';
    mockApi.resolveCik.mockResolvedValue({ cik: '0000091419', name: company });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      cik: 91419,
      entityName: company,
      facts: {
        'us-gaap': {
          SalesRevenueGoodsNet: {
            label,
            units: { USD: [fact({ frame: 'CY2017', end: '2018-04-30', val: 7_357_100_000 })] },
          },
        },
      },
    } satisfies CompanyFactsResponse);

    const result = await runToolContract(getSnapshotTool, { company: 'SJM' });

    expect(result.isError).toBeFalsy();
    const output = getSnapshotTool.output.parse(result.structuredContent);
    expect(output.company).toBe(company);
    const line = output.lines.find((l) => l.concept === 'revenue');
    expect(line?.label).toBe(label);
    expect(output.caveats.find((c) => c.startsWith('revenue: '))).toContain(`"${label}"`);
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(
      `⟨strong⟩Financial snapshot⟨/strong⟩ — ${company} (CIK 0000091419, us-gaap, periods: both)\n`,
    );
    expect(text).toContain(
      `⟨list_item_open⟩\n\n${line?.label} [revenue → us-gaap:SalesRevenueGoodsNet, USD]\n`,
    );
    for (const caveat of output.caveats) expect(text.split('\n\n')).toContain(`Caveat: ${caveat}`);
  });
});

/**
 * An ambiguous_company error counts every candidate beside the 10 it lists, and a partial list
 * says so (#229). The wording is tabled in tests/mcp-server/tools/ambiguous-matches.test.ts.
 */
describe('getSnapshotTool — ambiguous_company total_matches (#229)', () => {
  const companies = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ cik: String(i).padStart(10, '0'), name: `Co ${i}` }));
  const call = () => runToolContract(getSnapshotTool, { company: 'Co' });

  it('lists 10 of 15 and ends the message with the Showing sentence', async () => {
    mockApi.resolveCik.mockResolvedValue(companies(15));

    const result = await call();

    const error = wireError(result);
    const listed = companies(10)
      .map((c) => `${c.cik} ${c.name}`)
      .join(', ');
    expect(error.message).toBe(
      `'Co' matches multiple companies: ${listed}. Retry with one of these tickers or 10-digit CIKs. Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.`,
    );
    expect(error.data).toMatchObject({
      reason: 'ambiguous_company',
      matches: companies(10),
      total_matches: 15,
    });
    expect(readCommonMark(blockText(result.content))).toContain('Showing 10 of 15 matches;');
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });

  it('counts a complete list as its length, with no sentence', async () => {
    mockApi.resolveCik.mockResolvedValue(companies(2));

    const error = wireError(await call());

    expect(error.message).toBe(
      "'Co' matches multiple companies: 0000000000 Co 0, 0000000001 Co 1. Retry with one of these tickers or 10-digit CIKs.",
    );
    expect(error.data).toMatchObject({ matches: companies(2), total_matches: 2 });
  });
});

/**
 * A ticker spelling EDGAR does not list, read as one it does (#235): the note reaches both
 * surfaces as `resolvedAs`, and a non-US listing's miss says why. Values are tabled at their own
 * seams; these cases prove the wiring, one per side.
 */
describe('getSnapshotTool — ticker readings (#235)', () => {
  const NON_US =
    'The .L suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.';

  it('carries the reading on both surfaces', async () => {
    const reading = 'AAPL.O read as AAPL (Apple Inc.)';
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000320193',
      name: 'Apple Inc.',
      ticker: 'AAPL',
      reading,
    });

    const result = await runToolContract(getSnapshotTool, { company: 'AAPL.O' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(reading);
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${reading}⟩`,
    );
  });

  it('carries no note for a match no reading produced', async () => {
    const result = await runToolContract(getSnapshotTool, { company: 'AAPL' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).not.toHaveProperty('resolvedAs');
    expect(allText(result)).not.toContain('Resolved as');
  });

  it('adds the non-US listing sentence to company_not_found, before any data request', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await runToolContract(getSnapshotTool, { company: 'VOD.L' });

    const error = wireError(result);
    expect(error.message).toBe(`Company 'VOD.L' not found. ${NON_US}`);
    expect(error.data).toMatchObject({
      reason: 'company_not_found',
      recovery: { hint: 'Use a ticker symbol or 10-digit CIK number for an exact match.' },
    });
    expect(readCommonMark(blockText(result.content))).toContain(NON_US);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });

  it('keeps the message unchanged for any other miss', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const error = wireError(await runToolContract(getSnapshotTool, { company: 'XYZNOTREAL' }));

    expect(error.message).toBe("Company 'XYZNOTREAL' not found.");
    expect(error.data).toMatchObject({ reason: 'company_not_found' });
  });
});

// Through the real argument-parsing path, where `inputAliases` is applied (#115).
describe('getSnapshotTool parameter names (#115)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(getSnapshotTool, args as never);

  it.each([
    ['ticker', 'AAPL'],
    ['cik', '320193'],
    ['ticker_or_cik', 'AAPL'],
  ])('accepts %s as an alias of company', async (key, value) => {
    const result = await call({ [key]: value });

    expect(result.isError).toBeFalsy();
    expect(mockApi.resolveCik).toHaveBeenCalledWith(value, expect.any(CallScope));
    expect(result.structuredContent).toMatchObject({ company: 'Apple Inc.', cik: '0000320193' });
    expect(blockText(result.content)).toContain('annual CY2024 = 391035000000');
  });

  it('still rejects an unrelated unknown key by name', async () => {
    const result = await call({ company: 'AAPL', bogus: true });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('bogus');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });
});

/**
 * A filer read under the taxonomy it does not report in (#271): each gap the other
 * taxonomy the tool accepts answers names it, and a profile the other taxonomy carries
 * further gets one caveat — from the payload in hand, with no request added.
 */
describe('getSnapshotTool — taxonomy retry (#271)', () => {
  const instant = (end: string, val: number) =>
    fact({ frame: `CY${end.slice(0, 4)}Q${Math.ceil(Number(end.slice(5, 7)) / 3)}I`, end, val });
  const year = (end: string, val: number, accn = '0001-25-1') =>
    fact({
      frame: `CY${end.slice(0, 4)}`,
      start: `${Number(end.slice(0, 4)) - 1}${end.slice(4)}`,
      end,
      val,
      accn,
      form: '20-F',
    });
  const shares = {
    label: 'Shares Outstanding',
    units: { shares: [instant('2026-03-31', 25_932)] },
  };

  /** TSMC's shape: ifrs-full statements and a dei cover fact, nothing under us-gaap. */
  const tsmFacts: CompanyFactsResponse = {
    facts: {
      dei: { EntityCommonStockSharesOutstanding: shares },
      'ifrs-full': {
        Revenue: {
          label: 'Revenue',
          units: { TWD: [year('2023-12-31', 2_161), year('2024-12-31', 2_894)] },
        },
        ProfitLossAttributableToOwnersOfParent: {
          label: 'Profit attributable to owners of parent',
          units: { TWD: [year('2024-12-31', 1_173)] },
        },
      },
    },
  };

  /** Toyota's shape: us-gaap statements through fiscal 2020, ifrs-full ones after. */
  const tmFacts: CompanyFactsResponse = {
    facts: {
      'us-gaap': {
        Revenues: { label: 'Revenues', units: { JPY: [year('2020-03-31', 29_929)] } },
        CostOfGoodsAndServicesSold: {
          label: 'Cost of goods sold',
          units: { JPY: [year('2020-03-31', 25_000)] },
        },
      },
      'ifrs-full': {
        Revenue: { label: 'Revenue', units: { JPY: [year('2025-03-31', 48_036)] } },
      },
    },
  };

  const gapOf = (structured: unknown, concept: string) =>
    (structured as { gaps: Array<Record<string, unknown>> }).gaps.find(
      (g) => g.concept === concept,
    );
  const caveatsOf = (structured: unknown) => (structured as { caveats: string[] }).caveats;

  it('names the taxonomy and tag each gap resolves to, and the profile the other taxonomy carries, on both surfaces', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(tsmFacts);

    const result = await runToolContract(getSnapshotTool, { company: 'TSM' });

    expect(gapOf(result.structuredContent, 'revenue')).toMatchObject({
      retry_taxonomy: 'ifrs-full',
      retry_tag: 'Revenue',
    });
    expect(gapOf(result.structuredContent, 'net_income')).toMatchObject({
      retry_taxonomy: 'ifrs-full',
      retry_tag: 'ProfitLossAttributableToOwnersOfParent',
    });
    // Nothing answers assets under either taxonomy.
    expect(gapOf(result.structuredContent, 'assets')).not.toHaveProperty('retry_taxonomy');
    expect(gapOf(result.structuredContent, 'assets')).not.toHaveProperty('retry_tag');
    const caveat =
      'Retry with taxonomy: "ifrs-full" — this filer\'s financial statements run through a period ending 2024-12-31 under ifrs-full, against none under us-gaap.';
    expect(caveatsOf(result.structuredContent)).toEqual([caveat]);
    const text = blockText(result.content);
    expect(text).toMatch(
      /- Revenue \[revenue, income_statement\] — tried: [^\n]* — resolves under ifrs-full to Revenue\n/,
    );
    expect(text).toContain(`\nCaveat: ${escapeMarkdownInline(caveat)}`);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  it('resolves shares_outstanding under dei for an ifrs-full profile, with no gap or profile caveat (#301)', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(tsmFacts);

    const result = await runToolContract(getSnapshotTool, {
      company: 'TSM',
      taxonomy: 'ifrs-full',
    });
    const output = getSnapshotTool.output.parse(result.structuredContent);

    expect(gapOf(result.structuredContent, 'shares_outstanding')).toBeUndefined();
    expect(output.lines.find((l) => l.concept === 'shares_outstanding')).toMatchObject({
      taxonomy: 'dei',
      tag: 'EntityCommonStockSharesOutstanding',
    });
    expect(caveatsOf(result.structuredContent)).toEqual([]);
    expect(blockText(result.content)).toContain(
      '[shares_outstanding → dei:EntityCommonStockSharesOutstanding, shares]',
    );
  });

  it('points a us-gaap filer read under ifrs-full back at us-gaap', async () => {
    const result = await runToolContract(getSnapshotTool, {
      company: 'AAPL',
      taxonomy: 'ifrs-full',
    });

    expect(gapOf(result.structuredContent, 'revenue')).toMatchObject({
      retry_taxonomy: 'us-gaap',
      retry_tag: 'RevenueFromContractWithCustomerExcludingAssessedTax',
    });
    expect(caveatsOf(result.structuredContent)).toEqual([
      // appleFacts' newest framed value is its 10-Q quarter ending 2025-06-28.
      'Retry with taxonomy: "us-gaap" — this filer\'s financial statements run through a period ending 2025-06-28 under us-gaap, against none under ifrs-full.',
    ]);
  });

  it('names the newer taxonomy for a filer that reports both, though none of its gaps resolves there', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(tmFacts);

    const usGaap = await runToolContract(getSnapshotTool, { company: 'TM' });

    expect(gapOf(usGaap.structuredContent, 'net_income')).not.toHaveProperty('retry_taxonomy');
    expect(caveatsOf(usGaap.structuredContent)).toContain(
      'Retry with taxonomy: "ifrs-full" — this filer\'s financial statements run through a period ending 2025-03-31 under ifrs-full, against 2020-03-31 under us-gaap.',
    );

    const ifrs = await runToolContract(getSnapshotTool, { company: 'TM', taxonomy: 'ifrs-full' });

    expect(gapOf(ifrs.structuredContent, 'cogs')).toMatchObject({
      retry_taxonomy: 'us-gaap',
      retry_tag: 'CostOfGoodsAndServicesSold',
    });
    expect(caveatsOf(ifrs.structuredContent).some((c) => c.startsWith('Retry with taxonomy'))).toBe(
      false,
    );
  });

  it('names no retry for a gap period_type emptied, whose concept the requested taxonomy holds', async () => {
    // Annual revenue only under us-gaap; ifrs-full holds it too, but us-gaap is not missing it.
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': { Revenues: { label: 'Revenues', units: { USD: [year('2025-12-31', 10)] } } },
        'ifrs-full': { Revenue: { label: 'Revenue', units: { USD: [year('2025-12-31', 10)] } } },
      },
    } satisfies CompanyFactsResponse);

    const result = await runToolContract(getSnapshotTool, {
      company: 'X',
      period_type: 'quarterly',
    });

    const revenue = gapOf(result.structuredContent, 'revenue');
    expect(revenue).toBeDefined();
    expect(revenue).not.toHaveProperty('retry_taxonomy');
    expect(
      caveatsOf(result.structuredContent).some((c) => c.startsWith('Retry with taxonomy')),
    ).toBe(false);
  });

  it('declares the gap fields, parsing through the output schema', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(tsmFacts);

    const result = await runToolContract(getSnapshotTool, { company: 'TSM' });
    const output = getSnapshotTool.output.parse(result.structuredContent);

    expect(output.gaps.find((g) => g.concept === 'revenue')).toMatchObject({
      retry_taxonomy: 'ifrs-full',
      retry_tag: 'Revenue',
    });
  });
});

/**
 * Under ifrs-full the filer's submissions feed is read beside its companyfacts, and an
 * annual report SEC's XBRL data holds none of the statement facts of is named in one
 * caveat (#269). The read's deadline, cancel, and strict-mirror rules are tested at
 * their own seam (`annual-report-reads.test.ts`); this pins the wiring.
 */
describe('getSnapshotTool — annual report missing from SEC’s XBRL data (#269)', () => {
  const SONY_2026 = '0001193125-26-274893';
  const year = (end: string, val: number, accn: string) =>
    fact({
      frame: `CY${Number(end.slice(0, 4)) - 1}`,
      start: `${Number(end.slice(0, 4)) - 1}-04-01`,
      end,
      val,
      accn,
      form: '20-F',
    });
  /** Sony's shape: ifrs-full statements through fiscal 2024 and a cover fact from the 2026 20-F. */
  const sonyFacts: CompanyFactsResponse = {
    facts: {
      dei: {
        EntityCommonStockSharesOutstanding: {
          label: 'Shares Outstanding',
          units: { shares: [fact({ frame: 'CY2026Q2I', end: '2026-05-31', accn: SONY_2026 })] },
        },
      },
      'ifrs-full': {
        Revenue: {
          label: 'Revenue',
          units: {
            JPY: [
              year('2024-03-31', 13_020, '0001193125-24-167500'),
              year('2025-03-31', 12_957, '0001193125-25-143137'),
            ],
          },
        },
      },
    },
  };
  /** Sony's feed: a 6-K filed after both 20-Fs. */
  const sonyFeed = feed([
    ['6-K', '2026-12-03', '2026-12-03', '0001104659-26-134157', 0],
    ['20-F', '2026-06-18', '2026-03-31', SONY_2026, 1],
    ['20-F', '2025-06-20', '2025-03-31', '0001193125-25-143137', 1],
  ]);
  const CAVEAT = `SEC's XBRL data holds none of the statement facts of this filer's newest annual report, the 20-F for the period ending 2026-03-31, filed 2026-06-18 (accession ${SONY_2026}), so the newest values here come from earlier filings. Read that 20-F's statements with secedgar_get_filing.`;
  const caveatsOf = (structured: unknown) => (structured as { caveats: string[] }).caveats;

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000313838', name: 'SONY GROUP CORP' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(sonyFacts);
  });

  /** The answer before #269: the same call with a feed naming no annual report. */
  async function baseline() {
    mockApi.getSubmissions.mockResolvedValueOnce(feed([]));
    return runToolContract(getSnapshotTool, { company: 'SONY', taxonomy: 'ifrs-full' });
  }

  it('names the 20-F in one unprefixed caveat and leaves every line as before, on both surfaces', async () => {
    const before = await baseline();
    mockApi.getSubmissions.mockResolvedValue(sonyFeed);

    const result = await runToolContract(getSnapshotTool, {
      company: 'SONY',
      taxonomy: 'ifrs-full',
    });

    expect(caveatsOf(before.structuredContent)).toEqual([]);
    expect(result.structuredContent).toEqual({
      ...(before.structuredContent as object),
      caveats: [CAVEAT],
    });
    expect(blockText(result.content)).toBe(
      `${blockText(before.content)}\n\nCaveat: ${escapeMarkdownInline(CAVEAT)}`,
    );
    expect(readCommonMark(blockText(result.content))).toContain(CAVEAT);
    expect(mockApi.getSubmissions).toHaveBeenLastCalledWith('0000313838', expect.any(CallScope));
  });

  it('starts the feed read beside the companyfacts read, after it', async () => {
    let answerFacts: (facts: CompanyFactsResponse) => void = () => {};
    mockApi.tryGetCompanyFacts.mockReturnValue(
      new Promise<CompanyFactsResponse>((resolve) => {
        answerFacts = resolve;
      }),
    );
    mockApi.getSubmissions.mockResolvedValue(sonyFeed);

    const call = runToolContract(getSnapshotTool, { company: 'SONY', taxonomy: 'ifrs-full' });
    await vi.waitFor(() => expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1));

    expect(mockApi.tryGetCompanyFacts.mock.invocationCallOrder[0]).toBeLessThan(
      mockApi.getSubmissions.mock.invocationCallOrder[0] ?? 0,
    );
    answerFacts(sonyFacts);
    expect(caveatsOf((await call).structuredContent)).toEqual([CAVEAT]);
  });

  it('adds nothing when the payload holds the newest annual report (SAP’s shape)', async () => {
    const before = await baseline();
    mockApi.getSubmissions.mockResolvedValue(
      feed([['20-F', '2025-06-20', '2025-03-31', '0001193125-25-143137', 1]]),
    );

    const result = await runToolContract(getSnapshotTool, {
      company: 'SONY',
      taxonomy: 'ifrs-full',
    });

    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(result.content).toEqual(before.content);
  });

  it('leaves the answer as before when the feed read fails', async () => {
    const before = await baseline();
    mockApi.getSubmissions.mockRejectedValue(new Error('SEC EDGAR answered HTTP 503'));

    const result = await runToolContract(getSnapshotTool, {
      company: 'SONY',
      taxonomy: 'ifrs-full',
    });

    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(result.content).toEqual(before.content);
  });

  it('reads no feed under us-gaap', async () => {
    mockApi.getSubmissions.mockResolvedValue(sonyFeed);

    const result = await runToolContract(getSnapshotTool, { company: 'SONY' });

    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    expect(caveatsOf(result.structuredContent)).not.toContain(CAVEAT);
  });

  it('fails with the companyfacts read’s failure once the feed read has settled', async () => {
    mockApi.tryGetCompanyFacts.mockRejectedValue(new Error('SEC EDGAR answered HTTP 403'));
    mockApi.getSubmissions.mockResolvedValue(sonyFeed);

    const result = await runToolContract(getSnapshotTool, {
      company: 'SONY',
      taxonomy: 'ifrs-full',
    });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('SEC EDGAR answered HTTP 403');
  });
});

describe('getSnapshotTool — revenue ASC 606 below Revenues caveat (#290)', () => {
  const metFacts: CompanyFactsResponse = {
    cik: 1099219,
    entityName: 'METLIFE INC',
    facts: {
      'us-gaap': {
        RevenueFromContractWithCustomerExcludingAssessedTax: {
          label: 'Revenue from Contract with Customer, Excluding Assessed Tax',
          units: {
            USD: [
              fact({
                frame: 'CY2025',
                start: '2025-01-01',
                end: '2025-12-31',
                filed: '2026-02-19',
                val: 2_436_000_000,
              }),
            ],
          },
        },
        Revenues: {
          label: 'Revenues',
          units: {
            USD: [
              fact({
                frame: 'CY2025',
                start: '2025-01-01',
                end: '2025-12-31',
                filed: '2026-02-19',
                val: 77_084_000_000,
              }),
            ],
          },
        },
      },
    },
  };

  it('emits a revenue-prefixed caveat when Revenues strictly exceeds ASC 606 on both surfaces, keeping the resolved value', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0001099219', name: 'METLIFE INC', ticker: 'MET' });
    mockApi.tryGetCompanyFacts.mockResolvedValue(metFacts);

    const result = await runToolContract(getSnapshotTool, { company: 'MET' });
    const output = getSnapshotTool.output.parse(result.structuredContent);

    const revLine = output.lines.find((l) => l.concept === 'revenue');
    expect(revLine?.tag).toBe('RevenueFromContractWithCustomerExcludingAssessedTax');
    expect(revLine?.annual?.value).toBe(2_436_000_000);

    const revCaveat = output.caveats.find((c) => c.startsWith('revenue: '));
    expect(revCaveat).toBeDefined();
    expect(revCaveat).toContain('CY2025');
    expect(revCaveat).toContain('77,084,000,000 USD');
    expect(revCaveat).toContain('2,436,000,000 USD');
    expect(revCaveat).toContain('"Revenues"');
    expect(blockText(result.content)).toContain(`Caveat: ${escapeMarkdownInline(revCaveat!)}`);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  it('emits no revenue caveat when Revenues is equal, smaller (BNSF), or absent', async () => {
    for (const revenuesVal of [2_436_000_000, 91_000_000, undefined]) {
      const usGaap: CompanyFactsResponse['facts']['us-gaap'] = {
        RevenueFromContractWithCustomerExcludingAssessedTax:
          metFacts.facts['us-gaap']!.RevenueFromContractWithCustomerExcludingAssessedTax!,
        ...(revenuesVal !== undefined
          ? {
              Revenues: {
                label: 'Revenues',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2025',
                      start: '2025-01-01',
                      end: '2025-12-31',
                      filed: '2026-02-19',
                      val: revenuesVal,
                    }),
                  ],
                },
              },
            }
          : {}),
      };
      mockApi.tryGetCompanyFacts.mockResolvedValue({ facts: { 'us-gaap': usGaap } });

      const result = await runToolContract(getSnapshotTool, { company: 'MET' });
      const output = getSnapshotTool.output.parse(result.structuredContent);
      expect(output.caveats.filter((c) => c.startsWith('revenue: '))).toEqual([]);
    }
  });
});

describe('getSnapshotTool — intangible_assets (#291) & notes_payable (#292, #313)', () => {
  it('resolves KHC intangible_assets to IntangibleAssetsNetExcludingGoodwill and points GM/T gaps to related tags (#291)', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          FiniteLivedIntangibleAssetsNet: {
            label: 'Finite-Lived Intangible Assets, Net',
            units: { USD: [fact({ frame: 'CY2025Q4I', end: '2025-12-27', val: 3_364_000_000 })] },
          },
          IntangibleAssetsNetExcludingGoodwill: {
            label: 'Intangible Assets, Net (Excluding Goodwill)',
            units: { USD: [fact({ frame: 'CY2025Q4I', end: '2025-12-27', val: 37_529_000_000 })] },
          },
        },
      },
    });
    const khc = getSnapshotTool.output.parse(
      (await runToolContract(getSnapshotTool, { company: 'KHC' })).structuredContent,
    );
    const khcLine = khc.lines.find((l) => l.concept === 'intangible_assets');
    expect(khcLine?.tag).toBe('IntangibleAssetsNetExcludingGoodwill');
    expect(khcLine?.instant?.value).toBe(37_529_000_000);

    // Finite-only filer (MSFT/GM shape)
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          FiniteLivedIntangibleAssetsNet: {
            label: 'Finite-Lived Intangible Assets, Net',
            units: { USD: [fact({ frame: 'CY2025Q4I', end: '2025-12-31', val: 2_454_000_000 })] },
          },
        },
      },
    });
    const finiteOnly = getSnapshotTool.output.parse(
      (await runToolContract(getSnapshotTool, { company: 'GM' })).structuredContent,
    );
    expect(finiteOnly.gaps.find((g) => g.concept === 'intangible_assets')?.tags_tried).toEqual([
      'IntangibleAssetsNetExcludingGoodwill',
    ]);
    expect(
      finiteOnly.caveats.some(
        (c) => c.startsWith('intangible_assets: ') && c.includes('FiniteLivedIntangibleAssetsNet'),
      ),
    ).toBe(true);

    // Indefinite-only filer (T shape)
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          IndefiniteLivedIntangibleAssetsExcludingGoodwill: {
            label: 'Indefinite-Lived Intangible Assets (Excluding Goodwill)',
            units: {
              USD: [fact({ frame: 'CY2025Q4I', end: '2025-12-31', val: 130_320_000_000 })],
            },
          },
        },
      },
    });
    const indefiniteOnly = getSnapshotTool.output.parse(
      (await runToolContract(getSnapshotTool, { company: 'T' })).structuredContent,
    );
    expect(
      indefiniteOnly.caveats.some(
        (c) =>
          c.startsWith('intangible_assets: ') &&
          c.includes('IndefiniteLivedIntangibleAssetsExcludingGoodwill'),
      ),
    ).toBe(true);
  });

  it('resolves notes_payable to NotesPayable for BIIB/LOW and points ADSK/ORCL gaps to related tags (#313)', async () => {
    // Both-tags filer (BIIB) -> NotesPayable total, not LongTermNotesPayable.
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000875045',
      name: 'BIOGEN INC.',
      ticker: 'BIIB',
    });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          LongTermNotesPayable: {
            label: 'Long-Term Notes Payable',
            units: { USD: [fact({ frame: 'CY2024Q4I', end: '2024-12-31', val: 4_547_200_000 })] },
          },
          NotesPayableCurrent: {
            label: 'Notes Payable, Current',
            units: { USD: [fact({ frame: 'CY2024Q4I', end: '2024-12-31', val: 1_748_600_000 })] },
          },
          NotesPayable: {
            label: 'Notes Payable',
            units: { USD: [fact({ frame: 'CY2024Q4I', end: '2024-12-31', val: 6_295_800_000 })] },
          },
        },
      },
    });
    const biibRes = await runToolContract(getSnapshotTool, { company: 'BIIB' });
    const biib = getSnapshotTool.output.parse(biibRes.structuredContent);
    const biibLine = biib.lines.find((l) => l.concept === 'notes_payable');
    expect(biibLine?.tag).toBe('NotesPayable');
    expect(biibLine?.instant?.value).toBe(6_295_800_000);
    expect(biib.caveats.some((c) => c.startsWith('notes_payable:'))).toBe(false);
    expect(blockText(biibRes.content)).toContain('NotesPayable');
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);

    // Total-only filer (LOW) -> NotesPayable total.
    mockApi.tryGetCompanyFacts.mockClear();
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000060667',
      name: "LOWE'S COMPANIES, INC.",
      ticker: 'LOW',
    });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          NotesPayable: {
            label: 'Notes Payable',
            units: { USD: [fact({ frame: 'CY2024Q4I', end: '2025-01-31', val: 35_012_000_000 })] },
          },
        },
      },
    });
    const low = getSnapshotTool.output.parse(
      (await runToolContract(getSnapshotTool, { company: 'LOW' })).structuredContent,
    );
    expect(low.lines.find((l) => l.concept === 'notes_payable')).toMatchObject({
      tag: 'NotesPayable',
      instant: expect.objectContaining({ value: 35_012_000_000 }),
    });

    // Dual-component filer (ADSK) -> gap with one caveat naming both components and their sum (#319).
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000769397',
      name: 'AUTODESK, INC.',
      ticker: 'ADSK',
    });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          LongTermNotesPayable: {
            label: 'Long-Term Notes Payable',
            units: { USD: [fact({ frame: 'CY2024Q4I', end: '2025-01-31', val: 1_987_000_000 })] },
          },
          NotesPayableCurrent: {
            label: 'Notes Payable, Current',
            units: { USD: [fact({ frame: 'CY2024Q4I', end: '2025-01-31', val: 300_000_000 })] },
          },
        },
      },
    });
    const adskRes = await runToolContract(getSnapshotTool, { company: 'ADSK' });
    const adsk = getSnapshotTool.output.parse(adskRes.structuredContent);
    expect(adsk.gaps.find((g) => g.concept === 'notes_payable')?.tags_tried).toEqual([
      'NotesPayable',
    ]);
    const adskCaveat =
      'notes_payable: None of this concept’s tags carries a standard-period value for this filer, but it reports LongTermNotesPayable through CY2024Q4I (period ending 2025-01-31) and NotesPayableCurrent through CY2024Q4I (period ending 2025-01-31). Each has a different definition, and none is substituted for this concept. LongTermNotesPayable: Noncurrent notes payable only — excludes current maturities. NotesPayableCurrent: Current notes payable only — excludes noncurrent maturities. The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both. Pass "LongTermNotesPayable" or "NotesPayableCurrent" as concept to secedgar_get_financials, or both in concepts to secedgar_compare_companies, to read them.';
    expect(adsk.caveats.filter((c) => c.startsWith('notes_payable: '))).toEqual([adskCaveat]);
    expect(readCommonMark(blockText(adskRes.content))).toContain(adskCaveat);

    // Current-only filer (ORCL) -> gap with caveat pointing to NotesPayableCurrent.
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001341439',
      name: 'ORACLE CORP',
      ticker: 'ORCL',
    });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          NotesPayableCurrent: {
            label: 'Notes Payable, Current',
            units: { USD: [fact({ frame: 'CY2024Q4I', end: '2024-11-30', val: 8_162_000_000 })] },
          },
        },
      },
    });
    const orclRes = await runToolContract(getSnapshotTool, { company: 'ORCL' });
    const orcl = getSnapshotTool.output.parse(orclRes.structuredContent);
    expect(orcl.gaps.find((g) => g.concept === 'notes_payable')?.tags_tried).toEqual([
      'NotesPayable',
    ]);
    expect(
      orcl.caveats.some(
        (c) => c.startsWith('notes_payable: ') && c.includes('NotesPayableCurrent'),
      ),
    ).toBe(true);
    expect(blockText(orclRes.content)).toContain('NotesPayableCurrent');
  });

  it('puts JPM notes_payable in gaps with no notes_payable caveat while debt keeps LongTermDebt pointer (#292, #313)', async () => {
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000019617',
      name: 'JPMORGAN CHASE & CO',
      ticker: 'JPM',
    });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          LongTermDebt: {
            label: 'Long-term Debt',
            units: { USD: [fact({ frame: 'CY2025Q4I', end: '2025-12-31', val: 269_929_000_000 })] },
          },
        },
      },
    });

    const result = await runToolContract(getSnapshotTool, { company: 'JPM' });
    const output = getSnapshotTool.output.parse(result.structuredContent);

    expect(output.lines.find((l) => l.concept === 'notes_payable')).toBeUndefined();
    expect(output.gaps.find((g) => g.concept === 'notes_payable')).toMatchObject({
      concept: 'notes_payable',
      tags_tried: ['NotesPayable'],
    });
    expect(output.caveats.some((c) => c.startsWith('notes_payable:'))).toBe(false);
    expect(output.caveats.some((c) => c.startsWith('debt: ') && c.includes('LongTermDebt'))).toBe(
      true,
    );
  });
});

describe('getSnapshotTool — shares_outstanding under ifrs-full (#301)', () => {
  it('resolves shares_outstanding under dei as a line with no gap or retry_taxonomy on both surfaces', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0001000184', name: 'SAP SE', ticker: 'SAP' });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'ifrs-full': {
          Revenue: {
            label: 'Revenue',
            units: {
              EUR: [
                fact({
                  frame: 'CY2025',
                  start: '2025-01-01',
                  end: '2025-12-31',
                  form: '20-F',
                  val: 34_176_000_000,
                }),
              ],
            },
          },
        },
        dei: {
          EntityCommonStockSharesOutstanding: {
            label: 'Entity Common Stock, Shares Outstanding',
            units: {
              shares: [
                fact({
                  frame: 'CY2026Q1I',
                  end: '2026-02-20',
                  form: '20-F',
                  val: 1_166_000_000,
                }),
              ],
            },
          },
        },
      },
    });

    const result = await runToolContract(getSnapshotTool, {
      company: 'SAP',
      taxonomy: 'ifrs-full',
    });
    const output = getSnapshotTool.output.parse(result.structuredContent);

    const shares = output.lines.find((l) => l.concept === 'shares_outstanding');
    expect(shares).toMatchObject({
      concept: 'shares_outstanding',
      taxonomy: 'dei',
      tag: 'EntityCommonStockSharesOutstanding',
      unit: 'shares',
      instant: expect.objectContaining({ period: 'CY2026Q1I', value: 1_166_000_000 }),
    });
    expect(output.gaps.find((g) => g.concept === 'shares_outstanding')).toBeUndefined();
    expect(output.caveats).toEqual([]);
    expect(blockText(result.content)).toContain(
      '[shares_outstanding → dei:EntityCommonStockSharesOutstanding, shares]',
    );
    expect(getSnapshotTool.input.shape.taxonomy.description).toContain(
      'dei entity-info concepts (shares_outstanding) resolve under both',
    );
  });
});

/** The precedence is tabled in tests/services/edgar/filer-name.test.ts; this is its wiring. */
describe('the filer’s SEC name (#340)', () => {
  it.each([
    ['a bare CIK', '719739', { cik: '0000719739' }, 'SVB Financial Group', 'SVB Financial Group'],
    [
      'a former name',
      'Tesla Motors Inc',
      { cik: '0001318605', name: 'tesla motors inc' },
      'Tesla, Inc.',
      'Tesla, Inc.',
    ],
    [
      'a listed company',
      'INTC',
      { cik: '0000050863', name: 'INTEL CORP', ticker: 'INTC' },
      'Intel Corporation',
      'INTEL CORP',
    ],
    ['a bare CIK the payload does not name', '719739', { cik: '0000719739' }, '', '719739'],
  ])('names %s', async (_case, company, match, entityName, name) => {
    mockApi.resolveCik.mockResolvedValue(match);
    mockApi.tryGetCompanyFacts.mockResolvedValue({ ...appleFacts, entityName });

    const result = await runToolContract(getSnapshotTool, { company });

    expect(getSnapshotTool.output.parse(result.structuredContent).company).toBe(name);
    expect(blockText(result.content)).toContain(
      `**Financial snapshot** — ${escapeMarkdownInline(name)} (CIK ${match.cik},`,
    );
  });
});

/**
 * A line with no value of a period type the profile reports, while a related tag has one
 * (#395): one caveat names the tag, from the payload in hand.
 */
describe('a related tag holds the period type a line lacks (#395)', () => {
  const quarter = (y: number, q: 1 | 2 | 3) =>
    fact({
      frame: `CY${y}Q${q}`,
      start: `${y}-0${q * 3 - 2}-01`,
      end: `${y}-0${q * 3}-${q === 1 ? 31 : 30}`,
      filed: `${y}-11-01`,
      accn: `${y}q${q}`,
      form: '10-Q',
      fp: `Q${q}`,
    });
  const year = (y: number) =>
    fact({
      frame: `CY${y}`,
      start: `${y}-01-01`,
      end: `${y}-12-31`,
      filed: `${y + 1}-03-01`,
      accn: `${y}fy`,
    });
  const filer = (tags: Record<string, CompanyConceptUnit[]>): CompanyFactsResponse => ({
    facts: {
      'us-gaap': Object.fromEntries(
        Object.entries(tags).map(([tag, USD]) => [tag, { label: tag, units: { USD } }]),
      ),
    },
  });
  const snapshot = async (facts: CompanyFactsResponse, period_type?: string) => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(facts);
    const result = await runToolContract(getSnapshotTool, {
      company: 'AAPL',
      ...(period_type ? { period_type } : {}),
    } as never);
    const output = getSnapshotTool.output.parse(result.structuredContent);
    const text = readCommonMark(blockText(result.content));
    for (const caveat of output.caveats) expect(text).toContain(`Caveat: ${caveat}`);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    return { ...output, related: output.caveats.filter((c) => c.includes('ProfitLoss')) };
  };
  const annual =
    'net_income: None of this concept’s tags carries an annual value for this filer, but it reports annual ProfitLoss through CY2025 (period ending 2025-12-31). ProfitLoss has a different definition and is never substituted for this concept: Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total. Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "annual" to read it.';
  /** PNC's shape: NetIncomeLoss in current quarters, the years under ProfitLoss alone. */
  const PNC = filer({
    NetIncomeLoss: [quarter(2026, 2), quarter(2026, 3)],
    ProfitLoss: [year(2024), year(2025), quarter(2026, 3)],
  });

  it.each([
    ['annual', [annual]],
    ['both', [annual]],
    ['quarterly', []],
  ] as const)('under %s says what the line lacks of it', async (periodType, expected) => {
    expect((await snapshot(PNC, periodType)).related).toEqual(expected);
  });

  it('names the quarters a related tag has, and nothing under "annual"', async () => {
    const yearsOnly = filer({
      NetIncomeLoss: [year(2024), year(2025)],
      // Older than the line's own newest value, so no newer-tag pointer names it.
      ProfitLoss: [year(2025), quarter(2025, 3)],
    });
    const { lines, related } = await snapshot(yearsOnly);
    expect(lines.find(({ concept }) => concept === 'net_income')?.annual?.period).toBe('CY2025');
    expect(related).toEqual([
      annual
        .replace('an annual value', 'a quarterly value')
        .replace(
          'annual ProfitLoss through CY2025 (period ending 2025-12-31)',
          'quarterly ProfitLoss through CY2025Q3 (period ending 2025-09-30)',
        )
        .replace('period_type: "annual"', 'period_type: "quarterly"'),
    ]);
    mockApi.tryGetCompanyFacts.mockClear();
    expect((await snapshot(yearsOnly, 'annual')).related).toEqual([]);
  });

  it('adds only the year to the newer-tag pointer of a line that stopped (Kyndryl)', async () => {
    const stopped = { ...PNC.facts['us-gaap'] };
    const { related } = await snapshot({
      facts: {
        'us-gaap': {
          ...stopped,
          NetIncomeLoss: { label: 'NetIncomeLoss', units: { USD: [quarter(2021, 3)] } },
        },
      },
    });
    expect(related).toEqual([
      'net_income: This series ends at CY2021Q3 (period ending 2021-09-30), but this filer reports ProfitLoss through CY2026Q3 (period ending 2026-09-30). ProfitLoss has a different definition and is never substituted for this concept: Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total. Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it (period_type "quarterly" reaches CY2026Q3).',
      'net_income: None of this concept’s tags carries an annual value for this filer, but it reports annual ProfitLoss through CY2025 (period ending 2025-12-31).',
    ]);
  });

  it('says nothing when the related tag has no year either, or the line’s own tag has one', async () => {
    const own = [quarter(2026, 2), quarter(2026, 3)];
    expect(
      (await snapshot(filer({ NetIncomeLoss: own, ProfitLoss: [quarter(2026, 3)] }))).related,
    ).toEqual([]);
    mockApi.tryGetCompanyFacts.mockClear();
    expect(
      (await snapshot(filer({ NetIncomeLoss: [year(2024), ...own], ProfitLoss: [year(2025)] })))
        .related,
    ).toEqual([]);
  });

  it('says nothing of a balance, which shows its latest date whatever period is asked for', async () => {
    const NCI = 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest';
    const { caveats, lines } = await snapshot(
      filer({
        StockholdersEquity: [fact({ frame: 'CY2026Q3I', end: '2026-09-30', form: '10-Q' })],
        [NCI]: [fact({ frame: 'CY2025Q4I', end: '2025-12-31', filed: '2026-03-01' })],
        Revenues: [year(2025)],
      }),
      'annual',
    );
    expect(lines.find(({ concept }) => concept === 'equity')?.instant?.period).toBe('CY2026Q3I');
    expect(caveats.filter((c) => c.includes(NCI))).toEqual([]);
  });

  const weeks = fact({ frame: 'CY2025Q4I', start: '2025-12-10', end: '2025-12-31' });

  it('offers no full periods when both tags hold only weeks (#404)', async () => {
    expect(
      (await snapshot(filer({ NetIncomeLoss: [weeks], ProfitLoss: [weeks] }))).related,
    ).toEqual([]);
  });

  it('keeps the quarter reachable beside a newer year (#404)', async () => {
    const early = fact({ frame: 'CY2025Q2I', start: '2025-06-10', end: '2025-06-30' });
    const { related } = await snapshot(
      filer({ NetIncomeLoss: [early], ProfitLoss: [year(2025), quarter(2025, 3)] }),
    );
    expect(related.join(' ')).toContain('period_type: "quarterly"');
    expect(related.join(' ').match(/never substituted/g)).toHaveLength(1);
  });

  it('offers both periods but defines the same tag once (#404)', async () => {
    const { related } = await snapshot(
      filer({ NetIncomeLoss: [weeks], ProfitLoss: [year(2025), quarter(2025, 3)] }),
    );
    expect(related).toContain(annual);
    expect(related.join(' ')).toContain('quarterly ProfitLoss through CY2025Q3');
    expect(related.join(' ')).toContain('period_type: "quarterly"');
    expect(related.join(' ').match(/never substituted/g)).toHaveLength(1);
  });

  it('names the years beside a first period of a few weeks, which SEC frames as an instant (BridgeBio)', async () => {
    const { related } = await snapshot(
      filer({
        NetIncomeLoss: [
          fact({ frame: 'CY2019Q2I', start: '2019-05-18', end: '2019-06-30', form: '10-Q' }),
          quarter(2026, 3),
        ],
        ProfitLoss: [year(2024), year(2025), quarter(2026, 3)],
      }),
    );
    expect(related).toEqual([annual]);
  });
});
