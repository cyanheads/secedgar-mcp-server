/**
 * @fileoverview Tests for fetch-frames tool — cross-company XBRL frames retrieval.
 * @module tests/mcp-server/tools/definitions/fetch-frames.tool
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { CanvasRegistry, DataCanvas, DuckdbProvider } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataframeQueryTool } from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import {
  createFetchFramesTool,
  fetchFramesTool,
} from '@/mcp-server/tools/definitions/fetch-frames.tool.js';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { resolveConceptTarget } from '@/services/edgar/concept-map.js';
import type { CompanyConceptUnit, FramesResponse } from '@/services/edgar/types.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
  initEdgarApiService: vi.fn(),
}));

// Partial mock: only the canvas accessor is stubbed, and it returns undefined by
// default — the uninitialized-bridge state these tests already assume.
// `dataframeGuidance` and `toDatasetField` stay real, so the staged-dataframe
// pointer is asserted against the shipped wording.
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { CanvasBridge, getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { at, bag, blockText, caught, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

const mockFramesResponse: FramesResponse = {
  ccp: 'CY2023',
  label: 'Revenue From Contract With Customer Excluding Assessed Tax',
  tag: 'RevenueFromContractWithCustomerExcludingAssessedTax',
  taxonomy: 'us-gaap',
  uom: 'USD',
  pts: 5000,
  data: [
    {
      accn: '0000320193-23-000106',
      cik: 320193,
      end: '2023-09-30',
      entityName: 'Apple Inc.',
      loc: 'CA',
      val: 383285000000,
    },
    {
      accn: '0001018724-24-000007',
      cik: 1018724,
      end: '2023-12-31',
      entityName: 'AMAZON COM INC',
      loc: 'WA',
      val: 574785000000,
    },
    {
      accn: '0001652044-24-000022',
      cik: 1652044,
      end: '2023-12-31',
      entityName: 'Alphabet Inc.',
      loc: 'CA',
      val: 307394000000,
    },
  ],
};

const mockApi = {
  tryGetCompanyConcept: vi.fn(),
  tryGetFrames: vi.fn(),
  listedCompany: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as any);
  mockApi.tryGetFrames.mockResolvedValue(mockFramesResponse);
  mockApi.listedCompany.mockImplementation(async (cik: string) => {
    const map: Record<string, string> = {
      '0000320193': 'AAPL',
      '0001018724': 'AMZN',
      '0001652044': 'GOOGL',
    };
    return map[cik] ? { cik, ticker: map[cik] } : undefined;
  });
});

describe('fetchFramesTool', () => {
  it.each([
    ['deposits', 'CY2025', 'Deposits', 'CY2025Q4I', false],
    ['Deposits', 'CY2025Q1', 'Deposits', 'CY2025Q1I', false],
    [
      'loansNet',
      'CY2025Q3',
      'FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLoss',
      'CY2025Q3I',
      true,
    ],
    [
      'FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLoss',
      'CY2025Q4I',
      'FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLoss',
      'CY2025Q4I',
      true,
    ],
    ['NotesReceivableNet', 'CY2025', 'NotesReceivableNet', 'CY2025Q4I', false],
    ['net interest income', 'CY2025', 'InterestIncomeExpenseNet', 'CY2025', false],
    ['noninterest-expense', 'CY2025Q1', 'NoninterestExpense', 'CY2025Q1', false],
    ['noninterest_income', 'CY2025Q1', 'NoninterestIncome', 'CY2025Q1', false],
  ] as const)(
    'reads %s with the right period and coverage warning past the last page (#417)',
    async (concept, period, tag, ccp, warn) => {
      const result = await runToolContract(fetchFramesTool, { concept, period, offset: 5000 });
      const out = fetchFramesTool.output.parse(result.structuredContent);
      expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
        'us-gaap',
        tag,
        'USD',
        ccp,
        expect.any(CallScope),
      );
      expect(out.data).toEqual([]);
      expect(out.caveats.some((x) => x.includes('loan frames'))).toBe(warn);
      expect(blockText(result.content).includes('loan frames')).toBe(warn);
    },
  );

  it('names net revenue only as an alternative in a revenue ranking (#410)', async () => {
    const r = await runToolContract(fetchFramesTool, { concept: 'revenue', period: 'CY2025' });
    expect(r.structuredContent).toMatchObject({
      related_tags: [{ tag: 'RevenuesNetOfInterestExpense' }],
    });
    expect(blockText(r.content)).toContain('RevenuesNetOfInterestExpense');
    expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(1);
  });
  it('returns ranked companies for a metric', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.total_companies).toBe(5000);
    expect(result.data.length).toBe(3);
    expect(at(result.data, 0).value).toBeGreaterThanOrEqual(at(result.data, 1).value);
  });

  it('resolves friendly concept names', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    await fetchFramesTool.handler(input, ctx);

    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'USD',
      'CY2023',
      expect.any(CallScope),
    );
    // The scope carries the caller's own signal, so a cancel reaches SEC (#179).
    expect(mockApi.tryGetFrames.mock.calls[0]?.[4].signal).toBe(ctx.signal);
  });

  it('passes raw XBRL tags directly', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'AccountsPayableCurrent',
      period: 'CY2023Q4I',
      unit: 'USD',
    });
    await fetchFramesTool.handler(input, ctx);

    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'AccountsPayableCurrent',
      'USD',
      'CY2023Q4I',
      expect.any(CallScope),
    );
  });

  it.each([
    ['assets', 'Assets', 'CY2024', 'CY2024Q4I', 'calendar year'],
    ['equity', 'StockholdersEquity', 'CY2024Q2', 'CY2024Q2I', 'calendar quarter'],
    ['Assets', 'Assets', 'CY2024', 'CY2024Q4I', 'calendar year'],
  ])(
    'reads %s, a balance-sheet concept (%s), for %s as the instant frame %s and says so',
    async (concept, tag, period, read, span) => {
      const result = await runToolContract(fetchFramesTool, { concept, period });
      expect(mockApi.tryGetFrames.mock.calls.map(([, , , asked]) => asked)).toEqual([read]);
      const output = result.structuredContent as { caveats?: string[]; period: string };
      expect(output.period).toBe(read);
      expect(output.caveats?.[0]).toContain(`so ${period} was read as ${read}`);
      expect(output.caveats?.[0]).toContain(`the end of that ${span}`);
      expect(output.caveats?.[0]).toContain(tag);
    },
  );

  it('leaves a duration period of an income concept and an instant one as given', async () => {
    for (const input of [
      { concept: 'revenue', period: 'CY2024' },
      { concept: 'assets', period: 'CY2024Q4I' },
    ]) {
      const result = await runToolContract(fetchFramesTool, input);
      const output = result.structuredContent as { caveats?: string[]; period: string };
      expect(output.period).toBe(input.period);
      expect(output.caveats?.join(' ') ?? '').not.toContain('was read as');
    }
  });

  // Characterization: the catalog name reached the dei frames before `taxonomy` existed.
  it('queries shares_outstanding under its own dei namespace in the shares unit', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'shares_outstanding',
      period: 'CY2024Q4I',
    });
    await fetchFramesTool.handler(input, ctx);

    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'dei',
      'EntityCommonStockSharesOutstanding',
      'shares',
      'CY2024Q4I',
      expect.any(CallScope),
    );
  });

  // Characterization: the no_data recovery text before the namespace note existed.
  it('keeps the period/unit guidance in the no_data recovery hint', async () => {
    mockApi.tryGetFrames.mockResolvedValue(null);
    const result = await runToolContract(fetchFramesTool, {
      concept: 'AccountsPayableCurrent',
      period: 'CY2023Q4I',
    });

    const error = wireError(result);
    expect(error.data).toMatchObject({
      reason: 'no_data',
      concept: 'AccountsPayableCurrent',
      period: 'CY2023Q4I',
      unit: 'USD',
    });
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain('Check duration vs. instant period');
    expect(text).toContain('A tag has a frame only for the periods filers reported it in');
  });

  it('sorts ascending when requested', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'revenue',
      period: 'CY2023',
      sort: 'asc',
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(at(result.data, 0).value).toBeLessThanOrEqual(at(result.data, 1).value);
  });

  it('applies limit', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'revenue',
      period: 'CY2023',
      limit: 2,
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.data).toHaveLength(2);
  });

  it('enriches results with ticker symbols', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    const tickers = result.data.map((d) => d.ticker).filter(Boolean);
    expect(tickers).toContain('AAPL');
    expect(tickers).toContain('AMZN');
  });

  it('assigns correct rank numbers', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.data.map((d) => d.rank)).toEqual([1, 2, 3]);
  });

  it('zero-pads CIK to 10 digits', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    for (const entry of result.data) {
      expect(entry.cik).toHaveLength(10);
      expect(entry.cik).toMatch(/^\d{10}$/);
    }
  });

  it('throws notFound on 404 from frames API', async () => {
    mockApi.tryGetFrames.mockResolvedValue(null);
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });

    await expect(fetchFramesTool.handler(input, ctx)).rejects.toThrow(/No data for/);
  });

  // ---- #45: well-formed deprecated tag → no_data, not unknown_concept ----

  it('well-formed deprecated raw XBRL tag (404) surfaces no_data, not unknown_concept (#45)', async () => {
    mockApi.tryGetFrames.mockResolvedValue(null);
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'SalesRevenueNet', // well-formed tag — deprecated in 2018 taxonomy
      period: 'CY2024',
      unit: 'USD',
    });

    await expect(fetchFramesTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_data' },
    });
  });

  it('malformed concept (not a valid XBRL tag) still surfaces unknown_concept (#45)', async () => {
    mockApi.tryGetFrames.mockResolvedValue(null);
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'foo bar concept!', // malformed — spaces and punctuation
      period: 'CY2024',
      unit: 'USD',
    });

    await expect(fetchFramesTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'unknown_concept' },
    });
  });

  it('re-throws non-404 errors', async () => {
    mockApi.tryGetFrames.mockRejectedValue(new Error('500 Internal Server Error'));
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });

    await expect(fetchFramesTool.handler(input, ctx)).rejects.toThrow(/500/);
  });

  it('handles ticker lookup returning undefined', async () => {
    mockApi.listedCompany.mockResolvedValue(undefined);
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    for (const entry of result.data) {
      expect(entry.ticker).toBeUndefined();
    }
  });

  it('uses default values for optional inputs', () => {
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    expect(input.unit).toBe('USD');
    expect(input.limit).toBe(25);
    expect(input.sort).toBe('desc');
  });

  it('omits dataset field when canvas bridge is not initialized', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.dataset).toBeUndefined();
    // No table exists, so nothing may promise one (#104).
    expect(String(getEnrichment(ctx).notice ?? '')).not.toContain('secedgar_dataframe_describe');
  });

  describe('staged-dataframe pointer (#104)', () => {
    /** Stage a dataframe the way a successful registration does. */
    function stageDataframe(rowCount = 3) {
      const registerDataframe = vi.fn().mockResolvedValue({
        tableName: 'df_FRAME_ROWS1',
        rowCount,
        expiresAt: '2026-05-18T00:00:00.000Z',
        columnSchema: [],
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
      return registerDataframe;
    }

    it('names both dataframe tools when the whole ranking fit inline', async () => {
      stageDataframe();
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      // The fixture holds 3 reporters; a limit of 25 leaves nothing capped, but
      // the dataframe still carries the full frame.
      const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
      const result = await fetchFramesTool.handler(input, ctx);

      expect(result.dataset?.name).toBe('df_FRAME_ROWS1');
      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBeUndefined();
      const notice = String(enrichment.notice);
      expect(notice).toContain('df_FRAME_ROWS1');
      expect(notice).toContain('secedgar_dataframe_describe');
      expect(notice).toContain('secedgar_dataframe_query');
    });

    it('carries the pointer in the truncation guidance when the page caps the ranking', async () => {
      stageDataframe();
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const input = fetchFramesTool.input.parse({
        concept: 'revenue',
        period: 'CY2023',
        limit: 1,
      });
      await fetchFramesTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      const notice = String(enrichment.notice);
      expect(notice).toContain('secedgar_dataframe_describe');
      expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
    });

    it('composes the pointer into the offset-past-the-end notice', async () => {
      stageDataframe();
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const input = fetchFramesTool.input.parse({
        concept: 'revenue',
        period: 'CY2023',
        offset: 99,
      });
      await fetchFramesTool.handler(input, ctx);

      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toContain('Offset (99)');
      expect(notice).toContain('secedgar_dataframe_describe');
      expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
    });

    it('keeps the truncation and offset notices whole with no canvas to stage on', async () => {
      // The enrichment moved below registration; neither pre-existing notice may
      // become conditional on a table having been registered (#104).
      vi.mocked(getCanvasBridge).mockReturnValue(undefined);
      const capped = createMockContext({ errors: fetchFramesTool.errors });
      await fetchFramesTool.handler(
        fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023', limit: 1 }),
        capped,
      );
      const cappedEnrichment = getEnrichment(capped);
      expect(cappedEnrichment.truncated).toBe(true);
      expect(cappedEnrichment.shown).toBe(1);
      expect(cappedEnrichment.cap).toBe(1);
      expect(cappedEnrichment.notice).toBe('Continue with offset=1.');

      const pastEnd = createMockContext({ errors: fetchFramesTool.errors });
      await fetchFramesTool.handler(
        fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023', offset: 99 }),
        pastEnd,
      );
      const pastEndNotice = String(getEnrichment(pastEnd).notice);
      expect(pastEndNotice).toContain('Offset (99)');
      expect(pastEndNotice).toContain('Lower the offset to page back into the ranking.');
      expect(pastEndNotice).not.toContain('secedgar_dataframe_describe');
    });
  });

  it('surfaces unqueried tags for multi-tag friendly names', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.unqueried_tags).toEqual([
      'Revenues',
      'RevenueFromContractWithCustomerIncludingAssessedTax',
      'SalesRevenueNet',
      'SalesRevenueGoodsNet',
    ]);
  });

  it('returns empty unqueried_tags for raw XBRL tags', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'AccountsPayableCurrent',
      period: 'CY2023Q4I',
      unit: 'USD',
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.unqueried_tags).toEqual([]);
  });

  it('surfaces related_tags for single-tag concepts with a known alternate (cash) (#36)', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'cash', period: 'CY2024Q4I' });
    const result = await fetchFramesTool.handler(input, ctx);

    // The queried tag stays tags[0] — related_tags is a hint, not a query target.
    expect(result.concept).toBe('CashAndCashEquivalentsAtCarryingValue');
    expect(result.unqueried_tags).toEqual([]);
    expect(result.related_tags.map((r) => r.tag)).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
    expect(result.related_tags[0]!.note).toBeTruthy();
  });

  it('lists ProfitLoss as net_income’s related tag under us-gaap, and nothing under dei (#258)', async () => {
    const read = async (taxonomy: 'us-gaap' | 'dei') => {
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const input = fetchFramesTool.input.parse({
        concept: 'net_income',
        period: 'CY2024',
        taxonomy,
      });
      return fetchFramesTool.handler(input, ctx);
    };

    expect((await read('us-gaap')).related_tags).toEqual([
      {
        tag: 'ProfitLoss',
        note: 'Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total.',
      },
    ]);
    expect((await read('dei')).related_tags).toEqual([]);
  });

  it('returns empty related_tags for multi-tag concepts without alternates (assets) (#36)', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'assets', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.related_tags).toEqual([]);
  });

  it('returns empty related_tags for raw XBRL tags (#36)', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'AccountsPayableCurrent',
      period: 'CY2023Q4I',
      unit: 'USD',
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.related_tags).toEqual([]);
  });

  it('computes value_distribution over the full frame', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    // sorted vals: 307394000000 (GOOG), 383285000000 (AAPL), 574785000000 (AMZN)
    expect(result.value_distribution.median).toBe(383285000000);
    expect(result.value_distribution.p95).toBe(574785000000);
    expect(result.value_distribution.max).toBe(574785000000);
    expect(result.value_distribution.max_to_p95_ratio).toBe(1);
  });

  it('value_distribution.max_to_p95_ratio is robust to zero/negative bulk', async () => {
    // Distribution dominated by zeros/losses with one wildcat outlier — the
    // common XBRL scale-factor case (EPS, NetIncomeLoss).
    mockApi.tryGetFrames.mockResolvedValueOnce({
      ccp: 'CY2023',
      label: 'Test',
      tag: 'EarningsPerShareDiluted',
      taxonomy: 'us-gaap',
      uom: 'USD-per-shares',
      pts: 100,
      data: [
        ...Array.from({ length: 90 }, (_, i) => ({
          accn: `A${i}`,
          cik: 1000 + i,
          end: '2023-12-31',
          entityName: `Filer ${i}`,
          loc: 'US-CA',
          val: 0,
        })),
        ...Array.from({ length: 9 }, (_, i) => ({
          accn: `B${i}`,
          cik: 2000 + i,
          end: '2023-12-31',
          entityName: `Real ${i}`,
          loc: 'US-CA',
          val: i + 1, // 1..9
        })),
        // Wildcat scale-factor anomaly
        {
          accn: 'C0',
          cik: 9999,
          end: '2023-12-31',
          entityName: 'Anomaly Co',
          loc: 'US-CA',
          val: 18000,
        },
      ],
    });
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'eps_diluted',
      period: 'CY2023',
      unit: 'USD-per-shares',
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.value_distribution.median).toBe(0);
    expect(result.value_distribution.max).toBe(18000);
    // p95 of 100 values where 90 are 0 and rest are 1..9 → position 95 → small positive
    expect(result.value_distribution.p95).toBeGreaterThan(0);
    // Ratio surfaces the anomaly cleanly despite median=0
    expect(result.value_distribution.max_to_p95_ratio).toBeGreaterThan(1000);
  });

  it('computes period_end_range across the full frame', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.period_end_range.min).toBe('2023-09-30');
    expect(result.period_end_range.max).toBe('2023-12-31');
  });

  it('formats USD values in billions', () => {
    const output = {
      concept: 'Revenues',
      taxonomy: 'us-gaap',
      period: 'CY2023',
      unit: 'USD',
      label: 'Revenue',
      total_companies: 5000,
      offset: 0,
      data: [
        {
          rank: 1,
          company_name: 'AMAZON COM INC',
          cik: '0001018724',
          ticker: 'AMZN',
          value: 574785000000,
          period_end: '2023-12-31',
          accession_number: '0001018724-24-000007',
        },
      ],
      unqueried_tags: [],
      related_tags: [],
      value_distribution: { median: 0, p95: 0, max: 0, max_to_p95_ratio: 0 },
      period_end_range: { min: '', max: '' },
      caveats: [],
    };
    const blocks = fetchFramesTool.format!(output);
    expect(blocks).toHaveLength(1);
    expect(blockText(blocks)).toContain('Revenue');
    expect(blockText(blocks)).toContain('5000 companies');
    expect(blockText(blocks)).toContain('[XBRL: us-gaap:Revenues]');
    expect(blockText(blocks)).toContain('AMZN');
    expect(blockText(blocks)).toMatch(/\$574\.7[89]B/);
  });

  it('formats USD-per-shares values with dollar sign', () => {
    const output = {
      concept: 'EarningsPerShareDiluted',
      taxonomy: 'us-gaap',
      period: 'CY2023',
      unit: 'USD-per-shares',
      label: 'EPS (Diluted)',
      total_companies: 100,
      offset: 0,
      data: [
        {
          rank: 1,
          company_name: 'Test Corp',
          cik: '0000000001',
          value: 15.42,
          period_end: '2023-12-31',
          accession_number: '0000000001-24-000001',
        },
      ],
      unqueried_tags: [],
      related_tags: [],
      value_distribution: { median: 0, p95: 0, max: 0, max_to_p95_ratio: 0 },
      period_end_range: { min: '', max: '' },
      caveats: [],
    };
    const blocks = fetchFramesTool.format!(output);
    expect(blockText(blocks)).toContain('$15.42');
  });

  it('renders dataset hint when present', () => {
    const output = {
      concept: 'Revenues',
      taxonomy: 'us-gaap',
      period: 'CY2023',
      unit: 'USD',
      label: 'Revenue',
      total_companies: 5000,
      offset: 0,
      data: [],
      dataset: {
        name: 'df_ABCDE_FGHIJ',
        row_count: 5000,
        expires_at: '2026-05-18T00:00:00.000Z',
      },
      unqueried_tags: [],
      related_tags: [],
      value_distribution: { median: 0, p95: 0, max: 0, max_to_p95_ratio: 0 },
      period_end_range: { min: '', max: '' },
      caveats: [],
    };
    const blocks = fetchFramesTool.format!(output);
    expect(blockText(blocks)).toContain('df_ABCDE_FGHIJ');
    expect(blockText(blocks)).toContain('5000 rows');
    expect(blockText(blocks)).toContain('secedgar_dataframe_query');
  });

  it('renders coverage, value dispersion, and period range in format text', () => {
    const output = {
      concept: 'Revenues',
      taxonomy: 'us-gaap',
      period: 'CY2023',
      unit: 'USD',
      label: 'Revenue',
      total_companies: 3131,
      offset: 0,
      data: [],
      unqueried_tags: ['Revenues', 'SalesRevenueNet'],
      related_tags: [],
      value_distribution: {
        median: 1200000000,
        p95: 42800000000,
        max: 642000000000,
        max_to_p95_ratio: 15,
      },
      period_end_range: { min: '2023-01-31', max: '2024-12-31' },
      caveats: [],
    };
    const blocks = fetchFramesTool.format!(output);
    expect(blockText(blocks)).toContain('Coverage: 1 of 3 XBRL tags queried');
    expect(blockText(blocks)).toContain('Revenues, SalesRevenueNet');
    expect(blockText(blocks)).toContain('max/p95 15×');
    expect(blockText(blocks)).toContain('2023-01-31 → 2024-12-31');
  });

  it('renders related_tags hint in format text (#36)', () => {
    const output = {
      concept: 'CashAndCashEquivalentsAtCarryingValue',
      taxonomy: 'us-gaap',
      period: 'CY2024Q4I',
      unit: 'USD',
      label: 'Cash and Cash Equivalents',
      total_companies: 4118,
      offset: 0,
      data: [],
      unqueried_tags: [],
      related_tags: [
        {
          tag: 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
          note: 'Total including restricted cash.',
        },
      ],
      value_distribution: { median: 0, p95: 0, max: 0, max_to_p95_ratio: 0 },
      period_end_range: { min: '', max: '' },
      caveats: [],
    };
    const blocks = fetchFramesTool.format!(output);
    expect(blockText(blocks)).toContain('Related tags');
    expect(blockText(blocks)).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
  });

  it('emits fiscal-Q4 caveat for duration CY*Q[1-4] periods', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2024Q3' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.caveats).toHaveLength(1);
    expect(result.caveats[0]).toMatch(/fiscal Q4 spans calendar Q3/);
    expect(result.caveats[0]).toContain('AAPL Sep-end');
  });

  // Examples key off the calendar quarter a filer's fiscal Q4 SPANS, not the one
  // its fiscal year ends in — a January year-end closes a Nov-Jan fiscal Q4, which
  // SEC frames as calendar Q4, so Jan-end retailers belong under Q4 not Q1.
  it.each([
    ['CY2024Q1', 'calendar Q1', 'SJM Apr-end'],
    ['CY2024Q2', 'calendar Q2', 'MSFT Jun-end'],
    ['CY2024Q3', 'calendar Q3', 'AAPL Sep-end'],
    ['CY2024Q4', 'calendar Q4', 'WMT/TGT Jan-end'],
  ])(
    'caveat for %s names the right calendar quarter and examples',
    async (period, label, example) => {
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const input = fetchFramesTool.input.parse({ concept: 'revenue', period });
      const result = await fetchFramesTool.handler(input, ctx);

      expect(result.caveats[0]).toContain(label);
      expect(result.caveats[0]).toContain(example);
    },
  );

  it('emits no caveats for annual CY#### periods', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.caveats).toEqual([]);
  });

  it('emits no caveats for instant CY####Q#I periods', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'AccountsPayableCurrent',
      period: 'CY2023Q4I',
      unit: 'USD',
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.caveats).toEqual([]);
  });

  // ---- #123: proxy-held annual NetIncomeLoss frames ----

  describe('proxy-statement caveat on annual NetIncomeLoss (#123)', () => {
    const netIncomeFrame: FramesResponse = {
      ...mockFramesResponse,
      ccp: 'CY2024',
      label: 'Net Income (Loss) Attributable to Parent',
      tag: 'NetIncomeLoss',
    };

    it.each([
      ['net_income', 'CY2024'],
      ['NetIncomeLoss', 'CY2025'],
    ])('flags live %s %s frames as possibly proxy-held', async (concept, period) => {
      mockApi.tryGetFrames.mockResolvedValue(netIncomeFrame);
      const result = await runToolContract(fetchFramesTool, { concept, period });

      expect(result.isError).toBeFalsy();
      const output = fetchFramesTool.output.parse(result.structuredContent);
      const proxy = output.caveats.filter((c) => c.includes('DEF 14A'));
      expect(proxy).toHaveLength(1);
      expect(proxy[0]).toContain('pay-versus-performance');
      expect(proxy[0]).toContain('Ranks 1 to 3 were checked');
      expect(blockText(result.content)).toContain('Caveat: ');
      expect(blockText(result.content)).toContain('pay-versus-performance');
    });

    describe('answering proxy-held rows from the annual report', () => {
      const cy2024 = JSON.parse(
        readFileSync(
          new URL('../../../fixtures/frames/net-income-cy2024.json', import.meta.url),
          'utf8',
        ),
      ) as {
        facts: Record<string, CompanyConceptUnit[]>;
        frame: FramesResponse;
        operatingCashFlow: FramesResponse;
      };

      beforeEach(() => {
        mockApi.tryGetFrames.mockImplementation(async (_taxonomy, tag) =>
          tag === 'NetIncomeLoss' ? cy2024.frame : cy2024.operatingCashFlow,
        );
        mockApi.tryGetCompanyConcept.mockImplementation(async (cik: string) => ({
          units: { USD: cy2024.facts[cik] },
        }));
      });

      const top = { concept: 'net_income', period: 'CY2024', limit: 6 };

      it('ranks what companies reported and shows SEC’s value beside it, on both surfaces', async () => {
        const result = await runToolContract(fetchFramesTool, top);
        const output = fetchFramesTool.output.parse(result.structuredContent);
        const text = blockText(result.content);

        expect(output.data.map((d) => [d.rank, d.company_name, d.value, d.frame_value])).toEqual([
          [1, 'Alphabet Inc.', 100_118_000_000, undefined],
          [2, 'Apple Inc.', 93_736_000_000, undefined],
          [3, 'BERKSHIRE HATHAWAY INC', 88_995_000_000, undefined],
          [4, 'Microsoft Corporation', 88_136_000_000, undefined],
          [5, 'NVIDIA CORPORATION', 72_880_000_000, undefined],
          [6, 'JPMORGAN CHASE & CO', 58_471_000_000, 58_500_000_000],
        ]);
        expect(output.value_distribution.max).toBe(100_118_000_000);
        expect(text).toContain('(raw 58471000000) | SEC frame value 58500000000 | period end');
        const [caveat] = output.caveats.filter((c) => c.includes('DEF 14A'));
        expect(caveat).toContain('Ranks 1 to 6 were checked');
        expect(caveat).toContain('Later ranks, and their rows in the dataset, were not checked');
        expect(caveat).not.toContain('could not be read');
      });

      it('stages the corrected values with SEC’s in frame_value', async () => {
        const registerDataframe = vi.fn().mockResolvedValue(undefined);
        vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);
        await runToolContract(fetchFramesTool, top);

        const { rows } = at(registerDataframe.mock.calls, 0)[1];
        const row = (name: string) =>
          rows.find((r: { company_name: string }) => r.company_name === name);
        expect(row('TheRealReal, Inc.')).toMatchObject({
          value: -134_202_000,
          frame_value: 134_202_000_000,
        });
        expect(row('Apple Inc.')).toMatchObject({ value: 93_736_000_000, frame_value: null });
      });

      it('names a company whose facts could not be read, and keeps SEC’s row', async () => {
        mockApi.tryGetCompanyConcept.mockImplementation(async (cik: string) => {
          if (cik === '0001573221') throw new Error('socket closed');
          return { units: { USD: cy2024.facts[cik] } };
        });
        const result = await runToolContract(fetchFramesTool, top);
        const output = fetchFramesTool.output.parse(result.structuredContent);

        expect(at(output.data, 0)).toMatchObject({
          company_name: 'TheRealReal, Inc.',
          value: 134_202_000_000,
        });
        expect(output.caveats.find((c) => c.includes('DEF 14A'))).toContain(
          "1 of them could not be read and may still be a proxy's figure: TheRealReal, Inc. (CIK 1573221).",
        );
      });

      it('fails when the caller cancels during the check', async () => {
        const controller = new AbortController();
        mockApi.tryGetCompanyConcept.mockImplementation(async () => {
          controller.abort(new DOMException('cancelled', 'AbortError'));
          throw controller.signal.reason;
        });
        const ctx = createMockContext({
          errors: fetchFramesTool.errors,
          signal: controller.signal,
        });
        await expect(
          fetchFramesTool.handler(fetchFramesTool.input.parse(top), ctx),
        ).rejects.toMatchObject({ name: 'AbortError' });
      });

      it('sends each check as a side read with one attempt', async () => {
        await runToolContract(fetchFramesTool, top);
        const scope = at(mockApi.tryGetCompanyConcept.mock.calls, 0)[3] as CallScope;
        expect([scope.sideRead, scope.singleAttempt]).toEqual([true, true]);
      });
    });

    it('stays silent on quarterly NetIncomeLoss frames, which no proxy holds', async () => {
      mockApi.tryGetFrames.mockResolvedValue({ ...netIncomeFrame, ccp: 'CY2024Q3' });
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const result = await fetchFramesTool.handler(
        fetchFramesTool.input.parse({ concept: 'net_income', period: 'CY2024Q3' }),
        ctx,
      );
      expect(result.caveats.some((c) => c.includes('DEF 14A'))).toBe(false);
    });

    it('stays silent on annual frames of other tags', async () => {
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const result = await fetchFramesTool.handler(
        fetchFramesTool.input.parse({ concept: 'eps_diluted', period: 'CY2024' }),
        ctx,
      );
      expect(result.caveats.some((c) => c.includes('DEF 14A'))).toBe(false);
    });

    it('stays silent when the local mirror assembled the frame, which already resolves proxy rows', async () => {
      mockApi.tryGetFrames.mockResolvedValue({ ...netIncomeFrame, holderFormsResolved: true });
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const result = await fetchFramesTool.handler(
        fetchFramesTool.input.parse({ concept: 'net_income', period: 'CY2024' }),
        ctx,
      );
      expect(result.caveats.some((c) => c.includes('DEF 14A'))).toBe(false);
    });

    it('keeps the caveat on an empty page past the end of the ranking', async () => {
      mockApi.tryGetFrames.mockResolvedValue(netIncomeFrame);
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const result = await fetchFramesTool.handler(
        fetchFramesTool.input.parse({ concept: 'net_income', period: 'CY2024', offset: 50 }),
        ctx,
      );
      expect(result.data).toEqual([]);
      expect(result.caveats.some((c) => c.includes('DEF 14A'))).toBe(true);
    });
  });

  // ---- #142: live annual frames for a year that has not closed ----

  describe('open-year caveat on live annual frames (#142)', () => {
    const ttmCaveat = (caveats: string[]) =>
      caveats.filter((c) => c.includes('trailing-twelve-month'));
    const runAt = async (now: string, period: string, extra: Partial<FramesResponse> = {}) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      try {
        mockApi.tryGetFrames.mockResolvedValue({ ...mockFramesResponse, ccp: period, ...extra });
        return await runToolContract(fetchFramesTool, { concept: 'revenue', period });
      } finally {
        vi.useRealTimers();
      }
    };

    it('flags an annual frame for the current calendar year, on both surfaces', async () => {
      const result = await runAt('2026-09-25T00:00:00Z', 'CY2026');
      const output = fetchFramesTool.output.parse(result.structuredContent);
      expect(ttmCaveat(output.caveats)).toHaveLength(1);
      expect(ttmCaveat(output.caveats)[0]).toContain('CY2026');
      expect(ttmCaveat(output.caveats)[0]).toContain('secedgar_get_financials');
      expect(blockText(result.content)).toContain('trailing-twelve-month');
    });

    it('still flags last year through October while June-end annual reports remain due (#311)', async () => {
      for (const now of ['2026-03-15T00:00:00Z', '2026-08-01T00:00:00Z', '2026-10-31T23:59:59Z']) {
        const result = await runAt(now, 'CY2025');
        const output = fetchFramesTool.output.parse(result.structuredContent);
        expect(ttmCaveat(output.caveats), now).toHaveLength(1);
        expect(blockText(result.content), now).toContain('trailing-twelve-month');
      }
    });

    it('stays silent once the frame window closes on November 1 of the next year (#311)', async () => {
      for (const now of ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z']) {
        const result = await runAt(now, 'CY2025');
        const output = fetchFramesTool.output.parse(result.structuredContent);
        expect(ttmCaveat(output.caveats), now).toEqual([]);
      }
    });

    it('stays silent on quarterly and instant frames of the open year', async () => {
      for (const period of ['CY2026Q2', 'CY2026Q2I']) {
        const result = await runAt('2026-09-25T00:00:00Z', period);
        expect(ttmCaveat(fetchFramesTool.output.parse(result.structuredContent).caveats)).toEqual(
          [],
        );
      }
    });

    it('stays silent when the mirror assembled the frame, which drops those rows itself', async () => {
      const result = await runAt('2026-09-25T00:00:00Z', 'CY2026', { holderFormsResolved: true });
      expect(ttmCaveat(fetchFramesTool.output.parse(result.structuredContent).caveats)).toEqual([]);
    });
  });

  // ---- #125 / #130: catalog additions as fetch_frames sees them ----

  it('lists the capex and interest_expense successors in unqueried_tags (#125)', async () => {
    const run = async (concept: string) => {
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      return fetchFramesTool.handler(
        fetchFramesTool.input.parse({ concept, period: 'CY2025' }),
        ctx,
      );
    };
    const capex = await run('capex');
    expect(capex.concept).toBe('PaymentsToAcquirePropertyPlantAndEquipment');
    expect(capex.unqueried_tags).toEqual(['PaymentsToAcquireProductiveAssets']);
    const interest = await run('interest_expense');
    expect(interest.concept).toBe('InterestExpense');
    expect(interest.unqueried_tags).toEqual([
      'InterestExpenseDebt',
      'InterestExpenseNonoperating',
      'InterestExpenseOperating',
    ]);
  });

  it('queries shares_diluted in the shares unit (#130)', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    await fetchFramesTool.handler(
      fetchFramesTool.input.parse({ concept: 'shares_diluted', period: 'CY2025' }),
      ctx,
    );
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'WeightedAverageNumberOfDilutedSharesOutstanding',
      'shares',
      'CY2025',
      expect.any(CallScope),
    );
  });

  it('flags the finance-lease-inclusive PP&E tag in related_tags for ppe_net (#130)', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const result = await fetchFramesTool.handler(
      fetchFramesTool.input.parse({ concept: 'ppe_net', period: 'CY2025Q4I' }),
      ctx,
    );
    expect(result.concept).toBe('PropertyPlantAndEquipmentNet');
    expect(result.unqueried_tags).toEqual([]);
    expect(result.related_tags.map((r) => r.tag)).toEqual([
      'PropertyPlantAndEquipmentAndFinanceLeaseRightOfUseAssetAfterAccumulatedDepreciationAndAmortization',
    ]);
  });

  // ---- #270 / #278: catalog changes as fetch_frames sees them ----

  it('reads debt from the noncurrent frame and lists LongTermDebt as related only (#270)', async () => {
    const note =
      'Long-term debt including current maturities; the primary line for filers with an unclassified balance sheet (banks) and others that tag only the total.';
    const result = await runToolContract(fetchFramesTool, { concept: 'debt', period: 'CY2024Q4I' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'LongTermDebtNoncurrent',
      'USD',
      'CY2024Q4I',
      expect.any(CallScope),
    );
    const output = fetchFramesTool.output.parse(result.structuredContent);
    expect(output.concept).toBe('LongTermDebtNoncurrent');
    expect(output.unqueried_tags).toEqual([]);
    expect(output.related_tags).toEqual([{ tag: 'LongTermDebt', note }]);
    const text = blockText(result.content);
    expect(text).toContain('[XBRL: us-gaap:LongTermDebtNoncurrent]');
    expect(text).toContain('Coverage: 1 of 1 XBRL tags queried');
    expect(text).toContain(
      `Related tags (alternate definitions — not in data/df; query separately, don't blindly union): LongTermDebt (${note})`,
    );
  });

  it('reads dividends_per_share from the declared frame per share, CashPaid unqueried (#278)', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'dividends_per_share',
      period: 'CY2024',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'CommonStockDividendsPerShareDeclared',
      'USD-per-shares',
      'CY2024',
      expect.any(CallScope),
    );
    const output = fetchFramesTool.output.parse(result.structuredContent);
    expect(output.concept).toBe('CommonStockDividendsPerShareDeclared');
    expect(output.unit).toBe('USD-per-shares');
    expect(output.unqueried_tags).toEqual(['CommonStockDividendsPerShareCashPaid']);
    expect(output.related_tags).toEqual([]);
    expect(blockText(result.content)).toContain(
      'Coverage: 1 of 2 XBRL tags queried — also: CommonStockDividendsPerShareCashPaid',
    );
  });

  it('reads intangible_assets from IntangibleAssetsNetExcludingGoodwill with finite/indefinite as related only (#291)', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'intangible_assets',
      period: 'CY2024Q4I',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'IntangibleAssetsNetExcludingGoodwill',
      'USD',
      'CY2024Q4I',
      expect.any(CallScope),
    );
    const output = fetchFramesTool.output.parse(result.structuredContent);
    expect(output.concept).toBe('IntangibleAssetsNetExcludingGoodwill');
    expect(output.unqueried_tags).toEqual([]);
    expect(output.related_tags.map((r) => r.tag)).toEqual([
      'FiniteLivedIntangibleAssetsNet',
      'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
    ]);
    const text = blockText(result.content);
    expect(text).toContain('[XBRL: us-gaap:IntangibleAssetsNetExcludingGoodwill]');
    expect(text).toContain('Coverage: 1 of 1 XBRL tags queried');
    expect(text).toContain('FiniteLivedIntangibleAssetsNet');
    expect(text).toContain('IndefiniteLivedIntangibleAssetsExcludingGoodwill');
  });

  it('reads notes_payable from NotesPayable with component tags as related only and no LongTermDebt (#292, #313)', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'notes_payable',
      period: 'CY2024Q4I',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'NotesPayable',
      'USD',
      'CY2024Q4I',
      expect.any(CallScope),
    );
    const output = fetchFramesTool.output.parse(result.structuredContent);
    expect(output.concept).toBe('NotesPayable');
    expect(output.unqueried_tags).toEqual([]);
    expect(output.related_tags.map((r) => r.tag)).toEqual([
      'LongTermNotesPayable',
      'NotesPayableCurrent',
    ]);
    const text = blockText(result.content);
    expect(text).toContain('[XBRL: us-gaap:NotesPayable]');
    expect(text).toContain('Coverage: 1 of 1 XBRL tags queried');
    expect(text).toContain('LongTermNotesPayable');
    expect(text).toContain('NotesPayableCurrent');
    expect(text).not.toContain('LongTermDebt');
  });

  it('lists the parts of a total with their tag and note alone, on both surfaces (#319)', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'intangible_assets',
      period: 'CY2024Q4I',
    });

    // The raw structuredContent: parsing it would drop a key the schema does not declare.
    expect((result.structuredContent as { related_tags: unknown }).related_tags).toEqual([
      {
        tag: 'FiniteLivedIntangibleAssetsNet',
        note: 'Finite-lived intangible assets only — excludes indefinite-lived intangibles.',
      },
      {
        tag: 'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
        note: 'Indefinite-lived intangible assets (excluding goodwill) only — excludes finite-lived intangibles.',
      },
    ]);
    expect(blockText(result.content)).toContain(
      'FiniteLivedIntangibleAssetsNet (Finite-lived intangible assets only — excludes indefinite-lived intangibles.); IndefiniteLivedIntangibleAssetsExcludingGoodwill (Indefinite-lived intangible assets (excluding goodwill) only — excludes finite-lived intangibles.)',
    );
  });

  // ---- #49: artifact caveat for high max/p95 ratio ----

  it('appends artifact caveat when max/p95 ratio > 50 for per-share unit (#49)', async () => {
    mockApi.tryGetFrames.mockResolvedValueOnce({
      ccp: 'CY2024',
      label: 'Earnings Per Share (Basic)',
      tag: 'EarningsPerShareBasic',
      taxonomy: 'us-gaap',
      uom: 'USD-per-shares',
      pts: 100,
      // 99 normal per-share values (5–9) plus one split/denominator artifact far
      // above p95, so max/p95 lands well over the 50× per-share threshold.
      data: [
        ...Array.from({ length: 99 }, (_, i) => ({
          accn: `A${i}`,
          cik: i + 1,
          end: '2024-12-31',
          entityName: `Normal Co ${i}`,
          val: 5 + (i % 5),
        })),
        { accn: 'OUT', cik: 999, end: '2024-12-31', entityName: 'Artifact Inc', val: 5000 },
      ],
    });
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'eps_basic',
      period: 'CY2024',
      unit: 'USD-per-shares',
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.value_distribution.max_to_p95_ratio).toBeGreaterThan(50);
    expect(result.caveats.some((c) => c.includes('split/denominator artifacts'))).toBe(true);
  });

  it('does not append artifact caveat for normal dispersion (#49)', async () => {
    // mockFramesResponse has max/p95 ratio of 1 (all large values close together)
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.value_distribution.max_to_p95_ratio).toBeLessThanOrEqual(50);
    expect(result.caveats.every((c) => !c.includes('split/denominator artifacts'))).toBe(true);
  });

  it('surfaces caveats in format text', () => {
    const output = {
      concept: 'Revenues',
      taxonomy: 'us-gaap',
      period: 'CY2024Q3',
      unit: 'USD',
      label: 'Revenue',
      total_companies: 3000,
      offset: 0,
      data: [],
      unqueried_tags: [],
      related_tags: [],
      value_distribution: { median: 0, p95: 0, max: 0, max_to_p95_ratio: 0 },
      period_end_range: { min: '', max: '' },
      caveats: ['Filers whose fiscal Q4 spans calendar Q3 are absent — AAPL Sep-end.'],
    };
    const blocks = fetchFramesTool.format!(output);
    expect(blockText(blocks)).toContain('Caveat:');
    expect(blockText(blocks)).toContain('AAPL Sep-end');
  });
});

// --- Offset pagination fallback when no canvas is available (#89) ---

/** A frame of `n` reporters with strictly descending values, so ranking is deterministic. */
function framesWith(n: number): FramesResponse {
  return {
    ...mockFramesResponse,
    pts: n,
    data: Array.from({ length: n }, (_, i) => ({
      accn: `000000000${i}-24-000001`,
      cik: 1000 + i,
      end: '2023-12-31',
      entityName: `Reporter ${i}`,
      loc: 'CA',
      val: (n - i) * 1_000_000,
    })),
  };
}

/** Identity of one returned row — cik + value, independent of page position. */
const rowIds = (result: { data: Array<{ cik: string; value: number }> }) =>
  result.data.map((d) => `${d.cik}:${d.value}`);

describe('fetchFramesTool offset pagination (#89)', () => {
  beforeEach(() => {
    mockApi.tryGetFrames.mockResolvedValue(framesWith(12));
    mockApi.listedCompany.mockResolvedValue(undefined);
  });

  it('pages contiguously — two half pages reconstruct the double page exactly', async () => {
    const run = async (offset: number, limit: number) => {
      const ctx = createMockContext({ errors: fetchFramesTool.errors });
      const input = fetchFramesTool.input.parse({
        concept: 'revenue',
        period: 'CY2023',
        limit,
        offset,
      });
      return await fetchFramesTool.handler(input, ctx);
    };

    const first = await run(0, 5);
    const second = await run(5, 5);
    const combined = await run(0, 10);

    expect([...rowIds(first), ...rowIds(second)]).toEqual(rowIds(combined));
    expect(first.offset).toBe(0);
    expect(first.next_offset).toBe(5);
    expect(second.offset).toBe(5);
    expect(second.next_offset).toBe(10);
  });

  it('continues the global ranking across pages', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'revenue',
      period: 'CY2023',
      limit: 5,
      offset: 5,
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.data.map((d) => d.rank)).toEqual([6, 7, 8, 9, 10]);
  });

  it('omits next_offset on the last page', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'revenue',
      period: 'CY2023',
      limit: 5,
      offset: 10,
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.data).toHaveLength(2);
    expect(result.next_offset).toBeUndefined();
  });

  it('explains an offset past the end instead of returning a bare empty page', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'revenue',
      period: 'CY2023',
      limit: 5,
      offset: 50,
    });
    const result = await fetchFramesTool.handler(input, ctx);

    expect(result.data).toHaveLength(0);
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).notice).toContain('50');
  });

  it('renders both paging controls in format() so content[] matches structuredContent', async () => {
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    const input = fetchFramesTool.input.parse({
      concept: 'revenue',
      period: 'CY2023',
      limit: 5,
      offset: 5,
    });
    const result = await fetchFramesTool.handler(input, ctx);
    const text = blockText(fetchFramesTool.format!(result));

    expect(text).toContain('Page offset: 5');
    expect(text).toContain('Next offset: 10');
  });
});

// Through the real tool pipeline, so both client surfaces are asserted (#143).
describe('taxonomy selects the frames namespace (#143)', () => {
  const deiFrame: FramesResponse = {
    ccp: 'CY2024Q4I',
    label: 'Entity Common Stock, Shares Outstanding',
    tag: 'EntityCommonStockSharesOutstanding',
    taxonomy: 'dei',
    uom: 'shares',
    pts: 2,
    data: [
      {
        accn: '0000789019-25-000010',
        cik: 789019,
        end: '2025-01-21',
        entityName: 'MICROSOFT CORPORATION',
        loc: 'US-WA',
        val: 7_434_880_776,
      },
      {
        accn: '0000320193-25-000008',
        cik: 320193,
        end: '2025-01-17',
        entityName: 'Apple Inc.',
        loc: 'US-CA',
        val: 15_037_874_000,
      },
    ],
  };

  /** SEC serves the cover-page tag only under dei, and a financial tag only under us-gaap. */
  beforeEach(() => {
    mockApi.tryGetFrames.mockImplementation(async (taxonomy: string, tag: string) => {
      const isDeiTag = tag.startsWith('Entity');
      if (taxonomy === 'dei') return isDeiTag ? deiFrame : null;
      return isDeiTag ? null : mockFramesResponse;
    });
  });

  it('defaults to us-gaap', () => {
    const input = fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' });
    expect(input.taxonomy).toBe('us-gaap');
  });

  it.each(['ifrs-full', 'srt', 'invest'])(
    'rejects %s, a namespace SEC publishes no frames for',
    (taxonomy) => {
      const parsed = fetchFramesTool.input.safeParse({
        concept: 'Revenue',
        period: 'CY2023',
        taxonomy,
      });
      // Rejected as a value outside the enum, not as a key the schema lacks.
      expect(parsed.error?.issues).toEqual([
        expect.objectContaining({ code: 'invalid_value', path: ['taxonomy'] }),
      ]);
    },
  );

  it('answers a raw dei tag from the dei frames on both surfaces', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'EntityCommonStockSharesOutstanding',
      period: 'CY2024Q4I',
      unit: 'shares',
      taxonomy: 'dei',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'dei',
      'EntityCommonStockSharesOutstanding',
      'shares',
      'CY2024Q4I',
      expect.any(CallScope),
    );
    const output = fetchFramesTool.output.parse(result.structuredContent);
    expect(output).toMatchObject({
      concept: 'EntityCommonStockSharesOutstanding',
      taxonomy: 'dei',
      unit: 'shares',
      total_companies: 2,
      unqueried_tags: [],
      related_tags: [],
    });
    expect(output.data.map((d) => [d.rank, d.company_name, d.value])).toEqual([
      [1, 'Apple Inc.', 15_037_874_000],
      [2, 'MICROSOFT CORPORATION', 7_434_880_776],
    ]);
    const text = blockText(result.content);
    expect(text).toContain('[XBRL: dei:EntityCommonStockSharesOutstanding]');
    expect(text).toContain('1. Apple Inc. (AAPL)');
  });

  it('stages the dei frame with its namespace in the dataframe provenance', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_DEI_FRAME1',
      rowCount: 2,
      expiresAt: '2026-05-18T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);
    await runToolContract(fetchFramesTool, {
      concept: 'EntityCommonStockSharesOutstanding',
      period: 'CY2024Q4I',
      unit: 'shares',
      taxonomy: 'dei',
    });

    const [, registration] = at(registerDataframe.mock.calls);
    expect(registration.queryParams).toMatchObject({
      concept: 'EntityCommonStockSharesOutstanding',
      taxonomy: 'dei',
    });
    expect(registration.rows).toHaveLength(2);
  });

  it('still reads a raw tag from us-gaap by default, and says where to find a dei one', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'EntityCommonStockSharesOutstanding',
      period: 'CY2024Q4I',
      unit: 'shares',
    });

    const error = wireError(result);
    expect(error.data).toMatchObject({ reason: 'no_data', taxonomy: 'us-gaap' });
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'EntityCommonStockSharesOutstanding',
      'shares',
      'CY2024Q4I',
      expect.any(CallScope),
    );
    const text = blockText(result.content);
    expect(text).toContain('us-gaap');
    expect(text).toContain('taxonomy: dei');
  });

  it('points a financial raw tag sent to dei back at us-gaap', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'AccountsPayableCurrent',
      period: 'CY2023Q4I',
      taxonomy: 'dei',
    });

    expect(wireError(result).data).toMatchObject({ reason: 'no_data', taxonomy: 'dei' });
    expect(blockText(result.content)).toContain('taxonomy: us-gaap');
  });

  // The rule secedgar_get_financials applies through resolveConceptTarget: a
  // catalog name keeps its own taxonomy under the us-gaap default, and an
  // explicit dei reads its tags from dei.
  it.each([
    ['shares_outstanding', 'us-gaap', 'dei', 'EntityCommonStockSharesOutstanding', 'shares'],
    ['shares_outstanding', 'dei', 'dei', 'EntityCommonStockSharesOutstanding', 'shares'],
    ['revenue', 'us-gaap', 'us-gaap', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'USD'],
    ['revenue', 'dei', 'dei', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'USD'],
  ] as const)(
    'reads catalog name %s under taxonomy %s from %s:%s, as secedgar_get_financials resolves it',
    async (concept, taxonomy, expectedTaxonomy, tag, unit) => {
      await runToolContract(fetchFramesTool, { concept, period: 'CY2024Q4I', taxonomy });

      expect(resolveConceptTarget(concept, taxonomy).taxonomy).toBe(expectedTaxonomy);
      expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
        expectedTaxonomy,
        tag,
        unit,
        'CY2024Q4I',
        expect.any(CallScope),
      );
    },
  );

  it('echoes the mapped namespace for shares_outstanding on both surfaces', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'shares_outstanding',
      period: 'CY2024Q4I',
    });

    expect(fetchFramesTool.output.parse(result.structuredContent).taxonomy).toBe('dei');
    expect(blockText(result.content)).toContain('[XBRL: dei:EntityCommonStockSharesOutstanding]');
  });

  it('tells a catalog name sent to the other namespace where its tags live', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'revenue',
      period: 'CY2023',
      taxonomy: 'dei',
    });

    expect(wireError(result).data).toMatchObject({ reason: 'no_data', taxonomy: 'dei' });
    const text = blockText(result.content);
    expect(text).toContain("'revenue' maps to us-gaap tags");
    expect(text).toContain('omit taxonomy');
  });
});

/**
 * One call reads one tag, and a tag has frames only for the periods its filers
 * reported it in — `revenue`'s ASC 606 tag has no annual frame before CY2014,
 * while `Revenues` reaches back past CY2009. So a `no_data` names the tag it
 * read and the mapped tags it left unqueried, the same `tags.slice(1)` a
 * success reports, on both surfaces (#207).
 */
describe('no_data names the tag it read and the tags it left unqueried (#207)', () => {
  const revenueAlternates = [
    'Revenues',
    'RevenueFromContractWithCustomerIncludingAssessedTax',
    'SalesRevenueNet',
    'SalesRevenueGoodsNet',
  ];

  const hintOf = (data: Record<string, unknown>): string => {
    const hint = bag(data.recovery).hint;
    if (typeof hint !== 'string') throw new Error('Expected data.recovery.hint to be a string.');
    return hint;
  };

  beforeEach(() => {
    mockApi.tryGetFrames.mockResolvedValue(null);
  });

  it('lists every other revenue tag on both surfaces, after one frames request', async () => {
    const result = await runToolContract(fetchFramesTool, { concept: 'revenue', period: 'CY2012' });

    const error = wireError(result);
    expect(error.data).toMatchObject({
      reason: 'no_data',
      concept: 'RevenueFromContractWithCustomerExcludingAssessedTax',
      taxonomy: 'us-gaap',
      unqueried_tags: revenueAlternates,
    });
    expect(error.message).toBe(
      "No data for RevenueFromContractWithCustomerExcludingAssessedTax/USD/CY2012 in the us-gaap frames. One call reads one tag, so these other tags 'revenue' maps to were not queried: Revenues, RevenueFromContractWithCustomerIncludingAssessedTax, SalesRevenueNet, SalesRevenueGoodsNet.",
    );
    expect(hintOf(error.data)).toContain(
      'Query each unqueried tag as concept, with the same period and unit.',
    );
    expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(1);

    const text = readCommonMark(blockText(result.content));
    for (const tag of [
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      ...revenueAlternates,
    ]) {
      expect(text).toContain(tag);
    }
    expect(text).toContain('Query each unqueried tag as concept');
  });

  it.each([
    [
      'AccountsPayableCurrent',
      'No data for AccountsPayableCurrent/USD/CY2023Q4I in the us-gaap frames.',
      'AccountsPayableCurrent',
    ],
    [
      'cash',
      'No data for CashAndCashEquivalentsAtCarryingValue/USD/CY2023Q4I in the us-gaap frames.',
      'CashAndCashEquivalentsAtCarryingValue',
    ],
  ])('names only the tag %s read, with unqueried_tags empty', async (concept, message, tag) => {
    const result = await runToolContract(fetchFramesTool, { concept, period: 'CY2023Q4I' });

    const error = wireError(result);
    expect(error.data).toMatchObject({ reason: 'no_data', concept: tag, unqueried_tags: [] });
    expect(error.message).toBe(message);
    expect(hintOf(error.data)).not.toContain('unqueried');
    expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(1);
  });

  it('points a catalog name read outside its taxonomy home before naming its other tags', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: 'revenue',
      period: 'CY2012',
      taxonomy: 'dei',
    });

    const error = wireError(result);
    expect(error.data).toMatchObject({ taxonomy: 'dei', unqueried_tags: revenueAlternates });
    const hint = hintOf(error.data);
    expect(hint).toContain('omit taxonomy');
    // Those tags 404 under dei too, so querying them there is no next step.
    expect(hint).not.toContain('Query each unqueried tag');
  });

  it.each([
    ['revenue', 'CY2012'],
    ['AccountsPayableCurrent', 'CY2005Q4I'],
  ])('never names a year frames start in the %s hint', async (concept, period) => {
    const result = await runToolContract(fetchFramesTool, { concept, period });

    expect(hintOf(wireError(result).data)).not.toMatch(/\d{4}/);
  });

  it('names no start year in the declared no_data recovery', () => {
    const { recovery } = at((fetchFramesTool.errors ?? []).filter((e) => e.reason === 'no_data'));
    expect(recovery).toContain('unqueried_tags');
    expect(recovery).not.toMatch(/\d{4}/);
  });
});

// Through the real tool pipeline, so both client surfaces are asserted (#128).
describe('concept names that are neither a friendly name nor an XBRL tag (#128)', () => {
  // SEC matches frame tags case-sensitively and answers an unreported one with a 404.
  beforeEach(() => {
    mockApi.tryGetFrames.mockImplementation(async (_tax: string, tag: string) =>
      /^[A-Z][A-Za-z0-9]*$/.test(tag) ? mockFramesResponse : null,
    );
  });

  const edgarCalls = () =>
    mockApi.tryGetFrames.mock.calls.length + mockApi.listedCompany.mock.calls.length;

  it.each([
    ['free_cash_flow', 'operating_cash_flow − capex'],
    ['ebitda', 'operating_income + depreciation_amortization'],
    ['total_debt', 'debt'],
    ['capital_spending', 'capex'],
  ])('fails %s as unknown_concept before the frames request', async (concept, needle) => {
    const result = await runToolContract(fetchFramesTool, { concept, period: 'CY2024' });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({ reason: 'unknown_concept', concept });
    const text = blockText(result.content);
    expect(text).toContain(needle);
    expect(text).toContain('secedgar_search_concepts');
    expect(text).toContain('reason unknown_concept');
    expect(edgarCalls()).toBe(0);
  });

  it.each([
    '../submissions/CIK0000320193',
    'netincomeloss',
    'fcf',
    '  ',
    '__proto__',
    'constructor',
  ])('fails %j as unknown_concept without building a frames URL', async (concept) => {
    const result = await runToolContract(fetchFramesTool, { concept, period: 'CY2024' });

    expect(wireError(result).data.reason).toBe('unknown_concept');
    expect(edgarCalls()).toBe(0);
  });

  it('trims surrounding whitespace, so " revenue" queries the revenue tag', async () => {
    const result = await runToolContract(fetchFramesTool, {
      concept: ' revenue',
      period: 'CY2023',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'USD',
      'CY2023',
      expect.any(CallScope),
    );
  });

  // Characterization: these shapes reached SEC before the check existed.
  it.each([
    ['Net Income', 'NetIncomeLoss'],
    ['NET_INCOME', 'NetIncomeLoss'],
    ['NetIncomeLoss', 'NetIncomeLoss'],
    ['Revenues', 'Revenues'],
    ['EntityCommonStockSharesOutstanding', 'EntityCommonStockSharesOutstanding'],
  ])('still queries %s as %s', async (concept, tag) => {
    await runToolContract(fetchFramesTool, { concept, period: 'CY2023' });

    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      expect.any(String),
      tag,
      expect.any(String),
      'CY2023',
      expect.any(CallScope),
    );
  });

  it('keeps a well-formed tag that 404s as no_data (#45)', async () => {
    mockApi.tryGetFrames.mockResolvedValue(null);
    const result = await runToolContract(fetchFramesTool, {
      concept: 'SalesRevenueNet',
      period: 'CY2024',
    });

    expect(wireError(result).data.reason).toBe('no_data');
    expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['capital_expenditures', 'PaymentsToAcquirePropertyPlantAndEquipment', 'CY2023'],
    // A balance, which SEC frames only at an instant: it has no CY2023 frame.
    ['cash_and_cash_equivalents', 'CashAndCashEquivalentsAtCarryingValue', 'CY2023Q4I'],
    ['operatingIncome', 'OperatingIncomeLoss', 'CY2023'],
  ])(
    'reads the spelling %s as its catalog concept, querying %s (#240)',
    async (concept, tag, period) => {
      const result = await runToolContract(fetchFramesTool, { concept, period: 'CY2023' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
        'us-gaap',
        tag,
        'USD',
        period,
        expect.any(CallScope),
      );
      expect(result.structuredContent).toMatchObject({ concept: tag });
      expect(blockText(result.content)).toContain(tag);
    },
  );
});

describe('business location', () => {
  /** SEC writes `loc` as `<country>-<state>`, and a bare "-" when it has neither. */
  const withLocations = (locs: string[]): FramesResponse => ({
    ...mockFramesResponse,
    data: mockFramesResponse.data.map((entry, i) => ({ ...entry, loc: locs[i] ?? '' })),
  });

  it('treats SEC’s bare "-" and an empty loc as no location, on both surfaces', async () => {
    mockApi.tryGetFrames.mockResolvedValue(withLocations(['US-CA', '-', '']));
    const result = await runToolContract(fetchFramesTool, { concept: 'revenue', period: 'CY2023' });

    const output = fetchFramesTool.output.parse(result.structuredContent);
    expect(output.data.map((d) => [d.company_name, d.location])).toEqual([
      ['AMAZON COM INC', undefined],
      ['Apple Inc.', 'US-CA'],
      ['Alphabet Inc.', undefined],
    ]);
    const text = blockText(result.content);
    expect(text).toContain('| period end 2023-09-30 | US-CA [0000320193-23-000106]');
    expect(text).toContain('| period end 2023-12-31 [0001018724-24-000007]');
    expect(text).toContain('| period end 2023-12-31 [0001652044-24-000022]');
    expect(text).not.toContain('| -');
  });

  it('stages no location for those rows in the dataframe either', async () => {
    mockApi.tryGetFrames.mockResolvedValue(withLocations(['US-CA', '-', '']));
    const registerDataframe = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);
    const ctx = createMockContext({ errors: fetchFramesTool.errors });
    await fetchFramesTool.handler(
      fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' }),
      ctx,
    );

    const { rows } = at(registerDataframe.mock.calls, 0)[1];
    // Rows are staged in ranking order: Amazon, Apple, Alphabet.
    expect(rows.map((r: { cik: string; location: string | null }) => [r.cik, r.location])).toEqual([
      ['0001018724', null],
      ['0000320193', 'US-CA'],
      ['0001652044', null],
    ]);
  });
});

/**
 * Each row's figure beside its raw value (#222): a USD value scaled by its own magnitude, a
 * per-share value and any other unit to every digit. The scale rule itself is tabled in
 * tests/mcp-server/tools/format-usd.test.ts; these cases prove the wiring per unit.
 */
describe('fetchFramesTool — value rendering by unit (#222)', () => {
  /** format() text of a one-company frame in `unit` holding `value`. */
  const render = (unit: string, value: number) =>
    blockText(
      fetchFramesTool.format!(
        fetchFramesTool.output.parse({
          concept: 'Tag',
          taxonomy: 'us-gaap',
          period: 'CY2023',
          unit,
          label: 'Label',
          total_companies: 1,
          offset: 0,
          data: [
            {
              rank: 1,
              company_name: 'Small Co',
              cik: '0000000001',
              value,
              period_end: '2023-12-31',
              accession_number: '0000000001-24-000001',
            },
          ],
          unqueried_tags: [],
          related_tags: [],
          value_distribution: { median: value, p95: value, max: value, max_to_p95_ratio: 1 },
          period_end_range: { min: '2023-12-31', max: '2023-12-31' },
          caveats: [],
        }),
      ),
    );

  it('scales a USD value by its own magnitude, so a small one never reads as zero', () => {
    expect(render('USD', 42538)).toContain('Small Co — CIK 0000000001: $42.54K (raw 42538) |');
  });

  it('renders a per-share value to every digit', () => {
    expect(render('USD-per-shares', 0.004)).toContain('CIK 0000000001: $0.004 (raw 0.004) |');
  });

  it('keeps every digit of any other unit, in the row and the dispersion line', () => {
    const pure = render('pure', 0.0004);
    expect(pure).toContain('CIK 0000000001: 0.0004 (raw 0.0004) |');
    expect(pure).toContain('Value dispersion: median 0.0004, p95 0.0004, max 0.0004, max/p95 1×');
    // Characterization: a whole count keeps its digit grouping.
    expect(render('shares', 15_550_061_000)).toContain(
      'CIK 0000000001: 15,550,061,000 (raw 15550061000) |',
    );
  });
});

/**
 * SEC strings in content[] read back under CommonMark as structuredContent carries them (#221):
 * the frames label in bold, the filer-typed entity name opening a ranked list item, and the
 * location before the accession bracket.
 */
describe('fetchFramesTool — SEC strings read back from content[] (#221)', () => {
  it('renders the label, company name, and location so a CommonMark parse reads each back', async () => {
    const label = 'Revenue *net* _gross_ `x` [l](u) &amp; \\';
    const company = '# ACME *x* _y_ `z` [a](b) &amp; \\DE\\';
    const location = 'US_CA_ *x* [m](n) &amp; \\';
    mockApi.tryGetFrames.mockResolvedValue({
      ...mockFramesResponse,
      label,
      pts: 1,
      data: [
        {
          accn: '0000000001-24-000001',
          cik: 1,
          end: '2023-12-31',
          entityName: company,
          loc: location,
          val: 383285000000,
        },
      ],
    });
    mockApi.listedCompany.mockResolvedValue(undefined);

    const result = await runToolContract(fetchFramesTool, { concept: 'revenue', period: 'CY2023' });
    const output = fetchFramesTool.output.parse(result.structuredContent);
    const row = at(output.data);
    expect([output.label, row.company_name, row.location]).toEqual([label, company, location]);

    const lines = readCommonMark(blockText(result.content)).split('\n');
    expect(lines).toContain(
      `⟨strong⟩${output.label}⟨/strong⟩ [XBRL: us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax] — CY2023 (USD, 1 companies)`,
    );
    expect(lines).toContain(
      `${row.company_name} — CIK 0000000001: $383.29B (raw 383285000000) | period end 2023-12-31 | ${row.location} [0000000001-24-000001]`,
    );
  });
});

// A limit above the 100-company page is served at 100 while EDGAR_CLAMP_OVERSIZED_LIMITS
// is on; the mechanism itself is tabled in tests/mcp-server/tools/limit-clamp.test.ts (#197).
describe('fetchFramesTool — limit above the 100 cap (#197)', () => {
  beforeEach(() => {
    mockApi.tryGetFrames.mockResolvedValue(framesWith(150));
    mockApi.listedCompany.mockResolvedValue(undefined);
  });

  const args = { concept: 'assets', period: 'CY2025Q4I' };

  it('answers limit 101 exactly as limit 100, cap and next_offset included', async () => {
    const at100 = await runToolContract(fetchFramesTool, { ...args, limit: 100 });
    const at101 = await runToolContract(fetchFramesTool, { ...args, limit: 101 });

    expect(at101).toEqual(at100);
    expect(at101.structuredContent).toMatchObject({ next_offset: 100, cap: 100, shown: 100 });
    expect(readCommonMark(blockText(at101.content))).toContain('Next offset: 100');
  });

  it('answers limit 101 exactly as limit 100 when the frame is staged as a dataframe', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      tableName: 'df_FRAME_CLAMP',
      rowCount: 150,
      expiresAt: '2026-11-01T00:00:00.000Z',
      columnSchema: [],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);

    const at100 = await runToolContract(fetchFramesTool, { ...args, limit: 100 });
    const at101 = await runToolContract(fetchFramesTool, { ...args, limit: 101 });

    expect(registerDataframe).toHaveBeenCalledTimes(2);
    expect(registerDataframe.mock.calls[1]?.[1]).toEqual(registerDataframe.mock.calls[0]?.[1]);
    expect(at101).toEqual(at100);
  });

  it('advertises 1000 as the maximum with the switch on and 100 with it off, which rejects 101', async () => {
    const maximum = (clampOversizedLimits: boolean) => {
      const def = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits }).find(
        (d) => d.name === 'secedgar_fetch_frames',
      );
      return (z.toJSONSchema(def!.input, { io: 'input' }) as any).properties.limit.maximum;
    };
    expect(maximum(true)).toBe(1000);
    expect(maximum(false)).toBe(100);

    const off = createFetchFramesTool({ clampOversizedLimits: false });
    const rejected = await runToolContract(off, { ...args, limit: 101 });
    expect(rejected.isError).toBe(true);
    expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
  });
});

/**
 * The staged frame names its columns as the inline rows do (#253): SQL written
 * from `data[]` binds against the dataframe. The staged rows add `period_start`
 * and leave out `rank`, a position in one sort order.
 */
describe('fetchFramesTool — staged column names (#253)', () => {
  const stagedColumns = [
    'cik',
    'company_name',
    'ticker',
    'value',
    'location',
    'period_start',
    'period_end',
    'accession_number',
  ];

  it('hands the canvas rows keyed as the inline rows, company_name included', async () => {
    const registerDataframe = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);

    const result = await runToolContract(fetchFramesTool, { concept: 'revenue', period: 'CY2023' });

    const { rows } = at(registerDataframe.mock.calls, 0)[1];
    expect(rows.map((row: Record<string, unknown>) => Object.keys(row))).toEqual([
      stagedColumns,
      stagedColumns,
      stagedColumns,
    ]);
    expect(rows.map((row: Record<string, unknown>) => [row.cik, row.company_name])).toEqual([
      ['0001018724', 'AMAZON COM INC'],
      ['0000320193', 'Apple Inc.'],
      ['0001652044', 'Alphabet Inc.'],
    ]);
    // The inline rows keep their keys, and name each CIK as the staged row does.
    const data = (result.structuredContent as { data: Array<Record<string, unknown>> }).data;
    expect(data.map((row) => Object.keys(row))).toEqual(
      data.map(() => [
        'rank',
        'company_name',
        'cik',
        'ticker',
        'value',
        'location',
        'period_end',
        'accession_number',
      ]),
    );
    expect(data.map((row) => [row.cik, row.company_name])).toEqual([
      ['0001018724', 'AMAZON COM INC'],
      ['0000320193', 'Apple Inc.'],
      ['0001652044', 'Alphabet Inc.'],
    ]);
  });

  describe('on the real DuckDB canvas', () => {
    let exportRoot: string;
    let canvas: DataCanvas;

    beforeAll(() => {
      process.env.EDGAR_USER_AGENT ??= 'test test@example.com';
    });

    beforeEach(() => {
      exportRoot = mkdtempSync(join(tmpdir(), 'secedgar-frames-'));
      const provider = new DuckdbProvider({
        memoryLimitMb: 256,
        exportRootPath: exportRoot,
        defaultRowLimit: 10_000,
        schemaSniffRows: 100,
      });
      canvas = new DataCanvas(
        provider,
        new CanvasRegistry(provider, {
          ttlMs: 60_000,
          absoluteCapMs: 600_000,
          maxCanvasesPerTenant: 100,
          sweeperIntervalMs: 0,
        }),
      );
      vi.mocked(getCanvasBridge).mockReturnValue(
        new CanvasBridge(canvas, { listingEnabled: true }),
      );
    });

    afterEach(async () => {
      await canvas.shutdown(createMockContext());
      rmSync(exportRoot, { recursive: true, force: true });
    });

    it('binds company_name and not entity_name in secedgar_dataframe_query', async () => {
      const staging = createMockContext({ errors: fetchFramesTool.errors });
      const frames = await fetchFramesTool.handler(
        fetchFramesTool.input.parse({ concept: 'revenue', period: 'CY2023' }),
        staging,
      );
      const dataset = frames.dataset?.name;
      expect(dataset).toMatch(/^df_[A-Z0-9]{5}_[A-Z0-9]{5}$/);
      /** A later call of the same tenant: its own context over the same tenant store. */
      const query = () => ({
        ...createMockContext({ errors: dataframeQueryTool.errors }),
        state: staging.state,
      });

      const described = await getCanvasBridge()?.describe(query(), dataset);
      expect(described?.[0]?.columnSchema.map((column) => column.name)).toEqual(stagedColumns);

      const bound = await dataframeQueryTool.handler(
        dataframeQueryTool.input.parse({
          sql: `SELECT company_name FROM ${dataset} ORDER BY cik`,
        }),
        query(),
      );
      expect(bound.rows).toEqual([
        { company_name: 'Apple Inc.' },
        { company_name: 'AMAZON COM INC' },
        { company_name: 'Alphabet Inc.' },
      ]);

      const refused = await caught(
        dataframeQueryTool.handler(
          dataframeQueryTool.input.parse({ sql: `SELECT entity_name FROM ${dataset}` }),
          query(),
        ),
      );
      expect(refused.data.reason).toBe('invalid_sql');
      expect(`${refused.message} ${JSON.stringify(refused.data)}`).toContain('"company_name"');
    });
  });
});

// ---- #293: single-word TitleCase raw XBRL tags & friendly fallback ----

describe('fetchFramesTool — single-word TitleCase raw tags (#293)', () => {
  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  });

  it('reads raw us-gaap:Cash when a frame exists, with no fallback caveat or unqueried_tags', async () => {
    const cashFrame: FramesResponse = {
      ...mockFramesResponse,
      ccp: 'CY2024Q4I',
      tag: 'Cash',
      label: 'Cash',
      pts: 1142,
    };
    mockApi.tryGetFrames.mockImplementation(async (_tax, tag) =>
      tag === 'Cash' ? cashFrame : null,
    );

    const result = await runToolContract(fetchFramesTool, {
      concept: 'Cash',
      period: 'CY2024Q4I',
    });
    const output = fetchFramesTool.output.parse(result.structuredContent);

    expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFrames).toHaveBeenCalledWith(
      'us-gaap',
      'Cash',
      'USD',
      'CY2024Q4I',
      expect.any(CallScope),
    );
    expect(output.concept).toBe('Cash');
    expect(output.unqueried_tags).toEqual([]);
    expect(output.related_tags).toEqual([]);
    expect(output.caveats).toEqual([]);
    expect(blockText(result.content)).toContain('[XBRL: us-gaap:Cash]');
  });

  it('falls back from Revenue to friendly revenue with a caveat surviving canvas guidance and truncation', async () => {
    vi.mocked(getCanvasBridge).mockReturnValueOnce({
      registerDataframe: vi.fn().mockResolvedValue({
        tableName: 'df_FALLB_00001',
        rowCount: 3,
        expiresAt: '2026-12-07T00:00:00.000Z',
        columnSchema: [],
      }),
    } as never);
    mockApi.tryGetFrames.mockImplementation(async (_tax, tag) =>
      tag === 'RevenueFromContractWithCustomerExcludingAssessedTax' ? mockFramesResponse : null,
    );

    const result = await runToolContract(fetchFramesTool, {
      concept: 'Revenue',
      period: 'CY2023',
      limit: 1,
    });
    const output = fetchFramesTool.output.parse(result.structuredContent);

    expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(2);
    expect(output.concept).toBe('RevenueFromContractWithCustomerExcludingAssessedTax');
    expect(output.unqueried_tags).toEqual([
      'Revenues',
      'RevenueFromContractWithCustomerIncludingAssessedTax',
      'SalesRevenueNet',
      'SalesRevenueGoodsNet',
    ]);
    expect(output.caveats).toEqual([expect.stringContaining('No raw XBRL tag "Revenue"')]);
    expect(output.caveats[0]).toContain('"revenue"');
    // Caveat survives canvas dataframeGuidance + limit truncation on both surfaces.
    expect(result.structuredContent).toMatchObject({
      truncated: true,
      notice: expect.stringContaining('df_FALLB_00001'),
    });
    expect(blockText(result.content)).toContain('Caveat: No raw XBRL tag "Revenue"');
  });

  it('falls back from Cash to friendly cash when raw Cash has no frame, restoring related_tags', async () => {
    const friendlyCashFrame: FramesResponse = {
      ...mockFramesResponse,
      ccp: 'CY2024Q4I',
      tag: 'CashAndCashEquivalentsAtCarryingValue',
      label: 'Cash and Cash Equivalents, at Carrying Value',
    };
    mockApi.tryGetFrames.mockImplementation(async (_tax, tag) =>
      tag === 'CashAndCashEquivalentsAtCarryingValue' ? friendlyCashFrame : null,
    );

    const result = await runToolContract(fetchFramesTool, {
      concept: 'Cash',
      period: 'CY2024Q4I',
    });
    const output = fetchFramesTool.output.parse(result.structuredContent);

    expect(output.concept).toBe('CashAndCashEquivalentsAtCarryingValue');
    expect(output.related_tags.map((r) => r.tag)).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
    expect(output.caveats).toEqual([expect.stringContaining('No raw XBRL tag "Cash"')]);
  });

  it.each(['Assets', 'Liabilities', 'Goodwill'] as const)(
    'sends no duplicate 404 request for single-tag %s',
    async (tag) => {
      mockApi.tryGetFrames.mockResolvedValue(null);

      const result = await runToolContract(fetchFramesTool, {
        concept: tag,
        period: 'CY2024',
      });
      expect(result.isError).toBe(true);
      expect(wireError(result).data.reason).toBe('no_data');
      expect(mockApi.tryGetFrames).toHaveBeenCalledTimes(1);
    },
  );
});
