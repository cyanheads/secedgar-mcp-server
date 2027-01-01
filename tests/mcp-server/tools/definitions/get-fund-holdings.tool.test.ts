/**
 * @fileoverview Tests for get-fund-holdings. Routing is the substance of this tool, so most
 * of the coverage is there: series-scoped browse as the primary path, the bounded header
 * scan as its fallback, the registrant that must name a series before it can be answered,
 * and the ordering rule that keeps an amendment restating an old period from presenting
 * itself as the current portfolio. The rest covers period targeting, paging, and the
 * publication lag every result is dated by.
 * @module tests/mcp-server/tools/definitions/get-fund-holdings.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGetFundHoldingsTool,
  getFundHoldingsTool,
} from '@/mcp-server/tools/definitions/get-fund-holdings.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import type { EftsHit, FilingsRecent } from '@/services/edgar/types.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importActual) => {
  const actual = await importActual<typeof import('@/services/edgar/edgar-api-service.js')>();
  return { ...actual, getEdgarApiService: vi.fn(), initEdgarApiService: vi.fn() };
});

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';

// Partial mock: the canvas accessors are stubbed, but `dataframeGuidance` stays
// real so the staged-dataframe pointer is asserted against the shipped wording.
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
  toDatasetField: (r: { tableName: string; rowCount: number; expiresAt: string }) => ({
    name: r.tableName,
    row_count: r.rowCount,
    expires_at: r.expiresAt,
  }),
}));

import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import {
  allText,
  bag,
  blockText,
  records,
  untypedWhenAllNull,
  wireError,
} from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';
import { EVERY_TICKER, tickersFrom } from '../../../support/cusip-tickers.js';

interface FilingRow {
  accessionNumber: string;
  filingDate: string;
  form?: string;
  reportDate: string;
}

function recent(rows: FilingRow[]): FilingsRecent {
  return {
    form: rows.map((r) => r.form ?? 'NPORT-P'),
    accessionNumber: rows.map((r) => r.accessionNumber),
    filingDate: rows.map((r) => r.filingDate),
    reportDate: rows.map((r) => r.reportDate),
    primaryDocument: rows.map(() => 'xslFormNPORT-P_X01/primary_doc.xml'),
    primaryDocDescription: rows.map(() => ''),
  };
}

/** An NPORT-P report body, sized by the position list handed in. */
function report(opts: {
  seriesId?: string | undefined;
  seriesName?: string;
  reportDate: string;
  holdings: Array<{ name: string; pct: number; value: number; cusip?: string }>;
}): string {
  const seriesBlock = opts.seriesId
    ? `<seriesClassInfo><seriesId>${opts.seriesId}</seriesId><classId>C000007774</classId></seriesClassInfo>`
    : '';
  return `<?xml version="1.0"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/nport">
  <headerData><submissionType>NPORT-P</submissionType><filerInfo>${seriesBlock}</filerInfo></headerData>
  <formData>
    <genInfo>
      <regName>Vanguard Index Funds</regName>
      <regCik>0000036405</regCik>
      <seriesName>${opts.seriesName ?? 'N/A'}</seriesName>
      ${opts.seriesId ? `<seriesId>${opts.seriesId}</seriesId>` : ''}
      <repPdEnd>2026-12-31</repPdEnd>
      <repPdDate>${opts.reportDate}</repPdDate>
      <isFinalFiling>N</isFinalFiling>
    </genInfo>
    <fundInfo><totAssets>1000</totAssets><totLiabs>10</totLiabs><netAssets>990</netAssets></fundInfo>
    <invstOrSecs>
      ${opts.holdings
        .map(
          (h) => `<invstOrSec>
        <name>${h.name}</name>
        ${h.cusip ? `<cusip>${h.cusip}</cusip>` : ''}
        <balance>100</balance><units>NS</units><curCd>USD</curCd>
        <valUSD>${h.value}</valUSD><pctVal>${h.pct}</pctVal>
        <assetCat>EC</assetCat>
      </invstOrSec>`,
        )
        .join('\n')}
    </invstOrSecs>
  </formData>
</edgarSubmission>`;
}

const VOO_REPORT = report({
  seriesId: 'S000002839',
  seriesName: 'VANGUARD 500 INDEX FUND',
  reportDate: '2026-03-31',
  holdings: [
    { name: 'Apple Inc', pct: 6.6, value: 200, cusip: '037833100' },
    { name: 'NVIDIA Corp', pct: 7.5, value: 300, cusip: '67066G104' },
    { name: 'Microsoft Corp', pct: 4.9, value: 100, cusip: '594918104' },
  ],
});

function stubBridge() {
  return {
    registerDataframe: vi.fn(
      async (_ctx: unknown, opts: { rows: Array<Record<string, unknown>> }) => ({
        tableName: 'df_TEST0_TEST1',
        rowCount: opts.rows.length,
        expiresAt: '2026-12-31T00:00:00.000Z',
        columnSchema: [],
      }),
    ),
  };
}

const mockApi = {
  findFundNames: vi.fn(),
  resolveCik: vi.fn(),
  resolveFundSeries: vi.fn(),
  listFundSeries: vi.fn(),
  getFundSeriesFilings: vi.fn(),
  getSubmissions: vi.fn(),
  searchFilings: vi.fn(),
  tryGetFilingDocument: vi.fn(),
  tryGetFilingDocumentHead: vi.fn(),
  getCusipTickers: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCanvasBridge).mockReturnValue(undefined as never);
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);

  mockApi.resolveCik.mockResolvedValue({
    cik: '0000036405',
    ticker: 'VOO',
    seriesId: 'S000002839',
    classId: 'C000092055',
  });
  mockApi.resolveFundSeries.mockResolvedValue({ cik: '0000036405', ticker: 'VFINX' });
  mockApi.findFundNames.mockResolvedValue({ funds: [], exact: false });
  mockApi.listFundSeries.mockResolvedValue([]);
  mockApi.getFundSeriesFilings.mockResolvedValue({
    registrantCik: '0000036405',
    registrantName: 'VANGUARD INDEX FUNDS',
    filings: [
      { accessionNumber: '0000036405-26-000325', filingDate: '2026-05-28', form: 'NPORT-P' },
      { accessionNumber: '0000036405-26-000063', filingDate: '2026-02-26', form: 'NPORT-P' },
    ],
  });
  mockApi.getSubmissions.mockResolvedValue({
    name: 'VANGUARD INDEX FUNDS',
    filings: {
      recent: recent([
        {
          accessionNumber: '0000036405-26-000325',
          filingDate: '2026-05-28',
          reportDate: '2026-03-31',
        },
        {
          accessionNumber: '0000036405-26-000063',
          filingDate: '2026-02-26',
          reportDate: '2025-12-31',
        },
      ]),
    },
  });
  mockApi.searchFilings.mockResolvedValue({
    hits: { hits: [], total: { value: 0, relation: 'eq' } },
    query: { from: 0, size: 100, query: '' },
  });
  mockApi.tryGetFilingDocument.mockResolvedValue(VOO_REPORT);
  mockApi.getCusipTickers.mockResolvedValue(EVERY_TICKER);
});

describe('getFundHoldingsTool — routing', () => {
  it('reports the full match count and a way to reach series past the ambiguity limit', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.findFundNames.mockResolvedValue({
      exact: false,
      funds: Array.from({ length: 11 }, (_, i) => ({
        seriesId: `S${String(i + 1).padStart(9, '0')}`,
        name: `Growth Fund ${i}`,
        cik: '0000000001',
        tickers: [`ABC${i}`],
      })),
    });
    const result = await runToolContract(getFundHoldingsTool, { fund: 'Growth Fund' });
    const error = wireError(result);
    expect(error.data.total_matches).toBe(11);
    expect(records(error.data.series)).toHaveLength(10);
    expect(allText(result)).toContain('Showing 10 of 11 matches');
    expect(allText(result)).toContain('ABC9');
    expect(allText(result)).toContain('full series name');
  });
  it('routes a name through series browse, retaining report_date and paging', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.findFundNames.mockResolvedValue({
      exact: true,
      funds: [
        {
          cik: '0000036405',
          seriesId: 'S000002839',
          name: 'Vanguard 500 Index Fund',
          tickers: ['VOO'],
        },
      ],
    });
    const result = await runToolContract(getFundHoldingsTool, {
      fund: 'Vanguard 500 Index Fund',
      report_date: '2026-03-31',
      limit: 1,
      offset: 999,
    });
    expect(result.structuredContent).toMatchObject({
      series_id: 'S000002839',
      resolvedAs: expect.stringContaining('Vanguard 500 Index Fund'),
      holdings: [],
      offset: 999,
    });
    expect(allText(result)).toContain('series S000002839');
  });
  it('lists even one partial match without reading its holdings', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.findFundNames.mockResolvedValue({
      exact: false,
      funds: [
        {
          cik: '0000036405',
          seriesId: 'S000002839',
          name: 'Vanguard 500 Index Fund',
          tickers: ['VOO'],
        },
      ],
    });
    const result = await runToolContract(getFundHoldingsTool, { fund: '500 Index' });
    const error = wireError(result);
    expect(error.data).toMatchObject({
      reason: 'ambiguous_fund',
      series: [{ series_id: 'S000002839', tickers: ['VOO'] }],
    });
    expect(allText(result)).toContain('S000002839');
    expect(mockApi.getFundSeriesFilings).not.toHaveBeenCalled();
  });
  it('routes a fund ticker through its series, not through the registrant filing list', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.getFundSeriesFilings).toHaveBeenCalledWith(
      'S000002839',
      'NPORT-P',
      40,
      expect.any(CallScope),
    );
    // The scope carries the caller's own signal, so a cancel reaches SEC (#179).
    expect(mockApi.getFundSeriesFilings.mock.calls[0]?.[3].signal).toBe(ctx.signal);
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(result.series_id).toBe('S000002839');
    expect(result.accession_number).toBe('0000036405-26-000325');
  });

  it('accepts a bare series ID and takes the registrant from the series index', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 's000002839' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.resolveCik).not.toHaveBeenCalled();
    expect(mockApi.getFundSeriesFilings).toHaveBeenCalledWith(
      'S000002839',
      'NPORT-P',
      40,
      expect.any(CallScope),
    );
    expect(result.registrant_cik).toBe('0000036405');
  });

  it('distinguishes the name match from the explicit series used for positions', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.findFundNames.mockResolvedValue({
      exact: true,
      funds: [
        {
          cik: '0000036405',
          seriesId: 'S000002848',
          name: 'Vanguard Total Stock Market Index Fund',
          tickers: ['VTI'],
        },
      ],
    });
    const result = await runToolContract(getFundHoldingsTool, {
      fund: 'Vanguard Total Stock Market Index Fund',
      series_id: 'S000002839',
    });
    expect(bag(result.structuredContent).series_id).toBe('S000002839');
    for (const text of [bag(result.structuredContent).resolvedAs, allText(result)]) {
      expect(text).toContain('S000002848');
      expect(text).toContain('holdings use the explicit series_id S000002839');
    }
  });
  it('lets an explicit series_id override the series the fund input implies', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({
      fund: 'VOO',
      series_id: 'S000002848',
    });
    await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.getFundSeriesFilings).toHaveBeenCalledWith(
      'S000002848',
      'NPORT-P',
      40,
      expect.any(CallScope),
    );
  });

  it('takes the registrant from the series feed when series_id names another trust (#80)', async () => {
    // fund resolves to one trust, series_id to a series of a different one. The archive path
    // is keyed on the registrant, so reading the series under the resolved trust 404s.
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: '0001100663',
      registrantName: 'iSHARES TRUST',
      filings: [
        { accessionNumber: '0002071691-26-012459', filingDate: '2026-05-28', form: 'NPORT-P' },
      ],
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: 'iSHARES TRUST',
      filings: {
        recent: recent([
          {
            accessionNumber: '0002071691-26-012459',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
        ]),
      },
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({
        seriesId: 'S000004310',
        seriesName: 'iShares Core S&P 500 ETF',
        reportDate: '2026-03-31',
        holdings: [{ name: 'Apple Inc', pct: 7, value: 5 }],
      }),
    );

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO', series_id: 'S000004310' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.getSubmissions).toHaveBeenCalledWith('0001100663', expect.any(CallScope));
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledWith(
      '0001100663',
      '0002071691-26-012459',
      'primary_doc.xml',
      expect.any(CallScope),
    );
    expect(result.registrant_cik).toBe('0001100663');
    expect(result.series_id).toBe('S000004310');
  });

  it('fetches the raw XML from the registrant archive path', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledWith(
      '0000036405',
      '0000036405-26-000325',
      'primary_doc.xml',
      expect.any(CallScope),
    );
  });

  it('reads headers to find the series when the series index returns nothing', async () => {
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: undefined,
      registrantName: undefined,
      filings: [],
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: 'VANGUARD INDEX FUNDS',
      filings: {
        recent: recent([
          {
            accessionNumber: '0000036405-26-000324',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
          {
            accessionNumber: '0000036405-26-000325',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
        ]),
      },
    });
    mockApi.tryGetFilingDocumentHead
      .mockResolvedValueOnce(
        report({ seriesId: 'S000009999', reportDate: '2026-03-31', holdings: [] }),
      )
      .mockResolvedValueOnce(VOO_REPORT);

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.tryGetFilingDocumentHead).toHaveBeenCalledTimes(2);
    expect(mockApi.tryGetFilingDocumentHead).toHaveBeenLastCalledWith(
      '0000036405',
      '0000036405-26-000325',
      'primary_doc.xml',
      { maxBytes: 65_536, stopAt: '</genInfo>' },
      expect.any(CallScope),
    );
    expect(result.accession_number).toBe('0000036405-26-000325');
  });

  it('stops the header scan as soon as the series matches', async () => {
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: undefined,
      registrantName: undefined,
      filings: [],
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: 'VANGUARD INDEX FUNDS',
      filings: {
        recent: recent(
          Array.from({ length: 12 }, (_, i) => ({
            accessionNumber: `0000036405-26-0003${String(i).padStart(2, '0')}`,
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          })),
        ),
      },
    });
    mockApi.tryGetFilingDocumentHead.mockResolvedValue(VOO_REPORT);

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.tryGetFilingDocumentHead).toHaveBeenCalledTimes(1);
  });

  it('says the scan stopped at its bound rather than implying the series is absent', async () => {
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: undefined,
      registrantName: undefined,
      filings: [],
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: 'iSHARES TRUST',
      filings: {
        recent: recent(
          Array.from({ length: 40 }, (_, i) => ({
            accessionNumber: `0000036405-26-0003${String(i).padStart(2, '0')}`,
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          })),
        ),
      },
    });
    mockApi.tryGetFilingDocumentHead.mockResolvedValue(
      report({ seriesId: 'S000009999', reportDate: '2026-03-31', holdings: [] }),
    );

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });

    await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_filings_found' },
    });
    expect(mockApi.tryGetFilingDocumentHead).toHaveBeenCalledTimes(20);
    await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toThrow(
      /20 most recent of its 40 NPORT-P reports/,
    );
  });

  it('answers a registrant that runs exactly one listed fund without asking for a series', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0001067839', name: 'INVESCO QQQ TRUST' });
    mockApi.listFundSeries.mockResolvedValue([{ seriesId: 'S000101292', ticker: 'QQQ' }]);

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: '0001067839' });
    await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.getFundSeriesFilings).toHaveBeenCalledWith(
      'S000101292',
      'NPORT-P',
      40,
      expect.any(CallScope),
    );
  });

  it('names the registrant series instead of picking one when several exist', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000036405', name: 'VANGUARD INDEX FUNDS' });
    mockApi.listFundSeries.mockResolvedValue([
      { seriesId: 'S000002839', ticker: 'VFINX' },
      { seriesId: 'S000002848', ticker: 'VTSMX' },
    ]);

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'Vanguard Index Funds' });

    await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'series_required',
        series: [
          { series_id: 'S000002839', ticker: 'VFINX' },
          { series_id: 'S000002848', ticker: 'VTSMX' },
        ],
      },
    });
    expect(mockApi.getFundSeriesFilings).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('reads the registrant filings directly when it files as a single fund with no series', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000884394', name: 'SPDR S&P 500 ETF TRUST' });
    mockApi.listFundSeries.mockResolvedValue([]);
    mockApi.getSubmissions.mockResolvedValue({
      name: 'SPDR S&P 500 ETF TRUST',
      filings: {
        recent: recent([
          {
            accessionNumber: '0001410368-26-055357',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
        ]),
      },
    });
    // The report names no series at all, which is the only evidence that the registrant
    // files as one fund — a single report for the newest period is not, since staggered
    // fiscal quarters leave one series reporting the latest period of several.
    mockApi.tryGetFilingDocumentHead.mockResolvedValue(
      report({ reportDate: '2026-03-31', holdings: [] }),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({ reportDate: '2026-03-31', holdings: [{ name: 'Apple Inc', pct: 7, value: 5 }] }),
    );

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: '0000884394' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.getFundSeriesFilings).not.toHaveBeenCalled();
    expect(mockApi.tryGetFilingDocumentHead).toHaveBeenCalledTimes(1);
    expect(result.series_id).toBeUndefined();
    expect(result.series_name).toBeUndefined();
    expect(result.total_holdings).toBe(1);
  });

  it('scopes a seriesless registrant to the series its newest report names (#80)', async () => {
    // A trust whose series carry no listed ticker and whose fiscal quarters are staggered:
    // one report closes the latest period, but the registrant's own filing list interleaves
    // both series, so a report_date drawn from that list would answer with the other fund.
    mockApi.resolveCik.mockResolvedValue({ cik: '0000803013', name: 'GARRISON STREET TRUST' });
    mockApi.listFundSeries.mockResolvedValue([]);
    mockApi.getSubmissions.mockResolvedValue({
      name: 'GARRISON STREET TRUST',
      filings: {
        recent: recent([
          { accessionNumber: 'A-26-000002', filingDate: '2026-07-24', reportDate: '2026-05-31' },
          { accessionNumber: 'B-26-000001', filingDate: '2026-05-26', reportDate: '2026-03-31' },
          { accessionNumber: 'A-26-000001', filingDate: '2026-04-24', reportDate: '2026-02-28' },
        ]),
      },
    });
    mockApi.tryGetFilingDocumentHead.mockResolvedValue(
      report({
        seriesId: 'S000071949',
        seriesName: 'Fund A',
        reportDate: '2026-05-31',
        holdings: [],
      }),
    );
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: '0000803013',
      registrantName: 'GARRISON STREET TRUST',
      filings: [
        { accessionNumber: 'A-26-000002', filingDate: '2026-07-24', form: 'NPORT-P' },
        { accessionNumber: 'A-26-000001', filingDate: '2026-04-24', form: 'NPORT-P' },
      ],
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({
        seriesId: 'S000071949',
        seriesName: 'Fund A',
        reportDate: '2026-05-31',
        holdings: [{ name: 'Apple Inc', pct: 7, value: 5 }],
      }),
    );

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: '0000803013' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(mockApi.getFundSeriesFilings).toHaveBeenCalledWith(
      'S000071949',
      'NPORT-P',
      40,
      expect.any(CallScope),
    );
    expect(result.series_id).toBe('S000071949');
    // The other series' 2026-03-31 report is not offered as this fund's period.
    expect(result.available_report_periods).toEqual(['2026-05-31', '2026-02-28']);
  });

  it('names the unlisted series when a seriesless registrant turns out to run several', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000999999', name: 'INSTITUTIONAL TRUST' });
    mockApi.listFundSeries.mockResolvedValue([]);
    mockApi.getSubmissions.mockResolvedValue({
      name: 'INSTITUTIONAL TRUST',
      filings: {
        recent: recent([
          {
            accessionNumber: '0000999999-26-000001',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
          {
            accessionNumber: '0000999999-26-000002',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
        ]),
      },
    });
    mockApi.tryGetFilingDocumentHead
      .mockResolvedValueOnce(
        report({
          seriesId: 'S000000011',
          seriesName: 'Alpha Fund',
          reportDate: '2026-03-31',
          holdings: [],
        }),
      )
      .mockResolvedValueOnce(
        report({
          seriesId: 'S000000022',
          seriesName: 'Beta Fund',
          reportDate: '2026-03-31',
          holdings: [],
        }),
      );

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: '0000999999' });

    await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      data: {
        reason: 'series_required',
        series: [
          { series_id: 'S000000011', series_name: 'Alpha Fund' },
          { series_id: 'S000000022', series_name: 'Beta Fund' },
        ],
      },
    });
  });
});

describe('getFundHoldingsTool — report selection', () => {
  it('takes the newest period reported, not the newest filing date', async () => {
    // An amendment restating an old period is filed after every report that followed it.
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: '0001100663',
      registrantName: 'iSHARES TRUST',
      filings: [
        { accessionNumber: '0002071691-26-015790', filingDate: '2026-07-13', form: 'NPORT-P/A' },
        { accessionNumber: '0002071691-26-012459', filingDate: '2026-05-28', form: 'NPORT-P' },
      ],
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: 'iSHARES TRUST',
      filings: {
        recent: recent([
          {
            accessionNumber: '0002071691-26-015790',
            filingDate: '2026-07-13',
            form: 'NPORT-P/A',
            reportDate: '2025-09-30',
          },
          {
            accessionNumber: '0002071691-26-012459',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
        ]),
      },
    });

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.accession_number).toBe('0002071691-26-012459');
    expect(result.form).toBe('NPORT-P');
  });

  it('prefers the amendment over the original of the same period', async () => {
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: '0000036405',
      registrantName: 'VANGUARD INDEX FUNDS',
      filings: [
        { accessionNumber: '0000036405-26-000900', filingDate: '2026-06-10', form: 'NPORT-P/A' },
        { accessionNumber: '0000036405-26-000325', filingDate: '2026-05-28', form: 'NPORT-P' },
      ],
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: 'VANGUARD INDEX FUNDS',
      filings: {
        recent: recent([
          {
            accessionNumber: '0000036405-26-000900',
            filingDate: '2026-06-10',
            form: 'NPORT-P/A',
            reportDate: '2026-03-31',
          },
          {
            accessionNumber: '0000036405-26-000325',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
        ]),
      },
    });

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.accession_number).toBe('0000036405-26-000900');
  });

  it('targets a named period and lists the periods it could have used', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO', report_date: '2025-12-31' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.accession_number).toBe('0000036405-26-000063');
    expect(result.available_report_periods).toEqual(['2026-03-31', '2025-12-31']);
  });

  it('names the periods it does have when the requested one is missing', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO', report_date: '2019-12-31' });

    await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'no_filings_found',
        available_report_periods: ['2026-03-31', '2025-12-31'],
      },
    });
  });

  it('fails when the registrant files no NPORT-P at all', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
    mockApi.listFundSeries.mockResolvedValue([]);
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: {
          form: ['10-K'],
          accessionNumber: ['0000320193-26-000001'],
          filingDate: ['2026-01-30'],
          reportDate: ['2025-09-27'],
          primaryDocument: ['aapl-20250927.htm'],
          primaryDocDescription: [''],
        },
      },
    });

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'AAPL' });

    await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_filings_found' },
    });
  });

  it('fails when neither the fund nor the series resolves to a registrant', async () => {
    mockApi.resolveFundSeries.mockResolvedValue(undefined);
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: undefined,
      registrantName: undefined,
      filings: [],
    });

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'S000999999' });

    await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'fund_not_found' },
    });
  });

  it('fails on an ambiguous fund name rather than picking one', async () => {
    mockApi.resolveCik.mockResolvedValue([
      { cik: '0000036405', name: 'Vanguard Index Funds' },
      { cik: '0000052848', name: 'Vanguard World Funds' },
    ]);
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'Vanguard' });

    await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'ambiguous_fund' },
    });
  });
});

/**
 * An older report_date on a trust whose submissions window dates only its newest reports (#320),
 * exercising the EFTS-unavailable fallback path where `datePeriods` reads candidate headers.
 * The history is IVV's own: each quarterly report's filing date and period, and one amendment.
 */
describe('getFundHoldingsTool — an older report_date, dated by reading headers (#320)', () => {
  interface SeriesReport {
    filed: string;
    form?: 'NPORT-P' | 'NPORT-P/A';
    id: string;
    /** The period its header states: null when the header states none, undefined when SEC has no document. */
    period: string | null | undefined;
  }

  const IVV_REPORTS: SeriesReport[] = [
    ['2019-11-25', '2019-09-30'],
    ['2020-02-27', '2019-12-31'],
    ['2020-06-01', '2020-03-31'],
    ['2020-08-27', '2020-06-30'],
    ['2020-11-25', '2020-09-30'],
    ['2021-02-25', '2020-12-31'],
    ['2021-05-27', '2021-03-31'],
    ['2021-08-26', '2021-06-30'],
    ['2021-11-24', '2021-09-30'],
    ['2022-02-25', '2021-12-31'],
    ['2022-05-26', '2022-03-31'],
    ['2022-08-25', '2022-06-30'],
    ['2022-11-28', '2022-09-30'],
    ['2023-02-24', '2022-12-31'],
    ['2023-05-26', '2023-03-31'],
    ['2023-08-25', '2023-06-30'],
    ['2023-11-22', '2023-09-30'],
    ['2024-02-27', '2023-12-31'],
    ['2024-05-28', '2024-03-31'],
    ['2024-08-27', '2024-06-30'],
    ['2024-11-26', '2024-09-30'],
    ['2025-02-27', '2024-12-31'],
    ['2025-05-27', '2025-03-31'],
    ['2025-08-28', '2025-06-30'],
    ['2025-11-26', '2025-09-30'],
    ['2026-02-25', '2025-12-31'],
    ['2026-05-28', '2026-03-31'],
    ['2026-08-25', '2026-06-30'],
    ['2026-11-27', '2026-09-30'],
  ].map(([filed = '', period = '']) => ({ id: `P-${period}`, filed, period }));
  const IVV: SeriesReport[] = [
    ...IVV_REPORTS,
    { id: 'A-2025-09-30', filed: '2026-07-13', form: 'NPORT-P/A', period: '2025-09-30' },
  ];
  /** The periods the submissions window dates: those of the five newest filings. */
  const IN_WINDOW = ['2026-09-30', '2026-06-30', '2026-03-31', '2025-12-31', '2025-09-30'];

  /** Serve `history` as a series feed, its `inWindow` newest filings dated by the submissions window. */
  function serve(history: SeriesReport[], inWindow = 5) {
    const feed = [...history].sort((a, b) => b.filed.localeCompare(a.filed));
    const read = async (_cik: string, id: string) => {
      const found = history.find((r) => r.id === id);
      return found?.period === undefined
        ? null
        : report({
            seriesId: 'S000004310',
            seriesName: 'iShares Core S&amp;P 500 ETF',
            reportDate: found.period ?? '',
            holdings: [{ name: 'Apple Inc', pct: 7, value: 5 }],
          });
    };
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001100663',
      ticker: 'IVV',
      seriesId: 'S000004310',
    });
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: '0001100663',
      registrantName: 'iSHARES TRUST',
      filings: feed.map((r) => ({
        accessionNumber: r.id,
        filingDate: r.filed,
        form: r.form ?? 'NPORT-P',
      })),
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: 'iSHARES TRUST',
      filings: {
        recent: recent(
          feed.slice(0, inWindow).map((r) => ({
            accessionNumber: r.id,
            filingDate: r.filed,
            form: r.form ?? 'NPORT-P',
            reportDate: r.period ?? '',
          })),
        ),
      },
    });
    mockApi.searchFilings.mockRejectedValue(
      serviceUnavailable('EFTS is unavailable.', { reason: 'efts_degraded_response' }),
    );
    mockApi.tryGetFilingDocumentHead.mockImplementation(read);
    mockApi.tryGetFilingDocument.mockImplementation(read);
  }

  /** Serve `history`, with the header reads of `failing` answered as an SEC outage. */
  function serveFailing(history: SeriesReport[], failing: string[]) {
    serve(history);
    const readHeader = mockApi.tryGetFilingDocumentHead.getMockImplementation();
    mockApi.tryGetFilingDocumentHead.mockImplementation(async (cik: string, id: string) => {
      if (failing.includes(id))
        throw serviceUnavailable('SEC is down.', { reason: 'sec_unavailable' });
      return readHeader?.(cik, id);
    });
  }

  const call = (report_date: string) =>
    runToolContract(getFundHoldingsTool, { fund: 'IVV', report_date });
  /** Accession numbers whose headers the call read, in order. */
  const headersRead = () => mockApi.tryGetFilingDocumentHead.mock.calls.map((args) => args[1]);

  afterEach(() => {
    mockApi.tryGetFilingDocumentHead.mockReset();
  });

  it('finds the oldest report behind more than 20 newer undated ones, in two reads', async () => {
    serve(IVV);
    const result = await call('2019-09-30');

    expect(headersRead()).toEqual(['P-2019-09-30', 'P-2019-12-31']);
    expect(bag(result.structuredContent)).toMatchObject({
      accession_number: 'P-2019-09-30',
      report_period_date: '2019-09-30',
      // The window's periods, then only the two the call read: none it did not establish.
      available_report_periods: [...IN_WINDOW, '2019-12-31', '2019-09-30'],
    });
    expect(allText(result)).toContain(
      `Reported periods identified: ${IN_WINDOW.join(', ')}, 2019-12-31, 2019-09-30`,
    );
  });

  it('reads nothing filed before the date, and a report filed on it', async () => {
    serve(IVV);
    await call('2020-02-27');

    expect(headersRead()[0]).toBe('P-2019-12-31');
    expect(headersRead()).not.toContain('P-2019-09-30');
  });

  it('returns an amendment filed after several later originals, reading only amendments past the next period', async () => {
    serve([
      ...IVV,
      { id: 'A-2019-09-30', filed: '2021-03-15', form: 'NPORT-P/A', period: '2019-09-30' },
      { id: 'A-2021-12-31', filed: '2022-07-01', form: 'NPORT-P/A', period: '2021-12-31' },
    ]);
    const result = await call('2019-09-30');

    expect(headersRead()).toEqual(['P-2019-09-30', 'P-2019-12-31', 'A-2019-09-30', 'A-2021-12-31']);
    expect(bag(result.structuredContent)).toMatchObject({
      accession_number: 'A-2019-09-30',
      form: 'NPORT-P/A',
      filing_date: '2021-03-15',
    });
  });

  /** IVV with its 2020-06-30 report filed in December, after the 2020-09-30 one. */
  const LATE = IVV.map((r) => (r.id === 'P-2020-06-30' ? { ...r, filed: '2020-12-10' } : r));

  it('finds a report filed after the next period’s', async () => {
    serve(LATE);
    const result = await call('2020-06-30');

    expect(headersRead()).toEqual(['P-2020-09-30', 'P-2020-06-30', 'P-2020-12-31']);
    expect(bag(result.structuredContent).accession_number).toBe('P-2020-06-30');
  });

  it.each([
    ['before the next period’s report', IVV, '2020-09-15'],
    ['after a report that itself followed the next period’s', LATE, '2020-12-20'],
  ])('returns a second original of the period, filed %s', async (_when, history, filed) => {
    serve([...history, { id: 'P2-2020-06-30', filed, period: '2020-06-30' }]);
    const result = await call('2020-06-30');

    expect(bag(result.structuredContent)).toMatchObject({
      accession_number: 'P2-2020-06-30',
      filing_date: filed,
    });
  });

  it('reads past a report with no document or no stated period, before and after the match', async () => {
    serve([
      ...IVV,
      { id: 'missing', filed: '2019-11-20', period: undefined },
      { id: 'undated', filed: '2019-12-20', period: null },
    ]);
    const result = await call('2019-09-30');

    expect(headersRead()).toEqual(['missing', 'P-2019-09-30', 'undated', 'P-2019-12-31']);
    expect(bag(result.structuredContent).accession_number).toBe('P-2019-09-30');
  });

  it('counts the reads after a match against the same 20', async () => {
    serve([
      ...IVV,
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `A-${i}`,
        filed: `2020-03-${String(i + 1).padStart(2, '0')}`,
        form: 'NPORT-P/A' as const,
        period: '2019-12-31',
      })),
    ]);
    const result = await call('2019-09-30');

    expect(headersRead()).toHaveLength(20);
    expect(bag(result.structuredContent).accession_number).toBe('P-2019-09-30');
  });

  it('fails a call whose read for a later amendment fails, rather than returning the original unchecked', async () => {
    serveFailing(IVV, ['P-2019-12-31']);
    const result = await call('2019-09-30');

    expect(wireError(result).data.reason).toBe('sec_unavailable');
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
  });

  const AMENDED: SeriesReport[] = [
    ...IVV,
    { id: 'A-2020-03-31', filed: '2020-07-20', form: 'NPORT-P/A', period: '2020-03-31' },
    { id: 'A-2020-06-30', filed: '2021-03-15', form: 'NPORT-P/A', period: '2020-06-30' },
  ];

  it.each([
    ['an earlier period’s amendment', 'A-2020-03-31'],
    ['the original the amendment supersedes', 'P-2020-06-30'],
    ['the next period’s report', 'P-2020-09-30'],
  ])(
    'returns the amendment when the one failed read is of %s, filed before it',
    async (_what, failing) => {
      serveFailing(AMENDED, [failing]);
      const result = await call('2020-06-30');

      expect(headersRead()).toContain(failing);
      expect(bag(result.structuredContent).accession_number).toBe('A-2020-06-30');
    },
  );

  it('fails when the failed read is of an amendment filed the same day as the original', async () => {
    serveFailing(
      [
        { id: 'A-2020-06-30', filed: '2020-08-27', form: 'NPORT-P/A', period: '2020-06-30' },
        ...IVV,
      ],
      ['A-2020-06-30'],
    );
    const result = await call('2020-06-30');

    expect(wireError(result).data.reason).toBe('sec_unavailable');
  });

  it('fails as SEC failed, not as a miss, when a read failed and no report was found', async () => {
    serveFailing(IVV, ['P-2020-09-30']);

    expect(wireError(await call('2020-05-31')).data.reason).toBe('sec_unavailable');
  });

  it('stops at a second failed read', async () => {
    serveFailing(AMENDED, ['A-2020-03-31', 'P-2020-06-30']);
    const result = await call('2020-06-30');

    expect(headersRead()).toEqual(['A-2020-03-31', 'P-2020-06-30']);
    expect(wireError(result).data.reason).toBe('sec_unavailable');
  });

  it.each([
    ['2025-12-31', 'P-2025-12-31'],
    ['2025-09-30', 'A-2025-09-30'],
  ])('reads no header for %s, which the window dates', async (date, accession) => {
    serve(IVV);
    const result = await call(date);

    expect(headersRead()).toEqual([]);
    expect(bag(result.structuredContent)).toMatchObject({
      accession_number: accession,
      available_report_periods: IN_WINDOW,
    });
  });

  it('fails after 20 reads for a date no report covers, saying which reports it never read', async () => {
    serve(IVV);
    const result = await call('2020-05-31');

    // Oldest first from the first report filed since the date; the three newest stay unread.
    expect(headersRead()).toEqual(IVV_REPORTS.slice(2, 22).map((r) => r.id));
    const error = wireError(result);
    const periods = [
      ...IN_WINDOW,
      ...IVV_REPORTS.slice(2, 22)
        .map((r) => r.period)
        .reverse(),
    ];
    expect(error.data).toMatchObject({
      reason: 'no_filings_found',
      available_report_periods: periods,
    });
    expect(error.message).toBe(
      `No NPORT-P report for period 2020-05-31 found under iSHARES TRUST. Reported periods: ${periods.join(', ')}. Not listed, period unknown: 5 of its 30 reports (2 filed before 2020-05-31, too early to cover it; 3 not read, as the search stops after 20 reports).`,
    );
    expect(allText(result)).toContain(
      'Not listed, period unknown: 5 of its 30 reports (2 filed before 2020-05-31, too early to cover it; 3 not read, as the search stops after 20 reports).',
    );
  });

  it('counts only the reads that look for the date, not the one that found the series', async () => {
    serve(IVV);
    mockApi.resolveCik.mockResolvedValue({ cik: '0001100663', name: 'iSHARES TRUST' });
    const { message } = wireError(
      await runToolContract(getFundHoldingsTool, { fund: '0001100663', report_date: '2020-05-31' }),
    );

    // One read of the newest report names the series, then 20 look for the date.
    expect(headersRead()).toEqual(['P-2026-09-30', ...IVV_REPORTS.slice(2, 22).map((r) => r.id)]);
    expect(message).toContain('3 not read, as the search stops after 20 reports');
  });

  it('reads nothing for a date after every report was filed', async () => {
    serve(IVV);
    const { message } = wireError(await call('2026-12-31'));

    expect(headersRead()).toEqual([]);
    expect(message).toContain(
      'Not listed, period unknown: 25 of its 30 reports (25 filed before 2026-12-31, too early to cover it).',
    );
  });

  it('says a report it read gave no period, and nothing of unlisted reports when every one is dated', async () => {
    serve(
      [
        { id: 'P-2020-03-31', filed: '2020-06-01', period: '2020-03-31' },
        { id: 'missing', filed: '2020-07-01', period: undefined },
        { id: 'undated', filed: '2020-08-01', period: null },
      ],
      0,
    );
    expect(wireError(await call('2020-05-31')).message).toBe(
      'No NPORT-P report for period 2020-05-31 found under iSHARES TRUST. Reported periods: 2020-03-31. Not listed, period unknown: 2 of its 3 reports (2 whose header gave no period).',
    );

    serve(IVV.slice(0, 3), 3);
    expect(wireError(await call('2020-05-31')).message).toBe(
      'No NPORT-P report for period 2020-05-31 found under iSHARES TRUST. Reported periods: 2020-03-31, 2019-12-31, 2019-09-30.',
    );
  });
});

/**
 * Full-text series dating (#324): one EFTS `searchFilings` call dates every undated candidate on
 * large multi-series trusts (QQQM, IVV), skips small trusts already covered by `recent` (VOO),
 * isolates its failure budget and pacer priority, degrades cleanly on non-fatal EFTS errors, and
 * falls back to scoped `datePeriods` header reads for unindexed or lagging amendments.
 */
describe('getFundHoldingsTool — full-text series dating (#324)', () => {
  interface CapturedFiling {
    accessionNumber: string;
    filingDate: string;
    form: 'NPORT-P' | 'NPORT-P/A';
    period: string;
  }

  // Real captured QQQM (S000069448 / CIK 0001378872) NPORT-P history: 24 reports, newest 7 in `recent`.
  const QQQM_FILINGS: CapturedFiling[] = [
    ['0001378872-26-001969', '2026-10-30', '2026-08-31'],
    ['0001378872-26-001400', '2026-07-30', '2026-05-31'],
    ['0001378872-26-000874', '2026-04-29', '2026-02-28'],
    ['0001378872-26-000337', '2026-01-29', '2025-11-30'],
    ['0001378872-25-000392', '2025-10-30', '2025-08-31'],
    ['0001752724-25-181710', '2025-07-29', '2025-05-31'],
    ['0001752724-25-097286', '2025-04-29', '2025-02-28'],
    ['0001752724-25-017905', '2025-01-29', '2024-11-30'],
    ['0001752724-24-244651', '2024-10-30', '2024-08-31'],
    ['0001752724-24-169333', '2024-07-30', '2024-05-31'],
    ['0001752724-24-089904', '2024-04-25', '2024-02-29'],
    ['0001752724-24-016926', '2024-01-29', '2023-11-30'],
    ['0001752724-23-241955', '2023-10-30', '2023-08-31'],
    ['0001752724-23-166918', '2023-07-28', '2023-05-31'],
    ['0001752724-23-092045', '2023-05-01', '2023-02-28'],
    ['0001752724-23-017298', '2023-01-30', '2022-11-30'],
    ['0001752724-22-243822', '2022-10-31', '2022-08-31'],
    ['0001752724-22-164037', '2022-07-25', '2022-05-31'],
    ['0001752724-22-097760', '2022-04-29', '2022-02-28'],
    ['0001752724-22-017408', '2022-01-31', '2021-11-30'],
    ['0001752724-21-231941', '2021-10-29', '2021-08-31'],
    ['0001752724-21-161212', '2021-07-30', '2021-05-31'],
    ['0001752724-21-088233', '2021-04-29', '2021-02-28'],
    ['0001752724-21-016822', '2021-01-29', '2020-11-30'],
  ].map(([accessionNumber = '', filingDate = '', period = '']) => ({
    accessionNumber,
    filingDate,
    form: 'NPORT-P' as const,
    period,
  }));

  // Real captured IVV (S000004310 / CIK 0001100663) NPORT-P history: 30 reports (29 periods + 1 NPORT-P/A), newest 5 in `recent`.
  const IVV_FILINGS: CapturedFiling[] = [
    ['0002071691-26-029094', '2026-11-27', '2026-09-30', 'NPORT-P'],
    ['0002071691-26-019760', '2026-08-25', '2026-06-30', 'NPORT-P'],
    ['0002071691-26-015790', '2026-07-13', '2025-09-30', 'NPORT-P/A'],
    ['0002071691-26-012459', '2026-05-28', '2026-03-31', 'NPORT-P'],
    ['0002071691-26-004238', '2026-02-25', '2025-12-31', 'NPORT-P'],
    ['0002071691-25-007634', '2025-11-26', '2025-09-30', 'NPORT-P'],
    ['0001752724-25-210389', '2025-08-28', '2025-06-30', 'NPORT-P'],
    ['0001752724-25-119791', '2025-05-27', '2025-03-31', 'NPORT-P'],
    ['0001752724-25-043800', '2025-02-27', '2024-12-31', 'NPORT-P'],
    ['0001752724-24-269943', '2024-11-26', '2024-09-30', 'NPORT-P'],
    ['0001752724-24-194289', '2024-08-27', '2024-06-30', 'NPORT-P'],
    ['0001752724-24-123331', '2024-05-28', '2024-03-31', 'NPORT-P'],
    ['0001752724-24-043113', '2024-02-27', '2023-12-31', 'NPORT-P'],
    ['0001752724-23-264277', '2023-11-22', '2023-09-30', 'NPORT-P'],
    ['0001752724-23-191503', '2023-08-25', '2023-06-30', 'NPORT-P'],
    ['0001752724-23-123220', '2023-05-26', '2023-03-31', 'NPORT-P'],
    ['0001752724-23-039243', '2023-02-24', '2022-12-31', 'NPORT-P'],
    ['0001752724-22-268673', '2022-11-28', '2022-09-30', 'NPORT-P'],
    ['0001752724-22-193652', '2022-08-25', '2022-06-30', 'NPORT-P'],
    ['0001752724-22-122805', '2022-05-26', '2022-03-31', 'NPORT-P'],
    ['0001752724-22-046281', '2022-02-25', '2021-12-31', 'NPORT-P'],
    ['0001752724-21-255857', '2021-11-24', '2021-09-30', 'NPORT-P'],
    ['0001752724-21-186201', '2021-08-26', '2021-06-30', 'NPORT-P'],
    ['0001752724-21-116363', '2021-05-27', '2021-03-31', 'NPORT-P'],
    ['0001752724-21-040719', '2021-02-25', '2020-12-31', 'NPORT-P'],
    ['0001752724-20-247818', '2020-11-25', '2020-09-30', 'NPORT-P'],
    ['0001752724-20-176909', '2020-08-27', '2020-06-30', 'NPORT-P'],
    ['0001752724-20-112027', '2020-06-01', '2020-03-31', 'NPORT-P'],
    ['0001752724-20-038725', '2020-02-27', '2019-12-31', 'NPORT-P'],
    ['0001752724-19-177847', '2019-11-25', '2019-09-30', 'NPORT-P'],
  ].map(([accessionNumber = '', filingDate = '', period = '', form = 'NPORT-P']) => ({
    accessionNumber,
    filingDate,
    form: form as 'NPORT-P' | 'NPORT-P/A',
    period,
  }));

  function eftsHit(
    f: CapturedFiling,
    cik: string,
    overrides?: { adsh?: string; file_type?: string | undefined; period_ending?: string | null },
  ): EftsHit {
    const fileType = overrides && 'file_type' in overrides ? overrides.file_type : f.form;
    return {
      _id: `${f.accessionNumber}:primary_doc.xml`,
      _score: 15.5,
      _source: {
        adsh: overrides?.adsh ?? f.accessionNumber,
        ciks: [cik],
        file_date: f.filingDate,
        form: f.form,
        root_forms: ['NPORT-P'],
        ...(fileType !== undefined ? { file_type: fileType } : {}),
        period_ending:
          overrides && 'period_ending' in overrides ? overrides.period_ending : f.period,
      },
    };
  }

  function eftsResponse(hits: EftsHit[]) {
    return {
      hits: { hits, total: { value: hits.length, relation: 'eq' } },
      query: { from: 0, size: 100, query: '' },
    };
  }

  function serveSeries(opts: {
    cik: string;
    ticker: string;
    seriesId: string;
    seriesName: string;
    registrantName: string;
    filings: CapturedFiling[];
    inWindow: number;
    recentFilings?: CapturedFiling[];
    eftsHits?: EftsHit[];
  }) {
    const feed = [...opts.filings].sort((a, b) => b.filingDate.localeCompare(a.filingDate));
    const recentRows = opts.recentFilings ?? feed.slice(0, opts.inWindow);
    const readDoc = async (_cik: string, accession: string) => {
      const found = feed.find((f) => f.accessionNumber === accession);
      return found
        ? report({
            seriesId: opts.seriesId,
            seriesName: opts.seriesName,
            reportDate: found.period,
            holdings: [{ name: 'Apple Inc', pct: 7, value: 5 }],
          })
        : null;
    };
    mockApi.resolveCik.mockResolvedValue({
      cik: opts.cik,
      ticker: opts.ticker,
      seriesId: opts.seriesId,
    });
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: opts.cik,
      registrantName: opts.registrantName,
      filings: feed.map((f) => ({
        accessionNumber: f.accessionNumber,
        filingDate: f.filingDate,
        form: f.form,
      })),
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: opts.registrantName,
      filings: {
        recent: recent(
          recentRows.map((f) => ({
            accessionNumber: f.accessionNumber,
            filingDate: f.filingDate,
            form: f.form,
            reportDate: f.period,
          })),
        ),
      },
    });
    mockApi.searchFilings.mockResolvedValue(
      eftsResponse(opts.eftsHits ?? feed.map((f) => eftsHit(f, opts.cik))),
    );
    mockApi.tryGetFilingDocumentHead.mockImplementation(readDoc);
    mockApi.tryGetFilingDocument.mockImplementation(readDoc);
  }

  const serveQqqm = (eftsHits?: EftsHit[]) =>
    serveSeries({
      cik: '0001378872',
      ticker: 'QQQM',
      seriesId: 'S000069448',
      seriesName: 'Invesco NASDAQ 100 ETF',
      registrantName: 'Invesco Exchange-Traded Fund Trust II',
      filings: QQQM_FILINGS,
      inWindow: 7,
      ...(eftsHits ? { eftsHits } : {}),
    });

  const serveIvv = (
    filings = IVV_FILINGS,
    eftsHits?: EftsHit[],
    recentFilings?: CapturedFiling[],
  ) =>
    serveSeries({
      cik: '0001100663',
      ticker: 'IVV',
      seriesId: 'S000004310',
      seriesName: 'iShares Core S&amp;P 500 ETF',
      registrantName: 'iSHARES TRUST',
      filings,
      inWindow: 5,
      ...(recentFilings ? { recentFilings } : {}),
      ...(eftsHits ? { eftsHits } : {}),
    });

  afterEach(() => {
    vi.useRealTimers();
    mockApi.tryGetFilingDocumentHead.mockReset();
  });

  it('dates all 24 QQQM periods in one EFTS call with zero headers and one getSubmissions call on no-report_date, historical hit, and miss', async () => {
    const allPeriods = QQQM_FILINGS.map((f) => f.period);

    // 1. Undated call — optional EFTS sideRead: true
    serveQqqm();
    const undated = await runToolContract(getFundHoldingsTool, { fund: 'QQQM' });
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).toHaveBeenCalledTimes(1);
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      { query: '"S000069448"', forms: ['NPORT-P'], ciks: ['0001378872'], size: 100 },
      expect.objectContaining({ singleAttempt: true, sideRead: true }),
    );
    expect(bag(undated.structuredContent)).toMatchObject({
      accession_number: '0001378872-26-001969',
      report_period_date: '2026-08-31',
      available_report_periods: allPeriods,
    });
    expect(allText(undated)).toContain(`Reported periods identified: ${allPeriods.join(', ')}`);

    // 2. Historical report_date outside recent — primary EFTS sideRead: false
    vi.clearAllMocks();
    serveQqqm();
    const historical = await runToolContract(getFundHoldingsTool, {
      fund: 'QQQM',
      report_date: '2024-02-29',
    });
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).toHaveBeenCalledTimes(1);
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      { query: '"S000069448"', forms: ['NPORT-P'], ciks: ['0001378872'], size: 100 },
      expect.objectContaining({ singleAttempt: true, sideRead: false }),
    );
    expect(bag(historical.structuredContent)).toMatchObject({
      accession_number: '0001752724-24-089904',
      report_period_date: '2024-02-29',
      available_report_periods: allPeriods,
    });
    expect(bag(historical.structuredContent).available_report_periods).toContain('2024-11-30');
    expect(bag(historical.structuredContent).available_report_periods).toContain('2024-08-31');
    expect(allText(historical)).toContain('2024-11-30, 2024-08-31');

    // 3. Unmatched report_date miss — 0 header reads, complete period list, no undatedNote
    vi.clearAllMocks();
    serveQqqm();
    const miss = await runToolContract(getFundHoldingsTool, {
      fund: 'QQQM',
      report_date: '2024-01-31',
    });
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).toHaveBeenCalledTimes(1);
    const err = wireError(miss);
    expect(err.data).toMatchObject({
      reason: 'no_filings_found',
      available_report_periods: allPeriods,
    });
    expect(err.message).not.toContain('Not listed, period unknown');
  });

  it('dates all 29 IVV periods on undated, recent-matched, and historical report_date calls with correct sideRead priority', async () => {
    const allPeriods = [...new Set(IVV_FILINGS.map((f) => f.period))].sort((a, b) =>
      b.localeCompare(a),
    );
    expect(allPeriods).toHaveLength(29);

    // Historical target (2020-06-30) — sideRead: false, returns 0001752724-20-176909
    serveIvv();
    const historical = await runToolContract(getFundHoldingsTool, {
      fund: 'IVV',
      report_date: '2020-06-30',
    });
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      { query: '"S000004310"', forms: ['NPORT-P'], ciks: ['0001100663'], size: 100 },
      expect.objectContaining({ singleAttempt: true, sideRead: false }),
    );
    expect(bag(historical.structuredContent)).toMatchObject({
      accession_number: '0001752724-20-176909',
      report_period_date: '2020-06-30',
      available_report_periods: allPeriods,
    });

    // Recent-matched report_date (2025-12-31) — optional enrichment, sideRead: true
    vi.clearAllMocks();
    serveIvv();
    const inRecent = await runToolContract(getFundHoldingsTool, {
      fund: 'IVV',
      report_date: '2025-12-31',
    });
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      { query: '"S000004310"', forms: ['NPORT-P'], ciks: ['0001100663'], size: 100 },
      expect.objectContaining({ singleAttempt: true, sideRead: true }),
    );
    expect(bag(inRecent.structuredContent)).toMatchObject({
      accession_number: '0002071691-26-004238',
      available_report_periods: allPeriods,
    });

    // Undated call — newest period wins (not the later-filed NPORT-P/A for 2025-09-30), sideRead: true
    vi.clearAllMocks();
    serveIvv();
    const latest = await runToolContract(getFundHoldingsTool, { fund: 'IVV' });
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      { query: '"S000004310"', forms: ['NPORT-P'], ciks: ['0001100663'], size: 100 },
      expect.objectContaining({ singleAttempt: true, sideRead: true }),
    );
    expect(bag(latest.structuredContent)).toMatchObject({
      accession_number: '0002071691-26-029094',
      report_period_date: '2026-09-30',
      available_report_periods: allPeriods,
    });
  });

  it('skips EFTS completely when submissions.recent already dates every feed candidate (VOO shape)', async () => {
    // Default beforeEach fixture is VOO with both feed filings dated in `recent`.
    const undated = await runToolContract(getFundHoldingsTool, { fund: 'VOO' });
    expect(undated.isError).toBeFalsy();
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const dated = await runToolContract(getFundHoldingsTool, {
      fund: 'VOO',
      report_date: '2025-12-31',
    });
    expect(dated.isError).toBeFalsy();
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
  });

  it('reuses submissions once on the header-discovered single-series path and dates undated rows via EFTS', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000803013', name: 'GARRISON STREET TRUST' });
    mockApi.listFundSeries.mockResolvedValue([]);
    mockApi.getSubmissions.mockResolvedValue({
      name: 'GARRISON STREET TRUST',
      filings: {
        recent: recent([
          { accessionNumber: 'A-26-000002', filingDate: '2026-07-24', reportDate: '2026-05-31' },
        ]),
      },
    });
    mockApi.tryGetFilingDocumentHead.mockResolvedValueOnce(
      report({
        seriesId: 'S000071949',
        seriesName: 'Fund A',
        reportDate: '2026-05-31',
        holdings: [],
      }),
    );
    mockApi.getFundSeriesFilings.mockResolvedValue({
      registrantCik: '0000803013',
      registrantName: 'GARRISON STREET TRUST',
      filings: [
        { accessionNumber: 'A-26-000002', filingDate: '2026-07-24', form: 'NPORT-P' },
        { accessionNumber: 'A-24-000001', filingDate: '2024-04-24', form: 'NPORT-P' },
      ],
    });
    mockApi.searchFilings.mockResolvedValue(
      eftsResponse([
        eftsHit(
          {
            accessionNumber: 'A-24-000001',
            filingDate: '2024-04-24',
            form: 'NPORT-P',
            period: '2024-02-29',
          },
          '0000803013',
        ),
      ]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({
        seriesId: 'S000071949',
        seriesName: 'Fund A',
        reportDate: '2026-05-31',
        holdings: [{ name: 'Apple Inc', pct: 7, value: 5 }],
      }),
    );

    const result = await runToolContract(getFundHoldingsTool, { fund: '0000803013' });
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.searchFilings).toHaveBeenCalledTimes(1);
    expect(bag(result.structuredContent).available_report_periods).toEqual([
      '2026-05-31',
      '2024-02-29',
    ]);
  });

  it('selects an NPORT-P/A amendment and a second original NPORT-P filed after later periods regardless of filing order', async () => {
    const withLaterOriginalsAndAmendment: CapturedFiling[] = [
      ...IVV_FILINGS,
      // Amendment for 2020-06-30 filed years later
      {
        accessionNumber: '0001752724-23-999001',
        filingDate: '2023-06-15',
        form: 'NPORT-P/A',
        period: '2020-06-30',
      },
      // Second original NPORT-P for 2021-06-30 filed after the 2021-09-30 and 2021-12-31 originals
      {
        accessionNumber: '0001752724-22-999002',
        filingDate: '2022-04-01',
        form: 'NPORT-P',
        period: '2021-06-30',
      },
    ];
    serveIvv(withLaterOriginalsAndAmendment);

    const amended = await runToolContract(getFundHoldingsTool, {
      fund: 'IVV',
      report_date: '2020-06-30',
    });
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(bag(amended.structuredContent)).toMatchObject({
      accession_number: '0001752724-23-999001',
      form: 'NPORT-P/A',
      filing_date: '2023-06-15',
    });

    const secondOriginal = await runToolContract(getFundHoldingsTool, {
      fund: 'IVV',
      report_date: '2021-06-30',
    });
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(bag(secondOriginal.structuredContent)).toMatchObject({
      accession_number: '0001752724-22-999002',
      form: 'NPORT-P',
      filing_date: '2022-04-01',
    });
  });

  it('ignores non-feed hits, falls back to _id when adsh is empty, deduplicates preferring primary file_type, and ignores invalid period_ending', async () => {
    const qqqmPeriod = (period: string): CapturedFiling => {
      const match = QQQM_FILINGS.find((f) => f.period === period);
      if (!match) throw new Error(`missing QQQM fixture for ${period}`);
      return match;
    };
    const targetOld = qqqmPeriod('2024-02-29');
    const targetPrev = qqqmPeriod('2023-11-30');
    const targetNoFileType = qqqmPeriod('2023-08-31');
    const targetBadPeriod = qqqmPeriod('2023-05-31');
    const targetInRecent = qqqmPeriod('2026-08-31');

    const hits: EftsHit[] = [
      // Extra non-feed accession from another series/filing — must be ignored
      eftsHit(
        {
          accessionNumber: '0009999999-24-000001',
          filingDate: '2024-06-01',
          form: 'NPORT-P',
          period: '2018-12-31',
        },
        '0001378872',
      ),
      // Recent-dated accession with conflicting EFTS period — must NOT overwrite recent
      eftsHit(targetInRecent, '0001378872', { period_ending: '1999-12-31' }),
      // Duplicate hits for targetOld: exhibit arrives BEFORE primary — primary must win
      eftsHit(targetOld, '0001378872', {
        file_type: 'EX-99.1',
        period_ending: '2024-01-15',
      }),
      eftsHit(targetOld, '0001378872', {
        adsh: '', // empty adsh -> must fall back to _id.split(':')[0]
        file_type: 'NPORT-P',
        period_ending: '2024-02-29',
      }),
      // Duplicate hits for targetPrev: primary arrives BEFORE exhibit — primary stays
      eftsHit(targetPrev, '0001378872', {
        file_type: 'NPORT-P/A',
        period_ending: '2023-11-30',
      }),
      eftsHit(targetPrev, '0001378872', {
        file_type: 'EX-99.1',
        period_ending: '2023-10-15',
      }),
      // Duplicate hits without file_type — first valid period_ending wins
      eftsHit(targetNoFileType, '0001378872', {
        file_type: undefined,
        period_ending: '2023-08-31',
      }),
      eftsHit(targetNoFileType, '0001378872', {
        file_type: undefined,
        period_ending: '2023-07-15',
      }),
      // Null, empty, and malformed period_ending — leave undated safely
      eftsHit(targetBadPeriod, '0001378872', { period_ending: null }),
      eftsHit(targetBadPeriod, '0001378872', { period_ending: '' }),
      eftsHit(targetBadPeriod, '0001378872', { period_ending: '2023-02-30' }),
      eftsHit(targetBadPeriod, '0001378872', { period_ending: 'not-a-date' }),
    ];

    serveQqqm(hits);
    const result = await runToolContract(getFundHoldingsTool, {
      fund: 'QQQM',
      report_date: '2024-02-29',
    });

    expect(bag(result.structuredContent)).toMatchObject({
      accession_number: targetOld.accessionNumber,
      report_period_date: '2024-02-29',
    });
    const periods = bag(result.structuredContent).available_report_periods as string[];
    expect(periods).not.toContain('2018-12-31'); // non-feed ignored
    expect(periods).not.toContain('1999-12-31'); // recent preserved
    expect(periods).toContain('2026-08-31');
    expect(periods).toContain('2024-02-29'); // primary over exhibit + _id fallback
    expect(periods).not.toContain('2024-01-15');
    expect(periods).toContain('2023-11-30'); // primary kept over later exhibit
    expect(periods).not.toContain('2023-10-15');
    expect(periods).toContain('2023-08-31'); // first valid when file_type absent
    expect(periods).not.toContain('2023-07-15');
    expect(periods).not.toContain('2023-02-30');
    expect(periods).not.toContain('not-a-date');
  });

  it('bounds optional EFTS enrichment with a 5 s deadline that degrades cleanly even if AbortError is thrown', async () => {
    vi.useFakeTimers();
    serveQqqm();
    let capturedScope: CallScope | undefined;
    mockApi.searchFilings.mockImplementation((_params: unknown, scope: CallScope) => {
      capturedScope = scope;
      return new Promise((_resolve, reject) => {
        scope.signal.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted.', 'AbortError')),
          { once: true },
        );
      });
    });

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const warn = vi.spyOn(ctx.log, 'warning');
    const input = getFundHoldingsTool.input.parse({ fund: 'QQQM' });
    const pending = getFundHoldingsTool.handler(input, ctx);

    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(capturedScope?.sideRead).toBe(true);
    expect(capturedScope?.singleAttempt).toBe(true);
    expect(capturedScope?.signal.aborted).toBe(true);
    expect(ctx.signal.aborted).toBe(false);
    expect(result.accession_number).toBe('0001378872-26-001969');
    expect(result.available_report_periods).toHaveLength(7);
    expect(warn).toHaveBeenCalled();
  });

  it.each([
    [
      'efts_degraded_response',
      () => serviceUnavailable('EFTS degraded.', { reason: 'efts_degraded_response' }),
    ],
    ['sec_unavailable', () => serviceUnavailable('SEC 503.', { reason: 'sec_unavailable' })],
    [
      'sec_unreachable',
      () => serviceUnavailable('SEC unreachable.', { reason: 'sec_unreachable' }),
    ],
    ['Timeout', () => new McpError(JsonRpcErrorCode.Timeout, 'EFTS timed out')],
    ['404 NotFound', () => notFound('EFTS 404')],
    ['403 Forbidden', () => new McpError(JsonRpcErrorCode.Forbidden, 'EFTS 403')],
    ['400 ValidationError', () => new McpError(JsonRpcErrorCode.ValidationError, 'EFTS 400')],
    ['422 ValidationError', () => new McpError(JsonRpcErrorCode.ValidationError, 'EFTS 422')],
    ['malformed payload', () => ({ hits: { hits: 'not-an-array' } })],
  ] as const)(
    'degrades %s in one attempt without charging main scope budget and falls back to datePeriods',
    async (_label, makeOutcome) => {
      serveQqqm();
      let eftsScope: CallScope | undefined;
      mockApi.searchFilings.mockImplementation(async (_params: unknown, scope: CallScope) => {
        eftsScope = scope;
        scope.charge(40_000);
        const outcome = makeOutcome();
        if (outcome instanceof Error) throw outcome;
        return outcome;
      });

      const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
      const warn = vi.spyOn(ctx.log, 'warning');
      const input = getFundHoldingsTool.input.parse({ fund: 'QQQM', report_date: '2024-02-29' });
      const result = await getFundHoldingsTool.handler(input, ctx);

      const mainScope = mockApi.getFundSeriesFilings.mock.calls[0]?.[3] as CallScope | undefined;
      expect(eftsScope).not.toBe(mainScope);
      expect(eftsScope?.singleAttempt).toBe(true);
      expect(eftsScope?.sideRead).toBe(false);
      expect(mainScope?.spentMs).toBe(0);
      expect(warn).toHaveBeenCalled();
      expect(result.accession_number).toBe('0001752724-24-089904');
      expect(mockApi.tryGetFilingDocumentHead).toHaveBeenCalled();
    },
  );

  it.each([
    [
      'rate_limited by code',
      () =>
        new McpError(JsonRpcErrorCode.RateLimited, 'SEC rate limit', {
          reason: 'rate_limited',
          retryable: true,
          retryAfter: 600,
        }),
      JsonRpcErrorCode.RateLimited,
    ],
    [
      'rate_limited by reason',
      () =>
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC rate limit', {
          reason: 'rate_limited',
          retryable: true,
        }),
      JsonRpcErrorCode.ServiceUnavailable,
    ],
    [
      'RequestCancelled without deadline',
      () => new McpError(JsonRpcErrorCode.RequestCancelled, 'Cancelled'),
      JsonRpcErrorCode.RequestCancelled,
    ],
  ] as const)(
    'propagates %s immediately without falling back to header reads',
    async (_label, makeErr, expectedCode) => {
      for (const args of [{ fund: 'QQQM' }, { fund: 'QQQM', report_date: '2024-02-29' }] as const) {
        vi.clearAllMocks();
        serveQqqm();
        mockApi.searchFilings.mockRejectedValue(makeErr());

        const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
        const input = getFundHoldingsTool.input.parse(args);
        await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
          code: expectedCode,
        });
        expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
      }
    },
  );

  it('propagates caller cancellation immediately on both optional and primary EFTS paths', async () => {
    for (const args of [{ fund: 'QQQM' }, { fund: 'QQQM', report_date: '2024-02-29' }] as const) {
      vi.clearAllMocks();
      serveQqqm();
      const ac = new AbortController();
      const cancelReason = new DOMException('Caller aborted', 'AbortError');
      mockApi.searchFilings.mockImplementation(async () => {
        ac.abort(cancelReason);
        throw cancelReason;
      });

      const ctx = createMockContext({ errors: getFundHoldingsTool.errors, signal: ac.signal });
      const input = getFundHoldingsTool.input.parse(args);
      await expect(getFundHoldingsTool.handler(input, ctx)).rejects.toBe(cancelReason);
      expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    }
  });

  it('scans only undated candidates filed >= latestMatch.filingDate for lagging unindexed amendments or second originals', async () => {
    const laggingAmendment: CapturedFiling = {
      accessionNumber: '0002071691-26-999999',
      filingDate: '2026-12-19',
      form: 'NPORT-P/A',
      period: '2020-06-30',
    };
    const filingsWithLag = [laggingAmendment, ...IVV_FILINGS];
    // EFTS has every filing EXCEPT the freshly filed amendment AND an older 2019-09-30 filing.
    const hits = IVV_FILINGS.filter((f) => f.period !== '2019-09-30').map((f) =>
      eftsHit(f, '0001100663'),
    );
    const cachedRecent = IVV_FILINGS.slice(0, 5);
    // Keep `recent` as the cached 5 filings BEFORE the lagging amendment arrived.
    serveIvv(filingsWithLag, hits, cachedRecent);

    const result = await runToolContract(getFundHoldingsTool, {
      fund: 'IVV',
      report_date: '2020-06-30',
    });

    // Only the lagging amendment (filed >= 2020-08-27) is scanned; older undated 2019-09-30 is NOT read!
    expect(mockApi.tryGetFilingDocumentHead.mock.calls.map((c) => c[1])).toEqual([
      '0002071691-26-999999',
    ]);
    expect(bag(result.structuredContent)).toMatchObject({
      accession_number: '0002071691-26-999999',
      form: 'NPORT-P/A',
      filing_date: '2026-12-19',
    });

    // When ONLY an older filing (< latestMatch.filingDate) is undated, zero headers are read.
    vi.clearAllMocks();
    serveIvv(IVV_FILINGS, hits);
    const noLag = await runToolContract(getFundHoldingsTool, {
      fund: 'IVV',
      report_date: '2020-06-30',
    });
    expect(mockApi.tryGetFilingDocumentHead).not.toHaveBeenCalled();
    expect(bag(noLag.structuredContent).accession_number).toBe('0001752724-20-176909');

    // A freshly filed second original NPORT-P absent from cached submissions and EFTS is also found.
    vi.clearAllMocks();
    const laggingSecondOriginal: CapturedFiling = {
      accessionNumber: '0002071691-26-999998',
      filingDate: '2026-12-19',
      form: 'NPORT-P',
      period: '2020-06-30',
    };
    serveIvv([laggingSecondOriginal, ...IVV_FILINGS], hits, cachedRecent);
    const secondOrig = await runToolContract(getFundHoldingsTool, {
      fund: 'IVV',
      report_date: '2020-06-30',
    });
    expect(mockApi.tryGetFilingDocumentHead.mock.calls.map((c) => c[1])).toEqual([
      '0002071691-26-999998',
    ]);
    expect(bag(secondOrig.structuredContent)).toMatchObject({
      accession_number: '0002071691-26-999998',
      form: 'NPORT-P',
      filing_date: '2026-12-19',
    });
  });

  it('sends zero EFTS requests for a single-fund seriesless registrant (SPY shape)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000884394', name: 'SPDR S&P 500 ETF TRUST' });
    mockApi.listFundSeries.mockResolvedValue([]);
    mockApi.getSubmissions.mockResolvedValue({
      name: 'SPDR S&P 500 ETF TRUST',
      filings: {
        recent: recent([
          {
            accessionNumber: '0001410368-26-055357',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
        ]),
      },
    });
    mockApi.tryGetFilingDocumentHead.mockResolvedValue(
      report({ reportDate: '2026-03-31', holdings: [] }),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({ reportDate: '2026-03-31', holdings: [{ name: 'Apple Inc', pct: 7, value: 5 }] }),
    );

    const result = await runToolContract(getFundHoldingsTool, { fund: '0000884394' });
    expect(result.isError).toBeFalsy();
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });
});

/**
 * An ambiguous_fund error keeps its own item wording and counts every candidate beside the 10
 * it lists, and a partial list says so (#229). The wording is tabled in
 * tests/mcp-server/tools/ambiguous-matches.test.ts.
 */
describe('getFundHoldingsTool — ambiguous_fund total_matches (#229)', () => {
  const funds = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      cik: String(i).padStart(10, '0'),
      name: `Fund ${i}`,
      ticker: `F${i}`,
    }));

  it('counts a complete list as its length, with no sentence', async () => {
    const vanguard = [
      { cik: '0000036405', name: 'Vanguard Index Funds' },
      { cik: '0000052848', name: 'Vanguard World Funds' },
    ];
    mockApi.resolveCik.mockResolvedValue(vanguard);

    const result = await runToolContract(getFundHoldingsTool, { fund: 'Vanguard' });

    const error = wireError(result);
    expect(error.message).toBe(
      "'Vanguard' matches multiple EDGAR companies: 0000036405 (Vanguard Index Funds), 0000052848 (Vanguard World Funds).",
    );
    expect(error.data).toMatchObject({
      reason: 'ambiguous_fund',
      matches: vanguard,
      total_matches: 2,
    });
    expect(readCommonMark(blockText(result.content))).toContain(
      '0000036405 (Vanguard Index Funds), 0000052848 (Vanguard World Funds).',
    );
  });

  it('lists 10 of 15 and ends the message with the Showing sentence', async () => {
    mockApi.resolveCik.mockResolvedValue(funds(15));

    const result = await runToolContract(getFundHoldingsTool, { fund: 'Fund' });

    const error = wireError(result);
    const listed = funds(10)
      .map((f) => `${f.ticker} (${f.name})`)
      .join(', ');
    expect(error.message).toBe(
      `'Fund' matches multiple EDGAR companies: ${listed}. Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.`,
    );
    expect(error.data).toMatchObject({
      reason: 'ambiguous_fund',
      matches: funds(10),
      total_matches: 15,
    });
    expect(readCommonMark(blockText(result.content))).toContain(
      'Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.',
    );
    expect(mockApi.listFundSeries).not.toHaveBeenCalled();
  });
});

/**
 * A ticker spelling EDGAR does not list, read as one it does (#235): the note reaches both
 * surfaces as `resolvedAs`, and a non-US listing's miss says why. Values are tabled at their own
 * seams; these cases prove the wiring, one per side.
 */
describe('getFundHoldingsTool — ticker readings (#235)', () => {
  const NON_US =
    'The .L suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.';
  const call = (args: Record<string, unknown>) =>
    runToolContract(getFundHoldingsTool, args as never);

  it('carries the reading on both surfaces', async () => {
    const reading = 'VOO.P read as VOO (VANGUARD INDEX FUNDS)';
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000036405',
      ticker: 'VOO',
      seriesId: 'S000002839',
      classId: 'C000092055',
      reading,
    });

    const result = await call({ fund: 'VOO.P' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(reading);
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${reading}⟩`,
    );
  });

  it('carries no note for a match no reading produced', async () => {
    const result = await call({ fund: 'VOO' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).not.toHaveProperty('resolvedAs');
    expect(allText(result)).not.toContain('Resolved as');
  });

  it('adds the non-US listing sentence to fund_not_found, before any fund read', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await call({ fund: 'VUSA.L' });

    const error = wireError(result);
    expect(error.message).toBe(`Fund 'VUSA.L' not found in EDGAR. ${NON_US}`);
    expect(error.data).toMatchObject({
      reason: 'fund_not_found',
      recovery: {
        hint: 'Use secedgar_company_search with the fund ticker to get its CIK and series ID.',
      },
    });
    expect(readCommonMark(blockText(result.content))).toContain(NON_US);
    expect(mockApi.getFundSeriesFilings).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('keeps the message unchanged for any other miss', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await call({ fund: 'XYZNOTREAL' });
    const error = wireError(result);

    expect(error.message).toBe("Fund 'XYZNOTREAL' not found in EDGAR.");
    expect(error.data).toMatchObject({ reason: 'fund_not_found' });
    for (const text of [bag(error.data.recovery).hint, readCommonMark(allText(result))]) {
      expect(text).toContain('annual series file');
      expect(text).toContain('secedgar_company_search');
    }
  });
});

describe('getFundHoldingsTool — response', () => {
  it('renders a numeric tiny weight without rounding or exponent notation', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      VOO_REPORT.replace('<pctVal>7.5</pctVal>', '<pctVal>0.000000123456</pctVal>'),
    );
    const result = await runToolContract(getFundHoldingsTool, { fund: 'VOO' });
    expect(result.structuredContent).toMatchObject({
      holdings: [
        { percent_of_net_assets: 6.6 },
        { percent_of_net_assets: 4.9 },
        { percent_of_net_assets: 0.000000123456 },
      ],
    });
    expect(blockText(result.content)).toContain('0.000000123456% of net assets');
  });

  it('preserves denomination and tiny weights on both surfaces and the full dataframe', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({
        seriesId: 'S000002839',
        reportDate: '2026-03-31',
        holdings: [
          { name: 'TSMC', pct: 0.000049236691, value: 26450346837.19 },
          { name: 'Missing currency', pct: 0, value: 0 },
        ],
      })
        .replace(
          '<curCd>USD</curCd>',
          '<n:currencyConditional curCd="TWD" exchangeRt="0.03094200"/>',
        )
        .replace('<curCd>USD</curCd>', ''),
    );
    const result = await runToolContract(getFundHoldingsTool, { fund: 'VOO', limit: 1 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      holdings: [
        {
          currency: 'TWD',
          value_usd: 26450346837.19,
          percent_of_net_assets: 0.000049236691,
        },
      ],
      next_offset: 1,
    });
    const text = blockText(result.content);
    expect(text).toContain('denomination: TWD');
    expect(text).toContain('USD $26.45B ($26,450,346,837.19)');
    expect(text).toContain('0.000049236691% of net assets');
    expect(text).not.toContain('($26,450,346,837.19) (TWD)');
    expect(bridge.registerDataframe.mock.calls[0]?.[1].rows).toMatchObject([
      { currency: 'TWD', value_usd: 26450346837.19, percent_of_net_assets: 0.000049236691 },
      { currency: null, value_usd: 0, percent_of_net_assets: 0 },
    ]);
    const last = await runToolContract(getFundHoldingsTool, { fund: 'VOO', limit: 1, offset: 1 });
    expect(blockText(last.content)).toContain('0% of net assets');
    expect(blockText(last.content)).not.toContain('denomination:');
  });

  it('keeps an unreported percentage absent and labels plain USD denomination separately', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(VOO_REPORT.replace('<pctVal>7.5</pctVal>', ''));
    const result = await runToolContract(getFundHoldingsTool, { fund: 'VOO', offset: 2 });
    expect(result.structuredContent).toMatchObject({
      holdings: [{ name: 'NVIDIA Corp', percent_of_net_assets: undefined, currency: 'USD' }],
    });
    expect(blockText(result.content)).toContain('denomination: USD | USD $300.00');
    expect(blockText(result.content)).toContain('percent N/A');
  });

  it('orders positions largest first by percent of net assets', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.holdings.map((h) => h.name)).toEqual([
      'NVIDIA Corp',
      'Apple Inc',
      'Microsoft Corp',
    ]);
  });

  it('pages the ordered list and hands back the offset to continue from', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO', limit: 2 });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.holdings).toHaveLength(2);
    expect(result.total_holdings).toBe(3);
    expect(result.next_offset).toBe(2);
    expect(blockText(getFundHoldingsTool.format!(result))).toContain('Next offset: 2');
    expect(getEnrichment(ctx).truncated).toBe(true);
    expect(getEnrichment(ctx).cap).toBe(2);
  });

  it('drops next_offset on the last page', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO', limit: 2, offset: 2 });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.holdings.map((h) => h.name)).toEqual(['Microsoft Corp']);
    expect(result.next_offset).toBeUndefined();
  });

  it('explains an offset past the end of the portfolio', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO', offset: 50 });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.holdings).toEqual([]);
    expect(getEnrichment(ctx).notice).toContain('at or past the 3 positions');
    expect(blockText(getFundHoldingsTool.format!(result))).toContain(
      'Showing 0 of 3 positions from offset 50',
    );
  });

  it('dates every result to the portfolio date and states the publication lag', async () => {
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.report_period_date).toBe('2026-03-31');
    expect(result.publication_lag_days).toBe(58);
    expect(getEnrichment(ctx).as_of).toContain('Portfolio as of 2026-03-31');
    expect(getEnrichment(ctx).as_of).toContain('58 days later');
  });

  it('registers the whole portfolio on the canvas while the inline list stays a preview', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO', limit: 1 });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.holdings).toHaveLength(1);
    expect(result.dataset?.row_count).toBe(3);
    const rows = bridge.registerDataframe.mock.calls[0]?.[1].rows;
    expect(rows?.[0]).toMatchObject({
      registrant_cik: '0000036405',
      series_id: 'S000002839',
      report_period_date: '2026-03-31',
      accession_number: '0000036405-26-000325',
      name: 'NVIDIA Corp',
      cusip: '67066G104',
    });
    // The positions past the inline page live only on the dataframe (#104).
    const notice = String(getEnrichment(ctx).notice);
    expect(getEnrichment(ctx).truncated).toBe(true);
    expect(notice).toContain('df_TEST0_TEST1');
    expect(notice).toContain('secedgar_dataframe_describe');
    expect(notice).toContain('secedgar_dataframe_query');
    expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
  });

  describe('staged-dataframe pointer (#104)', () => {
    it('names both dataframe tools when the whole report fit on one page', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
      const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
      await getFundHoldingsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBeUndefined();
      expect(String(enrichment.notice)).toContain('secedgar_dataframe_describe');
    });

    it('composes the pointer into the offset-past-the-end notice', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
      const input = getFundHoldingsTool.input.parse({ fund: 'VOO', offset: 50 });
      await getFundHoldingsTool.handler(input, ctx);

      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toContain('at or past the 3 positions');
      expect(notice).toContain('secedgar_dataframe_describe');
      expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
    });

    it('promises no pointer for a report that lists no positions', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      mockApi.tryGetFilingDocument.mockResolvedValue(
        report({ seriesId: 'S000002839', reportDate: '2026-03-31', holdings: [] }),
      );
      const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
      const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
      const result = await getFundHoldingsTool.handler(input, ctx);

      expect(result.dataset).toBeUndefined();
      expect(String(getEnrichment(ctx).notice)).not.toContain('secedgar_dataframe_describe');
    });

    it('still discloses the capped page with no canvas to stage on', async () => {
      // The truncation call moved below registration; it must fire on its own
      // terms, not only when a dataframe exists to point at (#104).
      vi.mocked(getCanvasBridge).mockReturnValue(undefined as never);
      const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
      const input = getFundHoldingsTool.input.parse({ fund: 'VOO', limit: 1 });
      const result = await getFundHoldingsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(result.dataset).toBeUndefined();
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(1);
      expect(enrichment.cap).toBe(1);
      expect(enrichment.notice).toBe('Continue with offset=1.');
    });
  });

  it('explains an empty report rather than returning a bare zero', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({ seriesId: 'S000002839', reportDate: '2026-03-31', holdings: [] }),
    );
    const ctx = createMockContext({ errors: getFundHoldingsTool.errors });
    const input = getFundHoldingsTool.input.parse({ fund: 'VOO' });
    const result = await getFundHoldingsTool.handler(input, ctx);

    expect(result.total_holdings).toBe(0);
    expect(result.dataset).toBeUndefined();
    expect(getEnrichment(ctx).notice).toContain('lists no portfolio positions');
    expect(blockText(getFundHoldingsTool.format!(result))).toContain('Showing 0 of 0 positions');
  });

  it('rejects a malformed series ID, report date, and out-of-range paging at the schema', () => {
    expect(() => getFundHoldingsTool.input.parse({ fund: 'VOO', series_id: 'S123' })).toThrow();
    expect(() =>
      getFundHoldingsTool.input.parse({ fund: 'VOO', series_id: '000002839' }),
    ).toThrow();
    expect(() =>
      getFundHoldingsTool.input.parse({ fund: 'VOO', report_date: '03/31/2026' }),
    ).toThrow();
    expect(() => getFundHoldingsTool.input.parse({ fund: 'VOO', limit: 1001 })).toThrow();
    expect(() => getFundHoldingsTool.input.parse({ fund: 'VOO', offset: -1 })).toThrow();
    expect(() => getFundHoldingsTool.input.parse({ fund: '   ' })).toThrow();
  });

  it('leads the rendered report with the portfolio date and carries exact dollar values', () => {
    const text = getFundHoldingsTool.format?.({
      fund: 'VOO',
      series_id: 'S000002839',
      series_name: 'VANGUARD 500 INDEX FUND',
      class_ids: ['C000092055'],
      registrant_cik: '0000036405',
      registrant_name: 'VANGUARD INDEX FUNDS',
      report_period_date: '2026-03-31',
      filing_date: '2026-05-28',
      publication_lag_days: 58,
      form: 'NPORT-P',
      accession_number: '0000036405-26-000325',
      net_assets_usd: 1421263311402.89,
      total_holdings: 519,
      offset: 0,
      next_offset: 1,
      available_report_periods: ['2026-03-31'],
      holdings: [
        {
          name: 'NVIDIA Corp',
          cusip: '67066G104',
          balance: 617520783,
          units: 'NS',
          value_usd: 107695624555.2,
          percent_of_net_assets: 7.5775,
        },
      ],
      dataset: undefined,
    })?.[0];

    const rendered = text?.type === 'text' ? text.text : '';
    expect(rendered).toContain('Portfolio as of 2026-03-31, filed 2026-05-28 (58 days later)');
    expect(rendered).toContain('net assets $1.42T ($1,421,263,311,402.89)');
    expect(rendered).toContain('7.5775% of net assets');
    expect(rendered).toContain('Next offset: 1');
  });
});

/**
 * A position's USD value scaled by magnitude beside its exact amount, and its balance to every
 * digit (#222). The scale rule itself is tabled in tests/mcp-server/tools/format-usd.test.ts;
 * this case proves the wiring.
 */
describe('getFundHoldingsTool — position value rendering (#222)', () => {
  it("puts a short position's sign before the $ and keeps every digit of its balance", () => {
    const rendered = blockText(
      getFundHoldingsTool.format!(
        getFundHoldingsTool.output.parse({
          fund: 'VOO',
          class_ids: [],
          registrant_cik: '0000036405',
          registrant_name: 'VANGUARD INDEX FUNDS',
          filing_date: '2026-05-28',
          form: 'NPORT-P',
          accession_number: '0000036405-26-000325',
          total_holdings: 1,
          offset: 0,
          available_report_periods: [],
          holdings: [
            {
              name: 'Short Co',
              balance: 1234.5678,
              units: 'NS',
              value_usd: -375_000,
              percent_of_net_assets: -0.5,
            },
          ],
        }),
      ),
    );
    expect(rendered).toContain('1,234.5678 NS | USD -$375.00K (-$375,000) | -0.5% of net assets');
  });
});

/**
 * Filer and caller strings in content[] read back under CommonMark as structuredContent carries
 * them (#221): the series name in the bold heading, the fund input in quotes, the registrant
 * name, and each holding's name in bold with its title in parentheses.
 */
describe('getFundHoldingsTool — filer and caller strings read back from content[] (#221)', () => {
  it('renders the names, the fund input, and the title so a CommonMark parse reads each back', async () => {
    const fund = 'ACME *x* _y_ `z` [a](b) &amp; \\DE\\';
    const seriesName = 'FUND *500* _y_ `z` [a](b) &amp; \\';
    const registrant = 'TRUST *x* _y_ `z` [a](b) &amp; \\DE\\';
    const holdingName = '# HOLDING *x* _y_ `z` [a](b) &amp; \\';
    const title = 'CL _A_ *x* `w` [l](u) &amp; \\';
    /** XML character data that decodes to `value`. */
    const xmlText = (value: string) => value.replaceAll('&', '&amp;');
    mockApi.getSubmissions.mockResolvedValue({
      name: registrant,
      filings: {
        recent: recent([
          {
            accessionNumber: '0000036405-26-000325',
            filingDate: '2026-05-28',
            reportDate: '2026-03-31',
          },
        ]),
      },
    });
    mockApi.getCusipTickers.mockResolvedValue(tickersFrom(() => '*T*'));
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({
        seriesId: 'S000002839',
        seriesName: xmlText(seriesName),
        reportDate: '2026-03-31',
        holdings: [{ name: xmlText(holdingName), pct: 6.6, value: 200, cusip: '037833100' }],
      }).replace('<balance>', `<title>${xmlText(title)}</title><balance>`),
    );

    const result = await runToolContract(getFundHoldingsTool, { fund });
    const output = getFundHoldingsTool.output.parse(result.structuredContent);
    const [holding] = output.holdings;
    expect([
      output.fund,
      output.series_name,
      output.registrant_name,
      holding?.name,
      holding?.title,
    ]).toEqual([fund, seriesName, registrant, holdingName, title]);

    const lines = readCommonMark(blockText(result.content)).split('\n');
    expect(lines).toContain(
      `⟨strong⟩${output.series_name} portfolio⟨/strong⟩ — input "${output.fund}"`,
    );
    expect(lines.find((line) => line.startsWith('Registrant: '))).toBe(
      `Registrant: ${output.registrant_name} (CIK ${output.registrant_cik}) | series ${output.series_id} | classes ${output.class_ids.join(', ')}`,
    );
    expect(lines).toContain(
      `⟨strong⟩${holding?.name}⟨/strong⟩ (${holding?.title}) — CUSIP 037833100 ticker *T*`,
    );
    expect(holding?.ticker).toBe('*T*');
  });
});

// A limit above the 100-position page is served at 100 while EDGAR_CLAMP_OVERSIZED_LIMITS
// is on; the mechanism itself is tabled in tests/mcp-server/tools/limit-clamp.test.ts (#197).
describe('getFundHoldingsTool — limit above the 100 cap (#197)', () => {
  beforeEach(() => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({
        seriesId: 'S000002839',
        seriesName: 'VANGUARD 500 INDEX FUND',
        reportDate: '2026-03-31',
        holdings: Array.from({ length: 150 }, (_, i) => ({
          name: `Position ${i}`,
          pct: 150 - i,
          value: 1000 - i,
        })),
      }),
    );
  });

  const args = { fund: 'VOO' };

  it('answers limit 101 exactly as limit 100, cap and next_offset included', async () => {
    const at100 = await runToolContract(getFundHoldingsTool, { ...args, limit: 100 });
    const at101 = await runToolContract(getFundHoldingsTool, { ...args, limit: 101 });

    expect(at101).toEqual(at100);
    expect(at101.structuredContent).toMatchObject({
      total_holdings: 150,
      next_offset: 100,
      cap: 100,
      shown: 100,
    });
    expect(readCommonMark(blockText(at101.content))).toContain('Next offset: 100');
  });

  it('answers limit 101 exactly as limit 100 when the portfolio is staged as a dataframe', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const at100 = await runToolContract(getFundHoldingsTool, { ...args, limit: 100 });
    const at101 = await runToolContract(getFundHoldingsTool, { ...args, limit: 101 });

    expect(bridge.registerDataframe).toHaveBeenCalledTimes(2);
    expect(bridge.registerDataframe.mock.calls[1]?.[1]).toEqual(
      bridge.registerDataframe.mock.calls[0]?.[1],
    );
    expect(at101).toEqual(at100);
  });

  it('accepts up to 1000 with the switch on; off, advertises 100 and rejects 101', async () => {
    const maximum = (clampOversizedLimits: boolean) =>
      (
        z.toJSONSchema(createGetFundHoldingsTool({ clampOversizedLimits }).input, {
          io: 'input',
        }) as any
      ).properties.limit.maximum;
    expect(maximum(true)).toBe(1000);
    expect(maximum(false)).toBe(100);
    expect(getFundHoldingsTool.input.safeParse({ ...args, limit: 1000 }).success).toBe(true);

    const off = createGetFundHoldingsTool({ clampOversizedLimits: false });
    const rejected = await runToolContract(off, { ...args, limit: 101 });
    expect(rejected.isError).toBe(true);
    expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
  });
});

// Wiring only, in both clamp modes: the calendar rule is tabled in
// tests/mcp-server/tools/filing-dates.test.ts. A date no report can carry would otherwise
// scan undated reports' headers for it before failing report_not_found (#272).
describe('getFundHoldingsTool — an impossible report_date (#272)', () => {
  it.each([
    ['clamps on', getFundHoldingsTool],
    ['clamps off', createGetFundHoldingsTool({ clampOversizedLimits: false })],
  ] as const)('%s: fails before any request', async (_mode, definition) => {
    const result = await runToolContract(definition, { fund: 'VOO', report_date: '2025-02-30' });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    expect(error.data.issues).toEqual([
      expect.objectContaining({
        path: ['report_date'],
        message: '2025-02-30 is not a calendar date',
      }),
    ]);
    expect(blockText(result.content)).toContain('report_date: 2025-02-30 is not a calendar date');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('keeps one pattern message for a malformed date', async () => {
    const result = await runToolContract(getFundHoldingsTool, {
      fund: 'VOO',
      report_date: '2025-2-3',
    });

    expect(wireError(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    const text = blockText(result.content);
    expect(text).toContain('Report date must be YYYY-MM-DD');
    expect(text).not.toContain('not a calendar date');
  });
});

describe('getFundHoldingsTool — placeholder CUSIPs and missing-last sort (#294)', () => {
  it('sorts negative shorts above missing weights and negative values above missing values on a tie', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/nport">
  <headerData><submissionType>NPORT-P</submissionType><filerInfo/></headerData>
  <formData>
    <genInfo><regName>Vanguard Index Funds</regName><regCik>0000036405</regCik><seriesId>S000002839</seriesId><seriesName>VANGUARD 500 INDEX FUND</seriesName><repPdDate>2026-03-31</repPdDate></genInfo>
    <invstOrSecs>
      <invstOrSec><name>Missing Both A</name><cusip>000000000</cusip></invstOrSec>
      <invstOrSec><name>Missing Weight Negative Value</name><valUSD>-50000</valUSD></invstOrSec>
      <invstOrSec><name>Missing Both B</name></invstOrSec>
      <invstOrSec><name>Deep Short</name><pctVal>-3.25</pctVal><valUSD>-325000</valUSD><cusip>037833100</cusip></invstOrSec>
      <invstOrSec><name>Tied Weight Missing Value</name><pctVal>-1.5</pctVal></invstOrSec>
      <invstOrSec><name>Tied Weight Negative Value</name><pctVal>-1.5</pctVal><valUSD>-150000</valUSD></invstOrSec>
      <invstOrSec><name>Long Position</name><pctVal>5.0</pctVal><valUSD>500000</valUSD></invstOrSec>
    </invstOrSecs>
  </formData>
</edgarSubmission>`;
    mockApi.tryGetFilingDocument.mockResolvedValue(xml);

    const result = await runToolContract(getFundHoldingsTool, { fund: 'VOO', limit: 10 });
    expect(result.isError).toBeFalsy();
    const holdings = bag(result.structuredContent).holdings as Array<{
      name: string;
      cusip?: string;
      percent_of_net_assets?: number;
      value_usd?: number;
    }>;
    expect(holdings.map((h) => h.name)).toEqual([
      'Long Position',
      'Tied Weight Negative Value',
      'Tied Weight Missing Value',
      'Deep Short',
      'Missing Weight Negative Value',
      'Missing Both A',
      'Missing Both B',
    ]);
    // Placeholder 000000000 CUSIP is omitted while real leading-zero CUSIP survives.
    expect(holdings.find((h) => h.name === 'Missing Both A')?.cusip).toBeUndefined();
    expect(holdings.find((h) => h.name === 'Deep Short')?.cusip).toBe('037833100');
    const text = blockText(result.content);
    expect(text).not.toContain('000000000');
    expect(text).toContain('CUSIP 037833100');
    expect(text.indexOf('Deep Short')).toBeLessThan(text.indexOf('Missing Weight Negative Value'));
    expect(text.indexOf('Tied Weight Negative Value')).toBeLessThan(
      text.indexOf('Tied Weight Missing Value'),
    );
    const rows = bridge.registerDataframe.mock.calls[0]?.[1].rows as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.name)).toEqual(holdings.map((h) => h.name));
    expect(rows.find((r) => r.name === 'Missing Both A')?.cusip).toBeNull();
    expect(rows.find((r) => r.name === 'Deep Short')?.cusip).toBe('037833100');
  });
});

describe('getFundHoldingsTool — bare-CIK 404 mapping (#296)', () => {
  const sec404 = (cik: string) =>
    notFound(`SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK${cik}.json`, {
      url: `https://data.sec.gov/submissions/CIK${cik}.json`,
      status: 404,
    });

  it('maps a bare-CIK getSubmissions 404 to fund_not_found without leaking the SEC URL', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '9999999999' });
    mockApi.listFundSeries.mockResolvedValue([]);
    mockApi.getSubmissions.mockRejectedValue(sec404('9999999999'));

    const result = await runToolContract(getFundHoldingsTool, { fund: '9999999999' });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('fund_not_found');
    expect(error.message).toContain('9999999999');
    expect(error.message).not.toContain('data.sec.gov');
    expect(error.message).not.toContain('https://');
    expect(JSON.stringify(error.data)).not.toContain('data.sec.gov');
    expect(blockText(result.content)).not.toContain('data.sec.gov');
  });

  it.each([
    [
      'ticker match',
      { fund: 'VOO' },
      () => {
        mockApi.resolveCik.mockResolvedValue({
          cik: '0000036405',
          ticker: 'VOO',
          seriesId: 'S000002839',
        });
        mockApi.getFundSeriesFilings.mockResolvedValue({
          registrantCik: '0000036405',
          filings: [],
        });
      },
    ],
    [
      'named registrant match',
      { fund: 'Vanguard Index Funds' },
      () => {
        mockApi.resolveCik.mockResolvedValue({
          cik: '0000036405',
          name: 'Vanguard Index Funds',
        });
      },
    ],
    [
      'bare series ID input',
      { fund: 'S000002839' },
      () => {
        mockApi.resolveFundSeries.mockResolvedValue({ cik: '0000036405' });
        mockApi.getFundSeriesFilings.mockResolvedValue({
          registrantCik: '0000036405',
          filings: [],
        });
      },
    ],
    [
      'bare CIK paired with explicit series_id',
      { fund: '9999999999', series_id: 'S000002839' },
      () => {
        mockApi.resolveCik.mockResolvedValue({ cik: '9999999999' });
        mockApi.getFundSeriesFilings.mockResolvedValue({
          registrantCik: undefined,
          filings: [],
        });
      },
    ],
  ] as const)('propagates getSubmissions 404 unchanged for a %s', async (_label, args, setup) => {
    setup();
    mockApi.getSubmissions.mockRejectedValue(sec404('0000036405'));

    const result = await runToolContract(getFundHoldingsTool, args as never);
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBeUndefined();
    expect(error.message).toContain('data.sec.gov');
  });
});

/**
 * Debt and derivative terms on every surface (#338). What the parser reads from each shape is
 * tabled in tests/services/edgar/nport-parser.test.ts; these cases prove that the fields, the
 * notice, the dataframe columns, and the rendering carry it.
 */
describe('getFundHoldingsTool — debt and derivative terms (#338)', () => {
  const holding = (name: string, title: string, pct: number, tail: string) =>
    `<invstOrSec><name>${name}</name><title>${title}</title><balance>1</balance><units>NC</units><curCd>USD</curCd>
    <valUSD>${pct * 100}</valUSD><pctVal>${pct}</pctVal><payoffProfile>N/A</payoffProfile><assetCat>DE</assetCat>${tail}</invstOrSec>`;
  const party = (name: string) =>
    `<counterparties><counterpartyName>${name}</counterpartyName></counterparties>`;
  const onIndex = (name: string) =>
    `<descRefInstrmnt><indexBasketInfo><indexName>${name}</indexName></indexBasketInfo></descRefInstrmnt>`;

  const SWAP = holding(
    'N/A',
    'Total Return Swap',
    9,
    `<isRestrictedSec>N</isRestrictedSec><fairValLevel>2</fairValLevel><derivativeInfo><swapDeriv derivCat="SWP">${party('Bank *of* America')}${party('Second &amp; Co')}${onIndex('NASDAQ_100_ Index')}<terminationDt>2027-11-04</terminationDt><notionalAmt>10572460016.63999557</notionalAmt><curCd>USD</curCd><unrealizedAppr>827542074.16000068</unrealizedAppr></swapDeriv></derivativeInfo>`,
  );
  const FORWARD = holding(
    'BNP Paribas SA',
    'Purchased USD / Sold KWD',
    8,
    `<derivativeInfo><fwdDeriv derivCat="FWD">${party('BNP Paribas SA')}<amtCurSold>4498459.20001</amtCurSold><curSold>KWD</curSold><amtCurPur>15465000</amtCurPur><curPur>USD</curPur><settlementDt>2029-05-03</settlementDt><unrealizedAppr>-793878.74</unrealizedAppr></fwdDeriv></derivativeInfo>`,
  );
  const OPTION = holding(
    'Chicago Board of Trade',
    'US 10YR FUT OPTN',
    7,
    `<derivativeInfo><optionSwaptionWarrantDeriv derivCat="OPT">${party('Chicago Board of Trade')}<putOrCall>Call</putOrCall><writtenOrPur>Written</writtenOrPur><shareNo>1000</shareNo><exercisePrice>89.640625</exercisePrice><exercisePriceCurCd>USD</exercisePriceCurCd><expDt>2026-06-26</expDt><delta>XXXX</delta><unrealizedAppr>0</unrealizedAppr></optionSwaptionWarrantDeriv></derivativeInfo>`,
  );
  const OTHER = holding(
    'N/A',
    'Odd one',
    6,
    '<derivativeInfo><othDeriv derivCat="OTH" othDesc="Contract for difference"/></derivativeInfo>',
  );
  const BOND = holding(
    'OneMain Finance Corp',
    'OneMain Finance Corp',
    5,
    '<isRestrictedSec>Y</isRestrictedSec><debtSec><maturityDt>2029-03-15</maturityDt><couponKind>Fixed</couponKind><annualizedRt>6.62512345</annualizedRt><isDefault>Y</isDefault><areIntrstPmntsInArrs>N</areIntrstPmntsInArrs><isPaidKind>N</isPaidKind></debtSec>',
  );
  const UNSTATED = holding(
    'Private Loan',
    'Private Loan',
    4,
    '<debtSec><maturityDt>N/A</maturityDt><couponKind>N/A</couponKind><annualizedRt>N/A</annualizedRt></debtSec>',
  );
  const SECOND_SWAP = SWAP.replace('<pctVal>9<', '<pctVal>3<');

  const serve = (...rows: string[]) =>
    mockApi.tryGetFilingDocument.mockResolvedValue(
      report({
        seriesId: 'S000002839',
        reportDate: '2026-03-31',
        holdings: [{ name: 'Apple Inc', pct: 1, value: 100 }],
      }).replace('</invstOrSecs>', `${rows.join('')}</invstOrSecs>`),
    );
  const call = async (args: Record<string, unknown> = {}) => {
    const result = await runToolContract(getFundHoldingsTool, { fund: 'VOO', ...args });
    expect(result.isError).toBeFalsy();
    return {
      // As JSON carries it: a key holding undefined is not on the wire.
      output: getFundHoldingsTool.output.parse(
        JSON.parse(JSON.stringify(result.structuredContent)),
      ),
      notice: bag(result.structuredContent).notice,
      text: readCommonMark(blockText(result.content)),
      all: readCommonMark(allText(result)),
    };
  };
  const ALL = [SWAP, FORWARD, OPTION, OTHER, BOND, UNSTATED, SECOND_SWAP];
  const COUNT =
    'Derivatives in this report: 2 swaps, 1 forward, 1 option, 1 other (5 of 8 positions). Their value_usd is the mark, not the exposure; see derivative.notional or the currency legs.';

  it('returns the terms beside the row’s own fields, which stay as filed', async () => {
    serve(...ALL);
    const { output } = await call();

    expect(output.holdings[0]).toMatchObject({
      name: 'N/A',
      payoff_profile: 'N/A',
      value_usd: 900,
      fair_value_level: 2,
      restricted: false,
      derivative: {
        kind: 'swap',
        counterparties: ['Bank *of* America', 'Second & Co'],
        reference: 'NASDAQ_100_ Index',
        notional: 10572460016.639996,
        currency: 'USD',
        expires: '2027-11-04',
        unrealized_appreciation: 827542074.1600007,
      },
    });
    expect(output.holdings[1]?.derivative).not.toHaveProperty('notional');
    expect(output.holdings[4]?.debt).toEqual({
      maturity_date: '2029-03-15',
      coupon_kind: 'Fixed',
      annualized_rate: 6.62512345,
      in_default: true,
      in_arrears: false,
      paid_in_kind: false,
    });
    expect(output.holdings[5]?.debt).toEqual({});
    const apple = output.holdings[7];
    expect(apple?.name).toBe('Apple Inc');
    for (const field of ['debt', 'derivative', 'fair_value_level', 'restricted']) {
      expect(apple).not.toHaveProperty(field);
    }
  });

  it('renders every term, each number to its last digit, and names an unnamed row by its terms', async () => {
    serve(...ALL);
    mockApi.getCusipTickers.mockResolvedValue(tickersFrom(({ cusip }) => cusip && 'AAPL'));
    const lines = (await call()).text.split('\n');

    // The unnamed swap's heading says what it is on and with whom, so its terms line does not.
    expect(lines).toContain(
      '⟨strong⟩N/A⟨/strong⟩ (Total Return Swap) — reference NASDAQ_100_ Index, counterparty Bank *of* America; Second & Co',
    );
    expect(lines).toContain(
      'Derivative: swap | notional 10,572,460,016.639996 USD | expires 2027-11-04 | unrealized appreciation 827,542,074.1600007',
    );
    expect(lines).toContain(
      'Derivative: forward | counterparty BNP Paribas SA | sold 4,498,459.20001 KWD | bought 15,465,000 USD | expires 2029-05-03 | unrealized appreciation -793,878.74',
    );
    expect(lines).toContain(
      'Derivative: option | counterparty Chicago Board of Trade | Written | Call | strike 89.640625 USD | underlying shares 1,000 | expires 2026-06-26 | unrealized appreciation 0',
    );
    expect(lines).toContain('Derivative: other (Contract for difference)');
    expect(lines).toContain(
      'Debt: matures 2029-03-15 | coupon Fixed | annualized rate 6.62512345% | in default: yes | in arrears: no | paid in kind: no',
    );
    expect(lines).toContain('Debt: no terms stated');
    expect(lines).toContain('DE | N/A | fair value level 2 | restricted: no');
    expect(lines).toContain('DE | N/A | restricted: yes');
  });

  it.each([
    ['a whole report on one page', {}],
    ['a cut page holding no derivative', { limit: 1, offset: 4 }],
    ['the last page', { limit: 1, offset: 7 }],
    ['an offset past the end', { offset: 50 }],
  ])(
    'counts the report’s derivatives by kind on %s, with a dataframe and without',
    async (_label, args) => {
      serve(...ALL);
      const bare = await call(args);
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      const staged = await call(args);

      for (const { notice, all } of [bare, staged]) {
        expect(notice).toContain(COUNT);
        expect(all).toContain(COUNT);
      }
      expect(staged.notice).toContain('secedgar_dataframe_describe');
      expect('offset' in args && args.offset === 50 ? bare.notice : 'at or past').toContain(
        'at or past',
      );
    },
  );

  it('says nothing of derivatives for a report that holds none', async () => {
    serve(BOND);
    expect((await call()).notice).toBeUndefined();
    expect((await call({ limit: 1 })).notice).toBe('Continue with offset=1.');
  });

  it('stages every term in flat columns, null where a row states none', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    serve(...ALL);
    await call({ limit: 1 });

    const rows = bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [];
    expect(rows).toHaveLength(8);
    expect(rows[0]).toMatchObject({
      derivative_kind: 'swap',
      derivative_kind_description: null,
      derivative_counterparties: 'Bank *of* America; Second & Co',
      derivative_reference: 'NASDAQ_100_ Index',
      derivative_notional: 10572460016.639996,
      derivative_currency: 'USD',
      derivative_expires: '2027-11-04',
      derivative_unrealized_appreciation: 827542074.1600007,
      derivative_strike: null,
      debt_maturity_date: null,
      fair_value_level: 2,
      restricted: false,
    });
    expect(rows[1]).toMatchObject({
      derivative_currency_sold: 'KWD',
      derivative_amount_sold: 4498459.20001,
      derivative_currency_bought: 'USD',
      derivative_amount_bought: 15465000,
      derivative_notional: null,
    });
    expect(rows[2]).toMatchObject({
      derivative_put_call: 'Call',
      derivative_written_or_purchased: 'Written',
      derivative_strike: 89.640625,
      derivative_strike_currency: 'USD',
      derivative_underlying_shares: 1000,
      derivative_underlying_principal: null,
      derivative_unrealized_appreciation: 0,
    });
    expect(rows[3]).toMatchObject({ derivative_kind_description: 'Contract for difference' });
    expect(rows[4]).toMatchObject({
      debt_maturity_date: '2029-03-15',
      debt_coupon_kind: 'Fixed',
      debt_annualized_rate: 6.62512345,
      debt_in_default: true,
      debt_in_arrears: false,
      debt_paid_in_kind: false,
      derivative_kind: null,
      restricted: true,
    });
    // Every row carries every column, so a term only a late row states still has a typed column.
    const columns = Object.keys(rows[0] ?? {});
    for (const staged of rows) expect(Object.keys(staged)).toEqual(columns);
    expect(columns.filter((name) => /^(?:debt|derivative)_/.test(name))).toHaveLength(25);
    expect(untypedWhenAllNull(bridge.registerDataframe.mock.calls[0]?.[1])).toEqual([]);
  });
});
