/**
 * @fileoverview Tests for the basis-break caveat of `secedgar_compare_companies` (#337):
 * which company and concept it names, and that it reads only the periods shown. Filers
 * are recorded companyfacts payloads (`tests/support/recorded-series.ts`); the rule
 * itself is tabled in `series-revisions.test.ts`.
 * @module tests/mcp-server/tools/definitions/compare-companies.basis-breaks
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compareCompaniesTool } from '@/mcp-server/tools/definitions/compare-companies.tool.js';
import type { CompanyConceptUnit, CompanyFactsResponse } from '@/services/edgar/types.js';

vi.mock('@/services/edgar/edgar-api-service.js', () => ({
  getEdgarApiService: vi.fn(),
  initEdgarApiService: vi.fn(),
}));
vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({ rateLimitRps: 10, mirrorFallbackLive: true }),
}));
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
  toDatasetField: vi.fn(),
}));

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { blockText } from '../../../support/assertions.js';
import { recordedFacts } from '../../../support/recorded-series.js';
import { feed } from '../../../support/submissions-feed.js';

const mockApi = {
  resolveCik: vi.fn(),
  cikToTicker: vi.fn(),
  tryGetCompanyFacts: vi.fn(),
  getSubmissions: vi.fn(),
};

/** Wires each ticker to a payload under a CIK of its position. */
function wire(filers: Record<string, CompanyFactsResponse>) {
  const tickers = Object.keys(filers);
  const cik = (ticker: string) => String(tickers.indexOf(ticker) + 1).padStart(10, '0');
  mockApi.resolveCik.mockImplementation((ticker: string) => ({
    cik: cik(ticker),
    name: filers[ticker]?.entityName,
    ticker,
  }));
  mockApi.tryGetCompanyFacts.mockImplementation((asked: string) => {
    const ticker = tickers.find((candidate) => cik(candidate) === asked);
    return ticker ? filers[ticker] : null;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  mockApi.getSubmissions.mockResolvedValue(feed([]));
  wire({ GE: recordedFacts('GE'), HD: recordedFacts('HD') });
});

async function compare(input: {
  companies: string[];
  concepts: string[];
  period_type?: 'annual' | 'quarterly';
  periods?: number;
}) {
  const result = await compareCompaniesTool.handler(
    compareCompaniesTool.input.parse(input),
    createMockContext({ errors: compareCompaniesTool.errors }),
  );
  if (!('cells' in result)) throw new Error('the tool asked for input');
  return {
    breaks: result.caveats.filter((caveat) => caveat.includes('may not be on the same basis')),
    result,
    text: blockText(compareCompaniesTool.format?.(result) ?? []),
  };
}

describe('compareCompaniesTool — basis breaks (#337)', () => {
  it('names the company and concept whose values a restatement separates, on both surfaces', async () => {
    const { breaks, result, text } = await compare({
      companies: ['GE', 'HD'],
      concepts: ['revenue'],
      periods: 5,
    });
    const [ge] = result.cells;
    expect(breaks).toEqual([
      `${ge?.company} / revenue: These consecutive values (USD) may not be on the same basis, so the change between them may not be growth: a filing restated one, and no financial report since gives the other under this tag. CY2021 to CY2022: CY2022 is 58,100,000,000 on CY2021's basis, restated to 29,139,000,000 by the 10-K filed 2025-02-03 (0000040545-25-000015).`,
    ]);
    expect(text).toContain("CY2022 is 58,100,000,000 on CY2021's basis");
  });

  it('reads only the periods shown', async () => {
    const { breaks, result } = await compare({
      companies: ['GE', 'HD'],
      concepts: ['revenue'],
      periods: 3,
    });
    expect(result.periods).toEqual(['CY2025', 'CY2024', 'CY2023']);
    expect(breaks).toEqual([]);
  });

  it('reads one quarterly restatement repeated in the next year’s 10-Qs as no break', async () => {
    wire({ TSLA: recordedFacts('TSLA'), WMT: recordedFacts('WMT') });
    const { breaks, result } = await compare({
      companies: ['TSLA', 'WMT'],
      concepts: ['net_income', 'eps_diluted'],
      period_type: 'quarterly',
      periods: 12,
    });
    expect(result.periods).toContain('CY2023Q1');
    expect(breaks).toHaveLength(1);
    expect(breaks[0]).toMatch(/ \/ net_income: .* CY2023Q3 to CY2024Q1: /);
  });

  it('names a balance by the year key its column carries', async () => {
    const at = (
      end: string,
      filed: string,
      val: number,
      more: Partial<CompanyConceptUnit> = {},
    ): CompanyConceptUnit => ({
      accn: `accn-${filed}`,
      end,
      filed,
      form: '10-K',
      fp: 'FY',
      fy: 2023,
      val,
      ...more,
    });
    const year = (y: number) =>
      at(`${y}-12-31`, `${y + 1}-02-01`, 10, { frame: `CY${y}`, start: `${y}-01-01` });
    const balances: CompanyFactsResponse = {
      entityName: 'Balance Co',
      facts: {
        'us-gaap': {
          Assets: {
            label: 'Assets',
            units: {
              USD: [
                at('2022-12-31', '2023-02-01', 100, { frame: 'CY2022Q4I' }),
                at('2023-12-31', '2024-02-01', 200),
                at('2023-12-31', '2025-02-01', 120, { frame: 'CY2023Q4I' }),
              ],
            },
          },
          Revenues: { label: 'Revenues', units: { USD: [year(2022), year(2023), year(2024)] } },
        },
      },
    };
    wire({ BAL: balances, HD: recordedFacts('HD') });
    const { breaks } = await compare({ companies: ['BAL', 'HD'], concepts: ['assets'] });
    expect(breaks).toHaveLength(1);
    expect(breaks[0]).toContain('Balance Co / assets: These consecutive values');
    expect(breaks[0]).toContain(
      'CY2022 to CY2023: CY2023 was last 200, restated to 120 by the 10-K filed 2025-02-01 (accn-2025-02-01).',
    );
  });
});
