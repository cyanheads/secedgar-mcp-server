/**
 * @fileoverview Tests for what `secedgar_get_financials` says about a series' history:
 * restated rows and the basis breaks they open (#337), and the interior holes of an
 * annual series (#342). Every filer is a recorded companyfacts payload
 * (`tests/support/recorded-series.ts`); the rules themselves are tabled in
 * `series-revisions.test.ts` and `series-holes.test.ts`.
 * @module tests/mcp-server/tools/definitions/get-financials.series-history
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFinancialsTool } from '@/mcp-server/tools/definitions/get-financials.tool.js';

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

import { getCanvasBridge, toDatasetField } from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { at, blockText, untypedWhenAllNull } from '../../../support/assertions.js';
import { recordedConcept, recordedFacts } from '../../../support/recorded-series.js';
import { feed } from '../../../support/submissions-feed.js';

const mockApi = {
  resolveCik: vi.fn(),
  tryGetCompanyConcept: vi.fn(),
  tryGetCompanyFacts: vi.fn(),
  getSubmissions: vi.fn(),
};

const HOLE = /^No annual row /;
const BREAK = /^These consecutive values \(\S+\) may not be on the same basis/;
const CASH_FLOW_TAG = 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations';

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  mockApi.getSubmissions.mockResolvedValue(feed([]));
});

/** Calls the tool on a recorded filer; `failing` tags' reads are refused. */
async function read(
  ticker: string,
  concept: string,
  input: { limit?: number; period_type?: 'all' | 'annual' | 'quarterly' | 'ytd' } = {},
  failing: readonly string[] = [],
) {
  const payload = recordedFacts(ticker);
  mockApi.resolveCik.mockResolvedValue({ cik: '0000000001', name: payload.entityName, ticker });
  mockApi.tryGetCompanyFacts.mockResolvedValue(payload);
  mockApi.tryGetCompanyConcept.mockImplementation(
    async (_cik: string, taxonomy: string, tag: string) => {
      if (failing.includes(tag)) throw new Error('SEC did not answer');
      return recordedConcept(payload, taxonomy, tag);
    },
  );
  const result = await getFinancialsTool.handler(
    getFinancialsTool.input.parse({ company: ticker, concept, ...input }),
    createMockContext({ errors: getFinancialsTool.errors }),
  );
  if (!('data' in result)) throw new Error('the tool asked for input');
  const caveats = result.caveats ?? [];
  return {
    breaks: caveats.filter((caveat) => BREAK.test(caveat)),
    caveats,
    holes: caveats.filter((caveat) => HOLE.test(caveat)),
    result,
    row: (period: string) => result.data.find((point) => point.period === period),
    text: blockText(getFinancialsTool.format?.(result) ?? []),
  };
}

describe('getFinancialsTool — restated rows (#337)', () => {
  it('marks a restated year with the value first reported, on both surfaces', async () => {
    const { row, text } = await read('GE', 'revenue', { period_type: 'annual' });
    expect(row('CY2022')).toMatchObject({
      value: 29_139_000_000,
      first_reported: {
        value: 76_555_000_000,
        accession_number: '0000040545-23-000023',
        filed: '2023-02-10',
      },
    });
    expect(row('CY2025')).not.toHaveProperty('first_reported.value');
    const line = text.split('\n').find((candidate) => candidate.startsWith('CY2022: '));
    expect(line).toContain(
      ' | first reported $76.56B (raw 76555000000) filed 2023-02-10 [0000040545-23-000023]',
    );
    expect(text.match(/first reported/g)?.length).toBe(
      (await read('GE', 'revenue', { period_type: 'annual' })).result.data.filter(
        (point) => point.first_reported,
      ).length,
    );
  });

  it('marks quarterly rows too', async () => {
    const { row } = await read('TSLA', 'net_income', { period_type: 'quarterly' });
    expect(row('CY2024Q1')).toMatchObject({
      value: 1_390_000_000,
      first_reported: { value: 1_129_000_000 },
    });
  });

  it('leaves a value filed again rounded to millions unmarked', async () => {
    const { row } = await read('TSLA', 'net_income', { period_type: 'annual' });
    expect(row('CY2018')?.value).toBe(-976_000_000);
    expect(row('CY2018')?.first_reported).toBeUndefined();
  });

  it('adds no field and no caveat to a series never revised', async () => {
    const { caveats, result, text } = await read('HD', 'revenue', { period_type: 'annual' });
    expect(result.data.length).toBeGreaterThan(10);
    expect(result.data.filter((point) => point.first_reported)).toEqual([]);
    expect(caveats).toEqual([]);
    expect(text).not.toContain('first reported');
  });

  it('stages the first value of every period as columns, null when unrevised', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      columnSchema: [],
      expiresAt: '2026-12-22T00:00:00.000Z',
      rowCount: 19,
      tableName: 'df_AAAAA_BBBBB',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_AAAAA_BBBBB',
      row_count: 19,
      expires_at: '2026-12-22T00:00:00.000Z',
    });
    await read('GE', 'revenue', { period_type: 'annual', limit: 1 });
    const dataframe = at(registerDataframe.mock.calls, 0)[1];
    const { rows } = dataframe;
    expect(untypedWhenAllNull(dataframe, ['derived', 'value', 'source_filing_fy'])).toEqual([]);
    const staged = (period: string) =>
      rows.find((candidate: { period: string }) => candidate.period === period);
    expect(staged('CY2022')).toMatchObject({
      first_reported_value: 76_555_000_000,
      first_reported_accession: '0000040545-23-000023',
      first_reported_filed: '2023-02-10',
    });
    expect(staged('CY2025')).toMatchObject({
      first_reported_value: null,
      first_reported_accession: null,
      first_reported_filed: null,
    });
  });
});

describe('getFinancialsTool — basis breaks (#337)', () => {
  it('names the seam with the restating filing and the like-for-like value, on both surfaces', async () => {
    const { breaks, text } = await read('GE', 'revenue', { period_type: 'annual', limit: 5 });
    expect(breaks).toHaveLength(1);
    expect(breaks[0]).toContain(
      "CY2021 to CY2022: CY2022 is 58,100,000,000 on CY2021's basis, restated to 29,139,000,000 by the 10-K filed 2025-02-03 (0000040545-25-000015).",
    );
    expect(text).toContain("CY2022 is 58,100,000,000 on CY2021's basis");
  });

  it('reads the rows shown inline: a limit that cuts one side of the seam names none', async () => {
    const { breaks, row } = await read('GE', 'revenue', { period_type: 'annual', limit: 3 });
    expect(row('CY2023')?.first_reported?.value).toBe(67_954_000_000);
    expect(breaks).toEqual([]);
  });

  it('names a quarterly seam, and one split repeated through the next year’s 10-Qs once', async () => {
    const tesla = await read('TSLA', 'net_income', { period_type: 'quarterly' });
    expect(tesla.breaks[0]).toContain('CY2023Q3 to CY2024Q1: ');
    const walmart = await read('WMT', 'eps_diluted', { period_type: 'quarterly' });
    expect(walmart.breaks[0]).toContain('CY2022Q3 to CY2023Q1: ');
    expect(walmart.breaks[0]).not.toMatch(/CY2023Q1 to CY2023Q2|CY2023Q2 to CY2023Q3/);
  });

  it('marks a year a 10-K/A restated and names no break', async () => {
    const { breaks, row } = await read('SPCE', 'net_income', { period_type: 'annual' });
    expect(row('CY2020')?.first_reported?.value).toBe(-273_035_000);
    expect(breaks).toEqual([]);
  });
});

describe('getFinancialsTool — interior holes (#342)', () => {
  it.each([{}, { limit: 2 }, { limit: 20 }])(
    'names the hole and the related tag that fills it with %j, on both surfaces',
    async (input) => {
      const { holes, text } = await read('TSLA', 'operating_cash_flow', {
        period_type: 'annual',
        ...input,
      });
      expect(holes).toHaveLength(1);
      expect(holes[0]).toContain(
        `No annual row covers 2014-01-01 to 2015-12-31, between CY2013 and CY2016. The related tag ${CASH_FLOW_TAG} holds CY2014 and CY2015.`,
      );
      expect(text).toContain(`The related tag ${CASH_FLOW_TAG} holds CY2014 and CY2015.`);
    },
  );

  it('sends no request beyond the ones the concept’s tags already take', async () => {
    await read('TSLA', 'operating_cash_flow', { period_type: 'annual' });
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
    expect(mockApi.tryGetCompanyConcept.mock.calls.map(([, , tag]) => tag)).toEqual([
      'NetCashProvidedByUsedInOperatingActivities',
      CASH_FLOW_TAG,
    ]);
  });

  it('says whether a related tag fills the hole is unknown when its read failed', async () => {
    const { holes } = await read('TSLA', 'operating_cash_flow', { period_type: 'annual' }, [
      CASH_FLOW_TAG,
    ]);
    expect(holes[0]).toContain(
      `Reading the related tag ${CASH_FLOW_TAG} failed, so whether it holds that period is unknown.`,
    );
    expect(holes[0]).not.toContain('No tag of this concept');
  });

  it('checks a duration concept’s annual rows under all, and no other series', async () => {
    const all = await read('TSLA', 'operating_cash_flow', { period_type: 'all' });
    expect(all.holes).toHaveLength(1);
    const quarterly = await read('TSLA', 'net_income', { period_type: 'quarterly' });
    expect(quarterly.holes).toEqual([]);
    for (const input of [{}, { period_type: 'all' as const }]) {
      expect((await read('CAT', 'cash', input)).holes).toEqual([]);
    }
  });

  it('names the year ends no balance falls on under an explicit annual view', async () => {
    const { holes } = await read('CAT', 'cash', { period_type: 'annual' });
    expect(holes[0]).toContain(
      'No annual row falls on the fiscal-year ends 2010-12-31 to 2019-12-31, between CY2009Q4I and CY2020Q4I.',
    );
    expect(holes[0]).toContain('holds 2015-12-31 to 2019-12-31.');
    // The year end moved from May to December, and every one of them has a balance.
    expect((await read('MOS', 'assets', { period_type: 'annual' })).holes).toEqual([]);
  });

  it('leaves a related tag’s definition to the pointer that already gives it', async () => {
    const { caveats, holes } = await read('CAT', 'net_income', { period_type: 'annual' });
    expect(holes[0]).toMatch(/The related tag ProfitLoss holds CY2011 to CY2020\.$/);
    expect(caveats.filter((caveat) => caveat.includes('noncontrolling interests'))).toHaveLength(1);
  });

  it('orders the hole before the break, and both before the related-tag pointer', async () => {
    const western = await read('WDC', 'revenue', { period_type: 'annual' });
    expect(western.caveats.findIndex((caveat) => HOLE.test(caveat))).toBe(0);
    expect(western.caveats.findIndex((caveat) => BREAK.test(caveat))).toBe(1);
    const caterpillar = await read('CAT', 'net_income', { period_type: 'annual' });
    expect(HOLE.test(caterpillar.caveats[0] ?? '')).toBe(true);
    expect(caterpillar.caveats.at(-1)).toContain('but this filer reports ProfitLoss through');
  });
});
