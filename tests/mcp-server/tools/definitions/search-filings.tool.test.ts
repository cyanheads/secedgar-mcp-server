/**
 * @fileoverview Tests for search-filings tool — full-text EDGAR filing search.
 * @module tests/mcp-server/tools/definitions/search-filings.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMaterialEventsTool } from '@/mcp-server/tools/definitions/get-material-events.tool.js';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import {
  createSearchFilingsTool,
  searchFilingsTool,
} from '@/mcp-server/tools/definitions/search-filings.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import type { EftsResponse } from '@/services/edgar/types.js';

// Preserve the real pure helpers the tool imports (quartersInRange); only the
// service singleton getter is mocked. The archive-page walk lives in its own
// module and runs for real against the mocked `fetchArchivePage`.
vi.mock('@/services/edgar/edgar-api-service.js', async (importActual) => {
  const actual = await importActual<typeof import('@/services/edgar/edgar-api-service.js')>();
  return {
    ...actual,
    getEdgarApiService: vi.fn(),
    initEdgarApiService: vi.fn(),
  };
});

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
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import {
  allText,
  at,
  bag,
  blockAt,
  blockText,
  caught,
  records,
  recoveryHint,
  wireError,
} from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

// EFTS also sends form_filter aggregation buckets, which EftsResponse omits and the tool ignores.
const mockEftsResponse: EftsResponse & { aggregations: unknown } = {
  hits: {
    total: { value: 2, relation: 'eq' },
    hits: [
      {
        _id: '0000320193-23-000106:aapl-20230930.htm',
        _source: {
          adsh: '0000320193-23-000106',
          form: '10-K',
          file_date: '2023-11-03',
          period_ending: '2023-09-30',
          display_names: ['Apple Inc.'],
          ciks: ['0000320193'],
          file_description: 'Annual report',
          sics: ['3571'],
          biz_locations: ['CA'],
        },
      },
      {
        _id: '0000320193-23-000077:aapl-20230701.htm',
        _source: {
          adsh: '0000320193-23-000077',
          form: '10-Q',
          file_date: '2023-08-04',
          period_ending: '2023-07-01',
          display_names: ['Apple Inc.'],
          ciks: ['0000320193'],
          sics: ['3571'],
          biz_locations: ['CA'],
        },
      },
    ],
  },
  query: { from: 0, size: 20, query: 'test' },
  aggregations: {
    form_filter: {
      buckets: [
        { key: '10-K', doc_count: 20 },
        { key: '10-Q', doc_count: 22 },
      ],
    },
  },
};

const mockApi = {
  searchFilings: vi.fn(),
  resolveCik: vi.fn(),
  listedCompany: vi.fn(),
  resolveEntityByName: vi.fn(),
  resolveNameFallback: vi.fn(),
  getSubmissions: vi.fn(),
  fetchArchivePage: vi.fn(),
  fetchFullIndexQuarter: vi.fn(),
  tryGetFilingDocument: vi.fn(),
};

/**
 * Build a submissions feed whose `recent` window holds one filing per supplied
 * (accession, date) pair — the pre-2001 arms' input.
 */
function submissionsWith(
  filings: Array<{ accession: string; date: string; form?: string }>,
  name = 'APPLE COMPUTER INC',
) {
  return {
    cik: '0000320193',
    name,
    filings: {
      recent: {
        accessionNumber: filings.map((f) => f.accession),
        form: filings.map((f) => f.form ?? '10-K'),
        filingDate: filings.map((f) => f.date),
        reportDate: filings.map(() => ''),
        primaryDocument: filings.map(() => ''),
        primaryDocDescription: filings.map(() => ''),
      },
      files: [],
    },
  };
}

/** Serve each accession a body of its own, defaulting to text that matches nothing. */
function documentBodies(bodies: Record<string, string>) {
  return vi.fn(async (_cik: string, accession: string) =>
    bodies[accession] === undefined
      ? '<html><body>nothing of interest here</body></html>'
      : `<html><body>${bodies[accession]}</body></html>`,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as any);
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  mockApi.searchFilings.mockResolvedValue(mockEftsResponse);
});

describe('searchFilingsTool', () => {
  it('returns search results with correct structure', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'material weakness' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.total).toBe(2);
    expect(result.total_is_exact).toBe(true);
    expect(result.total_documents).toBe(2);
    expect(result.results).toHaveLength(2);
    expect(at(result.results, 0).accession_number).toBe('0000320193-23-000106');
    expect(at(result.results, 0).form).toBe('10-K');
    expect(at(result.results, 0).company_name).toBe('Apple Inc.');
  });

  it('passes through caller offset/limit when sort=relevance', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'revenue growth',
      forms: ['10-K', '10-Q'],
      filed_after: '2023-01-01',
      filed_before: '2023-12-31',
      limit: 10,
      offset: 20,
      sort: 'relevance',
    });
    await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      {
        query: 'revenue growth',
        forms: ['10-K', '10-Q'],
        startDate: '2023-01-01',
        endDate: '2023-12-31',
        from: 20,
        size: 10,
      },
      expect.any(CallScope),
    );
    // The scope carries the caller's own signal, so a cancel reaches SEC (#179).
    expect(mockApi.searchFilings.mock.calls[0]?.[1].signal).toBe(ctx.signal);
  });

  it('passes the offset to EDGAR under date sort', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'revenue growth',
      forms: ['10-K'],
      limit: 10,
      offset: 20,
    });
    await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      {
        query: 'revenue growth',
        forms: ['10-K'],
        startDate: undefined,
        endDate: undefined,
        sort: 'desc',
        from: 20,
        size: 10,
      },
      expect.any(CallScope),
    );
  });

  it('applies client-side limit slicing', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'test', limit: 1 });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.results).toHaveLength(1);
  });

  it('sorts results by filing_date desc by default', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 3, relation: 'eq' },
        hits: [
          // Deliberately out of date order — mimics EFTS relevance scoring
          {
            _id: 'a',
            _source: {
              adsh: 'A',
              form: '10-K',
              file_date: '2012-03-01',
              display_names: ['NVIDIA Corp'],
              ciks: ['0001045810'],
            },
          },
          {
            _id: 'b',
            _source: {
              adsh: 'B',
              form: '10-K',
              file_date: '2025-02-26',
              display_names: ['NVIDIA Corp'],
              ciks: ['0001045810'],
            },
          },
          {
            _id: 'c',
            _source: {
              adsh: 'C',
              form: '10-K',
              file_date: '2018-05-15',
              display_names: ['NVIDIA Corp'],
              ciks: ['0001045810'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'export controls', limit: 3 });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.results.map((r) => r.filing_date)).toEqual([
      '2025-02-26',
      '2018-05-15',
      '2012-03-01',
    ]);
  });

  it('sorts results by filing_date asc when sort=filing_date_asc', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          {
            _id: 'a',
            _source: {
              adsh: 'A',
              file_date: '2025-01-01',
              display_names: ['X'],
              ciks: ['1'],
            },
          },
          {
            _id: 'b',
            _source: {
              adsh: 'B',
              file_date: '2010-01-01',
              display_names: ['X'],
              ciks: ['1'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'foo', sort: 'filing_date_asc' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.results.map((r) => r.filing_date)).toEqual(['2010-01-01', '2025-01-01']);
  });

  it('preserves EFTS order when sort=relevance', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          {
            _id: 'a',
            _source: {
              adsh: 'A',
              file_date: '2010-01-01',
              display_names: ['X'],
              ciks: ['1'],
            },
          },
          {
            _id: 'b',
            _source: {
              adsh: 'B',
              file_date: '2025-01-01',
              display_names: ['X'],
              ciks: ['1'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'foo', sort: 'relevance' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.results.map((r) => r.filing_date)).toEqual(['2010-01-01', '2025-01-01']);
  });

  it('counts form_distribution from the rows, ignoring the aggregation buckets (#124)', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'test' });
    const result = await searchFilingsTool.handler(input, ctx);

    // The fixture's buckets claim 20 + 22 documents; the window holds one filing of each.
    expect(result.form_distribution).toEqual({ '10-K': 1, '10-Q': 1 });
  });

  it('omits form_distribution when no row carries a form', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _id: '0000320193-23-000106:doc.htm',
            _source: {
              adsh: '0000320193-23-000106',
              file_date: '2023-11-03',
              display_names: ['Test Corp'],
              ciks: ['0000320193'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'test' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.form_distribution).toBeUndefined();
  });

  it('rebuilds form_distribution from hits under entity targeting (server-side ciks scope)', async () => {
    (mockApi as any).resolveCik = vi
      .fn()
      .mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.' });
    // EFTS scopes by the `ciks` param server-side, so the response carries only
    // the entity's filings — no client-side post-filter is involved.
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          {
            _id: 'a',
            _source: {
              adsh: 'A',
              form: '10-K',
              file_date: '2024-01-01',
              display_names: ['Apple Inc.'],
              ciks: ['0000320193'],
            },
          },
          {
            _id: 'b',
            _source: {
              adsh: 'B',
              form: '10-Q',
              file_date: '2024-04-01',
              display_names: ['Apple Inc.'],
              ciks: ['0000320193'],
            },
          },
        ],
      },
      aggregations: {
        form_filter: {
          buckets: [
            { key: '10-K', doc_count: 1 },
            { key: '10-Q', doc_count: 1 },
          ],
        },
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'foo ticker:AAPL' });
    const result = await searchFilingsTool.handler(input, ctx);

    // CIK is sent to EFTS's server-side `ciks` param; the company name is NOT
    // injected into the free-text query.
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'foo', ciks: ['0000320193'] }),
      expect.any(CallScope),
    );
    expect(result.total).toBe(2);
    expect(result.form_distribution).toEqual({ '10-K': 1, '10-Q': 1 });
  });

  it('reports non-exact totals', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { ...mockEftsResponse.hits, total: { value: 10000, relation: 'gte' } },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'test' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.total_is_exact).toBe(false);
  });

  it('handles empty results', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'nonexistent' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.total).toBe(0);
    expect(result.results).toHaveLength(0);
  });

  it('populates enrichment effectiveQuery on success', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'material weakness' });
    await searchFilingsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toBe('material weakness');
    // notice may be set when total > results.length (truncation); effectiveQuery is the concern here.
  });

  it('populates enrichment notice when results are empty', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'zzznomatch' });
    await searchFilingsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('zzznomatch');
  });

  it('handles hits without adsh (falls back to _id)', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _id: '0000320193-23-000106:doc.htm',
            _source: {
              adsh: '',
              form: '10-K',
              file_date: '2023-11-03',
              display_names: ['Test Corp'],
              ciks: ['0000320193'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'test' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(at(result.results, 0).accession_number).toBe('0000320193-23-000106');
  });

  it('extracts ticker from display_names parenthetical', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          {
            _id: 'a',
            _source: {
              adsh: 'A',
              form: '10-K',
              file_date: '2024-01-01',
              display_names: ['Apple Inc.  (AAPL)  (CIK 0000320193)'],
              ciks: ['0000320193'],
            },
          },
          {
            _id: 'b',
            _source: {
              adsh: 'B',
              form: '10-K',
              file_date: '2024-01-02',
              display_names: ['BERKSHIRE HATHAWAY INC  (BRK-A, BRK-B)  (CIK 0001067983)'],
              ciks: ['0001067983'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'test', sort: 'relevance' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(at(result.results, 0).ticker).toBe('AAPL');
    expect(at(result.results, 0).company_name).toBe('Apple Inc.');
    expect(at(result.results, 1).ticker).toBe('BRK-A');
    expect(at(result.results, 1).company_name).toBe('BERKSHIRE HATHAWAY INC');
  });

  it('omits ticker when display_names has no ticker parenthetical', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _id: 'a',
            _source: {
              adsh: 'A',
              form: '10-K',
              file_date: '2024-01-01',
              display_names: ['Some Private Co.  (CIK 0001234567)'],
              ciks: ['0001234567'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'test' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(at(result.results, 0).ticker).toBeUndefined();
    expect(at(result.results, 0).company_name).toBe('Some Private Co.');
  });

  it('materializes the entity-scoped EFTS window to a dataframe — single call (#35)', async () => {
    (mockApi as any).resolveCik = vi
      .fn()
      .mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.' });
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_TEST1_TEST2',
      rowCount: 30,
      expiresAt: '2026-05-18T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

    // With server-side `ciks` scoping, every hit in the window is the entity's.
    const aaplHit = (n: number) => ({
      _id: `aapl-${n}`,
      _source: {
        adsh: `A${n}`,
        form: '10-K',
        file_date: `2024-01-${String(n).padStart(2, '0')}`,
        display_names: ['Apple Inc.  (AAPL)  (CIK 0000320193)'],
        ciks: ['0000320193'],
      },
    });
    // limit=5 → 5 inline, 30 in df. EFTS total 200 > window 30 → truncated=true.
    const windowHits = Array.from({ length: 30 }, (_, i) => aaplHit(i + 1));
    mockApi.searchFilings.mockResolvedValueOnce({
      ...mockEftsResponse,
      hits: { total: { value: 200, relation: 'eq' }, hits: windowHits },
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'ticker:AAPL revenue', limit: 5 });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).toHaveBeenCalledOnce();
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'revenue', ciks: ['0000320193'] }),
      expect.any(CallScope),
    );
    expect(registerDataframe).toHaveBeenCalledOnce();
    const call = registerDataframe.mock.calls[0]![1];
    expect(call.rows).toHaveLength(30);
    expect(call.rows.every((r: any) => r.cik === '0000320193')).toBe(true);
    expect(call.queryParams.entity_cik).toBe('0000320193');
    expect(call.truncated).toBe(true);
    expect(result.dataset?.name).toBe('df_TEST1_TEST2');
    // The 25 rows past the inline window are only reachable through the
    // dataframe, so the truncation guidance names both dataframe tools (#104).
    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('df_TEST1_TEST2');
    expect(notice).toContain('secedgar_dataframe_describe');
    expect(notice).toContain('secedgar_dataframe_query');
    expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
  });

  it('skips dataset registration when the entity-scoped hits fit inline', async () => {
    (mockApi as any).resolveCik = vi
      .fn()
      .mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.' });
    const registerDataframe = vi.fn();
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

    const aaplHit = (n: number) => ({
      _id: `aapl-${n}`,
      _source: {
        adsh: `A${n}`,
        form: '10-K',
        file_date: `2024-01-0${n}`,
        display_names: ['Apple Inc.  (AAPL)  (CIK 0000320193)'],
        ciks: ['0000320193'],
      },
    });
    mockApi.searchFilings.mockResolvedValueOnce({
      ...mockEftsResponse,
      hits: { total: { value: 3, relation: 'eq' }, hits: [aaplHit(1), aaplHit(2), aaplHit(3)] },
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'ticker:AAPL', limit: 5 });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(registerDataframe).not.toHaveBeenCalled();
    expect(result.dataset).toBeUndefined();
    expect(result.total).toBe(3);
    // Bare ticker: → no free-text query; entity scope is entirely the CIK.
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: '', ciks: ['0000320193'] }),
      expect.any(CallScope),
    );
  });

  // #61 — bad entity-targeting tokens must fail typed instead of stripping the
  // token and proceeding unscoped (which can leave EFTS a blank query it rejects
  // with a 2xx error body, previously surfacing as a raw TypeError).
  it('unresolved ticker: targeting fails with typed unresolved_ticker, no EFTS call (#61)', async () => {
    (mockApi as any).resolveCik = vi.fn().mockResolvedValue([]);
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'ticker:NOTAREALTICKER', limit: 3 });

    await expect(searchFilingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'unresolved_ticker',
        recovery: { hint: expect.stringContaining('secedgar_company_search') },
      },
    });
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  // #110 — the ticker: token reaches resolveCik verbatim, dot included, and whatever
  // it resolves becomes the EFTS entity scope. That resolveCik maps the dotted form
  // onto SEC's hyphenated key is pinned against the real registry shape in
  // tests/services/edgar/edgar-api-service.resolve-cik.test.ts.
  it('scopes ticker:BRK.B to the resolved issuer CIK (#110)', async () => {
    const resolveCik = vi.fn().mockResolvedValue({
      cik: '0001067983',
      name: 'BERKSHIRE HATHAWAY INC',
      ticker: 'BRK-B',
    });
    (mockApi as any).resolveCik = resolveCik;
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'ticker:BRK.B insurance', limit: 5 });
    await searchFilingsTool.handler(input, ctx);

    // The dot survives tokenization — resolveCik sees the caller's literal symbol.
    expect(resolveCik).toHaveBeenCalledWith('BRK.B', expect.any(CallScope));
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'insurance', ciks: ['0001067983'] }),
      expect.any(CallScope),
    );
  });

  it('malformed cik: targeting fails with typed invalid_cik, no EFTS call (#61)', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'cik:ABC123 revenue' });

    await expect(searchFilingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_cik',
        recovery: { hint: expect.stringContaining('cik:320193') },
      },
    });
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('declares unresolved_ticker and invalid_cik in the errors contract (#61)', () => {
    const unresolved = searchFilingsTool.errors?.find((e) => e.reason === 'unresolved_ticker');
    const invalidCik = searchFilingsTool.errors?.find((e) => e.reason === 'invalid_cik');
    expect(unresolved?.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(invalidCik?.code).toBe(JsonRpcErrorCode.ValidationError);
  });

  it('scopes cik: targeting via the server-side ciks param without injecting the company name (#35)', async () => {
    // CIK 1326801 is Meta (formerly Facebook). The fix must NOT inject the
    // entity's current name as a phrase — that dropped Facebook-era filings on
    // the same CIK. The cik: branch resolves to the padded CIK directly.
    const metaHit = (id: string, date: string) => ({
      _id: id,
      _source: {
        adsh: id.split(':')[0],
        form: '10-K',
        file_date: date,
        display_names: ['Meta Platforms, Inc.  (META)  (CIK 0001326801)'],
        ciks: ['0001326801'],
      },
    });
    // Three matching documents of two filings: the count is the entity's filings (#124).
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 3, relation: 'eq' },
        hits: [
          metaHit('0001326801-13-000003:fb-12312012x10k.htm', '2013-02-01'),
          metaHit('0001326801-13-000003:fb-12312012xex211.htm', '2013-02-01'),
          metaHit('0001326801-24-000012:meta-20231231.htm', '2024-02-02'),
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:1326801 "risk factors"',
      forms: ['10-K'],
      sort: 'filing_date_asc',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({
        query: '"risk factors"',
        ciks: ['0001326801'],
        forms: ['10-K'],
      }),
      expect.any(CallScope),
    );
    // The free-text query carries no injected entity name.
    const sentQuery = mockApi.searchFilings.mock.calls[0]![0].query;
    expect(sentQuery).not.toMatch(/Meta|Facebook/);
    expect(result.total).toBe(2);
    expect(result.total_is_exact).toBe(true);
    expect(result.total_documents).toBe(3);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toContain('0001326801');
    expect(enrichment.effectiveQuery).not.toMatch(/Meta|Facebook/);
  });

  it('uses default limit, offset, and sort', () => {
    const input = searchFilingsTool.input.parse({ query: 'test' });
    expect(input.limit).toBe(20);
    expect(input.offset).toBe(0);
    expect(input.sort).toBe('filing_date_desc');
  });

  // --- Whitespace-only query validation (#57) ---

  it('rejects a whitespace-only query at parse time', () => {
    expect(() => searchFilingsTool.input.parse({ query: '   ' })).toThrow();
  });

  // --- Browse mode: empty query with forms/entity (#79) ---

  it('allows an explicitly-empty or omitted query at parse time (browse sentinel #79)', () => {
    // Empty string is now the browse sentinel — parse accepts it (the handler guard,
    // not the schema, enforces that forms or entity targeting accompanies it).
    expect(() => searchFilingsTool.input.parse({ query: '', forms: ['S-1'] })).not.toThrow();
    expect(() => searchFilingsTool.input.parse({ forms: ['S-1'] })).not.toThrow();
  });

  it('declares missing_criteria in the errors contract (#79)', () => {
    const entry = searchFilingsTool.errors?.find((e) => e.reason === 'missing_criteria');
    expect(entry).toBeDefined();
    expect(entry!.code).toBe(JsonRpcErrorCode.ValidationError);
  });

  it('browses forms-only with no query — sends forms, omits the q term (#79)', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 80, relation: 'eq' },
        hits: [
          {
            _id: 's1a',
            _source: {
              adsh: 'S1A',
              form: 'S-1',
              file_date: '2026-07-03',
              display_names: ['Some Issuer Inc.  (CIK 0001234567)'],
              ciks: ['0001234567'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      forms: ['S-1'],
      filed_after: '2026-06-25',
      filed_before: '2026-07-04',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    // Empty query string reaches the service, which omits `q` from the EFTS request.
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: '', forms: ['S-1'] }),
      expect.any(CallScope),
    );
    // A browse matches one document per filing, so EDGAR's count of 80 is the filing
    // count even though the window holds one of them (#124).
    expect(result.total).toBe(80);
    expect(result.total_is_exact).toBe(true);
    expect(result.total_documents).toBe(80);
    expect(at(result.results, 0).form).toBe('S-1');
  });

  it('rejects a date-range-only browse with no query or forms — missing_criteria (#79)', async () => {
    // Matches live EFTS: a bare date range with no forms/query/entity is "Blank search
    // not valid". The guard fires before any EFTS call.
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      filed_after: '2026-06-25',
      filed_before: '2026-07-04',
    });

    await expect(searchFilingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'missing_criteria' },
    });
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('allows entity-scope-only browse via cik: with no forms/query — regression guard (#79)', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    // cik: carries raw content, so the both-absent guard does not fire even with no forms.
    const input = searchFilingsTool.input.parse({ query: 'cik:320193' });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: '', ciks: ['0000320193'] }),
      expect.any(CallScope),
    );
    expect(result.total).toBe(2);
  });

  it('zero-hit forms-only browse notice names the forms, not an empty query (#79)', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      forms: ['S-1'],
      filed_after: '2026-06-25',
      filed_before: '2026-07-04',
    });
    await searchFilingsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('forms [S-1]');
    // No empty-quoted-query artifact from the browse path.
    expect(enrichment.notice).not.toContain('""');
  });

  // --- Zero-total notice echoes all criteria including date range (#58) ---

  it('populates enrichment notice with date range when total is zero', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'xyzabc123',
      forms: ['S-1'],
      filed_after: '2022-01-01',
      filed_before: '2022-06-30',
    });
    await searchFilingsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('xyzabc123');
    expect(enrichment.notice).toContain('S-1');
    expect(enrichment.notice).toContain('2022-01-01');
    expect(enrichment.notice).toContain('2022-06-30');
  });

  // --- Offset-exceeds-window notice (split forms) vs genuine no-match (#56) ---

  it('fires window-exceeded notice (not no-match) when total > 0 but offset >= fetched window', async () => {
    // EFTS returns total=10000 but only 2 hits in the window (simulates a narrow split window)
    mockApi.searchFilings
      .mockResolvedValueOnce({
        ...mockEftsResponse,
        hits: {
          total: { value: 10000, relation: 'eq' },
          hits: [
            {
              _id: 'a',
              _source: {
                adsh: 'A',
                form: '10-K',
                file_date: '2024-01-01',
                display_names: ['Test Corp'],
                ciks: ['0001234567'],
              },
            },
            {
              _id: 'b',
              _source: {
                adsh: 'B',
                form: '10-K',
                file_date: '2024-01-02',
                display_names: ['Test Corp'],
                ciks: ['0001234567'],
              },
            },
          ],
        },
      })
      .mockResolvedValueOnce({ hits: { total: { value: 0, relation: 'eq' }, hits: [] } });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    // offset=5 exceeds the 2-hit window → sliced to empty, but total > 0
    const input = searchFilingsTool.input.parse({
      query: 'annual report',
      forms: ['10-K', '8-K/A'],
      limit: 3,
      offset: 5,
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.total).toBe(2);
    expect(result.total_documents).toBe(10000);
    expect(result.results).toHaveLength(0);

    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('search one forms group per call');
    expect(enrichment.notice).toContain('5');
    // Must NOT use the no-match phrasing
    expect(enrichment.notice).not.toContain('No filings matched');
  });

  it('fires no-match notice (not window notice) when total is zero', async () => {
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'zzznomatch2' });
    await searchFilingsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toContain('No filings matched');
    expect(enrichment.notice).toContain('zzznomatch2');
  });

  it('formats output correctly', () => {
    const output = {
      total: 42,
      total_is_exact: true,
      results: [
        {
          accession_number: '0000320193-23-000106',
          form: '10-K',
          filing_date: '2023-11-03',
          company_name: 'Apple Inc.',
          cik: '0000320193',
        },
      ],
      form_distribution: { '10-K': 20, '10-Q': 22 },
    };
    const blocks = searchFilingsTool.format!(output);
    expect(blocks).toHaveLength(1);
    expect(blockAt(blocks).type).toBe('text');
    expect(blockText(blocks)).toContain('42 filings');
    expect(blockText(blocks)).toContain('10-K');
    expect(blockText(blocks)).toContain('Form distribution');
  });

  it('formats a full-text lower bound with its document count, flagging the 10,000 cap', () => {
    const output = {
      total: 94,
      total_is_exact: false,
      total_documents: 10000,
      results: [],
    };
    const text = blockText(searchFilingsTool.format!(output));
    expect(text).toContain('Found 94 filings (lower bound');
    expect(text).toContain('10000+ matching documents');
  });

  it('renders the source marker per row (format-parity)', () => {
    const output = {
      total: 2,
      total_is_exact: true,
      results: [
        {
          accession_number: '0000320193-97-000010',
          form: '10-K',
          filing_date: '1997-12-05',
          company_name: 'APPLE COMPUTER INC',
          cik: '0000320193',
          source: 'submissions' as const,
        },
        {
          accession_number: '0000320193-23-000106',
          form: '10-K',
          filing_date: '2023-11-03',
          company_name: 'Apple Inc.',
          cik: '0000320193',
          source: 'efts' as const,
        },
      ],
    };
    const text = blockText(searchFilingsTool.format!(output));
    expect(text).toContain('source: submissions');
    expect(text).toContain('source: efts');
  });

  // --- Pre-2001 date routing to the archives (#77) ---

  it('declares pre2001_full_text_unscoped and drops the reasons #87 replaced with service', () => {
    const reasons = searchFilingsTool.errors?.map((e) => e.reason) ?? [];
    const byReason = new Map(searchFilingsTool.errors?.map((e) => [e.reason, e]));
    expect(byReason.get('pre2001_full_text_unscoped')?.code).toBe(JsonRpcErrorCode.ValidationError);
    // Both arms now serve these shapes, so a declared-but-unreachable reason would lie.
    expect(reasons).not.toContain('straddling_date_range');
    expect(reasons).not.toContain('pre2001_full_text_scoped');
  });

  it('routes a pre-2001 entity-scoped range to the submissions archive (source: submissions) (#77)', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      cik: '0000320193',
      name: 'APPLE COMPUTER INC',
      filings: {
        recent: {
          accessionNumber: ['0000320193-99-000001', '0000320193-97-000010'],
          form: ['10-K', '10-K'],
          filingDate: ['1999-12-01', '1997-12-05'],
          reportDate: ['1999-09-25', '1997-09-26'],
          primaryDocument: ['', ''],
          primaryDocDescription: ['', ''],
        },
        files: [],
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '1996-01-01',
      filed_before: '1999-12-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).toHaveBeenCalledWith('0000320193', expect.any(CallScope));
    expect(result.total).toBe(2);
    expect(result.results.every((r) => r.source === 'submissions')).toBe(true);
    // Newest-first by default; both recent 10-Ks fall inside the window.
    expect(at(result.results, 0).filing_date).toBe('1999-12-01');
    expect(result.results.map((r) => r.accession_number)).toContain('0000320193-97-000010');
  });

  it('scans submissions archive pages for older pre-2001 filings (#77, reuses #78 paging)', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      cik: '0000320193',
      name: 'APPLE COMPUTER INC',
      filings: {
        recent: {
          accessionNumber: [],
          form: [],
          filingDate: [],
          reportDate: [],
          primaryDocument: [],
          primaryDocDescription: [],
        },
        files: [
          {
            name: 'CIK0000320193-submissions-001.json',
            filingCount: 1,
            filingFrom: '1994-01-26',
            filingTo: '1996-12-31',
          },
        ],
      },
    });
    mockApi.fetchArchivePage.mockResolvedValue({
      accessionNumber: ['0000320193-94-000005'],
      form: ['10-K'],
      filingDate: ['1994-12-13'],
      reportDate: ['1994-09-30'],
      primaryDocument: [''],
      primaryDocDescription: [''],
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '1993-01-01',
      filed_before: '1996-12-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.fetchArchivePage).toHaveBeenCalledWith(
      'CIK0000320193-submissions-001.json',
      expect.any(CallScope),
    );
    expect(result.total).toBe(1);
    expect(at(result.results, 0).accession_number).toBe('0000320193-94-000005');
    expect(at(result.results, 0).source).toBe('submissions');
  });

  it('routes a pre-2001 unscoped forms/date browse to the full-index (source: full-index) (#77)', async () => {
    mockApi.fetchFullIndexQuarter.mockResolvedValue([
      {
        cik: '0000320193',
        companyName: 'APPLE COMPUTER INC',
        form: '10-K',
        filingDate: '1998-03-05',
        accessionNumber: '0000320193-98-000007',
      },
      {
        cik: '0000320193',
        companyName: 'APPLE COMPUTER INC',
        form: '10-K/A',
        filingDate: '1998-03-20',
        accessionNumber: '0000320193-98-000008',
      },
      {
        cik: '0001000045',
        companyName: 'NICHOLAS FINANCIAL INC',
        form: '10-Q',
        filingDate: '1998-02-13',
        accessionNumber: '0000914317-98-000107',
      },
    ]);
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: '',
      forms: ['10-K'],
      filed_after: '1998-01-01',
      filed_before: '1998-03-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    expect(mockApi.fetchFullIndexQuarter).toHaveBeenCalledWith(1998, 1, expect.any(CallScope));
    // 10-K + 10-K/A match forms:['10-K'] (amendment-aware); 10-Q excluded.
    expect(result.total).toBe(2);
    expect(result.results.every((r) => r.source === 'full-index')).toBe(true);
    expect(result.results.map((r) => r.form).sort()).toEqual(['10-K', '10-K/A']);
  });

  it('caps the full-index quarter scan and discloses truncation with a source-tagged dataframe (#77)', async () => {
    mockApi.fetchFullIndexQuarter.mockImplementation(async (year: number, quarter: number) =>
      Array.from({ length: 5 }, (_, i) => ({
        cik: '0000320193',
        companyName: 'APPLE COMPUTER INC',
        form: '10-K',
        filingDate: `${year}-0${quarter}-1${i}`,
        accessionNumber: `${year}Q${quarter}-000${i}`,
      })),
    );
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_FULL1_IDX22',
      rowCount: 40,
      expiresAt: '2026-05-18T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: '',
      forms: ['10-K'],
      filed_after: '1993-01-01',
      filed_before: '2000-12-31',
      limit: 10,
    });
    const result = await searchFilingsTool.handler(input, ctx);

    // 1993 QTR1..2000 QTR4 = 32 quarters, capped at 8.
    expect(mockApi.fetchFullIndexQuarter).toHaveBeenCalledTimes(8);
    expect(result.total_is_exact).toBe(false);
    expect(result.dataset?.truncated).toBe(true);
    const rows = registerDataframe.mock.calls[0]![1].rows;
    expect(rows.every((r: any) => r.source === 'full-index')).toBe(true);
  });

  it('rejects pre-2001 free-text without entity scope (pre2001_full_text_unscoped) (#77)', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'revenue',
      filed_after: '1998-01-01',
      filed_before: '1998-12-31',
    });
    await expect(searchFilingsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'pre2001_full_text_unscoped' },
    });
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('treats filed_before 2000-12-31 as pre-2001 → archive full-index, not EFTS (#77)', async () => {
    mockApi.fetchFullIndexQuarter.mockResolvedValue([]);
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: '',
      forms: ['10-K'],
      filed_after: '2000-10-01',
      filed_before: '2000-12-31',
    });
    await searchFilingsTool.handler(input, ctx);

    expect(mockApi.fetchFullIndexQuarter).toHaveBeenCalled();
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('treats filed_after 2001-01-01 as EFTS, not archive — post-2001 unchanged, source: efts (#77)', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'revenue',
      filed_after: '2001-01-01',
      filed_before: '2001-12-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).toHaveBeenCalled();
    expect(mockApi.fetchFullIndexQuarter).not.toHaveBeenCalled();
    expect(result.results.every((r) => r.source === 'efts')).toBe(true);
  });

  it('tags post-2001 EFTS canvas rows with source: efts (#77)', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_EFTS1_SRC22',
      rowCount: 30,
      expiresAt: '2026-05-18T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
    const hit = (n: number) => ({
      _id: `h${n}`,
      _source: {
        adsh: `A${n}`,
        form: '10-K',
        file_date: `2020-01-${String(n).padStart(2, '0')}`,
        display_names: ['X'],
        ciks: ['1'],
      },
    });
    mockApi.searchFilings.mockResolvedValueOnce({
      ...mockEftsResponse,
      hits: {
        total: { value: 60, relation: 'eq' },
        hits: Array.from({ length: 30 }, (_, i) => hit(i + 1)),
      },
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({ query: 'revenue', limit: 5 });
    const result = await searchFilingsTool.handler(input, ctx);

    const rows = registerDataframe.mock.calls[0]![1].rows;
    expect(rows.every((r: any) => r.source === 'efts')).toBe(true);
    expect(result.results.every((r) => r.source === 'efts')).toBe(true);
  });

  it('emits a coverage-boundary notice on a zero-hit pre-2001 browse (#77)', async () => {
    mockApi.fetchFullIndexQuarter.mockResolvedValue([]);
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: '',
      forms: ['SC 13D'],
      filed_after: '1998-01-01',
      filed_before: '1998-03-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.total).toBe(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toContain('full-index');
  });

  // --- Bare-CIK 404 recovery on the pre-2001 submissions arm (#93) ---

  it('declares entity_not_found in the errors contract (#93)', () => {
    const entry = searchFilingsTool.errors?.find((e) => e.reason === 'entity_not_found');
    expect(entry?.code).toBe(JsonRpcErrorCode.NotFound);
    expect(entry?.recovery).toContain('secedgar_company_search');
  });

  it('converts a bare-CIK 404 on the pre-2001 arm to entity_not_found, URL stripped (#93)', async () => {
    // cik: tokens are only shape-validated, so a filing-agent CIK reaches the
    // submissions feed and 404s. Convert it to the declared contract error.
    mockApi.resolveCik.mockResolvedValue({ cik: '0001193125' });
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK0001193125.json',
        { url: 'https://data.sec.gov/submissions/CIK0001193125.json', status: 404 },
      ),
    );
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:0001193125',
      filed_after: '1997-01-01',
      filed_before: '1999-12-31',
    });

    const err = await caught(searchFilingsTool.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data.reason).toBe('entity_not_found');
    expect(err.message).toMatch(/accession-number prefix/i);
    expect(recoveryHint(err)).toContain('secedgar_company_search');
    expect(err.message).not.toContain('data.sec.gov');
    expect(err.message).not.toContain('https://');
    expect(JSON.stringify(err.data)).not.toContain('data.sec.gov');
  });

  it('propagates a pre-2001 404 unchanged for a ticker-cache registrant (#93)', async () => {
    // A CIK the ticker cache knows is a real registrant — a 404 there is an
    // EDGAR-side anomaly, not a bad query.
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000320193',
      name: 'Apple Inc.',
      ticker: 'AAPL',
    });
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK0000320193.json',
        { url: 'https://data.sec.gov/submissions/CIK0000320193.json', status: 404 },
      ),
    );
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193',
      filed_after: '1997-01-01',
      filed_before: '1999-12-31',
    });

    const err = await caught(searchFilingsTool.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data?.reason).toBeUndefined();
    expect(err.message).toContain('data.sec.gov');
  });

  // --- Arm 1: bounded pre-2001 local text scan (#87) ---

  it('matches pre-2001 entity-scoped free text by reading documents, and reports the scan (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: '0000320193-98-000001', date: '1998-12-01' },
        { accession: '0000320193-97-000010', date: '1997-12-05' },
        { accession: '0000320193-96-000023', date: '1996-12-19' },
      ]),
    );
    mockApi.tryGetFilingDocument = documentBodies({
      '0000320193-97-000010': 'Power Macintosh unit sales rose',
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193 Macintosh',
      forms: ['10-K'],
      filed_after: '1996-01-01',
      filed_before: '1999-12-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    // The whole accession .txt is the fetched unit — pre-1997 filings expose no
    // per-document name, so there is nothing else to ask for.
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(3);
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledWith(
      '0000320193',
      '0000320193-97-000010',
      '0000320193-97-000010.txt',
      expect.any(CallScope),
    );
    expect(result.results.map((r) => r.accession_number)).toEqual(['0000320193-97-000010']);
    expect(at(result.results, 0).source).toBe('submissions');
    expect(result.total).toBe(1);
    expect(result.total_is_exact).toBe(true);
    expect(result.scan).toEqual({ candidates: 3, scanned: 3, matched: 1, capped: false });
  });

  it('caps the document scan at 50 and reports total as a lower bound (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(
        Array.from({ length: 60 }, (_, i) => ({
          accession: `0000320193-99-${String(i).padStart(6, '0')}`,
          date: `1999-${String((i % 12) + 1).padStart(2, '0')}-01`,
        })),
      ),
    );
    mockApi.tryGetFilingDocument = vi.fn(
      async () => '<html><body>Macintosh everywhere</body></html>',
    );

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193 Macintosh',
      filed_after: '1996-01-01',
      filed_before: '1999-12-31',
      limit: 5,
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(50);
    expect(result.scan).toEqual({ candidates: 60, scanned: 50, matched: 50, capped: true });
    expect(result.total).toBe(50);
    expect(result.total_is_exact).toBe(false);
  });

  it('scans the end of the candidate list the sort asks for (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'NEW', date: '1999-01-01' },
        { accession: 'OLD', date: '1994-01-01' },
      ]),
    );
    mockApi.tryGetFilingDocument = vi.fn(async () => '<html><body>Macintosh</body></html>');

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    // A cap of 1 is what `limit` cannot express, so drive it through the sort:
    // ascending must reach for the oldest candidate first.
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193 Macintosh',
      filed_after: '1993-01-01',
      filed_before: '1999-12-31',
      sort: 'filing_date_asc',
    });
    await searchFilingsTool.handler(input, ctx);

    expect(mockApi.tryGetFilingDocument.mock.calls.map((c) => c[1])).toEqual(['OLD', 'NEW']);
  });

  it('honors phrase, exclusion, OR, and wildcard syntax in the local scan (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'PHRASE', date: '1998-01-01' },
        { accession: 'SPLIT', date: '1998-02-01' },
        { accession: 'EXCLUDED', date: '1998-03-01' },
        { accession: 'ALT', date: '1998-04-01' },
        { accession: 'WILD', date: '1998-05-01' },
      ]),
    );
    const bodies = {
      PHRASE: 'a material weakness in internal control',
      SPLIT: 'material improvement and structural weakness',
      EXCLUDED: 'a material weakness, preliminary and unaudited',
      ALT: 'restatement of prior periods',
      WILD: 'accounting policies were revised',
    };

    const run = async (query: string) => {
      mockApi.tryGetFilingDocument = documentBodies(bodies);
      const ctx = createMockContext({ errors: searchFilingsTool.errors });
      const result = await searchFilingsTool.handler(
        searchFilingsTool.input.parse({
          query: `cik:320193 ${query}`,
          filed_after: '1998-01-01',
          filed_before: '1998-12-31',
        }),
        ctx,
      );
      return result.results.map((r) => r.accession_number).sort();
    };

    // Quoted phrase matches adjacency, not the two words anywhere.
    expect(await run('"material weakness"')).toEqual(['EXCLUDED', 'PHRASE']);
    // Exclusion drops a document that otherwise matches.
    expect(await run('"material weakness" -preliminary')).toEqual(['PHRASE']);
    // OR is an alternative between AND-groups.
    expect(await run('restatement OR accounting')).toEqual(['ALT', 'WILD']);
    // Wildcard suffix is prefix matching; the bare term is word-bounded.
    expect(await run('account*')).toEqual(['WILD']);
    expect(await run('account')).toEqual([]);
  });

  it('discloses the whole-submission caveat in the zero-hit notice (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: 'A', date: '1998-01-01' }]),
    );
    mockApi.tryGetFilingDocument = documentBodies({});

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193 Macintosh',
      filed_after: '1998-01-01',
      filed_before: '1998-12-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.total).toBe(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toContain('Read 1 of 1 candidate filings');
    expect(enrichment.notice).toContain('attached exhibit');
  });

  it('skips a candidate whose accession .txt is absent rather than failing the scan (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'GONE', date: '1998-01-01' },
        { accession: 'HERE', date: '1998-02-01' },
      ]),
    );
    mockApi.tryGetFilingDocument = vi.fn(async (_cik: string, accession: string) =>
      accession === 'GONE' ? null : '<html><body>Macintosh</body></html>',
    );

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193 Macintosh',
      filed_after: '1998-01-01',
      filed_before: '1998-12-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.results.map((r) => r.accession_number)).toEqual(['HERE']);
    expect(result.scan).toEqual({ candidates: 2, scanned: 2, matched: 1, capped: false });
  });

  it('completes the scan when one candidate nests 30,000 levels deep (#118)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'DEEP', date: '1998-01-01' },
        { accession: 'HERE', date: '1998-02-01' },
      ]),
    );
    mockApi.tryGetFilingDocument = vi.fn(async (_cik: string, accession: string) =>
      accession === 'DEEP'
        ? `<html><body>Macintosh ${'<span>'.repeat(30_000)}x${'</span>'.repeat(30_000)}</body></html>`
        : '<html><body>no match here</body></html>',
    );

    const result = await runToolContract(searchFilingsTool, {
      query: 'cik:320193 Macintosh',
      filed_after: '1998-01-01',
      filed_before: '1998-12-31',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      results: Array<{ accession_number: string }>;
      scan: unknown;
    };
    expect(structured.results.map((r) => r.accession_number)).toEqual(['DEEP']);
    expect(structured.scan).toEqual({ candidates: 2, scanned: 2, matched: 1, capped: false });
    expect(blockText(result.content)).toContain('DEEP');
  });

  it('matches a phrase found only in a plain exhibit of a submission holding an HTML document (#159)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'EXHIBIT', date: '2000-11-14', form: '10-Q' },
        { accession: 'BODY', date: '2000-08-14', form: '10-Q' },
      ]),
    );
    // An HTML-era submission: an HTML 10-Q, then a plain-text exhibit.
    const htmlEraSubmission = (exhibit: string) =>
      '<SEC-DOCUMENT>\n<DOCUMENT>\n<TYPE>10-Q\n<FILENAME>d81726e10-q.htm\n<TEXT>\n<HTML><BODY><P>Item 1. Financial Statements</P></BODY></HTML>\n</TEXT>\n</DOCUMENT>\n' +
      `<DOCUMENT>\n<TYPE>EX-10.1\n<FILENAME>d81726ex10-1.txt\n<TEXT>\n${exhibit}\n</TEXT>\n</DOCUMENT>\n</SEC-DOCUMENT>\n`;
    mockApi.tryGetFilingDocument = vi.fn(async (_cik: string, accession: string) =>
      htmlEraSubmission(
        accession === 'EXHIBIT'
          ? '                    FOURTEENTH AMENDMENT TO THE\n         THIRD AMENDED AND RESTATED AGREEMENT'
          : 'SECOND AMENDMENT TO THE CREDIT AGREEMENT',
      ),
    );

    const result = await runToolContract(searchFilingsTool, {
      query: 'cik:320193 "fourteenth amendment"',
      filed_after: '2000-01-01',
      filed_before: '2000-12-31',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      results: Array<{ accession_number: string }>;
      scan: unknown;
    };
    expect(structured.results.map((r) => r.accession_number)).toEqual(['EXHIBIT']);
    expect(structured.scan).toEqual({ candidates: 2, scanned: 2, matched: 1, capped: false });
    expect(blockText(result.content)).toContain('EXHIBIT');
    expect(blockText(result.content)).toContain('2 candidate filings, 1 matched');
  });

  it('renders the scan disclosure in format() (format-parity) (#87)', () => {
    const text = blockText(
      searchFilingsTool.format!({
        total: 23,
        total_is_exact: false,
        results: [],
        scan: { candidates: 112, scanned: 50, matched: 23, capped: true },
      }),
    );

    expect(text).toContain('read 50 of 112 candidate filings, 23 matched');
    expect(text).toContain('Capped — the remaining 62 went unread');
    expect(text).toContain('attached exhibit');

    // The uncapped case says so rather than going silent — a reader must be able
    // to tell a complete read from a partial one without inspecting counts.
    const uncapped = blockText(
      searchFilingsTool.format!({
        total: 1,
        total_is_exact: true,
        results: [],
        scan: { candidates: 3, scanned: 3, matched: 1, capped: false },
      }),
    );
    expect(uncapped).toContain('Not capped — every candidate was read.');
  });

  // --- Arm 2: straddling-range auto-split and merge (#87) ---

  it('splits a straddling entity-scoped range at 2001-01-01 and merges both sources (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: '0000320193-00-000001', date: '2000-12-14' },
        { accession: '0000320193-99-000001', date: '1999-12-22' },
      ]),
    );
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: '0001047469-02-007674',
              form: '10-K',
              file_date: '2002-12-19',
              period_ending: '2002-09-28',
              display_names: ['Apple Computer Inc  (AAPL)  (CIK 0000320193)'],
              ciks: ['0000320193'],
              sics: ['3571'],
              biz_locations: ['CA'],
            },
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '1999-01-01',
      filed_before: '2003-12-31',
      limit: 20,
    });
    const result = await searchFilingsTool.handler(input, ctx);

    // EFTS is asked only for the era it indexes; the archives cover the rest.
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({
        ciks: ['0000320193'],
        startDate: '2001-01-01',
        endDate: '2003-12-31',
        from: 0,
        size: 100,
      }),
      expect.any(CallScope),
    );
    expect(mockApi.getSubmissions).toHaveBeenCalledWith('0000320193', expect.any(CallScope));

    expect(result.results.map((r) => r.source)).toEqual(['efts', 'submissions', 'submissions']);
    expect(result.results.map((r) => r.filing_date)).toEqual([
      '2002-12-19',
      '2000-12-14',
      '1999-12-22',
    ]);
    // total counts both eras' filings: 2 archive rows + the full-text side's 1.
    expect(result.total).toBe(3);
    expect(result.total_is_exact).toBe(true);
  });

  it('leaves the EFTS-only fields null on the archive half of a merge (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: 'ARCHIVE', date: '2000-06-01' }]),
    );
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: 'EFTS',
              form: '10-K',
              file_date: '2002-12-19',
              period_ending: '2002-09-28',
              display_names: ['Apple Computer Inc  (AAPL)  (CIK 0000320193)'],
              ciks: ['0000320193'],
              file_description: 'Annual report',
              sics: ['3571'],
              biz_locations: ['CA'],
            },
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '2000-01-01',
      filed_before: '2003-12-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    const efts = result.results.find((r) => r.source === 'efts')!;
    const archive = result.results.find((r) => r.source === 'submissions')!;
    expect(efts.period_ending).toBe('2002-09-28');
    expect(efts.ticker).toBe('AAPL');
    expect(efts.sic).toBe('3571');
    for (const field of [
      'period_ending',
      'ticker',
      'file_description',
      'matched_documents',
      'sic',
      'location',
    ] as const) {
      expect(archive[field]).toBeUndefined();
    }
  });

  it('splits a straddling unscoped forms browse across full-index and EFTS (#87)', async () => {
    mockApi.fetchFullIndexQuarter.mockResolvedValue([
      {
        cik: '0000320193',
        companyName: 'APPLE COMPUTER INC',
        form: '10-K',
        filingDate: '2000-12-14',
        accessionNumber: 'IDX1',
      },
    ]);
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 4067, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: 'EFTS1',
              form: '10-K',
              file_date: '2001-03-30',
              display_names: ['Some Issuer'],
              ciks: ['0001234567'],
            },
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: '',
      forms: ['10-K'],
      filed_after: '2000-10-01',
      filed_before: '2001-03-31',
      limit: 20,
    });
    const result = await searchFilingsTool.handler(input, ctx);

    // The full-index side stops at 2000-12-31, so only Q4 2000 is scanned.
    expect(mockApi.fetchFullIndexQuarter).toHaveBeenCalledTimes(1);
    expect(mockApi.fetchFullIndexQuarter).toHaveBeenCalledWith(2000, 4, expect.any(CallScope));
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ startDate: '2001-01-01', endDate: '2001-03-31' }),
      expect.any(CallScope),
    );
    expect(result.results.map((r) => r.source)).toEqual(['efts', 'full-index']);
    // The full-text side's one-filing window of 4,067 documents makes the sum a lower bound.
    expect(result.total).toBe(2);
    expect(result.total_is_exact).toBe(false);
    expect(result.total_documents).toBe(4067);
  });

  it('runs the local scan on the archive half of a straddling free-text search (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'HIT', date: '2000-12-14' },
        { accession: 'MISS', date: '1999-12-22' },
      ]),
    );
    mockApi.tryGetFilingDocument = documentBodies({ HIT: 'Power Macintosh' });
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: 'EFTS1',
              form: '10-K',
              file_date: '2002-12-19',
              display_names: ['Apple Computer Inc'],
              ciks: ['0000320193'],
            },
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193 Macintosh',
      forms: ['10-K'],
      filed_after: '1999-01-01',
      filed_before: '2003-12-31',
    });
    const result = await searchFilingsTool.handler(input, ctx);

    // EFTS gets the text terms server-side; the archive half is matched locally.
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'Macintosh', startDate: '2001-01-01' }),
      expect.any(CallScope),
    );
    expect(result.scan).toEqual({ candidates: 2, scanned: 2, matched: 1, capped: false });
    expect(result.results.map((r) => r.accession_number)).toEqual(['EFTS1', 'HIT']);
    expect(result.total).toBe(2);
  });

  it('rejects a straddling free-text search with no entity scope, before any fetch (#87)', async () => {
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'material weakness',
      filed_after: '1998-01-01',
      filed_before: '2004-12-31',
    });

    const err = await caught(searchFilingsTool.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data.reason).toBe('pre2001_full_text_unscoped');
    // Names the unservable half, not the whole range.
    expect(err.message).toContain('1998-01-01..2000-12-31');
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('offsets into the merged row list, not either source window (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'ARCH1', date: '2000-12-01' },
        { accession: 'ARCH2', date: '2000-11-01' },
      ]),
    );
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: 'EFTS1',
              form: '10-K',
              file_date: '2002-01-01',
              display_names: ['X'],
              ciks: ['0000320193'],
            },
          },
          {
            _id: 'e2',
            _source: {
              adsh: 'EFTS2',
              form: '10-K',
              file_date: '2001-01-02',
              display_names: ['X'],
              ciks: ['0000320193'],
            },
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '2000-01-01',
      filed_before: '2003-12-31',
      limit: 2,
      offset: 1,
    });
    const result = await searchFilingsTool.handler(input, ctx);

    // Merged, date-descending: EFTS1, EFTS2, ARCH1, ARCH2 → offset 1 crosses the
    // source boundary, which an offset scoped to one source could never do.
    expect(result.results.map((r) => r.accession_number)).toEqual(['EFTS2', 'ARCH1']);
  });

  it('registers the merged rows as one source-tagged dataframe (#87)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'ARCH1', date: '2000-12-01' },
        { accession: 'ARCH2', date: '2000-11-01' },
      ]),
    );
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 500, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: 'EFTS1',
              form: '10-K',
              file_date: '2002-01-01',
              display_names: ['X'],
              ciks: ['0000320193'],
            },
          },
        ],
      },
    });
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_MERGE_ROWS11',
      rowCount: 3,
      expiresAt: '2026-05-18T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '2000-01-01',
      filed_before: '2003-12-31',
      limit: 1,
    });
    const result = await searchFilingsTool.handler(input, ctx);

    const call = registerDataframe.mock.calls[0]![1];
    expect(call.rows.map((r: any) => r.source)).toEqual(['efts', 'submissions', 'submissions']);
    expect(call.queryParams.source).toBe('efts+archive');
    // EFTS reported 500 matching documents behind a 1-row window — more exists than was materialized.
    expect(call.truncated).toBe(true);
    expect(result.dataset?.truncated).toBe(true);
    // Second success path that registers a dataframe — it carries the same
    // describe-then-query pointer as the 2001-onward path (#104).
    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('df_MERGE_ROWS11');
    expect(notice).toContain('secedgar_dataframe_describe');
    expect(notice).toContain('secedgar_dataframe_query');
    expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
  });

  it('promises no pointer on the merged path when the canvas is unavailable (#104)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'ARCH1', date: '2000-12-01' },
        { accession: 'ARCH2', date: '2000-11-01' },
      ]),
    );
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 500, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: 'EFTS1',
              form: '10-K',
              file_date: '2002-01-01',
              display_names: ['X'],
              ciks: ['0000320193'],
            },
          },
        ],
      },
    });
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);

    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const input = searchFilingsTool.input.parse({
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '2000-01-01',
      filed_before: '2003-12-31',
      limit: 1,
    });
    const result = await searchFilingsTool.handler(input, ctx);

    expect(result.dataset).toBeUndefined();
    expect(String(getEnrichment(ctx).notice)).not.toContain('secedgar_dataframe_describe');
  });

  // --- Offset past the assembled rows ---

  /** A forms-only browse across 2001-01-01: one archive row plus a one-filing window of 4,067 documents. */
  const crossingBrowse = (offset: number) => {
    mockApi.fetchFullIndexQuarter.mockResolvedValue([
      {
        cik: '0000320193',
        companyName: 'APPLE COMPUTER INC',
        form: '10-K',
        filingDate: '2000-12-14',
        accessionNumber: 'IDX1',
      },
    ]);
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 4067, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: 'EFTS1',
              form: '10-K',
              file_date: '2001-03-30',
              display_names: ['Some Issuer'],
              ciks: ['0001234567'],
            },
          },
        ],
      },
    });
    return runToolContract(searchFilingsTool, {
      query: '',
      forms: ['10-K'],
      filed_after: '2000-10-01',
      filed_before: '2001-03-31',
      offset,
    });
  };

  it('names the way to the rest when an offset passes assembled rows that are a lower bound', async () => {
    const result = await crossingBrowse(5);

    const notice = String(bag(result.structuredContent).notice);
    expect(notice).toMatch(
      /^Offset \(5\) exceeds the 2 filings this search assembled — lower the offset\. /,
    );
    expect(notice).toContain(
      'search 2001-01-01 to 2001-03-31 on its own to page through the rest.',
    );
    expect(notice).toContain('More matches exist beyond the rows fetched — narrow the range.');
    // The enrichment trailer carries the notice to content[] as well.
    expect(result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')).toContain(
      notice,
    );
    expect(bag(result.structuredContent).total_is_exact).toBe(false);
  });

  it('names the capped archive scan when an offset passes a pre-2001 browse it truncated', async () => {
    mockApi.fetchFullIndexQuarter.mockResolvedValue([
      {
        cik: '0000320193',
        companyName: 'APPLE COMPUTER INC',
        form: '10-K',
        filingDate: '1999-12-14',
        accessionNumber: 'IDX1',
      },
    ]);

    const result = await runToolContract(searchFilingsTool, {
      query: '',
      forms: ['10-K'],
      filed_after: '1993-01-01',
      filed_before: '2000-12-31',
      offset: 3,
    });

    expect(bag(result.structuredContent).notice).toBe(
      'Offset (3) exceeds the 1 filings this search assembled — lower the offset. Served from the quarterly EDGAR full-index — full-text search covers 2001-present only. The full-index browse read the newest 8 of the 32 quarters in range, 1999Q1–2000Q4; end the range at 1998-12-31 to read the older ones. More matches exist beyond the rows fetched — narrow the range.',
    );
  });

  it('keeps the bare lower-the-offset notice when the assembled rows are every match', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: 'ARCH1', date: '2000-12-01' }]),
    );
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _id: 'e1',
            _source: {
              adsh: 'EFTS1',
              form: '10-K',
              file_date: '2002-01-01',
              display_names: ['X'],
              ciks: ['0000320193'],
            },
          },
        ],
      },
    });

    const result = await runToolContract(searchFilingsTool, {
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '2000-01-01',
      filed_before: '2003-12-31',
      offset: 4,
    });

    expect(bag(result.structuredContent).notice).toBe(
      'Offset (4) exceeds the 2 filings this search assembled — lower the offset.',
    );
  });

  it("describes a crossing range's total as its archive rows plus one window, never EDGAR's count (#124)", () => {
    const { shape } = searchFilingsTool.output;
    const total = String(shape.total.description);
    expect(total).toContain("A forms- or entity-only browse from 2001 on gives EDGAR's own count");
    expect(total).not.toContain("A forms- or entity-only browse gives EDGAR's own count");
    expect(String(shape.results.element.shape.source.description)).toContain(
      'total sums its archive rows and the filings of a 100-document full-text window per forms group',
    );
  });
});

/**
 * The live `"going concern" ticker:TSLA` response: EFTS answers one hit per matching
 * document, `_id` is `<accession>:<filename>`, and 18 documents span 14 filings.
 * Columns: `_id`, form, file_type, file_description, file_date — in rank order.
 */
const TSLA_GOING_CONCERN = [
  ['0001193125-16-665620:d200129dex101.htm', '8-K', 'EX-10.1', 'EX-10.1', '2016-08-01'],
  ['0001193125-16-665621:d200129dex101.htm', '425', 'EX-10.1', 'EX-10.1', '2016-08-01'],
  ['0001564590-17-015705:tsla-ex103_121.htm', '10-Q', 'EX-10.3', 'EX-10.3', '2017-08-04'],
  [
    '0001193125-10-017054:dex1027.htm',
    'S-1',
    'EX-10.27',
    'SUPPLY AGREEMENT - SANYO ELECTRIC CO. LTD',
    '2010-01-29',
  ],
  ['0001564590-17-015705:tsla-ex101_122.htm', '10-Q', 'EX-10.1', 'EX-10.1', '2017-08-04'],
  ['0001564590-16-026820:tsla-10q_20160930.htm', '10-Q', '10-Q', '10-Q', '2016-11-02'],
  ['0001564590-17-003118:tsla-ex991_2714.htm', '10-K', 'EX-99.1', 'EX-99.1', '2017-03-01'],
  ['0001564590-17-003118:tsla-10k_20161231.htm', '10-K', '10-K', '10-K', '2017-03-01'],
  ['0000950170-23-001409:tsla-ex10_59.htm', '10-K', 'EX-10.59', 'EX-10.59', '2023-01-31'],
  ['0001104659-24-053372:tm2412112d4_ars.pdf', 'ARS', 'ARS', 'ARS', '2024-04-29'],
  ['0001104659-24-053333:tm2326076d14_def14a.pdf', 'DEF 14A', 'DEF 14A', 'PDF', '2024-04-29'],
  ['0001564590-16-026820:tsla-ex102_708.htm', '10-Q', 'EX-10.2', 'EX-10.2', '2016-11-02'],
  [
    '0001193125-10-129878:dex1037.htm',
    'S-1/A',
    'EX-10.37',
    'LOAN ARRANGEMENT AND REIMBURSEMENT AGREEMENT',
    '2010-05-27',
  ],
  ['0001193125-19-095913:d625340dex1068.htm', 'S-4/A', 'EX-10.68', 'EX-10.68', '2019-04-03'],
  [
    '0001104659-24-053333:tm2326076d15_def14a.htm',
    'DEF 14A',
    'DEF 14A',
    'FORM DEF14A',
    '2024-04-29',
  ],
  ['0001104659-24-048040:tm2326076d13_pre14a.htm', 'PRE 14A', 'PRE 14A', 'PRE 14A', '2024-04-17'],
  ['0001564590-21-004599:tsla-ex1044_13.htm', '10-K', 'EX-10.44', 'EX-10.44', '2021-02-08'],
  ['0001193125-15-222013:d942001dex101.htm', '8-K', 'EX-10.1', 'EX-10.1', '2015-06-12'],
] as const;

/** The form_filter buckets EFTS sent with that response — document counts by root form. */
const TSLA_FORM_AGGREGATION = [
  { key: '10-K', doc_count: 4 },
  { key: '10-Q', doc_count: 4 },
  { key: '8-K', doc_count: 2 },
  { key: 'DEF 14A', doc_count: 2 },
  { key: 'S-1', doc_count: 2 },
  { key: '425', doc_count: 1 },
  { key: 'ARS', doc_count: 1 },
  { key: 'PRE 14A', doc_count: 1 },
  { key: 'S-4', doc_count: 1 },
];

/** The same response's filings by form — 14 accessions, amendments kept apart. */
const TSLA_FILINGS_BY_FORM = {
  '8-K': 2,
  '425': 1,
  '10-Q': 2,
  'S-1': 1,
  '10-K': 3,
  ARS: 1,
  'DEF 14A': 1,
  'S-1/A': 1,
  'S-4/A': 1,
  'PRE 14A': 1,
};

/** One matching document as an EFTS hit. */
function documentHit(
  id: string,
  form: string,
  fileType: string,
  fileDescription: string | null,
  fileDate: string,
) {
  return {
    _id: id,
    _source: {
      adsh: id.split(':')[0] ?? '',
      form,
      file_type: fileType,
      file_description: fileDescription,
      file_date: fileDate,
      display_names: ['Tesla, Inc.  (TSLA)  (CIK 0001318605)'],
      ciks: ['0001318605'],
      sics: ['3711'],
      biz_locations: ['Palo Alto, CA'],
    },
  };
}

/** An EFTS response holding `hits`, reporting `value` matching documents. */
function eftsWindow(
  hits: ReturnType<typeof documentHit>[],
  value = hits.length,
  relation: 'eq' | 'gte' = 'eq',
) {
  return {
    hits: { total: { value, relation }, hits },
    query: { from: 0, size: 100, query: '' },
    aggregations: { form_filter: { buckets: TSLA_FORM_AGGREGATION } },
  };
}

const tslaHits = () =>
  TSLA_GOING_CONCERN.map(([id, form, type, description, date]) =>
    documentHit(id, form, type, description, date),
  );

/** A contract result's structuredContent: the domain output plus the enrichment fields. */
type SearchContent = ReturnType<typeof searchFilingsTool.output.parse> & {
  truncated?: boolean;
  notice?: string;
};

describe('searchFilingsTool — one row per filing (#124)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args as never);
  const tsla = { cik: '0001318605', name: 'Tesla, Inc.', ticker: 'TSLA' };

  it('collapses the documents of one filing into one row that lists them', async () => {
    mockApi.resolveCik.mockResolvedValue(tsla);
    mockApi.searchFilings.mockResolvedValue(eftsWindow(tslaHits()));

    const result = await call({ query: '"going concern" ticker:TSLA', limit: 3 });
    const out = result.structuredContent as SearchContent;

    expect(out.total).toBe(14);
    expect(out.total_is_exact).toBe(true);
    expect(out.total_documents).toBe(18);
    // Newest first: the three 2024 filings, the two-document proxy counted once.
    expect(out.results.map((r) => r.accession_number)).toEqual([
      '0001104659-24-053372',
      '0001104659-24-053333',
      '0001104659-24-048040',
    ]);
    const proxy = at(out.results, 1);
    // The first-ranked document's fields, and every matching document in rank order.
    expect(proxy.file_description).toBe('PDF');
    expect(proxy.matched_documents).toEqual([
      { name: 'tm2326076d14_def14a.pdf', type: 'DEF 14A' },
      { name: 'tm2326076d15_def14a.htm', type: 'DEF 14A' },
    ]);
    expect(at(out.results, 0).matched_documents).toEqual([
      { name: 'tm2412112d4_ars.pdf', type: 'ARS' },
    ]);

    const text = blockText(result.content);
    expect(text).toContain('Found 14 filings (exact)');
    expect(text).toContain('18 matching documents');
    expect(text).toContain(
      'matched documents: tm2326076d14_def14a.pdf (DEF 14A), tm2326076d15_def14a.htm (DEF 14A)',
    );
    expect(text.split('[0001104659-24-053333]')).toHaveLength(2);
  });

  it('reads form_distribution from the filings in hand, not the document-count aggregation', async () => {
    mockApi.searchFilings.mockResolvedValue(eftsWindow(tslaHits()));

    const result = await searchFilingsTool.handler(
      searchFilingsTool.input.parse({ query: '"going concern"' }),
      createMockContext({ errors: searchFilingsTool.errors }),
    );

    expect(result.form_distribution).toEqual(TSLA_FILINGS_BY_FORM);
    const counted = Object.values(result.form_distribution ?? {}).reduce((a, b) => a + b, 0);
    expect(counted).toBe(result.total);
  });

  it('stages one dataframe row per accession with a comma-separated matched_documents column', async () => {
    mockApi.resolveCik.mockResolvedValue(tsla);
    mockApi.searchFilings.mockResolvedValue(eftsWindow(tslaHits()));
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_TSLA1_GOING2',
      rowCount: 14,
      expiresAt: '2026-10-05T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

    const result = await searchFilingsTool.handler(
      searchFilingsTool.input.parse({ query: '"going concern" ticker:TSLA', limit: 3 }),
      createMockContext({ errors: searchFilingsTool.errors }),
    );

    const { rows, truncated } = registerDataframe.mock.calls[0]![1];
    expect(rows).toHaveLength(14);
    expect(new Set(rows.map((r: any) => r.accession_number)).size).toBe(14);
    const byAccession = new Map(rows.map((r: any) => [r.accession_number, r]));
    expect((byAccession.get('0001104659-24-053333') as any).matched_documents).toBe(
      'tm2326076d14_def14a.pdf,tm2326076d15_def14a.htm',
    );
    expect((byAccession.get('0000950170-23-001409') as any).matched_documents).toBe(
      'tsla-ex10_59.htm',
    );
    // The window held every matching document, so nothing lies beyond the dataframe.
    expect(truncated).toBe(false);
    expect(result.dataset?.truncated).toBe(false);
  });

  it('counts the window as a lower bound, keeps the document total, and says why', async () => {
    // Four documents of three filings, out of 1,034 matching documents.
    mockApi.searchFilings.mockResolvedValue(
      eftsWindow(
        [
          documentHit('0000000001-25-000001:a.htm', '8-K', '8-K', '8-K', '2025-04-09'),
          documentHit('0000000001-25-000001:ex99.htm', '8-K', 'EX-99.1', 'EX-99.1', '2025-04-09'),
          documentHit('0000000002-25-000001:b.htm', '8-K', '8-K', null, '2025-04-08'),
          documentHit('0000000003-25-000001:c.htm', '8-K', '8-K', '8-K', '2025-04-07'),
        ],
        1034,
      ),
    );

    const result = await call({ query: 'tariff', forms: ['8-K'] });
    const out = result.structuredContent as SearchContent;

    expect(out.total).toBe(3);
    expect(out.total_is_exact).toBe(false);
    expect(out.total_documents).toBe(1034);
    expect(out.results).toHaveLength(3);
    // Every filing in hand is shown, yet more exist — the truncation notice still fires.
    expect(out.truncated).toBe(true);
    expect(out.notice).toContain('1034 matching documents');
    // A null file_description stays absent rather than becoming a string.
    expect(at(out.results, 1).file_description).toBeUndefined();
    expect(at(out.results, 1).matched_documents).toEqual([{ name: 'b.htm', type: '8-K' }]);
    const text = blockText(result.content);
    expect(text).toContain('Found 3 filings (lower bound');
    expect(text).toContain('1034 matching documents');
  });

  it.each([
    ['EFTS reports a lower bound (gte)', 'gte' as const, {}],
    [
      'the window starts past 0 (sort=relevance)',
      'eq' as const,
      { sort: 'relevance', offset: 100 },
    ],
  ])(
    'is not exact when %s, even with every document of the window in hand',
    async (_label, relation, args) => {
      const hits = [
        documentHit('0000000001-25-000001:a.htm', '10-K', '10-K', '10-K', '2025-02-01'),
        documentHit('0000000002-25-000001:b.htm', '10-K', '10-K', '10-K', '2025-02-02'),
      ];
      mockApi.searchFilings.mockResolvedValue(eftsWindow(hits, hits.length, relation));

      const result = await searchFilingsTool.handler(
        searchFilingsTool.input.parse({ query: 'impairment', ...args }),
        createMockContext({ errors: searchFilingsTool.errors }),
      );

      expect(result.total).toBe(2);
      expect(result.total_is_exact).toBe(false);
      expect(result.total_documents).toBe(2);
    },
  );

  it('names the documents past a relevance page that ran off the end, not a zero match', async () => {
    mockApi.searchFilings.mockResolvedValue(eftsWindow([], 150));
    const ctx = createMockContext({ errors: searchFilingsTool.errors });

    const result = await searchFilingsTool.handler(
      searchFilingsTool.input.parse({ query: 'impairment', sort: 'relevance', offset: 200 }),
      ctx,
    );

    expect(result.results).toHaveLength(0);
    expect(result.total_documents).toBe(150);
    const notice = String(getEnrichment(ctx).notice);
    expect(notice).not.toContain('No filings matched');
    expect(notice).toContain('Offset (200)');
    expect(notice).toContain('150 matching documents');
  });

  it('says how many documents a relevance page past offset 0 actually fetched', async () => {
    mockApi.searchFilings.mockResolvedValue(
      eftsWindow(
        [
          documentHit('0000000001-25-000001:a.htm', '10-K', '10-K', '10-K', '2025-02-01'),
          documentHit('0000000002-25-000001:b.htm', '10-K', '10-K', '10-K', '2025-02-02'),
        ],
        102,
      ),
    );

    // Offset 100 plus limit 1 stops short of the 102 documents, so a page follows.
    const result = await call({ query: 'impairment', sort: 'relevance', offset: 100, limit: 1 });
    const out = result.structuredContent as SearchContent;

    expect(out.total).toBe(2);
    expect(out.total_is_exact).toBe(false);
    // The page fetched two documents, not a 100-document page.
    expect(out.notice).toBe(
      'total counts the filings among the 2 documents fetched from offset 100 of 102 matching documents — page on with offset 101, which counts documents under sort=relevance, so a filing can recur on the next page.',
    );
    expect(out.notice).not.toContain('100-document page');
  });

  it('closes a relevance page past offset 0 that reaches the document total, still a lower bound (#259)', async () => {
    mockApi.searchFilings.mockResolvedValue(
      eftsWindow(
        [
          documentHit('0000000001-25-000001:a.htm', '10-K', '10-K', '10-K', '2025-02-01'),
          documentHit('0000000002-25-000001:b.htm', '10-K', '10-K', '10-K', '2025-02-02'),
        ],
        102,
      ),
    );

    // Offset 100 plus the default limit of 20 passes the 102 documents: the last page.
    const result = await call({ query: 'impairment', sort: 'relevance', offset: 100 });
    const out = result.structuredContent as SearchContent;

    expect(out.total).toBe(2);
    expect(out.total_is_exact).toBe(false);
    expect(out.next_offset).toBeUndefined();
    expect(out.truncated).toBeUndefined();
    expect(out.notice).toBeUndefined();
  });

  it('tells an offset past a window that held every match to lower it, without a 100-document window', async () => {
    mockApi.resolveCik.mockResolvedValue(tsla);
    mockApi.searchFilings.mockResolvedValue(eftsWindow([], 18));

    const result = await call({ query: '"going concern" ticker:TSLA', offset: 50 });
    const out = result.structuredContent as SearchContent;

    expect(out.results).toHaveLength(0);
    expect(out.notice).toBe(
      'Offset (50) is past the 18 matching documents — under filing_date_desc offset counts documents, not filings, so lower it.',
    );
  });

  describe('a forms- or entity-only browse matches one document per filing', () => {
    /** One primary document per filing — what EDGAR answers when no search terms are sent. */
    const s1Filings = (n: number, form = 'S-1') =>
      Array.from({ length: n }, (_, i) =>
        documentHit(
          `0000000${String(i + 1).padStart(3, '0')}-25-000001:primary.htm`,
          form,
          form,
          form,
          `2025-01-${String(31 - i).padStart(2, '0')}`,
        ),
      );

    it("reports EDGAR's count as the exact filing total, flagging the window the rows came from", async () => {
      mockApi.searchFilings.mockResolvedValue(eftsWindow(s1Filings(3), 264));
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_S1BRW_JAN25',
        rowCount: 3,
        expiresAt: '2026-10-05T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

      const result = await call({
        forms: ['S-1'],
        filed_after: '2025-01-01',
        filed_before: '2025-01-31',
        limit: 2,
      });
      const out = result.structuredContent as SearchContent;

      expect(out.total).toBe(264);
      expect(out.total_is_exact).toBe(true);
      expect(out.total_documents).toBe(264);
      // The rows in hand are one window of the 264, so the dataframe is a sample.
      expect(out.dataset).toMatchObject({ row_count: 3, truncated: true });
      expect(out.form_distribution).toEqual({ 'S-1': 3 });
      expect(out.truncated).toBe(true);
      expect(out.notice).toContain(
        'The rows fetched are the 3 filings from offset 0 of 264 matching filings',
      );
      expect(blockText(result.content)).toContain('Found 264 filings (exact)');
    });

    it('points at a truncated dataframe as the rows fetched, never the full set (#162)', async () => {
      mockApi.searchFilings.mockResolvedValue(eftsWindow(s1Filings(100), 264));
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_S1BRW_JAN25',
        rowCount: 100,
        expiresAt: '2026-10-05T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

      const result = await call({
        forms: ['S-1'],
        filed_after: '2025-01-01',
        filed_before: '2025-01-31',
      });

      expect(result.structuredContent as SearchContent).toMatchObject({
        total: 264,
        dataset: { row_count: 100, truncated: true },
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain(
        'The rows fetched are staged as df_S1BRW_JAN25 (100 rows), not the full set — use secedgar_dataframe_describe',
      );
      expect(text).not.toContain('Full set staged');
    });

    it('counts a browse page past offset 0 under sort=relevance exactly too', async () => {
      // The S-1 browse for January 2025: 264 filings, the page at 240 holding the last 24.
      mockApi.searchFilings.mockResolvedValue(eftsWindow(s1Filings(24), 264));
      const browse = { forms: ['S-1'], filed_after: '2025-01-01', filed_before: '2025-01-31' };

      const result = await call({ ...browse, sort: 'relevance', offset: 240, limit: 20 });
      const out = result.structuredContent as SearchContent;

      expect(out.total).toBe(264);
      expect(out.total_is_exact).toBe(true);
      expect(out.next_offset).toBe(260);
      expect(out.notice).toBe(
        'The rows fetched are the 24 filings from offset 240 of 264 matching filings — page on with offset 260.',
      );
    });

    it('closes the browse at the page whose offset plus limit reaches its filing count (#259)', async () => {
      mockApi.searchFilings.mockResolvedValue(eftsWindow(s1Filings(14), 264));

      const result = await call({
        forms: ['S-1'],
        filed_after: '2025-01-01',
        filed_before: '2025-01-31',
        sort: 'relevance',
        offset: 250,
        limit: 20,
      });
      const out = result.structuredContent as SearchContent;

      expect(out.results).toHaveLength(14);
      expect(out.total).toBe(264);
      expect(out.next_offset).toBeUndefined();
      expect(out.truncated).toBeUndefined();
      expect(out.notice).toBeUndefined();
    });

    it('falls back to the window lower bound when the window shows two documents of one filing', async () => {
      mockApi.searchFilings.mockResolvedValue(
        eftsWindow(
          [
            documentHit('0000000001-25-000001:a.htm', 'S-1', 'S-1', 'S-1', '2025-01-31'),
            documentHit('0000000001-25-000001:ex.htm', 'S-1', 'EX-10.1', 'EX-10.1', '2025-01-31'),
            documentHit('0000000002-25-000001:b.htm', 'S-1', 'S-1', 'S-1', '2025-01-30'),
          ],
          50,
        ),
      );

      const result = await call({ forms: ['S-1'] });
      const out = result.structuredContent as SearchContent;

      expect(out.total).toBe(2);
      expect(out.total_is_exact).toBe(false);
      expect(out.total_documents).toBe(50);
    });

    it('keeps counting the window for a search with terms, whose documents outnumber its filings', async () => {
      mockApi.searchFilings.mockResolvedValue(eftsWindow(s1Filings(3), 264));

      const result = await call({ query: 'tariff', forms: ['S-1'] });
      const out = result.structuredContent as SearchContent;

      expect(out.total).toBe(3);
      expect(out.total_is_exact).toBe(false);
    });
  });

  it('collapses master.idx lines that list one accession under several CIKs', async () => {
    // A Schedule 13G is indexed once under the filer and once under the subject company.
    mockApi.fetchFullIndexQuarter.mockResolvedValue([
      {
        cik: '0000102909',
        companyName: 'VANGUARD GROUP INC',
        form: 'SC 13G',
        filingDate: '1999-02-03',
        accessionNumber: '0000102909-99-000101',
      },
      {
        cik: '0000320193',
        companyName: 'APPLE COMPUTER INC',
        form: 'SC 13G',
        filingDate: '1999-02-03',
        accessionNumber: '0000102909-99-000101',
      },
      {
        cik: '0000789019',
        companyName: 'MICROSOFT CORP',
        form: 'SC 13G',
        filingDate: '1999-02-04',
        accessionNumber: '0000950123-99-000777',
      },
    ]);

    const result = await searchFilingsTool.handler(
      searchFilingsTool.input.parse({
        forms: ['SC 13G'],
        filed_after: '1999-02-01',
        filed_before: '1999-02-05',
      }),
      createMockContext({ errors: searchFilingsTool.errors }),
    );

    expect(result.total).toBe(2);
    expect(result.results.map((r) => r.accession_number).sort()).toEqual([
      '0000102909-99-000101',
      '0000950123-99-000777',
    ]);
    // The first index line names the row.
    const collapsed = result.results.find((r) => r.accession_number === '0000102909-99-000101');
    expect(collapsed).toMatchObject({ cik: '0000102909', company_name: 'VANGUARD GROUP INC' });
    expect(result.form_distribution).toEqual({ 'SC 13G': 2 });
    // No full-text side ran, so there is no document count to report.
    expect(result.total_documents).toBeUndefined();
    expect(result.results.every((r) => r.matched_documents === undefined)).toBe(true);
  });

  it('counts filings and reports the document total on a range crossing 2001-01-01', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: '0001318605-00-000001', date: '2000-11-01' }], 'TESLA'),
    );
    mockApi.searchFilings.mockResolvedValue(
      eftsWindow([
        documentHit(
          '0001564590-17-003118:tsla-ex991_2714.htm',
          '10-K',
          'EX-99.1',
          'EX-99.1',
          '2017-03-01',
        ),
        documentHit(
          '0001564590-17-003118:tsla-10k_20161231.htm',
          '10-K',
          '10-K',
          '10-K',
          '2017-03-01',
        ),
        documentHit(
          '0000950170-23-001409:tsla-ex10_59.htm',
          '10-K',
          'EX-10.59',
          'EX-10.59',
          '2023-01-31',
        ),
      ]),
    );
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_CROSS_TSLA1',
      rowCount: 3,
      expiresAt: '2026-10-05T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

    const result = await searchFilingsTool.handler(
      searchFilingsTool.input.parse({
        query: 'cik:1318605',
        forms: ['10-K'],
        filed_after: '2000-01-01',
        filed_before: '2024-12-31',
        limit: 1,
      }),
      createMockContext({ errors: searchFilingsTool.errors }),
    );

    // One archive filing plus two full-text filings across three documents.
    expect(result.total).toBe(3);
    expect(result.total_is_exact).toBe(true);
    expect(result.total_documents).toBe(3);
    expect(result.form_distribution).toEqual({ '10-K': 3 });
    const rows = registerDataframe.mock.calls[0]![1].rows;
    expect(rows.map((r: any) => [r.source, r.matched_documents])).toEqual([
      ['efts', 'tsla-ex10_59.htm'],
      ['efts', 'tsla-ex991_2714.htm,tsla-10k_20161231.htm'],
      ['submissions', null],
    ]);
  });

  it('says offset counts documents in all orders, so a filing can recur', () => {
    const description = searchFilingsTool.input.shape.offset.description ?? '';
    expect(description).toMatch(/counts documents[^.]*in all orders/);
    expect(description).toContain('recur');
  });
});

// The service escapes caller text before it reaches full-text search, once, for every
// tool (tabled in edgar-api-service.efts.test.ts); the tool hands the query over as typed (#205).
describe('searchFilingsTool — a query holding backslashes (#205)', () => {
  it('accepts the query and passes it to the service as typed', async () => {
    const result = await runToolContract(searchFilingsTool, {
      query: '"US BANCORP \\DE\\"',
      forms: ['13F-HR'],
      filed_after: '2026-07-01',
      filed_before: '2026-09-30',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.searchFilings).toHaveBeenCalledOnce();
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: '"US BANCORP \\DE\\"', forms: ['13F-HR'] }),
      expect.any(CallScope),
    );
    expect(result.structuredContent).toMatchObject({ total: 2 });
  });
});

// Through the real argument-parsing path, where `inputAliases` is applied (#115).
describe('searchFilingsTool — a text query that names a company', () => {
  const APPLE = { cik: '0000320193', ticker: 'AAPL', name: 'Apple Inc.' };
  const LEAD =
    "This search matched every filer's documents. If its text means Apple Inc. (AAPL), get that company's own filings with ";
  // Both rows of the stubbed page are Apple's, a 10-K and a 10-Q.
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args as never);
  afterEach(() => void mockApi.resolveCik.mockReset());

  it('names the search scoped to that company, on both surfaces', async () => {
    mockApi.resolveCik.mockImplementation(async (name: string) => (name === 'Apple' ? APPLE : []));

    const result = await call({ query: 'Apple 10-K 2023 iPhone' });

    const args = '{"query":"ticker:AAPL iPhone","forms":["10-K"],"filed_after":"2023-01-01"}';
    expect(bag(result.structuredContent).notice).toBe(`${LEAD}\`${args}\`.`);
    expect(readCommonMark(allText(result))).toContain(`${LEAD}⟨code_inline:${args}⟩`);
    // The search itself runs as typed.
    expect(mockApi.searchFilings).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ query: 'Apple 10-K 2023 iPhone', ciks: undefined }),
      expect.any(CallScope),
    );
  });

  it('opens the notice that pages the search', async () => {
    mockApi.resolveCik.mockImplementation(async (name: string) => (name === 'Apple' ? APPLE : []));

    const { structuredContent } = await call({ query: 'Apple 8-K', limit: 1 });

    expect(bag(structuredContent).notice).toMatch(
      /^This search matched .+`\. Page on with offset 1, which counts documents under filing_date_desc, so a filing can recur on the next page\./,
    );
  });

  it('says nothing when the page already holds only the filings that search would list', async () => {
    mockApi.resolveCik.mockResolvedValue(APPLE);

    expect(bag((await call({ query: 'Apple' })).structuredContent).notice).toBeUndefined();
  });

  it('answers without it when the ticker index fails, and still ends on the caller’s cancel', async () => {
    mockApi.resolveCik.mockRejectedValue(new Error('SEC EDGAR returned 503'));
    const result = await call({ query: 'Apple 10-K' });
    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).notice).toBeUndefined();

    const caller = new AbortController();
    mockApi.resolveCik.mockImplementation(async () => {
      caller.abort(new DOMException('cancelled by the caller', 'AbortError'));
      throw new Error('unrelated');
    });
    const ctx = createMockContext({ errors: searchFilingsTool.errors, signal: caller.signal });
    await expect(
      searchFilingsTool.handler(searchFilingsTool.input.parse({ query: 'Apple 10-K' }), ctx),
    ).rejects.toThrow('cancelled by the caller');
  });
});

describe('searchFilingsTool — location filter (#414)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args);
  it.each([
    [
      ['California', 'ny', 'CA', ' Georgia ', '2q'],
      ['CA', 'NY', 'GA', '2Q'],
    ],
    [
      ['China', 'F4', 'cayman islands', 'X1', 'Z4'],
      ['F4', 'E9', 'X1', 'Z4'],
    ],
    [
      ['Canada', 'Ontario'],
      ['A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'B0', 'Z4'],
    ],
    [
      ['Québec', 'Yukon, Canada', 'South Korea', 'UK'],
      ['A8', 'B0', 'M5', 'X0'],
    ],
  ])('resolves %o before sending a dated page', async (location, locationCodes) => {
    mockApi.searchFilings.mockResolvedValue(eftsWindow([], 0));
    const r = await call({ location, forms: ['S-1'], offset: 100, filed_after: '2001-01-01' });
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ locationCodes, locationType: 'business', from: 100, sort: 'desc' }),
      expect.any(CallScope),
    );
    for (const key of ['effectiveQuery', 'notice'])
      expect(bag(r.structuredContent)[key]).toContain(
        `business location [${locationCodes.join(', ')}]`,
      );
    expect(allText(r)).toContain('business location');
  });

  it.each([
    [{ location: ['NY', 'zz'] }, 'invalid_location'],
    [{ location: ['United States'] }, 'invalid_location'],
    [{ location: [''] }, 'invalid_location'],
    [{ location: [] }, 'invalid_location'],
    [{ location_type: 'incorporated' }, 'invalid_location'],
    [{ location: ['FL'], filed_before: '1999-01-01' }, 'pre2001_location'],
    [{ location: ['FL'], filed_after: '2000-12-31' }, 'pre2001_location'],
    [{ company: undefined, location: ['FL'] }, 'missing_criteria'],
    [{ query: 'ticker:AAPL', location: ['FL'] }, 'unsupported_entity_scope'],
  ] as const)('rejects %o before a request', async (args, reason) => {
    const r = await call({ company: 'Apple', ...args });
    expect(wireError(r).data.reason).toBe(reason);
    expect(wireError(r).data.recovery).toBeDefined();
    expect(allText(r)).toContain(reason);
    if (reason === 'pre2001_location') expect(allText(r)).toContain('2001-01-01');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('retains the filter on both forms groups, dataset and suggested scoped call', async () => {
    mockApi.resolveCik.mockImplementation(async (name: string) =>
      name === 'Tesla' ? { cik: '0001318605', ticker: 'TSLA', name: 'Tesla, Inc.' } : [],
    );
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_TEST1_TEST2',
      rowCount: 2,
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge, { partial: true }).mockReturnValue({ registerDataframe });
    const r = await call({
      query: 'Tesla',
      forms: ['10-K', '8-K/A'],
      location: ['New York'],
      location_type: 'incorporated',
      sort: 'filing_date_asc',
      limit: 1,
    });
    expect(mockApi.searchFilings).toHaveBeenCalledTimes(2);
    for (const [params] of mockApi.searchFilings.mock.calls)
      expect(params).toMatchObject({
        locationCodes: ['NY'],
        locationType: 'incorporated',
        from: 0,
        sort: 'asc',
      });
    expect(registerDataframe.mock.calls[0]?.[1].queryParams).toMatchObject({
      location: ['NY'],
      location_type: 'incorporated',
    });
    expect(bag(r.structuredContent).notice).toContain(
      '"location":["NY"],"location_type":"incorporated"',
    );
    expect(allText(r)).toContain('ticker:TSLA');
  });
});

describe('searchFilingsTool — additional parties (#415)', () => {
  const call = (args: Record<string, unknown> = {}) =>
    runToolContract(searchFilingsTool, { forms: ['POSASR'], ...args });
  function answer(count: number) {
    const h = documentHit('ABC:filing.htm', 'POSASR', 'POSASR', null, '2026-08-07');
    for (let i = 1; i <= count; i++) {
      const cik = String(i).padStart(10, '0');
      h._source.display_names.push(`Name, *${i}* (T${i}) (CIK ${cik})`);
      h._source.ciks.push(cik);
    }
    return h;
  }
  it('keeps sparse name and CIK slots in order and collapses exhibits once', async () => {
    const hit = answer(3);
    hit._source.display_names[2] = '';
    hit._source.ciks.pop();
    hit._source.display_names.push('Last, Inc.');
    mockApi.searchFilings.mockResolvedValue(eftsWindow([hit, { ...hit, _id: 'ABC:exhibit.htm' }]));
    const r = await call({ query: 'risk' });
    expect(r.structuredContent).toMatchObject({
      total: 1,
      results: [
        {
          other_party_count: 4,
          other_parties: [
            { name: 'Name, *1*', ticker: 'T1', cik: '0000000001' },
            { cik: '0000000002' },
            { name: 'Name, *3*', ticker: 'T3', cik: '0000000003' },
            { name: 'Last, Inc.' },
          ],
        },
      ],
    });
    const text = readCommonMark(allText(r));
    expect(text).toContain('Name, *1*');
    expect(text).toContain('CIK 0000000002');
    expect(text).toContain('T3');
    expect(text).toContain('Last, Inc.');
  });
  it.each(['no bridge', 'failed', 'staged', 'straddle'])(
    'only previews with the full list available: %s',
    async (mode) => {
      const registerDataframe = vi
        .fn()
        .mockResolvedValue(
          mode === 'failed'
            ? undefined
            : { tableName: 'df_TEST1_TEST2', rowCount: 1, expiresAt: '2027-01-01T00:00:00.000Z' },
        );
      if (mode !== 'no bridge')
        vi.mocked(getCanvasBridge, { partial: true }).mockReturnValue({ registerDataframe });
      mockApi.searchFilings.mockResolvedValue(eftsWindow([answer(255)]));
      mockApi.getSubmissions.mockResolvedValue(submissionsWith([]));
      const r = await call(
        mode === 'straddle' ? { company: '320193', filed_after: '2000-12-31' } : {},
      );
      const staged = mode === 'staged' || mode === 'straddle';
      const row = at(records(bag(r.structuredContent).results));
      expect(row.other_party_count).toBe(255);
      expect(row.other_parties).toHaveLength(staged ? 5 : 255);
      expect(allText(r)).toContain(staged ? '5 of 255' : '255 of 255');
      if (!staged) {
        expect(allText(r)).toContain('CIK 0000000255');
        expect(bag(r.structuredContent).dataset).toBeUndefined();
        return;
      }
      expect(allText(r)).not.toContain('CIK 0000000255');
      expect(allText(r)).toContain('df_TEST1_TEST2');
      expect(bag(r.structuredContent).dataset).toMatchObject({ row_count: 1, truncated: false });
      const data = registerDataframe.mock.calls[0]?.[1].rows[0];
      expect(JSON.parse(data.other_party_names)[254]).toBe('Name, *255*');
      expect(JSON.parse(data.other_party_ciks)[254]).toBe('0000000255');
      expect(JSON.parse(data.other_party_tickers)[254]).toBe('T255');
    },
  );
  it.each([0, 5])('does not stage %i extra parties on their own', async (n) => {
    const registerDataframe = vi.fn();
    vi.mocked(getCanvasBridge, { partial: true }).mockReturnValue({ registerDataframe });
    mockApi.searchFilings.mockResolvedValue(eftsWindow([answer(n)]));
    const r = await call();
    const row = at(records(bag(r.structuredContent).results));
    expect(row.other_party_count).toBe(n || undefined);
    if (n === 0) expect(row.other_parties).toBeUndefined();
    expect(registerDataframe).not.toHaveBeenCalled();
  });
});

describe('searchFilingsTool — company scope (#398)', () => {
  const apple = { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' };
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args);

  it.each(['company', 'ticker', 'ticker_or_cik', 'cik'])('can browse by %s alone', async (key) => {
    mockApi.resolveCik.mockResolvedValue(apple);
    const result = await call({ [key]: key === 'cik' ? 320193 : ' AAPL ' });
    expect(result.structuredContent).toMatchObject({
      total: 2,
      effectiveQuery:
        key === 'cik'
          ? '(entity scope: CIK 0000320193)'
          : '(entity scope: CIK 0000320193, Apple Inc.)',
    });
    expect(allText(result)).toContain('entity scope: CIK 0000320193');
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ ciks: ['0000320193'], query: '' }),
      expect.any(CallScope),
    );
  });

  it.each([{ company: '716634' }, { query: 'cik:716634' }])(
    'keeps numeric scope lookup-free across pages: %o',
    async (args) => {
      const result = await call({ ...args, forms: ['10-K'], sort: 'relevance', offset: 100 });
      expect(result.structuredContent).toMatchObject({
        effectiveQuery: '(entity scope: CIK 0000716634)',
      });
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ ciks: ['0000716634'], from: 100 }),
        expect.any(CallScope),
      );
      expect(mockApi.resolveCik).not.toHaveBeenCalled();
      expect(mockApi.listedCompany).not.toHaveBeenCalled();
    },
  );

  it.each([{ company: 'Citadel' }, { query: 'ticker:Citadel' }])(
    'discloses the former name and present listing (#408): %o',
    async (args) => {
      mockApi.resolveCik.mockResolvedValue({ cik: '0000716634', name: 'citadel holding corp' });
      mockApi.listedCompany.mockResolvedValueOnce({
        cik: '0000716634',
        ticker: 'RDI',
        name: 'READING *INTERNATIONAL* INC',
      });
      mockApi.searchFilings.mockResolvedValue({
        hits: { total: { value: 0, relation: 'eq' }, hits: [] },
      });
      const result = await call({ ...args, forms: ['13F-HR'] });
      for (const field of ['effectiveQuery', 'notice']) {
        expect(bag(result.structuredContent)[field]).toContain('former name citadel holding corp');
        const value = String(bag(result.structuredContent)[field]);
        expect(field === 'notice' ? readCommonMark(value) : value).toContain(
          'READING *INTERNATIONAL* INC',
        );
      }
      expect(readCommonMark(allText(result))).toContain('READING *INTERNATIONAL* INC');
    },
  );

  it.each([
    ['filing_date_desc', 'desc'],
    ['filing_date_asc', 'asc'],
  ])('pages date results upstream (#409) %s', async (sort, order) => {
    const result = await call({
      forms: ['10-K', '10-K/A'],
      query: 'cik:320193 revenue',
      offset: 100,
      sort,
      limit: 1,
    });
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ sort: order, from: 100, forms: ['10-K'], ciks: ['0000320193'] }),
      expect.any(CallScope),
    );
    expect(result.structuredContent).toMatchObject({ total_is_exact: false });
  });

  it.each(['2000-12-31', '2002-12-31'])(
    'names a current prefix match on an empty archive range through %s (#408)',
    async (filed_before) => {
      mockApi.resolveCik.mockResolvedValue({
        cik: '0001341317',
        ticker: 'BWB',
        name: 'Bridgewater Bancshares Inc',
      });
      mockApi.getSubmissions.mockResolvedValue(submissionsWith([]));
      mockApi.searchFilings.mockResolvedValue(eftsWindow([]));
      const result = await call({
        company: 'Bridgewater',
        forms: ['13F-HR'],
        filed_after: '1999-01-01',
        filed_before,
      });
      expect(result.structuredContent).toMatchObject({
        total: 0,
        effectiveQuery: expect.stringContaining('CIK 0001341317, Bridgewater Bancshares Inc'),
        notice: expect.stringContaining('CIK 0001341317, Bridgewater Bancshares Inc'),
      });
      expect(allText(result)).not.toContain('former name');
      expect(mockApi.listedCompany).not.toHaveBeenCalled();
    },
  );

  it('follows ascending document offsets through a repeated accession, a last page and an empty page (#409)', async () => {
    const hits = ['A:a', 'A:b', 'A:c', 'B:d', 'C:e'].map((id, index) =>
      documentHit(id, '8-K', '8-K', null, `2026-01-0${Math.max(1, index - 1)}`),
    );
    mockApi.searchFilings.mockImplementation(async ({ from }: { from: number }) =>
      eftsWindow(hits.slice(from), 5),
    );
    for (const [offset, expected, next] of [
      [0, ['A'], 2],
      [2, ['A', 'B'], 4],
      [4, ['C'], undefined],
      [5, [], undefined],
    ] as const) {
      const result = await call({ query: 'risk', sort: 'filing_date_asc', limit: 2, offset });
      const out = bag(result.structuredContent);
      expect(records(out.results).map((row) => row.accession_number)).toEqual(expected);
      expect(out.next_offset).toBe(next);
      expect(out.total_is_exact).toBe(offset === 0);
      if (next) expect(allText(result)).toContain(`Next offset: ${next}`);
      if (offset === 5) expect(allText(result)).toContain('past the 5 matching documents');
    }
  });

  it('keeps the ASC order and warns of missing later documents in both groups across 2001 (#409)', async () => {
    mockApi.getSubmissions.mockResolvedValue(submissionsWith([]));
    mockApi.searchFilings.mockResolvedValue(
      eftsWindow([documentHit('A:a', '10-K', '10-K', null, '2001-02-01')], 120),
    );
    const r = await call({
      company: '320193',
      forms: ['10-K', '8-K/A'],
      filed_after: '2000-12-31',
      filed_before: '2002-12-31',
      sort: 'filing_date_asc',
    });
    expect(mockApi.searchFilings).toHaveBeenCalledTimes(2);
    for (const [p] of mockApi.searchFilings.mock.calls)
      expect(p).toMatchObject({ from: 0, sort: 'asc', startDate: '2001-01-01' });
    expect(bag(r.structuredContent).notice).toContain(
      'The remaining documents are outside the merged rows',
    );
    expect(allText(r)).toContain('one forms group per call');
    expect(allText(r)).not.toContain('jump');
  });

  it('keeps an unlisted filer and its reading on a page without hits', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [{ name: 'Elliott Investment Management L.P.', cik: '0001791786' }],
    });
    mockApi.resolveNameFallback.mockResolvedValue([]);
    mockApi.searchFilings.mockResolvedValue({
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });
    const result = await call({
      company: 'Elliott Investment Management',
      query: 'listed',
      form_type: '13F-HR',
      sort: 'relevance',
      offset: 100,
      filing_limit: 100,
    });
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({
        ciks: ['0001791786'],
        forms: ['13F-HR'],
        query: 'listed',
        from: 100,
        size: 100,
      }),
      expect.any(CallScope),
    );
    expect(result.structuredContent).toMatchObject({
      effectiveQuery: expect.stringContaining("EDGAR's entity index"),
      notice: expect.stringContaining('CIK 0001791786'),
    });
    expect(readCommonMark(allText(result))).toContain("EDGAR's entity index");
  });

  it('keeps company for a suggested phrase search and a page past the end', async () => {
    const args = { company: '320193', query: 'fund risk OR material impact' };
    const first = await call({ ...args, limit: 1 });
    expect(first.structuredContent).toMatchObject({
      next_offset: 1,
      notice: expect.stringContaining('Keep company set'),
    });
    expect(allText(first)).toContain('"fund risk" OR "material impact"');
    mockApi.searchFilings.mockResolvedValueOnce(eftsWindow([], 2));
    const past = await call({ ...args, limit: 100, offset: 2 });
    expect(past.structuredContent).toMatchObject({
      total: 0,
      total_documents: 2,
      results: [],
      effectiveQuery: 'fund risk OR material impact (entity scope: CIK 0000320193)',
    });
    expect(allText(past)).toContain('Offset (2)');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).toHaveBeenCalledTimes(2);
  });

  it('rejects two spellings but treats a blank form field as unset', async () => {
    const conflict = await call({ company: 'Apple', cik: '320193' });
    expect(wireError(conflict).data.reason).toBe('invalid_arguments');
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    const blank = await call({ company: '', query: 'cik:320193' });
    expect(blank.structuredContent).toMatchObject({
      effectiveQuery: '(entity scope: CIK 0000320193)',
    });
  });

  it.each(['1999-12-31', '2023-12-31'])(
    'scopes archive text and any full-text half through %s',
    async (end) => {
      mockApi.resolveCik.mockResolvedValue(apple);
      mockApi.getSubmissions.mockResolvedValue(
        submissionsWith([{ accession: 'old', date: '1999-02-04' }]),
      );
      mockApi.tryGetFilingDocument.mockImplementation(documentBodies({ old: 'material weakness' }));
      const result = await call({
        ticker_or_cik: 'Apple Inc.',
        query: 'weakness',
        date_from: '1999-01-01',
        end_date: end,
        form_types: ['10-K'],
        sort: 'filing_date_asc',
      });
      expect(mockApi.getSubmissions).toHaveBeenCalledWith(apple.cik, expect.any(CallScope));
      expect(mockApi.fetchFullIndexQuarter).not.toHaveBeenCalled();
      expect(at(records(bag(result.structuredContent).results))).toMatchObject({
        accession_number: 'old',
        cik: apple.cik,
      });
      expect(allText(result)).toContain('CIK 0000320193');
      if (end === '1999-12-31') expect(mockApi.searchFilings).not.toHaveBeenCalled();
      else
        expect(mockApi.searchFilings).toHaveBeenCalledWith(
          expect.objectContaining({
            ciks: [apple.cik],
            query: 'weakness',
            startDate: '2001-01-01',
          }),
          expect.any(CallScope),
        );
    },
  );

  it.each(['ticker:AAPL', '“CIK:320193” revenue', 'NOT (ticker:IBM)', 'cik:bad'])(
    'rejects company beside %s before any request',
    async (query) => {
      const result = await call({ ticker: 'AAPL', query });
      expect(wireError(result).data.reason).toBe('unsupported_entity_scope');
      expect(allText(result)).toContain('company');
      expect(mockApi.resolveCik).not.toHaveBeenCalled();
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    },
  );

  it('does not broaden a missed name or turn an index failure into a miss', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveNameFallback.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValueOnce({ matches: [] }).mockRejectedValueOnce(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Index unavailable', {
        reason: 'sec_unavailable',
      }),
    );
    for (const reason of ['company_not_found', 'sec_unavailable']) {
      const result = await call({ company: 'Unlisted Adviser', forms: ['13F-HR'] });
      expect(wireError(result).data.reason).toBe(reason);
      expect(allText(result)).toContain(reason);
    }
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('lists ambiguous filers and keeps the index count', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [
        { name: 'Green Partners', cik: '0000001000' },
        { name: 'Green Advisers', cik: '0000002000' },
      ],
      total: { value: 12, relation: 'gte' },
    });
    const result = await call({ company: 'Green' });
    expect(wireError(result).data).toMatchObject({
      reason: 'ambiguous_company',
      total_matches: 12,
      total_matches_is_lower_bound: true,
    });
    expect(allText(result)).toContain('0000001000');
    expect(allText(result)).toContain('0000002000');
    expect(allText(result)).toContain('company');
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('keeps a separate company on syntax retries without looking it up', async () => {
    const result = await call({ company: 'Apple Inc.', query: 'a1 OR (b1 c1)' });
    const { data } = wireError(result);
    expect(data).toMatchObject({ reason: 'unsupported_query_syntax', searches: ['a1', 'b1 c1'] });
    expect(bag(data.recovery).hint).toContain('company');
    expect(allText(result)).toContain('company');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  it('refuses an overlong numeric CIK without a search', async () => {
    const result = await call({ cik: '10000000001' });
    expect(wireError(result).data.reason).toBe('invalid_cik');
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('keeps a token on each replacement search without looking it up', async () => {
    const result = await runToolContract(searchFilingsTool, { query: 'ticker:AAPL a1 OR (b1 c1)' });
    expect(wireError(result).data).toMatchObject({
      reason: 'unsupported_query_syntax',
      searches: ['ticker:AAPL a1', 'ticker:AAPL b1 c1'],
    });
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });
});

describe('searchFilingsTool parameter names (#115)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args as never);

  it.each([
    ['filed_after', 'filed_before'],
    ['start_date', 'end_date'],
    ['date_from', 'date_to'],
  ])('bounds the filing date with %s / %s', async (after, before) => {
    const result = await call({
      query: 'material weakness',
      [after]: '2023-01-01',
      [before]: '2023-12-31',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ startDate: '2023-01-01', endDate: '2023-12-31' }),
      expect.any(CallScope),
    );
    expect(result.structuredContent).toMatchObject({ total: 2 });
    expect(blockText(result.content)).toContain('0000320193-23-000106');
  });

  it.each(['forms', 'form_types', 'form_type'])('filters by form with %s', async (key) => {
    const result = await call({ [key]: ['10-K'] });

    expect(result.isError).toBeFalsy();
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ forms: ['10-K'] }),
      expect.any(CallScope),
    );
    expect(blockText(result.content)).toContain('Found 2 filings');
  });

  describe('a lone bound under an alias (#185)', () => {
    // A zone west of Greenwich, where this instant is still the 23rd: the fill reads the UTC day.
    beforeEach(() => {
      vi.stubEnv('TZ', 'America/Los_Angeles');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-24T02:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it.each([
      ['filed_after', { startDate: '2023-01-01', endDate: '2026-10-24' }],
      ['start_date', { startDate: '2023-01-01', endDate: '2026-10-24' }],
      ['date_from', { startDate: '2023-01-01', endDate: '2026-10-24' }],
      ['filed_before', { startDate: '2001-01-01', endDate: '2023-01-01' }],
      ['end_date', { startDate: '2001-01-01', endDate: '2023-01-01' }],
      ['date_to', { startDate: '2001-01-01', endDate: '2023-01-01' }],
    ])('fills the other bound when %s arrives alone', async (key, window) => {
      const result = await call({ query: 'material weakness', [key]: '2023-01-01' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining(window),
        expect.any(CallScope),
      );
      expect(bag(result.structuredContent).effectiveQuery).toBe(
        `material weakness (filed ${window.startDate} to ${window.endDate})`,
      );
    });
  });

  // company_search names its filing count filing_limit; here the count is limit (#212). The
  // alias is rewritten before validation, so it meets limit's own cap and bound.
  describe('filing_limit as an alias of limit (#212)', () => {
    /** `n` one-document filings, one a day from 2026-09-30, in a window of 500 matches. */
    const window = (n: number) =>
      eftsWindow(
        Array.from({ length: n }, (_, i) =>
          documentHit(
            `0001318605-26-${String(i).padStart(6, '0')}:doc${i}.htm`,
            '8-K',
            '8-K',
            null,
            new Date(Date.UTC(2026, 8, 30 - i)).toISOString().slice(0, 10),
          ),
        ),
        500,
      );

    it('returns what the same value under limit returns', async () => {
      const viaLimit = await call({ query: 'material weakness', limit: 1 });
      const viaAlias = await call({ query: 'material weakness', filing_limit: 1 });

      expect(viaAlias.isError).toBeFalsy();
      expect(viaAlias).toEqual(viaLimit);
      expect((viaAlias.structuredContent as SearchContent).results).toHaveLength(1);
      expect(blockText(viaAlias.content)).toContain('[0000320193-23-000106]');
    });

    it('serves a value above the cap at the cap, as limit does', async () => {
      mockApi.searchFilings.mockResolvedValue(window(150));

      const atCap = await call({ query: '"going concern"', limit: 100 });
      const viaAlias = await call({ query: '"going concern"', filing_limit: 101 });

      expect(viaAlias).toEqual(atCap);
      expect(viaAlias.structuredContent).toMatchObject({ cap: 100, shown: 100 });
    });

    it('rejects a value above the bound as limit does, naming the alias', async () => {
      const result = await call({ query: 'material weakness', filing_limit: 1001 });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.input).toEqual({
        aliased: [{ alias: 'filing_limit', target: 'limit' }],
        ignored: [],
      });
      expect(blockText(result.content)).toContain(
        'limit: Too big: expected number to be <=1000. Validated filing_limit as limit.',
      );
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    });

    it('rejects filing_limit beside limit, naming it as an alias of limit', async () => {
      const result = await call({ query: 'material weakness', limit: 10, filing_limit: 10 });

      expect(result.isError).toBe(true);
      expect(blockText(result.content)).toContain('filing_limit is an alias of limit');
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    });
  });

  // A lone string fills the array forms takes, so the singular key reads as one form (#351).
  describe('form_type as an alias of forms (#351)', () => {
    it.each<[string, unknown, string[]]>([
      ['one form', '10-K', ['10-K']],
      ['a list', ['10-K', '8-K'], ['10-K', '8-K']],
    ])('reads %s as forms does', async (_shape, value, forms) => {
      const viaForms = await call({ query: 'material weakness', forms });
      const viaAlias = await call({ query: 'material weakness', form_type: value });

      expect(viaAlias.isError).toBeFalsy();
      expect(viaAlias).toEqual(viaForms);
      expect(mockApi.searchFilings).toHaveBeenLastCalledWith(
        expect.objectContaining({ forms }),
        expect.any(CallScope),
      );
    });

    it('rejects several forms in one string, asking for an array', async () => {
      const result = await call({ query: 'material weakness', form_type: '10-K,10-Q' });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(blockText(result.content)).toContain('Send forms as an array, not a string.');
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    });

    it('rejects form_type beside forms, naming it as an alias of forms', async () => {
      const result = await call({ query: 'material weakness', forms: ['10-K'], form_type: '8-K' });

      expect(result.isError).toBe(true);
      expect(blockText(result.content)).toContain('form_type is an alias of forms');
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    });
  });

  it('still rejects an unrelated unknown key by name', async () => {
    const result = await call({ query: 'material weakness', bogus: true });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('bogus');
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });
});

// The window a call searches: either bound alone is paired by the server (#185).
describe('searchFilingsTool date window (#185)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args as never);
  const allText = (result: Awaited<ReturnType<typeof call>>) =>
    result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  const noEftsHits = () =>
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });

  describe('with both bounds or neither', () => {
    it('sends an explicit pair as given and echoes the query without a window', async () => {
      noEftsHits();
      const result = await call({
        query: '"credit facility"',
        forms: ['8-K'],
        filed_after: '2023-01-01',
        filed_before: '2023-12-31',
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: '2023-01-01', endDate: '2023-12-31' }),
        expect.any(CallScope),
      );
      const structured = bag(result.structuredContent);
      expect(structured.effectiveQuery).toBe('"credit facility"');
      expect(structured.notice).toBe(
        'No filings matched ""credit facility"", forms [8-K], dates 2023-01-01 to 2023-12-31. Broaden the query, remove the form filter, or widen the date range.',
      );
      expect(allText(result)).toContain(String(structured.notice));
    });

    it('searches every date when both bounds are absent or blank', async () => {
      noEftsHits();
      const result = await call({ query: 'zzznomatch', filed_after: '', filed_before: '' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).toHaveBeenCalledTimes(1);
      const structured = bag(result.structuredContent);
      expect(structured.effectiveQuery).toBe('zzznomatch');
      expect(structured.notice).toBe(
        'No filings matched "zzznomatch". Broaden the query, remove the form filter, or widen the date range.',
      );
    });

    it('records an explicit pair on the staged dataframe', async () => {
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_PAIR1_DATES',
        rowCount: 2,
        expiresAt: '2026-11-01T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

      await call({
        query: 'revenue',
        filed_after: '2023-01-01',
        filed_before: '2023-12-31',
        limit: 1,
      });

      expect(registerDataframe.mock.calls[0]![1].queryParams).toMatchObject({
        filed_after: '2023-01-01',
        filed_before: '2023-12-31',
        source: 'efts',
      });
    });

    it('offers starting at 2001-01-01 when an unscoped free-text range reaches past it', async () => {
      const result = await call({
        query: 'material weakness',
        filed_after: '1998-01-01',
        filed_before: '2004-12-31',
      });

      const error = wireError(result);
      expect(error.data.reason).toBe('pre2001_full_text_unscoped');
      expect(String(bag(error.data.recovery).hint)).toContain('start the range at 2001-01-01');
      expect(error.message).toContain('or start the range at 2001-01-01');
    });

    it('offers no 2001-01-01 start when an unscoped free-text range ends before it', async () => {
      const result = await call({
        query: 'revenue',
        filed_after: '1998-01-01',
        filed_before: '1998-12-31',
      });

      const error = wireError(result);
      expect(error.data.reason).toBe('pre2001_full_text_unscoped');
      const hint = String(bag(error.data.recovery).hint);
      expect(hint).toContain('ticker: or cik:');
      expect(hint).not.toContain('2001-01-01');
      expect(error.message).not.toContain('start the range at');
      expect(allText(result)).not.toContain('start the range at');
    });

    it('names the forms filter when it says to drop the text terms, on both surfaces', async () => {
      const dates = { filed_after: '1998-01-01', filed_before: '1998-12-31' };
      const straddling = await call({
        query: 'material weakness',
        ...dates,
        filed_before: '2004-12-31',
      });
      const archiveOnly = await call({ query: 'revenue', ...dates });

      for (const result of [straddling, archiveOnly]) {
        const error = wireError(result);
        const hint = String(bag(error.data.recovery).hint);
        expect(hint).toContain(
          'drop the text terms and browse by form type (forms: ["10-K"]) and date',
        );
        expect(error.message).toContain(
          'drop the text terms and browse by form type (forms: ["10-K"]) and date',
        );
        expect(readCommonMark(allText(result))).toContain(hint);
      }

      // The advice taken literally: text dropped with no forms is still no search; with forms it is one.
      mockApi.fetchFullIndexQuarter.mockResolvedValue([]);
      expect(wireError(await call(dates)).data.reason).toBe('missing_criteria');
      expect((await call({ ...dates, forms: ['10-K'] })).isError).toBeFalsy();
    });

    it('scopes the contract recovery’s 2001-01-01 start to a range that reaches 2001', () => {
      const entry = searchFilingsTool.errors?.find(
        (e) => e.reason === 'pre2001_full_text_unscoped',
      );
      expect(entry?.recovery).toBe(
        'Set company or add ticker: or cik: entity scope to the query, drop the text terms and browse by form type (forms: ["10-K"]) and date, or, for a range that reaches 2001, start the range at 2001-01-01.',
      );
    });

    it('no longer declares invalid_date_range', () => {
      expect(searchFilingsTool.errors?.map((e) => e.reason)).not.toContain('invalid_date_range');
    });
  });

  describe('with one bound', () => {
    // 02:00 UTC on the 24th is still the 23rd west of Greenwich, so the zone is pinned
    // there whatever the host's: the fill reads the UTC day.
    beforeEach(() => {
      vi.stubEnv('TZ', 'America/Los_Angeles');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-24T02:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it('runs a lone filed_after through today (UTC) and discloses the window', async () => {
      const result = await call({
        query: '"credit facility"',
        forms: ['8-K'],
        filed_after: '2026-10-01',
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: '2026-10-01', endDate: '2026-10-24' }),
        expect.any(CallScope),
      );
      const effectiveQuery = String(bag(result.structuredContent).effectiveQuery);
      expect(effectiveQuery).toBe('"credit facility" (filed 2026-10-01 to 2026-10-24)');
      expect(allText(result)).toContain(effectiveQuery);
      expect(bag(result.structuredContent).results).toHaveLength(2);
    });

    it('reads today per call, not once', async () => {
      await call({ query: 'revenue', filed_after: '2026-10-01' });
      vi.setSystemTime(new Date('2026-11-02T12:00:00Z'));
      await call({ query: 'revenue', filed_after: '2026-10-01' });

      expect(mockApi.searchFilings.mock.calls.map(([args]) => args.endDate)).toEqual([
        '2026-10-24',
        '2026-11-02',
      ]);
    });

    it('treats a blank filed_before beside filed_after as absent', async () => {
      await call({ query: 'revenue', filed_after: '2026-10-01', filed_before: '' });

      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: '2026-10-01', endDate: '2026-10-24' }),
        expect.any(CallScope),
      );
    });

    it('labels an entity-scoped and a forms-only browse with the window too', async () => {
      const scoped = await call({ query: 'cik:320193', filed_after: '2026-01-01' });
      const browse = await call({ forms: ['8-K'], filed_before: '2026-06-30' });

      expect(bag(scoped.structuredContent).effectiveQuery).toBe(
        '(entity scope: CIK 0000320193) (filed 2026-01-01 to 2026-10-24)',
      );
      expect(bag(browse.structuredContent).effectiveQuery).toBe(
        '(browse: forms 8-K) (filed 2001-01-01 to 2026-06-30)',
      );
    });

    it('starts a lone filed_before from 2001 on at the full-text floor', async () => {
      const result = await call({ query: 'revenue', filed_before: '2010-12-31' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: '2001-01-01', endDate: '2010-12-31' }),
        expect.any(CallScope),
      );
      expect(bag(result.structuredContent).effectiveQuery).toBe(
        'revenue (filed 2001-01-01 to 2010-12-31)',
      );
    });

    it('searches a lone filed_before of 2001-01-01 as one full-text day, not an archive route', async () => {
      const result = await call({ query: 'revenue', filed_before: '2001-01-01' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: '2001-01-01', endDate: '2001-01-01' }),
        expect.any(CallScope),
      );
      expect(mockApi.fetchFullIndexQuarter).not.toHaveBeenCalled();
      expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    });

    it('browses the full-index from 1993-01-01 for a lone pre-2001 filed_before, newest 8 quarters', async () => {
      mockApi.fetchFullIndexQuarter.mockImplementation(async (year: number, quarter: number) => [
        {
          cik: '0000320193',
          companyName: 'APPLE COMPUTER INC',
          form: '10-K',
          filingDate: `${year}-${String(quarter * 3).padStart(2, '0')}-15`,
          accessionNumber: `IDX-${year}Q${quarter}`,
        },
      ]);

      const result = await call({ forms: ['10-K'], filed_before: '1999-12-31' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
      // 1993 QTR1..1999 QTR4 is 28 quarters; the newest 8 are read, 1999 QTR4 first.
      expect(mockApi.fetchFullIndexQuarter.mock.calls.map(([y, q]) => `${y}Q${q}`)).toEqual([
        '1999Q4',
        '1999Q3',
        '1999Q2',
        '1999Q1',
        '1998Q4',
        '1998Q3',
        '1998Q2',
        '1998Q1',
      ]);
      const structured = bag(result.structuredContent);
      expect(structured.total).toBe(8);
      expect(structured.total_is_exact).toBe(false);
      expect(structured.effectiveQuery).toBe(
        '(pre-2001 archive: full-index browse, forms 10-K, 1993-01-01 to 1999-12-31; quarters read 1998Q1–1999Q4 of 1993Q1–1999Q4)',
      );
      expect(allText(result)).toContain('1993-01-01 to 1999-12-31');
    });

    it('reads the submissions history from 1993-01-01 for a lone pre-2001 filed_before with entity scope', async () => {
      mockApi.getSubmissions.mockResolvedValue(
        submissionsWith([
          { accession: 'SUB-2000', date: '2000-03-01' },
          { accession: 'SUB-1999', date: '1999-06-01' },
          { accession: 'SUB-1993', date: '1993-02-01' },
        ]),
      );

      const result = await call({
        query: 'cik:320193',
        forms: ['10-K'],
        filed_before: '1999-12-31',
      });

      expect(mockApi.searchFilings).not.toHaveBeenCalled();
      expect(mockApi.getSubmissions).toHaveBeenCalledWith('0000320193', expect.any(CallScope));
      const structured = bag(result.structuredContent);
      expect(records(structured.results).map((r) => r.accession_number)).toEqual([
        'SUB-1999',
        'SUB-1993',
      ]);
      expect(records(structured.results).every((r) => r.source === 'submissions')).toBe(true);
      expect(structured.effectiveQuery).toBe(
        '(pre-2001 archive: CIK 0000320193, forms 10-K, 1993-01-01 to 1999-12-31)',
      );
    });

    it('rejects a lone pre-2001 filed_before with unscoped free text, offering no 2001 start', async () => {
      const result = await call({ query: 'revenue', filed_before: '1999-12-31' });

      const error = wireError(result);
      expect(error.data.reason).toBe('pre2001_full_text_unscoped');
      expect(error.message).toContain('1993-01-01..1999-12-31');
      expect(String(bag(error.data.recovery).hint)).not.toContain('2001-01-01');
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    });

    it('splits a lone pre-2001 filed_after at 2001-01-01, matching the pair through today', async () => {
      const arrange = () => {
        mockApi.getSubmissions.mockResolvedValue(
          submissionsWith([
            { accession: 'SUB-2000', date: '2000-05-01' },
            { accession: 'SUB-1998', date: '1998-05-01' },
          ]),
        );
        mockApi.searchFilings.mockResolvedValue(mockEftsResponse);
      };
      arrange();
      const lone = await call({ query: 'cik:320193', forms: ['10-K'], filed_after: '1999-01-01' });
      const loneEfts = mockApi.searchFilings.mock.calls[0]?.[0];
      vi.clearAllMocks();
      arrange();
      const pair = await call({
        query: 'cik:320193',
        forms: ['10-K'],
        filed_after: '1999-01-01',
        filed_before: '2026-10-24',
      });

      expect(loneEfts).toMatchObject({ startDate: '2001-01-01', endDate: '2026-10-24' });
      const loneRows = records(bag(lone.structuredContent).results);
      expect(loneRows.map((r) => r.accession_number)).toEqual([
        '0000320193-23-000106',
        '0000320193-23-000077',
        'SUB-2000',
      ]);
      expect(loneRows).toEqual(records(bag(pair.structuredContent).results));
      expect(bag(lone.structuredContent).total).toBe(bag(pair.structuredContent).total);
      expect(bag(lone.structuredContent).effectiveQuery).toBe(
        '(split at 2001-01-01: CIK 0000320193, forms 10-K, 1999-01-01 to 2026-10-24)',
      );
    });

    it('answers a future lone filed_after with no filings and the no-match notice', async () => {
      noEftsHits();
      const result = await call({ query: 'revenue', filed_after: '2026-11-01' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: '2026-11-01', endDate: '2026-10-24' }),
        expect.any(CallScope),
      );
      const structured = bag(result.structuredContent);
      expect(structured.results).toEqual([]);
      expect(structured.notice).toBe(
        'No filings matched "revenue", dates 2026-11-01 to 2026-10-24. Broaden the query, remove the form filter, or widen the date range.',
      );
      expect(allText(result)).toContain(String(structured.notice));
    });

    it('answers a lone filed_before ahead of the archive with no filings, reading no quarter', async () => {
      const result = await call({ forms: ['10-K'], filed_before: '1992-06-30' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.fetchFullIndexQuarter).not.toHaveBeenCalled();
      const structured = bag(result.structuredContent);
      expect(structured.total).toBe(0);
      expect(String(structured.notice)).toContain('dates 1993-01-01 to 1992-06-30');
    });

    // Each case has the caller's own bound and a filled one, so both recorded fields are tested.
    it.each([
      ['filed_after', '2026-10-01', { filed_after: '2026-10-01', filed_before: '2026-10-24' }],
      ['filed_before', '2010-12-31', { filed_after: '2001-01-01', filed_before: '2010-12-31' }],
    ])(
      'records the filled bounds of a lone %s on the staged dataframe',
      async (key, date, bounds) => {
        const registerDataframe = vi.fn().mockResolvedValue({
          tableName: 'df_LONE1_DATES',
          rowCount: 2,
          expiresAt: '2026-11-01T00:00:00.000Z',
          columnSchema: [],
        });
        vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

        await call({ query: 'revenue', [key]: date, limit: 1 });

        expect(registerDataframe.mock.calls[0]![1].queryParams).toMatchObject({
          ...bounds,
          source: 'efts',
        });
      },
    );

    it('describes both bounds as usable alone', () => {
      const shape = searchFilingsTool.input.shape;
      expect(shape.filed_after.description).toContain('Use alone or with filed_before');
      expect(shape.filed_before.description).toContain('Use alone or with filed_after');
    });
  });

  describe('a full-index browse past its quarter cap names the quarters it read', () => {
    /** One 10-K per quarter, filed mid-quarter, so every quarter read adds a row. */
    const oneFilingPerQuarter = () =>
      mockApi.fetchFullIndexQuarter.mockImplementation(async (year: number, quarter: number) => [
        {
          cik: '0000320193',
          companyName: 'APPLE COMPUTER INC',
          form: '10-K',
          filingDate: `${year}-${String(quarter * 3 - 1).padStart(2, '0')}-15`,
          accessionNumber: `IDX-${year}Q${quarter}`,
        },
      ]);
    const quartersFetched = () =>
      mockApi.fetchFullIndexQuarter.mock.calls.map(([y, q]) => `${y}Q${q}`);

    it('reads every quarter of an 8-quarter range and discloses no cap', async () => {
      oneFilingPerQuarter();
      const result = await call({
        forms: ['10-K'],
        filed_after: '1998-01-01',
        filed_before: '1999-12-31',
      });

      expect(quartersFetched()).toHaveLength(8);
      const structured = bag(result.structuredContent);
      expect(structured.total).toBe(8);
      expect(structured.total_is_exact).toBe(true);
      expect(structured.effectiveQuery).toBe(
        '(pre-2001 archive: full-index browse, forms 10-K, 1998-01-01 to 1999-12-31)',
      );
      expect(structured.notice).toBeUndefined();
      expect(allText(result)).not.toContain('quarters');
    });

    it('states the quarters read and the range end that reaches the older ones, on both surfaces', async () => {
      oneFilingPerQuarter();
      const result = await call({ forms: ['10-K'], filed_before: '1999-12-31' });

      const structured = bag(result.structuredContent);
      expect(structured.total_is_exact).toBe(false);
      expect(structured.effectiveQuery).toBe(
        '(pre-2001 archive: full-index browse, forms 10-K, 1993-01-01 to 1999-12-31; quarters read 1998Q1–1999Q4 of 1993Q1–1999Q4)',
      );
      const quarterNote =
        'The full-index browse read the newest 8 of the 28 quarters in range, 1998Q1–1999Q4; end the range at 1997-12-31 to read the older ones.';
      expect(String(structured.notice)).toContain(quarterNote);
      const text = allText(result);
      expect(text).toContain(String(structured.effectiveQuery));
      expect(text).toContain(quarterNote);
    });

    it('walks older quarters by ending each range where the last one says, to the archive start', async () => {
      oneFilingPerQuarter();
      const walk: Array<{ fetched: string[]; effectiveQuery: unknown; notice: unknown }> = [];
      let filedBefore: string | undefined = '1997-12-31';
      while (filedBefore && walk.length < 5) {
        mockApi.fetchFullIndexQuarter.mockClear();
        const structured = bag(
          (await call({ forms: ['10-K'], filed_before: filedBefore })).structuredContent,
        );
        walk.push({
          fetched: quartersFetched(),
          effectiveQuery: structured.effectiveQuery,
          notice: structured.notice,
        });
        filedBefore = /end the range at (\d{4}-\d{2}-\d{2})/.exec(String(structured.notice))?.[1];
      }

      expect(walk.map((step) => [step.fetched[0], step.fetched.at(-1)])).toEqual([
        ['1997Q4', '1996Q1'],
        ['1995Q4', '1994Q1'],
        ['1993Q4', '1993Q1'],
      ]);
      expect(walk.map((step) => step.effectiveQuery)).toEqual([
        '(pre-2001 archive: full-index browse, forms 10-K, 1993-01-01 to 1997-12-31; quarters read 1996Q1–1997Q4 of 1993Q1–1997Q4)',
        '(pre-2001 archive: full-index browse, forms 10-K, 1993-01-01 to 1995-12-31; quarters read 1994Q1–1995Q4 of 1993Q1–1995Q4)',
        '(pre-2001 archive: full-index browse, forms 10-K, 1993-01-01 to 1993-12-31)',
      ]);
      expect(String(walk[1]?.notice)).toContain(
        'read the newest 8 of the 12 quarters in range, 1994Q1–1995Q4; end the range at 1993-12-31',
      );
      expect(walk[2]?.notice).toBeUndefined();
    });

    it('counts quarters from a mid-quarter filed_after', async () => {
      oneFilingPerQuarter();
      const result = await call({
        forms: ['10-K'],
        filed_after: '1995-05-10',
        filed_before: '1999-12-31',
      });

      const structured = bag(result.structuredContent);
      expect(structured.effectiveQuery).toBe(
        '(pre-2001 archive: full-index browse, forms 10-K, 1995-05-10 to 1999-12-31; quarters read 1998Q1–1999Q4 of 1995Q2–1999Q4)',
      );
      expect(String(structured.notice)).toContain(
        'the newest 8 of the 19 quarters in range, 1998Q1–1999Q4; end the range at 1997-12-31',
      );
    });

    it('names the archive quarters read on a range split at 2001-01-01', async () => {
      oneFilingPerQuarter();
      const result = await call({
        forms: ['10-K'],
        filed_after: '1993-01-01',
        filed_before: '2003-12-31',
      });

      expect(quartersFetched()).toEqual([
        '2000Q4',
        '2000Q3',
        '2000Q2',
        '2000Q1',
        '1999Q4',
        '1999Q3',
        '1999Q2',
        '1999Q1',
      ]);
      const structured = bag(result.structuredContent);
      expect(structured.effectiveQuery).toBe(
        '(split at 2001-01-01: full-index browse, forms 10-K, 1993-01-01 to 2003-12-31; quarters read 1999Q1–2000Q4 of 1993Q1–2000Q4)',
      );
      const quarterNote =
        'The full-index browse read the newest 8 of the 32 quarters in range, 1999Q1–2000Q4; end the range at 1998-12-31 to read the older ones.';
      expect(String(structured.notice)).toContain(quarterNote);
      expect(allText(result)).toContain(quarterNote);
    });

    it('says which quarters were read when they held no match', async () => {
      mockApi.fetchFullIndexQuarter.mockResolvedValue([]);
      const result = await call({ forms: ['10-K'], filed_before: '1999-12-31' });

      const structured = bag(result.structuredContent);
      expect(structured.total).toBe(0);
      expect(structured.notice).toBe(
        'No filings matched forms [10-K], dates 1993-01-01 to 1999-12-31. Served from the quarterly EDGAR full-index — full-text search covers 2001-present only. The full-index browse read the newest 8 of the 28 quarters in range, 1998Q1–1999Q4; end the range at 1997-12-31 to read the older ones.',
      );
      expect(allText(result)).toContain(String(structured.notice));
    });

    it('keeps the quarters read in the notice for an offset past the rows', async () => {
      oneFilingPerQuarter();
      const result = await call({ forms: ['10-K'], filed_before: '1999-12-31', offset: 50 });

      const structured = bag(result.structuredContent);
      expect(structured.results).toEqual([]);
      expect(String(structured.notice)).toContain('Offset (50) exceeds the 8 filings');
      expect(String(structured.notice)).toContain(
        '1998Q1–1999Q4; end the range at 1997-12-31 to read the older ones.',
      );
    });
  });

  describe('pre-1993 full-index floor clamping (#299)', () => {
    const oneFilingPerQuarter = () =>
      mockApi.fetchFullIndexQuarter.mockImplementation(async (year: number, quarter: number) => [
        {
          cik: '0000320193',
          companyName: 'APPLE COMPUTER INC',
          form: '10-K',
          filingDate: `${year}-${String(quarter * 3 - 1).padStart(2, '0')}-15`,
          accessionNumber: `IDX-${year}Q${quarter}`,
        },
      ]);
    const quartersFetched = () =>
      mockApi.fetchFullIndexQuarter.mock.calls.map(([y, q]) => `${y}Q${q}`);
    const FLOOR_NOTICE =
      'EDGAR full-index archives start on 1993-01-01; dates before 1993-01-01 were not scanned.';

    it('clamps 1992-01-01..1993-12-31 to 1993Q4–1993Q1 and emits the floor notice on both surfaces', async () => {
      oneFilingPerQuarter();
      const result = await call({
        forms: ['10-K'],
        filed_after: '1992-01-01',
        filed_before: '1993-12-31',
      });

      expect(result.isError).toBeFalsy();
      expect(quartersFetched()).toEqual(['1993Q4', '1993Q3', '1993Q2', '1993Q1']);
      const structured = bag(result.structuredContent);
      expect(structured.total).toBe(4);
      expect(structured.total_is_exact).toBe(true);
      expect(structured.truncated).toBeUndefined();
      expect(String(structured.notice)).toContain(FLOOR_NOTICE);
      expect(allText(result)).toContain('Found 4 filings (exact)');
      expect(allText(result)).toContain(FLOOR_NOTICE);
    });

    it('sends zero quarter requests for 1991-01-01..1992-12-31, returning 0 exact filings with the floor notice', async () => {
      oneFilingPerQuarter();
      const result = await call({
        forms: ['10-K'],
        filed_after: '1991-01-01',
        filed_before: '1992-12-31',
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.fetchFullIndexQuarter).not.toHaveBeenCalled();
      const structured = bag(result.structuredContent);
      expect(structured.total).toBe(0);
      expect(structured.total_is_exact).toBe(true);
      expect(structured.results).toEqual([]);
      expect(String(structured.notice)).toContain(FLOOR_NOTICE);
      expect(allText(result)).toContain('Found 0 filings (exact)');
      expect(allText(result)).toContain(FLOOR_NOTICE);
    });

    it('does not count nonexistent pre-1993 quarters toward FULL_INDEX_QUARTER_SCAN_CAP', async () => {
      oneFilingPerQuarter();
      // 1990..1994 spans 20 calendar quarters, but only 8 exist (1993Q1..1994Q4) — must not cap.
      const result = await call({
        forms: ['10-K'],
        filed_after: '1990-01-01',
        filed_before: '1994-12-31',
      });

      expect(quartersFetched()).toEqual([
        '1994Q4',
        '1994Q3',
        '1994Q2',
        '1994Q1',
        '1993Q4',
        '1993Q3',
        '1993Q2',
        '1993Q1',
      ]);
      const structured = bag(result.structuredContent);
      expect(structured.total).toBe(8);
      expect(structured.total_is_exact).toBe(true);
      expect(structured.truncated).toBeUndefined();
      expect(String(structured.notice)).toContain(FLOOR_NOTICE);
      expect(String(structured.notice)).not.toContain('newest 8');
    });

    it('counts only 1993+ quarters when a pre-1993 range still exceeds the quarter cap', async () => {
      oneFilingPerQuarter();
      // 1990..1995 has 12 real quarters (1993Q1..1995Q4), capped at 8 (1994Q1..1995Q4).
      const result = await call({
        forms: ['10-K'],
        filed_after: '1990-01-01',
        filed_before: '1995-12-31',
      });

      expect(quartersFetched()).toHaveLength(8);
      expect(quartersFetched()[0]).toBe('1995Q4');
      expect(quartersFetched().at(-1)).toBe('1994Q1');
      const structured = bag(result.structuredContent);
      expect(structured.total_is_exact).toBe(false);
      expect(structured.effectiveQuery).toBe(
        '(pre-2001 archive: full-index browse, forms 10-K, 1990-01-01 to 1995-12-31; quarters read 1994Q1–1995Q4 of 1993Q1–1995Q4)',
      );
      expect(String(structured.notice)).toContain(FLOOR_NOTICE);
      expect(String(structured.notice)).toContain(
        'The full-index browse read the newest 8 of the 12 quarters in range, 1994Q1–1995Q4; end the range at 1993-12-31 to read the older ones.',
      );
    });

    it('keeps the floor notice when offset exceeds assembled rows', async () => {
      oneFilingPerQuarter();
      const result = await call({
        forms: ['10-K'],
        filed_after: '1992-01-01',
        filed_before: '1993-03-31',
        offset: 10,
      });

      expect(quartersFetched()).toEqual(['1993Q1']);
      const structured = bag(result.structuredContent);
      expect(structured.results).toEqual([]);
      expect(String(structured.notice)).toContain('Offset (10) exceeds the 1 filings');
      expect(String(structured.notice)).toContain(FLOOR_NOTICE);
    });
  });
});

// Wiring only, in both clamp modes: the calendar and window rules are tabled in
// tests/mcp-server/tools/filing-dates.test.ts. A window this tool fills stays a zero-match
// result (#185, above); only bounds the caller sent are judged (#272).
describe('searchFilingsTool — impossible dates and inverted windows (#272)', () => {
  const modes = [
    ['clamps on', searchFilingsTool],
    ['clamps off', createSearchFilingsTool({ clampOversizedLimits: false })],
  ] as const;

  it.each(modes)('%s: fails month 13 before any request', async (_mode, definition) => {
    const result = await runToolContract(definition, { forms: ['8-K'], filed_after: '2026-13-01' });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    expect(blockText(result.content)).toContain('filed_after: 2026-13-01 is not a calendar date');
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it.each(modes)(
    '%s: fails an inverted window with one issue naming both, sending nothing',
    async (_mode, definition) => {
      const result = await runToolContract(definition, {
        forms: ['8-K'],
        filed_after: '2026-11-01',
        filed_before: '2026-10-01',
      });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.issues).toEqual([
        expect.objectContaining({
          path: ['filed_after'],
          message: '2026-11-01 is after filed_before 2026-10-01; swap the bounds',
        }),
      ]);
      expect(blockText(result.content)).toContain(
        'filed_after: 2026-11-01 is after filed_before 2026-10-01',
      );
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    },
  );
});

// Every route reads the one normalized form list (#194). The value table lives in
// tests/mcp-server/tools/form-filter.test.ts; these cases prove each route's wiring.
describe('searchFilingsTool form filter (#194)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args as never);
  const allText = (result: Awaited<ReturnType<typeof call>>) =>
    result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  const apiCalls = () => Object.values(mockApi).reduce((n, fn) => n + fn.mock.calls.length, 0);
  /** Two calls' answers on both surfaces, and the SEC requests each one made. */
  const sameAnswer = async (a: Record<string, unknown>, b: Record<string, unknown>) => {
    mockApi.searchFilings.mockClear();
    const first = await call(a);
    const firstRequests = mockApi.searchFilings.mock.calls.map(([params]) => params);
    mockApi.searchFilings.mockClear();
    const second = await call(b);
    const secondRequests = mockApi.searchFilings.mock.calls.map(([params]) => params);
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toEqual(second.structuredContent);
    expect(first.content).toEqual(second.content);
    expect(firstRequests).toEqual(secondRequests);
    return bag(first.structuredContent);
  };
  const recent = { filed_after: '2026-10-01', filed_before: '2026-10-02' };
  const pre2001 = { filed_after: '1996-11-01', filed_before: '1996-11-01' };
  const indexEntry = (accessionNumber: string, form: string) => ({
    cik: accessionNumber.slice(0, 10),
    companyName: 'SOME FILER INC',
    form,
    filingDate: '1996-11-01',
    accessionNumber,
  });
  const fullIndexRows = (...more: ReturnType<typeof indexEntry>[]) =>
    mockApi.fetchFullIndexQuarter.mockResolvedValue([
      indexEntry('0000320193-96-000023', '10-K'),
      indexEntry('0000002488-96-000040', '10-Q'),
      ...more,
    ]);

  it.each([
    ['an empty element', [''], recent],
    ['a whitespace-only element', ['   '], recent],
    ['an empty element on a pre-2001 range', [''], pre2001],
  ])('rejects %s alone as missing_criteria before reaching SEC', async (_, forms, dates) => {
    const result = await call({ forms, ...dates });

    expect(wireError(result).data.reason).toBe('missing_criteria');
    expect(readCommonMark(allText(result))).toContain(
      'A company, full-text query or forms filter is required',
    );
    expect(apiCalls()).toBe(0);
  });

  describe('from 2001 on', () => {
    it('searches a query beside a blank element without a form filter', async () => {
      const structured = await sameAnswer(
        { query: 'material weakness', forms: [''], ...recent },
        { query: 'material weakness', ...recent },
      );
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'material weakness', forms: undefined }),
        expect.any(CallScope),
      );
      expect(structured.effectiveQuery).toBe('material weakness');
    });

    it('filters on the named form alone and labels the browse with it', async () => {
      const structured = await sameAnswer(
        { forms: ['', '10-K'], ...recent },
        { forms: ['10-K'], ...recent },
      );
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ forms: ['10-K'] }),
        expect.any(CallScope),
      );
      expect(structured.effectiveQuery).toBe('(browse: forms 10-K)');
      expect(readCommonMark(allText(await call({ forms: ['', '10-K'], ...recent })))).toContain(
        '(browse: forms 10-K)',
      );
    });

    it.each([[[' 10-K ']], [['10-k']]])('sends %j to EDGAR as 10-K', async (forms) => {
      await sameAnswer({ forms, ...recent }, { forms: ['10-K'], ...recent });
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ forms: ['10-K'] }),
        expect.any(CallScope),
      );
    });

    it('names only the normalized forms when nothing matched', async () => {
      mockApi.searchFilings.mockResolvedValue({
        ...mockEftsResponse,
        hits: { total: { value: 0, relation: 'eq' }, hits: [] },
      });
      const result = await call({ forms: ['', ' 8-k '], ...recent });

      const notice = String(bag(result.structuredContent).notice);
      expect(notice).toBe(
        'No filings matched forms [8-K], dates 2026-10-01 to 2026-10-02. Broaden the query, remove the form filter, or widen the date range.',
      );
      expect(readCommonMark(allText(result))).toContain(notice);
    });

    it('escapes the forms inside the authored no-match notice', async () => {
      mockApi.searchFilings.mockResolvedValue({
        ...mockEftsResponse,
        hits: { total: { value: 0, relation: 'eq' }, hits: [] },
      });
      const result = await call({ forms: ['*8-k*'], ...recent });

      expect(readCommonMark(allText(result))).toContain(
        'No filings matched forms [*8-K*], dates 2026-10-01 to 2026-10-02.',
      );
    });

    it('stages the dataframe with the normalized forms', async () => {
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_FORMS_EFTS1',
        rowCount: 2,
        expiresAt: '2026-10-25T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

      await call({ query: 'material weakness', forms: [' 10-k', ''], ...recent, limit: 1 });

      expect(registerDataframe.mock.calls[0]?.[1].queryParams.forms).toEqual(['10-K']);
    });
  });

  describe('before 2001', () => {
    it.each([[[' 10-K ']], [['10-k']], [['', '10-K']]])(
      'matches the full-index browse on %j as on 10-K',
      async (forms) => {
        fullIndexRows();
        const structured = await sameAnswer({ forms, ...pre2001 }, { forms: ['10-K'], ...pre2001 });
        expect(structured.total).toBe(1);
        expect(structured.effectiveQuery).toBe(
          '(pre-2001 archive: full-index browse, forms 10-K, 1996-11-01 to 1996-11-01)',
        );
      },
    );

    it('names only the normalized forms when the full-index matched nothing', async () => {
      mockApi.fetchFullIndexQuarter.mockResolvedValue([]);
      const result = await call({ forms: ['  ', 's-1'], ...pre2001 });

      const notice = String(bag(result.structuredContent).notice);
      expect(notice).toContain('No filings matched forms [S-1], dates 1996-11-01 to 1996-11-01.');
      expect(readCommonMark(allText(result))).toContain(notice);
    });

    it('escapes the forms inside the authored full-index no-match notice', async () => {
      mockApi.fetchFullIndexQuarter.mockResolvedValue([]);
      const result = await call({ forms: ['*s-1*'], ...pre2001 });

      expect(readCommonMark(allText(result))).toContain(
        'No filings matched forms [*S-1*], dates 1996-11-01 to 1996-11-01.',
      );
    });

    it('stages the full-index dataframe with the normalized forms', async () => {
      fullIndexRows(indexEntry('0000002488-96-000041', '10-K'));
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_FORMS_IDX01',
        rowCount: 2,
        expiresAt: '2026-10-25T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

      await call({ forms: ['10-k ', ''], ...pre2001, limit: 1 });

      expect(registerDataframe.mock.calls[0]?.[1].queryParams.forms).toEqual(['10-K']);
    });

    it('returns a cik: history with a blank element what it returns without forms', async () => {
      mockApi.getSubmissions.mockResolvedValue(
        submissionsWith([
          { accession: 'SUB-1996-10K', date: '1996-12-13', form: '10-K' },
          { accession: 'SUB-1996-10Q', date: '1996-08-09', form: '10-Q' },
        ]),
      );
      const scope = { query: 'cik:320193', filed_after: '1996-01-01', filed_before: '1996-12-31' };

      const structured = await sameAnswer({ ...scope, forms: [''] }, scope);
      expect(structured.total).toBe(2);
      expect(structured.effectiveQuery).toBe(
        '(pre-2001 archive: CIK 0000320193, 1996-01-01 to 1996-12-31)',
      );
    });

    it('matches a cik: history on a padded form as on 10-K', async () => {
      mockApi.getSubmissions.mockResolvedValue(
        submissionsWith([
          { accession: 'SUB-1996-10K', date: '1996-12-13', form: '10-K' },
          { accession: 'SUB-1996-10Q', date: '1996-08-09', form: '10-Q' },
        ]),
      );
      const scope = { query: 'cik:320193', filed_after: '1996-01-01', filed_before: '1996-12-31' };

      const structured = await sameAnswer(
        { ...scope, forms: [' 10-K '] },
        { ...scope, forms: ['10-K'] },
      );
      expect(structured.total).toBe(1);
    });
  });

  it('sends the normalized forms to both sides of a range crossing 2001-01-01', async () => {
    fullIndexRows();
    const range = { filed_after: '1996-11-01', filed_before: '2001-01-31' };

    await sameAnswer({ forms: [' 10-k', ''], ...range }, { forms: ['10-K'], ...range });
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ forms: ['10-K'], startDate: '2001-01-01' }),
      expect.any(CallScope),
    );
  });
});

/** One document as EDGAR full-text search indexes it; `score` is its rank for the query's terms. */
type CorpusDocument = { id: string; form: string; date: string; score?: number };

/**
 * EDGAR full-text search over `corpus`, reading `forms` as it was measured to (#286): a
 * listed base form matches by root form, its amendments included; a listed `/A` form
 * matches by exact form; and a list naming both kinds requires both. A search with terms
 * matches the scored documents, ranked by score; a browse matches every document, newest
 * first and unscored. It answers up to 100 documents from `from`, whatever `size` asks.
 */
function fakeEfts(corpus: readonly CorpusDocument[]) {
  return vi.fn(
    async (params: {
      query?: string;
      forms?: string[];
      startDate?: string;
      endDate?: string;
      from?: number;
    }) => {
      const bases = params.forms?.filter((form) => !form.endsWith('/A')) ?? [];
      const amendments = params.forms?.filter((form) => form.endsWith('/A')) ?? [];
      const rootOf = (form: string) => form.replace(/\/A$/, '');
      const { startDate = '0000', endDate = '9999' } = params;
      const matched = corpus
        .filter((doc) => !params.query || doc.score !== undefined)
        .filter((doc) => bases.length === 0 || bases.includes(rootOf(doc.form)))
        .filter((doc) => amendments.length === 0 || amendments.includes(doc.form))
        .filter((doc) => doc.date >= startDate && doc.date <= endDate)
        .sort((a, b) =>
          params.query ? (b.score ?? 0) - (a.score ?? 0) : b.date.localeCompare(a.date),
        );
      const from = params.from ?? 0;
      return {
        hits: {
          total: { value: matched.length, relation: 'eq' },
          hits: matched.slice(from, from + 100).map((doc) => ({
            _id: doc.id,
            _score: params.query ? (doc.score ?? null) : null,
            _source: {
              adsh: doc.id.split(':')[0] ?? '',
              form: doc.form,
              root_forms: [rootOf(doc.form)],
              file_date: doc.date,
              file_type: doc.form,
              display_names: ['SOUTHWEST AIRLINES CO  (LUV)  (CIK 0000092380)'],
              ciks: ['0000092380'],
            },
          })),
        },
        query: { from, size: 100, query: params.query ?? '' },
      };
    },
  );
}

/** Southwest Airlines' filings (CIK 92380) as EDGAR full-text search answers for them. */
const LUV_CORPUS: CorpusDocument[] = [
  { id: '0000092380-24-000174:luv-20241205.htm', form: '8-K', date: '2024-12-05' },
  { id: '0001193125-24-253187:d864896d8ka.htm', form: '8-K/A', date: '2024-11-07' },
  { id: '0001193125-24-243459:d861396d8k.htm', form: '8-K', date: '2024-10-25' },
  { id: '0000092380-24-000027:luv-20231231.htm', form: '10-K', date: '2024-02-06' },
  { id: '0000092380-24-000026:luv-20240206.htm', form: '8-K', date: '2024-02-06' },
  { id: '0000950134-02-000776:d93658e10-k.txt', form: '10-K', date: '2002-02-04' },
  { id: '0000950134-01-000502:d83557e10-k.txt', form: '10-K', date: '2001-01-26' },
  // Elliott's Schedule 13D and its amendment, each document scored as EDGAR scores it for "Elliott".
  ...(
    [
      ['0000902664-24-005096:p24-2596exhibit995.htm', 'SC 13D/A', 12.144981],
      ['0000902664-24-005096:p24-2596exhibit994.htm', 'SC 13D/A', 12.043178],
      ['0000902664-24-005096:p24-2596sc13da.htm', 'SC 13D/A', 11.89025],
      ['0000902664-24-004970:p24-2469sc13d.htm', 'SC 13D', 11.803476],
      ['0000902664-24-005096:p24-2596exhibit996.htm', 'SC 13D/A', 11.778015],
      ['0000902664-24-004970:exhibit992.htm', 'SC 13D', 11.517505],
      ['0000902664-24-004970:exhibit991.htm', 'SC 13D', 10.552174],
      ['0000902664-24-005096:p24-2596exhibit993.htm', 'SC 13D/A', 9.296403],
    ] as const
  ).map(([id, form, score]) => ({
    id,
    form,
    date: form === 'SC 13D' ? '2024-08-05' : '2024-08-13',
    score,
  })),
];

/** A listed base form beside an `/A` form, on every full-text route (#286). */
describe('searchFilingsTool — a form listed beside an amendment (#286)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args as never);
  const out = (result: Awaited<ReturnType<typeof call>>) =>
    result.structuredContent as SearchContent;
  const accessions = (result: Awaited<ReturnType<typeof call>>) =>
    out(result).results.map((r) => r.accession_number);
  /** The `forms` of each full-text request, in the order they were sent. */
  const sentForms = () => mockApi.searchFilings.mock.calls.map(([params]) => params.forms);
  const luv2024 = { query: 'cik:92380', filed_after: '2024-01-01', filed_before: '2024-12-31' };
  const luvSubmissions = (filings: Array<{ accession: string; date: string; form?: string }>) =>
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(filings, 'SOUTHWEST AIRLINES CO'));

  beforeEach(() => {
    mockApi.searchFilings.mockImplementation(fakeEfts(LUV_CORPUS));
  });

  describe('a list of one kind', () => {
    it('sends an /A form listed alone as listed, and gets amendments only', async () => {
      const result = await call({ ...luv2024, forms: ['8-K/A'] });

      expect(sentForms()).toEqual([['8-K/A']]);
      expect(accessions(result)).toEqual(['0001193125-24-253187']);
      expect(out(result)).toMatchObject({ total: 1, total_is_exact: true });
    });

    it('sends base forms in one request, each matching its amendments', async () => {
      const result = await call({ ...luv2024, forms: ['10-K', '8-K'] });

      expect(sentForms()).toEqual([['10-K', '8-K']]);
      expect(out(result).form_distribution).toEqual({ '8-K': 3, '8-K/A': 1, '10-K': 1 });
      expect(out(result)).toMatchObject({ total: 5, total_is_exact: true });
    });

    it('sends /A forms in one request', async () => {
      const result = await call({ ...luv2024, forms: ['10-K/A', '8-K/A'] });

      expect(sentForms()).toEqual([['10-K/A', '8-K/A']]);
      expect(accessions(result)).toEqual(['0001193125-24-253187']);
    });
  });

  describe('before 2001, where the archives read the list as either form', () => {
    it('returns the 10-K and the 10-K/A of an entity history', async () => {
      luvSubmissions([
        { accession: 'SUB-1999-10KA', date: '1999-06-01', form: '10-K/A' },
        { accession: 'SUB-1999-10Q', date: '1999-05-01', form: '10-Q' },
        { accession: 'SUB-1999-10K', date: '1999-03-26', form: '10-K' },
      ]);

      const result = await call({
        query: 'cik:92380',
        forms: ['10-K', '10-K/A'],
        filed_after: '1999-01-01',
        filed_before: '2000-12-31',
      });

      expect(accessions(result)).toEqual(['SUB-1999-10KA', 'SUB-1999-10K']);
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    });

    it('returns the 10-K and the 10-K/A of a full-index browse', async () => {
      mockApi.fetchFullIndexQuarter.mockResolvedValue(
        [
          ['IDX-10K', '10-K'],
          ['IDX-10KA', '10-K/A'],
          ['IDX-10Q', '10-Q'],
        ].map(([accessionNumber, form]) => ({
          cik: '0000092380',
          companyName: 'SOUTHWEST AIRLINES CO',
          form,
          filingDate: '1996-11-01',
          accessionNumber,
        })),
      );

      const result = await call({
        forms: ['10-K/A', '10-K'],
        filed_after: '1996-11-01',
        filed_before: '1996-11-01',
      });

      expect(accessions(result)).toEqual(['IDX-10K', 'IDX-10KA']);
    });
  });

  describe('a base form beside its own amendment', () => {
    it.each([
      [['10-K', '10-K/A']],
      [['10-K/A', '10-K']],
      [[' 10-k ', '10-k/a']],
      [['10-K', '10-K/A', '10-K']],
    ])('answers %j as ["10-K"] does, in one request for 10-K', async (forms) => {
      const listed = await call({ ...luv2024, forms });
      const listedForms = sentForms();
      mockApi.searchFilings.mockClear();
      const alone = await call({ ...luv2024, forms: ['10-K'] });

      expect(listedForms).toEqual([['10-K']]);
      expect(listed.structuredContent).toEqual(alone.structuredContent);
      expect(listed.content).toEqual(alone.content);
      expect(accessions(listed)).toEqual(['0000092380-24-000027']);
      expect(out(listed)).toMatchObject({ total: 1, total_is_exact: true });
    });

    it('labels a forms browse with the forms it searched, on both surfaces', async () => {
      const result = await call({
        forms: ['10-K', '10-K/A'],
        filed_after: '2024-01-01',
        filed_before: '2024-12-31',
      });

      expect(bag(result.structuredContent).effectiveQuery).toBe('(browse: forms 10-K)');
      expect(readCommonMark(allText(result))).toContain('(browse: forms 10-K)');
    });

    it('returns both of Elliott’s schedules for ["SC 13D", "SC 13D/A"]', async () => {
      const result = await call({
        query: 'Elliott cik:92380',
        forms: ['SC 13D', 'SC 13D/A'],
        filed_after: '2024-06-01',
        filed_before: '2024-08-13',
      });

      expect(sentForms()).toEqual([['SC 13D']]);
      expect(accessions(result)).toEqual(['0000902664-24-005096', '0000902664-24-004970']);
      expect(out(result)).toMatchObject({ total: 2, total_is_exact: true, total_documents: 8 });
    });

    it('returns every 10-K of a range crossing 2001-01-01', async () => {
      luvSubmissions([
        { accession: '0000950134-00-002530', date: '2000-03-28' },
        { accession: '0000950134-99-002046', date: '1999-03-26' },
      ]);

      const result = await call({
        query: 'cik:92380',
        forms: ['10-K', '10-K/A'],
        filed_after: '1999-01-01',
        filed_before: '2002-12-31',
      });

      expect(sentForms()).toEqual([['10-K']]);
      expect(out(result).results.map((r) => [r.filing_date, r.source])).toEqual([
        ['2002-02-04', 'efts'],
        ['2001-01-26', 'efts'],
        ['2000-03-28', 'submissions'],
        ['1999-03-26', 'submissions'],
      ]);
      expect(out(result)).toMatchObject({ total: 4, total_is_exact: true, total_documents: 2 });
    });
  });

  describe('base forms beside an /A form whose base is not listed', () => {
    const split =
      'searched apart, since EDGAR full-text search cannot match base forms and /A forms in one request';

    it.each([[['10-K', '8-K/A']], [['8-K/A', '10-K/A', '10-K']]])(
      'searches %j as 10-K and 8-K/A apart and returns both',
      async (forms) => {
        const result = await call({ ...luv2024, forms });

        expect(sentForms()).toEqual([['10-K'], ['8-K/A']]);
        expect(out(result).results.map((r) => [r.form, r.filing_date])).toEqual([
          ['8-K/A', '2024-11-07'],
          ['10-K', '2024-02-06'],
        ]);
        expect(out(result)).toMatchObject({ total: 2, total_is_exact: true, total_documents: 2 });
        expect(out(result).form_distribution).toEqual({ '8-K/A': 1, '10-K': 1 });
        const text = blockText(result.content);
        expect(text).toContain('Found 2 filings (exact)');
        expect(text).toContain('[0001193125-24-253187]');
        expect(text).toContain('[0000092380-24-000027]');
      },
    );

    it('labels the browse with both groups', async () => {
      const result = await call({
        forms: ['8-K/A', '10-K'],
        filed_after: '2024-01-01',
        filed_before: '2024-12-31',
      });

      expect(bag(result.structuredContent).effectiveQuery).toBe('(browse: forms 10-K, 8-K/A)');
    });

    it('searches each group apart on the 2001-onward side of a range crossing 2001-01-01', async () => {
      luvSubmissions([
        { accession: 'SUB-2000-8KA', date: '2000-05-01', form: '8-K/A' },
        { accession: 'SUB-2000-8K', date: '2000-04-01', form: '8-K' },
        { accession: 'SUB-1999-10K', date: '1999-03-26', form: '10-K' },
      ]);

      const result = await call({
        query: 'cik:92380',
        forms: ['10-K', '8-K/A'],
        filed_after: '1999-01-01',
        filed_before: '2024-12-31',
      });

      expect(sentForms()).toEqual([['10-K'], ['8-K/A']]);
      expect(out(result).results.map((r) => [r.form, r.filing_date, r.source])).toEqual([
        ['8-K/A', '2024-11-07', 'efts'],
        ['10-K', '2024-02-06', 'efts'],
        ['10-K', '2002-02-04', 'efts'],
        ['10-K', '2001-01-26', 'efts'],
        ['8-K/A', '2000-05-01', 'submissions'],
        ['10-K', '1999-03-26', 'submissions'],
      ]);
      expect(out(result)).toMatchObject({ total: 6, total_is_exact: true, total_documents: 4 });
    });

    /** Four filings, one document each, scored for "tariff": two per group, plus an 8-K neither group matches. */
    const scored: CorpusDocument[] = [
      { id: '0000000001-24-000001:a.htm', form: '10-K', date: '2024-02-01', score: 9 },
      { id: '0000000002-24-000001:b.htm', form: '8-K/A', date: '2024-03-01', score: 7 },
      { id: '0000000003-24-000001:c.htm', form: '10-K/A', date: '2024-04-01', score: 5 },
      { id: '0000000004-24-000001:d.htm', form: '8-K/A', date: '2024-05-01', score: 3 },
      { id: '0000000005-24-000001:e.htm', form: '8-K', date: '2024-06-01', score: 8 },
    ];
    const ranked = ['0000000001', '0000000002', '0000000003', '0000000004'].map(
      (cik) => `${cik}-24-000001`,
    );

    it('interleaves the two searches by score under sort=relevance, each fetched from 0', async () => {
      mockApi.searchFilings.mockImplementation(fakeEfts(scored));

      const result = await call({
        query: 'tariff',
        forms: ['10-K', '8-K/A'],
        sort: 'relevance',
        limit: 3,
      });

      expect(mockApi.searchFilings.mock.calls.map(([p]) => [p.forms, p.from, p.size])).toEqual([
        [['10-K'], 0, 100],
        [['8-K/A'], 0, 100],
      ]);
      expect(accessions(result)).toEqual(ranked.slice(0, 3));
      expect(out(result)).toMatchObject({ total: 4, total_is_exact: true, next_offset: 3 });
      expect(out(result).notice).toBe('Page on with offset 3.');
    });

    it.each([
      ['a relevance browse, newest first', { sort: 'relevance' }, [...ranked].reverse()],
      ['a date sort, oldest first', { sort: 'filing_date_asc', query: 'tariff' }, ranked],
    ])('orders %s', async (_label, args, expected) => {
      mockApi.searchFilings.mockImplementation(fakeEfts(scored));

      const result = await call({ forms: ['10-K', '8-K/A'], ...args });

      expect(accessions(result)).toEqual(expected);
    });

    /** `n` one-document 10-K filings, newest first, beside one 8-K/A. */
    const manyTenKs = (n: number, score?: number): CorpusDocument[] => [
      ...Array.from({ length: n }, (_, i) => ({
        id: `0000000001-24-${String(i).padStart(6, '0')}:k.htm`,
        form: '10-K',
        date: new Date(Date.UTC(2024, 11, 31) - i * 86_400_000).toISOString().slice(0, 10),
        ...(score !== undefined && { score: score - i / 1000 }),
      })),
      {
        id: '0000000002-24-000001:a.htm',
        form: '8-K/A',
        date: '2024-06-15',
        ...(score !== undefined && { score }),
      },
    ];

    it('sums the two browses’ filing counts when a window falls short, and says how to reach the rest', async () => {
      mockApi.searchFilings.mockImplementation(fakeEfts(manyTenKs(150)));
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_SPLIT_BRWS1',
        rowCount: 101,
        expiresAt: '2026-12-06T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

      const result = await call({ forms: ['10-K', '8-K/A'], filed_after: '2024-01-01' });

      expect(out(result)).toMatchObject({
        total: 151,
        total_is_exact: true,
        total_documents: 151,
        next_offset: 20,
        truncated: true,
      });
      expect(out(result).results).toHaveLength(20);
      const staged = registerDataframe.mock.calls[0]![1];
      expect(staged.rows).toHaveLength(101);
      expect(staged.truncated).toBe(true);
      expect(out(result).dataset?.truncated).toBe(true);
      expect(out(result).notice).toBe(
        `Page on with offset 20. The rows fetched are 101 of 151 matching filings, from the first window of each forms group, ${split}: [10-K] 100 of 150, [8-K/A] 1 of 1 — search one forms group per call to page deeper, or narrow with dates or entity targeting to reach the rest. The rows fetched are staged as df_SPLIT_BRWS1 (101 rows), not the full set — use secedgar_dataframe_describe to inspect its columns, then secedgar_dataframe_query to analyze it with SQL.`,
      );
      expect(allText(result)).toContain(String(out(result).notice));
    });

    it('counts a search’s filings in hand as a lower bound when a window falls short', async () => {
      mockApi.searchFilings.mockImplementation(fakeEfts(manyTenKs(150, 5)));

      const result = await call({
        query: 'tariff cik:92380',
        forms: ['10-K', '8-K/A'],
        limit: 100,
        offset: 100,
      });

      expect(out(result)).toMatchObject({
        total: 101,
        total_is_exact: false,
        total_documents: 151,
        truncated: true,
      });
      expect(out(result).results).toHaveLength(1);
      expect(out(result).next_offset).toBeUndefined();
      expect(out(result).notice).toBe(
        `total counts the filings among 101 of 151 matching documents, from the first window of each forms group, ${split}: [10-K] 100 of 150, [8-K/A] 1 of 1 — search one forms group per call to page deeper, or narrow with dates to reach the rest.`,
      );
    });

    it('names both windows when an offset passes the rows they held', async () => {
      mockApi.searchFilings.mockImplementation(fakeEfts(manyTenKs(150)));

      const result = await call({ forms: ['10-K', '8-K/A'], sort: 'relevance', offset: 9950 });

      expect(mockApi.searchFilings.mock.calls.map(([p]) => p.from)).toEqual([0, 0]);
      expect(out(result).results).toEqual([]);
      expect(out(result).notice).toBe(
        `Offset (9950) exceeds the 101 filings in the fetched windows (the first of each forms group, ${split}: [10-K] 100 of 150, [8-K/A] 1 of 1 matching filings): search one forms group per call for EDGAR-side pagination, or narrow the search with dates or entity targeting.`,
      );
    });

    it('says offset counts this call’s filings, with no 9900 bound, on a search split this way', () => {
      const description = searchFilingsTool.input.shape.offset.description ?? '';
      expect(description).toContain(
        "With a base form beside another form's /A, or a range reaching before 2001, it counts filings assembled by this call",
      );
      expect(description).not.toContain('no ticker:/cik: scope');
    });

    it('tells an offset past windows that held every match to lower it', async () => {
      const result = await call({ ...luv2024, forms: ['10-K', '8-K/A'], offset: 5 });

      expect(out(result).notice).toBe(
        'Offset (5) exceeds the 2 matching filings — lower the offset.',
      );
    });

    it('names the listed forms when neither search matched', async () => {
      const result = await call({
        ...luv2024,
        forms: ['10-Q', '8-K/A'],
        filed_after: '2024-12-01',
      });

      expect(sentForms()).toEqual([['10-Q'], ['8-K/A']]);
      expect(out(result)).toMatchObject({ total: 0, total_is_exact: true, total_documents: 0 });
      expect(out(result).notice).toBe(
        'No filings matched entity CIK 0000092380, forms [10-Q, 8-K/A], dates 2024-12-01 to 2024-12-31. Broaden the query, remove the form filter, or widen the date range.',
      );
    });

    it('names the windows a range crossing 2001-01-01 read when one falls short', async () => {
      mockApi.searchFilings.mockImplementation(fakeEfts(manyTenKs(150)));
      mockApi.fetchFullIndexQuarter.mockResolvedValue([]);

      const result = await call({
        forms: ['10-K', '8-K/A'],
        filed_after: '2000-10-01',
        filed_before: '2024-12-31',
        offset: 200,
      });

      expect(sentForms()).toEqual([['10-K'], ['8-K/A']]);
      expect(out(result)).toMatchObject({ total: 101, total_is_exact: false });
      expect(out(result).notice).toContain(
        ` The 2001-01-01-onward side contributed the 101 filings of the first 100-document window of each forms group, ${split} ([10-K] 100 of 150, [8-K/A] 1 of 1). The remaining documents are outside the merged rows — search 2001-01-01 to 2024-12-31 on its own, one forms group per call, to page through the rest.`,
      );
    });

    it.each([
      ['the /A search', '8-K/A'],
      ['the base-form search', '10-K'],
    ])('fails the call when %s fails, as one request’s failure does', async (_label, failing) => {
      const fake = fakeEfts(LUV_CORPUS);
      mockApi.searchFilings.mockImplementation(async (params: { forms?: string[] }) => {
        if (params.forms?.[0] === failing) {
          throw new McpError(JsonRpcErrorCode.RateLimited, 'SEC EDGAR rate limit', {
            reason: 'rate_limited',
            retryAfter: 600,
          });
        }
        return fake(params);
      });

      const result = await call({ ...luv2024, forms: ['10-K', '8-K/A'] });

      expect(wireError(result).data.reason).toBe('rate_limited');
    });

    it('ends the other search the moment one fails, failing the call with that failure', async () => {
      vi.useFakeTimers();
      /** Fake-clock times the base-form search sent a full-text request at. */
      const sent: number[] = [];
      mockApi.searchFilings.mockImplementation(
        (params: { forms?: string[] }, scope: CallScope): Promise<EftsResponse> => {
          if (params.forms?.[0] === '8-K/A') {
            return Promise.reject(
              notFound(
                'SEC EDGAR API returned 404 for https://efts.sec.gov/LATEST/search-index?forms=8-K%2FA',
              ),
            );
          }
          // No answer: the service resends on its retry ladder until the scope's signal ends it.
          return new Promise((_resolve, reject) => {
            let retry: ReturnType<typeof setTimeout> | undefined;
            const send = () => {
              sent.push(Date.now());
              if (sent.length < 3) retry = setTimeout(send, 7_000);
            };
            send();
            scope.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(retry);
                reject(scope.signal.reason);
              },
              { once: true },
            );
          });
        },
      );

      try {
        const result = await call({ ...luv2024, forms: ['10-K', '8-K/A'] });
        const sentByReturn = sent.length;
        await vi.advanceTimersByTimeAsync(60_000);

        expect(sent.length).toBe(sentByReturn);
        expect(result.isError).toBe(true);
        expect(bag(result.structuredContent).error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          message: expect.stringContaining('SEC EDGAR API returned 404'),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('ends both searches with the caller’s cancel', async () => {
      const cancel = new AbortController();
      const endedWith: unknown[] = [];
      mockApi.searchFilings.mockImplementation(
        (_params: unknown, scope: CallScope) =>
          new Promise((_resolve, reject) => {
            scope.signal.addEventListener(
              'abort',
              () => {
                endedWith.push(scope.signal.reason);
                reject(scope.signal.reason);
              },
              { once: true },
            );
          }),
      );
      const ctx = createMockContext({ errors: searchFilingsTool.errors, signal: cancel.signal });
      const handled = searchFilingsTool.handler(
        searchFilingsTool.input.parse({ ...luv2024, forms: ['10-K', '8-K/A'] }),
        ctx,
      );
      await vi.waitFor(() => expect(mockApi.searchFilings).toHaveBeenCalledTimes(2));

      const reason = new DOMException('The caller cancelled', 'AbortError');
      cancel.abort(reason);

      await expect(handled).rejects.toBe(reason);
      expect(endedWith).toEqual([reason, reason]);
    });
  });
});

// Wiring only: every read of `limit` takes the applied value when the switch is on — the
// date-sorted page, the relevance fetch size, the pre-2001 archive page, and dataframe
// staging. The mechanism itself is tabled in tests/mcp-server/tools/limit-clamp.test.ts (#197).
describe('searchFilingsTool — limit above the 100 cap (#197)', () => {
  /** `n` one-document filings, newest first from 2026-09-30, in a window of 500 matches. */
  const window = (n: number) =>
    eftsWindow(
      Array.from({ length: n }, (_, i) => {
        const date = new Date(Date.UTC(2026, 8, 30 - i)).toISOString().slice(0, 10);
        const accession = `0001318605-26-${String(i).padStart(6, '0')}`;
        return documentHit(`${accession}:doc${i}.htm`, '8-K', '8-K', null, date);
      }),
      500,
    );

  /** `n` pre-2001 full-index 10-K rows, one per filer, all filed 1996-11-01. */
  const fullIndex = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      cik: String(100_000 + i),
      companyName: `FILER ${i} INC`,
      form: '10-K',
      filingDate: '1996-11-01',
      accessionNumber: `00${100_000 + i}-96-000001`,
    }));

  /** The calls at 100 and at 101: both surfaces, and the full-text requests each made. */
  const atCapAndAbove = async (args: Record<string, unknown>) => {
    const run = async (limit: number) => {
      mockApi.searchFilings.mockClear();
      const result = await runToolContract(searchFilingsTool, { ...args, limit } as never);
      return { result, requests: mockApi.searchFilings.mock.calls.map(([params]) => params) };
    };
    return { at100: await run(100), at101: await run(101) };
  };

  it('answers limit 101 exactly as limit 100 on a date-sorted page', async () => {
    mockApi.searchFilings.mockResolvedValue(window(150));
    const { at100, at101 } = await atCapAndAbove({ query: '"going concern"' });

    expect(at101).toEqual(at100);
    expect(at101.result.structuredContent).toMatchObject({ cap: 100, shown: 100 });
    expect((at101.result.structuredContent as SearchContent).results).toHaveLength(100);
  });

  it('fetches and pages a relevance search at 100 when asked for 101', async () => {
    mockApi.searchFilings.mockResolvedValue(window(150));
    const { at100, at101 } = await atCapAndAbove({ query: '"going concern"', sort: 'relevance' });

    expect(at101).toEqual(at100);
    expect(at101.requests).toEqual([expect.objectContaining({ from: 0, size: 100 })]);
    expect((at101.result.structuredContent as SearchContent).results).toHaveLength(100);
  });

  it('answers limit 101 exactly as limit 100 on a pre-2001 archive browse', async () => {
    mockApi.fetchFullIndexQuarter.mockResolvedValue(fullIndex(150));
    const { at100, at101 } = await atCapAndAbove({
      forms: ['10-K'],
      filed_after: '1996-11-01',
      filed_before: '1996-11-30',
    });

    expect(at101).toEqual(at100);
    expect(at101.result.structuredContent).toMatchObject({ total: 150, cap: 100, shown: 100 });
  });

  it('stages the same dataframe at 101 as at 100', async () => {
    // 101 filings: more than the applied 100 stages, more than a requested 101 would not.
    mockApi.searchFilings.mockResolvedValue(window(101));
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_SEARCH_CLAMP',
      rowCount: 101,
      expiresAt: '2026-11-01T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);

    const { at100, at101 } = await atCapAndAbove({ query: '"going concern"' });

    expect(registerDataframe).toHaveBeenCalledTimes(2);
    expect(registerDataframe.mock.calls[1]?.[1]).toEqual(registerDataframe.mock.calls[0]?.[1]);
    expect(at101).toEqual(at100);
  });

  it.each([
    ['a date-sorted page', {}],
    ['a relevance page', { sort: 'relevance' }],
  ])('steps next_offset by the applied 100 on %s asked for 250 (#259)', async (_label, args) => {
    mockApi.searchFilings.mockResolvedValue(window(150));

    const result = await runToolContract(searchFilingsTool, {
      query: '"going concern"',
      ...args,
      limit: 250,
    } as never);

    expect((result.structuredContent as SearchContent).next_offset).toBe(100);
    expect(blockText(result.content)).toContain(
      'Next offset: 100 — pass as offset to read the next page.',
    );
  });

  it('advertises 1000 as the maximum with the switch on and 100 with it off, which rejects 101', async () => {
    const maximum = (clampOversizedLimits: boolean) => {
      const def = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits }).find(
        (d) => d.name === 'secedgar_search_filings',
      );
      return (z.toJSONSchema(def!.input, { io: 'input' }) as any).properties.limit.maximum;
    };
    expect(maximum(true)).toBe(1000);
    expect(maximum(false)).toBe(100);

    const off = createSearchFilingsTool({ clampOversizedLimits: false });
    const rejected = await runToolContract(off, { query: '"going concern"', limit: 101 });
    expect(rejected.isError).toBe(true);
    expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
  });
});

// EDGAR full-text search answers 100 documents from `from` and refuses any `from` past
// 9900. Only a relevance search without entity scope sends `offset` as `from`; every other
// path fetches from 0, or reads the archives, and pages the rows it assembled (#214).
describe('searchFilingsTool — relevance offsets past what EDGAR serves (#214)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args as never);

  /** `n` one-document 2001-onward filings, all filed 2026-09-30. */
  const window = (n: number) =>
    eftsWindow(
      Array.from({ length: n }, (_, i) =>
        documentHit(
          `0001318605-26-${String(i).padStart(6, '0')}:doc${i}.htm`,
          '10-K',
          '10-K',
          null,
          '2026-09-30',
        ),
      ),
      10_000,
      'gte',
    );

  /** `n` full-index 10-K rows, one per filer, all filed on `date`. */
  const fullIndex = (n: number, date: string) =>
    Array.from({ length: n }, (_, i) => ({
      cik: String(100_000 + i),
      companyName: `FILER ${i} INC`,
      form: '10-K',
      filingDate: date,
      accessionNumber: `00${100_000 + i}-${date.slice(2, 4)}-000001`,
    }));

  describe('offsets that answer', () => {
    it('sends offset 9900 as EDGAR from on a relevance search and lists that page', async () => {
      mockApi.searchFilings.mockResolvedValue(window(100));

      const result = await call({ query: 'revenue', sort: 'relevance', offset: 9900, limit: 50 });

      expect(mockApi.searchFilings).toHaveBeenCalledTimes(1);
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ from: 9900, size: 50 }),
        expect.any(CallScope),
      );
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as SearchContent).results).toHaveLength(50);
      expect(blockText(result.content)).toContain('[0001318605-26-000000]');
    });

    it.each([9901, 9950, 9999])('rejects date offset %i before any lookup', async (offset) => {
      const result = await call({ company: 'AAPL', query: 'revenue', offset, limit: 50 });
      expect(wireError(result).data).toMatchObject({
        reason: 'offset_out_of_range',
        offset,
        max_offset: 9900,
      });
      expect(allText(result)).toContain('filing_date_desc');
      expect(mockApi.resolveCik).not.toHaveBeenCalled();
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    });

    it('sends offset 9900 as EDGAR from for an entity-scoped relevance search (#308)', async () => {
      mockApi.searchFilings.mockResolvedValue(window(100));

      const result = await call({
        query: 'revenue cik:1318605',
        sort: 'relevance',
        offset: 9900,
        limit: 50,
      });

      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ from: 9900, size: 50, ciks: ['0001318605'] }),
        expect.any(CallScope),
      );
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as SearchContent).results).toHaveLength(50);
    });

    it('rejects offset 9950 for an entity-scoped date sort (#308)', async () => {
      mockApi.searchFilings.mockResolvedValue(window(100));

      const result = await call({
        query: 'revenue cik:1318605',
        offset: 9950,
        limit: 50,
      });

      expect(wireError(result).data.reason).toBe('offset_out_of_range');
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
    });

    it('pages a pre-2001 browse past 9,900 rows under sort=relevance', async () => {
      mockApi.fetchFullIndexQuarter.mockResolvedValue(fullIndex(10_000, '1996-11-01'));

      const result = await call({
        forms: ['10-K'],
        filed_after: '1996-11-01',
        filed_before: '1996-11-30',
        sort: 'relevance',
        offset: 9950,
        limit: 50,
      });

      expect(mockApi.searchFilings).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      const out = result.structuredContent as SearchContent;
      expect(out.total).toBe(10_000);
      expect(out.results).toHaveLength(50);
    });

    it('pages a range crossing 2001 past 9,900 assembled rows under sort=relevance', async () => {
      mockApi.fetchFullIndexQuarter.mockResolvedValue(fullIndex(10_000, '2000-11-01'));
      mockApi.searchFilings.mockResolvedValue(window(2));

      const result = await call({
        forms: ['10-K'],
        filed_after: '2000-10-01',
        filed_before: '2026-12-31',
        sort: 'relevance',
        offset: 9950,
        limit: 50,
      });

      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ from: 0, size: 100 }),
        expect.any(CallScope),
      );
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as SearchContent).results).toHaveLength(50);
    });
  });

  describe('offsets EDGAR refuses', () => {
    const HINT =
      "Use an offset of 9900 or less — a page there with limit 100 reaches EDGAR's 10,000-document cap — or narrow the search with a shorter filed_after/filed_before window, a forms filter, or more specific terms so fewer documents match.";
    const message = (offset: number) =>
      `Offset ${offset} is past the deepest sort=relevance page EDGAR full-text search serves, offset 9900.`;

    it.each([9901, 9999])('fails offset %i as caller input, sending nothing', async (offset) => {
      const result = await call({ query: 'revenue', sort: 'relevance', offset, limit: 50 });

      expect(mockApi.searchFilings).not.toHaveBeenCalled();
      expect(wireError(result)).toEqual({
        code: JsonRpcErrorCode.ValidationError,
        message: message(offset),
        data: {
          reason: 'offset_out_of_range',
          retryable: false,
          offset,
          max_offset: 9900,
          recovery: { hint: HINT },
        },
      });
      expect(result.content).toEqual([
        {
          type: 'text',
          text: `Error: ${message(offset)}\n\nRecovery: ${HINT}\n\n(reason offset_out_of_range · not retryable)`,
        },
      ]);
    });

    it('fails a forms-only relevance browse at offset 9901, sending nothing', async () => {
      const result = await call({ forms: ['10-K'], sort: 'relevance', offset: 9901 });

      expect(mockApi.searchFilings).not.toHaveBeenCalled();
      expect(wireError(result).data).toMatchObject({ reason: 'offset_out_of_range', offset: 9901 });
      expect(blockText(result.content)).toContain(message(9901));
    });

    it.each([
      ['ticker-scoped search', 'ticker:AAPL revenue'],
      ['entity-only browse', 'ticker:AAPL'],
      ['cik-scoped search', 'revenue cik:1318605'],
    ])(
      'fails %s under sort=relevance at offset 9901, sending nothing (#308)',
      async (_label, query) => {
        const result = await call({ query, sort: 'relevance', offset: 9901, limit: 50 });

        expect(mockApi.resolveCik).not.toHaveBeenCalled();
        expect(mockApi.searchFilings).not.toHaveBeenCalled();
        expect(wireError(result).data).toMatchObject({
          reason: 'offset_out_of_range',
          offset: 9901,
        });
        expect(blockText(result.content)).toContain(message(9901));
      },
    );
  });

  it('names 9900 as the deepest document offset in the offset description', () => {
    const description = searchFilingsTool.input.shape.offset.description ?? '';
    expect(description).toContain('max 9900) in all orders');
  });

  // The schema keeps its 9999 bound for every path; 9900 binds only where offset is sent as from (#214).
  it('rejects offset 10000 at the schema on a date sort, sending nothing', async () => {
    mockApi.searchFilings.mockResolvedValue(window(100));

    const result = await call({ query: 'revenue', offset: 10_000, limit: 50 });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    expect(blockText(result.content)).toContain('offset: Too big: expected number to be <=9999');
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });
});

/**
 * `truncated` and a paging notice appear only when filings lie past the page: either
 * `next_offset` reaches them, or no offset does and the notice says to narrow. The
 * relevance pages live in search-filings.relevance-pages.test.ts; these cover the
 * paths that page the rows a call assembled (#259).
 */
describe('searchFilingsTool — the last page and next_offset (#259)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(searchFilingsTool, args as never);
  const tsla = { cik: '0001318605', name: 'Tesla, Inc.', ticker: 'TSLA' };
  const out = (result: Awaited<ReturnType<typeof call>>) =>
    result.structuredContent as SearchContent;
  const staging = (tableName: string, rowCount: number) => {
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName,
      rowCount,
      expiresAt: '2026-12-04T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
  };

  describe('a date sort on mixed forms pages assembled filing rows', () => {
    beforeEach(() => {
      mockApi.resolveCik.mockResolvedValue(tsla);
      mockApi.searchFilings.mockImplementation(async ({ forms }: { forms: string[] }) =>
        eftsWindow(
          tslaHits().filter(
            (hit) =>
              forms.includes(hit._source.form) ||
              forms.includes(hit._source.form.split('/')[0] ?? ''),
          ),
        ),
      );
    });

    it('names next_offset on a page short of the window that held every match', async () => {
      const result = await call({
        query: '"going concern" ticker:TSLA',
        forms: Object.keys(TSLA_FILINGS_BY_FORM),
        limit: 10,
      });

      expect(out(result).results).toHaveLength(10);
      expect(out(result).next_offset).toBe(10);
      expect(out(result).truncated).toBe(true);
      expect(out(result).notice).toBe('Page on with offset 10.');
      expect(blockText(result.content)).toContain(
        'Next offset: 10 — pass as offset to read the next page.',
      );
    });

    it('closes the window on its last page: no next_offset, truncated, or notice', async () => {
      const result = await call({
        query: '"going concern" ticker:TSLA',
        forms: Object.keys(TSLA_FILINGS_BY_FORM),
        limit: 10,
        offset: 10,
      });

      expect(out(result).results).toHaveLength(4);
      expect(out(result).total).toBe(14);
      expect(out(result).total_is_exact).toBe(true);
      expect(out(result).next_offset).toBeUndefined();
      expect(out(result).truncated).toBeUndefined();
      expect(out(result).notice).toBeUndefined();
      expect(allText(result)).not.toMatch(/Next offset|page on/i);
    });

    it('points a last page at its staged dataframe without paging on', async () => {
      staging('df_TSLA_GC', 14);

      const result = await call({
        query: '"going concern" ticker:TSLA',
        forms: Object.keys(TSLA_FILINGS_BY_FORM),
        limit: 10,
        offset: 10,
      });

      expect(out(result).truncated).toBeUndefined();
      expect(out(result).next_offset).toBeUndefined();
      expect(out(result).notice).toBe(
        'Full set staged as df_TSLA_GC (14 rows) — use secedgar_dataframe_describe to inspect its columns, then secedgar_dataframe_query to analyze it with SQL.',
      );
    });
  });

  describe('a date page short of the match set names the next document offset', () => {
    /** 30 one-document filings, one window of 200 matching documents. */
    const shortWindow = () =>
      eftsWindow(
        Array.from({ length: 30 }, (_, i) =>
          documentHit(
            `0000000001-25-${String(i).padStart(6, '0')}:d.htm`,
            '8-K',
            '8-K',
            null,
            new Date(Date.UTC(2025, 3, 30 - i)).toISOString().slice(0, 10),
          ),
        ),
        200,
      );

    it('pages on even where the previous window ended', async () => {
      mockApi.searchFilings.mockResolvedValue(shortWindow());

      const result = await call({ query: '"going concern"', limit: 10, offset: 20 });

      expect(out(result).results).toHaveLength(10);
      expect(out(result).next_offset).toBe(30);
      expect(out(result).truncated).toBe(true);
      expect(out(result).notice).toBe(
        'total counts the filings among the 30 documents fetched from offset 20 of 200 matching documents — page on with offset 30, which counts documents under filing_date_desc, so a filing can recur on the next page.',
      );
    });

    it('marks a document count EDGAR reports as a floor with +', async () => {
      const window = shortWindow();
      mockApi.searchFilings.mockResolvedValue({
        ...window,
        hits: { ...window.hits, total: { value: 10_000, relation: 'gte' } },
      });

      const result = await call({ query: '"going concern"', limit: 10, offset: 20 });

      expect(out(result).notice).toBe(
        'total counts the filings among the 30 documents fetched from offset 20 of 10000+ matching documents — page on with offset 30, which counts documents under filing_date_desc, so a filing can recur on the next page.',
      );
    });

    it('marks that floor with + at the deepest page', async () => {
      const window = shortWindow();
      mockApi.searchFilings.mockResolvedValue({
        ...window,
        hits: { ...window.hits, total: { value: 10_000, relation: 'gte' } },
      });

      const result = await call({ query: '"going concern"', limit: 10, offset: 9900 });

      expect(out(result).results).toHaveLength(10);
      expect(out(result).next_offset).toBeUndefined();
      expect(out(result).notice).toBe(
        'total counts the filings among the 30 documents fetched from offset 9900 of 10000+ matching documents — EDGAR serves no filing_date_desc page past offset 9900, so narrow the search with a shorter filed_after/filed_before window, a forms filter, or more specific terms to reach the rest.',
      );
    });

    it('pages past the first window (without entity targeting) on an entity-scoped date-sort window (#308)', async () => {
      mockApi.resolveCik.mockResolvedValue(tsla);
      mockApi.searchFilings.mockResolvedValue(shortWindow());

      const atEnd = await call({ query: 'revenue ticker:TSLA', limit: 10, offset: 20 });
      expect(out(atEnd).notice).toBe(
        'total counts the filings among the 30 documents fetched from offset 20 of 200 matching documents — page on with offset 30, which counts documents under filing_date_desc, so a filing can recur on the next page.',
      );
      expect(allText(atEnd)).not.toContain('entity targeting');

      const pastEnd = await call({ query: 'revenue ticker:TSLA', limit: 10, offset: 40 });
      expect(out(pastEnd).notice).toBe(
        'total counts the filings among the 30 documents fetched from offset 40 of 200 matching documents — page on with offset 50, which counts documents under filing_date_desc, so a filing can recur on the next page.',
      );
      expect(allText(pastEnd)).not.toContain('entity targeting');
    });

    it('names next_offset beside the window guidance on an earlier page', async () => {
      mockApi.searchFilings.mockResolvedValue(shortWindow());

      const result = await call({ query: '"going concern"', limit: 10, offset: 10 });

      expect(out(result).next_offset).toBe(20);
      expect(out(result).notice).toBe(
        'total counts the filings among the 30 documents fetched from offset 10 of 200 matching documents — page on with offset 20, which counts documents under filing_date_desc, so a filing can recur on the next page.',
      );
    });
  });

  describe('a pre-2001 archive range pages the rows it assembled', () => {
    /** Apple's seven 10-Ks filed 1994–2000, newest first. */
    const appleTenKs = () =>
      mockApi.getSubmissions.mockResolvedValue(
        submissionsWith(
          Array.from({ length: 7 }, (_, i) => ({
            accession: `0000320193-${String(i + 94).slice(-2)}-000001`,
            date: `${1994 + i}-12-01`,
          })),
        ),
      );
    const appleArgs = {
      query: 'cik:320193',
      forms: ['10-K'],
      filed_after: '1994-01-01',
      filed_before: '2000-12-31',
      limit: 2,
    };
    const coverage =
      'Served from the entity submissions history — full-text search covers 2001-present only.';

    it('names next_offset 6 at offset 4, on both surfaces', async () => {
      appleTenKs();

      const result = await call({ ...appleArgs, offset: 4 });

      expect(out(result).total).toBe(7);
      expect(out(result).next_offset).toBe(6);
      expect(out(result).truncated).toBe(true);
      expect(out(result).notice).toBe(`${coverage} Page on with offset 6.`);
      expect(blockText(result.content)).toContain(
        'Next offset: 6 — pass as offset to read the next page.',
      );
      expect(allText(result)).toContain(String(out(result).notice));
    });

    it.each([
      ['without a canvas', false, undefined],
      [
        'with one',
        true,
        `${coverage} Full set staged as df_AAPL_10K (7 rows) — use secedgar_dataframe_describe to inspect its columns, then secedgar_dataframe_query to analyze it with SQL.`,
      ],
    ])(
      'closes the range at offset 6, %s, with no notice to page further',
      async (_label, canvas, notice) => {
        appleTenKs();
        if (canvas) staging('df_AAPL_10K', 7);

        const result = await call({ ...appleArgs, offset: 6 });

        expect(out(result).results.map((r) => r.accession_number)).toEqual([
          '0000320193-94-000001',
        ]);
        expect(out(result).next_offset).toBeUndefined();
        expect(out(result).truncated).toBeUndefined();
        expect(out(result).notice).toBe(notice);
        expect(allText(result)).not.toMatch(/page (on|further)|Next offset/i);
      },
    );

    it('keeps truncated and says to narrow on the last page of a capped full-index browse', async () => {
      mockApi.fetchFullIndexQuarter.mockImplementation(async (year: number, quarter: number) => [
        {
          cik: '0000320193',
          companyName: 'APPLE COMPUTER INC',
          form: '10-K',
          filingDate: `${year}-${String(quarter * 3 - 1).padStart(2, '0')}-15`,
          accessionNumber: `IDX-${year}Q${quarter}`,
        },
      ]);
      const capped =
        'Served from the quarterly EDGAR full-index — full-text search covers 2001-present only. The full-index browse read the newest 8 of the 28 quarters in range, 1998Q1–1999Q4; end the range at 1997-12-31 to read the older ones.';

      const first = await call({ forms: ['10-K'], filed_before: '1999-12-31', limit: 5 });
      const last = await call({ forms: ['10-K'], filed_before: '1999-12-31', limit: 5, offset: 5 });

      expect(out(first).next_offset).toBe(5);
      expect(out(first).notice).toBe(
        `${capped} Page on with offset 5. More matches exist beyond the rows fetched — narrow the range.`,
      );
      expect(out(last).results).toHaveLength(3);
      expect(out(last).total_is_exact).toBe(false);
      expect(out(last).next_offset).toBeUndefined();
      expect(out(last).truncated).toBe(true);
      expect(out(last).notice).toBe(
        `${capped} More matches exist beyond the rows fetched — narrow the range.`,
      );
    });
  });

  it('renders next_offset under the count line in format()', () => {
    const [block] = searchFilingsTool.format!({
      total: 7,
      total_is_exact: true,
      next_offset: 6,
      results: [
        {
          accession_number: '0000320193-98-000001',
          form: '10-K',
          filing_date: '1998-12-01',
          company_name: 'APPLE COMPUTER INC',
          cik: '0000320193',
          source: 'submissions',
        },
      ],
    });

    expect(block).toEqual({
      type: 'text',
      text: [
        'Found 7 filings (exact)',
        'Next offset: 6 — pass as offset to read the next page.',
        '- 10-K 1998-12-01 — APPLE COMPUTER INC (CIK 0000320193) | source: submissions [0000320193-98-000001]',
      ].join('\n'),
    });
  });
});

/**
 * A ticker: token that resolves to several companies fails as ambiguous_company with
 * the candidates listed, before any search or archive read, instead of scoping the
 * search to the first of them (#223).
 */
describe('searchFilingsTool — a ticker: token matching several companies (#223)', () => {
  const FLUENT = [
    { cik: '0001460329', name: 'Fluent, Inc.', ticker: 'FLNT' },
    { cik: '0001758124', name: 'Fluent Corp.', ticker: 'CNTMF' },
  ];

  it.each([
    ['on a full-text range', {}],
    ['on a pre-2001 range', { filed_after: '1996-01-01', filed_before: '1999-12-31' }],
  ])(
    'fails as ambiguous_company listing both CIKs %s, sending no request',
    async (_label, window) => {
      mockApi.resolveCik.mockResolvedValue(FLUENT);

      const result = await runToolContract(searchFilingsTool, {
        query: 'ticker:Fluent',
        forms: ['10-K'],
        ...window,
      });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(
        "Entity targeting token 'ticker:Fluent' matches multiple companies: 0001460329 Fluent, Inc. (FLNT), 0001758124 Fluent Corp. (CNTMF). Retry with ticker: or cik: and one of these tickers or 10-digit CIKs.",
      );
      expect(error.data).toMatchObject({
        reason: 'ambiguous_company',
        matches: FLUENT,
        recovery: {
          hint: 'Use ticker: or cik: with a ticker symbol or 10-digit CIK from the matches list for an exact match.',
        },
      });
      // content[] lists the candidates too, so a text-only client can retry with one.
      expect(readCommonMark(blockText(result.content))).toContain(
        '0001460329 Fluent, Inc. (FLNT), 0001758124 Fluent Corp. (CNTMF).',
      );
      expect(mockApi.resolveCik).toHaveBeenCalledWith('Fluent', expect.any(CallScope));
      expect(mockApi.searchFilings).not.toHaveBeenCalled();
      expect(mockApi.getSubmissions).not.toHaveBeenCalled();
      expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
      expect(mockApi.fetchFullIndexQuarter).not.toHaveBeenCalled();
    },
  );

  it('declares ambiguous_company as a validation error raised below the handler', () => {
    expect(searchFilingsTool.errors?.find((e) => e.reason === 'ambiguous_company')).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
    });
  });

  // The count beside the list, and the sentence a partial one ends with (#229); the wording is
  // tabled in tests/mcp-server/tools/ambiguous-matches.test.ts.
  it('counts a complete list as its length (#229)', async () => {
    mockApi.resolveCik.mockResolvedValue(FLUENT);

    const error = wireError(await runToolContract(searchFilingsTool, { query: 'ticker:Fluent' }));

    expect(error.data).toMatchObject({ matches: FLUENT, total_matches: 2 });
    expect(error.message).not.toContain('Showing');
  });

  it('lists 10 of 15 and ends the message with the Showing sentence (#229)', async () => {
    const companies = Array.from({ length: 15 }, (_, i) => ({
      cik: String(i).padStart(10, '0'),
      name: `Fluent ${i}`,
      ticker: `F${i}`,
    }));
    mockApi.resolveCik.mockResolvedValue(companies);

    const result = await runToolContract(searchFilingsTool, { query: 'ticker:Fluent' });

    const error = wireError(result);
    expect(error.message).toMatch(
      /^Entity targeting token 'ticker:Fluent' matches multiple companies: 0000000000 Fluent 0 \(F0\), .+, 0000000009 Fluent 9 \(F9\)\. Retry with ticker: or cik: and one of these tickers or 10-digit CIKs\. Showing 10 of 15 matches; for one not listed, retry with its ticker or CIK\.$/,
    );
    expect(error.data).toMatchObject({
      reason: 'ambiguous_company',
      matches: companies.slice(0, 10),
      total_matches: 15,
    });
    // The token takes no spaces, so the sentence never offers a fuller name.
    expect(readCommonMark(blockText(result.content))).toContain(
      'Showing 10 of 15 matches; for one not listed, retry with its ticker or CIK.',
    );
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });
});

/**
 * Every format() value the tool did not author reads back under CommonMark as
 * structuredContent carries it: the filer name, location, document description,
 * and each matched document's filename and type (#221).
 */
describe('searchFilingsTool — format() values read back under CommonMark (#221)', () => {
  it('reads each interpolated value back as structuredContent carries it', async () => {
    mockApi.searchFilings.mockResolvedValue({
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _id: '0000000001-24-000001:a*b*.htm',
            _source: {
              adsh: '0000000001-24-000001',
              form: '8-K',
              file_date: '2024-01-02',
              display_names: ['[ACME](y) *Holdings* \\DE\\  (ACM)  (CIK 0000000001)'],
              ciks: ['0000000001'],
              file_description: 'EX-99 *DRAFT* `v2`',
              file_type: 'EX-99 _1_',
              biz_locations: ['A &amp; B'],
            },
          },
        ],
      },
      query: { from: 0, size: 100, query: 'merger' },
    });

    const result = await runToolContract(searchFilingsTool, { query: 'merger' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [
        {
          company_name: '[ACME](y) *Holdings* \\DE\\',
          ticker: 'ACM',
          file_description: 'EX-99 *DRAFT* `v2`',
          matched_documents: [{ name: 'a*b*.htm', type: 'EX-99 _1_' }],
          location: 'A &amp; B',
        },
      ],
    });
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(
      '8-K 2024-01-02 — [ACME](y) *Holdings* \\DE\\ (ACM, CIK 0000000001) | A &amp; B — EX-99 *DRAFT* `v2` | matched documents: a*b*.htm (EX-99 _1_) | source: efts [0000000001-24-000001]',
    );
    expect(text).not.toMatch(/⟨(em|code_inline|a )/);
  });
});

/**
 * One bare ticker: or cik: term scopes a search, and a + before it goes with it; a token led by
 * - or NOT, or a second one, fails unsupported_entity_scope before any request, on the full-text
 * and the pre-2001 paths alike; a token inside a quoted phrase scopes as before, and attached
 * punctuation still fails unresolved_ticker / invalid_cik (#243).
 */
describe('searchFilingsTool — the shapes an entity token takes (#243)', () => {
  const APPLE = { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' };
  const WINDOW = { filed_after: '2026-10-01', filed_before: '2026-11-07' };
  const PRE_2001 = { filed_after: '1996-01-01', filed_before: '1999-12-31' };
  const noRequestSent = () => {
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(mockApi.fetchFullIndexQuarter).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue(APPLE);
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });
  });

  describe('what keeps today’s answer', () => {
    it.each([
      ['ticker:AAPL revenue', 'revenue', 'AAPL'],
      ['cik:320193', '', undefined],
      ['ticker:BRK.B', '', 'BRK.B'],
      ['ticker:UEC.N revenue', 'revenue', 'UEC.N'],
      // A token inside a quoted phrase scopes the search, the phrase read without it.
      ['"Apple ticker:AAPL Inc"', '"Apple Inc"', 'AAPL'],
      ['"Apple Inc" ticker:AAPL', '"Apple Inc"', 'AAPL'],
      // Adjacent quoted phrases stay intact when a bare or quoted entity token sits between them (#299).
      ['"Apple" ticker:AAPL "Inc"', '"Apple" "Inc"', 'AAPL'],
      ['"Apple" "ticker:AAPL" "Inc"', '"Apple" "Inc"', 'AAPL'],
      // Wrapped tokens strip immediately enclosing empty () / "" so EFTS never receives them (#299).
      ['(ticker:AAPL) revenue', 'revenue', 'AAPL'],
      ['"ticker:AAPL" revenue', 'revenue', 'AAPL'],
      ['(cik:320193) revenue', 'revenue', undefined],
      ['"cik:320193" revenue', 'revenue', undefined],
      ['(ticker:AAPL)', '', 'AAPL'],
      ['"ticker:AAPL"', '', 'AAPL'],
      ['(cik:320193)', '', undefined],
      ['"cik:320193"', '', undefined],
      ['(+ticker:AAPL) revenue', 'revenue', 'AAPL'],
      ['"+ticker:AAPL" revenue', 'revenue', 'AAPL'],
      ['"Apple Inc" "ticker:AAPL"', '"Apple Inc"', 'AAPL'],
      ['(ticker:BRK.B) revenue', 'revenue', 'BRK.B'],
      ['(ticker:UEC.N) revenue', 'revenue', 'UEC.N'],
      // Case-insensitive, as it always was.
      ['TICKER:AAPL revenue', 'revenue', 'AAPL'],
      // A word that only ends in NOT is no NOT term, before a +-signed token too.
      ['CANNOT ticker:AAPL', 'CANNOT', 'AAPL'],
      ['CANNOT +ticker:AAPL', 'CANNOT', 'AAPL'],
    ])('scopes %s, sending q %j', async (query, q, ticker) => {
      const result = await runToolContract(searchFilingsTool, {
        query,
        forms: ['10-K'],
        ...WINDOW,
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.searchFilings).toHaveBeenCalledWith(
        expect.objectContaining({ query: q, ciks: ['0000320193'] }),
        expect.any(CallScope),
      );
      if (ticker) expect(mockApi.resolveCik).toHaveBeenCalledWith(ticker, expect.any(CallScope));
      else expect(mockApi.resolveCik).not.toHaveBeenCalled();
    });

    it.each([['(ticker:AAPL)'], ['"ticker:AAPL"'], ['(cik:320193)'], ['"cik:320193"']])(
      'runs bare wrapped %s without forms as an entity-only browse (#299)',
      async (query) => {
        const result = await runToolContract(searchFilingsTool, { query, ...WINDOW });

        expect(result.isError).toBeFalsy();
        expect(mockApi.searchFilings).toHaveBeenCalledWith(
          expect.objectContaining({ query: '', ciks: ['0000320193'] }),
          expect.any(CallScope),
        );
        const structured = bag(result.structuredContent);
        expect(structured.effectiveQuery).toBe(
          query.includes('ticker:')
            ? '(entity scope: CIK 0000320193, Apple Inc.)'
            : '(entity scope: CIK 0000320193)',
        );
        expect(allText(result)).toContain('Found 0 filings');
      },
    );

    it.each([
      ['(ticker:ZZZZ)', 'ZZZZ'],
      ['"Apple Inc" "ticker:ZZZZ"', 'ZZZZ'],
    ])(
      'fails wrapped unresolved %s without trailing ) or " in the token (#299)',
      async (query, value) => {
        mockApi.resolveCik.mockResolvedValue([]);

        const error = wireError(await runToolContract(searchFilingsTool, { query, ...WINDOW }));

        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe('unresolved_ticker');
        expect(error.message).toBe(
          `Entity targeting token 'ticker:${value}' does not resolve to a known company.`,
        );
        expect(mockApi.resolveCik).toHaveBeenCalledWith(value, expect.any(CallScope));
        expect(mockApi.searchFilings).not.toHaveBeenCalled();
      },
    );

    it.each([['(cik:ABC123)'], ['"cik:ABC123"']])(
      'fails wrapped invalid %s without trailing ) or " in the token (#299)',
      async (query) => {
        const error = wireError(await runToolContract(searchFilingsTool, { query, ...WINDOW }));

        expect(error.data.reason).toBe('invalid_cik');
        expect(error.message).toBe(
          "Entity targeting token 'cik:ABC123' is not a valid CIK — expected 1-10 digits.",
        );
        noRequestSent();
      },
    );

    it('fails cik:ABC123 as invalid_cik', async () => {
      const error = wireError(
        await runToolContract(searchFilingsTool, { query: 'cik:ABC123', ...WINDOW }),
      );

      expect(error.data.reason).toBe('invalid_cik');
      expect(error.message).toBe(
        "Entity targeting token 'cik:ABC123' is not a valid CIK — expected 1-10 digits.",
      );
      noRequestSent();
    });

    it.each([['xticker:AAPL revenue'], ['my_ticker:AAPL revenue']])(
      'reads %s, a word character before the token, as text',
      async (query) => {
        await runToolContract(searchFilingsTool, { query, ...WINDOW });

        expect(mockApi.resolveCik).not.toHaveBeenCalled();
        expect(mockApi.searchFilings).toHaveBeenCalledWith(
          expect.objectContaining({ query, ciks: undefined }),
          expect.any(CallScope),
        );
      },
    );
  });

  it('removes a + before the token with it, sending what the bare token sends', async () => {
    await runToolContract(searchFilingsTool, { query: '"Apple Inc" +ticker:AAPL', ...WINDOW });
    await runToolContract(searchFilingsTool, { query: '"Apple Inc" ticker:AAPL', ...WINDOW });

    const [plus, bare] = mockApi.searchFilings.mock.calls.map((call) => call[0]);
    expect(plus).toMatchObject({ query: '"Apple Inc"', ciks: ['0000320193'] });
    expect(plus).toEqual(bare);
  });

  const NEGATED =
    "To leave a company out, drop the token and skip the result rows whose cik is that company's.";
  const REPEATED = 'Keep one ticker: or cik: token and run one search per company.';

  it('throws the negated hint as the sentence the contract recovery closes on', () => {
    const recovery = searchFilingsTool.errors?.find(
      (e) => e.reason === 'unsupported_entity_scope',
    )?.recovery;
    expect(recovery?.endsWith(` ${NEGATED}`)).toBe(true);
  });

  describe.each([
    ['a full-text range', WINDOW],
    ['a pre-2001 range', PRE_2001],
  ])('on %s', (_label, window) => {
    it.each([
      ['"Apple Inc" -ticker:AAPL', '-ticker:AAPL'],
      ['"Apple Inc" -cik:320193', '-cik:320193'],
      ['"Apple Inc" NOT ticker:AAPL', 'NOT ticker:AAPL'],
      // A + is part of the token, and a NOT term before it still negates it.
      ['"Apple Inc" NOT +ticker:AAPL', 'NOT +ticker:AAPL'],
      ['revenue (NOT ticker:AAPL)', 'NOT ticker:AAPL'],
      ['(-ticker:AAPL) revenue', '-ticker:AAPL'],
      ['NOT (ticker:AAPL) revenue', 'NOT (ticker:AAPL)'],
      ['-(ticker:AAPL) revenue', '-(ticker:AAPL)'],
      ['NOT "ticker:AAPL" revenue', 'NOT "ticker:AAPL"'],
      ['-"ticker:AAPL" revenue', '-"ticker:AAPL"'],
      ['NOT ((ticker:AAPL)) revenue', 'NOT ((ticker:AAPL))'],
      ['-ticker:AAPL', '-ticker:AAPL'],
      // A negation counts wherever it sits, a second token beside it included.
      ['ticker:MSFT revenue -ticker:AAPL', '-ticker:AAPL'],
    ])('fails %s, a negated token, sending nothing', async (query, token) => {
      const result = await runToolContract(searchFilingsTool, { query, forms: ['8-K'], ...window });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(
        `Entity targeting token '${token}' is negated; an entity token scopes a search to a company and cannot exclude one.`,
      );
      expect(error.data).toMatchObject({
        reason: 'unsupported_entity_scope',
        recovery: { hint: NEGATED },
      });
      const text = blockText(result.content);
      expect(text).toContain(`Recovery: ${NEGATED}`);
      expect(text).toContain('(reason unsupported_entity_scope');
      noRequestSent();
    });

    it.each([
      ['ticker:AAPL ticker:MSFT', "'ticker:AAPL', 'ticker:MSFT'"],
      ['ticker:AAPL cik:789019', "'ticker:AAPL', 'cik:789019'"],
      ['revenue +ticker:AAPL cik:789019 ticker:IBM', "'+ticker:AAPL', 'cik:789019', 'ticker:IBM'"],
    ])('fails %s, more than one token, naming each, sending nothing', async (query, named) => {
      const count = named.split(', ').length;
      const result = await runToolContract(searchFilingsTool, { query, ...window });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(
        `The query holds ${count} entity targeting tokens (${named}); a search is scoped to one company.`,
      );
      expect(error.data).toMatchObject({
        reason: 'unsupported_entity_scope',
        recovery: { hint: REPEATED },
      });
      expect(blockText(result.content)).toContain(`Recovery: ${REPEATED}`);
      noRequestSent();
    });
  });

  it('declares unsupported_entity_scope as a validation error raised below the handler', () => {
    expect(searchFilingsTool.errors?.find((e) => e.reason === 'unsupported_entity_scope')).toEqual({
      reason: 'unsupported_entity_scope',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A ticker: or cik: term is negated, repeated or combined with company',
      recovery:
        "Keep one ticker: or cik: token as its own term with no - or NOT before it. To leave a company out, drop the token and skip the result rows whose cik is that company's.",
      thrownBy: 'service',
    });
  });
});

/**
 * A ticker: token resolveCik read as a listed symbol (#235) names the reading inside
 * effectiveQuery's scope parenthetical, on the full-text and the pre-2001 paths and on every page
 * of either; a match no reading produced keeps the bare CIK. A non-US listing's
 * unresolved_ticker says what the suffix is. The readings themselves are tabled in the
 * resolve-cik and listing-codes tests.
 */
describe('searchFilingsTool — a ticker spelling EDGAR does not list (#235)', () => {
  const READING = 'UEC.N read as UEC (URANIUM ENERGY CORP)';
  const UEC = { cik: '0001334933', name: 'URANIUM ENERGY CORP', ticker: 'UEC' };
  const FULL_TEXT = { filed_after: '2026-10-01', filed_before: '2026-11-07' };
  const PRE_2001 = { filed_after: '1996-01-01', filed_before: '1999-12-31' };
  const STRADDLE = { filed_after: '1999-01-01', filed_before: '2026-11-07' };

  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const textOf = (result: Result) =>
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

  /** effectiveQuery as structuredContent carries it, checked against the code literal content[] reads back as. */
  function echoed(result: Result): string {
    expect(result.isError).toBeFalsy();
    const value = String(bag(result.structuredContent).effectiveQuery);
    expect(readCommonMark(textOf(result))).toContain(`Query: ⟨code_inline:${value}⟩`);
    return value;
  }

  const uecHit = (n: number) => ({
    _id: `0001334933-26-00000${n}:uec-${n}.htm`,
    _source: {
      adsh: `0001334933-26-00000${n}`,
      form: '8-K',
      file_date: `2026-10-0${n}`,
      display_names: ['URANIUM ENERGY CORP  (UEC)  (CIK 0001334933)'],
      ciks: ['0001334933'],
    },
  });

  beforeEach(() => {
    // Only the token's own resolution reads; the pre-2001 arm's CIK lookup gets the bare match.
    mockApi.resolveCik.mockImplementation(async (input: string) =>
      input === 'UEC.N' ? { ...UEC, reading: READING } : UEC,
    );
    mockApi.searchFilings.mockImplementation(async ({ from }: { from: number }) => ({
      ...mockEftsResponse,
      hits: { total: { value: 4, relation: 'eq' }, hits: [4, 3, 2, 1].slice(from).map(uecHit) },
    }));
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(
        [
          { accession: 'SUB-1999', date: '1999-06-01', form: '8-K' },
          { accession: 'SUB-1998', date: '1998-06-01', form: '8-K' },
          { accession: 'SUB-1997', date: '1997-06-01', form: '8-K' },
        ],
        'URANIUM ENERGY CORP',
      ),
    );
  });

  it.each([
    [
      'a full-text range, read',
      'uranium ticker:UEC.N',
      FULL_TEXT,
      'uranium (entity scope: CIK 0001334933, UEC.N read as UEC (URANIUM ENERGY CORP))',
    ],
    [
      'a full-text range, listed',
      'uranium ticker:UEC',
      FULL_TEXT,
      'uranium (entity scope: CIK 0001334933, URANIUM ENERGY CORP)',
    ],
    [
      'a pre-2001 range, read',
      'ticker:UEC.N',
      PRE_2001,
      '(pre-2001 archive: CIK 0001334933, UEC.N read as UEC (URANIUM ENERGY CORP), forms 8-K, 1996-01-01 to 1999-12-31)',
    ],
    [
      'a pre-2001 range, listed',
      'ticker:UEC',
      PRE_2001,
      '(pre-2001 archive: CIK 0001334933, URANIUM ENERGY CORP, forms 8-K, 1996-01-01 to 1999-12-31)',
    ],
    [
      'a range split at 2001, read',
      'ticker:UEC.N',
      STRADDLE,
      '(split at 2001-01-01: CIK 0001334933, UEC.N read as UEC (URANIUM ENERGY CORP), forms 8-K, 1999-01-01 to 2026-11-07)',
    ],
  ])('on %s, effectiveQuery reads %j', async (_label, query, window, expected) => {
    const result = await runToolContract(searchFilingsTool, { query, forms: ['8-K'], ...window });

    expect(echoed(result)).toBe(expected);
  });

  it.each([
    ['a full-text range', 'uranium ticker:UEC.N', FULL_TEXT],
    ['a pre-2001 range', 'ticker:UEC.N', PRE_2001],
  ])(
    'on %s, scopes a second page as the first, under the same note',
    async (_label, query, window) => {
      const page = (offset: number) =>
        runToolContract(searchFilingsTool, { query, forms: ['8-K'], limit: 2, offset, ...window });
      const first = await page(0);
      const second = await page(2);

      expect(echoed(second)).toBe(echoed(first));
      expect(echoed(second)).toContain(`CIK 0001334933, ${READING}`);
      const accessions = (result: Result) =>
        records(bag(result.structuredContent).results).map((row) => row.accession_number);
      expect(accessions(first)).toHaveLength(2);
      expect(accessions(second)).toHaveLength(window === FULL_TEXT ? 2 : 1);
      expect(accessions(second)).not.toContain(accessions(first)[0]);
      // Each page resolves the token as typed and sends the same scope.
      const typed = mockApi.resolveCik.mock.calls.filter(([input]) => input === 'UEC.N');
      expect(typed).toHaveLength(2);
      const [firstSearch, secondSearch] = mockApi.searchFilings.mock.calls.map((call) => call[0]);
      expect(secondSearch).toEqual(
        window === FULL_TEXT ? { ...firstSearch, from: 2 } : firstSearch,
      );
      const [firstFeed, secondFeed] = mockApi.getSubmissions.mock.calls.map((call) => call[0]);
      expect(secondFeed).toEqual(firstFeed);
    },
  );

  it('ends unresolved_ticker for ticker:7203.T with the non-US listing sentence, sending nothing', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await runToolContract(searchFilingsTool, {
      query: 'ticker:7203.T',
      ...FULL_TEXT,
    });

    const error = wireError(result);
    const message =
      "Entity targeting token 'ticker:7203.T' does not resolve to a known company. The .T suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.";
    expect(error.data.reason).toBe('unresolved_ticker');
    expect(error.message).toBe(message);
    expect(textOf(result)).toContain(message);
    expect(mockApi.resolveCik).toHaveBeenCalledWith('7203.T', expect.any(CallScope));
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });
});

/**
 * The entity-token scan reads caller text, so each shape that could slow a scan — an opener with
 * no value, a whitespace run the NOT test walks back over, NOT terms stacked before a token, a
 * long digit run, tokens throughout, and the two line-break shapes — is timed through the
 * handler on the path it takes, scoped or rejected, and must stay linear (#243).
 */
describe('searchFilingsTool — entity tokens read in time linear in the query’s length (#243)', () => {
  const WINDOW = { filed_after: '2026-10-01', filed_before: '2026-11-07' };
  const fill = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000000001', name: 'A CORP', ticker: 'A' });
    mockApi.searchFilings.mockResolvedValue({
      ...mockEftsResponse,
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    });
  });

  /** The path one call took: `scoped`, or the reason it was rejected with. */
  async function pathOf(
    input: z.infer<typeof searchFilingsTool.input>,
    ctx: Parameters<typeof searchFilingsTool.handler>[1],
  ): Promise<string> {
    try {
      await searchFilingsTool.handler(input, ctx);
      return 'scoped';
    } catch (error) {
      return String((error as { data?: { reason?: unknown } }).data?.reason);
    }
  }

  /**
   * Thread CPU milliseconds one call takes, least of five rounds, each a batch sized to hold the
   * work near 320k characters: wall clock is noise under a parallel suite, and a 5k call alone is
   * too short to time. The query goes through the input schema first, as a caller's does.
   */
  async function perCallCpuMs(query: string): Promise<{ ms: number; path: string }> {
    const input = searchFilingsTool.input.parse({ query, ...WINDOW });
    // The schema trims, so every shape keeps its runs inside the query, where the scan meets them.
    expect(input.query?.length).toBe(query.length);
    const ctx = createMockContext({ errors: searchFilingsTool.errors });
    const batch = Math.max(1, Math.round(320_000 / query.length));
    let path = '';
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 5; round++) {
      vi.clearAllMocks();
      const start = process.threadCpuUsage();
      for (let i = 0; i < batch; i++) path = await pathOf(input, ctx);
      const used = process.threadCpuUsage(start);
      least = Math.min(least, (used.user + used.system) / 1000 / batch);
    }
    return { ms: least, path };
  }

  const REJECTED = 'unsupported_entity_scope';

  // Timeout 0: these await only in-memory stubs; a wall-clock limit only fails them under load.

  /**
   * Doubles n from 5,000 to 320,000, checking the CPU bound at each size before building the
   * next, so a quadratic shape fails fast instead of hanging, then holds the 64× span's ratio
   * under 256, where a quadratic scan reaches 4,096. Every size must take the expected path, and
   * the last batch must have sent the scoped search, or sent nothing.
   */
  it.each([
    [
      'an opener with no value, then a token',
      (n: number) => `${fill('ticker: ', n)}ticker:A`,
      'scoped',
    ],
    [
      'an opener with no value, then a negated token',
      (n: number) => `${fill('ticker: ', n)}-ticker:A`,
      REJECTED,
    ],
    ['a whitespace run before the token', (n: number) => `x${' '.repeat(n)}ticker:A`, 'scoped'],
    [
      'a whitespace run between NOT and the token',
      (n: number) => `x NOT${' '.repeat(n)}ticker:A`,
      REJECTED,
    ],
    ['NOT terms before the token', (n: number) => `${fill('NOT ', n)}ticker:A`, REJECTED],
    ['NOT terms, a word, then the token', (n: number) => `${fill('NOT ', n)}x ticker:A`, 'scoped'],
    ['a long digit run before the token', (n: number) => `${fill('7', n)} ticker:A`, 'scoped'],
    ['a long digit run as the CIK', (n: number) => `cik:${fill('7', n)}`, 'invalid_cik'],
    ['tokens throughout', (n: number) => fill('ticker:A ', n).trimEnd(), REJECTED],
    ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny ticker:A`, 'scoped'],
    [
      'one long line ending in a break, two tokens',
      (n: number) => `${fill('§1 x', n)}\ny ticker:A cik:1`,
      REJECTED,
    ],
    ['breaks throughout', (n: number) => `x${fill('  \r\n', n)}ticker:A`, 'scoped'],
    [
      'breaks throughout, a negated token',
      (n: number) => `x${fill('  \r\n', n)}-ticker:A`,
      REJECTED,
    ],
    // #299 worst-case paren and quote shapes (unclosed runs, nested wrappers, empty openers).
    [
      'repeated unclosed parens before a token',
      (n: number) => `${'('.repeat(n)}ticker:A`,
      'scoped',
    ],
    [
      'repeated unclosed quotes before a token',
      (n: number) => `${'"'.repeat(n)}ticker:A`,
      'scoped',
    ],
    [
      'deeply nested parens around a token',
      (n: number) => `${'('.repeat(n / 2)}ticker:A${')'.repeat(n / 2)}`,
      'scoped',
    ],
    [
      'repeated paren-closed openers with no value before a token',
      (n: number) => `${fill('ticker:) ', n)}ticker:A`,
      'scoped',
    ],
    [
      'repeated quote-closed openers with no value before a token',
      (n: number) => `${fill('ticker:" ', n)}ticker:A`,
      'scoped',
    ],
  ])(
    '%s (5k → 320k)',
    async (_label, build, expected) => {
      const small = build(5_000);
      await perCallCpuMs(small); // warm the JIT
      const first = await perCallCpuMs(small);
      expect(first.path).toBe(expected);
      const t5k = Math.max(first.ms, 0.001);
      let last = first.ms;
      for (let n = 10_000; n <= 320_000; n *= 2) {
        const timed = await perCallCpuMs(build(n));
        expect(timed.path, `${n} characters`).toBe(expected);
        expect(timed.ms, `${n} characters`).toBeLessThan(100);
        last = timed.ms;
      }
      expect(last / t5k).toBeLessThan(256);
      if (expected === 'scoped') {
        expect(mockApi.searchFilings).toHaveBeenLastCalledWith(
          expect.objectContaining({ ciks: ['0000000001'] }),
          expect.any(CallScope),
        );
      } else {
        expect(mockApi.searchFilings).not.toHaveBeenCalled();
      }
    },
    0,
  );
});

/**
 * 8-K and 8-K/A rows carry their items, decoded as secedgar_get_material_events decodes
 * them: from each full-text hit's `items` (an exhibit hit carries its filing's) and from
 * the submissions feed's `items` column. Full-index rows carry none, since `master.idx`
 * has no items, and no other form is decoded — Form 1-U hits carry codes in 1-U's own
 * numbering and 8-K12B hits in 8-K's (#277).
 */
describe('searchFilingsTool — 8-K item codes on 8-K rows (#277)', () => {
  const NON_RELIANCE =
    'Non-Reliance on Previously Issued Financial Statements or a Related Audit Report or Completed Interim Review';
  const DSGR_ITEMS = ['1.01', '2.01', '2.03', '3.01', '3.03', '5.02', '5.03', '7.01', '9.01'];

  /** One full-text hit of a filing's document; `items` exactly as EDGAR sends it, or absent. */
  const hit = (
    id: string,
    form: string,
    date: string,
    items?: string[],
    fileType: string = form,
  ) => ({
    _id: id,
    _source: {
      adsh: id.split(':')[0] ?? '',
      form,
      file_type: fileType,
      file_date: date,
      display_names: ['ACME CORP  (ACME)  (CIK 0000000001)'],
      ciks: ['0000000001'],
      ...(items && { items }),
    },
  });
  const window = (hits: ReturnType<typeof hit>[]) => ({
    hits: { total: { value: hits.length, relation: 'eq' }, hits },
    query: { from: 0, size: 100, query: '' },
  });
  const rowOf = (result: { structuredContent?: unknown }, accession: string) =>
    records(bag(result.structuredContent).results).find(
      (row) => row.accession_number === accession,
    );

  const BROWSE = [
    hit('0000000001-26-000001:a.htm', '8-K', '2026-10-02', ['4.02', '9.01']),
    hit('0000000002-26-000001:b.htm', '8-K/A', '2026-10-02', ['5.02']),
    hit('0001193125-26-483088:d1ex41.htm', '8-K', '2026-10-01', DSGR_ITEMS, 'EX-4.1'),
    hit('0000000003-26-000001:c.htm', '8-K', '2026-10-01', []),
    hit('0000000004-26-000001:d.htm', '8-K', '2026-10-01'),
    hit('0000000005-03-000001:e.htm', '8-K', '2003-05-01', ['5', '7']),
    hit('0000000006-26-000001:f.htm', '8-K', '2026-09-30', ['9.99', 'X1']),
  ];

  it('decodes each 8-K and 8-K/A row’s items, an exhibit hit’s included', async () => {
    mockApi.searchFilings.mockResolvedValue(window(BROWSE));
    const result = await runToolContract(searchFilingsTool, {
      query: '"non-reliance on previously issued financial statements"',
      forms: ['8-K'],
    });

    expect(result.isError).toBeFalsy();
    expect(rowOf(result, '0000000001-26-000001')?.items).toEqual([
      { code: '4.02', label: NON_RELIANCE, regime: 'current' },
      { code: '9.01', label: 'Financial Statements and Exhibits', regime: 'current' },
    ]);
    expect(rowOf(result, '0000000002-26-000001')?.items).toEqual([
      {
        code: '5.02',
        label:
          'Departure of Directors or Certain Officers; Election of Directors; Appointment of Certain Officers; Compensatory Arrangements of Certain Officers',
        regime: 'current',
      },
    ]);
    // The row an exhibit matched shows its filing's nine items, none of them 4.02.
    const dsgr = records(rowOf(result, '0001193125-26-483088')?.items);
    expect(dsgr.map((item) => item.code)).toEqual(DSGR_ITEMS);
    expect(dsgr.every((item) => item.regime === 'current' && item.label)).toBe(true);
    // A pre-2004 filing's bare integers decode against the legacy table.
    expect(rowOf(result, '0000000005-03-000001')?.items).toEqual([
      { code: '5', label: 'Other Events', regime: 'legacy' },
      {
        code: '7',
        label: 'Financial Statements, Pro Forma Financial Information and Exhibits',
        regime: 'legacy',
      },
    ]);
    // A code no table defines keeps what EDGAR sent and no guessed label.
    expect(rowOf(result, '0000000006-26-000001')?.items).toEqual([
      { code: '9.99', regime: 'current' },
      { code: 'X1' },
    ]);
  });

  it('carries [] on an 8-K EDGAR records no items on, whether items is empty or absent', async () => {
    mockApi.searchFilings.mockResolvedValue(window(BROWSE));
    const result = await runToolContract(searchFilingsTool, { forms: ['8-K'] });

    expect(rowOf(result, '0000000003-26-000001')?.items).toEqual([]);
    expect(rowOf(result, '0000000004-26-000001')?.items).toEqual([]);
  });

  it('carries no items field on any other form, codes or not', async () => {
    mockApi.searchFilings.mockResolvedValue(
      window([
        hit('0000000011-26-000001:a.htm', '10-K', '2026-10-02', []),
        hit('0000000012-26-000001:b.htm', '6-K', '2026-10-02', []),
        hit('0000000013-26-000001:c.htm', 'SCHEDULE 13D', '2026-10-02', []),
        hit('0000000014-26-000001:d.htm', '1-U', '2026-10-02', ['7', '9.1']),
        hit('0000000015-26-000001:e.htm', '8-K12B', '2026-10-02', ['1.01', '9.01']),
      ]),
    );
    const result = await runToolContract(searchFilingsTool, { query: 'acme' });

    const rows = records(bag(result.structuredContent).results);
    expect(rows).toHaveLength(5);
    expect(rows.filter((row) => 'items' in row)).toEqual([]);
    const text = blockText(result.content);
    expect(text).not.toContain('Financial Statements');
    expect(text).not.toContain('no items recorded');
  });

  it('lists each row’s codes, labels, and regimes under it in content[]', async () => {
    mockApi.searchFilings.mockResolvedValue(window(BROWSE));
    const result = await runToolContract(searchFilingsTool, { forms: ['8-K'], limit: 100 });

    const text = blockText(result.content);
    expect(text).toContain(
      `[0000000001-26-000001]\n  - 4.02 ${NON_RELIANCE} [current]\n  - 9.01 Financial Statements and Exhibits [current]\n`,
    );
    expect(text).toContain(
      '[0000000005-03-000001]\n  - 5 Other Events [legacy]\n  - 7 Financial Statements, Pro Forma Financial Information and Exhibits [legacy]\n',
    );
    expect(text).toContain(
      '[0000000006-26-000001]\n  - 9.99 (code not in the Form 8-K item list) [current]\n  - X1 (code not in the Form 8-K item list) [unrecognized numbering]',
    );
    expect(text).toContain('[0000000003-26-000001]\n  - no items recorded\n');
    // A CommonMark client reads the items as a plain-text list nested in their row.
    const read = readCommonMark(text);
    expect(read).toContain(
      `[0000000001-26-000001]\n\n⟨bullet_list_open⟩\n\n⟨list_item_open⟩\n\n4.02 ${NON_RELIANCE} [current]\n\n⟨list_item_close⟩`,
    );
    expect(read).not.toMatch(/⟨(em|strong|code_inline|a |ordered_list_open)/);
  });

  it('stages item_codes, item_labels, and item_regime as get_material_events does, null on other forms', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_ITEMS_8KROW',
      rowCount: 9,
      expiresAt: '2026-12-31T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
    mockApi.searchFilings.mockResolvedValue(
      window([...BROWSE, hit('0000000011-26-000001:a.htm', '10-K', '2026-09-01', [])]),
    );
    await runToolContract(searchFilingsTool, { query: 'acme', limit: 1 });

    const rows: Array<Record<string, unknown>> = registerDataframe.mock.calls[0]![1].rows;
    const staged = (accession: string) => rows.find((row) => row.accession_number === accession);
    expect(staged('0000000001-26-000001')).toMatchObject({
      item_codes: '4.02,9.01',
      item_labels: `${NON_RELIANCE} | Financial Statements and Exhibits`,
      item_regime: 'current',
    });
    expect(staged('0000000005-03-000001')).toMatchObject({
      item_codes: '5,7',
      item_regime: 'legacy',
    });
    expect(staged('0000000003-26-000001')).toMatchObject({
      item_codes: '',
      item_labels: '',
      item_regime: null,
    });
    expect(staged('0000000011-26-000001')).toMatchObject({
      item_codes: null,
      item_labels: null,
      item_regime: null,
    });
    // One fully keyed shape: no row carries the inline items array.
    expect(rows.every((row) => !('items' in row) && 'item_codes' in row)).toBe(true);
  });

  describe('before 2001', () => {
    const PRE_2001 = { filed_after: '1996-01-01', filed_before: '2000-12-31' };

    beforeEach(() => {
      mockApi.resolveCik.mockResolvedValue({
        cik: '0000320193',
        name: 'Apple Inc.',
        ticker: 'AAPL',
      });
      // The feed's items column, as Apple's archive page 001 carries it.
      mockApi.getSubmissions.mockResolvedValue({
        cik: '0000320193',
        name: 'APPLE COMPUTER INC',
        filings: {
          recent: {
            accessionNumber: [
              '0000912057-00-002128',
              '0000320193-99-000010',
              '0000320193-98-000099',
              '0000320193-97-000001',
            ],
            form: ['8-K', '8-K', '8-K', '10-K'],
            filingDate: ['2000-01-24', '1999-09-07', '1998-02-01', '1997-12-05'],
            items: ['5,7', '2', '', ''],
            reportDate: ['', '', '', ''],
            primaryDocument: ['', '', '', ''],
            primaryDocDescription: ['', '', '', ''],
          },
          files: [],
        },
      });
    });

    it('carries the submissions feed’s items on entity-scoped rows', async () => {
      const result = await runToolContract(searchFilingsTool, {
        query: 'cik:320193',
        ...PRE_2001,
      });

      expect(rowOf(result, '0000912057-00-002128')).toMatchObject({
        source: 'submissions',
        items: [
          { code: '5', label: 'Other Events', regime: 'legacy' },
          {
            code: '7',
            label: 'Financial Statements, Pro Forma Financial Information and Exhibits',
            regime: 'legacy',
          },
        ],
      });
      expect(rowOf(result, '0000320193-99-000010')?.items).toEqual([
        { code: '2', label: 'Acquisition or Disposition of Assets', regime: 'legacy' },
      ]);
      expect(rowOf(result, '0000320193-98-000099')?.items).toEqual([]);
      expect(rowOf(result, '0000320193-97-000001')).not.toHaveProperty('items');
    });

    it('carries no items on full-index rows, whose index has none', async () => {
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_FULL1_IDX33',
        rowCount: 2,
        expiresAt: '2026-12-31T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
      mockApi.fetchFullIndexQuarter.mockResolvedValue([
        {
          cik: '0000320193',
          companyName: 'APPLE COMPUTER INC',
          form: '8-K',
          filingDate: '1998-02-01',
          accessionNumber: '0000320193-98-000099',
        },
        {
          cik: '0000320193',
          companyName: 'APPLE COMPUTER INC',
          form: '8-K/A',
          filingDate: '1998-02-02',
          accessionNumber: '0000320193-98-000100',
        },
      ]);
      const result = await runToolContract(searchFilingsTool, {
        forms: ['8-K'],
        filed_after: '1998-01-01',
        filed_before: '1998-03-31',
        limit: 1,
      });

      const rows = records(bag(result.structuredContent).results);
      expect(rows.map((row) => row.source)).toEqual(['full-index']);
      expect(rows[0]).not.toHaveProperty('items');
      expect(blockText(result.content)).not.toContain('no items recorded');
      const staged: Array<Record<string, unknown>> = registerDataframe.mock.calls[0]![1].rows;
      expect(staged.map((row) => row.item_codes)).toEqual([null, null]);
    });

    it('keeps each row’s own rule across a range split at 2001-01-01', async () => {
      mockApi.searchFilings.mockResolvedValue(
        window([hit('0000320193-26-000011:a.htm', '8-K', '2026-04-30', ['2.02', '9.01'])]),
      );
      const result = await runToolContract(searchFilingsTool, {
        query: 'cik:320193',
        forms: ['8-K'],
        filed_after: '2000-01-01',
        filed_before: '2026-12-31',
      });

      expect(rowOf(result, '0000320193-26-000011')).toMatchObject({
        source: 'efts',
        items: [{ code: '2.02' }, { code: '9.01' }],
      });
      expect(rowOf(result, '0000912057-00-002128')).toMatchObject({
        source: 'submissions',
        items: [{ code: '5' }, { code: '7' }],
      });
    });
  });

  it('advertises the item object secedgar_get_material_events returns', () => {
    const shared = (output: z.ZodObject, list: string) =>
      (z.toJSONSchema(output) as any).properties[list].items.properties.items.items;
    expect(shared(searchFilingsTool.output, 'results')).toEqual(
      shared(getMaterialEventsTool.output, 'filings'),
    );
  });
});
