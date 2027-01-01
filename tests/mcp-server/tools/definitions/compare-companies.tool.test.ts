/**
 * @fileoverview Tests for compare-companies — period-aligned multi-company
 * concept comparison, including partial company resolution, the inline period
 * cap, and the comparability caveats (#85).
 * @module tests/mcp-server/tools/definitions/compare-companies.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  compareCompaniesTool,
  createCompareCompaniesTool,
} from '@/mcp-server/tools/definitions/compare-companies.tool.js';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { resolveConcept } from '@/services/edgar/concept-map.js';
import type {
  CompanyConceptUnit,
  CompanyFactsResponse,
  SubmissionsResponse,
} from '@/services/edgar/types.js';

vi.mock('@/services/edgar/edgar-api-service.js', () => ({
  getEdgarApiService: vi.fn(),
  initEdgarApiService: vi.fn(),
}));
vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({ rateLimitRps: 10, mirrorFallbackLive: true }),
}));

// Partial mock: the canvas accessors are stubbed, but `dataframeGuidance` stays
// real so the staged-dataframe pointer is asserted against the shipped wording.
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
  toDatasetField: vi.fn(),
}));

import { getCanvasBridge, toDatasetField } from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, at, bag, blockText, records, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';
import { recordedFacts } from '../../../support/recorded-series.js';
import { feed } from '../../../support/submissions-feed.js';

function fact(overrides: Partial<CompanyConceptUnit> & { frame: string }): CompanyConceptUnit {
  return {
    accn: 'acc-1',
    end: '2024-12-31',
    filed: '2025-02-01',
    form: '10-K',
    fp: 'FY',
    fy: 2024,
    val: 1,
    ...overrides,
  };
}

/**
 * A December-year 10-K's full-year fact, filed in its own accession after the year
 * closes — the shape the filer's fiscal-year ends are read from (#148).
 */
function calendarYear10K(prefix: string, year: number, val: number): CompanyConceptUnit {
  return fact({
    frame: `CY${year}`,
    start: `${year}-01-01`,
    end: `${year}-12-31`,
    filed: `${year + 1}-02-01`,
    accn: `${prefix}-${year}`,
    val,
  });
}

/** December-fiscal-year-end filer with four annual periods of revenue and assets. */
const calendarFiler: CompanyFactsResponse = {
  cik: 789019,
  entityName: 'CALENDAR CO',
  facts: {
    'us-gaap': {
      Revenues: {
        label: 'Revenues',
        units: {
          USD: [2021, 2022, 2023, 2024, 2025].map((year) =>
            calendarYear10K('cal', year, year * 100),
          ),
        },
      },
      Assets: {
        label: 'Total Assets',
        units: {
          USD: [2023, 2024].map((year) =>
            fact({
              frame: `CY${year}Q4I`,
              end: `${year}-12-31`,
              filed: `${year + 1}-02-01`,
              accn: `cal-${year}`,
              val: year * 10,
            }),
          ),
        },
      },
    },
  },
};

/** June-fiscal-year-end filer — three frame-tagged quarters per year, no calendar Q2. */
const juneFiler: CompanyFactsResponse = {
  cik: 320193,
  entityName: 'JUNE CO',
  facts: {
    'us-gaap': {
      Revenues: {
        label: 'Revenues',
        units: {
          USD: [
            ...[2023, 2024, 2025].map((year) =>
              fact({ frame: `CY${year}`, end: `${year}-06-30`, val: year * 200 }),
            ),
            ...[2023, 2024, 2025].flatMap((year) =>
              [1, 3, 4].map((q) =>
                fact({ frame: `CY${year}Q${q}`, end: `${year}-0${q}-30`, val: q, form: '10-Q' }),
              ),
            ),
          ],
        },
      },
    },
  },
};

const mockApi = {
  resolveCik: vi.fn(),
  cikToTicker: vi.fn(),
  tryGetCompanyFacts: vi.fn(),
  getSubmissions: vi.fn(),
};

/** Route resolveCik / tryGetCompanyFacts by the supplied ticker. */
function wireTwoFilers() {
  mockApi.resolveCik.mockImplementation((q: string) =>
    q === 'CAL'
      ? { cik: '0000789019', name: 'CALENDAR CO', ticker: 'CAL' }
      : { cik: '0000320193', name: 'JUNE CO', ticker: 'JUN' },
  );
  mockApi.tryGetCompanyFacts.mockImplementation((cik: string) =>
    cik === '0000789019' ? calendarFiler : juneFiler,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  wireTwoFilers();
  mockApi.getSubmissions.mockResolvedValue(feed([]));
});

describe('compareCompaniesTool', () => {
  it('reads companyfacts once per company, not once per company-concept pair', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'assets'],
    });
    await compareCompaniesTool.handler(input, ctx);

    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(2);
  });

  it('aligns both companies on shared calendar period keys', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
      periods: 3,
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    expect(result.periods).toEqual(['CY2025', 'CY2024', 'CY2023']);
    const cy2024 = result.cells.filter((c) => c.period === 'CY2024');
    expect(cy2024.map((c) => c.company).sort()).toEqual(['CALENDAR CO', 'JUNE CO']);
  });

  it('pins every field of an aligned cell', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
      periods: 1,
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    expect(result.cells.find((c) => c.company === 'CALENDAR CO')).toMatchObject({
      cik: '0000789019',
      company: 'CALENDAR CO',
      concept: 'revenue',
      period: 'CY2025',
      value: 202_500,
      unit: 'USD',
      taxonomy: 'us-gaap',
      tag: 'Revenues',
      frame: 'CY2025',
      period_end: '2025-12-31',
      form: '10-K',
      accession_number: 'cal-2025',
    });
    expect(result.concepts).toEqual([{ concept: 'revenue', label: 'Revenue', units: ['USD'] }]);
  });

  it('cites the 10-K for a proxy-held annual frame (#123)', async () => {
    const proxyHeld: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          NetIncomeLoss: {
            label: 'Net Income (Loss)',
            units: {
              USD: [
                fact({
                  frame: 'CY2024',
                  start: '2024-01-01',
                  end: '2024-12-31',
                  form: 'DEF 14A',
                  accn: 'proxy',
                  filed: '2026-04-27',
                  val: 134_202_000_000,
                }),
                {
                  start: '2024-01-01',
                  end: '2024-12-31',
                  form: '10-K',
                  accn: 'ten-k',
                  filed: '2025-03-10',
                  fp: 'FY',
                  fy: 2024,
                  val: -134_202_000,
                },
              ],
            },
          },
        },
      },
    };
    mockApi.tryGetCompanyFacts.mockResolvedValue(proxyHeld);
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const result = await compareCompaniesTool.handler(
      compareCompaniesTool.input.parse({ companies: ['CAL', 'JUN'], concepts: ['net_income'] }),
      ctx,
    );

    for (const cell of result.cells) {
      expect(cell).toMatchObject({
        period: 'CY2024',
        frame: 'CY2024',
        value: -134_202_000,
        form: '10-K',
        accession_number: 'ten-k',
      });
    }
  });

  it('names each cell’s own source tag and unit (#125)', async () => {
    const successor: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          InterestExpense: {
            label: 'Interest Expense',
            units: { USD: [fact({ frame: 'CY2023', end: '2023-12-31', val: 257 })] },
          },
          InterestExpenseNonoperating: {
            label: 'Interest Expense, Nonoperating',
            units: {
              USD: [
                fact({ frame: 'CY2023', end: '2023-12-31', val: 999 }),
                fact({ frame: 'CY2025', end: '2025-12-31', val: 251 }),
              ],
            },
          },
        },
      },
    };
    mockApi.tryGetCompanyFacts.mockResolvedValue(successor);
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['interest_expense'],
    });
    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    const cal = output.cells.filter((c) => c.company === 'CALENDAR CO');
    expect(cal.map((c) => [c.period, c.value, c.tag, c.unit])).toEqual([
      ['CY2025', 251, 'InterestExpenseNonoperating', 'USD'],
      ['CY2023', 257, 'InterestExpense', 'USD'],
    ]);
    const text = blockText(result.content);
    expect(text).toContain('CY2023 = 257 USD | us-gaap:InterestExpense |');
    expect(text).toContain('CY2025 = 251 USD | us-gaap:InterestExpenseNonoperating |');
  });

  it('aligns on closed years only, leaving a 10-Q TTM frame out (#142)', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          PaymentsToAcquireProductiveAssets: {
            label: 'Capex',
            units: {
              USD: [
                fact({ frame: 'CY2025', start: '2025-01-01', end: '2025-12-31', val: 131_819 }),
                fact({
                  frame: 'CY2026',
                  start: '2025-07-01',
                  end: '2026-06-30',
                  filed: '2026-07-31',
                  form: '10-Q',
                  fp: 'Q2',
                  val: 173_028,
                }),
              ],
            },
          },
        },
      },
    } satisfies CompanyFactsResponse);
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['capex'],
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.periods).toEqual(['CY2025']);
    expect(output.cells.every((c) => c.form === '10-K' && c.value === 131_819)).toBe(true);
    expect(blockText(result.content)).not.toContain('CY2026');
  });

  describe('units (#146)', () => {
    /** One company's Revenues under the given unit keys, an annual frame per year. */
    const revenues = (units: Record<string, Array<{ year: number; filed?: string }>>) =>
      ({
        facts: {
          'us-gaap': {
            Revenues: {
              label: 'Revenues',
              units: Object.fromEntries(
                Object.entries(units).map(([key, years]) => [
                  key,
                  years.map(({ year, filed = '2025-02-01' }) =>
                    fact({ frame: `CY${year}`, end: `${year}-12-31`, val: year, filed }),
                  ),
                ]),
              ),
            },
          },
        },
      }) satisfies CompanyFactsResponse;
    const wire = (cal: CompanyFactsResponse, jun: CompanyFactsResponse) =>
      mockApi.tryGetCompanyFacts.mockImplementation((cik: string) =>
        cik === '0000789019' ? cal : jun,
      );
    const unitsCaveat = (caveats: readonly string[]) =>
      caveats.filter((c) => c.includes('more than one unit'));

    it('flags a concept whose unit differs between companies', async () => {
      wire(
        revenues({ USD: [{ year: 2024 }, { year: 2025 }] }),
        revenues({ EUR: [{ year: 2024 }, { year: 2025 }] }),
      );
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'JUN'],
        concepts: ['revenue'],
      });
      const output = compareCompaniesTool.output.parse(result.structuredContent);
      expect(unitsCaveat(output.caveats)).toEqual([
        "Concept 'revenue' resolved to more than one unit across these companies (USD, EUR). Values in different units are not directly comparable — each cell carries its own unit.",
      ]);
      expect(at(output.concepts).units).toEqual(['USD', 'EUR']);
    });

    it('reads each company in one unit, so a convenience translation raises no cross-company caveat', async () => {
      // JUN reports ZAR plus a USD translation of its two newest years, filed
      // later; CAL reports ZAR only. Frames compete within one unit, so JUN
      // reads ZAR throughout and both companies share one unit.
      wire(
        revenues({ ZAR: [{ year: 2023 }, { year: 2024 }, { year: 2025 }] }),
        revenues({
          ZAR: [{ year: 2023 }, { year: 2024 }, { year: 2025 }],
          USD: [
            { year: 2024, filed: '2026-03-01' },
            { year: 2025, filed: '2026-03-01' },
          ],
        }),
      );
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'JUN'],
        concepts: ['revenue'],
      });
      const output = compareCompaniesTool.output.parse(result.structuredContent);
      expect(new Set(output.cells.map((c) => c.unit))).toEqual(new Set(['ZAR']));
      expect(unitsCaveat(output.caveats)).toEqual([]);
      expect(at(output.concepts).units).toEqual(['ZAR']);
      expect(blockText(result.content)).not.toContain(' USD |');
    });
  });

  /**
   * One filer reaching a period the others have not takes the inline window, so
   * a company that reports the concept only for older periods has no value
   * inline (#144).
   */
  describe('a company whose values all sit outside the inline window (#144)', () => {
    /** June filer that has already filed a CY2026 annual report. */
    const aheadFiler: CompanyFactsResponse = {
      cik: 222222,
      entityName: 'AHEAD CO',
      facts: {
        'us-gaap': {
          Revenues: {
            label: 'Revenues',
            units: {
              USD: [2024, 2025, 2026].map((year) =>
                fact({ frame: `CY${year}`, end: `${year}-06-30`, val: year * 300 }),
              ),
            },
          },
        },
      },
    };

    beforeEach(() => {
      mockApi.resolveCik.mockImplementation(async (q: string) =>
        q === 'AHD'
          ? { cik: '0000222222', name: 'AHEAD CO', ticker: 'AHD' }
          : q === 'CAL'
            ? { cik: '0000789019', name: 'CALENDAR CO', ticker: 'CAL' }
            : { cik: '0000320193', name: 'JUNE CO', ticker: 'JUN' },
      );
      mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) =>
        cik === '0000222222' ? aheadFiler : cik === '0000789019' ? calendarFiler : juneFiler,
      );
    });

    // Characterization: the window and the gaps list as they stood before #144.
    it('fills the window from the filer that is ahead and lists no gap for the other', async () => {
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'AHD'],
        concepts: ['revenue'],
        periods: 1,
      });

      expect(result.isError).toBeFalsy();
      const output = compareCompaniesTool.output.parse(result.structuredContent);
      expect(output.periods).toEqual(['CY2026']);
      expect(output.cells.map((c) => [c.company, c.period])).toEqual([['AHEAD CO', 'CY2026']]);
      expect(output.gaps).toEqual([]);
      expect(output.companies.map((c) => c.name)).toEqual(['CALENDAR CO', 'AHEAD CO']);
    });

    /** Caveats naming companies whose values all sit outside the inline window. */
    const outsideWindow = (caveats: string[]) =>
      caveats.filter((c) => c.includes('no value inside the inline periods'));

    /** Stage a dataframe the way a successful registration does. */
    function stageDataframe() {
      const registerDataframe = vi.fn().mockResolvedValue({
        name: 'df_WINDOW_ROWS1',
        rowCount: 8,
        expiresAt: '2026-01-01T00:00:00.000Z',
      });
      vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);
      vi.mocked(toDatasetField).mockReturnValueOnce({
        name: 'df_WINDOW_ROWS1',
        row_count: 8,
        expires_at: '2026-01-01T00:00:00.000Z',
      });
    }

    it('names the company, the concept, its newest period, and the dataframe, on both surfaces', async () => {
      stageDataframe();
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'AHD'],
        concepts: ['revenue'],
        periods: 1,
      });

      const output = compareCompaniesTool.output.parse(result.structuredContent);
      const [caveat, ...rest] = outsideWindow(output.caveats);
      expect(rest).toEqual([]);
      expect(caveat).toBe(
        'revenue: no value inside the inline periods (CY2026) for CALENDAR CO (newest CY2025). It reports revenue for earlier periods only; those values are in dataframe df_WINDOW_ROWS1 — query it with secedgar_dataframe_query — or raise periods to bring them inline.',
      );
      // gaps keeps its meaning: no value in any period.
      expect(output.gaps).toEqual([]);
      expect(blockText(result.content)).toContain(`Caveat: ${caveat}`);
    });

    it('groups every out-of-window company under one caveat per concept', async () => {
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'JUN', 'AHD'],
        concepts: ['revenue', 'assets'],
        periods: 1,
      });

      const output = compareCompaniesTool.output.parse(result.structuredContent);
      const lines = outsideWindow(output.caveats);
      expect(lines).toHaveLength(2);
      const [revenue, assets] = lines;
      expect(revenue).toContain(
        'revenue: no value inside the inline periods (CY2026) for CALENDAR CO (newest CY2025), JUNE CO (newest CY2025). Each reports revenue for earlier periods only;',
      );
      expect(revenue).not.toContain('AHEAD CO');
      // Assets is instant: CALENDAR CO's CY2024Q4I snapshot aligns on CY2024.
      expect(assets).toContain(
        'assets: no value inside the inline periods (CY2026) for CALENDAR CO (newest CY2024).',
      );
      // A pair with no value in any period stays a gap and is not named again.
      expect(output.gaps.map((g) => [g.company, g.concept])).toEqual([
        ['JUNE CO', 'assets'],
        ['AHEAD CO', 'assets'],
      ]);
      expect(assets).not.toContain('JUNE CO');
      const text = blockText(result.content);
      for (const line of lines) expect(text).toContain(`Caveat: ${line}`);
    });

    it('names a company whose newest value is older than every period of a wider window', async () => {
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'AHD'],
        concepts: ['assets', 'revenue'],
        periods: 2,
      });

      const output = compareCompaniesTool.output.parse(result.structuredContent);
      expect(output.periods).toEqual(['CY2026', 'CY2025']);
      // CALENDAR CO's revenue reaches CY2025, inside the window; its assets stop at CY2024.
      expect(outsideWindow(output.caveats)).toEqual([
        expect.stringContaining(
          'assets: no value inside the inline periods (CY2026, CY2025) for CALENDAR CO (newest CY2024).',
        ),
      ]);
    });

    it('points at raising periods when no dataframe was staged', async () => {
      vi.mocked(getCanvasBridge).mockReturnValueOnce(undefined);
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'AHD'],
        concepts: ['revenue'],
        periods: 1,
      });

      const [caveat] = outsideWindow(
        compareCompaniesTool.output.parse(result.structuredContent).caveats,
      );
      expect(caveat).toContain('for CALENDAR CO (newest CY2025).');
      // periods (1) bounds this window, so narrowing the call would not widen it.
      expect(caveat).toContain('raise periods to bring those values inline');
      expect(caveat).not.toContain('narrow companies');
      expect(caveat).not.toContain('secedgar_dataframe');
    });

    it('points at narrowing the call when the cell ceiling, not periods, bounds the window', async () => {
      const years = Array.from({ length: 12 }, (_, i) => 2014 + i);
      const series = years.map((year) => fact({ frame: `CY${year}`, end: `${year}-12-31` }));
      const wideFiler: CompanyFactsResponse = {
        cik: 1,
        entityName: 'WIDE CO',
        facts: {
          'us-gaap': {
            Revenues: { label: 'Revenues', units: { USD: series } },
            NetIncomeLoss: { label: 'Net Income', units: { USD: series } },
          },
        },
      };
      const oldFiler: CompanyFactsResponse = {
        cik: 2,
        entityName: 'OLD CO',
        facts: {
          'us-gaap': {
            Revenues: {
              label: 'Revenues',
              units: {
                USD: [2013, 2014].map((year) => fact({ frame: `CY${year}`, end: `${year}-12-31` })),
              },
            },
          },
        },
      };
      mockApi.resolveCik.mockImplementation(async (q: string) => ({
        cik: String(q === 'OLD' ? 2 : 1 + Number(q.slice(1)) * 10).padStart(10, '0'),
        name: `CO ${q}`,
        ticker: q,
      }));
      mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) =>
        cik === '0000000002' ? oldFiler : wideFiler,
      );
      stageDataframe();

      const result = await runToolContract(compareCompaniesTool, {
        companies: [...Array.from({ length: 9 }, (_, i) => `T${i}`), 'OLD'],
        concepts: ['revenue', 'net_income'],
        periods: 12,
      });

      const output = compareCompaniesTool.output.parse(result.structuredContent);
      expect(output.periods).toEqual(['CY2025', 'CY2024', 'CY2023', 'CY2022', 'CY2021', 'CY2020']);
      expect(outsideWindow(output.caveats)).toEqual([
        'revenue: no value inside the inline periods (CY2025, CY2024, CY2023, CY2022, CY2021, CY2020) for CO OLD (newest CY2014). It reports revenue for earlier periods only; those values are in dataframe df_WINDOW_ROWS1 — query it with secedgar_dataframe_query — or narrow companies or concepts to bring them inline.',
      ]);
    });

    it('says nothing once every reporting company has a value inside the window', async () => {
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'AHD'],
        concepts: ['revenue'],
        periods: 2,
      });

      const output = compareCompaniesTool.output.parse(result.structuredContent);
      expect(output.periods).toEqual(['CY2026', 'CY2025']);
      expect(outsideWindow(output.caveats)).toEqual([]);
      expect(blockText(result.content)).not.toContain('no value inside the inline periods');
    });

    /**
     * Wide filers report every concept for CY2012–CY2025, so a year's position among the aligned
     * periods is 2025 − year; each `old` filer reports revenue alone, through its own year.
     */
    describe('offers an action only where it brings a value inline (#341)', () => {
      const TAGS = {
        revenue: 'Revenues',
        net_income: 'NetIncomeLoss',
        operating_income: 'OperatingIncomeLoss',
        gross_profit: 'GrossProfit',
        interest_expense: 'InterestExpense',
        tax_expense: 'IncomeTaxExpenseBenefit',
        rd_expense: 'ResearchAndDevelopmentExpense',
        sga_expense: 'SellingGeneralAndAdministrativeExpense',
      };

      const throughYear = (year: number, count: number) => ({
        label: 'Line',
        units: {
          USD: Array.from({ length: count }, (_, i) => calendarYear10K('acc', year - i, 1)),
        },
      });

      async function compare(call: {
        wide: number;
        old?: Record<string, number>;
        concepts: number;
        periods: number;
      }) {
        const concepts = Object.keys(TAGS).slice(0, call.concepts);
        const wide = Array.from({ length: call.wide }, (_, i) => `T${i}`);
        const old = Object.entries(call.old ?? {});
        const companies = [...wide, ...old.map(([name]) => name)];
        mockApi.resolveCik.mockImplementation(async (q: string) => ({
          cik: String(companies.indexOf(q) + 1).padStart(10, '0'),
          name: q,
          ticker: q,
        }));
        const everyLine = Object.fromEntries(
          Object.values(TAGS).map((tag) => [tag, throughYear(2025, 14)]),
        );
        mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) => {
          const [, year] = old[Number(cik) - 1 - wide.length] ?? [];
          return { facts: { 'us-gaap': year ? { Revenues: throughYear(year, 1) } : everyLine } };
        });

        const result = await runToolContract(compareCompaniesTool, {
          companies,
          concepts,
          periods: call.periods,
        });
        const output = compareCompaniesTool.output.parse(result.structuredContent);
        const caveats = outsideWindow(output.caveats);
        const text = allText(result);
        for (const caveat of caveats) expect(text).toContain(`Caveat: ${caveat}`);
        const { notice } = bag(result.structuredContent);
        return {
          inline: output.periods.length,
          /** Each caveat past the part naming who reports what. */
          advice: caveats.map((c) => c.replace(/^.*for earlier periods only; /, '')),
          /** The truncation notice past its count. */
          notice: String(notice).replace(/^Showing .*? aligned periods\. /, ''),
        };
      }

      const HISTORY = 'secedgar_get_financials returns each company’s full history of the concept.';
      const RAISE = 'raise periods to bring those values inline.';
      const NARROW = 'narrow companies or concepts to bring those values inline.';

      beforeEach(() => {
        vi.mocked(getCanvasBridge).mockReturnValue(undefined);
      });

      // 9 × 2 + 1 cells a year fit six years inline: `reach` is 6, or 12 with one wide filer.
      it.each([
        // wide filers, concepts, periods, the old filer's year; then periods inline, advice
        ['raise, the 12th period', 1, 1, 4, 2014, 4, RAISE],
        ['neither, the 13th', 1, 1, 4, 2013, 4, HISTORY],
        ['neither at the cap', 1, 1, 12, 2013, 12, HISTORY],
        ['raise, the last the ceiling holds', 9, 2, 3, 2020, 3, RAISE],
        ['neither, past the ceiling', 9, 2, 3, 2019, 3, HISTORY],
        ['narrow, the last of periods', 9, 2, 9, 2017, 6, NARROW],
        ['neither, past periods', 9, 2, 9, 2016, 6, HISTORY],
        ['neither, the ceiling at periods', 9, 2, 6, 2019, 6, HISTORY],
      ])('offers %s', async (_case, wide, concepts, periods, year, inline, advice) => {
        const result = await compare({ wide, concepts, periods, old: { OLD: year } });
        expect(result.inline).toBe(inline);
        expect(result.advice).toEqual([advice]);
      });

      it('names the companies the action reaches when it misses others', async () => {
        const old = { NEAR: 2016, FAR: 2010, MID: 2015 };
        const call = { wide: 1, old, concepts: 1, periods: 4 };
        expect((await compare(call)).advice).toEqual([
          'raise periods to bring the values of NEAR and MID inline; secedgar_get_financials returns the full history of the concept for the rest.',
        ]);

        stageDataframe();
        expect((await compare(call)).advice).toEqual([
          'those values are in dataframe df_WINDOW_ROWS1 — query it with secedgar_dataframe_query — or raise periods to bring the values of NEAR and MID inline.',
        ]);
      });

      it('points at the dataframe alone when no action reaches the company', async () => {
        stageDataframe();
        const { advice } = await compare({ wide: 1, old: { OLD: 2010 }, concepts: 1, periods: 4 });
        expect(advice).toEqual([
          'those values are in dataframe df_WINDOW_ROWS1 — query it with secedgar_dataframe_query.',
        ]);
      });

      it('says neither action alone adds a period when the ceiling stops the window at periods', async () => {
        // 80 cells a year, so the second year already passes the ceiling.
        const result = await compare({ wide: 10, concepts: 8, periods: 1 });
        expect(result).toEqual({
          inline: 1,
          advice: [],
          notice:
            'Narrow companies or concepts and raise periods (up to 12) to fit more periods inline; neither alone adds one.',
        });
      });
    });
  });

  it('aligns point-in-time concepts onto the same period keys as duration ones', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['assets'],
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    const assets = result.cells.find((c) => c.concept === 'assets' && c.period === 'CY2024');
    // The instant frame is preserved alongside the aligned calendar-year key.
    expect(assets?.frame).toBe('CY2024Q4I');
    expect(assets?.period).toBe('CY2024');
  });

  it('caps the inline matrix at periods and registers the full series to the dataframe', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_AAAAA_BBBBB',
      rowCount: 99,
      expiresAt: '2026-01-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_AAAAA_BBBBB',
      row_count: 99,
      expires_at: '2026-01-01T00:00:00.000Z',
    });

    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
      periods: 2,
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    expect(result.periods).toHaveLength(2);
    expect(result.cells.every((c) => result.periods.includes(c.period))).toBe(true);
    // The dataframe holds every aligned period, not just the inline window.
    const { rows } = at(registerDataframe.mock.calls, 0)[1];
    expect(new Set(rows.map((r: { period: string }) => r.period)).size).toBeGreaterThan(2);
    expect(result.dataset?.name).toBe('df_AAAAA_BBBBB');

    // The dropped periods are only reachable through the dataframe, so the
    // truncation guidance carries the describe-then-query pointer (#104).
    const enrichment = getEnrichment(ctx);
    const notice = String(enrichment.notice);
    expect(enrichment.truncated).toBe(true);
    expect(notice).toContain('df_AAAAA_BBBBB');
    expect(notice).toContain('secedgar_dataframe_describe');
    expect(notice).toContain('secedgar_dataframe_query');
    expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
  });

  describe('staged-dataframe pointer (#104)', () => {
    /** Stage a dataframe the way a successful registration does. */
    function stageDataframe(rowCount = 12) {
      const registerDataframe = vi.fn().mockResolvedValue({
        name: 'df_AAAAA_BBBBB',
        rowCount,
        expiresAt: '2026-01-01T00:00:00.000Z',
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
      vi.mocked(toDatasetField).mockReturnValue({
        name: 'df_AAAAA_BBBBB',
        row_count: rowCount,
        expires_at: '2026-01-01T00:00:00.000Z',
      });
    }

    it('points at the staged dataframe even when every aligned period fit inline', async () => {
      stageDataframe();
      const ctx = createMockContext({ errors: compareCompaniesTool.errors });
      const input = compareCompaniesTool.input.parse({
        companies: ['CAL', 'JUN'],
        concepts: ['revenue'],
        periods: 12,
      });
      await compareCompaniesTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBeUndefined();
      expect(String(enrichment.notice)).toContain('secedgar_dataframe_describe');
    });

    it('reaches both structuredContent and content[] through the real tool pipeline', async () => {
      // Without `notice` declared in the enrichment block the framework strips
      // it from the effective output and the pointer never leaves the handler.
      stageDataframe();
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'JUN'],
        concepts: ['revenue'],
        periods: 2,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { notice?: string };
      expect(structured.notice).toContain('secedgar_dataframe_describe');
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('secedgar_dataframe_describe');
    });

    it('promises no pointer when the canvas is unavailable', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(undefined);
      const ctx = createMockContext({ errors: compareCompaniesTool.errors });
      const input = compareCompaniesTool.input.parse({
        companies: ['CAL', 'JUN'],
        concepts: ['revenue'],
        periods: 2,
      });
      const result = await compareCompaniesTool.handler(input, ctx);

      expect(result.dataset).toBeUndefined();
      expect(String(getEnrichment(ctx).notice)).not.toContain('secedgar_dataframe_describe');
    });
  });

  describe('truncation guidance without a canvas', () => {
    /** Ten filers x two concepts x twelve years: 240 cells, past the inline ceiling. */
    function wireWideFilers() {
      const years = Array.from({ length: 12 }, (_, i) => 2014 + i);
      const series = years.map((year) => fact({ frame: `CY${year}`, end: `${year}-12-31` }));
      mockApi.resolveCik.mockImplementation((q: string) => ({
        cik: String(q).padStart(10, '0'),
        name: `CO ${q}`,
        ticker: q,
      }));
      mockApi.tryGetCompanyFacts.mockResolvedValue({
        cik: 1,
        entityName: 'WIDE CO',
        facts: {
          'us-gaap': {
            Revenues: { label: 'Revenues', units: { USD: series } },
            NetIncomeLoss: { label: 'Net Income', units: { USD: series } },
          },
        },
      });
    }

    it('tells the caller to raise periods when periods is what bounds the window', async () => {
      vi.mocked(getCanvasBridge).mockReturnValueOnce(undefined);
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['CAL', 'JUN'],
        concepts: ['revenue'],
        periods: 2,
      });

      const output = compareCompaniesTool.output.parse(result.structuredContent);
      expect(output.periods).toEqual(['CY2025', 'CY2024']);
      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toBe(
        'Showing the 2 most-recent of 5 aligned periods. Raise periods (up to 12) to fit more periods inline.',
      );
      // The notice renders in the enrichment trailer, a block after format()'s.
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain(notice);
    });

    it('tells the caller to narrow companies or concepts when the cell ceiling bounds it', async () => {
      wireWideFilers();
      vi.mocked(getCanvasBridge).mockReturnValueOnce(undefined);
      const ctx = createMockContext({ errors: compareCompaniesTool.errors });
      const input = compareCompaniesTool.input.parse({
        companies: Array.from({ length: 10 }, (_, i) => `T${i}`),
        concepts: ['revenue', 'net_income'],
        periods: 12,
      });
      const result = await compareCompaniesTool.handler(input, ctx);

      expect(result.periods).toHaveLength(6);
      expect(String(getEnrichment(ctx).notice)).toBe(
        'Showing the 6 most-recent of 12 aligned periods. Narrow companies or concepts to fit more periods inline.',
      );
    });

    it('points at secedgar_get_financials once periods is already at its cap', async () => {
      const years = Array.from({ length: 14 }, (_, i) => 2012 + i);
      mockApi.tryGetCompanyFacts.mockResolvedValue({
        cik: 1,
        entityName: 'LONG CO',
        facts: {
          'us-gaap': {
            Revenues: {
              label: 'Revenues',
              units: {
                USD: years.map((year) => fact({ frame: `CY${year}`, end: `${year}-12-31` })),
              },
            },
          },
        },
      });
      vi.mocked(getCanvasBridge).mockReturnValueOnce(undefined);
      const ctx = createMockContext({ errors: compareCompaniesTool.errors });
      const input = compareCompaniesTool.input.parse({
        companies: ['CAL', 'JUN'],
        concepts: ['revenue'],
        periods: 12,
      });
      const result = await compareCompaniesTool.handler(input, ctx);

      expect(result.periods).toHaveLength(12);
      expect(String(getEnrichment(ctx).notice)).toBe(
        'Showing the 12 most-recent of 14 aligned periods. 12 is the most periods the inline matrix shows; secedgar_get_financials returns one company’s full history of a concept.',
      );
    });
  });

  // periods above 12 is served at 12 while EDGAR_CLAMP_OVERSIZED_LIMITS is on; the mechanism
  // is tabled in tests/mcp-server/tools/limit-clamp.test.ts (#197).
  describe('periods above the 12 cap (#197)', () => {
    const args = { companies: ['CAL', 'JUN'], concepts: ['revenue'] };

    beforeEach(() => {
      const years = Array.from({ length: 14 }, (_, i) => 2012 + i);
      mockApi.tryGetCompanyFacts.mockResolvedValue({
        cik: 1,
        entityName: 'LONG CO',
        facts: {
          'us-gaap': {
            Revenues: {
              label: 'Revenues',
              units: {
                USD: years.map((year) => fact({ frame: `CY${year}`, end: `${year}-12-31` })),
              },
            },
          },
        },
      });
    });

    it('answers periods 13 exactly as periods 12, cap and widening guidance included', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(undefined);
      const at12 = await runToolContract(compareCompaniesTool, { ...args, periods: 12 });
      const at13 = await runToolContract(compareCompaniesTool, { ...args, periods: 13 });

      expect(at13).toEqual(at12);
      expect(at13.structuredContent).toMatchObject({ cap: 12, shown: 12 });
      expect(String((at13.structuredContent as { notice?: string }).notice)).toContain(
        '12 is the most periods the inline matrix shows',
      );
    });

    it('answers periods 13 exactly as periods 12 when the series is staged as a dataframe', async () => {
      const registerDataframe = vi.fn().mockResolvedValue({
        name: 'df_PERIO_CLAMP',
        rowCount: 28,
        expiresAt: '2026-11-01T00:00:00.000Z',
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
      vi.mocked(toDatasetField).mockReturnValue({
        name: 'df_PERIO_CLAMP',
        row_count: 28,
        expires_at: '2026-11-01T00:00:00.000Z',
      });

      const at12 = await runToolContract(compareCompaniesTool, { ...args, periods: 12 });
      const at13 = await runToolContract(compareCompaniesTool, { ...args, periods: 13 });

      expect(registerDataframe).toHaveBeenCalledTimes(2);
      expect(registerDataframe.mock.calls[1]?.[1]).toEqual(registerDataframe.mock.calls[0]?.[1]);
      expect(at13).toEqual(at12);
    });

    it('advertises 1000 as the maximum with the switch on and 12 with it off, which rejects 13', async () => {
      const maximum = (clampOversizedLimits: boolean) => {
        const def = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits }).find(
          (d) => d.name === 'secedgar_compare_companies',
        );
        return (z.toJSONSchema(def!.input, { io: 'input' }) as any).properties.periods.maximum;
      };
      expect(maximum(true)).toBe(1000);
      expect(maximum(false)).toBe(12);

      const off = createCompareCompaniesTool({ clampOversizedLimits: false });
      const rejected = await runToolContract(off, { ...args, periods: 13 });
      expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
    });
  });

  // A list past its cap is answered up to the cap while EDGAR_CLAMP_OVERSIZED_LIMITS is
  // on; switched off, the cap is the list's maximum, as before (#201).
  it.each([
    // [switch, companies, concepts, accepted]
    [true, 1, 1, false],
    [true, 2, 0, false],
    [true, 11, 9, true],
    [true, 100, 100, true],
    [true, 101, 1, false],
    [true, 2, 101, false],
    [false, 10, 8, true],
    [false, 11, 1, false],
    [false, 2, 9, false],
    [false, 101, 1, false],
  ])(
    'switch %s: %i companies and %i concepts accepted is %s',
    (clampOversizedLimits, companies, concepts, accepted) => {
      const input = {
        companies: Array.from({ length: companies }, (_, i) => `T${i}`),
        concepts: Array.from({ length: concepts }, (_, i) => `C${i}`),
      };
      expect(
        createCompareCompaniesTool({ clampOversizedLimits }).input.safeParse(input).success,
      ).toBe(accepted);
    },
  );

  it('switched off, rejects an 11th company before resolving any', async () => {
    const off = createCompareCompaniesTool({ clampOversizedLimits: false });
    const rejected = await runToolContract(off, {
      companies: Array.from({ length: 11 }, (_, i) => `T${i}`),
      concepts: ['revenue'],
    });

    expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  it('proceeds with the resolvable companies and reports the rest per company', async () => {
    mockApi.resolveCik.mockImplementation((q: string) => {
      if (q === 'CAL') return { cik: '0000789019', name: 'CALENDAR CO', ticker: 'CAL' };
      if (q === 'NOPE') return [];
      return [
        { cik: '0000000001', name: 'Ambiguous One' },
        { cik: '0000000002', name: 'Ambiguous Two' },
      ];
    });

    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'NOPE', 'AMBIG'],
      concepts: ['revenue'],
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    expect(result.companies.map((c) => c.input)).toEqual(['CAL']);
    expect(result.failed_companies.map((f) => f.reason).sort()).toEqual(['ambiguous', 'not_found']);
    expect(result.cells.length).toBeGreaterThan(0);
  });

  it('reports a filer with no XBRL facts as a per-company failure', async () => {
    mockApi.tryGetCompanyFacts.mockImplementation((cik: string) =>
      cik === '0000789019' ? calendarFiler : null,
    );

    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    expect(result.failed_companies).toEqual([
      expect.objectContaining({ input: 'JUN', reason: 'no_company_facts' }),
    ]);
    expect(result.companies).toHaveLength(1);
  });

  it('throws no_companies_resolved only when every input fails', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['NOPE', 'ALSONOPE'],
      concepts: ['revenue'],
    });

    await expect(compareCompaniesTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_companies_resolved' },
    });
  });

  it('throws no_comparable_data when nobody reports any requested concept', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['goodwill'],
    });

    await expect(compareCompaniesTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_comparable_data' },
    });
  });

  it('says plainly that nobody reports the concept when no snapshot was left out', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['goodwill'],
    });

    const error = wireError(result);
    expect(error.message).toBe(
      'None of the 2 resolved companies report any of the requested concepts for annual periods.',
    );
    expect(bag(error.data.recovery).hint).toBe(
      'Switch period_type, or discover reported concept names with secedgar_search_concepts.',
    );
  });

  it('describes annual alignment on fiscal years, not calendar periods', () => {
    expect(compareCompaniesTool.description).toMatch(
      /^Compare 2-10 named companies across 1-8 XBRL concepts, aligned on fiscal years \(annual\) or calendar quarters \(quarterly\)\. /,
    );
    expect(compareCompaniesTool.description).not.toContain('aligned on calendar periods');
  });

  it('records a company-concept pair with no data as a gap, never as a value', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'assets'],
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    // JUNE CO reports no Assets tag at all.
    expect(result.gaps).toContainEqual(
      expect.objectContaining({ company: 'JUNE CO', concept: 'assets', tags_tried: ['Assets'] }),
    );
    expect(result.cells.some((c) => c.company === 'JUNE CO' && c.concept === 'assets')).toBe(false);
  });

  it('flags period ends that differ inside one aligned period', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    // Dates come from the newest aligned period, so they are the cut-offs actually
    // being compared — not a year end inferred from whichever cell came first.
    const mix = result.caveats.find((c) => c.includes('Period ends differ inside CY2025'));
    expect(mix).toContain('CALENDAR CO ends 2025-12-31');
    expect(mix).toContain('JUNE CO ends 2025-06-30');
  });

  describe('quarters SEC gives no frame (#332, #358)', () => {
    async function compare(tickers: string[], concepts: string[], periods = 4) {
      const names: Record<string, [string, string]> = {
        COST: ['0000909832', 'COSTCO WHOLESALE CORP /NEW'],
        MSFT: ['0000789019', 'MICROSOFT CORP'],
        XOM: ['0002115436', 'ExxonMobil Holdings Corp'],
      };
      wireFilers(
        Object.fromEntries(
          tickers.map((ticker) => {
            const [cik, name] = names[ticker] ?? ['', ''];
            return [ticker, { cik, name, facts: recordedFacts(ticker) }];
          }),
        ),
      );
      const result = await runToolContract(compareCompaniesTool, {
        companies: tickers,
        concepts,
        period_type: 'quarterly',
        periods,
      });
      return {
        output: compareCompaniesTool.output.parse(result.structuredContent),
        text: readCommonMark(blockText(result.content)),
      };
    }

    it('aligns a derived quarter on its calendar quarter and marks the cell', async () => {
      const { output, text } = await compare(['MSFT', 'COST'], ['revenue']);
      const cell = output.cells.find((c) => c.cik === '0000789019' && c.period === 'CY2026Q2');

      expect(cell).toMatchObject({ value: 90_007e6, form: '10-K', frame: 'CY2026Q2' });
      expect(cell?.derived_from?.map((d) => d.value)).toEqual([331_839e6, 241_832e6]);
      expect(output.cells.filter((c) => c.derived_from).map((c) => [c.cik, c.period])).toEqual([
        ['0000789019', 'CY2026Q2'],
        ['0000909832', 'CY2026Q3'],
      ]);
      expect(text).toContain('CY2026Q2 = 90007000000 USD | derived, not reported: 331839000000 ');
    });

    it('names the concepts a gap covers, and the company alone when it covers every one', async () => {
      const gap =
        "SEC's XBRL data holds no quarterly value for 2026-04-01 to 2026-06-30. The quarters of eps_diluted do not add up to the year";
      const starts = async (concepts: string[]) =>
        (await compare(['MSFT', 'COST'], concepts)).output.caveats
          .filter((c) => c.includes('no quarterly value'))
          .map((c) => c.slice(0, c.indexOf(', so')));

      expect(await starts(['revenue', 'eps_diluted'])).toEqual([
        `MICROSOFT CORP / eps_diluted: ${gap}`,
      ]);
      expect(await starts(['eps_diluted'])).toEqual([`MICROSOFT CORP: ${gap}`]);
    });

    it('names a reported quarter that has no calendar quarter of its own to sit in', async () => {
      const { output } = await compare(['MSFT', 'COST'], ['revenue'], 5);
      expect(output.caveats).toContain(
        'COSTCO WHOLESALE CORP /NEW: the matrix has no cell for 2025-11-24 to 2026-02-15, because another of its quarters ends nearer that calendar quarter. secedgar_get_financials with period_type: "quarterly" returns every quarter.',
      );
    });

    it('says that a new registrant has filed no annual report (#359)', async () => {
      const { output } = await compare(['MSFT', 'XOM'], ['revenue']);
      expect(output.caveats).toContain(
        "ExxonMobil Holdings Corp: This registrant (CIK 0002115436) has no annual report in SEC's XBRL data, so only the periods its quarterly reports cover are here.",
      );
      expect(output.caveats.some((c) => c.startsWith('MICROSOFT CORP: This registrant'))).toBe(
        false,
      );
    });

    it('deduplicates earlier-holder reading on ticker lookup, carries it on CIK/name lookup, and keeps distinct readings (#359)', async () => {
      const earlierHolderReading =
        "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file";
      const msftFacts = recordedFacts('MSFT');
      const xomFacts = recordedFacts('XOM');
      mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) =>
        cik === '0000789019' ? msftFacts : xomFacts,
      );

      // Ticker lookup: standalone reading removed, prefixed newRegistrantCaveat carries it once.
      mockApi.resolveCik.mockImplementation(async (q: string) =>
        q === 'MSFT'
          ? { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' }
          : {
              cik: '0002115436',
              earlierHolderCik: '0000034088',
              earlierHolderReading,
              name: 'ExxonMobil Holdings Corp',
              reading: earlierHolderReading,
              ticker: 'XOM',
            },
      );
      const byTicker = compareCompaniesTool.output.parse(
        (
          await runToolContract(compareCompaniesTool, {
            companies: ['MSFT', 'XOM'],
            concepts: ['revenue'],
            period_type: 'quarterly',
            periods: 4,
          })
        ).structuredContent,
      );
      expect(byTicker.caveats).not.toContain(earlierHolderReading);
      expect(byTicker.caveats).toContain(
        `ExxonMobil Holdings Corp: This registrant (CIK 0002115436) has no annual report in SEC's XBRL data, so only the periods its quarterly reports cover are here. ${earlierHolderReading}. If that is the same company before a reorganization, its earlier periods are under that CIK: retry with company: "0000034088".`,
      );

      // CIK/name lookup: reading absent, earlierHolderCik + earlierHolderReading present.
      mockApi.resolveCik.mockImplementation(async (q: string) =>
        q === 'MSFT'
          ? { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' }
          : {
              cik: '0002115436',
              earlierHolderCik: '0000034088',
              earlierHolderReading,
              name: 'ExxonMobil Holdings Corp',
              ticker: 'XOM',
            },
      );
      const byCik = compareCompaniesTool.output.parse(
        (
          await runToolContract(compareCompaniesTool, {
            companies: ['MSFT', '0002115436'],
            concepts: ['revenue'],
            period_type: 'quarterly',
            periods: 4,
          })
        ).structuredContent,
      );
      expect(byCik.caveats).toContain(
        `ExxonMobil Holdings Corp: This registrant (CIK 0002115436) has no annual report in SEC's XBRL data, so only the periods its quarterly reports cover are here. ${earlierHolderReading}. If that is the same company before a reorganization, its earlier periods are under that CIK: retry with company: "0000034088".`,
      );

      // Distinct non-earlier-holder reading on a new registrant stays in caveats alongside the new-registrant caveat.
      const venueReading = 'XOM.N read as XOM (ExxonMobil Holdings Corp)';
      mockApi.resolveCik.mockImplementation(async (q: string) =>
        q === 'MSFT'
          ? { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' }
          : {
              cik: '0002115436',
              earlierHolderCik: '0000034088',
              earlierHolderReading,
              name: 'ExxonMobil Holdings Corp',
              reading: venueReading,
              ticker: 'XOM',
            },
      );
      const distinct = compareCompaniesTool.output.parse(
        (
          await runToolContract(compareCompaniesTool, {
            companies: ['MSFT', 'XOM.N'],
            concepts: ['revenue'],
            period_type: 'quarterly',
            periods: 4,
          })
        ).structuredContent,
      );
      expect(distinct.caveats).toContain(venueReading);
      expect(distinct.caveats.some((c) => c.includes('retry with company: "0000034088"'))).toBe(
        true,
      );
    });

    it('emits accurate annual-mode caveat with quarterly retry hint and deduplicates earlier-holder reading under period_type annual (#359)', async () => {
      const earlierHolderReading =
        "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file";
      const msftFacts = recordedFacts('MSFT');
      const xomFacts = recordedFacts('XOM');
      mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) =>
        cik === '0000789019' ? msftFacts : xomFacts,
      );

      // Ticker lookup with earlier holder under period_type: annual
      mockApi.resolveCik.mockImplementation(async (q: string) =>
        q === 'MSFT'
          ? { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' }
          : {
              cik: '0002115436',
              earlierHolderCik: '0000034088',
              earlierHolderReading,
              name: 'ExxonMobil Holdings Corp',
              reading: earlierHolderReading,
              ticker: 'XOM',
            },
      );
      const withHintRes = await runToolContract(compareCompaniesTool, {
        companies: ['MSFT', 'XOM'],
        concepts: ['revenue'],
        period_type: 'annual',
        periods: 4,
      });
      const withHintOut = compareCompaniesTool.output.parse(withHintRes.structuredContent);
      const expectedWithHint = `ExxonMobil Holdings Corp: This registrant (CIK 0002115436) has no annual report in SEC's XBRL data, so no annual values are here — retry with period_type: "quarterly". ${earlierHolderReading}. If that is the same company before a reorganization, its earlier periods are under that CIK: retry with company: "0000034088".`;
      expect(withHintOut.caveats).not.toContain(earlierHolderReading);
      expect(withHintOut.caveats).toContain(expectedWithHint);
      expect(readCommonMark(blockText(withHintRes.content))).toContain(
        `Caveat: ${expectedWithHint}`,
      );

      // Without earlier holder under period_type: annual
      mockApi.resolveCik.mockImplementation(async (q: string) =>
        q === 'MSFT'
          ? { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' }
          : { cik: '0002115436', name: 'ExxonMobil Holdings Corp', ticker: 'RIPO' },
      );
      const noHintOut = compareCompaniesTool.output.parse(
        (
          await runToolContract(compareCompaniesTool, {
            companies: ['MSFT', 'RIPO'],
            concepts: ['revenue'],
            period_type: 'annual',
            periods: 4,
          })
        ).structuredContent,
      );
      expect(noHintOut.caveats).toContain(
        `ExxonMobil Holdings Corp: This registrant (CIK 0002115436) has no annual report in SEC's XBRL data, so no annual values are here — retry with period_type: "quarterly".`,
      );
    });

    it('stages operand date ranges on derived dataframe rows (#358)', async () => {
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_AAAAA_BBBBB',
        rowCount: 10,
        expiresAt: '2027-01-01T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);
      vi.mocked(toDatasetField).mockReturnValue({
        name: 'df_AAAAA_BBBBB',
        row_count: 10,
        expires_at: '2027-01-01T00:00:00.000Z',
      });

      await compare(['MSFT', 'COST'], ['revenue']);

      const rows = at(registerDataframe.mock.calls, 0)[1].rows as Array<Record<string, unknown>>;
      const derivedRow = rows.find((r) => r.cik === '0000789019' && r.period === 'CY2026Q2');
      expect(derivedRow).toMatchObject({
        derived: true,
        derived_from_value: 331_839e6,
        derived_from_start: '2025-07-01',
        derived_from_end: '2026-06-30',
        derived_from_accession: '0001193125-26-323660',
        derived_less_value: 241_832e6,
        derived_less_start: '2025-07-01',
        derived_less_end: '2026-03-31',
        derived_less_accession: '0001193125-26-191507',
      });
      const reportedRow = rows.find((r) => r.cik === '0000789019' && r.period === 'CY2026Q3');
      expect(reportedRow).toMatchObject({
        derived: false,
        derived_from_value: null,
        derived_from_start: null,
        derived_from_end: null,
        derived_from_accession: null,
        derived_less_value: null,
        derived_less_start: null,
        derived_less_end: null,
        derived_less_accession: null,
      });
    });
  });

  it('omits the period-end caveat when the filers close on the same date', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(calendarFiler);
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    expect(result.caveats.some((c) => c.includes('Period ends differ'))).toBe(false);
  });

  /**
   * One company's series stopping years back sits next to current values from
   * the others, and the spread reads as a business fact unless the gap is named.
   */
  describe('stopped-series staleness caveat (#102)', () => {
    /** Reports revenue through CY2025 but stopped tagging assets after CY2021. */
    const laggingFiler: CompanyFactsResponse = {
      cik: 111111,
      entityName: 'LAGGING CO',
      facts: {
        'us-gaap': {
          Revenues: {
            label: 'Revenues',
            units: {
              USD: [2021, 2022, 2023, 2024, 2025].map((year) => calendarYear10K('lag', year, year)),
            },
          },
          Assets: {
            label: 'Total Assets',
            units: { USD: [fact({ frame: 'CY2021Q4I', end: '2021-12-31', val: 42 })] },
          },
        },
      },
    };

    beforeEach(() => {
      mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) =>
        cik === '0000111111' ? laggingFiler : calendarFiler,
      );
      mockApi.resolveCik.mockImplementation(async (input: string) =>
        input === 'LAG'
          ? { cik: '0000111111', name: 'LAGGING CO' }
          : { cik: '0000789019', name: 'CALENDAR CO' },
      );
    });

    it('names the company and concept whose series stopped', async () => {
      const ctx = createMockContext({ errors: compareCompaniesTool.errors });
      const input = compareCompaniesTool.input.parse({
        companies: ['CAL', 'LAG'],
        concepts: ['assets'],
      });
      const result = await compareCompaniesTool.handler(input, ctx);

      const stale = result.caveats.find((c) => c.startsWith('LAGGING CO / assets: '));
      expect(stale).toBeDefined();
      expect(stale).toContain('4.0 years');
      expect(result.caveats.some((c) => c.startsWith('CALENDAR CO / assets: '))).toBe(false);
    });

    it('measures against the filer’s whole catalog, not just the requested concepts', async () => {
      // With only `assets` requested, a reference drawn from the request would
      // compare that series against itself and never report it.
      const ctx = createMockContext({ errors: compareCompaniesTool.errors });
      const input = compareCompaniesTool.input.parse({
        companies: ['CAL', 'LAG'],
        concepts: ['assets'],
      });
      const result = await compareCompaniesTool.handler(input, ctx);

      expect(
        result.caveats.some((c) =>
          c.includes('the newest period this filer reports (ending 2025-12-31)'),
        ),
      ).toBe(true);
    });
  });

  describe('related-tag pointer from the payload in hand (#258)', () => {
    const profitLoss = (facts: CompanyConceptUnit[]) => ({
      label: 'Net Income (Loss), Including Portion Attributable to Noncontrolling Interest',
      units: { USD: facts },
    });
    const year = (y: number, val: number) =>
      fact({ frame: `CY${y}`, start: `${y}-01-01`, end: `${y}-12-31`, val });
    const q2 = fact({
      frame: 'CY2026Q2',
      start: '2026-04-01',
      end: '2026-06-30',
      form: '10-Q',
      fp: 'Q2',
      val: 4_965,
    });
    /** Broadcom's shape: net income moved from NetIncomeLoss to ProfitLoss after CY2024. */
    const movedFiler: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          NetIncomeLoss: {
            label: 'Net Income (Loss)',
            units: { USD: [year(2023, 14), year(2024, 5)] },
          },
          ProfitLoss: profitLoss([year(2023, 14), year(2024, 5), year(2025, 23), q2]),
        },
      },
    };
    /** Illinois Tool Works' shape: ProfitLoss only. */
    const totalOnlyFiler: CompanyFactsResponse = {
      facts: { 'us-gaap': { ProfitLoss: profitLoss([year(2024, 3), year(2025, 3), q2]) } },
    };
    const tail =
      'ProfitLoss has a different definition and is never substituted for this concept: Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total. Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it (period_type "quarterly" reaches CY2026Q2).';

    beforeEach(() => {
      const filers = new Map([
        ['MOV', { cik: '0001730168', name: 'MOVED CO', facts: movedFiler }],
        ['TOT', { cik: '0000049826', name: 'TOTAL CO', facts: totalOnlyFiler }],
      ]);
      mockApi.resolveCik.mockImplementation(async (q: string) => filers.get(q));
      mockApi.tryGetCompanyFacts.mockImplementation(
        async (cik: string) => [...filers.values()].find((f) => f.cik === cik)?.facts,
      );
    });

    it('names ProfitLoss on the line that stopped and on the gap, from companyfacts alone, on both surfaces', async () => {
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['MOV', 'TOT'],
        concepts: ['net_income'],
        periods: 2,
      });

      const stopped = `MOVED CO / net_income: This series ends at CY2024 (period ending 2024-12-31), but this filer reports ProfitLoss through CY2026Q2 (period ending 2026-06-30). ${tail}`;
      const gap = `TOTAL CO / net_income: None of this concept’s tags carries a standard-period value for this filer, but it reports ProfitLoss through CY2026Q2 (period ending 2026-06-30). ${tail}`;
      const { caveats } = result.structuredContent as { caveats: string[] };
      expect(caveats.filter((c) => c.includes('different definition'))).toEqual([stopped, gap]);
      const text = blockText(result.content);
      expect(text).toContain(`\nCaveat: ${escapeMarkdownInline(stopped)}`);
      expect(text).toContain(`\nCaveat: ${escapeMarkdownInline(gap)}`);
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(2);
    });

    it('names nothing under ifrs-full', async () => {
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['MOV', 'TOT'],
        concepts: ['net_income'],
        taxonomy: 'ifrs-full',
      });

      expect(blockText(result.content)).not.toContain('different definition');
    });
  });

  it('shrinks the inline window when the cell count would overflow the response', async () => {
    // 10 companies x 2 concepts x 12 periods is 240 cells — past what one response
    // can usefully carry, so the window drops older periods and discloses the drop.
    const years = Array.from({ length: 12 }, (_, i) => 2014 + i);
    const wideFiler: CompanyFactsResponse = {
      cik: 1,
      entityName: 'WIDE CO',
      facts: {
        'us-gaap': {
          Revenues: {
            label: 'Revenues',
            units: {
              USD: years.map((year) => fact({ frame: `CY${year}`, end: `${year}-12-31` })),
            },
          },
          NetIncomeLoss: {
            label: 'Net Income',
            units: {
              USD: years.map((year) => fact({ frame: `CY${year}`, end: `${year}-12-31` })),
            },
          },
        },
      },
    };
    mockApi.resolveCik.mockImplementation((q: string) => ({
      cik: String(q).padStart(10, '0'),
      name: `CO ${q}`,
      ticker: q,
    }));
    mockApi.tryGetCompanyFacts.mockResolvedValue(wideFiler);

    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: Array.from({ length: 10 }, (_, i) => `T${i}`),
      concepts: ['revenue', 'net_income'],
      periods: 12,
    });
    const result = await compareCompaniesTool.handler(input, ctx);

    expect(result.periods.length).toBeLessThan(12);
    expect(result.cells.length).toBeLessThanOrEqual(120);
    expect(result.cells.every((c) => result.periods.includes(c.period))).toBe(true);
  });

  it('renders every cell with its own provenance into the text surface', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
      periods: 1,
    });
    const result = await compareCompaniesTool.handler(input, ctx);
    const text = blockText(compareCompaniesTool.format!(result));

    expect(text).toContain('CALENDAR CO');
    expect(text).toContain('JUNE CO');
    expect(text).toContain('CY2025 = ');
    expect(text).toContain('us-gaap:Revenues');
  });
});

/**
 * An ambiguous input's failed_companies message lists the first 10 candidates and, when there
 * are more, the sentence saying so, adding no field (#229). The wording is tabled in
 * tests/mcp-server/tools/ambiguous-matches.test.ts.
 */
describe('an ambiguous company in failed_companies (#229)', () => {
  const companies = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      cik: String(i).padStart(10, '0'),
      name: `American ${i}`,
      ticker: `A${i}`,
    }));
  const listed = (n: number) =>
    companies(n)
      .map((c) => `${c.cik} ${c.name} (${c.ticker})`)
      .join(', ');
  const RETRY = 'Retry with one of these tickers or 10-digit CIKs.';
  /** `CAL` resolves; `American` resolves to `n` candidates. */
  const call = async (n: number) => {
    mockApi.resolveCik.mockImplementation((q: string) =>
      q === 'CAL' ? { cik: '0000789019', name: 'CALENDAR CO', ticker: 'CAL' } : companies(n),
    );
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'American'],
      concepts: ['revenue'],
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    return { output, text: readCommonMark(blockText(result.content)) };
  };

  it('lists a complete list whole, with no sentence', async () => {
    const { output, text } = await call(2);

    const message = `'American' matches multiple companies: ${listed(2)}. ${RETRY}`;
    expect(output.failed_companies).toEqual([{ input: 'American', reason: 'ambiguous', message }]);
    expect(text).toContain(`Excluded: American (ambiguous) — ${message}\n`);
  });

  it('lists 10 of 15 and ends the message with the Showing sentence', async () => {
    const { output, text } = await call(15);

    const message = `'American' matches multiple companies: ${listed(10)}. ${RETRY} Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.`;
    expect(output.failed_companies).toEqual([{ input: 'American', reason: 'ambiguous', message }]);
    expect(text).toContain(`Excluded: American (ambiguous) — ${message}\n`);
  });
});

/**
 * When no input resolves, the error message carries each input's failed_companies message,
 * so content[] names the same reasons and candidates as the error data (#231).
 */
describe('no_companies_resolved names each failed input (#231)', () => {
  const companies = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      cik: `${prefix}${String(i).padStart(9, '0')}`,
      name: `${prefix === '1' ? 'American' : 'Bank'} ${i}`,
      ticker: `${prefix === '1' ? 'A' : 'B'}${i}`,
    }));
  const listed = (prefix: string, n: number) =>
    companies(prefix, n)
      .map((c) => `${c.cik} ${c.name} (${c.ticker})`)
      .join(', ');
  const RETRY = 'Retry with one of these tickers or 10-digit CIKs.';
  const AMERICAN = `'American' matches multiple companies: ${listed('1', 10)}. ${RETRY} Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.`;
  const BANK = `'Bank' matches multiple companies: ${listed('2', 2)}. ${RETRY}`;
  const NOPE = "'NOPE' did not resolve to a CIK. Use a ticker symbol or 10-digit CIK.";

  beforeEach(() => {
    mockApi.resolveCik.mockImplementation(async (q: string) =>
      q === 'American' ? companies('1', 15) : q === 'Bank' ? companies('2', 2) : [],
    );
  });

  it('lists every ambiguous input with its candidates, in the message and in content[]', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['American', 'Bank'],
      concepts: ['revenue'],
    });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe(
      `None of the 2 supplied companies resolved to a CIK. ${AMERICAN} ${BANK}`,
    );
    expect(error.data.failed_companies).toEqual([
      { input: 'American', reason: 'ambiguous', message: AMERICAN },
      { input: 'Bank', reason: 'ambiguous', message: BANK },
    ]);
    expect(Object.keys(error.data).sort()).toEqual(['failed_companies', 'reason', 'recovery']);
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(AMERICAN);
    expect(text).toContain(BANK);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });

  it("lists a not-found input's message the same way", async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['NOPE', 'Bank'],
      concepts: ['revenue'],
    });

    const error = wireError(result);
    expect(error.message).toBe(
      `None of the 2 supplied companies resolved to a CIK. ${NOPE} ${BANK}`,
    );
    expect(error.data.failed_companies).toEqual([
      { input: 'NOPE', reason: 'not_found', message: NOPE },
      { input: 'Bank', reason: 'ambiguous', message: BANK },
    ]);
    expect(readCommonMark(blockText(result.content))).toContain(`${NOPE} ${BANK}`);
  });
});

/**
 * A ticker spelling EDGAR does not list, read as one it does (#235): one caveat per input read
 * this way, worded as the resolver's note, and a non-US listing's failed_companies message says
 * why. Values are tabled at their own seams; these cases prove the wiring, one per side.
 */
describe('compareCompaniesTool — ticker readings (#235)', () => {
  const READING = 'CAL.N read as CAL (CALENDAR CO)';
  const NON_US =
    'The .T suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.';
  const MISS = "'7203.T' did not resolve to a CIK. Use a ticker symbol or 10-digit CIK.";
  const readings = (caveats: readonly string[]) => caveats.filter((c) => c.includes(' read as '));

  beforeEach(() => {
    mockApi.resolveCik.mockImplementation(async (q: string) => {
      if (q === '7203.T' || q === 'NOPE') return [];
      if (q === 'JUN') return { cik: '0000320193', name: 'JUNE CO', ticker: 'JUN' };
      const cal = { cik: '0000789019', name: 'CALENDAR CO', ticker: 'CAL' };
      return q === 'CAL.N' ? { ...cal, reading: READING } : cal;
    });
  });

  it('states the reading as one caveat, on both surfaces', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL.N', 'JUN'],
      concepts: ['revenue'],
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.companies.map((c) => c.input)).toEqual(['CAL.N', 'JUN']);
    expect(readings(output.caveats)).toEqual([READING]);
    expect(readCommonMark(allText(result))).toContain(`Caveat: ${READING}`);
  });

  it('states the reading of an input merged under an earlier one, before the merge', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'CAL.N', 'JUN'],
      concepts: ['revenue'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.companies.map((c) => c.input)).toEqual(['CAL', 'JUN']);
    const merged =
      "'CAL.N' names the same company as 'CAL', so the comparison reads it once, under 'CAL'.";
    expect(output.caveats.filter((c) => c === READING || c === merged)).toEqual([READING, merged]);
  });

  it('states no reading for inputs no reading produced', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(readings(output.caveats)).toEqual([]);
    expect(allText(result)).not.toContain(' read as ');
  });

  it("adds the non-US listing sentence to a not_found input's message, on both surfaces", async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['7203.T', 'CAL'],
      concepts: ['revenue'],
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.failed_companies).toEqual([
      { input: '7203.T', reason: 'not_found', message: `${MISS} ${NON_US}` },
    ]);
    expect(readCommonMark(allText(result))).toContain(
      `Excluded: 7203.T (not_found) — ${MISS} ${NON_US}`,
    );
  });

  it('carries the sentence into no_companies_resolved when nothing resolves', async () => {
    const error = wireError(
      await runToolContract(compareCompaniesTool, {
        companies: ['7203.T', 'NOPE'],
        concepts: ['revenue'],
      }),
    );

    const NOPE = "'NOPE' did not resolve to a CIK. Use a ticker symbol or 10-digit CIK.";
    expect(error.message).toBe(
      `None of the 2 supplied companies resolved to a CIK. ${MISS} ${NON_US} ${NOPE}`,
    );
    expect(error.data.failed_companies).toEqual([
      { input: '7203.T', reason: 'not_found', message: `${MISS} ${NON_US}` },
      { input: 'NOPE', reason: 'not_found', message: NOPE },
    ]);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });
});

// Through the real tool pipeline, so both client surfaces are asserted (#128).
describe('concept names that are neither a friendly name nor an XBRL tag (#128)', () => {
  const edgarCalls = () =>
    mockApi.resolveCik.mock.calls.length + mockApi.tryGetCompanyFacts.mock.calls.length;

  it('fails as unknown_concept before any EDGAR call when every concept is unknown', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['free_cash_flow', 'ebitda', 'total_debt'],
    });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('unknown_concept');
    expect(records(error.data.unknown_concepts).map((u) => u.concept)).toEqual([
      'free_cash_flow',
      'ebitda',
      'total_debt',
    ]);
    const text = blockText(result.content);
    for (const needle of [
      'free_cash_flow',
      'operating_cash_flow − capex',
      'operating_income + depreciation_amortization',
      'debt',
      'secedgar_search_concepts',
      'reason unknown_concept',
    ]) {
      expect(text).toContain(needle);
    }
    expect(edgarCalls()).toBe(0);
  });

  it('answers the known concepts and reports an unknown one once, apart from the gaps', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'free_cash_flow'],
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(new Set(output.cells.map((c) => c.company))).toEqual(
      new Set(['CALENDAR CO', 'JUNE CO']),
    );
    expect(output.cells.every((c) => c.concept === 'revenue')).toBe(true);
    expect(output.gaps).toEqual([]);
    expect(output.concepts.map((c) => c.concept)).toEqual(['revenue']);
    expect(output.unknown_concepts).toEqual([
      { concept: 'free_cash_flow', derivation: 'operating_cash_flow − capex', suggestions: [] },
    ]);

    // The text carries the same hint the unknown_concept error would.
    const text = blockText(result.content);
    expect(text).not.toContain('reports no free_cash_flow');
    expect(text.match(/free_cash_flow/g)).toHaveLength(1);
    expect(text).toContain(
      'Unknown concept: free_cash_flow — not queried. Derive it as operating_cash_flow − capex from those concepts. List every supported name with secedgar_search_concepts',
    );
  });

  it('reports a repeated unknown concept once', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'fcf', ' fcf'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.unknown_concepts.map((u) => u.concept)).toEqual(['fcf']);
    expect(at(output.unknown_concepts).suggestions).toEqual([]);
  });

  it('reports no unknown concepts when every concept resolves', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue'],
    });

    expect(compareCompaniesTool.output.parse(result.structuredContent).unknown_concepts).toEqual(
      [],
    );
    expect(blockText(result.content)).not.toContain('Unknown concept');
  });

  it('trims surrounding whitespace, so " revenue " resolves to the revenue concept', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: [' revenue '],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.gaps).toEqual([]);
    expect(output.cells.every((c) => c.tag === 'Revenues')).toBe(true);
    expect(output.cells.length).toBeGreaterThan(0);
  });

  it('names the unknown concepts on a no_comparable_data failure too', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['goodwill', 'free_cash_flow'],
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_comparable_data');
    expect(records(error.data.unknown_concepts).map((u) => u.concept)).toEqual(['free_cash_flow']);
    expect(blockText(result.content)).toContain('free_cash_flow');
  });

  // Characterization: these shapes resolved before the check existed.
  it.each([
    ['REVENUE', 'Revenues'],
    ['Revenues', 'Revenues'],
  ])('resolves %j and reads its values', async (concept, tag) => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: [concept],
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.cells.length).toBeGreaterThan(0);
    expect(output.cells.every((c) => c.tag === tag)).toBe(true);
  });
});

describe('concept inputs that resolve to the same concept (#145)', () => {
  /** Merge notes among the caveats. */
  const mergeNotes = (caveats: string[]) => caveats.filter((c) => c.includes('same concept as'));

  it('compares spellings of one catalog concept once, under the first spelling, on both surfaces', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'REVENUE', ' revenue'],
      periods: 2,
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.concept)).toEqual(['revenue']);
    const keys = output.cells.map((c) => `${c.company}|${c.concept}|${c.period}`);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(keys.length);
    expect(output.cells.every((c) => c.concept === 'revenue')).toBe(true);
    expect(mergeNotes(output.caveats)).toEqual([
      "'REVENUE' and ' revenue' resolve to the same concept as 'revenue', so the comparison reads them once, under 'revenue'.",
    ]);
    const text = blockText(result.content);
    expect(text).toContain(`Caveat: ${at(mergeNotes(output.caveats))}`);
    expect(text.match(/^Concept: /gm)).toHaveLength(1);
  });

  it('merges a raw tag repeated with surrounding whitespace', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['Revenues', ' Revenues '],
      periods: 2,
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.concept)).toEqual(['Revenues']);
    expect(output.cells).toHaveLength(4);
    expect(mergeNotes(output.caveats)).toEqual([
      "' Revenues ' resolves to the same concept as 'Revenues', so the comparison reads it once, under 'Revenues'.",
    ]);
  });

  it('keeps a catalog name and a raw tag it walks as separate concepts', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'Revenues'],
      periods: 2,
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.concept)).toEqual(['revenue', 'Revenues']);
    expect(output.cells).toHaveLength(8);
    expect(mergeNotes(output.caveats)).toEqual([]);
  });

  it('reports a gap once rather than once per merged spelling', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['assets', 'ASSETS '],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    // JUNE CO reports no assets at all.
    expect(output.gaps.map((g) => [g.company, g.concept])).toEqual([['JUNE CO', 'assets']]);
    // Named with the period type read, since the filer may report it for the other one.
    expect(blockText(result.content).match(/reports no annual assets/g)).toHaveLength(1);
  });

  it('merges an alias and a camelCase spelling into the catalog name before them (#240)', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['assets', 'total_assets', 'totalAssets'],
      periods: 2,
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.concept)).toEqual(['assets']);
    expect(output.unknown_concepts).toEqual([]);
    expect(output.cells.length).toBeGreaterThan(0);
    expect(output.cells.every((c) => c.concept === 'assets' && c.tag === 'Assets')).toBe(true);
    expect(output.gaps.map((g) => [g.company, g.concept])).toEqual([['JUNE CO', 'assets']]);
    expect(mergeNotes(output.caveats)).toEqual([
      "'total_assets' and 'totalAssets' resolve to the same concept as 'assets', so the comparison reads them once, under 'assets'.",
    ]);
    const text = blockText(result.content);
    expect(readCommonMark(text)).toContain(`Caveat: ${at(mergeNotes(output.caveats))}`);
    expect(text.match(/^Concept: /gm)).toHaveLength(1);
  });

  it('merges capital_expenditures into capex, the AC pair, with no gap per spelling (#240)', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'capex', 'capital_expenditures'],
      periods: 2,
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.concept)).toEqual(['revenue', 'capex']);
    // Neither filer reports capex: one gap per company, not one per spelling.
    expect(output.gaps.map((g) => [g.company, g.concept])).toEqual([
      ['CALENDAR CO', 'capex'],
      ['JUNE CO', 'capex'],
    ]);
    expect(mergeNotes(output.caveats)).toEqual([
      "'capital_expenditures' resolves to the same concept as 'capex', so the comparison reads it once, under 'capex'.",
    ]);
  });
});

/** Eight distinct catalog concepts: the most one call compares. */
const EIGHT_CONCEPTS = [
  'revenue',
  'assets',
  'net_income',
  'goodwill',
  'cogs',
  'eps_diluted',
  'liabilities',
  'cash',
];

/** What a no_companies_resolved message says of `inputs` that each resolve to nothing (#231). */
function notFoundMessages(inputs: readonly string[]): string {
  return inputs
    .map((i) => ` '${i}' did not resolve to a CIK. Use a ticker symbol or 10-digit CIK.`)
    .join('');
}

/** CAL and JUN resolve; any other input resolves to nothing. */
function wireTwoFilersAmongUnresolved() {
  mockApi.resolveCik.mockImplementation(async (q: string) =>
    q === 'CAL'
      ? { cik: '0000789019', name: 'CALENDAR CO', ticker: 'CAL' }
      : q === 'JUN'
        ? { cik: '0000320193', name: 'JUNE CO', ticker: 'JUN' }
        : [],
  );
}

/**
 * Characterization: a call at both caps — ten company inputs (an unresolved one
 * keeps its place) and eight distinct concepts — pinned on both surfaces as it
 * answered before an over-cap list was accepted (#201).
 */
describe('lists at their caps', () => {
  const atCaps = {
    companies: ['CAL', 'JUN', 'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8'],
    concepts: EIGHT_CONCEPTS,
    periods: 1,
  };

  beforeEach(() => {
    wireTwoFilersAmongUnresolved();
  });

  it('answers on both surfaces as before, with no deferred field', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    const result = await runToolContract(compareCompaniesTool, atCaps);

    expect(result.isError).toBeFalsy();
    expect(Object.keys(bag(result.structuredContent)).sort()).toEqual([
      'cap',
      'caveats',
      'cells',
      'companies',
      'concepts',
      'dataset',
      'failed_companies',
      'gaps',
      'notice',
      'period_type',
      'periods',
      'shown',
      'taxonomy',
      'truncated',
      'unknown_concepts',
    ]);
    const excluded = atCaps.companies
      .slice(2)
      .map(
        (q) =>
          `Excluded: ${q} (not_found) — '${q}' did not resolve to a CIK. Use a ticker symbol or 10-digit CIK.`,
      );
    const notReported = (company: string, cik: string, concepts: string[][]) =>
      concepts.map(
        ([concept, tags]) =>
          `- ${company} (CIK ${cik}) reports no annual ${concept} — tried: ${tags}`,
      );
    const unreported = [
      ['net_income', 'NetIncomeLoss'],
      ['goodwill', 'Goodwill'],
      ['cogs', 'CostOfGoodsAndServicesSold, CostOfRevenue, CostOfGoodsSold'],
      ['eps_diluted', 'EarningsPerShareDiluted'],
      ['liabilities', 'Liabilities'],
      ['cash', 'CashAndCashEquivalentsAtCarryingValue'],
    ];
    expect(result.content.map((b) => (b.type === 'text' ? b.text : b.type))).toEqual([
      [
        '**Company comparison** — 2 companies x 8 concepts (us-gaap, annual)',
        'Periods: CY2025',
        'Companies: CALENDAR CO [CAL → CIK 0000789019, CAL]; JUNE CO [JUN → CIK 0000320193, JUN]',
        ...excluded,
        'Concept: Revenue [revenue] — units: USD',
        'Concept: Total Assets [assets] — units: USD',
        'Concept: Net Income (Loss) [net_income] — units: none',
        'Concept: Goodwill [goodwill] — units: none',
        'Concept: Cost of Goods Sold [cogs] — units: none',
        'Concept: Earnings Per Share (Diluted) [eps_diluted] — units: none',
        'Concept: Total Liabilities [liabilities] — units: none',
        'Concept: Cash and Cash Equivalents [cash] — units: none',
        '',
        '### Values',
        '- revenue | CALENDAR CO (CIK 0000789019) | CY2025 = 202500 USD | us-gaap:Revenues | frame CY2025 | ends 2025-12-31 | 10-K [cal-2025]',
        '- revenue | JUNE CO (CIK 0000320193) | CY2025 = 405000 USD | us-gaap:Revenues | frame CY2025 | ends 2025-06-30 | 10-K [acc-1]',
        '',
        '### Not reported (13)',
        ...notReported('CALENDAR CO', '0000789019', unreported),
        ...notReported('JUNE CO', '0000320193', [['assets', 'Assets'], ...unreported]),
        '',
        'Caveat: Period ends differ inside CY2025 — CALENDAR CO ends 2025-12-31, JUNE CO ends 2025-06-30. Each company’s fiscal year sits under the calendar year SEC frames it as, and fiscal years ending months apart share that column, so the comparison is approximate; each cell carries its own period_end.',
        '',
        'Caveat: assets: no value inside the inline periods (CY2025) for CALENDAR CO (newest CY2024). It reports assets for earlier periods only; raise periods to bring those values inline.',
      ].join('\n'),
      '\n\n**truncated:** true\n**shown:** 1\n**cap:** 1\n> Showing the 1 most-recent of 5 aligned periods. Raise periods (up to 12) to fit more periods inline.',
    ]);
  });

  it('stages every concept input and each resolved company in the dataframe parameters', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_ATCAP_PARAM',
      rowCount: 9,
      expiresAt: '2026-11-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_ATCAP_PARAM',
      row_count: 9,
      expires_at: '2026-11-01T00:00:00.000Z',
    });
    const result = await runToolContract(compareCompaniesTool, {
      ...atCaps,
      concepts: ['revenue', 'REVENUE', ...EIGHT_CONCEPTS.slice(1, 7)],
    });

    expect(result.isError).toBeFalsy();
    expect(at(registerDataframe.mock.calls)[1].queryParams).toEqual({
      companies: ['0000789019', '0000320193'],
      concepts: ['revenue', 'REVENUE', ...EIGHT_CONCEPTS.slice(1, 7)],
      taxonomy: 'us-gaap',
      period_type: 'annual',
    });
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'Showing the 1 most-recent of 5 aligned periods. Full set staged as df_ATCAP_PARAM (9 rows) — use secedgar_dataframe_describe to inspect its columns, then secedgar_dataframe_query to analyze it with SQL.',
    );
  });

  it('writes no clamp log line', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    await compareCompaniesTool.handler(compareCompaniesTool.input.parse(atCaps), ctx);

    expect((ctx.log as MockContextLogger).calls.map((c) => c.msg)).toEqual(['Comparison built']);
  });

  it('counts the supplied companies when none of the ten resolves', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const result = await runToolContract(compareCompaniesTool, atCaps);

    const error = wireError(result);
    expect(error.data.reason).toBe('no_companies_resolved');
    expect(error.message).toBe(
      `None of the 10 supplied companies resolved to a CIK.${notFoundMessages(atCaps.companies)}`,
    );
    expect(Object.keys(error.data).sort()).toEqual(['failed_companies', 'reason', 'recovery']);
  });
});

/**
 * Two inputs naming one company (a ticker beside its CIK, or the same ticker
 * twice) read its companyfacts once and enter the comparison once, under the
 * first input, the way spellings of one concept do (#217).
 */
describe('a company named twice (#217)', () => {
  const CAL_CIK = '0000789019';

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    // Every input but JUN resolves to CALENDAR CO, as a ticker and its CIK both do.
    mockApi.resolveCik.mockImplementation(async (q: string) =>
      q === 'JUN'
        ? { cik: '0000320193', name: 'JUNE CO', ticker: 'JUN' }
        : { cik: CAL_CIK, name: 'CALENDAR CO', ticker: 'CAL' },
    );
  });

  const calReads = () => mockApi.tryGetCompanyFacts.mock.calls.filter(([cik]) => cik === CAL_CIK);

  it('reads a ticker and its CIK once, under the first input, on both surfaces', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_TWICE_NAMED',
      rowCount: 10,
      expiresAt: '2026-11-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_TWICE_NAMED',
      row_count: 10,
      expires_at: '2026-11-01T00:00:00.000Z',
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', CAL_CIK, 'JUN'],
      concepts: ['revenue', 'assets'],
      periods: 2,
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.companies.map((c) => [c.input, c.cik])).toEqual([
      ['CAL', CAL_CIK],
      ['JUN', '0000320193'],
    ]);
    expect(output.failed_companies).toEqual([]);
    expect(calReads()).toHaveLength(1);
    // Revenue for CY2025 and CY2024 plus the CY2024 balance — once each.
    expect(
      output.cells.filter((c) => c.cik === CAL_CIK).map((c) => `${c.concept}|${c.period}`),
    ).toEqual(['revenue|CY2025', 'revenue|CY2024', 'assets|CY2024']);
    expect(output.gaps.map((g) => [g.company, g.concept])).toEqual([['JUNE CO', 'assets']]);

    const note =
      "'0000789019' names the same company as 'CAL', so the comparison reads it once, under 'CAL'.";
    expect(output.caveats.filter((c) => c.includes('same company as'))).toEqual([note]);
    const text = blockText(result.content);
    expect(text).toContain(`Caveat: ${note}`);
    expect(text.match(/CALENDAR CO \[/g)).toHaveLength(1);
    expect(text.match(/- revenue \| CALENDAR CO/g)).toHaveLength(2);

    const staged = at(registerDataframe.mock.calls)[1];
    expect(staged.queryParams.companies).toEqual([CAL_CIK, '0000320193']);
    // Five revenue years and two balances for CALENDAR CO, three revenue years for JUNE CO.
    expect(staged.rows.filter((r: { cik: string }) => r.cik === CAL_CIK)).toHaveLength(7);
    expect(staged.rows).toHaveLength(10);
  });

  it('answers the same ticker twice exactly as once', async () => {
    const twice = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'CAL', 'JUN'],
      concepts: ['revenue', 'assets'],
    });
    expect(calReads()).toHaveLength(1);

    const once = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'assets'],
    });
    expect(twice).toEqual(once);
  });

  it('names every later input in one caveat', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', '789019', CAL_CIK, 'JUN'],
      concepts: ['revenue'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.companies.map((c) => c.input)).toEqual(['CAL', 'JUN']);
    expect(output.caveats.filter((c) => c.includes('same company as'))).toEqual([
      "'789019' and '0000789019' name the same company as 'CAL', so the comparison reads them once, under 'CAL'.",
    ]);
    expect(calReads()).toHaveLength(1);
  });
});

/** The log line one deferred list writes, by field. */
const clampLines = (ctx: ReturnType<typeof createMockContext>) =>
  (ctx.log as MockContextLogger).calls
    .filter((c) => c.msg === 'List above its cap answered up to the cap, the rest deferred')
    .map((c) => c.data);

/**
 * A `companies` list past 10 or a `concepts` list past 8 distinct concepts
 * answers up to the cap and returns the rest, as supplied, for a re-call
 * (#201). The mechanism (schema bounds, log line, counter) is tabled in
 * tests/mcp-server/tools/limit-clamp.test.ts; this proves the wiring.
 */
describe('lists past their caps (#201)', () => {
  const TEN = ['CAL', 'JUN', 'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8'];
  const ONE_COMPANY_DEFERRED =
    'This call takes the first 10 of 11 companies; deferred_companies lists the rest. Re-call with deferred_companies as companies and the same other inputs to compare them. Add a company from this call beside the lone deferred one, since companies takes at least two.';
  const CONCEPTS_DEFERRED =
    'This call takes the first 8 distinct concepts; deferred_concepts lists the rest. Re-call with deferred_concepts as concepts and the same other inputs to compare them.';

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    wireTwoFilersAmongUnresolved();
  });

  /** Stage the comparison as a dataframe, returning the registration spy. */
  function stage() {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_PAST_CAPS1',
      rowCount: 8,
      expiresAt: '2026-11-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_PAST_CAPS1',
      row_count: 8,
      expires_at: '2026-11-01T00:00:00.000Z',
    });
    return registerDataframe;
  }

  it('answers the first 10 companies and lists the 11th, never resolving it, on both surfaces', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: [...TEN, 'X11'],
      concepts: ['revenue'],
      periods: 1,
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.deferred_companies).toEqual(['X11']);
    expect(output.failed_companies.map((f) => f.input)).toEqual(TEN.slice(2));
    expect(mockApi.resolveCik.mock.calls.map(([q]) => q)).toEqual(TEN);
    expect(blockText(result.content)).toContain("Deferred companies (not read): 'X11'");
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(
      `${ONE_COMPANY_DEFERRED} Showing the 1 most-recent of 5 aligned periods. Raise periods (up to 12) to fit more periods inline.`,
    );
    expect(allText(result)).toContain(`> ${notice}`);
  });

  it('answers exactly what the call with only the first 10 answers, dataframe included', async () => {
    const registerDataframe = stage();
    const over = await runToolContract(compareCompaniesTool, {
      companies: [...TEN, 'X11', 'X12'],
      concepts: ['revenue', 'assets'],
      periods: 1,
    });
    const atCap = await runToolContract(compareCompaniesTool, {
      companies: TEN,
      concepts: ['revenue', 'assets'],
      periods: 1,
    });

    const { deferred_companies, notice, ...answered } = bag(over.structuredContent);
    const { notice: atCapNotice, ...atCapAnswered } = bag(atCap.structuredContent);
    expect(deferred_companies).toEqual(['X11', 'X12']);
    expect(answered).toEqual(atCapAnswered);
    expect(notice).toBe(
      `This call takes the first 10 of 12 companies; deferred_companies lists the rest. Re-call with deferred_companies as companies and the same other inputs to compare them. ${atCapNotice}`,
    );
    expect(
      blockText(over.content).replace("\nDeferred companies (not read): 'X11', 'X12'", ''),
    ).toBe(blockText(atCap.content));
    expect(registerDataframe).toHaveBeenCalledTimes(2);
    expect(at(registerDataframe.mock.calls, 0)[1]).toEqual(at(registerDataframe.mock.calls, 1)[1]);
  });

  it('counts a company named twice in its place, so the 11th input is still deferred', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'CAL', ...TEN.slice(2), 'JUN'],
      concepts: ['revenue'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.deferred_companies).toEqual(['JUN']);
    expect(output.companies.map((c) => c.input)).toEqual(['CAL']);
    expect(mockApi.resolveCik.mock.calls.map(([q]) => q)).not.toContain('JUN');
  });

  it('answers the first 8 distinct concepts and lists the inputs after them', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: [...EIGHT_CONCEPTS, 'debt', 'capex'],
      periods: 1,
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.deferred_concepts).toEqual(['debt', 'capex']);
    expect(output.concepts.map((c) => c.concept)).toEqual(EIGHT_CONCEPTS);
    expect(output.gaps.some((g) => g.concept === 'debt' || g.concept === 'capex')).toBe(false);
    const text = blockText(result.content);
    expect(text).toContain("Deferred concepts (not read): 'debt', 'capex'");
    expect(text).not.toContain('reports no debt');
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      `${CONCEPTS_DEFERRED} Showing the 1 most-recent of 5 aligned periods. Raise periods (up to 12) to fit more periods inline.`,
    );
  });

  it('defers nothing when the ninth input is another spelling of an earlier concept', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const result = await compareCompaniesTool.handler(
      compareCompaniesTool.input.parse({
        companies: ['CAL', 'JUN'],
        concepts: [...EIGHT_CONCEPTS, 'REVENUE'],
      }),
      ctx,
    );

    expect(result).not.toHaveProperty('deferred_concepts');
    expect(result.concepts.map((c) => c.concept)).toEqual(EIGHT_CONCEPTS);
    expect(result.caveats).toContain(
      "'REVENUE' resolves to the same concept as 'revenue', so the comparison reads it once, under 'revenue'.",
    );
    expect(clampLines(ctx)).toEqual([]);
  });

  it('counts an unrecognized name as no concept and merges a later spelling of an answered one', async () => {
    const registerDataframe = stage();
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: ['revenue', 'fcf', ...EIGHT_CONCEPTS.slice(1), 'debt', 'REVENUE', 'DEBT'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.unknown_concepts.map((u) => u.concept)).toEqual(['fcf']);
    expect(output.concepts.map((c) => c.concept)).toEqual(EIGHT_CONCEPTS);
    // A spelling of a deferred concept is deferred with it, as supplied.
    expect(output.deferred_concepts).toEqual(['debt', 'DEBT']);
    expect(output.caveats).toContain(
      "'REVENUE' resolves to the same concept as 'revenue', so the comparison reads it once, under 'revenue'.",
    );
    expect(at(registerDataframe.mock.calls)[1].queryParams.concepts).toEqual([
      'revenue',
      'fcf',
      ...EIGHT_CONCEPTS.slice(1),
      'REVENUE',
    ]);
  });

  it('returns deferred inputs exactly as supplied, surrounding spaces included', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: [...TEN, ' x11 '],
      concepts: [...EIGHT_CONCEPTS, ' debt '],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.deferred_companies).toEqual([' x11 ']);
    expect(output.deferred_concepts).toEqual([' debt ']);
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain("Deferred companies (not read): ' x11 '");
    expect(text).toContain("Deferred concepts (not read): ' debt '");
  });

  it('reports an unrecognized name past the eighth concept as unknown, not deferred', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: [...EIGHT_CONCEPTS, 'debt', 'fcf'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.deferred_concepts).toEqual(['debt']);
    expect(output.unknown_concepts.map((u) => u.concept)).toEqual(['fcf']);
  });

  it('composes both deferrals into one notice ahead of the dataframe pointer', async () => {
    stage();
    const result = await runToolContract(compareCompaniesTool, {
      companies: [...TEN, 'X11', 'X12'],
      concepts: [...EIGHT_CONCEPTS, 'debt'],
      periods: 12,
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.deferred_companies).toEqual(['X11', 'X12']);
    expect(output.deferred_concepts).toEqual(['debt']);
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'This call takes the first 10 of 12 companies and the first 8 distinct concepts; deferred_companies and deferred_concepts list the rest. To compare them, re-call three times with the same other inputs: (1) deferred_companies as companies with those 8 concepts, (2) those 10 companies with deferred_concepts as concepts, and (3) deferred_companies as companies with deferred_concepts as concepts. Full set staged as df_PAST_CAPS1 (8 rows) — use secedgar_dataframe_describe to inspect its columns, then secedgar_dataframe_query to analyze it with SQL.',
    );
  });

  it('carries the deferral alone when nothing else needs a notice', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['CAL', 'JUN'],
      concepts: [...EIGHT_CONCEPTS, 'debt'],
      periods: 12,
    });

    const structured = result.structuredContent as { notice?: string; truncated?: boolean };
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBe(CONCEPTS_DEFERRED);
  });

  it('writes one clamp log line per deferred list', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    await compareCompaniesTool.handler(
      compareCompaniesTool.input.parse({
        companies: [...TEN, 'X11', 'X12'],
        concepts: [...EIGHT_CONCEPTS, 'debt'],
      }),
      ctx,
    );

    expect(clampLines(ctx)).toEqual([
      { tool: 'secedgar_compare_companies', field: 'companies', cap: 10, deferred: 2 },
      { tool: 'secedgar_compare_companies', field: 'concepts', cap: 8, deferred: 1 },
    ]);
  });

  it('records no deferral when every concept is unknown and nothing is read', async () => {
    const ctx = createMockContext({ errors: compareCompaniesTool.errors });
    const input = compareCompaniesTool.input.parse({
      companies: [...TEN, 'X11'],
      concepts: ['fcf'],
    });

    await expect(compareCompaniesTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'unknown_concept' },
    });
    expect(clampLines(ctx)).toEqual([]);
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  it('names the deferred companies on a no_companies_resolved failure, in message and data', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: [...TEN.slice(2), 'N9', 'N10', 'CAL'],
      concepts: ['revenue'],
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_companies_resolved');
    expect(error.message).toBe(
      `None of the first 10 supplied companies resolved to a CIK.${notFoundMessages([...TEN.slice(2), 'N9', 'N10'])} Inputs past the first 10 companies were not read — deferred_companies: 'CAL'.`,
    );
    expect(error.data.deferred_companies).toEqual(['CAL']);
    expect(error.data).not.toHaveProperty('deferred_concepts');
    expect(mockApi.resolveCik.mock.calls.map(([q]) => q)).not.toContain('CAL');
    expect(blockText(result.content)).toContain("deferred_companies: 'CAL'");
  });

  it('names the deferred concepts on a no_comparable_data failure, in message and data', async () => {
    const unreported = [
      'goodwill',
      'net_income',
      'cogs',
      'eps_diluted',
      'liabilities',
      'cash',
      'debt',
      'capex',
    ];
    const result = await runToolContract(compareCompaniesTool, {
      companies: [...TEN, 'X11'],
      concepts: [...unreported, 'revenue'],
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_comparable_data');
    expect(error.message).toBe(
      "None of the 2 resolved companies report any of the requested concepts for annual periods. Inputs past the first 10 companies and the first 8 distinct concepts were not read — deferred_companies: 'X11'; deferred_concepts: 'revenue'.",
    );
    expect(error.data.deferred_companies).toEqual(['X11']);
    expect(error.data.deferred_concepts).toEqual(['revenue']);
    expect(blockText(result.content)).toContain("deferred_concepts: 'revenue'");
  });

  it('says in the error contract that a failure names the deferred lists', () => {
    const when = (reason: string) =>
      compareCompaniesTool.errors?.find((e) => e.reason === reason)?.when;
    for (const reason of ['no_companies_resolved', 'no_comparable_data']) {
      expect(when(reason)).toContain('deferred_companies and deferred_concepts');
    }
  });
});

/**
 * When both lists defer, the cells the call left unread are three sets: the
 * deferred companies under the compared concepts, the compared companies under
 * the deferred concepts, and the two deferred lists together. Each test builds
 * the re-calls the notice names from the first call's output, runs them, and
 * proves they read each of those cells once, every re-call within both caps
 * (#201).
 */
describe('re-calls a two-list deferral names (#201)', () => {
  /** Nine raw tags: every company reports each one for CY2024. */
  const NINE_TAGS = Array.from({ length: 9 }, (_, i) => `Metric${String.fromCharCode(65 + i)}`);
  const companies = (count: number) => Array.from({ length: count }, (_, i) => `C${i + 1}`);

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    mockApi.resolveCik.mockImplementation(async (q: string) => ({
      cik: `000000${q.slice(1).padStart(4, '0')}`,
      name: `CO ${q}`,
      ticker: q,
    }));
    mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) => ({
      cik: Number(cik),
      entityName: `CIK ${cik}`,
      facts: {
        'us-gaap': Object.fromEntries(
          NINE_TAGS.map((tag) => [
            tag,
            { label: tag, units: { USD: [calendarYear10K(cik, 2024, 1)] } },
          ]),
        ),
      },
    }));
  });

  /** One call: its output, its notice, and the company|concept cells it read. */
  async function compare(companyInputs: string[], conceptInputs: string[]) {
    const result = await runToolContract(compareCompaniesTool, {
      companies: companyInputs,
      concepts: conceptInputs,
      periods: 1,
    });
    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    const notice = (result.structuredContent as { notice?: string }).notice;
    return {
      output,
      notice,
      text: allText(result),
      cells: output.cells.map((c) => `${c.company.slice(3)}|${c.concept}`),
    };
  }

  /** Every company|concept pair of two lists. */
  const pairs = (companyList: string[], conceptList: string[]) =>
    companyList.flatMap((company) => conceptList.map((concept) => `${company}|${concept}`));

  /** Run each re-call, asserting it defers nothing, and return every cell read, repeats kept. */
  async function follow(recalls: Array<{ companies: string[]; concepts: string[] }>) {
    const read: string[] = [];
    for (const recall of recalls) {
      const { output, cells } = await compare(recall.companies, recall.concepts);
      expect(output).not.toHaveProperty('deferred_companies');
      expect(output).not.toHaveProperty('deferred_concepts');
      read.push(...cells);
    }
    return read;
  }

  it('reads each unread cell once across three re-calls, each within both caps', async () => {
    const supplied = companies(12);
    const first = await compare(supplied, NINE_TAGS);

    expect(first.output.deferred_companies).toEqual(['C11', 'C12']);
    expect(first.output.deferred_concepts).toEqual(['MetricI']);
    expect(first.notice).toBe(
      'This call takes the first 10 of 12 companies and the first 8 distinct concepts; deferred_companies and deferred_concepts list the rest. To compare them, re-call three times with the same other inputs: (1) deferred_companies as companies with those 8 concepts, (2) those 10 companies with deferred_concepts as concepts, and (3) deferred_companies as companies with deferred_concepts as concepts.',
    );
    expect(first.text).toContain(`> ${first.notice}`);

    const deferredCompanies = first.output.deferred_companies ?? [];
    const deferredConcepts = first.output.deferred_concepts ?? [];
    const comparedConcepts = first.output.concepts.map((c) => c.concept);
    const thoseTen = supplied.slice(0, 10);
    const read = await follow([
      { companies: deferredCompanies, concepts: comparedConcepts },
      { companies: thoseTen, concepts: deferredConcepts },
      { companies: deferredCompanies, concepts: deferredConcepts },
    ]);

    const unread = [
      ...pairs(deferredCompanies, comparedConcepts),
      ...pairs(thoseTen, deferredConcepts),
      ...pairs(deferredCompanies, deferredConcepts),
    ];
    expect(first.cells).toEqual(pairs(thoseTen, comparedConcepts));
    expect(read.sort()).toEqual(unread.sort());
    expect(new Set(read).size).toBe(read.length);
  });

  it('reads each unread cell once when one company is deferred, pairing it in calls 1 and 3', async () => {
    const supplied = companies(11);
    const first = await compare(supplied, NINE_TAGS);

    expect(first.output.deferred_companies).toEqual(['C11']);
    expect(first.notice).toBe(
      'This call takes the first 10 of 11 companies and the first 8 distinct concepts; deferred_companies and deferred_concepts list the rest. To compare them, re-call three times with the same other inputs: (1) deferred_companies as companies with those 8 concepts, (2) those 10 companies with deferred_concepts as concepts, and (3) deferred_companies as companies with deferred_concepts as concepts. Since companies takes at least two, add one of those 10 beside the lone deferred company in calls 1 and 3, and leave it out of call 2.',
    );

    const deferredConcepts = first.output.deferred_concepts ?? [];
    const comparedConcepts = first.output.concepts.map((c) => c.concept);
    const thoseTen = supplied.slice(0, 10);
    const [beside = '', ...otherNine] = thoseTen;
    const lonePair = [...(first.output.deferred_companies ?? []), beside];
    const read = await follow([
      { companies: lonePair, concepts: comparedConcepts },
      { companies: otherNine, concepts: deferredConcepts },
      { companies: lonePair, concepts: deferredConcepts },
    ]);

    const unread = [
      ...pairs(['C11'], comparedConcepts),
      ...pairs(thoseTen, deferredConcepts),
      ...pairs(['C11'], deferredConcepts),
    ];
    // Call 1 re-reads its added company's compared cells: companies takes at least two.
    const reread = pairs([beside], comparedConcepts);
    expect(read.sort()).toEqual([...unread, ...reread].sort());
    expect(new Set(read).size).toBe(read.length);
  });
});

/**
 * An annual matrix places each fiscal-year-end balance under its fiscal year's
 * annual key, beside that year's income lines, and leaves interim snapshots out
 * (#171). Values are SEC's, from each filer's companyfacts.
 */
describe('annual alignment of point-in-time concepts (#171)', () => {
  /** [start, end, val, frame, form, accn, filed] — start and frame absent where SEC has none. */
  type Row = [string | undefined, string, number, string | undefined, string, string, string];
  const units = (rows: Row[]): CompanyConceptUnit[] =>
    rows.map(([start, end, val, frame, form, accn, filed]) => ({
      ...(start ? { start } : {}),
      end,
      val,
      ...(frame ? { frame } : {}),
      form,
      accn,
      filed,
      fp: null,
      fy: null,
    }));
  const filer = (
    entityName: string,
    revenue: Row[],
    equity: Row[],
    dei?: CompanyFactsResponse['facts'][string],
  ): CompanyFactsResponse => ({
    entityName,
    facts: {
      'us-gaap': {
        ...(revenue.length > 0
          ? {
              RevenueFromContractWithCustomerExcludingAssessedTax: {
                label: 'Revenue',
                units: { USD: units(revenue) },
              },
            }
          : {}),
        StockholdersEquity: { label: "Stockholders' Equity", units: { USD: units(equity) } },
      },
      ...(dei ? { dei } : {}),
    },
  });

  /** Fiscal year ends June 30. */
  const msft = filer(
    'MICROSOFT CORP',
    [
      [
        '2022-07-01',
        '2023-06-30',
        211915000000,
        undefined,
        '10-K',
        '0000950170-23-035122',
        '2023-07-27',
      ],
      [
        '2022-07-01',
        '2023-06-30',
        211915000000,
        undefined,
        '10-K',
        '0000950170-24-087843',
        '2024-07-30',
      ],
      [
        '2023-07-01',
        '2024-06-30',
        245122000000,
        undefined,
        '10-K',
        '0000950170-24-087843',
        '2024-07-30',
      ],
      [
        '2022-07-01',
        '2023-06-30',
        211915000000,
        'CY2023',
        '10-K',
        '0000950170-25-100235',
        '2025-07-30',
      ],
      [
        '2024-07-01',
        '2025-06-30',
        281724000000,
        undefined,
        '10-K',
        '0000950170-25-100235',
        '2025-07-30',
      ],
      [
        '2023-07-01',
        '2024-06-30',
        245122000000,
        'CY2024',
        '10-K',
        '0001193125-26-323660',
        '2026-07-29',
      ],
      [
        '2024-07-01',
        '2025-06-30',
        281724000000,
        'CY2025',
        '10-K',
        '0001193125-26-323660',
        '2026-07-29',
      ],
      [
        '2025-07-01',
        '2026-06-30',
        331839000000,
        'CY2026',
        '10-K',
        '0001193125-26-323660',
        '2026-07-29',
      ],
    ],
    [
      [
        undefined,
        '2023-06-30',
        206223000000,
        'CY2023Q2I',
        '10-K',
        '0000950170-25-100235',
        '2025-07-30',
      ],
      [
        undefined,
        '2023-09-30',
        220714000000,
        'CY2023Q3I',
        '10-Q',
        '0000950170-24-118967',
        '2024-10-30',
      ],
      [
        undefined,
        '2023-12-31',
        238268000000,
        'CY2023Q4I',
        '10-Q',
        '0000950170-25-010491',
        '2025-01-29',
      ],
      [
        undefined,
        '2024-03-31',
        253152000000,
        'CY2024Q1I',
        '10-Q',
        '0000950170-25-061046',
        '2025-04-30',
      ],
      [
        undefined,
        '2024-06-30',
        268477000000,
        'CY2024Q2I',
        '10-K',
        '0001193125-26-323660',
        '2026-07-29',
      ],
      [
        undefined,
        '2024-09-30',
        287723000000,
        'CY2024Q3I',
        '10-Q',
        '0001193125-25-256321',
        '2025-10-29',
      ],
      [
        undefined,
        '2024-12-31',
        302695000000,
        'CY2024Q4I',
        '10-Q',
        '0001193125-26-027207',
        '2026-01-28',
      ],
      [
        undefined,
        '2025-03-31',
        321891000000,
        'CY2025Q1I',
        '10-Q',
        '0001193125-26-191507',
        '2026-04-29',
      ],
      [
        undefined,
        '2025-06-30',
        343479000000,
        'CY2025Q2I',
        '10-K',
        '0001193125-26-323660',
        '2026-07-29',
      ],
      [
        undefined,
        '2025-09-30',
        363076000000,
        'CY2025Q3I',
        '10-Q',
        '0001193125-25-256321',
        '2025-10-29',
      ],
      [
        undefined,
        '2025-12-31',
        390875000000,
        'CY2025Q4I',
        '10-Q',
        '0001193125-26-027207',
        '2026-01-28',
      ],
      [
        undefined,
        '2026-03-31',
        414367000000,
        'CY2026Q1I',
        '10-Q',
        '0001193125-26-191507',
        '2026-04-29',
      ],
      [
        undefined,
        '2026-06-30',
        442387000000,
        'CY2026Q2I',
        '10-K',
        '0001193125-26-323660',
        '2026-07-29',
      ],
    ],
  );

  /** Fiscal year ends May 31; the newest year-end balance is framed from a later 10-Q. */
  const orcl = filer(
    'ORACLE CORP',
    [
      [
        '2022-06-01',
        '2023-05-31',
        49954000000,
        undefined,
        '10-K',
        '0000950170-23-028914',
        '2023-06-20',
      ],
      [
        '2022-06-01',
        '2023-05-31',
        49954000000,
        undefined,
        '10-K',
        '0000950170-24-075605',
        '2024-06-20',
      ],
      [
        '2023-06-01',
        '2024-05-31',
        52961000000,
        undefined,
        '10-K',
        '0000950170-24-075605',
        '2024-06-20',
      ],
      [
        '2022-06-01',
        '2023-05-31',
        49954000000,
        'CY2022',
        '10-K',
        '0000950170-25-087926',
        '2025-06-18',
      ],
      [
        '2024-06-01',
        '2025-05-31',
        57399000000,
        undefined,
        '10-K',
        '0000950170-25-087926',
        '2025-06-18',
      ],
      [
        '2023-06-01',
        '2024-05-31',
        52961000000,
        'CY2023',
        '10-K',
        '0001193125-26-277521',
        '2026-06-22',
      ],
      [
        '2024-06-01',
        '2025-05-31',
        57399000000,
        'CY2024',
        '10-K',
        '0001193125-26-277521',
        '2026-06-22',
      ],
      [
        '2025-06-01',
        '2026-05-31',
        67357000000,
        'CY2025',
        '10-K',
        '0001193125-26-277521',
        '2026-06-22',
      ],
    ],
    [
      [
        undefined,
        '2023-05-31',
        1073000000,
        'CY2023Q2I',
        '10-K',
        '0000950170-24-075605',
        '2024-06-20',
      ],
      [
        undefined,
        '2023-08-31',
        2370000000,
        'CY2023Q3I',
        '10-Q',
        '0000950170-23-047713',
        '2023-09-12',
      ],
      [
        undefined,
        '2023-11-30',
        3866000000,
        'CY2023Q4I',
        '10-Q',
        '0000950170-23-069682',
        '2023-12-12',
      ],
      [
        undefined,
        '2024-02-29',
        5623000000,
        'CY2024Q1I',
        '10-Q',
        '0000950170-24-029904',
        '2024-03-12',
      ],
      [
        undefined,
        '2024-05-31',
        8704000000,
        'CY2024Q2I',
        '10-K',
        '0000950170-25-087926',
        '2025-06-18',
      ],
      [
        undefined,
        '2024-08-31',
        10816000000,
        'CY2024Q3I',
        '10-Q',
        '0000950170-24-104905',
        '2024-09-10',
      ],
      [
        undefined,
        '2024-11-30',
        13746000000,
        'CY2024Q4I',
        '10-Q',
        '0000950170-24-134973',
        '2024-12-10',
      ],
      [
        undefined,
        '2025-02-28',
        16730000000,
        'CY2025Q1I',
        '10-Q',
        '0000950170-25-037143',
        '2025-03-11',
      ],
      [
        undefined,
        '2025-05-31',
        20451000000,
        'CY2025Q2I',
        '10-K',
        '0001193125-26-277521',
        '2026-06-22',
      ],
      [
        undefined,
        '2025-08-31',
        24154000000,
        'CY2025Q3I',
        '10-Q',
        '0001193125-25-200095',
        '2025-09-10',
      ],
      [
        undefined,
        '2025-11-30',
        29951000000,
        'CY2025Q4I',
        '10-Q',
        '0001193125-25-315925',
        '2025-12-11',
      ],
      [
        undefined,
        '2026-02-28',
        38495000000,
        'CY2026Q1I',
        '10-Q',
        '0001193125-26-101045',
        '2026-03-11',
      ],
      [
        undefined,
        '2026-05-31',
        42508000000,
        'CY2026Q2I',
        '10-Q',
        '0001193125-26-389274',
        '2026-09-11',
      ],
      [
        undefined,
        '2026-08-31',
        66772000000,
        'CY2026Q3I',
        '10-Q',
        '0001193125-26-389274',
        '2026-09-11',
      ],
    ],
  );

  /** December fiscal year, with 2026 still open; its cover page dates shares to 2026-01-30. */
  const bsx = filer(
    'BOSTON SCIENTIFIC CORP',
    [
      [
        '2023-01-01',
        '2023-12-31',
        14240000000,
        undefined,
        '10-K',
        '0000885725-24-000017',
        '2024-02-20',
      ],
      [
        '2023-01-01',
        '2023-12-31',
        14240000000,
        undefined,
        '10-K',
        '0000885725-25-000011',
        '2025-02-18',
      ],
      [
        '2024-01-01',
        '2024-12-31',
        16747000000,
        undefined,
        '10-K',
        '0000885725-25-000011',
        '2025-02-18',
      ],
      [
        '2023-01-01',
        '2023-12-31',
        14240000000,
        'CY2023',
        '10-K',
        '0000885725-26-000010',
        '2026-02-17',
      ],
      [
        '2024-01-01',
        '2024-12-31',
        16747000000,
        'CY2024',
        '10-K',
        '0000885725-26-000010',
        '2026-02-17',
      ],
      [
        '2025-01-01',
        '2025-12-31',
        20074000000,
        'CY2025',
        '10-K',
        '0000885725-26-000010',
        '2026-02-17',
      ],
    ],
    [
      [
        undefined,
        '2023-06-30',
        18226000000,
        'CY2023Q2I',
        '10-Q',
        '0000885725-24-000068',
        '2024-08-01',
      ],
      [
        undefined,
        '2023-09-30',
        18886000000,
        'CY2023Q3I',
        '10-Q',
        '0000885725-24-000073',
        '2024-11-01',
      ],
      [
        undefined,
        '2023-12-31',
        19282000000,
        'CY2023Q4I',
        '10-K',
        '0000885725-25-000011',
        '2025-02-18',
      ],
      [
        undefined,
        '2024-03-31',
        19926000000,
        'CY2024Q1I',
        '10-Q',
        '0000885725-24-000046',
        '2024-05-01',
      ],
      [
        undefined,
        '2024-06-30',
        20371000000,
        'CY2024Q2I',
        '10-Q',
        '0000885725-25-000041',
        '2025-08-01',
      ],
      [
        undefined,
        '2024-09-30',
        20708000000,
        'CY2024Q3I',
        '10-Q',
        '0000885725-25-000050',
        '2025-11-03',
      ],
      [
        undefined,
        '2024-12-31',
        21770000000,
        'CY2024Q4I',
        '10-K',
        '0000885725-26-000010',
        '2026-02-17',
      ],
      [
        undefined,
        '2025-03-31',
        22212000000,
        'CY2025Q1I',
        '10-Q',
        '0000885725-25-000026',
        '2025-05-01',
      ],
      [
        undefined,
        '2025-06-30',
        22418000000,
        'CY2025Q2I',
        '10-Q',
        '0000885725-26-000053',
        '2026-08-03',
      ],
      [
        undefined,
        '2025-09-30',
        23394000000,
        'CY2025Q3I',
        '10-Q',
        '0000885725-25-000050',
        '2025-11-03',
      ],
      [
        undefined,
        '2025-12-31',
        24233000000,
        'CY2025Q4I',
        '10-Q',
        '0000885725-26-000053',
        '2026-08-03',
      ],
      [
        undefined,
        '2026-03-31',
        25864000000,
        'CY2026Q1I',
        '10-Q',
        '0000885725-26-000033',
        '2026-05-01',
      ],
      [
        undefined,
        '2026-06-30',
        24930000000,
        'CY2026Q2I',
        '10-Q',
        '0000885725-26-000053',
        '2026-08-03',
      ],
    ],
    {
      EntityCommonStockSharesOutstanding: {
        label: 'Entity Common Stock, Shares Outstanding',
        units: {
          shares: units([
            [
              undefined,
              '2026-01-30',
              1482000000,
              'CY2025Q4I',
              '10-K',
              '0000885725-26-000010',
              '2026-02-17',
            ],
          ]),
        },
      },
    },
  );

  const byTicker: Record<string, { cik: string; facts: CompanyFactsResponse }> = {
    MSFT: { cik: '0000789019', facts: msft },
    ORCL: { cik: '0001341439', facts: orcl },
    BSX: { cik: '0000885725', facts: bsx },
  };

  beforeEach(() => {
    mockApi.resolveCik.mockImplementation(async (q: string) => {
      const known = byTicker[q];
      return known ? { cik: known.cik, name: known.facts.entityName, ticker: q } : [];
    });
    mockApi.tryGetCompanyFacts.mockImplementation(
      async (cik: string) => Object.values(byTicker).find((k) => k.cik === cik)?.facts ?? null,
    );
  });

  /** [period, value, period_end, frame] of one company-concept's cells, newest first. */
  const line = (
    cells: Array<{
      company: string;
      concept: string;
      period: string;
      value: number;
      period_end: string;
      frame: string;
    }>,
    company: string,
    concept: string,
  ) =>
    cells
      .filter((c) => c.company === company && c.concept === concept)
      .sort((a, b) => b.period.localeCompare(a.period))
      .map((c) => [c.period, c.value, c.period_end, c.frame]);

  const compare = async (args: Record<string, unknown>) => {
    const result = await runToolContract(compareCompaniesTool, args as never);
    expect(result.isError).toBeFalsy();
    return {
      output: compareCompaniesTool.output.parse(result.structuredContent),
      text: blockText(result.content),
    };
  };

  it('keeps a December filer’s closed-year balances as they were', async () => {
    const { output } = await compare({
      companies: ['BSX', 'MSFT'],
      concepts: ['equity'],
      periods: 12,
    });

    expect(
      line(output.cells, 'BOSTON SCIENTIFIC CORP', 'equity').filter(([p]) => p !== 'CY2026'),
    ).toEqual([
      ['CY2025', 24233000000, '2025-12-31', 'CY2025Q4I'],
      ['CY2024', 21770000000, '2024-12-31', 'CY2024Q4I'],
      ['CY2023', 19282000000, '2023-12-31', 'CY2023Q4I'],
    ]);
  });

  it('places a June year-end balance beside the income lines of the year it closes', async () => {
    const { output, text } = await compare({
      companies: ['MSFT', 'BSX'],
      concepts: ['revenue', 'equity'],
      periods: 4,
    });

    expect(line(output.cells, 'MICROSOFT CORP', 'equity')).toEqual([
      ['CY2026', 442387000000, '2026-06-30', 'CY2026Q2I'],
      ['CY2025', 343479000000, '2025-06-30', 'CY2025Q2I'],
      ['CY2024', 268477000000, '2024-06-30', 'CY2024Q2I'],
      ['CY2023', 206223000000, '2023-06-30', 'CY2023Q2I'],
    ]);
    // Each fiscal year's balance and revenue end on the same day.
    const revenueEnds = line(output.cells, 'MICROSOFT CORP', 'revenue').map(([p, , end]) => [
      p,
      end,
    ]);
    const equityEnds = line(output.cells, 'MICROSOFT CORP', 'equity').map(([p, , end]) => [p, end]);
    expect(equityEnds).toEqual(revenueEnds);
    expect(text).toContain(
      'equity | MICROSOFT CORP (CIK 0000789019) | CY2025 = 343479000000 USD | us-gaap:StockholdersEquity | frame CY2025Q2I | ends 2025-06-30 | 10-K [0001193125-26-323660]',
    );
    expect(text).not.toContain('390875000000');
  });

  it('places a May year-end balance under its fiscal year’s key, framed in the next calendar year', async () => {
    const { output } = await compare({
      companies: ['ORCL', 'BSX'],
      concepts: ['revenue', 'equity'],
      periods: 4,
    });

    expect(line(output.cells, 'ORACLE CORP', 'equity')).toEqual([
      ['CY2025', 42508000000, '2026-05-31', 'CY2026Q2I'],
      ['CY2024', 20451000000, '2025-05-31', 'CY2025Q2I'],
      ['CY2023', 8704000000, '2024-05-31', 'CY2024Q2I'],
      ['CY2022', 1073000000, '2023-05-31', 'CY2023Q2I'],
    ]);
    expect(line(output.cells, 'ORACLE CORP', 'revenue').map(([p, , end]) => [p, end])).toEqual([
      ['CY2025', '2026-05-31'],
      ['CY2024', '2025-05-31'],
      ['CY2023', '2024-05-31'],
      ['CY2022', '2023-05-31'],
    ]);
  });

  it('gives a year still open no annual balance', async () => {
    const { output, text } = await compare({
      companies: ['BSX', 'ORCL'],
      concepts: ['equity'],
      periods: 2,
    });

    // BSX's 2026-06-30 and ORCL's 2026-08-31 snapshots close no fiscal year.
    expect(output.periods).toEqual(['CY2025', 'CY2024']);
    expect(output.cells.some((c) => c.period === 'CY2026')).toBe(false);
    expect(text).not.toContain('24930000000');
    expect(text).not.toContain('66772000000');
  });

  it('keys a balance requested without any income line from the payload’s own annual frames', async () => {
    const { output } = await compare({
      companies: ['MSFT', 'ORCL'],
      concepts: ['equity'],
      periods: 2,
    });

    expect(line(output.cells, 'MICROSOFT CORP', 'equity').map(([p, , end]) => [p, end])).toEqual([
      ['CY2026', '2026-06-30'],
      ['CY2025', '2025-06-30'],
    ]);
    expect(line(output.cells, 'ORACLE CORP', 'equity').map(([p, , end]) => [p, end])).toEqual([
      ['CY2025', '2026-05-31'],
    ]);
  });

  it('keys a year-end no framed duration ends on by the year SEC frames that fiscal year as', async () => {
    /** One unframed year-long 10-K fact ending `end`, plus the balance on that day. */
    const unframedYear = (name: string, start: string, end: string, frame: string) =>
      filer(
        name,
        [[start, end, 1, undefined, '10-K', `${name}-10k`, '2026-08-20']],
        [[undefined, end, 7, frame, '10-K', `${name}-10k`, '2026-08-20']],
      );
    const cases: Record<string, [string, CompanyFactsResponse]> = {
      MAY: ['0000000001', unframedYear('MAY', '2024-06-01', '2025-05-31', 'CY2025Q2I')],
      WEEK: ['0000000002', unframedYear('WEEK', '2024-06-29', '2025-06-27', 'CY2025Q2I')],
      JUNE: ['0000000003', unframedYear('JUNE', '2024-07-01', '2025-06-30', 'CY2025Q2I')],
    };
    mockApi.resolveCik.mockImplementation(async (q: string) => ({ cik: cases[q]![0], name: q }));
    mockApi.tryGetCompanyFacts.mockImplementation(
      async (cik: string) => Object.values(cases).find(([c]) => c === cik)?.[1] ?? null,
    );

    const { output } = await compare({ companies: ['MAY', 'WEEK', 'JUNE'], concepts: ['equity'] });

    expect(output.cells.map((c) => [c.company, c.period, c.period_end])).toEqual([
      ['MAY', 'CY2024', '2025-05-31'],
      ['WEEK', 'CY2024', '2025-06-27'],
      ['JUNE', 'CY2025', '2025-06-30'],
    ]);
  });

  it('follows the key SEC framed the fiscal year under, wherever the computed year differs', async () => {
    /**
     * SEC frames Seagate's and Western Digital's 2011-07-02 → 2012-06-29 year
     * CY2012, where the computed year is CY2011 — SEC is not consistent for years
     * ending in the last days of June (their 2024-06-28 and 2025-06-27 years are
     * CY2023 and CY2024).
     */
    mockApi.tryGetCompanyFacts.mockResolvedValue(
      filer(
        'FRAMED CO',
        [['2011-07-02', '2012-06-29', 5, 'CY2012', '10-K', 'framed-10k', '2012-08-10']],
        [[undefined, '2012-06-29', 9, 'CY2012Q2I', '10-K', 'framed-10k', '2012-08-10']],
      ),
    );

    const { output } = await compare({
      companies: ['MSFT', 'BSX'],
      concepts: ['revenue', 'equity'],
    });

    // Balance and revenue share the fiscal year's column.
    expect(new Set(output.cells.map((c) => [c.concept, c.period].join(' ')))).toEqual(
      new Set(['revenue CY2012', 'equity CY2012']),
    );
  });

  describe('a balance dated on a comparative year end', () => {
    /**
     * A December filer whose first XBRL 10-K carries 2008 as its comparative year.
     * Its second 10-K also tags a year-long figure ending 2009-09-30, off its
     * fiscal calendar (Merck's and P&G's 09-30 shape).
     */
    const firstXbrl = filer(
      'FIRST CO',
      [
        ['2008-01-01', '2008-12-31', 800, 'CY2008', '10-K', 'first-10k', '2010-02-20'],
        ['2009-01-01', '2009-12-31', 900, undefined, '10-K', 'first-10k', '2010-02-20'],
        ['2009-01-01', '2009-12-31', 900, 'CY2009', '10-K', 'second-10k', '2011-02-20'],
        ['2008-10-01', '2009-09-30', 870, undefined, '10-K', 'second-10k', '2011-02-20'],
        ['2010-01-01', '2010-12-31', 1000, 'CY2010', '10-K', 'second-10k', '2011-02-20'],
      ],
      [
        [undefined, '2008-12-31', 80, 'CY2008Q4I', '10-K', 'first-10k', '2010-02-20'],
        [undefined, '2009-09-30', 85, 'CY2009Q3I', '10-Q', 'q3-10q', '2009-11-01'],
        [undefined, '2009-12-31', 90, 'CY2009Q4I', '10-K', 'second-10k', '2011-02-20'],
        [undefined, '2010-12-31', 100, 'CY2010Q4I', '10-K', 'second-10k', '2011-02-20'],
      ],
    );

    beforeEach(() => {
      mockApi.resolveCik.mockImplementation(async (q: string) =>
        q === 'FIRST' ? { cik: '0000000009', name: 'FIRST CO' } : { cik: '0000885725', name: q },
      );
      mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) =>
        cik === '0000000009' ? firstXbrl : bsx,
      );
    });

    it('keeps the first 10-K’s comparative year-end balance beside that year’s income line', async () => {
      const { output } = await compare({
        companies: ['FIRST', 'BSX'],
        concepts: ['revenue', 'equity'],
        periods: 12,
      });

      expect(line(output.cells, 'FIRST CO', 'equity')).toEqual([
        ['CY2010', 100, '2010-12-31', 'CY2010Q4I'],
        ['CY2009', 90, '2009-12-31', 'CY2009Q4I'],
        ['CY2008', 80, '2008-12-31', 'CY2008Q4I'],
      ]);
      expect(line(output.cells, 'FIRST CO', 'revenue').map(([p, , end]) => [p, end])).toEqual([
        ['CY2010', '2010-12-31'],
        ['CY2009', '2009-12-31'],
        ['CY2008', '2008-12-31'],
      ]);
    });

    it('still leaves out a year-long figure that ends off the report’s fiscal calendar', async () => {
      const { output, text } = await compare({
        companies: ['FIRST', 'BSX'],
        concepts: ['equity'],
        periods: 12,
      });

      expect(output.cells.some((c) => c.period_end === '2009-09-30')).toBe(false);
      expect(text).not.toContain('= 85 USD');
    });
  });

  it('leaves a cover-date snapshot out of an annual matrix and says why', async () => {
    const { output, text } = await compare({
      companies: ['BSX', 'MSFT'],
      concepts: ['equity', 'shares_outstanding'],
    });

    expect(output.cells.some((c) => c.concept === 'shares_outstanding')).toBe(false);
    expect(output.gaps.map((g) => [g.company, g.concept])).toContainEqual([
      'BOSTON SCIENTIFIC CORP',
      'shares_outstanding',
    ]);
    const caveat =
      'BOSTON SCIENTIFIC CORP / shares_outstanding: every value is a point-in-time snapshot off the company’s fiscal-year ends (newest 2026-01-30, frame CY2025Q4I), so the annual matrix holds none — period_type "quarterly" aligns them on calendar quarters.';
    expect(output.caveats).toContain(caveat);
    expect(text).toContain(`Caveat: ${caveat}`);
    // A company that never reports the concept gets the gap alone.
    expect(output.caveats.some((c) => c.startsWith('MICROSOFT CORP / shares_outstanding'))).toBe(
      false,
    );
  });

  it('says why an annual compare of cover-date concepts alone holds nothing, and names the call that works', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['BSX', 'MSFT'],
      concepts: ['shares_outstanding'],
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_comparable_data');
    const message =
      'None of the 2 resolved companies has a value an annual matrix can hold. Every value found is a point-in-time snapshot dated off its company’s fiscal-year ends — a cover-page or interim date, which an annual matrix cannot pair with fiscal-year-end income lines: BOSTON SCIENTIFIC CORP / shares_outstanding (newest 2026-01-30).';
    const hint =
      'Retry with period_type: "quarterly" — it aligns point-in-time snapshots on the calendar quarter they fall in. Omitting period_type does not help: it defaults to annual.';
    expect(error.message).toBe(message);
    expect(bag(error.data.recovery).hint).toBe(hint);
    const text = blockText(result.content);
    expect(text).toContain(message);
    expect(text).toContain(hint);

    // The call the hint names returns the snapshot.
    const { output } = await compare({
      companies: ['BSX', 'MSFT'],
      concepts: ['shares_outstanding'],
      period_type: 'quarterly',
    });
    expect(line(output.cells, 'BOSTON SCIENTIFIC CORP', 'shares_outstanding')).toEqual([
      ['CY2025Q4', 1482000000, '2026-01-30', 'CY2025Q4I'],
    ]);
  });

  it('flags period ends that differ in any inline column, not only the newest', async () => {
    const { output, text } = await compare({
      companies: ['BSX', 'MSFT', 'ORCL'],
      concepts: ['revenue', 'equity'],
    });

    // The newest column holds Microsoft alone, so it has nothing to compare.
    expect(output.periods).toEqual(['CY2026', 'CY2025', 'CY2024', 'CY2023']);
    expect(
      new Set(output.cells.filter((c) => c.period === 'CY2026').map((c) => c.company)),
    ).toEqual(new Set(['MICROSOFT CORP']));
    const caveat =
      'Period ends differ inside CY2025 — BOSTON SCIENTIFIC CORP ends 2025-12-31, MICROSOFT CORP ends 2025-06-30, ORACLE CORP ends 2026-05-31; also inside CY2024, CY2023. Each company’s fiscal year sits under the calendar year SEC frames it as, and fiscal years ending months apart share that column, so the comparison is approximate; each cell carries its own period_end.';
    expect(output.caveats).toContain(caveat);
    expect(text).toContain(`Caveat: ${caveat}`);
  });

  it('leaves quarterly alignment of snapshots as it was', async () => {
    const { output } = await compare({
      companies: ['MSFT', 'BSX'],
      concepts: ['equity', 'shares_outstanding'],
      period_type: 'quarterly',
      periods: 3,
    });

    expect(line(output.cells, 'MICROSOFT CORP', 'equity')).toEqual([
      ['CY2026Q2', 442387000000, '2026-06-30', 'CY2026Q2I'],
      ['CY2026Q1', 414367000000, '2026-03-31', 'CY2026Q1I'],
      ['CY2025Q4', 390875000000, '2025-12-31', 'CY2025Q4I'],
    ]);
    expect(line(output.cells, 'BOSTON SCIENTIFIC CORP', 'shares_outstanding')).toEqual([
      ['CY2025Q4', 1482000000, '2026-01-30', 'CY2025Q4I'],
    ]);
  });

  it('says fiscal years months apart share an annual column', async () => {
    const { output } = await compare({ companies: ['BSX', 'ORCL'], concepts: ['equity'] });

    const mix = output.caveats.find((c) => c.startsWith('Period ends differ inside CY2025'));
    expect(mix).toBe(
      'Period ends differ inside CY2025 — BOSTON SCIENTIFIC CORP ends 2025-12-31, ORACLE CORP ends 2026-05-31; also inside CY2024, CY2023. Each company’s fiscal year sits under the calendar year SEC frames it as, and fiscal years ending months apart share that column, so the comparison is approximate; each cell carries its own period_end.',
    );
  });

  it('stages the same fiscal-year keys in the dataframe', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_FYEND_ROWS1',
      rowCount: 1,
      expiresAt: '2026-11-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);
    vi.mocked(toDatasetField).mockReturnValueOnce({
      name: 'df_FYEND_ROWS1',
      row_count: 1,
      expires_at: '2026-11-01T00:00:00.000Z',
    });

    await compare({ companies: ['ORCL', 'BSX'], concepts: ['equity'], periods: 1 });

    const rows = at(registerDataframe.mock.calls, 0)[1].rows as Array<{
      company: string;
      period: string;
      period_end: string;
    }>;
    expect(
      rows.filter((r) => r.company === 'ORACLE CORP').map((r) => [r.period, r.period_end]),
    ).toEqual([
      ['CY2025', '2026-05-31'],
      ['CY2024', '2025-05-31'],
      ['CY2023', '2024-05-31'],
      ['CY2022', '2023-05-31'],
    ]);
  });
});

/**
 * Company names, the caller's company and concept inputs, and failure messages are
 * not the tool's text: content[] escapes them as it renders, caveats included, so a
 * CommonMark parse reads back each structuredContent value. An error message carries
 * them raw, since the framework escapes the whole message (#221).
 */
describe('caller and SEC strings in content[] (#221)', () => {
  // A trailing backslash ahead of the quote, colon, or space the render puts after a name.
  const USB = 'US BANCORP \\DE\\';
  const JPM = 'JPMORGAN *CHASE* & CO _x_ `y` <b>z</b> &amp;';
  const UNRESOLVED = '[x](y) *nope* \\';
  const DEFERRED = '*later* \\';
  const UNKNOWN = 'eps *x*';
  const FILLER = ['N1', 'N2', 'N3', 'N4', 'N5', 'N6'];
  /** JPM reports revenue alone, so its assets pair is a gap. */
  const jpmFacts: CompanyFactsResponse = {
    cik: 19617,
    entityName: JPM,
    facts: {
      'us-gaap': {
        Revenues: {
          label: 'Revenues',
          units: { USD: [2024, 2025].map((year) => calendarYear10K('jpm', year, year * 100)) },
        },
      },
    },
  };

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    mockApi.resolveCik.mockImplementation(async (q: string) =>
      q === USB || q === 'usb'
        ? { cik: '0000036104', name: USB, ticker: 'USB' }
        : q === 'JPM'
          ? { cik: '0000019617', name: JPM, ticker: 'JPM' }
          : [],
    );
    mockApi.tryGetCompanyFacts.mockImplementation((cik: string) =>
      cik === '0000036104' ? calendarFiler : jpmFacts,
    );
  });

  it('reads back names, inputs, failure messages, and caveats as structuredContent carries them', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: [USB, 'usb', UNRESOLVED, 'JPM', ...FILLER, DEFERRED],
      concepts: ['revenue', 'assets', UNKNOWN],
      periods: 1,
    });

    expect(result.isError).toBeFalsy();
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.companies.map((c) => [c.input, c.name])).toEqual([
      [USB, USB],
      ['JPM', JPM],
    ]);
    expect(output.deferred_companies).toEqual([DEFERRED]);
    expect(output.unknown_concepts.map((u) => u.concept)).toEqual([UNKNOWN]);
    const failure = output.failed_companies.find((f) => f.input === UNRESOLVED);
    expect(failure?.message).toContain(`'${UNRESOLVED}'`);
    expect(output.caveats).toContain(
      `'usb' names the same company as '${USB}', so the comparison reads it once, under '${USB}'.`,
    );
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(
      `Companies: ${USB} [${USB} → CIK 0000036104, USB]; ${JPM} [JPM → CIK 0000019617, JPM]\n`,
    );
    expect(text).toContain(`Excluded: ${UNRESOLVED} (not_found) — ${failure?.message}\n`);
    expect(text).toContain(`Deferred companies (not read): '${DEFERRED}'\n`);
    expect(text).toContain(`Unknown concept: ${UNKNOWN} — not queried.`);
    expect(text).toContain(`revenue | ${USB} (CIK 0000036104) | CY2025 = `);
    expect(text).toContain(`revenue | ${JPM} (CIK 0000019617) | CY2025 = `);
    expect(text).toContain(`${JPM} (CIK 0000019617) reports no annual assets — tried: Assets`);
    for (const caveat of output.caveats) expect(text.split('\n\n')).toContain(`Caveat: ${caveat}`);
  });

  it('names a deferred input raw in an error message, which reads back once the framework escapes it', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: [UNRESOLVED, ...FILLER, 'N7', 'N8', 'N9', DEFERRED],
      concepts: ['revenue'],
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_companies_resolved');
    const failedInputs = [UNRESOLVED, ...FILLER, 'N7', 'N8', 'N9'];
    expect(error.message).toBe(
      `None of the first 10 supplied companies resolved to a CIK.${notFoundMessages(failedInputs)} Inputs past the first 10 companies were not read — deferred_companies: '${DEFERRED}'.`,
    );
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(`deferred_companies: '${DEFERRED}'.`);
    // A failed input's own message, listed since #231, reads back the same way.
    expect(text).toContain(notFoundMessages([UNRESOLVED]).trim());
  });
});

/** December filers' full years and year-end balances, keyed by the filer's own accession. */
const decemberYear = (prefix: string, year: number, val: number, form = '10-K') =>
  fact({
    frame: `CY${year}`,
    start: `${year}-01-01`,
    end: `${year}-12-31`,
    filed: `${year + 1}-03-01`,
    accn: `${prefix}-${year}`,
    form,
    val,
  });
const decemberBalance = (prefix: string, year: number, val: number, form = '10-K') =>
  fact({
    frame: `CY${year}Q4I`,
    end: `${year}-12-31`,
    filed: `${year + 1}-03-01`,
    accn: `${prefix}-${year}`,
    form,
    val,
  });

/** Route resolveCik and tryGetCompanyFacts over a ticker table. */
function wireFilers(
  filers: Record<string, { cik: string; name: string; facts: CompanyFactsResponse }>,
) {
  mockApi.resolveCik.mockImplementation(async (q: string) => {
    const filer = filers[q];
    return filer ? { cik: filer.cik, name: filer.name, ticker: q } : [];
  });
  mockApi.tryGetCompanyFacts.mockImplementation(
    async (cik: string) => Object.values(filers).find((f) => f.cik === cik)?.facts,
  );
}

/**
 * A filer read under the taxonomy it does not report in (#271): a gap the other
 * taxonomy answers names it, and a company whose statements run later under the other
 * taxonomy gets one caveat naming a separate call, since `taxonomy` applies to every
 * company — all from the payloads in hand.
 */
describe('compareCompaniesTool — taxonomy retry (#271)', () => {
  const TSM = 'TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD';
  /** TSMC's shape: ifrs-full statements and a dei cover fact, nothing under us-gaap. */
  const tsmFacts: CompanyFactsResponse = {
    facts: {
      dei: {
        EntityCommonStockSharesOutstanding: {
          label: 'Shares Outstanding',
          units: { shares: [fact({ frame: 'CY2026Q1I', end: '2026-03-31', form: '20-F' })] },
        },
      },
      'ifrs-full': {
        Revenue: {
          label: 'Revenue',
          units: {
            TWD: [
              decemberYear('tsm', 2023, 2_161, '20-F'),
              decemberYear('tsm', 2024, 2_894, '20-F'),
            ],
          },
        },
        ProfitLossAttributableToOwnersOfParent: {
          label: 'Profit attributable to owners of parent',
          units: { TWD: [decemberYear('tsm', 2024, 1_173, '20-F')] },
        },
        LongtermBorrowings: {
          label: 'Long-term borrowings',
          units: { TWD: [decemberBalance('tsm', 2024, 900, '20-F')] },
        },
      },
    },
  };
  /** SAP's shape: ifrs-full only. */
  const sapFacts: CompanyFactsResponse = {
    facts: {
      'ifrs-full': {
        Revenue: { label: 'Revenue', units: { EUR: [decemberYear('sap', 2025, 36, '20-F')] } },
        ProfitLossAttributableToOwnersOfParent: {
          label: 'Profit attributable to owners of parent',
          units: { EUR: [decemberYear('sap', 2025, 7, '20-F')] },
        },
      },
    },
  };
  /** A us-gaap filer with a calendar fiscal year. */
  const nvdaFacts: CompanyFactsResponse = {
    facts: {
      'us-gaap': {
        Revenues: {
          label: 'Revenues',
          units: {
            USD: [
              decemberYear('nvda', 2024, 130),
              decemberYear('nvda', 2025, 216),
              fact({
                frame: 'CY2025Q4',
                start: '2025-10-01',
                end: '2025-12-31',
                accn: 'nvda-2025',
                val: 68,
              }),
            ],
          },
        },
        NetIncomeLoss: {
          label: 'Net Income (Loss)',
          units: { USD: [decemberYear('nvda', 2024, 73), decemberYear('nvda', 2025, 120)] },
        },
      },
    },
  };
  /** Toyota's shape: us-gaap statements through fiscal 2020, ifrs-full ones after. */
  const tmFacts: CompanyFactsResponse = {
    facts: {
      'us-gaap': {
        Revenues: {
          label: 'Revenues',
          units: {
            JPY: [
              fact({
                frame: 'CY2019',
                start: '2019-04-01',
                end: '2020-03-31',
                accn: 'tm-2020',
                form: '20-F',
                val: 29_929,
              }),
            ],
          },
        },
      },
      'ifrs-full': {
        Revenue: {
          label: 'Revenue',
          units: {
            JPY: [
              fact({
                frame: 'CY2024',
                start: '2024-04-01',
                end: '2025-03-31',
                accn: 'tm-2025',
                form: '20-F',
                val: 48_036,
              }),
            ],
          },
        },
      },
    },
  };

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    wireFilers({
      TSM: { cik: '0001046179', name: TSM, facts: tsmFacts },
      SAP: { cik: '0001000184', name: 'SAP SE', facts: sapFacts },
      NVDA: { cik: '0001045810', name: 'NVIDIA CORP', facts: nvdaFacts },
      TM: { cik: '0001094517', name: 'TOYOTA MOTOR CORP', facts: tmFacts },
    });
  });

  const gapOf = (gaps: ReadonlyArray<Record<string, unknown>>, company: string, concept: string) =>
    gaps.find((g) => g.company === company && g.concept === concept);
  const tsmCaveat = `${TSM}: Retry with taxonomy: "ifrs-full" in a separate call — this company’s financial statements run through a period ending 2024-12-31 under ifrs-full, against none under us-gaap, and taxonomy applies to every company in a call.`;

  it('names the taxonomy and tag each IFRS gap resolves to and one company-prefixed caveat, on both surfaces, leaving the us-gaap filer as it was', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TSM', 'NVDA'],
      concepts: ['revenue', 'net_income'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(gapOf(output.gaps, TSM, 'revenue')).toMatchObject({
      retry_taxonomy: 'ifrs-full',
      retry_tag: 'Revenue',
    });
    expect(gapOf(output.gaps, TSM, 'net_income')).toMatchObject({
      retry_taxonomy: 'ifrs-full',
      retry_tag: 'ProfitLossAttributableToOwnersOfParent',
    });
    expect(output.gaps.filter((g) => g.company === 'NVIDIA CORP')).toEqual([]);
    expect(output.cells.filter((c) => c.company === 'NVIDIA CORP')).toHaveLength(4);
    expect(output.caveats.filter((c) => c.includes('Retry with taxonomy'))).toEqual([tsmCaveat]);

    const text = blockText(result.content);
    expect(text).toMatch(
      /reports no annual revenue — tried: [^\n]* — resolves under ifrs-full to Revenue\n/,
    );
    expect(text).toContain(
      'reports no annual net_income — tried: NetIncomeLoss — resolves under ifrs-full to ProfitLossAttributableToOwnersOfParent',
    );
    expect(text).toContain(`Caveat: ${escapeMarkdownInline(tsmCaveat)}`);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(2);
  });

  it('names a us-gaap filer’s retry back to us-gaap, and nothing for the IFRS filer, under ifrs-full', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TSM', 'NVDA'],
      concepts: ['revenue'],
      taxonomy: 'ifrs-full',
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.gaps).toEqual([
      expect.objectContaining({
        company: 'NVIDIA CORP',
        retry_taxonomy: 'us-gaap',
        retry_tag: 'Revenues',
      }),
    ]);
    expect(output.caveats.filter((c) => c.includes('Retry with taxonomy'))).toEqual([
      'NVIDIA CORP: Retry with taxonomy: "us-gaap" in a separate call — this company’s financial statements run through a period ending 2025-12-31 under us-gaap, against none under ifrs-full, and taxonomy applies to every company in a call.',
    ]);
  });

  it('names the newer taxonomy for a company whose stale profile still answers, though its line resolves', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TM', 'NVDA'],
      concepts: ['revenue'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.cells.some((c) => c.company === 'TOYOTA MOTOR CORP')).toBe(true);
    expect(output.gaps).toEqual([]);
    expect(output.caveats).toContain(
      'TOYOTA MOTOR CORP: Retry with taxonomy: "ifrs-full" in a separate call — this company’s financial statements run through a period ending 2025-03-31 under ifrs-full, against 2020-03-31 under us-gaap, and taxonomy applies to every company in a call.',
    );
  });

  it('leads the no_comparable_data hint with the retry and carries the fields on data.gaps', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TSM', 'SAP'],
      concepts: ['revenue', 'net_income'],
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_comparable_data');
    expect(error.message).toBe(
      'None of the 2 resolved companies report any of the requested concepts for annual periods.',
    );
    const hint = `Retry with taxonomy: "ifrs-full" — ${TSM} and SAP SE report under ifrs-full.`;
    expect(bag(error.data.recovery).hint).toBe(hint);
    expect(
      records(error.data.gaps).map((g) => [g.company, g.concept, g.retry_taxonomy, g.retry_tag]),
    ).toEqual([
      [TSM, 'revenue', 'ifrs-full', 'Revenue'],
      [TSM, 'net_income', 'ifrs-full', 'ProfitLossAttributableToOwnersOfParent'],
      ['SAP SE', 'revenue', 'ifrs-full', 'Revenue'],
      ['SAP SE', 'net_income', 'ifrs-full', 'ProfitLossAttributableToOwnersOfParent'],
    ]);
    // The value to send back renders as a code span, so it copies without escapes.
    expect(readCommonMark(blockText(result.content))).toContain(
      `Recovery: ${hint.replaceAll('ifrs-full', '⟨code_inline:ifrs-full⟩')}`,
    );

    // The call the hint names compares them.
    const retried = await runToolContract(compareCompaniesTool, {
      companies: ['TSM', 'SAP'],
      concepts: ['revenue', 'net_income'],
      taxonomy: 'ifrs-full',
    });
    expect(retried.isError).toBeFalsy();
    expect(compareCompaniesTool.output.parse(retried.structuredContent).gaps).toEqual([]);
  });

  it('names the taxonomy retry in the no_comparable_data contract recovery', () => {
    const entry = compareCompaniesTool.errors?.find((e) => e.reason === 'no_comparable_data');
    expect(entry?.recovery).toBe(
      'Retry with the taxonomy or related tag the hint names, switch period_type, or discover reported concept names with secedgar_search_concepts.',
    );
  });

  it('names no retry on a gap the annual matrix left empty for an off-year-end snapshot (#171)', async () => {
    /** Equity only at mid-year under us-gaap; ifrs-full holds a year-end value and the net income us-gaap lacks. */
    const halfYear: CompanyFactsResponse = {
      facts: {
        'us-gaap': {
          Revenues: { label: 'Revenues', units: { USD: [decemberYear('half', 2024, 10)] } },
          StockholdersEquity: {
            label: "Stockholders' Equity",
            units: {
              USD: [fact({ frame: 'CY2024Q2I', end: '2024-06-30', accn: 'half-q2', form: '10-Q' })],
            },
          },
        },
        'ifrs-full': {
          EquityAttributableToOwnersOfParent: {
            label: 'Equity',
            units: { USD: [decemberBalance('half', 2024, 5)] },
          },
          ProfitLossAttributableToOwnersOfParent: {
            label: 'Profit',
            units: { USD: [decemberYear('half', 2024, 2)] },
          },
        },
      },
    };
    wireFilers({
      HALF: { cik: '0000000077', name: 'HALF CO', facts: halfYear },
      NVDA: { cik: '0001045810', name: 'NVIDIA CORP', facts: nvdaFacts },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['HALF', 'NVDA'],
      concepts: ['equity', 'net_income'],
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    const equity = gapOf(output.gaps, 'HALF CO', 'equity');
    expect(equity).toBeDefined();
    expect(equity).not.toHaveProperty('retry_taxonomy');
    expect(equity).not.toHaveProperty('retry_tag');
    expect(gapOf(output.gaps, 'HALF CO', 'net_income')).toMatchObject({
      retry_taxonomy: 'ifrs-full',
      retry_tag: 'ProfitLossAttributableToOwnersOfParent',
    });
  });

  it('names no retry on a gap period_type emptied, whose concept the requested taxonomy holds', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TM', 'NVDA'],
      concepts: ['revenue'],
      period_type: 'quarterly',
    });

    const output = compareCompaniesTool.output.parse(result.structuredContent);
    const revenue = gapOf(output.gaps, 'TOYOTA MOTOR CORP', 'revenue');
    expect(revenue).toBeDefined();
    expect(revenue).not.toHaveProperty('retry_taxonomy');
    // The profile caveat still names the taxonomy the statements run later under.
    expect(output.caveats.some((c) => c.startsWith('TOYOTA MOTOR CORP: Retry with taxonomy'))).toBe(
      true,
    );
  });
});

/**
 * Caveats never reach an error, so a matrix every pair of which gaps names in its
 * no_comparable_data hint the related tag those companies report, as a raw concept
 * the same call takes (#258, #270).
 */
describe('no_comparable_data names the related tag the gaps’ companies report', () => {
  const debtNote = resolveConcept('debt')?.relatedTags?.find((r) => r.tag === 'LongTermDebt')?.note;
  const netIncomeNote = resolveConcept('net_income')?.relatedTags?.find(
    (r) => r.tag === 'ProfitLoss',
  )?.note;
  /** A bank's shape: an unclassified balance sheet, so LongTermDebt and no noncurrent line. */
  const bank = (prefix: string): CompanyFactsResponse => ({
    facts: {
      'us-gaap': {
        Revenues: {
          label: 'Revenues',
          units: { USD: [decemberYear(prefix, 2024, 100), decemberYear(prefix, 2025, 110)] },
        },
        LongTermDebt: {
          label: 'Long-Term Debt',
          units: { USD: [decemberBalance(prefix, 2024, 300), decemberBalance(prefix, 2025, 320)] },
        },
      },
    },
  });
  /** Illinois Tool Works' shape: ProfitLoss only, annual only. */
  const totalOnly = (prefix: string): CompanyFactsResponse => ({
    facts: {
      'us-gaap': {
        ProfitLoss: {
          label: 'Profit Loss',
          units: { USD: [decemberYear(prefix, 2024, 3), decemberYear(prefix, 2025, 4)] },
        },
      },
    },
  });

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    wireFilers({
      BAC: { cik: '0000070858', name: 'BANK OF AMERICA CORP /DE/', facts: bank('bac') },
      C: { cik: '0000831001', name: 'CITIGROUP INC', facts: bank('c') },
      WFC: { cik: '0000072971', name: 'WELLS FARGO & COMPANY/MN', facts: bank('wfc') },
      ITW: { cik: '0000049826', name: 'ILLINOIS TOOL WORKS INC', facts: totalOnly('itw') },
      PNC: {
        cik: '0000713676',
        name: 'PNC FINANCIAL SERVICES GROUP, INC.',
        facts: totalOnly('pnc'),
      },
      TSM: {
        cik: '0001046179',
        name: 'TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD',
        facts: {
          facts: {
            'ifrs-full': {
              LongtermBorrowings: {
                label: 'Long-term borrowings',
                units: { TWD: [decemberBalance('tsm', 2025, 900, '20-F')] },
              },
            },
          },
        },
      },
    });
  });

  it('names the related tag both banks report, and the call it names compares them', async () => {
    expect(debtNote).toBeDefined();
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['BAC', 'C'],
      concepts: ['debt'],
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_comparable_data');
    const hint = `BANK OF AMERICA CORP /DE/ and CITIGROUP INC report LongTermDebt, which has a different definition and is never substituted for debt: ${debtNote} Pass "LongTermDebt" in concepts to compare it.`;
    expect(bag(error.data.recovery).hint).toBe(hint);
    expect(readCommonMark(blockText(result.content))).toContain(
      `Recovery: ${hint.replaceAll('LongTermDebt', '⟨code_inline:LongTermDebt⟩')}`,
    );

    const recalled = await runToolContract(compareCompaniesTool, {
      companies: ['BAC', 'C'],
      concepts: ['LongTermDebt'],
    });
    const output = compareCompaniesTool.output.parse(recalled.structuredContent);
    expect(output.cells.map((c) => [c.company, c.period, c.value])).toEqual(
      expect.arrayContaining([
        ['BANK OF AMERICA CORP /DE/', 'CY2025', 320],
        ['CITIGROUP INC', 'CY2025', 320],
      ]),
    );
  });

  it('lists three companies reporting one related tag in one sentence', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['BAC', 'C', 'WFC'],
      concepts: ['debt'],
    });

    expect(String(bag(wireError(result).data.recovery).hint)).toMatch(
      /^BANK OF AMERICA CORP \/DE\/, CITIGROUP INC, and WELLS FARGO & COMPANY\/MN report LongTermDebt, /,
    );
  });

  it('names the period type that reaches a related tag the requested one cannot hold', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['ITW', 'PNC'],
      concepts: ['net_income'],
      period_type: 'quarterly',
    });

    const error = wireError(result);
    expect(bag(error.data.recovery).hint).toBe(
      `ILLINOIS TOOL WORKS INC and PNC FINANCIAL SERVICES GROUP, INC. report ProfitLoss, which has a different definition and is never substituted for net_income: ${netIncomeNote} Pass "ProfitLoss" in concepts with period_type: "annual" to compare it.`,
    );

    const recalled = await runToolContract(compareCompaniesTool, {
      companies: ['ITW', 'PNC'],
      concepts: ['ProfitLoss'],
      period_type: 'annual',
    });
    expect(compareCompaniesTool.output.parse(recalled.structuredContent).cells).toHaveLength(4);
  });

  it('names the taxonomy retry first and the related tag after it when both apply', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TSM', 'BAC'],
      concepts: ['debt'],
    });

    const error = wireError(result);
    expect(bag(error.data.recovery).hint).toBe(
      `Retry with taxonomy: "ifrs-full" — TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD reports under ifrs-full. BANK OF AMERICA CORP /DE/ reports LongTermDebt, which has a different definition and is never substituted for debt: ${debtNote} Pass "LongTermDebt" in concepts to compare it.`,
    );
  });

  describe('a total whose parts the gaps’ companies report (#319)', () => {
    const SUM =
      'The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both.';
    const LONG_TERM =
      'LongTermNotesPayable: Noncurrent notes payable only — excludes current maturities.';
    const CURRENT =
      'NotesPayableCurrent: Current notes payable only — excludes noncurrent maturities.';
    /** A December filer reporting each tag at the period ends given: a year, or an interim fact. */
    const filer = (
      prefix: string,
      tags: Record<string, CompanyConceptUnit[]>,
    ): CompanyFactsResponse => ({
      facts: {
        'us-gaap': {
          Revenues: { label: 'Revenues', units: { USD: [decemberYear(prefix, 2025, 110)] } },
          ...Object.fromEntries(
            Object.entries(tags).map(([tag, USD]) => [tag, { label: tag, units: { USD } }]),
          ),
        },
      },
    });
    const interim = (val: number) =>
      fact({ frame: 'CY2026Q1I', end: '2026-03-31', filed: '2026-05-01', form: '10-Q', val });
    const hintOf = async (args: { companies: string[]; concepts: string[] }) => {
      const result = await runToolContract(compareCompaniesTool, args);
      const error = wireError(result);
      expect(error.data.reason).toBe('no_comparable_data');
      return { hint: String(bag(error.data.recovery).hint), text: blockText(result.content) };
    };

    beforeEach(() => {
      wireFilers({
        ADSK: {
          cik: '0000769397',
          name: 'AUTODESK, INC.',
          facts: filer('adsk', {
            LongTermNotesPayable: [decemberBalance('adsk', 2025, 1_987)],
            NotesPayableCurrent: [decemberBalance('adsk', 2025, 499)],
          }),
        },
        PEP: {
          cik: '0000077476',
          name: 'PEPSICO INC',
          facts: filer('pep', {
            LongTermNotesPayable: [decemberBalance('pep', 2025, 40)],
            NotesPayableCurrent: [decemberBalance('pep', 2025, 7)],
            FiniteLivedIntangibleAssetsNet: [decemberBalance('pep', 2025, 1_100)],
            IndefiniteLivedIntangibleAssetsExcludingGoodwill: [
              decemberBalance('pep', 2025, 13_700),
            ],
          }),
        },
        ORCL: {
          cik: '0001341439',
          name: 'ORACLE CORP',
          facts: filer('orcl', {
            LongTermNotesPayable: [decemberBalance('orcl', 2025, 122_300)],
            NotesPayableCurrent: [interim(7_600)],
          }),
        },
        CUR: {
          cik: '0000000009',
          name: 'CURRENT ONLY CO',
          facts: filer('cur', { NotesPayableCurrent: [decemberBalance('cur', 2025, 12)] }),
        },
      });
    });

    it('names both parts and their sum once for the companies reporting both, and the call compares them', async () => {
      const { hint, text } = await hintOf({
        companies: ['ADSK', 'PEP'],
        concepts: ['notes_payable'],
      });

      const lever = `AUTODESK, INC. and PEPSICO INC report LongTermNotesPayable and NotesPayableCurrent. Each has a different definition, and none is substituted for notes_payable. ${LONG_TERM} ${CURRENT} ${SUM} Pass "LongTermNotesPayable" and "NotesPayableCurrent" in concepts to compare them.`;
      expect(hint).toBe(lever);
      expect(readCommonMark(text)).toContain(
        `Recovery: ${lever.replaceAll(/LongTermNotesPayable|NotesPayableCurrent/g, '⟨code_inline:$&⟩')}`,
      );

      const recalled = await runToolContract(compareCompaniesTool, {
        companies: ['ADSK', 'PEP'],
        concepts: ['LongTermNotesPayable', 'NotesPayableCurrent'],
      });
      const { cells } = compareCompaniesTool.output.parse(recalled.structuredContent);
      expect(cells.map((c) => [c.company, c.concept, c.period, c.value])).toEqual(
        expect.arrayContaining([
          ['AUTODESK, INC.', 'LongTermNotesPayable', 'CY2025', 1_987],
          ['AUTODESK, INC.', 'NotesPayableCurrent', 'CY2025', 499],
          ['PEPSICO INC', 'LongTermNotesPayable', 'CY2025', 40],
          ['PEPSICO INC', 'NotesPayableCurrent', 'CY2025', 7],
        ]),
      );
    });

    it('gives each part the period type that reaches it, states the sum once per concept, and leaves a one-part company its own wording', async () => {
      const { hint } = await hintOf({
        companies: ['ORCL', 'ADSK', 'CUR'],
        concepts: ['notes_payable'],
      });

      const both = `LongTermNotesPayable and NotesPayableCurrent. Each has a different definition, and none is substituted for notes_payable. ${LONG_TERM} ${CURRENT}`;
      expect(hint).toBe(
        [
          `ORACLE CORP reports ${both} ${SUM} Pass "LongTermNotesPayable" in concepts, and "NotesPayableCurrent" in concepts with period_type: "quarterly", to compare them.`,
          `AUTODESK, INC. reports ${both} Pass "LongTermNotesPayable" and "NotesPayableCurrent" in concepts to compare them.`,
          'CURRENT ONLY CO reports NotesPayableCurrent, which has a different definition and is never substituted for notes_payable: Current notes payable only — excludes noncurrent maturities. Pass "NotesPayableCurrent" in concepts to compare it.',
        ].join(' '),
      );
    });

    it('states a sum for each concept whose parts it names', async () => {
      const { hint } = await hintOf({
        companies: ['PEP', 'CUR'],
        concepts: ['notes_payable', 'intangible_assets'],
      });

      expect(hint.split(SUM)).toHaveLength(3);
      expect(hint).toContain(
        `PEPSICO INC reports FiniteLivedIntangibleAssetsNet and IndefiniteLivedIntangibleAssetsExcludingGoodwill. Each has a different definition, and none is substituted for intangible_assets. FiniteLivedIntangibleAssetsNet: Finite-lived intangible assets only — excludes indefinite-lived intangibles. IndefiniteLivedIntangibleAssetsExcludingGoodwill: Indefinite-lived intangible assets (excluding goodwill) only — excludes finite-lived intangibles. ${SUM} Pass "FiniteLivedIntangibleAssetsNet" and "IndefiniteLivedIntangibleAssetsExcludingGoodwill" in concepts to compare them.`,
      );
    });
  });

  it('keeps the plain hint when nothing the payloads hold would answer', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['BAC', 'C'],
      concepts: ['goodwill'],
    });

    expect(bag(wireError(result).data.recovery).hint).toBe(
      'Switch period_type, or discover reported concept names with secedgar_search_concepts.',
    );
  });
});

/**
 * Under ifrs-full each company's submissions feed is read beside its companyfacts, and an
 * annual report SEC's XBRL data holds none of the statement facts of is named in one
 * caveat per company, prefixed with its name (#269). The read's deadline, cancel, and
 * strict-mirror rules are tested at their own seam (`annual-report-reads.test.ts`); this
 * pins the wiring.
 */
describe('compareCompaniesTool — annual report missing from SEC’s XBRL data (#269)', () => {
  const TSM = 'TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD';
  const TSM_CIK = '0001046179';
  const SAP_CIK = '0001000184';
  const SONY_CIK = '0000313838';
  const TSM_2026 = '0001628280-26-025362';
  const SONY_2026 = '0001193125-26-274893';
  /** TSMC's shape: ifrs-full statements through CY2024 and a cover fact from its 2026 20-F. */
  const tsmFacts: CompanyFactsResponse = {
    facts: {
      dei: {
        EntityCommonStockSharesOutstanding: {
          label: 'Shares Outstanding',
          units: {
            shares: [fact({ frame: 'CY2026Q1I', end: '2026-03-31', form: '20-F', accn: TSM_2026 })],
          },
        },
      },
      'ifrs-full': {
        Revenue: {
          label: 'Revenue',
          units: {
            TWD: [
              decemberYear('tsm', 2023, 2_161, '20-F'),
              decemberYear('tsm', 2024, 2_894, '20-F'),
            ],
          },
        },
      },
    },
  };
  /** SAP's shape: its newest 20-F's statements are in the payload. */
  const sapFacts: CompanyFactsResponse = {
    facts: {
      'ifrs-full': {
        Revenue: {
          label: 'Revenue',
          units: {
            EUR: [decemberYear('sap', 2024, 34, '20-F'), decemberYear('sap', 2025, 36, '20-F')],
          },
        },
      },
    },
  };
  /** Sony's shape: statements through its fiscal year ending 2025-03-31, framed CY2024. */
  const sonyFacts: CompanyFactsResponse = {
    facts: {
      'ifrs-full': {
        Revenue: {
          label: 'Revenue',
          units: {
            JPY: [
              fact({
                frame: 'CY2024',
                start: '2024-04-01',
                end: '2025-03-31',
                accn: 'sony-2025',
                form: '20-F',
                val: 12_957,
              }),
            ],
          },
        },
      },
    },
  };
  const FEEDS: Record<string, SubmissionsResponse> = {
    [TSM_CIK]: feed([
      ['6-K', '2026-11-12', '2026-10-31', 'tsm-6k', 0],
      ['20-F', '2026-04-16', '2025-12-31', TSM_2026, 1],
      ['20-F', '2025-04-17', '2024-12-31', 'tsm-2024', 1],
    ]),
    [SAP_CIK]: feed([['20-F', '2026-02-26', '2025-12-31', 'sap-2025', 1]]),
    [SONY_CIK]: feed([['20-F', '2026-06-18', '2026-03-31', SONY_2026, 1]]),
  };
  const TSM_CAVEAT = `${TSM}: SEC's XBRL data holds none of the statement facts of this filer's newest annual report, the 20-F for the period ending 2025-12-31, filed 2026-04-16 (accession ${TSM_2026}), so the newest values here come from earlier filings. Read that 20-F's statements with secedgar_get_filing.`;
  const SONY_CAVEAT = `SONY GROUP CORP: SEC's XBRL data holds none of the statement facts of this filer's newest annual report, the 20-F for the period ending 2026-03-31, filed 2026-06-18 (accession ${SONY_2026}), so the newest values here come from earlier filings. Read that 20-F's statements with secedgar_get_filing.`;
  const caveatsOf = (structured: unknown) => (structured as { caveats: string[] }).caveats;

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    wireFilers({
      TSM: { cik: TSM_CIK, name: TSM, facts: tsmFacts },
      SAP: { cik: SAP_CIK, name: 'SAP SE', facts: sapFacts },
      SONY: { cik: SONY_CIK, name: 'SONY GROUP CORP', facts: sonyFacts },
    });
    mockApi.getSubmissions.mockImplementation(async (cik: string) => FEEDS[cik] ?? feed([]));
  });

  /** The answer before #269: the same call with feeds naming no annual report. */
  async function baseline(args: {
    companies: string[];
    concepts: string[];
    taxonomy: 'ifrs-full';
  }) {
    mockApi.getSubmissions.mockResolvedValue(feed([]));
    const result = await runToolContract(compareCompaniesTool, args);
    mockApi.getSubmissions.mockClear();
    mockApi.getSubmissions.mockImplementation(async (cik: string) => FEEDS[cik] ?? feed([]));
    return result;
  }

  it('names TSMC’s 20-F in one caveat prefixed with its name and none for SAP, leaving the rest as before, on both surfaces', async () => {
    const args = {
      companies: ['TSM', 'SAP'],
      concepts: ['revenue'],
      taxonomy: 'ifrs-full' as const,
    };
    const before = await baseline(args);

    const result = await runToolContract(compareCompaniesTool, args);

    expect(caveatsOf(before.structuredContent)).not.toContain(TSM_CAVEAT);
    expect(result.structuredContent).toEqual({
      ...(before.structuredContent as object),
      caveats: [TSM_CAVEAT, ...caveatsOf(before.structuredContent)],
    });
    const text = blockText(result.content);
    expect(text.replace(`\n\nCaveat: ${escapeMarkdownInline(TSM_CAVEAT)}`, '')).toBe(
      blockText(before.content),
    );
    expect(readCommonMark(text)).toContain(TSM_CAVEAT);
  });

  it('names each affected company’s own report', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['SONY', 'SAP', 'TSM'],
      concepts: ['revenue'],
      taxonomy: 'ifrs-full',
    });

    expect(
      caveatsOf(result.structuredContent).filter((c) => c.includes("SEC's XBRL data holds none")),
    ).toEqual([SONY_CAVEAT, TSM_CAVEAT]);
  });

  it('starts each company’s feed read beside the companyfacts reads, after every one of them', async () => {
    const answers: Array<() => void> = [];
    mockApi.tryGetCompanyFacts.mockImplementation(
      (cik: string) =>
        new Promise<CompanyFactsResponse>((resolve) => {
          answers.push(() => resolve(cik === TSM_CIK ? tsmFacts : sapFacts));
        }),
    );

    const call = runToolContract(compareCompaniesTool, {
      companies: ['TSM', 'SAP'],
      concepts: ['revenue'],
      taxonomy: 'ifrs-full',
    });
    await vi.waitFor(() => expect(mockApi.getSubmissions).toHaveBeenCalledTimes(2));

    const factsOrder = mockApi.tryGetCompanyFacts.mock.invocationCallOrder;
    const feedOrder = mockApi.getSubmissions.mock.invocationCallOrder;
    expect(Math.max(...factsOrder)).toBeLessThan(Math.min(...feedOrder));
    expect(mockApi.getSubmissions.mock.calls.map(([cik]) => cik)).toEqual([TSM_CIK, SAP_CIK]);
    for (const answer of answers) answer();
    expect(caveatsOf((await call).structuredContent)).toContain(TSM_CAVEAT);
  });

  it('reads no feed under us-gaap', async () => {
    await runToolContract(compareCompaniesTool, {
      companies: ['TSM', 'SAP'],
      concepts: ['revenue'],
    });

    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('leaves the answer as before when a feed read fails', async () => {
    const args = {
      companies: ['TSM', 'SAP'],
      concepts: ['revenue'],
      taxonomy: 'ifrs-full' as const,
    };
    const before = await baseline(args);
    mockApi.getSubmissions.mockRejectedValue(new Error('SEC EDGAR answered HTTP 503'));

    const result = await runToolContract(compareCompaniesTool, args);

    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(result.content).toEqual(before.content);
  });

  it('leaves no_comparable_data as before: caveats never reach an error', async () => {
    const args = {
      companies: ['TSM', 'SAP'],
      concepts: ['NoSuchTag'],
      taxonomy: 'ifrs-full' as const,
    };
    const before = await baseline(args);

    const result = await runToolContract(compareCompaniesTool, args);

    expect(wireError(result).data.reason).toBe('no_comparable_data');
    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(result.content).toEqual(before.content);
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(2);
  });

  it('adds nothing for a company with no XBRL facts, whatever its feed lists', async () => {
    wireFilers({
      TSM: { cik: TSM_CIK, name: TSM, facts: null as unknown as CompanyFactsResponse },
      SAP: { cik: SAP_CIK, name: 'SAP SE', facts: sapFacts },
    });
    const args = {
      companies: ['TSM', 'SAP'],
      concepts: ['revenue'],
      taxonomy: 'ifrs-full' as const,
    };
    const before = await baseline(args);

    const result = await runToolContract(compareCompaniesTool, args);

    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(
      (result.structuredContent as { failed_companies: Array<{ reason: string }> })
        .failed_companies,
    ).toEqual([expect.objectContaining({ input: 'TSM', reason: 'no_company_facts' })]);
  });

  it('fails with the companyfacts read’s failure once the feed reads have settled', async () => {
    mockApi.tryGetCompanyFacts.mockRejectedValue(new Error('SEC EDGAR answered HTTP 403'));

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TSM', 'SAP'],
      concepts: ['revenue'],
      taxonomy: 'ifrs-full',
    });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('SEC EDGAR answered HTTP 403');
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(2);
  });
});

describe('compareCompaniesTool — #290, #291, #301', () => {
  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    mockApi.getSubmissions.mockResolvedValue(feed([]));
  });

  it('warns about net revenue and points a gap at it without filling it (#410)', async () => {
    const year = (n: number) => ({ label: '', units: { USD: [decemberYear('bank', 2025, n)] } });
    wireFilers({
      AXP: {
        cik: '0000004962',
        name: 'American Express',
        facts: {
          facts: {
            'us-gaap': {
              RevenueFromContractWithCustomerExcludingAssessedTax: year(41304),
              RevenuesNetOfInterestExpense: year(72229),
              InterestIncomeExpenseNet: year(17364),
            },
          },
        },
      },
      GS: {
        cik: '0000886982',
        name: 'Goldman Sachs',
        facts: {
          facts: {
            'us-gaap': {
              RevenuesNetOfInterestExpense: year(58283),
              InterestIncomeExpenseNet: year(13559),
            },
          },
        },
      },
    });
    const r = await runToolContract(compareCompaniesTool, {
      companies: ['AXP', 'GS'],
      concepts: ['revenue', 'netInterestIncome'],
      periods: 1,
    });
    const out = compareCompaniesTool.output.parse(r.structuredContent);
    expect(out.cells.filter((c) => c.concept === 'revenue')).toMatchObject([
      { company: 'American Express', value: 41304 },
    ]);
    expect(out.cells.filter((c) => c.tag === 'InterestIncomeExpenseNet')).toHaveLength(2);
    expect(out.caveats).toContainEqual(
      expect.stringContaining('American Express / revenue: For CY2025'),
    );
    expect(
      out.caveats.some(
        (c) => c.includes('Goldman Sachs') && c.includes('RevenuesNetOfInterestExpense'),
      ),
    ).toBe(true);
    expect(blockText(r.content)).toContain('72,229 USD');
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(2);
  });

  it('emits revenue subset caveat for MET and WMT, none for BNSF or Revenues itself (#290)', async () => {
    const revFiler = (prefix: string, asc606: number, rev: number): CompanyFactsResponse => ({
      facts: {
        'us-gaap': {
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            label: 'Revenue from Contract with Customer',
            units: { USD: [decemberYear(prefix, 2025, asc606)] },
          },
          Revenues: {
            label: 'Revenues',
            units: { USD: [decemberYear(prefix, 2025, rev)] },
          },
        },
      },
    });
    wireFilers({
      MET: {
        cik: '0001099219',
        name: 'METLIFE INC',
        facts: revFiler('met', 2_436_000_000, 77_084_000_000),
      },
      WMT: {
        cik: '0000104169',
        name: 'WALMART INC.',
        facts: revFiler('wmt', 706_413_000_000, 713_163_000_000),
      },
      BNSF: {
        cik: '0000934612',
        name: 'BURLINGTON NORTHERN SANTA FE, LLC',
        facts: revFiler('bnsf', 23_437_000_000, 91_000_000),
      },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['MET', 'WMT', 'BNSF'],
      concepts: ['revenue', 'Revenues'],
      period_type: 'annual',
      periods: 2,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    const metCaveat = output.caveats.find((c) => c.startsWith('METLIFE INC / revenue: '));
    const wmtCaveat = output.caveats.find((c) => c.startsWith('WALMART INC. / revenue: '));
    expect(metCaveat).toContain('CY2025');
    expect(metCaveat).toContain('77,084,000,000 USD');
    expect(metCaveat).toContain('2,436,000,000 USD');
    expect(metCaveat).toContain('"Revenues"');
    expect(wmtCaveat).toContain('713,163,000,000 USD');
    expect(wmtCaveat).toContain('706,413,000,000 USD');
    expect(output.caveats.some((c) => c.startsWith('BURLINGTON NORTHERN'))).toBe(false);
    expect(output.caveats.some((c) => c.includes('/ Revenues:'))).toBe(false);
    expect(blockText(result.content)).toContain(`Caveat: ${escapeMarkdownInline(metCaveat!)}`);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(3);
  });

  it('resolves KHC intangible_assets to total excl. goodwill and points GM/T gaps to related tags (#291)', async () => {
    wireFilers({
      KHC: {
        cik: '0001637459',
        name: 'KRAFT HEINZ CO',
        facts: {
          facts: {
            'us-gaap': {
              Revenues: { label: 'Revenues', units: { USD: [decemberYear('khc', 2025, 25_000)] } },
              FiniteLivedIntangibleAssetsNet: {
                label: 'Finite',
                units: { USD: [decemberBalance('khc', 2025, 3_364_000_000)] },
              },
              IntangibleAssetsNetExcludingGoodwill: {
                label: 'Total',
                units: { USD: [decemberBalance('khc', 2025, 37_529_000_000)] },
              },
            },
          },
        },
      },
      GM: {
        cik: '0001467858',
        name: 'GENERAL MOTORS CO',
        facts: {
          facts: {
            'us-gaap': {
              Revenues: { label: 'Revenues', units: { USD: [decemberYear('gm', 2025, 185_000)] } },
              FiniteLivedIntangibleAssetsNet: {
                label: 'Finite',
                units: { USD: [decemberBalance('gm', 2025, 2_454_000_000)] },
              },
            },
          },
        },
      },
      T: {
        cik: '0000732717',
        name: 'AT&T INC.',
        facts: {
          facts: {
            'us-gaap': {
              Revenues: { label: 'Revenues', units: { USD: [decemberYear('t', 2025, 122_000)] } },
              IndefiniteLivedIntangibleAssetsExcludingGoodwill: {
                label: 'Indefinite',
                units: { USD: [decemberBalance('t', 2025, 130_320_000_000)] },
              },
            },
          },
        },
      },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['KHC', 'GM', 'T'],
      concepts: ['intangible_assets'],
      period_type: 'annual',
      periods: 2,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    expect(output.cells).toEqual([
      expect.objectContaining({
        company: 'KRAFT HEINZ CO',
        tag: 'IntangibleAssetsNetExcludingGoodwill',
        value: 37_529_000_000,
      }),
    ]);
    expect(output.gaps.map((g) => g.company)).toEqual(['GENERAL MOTORS CO', 'AT&T INC.']);
    expect(
      output.caveats.some(
        (c) =>
          c.startsWith('GENERAL MOTORS CO / intangible_assets: ') &&
          c.includes('FiniteLivedIntangibleAssetsNet'),
      ),
    ).toBe(true);
    expect(
      output.caveats.some(
        (c) =>
          c.startsWith('AT&T INC. / intangible_assets: ') &&
          c.includes('IndefiniteLivedIntangibleAssetsExcludingGoodwill'),
      ),
    ).toBe(true);
  });

  it('resolves notes_payable to NotesPayable for BIIB/LOW and points ADSK/ORCL gaps to component tags without JPM fallback (#313)', async () => {
    wireFilers({
      BIIB: {
        cik: '0000875045',
        name: 'BIOGEN INC.',
        facts: {
          facts: {
            'us-gaap': {
              LongTermNotesPayable: {
                label: 'Long-Term Notes Payable',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2024Q4I',
                      end: '2024-12-31',
                      form: '10-K',
                      val: 4_547_200_000,
                    }),
                  ],
                },
              },
              NotesPayableCurrent: {
                label: 'Notes Payable, Current',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2024Q4I',
                      end: '2024-12-31',
                      form: '10-Q',
                      val: 1_748_600_000,
                    }),
                  ],
                },
              },
              NotesPayable: {
                label: 'Notes Payable',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2024Q3I',
                      end: '2024-09-30',
                      form: '10-Q',
                      val: 6_293_900_000,
                    }),
                    fact({
                      frame: 'CY2024Q4I',
                      end: '2024-12-31',
                      form: '10-Q',
                      val: 6_295_800_000,
                    }),
                    fact({
                      frame: 'CY2025Q1I',
                      end: '2025-03-31',
                      form: '10-Q',
                      val: 6_297_800_000,
                    }),
                  ],
                },
              },
            },
          },
        },
      },
      LOW: {
        cik: '0000060667',
        name: "LOWE'S COMPANIES, INC.",
        facts: {
          facts: {
            'us-gaap': {
              NotesPayable: {
                label: 'Notes Payable',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2024Q4I',
                      end: '2025-01-31',
                      form: '10-Q',
                      val: 35_012_000_000,
                    }),
                  ],
                },
              },
            },
          },
        },
      },
      ADSK: {
        cik: '0000769397',
        name: 'AUTODESK, INC.',
        facts: {
          facts: {
            'us-gaap': {
              LongTermNotesPayable: {
                label: 'Long-Term Notes Payable',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2024Q4I',
                      end: '2025-01-31',
                      form: '10-K',
                      val: 1_987_000_000,
                    }),
                  ],
                },
              },
              NotesPayableCurrent: {
                label: 'Notes Payable, Current',
                units: {
                  USD: [
                    fact({ frame: 'CY2024Q4I', end: '2025-01-31', form: '10-K', val: 300_000_000 }),
                  ],
                },
              },
            },
          },
        },
      },
      ORCL: {
        cik: '0001341439',
        name: 'ORACLE CORP',
        facts: {
          facts: {
            'us-gaap': {
              NotesPayableCurrent: {
                label: 'Notes Payable, Current',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2024Q4I',
                      end: '2024-11-30',
                      form: '10-Q',
                      val: 8_162_000_000,
                    }),
                  ],
                },
              },
            },
          },
        },
      },
      JPM: {
        cik: '0000019617',
        name: 'JPMORGAN CHASE & CO',
        facts: {
          facts: {
            'us-gaap': {
              LongTermDebt: {
                label: 'Long-term Debt',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2024Q4I',
                      end: '2024-12-31',
                      form: '10-K',
                      val: 269_929_000_000,
                    }),
                  ],
                },
              },
            },
          },
        },
      },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['BIIB', 'LOW', 'ADSK', 'ORCL', 'JPM'],
      concepts: ['notes_payable'],
      period_type: 'quarterly',
      periods: 10,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    expect(
      output.cells.find((c) => c.company === 'BIOGEN INC.' && c.frame === 'CY2024Q4I'),
    ).toMatchObject({
      period: 'CY2024Q4',
      tag: 'NotesPayable',
      value: 6_295_800_000,
    });
    expect(
      output.cells.find((c) => c.company === "LOWE'S COMPANIES, INC." && c.frame === 'CY2024Q4I'),
    ).toMatchObject({
      period: 'CY2024Q4',
      tag: 'NotesPayable',
      value: 35_012_000_000,
    });
    expect(output.gaps.map((g) => g.company)).toEqual([
      'AUTODESK, INC.',
      'ORACLE CORP',
      'JPMORGAN CHASE & CO',
    ]);
    // Both components and their sum, in the words get_financials and get_snapshot use (#319).
    const adskCaveat =
      'AUTODESK, INC. / notes_payable: None of this concept’s tags carries a standard-period value for this filer, but it reports LongTermNotesPayable through CY2024Q4I (period ending 2025-01-31) and NotesPayableCurrent through CY2024Q4I (period ending 2025-01-31). Each has a different definition, and none is substituted for this concept. LongTermNotesPayable: Noncurrent notes payable only — excludes current maturities. NotesPayableCurrent: Current notes payable only — excludes noncurrent maturities. The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both. Pass "LongTermNotesPayable" or "NotesPayableCurrent" as concept to secedgar_get_financials, or both in concepts to secedgar_compare_companies, to read them.';
    expect(output.caveats.filter((c) => c.startsWith('AUTODESK, INC. / notes_payable: '))).toEqual([
      adskCaveat,
    ]);
    expect(readCommonMark(blockText(result.content))).toContain(adskCaveat);
    expect(
      output.caveats.some(
        (c) => c.startsWith('ORACLE CORP / notes_payable: ') && c.includes('NotesPayableCurrent'),
      ),
    ).toBe(true);
    expect(output.caveats.some((c) => c.startsWith('JPMORGAN CHASE & CO / notes_payable:'))).toBe(
      false,
    );
    const text = blockText(result.content);
    expect(text).toContain('LongTermNotesPayable');
    expect(text).toContain('NotesPayableCurrent');
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(5);
  });

  it('resolves shares_outstanding under dei when taxonomy is ifrs-full (#301)', async () => {
    wireFilers({
      SAP: {
        cik: '0001000184',
        name: 'SAP SE',
        facts: {
          facts: {
            dei: {
              EntityCommonStockSharesOutstanding: {
                label: 'Shares Outstanding',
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
        },
      },
      TSM: {
        cik: '0001046179',
        name: 'TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD',
        facts: {
          facts: {
            dei: {
              EntityCommonStockSharesOutstanding: {
                label: 'Shares Outstanding',
                units: {
                  shares: [
                    fact({
                      frame: 'CY2026Q1I',
                      end: '2026-02-28',
                      form: '20-F',
                      val: 25_932_000_000,
                    }),
                  ],
                },
              },
            },
          },
        },
      },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['SAP', 'TSM'],
      concepts: ['shares_outstanding'],
      taxonomy: 'ifrs-full',
      period_type: 'quarterly',
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    expect(output.gaps).toEqual([]);
    expect(output.cells).toHaveLength(2);
    expect(output.cells.every((c) => c.taxonomy === 'dei')).toBe(true);
    expect(output.cells.map((c) => [c.company, c.value])).toEqual([
      ['SAP SE', 1_166_000_000],
      ['TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD', 25_932_000_000],
    ]);
  });

  // ---- #293: TitleCase raw tags & per-call fallback in compare_companies ----

  it('keeps ["equity", "Equity"] separate under ifrs-full, reading raw Equity alongside friendly equity (#293)', async () => {
    wireFilers({
      BHP: {
        cik: '0000811809',
        name: 'BHP GROUP LTD',
        facts: {
          facts: {
            'ifrs-full': {
              EquityAttributableToOwnersOfParent: {
                label: 'Equity attributable to owners of parent',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2025Q2I',
                      end: '2025-06-30',
                      form: '20-F',
                      val: 47_665_000_000,
                    }),
                  ],
                },
              },
              Equity: {
                label: 'Equity',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2025Q2I',
                      end: '2025-06-30',
                      form: '20-F',
                      val: 52_218_000_000,
                    }),
                  ],
                },
              },
            },
          },
        },
      },
      RIO: {
        cik: '0000863064',
        name: 'RIO TINTO PLC',
        facts: {
          facts: {
            'ifrs-full': {
              EquityAttributableToOwnersOfParent: {
                label: 'Equity attributable to owners of parent',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2025Q4I',
                      end: '2025-12-31',
                      form: '20-F',
                      val: 55_000_000_000,
                    }),
                  ],
                },
              },
              Equity: {
                label: 'Equity',
                units: {
                  USD: [
                    fact({
                      frame: 'CY2025Q4I',
                      end: '2025-12-31',
                      form: '20-F',
                      val: 58_000_000_000,
                    }),
                  ],
                },
              },
            },
          },
        },
      },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['BHP', 'RIO'],
      concepts: ['equity', 'Equity'],
      taxonomy: 'ifrs-full',
      period_type: 'quarterly',
      periods: 2,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    expect(output.concepts.map((c) => c.concept)).toEqual(['equity', 'Equity']);
    expect(
      output.cells.find((c) => c.company === 'BHP GROUP LTD' && c.concept === 'equity')?.value,
    ).toBe(47_665_000_000);
    expect(
      output.cells.find((c) => c.company === 'BHP GROUP LTD' && c.concept === 'Equity')?.value,
    ).toBe(52_218_000_000);
    expect(output.caveats.some((c) => c.includes('same concept as'))).toBe(false);
  });

  it('falls back per-call for Revenue under us-gaap with a caveat and never mixes raw/friendly Cash in one column (#293)', async () => {
    wireFilers({
      GOOGL: {
        cik: '0001652044',
        name: 'Alphabet Inc.',
        facts: {
          facts: {
            'us-gaap': {
              RevenueFromContractWithCustomerExcludingAssessedTax: {
                label: 'Revenue',
                units: { USD: [decemberYear('g', 2024, 350_000_000_000)] },
              },
              Cash: {
                label: 'Cash',
                units: { USD: [decemberBalance('g', 2024, 12_407_000_000)] },
              },
              CashAndCashEquivalentsAtCarryingValue: {
                label: 'Cash and Cash Equivalents',
                units: { USD: [decemberBalance('g', 2024, 23_466_000_000)] },
              },
            },
          },
        },
      },
      AAPL: {
        cik: '0000320193',
        name: 'Apple Inc.',
        facts: {
          facts: {
            'us-gaap': {
              RevenueFromContractWithCustomerExcludingAssessedTax: {
                label: 'Revenue',
                units: { USD: [decemberYear('a', 2024, 391_000_000_000)] },
              },
              // AAPL does NOT report raw us-gaap:Cash, only CashAndCashEquivalentsAtCarryingValue.
              CashAndCashEquivalentsAtCarryingValue: {
                label: 'Cash and Cash Equivalents',
                units: { USD: [decemberBalance('a', 2024, 29_943_000_000)] },
              },
            },
          },
        },
      },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['GOOGL', 'AAPL'],
      concepts: ['Revenue', 'Cash'],
      period_type: 'annual',
      periods: 2,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    // Revenue: neither reports raw us-gaap:Revenue → falls back per-call with caveat.
    expect(output.cells.filter((c) => c.concept === 'Revenue')).toHaveLength(2);
    expect(output.caveats.some((c) => c.includes('raw XBRL tag "Revenue"'))).toBe(true);
    expect(blockText(result.content)).toContain('raw XBRL tag "Revenue"');

    // Cash: GOOGL reports raw us-gaap:Cash → NO fallback; GOOGL gets raw Cash, AAPL gets a gap (no mixed column!).
    const cashCells = output.cells.filter((c) => c.concept === 'Cash');
    expect(cashCells).toHaveLength(1);
    expect(cashCells[0]?.company).toBe('Alphabet Inc.');
    expect(cashCells[0]?.tag).toBe('Cash');
    expect(cashCells[0]?.value).toBe(12_407_000_000);
    expect(output.gaps).toEqual([
      expect.objectContaining({
        company: 'Apple Inc.',
        concept: 'Cash',
        tags_tried: ['Cash'],
      }),
    ]);
    expect(output.caveats.some((c) => c.includes('raw XBRL tag "Cash"'))).toBe(false);
  });

  it('deduplicates TitleCase fallback against an already-requested friendly concept in either order (#293)', async () => {
    wireFilers({
      AAPL: {
        cik: '0000320193',
        name: 'Apple Inc.',
        facts: {
          facts: {
            'us-gaap': {
              Revenues: {
                label: 'Revenues',
                units: { USD: [decemberYear('a', 2024, 391_000_000_000)] },
              },
              StockholdersEquity: {
                label: 'Stockholders Equity',
                units: { USD: [decemberBalance('a', 2024, 56_950_000_000)] },
              },
            },
          },
        },
      },
      JPM: {
        cik: '0000019617',
        name: 'JPMorgan Chase & Co',
        facts: {
          facts: {
            'us-gaap': {
              Revenues: {
                label: 'Revenues',
                units: { USD: [decemberYear('j', 2024, 177_000_000_000)] },
              },
              StockholdersEquity: {
                label: 'Stockholders Equity',
                units: { USD: [decemberBalance('j', 2024, 344_758_000_000)] },
              },
            },
          },
        },
      },
    });

    for (const pair of [
      ['equity', 'Equity'],
      ['Equity', 'equity'],
    ]) {
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['AAPL', 'JPM'],
        concepts: pair,
        period_type: 'annual',
        periods: 2,
      });
      const output = compareCompaniesTool.output.parse(result.structuredContent);

      expect(output.concepts.map((c) => c.concept)).toEqual(['equity']);
      expect(output.cells).toHaveLength(2);
      expect(output.caveats).toHaveLength(1);
      expect(output.caveats[0]).toContain('raw XBRL tag "Equity"');
      expect(output.caveats[0]).toContain("merged 'Equity' with 'equity'");
    }
  });
});

/** The precedence is tabled in tests/services/edgar/filer-name.test.ts; this is its wiring. */
describe('one SEC name per company (#340)', () => {
  /** Revenue whose ASC 606 tag sits below `Revenues`, so the subset caveat fires. */
  const facts = (entityName: string, year: number): CompanyFactsResponse => ({
    entityName,
    facts: {
      'us-gaap': {
        RevenueFromContractWithCustomerExcludingAssessedTax: {
          label: 'Revenue from Contract with Customer',
          units: { USD: [decemberYear('acc', year, 2_000)] },
        },
        Revenues: {
          label: 'Revenues',
          units: { USD: [decemberYear('acc', year, 77_000)] },
        },
      },
    },
  });

  const filers = {
    '719739': {
      match: { cik: '0000719739' },
      facts: facts('SVB Financial Group', 2022),
    },
    'Tesla Motors Inc': {
      match: { cik: '0001318605', name: 'tesla motors inc' },
      facts: facts('Tesla, Inc.', 2025),
    },
    INTC: {
      match: { cik: '0000050863', name: 'INTEL CORP', ticker: 'INTC' },
      facts: facts('Intel Corporation', 2025),
    },
    '36405': { match: { cik: '0000036405' }, facts: facts('', 2025) },
  };

  it('names cells, gaps, every caveat, and the dataframe from it, on both surfaces', async () => {
    mockApi.resolveCik.mockImplementation(
      async (q: string) => filers[q as keyof typeof filers].match,
    );
    mockApi.tryGetCompanyFacts.mockImplementation(
      async (cik: string) => Object.values(filers).find((f) => f.match.cik === cik)?.facts,
    );
    const registerDataframe = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);

    const result = await runToolContract(compareCompaniesTool, {
      companies: Object.keys(filers),
      concepts: ['revenue', 'assets'],
      periods: 1,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    expect(output.companies.map((c) => c.name).sort()).toEqual([
      '36405',
      'INTEL CORP',
      'SVB Financial Group',
      'Tesla, Inc.',
    ]);
    const inWindow = ['36405', 'INTEL CORP', 'Tesla, Inc.'];
    expect(output.cells.map((c) => c.company).sort()).toEqual(inWindow);
    expect(output.gaps.map((g) => g.company).sort()).toEqual([
      '36405',
      'INTEL CORP',
      'SVB Financial Group',
      'Tesla, Inc.',
    ]);
    // The ASC 606 caveat, written after the per-company loop.
    expect(
      output.caveats.flatMap((c) => /^(.+) \/ revenue: .*"Revenues"/.exec(c)?.[1] ?? []).sort(),
    ).toEqual(inWindow);
    // The out-of-window caveat, which names the filer that stopped reporting.
    expect(output.caveats).toContainEqual(
      expect.stringContaining('for SVB Financial Group (newest CY2022)'),
    );
    const { rows } = at(registerDataframe.mock.calls, 0)[1];
    expect([...new Set(rows.map((r: { company: string }) => r.company))].sort()).toEqual([
      '36405',
      'INTEL CORP',
      'SVB Financial Group',
      'Tesla, Inc.',
    ]);
    const text = blockText(result.content);
    expect(text).toContain('SVB Financial Group [719739 → CIK 0000719739]');
    for (const surface of [text, JSON.stringify(result.structuredContent)]) {
      expect(surface).not.toContain('tesla motors inc');
      expect(surface).not.toContain('Intel Corporation');
    }
  });

  it('gives a former-name match its listed ticker, and an unlisted filer none', async () => {
    mockApi.resolveCik.mockImplementation(
      async (q: string) => filers[q as keyof typeof filers].match,
    );
    // The index answers for the former name alone; INTC's own match already carries its ticker.
    mockApi.cikToTicker.mockImplementation(async (cik: string) =>
      cik === '0001318605' ? 'TSLA' : undefined,
    );
    mockApi.tryGetCompanyFacts.mockImplementation(
      async (cik: string) => Object.values(filers).find((f) => f.match.cik === cik)?.facts,
    );

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['Tesla Motors Inc', '719739', 'INTC'],
      concepts: ['revenue'],
    });

    expect(compareCompaniesTool.output.parse(result.structuredContent).companies).toEqual([
      { input: 'Tesla Motors Inc', cik: '0001318605', name: 'Tesla, Inc.', ticker: 'TSLA' },
      { input: '719739', cik: '0000719739', name: 'SVB Financial Group' },
      { input: 'INTC', cik: '0000050863', name: 'INTEL CORP', ticker: 'INTC' },
    ]);
    const text = blockText(result.content);
    expect(text).toContain('Tesla, Inc. [Tesla Motors Inc → CIK 0001318605, TSLA]');
    expect(text).toContain('SVB Financial Group [719739 → CIK 0000719739]');
  });
});

describe('annual interior holes (#344) and unit-aware rounding (#348)', () => {
  it('emits annual hole caveats for WDC and STX revenue with zero extra requests, combining with WDC basis break', async () => {
    const wdc = recordedFacts('WDC');
    const stx = recordedFacts('STX');
    wireFilers({
      WDC: { cik: '0000106040', name: wdc.entityName ?? 'WESTERN DIGITAL CORP', facts: wdc },
      STX: {
        cik: '0001137789',
        name: stx.entityName ?? 'Seagate Technology Holdings plc',
        facts: stx,
      },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['WDC', 'STX'],
      concepts: ['revenue'],
      period_type: 'annual',
      periods: 12,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    // Zero extra SEC requests: exactly one tryGetCompanyFacts per company.
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(2);
    expect(output.gaps).toEqual([]);
    expect(output.periods).toHaveLength(12);
    expect(output.periods).toEqual([
      'CY2026',
      'CY2024',
      'CY2023',
      'CY2022',
      'CY2021',
      'CY2020',
      'CY2018',
      'CY2017',
      'CY2016',
      'CY2015',
      'CY2013',
      'CY2012',
    ]);

    const wdcHoleIdx = output.caveats.findIndex((c) =>
      c.startsWith(`${wdc.entityName} / revenue: No annual cell covers `),
    );
    const wdcBreakIdx = output.caveats.findIndex((c) =>
      c.startsWith(`${wdc.entityName} / revenue: These consecutive values`),
    );
    const stxHole = output.caveats.find((c) =>
      c.startsWith(`${stx.entityName} / revenue: No annual cell covers `),
    );
    expect(wdcHoleIdx).toBeGreaterThanOrEqual(0);
    expect(wdcBreakIdx).toBeGreaterThan(wdcHoleIdx);
    expect(stxHole).toBeDefined();

    const wdcHole = output.caveats[wdcHoleIdx];
    expect(wdcHole).toContain('2011-07-02 to 2012-06-29, between CY2011 and CY2012');
    expect(wdcHole).toContain('2016-07-02 to 2017-06-30, between CY2016 and CY2017');
    expect(wdcHole).toContain('2022-07-02 to 2023-06-30, between CY2022 and CY2023');
    expect(wdcHole).toContain('12,478,000,000 USD');
    expect(wdcHole).toContain('19,093,000,000 USD');
    expect(wdcHole).toContain('6,255,000,000 USD');
    expect(wdcHole).toContain('0000106040-25-000038');
    expect(wdcHole).not.toMatch(/CY2014|CY2019|CY2025/);

    expect(stxHole).toContain('2011-07-02 to 2012-06-29, between CY2011 and CY2012');
    expect(stxHole).toContain('2016-07-02 to 2017-06-30, between CY2016 and CY2017');
    expect(stxHole).toContain('2022-07-02 to 2023-06-30, between CY2022 and CY2023');
    expect(stxHole).toContain('14,939,000,000 USD');
    expect(stxHole).toContain('10,771,000,000 USD');
    expect(stxHole).toContain('7,384,000,000 USD');
    expect(stxHole).toContain('0001137789-25-000157');
    expect(stxHole).not.toMatch(/CY2014|CY2019|CY2025/);

    // content[] matches structuredContent.caveats identically.
    const text = blockText(result.content);
    for (const caveat of output.caveats) {
      expect(text).toContain(`Caveat: ${escapeMarkdownInline(caveat)}`);
    }
  });

  it('catches boundary holes straddling periods slice, gives in concepts recipe, and avoids duplicate definitions', async () => {
    const tsla = recordedFacts('TSLA');
    const cat = recordedFacts('CAT');
    wireFilers({
      TSLA: { cik: '0001318605', name: tsla.entityName ?? 'Tesla, Inc.', facts: tsla },
      CAT: { cik: '0000018230', name: cat.entityName ?? 'CATERPILLAR INC', facts: cat },
    });

    // periods: 4 leaves CY2013/CY2009 well outside the inline slice, yet full aligned series still catches both holes.
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TSLA', 'CAT'],
      concepts: ['operating_cash_flow', 'cash', 'net_income'],
      period_type: 'annual',
      periods: 4,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    const tslaOcf = output.caveats.find((c) =>
      c.startsWith(`${tsla.entityName} / operating_cash_flow: No annual cell covers `),
    );
    expect(tslaOcf).toContain('2014-01-01 to 2015-12-31, between CY2013 and CY2016');
    expect(tslaOcf).toContain(
      'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations holds CY2014 and CY2015.',
    );
    expect(tslaOcf).toContain(
      'Pass "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations" in concepts to read it.',
    );

    const catCash = output.caveats.find((c) =>
      c.startsWith(`${cat.entityName} / cash: No annual cell falls on `),
    );
    expect(catCash).toContain('2010-12-31 to 2019-12-31, between CY2009 and CY2020');
    expect(catCash).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents holds 2015-12-31 to 2019-12-31.',
    );
    expect(catCash).toContain(
      'Pass "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents" in concepts to read it.',
    );

    // CAT net_income already defines ProfitLoss via conceptLineCaveats, so the hole caveat omits the duplicate definition.
    const catNiCaveats = output.caveats.filter((c) =>
      c.startsWith(`${cat.entityName} / net_income: `),
    );
    const catNiHole = catNiCaveats.find((c) => c.includes('No annual cell covers '));
    expect(catNiHole).toMatch(/The related tag ProfitLoss holds CY2011 to CY2020\.$/);
    expect(catNiCaveats.filter((c) => c.includes('noncontrolling interests'))).toHaveLength(1);

    const text = blockText(result.content);
    for (const caveat of output.caveats) {
      expect(text).toContain(`Caveat: ${escapeMarkdownInline(caveat)}`);
    }
  });

  it('reports aligned-key collisions accurately on WDC and STX balance-sheet instants beside duration concepts', async () => {
    const wdc = recordedFacts('WDC');
    const stx = recordedFacts('STX');
    wireFilers({
      WDC: { cik: '0000106040', name: wdc.entityName ?? 'WESTERN DIGITAL CORP', facts: wdc },
      STX: {
        cik: '0001137789',
        name: stx.entityName ?? 'Seagate Technology Holdings plc',
        facts: stx,
      },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['WDC', 'STX'],
      concepts: ['assets', 'revenue'],
      period_type: 'annual',
      periods: 12,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    for (const entity of [wdc.entityName, stx.entityName]) {
      const assetsHole = output.caveats.find((c) =>
        c.startsWith(`${entity} / assets: No annual cell falls on `),
      );
      expect(assetsHole).toContain('the fiscal-year end 2023-06-30, between CY2022 and CY2023');
      expect(assetsHole).toContain(
        '2023-06-30 aligns to CY2023 (frame CY2023Q2I), the key another cell holds, so no cell holds it.',
      );
      expect(assetsHole).not.toContain('This series reads one tag and leaves Assets out.');
      expect(assetsHole).not.toContain('CY2022Q2I');
    }
    const text = blockText(result.content);
    for (const caveat of output.caveats) {
      expect(text).toContain(`Caveat: ${escapeMarkdownInline(caveat)}`);
    }
  });

  it('emits no annual-hole caveat under period_type quarterly', async () => {
    const tsla = recordedFacts('TSLA');
    const cat = recordedFacts('CAT');
    wireFilers({
      TSLA: { cik: '0001318605', name: tsla.entityName ?? 'Tesla, Inc.', facts: tsla },
      CAT: { cik: '0000018230', name: cat.entityName ?? 'CATERPILLAR INC', facts: cat },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['TSLA', 'CAT'],
      concepts: ['operating_cash_flow', 'cash'],
      period_type: 'quarterly',
      periods: 12,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);
    expect(output.caveats.filter((c) => c.includes('No annual cell'))).toEqual([]);
  });

  it('inherits #348 unit-aware rounding suppression in basisBreakCaveat while preserving real inline breaks', async () => {
    const hpe = recordedFacts('HPE');
    const rtx = recordedFacts('RTX');
    // Synthetic inline window containing BOTH a cent-rounded pair (0.06 -> 0.055) and a real
    // revision (0.475 -> 0.95) inside the recent periods shown by compare_companies.
    const unframed = (overrides: Partial<CompanyConceptUnit>): CompanyConceptUnit => ({
      accn: 'acc-1',
      end: '2024-12-31',
      filed: '2025-02-01',
      form: '10-Q',
      fp: 'Q1',
      fy: 2024,
      val: 1,
      ...overrides,
    });
    const synthDps: CompanyFactsResponse = {
      entityName: 'SYNTH DPS CO',
      facts: {
        'us-gaap': {
          CommonStockDividendsPerShareDeclared: {
            label: 'Dividends Per Share',
            units: {
              'USD/shares': [
                // Rounded pair CY2023Q4 -> CY2024Q1 (0.06 -> 0.055): must NOT produce a break.
                fact({
                  frame: 'CY2023Q4',
                  start: '2023-10-01',
                  end: '2023-12-31',
                  filed: '2024-02-01',
                  form: '10-Q',
                  accn: 's-23q4',
                  val: 0.06,
                }),
                unframed({
                  start: '2024-01-01',
                  end: '2024-03-31',
                  filed: '2024-05-01',
                  accn: 's-24q1-a',
                  val: 0.06,
                }),
                fact({
                  frame: 'CY2024Q1',
                  start: '2024-01-01',
                  end: '2024-03-31',
                  filed: '2025-05-01',
                  form: '10-Q',
                  accn: 's-24q1-b',
                  val: 0.055,
                }),
                // Genuine revision CY2024Q2 (0.475 -> 0.95): MUST produce a break against CY2024Q1.
                unframed({
                  start: '2024-04-01',
                  end: '2024-06-30',
                  filed: '2024-08-01',
                  accn: 's-24q2-a',
                  val: 0.475,
                }),
                fact({
                  frame: 'CY2024Q2',
                  start: '2024-04-01',
                  end: '2024-06-30',
                  filed: '2025-08-01',
                  form: '10-Q',
                  accn: 's-24q2-b',
                  val: 0.95,
                }),
              ],
            },
          },
        },
      },
    };
    wireFilers({
      SYN: { cik: '0009999001', name: 'SYNTH DPS CO', facts: synthDps },
      HPE: { cik: '0001645590', name: hpe.entityName ?? 'HPE', facts: hpe },
      RTX: { cik: '0000101829', name: rtx.entityName ?? 'RTX', facts: rtx },
    });

    const result = await runToolContract(compareCompaniesTool, {
      companies: ['SYN', 'HPE', 'RTX'],
      concepts: ['dividends_per_share'],
      period_type: 'quarterly',
      periods: 12,
    });
    const output = compareCompaniesTool.output.parse(result.structuredContent);

    const synBreak = output.caveats.find((c) =>
      c.startsWith('SYNTH DPS CO / dividends_per_share: These consecutive values'),
    );
    expect(synBreak).toBeDefined();
    expect(synBreak).toContain('CY2024Q1 to CY2024Q2:');
    expect(synBreak).not.toContain('CY2023Q4 to CY2024Q1:');
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(3);
  });
});

/**
 * A company that reports a concept, but not for the period type compared, while a related
 * tag has that period type (#395): its gap names the tag, from the payload in hand.
 */
describe('a related tag holds the period type a gap lacks (#395)', () => {
  const quarter = (prefix: string, y: number, q: 1 | 2 | 3) =>
    fact({
      frame: `CY${y}Q${q}`,
      start: `${y}-0${q * 3 - 2}-01`,
      end: `${y}-0${q * 3}-${q === 1 ? 31 : 30}`,
      filed: `${y}-11-01`,
      accn: `${prefix}-${y}q${q}`,
      form: '10-Q',
      fp: `Q${q}`,
      val: q,
    });
  const filer = (tags: Record<string, CompanyConceptUnit[]>): CompanyFactsResponse => ({
    facts: {
      'us-gaap': Object.fromEntries(
        Object.entries(tags).map(([tag, USD]) => [tag, { label: tag, units: { USD } }]),
      ),
    },
  });
  /** PNC's shape: NetIncomeLoss in current quarters, the years under ProfitLoss alone. */
  const quartersOnly = (prefix: string) =>
    filer({
      NetIncomeLoss: [quarter(prefix, 2026, 2), quarter(prefix, 2026, 3)],
      ProfitLoss: [
        decemberYear(prefix, 2024, 40),
        decemberYear(prefix, 2025, 50),
        quarter(prefix, 2026, 3),
      ],
    });
  const note =
    'Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total.';

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    wireFilers({
      PNC: { cik: '0000713676', name: 'PNC FINANCIAL', facts: quartersOnly('pnc') },
      OII: { cik: '0000073756', name: 'OCEANEERING', facts: quartersOnly('oii') },
      IBM: {
        cik: '0000051143',
        name: 'IBM CORP',
        facts: filer({
          NetIncomeLoss: [decemberYear('ibm', 2025, 9), quarter('ibm', 2026, 3)],
          ProfitLoss: [decemberYear('ibm', 2025, 10), quarter('ibm', 2026, 3)],
        }),
      },
    });
  });

  it('names ProfitLoss and its newest year on the gap alone, once, on both surfaces', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['PNC', 'IBM'],
      concepts: ['net_income'],
    });

    const caveat = `PNC FINANCIAL / net_income: None of this concept’s tags carries an annual value for this filer, but it reports annual ProfitLoss through CY2025 (period ending 2025-12-31). ProfitLoss has a different definition and is never substituted for this concept: ${note} Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "annual" to read it.`;
    const { caveats, gaps } = compareCompaniesTool.output.parse(result.structuredContent);
    expect(gaps.map(({ company }) => company)).toEqual(['PNC FINANCIAL']);
    expect(caveats.filter((c) => c.includes('ProfitLoss'))).toEqual([caveat]);
    expect(readCommonMark(blockText(result.content))).toContain(`Caveat: ${caveat}`);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(2);
  });

  it('names it in the error hint when every pair is a gap', async () => {
    const result = await runToolContract(compareCompaniesTool, {
      companies: ['PNC', 'OII'],
      concepts: ['net_income'],
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_comparable_data');
    expect(bag(error.data.recovery).hint).toBe(
      `PNC FINANCIAL and OCEANEERING report ProfitLoss, which has a different definition and is never substituted for net_income: ${note} Pass "ProfitLoss" in concepts to compare it. Newest annual ProfitLoss period: for PNC FINANCIAL and OCEANEERING, CY2025 (period ending 2025-12-31).`,
    );

    const recalled = await runToolContract(compareCompaniesTool, {
      companies: ['PNC', 'OII'],
      concepts: ['ProfitLoss'],
    });
    const { cells } = compareCompaniesTool.output.parse(recalled.structuredContent);
    expect(cells.filter(({ period }) => period === 'CY2025').map((c) => c.period_end)).toEqual([
      '2025-12-31',
      '2025-12-31',
    ]);
  });

  /** Beside {@link quartersOnly}, the other shapes a company's own and related tags come in. */
  const caveatsFor = async (args: Record<string, unknown>) => {
    const result = await runToolContract(compareCompaniesTool, args as never);
    const { caveats, cells, gaps } = compareCompaniesTool.output.parse(result.structuredContent);
    const text = readCommonMark(blockText(result.content));
    for (const caveat of caveats) expect(text).toContain(`Caveat: ${caveat}`);
    return { caveats, cells, gaps };
  };
  const wire = (facts: CompanyFactsResponse) =>
    wireFilers({
      AAA: { cik: '0000000001', name: 'AAA CO', facts },
      IBM: {
        cik: '0000051143',
        name: 'IBM CORP',
        facts: filer({
          NetIncomeLoss: [decemberYear('ibm', 2025, 9), quarter('ibm', 2026, 3)],
          LongTermDebtNoncurrent: [decemberBalance('ibm', 2025, 60)],
        }),
      },
    });
  const own = (period: 'an annual' | 'a quarterly') =>
    `AAA CO / net_income: None of this concept’s tags carries ${period} value for this filer, but it reports`;
  const read = (period: 'annual' | 'quarterly') =>
    `ProfitLoss has a different definition and is never substituted for this concept: ${note} Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "${period}" to read it.`;

  it('names the quarters a related tag has when quarters are compared', async () => {
    wire(
      filer({
        NetIncomeLoss: [decemberYear('a', 2025, 5), decemberYear('a', 2026, 6)],
        ProfitLoss: [quarter('a', 2026, 3)],
      }),
    );
    const { caveats, gaps } = await caveatsFor({
      companies: ['AAA', 'IBM'],
      concepts: ['net_income'],
      period_type: 'quarterly',
    });
    expect(gaps.map(({ company }) => company)).toEqual(['AAA CO']);
    expect(caveats.filter((c) => c.includes('ProfitLoss'))).toEqual([
      `${own('a quarterly')} quarterly ProfitLoss through CY2026Q3 (period ending 2026-09-30). ${read('quarterly')}`,
    ]);
  });

  it('adds only the year to the newer-tag pointer of a series that stopped, and in the error hint after it', async () => {
    const stopped = filer({
      NetIncomeLoss: [quarter('a', 2021, 3)],
      ProfitLoss: [decemberYear('a', 2025, 50), quarter('a', 2026, 3)],
    });
    wire(stopped);
    const { caveats } = await caveatsFor({ companies: ['AAA', 'IBM'], concepts: ['net_income'] });
    expect(caveats.filter((c) => c.includes('ProfitLoss'))).toEqual([
      `AAA CO / net_income: This series ends at CY2021Q3 (period ending 2021-09-30), but this filer reports ProfitLoss through CY2026Q3 (period ending 2026-09-30). ProfitLoss has a different definition and is never substituted for this concept: ${note} Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it (period_type "quarterly" reaches CY2026Q3).`,
      `${own('an annual')} annual ProfitLoss through CY2025 (period ending 2025-12-31).`,
    ]);

    // Beside one that reports only ProfitLoss, whose sentence stays as it was, and a March year end.
    wireFilers({
      AAA: { cik: '0000000001', name: 'AAA CO', facts: stopped },
      ITW: {
        cik: '0000049826',
        name: 'ITW INC',
        facts: filer({ ProfitLoss: [decemberYear('itw', 2025, 3)] }),
      },
      KD: {
        cik: '0001867072',
        name: 'KD CO',
        facts: filer({
          NetIncomeLoss: [quarter('kd', 2026, 3)],
          ProfitLoss: [fact({ frame: 'CY2025', start: '2025-04-01', end: '2026-03-31' })],
        }),
      },
    });
    const hintOf = async (companies: string[]) => {
      const result = await runToolContract(compareCompaniesTool, {
        companies,
        concepts: ['net_income'],
      });
      return String(bag(wireError(result).data.recovery).hint);
    };
    const sentence = `report ProfitLoss, which has a different definition and is never substituted for net_income: ${note} Pass "ProfitLoss" in concepts to compare it.`;
    expect(await hintOf(['ITW', 'AAA', 'KD'])).toBe(
      `ITW INC, AAA CO, and KD CO ${sentence} Newest annual ProfitLoss period: for AAA CO, CY2025 (period ending 2025-12-31); for KD CO, CY2025 (period ending 2026-03-31).`,
    );
  });

  it('names a balance on a fiscal-year end, beside the caveat that the concept’s own are interim', async () => {
    const interim = fact({
      frame: 'CY2026Q3I',
      end: '2026-09-30',
      filed: '2026-11-01',
      form: '10-Q',
      val: 4,
    });
    wire(
      filer({
        Revenues: [decemberYear('a', 2025, 90)],
        LongTermDebtNoncurrent: [interim],
        LongTermDebt: [decemberBalance('a', 2025, 5), interim],
      }),
    );
    const { caveats } = await caveatsFor({ companies: ['AAA', 'IBM'], concepts: ['debt'] });
    expect(caveats.filter((c) => c.startsWith('AAA CO / debt'))).toEqual([
      'AAA CO / debt: every value is a point-in-time snapshot off the company’s fiscal-year ends (newest 2026-09-30, frame CY2026Q3I), so the annual matrix holds none — period_type "quarterly" aligns them on calendar quarters.',
      'AAA CO / debt: None of this concept’s tags carries an annual value (one dated on a fiscal-year end) for this filer, but it reports annual LongTermDebt through CY2025Q4I (period ending 2025-12-31). LongTermDebt has a different definition and is never substituted for this concept: Long-term debt including current maturities; the primary line for filers with an unclassified balance sheet (banks) and others that tag only the total. Pass "LongTermDebt" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "annual" to read it.',
    ]);
  });

  describe('a first period of a few weeks, which SEC frames as an instant', () => {
    const weeks = (start: string, end: string, frame: string) =>
      fact({ frame, start, end, filed: '2026-03-01', val: -1 });
    const pointer = `${own('an annual')} annual ProfitLoss through CY2025 (period ending 2025-12-31). ${read('annual')}`;
    const years = [decemberYear('a', 2025, 50), quarter('a', 2026, 3)];

    it('is not called a snapshot off the fiscal-year ends (BridgeBio)', async () => {
      wire(
        filer({
          NetIncomeLoss: [weeks('2019-05-18', '2019-06-30', 'CY2019Q2I'), quarter('a', 2026, 3)],
          ProfitLoss: years,
        }),
      );
      const { caveats } = await caveatsFor({ companies: ['AAA', 'IBM'], concepts: ['net_income'] });
      expect(caveats.filter((c) => c.startsWith('AAA CO / net_income'))).toEqual([pointer]);
    });

    it('leaves the year and the quarter it falls in to the value SEC frames as one (NETSTREIT)', async () => {
      // A predecessor's year to 2025-12-22, then the successor's first days to the year end.
      wire(
        filer({
          NetIncomeLoss: [
            weeks('2025-12-23', '2025-12-31', 'CY2025Q4I'),
            fact({ frame: 'CY2025', start: '2025-01-01', end: '2025-12-22', val: 5_989 }),
            fact({ frame: 'CY2025Q4', start: '2025-10-01', end: '2025-12-22', val: 1_400 }),
            decemberYear('a', 2024, 4_000),
          ],
          // Another line runs the full year, so 2025-12-31 is a fiscal-year end.
          Revenues: [decemberYear('a', 2025, 90)],
        }),
      );
      for (const [period_type, period, value] of [
        ['annual', 'CY2025', 5_989],
        ['quarterly', 'CY2025Q4', 1_400],
      ] as const) {
        const { cells, caveats } = await caveatsFor({
          companies: ['AAA', 'IBM'],
          concepts: ['net_income'],
          period_type,
        });
        expect(caveats.join(' ')).not.toContain('2025-12-23');
        expect(
          cells
            .filter((cell) => cell.company === 'AAA CO' && cell.period === period)
            .map((cell) => [cell.frame, cell.value]),
        ).toEqual([[period, value]]);
      }
    });

    it('keeps the quarter reachable beside a newer year (#404)', async () => {
      wire(
        filer({
          NetIncomeLoss: [weeks('2025-06-10', '2025-06-30', 'CY2025Q2I')],
          ProfitLoss: [decemberYear('a', 2025, 50), quarter('a', 2025, 3)],
        }),
      );
      const { caveats } = await caveatsFor({
        companies: ['AAA', 'IBM'],
        concepts: ['net_income'],
        period_type: 'quarterly',
      });
      expect(caveats.join(' ')).toContain('period_type: "quarterly"');
      expect(caveats.join(' ').match(/never substituted/g)).toHaveLength(1);
    });

    it('keeps the quarterly pointer when the own tag holds only weeks (#404)', async () => {
      wire(
        filer({
          NetIncomeLoss: [weeks('2025-12-10', '2025-12-31', 'CY2025Q4I')],
          ProfitLoss: [quarter('a', 2025, 3)],
        }),
      );
      const { caveats } = await caveatsFor({
        companies: ['AAA', 'IBM'],
        concepts: ['net_income'],
        period_type: 'quarterly',
      });
      expect(caveats).toContainEqual(
        expect.stringContaining('quarterly ProfitLoss through CY2025Q3'),
      );
    });

    it('does not pass for the year when it ends on a fiscal-year end', async () => {
      wire(
        filer({
          NetIncomeLoss: [weeks('2025-12-10', '2025-12-31', 'CY2025Q4I'), quarter('a', 2026, 3)],
          ProfitLoss: years,
        }),
      );
      const { caveats, cells } = await caveatsFor({
        companies: ['AAA', 'IBM'],
        concepts: ['net_income'],
      });
      expect(cells.find(({ company }) => company === 'AAA CO')).toBeUndefined();
      expect(caveats.filter((c) => c.includes('ProfitLoss'))).toEqual([pointer]);
      expect(caveats).toContainEqual(
        expect.stringContaining('-1 USD from 2025-12-10 to 2025-12-31'),
      );
    });

    const shortEps = {
      facts: {
        'us-gaap': {
          EarningsPerShareBasic: {
            label: 'Basic EPS',
            units: {
              'USD/shares': [{ ...weeks('2025-01-01', '2025-01-14', 'CY2024Q4I'), val: 24.74 }],
            },
          },
        },
      },
    };

    it('keeps short EPS out of both the matrix and dataframe (#405)', async () => {
      const registerDataframe = vi.fn();
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
      wireFilers({
        VRM: { cik: '0001580864', name: 'VROOM', facts: shortEps },
        BBB: {
          cik: '0000000002',
          name: 'BBB CO',
          facts: filer({
            NetIncomeLoss: [fact({ frame: 'CY2024Q4', start: '2024-10-01' })],
            Assets: [decemberBalance('b', 2024, 58)],
          }),
        },
      });
      const { cells, caveats } = await caveatsFor({
        companies: ['VRM', 'BBB'],
        concepts: ['eps_basic', 'net_income', 'assets'],
        period_type: 'quarterly',
        periods: 1,
      });
      expect(cells.map((c) => c.concept)).toEqual(['net_income', 'assets']);
      expect(at(registerDataframe.mock.calls)[1].rows).toHaveLength(2);
      expect(caveats).toContainEqual(
        expect.stringContaining('24.74 USD/shares from 2025-01-01 to 2025-01-14'),
      );
      expect(caveats.join(' ')).not.toContain('Period ends differ');
    });

    it('does not suggest comparing a related tag that holds only short rows (#405)', async () => {
      wire(filer({ ProfitLoss: [weeks('2025-12-10', '2025-12-31', 'CY2025Q4I')] }));
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['AAA', 'IBM'],
        concepts: ['net_income'],
        period_type: 'quarterly',
      });
      const { caveats } = compareCompaniesTool.output.parse(result.structuredContent);
      const pointer = caveats.find((c) => c.includes('ProfitLoss'));
      expect(pointer).toContain('secedgar_get_financials');
      expect(pointer).not.toContain('secedgar_compare_companies');
    });

    it.each(['annual', 'quarterly'] as const)(
      'redirects an empty %s matrix to short related values (#405)',
      async (period_type) => {
        const facts = filer({
          ...(period_type === 'annual'
            ? { NetIncomeLoss: [weeks('2025-06-10', '2025-06-30', 'CY2025Q2I')] }
            : {}),
          ProfitLoss: [weeks('2025-12-10', '2025-12-31', 'CY2025Q4I')],
        });
        wireFilers({
          AAA: { cik: '0000000001', name: 'AAA CO', facts },
          BBB: { cik: '0000000002', name: 'BBB CO', facts },
        });
        const result = await runToolContract(compareCompaniesTool, {
          companies: ['AAA', 'BBB'],
          concepts: ['net_income'],
          period_type,
        });
        expect(bag(wireError(result).data.recovery).hint).not.toContain('"ProfitLoss" in concepts');
        const call = '"ProfitLoss" as concept to secedgar_get_financials with period_type: "all"';
        expect(bag(wireError(result).data.recovery).hint).toContain(call);
        expect(readCommonMark(blockText(result.content))).toContain(
          '"⟨code_inline:ProfitLoss⟩" as concept to secedgar_get_financials with period_type: "all"',
        );
      },
    );

    it('explains an all-short comparison in the error (#405)', async () => {
      wireFilers({
        AAA: { cik: '0000000001', name: 'AAA CO', facts: shortEps },
        BBB: { cik: '0000000002', name: 'BBB CO', facts: shortEps },
      });
      const result = await runToolContract(compareCompaniesTool, {
        companies: ['AAA', 'BBB'],
        concepts: ['eps_basic'],
        period_type: 'quarterly',
      });
      const error = wireError(result);
      expect(error.data.reason).toBe('no_comparable_data');
      expect(bag(error.data.recovery).hint).toContain('secedgar_get_financials');
      expect(readCommonMark(blockText(result.content))).toContain(
        '24.74 USD/shares from 2025-01-01 to 2025-01-14',
      );
    });
  });
});
