/**
 * @fileoverview Tests for get-financials tool — XBRL financial data retrieval.
 * @module tests/mcp-server/tools/definitions/get-financials.tool
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { CanvasRegistry, DataCanvas, DuckdbProvider } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGetFinancialsTool,
  getFinancialsTool,
} from '@/mcp-server/tools/definitions/get-financials.tool.js';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { resolveConcept } from '@/services/edgar/concept-map.js';
import type {
  CompanyConceptResponse,
  CompanyConceptUnit,
  CompanyFactsResponse,
} from '@/services/edgar/types.js';

vi.mock('@/services/edgar/edgar-api-service.js', () => ({
  getEdgarApiService: vi.fn(),
  initEdgarApiService: vi.fn(),
}));
vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({ rateLimitRps: 10, mirrorFallbackLive: true, datasetTtlSeconds: 60 }),
}));

// Partial mock: the canvas accessors are stubbed, but `dataframeGuidance` stays
// real so the staged-dataframe pointer is asserted against the shipped wording.
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
  toDatasetField: vi.fn(),
}));

import {
  CanvasBridge,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import {
  allText,
  at,
  bag,
  blockText,
  caught,
  records,
  recoveryHint,
  wireError,
} from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';
import { recordedConcept, recordedFacts } from '../../../support/recorded-series.js';
import { feed } from '../../../support/submissions-feed.js';
import { TSLA_OCF_FACTS } from '../../../support/tsla-ocf-facts.js';

const mockConceptResponse: CompanyConceptResponse = {
  cik: 320193,
  entityName: 'Apple Inc.',
  label: 'Revenue From Contract With Customer Excluding Assessed Tax',
  tag: 'RevenueFromContractWithCustomerExcludingAssessedTax',
  taxonomy: 'us-gaap',
  units: {
    USD: [
      {
        accn: '0000320193-23-000106',
        end: '2023-09-30',
        filed: '2023-11-03',
        form: '10-K',
        fp: 'FY',
        frame: 'CY2023',
        fy: 2023,
        val: 383285000000,
      },
      {
        accn: '0000320193-23-000077',
        end: '2023-07-01',
        filed: '2023-08-04',
        form: '10-Q',
        fp: 'Q3',
        frame: 'CY2023Q3',
        fy: 2023,
        val: 81797000000,
        start: '2023-04-02',
      },
      {
        accn: '0000320193-22-000108',
        end: '2022-09-24',
        filed: '2022-10-28',
        form: '10-K',
        fp: 'FY',
        frame: 'CY2022',
        fy: 2022,
        val: 394328000000,
      },
      // Entry without frame (should be deduped out)
      {
        accn: '0000320193-23-000106',
        end: '2023-09-30',
        filed: '2023-11-03',
        form: '10-K',
        fp: 'FY',
        fy: 2023,
        val: 383285000000,
      },
    ],
  },
};

const mockApi = {
  resolveCik: vi.fn(),
  tryGetCompanyConcept: vi.fn(),
  tryGetCompanyFacts: vi.fn(),
  getSubmissions: vi.fn(),
};

/**
 * The staleness caveat measures a single-concept series against the current
 * date (#102), so every fixture here would drift in and out of the two-year
 * floor as real time passes. Pinned just past the base fixture's newest period;
 * the staleness cases below set their own gaps against this instant.
 */
const NOW = '2024-06-30T00:00:00.000Z';

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as any);
  mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
  mockApi.tryGetCompanyConcept.mockResolvedValue(mockConceptResponse);
  mockApi.tryGetCompanyFacts.mockResolvedValue(null);
  mockApi.getSubmissions.mockResolvedValue(feed([]));
});

describe('getFinancialsTool', () => {
  it('returns financial data for a valid company and concept', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.company).toBe('Apple Inc.');
    expect(result.cik).toBe('0000320193');
    expect(result.unit).toBe('USD');
    expect(result.data.length).toBeGreaterThan(0);
  });

  it('resolves friendly concept names to XBRL tags', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' });
    await getFinancialsTool.handler(input, ctx);

    // Should try the first tag from revenue mapping
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
      '0000320193',
      'us-gaap',
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      expect.any(CallScope),
    );
    // The scope carries the caller's own signal, so a cancel reaches SEC (#179).
    expect(mockApi.tryGetCompanyConcept.mock.calls[0]?.[3].signal).toBe(ctx.signal);
  });

  it('passes raw XBRL tags directly when not a friendly name', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'AccountsPayableCurrent',
    });
    await getFinancialsTool.handler(input, ctx);

    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
      '0000320193',
      'us-gaap',
      'AccountsPayableCurrent',
      expect.any(CallScope),
    );
  });

  it('deduplicates by frame field', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'all',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    // 4 entries in mock, but only 3 have frame, and CY2023 appears once after dedup
    const periods = result.data.map((d) => d.period);
    expect(new Set(periods).size).toBe(periods.length);
  });

  it('filters to annual data by default', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' });
    const result = await getFinancialsTool.handler(input, ctx);

    for (const d of result.data) {
      expect(d.fiscal_period).toBe('FY');
    }
  });

  it('filters to quarterly data', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'quarterly',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    for (const d of result.data) {
      expect(d.fiscal_period).toMatch(/^Q/);
    }
  });

  it('returns all periods when period_type is all', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'all',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    const periods = result.data.map((d) => d.fiscal_period);
    expect(periods).toContain('FY');
    expect(periods).toContain('Q3');
  });

  it('pins the line fields and every row field for a single-tag series', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'all',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result).toMatchObject({
      company: 'Apple Inc.',
      cik: '0000320193',
      concept: 'RevenueFromContractWithCustomerExcludingAssessedTax',
      label: 'Revenue From Contract With Customer Excluding Assessed Tax',
      unit: 'USD',
    });
    expect(result.description).toBeUndefined();
    expect(result.data.map((d) => d.period)).toEqual(['CY2023', 'CY2023Q3', 'CY2022']);
    expect(at(result.data, 1)).toMatchObject({
      period: 'CY2023Q3',
      value: 81797000000,
      start: '2023-04-02',
      end: '2023-07-01',
      fiscal_year: 2023,
      fiscal_period: 'Q3',
      form: '10-Q',
      filed: '2023-08-04',
      accession_number: '0000320193-23-000077',
    });
  });

  it('sorts data newest first', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'all',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    for (let i = 1; i < result.data.length; i++) {
      expect(at(result.data, i - 1).end >= at(result.data, i).end).toBe(true);
    }
  });

  // ---- #48: instant concept period_type fallback ----

  it('raw instant tag (AssetsCurrent) with no period_type returns its instant series (#48)', async () => {
    // Post-fetch fallback: annual filter empties a non-empty all-instant series → return full set.
    const instantResponse: CompanyConceptResponse = {
      cik: 320193,
      entityName: 'Apple Inc.',
      label: 'Assets, Current',
      tag: 'AssetsCurrent',
      taxonomy: 'us-gaap',
      units: {
        USD: [
          {
            accn: '0000320193-23-000106',
            end: '2023-09-30',
            filed: '2023-11-03',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2023Q3I',
            fy: 2023,
            val: 135405000000,
          },
          {
            accn: '0000320193-22-000108',
            end: '2022-09-24',
            filed: '2022-10-28',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2022Q3I',
            fy: 2022,
            val: 128645000000,
          },
        ],
      },
    };
    mockApi.tryGetCompanyConcept.mockResolvedValue(instantResponse);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'AssetsCurrent' });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.data.length).toBeGreaterThan(0);
    expect(result.data.every((d) => /I$/.test(d.period))).toBe(true);
  });

  it('friendly balance-sheet concept (assets) with no period_type returns instant series (#48)', async () => {
    const balanceSheetResponse: CompanyConceptResponse = {
      cik: 320193,
      entityName: 'Apple Inc.',
      label: 'Total Assets',
      tag: 'Assets',
      taxonomy: 'us-gaap',
      units: {
        USD: [
          {
            accn: '0000320193-23-000106',
            end: '2023-09-30',
            filed: '2023-11-03',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2023Q3I',
            fy: 2023,
            val: 352755000000,
          },
          {
            accn: '0000320193-22-000108',
            end: '2022-09-24',
            filed: '2022-10-28',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2022Q3I',
            fy: 2022,
            val: 352755000000,
          },
        ],
      },
    };
    mockApi.tryGetCompanyConcept.mockResolvedValue(balanceSheetResponse);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'assets' });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.data.length).toBeGreaterThan(0);
    expect(at(result.data, 0).period).toMatch(/I$/);
  });

  it('duration concept still defaults to clean annual series (#48)', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' });
    const result = await getFinancialsTool.handler(input, ctx);

    // mockConceptResponse has CY2023 and CY2022 (annual) — these should be returned
    expect(result.data.length).toBeGreaterThan(0);
    expect(result.data.every((d) => /^CY\d{4}$/.test(d.period))).toBe(true);
  });

  it('explicit period_type: annual on an instant concept returns its fiscal-year-end values (#48, #167)', async () => {
    const balanceSheetResponse: CompanyConceptResponse = {
      cik: 320193,
      entityName: 'Apple Inc.',
      label: 'Total Assets',
      tag: 'Assets',
      taxonomy: 'us-gaap',
      units: {
        USD: [
          {
            accn: '0000320193-23-000106',
            end: '2023-09-30',
            filed: '2023-11-03',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2023Q3I',
            fy: 2023,
            val: 352755000000,
          },
          {
            accn: '0000320193-23-000077',
            end: '2023-07-01',
            filed: '2023-08-04',
            form: '10-Q',
            fp: 'Q3',
            frame: 'CY2023Q2I',
            fy: 2023,
            val: 335038000000,
          },
        ],
      },
    };
    mockApi.tryGetCompanyConcept.mockResolvedValue(balanceSheetResponse);
    // Apple's FY2023 10-K closes its year on 2023-09-30.
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          NetIncomeLoss: {
            label: 'Net Income (Loss)',
            units: {
              USD: [
                {
                  start: '2022-09-25',
                  end: '2023-09-30',
                  accn: '0000320193-23-000106',
                  filed: '2023-11-03',
                  form: '10-K',
                  fp: 'FY',
                  frame: 'CY2023',
                  fy: 2023,
                  val: 96995000000,
                },
              ],
            },
          },
        },
      },
    });
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'assets',
      period_type: 'annual',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.data.map((d) => [d.period, d.value])).toEqual([['CY2023Q3I', 352755000000]]);
  });

  // ---- #44: tag-priority-aware frame dedup ----

  it('lower tag-index wins when two tags report the same frame (#44)', async () => {
    // Simulate the Spotify case: two IFRS tags report CY2024 with the same filed date.
    // Revenue (index 0, the total) should win over RevenueFromContractsWithCustomers (index 1).
    const totalRevenue = 15_673_000_000;
    const sublineRevenue = 606_000_000;
    const frame = 'CY2024';
    const filed = '2026-02-10';

    mockApi.tryGetCompanyConcept
      .mockResolvedValueOnce({
        // index 0 tag: Revenue (total)
        cik: 1639920,
        entityName: 'Spotify Technology S.A.',
        label: 'Revenue',
        tag: 'Revenue',
        taxonomy: 'ifrs-full',
        units: {
          EUR: [
            {
              accn: '0001193125-26-040001',
              end: '2024-12-31',
              filed,
              form: '20-F',
              fp: 'FY',
              frame,
              fy: 2024,
              val: totalRevenue,
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        // index 1 tag: RevenueFromContractsWithCustomers (sub-line)
        cik: 1639920,
        entityName: 'Spotify Technology S.A.',
        label: 'Revenue From Contracts With Customers',
        tag: 'RevenueFromContractsWithCustomers',
        taxonomy: 'ifrs-full',
        units: {
          EUR: [
            {
              accn: '0001193125-26-040001',
              end: '2024-12-31',
              filed,
              form: '20-F',
              fp: 'FY',
              frame,
              fy: 2024,
              val: sublineRevenue,
            },
          ],
        },
      });

    mockApi.resolveCik.mockResolvedValue({
      cik: '0001639920',
      name: 'Spotify Technology S.A.',
      ticker: 'SPOT',
    });

    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'SPOT',
      concept: 'revenue',
      taxonomy: 'ifrs-full',
      period_type: 'annual',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.data).toHaveLength(1);
    // The total (Revenue, tag index 0) must win
    expect(at(result.data, 0).value).toBe(totalRevenue);
  });

  it('same tag / later filed wins over earlier filed (restatement) (#44)', async () => {
    const amended = 400_000_000_000;
    const original = 383_285_000_000;
    mockApi.tryGetCompanyConcept.mockResolvedValue({
      cik: 320193,
      entityName: 'Apple Inc.',
      label: 'Revenue',
      tag: 'RevenueFromContractWithCustomerExcludingAssessedTax',
      taxonomy: 'us-gaap',
      units: {
        USD: [
          {
            accn: '0000320193-23-000106',
            end: '2023-09-30',
            filed: '2023-11-03',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2023',
            fy: 2023,
            val: original,
          },
          {
            accn: '0000320193-24-000001',
            end: '2023-09-30',
            filed: '2024-01-15', // Later filed = restatement
            form: '10-K/A',
            fp: 'FY',
            frame: 'CY2023',
            fy: 2023,
            val: amended,
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'annual',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.data).toHaveLength(1);
    // Later filed (restatement) wins within the same tag
    expect(at(result.data, 0).value).toBe(amended);
  });

  it('IFRS revenue ifrsTags lists the IAS 1 total (Revenue) first (#44)', () => {
    // Guards the reorder half of #44: the consolidated total must sit at index 0
    // so the tag-priority dedup keeps it over the RevenueFromContractsWithCustomers sub-line.
    const mapping = resolveConcept('revenue');
    expect(mapping?.ifrsTags?.[0]).toBe('Revenue');
    expect(mapping?.ifrsTags).toContain('RevenueFromContractsWithCustomers');
  });

  it('throws notFound when company not found', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'XYZNOTREAL', concept: 'revenue' });

    await expect(getFinancialsTool.handler(input, ctx)).rejects.toThrow(/not found/);
  });

  it('throws ambiguous_company when resolveCik returns multiple matches (#23)', async () => {
    mockApi.resolveCik.mockResolvedValue([
      { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' },
      { cik: '0006084276', name: 'Apple Bank for Savings', ticker: undefined },
    ]);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'Apple', concept: 'revenue' });

    await expect(getFinancialsTool.handler(input, ctx)).rejects.toMatchObject({
      data: {
        reason: 'ambiguous_company',
        matches: expect.arrayContaining([
          expect.objectContaining({ cik: '0000320193', name: 'Apple Inc.' }),
        ]),
      },
    });
  });

  it('caps ambiguous_company matches at 10 (#23)', async () => {
    const manyMatches = Array.from({ length: 15 }, (_, i) => ({
      cik: `000000000${i}`,
      name: `Company ${i}`,
      ticker: undefined,
    }));
    mockApi.resolveCik.mockResolvedValue(manyMatches);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'Company', concept: 'revenue' });

    await expect(getFinancialsTool.handler(input, ctx)).rejects.toMatchObject({
      data: {
        reason: 'ambiguous_company',
        matches: expect.arrayContaining([expect.objectContaining({ cik: '0000000000' })]),
      },
    });
    const err = await caught(getFinancialsTool.handler(input, ctx));
    expect(records(err.data.matches).length).toBeLessThanOrEqual(10);
  });

  it('renders the ambiguous_company candidates in the message, not just error data (#90)', async () => {
    mockApi.resolveCik.mockResolvedValue([
      { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' },
      { cik: '0001418121', name: 'Apple Hospitality REIT, Inc.', ticker: 'APLE' },
      { cik: '0006084276', name: 'Apple Bank for Savings', ticker: undefined },
    ]);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'Apple', concept: 'revenue' });

    const err = await caught(getFinancialsTool.handler(input, ctx));
    // CIK, name, and ticker (when present) all reach the text surface, so a
    // content-only client can act on the "retry with a ticker or CIK" recovery.
    expect(err.message).toContain('0000320193 Apple Inc. (AAPL)');
    expect(err.message).toContain('0001418121 Apple Hospitality REIT, Inc. (APLE)');
    expect(err.message).toContain('0006084276 Apple Bank for Savings');
    // Text and structured data are built from one capped list, so they cannot drift.
    for (const m of records(err.data.matches)) expect(err.message).toContain(m.cik);
  });

  it('caps the rendered ambiguous_company candidate list at 10 (#90)', async () => {
    const manyMatches = Array.from({ length: 15 }, (_, i) => ({
      cik: `000000001${i}`,
      name: `Company ${i}`,
      ticker: undefined,
    }));
    mockApi.resolveCik.mockResolvedValue(manyMatches);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'Company', concept: 'revenue' });

    const err = await caught(getFinancialsTool.handler(input, ctx));
    expect(err.message).toContain('0000000010 Company 0');
    expect(err.message).toContain('0000000019 Company 9');
    expect(err.message).not.toContain('Company 10');
  });

  it('uses ifrsTags when taxonomy is ifrs-full for a friendly name (#19)', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'SPOT',
      concept: 'revenue',
      taxonomy: 'ifrs-full',
    });
    await getFinancialsTool.handler(input, ctx);

    // Should use the IFRS tags in order (Revenue first per #44 reorder)
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
      '0000320193',
      'ifrs-full',
      'Revenue',
      expect.any(CallScope),
    );
    // Should also try the sub-line tag
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
      '0000320193',
      'ifrs-full',
      'RevenueFromContractsWithCustomers',
      expect.any(CallScope),
    );
    // Should NOT have been called with a us-gaap tag under ifrs-full
    expect(mockApi.tryGetCompanyConcept).not.toHaveBeenCalledWith(
      '0000320193',
      'ifrs-full',
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      expect.any(CallScope),
    );
  });

  it('falls back to standard tags for ifrs-full when concept has no ifrsTags with no related side-reads (#19, #313)', async () => {
    // notes_payable has no ifrsTags — IFRS has no element for the notes/debt
    // split — so the standard tag is queried under the requested taxonomy with no
    // us-gaap related-tag side-reads.
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'SPOT',
      concept: 'notes_payable',
      taxonomy: 'ifrs-full',
    });
    await getFinancialsTool.handler(input, ctx);

    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
      '0000320193',
      'ifrs-full',
      'NotesPayable',
      expect.any(CallScope),
    );
    const scopeArg = mockApi.tryGetCompanyConcept.mock.calls[0]?.[3] as CallScope;
    expect(scopeArg.sideRead).toBe(false);
  });

  it('throws notFound when no XBRL data exists', async () => {
    mockApi.tryGetCompanyConcept.mockResolvedValue(null);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' });

    await expect(getFinancialsTool.handler(input, ctx)).rejects.toThrow(/No XBRL data/);
  });

  it('tries multiple tags for friendly names and merges results', async () => {
    // First tag 404s (returned as null), second succeeds
    mockApi.tryGetCompanyConcept
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(mockConceptResponse);

    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.tags_tried).toBeDefined();
    expect(result.tags_tried!.length).toBeGreaterThan(1);
    expect(result.data.length).toBeGreaterThan(0);
  });

  it('re-throws non-404 errors', async () => {
    mockApi.tryGetCompanyConcept.mockRejectedValue(new Error('500 Internal Server Error'));
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' });

    await expect(getFinancialsTool.handler(input, ctx)).rejects.toThrow(/500/);
  });

  it('omits tags_tried when only one tag was needed', async () => {
    // Raw XBRL tag → single tag tried
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'AccountsPayableCurrent',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.tags_tried).toBeUndefined();
  });

  it('caps inline data[] to the most-recent N when limit is set (#32)', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'all',
      limit: 1,
    });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.data).toHaveLength(1);
    // Series is newest-first, so the single inline row is the most recent period.
    expect(at(result.data, 0).period).toBe('CY2023');
  });

  it('returns every period inline when limit is omitted (#32)', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'all',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    // 3 frame-bearing entries in the mock (CY2023, CY2023Q3, CY2022).
    expect(result.data).toHaveLength(3);
  });

  it('format() flags the inline slice against the full dataframe series (#32)', () => {
    const output = {
      company: 'Apple Inc.',
      cik: '0000320193',
      concept: 'Revenues',
      label: 'Revenue',
      unit: 'USD',
      data: [
        {
          period: 'CY2023',
          value: 383285000000,
          end: '2023-09-30',
          fiscal_year: 2023,
          fiscal_period: 'FY',
          form: '10-K',
          filed: '2023-11-03',
          accession_number: '0000320193-23-000106',
          tag: 'Revenues',
        },
      ],
      dataset: {
        name: 'df_ABCDE_FGHIJ',
        row_count: 5,
        expires_at: '2026-05-18T00:00:00.000Z',
      },
    };
    const blocks = getFinancialsTool.format!(output);
    expect(blockText(blocks)).toContain('showing the 1 most-recent of 5 periods');
    expect(blockText(blocks)).toContain('df_ABCDE_FGHIJ');
  });

  it('formats USD values scaled by magnitude', () => {
    const output = {
      company: 'Apple Inc.',
      cik: '0000320193',
      concept: 'Revenues',
      label: 'Revenue',
      unit: 'USD',
      data: [
        {
          period: 'CY2023',
          value: 383285000000,
          end: '2023-09-30',
          fiscal_year: 2023,
          fiscal_period: 'FY',
          form: '10-K',
          filed: '2023-11-03',
          accession_number: '0000320193-23-000106',
          tag: 'Revenues',
        },
      ],
    };
    const blocks = getFinancialsTool.format!(output);
    expect(blocks).toHaveLength(1);
    expect(blockText(blocks)).toContain('Revenue');
    expect(blockText(blocks)).toContain('CY2023: $383.29B (raw 383285000000)');
  });

  it('formats USD/shares values with decimal', () => {
    const output = {
      company: 'Apple Inc.',
      cik: '0000320193',
      concept: 'EarningsPerShareDiluted',
      label: 'EPS (Diluted)',
      unit: 'USD/shares',
      data: [
        {
          period: 'CY2023',
          value: 6.13,
          end: '2023-09-30',
          fiscal_year: 2023,
          fiscal_period: 'FY',
          form: '10-K',
          filed: '2023-11-03',
          accession_number: '0000320193-23-000106',
          tag: 'EarningsPerShareDiluted',
        },
      ],
    };
    const blocks = getFinancialsTool.format!(output);
    expect(blockText(blocks)).toContain('$6.13');
  });
});

/**
 * An ambiguous_company error counts every candidate beside the 10 it lists, and a partial list
 * says so (#229). The wording is tabled in tests/mcp-server/tools/ambiguous-matches.test.ts.
 */
describe('getFinancialsTool — ambiguous_company total_matches (#229)', () => {
  const companies = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      cik: String(i).padStart(10, '0'),
      name: `Company ${i}`,
      ticker: `C${i}`,
    }));
  const call = () => runToolContract(getFinancialsTool, { company: 'Company', concept: 'revenue' });

  it('lists 10 of 15 and ends the message with the Showing sentence', async () => {
    mockApi.resolveCik.mockResolvedValue(companies(15));

    const result = await call();

    const error = wireError(result);
    const listed = companies(10)
      .map((c) => `${c.cik} ${c.name} (${c.ticker})`)
      .join(', ');
    expect(error.message).toBe(
      `'Company' matches multiple companies: ${listed}. Retry with one of these tickers or 10-digit CIKs. Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.`,
    );
    expect(error.data).toMatchObject({
      reason: 'ambiguous_company',
      matches: companies(10),
      total_matches: 15,
    });
    expect(readCommonMark(blockText(result.content))).toContain(
      'Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.',
    );
    expect(mockApi.tryGetCompanyConcept).not.toHaveBeenCalled();
  });

  it('counts a complete list as its length, with no sentence', async () => {
    mockApi.resolveCik.mockResolvedValue(companies(2));

    const error = wireError(await call());

    expect(error.message).toBe(
      "'Company' matches multiple companies: 0000000000 Company 0 (C0), 0000000001 Company 1 (C1). Retry with one of these tickers or 10-digit CIKs.",
    );
    expect(error.data).toMatchObject({ matches: companies(2), total_matches: 2 });
  });
});

/**
 * A ticker spelling EDGAR does not list, read as one it does (#235): the resolver's note reaches
 * both surfaces as `resolvedAs`, and a non-US listing's miss says why. The readings and the
 * sentence are tabled at their own seams (resolve-cik and listing-codes tests); these cases prove
 * the wiring, one per side.
 */
describe('getFinancialsTool — ticker readings (#235)', () => {
  const NON_US =
    'The .T suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.';

  it('carries the reading on both surfaces', async () => {
    const reading = 'AAPL.O read as AAPL (Apple Inc.)';
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000320193',
      name: 'Apple Inc.',
      ticker: 'AAPL',
      reading,
    });

    const result = await runToolContract(getFinancialsTool, {
      company: 'AAPL.O',
      concept: 'revenue',
    });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(reading);
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${reading}⟩`,
    );
  });

  it('carries no note for a match no reading produced', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'AAPL',
      concept: 'revenue',
    });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).not.toHaveProperty('resolvedAs');
    expect(allText(result)).not.toContain('Resolved as');
  });

  it('adds the non-US listing sentence to company_not_found, before any data request', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await runToolContract(getFinancialsTool, {
      company: '7203.T',
      concept: 'revenue',
    });

    const error = wireError(result);
    expect(error.message).toBe(`Company '7203.T' not found. ${NON_US}`);
    expect(error.data).toMatchObject({
      reason: 'company_not_found',
      recovery: { hint: 'Use a ticker symbol or 10-digit CIK number for an exact match.' },
    });
    expect(readCommonMark(blockText(result.content))).toContain(NON_US);
    expect(mockApi.tryGetCompanyConcept).not.toHaveBeenCalled();
  });

  it('reads the input as the resolver does, around its whitespace', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const error = wireError(
      await runToolContract(getFinancialsTool, { company: '7203.T ', concept: 'revenue' }),
    );

    expect(error.message).toBe(`Company '7203.T ' not found. ${NON_US}`);
  });

  it('keeps the message unchanged for any other miss', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const error = wireError(
      await runToolContract(getFinancialsTool, { company: 'XYZNOTREAL', concept: 'revenue' }),
    );

    expect(error.message).toBe("Company 'XYZNOTREAL' not found.");
    expect(error.data).toMatchObject({ reason: 'company_not_found' });
  });
});

/**
 * Each period's figure beside its raw value (#222): a USD value scaled by its own magnitude, a
 * per-share value and any other unit to every digit. The scale rule itself is tabled in
 * tests/mcp-server/tools/format-usd.test.ts; these cases prove the wiring per unit.
 */
describe('getFinancialsTool — value rendering by unit (#222)', () => {
  /** format() text of a one-period series in `unit` holding `value`. */
  const render = (unit: string, value: number) =>
    blockText(
      getFinancialsTool.format!(
        getFinancialsTool.output.parse({
          company: 'VIVOS INC',
          cik: '0001449349',
          concept: 'Revenues',
          label: 'Revenues',
          unit,
          data: [
            {
              period: 'CY2023',
              value,
              start: '2023-01-01',
              end: '2023-12-31',
              fiscal_year: 2024,
              fiscal_period: 'FY',
              form: '10-K',
              filed: '2025-03-24',
              accession_number: '0001449349-25-000005',
              tag: 'Revenues',
            },
          ],
        }),
      ),
    );

  it('scales a USD value by its own magnitude, so a small one never reads as zero', () => {
    expect(render('USD', 19500)).toContain(
      'CY2023: $19.50K (raw 19500) | 2023-01-01 → 2023-12-31 |',
    );
  });

  it('renders a per-share value to every digit', () => {
    expect(render('USD/shares', 0.004)).toContain('CY2023: $0.004 (raw 0.004) |');
  });

  it('keeps every digit of any other unit', () => {
    expect(render('pure', 0.0004)).toContain('CY2023: 0.0004 (raw 0.0004) |');
  });
});

/**
 * SEC strings in content[] read back under CommonMark as structuredContent carries them (#221):
 * the label in bold, the company before its CIK, the description on its own line, and a caveat
 * that quotes the label. The caveat is composed with the label as SEC serves it and escaped
 * only where format() renders it, so structuredContent carries no escapes.
 */
describe('getFinancialsTool — SEC strings read back from content[] (#221)', () => {
  it('renders the label, company, description, and caveats so a CommonMark parse reads each back', async () => {
    const company = 'ACME *x* _y_ `z` [a](b) &amp; \\DE\\';
    const label = 'Sales *Revenue* _Goods_ `Net` [x](y) &amp; (Deprecated 2018-01-31) \\';
    const description = '1. Amount *x* _y_ `z` [a](b) &amp; \\';
    mockApi.resolveCik.mockResolvedValue({ cik: '0000091419', name: company, ticker: 'SJM' });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string): Promise<CompanyConceptResponse | null> =>
        tag === 'SalesRevenueGoodsNet'
          ? {
              cik: 91419,
              entityName: company,
              label,
              description,
              tag,
              taxonomy: 'us-gaap',
              units: {
                USD: [
                  {
                    accn: '0000091419-18-000030',
                    end: '2018-04-30',
                    filed: '2018-06-14',
                    form: '10-K',
                    fp: 'FY',
                    frame: 'CY2017',
                    fy: 2018,
                    val: 7_357_100_000,
                  },
                ],
              },
            }
          : null,
    );

    const result = await runToolContract(getFinancialsTool, { company: 'SJM', concept: 'revenue' });
    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect([output.company, output.label, output.description]).toEqual([
      company,
      label,
      description,
    ]);
    const caveat = at(output.caveats);
    expect(caveat).toContain(`SEC labels it "${label}".`);

    const lines = readCommonMark(blockText(result.content)).split('\n');
    expect(lines).toContain(
      `⟨strong⟩${output.label}⟨/strong⟩ — ${output.company} (CIK 0000091419, USD)`,
    );
    expect(lines).toContain(output.description);
    expect(lines).toContain(`Caveat: ${caveat}`);
  });
});

describe('quarters SEC gives no frame (#95, #358)', () => {
  const recorded = (ticker: string, cik: string, name: string) => {
    const payload = recordedFacts(ticker);
    mockApi.resolveCik.mockResolvedValue({ cik, name, ticker });
    mockApi.tryGetCompanyConcept.mockImplementation(async (_cik, taxonomy, tag) =>
      recordedConcept(payload, taxonomy, tag),
    );
  };
  const quarterly = (input: Parameters<typeof runToolContract<typeof getFinancialsTool>>[1]) =>
    runToolContract(getFinancialsTool, { period_type: 'quarterly', ...input });

  it('answers the last eight quarters with the derived ones marked, on both surfaces', async () => {
    recorded('MSFT', '0000789019', 'MICROSOFT CORP');
    const result = await quarterly({ company: 'MSFT', concept: 'revenue', limit: 8 });
    const { caveats, data } = getFinancialsTool.output.parse(result.structuredContent);

    expect(data.map((d) => [d.period, d.value, d.derived_from !== undefined])).toEqual([
      ['CY2026Q3', 92_279e6, false],
      ['CY2026Q2', 90_007e6, true],
      ['CY2026Q1', 82_886e6, false],
      ['CY2025Q4', 81_273e6, false],
      ['CY2025Q3', 77_673e6, false],
      ['CY2025Q2', 76_441e6, true],
      ['CY2025Q1', 70_066e6, false],
      ['CY2024Q4', 69_632e6, false],
    ]);
    expect(data[1]).toMatchObject({
      start: '2026-04-01',
      end: '2026-06-30',
      form: '10-K',
      accession_number: '0001193125-26-323660',
      derived_from: [
        {
          value: 331_839e6,
          start: '2025-07-01',
          end: '2026-06-30',
          accession_number: '0001193125-26-323660',
        },
        {
          value: 241_832e6,
          start: '2025-07-01',
          end: '2026-03-31',
          accession_number: '0001193125-26-191507',
        },
      ],
    });
    expect(caveats).toBeUndefined();
    expect(blockText(result.content)).toContain(
      'CY2026Q2: $90.01B (raw 90007000000) | derived, not reported: 331839000000 (2025-07-01 → 2026-06-30) [0001193125-26-323660] − 241832000000 (2025-07-01 → 2026-03-31) [0001193125-26-191507] | 2026-04-01 → 2026-06-30 | 10-K',
    );
  });

  it('puts a derived quarter beside the year it closes under period_type all, and none under annual', async () => {
    recorded('MSFT', '0000789019', 'MICROSOFT CORP');
    const periods = async (periodType: 'all' | 'annual') =>
      getFinancialsTool.output
        .parse(
          (await quarterly({ company: 'MSFT', concept: 'revenue', period_type: periodType }))
            .structuredContent,
        )
        .data.map((d) => d.period);

    expect((await periods('all')).slice(0, 3)).toEqual(['CY2026Q3', 'CY2026', 'CY2026Q2']);
    expect(await periods('annual')).toEqual(['CY2026', 'CY2025']);
  });

  it('names the quarters of a per-share value it cannot derive, on both surfaces', async () => {
    recorded('MSFT', '0000789019', 'MICROSOFT CORP');
    const result = await quarterly({ company: 'MSFT', concept: 'eps_diluted' });
    const { caveats, data } = getFinancialsTool.output.parse(result.structuredContent);

    expect(data.some((d) => d.derived_from)).toBe(false);
    expect(caveats).toEqual([
      "SEC's XBRL data holds no quarterly value for 2025-04-01 to 2025-06-30 and 2026-04-01 to 2026-06-30. The quarters of eps_diluted do not add up to the year, so they are not derived from longer periods. Look for them in the earnings releases (8-K item 2.02, listed by secedgar_get_material_events, or a foreign private issuer's 6-K).",
    ]);
    expect(readCommonMark(blockText(result.content))).toContain(`Caveat: ${caveats?.[0]}`);
  });

  it('reads net income once to test the basis, and only when a quarter could be derived', async () => {
    recorded('MSFT', '0000789019', 'MICROSOFT CORP');
    const tagsRead = () => mockApi.tryGetCompanyConcept.mock.calls.map((call) => call[2]);

    await quarterly({ company: 'MSFT', concept: 'eps_diluted' });
    expect(tagsRead()).not.toContain('NetIncomeLoss');
    await quarterly({ company: 'MSFT', concept: 'operating_cash_flow' });
    expect(tagsRead().filter((tag) => tag === 'NetIncomeLoss')).toHaveLength(1);
  });

  it.each([
    [
      '503 service unavailable',
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC unavailable', {
        reason: 'sec_unavailable',
        status: 503,
      }),
    ],
    [
      '500 internal error',
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC internal error', {
        reason: 'sec_unavailable',
        status: 500,
      }),
    ],
    [
      '429 rate limited',
      new McpError(JsonRpcErrorCode.RateLimited, 'Rate limited', { reason: 'rate_limited' }),
    ],
    ['timeout', new DOMException('Recast-check read deadline passed', 'TimeoutError')],
  ] as const)(
    'degrades cleanly when NetIncomeLoss recast read fails with %s: single side-read attempt, reported rows returned, derived quarters withheld with caveat (#358)',
    async (_label, failure) => {
      const payload = recordedFacts('MSFT');
      mockApi.resolveCik.mockResolvedValue({
        cik: '0000789019',
        name: 'MICROSOFT CORP',
        ticker: 'MSFT',
      });
      const recastScopes: CallScope[] = [];
      mockApi.tryGetCompanyConcept.mockImplementation(async (_cik, taxonomy, tag, scope) => {
        if (tag === 'NetIncomeLoss') {
          recastScopes.push(scope);
          throw failure;
        }
        return recordedConcept(payload, taxonomy, tag);
      });

      const result = await quarterly({ company: 'MSFT', concept: 'revenue', limit: 4 });
      expect(result.isError).toBeFalsy();
      const { caveats, data } = getFinancialsTool.output.parse(result.structuredContent);

      // Single best-effort side-read attempt on its own deadline-wrapped CallScope.
      expect(recastScopes).toHaveLength(1);
      expect(recastScopes[0]?.sideRead).toBe(true);
      expect(recastScopes[0]?.singleAttempt).toBe(true);

      // Returns all 4 reported framed rows (v0.23.5 behavior), with derived CY2026Q2 withheld.
      expect(data.map((d) => [d.period, d.value, d.derived_from !== undefined])).toEqual([
        ['CY2026Q3', 92_279e6, false],
        ['CY2026Q1', 82_886e6, false],
        ['CY2025Q4', 81_273e6, false],
        ['CY2025Q3', 77_673e6, false],
      ]);

      expect(caveats).toEqual([
        'Unframed and derived quarters were withheld because reading NetIncomeLoss to check for restatements failed. Only reported framed periods are shown; retry to include derived quarters.',
      ]);
      expect(readCommonMark(blockText(result.content))).toContain(`Caveat: ${caveats?.[0]}`);
    },
  );

  it('derives quarters normally when NetIncomeLoss returns 404 (null) (#358)', async () => {
    const payload = recordedFacts('MSFT');
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000789019',
      name: 'MICROSOFT CORP',
      ticker: 'MSFT',
    });
    const recastScopes: CallScope[] = [];
    mockApi.tryGetCompanyConcept.mockImplementation(async (_cik, taxonomy, tag, scope) => {
      if (tag === 'NetIncomeLoss') {
        recastScopes.push(scope);
        return null;
      }
      return recordedConcept(payload, taxonomy, tag);
    });

    const result = await quarterly({ company: 'MSFT', concept: 'revenue', limit: 4 });
    expect(result.isError).toBeFalsy();
    const { caveats, data } = getFinancialsTool.output.parse(result.structuredContent);

    expect(recastScopes).toHaveLength(1);
    expect(recastScopes[0]?.sideRead).toBe(true);
    expect(recastScopes[0]?.singleAttempt).toBe(true);
    expect(data.map((d) => [d.period, d.value, d.derived_from !== undefined])).toEqual([
      ['CY2026Q3', 92_279e6, false],
      ['CY2026Q2', 90_007e6, true],
      ['CY2026Q1', 82_886e6, false],
      ['CY2025Q4', 81_273e6, false],
    ]);
    expect(caveats).toBeUndefined();
  });

  it('rethrows caller cancellation when AbortController aborts during NetIncomeLoss recast read (#358)', async () => {
    const payload = recordedFacts('MSFT');
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000789019',
      name: 'MICROSOFT CORP',
      ticker: 'MSFT',
    });
    const controller = new AbortController();
    let seenScope: CallScope | undefined;
    mockApi.tryGetCompanyConcept.mockImplementation(async (_cik, taxonomy, tag, scope) => {
      if (tag === 'NetIncomeLoss') {
        seenScope = scope;
        return await new Promise((_resolve, reject) => {
          scope.signal.addEventListener('abort', () => reject(scope.signal.reason), { once: true });
          controller.abort('client cancelled');
        });
      }
      return recordedConcept(payload, taxonomy, tag);
    });

    const ctx = createMockContext({
      signal: controller.signal,
      errors: getFinancialsTool.errors,
    });
    const input = getFinancialsTool.input.parse({
      company: 'MSFT',
      concept: 'revenue',
      period_type: 'quarterly',
      limit: 4,
    });

    await expect(getFinancialsTool.handler(input, ctx)).rejects.toBe('client cancelled');
    expect(seenScope?.sideRead).toBe(true);
    expect(seenScope?.singleAttempt).toBe(true);
    expect(seenScope?.signal).not.toBe(controller.signal);
    expect(seenScope?.signal.aborted).toBe(true);
  });

  it('tells a new registrant’s missing periods apart, naming the CIK that held the ticker without duplicating resolvedAs (#359)', async () => {
    const earlierHolderReading =
      "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file";
    recorded('XOM', '0002115436', 'ExxonMobil Holdings Corp');
    mockApi.resolveCik.mockResolvedValue({
      cik: '0002115436',
      earlierHolderCik: '0000034088',
      earlierHolderReading,
      name: 'ExxonMobil Holdings Corp',
      reading: earlierHolderReading,
      ticker: 'XOM',
    });
    const result = await quarterly({ company: 'XOM', concept: 'revenue' });
    const { caveats, data } = getFinancialsTool.output.parse(result.structuredContent);

    expect(data.map((d) => d.period)).toEqual([
      'CY2026Q3',
      'CY2026Q2',
      'CY2026Q1',
      'CY2025Q3',
      'CY2025Q2',
      'CY2025Q1',
    ]);
    expect(caveats).toEqual([
      `This registrant (CIK 0002115436) has no annual report with revenue in SEC's XBRL data, so only the periods its quarterly reports cover are here. ${earlierHolderReading}. If that is the same company before a reorganization, its earlier periods are under that CIK: retry with company: "0000034088".`,
      expect.stringContaining(
        'no quarterly value for 2025-10-01 to 2025-12-31. No two reported periods bound it',
      ),
    ]);
    // Earlier-holder reading is already inside caveats[0]; resolvedAs must not duplicate it.
    expect(bag(result.structuredContent)).not.toHaveProperty('resolvedAs');
    expect(allText(result)).not.toContain('Resolved as:');
  });

  it('names the earlier CIK on CIK/name lookups where reading is absent, and still emits newRegistrantCaveat without an earlier holder (#359)', async () => {
    const earlierHolderReading =
      "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file";
    recorded('XOM', '0002115436', 'ExxonMobil Holdings Corp');
    mockApi.resolveCik.mockResolvedValue({
      cik: '0002115436',
      earlierHolderCik: '0000034088',
      earlierHolderReading,
      name: 'ExxonMobil Holdings Corp',
      ticker: 'XOM',
    });
    const byCik = await quarterly({ company: '0002115436', concept: 'revenue' });
    const byCikOut = getFinancialsTool.output.parse(byCik.structuredContent);
    expect(byCikOut.caveats?.[0]).toContain('retry with company: "0000034088"');
    expect(bag(byCik.structuredContent)).not.toHaveProperty('resolvedAs');

    // Brand-new registrant (recent IPO) with no earlier ticker holder at all.
    mockApi.resolveCik.mockResolvedValue({
      cik: '0002115436',
      name: 'Recent IPO Corp',
      ticker: 'RIPO',
    });
    const brandNew = await quarterly({ company: 'RIPO', concept: 'revenue' });
    const brandNewOut = getFinancialsTool.output.parse(brandNew.structuredContent);
    expect(brandNewOut.caveats?.[0]).toBe(
      "This registrant (CIK 0002115436) has no annual report with revenue in SEC's XBRL data, so only the periods its quarterly reports cover are here.",
    );
    expect(readCommonMark(blockText(brandNew.content))).toContain(brandNewOut.caveats?.[0]);
  });

  it('keeps resolvedAs for a seasoned filer with an earlier ticker holder and for a new registrant with a distinct reading (#359)', async () => {
    const goldReading =
      "GOLD was earlier the ticker of BARRICK MINING CORP (B, CIK 0000756894) as late as 2025-04 in SEC's ticker file";
    recorded('MSFT', '0000789019', 'MICROSOFT CORP');
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000789019',
      earlierHolderCik: '0000756894',
      earlierHolderReading: goldReading,
      name: 'MICROSOFT CORP',
      reading: goldReading,
      ticker: 'GOLD',
    });
    const seasoned = await quarterly({ company: 'GOLD', concept: 'revenue' });
    expect(bag(seasoned.structuredContent).resolvedAs).toBe(goldReading);
    expect(allText(seasoned)).toContain('Resolved as:');

    const venueReading = 'XOM.N read as XOM (ExxonMobil Holdings Corp)';
    const xomEarlier =
      "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file";
    recorded('XOM', '0002115436', 'ExxonMobil Holdings Corp');
    mockApi.resolveCik.mockResolvedValue({
      cik: '0002115436',
      earlierHolderCik: '0000034088',
      earlierHolderReading: xomEarlier,
      name: 'ExxonMobil Holdings Corp',
      reading: venueReading,
      ticker: 'XOM',
    });
    const distinct = await quarterly({ company: 'XOM.N', concept: 'revenue' });
    expect(bag(distinct.structuredContent).resolvedAs).toBe(venueReading);
    expect(getFinancialsTool.output.parse(distinct.structuredContent).caveats?.[0]).toContain(
      'retry with company: "0000034088"',
    );
  });

  it('describes the series by a fallback tag when its newest period is an unframed or derived quarter (#358)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000123456', name: 'MIGRATED CO', ticker: 'MIG' });
    mockApi.tryGetCompanyConcept.mockImplementation(async (_cik, _taxonomy, tag) => {
      if (tag === 'RevenueFromContractWithCustomerExcludingAssessedTax') {
        return {
          cik: 123456,
          entityName: 'MIGRATED CO',
          label: 'Revenue from Contract with Customer',
          tag,
          taxonomy: 'us-gaap',
          units: {
            USD: [
              {
                accn: '0000123456-26-000001',
                start: '2025-01-01',
                end: '2025-12-31',
                filed: '2026-02-15',
                form: '10-K',
                fp: 'FY',
                fy: 2025,
                frame: 'CY2025',
                val: 1_000,
              },
              {
                accn: '0000123456-25-000003',
                start: '2025-07-01',
                end: '2025-09-30',
                filed: '2025-11-01',
                form: '10-Q',
                fp: 'Q3',
                fy: 2025,
                frame: 'CY2025Q3',
                val: 250,
              },
            ],
          },
        };
      }
      if (tag === 'Revenues') {
        return {
          cik: 123456,
          entityName: 'MIGRATED CO',
          label: 'Revenues',
          description: 'Total consolidated revenues.',
          tag,
          taxonomy: 'us-gaap',
          units: {
            USD: [
              // Derived Q2 from unframed 6M less Q1 — no framed rows on Revenues at all.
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
        };
      }
      return null;
    });

    const result = await quarterly({ company: 'MIG', concept: 'revenue' });
    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect(output.data[0]).toMatchObject({
      period: 'CY2026Q2',
      end: '2026-06-30',
      value: 350,
      tag: 'Revenues',
    });
    expect(output.concept).toBe('Revenues');
    expect(output.label).toBe('Revenues');
    expect(blockText(result.content)).toContain('XBRL tag: Revenues');
    expect(blockText(result.content)).toContain('**Revenues** — MIGRATED CO');
  });

  it('stages operand date ranges and queries cleanly in DuckDB for both derived and all-reported series (#358)', async () => {
    const exportRoot = mkdtempSync(join(tmpdir(), 'secedgar-derived-'));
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
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const sharedCtx = createMockContext({ errors: getFinancialsTool.errors, tenantId: 'default' });
    vi.mocked(getCanvasBridge).mockReturnValue(bridge);
    vi.mocked(toDatasetField).mockImplementation((reg) => ({
      name: reg.tableName,
      row_count: reg.rowCount,
      expires_at: reg.expiresAt,
    }));

    try {
      recorded('MSFT', '0000789019', 'MICROSOFT CORP');
      const derivedRes = await getFinancialsTool.handler(
        getFinancialsTool.input.parse({
          company: 'MSFT',
          concept: 'revenue',
          period_type: 'quarterly',
        }),
        sharedCtx,
      );
      if (!('dataset' in derivedRes) || !derivedRes.dataset) {
        throw new Error('Expected staged dataset for derived series');
      }
      const { result: derivedRows } = await bridge.query(
        sharedCtx,
        `SELECT period, derived, derived_from_value, derived_from_start, derived_from_end, derived_from_accession, derived_less_value, derived_less_start, derived_less_end, derived_less_accession FROM ${derivedRes.dataset.name} WHERE period IN ('CY2026Q3', 'CY2026Q2') ORDER BY period DESC`,
      );
      expect(derivedRows.rows).toEqual([
        {
          period: 'CY2026Q3',
          derived: false,
          derived_from_value: null,
          derived_from_start: null,
          derived_from_end: null,
          derived_from_accession: null,
          derived_less_value: null,
          derived_less_start: null,
          derived_less_end: null,
          derived_less_accession: null,
        },
        {
          period: 'CY2026Q2',
          derived: true,
          derived_from_value: '331839000000',
          derived_from_start: '2025-07-01',
          derived_from_end: '2026-06-30',
          derived_from_accession: '0001193125-26-323660',
          derived_less_value: '241832000000',
          derived_less_start: '2025-07-01',
          derived_less_end: '2026-03-31',
          derived_less_accession: '0001193125-26-191507',
        },
      ]);

      // All-reported series (annual): every derived_* column is null; numeric + string queries bind cleanly.
      const reportedRes = await getFinancialsTool.handler(
        getFinancialsTool.input.parse({
          company: 'MSFT',
          concept: 'revenue',
          period_type: 'annual',
        }),
        sharedCtx,
      );
      if (!('dataset' in reportedRes) || !reportedRes.dataset) {
        throw new Error('Expected staged dataset for all-reported series');
      }
      const { result: allNullRows } = await bridge.query(
        sharedCtx,
        `SELECT COUNT(*) AS n, COALESCE(SUM(derived_from_value), 0) AS sum_from, COALESCE(SUM(derived_less_value), 0) AS sum_less, MAX(derived_from_start) AS from_start, MAX(derived_from_end) AS from_end, MAX(derived_less_start) AS less_start, MAX(derived_less_end) AS less_end FROM ${reportedRes.dataset.name}`,
      );
      expect(allNullRows.rows).toEqual([
        {
          n: '2',
          sum_from: '0',
          sum_less: '0',
          from_start: null,
          from_end: null,
          less_start: null,
          less_end: null,
        },
      ]);
    } finally {
      await canvas.shutdown(sharedCtx);
      rmSync(exportRoot, { recursive: true, force: true });
    }
  });
});

describe('deprecated-tag staleness caveat (#98)', () => {
  /**
   * A filer that presents revenue gross of assessed tax reports none of the
   * current tags, so the priority walk reaches `SalesRevenueGoodsNet` — retired
   * from the taxonomy in 2018. The values look ordinary and the series simply
   * stops years ago; SEC's own label is the only thing that says the tag is dead.
   */
  const retiredRevenueTag: CompanyConceptResponse = {
    cik: 91419,
    entityName: 'J M SMUCKER Co',
    label: 'Sales Revenue, Goods, Net (Deprecated 2018-01-31)',
    tag: 'SalesRevenueGoodsNet',
    taxonomy: 'us-gaap',
    units: {
      USD: [
        {
          accn: '0000091419-18-000030',
          end: '2018-04-30',
          filed: '2018-06-14',
          form: '10-K',
          fp: 'FY',
          frame: 'CY2017',
          fy: 2018,
          val: 7_357_100_000,
        },
        {
          accn: '0000091419-17-000024',
          end: '2017-04-30',
          filed: '2017-06-15',
          form: '10-K',
          fp: 'FY',
          frame: 'CY2016',
          fy: 2017,
          val: 7_392_300_000,
        },
      ],
    },
  };

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000091419',
      name: 'J M SMUCKER Co',
      ticker: 'SJM',
    });
  });

  it('flags a series that fell through to a tag SEC retired', async () => {
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === 'SalesRevenueGoodsNet' ? retiredRevenueTag : null,
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'SJM', concept: 'revenue' });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.concept).toBe('SalesRevenueGoodsNet');
    expect(result.caveats).toHaveLength(1);
    expect(result.caveats?.[0]).toContain('SalesRevenueGoodsNet');
    expect(result.caveats?.[0]).toContain('2018-01-31');
  });

  it('renders the staleness caveat into the text surface', async () => {
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === 'SalesRevenueGoodsNet' ? retiredRevenueTag : null,
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'SJM', concept: 'revenue' });
    const result = await getFinancialsTool.handler(input, ctx);
    const blocks = getFinancialsTool.format!(result);

    expect(blockText(blocks)).toContain('Caveat:');
    expect(blockText(blocks)).toContain('SalesRevenueGoodsNet');
  });

  it('stays silent once the Including-assessed-tax tag resolves the filer (#98)', async () => {
    // The tag-coverage half of the fix: the filer's real current tag now sits in
    // the priority list, so the walk never reaches a retired one.
    const includingAssessedTax: CompanyConceptResponse = {
      cik: 91419,
      entityName: 'J M SMUCKER Co',
      label: 'Revenue from Contract with Customer, Including Assessed Tax',
      tag: 'RevenueFromContractWithCustomerIncludingAssessedTax',
      taxonomy: 'us-gaap',
      units: {
        USD: [
          {
            accn: '0000091419-26-000030',
            end: '2026-04-30',
            filed: '2026-06-12',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2025',
            fy: 2026,
            val: 9_050_900_000,
          },
        ],
      },
    };
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => {
        if (tag === 'RevenueFromContractWithCustomerIncludingAssessedTax') {
          return includingAssessedTax;
        }
        return tag === 'SalesRevenueGoodsNet' ? retiredRevenueTag : null;
      },
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'SJM', concept: 'revenue' });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.concept).toBe('RevenueFromContractWithCustomerIncludingAssessedTax');
    expect(result.data[0]?.value).toBe(9_050_900_000);
    expect(result.caveats).toBeUndefined();
  });

  it('flags cogs falling through to its retired fallback, not just revenue (#98)', async () => {
    const retiredCogsTag: CompanyConceptResponse = {
      cik: 91419,
      entityName: 'J M SMUCKER Co',
      label: 'Cost of Goods Sold (Deprecated 2018-01-31)',
      tag: 'CostOfGoodsSold',
      taxonomy: 'us-gaap',
      units: {
        USD: [
          {
            accn: '0000091419-18-000030',
            end: '2018-04-30',
            filed: '2018-06-14',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2017',
            fy: 2018,
            val: 4_355_200_000,
          },
        ],
      },
    };
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === 'CostOfGoodsSold' ? retiredCogsTag : null,
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'SJM', concept: 'cogs' });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.caveats?.[0]).toContain('CostOfGoodsSold');
  });

  it('leaves a current tag uncaveated', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' });
    mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(mockConceptResponse);
    const result = await getFinancialsTool.handler(input, ctx);

    expect(result.caveats).toBeUndefined();
  });
});

/** Build a companyconcept response from `[frame, periodEnd, value]` triples. */
function conceptOf(
  tag: string,
  label: string,
  unitKey: string,
  rows: Array<[string, string, number]>,
): CompanyConceptResponse {
  return {
    cik: 1000184,
    entityName: 'Fixture Co',
    label,
    tag,
    taxonomy: 'ifrs-full',
    units: {
      [unitKey]: rows.map(([frame, end, val]) => ({
        accn: `0001000184-${end.slice(2, 4)}-000001`,
        end,
        filed: `${Number(end.slice(0, 4)) + 1}-02-26`,
        form: '20-F',
        fp: 'FY',
        frame,
        fy: Number(end.slice(0, 4)) + 1,
        val,
      })),
    },
  };
}

const EMPLOYEE_TAG = 'ExpenseFromSharebasedPaymentTransactionsWithEmployees';
const BROAD_TAG =
  'ExpenseFromSharebasedPaymentTransactionsInWhichGoodsOrServicesReceivedDidNotQualifyForRecognitionAsAssets';

describe('IFRS share-based payment alternates (#101)', () => {
  /** Real SEC values; the clock has to sit past them for the series to read as current. */
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-07-26T00:00:00.000Z'));
    mockApi.resolveCik.mockResolvedValue({ cik: '0001000184', name: 'SAP SE', ticker: 'SAP' });
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
  });

  /** SAP: the employee element is a two-period fringe, the IFRS 2.51(a) total is the real line. */
  const sapEmployee = conceptOf(EMPLOYEE_TAG, 'Employee scheme expense', 'EUR', [
    ['CY2019', '2019-12-31', 79_000_000],
    ['CY2020', '2020-12-31', 46_000_000],
  ]);
  const sapBroad = conceptOf(BROAD_TAG, 'Share-based payment expense', 'EUR', [
    ['CY2019', '2019-12-31', 1_835_000_000],
    ['CY2020', '2020-12-31', 1_084_000_000],
    ['CY2023', '2023-12-31', 2_220_000_000],
    ['CY2024', '2024-12-31', 2_385_000_000],
    ['CY2025', '2025-12-31', 1_695_000_000],
  ]);

  async function run(company: string, byTag: Record<string, CompanyConceptResponse>) {
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => byTag[tag] ?? null,
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company,
      concept: 'stock_based_compensation',
      taxonomy: 'ifrs-full',
      period_type: 'annual',
    });
    return getFinancialsTool.handler(input, ctx);
  }

  it('resolves the filer’s reported expense, not the fringe disclosure ahead of it', async () => {
    const result = await run('SAP', { [EMPLOYEE_TAG]: sapEmployee, [BROAD_TAG]: sapBroad });

    expect(result.concept).toBe(BROAD_TAG);
    expect(result.data[0]?.period).toBe('CY2025');
    expect(result.data[0]?.value).toBe(1_695_000_000);
  });

  it('does not switch definition mid-history on the frames the fringe also covers', async () => {
    // The failure a plain index-1 fallback produces: 46M sitting inside a series
    // that runs above a billion on either side.
    const result = await run('SAP', { [EMPLOYEE_TAG]: sapEmployee, [BROAD_TAG]: sapBroad });

    expect(result.data.find((d) => d.period === 'CY2020')?.value).toBe(1_084_000_000);
    expect(result.data.find((d) => d.period === 'CY2019')?.value).toBe(1_835_000_000);
    expect(result.data.map((d) => d.value)).not.toContain(46_000_000);
  });

  it('reports the concept under the tag that won, not the first one to answer', async () => {
    const result = await run('SAP', { [EMPLOYEE_TAG]: sapEmployee, [BROAD_TAG]: sapBroad });

    expect(result.label).toBe('Share-based payment expense');
    expect(result.unit).toBe('EUR');
    expect(result.tags_tried).toEqual([EMPLOYEE_TAG, BROAD_TAG]);
  });

  it('resolves the inverse filer the other way from the same rule', async () => {
    // Sanofi: the employee element is the real line and the total is the fringe.
    const result = await run('SNY', {
      [EMPLOYEE_TAG]: conceptOf(EMPLOYEE_TAG, 'Employee scheme expense', 'EUR', [
        ['CY2019', '2019-12-31', 252_000_000],
        ['CY2020', '2020-12-31', 274_000_000],
        ['CY2021', '2021-12-31', 244_000_000],
        ['CY2022', '2022-12-31', 245_000_000],
      ]),
      [BROAD_TAG]: conceptOf(BROAD_TAG, 'Share-based payment expense', 'EUR', [
        ['CY2019', '2019-12-31', 1_700_000],
      ]),
    });

    expect(result.concept).toBe(EMPLOYEE_TAG);
    expect(result.data[0]?.value).toBe(245_000_000);
    expect(result.data.find((d) => d.period === 'CY2019')?.value).toBe(252_000_000);
  });

  it('resolves a filer that never tags the employee element at all', async () => {
    // TSM and HSBC returned no_concept_data under a single-tag mapping.
    const result = await run('TSM', {
      [BROAD_TAG]: conceptOf(BROAD_TAG, 'Share-based payment expense', 'TWD', [
        ['CY2023', '2023-12-31', 544_400_000],
        ['CY2024', '2024-12-31', 1_646_200_000],
      ]),
    });

    expect(result.concept).toBe(BROAD_TAG);
    expect(result.data[0]?.value).toBe(1_646_200_000);
  });

  it('leaves revenue on declared priority, where coverage would pick the wrong element', async () => {
    // Molson Coors reports gross sales and net-of-excise sales under separate
    // elements and keeps eleven years under a 2018-retired one. Ranking by
    // coverage hands it either the dead tag or the gross line; declared order
    // keeps the net series definitionally continuous.
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000024545',
      name: 'Molson Coors Beverage Co',
      ticker: 'TAP',
    });
    const usGaap = (r: CompanyConceptResponse) => ({ ...r, taxonomy: 'us-gaap' });
    mockApi.tryGetCompanyConcept.mockImplementation(async (_c: string, _t: string, tag: string) => {
      const byTag: Record<string, CompanyConceptResponse> = {
        RevenueFromContractWithCustomerExcludingAssessedTax: usGaap(
          conceptOf('RevenueFromContractWithCustomerExcludingAssessedTax', 'Excluding', 'USD', [
            ['CY2019', '2019-12-31', 13_009_100_000],
            ['CY2020', '2020-12-31', 11_723_800_000],
            ['CY2025', '2025-12-31', 13_040_300_000],
          ]),
        ),
        Revenues: usGaap(
          conceptOf('Revenues', 'Revenues', 'USD', [
            ['CY2016', '2016-12-31', 6_597_400_000],
            ['CY2017', '2017-12-31', 13_471_500_000],
            ['CY2018', '2018-12-31', 13_338_000_000],
            ['CY2019', '2019-12-31', 13_009_100_000],
            ['CY2020', '2020-12-31', 11_723_800_000],
          ]),
        ),
        RevenueFromContractWithCustomerIncludingAssessedTax: usGaap(
          conceptOf('RevenueFromContractWithCustomerIncludingAssessedTax', 'Including', 'USD', [
            ['CY2016', '2016-12-31', 4_885_000_000],
            ['CY2017', '2017-12-31', 11_002_800_000],
            ['CY2018', '2018-12-31', 10_769_600_000],
            ['CY2019', '2019-12-31', 10_579_400_000],
            ['CY2020', '2020-12-31', 9_654_000_000],
            ['CY2021', '2021-12-31', 10_279_700_000],
            ['CY2022', '2022-12-31', 10_701_000_000],
            ['CY2023', '2023-12-31', 11_702_100_000],
            ['CY2024', '2024-12-31', 11_627_000_000],
            ['CY2025', '2025-12-31', 11_140_800_000],
          ]),
        ),
        SalesRevenueGoodsNet: usGaap(
          conceptOf(
            'SalesRevenueGoodsNet',
            'Sales Revenue, Goods, Net (Deprecated 2018-01-31)',
            'USD',
            [
              ['CY2013', '2013-12-31', 5_999_600_000],
              ['CY2014', '2014-12-31', 5_927_500_000],
              ['CY2015', '2015-12-31', 3_567_500_000],
              ['CY2016', '2016-12-31', 4_885_000_000],
              ['CY2017', '2017-12-31', 11_002_800_000],
            ],
          ),
        ),
      };
      return byTag[tag] ?? null;
    });
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'TAP',
      concept: 'revenue',
      period_type: 'annual',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    const at = (period: string) => result.data.find((d) => d.period === period)?.value;
    expect(result.concept).toBe('RevenueFromContractWithCustomerExcludingAssessedTax');
    expect(at('CY2016')).toBe(6_597_400_000);
    expect(at('CY2017')).toBe(13_471_500_000);
    expect(at('CY2018')).toBe(13_338_000_000);
    expect(at('CY2019')).toBe(13_009_100_000);
    expect(result.caveats).toBeUndefined();
  });
});

describe('stopped-series staleness caveat (#102)', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-07-26T00:00:00.000Z'));
    mockApi.resolveCik.mockResolvedValue({ cik: '0001121404', name: 'Sanofi', ticker: 'SNY' });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === EMPLOYEE_TAG
          ? conceptOf(EMPLOYEE_TAG, 'Employee scheme expense', 'EUR', [
              ['CY2021', '2021-12-31', 244_000_000],
              ['CY2022', '2022-12-31', 245_000_000],
            ])
          : null,
    );
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
  });

  const input = () =>
    getFinancialsTool.input.parse({
      company: 'SNY',
      concept: 'stock_based_compensation',
      taxonomy: 'ifrs-full',
      period_type: 'annual',
    });

  it('flags a current tag whose series stops years before today', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(input(), ctx);

    expect(result.caveats).toHaveLength(1);
    expect(result.caveats?.[0]).toContain('CY2022');
    expect(result.caveats?.[0]).toContain('3.6 years');
    expect(result.caveats?.[0]).toContain('today (2026-07-26)');
    expect(result.caveats?.[0]).toContain('is a current tag');
  });

  it('renders the caveat into the text surface', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(input(), ctx);
    const blocks = getFinancialsTool.format!(result);

    expect(blockText(blocks)).toContain('Caveat:');
    expect(blockText(blocks)).toContain('is a current tag');
  });

  it('stays silent for a filer one fiscal year plus a filing window behind', async () => {
    // A 20-F filer's newest annual period sits a year back until the next report
    // lands, four months after year end — the floor has to clear that.
    vi.setSystemTime(new Date('2026-04-29T00:00:00.000Z'));
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === EMPLOYEE_TAG
          ? conceptOf(EMPLOYEE_TAG, 'Employee scheme expense', 'EUR', [
              ['CY2024', '2024-12-31', 244_000_000],
            ])
          : null,
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(input(), ctx);

    expect(result.caveats).toBeUndefined();
  });

  it('measures the full deduped set, so a live quarterly series clears an old annual one', async () => {
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === EMPLOYEE_TAG
          ? conceptOf(EMPLOYEE_TAG, 'Employee scheme expense', 'EUR', [
              ['CY2022', '2022-12-31', 245_000_000],
              ['CY2026Q1', '2026-03-31', 60_000_000],
            ])
          : null,
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(input(), ctx);

    expect(result.data.map((d) => d.period)).toEqual(['CY2022']);
    expect(result.caveats).toBeUndefined();
  });
});

describe('dataframe registration (#72)', () => {
  it('registers source-filing fiscal keys as source_filing_fy/source_filing_fp columns', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_ABCDE_FGHIJ',
      rowCount: 3,
      expiresAt: '2026-01-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_ABCDE_FGHIJ',
      row_count: 3,
      expires_at: '2026-01-01T00:00:00.000Z',
    });

    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({
      company: 'AAPL',
      concept: 'revenue',
      period_type: 'all',
    });
    const result = await getFinancialsTool.handler(input, ctx);

    expect(registerDataframe).toHaveBeenCalledTimes(1);
    const { rows } = at(registerDataframe.mock.calls, 0)[1];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).toHaveProperty('source_filing_fy');
      expect(row).toHaveProperty('source_filing_fp');
      expect(row).not.toHaveProperty('fiscal_year');
      expect(row).not.toHaveProperty('fiscal_period');
    }
    // Source-filing values pass through unchanged under the new names.
    expect(rows[0].source_filing_fy).toBe(2023);
    expect(rows[0].source_filing_fp).toBe('FY');
    expect(rows[0]).toMatchObject({
      cik: '0000320193',
      entity_name: 'Apple Inc.',
      concept: 'RevenueFromContractWithCustomerExcludingAssessedTax',
      taxonomy: 'us-gaap',
      unit: 'USD',
      period: 'CY2023',
      value: 383285000000,
      period_start: null,
      period_end: '2023-09-30',
      form: '10-K',
      filed: '2023-11-03',
      accession_number: '0000320193-23-000106',
    });

    // The inline data[] keeps the documented field names — out of scope for the rename.
    expect(result.data[0]).toHaveProperty('fiscal_year');
    expect(result.data[0]).toHaveProperty('fiscal_period');
    expect(result.dataset?.name).toBe('df_ABCDE_FGHIJ');
  });

  describe('staged-dataframe pointer (#104)', () => {
    /** Stage a dataframe the way a successful registration does. */
    function stageDataframe(rowCount = 3) {
      const registerDataframe = vi.fn().mockResolvedValue({
        name: 'df_ABCDE_FGHIJ',
        rowCount,
        expiresAt: '2026-01-01T00:00:00.000Z',
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
      vi.mocked(toDatasetField).mockReturnValue({
        name: 'df_ABCDE_FGHIJ',
        row_count: rowCount,
        expires_at: '2026-01-01T00:00:00.000Z',
      });
      return registerDataframe;
    }

    it('names both dataframe tools when the full series is staged and nothing was capped', async () => {
      stageDataframe();
      const ctx = createMockContext({ errors: getFinancialsTool.errors });
      const input = getFinancialsTool.input.parse({
        company: 'AAPL',
        concept: 'revenue',
        period_type: 'all',
      });
      await getFinancialsTool.handler(input, ctx);

      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toContain('df_ABCDE_FGHIJ');
      expect(notice).toContain('secedgar_dataframe_describe');
      expect(notice).toContain('secedgar_dataframe_query');
      expect(getEnrichment(ctx).truncated).toBeUndefined();
    });

    it('composes the pointer into the truncation guidance rather than emitting a second notice', async () => {
      stageDataframe();
      const ctx = createMockContext({ errors: getFinancialsTool.errors });
      const input = getFinancialsTool.input.parse({
        company: 'AAPL',
        concept: 'revenue',
        period_type: 'all',
        limit: 1,
      });
      await getFinancialsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      const notice = String(enrichment.notice);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(1);
      // Both halves survive in one string — the cap disclosure and the pointer.
      expect(notice).toContain('most-recent of 3 periods');
      expect(notice).toContain('secedgar_dataframe_describe');
      // Written once, not once per enrich call.
      expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
    });

    it('promises no pointer when the canvas is unavailable', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(undefined);
      const ctx = createMockContext({ errors: getFinancialsTool.errors });
      const input = getFinancialsTool.input.parse({
        company: 'AAPL',
        concept: 'revenue',
        period_type: 'all',
        limit: 1,
      });
      const result = await getFinancialsTool.handler(input, ctx);

      expect(result.dataset).toBeUndefined();
      const notice = String(getEnrichment(ctx).notice);
      expect(notice).not.toContain('secedgar_dataframe_describe');
      expect(notice).toContain('Omit limit to return every period inline.');
    });

    it('reaches both structuredContent and content[] through the real tool pipeline', async () => {
      // The prerequisite this issue names: without `notice` in the enrichment
      // block the framework strips it from the effective output and the pointer
      // never leaves the handler.
      stageDataframe();
      const result = await runToolContract(getFinancialsTool, {
        company: 'AAPL',
        concept: 'revenue',
        period_type: 'all',
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { notice?: string };
      expect(structured.notice).toContain('secedgar_dataframe_describe');
      expect(structured.notice).toContain('secedgar_dataframe_query');
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('secedgar_dataframe_describe');
      expect(text).toContain('secedgar_dataframe_query');
    });
  });
});

/** A companyconcept payload for one tag, from full-control unit rows. */
function conceptPayload(
  tag: string,
  label: string,
  units: CompanyConceptResponse['units'],
  description?: string,
): CompanyConceptResponse {
  return {
    cik: 310158,
    entityName: 'Merck & Co., Inc.',
    label,
    tag,
    taxonomy: 'us-gaap',
    units,
    ...(description ? { description } : {}),
  };
}

describe('proxy-held annual frames (#123)', () => {
  const FY2021 = { start: '2021-01-01', end: '2021-12-31' };
  /** Merck's NetIncomeLoss: the DEF 14A holds the CY2021 frame at a rounded figure. */
  const merck = conceptPayload('NetIncomeLoss', 'Net Income (Loss) Attributable to Parent', {
    USD: [
      {
        ...FY2021,
        accn: '0001193125-26-147704',
        filed: '2026-04-08',
        form: 'DEF 14A',
        fp: null,
        frame: 'CY2021',
        fy: null,
        val: 12_345_000_000,
      },
      {
        ...FY2021,
        accn: '0000310158-22-000010',
        filed: '2022-02-25',
        form: '10-K',
        fp: 'FY',
        fy: 2021,
        val: 13_049_000_000,
      },
      {
        start: '2021-07-01',
        end: '2021-09-30',
        accn: '0000310158-21-000031',
        filed: '2021-11-05',
        form: '10-Q',
        fp: 'Q3',
        frame: 'CY2021Q3',
        fy: 2021,
        val: 3_232_000_000,
      },
    ],
  });

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000310158', name: 'Merck & Co., Inc.' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(merck);
  });

  it('answers the frame with the 10-K fact and its provenance, keeping the frame', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'MRK',
      concept: 'net_income',
    });

    expect(result.isError).toBeFalsy();
    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect(output.data).toEqual([
      {
        period: 'CY2021',
        value: 13_049_000_000,
        start: '2021-01-01',
        end: '2021-12-31',
        fiscal_year: 2021,
        fiscal_period: 'FY',
        form: '10-K',
        filed: '2022-02-25',
        accession_number: '0000310158-22-000010',
        tag: 'NetIncomeLoss',
      },
    ]);
    const text = blockText(result.content);
    expect(text).toContain('CY2021: $13.05B (raw 13049000000)');
    expect(text).toContain('10-K (FY2021 FY) filed 2022-02-25 [0000310158-22-000010]');
    expect(text).not.toContain('DEF 14A');
  });

  it('leaves the quarterly series unchanged', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({
        company: 'MRK',
        concept: 'net_income',
        period_type: 'quarterly',
      }),
      ctx,
    );
    expect(result.data).toEqual([
      expect.objectContaining({ period: 'CY2021Q3', value: 3_232_000_000, form: '10-Q' }),
    ]);
  });
});

describe('successor tags and per-value attribution (#125)', () => {
  /** NVIDIA's capex: the PP&E tag stops at CY2020, the productive-assets successor runs on. */
  const ppe = conceptPayload(
    'PaymentsToAcquirePropertyPlantAndEquipment',
    'Payments to Acquire Property, Plant, and Equipment',
    {
      USD: [
        {
          start: '2019-01-28',
          end: '2020-01-26',
          accn: '0001045810-20-000010',
          filed: '2020-02-20',
          form: '10-K',
          fp: 'FY',
          frame: 'CY2019',
          fy: 2020,
          val: 489_000_000,
        },
        {
          start: '2020-01-27',
          end: '2021-01-31',
          accn: '0001045810-21-000010',
          filed: '2021-02-26',
          form: '10-K',
          fp: 'FY',
          frame: 'CY2020',
          fy: 2021,
          val: 1_128_000_000,
        },
      ],
    },
    'Cash outflow for PP&E.',
  );
  const productive = conceptPayload(
    'PaymentsToAcquireProductiveAssets',
    'Payments to Acquire Productive Assets',
    {
      USD: [
        {
          start: '2020-01-27',
          end: '2021-01-31',
          accn: '0001045810-21-000010',
          filed: '2021-02-26',
          form: '10-K',
          fp: 'FY',
          frame: 'CY2020',
          fy: 2021,
          val: 1_130_000_000,
        },
        {
          start: '2025-01-27',
          end: '2026-01-25',
          accn: '0001045810-26-000021',
          filed: '2026-02-25',
          form: '10-K',
          fp: 'FY',
          frame: 'CY2025',
          fy: 2026,
          val: 6_042_000_000,
        },
      ],
    },
    'Cash outflow for capex, software, and intangibles.',
  );

  beforeEach(() => {
    vi.setSystemTime(new Date('2026-07-26T00:00:00.000Z'));
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001045810',
      name: 'NVIDIA CORP',
      ticker: 'NVDA',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        ({ [ppe.tag]: ppe, [productive.tag]: productive })[tag] ?? null,
    );
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
  });

  it('walks the successor behind the PP&E tag and names each row’s source tag', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'NVDA', concept: 'capex' }),
      ctx,
    );

    expect(result.data.map((d) => [d.period, d.value, d.tag])).toEqual([
      ['CY2025', 6_042_000_000, 'PaymentsToAcquireProductiveAssets'],
      // A frame both tags report stays with the PP&E-only leader.
      ['CY2020', 1_128_000_000, 'PaymentsToAcquirePropertyPlantAndEquipment'],
      ['CY2019', 489_000_000, 'PaymentsToAcquirePropertyPlantAndEquipment'],
    ]);
    expect(result.tags_tried).toEqual([
      'PaymentsToAcquirePropertyPlantAndEquipment',
      'PaymentsToAcquireProductiveAssets',
    ]);
  });

  it('describes the line by the tag behind the newest value, with no staleness caveat', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'NVDA', concept: 'capex' }),
      ctx,
    );

    expect(result).toMatchObject({
      concept: 'PaymentsToAcquireProductiveAssets',
      label: 'Payments to Acquire Productive Assets',
      description: 'Cash outflow for capex, software, and intangibles.',
      unit: 'USD',
    });
    // The fixture skips fiscal 2022 to 2025, a hole of its own (#342).
    expect(result.caveats).toEqual([
      'No annual row covers 2021-02-01 to 2025-01-26, between CY2020 and CY2025. No tag of this concept, or related tag, reports that period in an annual report.',
    ]);
  });

  it('renders the source tag on rows that came from a different tag than the line', async () => {
    const result = await runToolContract(getFinancialsTool, { company: 'NVDA', concept: 'capex' });
    const text = blockText(result.content);

    expect(text).toContain('XBRL tag: PaymentsToAcquireProductiveAssets');
    expect(text).toMatch(/CY2020: .*\| tag PaymentsToAcquirePropertyPlantAndEquipment/);
    expect(text).not.toMatch(/CY2025: .*\| tag /);
  });

  it('carries the source tag on inline rows capped by limit and on every dataframe row', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_ABCDE_FGHIJ',
      rowCount: 3,
      expiresAt: '2026-01-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_ABCDE_FGHIJ',
      row_count: 3,
      expires_at: '2026-01-01T00:00:00.000Z',
    });
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'NVDA', concept: 'capex', limit: 1 }),
      ctx,
    );

    expect(result.data).toEqual([
      expect.objectContaining({ period: 'CY2025', tag: 'PaymentsToAcquireProductiveAssets' }),
    ]);
    expect(getEnrichment(ctx).truncated).toBe(true);
    const { rows } = at(registerDataframe.mock.calls, 0)[1];
    expect(rows.map((r: { tag: string }) => r.tag)).toEqual([
      'PaymentsToAcquireProductiveAssets',
      'PaymentsToAcquirePropertyPlantAndEquipment',
      'PaymentsToAcquirePropertyPlantAndEquipment',
    ]);
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  });
});

describe('banks’ operating interest caption (#147)', () => {
  /** JPMorgan's shape: InterestExpense stops at CY2024Q1, the operating caption runs to CY2026Q2. */
  const fact = (
    frame: string,
    start: string,
    end: string,
    val: number,
    form: string,
    filed: string,
    accn: string,
  ) => ({ frame, start, end, val, form, filed, accn, fp: form === '10-K' ? 'FY' : 'Q', fy: 2026 });
  const interestExpense = conceptPayload('InterestExpense', 'Interest Expense', {
    USD: [
      fact(
        'CY2023',
        '2023-01-01',
        '2023-12-31',
        81_321_000_000,
        '10-K',
        '2024-02-16',
        '0000019617-24-000225',
      ),
      fact(
        'CY2024Q1',
        '2024-01-01',
        '2024-03-31',
        24_356_000_000,
        '10-Q',
        '2024-05-01',
        '0000019617-24-000326',
      ),
    ],
  });
  /** SEC serves this tag's companyconcept with `"label":null`. */
  const interestExpenseOperating = conceptPayload('InterestExpenseOperating', null as never, {
    USD: [
      // Filed later and (here) disagreeing: the older tag still owns the frame.
      fact(
        'CY2023',
        '2023-01-01',
        '2023-12-31',
        80_000_000_000,
        '10-K',
        '2026-02-13',
        '0001628280-26-008131',
      ),
      fact(
        'CY2024Q1',
        '2024-01-01',
        '2024-03-31',
        24_356_000_000,
        '10-Q',
        '2025-05-01',
        '0000019617-25-000421',
      ),
      fact(
        'CY2025',
        '2025-01-01',
        '2025-12-31',
        97_898_000_000,
        '10-K',
        '2026-02-13',
        '0001628280-26-008131',
      ),
      fact(
        'CY2026Q2',
        '2026-04-01',
        '2026-06-30',
        25_113_000_000,
        '10-Q',
        '2026-08-06',
        '0001628280-26-054343',
      ),
    ],
  });

  beforeEach(() => {
    vi.setSystemTime(new Date('2026-10-04T00:00:00.000Z'));
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000019617',
      name: 'JPMORGAN CHASE & CO',
      ticker: 'JPM',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        ({
          [interestExpense.tag]: interestExpense,
          [interestExpenseOperating.tag]: interestExpenseOperating,
        })[tag] ?? null,
    );
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
  });

  it('reaches CY2026Q2 under the operating caption, labelled Interest Expense, with no staleness caveat', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'JPM',
      concept: 'interest_expense',
      period_type: 'all',
    });

    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect(output).toMatchObject({
      concept: 'InterestExpenseOperating',
      label: 'Interest Expense',
      unit: 'USD',
    });
    // The fixture skips 2024 and most quarters, holes of its own (#342).
    expect(output.caveats).toEqual([
      expect.stringContaining("SEC's XBRL data holds no quarterly value for "),
      'No annual row covers 2024-01-01 to 2024-12-31, between CY2023 and CY2025. No tag of this concept, or related tag, reports that period in an annual report.',
    ]);
    expect(at(output.data, 0)).toMatchObject({
      period: 'CY2026Q2',
      value: 25_113_000_000,
      tag: 'InterestExpenseOperating',
    });
    const text = blockText(result.content);
    expect(text).toContain('**Interest Expense** — JPMORGAN CHASE & CO');
    expect(text).not.toContain('**InterestExpenseOperating**');
    expect(text.match(/Caveat:/g)).toHaveLength(2);
  });

  it('moves no frame the older tags resolve', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({
        company: 'JPM',
        concept: 'interest_expense',
        period_type: 'all',
      }),
      ctx,
    );

    expect(result.data.map((d) => [d.period, d.value, d.tag])).toEqual([
      ['CY2026Q2', 25_113_000_000, 'InterestExpenseOperating'],
      ['CY2025', 97_898_000_000, 'InterestExpenseOperating'],
      ['CY2024Q1', 24_356_000_000, 'InterestExpense'],
      ['CY2023', 81_321_000_000, 'InterestExpense'],
    ]);
  });
});

describe('a tag reported under several unit keys (#146)', () => {
  /** An annual 20-F fact on Harmony Gold's 30 June fiscal year end. */
  const fy = (year: number, val: number, filed: string, form = '20-F') => ({
    start: `${year - 1}-07-01`,
    end: `${year}-06-30`,
    accn: `0001628280-${filed.slice(2, 4)}-0${year}`,
    filed,
    form,
    fp: 'FY',
    frame: `CY${year}`,
    fy: year,
    val,
  });
  /**
   * Harmony's ifrs-full Revenue: ZAR from CY2017, plus a USD convenience
   * translation for CY2016–CY2018 filed on one 20-F/A ahead of the ZAR facts.
   */
  const harmony = conceptPayload('Revenue', 'Revenue', {
    USD: [
      fy(2016, 1_264_000_000, '2018-11-23', '20-F/A'),
      fy(2017, 1_416_000_000, '2018-11-23', '20-F/A'),
      fy(2018, 1_584_000_000, '2018-11-23', '20-F/A'),
    ],
    ZAR: [
      fy(2017, 19_494_000_000, '2019-10-24'),
      fy(2018, 20_452_000_000, '2020-10-29'),
      fy(2025, 73_896_000_000, '2025-10-31'),
    ],
  });
  const run = (input: Record<string, unknown>) =>
    runToolContract(getFinancialsTool, {
      company: 'HMY',
      concept: 'revenue',
      taxonomy: 'ifrs-full',
      ...input,
    });

  beforeEach(() => {
    vi.setSystemTime(new Date('2026-10-04T00:00:00.000Z'));
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001023514',
      name: 'HARMONY GOLD MINING CO LTD',
      ticker: 'HMY',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => (tag === 'Revenue' ? harmony : null),
    );
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  });

  it('reads the unit of the newest value and names the other unit in a caveat, on both surfaces', async () => {
    const result = await run({});
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(output.unit).toBe('ZAR');
    expect(output.data.map((d) => [d.period, d.value])).toEqual([
      ['CY2025', 73_896_000_000],
      ['CY2018', 20_452_000_000],
      ['CY2017', 19_494_000_000],
    ]);
    expect(output.caveats).toEqual([
      // The fixture skips fiscal 2019 to 2024, a hole of its own (#342).
      'No annual row covers 2018-07-01 to 2024-06-30, between CY2018 and CY2025. No tag of this concept, or related tag, reports that period in an annual report.',
      'Also reported in USD (3 periods, CY2016–CY2018). This series holds ZAR values only — values in different units never share a series; pass unit: "USD" to read another.',
    ]);
    const text = blockText(result.content);
    expect(text).toContain('(CIK 0001023514, ZAR)');
    expect(text).toContain('CY2017: 19,494,000,000');
    expect(text).not.toContain('CY2016:');
    expect(text).toContain('Caveat: Also reported in USD (3 periods, CY2016–CY2018).');
  });

  it('reads the series in the unit asked for, naming the default unit in its place', async () => {
    const result = await run({ unit: 'USD' });
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(output.unit).toBe('USD');
    expect(output.data.map((d) => [d.period, d.value, d.form])).toEqual([
      ['CY2018', 1_584_000_000, '20-F/A'],
      ['CY2017', 1_416_000_000, '20-F/A'],
      ['CY2016', 1_264_000_000, '20-F/A'],
    ]);
    // Staleness reads the concept across units: the ZAR series runs to CY2025.
    expect(output.caveats).toEqual([
      'Also reported in ZAR (3 periods, CY2017–CY2025). This series holds USD values only — values in different units never share a series; pass unit: "ZAR" to read another.',
    ]);
    expect(blockText(result.content)).toContain('CY2016: $1.26B');
  });

  describe('when every unit has stopped', () => {
    beforeEach(() => {
      vi.setSystemTime(new Date('2030-10-04T00:00:00.000Z'));
    });

    it('measures the default series by its own end', async () => {
      const output = getFinancialsTool.output.parse((await run({})).structuredContent);
      expect(output.caveats).toContainEqual(
        expect.stringContaining('This series ends at CY2025, period ending 2025-06-30'),
      );
    });

    it('describes the series in the unit asked for by its own end, on both surfaces', async () => {
      const result = await run({ unit: 'USD' });
      const output = getFinancialsTool.output.parse(result.structuredContent);
      const stale = output.caveats?.find((c) => c.startsWith('This series ends at'));

      expect(stale).toContain('This series ends at CY2018, period ending 2018-06-30');
      expect(output.caveats?.join(' ')).not.toContain('ends at CY2025');
      expect(blockText(result.content)).toContain(`Caveat: ${stale}`);
    });
  });

  it('accepts the unit key in another case', async () => {
    const output = getFinancialsTool.output.parse((await run({ unit: 'zar' })).structuredContent);
    expect(output.unit).toBe('ZAR');
    expect(output.data).toHaveLength(3);
  });

  it('accepts fetch_frames’ -per- spelling of a ratio unit', async () => {
    /** SAP's AverageForeignExchangeRate: every pair framed for the same year, filed the same day. */
    const rate = (val: number) => ({ ...fy(2025, val, '2026-02-26'), end: '2025-12-31' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(
      conceptPayload('AverageForeignExchangeRate', 'Average foreign exchange rate', {
        'USD/EUR': [rate(1.13)],
        'AUD/EUR': [rate(1.75)],
        'JPY/EUR': [rate(163.9)],
      }),
    );
    const base = {
      company: 'SAP',
      concept: 'AverageForeignExchangeRate',
      taxonomy: 'ifrs-full',
    } as const;

    const byDefault = getFinancialsTool.output.parse(
      (await runToolContract(getFinancialsTool, base)).structuredContent,
    );
    expect(byDefault.unit).toBe('AUD/EUR');
    expect(at(byDefault.caveats)).toContain(
      'Also reported in JPY/EUR (1 period, CY2025); USD/EUR (1 period, CY2025).',
    );

    const perEuro = getFinancialsTool.output.parse(
      (await runToolContract(getFinancialsTool, { ...base, unit: 'USD-per-EUR' }))
        .structuredContent,
    );
    expect(perEuro.unit).toBe('USD/EUR');
    expect(perEuro.data.map((d) => d.value)).toEqual([1.13]);
  });

  it('fails as no_unit_data, listing the units the tag reports, for a unit it does not', async () => {
    const result = await run({ unit: 'GBP' });
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'no_unit_data',
      unit: 'GBP',
      units: ['USD', 'ZAR'],
    });
    expect(error.message).toContain('USD, ZAR');
    const text = blockText(result.content);
    expect(text).toContain('USD, ZAR');
    expect(text).toContain('omit unit');
  });

  it('still fails as no_concept_data when no tag is reported, whatever the unit', async () => {
    mockApi.tryGetCompanyConcept.mockResolvedValue(null);
    const error = wireError(await run({ unit: 'GBP' }));
    expect(error.data.reason).toBe('no_concept_data');
  });

  it('fails as no_frame_data for a reported unit whose values carry no frame', async () => {
    const { frame: _frame, ...unframed } = fy(2025, 5, '2025-10-31');
    mockApi.tryGetCompanyConcept.mockResolvedValue(
      conceptPayload('Revenue', 'Revenue', { ...harmony.units, GBP: [unframed] }),
    );
    expect(wireError(await run({ unit: 'GBP' })).data.reason).toBe('no_frame_data');
  });

  it('caps the inline series with limit and stages one unit on the dataframe', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_ABCDE_FGHIJ',
      rowCount: 3,
      expiresAt: '2026-01-01T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_ABCDE_FGHIJ',
      row_count: 3,
      expires_at: '2026-01-01T00:00:00.000Z',
    });

    const result = await run({ unit: 'USD', limit: 1 });
    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect(output.data.map((d) => d.period)).toEqual(['CY2018']);
    expect(bag(result.structuredContent).truncated).toBe(true);
    const [, { rows, queryParams }] = at(registerDataframe.mock.calls, 0);
    expect(rows.map((r: { unit: string; period: string }) => [r.period, r.unit])).toEqual([
      ['CY2018', 'USD'],
      ['CY2017', 'USD'],
      ['CY2016', 'USD'],
    ]);
    expect(queryParams).toMatchObject({ unit: 'USD' });
  });
});

describe('10-Q trailing-twelve-month annual frames (#142)', () => {
  /** Amazon's NetIncomeLoss as SEC frames it: the Q2-2026 10-Q TTM holds CY2026. */
  const amazon = conceptPayload('NetIncomeLoss', 'Net Income (Loss)', {
    USD: [
      {
        start: '2025-01-01',
        end: '2025-12-31',
        accn: '0001018724-26-000004',
        filed: '2026-02-06',
        form: '10-K',
        fp: 'FY',
        frame: 'CY2025',
        fy: 2025,
        val: 77_670_000_000,
      },
      {
        start: '2025-07-01',
        end: '2026-06-30',
        accn: '0001018724-26-000026',
        filed: '2026-07-31',
        form: '10-Q',
        fp: 'Q2',
        frame: 'CY2026',
        fy: 2026,
        val: 135_281_000_000,
      },
      {
        start: '2026-04-01',
        end: '2026-06-30',
        accn: '0001018724-26-000026',
        filed: '2026-07-31',
        form: '10-Q',
        fp: 'Q2',
        frame: 'CY2026Q2',
        fy: 2026,
        val: 18_164_000_000,
      },
    ],
  });

  beforeEach(() => {
    vi.setSystemTime(new Date('2026-09-25T00:00:00.000Z'));
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001018724',
      name: 'AMAZON COM INC',
      ticker: 'AMZN',
    });
    mockApi.tryGetCompanyConcept.mockResolvedValue(amazon);
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
  });

  it('ends the annual series at the 10-K year, on both surfaces', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'AMZN',
      concept: 'net_income',
      period_type: 'annual',
      limit: 3,
    });

    expect(result.isError).toBeFalsy();
    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect(output.data.map((d) => [d.period, d.value, d.form])).toEqual([
      ['CY2025', 77_670_000_000, '10-K'],
    ]);
    const text = blockText(result.content);
    expect(text).toContain('CY2025: $77.67B');
    expect(text).not.toContain('CY2026:');
  });

  it('keeps the 10-Q’s quarterly frame', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({
        company: 'AMZN',
        concept: 'net_income',
        period_type: 'quarterly',
      }),
      ctx,
    );
    expect(result.data).toEqual([
      expect.objectContaining({ period: 'CY2026Q2', value: 18_164_000_000 }),
    ]);
  });
});

describe('a 10-Q-held year its own series cannot test (#148)', () => {
  const fxTag =
    'EffectOfExchangeRateOnCashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents';
  /** Every fact Amazon reports under the tag, all from its Q1-2022 10-Q. */
  const fxUnits: CompanyConceptResponse['units'] = {
    USD: (
      [
        ['2020-04-01', '2021-03-31', 'CY2020', 809_000_000],
        ['2021-01-01', '2021-03-31', 'CY2021Q1', -293_000_000],
        ['2021-04-01', '2022-03-31', 'CY2021', -55_000_000],
        ['2022-01-01', '2022-03-31', 'CY2022Q1', 16_000_000],
      ] as const
    ).map(([start, end, frame, val]) => ({
      start,
      end,
      frame,
      val,
      accn: '0001018724-22-000013',
      filed: '2022-04-29',
      form: '10-Q',
      fp: 'Q1',
      fy: 2022,
    })),
  };
  const fxPayload = { ...conceptPayload(fxTag, 'Effect of Exchange Rate', fxUnits), cik: 1018724 };
  /** Amazon's companyfacts: its 10-Ks close each year on December 31. */
  const amazonFacts = {
    cik: 1018724,
    entityName: 'AMAZON COM INC',
    facts: {
      'us-gaap': {
        NetIncomeLoss: {
          label: 'Net Income (Loss)',
          units: {
            USD: [
              {
                start: '2021-01-01',
                end: '2021-12-31',
                accn: '0001018724-22-000005',
                filed: '2022-02-04',
                form: '10-K',
                fp: 'FY',
                frame: 'CY2021',
                fy: 2021,
                val: 33_364_000_000,
              },
            ],
          },
        },
        [fxTag]: { label: 'Effect of Exchange Rate', units: fxUnits },
      },
    },
  };

  beforeEach(() => {
    vi.setSystemTime(new Date('2022-06-30T00:00:00.000Z'));
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001018724',
      name: 'AMAZON COM INC',
      ticker: 'AMZN',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => (tag === fxTag ? fxPayload : null),
    );
    mockApi.tryGetCompanyFacts.mockResolvedValue(amazonFacts);
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
  });

  it('tests Amazon’s April–March frames against its December year ends, on both surfaces', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'AMZN',
      concept: fxTag,
      period_type: 'all',
    });

    expect(result.isError).toBeFalsy();
    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect(output.data.map((d) => [d.period, d.value])).toEqual([
      ['CY2022Q1', 16_000_000],
      ['CY2021Q1', -293_000_000],
    ]);
    const text = blockText(result.content);
    expect(text).toContain('CY2022Q1: $16.00M');
    expect(text).not.toContain('CY2021: ');
    expect(text).not.toContain('CY2020: ');
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledWith('0001018724', expect.any(CallScope));
  });

  it('leaves the annual view empty, failing as no_period_data', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const err = await caught(
      getFinancialsTool.handler(
        getFinancialsTool.input.parse({ company: 'AMZN', concept: fxTag, period_type: 'annual' }),
        ctx,
      ),
    );
    expect(err.data.reason).toBe('no_period_data');
  });

  it('keeps the frames when the filer has no annual-report accession', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      ...amazonFacts,
      facts: { 'us-gaap': { [fxTag]: { label: 'Effect of Exchange Rate', units: fxUnits } } },
    });
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'AMZN', concept: fxTag, period_type: 'annual' }),
      ctx,
    );
    expect(result.data.map((d) => [d.period, d.value])).toEqual([
      ['CY2021', -55_000_000],
      ['CY2020', 809_000_000],
    ]);
  });

  it('keeps the frames when companyfacts holds nothing for the filer', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(null);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'AMZN', concept: fxTag, period_type: 'annual' }),
      ctx,
    );
    expect(result.data.map((d) => d.period)).toEqual(['CY2021', 'CY2020']);
  });

  describe('when the companyfacts read fails', () => {
    const unavailable = () =>
      new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'SEC EDGAR API request failed after retries',
      );

    it('keeps the untested frames and names them in a caveat, on both surfaces', async () => {
      mockApi.tryGetCompanyFacts.mockRejectedValue(unavailable());
      const result = await runToolContract(getFinancialsTool, {
        company: 'AMZN',
        concept: fxTag,
        period_type: 'annual',
      });

      expect(result.isError).toBeFalsy();
      const output = getFinancialsTool.output.parse(result.structuredContent);
      expect(output.data.map((d) => [d.period, d.value])).toEqual([
        ['CY2021', -55_000_000],
        ['CY2020', 809_000_000],
      ]);
      const caveat = output.caveats?.find((c) => c.includes('fiscal-year ends'));
      expect(caveat).toContain('CY2021, CY2020');
      expect(caveat).toContain('trailing-twelve-month');
      expect(blockText(result.content)).toContain(`Caveat: ${caveat}`);
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    });

    it('adds no caveat when the series shown holds no 10-Q-held year', async () => {
      mockApi.tryGetCompanyFacts.mockRejectedValue(new TypeError('fetch failed'));
      const result = await runToolContract(getFinancialsTool, {
        company: 'AMZN',
        concept: fxTag,
        period_type: 'quarterly',
      });

      expect(result.isError).toBeFalsy();
      const output = getFinancialsTool.output.parse(result.structuredContent);
      expect(output.data.map((d) => d.period)).toEqual(['CY2022Q1', 'CY2021Q1']);
      expect(output.caveats ?? []).not.toContainEqual(expect.stringContaining('fiscal-year ends'));
    });

    it('fails a cancelled call instead of returning the untested series', async () => {
      const controller = new AbortController();
      mockApi.tryGetCompanyFacts.mockImplementation(async () => {
        controller.abort();
        throw unavailable();
      });
      const ctx = createMockContext({
        errors: getFinancialsTool.errors,
        signal: controller.signal,
      });
      await expect(
        getFinancialsTool.handler(
          getFinancialsTool.input.parse({ company: 'AMZN', concept: fxTag, period_type: 'annual' }),
          ctx,
        ),
      ).rejects.toThrow('SEC EDGAR API request failed after retries');
    });
  });

  it('reuses the companyfacts payload a served-empty tag already read', async () => {
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => {
        if (tag === 'RevenueFromContractWithCustomerExcludingAssessedTax') {
          return conceptPayload(tag, 'Excluding', {});
        }
        if (tag === 'Revenues') return conceptPayload('Revenues', 'Revenues', fxUnits);
        return null;
      },
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'AMZN', concept: 'revenue', period_type: 'all' }),
      ctx,
    );
    expect(result.data.map((d) => d.period)).toEqual(['CY2022Q1', 'CY2021Q1']);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  it('sends no companyfacts request when every 10-Q-held year is testable in its own series', async () => {
    mockApi.tryGetCompanyConcept.mockResolvedValue(
      conceptPayload('NetIncomeLoss', 'Net Income (Loss)', {
        USD: [
          {
            start: '2021-01-01',
            end: '2021-12-31',
            accn: 'k',
            filed: '2022-02-04',
            form: '10-K',
            fp: 'FY',
            frame: 'CY2021',
            fy: 2021,
            val: 1,
          },
          {
            start: '2021-04-01',
            end: '2022-03-31',
            accn: 'q',
            filed: '2022-04-29',
            form: '10-Q',
            fp: 'Q1',
            frame: 'CY2022',
            fy: 2022,
            val: 2,
          },
        ],
      }),
    );
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'AMZN', concept: 'net_income' }),
      ctx,
    );
    expect(result.data.map((d) => d.period)).toEqual(['CY2021']);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });
});

describe('companyconcept served without values (#141)', () => {
  /**
   * SEC answers Visa's and Coca-Cola's NetIncomeLoss companyconcept with
   * `"units":{"USD":{}}`; the service edge drops the non-array unit, so the tool
   * receives a payload that names the tag and carries no values.
   */
  const servedEmpty = conceptPayload(
    'NetIncomeLoss',
    'Net Income (Loss) Attributable to Parent',
    {},
  );
  const visaFacts = {
    cik: 1403161,
    entityName: 'Visa Inc.',
    facts: {
      'us-gaap': {
        NetIncomeLoss: {
          label: 'Net Income (Loss) Attributable to Parent',
          description: 'Net income attributable to the parent.',
          units: {
            USD: [
              {
                start: '2024-10-01',
                end: '2025-09-30',
                accn: '0001403161-25-000080',
                filed: '2025-11-06',
                form: '10-K',
                fp: 'FY',
                frame: 'CY2025',
                fy: 2025,
                val: 20_058_000_000,
              },
            ],
          },
        },
      },
    },
  };

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0001403161', name: 'Visa Inc.', ticker: 'V' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(servedEmpty);
  });

  it('answers from companyfacts when companyconcept names the tag but carries no values', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(visaFacts);
    const result = await runToolContract(getFinancialsTool, {
      company: 'V',
      concept: 'net_income',
      limit: 3,
    });

    expect(result.isError).toBeFalsy();
    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect(output).toMatchObject({
      concept: 'NetIncomeLoss',
      description: 'Net income attributable to the parent.',
      data: [
        {
          period: 'CY2025',
          value: 20_058_000_000,
          form: '10-K',
          accession_number: '0001403161-25-000080',
          tag: 'NetIncomeLoss',
        },
      ],
    });
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    expect(blockText(result.content)).toContain('CY2025: $20.06B');
  });

  it('fails as no_concept_data when companyfacts holds nothing either', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(null);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const err = await caught(
      getFinancialsTool.handler(
        getFinancialsTool.input.parse({ company: 'V', concept: 'net_income' }),
        ctx,
      ),
    );

    expect(err.data.reason).toBe('no_concept_data');
    expect(err.message).not.toContain('is not iterable');
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  it('reads companyfacts only for the tag served empty, keeping the rest of the ladder', async () => {
    // Tag 0 served empty, tag 1 well-formed: the ladder still resolves tag 0 from
    // companyfacts rather than letting the lower tag answer alone.
    mockApi.resolveCik.mockResolvedValue({ cik: '0000021344', name: 'COCA COLA CO', ticker: 'KO' });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => {
        if (tag === 'RevenueFromContractWithCustomerExcludingAssessedTax') {
          return { ...servedEmpty, tag, label: 'Excluding' };
        }
        if (tag === 'Revenues') {
          return conceptPayload('Revenues', 'Revenues', {
            USD: [
              {
                accn: 'r-2025',
                end: '2025-12-31',
                start: '2025-01-01',
                filed: '2026-02-20',
                form: '10-K',
                fp: 'FY',
                frame: 'CY2025',
                fy: 2025,
                val: 1,
              },
            ],
          });
        }
        return null;
      },
    );
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            label: 'Excluding',
            units: {
              USD: [
                {
                  accn: 'x-2025',
                  end: '2025-12-31',
                  start: '2025-01-01',
                  filed: '2026-02-20',
                  form: '10-K',
                  fp: 'FY',
                  frame: 'CY2025',
                  fy: 2025,
                  val: 47_900_000_000,
                },
              ],
            },
          },
        },
      },
    });
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'KO', concept: 'revenue' }),
      ctx,
    );

    expect(result.data).toEqual([
      expect.objectContaining({
        period: 'CY2025',
        value: 47_900_000_000,
        tag: 'RevenueFromContractWithCustomerExcludingAssessedTax',
      }),
    ]);
  });

  it('never reads companyfacts on the happy path', async () => {
    mockApi.tryGetCompanyConcept.mockResolvedValue(mockConceptResponse);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    await getFinancialsTool.handler(
      getFinancialsTool.input.parse({ company: 'AAPL', concept: 'revenue' }),
      ctx,
    );
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });
});

// Through the real argument-parsing path, where `inputAliases` is applied (#115).
describe('getFinancialsTool parameter names (#115)', () => {
  const call = (args: Record<string, unknown>) => runToolContract(getFinancialsTool, args as never);

  it.each([
    ['ticker', 'AAPL'],
    ['cik', '320193'],
    ['ticker_or_cik', 'AAPL'],
  ])('accepts %s as an alias of company', async (key, value) => {
    const result = await call({ [key]: value, concept: 'revenue' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.resolveCik).toHaveBeenCalledWith(value, expect.any(CallScope));
    expect(result.structuredContent).toMatchObject({ company: 'Apple Inc.', cik: '0000320193' });
    expect(blockText(result.content)).toContain('Apple Inc.');
  });

  it('still rejects an unrelated unknown key by name', async () => {
    const result = await call({ company: 'AAPL', concept: 'revenue', bogus: true });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('bogus');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });
});

// Through the real tool pipeline, so the wire envelope is what a client receives (#128).
describe('concept names that are neither a friendly name nor an XBRL tag (#128)', () => {
  // SEC matches tags case-sensitively and answers an unreported one with a 404.
  beforeEach(() => {
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        /^[A-Z][A-Za-z0-9]*$/.test(tag) ? mockConceptResponse : null,
    );
  });

  const edgarCalls = () =>
    mockApi.resolveCik.mock.calls.length +
    mockApi.tryGetCompanyConcept.mock.calls.length +
    mockApi.tryGetCompanyFacts.mock.calls.length;

  it.each([
    ['free_cash_flow', 'operating_cash_flow − capex'],
    ['ebitda', 'operating_income + depreciation_amortization'],
  ])(
    'fails %s as unknown_concept with its derivation, before any EDGAR call',
    async (concept, formula) => {
      const result = await runToolContract(getFinancialsTool, { company: 'AAPL', concept });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data).toMatchObject({ reason: 'unknown_concept', concept, derivation: formula });
      expect(error.data.suggestions).toEqual([]);
      const hint = String(bag(error.data.recovery).hint);
      expect(hint).toContain(formula);
      expect(hint).toContain('secedgar_search_concepts');
      const text = blockText(result.content);
      expect(text).toContain(formula);
      expect(text).toContain('secedgar_search_concepts');
      expect(text).toContain('reason unknown_concept');
      expect(text).not.toContain('This filer reports under');
      expect(edgarCalls()).toBe(0);
    },
  );

  it('suggests debt for total_debt, on both surfaces', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'AAPL',
      concept: 'total_debt',
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('unknown_concept');
    expect(error.data.derivation).toBeUndefined();
    expect(error.data.suggestions).toContain('debt');
    expect(blockText(result.content)).toMatch(/Closest supported names are [a-z_, ]*\bdebt\b/);
    expect(edgarCalls()).toBe(0);
  });

  it('suggests capex for capital_spending, matched on its label', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'AAPL',
      concept: 'capital_spending',
    });

    const suggestions = wireError(result).data.suggestions;
    expect(Array.isArray(suggestions) && suggestions[0]).toBe('capex');
    expect(edgarCalls()).toBe(0);
  });

  it('names secedgar_search_concepts even with nothing close to suggest (fcf)', async () => {
    const result = await runToolContract(getFinancialsTool, { company: 'AAPL', concept: 'fcf' });

    const error = wireError(result);
    expect(error.data.reason).toBe('unknown_concept');
    expect(error.data.suggestions).toEqual([]);
    expect(error.data.derivation).toBeUndefined();
    expect(blockText(result.content)).toContain('secedgar_search_concepts');
    expect(edgarCalls()).toBe(0);
  });

  it.each([
    '../submissions/CIK0000320193',
    'us-gaap:NetIncomeLoss',
    'netincomeloss',
    'Net Income!',
    '   ',
    '__proto__',
    'constructor',
  ])('fails %j as unknown_concept without building a request', async (concept) => {
    const result = await runToolContract(getFinancialsTool, { company: 'AAPL', concept });

    expect(wireError(result).data.reason).toBe('unknown_concept');
    expect(edgarCalls()).toBe(0);
  });

  it('trims surrounding whitespace, so " revenue" resolves to the revenue concept', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'AAPL',
      concept: ' revenue ',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
      '0000320193',
      'us-gaap',
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      expect.any(CallScope),
    );
  });

  it('trims a raw tag before it becomes the lookup key', async () => {
    await runToolContract(getFinancialsTool, { company: 'AAPL', concept: ' NetIncomeLoss\t' });

    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
      '0000320193',
      'us-gaap',
      'NetIncomeLoss',
      expect.any(CallScope),
    );
  });

  // Characterization: every input shape below reached SEC before the check existed.
  it.each([
    ['Net Income', 'us-gaap', 'us-gaap', 'NetIncomeLoss'],
    ['NET_INCOME', 'us-gaap', 'us-gaap', 'NetIncomeLoss'],
    ['net-income', 'us-gaap', 'us-gaap', 'NetIncomeLoss'],
    ['NetIncomeLoss', 'us-gaap', 'us-gaap', 'NetIncomeLoss'],
    ['Revenues', 'us-gaap', 'us-gaap', 'Revenues'],
    ['SalesRevenueNet', 'us-gaap', 'us-gaap', 'SalesRevenueNet'],
    ['NetIncomeLoss', 'ifrs-full', 'ifrs-full', 'NetIncomeLoss'],
    ['ProfitLoss', 'ifrs-full', 'ifrs-full', 'ProfitLoss'],
    ['EntityCommonStockSharesOutstanding', 'dei', 'dei', 'EntityCommonStockSharesOutstanding'],
    ['NetIncomeLoss', 'dei', 'dei', 'NetIncomeLoss'],
  ] as const)(
    'still sends %s under %s to SEC as %s:%s',
    async (concept, taxonomy, expectedTaxonomy, tag) => {
      await runToolContract(getFinancialsTool, { company: 'AAPL', concept, taxonomy });

      expect(mockApi.resolveCik).toHaveBeenCalledWith('AAPL', expect.any(CallScope));
      expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
        '0000320193',
        expectedTaxonomy,
        tag,
        expect.any(CallScope),
      );
    },
  );

  it.each([
    ['capital_expenditures', 'PaymentsToAcquirePropertyPlantAndEquipment'],
    ['cash_and_cash_equivalents', 'CashAndCashEquivalentsAtCarryingValue'],
    ['operatingIncome', 'OperatingIncomeLoss'],
  ])('reads the spelling %s as its catalog concept, sending %s (#240)', async (concept, tag) => {
    const result = await runToolContract(getFinancialsTool, { company: 'AAPL', concept });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledWith(
      '0000320193',
      'us-gaap',
      tag,
      expect.any(CallScope),
    );
    expect(result.structuredContent).toMatchObject({ concept: tag });
    expect(blockText(result.content)).toContain(tag);
  });
});

// Through the real tool pipeline, so the hint is asserted as a client receives it (#164).
describe('no_concept_data names the taxonomy to retry (#164)', () => {
  /** Each filer's companyfacts, trimmed to a few of the tags SEC served on 2026-10-14. */
  const sophFacts: CompanyFactsResponse = {
    facts: {
      dei: {
        EntityCommonStockSharesOutstanding: {
          label: 'Entity Common Stock, Shares Outstanding',
          units: {
            shares: [
              {
                end: '2025-12-31',
                val: 68_486_338,
                accn: '0001840706-26-000006',
                fy: 2025,
                fp: 'FY',
                form: '20-F',
                filed: '2026-03-03',
                frame: 'CY2025Q4I',
              },
            ],
          },
        },
      },
      'ifrs-full': {
        DilutedEarningsLossPerShare: {
          units: {
            'USD/shares': [
              {
                start: '2025-01-01',
                end: '2025-12-31',
                val: -1.17,
                accn: '0001840706-26-000006',
                fy: 2025,
                fp: 'FY',
                form: '20-F',
                filed: '2026-03-03',
                frame: 'CY2025',
              },
              {
                start: '2024-01-01',
                end: '2024-12-31',
                val: -0.95,
                accn: '0001840706-26-000006',
                fy: 2025,
                fp: 'FY',
                form: '20-F',
                filed: '2026-03-03',
                frame: 'CY2024',
              },
            ],
          },
        },
        Equity: {
          units: {
            USD: [
              {
                end: '2025-12-31',
                val: 47_145_000,
                accn: '0001840706-26-000006',
                fy: 2025,
                fp: 'FY',
                form: '20-F',
                filed: '2026-03-03',
                frame: 'CY2025Q4I',
              },
            ],
          },
        },
      },
    },
  };
  const aaplFacts: CompanyFactsResponse = {
    facts: {
      dei: {
        EntityCommonStockSharesOutstanding: {
          label: 'Entity Common Stock, Shares Outstanding',
          units: {
            shares: [
              {
                end: '2026-07-17',
                val: 14_594_180_000,
                accn: '0000320193-26-000020',
                fy: 2026,
                fp: 'Q3',
                form: '10-Q',
                filed: '2026-07-31',
                frame: 'CY2026Q2I',
              },
            ],
          },
        },
      },
      'us-gaap': {
        EarningsPerShareDiluted: {
          label: 'Earnings Per Share, Diluted',
          units: {
            'USD/shares': [
              {
                start: '2024-09-29',
                end: '2025-09-27',
                val: 7.46,
                accn: '0000320193-25-000079',
                fy: 2025,
                fp: 'FY',
                form: '10-K',
                filed: '2025-10-31',
                frame: 'CY2025',
              },
            ],
          },
        },
        RevenueFromContractWithCustomerExcludingAssessedTax: {
          label: 'Revenue from Contract with Customer, Excluding Assessed Tax',
          units: {
            USD: [
              {
                start: '2024-09-29',
                end: '2025-09-27',
                val: 416_161_000_000,
                accn: '0000320193-25-000079',
                fy: 2025,
                fp: 'FY',
                form: '10-K',
                filed: '2025-10-31',
                frame: 'CY2025',
              },
            ],
          },
        },
      },
    },
  };
  /** Toyota reports both namespaces, and cost of sales only under us-gaap. */
  const tmFacts: CompanyFactsResponse = {
    facts: {
      dei: {
        EntityCommonStockSharesOutstanding: {
          label: 'Entity Common Stock, Shares Outstanding',
          units: {
            shares: [
              {
                end: '2026-03-31',
                val: 13_033_931_974,
                accn: '0001193125-26-264811',
                fy: 2026,
                fp: 'FY',
                form: '20-F',
                filed: '2026-06-10',
                frame: 'CY2026Q1I',
              },
            ],
          },
        },
      },
      'ifrs-full': {
        Revenue: {
          units: {
            JPY: [
              {
                start: '2024-04-01',
                end: '2025-03-31',
                val: 48_036_704_000_000,
                accn: '0001193125-25-142326',
                fy: 2025,
                fp: 'FY',
                form: '20-F',
                filed: '2025-06-18',
                frame: 'CY2024',
              },
            ],
          },
        },
      },
      'us-gaap': {
        CostOfGoodsAndServicesSold: {
          label: 'Cost of Goods and Services Sold',
          units: {
            JPY: [
              {
                start: '2017-04-01',
                end: '2018-03-31',
                val: 22_600_474_000_000,
                accn: '0001193125-18-201591',
                fy: 2018,
                fp: 'FY',
                form: '20-F',
                filed: '2018-06-25',
                frame: 'CY2017',
              },
            ],
          },
        },
      },
    },
  };
  /** Boston Scientific's lone `srt` tag, framed, beside a us-gaap tag. */
  const bsxFacts: CompanyFactsResponse = {
    facts: {
      'us-gaap': {
        StockholdersEquity: {
          label: "Stockholders' Equity Attributable to Parent",
          units: {
            USD: [
              {
                end: '2025-12-31',
                val: 24_233_000_000,
                accn: '0000885725-26-000053',
                fy: 2026,
                fp: 'Q2',
                form: '10-Q',
                filed: '2026-08-03',
                frame: 'CY2025Q4I',
              },
            ],
          },
        },
      },
      srt: {
        StockRepurchaseProgramAuthorizedAmount1: {
          label: 'Stock Repurchase Program, Authorized Amount',
          units: {
            USD: [
              {
                end: '2020-12-14',
                val: 1_000_000_000,
                accn: '0000885725-26-000053',
                fy: 2026,
                fp: 'Q2',
                form: '10-Q',
                filed: '2026-08-03',
                frame: 'CY2020Q4I',
              },
            ],
          },
        },
      },
    },
  };
  const filers: Record<string, { cik: string; name: string; facts: CompanyFactsResponse }> = {
    SOPH: { cik: '0001840706', name: 'SOPHiA GENETICS SA', facts: sophFacts },
    AAPL: { cik: '0000320193', name: 'Apple Inc.', facts: aaplFacts },
    TM: { cik: '0001094517', name: 'TOYOTA MOTOR CORP/', facts: tmFacts },
    BSX: { cik: '0000885725', name: 'BOSTON SCIENTIFIC CORPORATION', facts: bsxFacts },
  };
  const byCik = (cik: string) => Object.values(filers).find((filer) => filer.cik === cik);

  beforeEach(() => {
    mockApi.resolveCik.mockImplementation(async (company: string) => {
      const filer = filers[company];
      return filer ? { cik: filer.cik, name: filer.name, ticker: company } : [];
    });
    // companyconcept answers exactly what the filer's companyfacts holds, as SEC does.
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (cik: string, taxonomy: string, tag: string) => {
        const concept = byCik(cik)?.facts.facts[taxonomy]?.[tag];
        return concept
          ? {
              cik: Number(cik),
              entityName: '',
              label: concept.label ?? '',
              tag,
              taxonomy,
              units: concept.units,
            }
          : null;
      },
    );
    mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) => byCik(cik)?.facts ?? null);
  });

  const call = (company: string, concept: string, taxonomy: string) =>
    runToolContract(getFinancialsTool, { company, concept, taxonomy } as never);

  it.each([
    [
      'SOPH',
      'eps_diluted',
      'us-gaap',
      'ifrs-full',
      'Retry with taxonomy: "ifrs-full" — eps_diluted resolves there to DilutedEarningsLossPerShare.',
    ],
    [
      'AAPL',
      'eps_diluted',
      'ifrs-full',
      'us-gaap',
      'Retry with taxonomy: "us-gaap" — eps_diluted resolves there to EarningsPerShareDiluted.',
    ],
    [
      'TM',
      'cogs',
      'ifrs-full',
      'us-gaap',
      'Retry with taxonomy: "us-gaap" — cogs resolves there to CostOfGoodsAndServicesSold.',
    ],
    [
      'AAPL',
      'revenue',
      'dei',
      'us-gaap',
      'Retry with taxonomy: "us-gaap" — revenue resolves there to RevenueFromContractWithCustomerExcludingAssessedTax.',
    ],
    [
      'SOPH',
      'DilutedEarningsLossPerShare',
      'us-gaap',
      'ifrs-full',
      'DilutedEarningsLossPerShare is reported under ifrs-full — retry with taxonomy: "ifrs-full".',
    ],
    [
      'AAPL',
      'EarningsPerShareDiluted',
      'ifrs-full',
      'us-gaap',
      'EarningsPerShareDiluted is reported under us-gaap — retry with taxonomy: "us-gaap".',
    ],
    // Past the first other taxonomy: SOPH reports nothing under us-gaap.
    [
      'SOPH',
      'EntityCommonStockSharesOutstanding',
      'ifrs-full',
      'dei',
      'EntityCommonStockSharesOutstanding is reported under dei — retry with taxonomy: "dei".',
    ],
  ])(
    '%s %s under %s leads the hint with a retry under %s, on both surfaces',
    async (company, concept, taxonomy, retryTaxonomy, retry) => {
      const result = await call(company, concept, taxonomy);

      const error = wireError(result);
      expect(error.data.reason).toBe('no_concept_data');
      const hint = String(bag(error.data.recovery).hint);
      expect(hint.startsWith(`${retry} This filer reports under: `)).toBe(true);
      expect(blockText(result.content)).toContain(retry);
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);

      // The retry the hint names answers.
      const retried = await call(company, concept, retryTaxonomy);
      expect(retried.isError).toBeFalsy();
      expect(getFinancialsTool.output.parse(retried.structuredContent).data.length).toBeGreaterThan(
        0,
      );
    },
  );

  it('keeps the error data fields and the namespace summary after the retry line', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const err = await caught(
      getFinancialsTool.handler(
        getFinancialsTool.input.parse({ company: 'SOPH', concept: 'eps_diluted' }),
        ctx,
      ),
    );

    expect(err.data).toEqual({
      reason: 'no_concept_data',
      recovery: {
        hint: 'Retry with taxonomy: "ifrs-full" — eps_diluted resolves there to DilutedEarningsLossPerShare. This filer reports under: dei (1 tags); ifrs-full (2 tags, e.g. DilutedEarningsLossPerShare). Try a raw XBRL tag from one of these namespaces, or switch taxonomy to match.',
      },
      concept: 'eps_diluted',
      taxonomy: 'us-gaap',
      tags_tried: ['EarningsPerShareDiluted'],
      available_namespaces: ['dei', 'ifrs-full'],
    });
  });

  // Characterization: the namespace summary the probe already returned stands alone.
  it.each([
    ['SOPH', 'notes_payable', 'ifrs-full'],
    ['SOPH', 'notes_payable', 'us-gaap'],
  ])(
    'names no retry for %s %s under %s, which no accepted taxonomy carries',
    async (company, concept, taxonomy) => {
      const ctx = createMockContext({ errors: getFinancialsTool.errors });
      const err = await caught(
        getFinancialsTool.handler(
          getFinancialsTool.input.parse({ company, concept, taxonomy }),
          ctx,
        ),
      );

      expect(err.data.reason).toBe('no_concept_data');
      expect(recoveryHint(err)).toBe(
        'This filer reports under: dei (1 tags); ifrs-full (2 tags). Try a raw XBRL tag from one of these namespaces, or switch taxonomy to match.',
      );
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    },
  );

  it('names no retry for a raw tag the filer never reports', async () => {
    const result = await call('AAPL', 'NoSuchTagAnywhere', 'us-gaap');

    const hint = String(bag(wireError(result).data.recovery).hint);
    expect(hint).toBe(
      'This filer reports under: dei (1 tags); us-gaap (2 tags). Try a raw XBRL tag from one of these namespaces, or switch taxonomy to match.',
    );
    expect(blockText(result.content)).not.toContain('Retry with taxonomy');
  });

  it('names no namespace outside the taxonomy input, though companyfacts carries it', async () => {
    const result = await call('BSX', 'StockRepurchaseProgramAuthorizedAmount1', 'us-gaap');

    const hint = String(bag(wireError(result).data.recovery).hint);
    expect(hint.startsWith('This filer reports under: ')).toBe(true);
    expect(hint).not.toContain('retry with taxonomy');
    expect(hint).not.toContain('taxonomy: "srt"');
  });

  it('names no retry where the other taxonomy holds the tag with no framed value', async () => {
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'ifrs-full': {
          DilutedEarningsLossPerShare: {
            units: {
              // Unframed only, plus a unit served as an object where an array belongs (#141).
              'USD/shares': [
                {
                  start: '2025-01-01',
                  end: '2025-12-31',
                  val: -1.17,
                  accn: '0001840706-26-000006',
                  fy: 2025,
                  fp: 'FY',
                  form: '20-F',
                  filed: '2026-03-03',
                },
              ],
              EUR: {} as never,
            },
          },
        },
      },
    } satisfies CompanyFactsResponse);

    for (const concept of ['eps_diluted', 'DilutedEarningsLossPerShare']) {
      const result = await call('SOPH', concept, 'us-gaap');
      const hint = String(bag(wireError(result).data.recovery).hint);
      expect(hint).toMatch(/^This filer reports under: ifrs-full \(1 tags/);
    }
  });

  it('names the first tag of the ladder the other taxonomy reports, past the first', async () => {
    // Revenue tagged only under the ladder's second tag.
    const { RevenueFromContractWithCustomerExcludingAssessedTax: excluding, ...rest } =
      aaplFacts.facts['us-gaap'] ?? {};
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: { ...aaplFacts.facts, 'us-gaap': { ...rest, Revenues: excluding! } },
    });

    const result = await call('AAPL', 'revenue', 'dei');

    expect(String(bag(wireError(result).data.recovery).hint)).toMatch(
      /^Retry with taxonomy: "us-gaap" — revenue resolves there to Revenues\. /,
    );
  });

  // Characterization: with no companyfacts payload the probe's static hints stand.
  it.each([
    ['ifrs-full', 'Try a raw XBRL tag instead of a friendly name, or check the company uses IFRS.'],
    [
      'us-gaap',
      "This company may use a different tag or taxonomy. Try 'ifrs-full' for foreign filers.",
    ],
  ])('keeps the static hint under %s when companyfacts holds nothing', async (taxonomy, hint) => {
    mockApi.tryGetCompanyFacts.mockResolvedValue(null);
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const err = await caught(
      getFinancialsTool.handler(
        getFinancialsTool.input.parse({ company: 'SOPH', concept: 'cogs', taxonomy }),
        ctx,
      ),
    );

    expect(recoveryHint(err)).toBe(hint);
    expect(err.data.available_namespaces).toBeUndefined();
  });
});

describe('explicit annual on an instant concept (#167)', () => {
  /** A fixture row's space-separated fields, checked for count so a typo fails loudly. */
  const fields = (row: string, count: number): string[] => {
    const parts = row.split(' ');
    if (parts.length !== count) throw new Error(`Fixture row needs ${count} fields: ${row}`);
    return parts;
  };
  /**
   * Framed instants as SEC served them, one row each: end, value, frame, then the
   * frame holder's form, fiscal period, fiscal year (`-` when the filing encodes
   * none), filed date, and accession.
   */
  const instants = (rows: readonly string[]): CompanyConceptUnit[] =>
    rows.map((row) => {
      const [end, val, frame, form, fp, fy, filed, accn] = fields(row, 8) as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      return {
        end,
        val: Number(val),
        frame,
        form,
        fp: fp === '-' ? null : fp,
        fy: fy === '-' ? null : Number(fy),
        filed,
        accn,
      };
    });
  /**
   * Annual reports' own year-long facts, which the filer's fiscal-year ends are
   * read from, one row each: start, end, form, filed date, accession, and value.
   */
  const reportYears = (rows: readonly string[]): CompanyConceptUnit[] =>
    rows.map((row) => {
      const [start, end, form, filed, accn, val] = fields(row, 6) as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      return {
        start,
        end,
        form,
        filed,
        accn,
        val: Number(val),
        fp: 'FY',
        fy: Number(end.slice(0, 4)),
      };
    });
  /** A companyfacts payload holding the given concepts, each `[taxonomy, tag, unit, values, label?]`. */
  const companyFacts = (
    ...concepts: ReadonlyArray<
      readonly [
        taxonomy: string,
        tag: string,
        unit: string,
        values: CompanyConceptUnit[],
        label?: string,
      ]
    >
  ): CompanyFactsResponse => {
    const facts: CompanyFactsResponse['facts'] = {};
    for (const [taxonomy, tag, unit, values, label] of concepts) {
      facts[taxonomy] = {
        ...facts[taxonomy],
        [tag]: { ...(label === undefined ? {} : { label }), units: { [unit]: values } },
      };
    }
    return { facts };
  };

  /**
   * Each filer's equity (Apple's assets) and the annual-report facts its fiscal-year
   * ends come from, trimmed from what SEC served on 2026-10-14. Boston Scientific's
   * 2025-12-31 instant is framed on its Q2-2026 10-Q, and the 10-K's own fact for
   * that date carries no frame.
   */
  const bsxEquity = [
    ...instants([
      '2021-12-31 16622000000 CY2021Q4I 10-K FY 2023 2024-02-20 0000885725-24-000017',
      '2022-03-31 16735000000 CY2022Q1I 10-Q Q1 2023 2023-05-04 0000885725-23-000026',
      '2022-06-30 17251000000 CY2022Q2I 10-Q Q2 2023 2023-08-03 0000885725-23-000043',
      '2022-09-30 17640000000 CY2022Q3I 10-Q Q3 2023 2023-11-01 0000885725-23-000048',
      '2022-12-31 17573000000 CY2022Q4I 10-K FY 2024 2025-02-18 0000885725-25-000011',
      '2023-03-31 17850000000 CY2023Q1I 10-Q Q1 2024 2024-05-01 0000885725-24-000046',
      '2023-06-30 18226000000 CY2023Q2I 10-Q Q2 2024 2024-08-01 0000885725-24-000068',
      '2023-09-30 18886000000 CY2023Q3I 10-Q Q3 2024 2024-11-01 0000885725-24-000073',
      '2023-12-31 19282000000 CY2023Q4I 10-K FY 2024 2025-02-18 0000885725-25-000011',
      '2024-03-31 19926000000 CY2024Q1I 10-Q Q1 2024 2024-05-01 0000885725-24-000046',
      '2024-06-30 20371000000 CY2024Q2I 10-Q Q2 2025 2025-08-01 0000885725-25-000041',
      '2024-09-30 20708000000 CY2024Q3I 10-Q Q3 2025 2025-11-03 0000885725-25-000050',
      '2024-12-31 21770000000 CY2024Q4I 10-K FY 2025 2026-02-17 0000885725-26-000010',
      '2025-03-31 22212000000 CY2025Q1I 10-Q Q1 2025 2025-05-01 0000885725-25-000026',
      '2025-06-30 22418000000 CY2025Q2I 10-Q Q2 2026 2026-08-03 0000885725-26-000053',
      '2025-09-30 23394000000 CY2025Q3I 10-Q Q3 2025 2025-11-03 0000885725-25-000050',
      '2025-12-31 24233000000 CY2025Q4I 10-Q Q2 2026 2026-08-03 0000885725-26-000053',
      '2026-03-31 25864000000 CY2026Q1I 10-Q Q1 2026 2026-05-01 0000885725-26-000033',
      '2026-06-30 24930000000 CY2026Q2I 10-Q Q2 2026 2026-08-03 0000885725-26-000053',
    ]),
    {
      end: '2025-12-31',
      val: 24_233_000_000,
      accn: '0000885725-26-000010',
      fy: 2025,
      fp: 'FY',
      form: '10-K',
      filed: '2026-02-17',
    },
  ];
  /** Boston Scientific's cover-page share counts, dated weeks after each year end. */
  const bsxShares = instants([
    '2025-01-31 1475778104 CY2024Q4I 10-K FY 2024 2025-02-18 0000885725-25-000011',
    '2025-04-29 1479446345 CY2025Q1I 10-Q Q1 2025 2025-05-01 0000885725-25-000026',
    '2025-07-29 1481751634 CY2025Q2I 10-Q Q2 2025 2025-08-01 0000885725-25-000041',
    '2025-10-30 1482442039 CY2025Q3I 10-Q Q3 2025 2025-11-03 0000885725-25-000050',
    '2026-01-30 1483885456 CY2025Q4I 10-K FY 2025 2026-02-17 0000885725-26-000010',
    '2026-04-29 1486355179 CY2026Q1I 10-Q Q1 2026 2026-05-01 0000885725-26-000033',
    '2026-07-30 1449229526 CY2026Q2I 10-Q Q2 2026 2026-08-03 0000885725-26-000053',
  ]);
  const bsxYears = reportYears([
    '2020-01-01 2020-12-31 10-K 2021-02-23 0000885725-21-000008 0.01',
    '2021-01-01 2021-12-31 10-K 2022-02-23 0000885725-22-000006 0.01',
    '2022-01-01 2022-12-31 10-K 2023-02-23 0000885725-23-000008 0.01',
    '2023-01-01 2023-12-31 10-K 2024-02-20 0000885725-24-000017 0.01',
    '2023-01-01 2023-12-31 10-K/A 2024-02-21 0000885725-24-000020 0.01',
    '2024-01-01 2024-12-31 10-K 2025-02-18 0000885725-25-000011 0.01',
    '2025-01-01 2025-12-31 10-K 2026-02-17 0000885725-26-000010 0.01',
  ]);
  const EQUITY_LABEL = "Stockholders' Equity Attributable to Parent";

  const filers: Record<string, { cik: string; name: string; facts: CompanyFactsResponse }> = {
    BSX: {
      cik: '0000885725',
      name: 'BOSTON SCIENTIFIC CORPORATION',
      facts: companyFacts(
        ['us-gaap', 'StockholdersEquity', 'USD', bsxEquity, EQUITY_LABEL],
        ['dei', 'EntityCommonStockSharesOutstanding', 'shares', bsxShares],
        ['dei', 'EntityListingParValuePerShare', 'USD/shares', bsxYears],
      ),
    },
    MSFT: {
      cik: '0000789019',
      name: 'MICROSOFT CORPORATION',
      facts: companyFacts(
        [
          'us-gaap',
          'StockholdersEquity',
          'USD',
          instants([
            '2023-06-30 206223000000 CY2023Q2I 10-K FY 2025 2025-07-30 0000950170-25-100235',
            '2023-09-30 220714000000 CY2023Q3I 10-Q Q1 2025 2024-10-30 0000950170-24-118967',
            '2023-12-31 238268000000 CY2023Q4I 10-Q Q2 2025 2025-01-29 0000950170-25-010491',
            '2024-03-31 253152000000 CY2024Q1I 10-Q Q3 2025 2025-04-30 0000950170-25-061046',
            '2024-06-30 268477000000 CY2024Q2I 10-K FY 2026 2026-07-29 0001193125-26-323660',
            '2024-09-30 287723000000 CY2024Q3I 10-Q Q1 2026 2025-10-29 0001193125-25-256321',
            '2024-12-31 302695000000 CY2024Q4I 10-Q Q2 2026 2026-01-28 0001193125-26-027207',
            '2025-03-31 321891000000 CY2025Q1I 10-Q Q3 2026 2026-04-29 0001193125-26-191507',
            '2025-06-30 343479000000 CY2025Q2I 10-K FY 2026 2026-07-29 0001193125-26-323660',
            '2025-09-30 363076000000 CY2025Q3I 10-Q Q1 2026 2025-10-29 0001193125-25-256321',
            '2025-12-31 390875000000 CY2025Q4I 10-Q Q2 2026 2026-01-28 0001193125-26-027207',
            '2026-03-31 414367000000 CY2026Q1I 10-Q Q3 2026 2026-04-29 0001193125-26-191507',
            '2026-06-30 442387000000 CY2026Q2I 10-K FY 2026 2026-07-29 0001193125-26-323660',
          ]),
          EQUITY_LABEL,
        ],
        [
          'dei',
          'EntityListingParValuePerShare',
          'USD/shares',
          reportYears([
            '2022-07-01 2023-06-30 10-K 2023-07-27 0000950170-23-035122 0.000006',
            '2023-07-01 2024-06-30 10-K 2024-07-30 0000950170-24-087843 0.000006',
            '2024-07-01 2025-06-30 10-K 2025-07-30 0000950170-25-100235 0.000006',
            '2025-07-01 2026-06-30 10-K 2026-07-29 0001193125-26-323660 0.000006',
          ]),
        ],
      ),
    },
    AAPL: {
      cik: '0000320193',
      name: 'Apple Inc.',
      facts: companyFacts(
        [
          'us-gaap',
          'Assets',
          'USD',
          instants([
            '2023-07-01 335038000000 CY2023Q2I 10-Q Q3 2023 2023-08-04 0000320193-23-000077',
            '2023-09-30 352583000000 CY2023Q3I 10-K FY 2024 2024-11-01 0000320193-24-000123',
            '2023-12-30 353514000000 CY2023Q4I 10-Q Q1 2024 2024-02-02 0000320193-24-000006',
            '2024-03-30 337411000000 CY2024Q1I 10-Q Q2 2024 2024-05-03 0000320193-24-000069',
            '2024-06-29 331612000000 CY2024Q2I 10-Q Q3 2024 2024-08-02 0000320193-24-000081',
            '2024-09-28 364980000000 CY2024Q3I 10-K FY 2025 2025-10-31 0000320193-25-000079',
            '2024-12-28 344085000000 CY2024Q4I 10-Q Q1 2025 2025-01-31 0000320193-25-000008',
            '2025-03-29 331233000000 CY2025Q1I 10-Q Q2 2025 2025-05-02 0000320193-25-000057',
            '2025-06-28 331495000000 CY2025Q2I 10-Q Q3 2025 2025-08-01 0000320193-25-000073',
            '2025-09-27 359241000000 CY2025Q3I 10-Q Q3 2026 2026-07-31 0000320193-26-000020',
            '2025-12-27 379297000000 CY2025Q4I 10-Q Q1 2026 2026-01-30 0000320193-26-000006',
            '2026-03-28 371082000000 CY2026Q1I 10-Q Q2 2026 2026-05-01 0000320193-26-000013',
            '2026-06-27 383266000000 CY2026Q2I 10-Q Q3 2026 2026-07-31 0000320193-26-000020',
          ]),
          'Assets',
        ],
        [
          'us-gaap',
          'AllocatedShareBasedCompensationExpense',
          'USD',
          reportYears([
            '2021-09-26 2022-09-24 10-K 2022-10-28 0000320193-22-000108 9038000000',
            '2022-09-25 2023-09-30 10-K 2023-11-03 0000320193-23-000106 10833000000',
            '2023-10-01 2024-09-28 10-K 2024-11-01 0000320193-24-000123 11688000000',
            '2024-09-29 2025-09-27 10-K 2025-10-31 0000320193-25-000079 12863000000',
          ]),
        ],
      ),
    },
    WMT: {
      cik: '0000104169',
      name: 'WALMART INC.',
      facts: companyFacts(
        [
          'us-gaap',
          'StockholdersEquity',
          'USD',
          instants([
            '2024-01-31 83861000000 CY2023Q4I 10-K FY 2025 2025-03-14 0000104169-25-000021',
            '2024-04-30 81293000000 CY2024Q1I 10-Q Q1 2026 2025-06-06 0000104169-25-000090',
            '2024-07-31 84423000000 CY2024Q2I 10-Q Q2 2026 2025-08-29 0000104169-25-000137',
            '2024-10-31 88108000000 CY2024Q3I 10-Q Q3 2026 2025-12-03 0000104169-25-000191',
            '2025-01-31 91013000000 CY2024Q4I 10-K FY 2026 2026-03-13 0000104169-26-000055',
            '2025-04-30 83793000000 CY2025Q1I 10-Q Q1 2027 2026-05-29 0000104169-26-000102',
            '2025-07-31 90110000000 CY2025Q2I 10-Q Q2 2027 2026-08-28 0000104169-26-000154',
            '2025-10-31 96094000000 CY2025Q3I 10-Q Q3 2026 2025-12-03 0000104169-25-000191',
            '2026-01-31 99617000000 CY2025Q4I 10-Q Q2 2027 2026-08-28 0000104169-26-000154',
            '2026-04-30 94330000000 CY2026Q1I 10-Q Q1 2027 2026-05-29 0000104169-26-000102',
            '2026-07-31 98238000000 CY2026Q2I 10-Q Q2 2027 2026-08-28 0000104169-26-000154',
          ]),
          EQUITY_LABEL,
        ],
        [
          'us-gaap',
          'AdvertisingExpense',
          'USD',
          reportYears([
            '2022-02-01 2023-01-31 10-K 2023-03-17 0000104169-23-000020 4100000000',
            '2023-02-01 2024-01-31 10-K 2024-03-15 0000104169-24-000056 4400000000',
            '2024-02-01 2025-01-31 10-K 2025-03-14 0000104169-25-000021 5100000000',
            '2025-02-01 2026-01-31 10-K 2026-03-13 0000104169-26-000055 5400000000',
          ]),
        ],
      ),
    },
    ORCL: {
      cik: '0001341439',
      name: 'Oracle Corporation',
      facts: companyFacts(
        [
          'us-gaap',
          'StockholdersEquity',
          'USD',
          instants([
            '2024-05-31 8704000000 CY2024Q2I 10-K FY 2025 2025-06-18 0000950170-25-087926',
            '2024-08-31 10816000000 CY2024Q3I 10-Q Q1 2025 2024-09-10 0000950170-24-104905',
            '2024-11-30 13746000000 CY2024Q4I 10-Q Q2 2025 2024-12-10 0000950170-24-134973',
            '2025-02-28 16730000000 CY2025Q1I 10-Q Q3 2025 2025-03-11 0000950170-25-037143',
            '2025-05-31 20451000000 CY2025Q2I 10-K FY 2026 2026-06-22 0001193125-26-277521',
            '2025-08-31 24154000000 CY2025Q3I 10-Q Q1 2026 2025-09-10 0001193125-25-200095',
            '2025-11-30 29951000000 CY2025Q4I 10-Q Q2 2026 2025-12-11 0001193125-25-315925',
            '2026-02-28 38495000000 CY2026Q1I 10-Q Q3 2026 2026-03-11 0001193125-26-101045',
            '2026-05-31 42508000000 CY2026Q2I 10-Q Q1 2026 2026-09-11 0001193125-26-389274',
            '2026-08-31 66772000000 CY2026Q3I 10-Q Q1 2026 2026-09-11 0001193125-26-389274',
          ]),
          EQUITY_LABEL,
        ],
        [
          'us-gaap',
          'AdjustmentsRelatedToTaxWithholdingForShareBasedCompensation',
          'USD',
          reportYears([
            '2022-06-01 2023-05-31 10-K 2023-06-20 0000950170-23-028914 1203000000',
            '2023-06-01 2024-05-31 10-K 2024-06-20 0000950170-24-075605 2040000000',
            '2024-06-01 2025-05-31 10-K 2025-06-18 0000950170-25-087926 900000000',
            '2025-06-01 2026-05-31 10-K 2026-06-22 0001193125-26-277521 111000000',
          ]),
        ],
      ),
    },
    SOPH: {
      cik: '0001840706',
      name: 'SOPHiA GENETICS SA',
      facts: companyFacts(
        [
          'ifrs-full',
          'Equity',
          'USD',
          // 6-K interim reports encode no fiscal period or year.
          instants([
            '2023-03-31 184912000 CY2023Q1I 6-K - - 2024-08-06 0001840706-24-000123',
            '2023-06-30 171702000 CY2023Q2I 6-K - - 2024-08-06 0001840706-24-000123',
            '2023-12-31 151442000 CY2023Q4I 20-F FY 2025 2026-03-03 0001840706-26-000006',
            '2024-03-31 132232000 CY2024Q1I 6-K - - 2025-08-05 0001840706-25-000026',
            '2024-06-30 121443000 CY2024Q2I 6-K - - 2025-08-05 0001840706-25-000026',
            '2024-12-31 96490000 CY2024Q4I 20-F FY 2025 2026-03-03 0001840706-26-000006',
            '2025-03-31 85613000 CY2025Q1I 6-K - - 2025-08-05 0001840706-25-000026',
            '2025-06-30 76692000 CY2025Q2I 6-K - - 2025-08-05 0001840706-25-000026',
            '2025-12-31 47145000 CY2025Q4I 20-F FY 2025 2026-03-03 0001840706-26-000006',
          ]),
        ],
        [
          'dei',
          'EntityCommonStockSharesOutstanding',
          'shares',
          instants([
            '2023-12-31 65230559 CY2023Q4I 20-F FY 2023 2024-03-05 0001840706-24-000012',
            '2024-12-31 66687085 CY2024Q4I 20-F FY 2024 2025-03-04 0001840706-25-000009',
            '2025-12-31 68486338 CY2025Q4I 20-F FY 2025 2026-03-03 0001840706-26-000006',
          ]),
          'Entity Common Stock, Shares Outstanding',
        ],
        [
          'ifrs-full',
          'AccountingProfit',
          'USD',
          reportYears([
            '2023-01-01 2023-12-31 20-F 2024-03-05 0001840706-24-000012 -77893000',
            '2024-01-01 2024-12-31 20-F 2025-03-04 0001840706-25-000009 -61270000',
            '2025-01-01 2025-12-31 20-F 2026-03-03 0001840706-26-000006 -77487000',
          ]),
        ],
      ),
    },
  };
  const byCik = (cik: string) => Object.values(filers).find((filer) => filer.cik === cik);

  beforeEach(() => {
    vi.setSystemTime(new Date('2026-10-14T00:00:00.000Z'));
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    mockApi.resolveCik.mockImplementation(async (company: string) => {
      const filer = filers[company];
      return filer ? { cik: filer.cik, name: filer.name, ticker: company } : [];
    });
    // companyconcept answers exactly what the filer's companyfacts holds, as SEC does.
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (cik: string, taxonomy: string, tag: string) => {
        const concept = byCik(cik)?.facts.facts[taxonomy]?.[tag];
        return concept
          ? {
              cik: Number(cik),
              entityName: '',
              label: concept.label ?? '',
              tag,
              taxonomy,
              units: concept.units,
            }
          : null;
      },
    );
    mockApi.tryGetCompanyFacts.mockImplementation(async (cik: string) => byCik(cik)?.facts ?? null);
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
  });

  const annual = (company: string, concept: string, extra: Record<string, unknown> = {}) =>
    getFinancialsTool.input.parse({ company, concept, period_type: 'annual', ...extra });

  it.each([
    [
      'BSX',
      'equity',
      'us-gaap',
      [
        ['CY2025Q4I', 24_233_000_000],
        ['CY2024Q4I', 21_770_000_000],
        ['CY2023Q4I', 19_282_000_000],
      ],
    ],
    [
      'MSFT',
      'equity',
      'us-gaap',
      [
        ['CY2026Q2I', 442_387_000_000],
        ['CY2025Q2I', 343_479_000_000],
        ['CY2024Q2I', 268_477_000_000],
      ],
    ],
    [
      'AAPL',
      'assets',
      'us-gaap',
      [
        ['CY2025Q3I', 359_241_000_000],
        ['CY2024Q3I', 364_980_000_000],
        ['CY2023Q3I', 352_583_000_000],
      ],
    ],
    [
      'WMT',
      'equity',
      'us-gaap',
      [
        ['CY2025Q4I', 99_617_000_000],
        ['CY2024Q4I', 91_013_000_000],
        ['CY2023Q4I', 83_861_000_000],
      ],
    ],
    [
      'ORCL',
      'equity',
      'us-gaap',
      [
        ['CY2026Q2I', 42_508_000_000],
        ['CY2025Q2I', 20_451_000_000],
        ['CY2024Q2I', 8_704_000_000],
      ],
    ],
    [
      'SOPH',
      'equity',
      'ifrs-full',
      [
        ['CY2025Q4I', 47_145_000],
        ['CY2024Q4I', 96_490_000],
        ['CY2023Q4I', 151_442_000],
      ],
    ],
  ] as const)(
    '%s %s under %s returns its fiscal-year-end values, newest first, on both surfaces',
    async (company, concept, taxonomy, expected) => {
      const result = await runToolContract(getFinancialsTool, {
        company,
        concept,
        taxonomy,
        period_type: 'annual',
        limit: 3,
      });

      expect(result.isError).toBeFalsy();
      const output = getFinancialsTool.output.parse(result.structuredContent);
      expect(output.data.map((d) => [d.period, d.value])).toEqual(expected);
      const text = blockText(result.content);
      for (const [period] of expected) expect(text).toContain(`\n${period}: `);
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    },
  );

  it('selects every year end the filer reported, keeping the frame holder’s provenance', async () => {
    const result = await getFinancialsTool.handler(
      annual('BSX', 'equity'),
      createMockContext({ errors: getFinancialsTool.errors }),
    );

    // 2021 and 2022 are framed on later 10-Ks; 2025 on a 10-Q, beside the 10-K's unframed fact.
    expect(result.data.map((d) => [d.period, d.end])).toEqual([
      ['CY2025Q4I', '2025-12-31'],
      ['CY2024Q4I', '2024-12-31'],
      ['CY2023Q4I', '2023-12-31'],
      ['CY2022Q4I', '2022-12-31'],
      ['CY2021Q4I', '2021-12-31'],
    ]);
    expect(at(result.data)).toEqual({
      period: 'CY2025Q4I',
      value: 24_233_000_000,
      end: '2025-12-31',
      fiscal_year: 2026,
      fiscal_period: 'Q2',
      form: '10-Q',
      filed: '2026-08-03',
      accession_number: '0000885725-26-000053',
      tag: 'StockholdersEquity',
    });
    // An annual view: no missing-quarter caveat.
    expect(result.caveats).toBeUndefined();
  });

  it('keeps the first 10-K’s comparative year-end balances, on both surfaces', async () => {
    /**
     * Microsoft's first XBRL 10-K (fiscal 2010, filed 2010-07-30) restates
     * fiscal 2009 and 2008 beside its own year, as SEC served it on 2026-10-14.
     * The fiscal 2011 10-K adds a year-long figure ending 2009-09-30, off the
     * filer's calendar (Merck's and P&G's 09-30 shape), which closes no year.
     */
    const firstXbrl = companyFacts(
      [
        'us-gaap',
        'StockholdersEquity',
        'USD',
        instants([
          '2008-06-30 36286000000 CY2008Q2I 10-K FY 2010 2010-07-30 0001193125-10-171791',
          '2008-09-30 33594000000 CY2008Q3I 10-Q Q1 2010 2009-10-23 0001193125-09-212454',
          '2009-06-30 39558000000 CY2009Q2I 10-K FY 2011 2011-07-28 0001193125-11-200680',
          '2009-09-30 41212000000 CY2009Q3I 10-Q Q1 2011 2010-10-28 0001193125-10-239825',
          '2010-06-30 46175000000 CY2010Q2I 10-K FY 2012 2012-07-26 0001193125-12-316848',
        ]),
        EQUITY_LABEL,
      ],
      [
        'us-gaap',
        'Revenues',
        'USD',
        reportYears([
          '2007-07-01 2008-06-30 10-K 2010-07-30 0001193125-10-171791 60420000000',
          '2008-07-01 2009-06-30 10-K 2010-07-30 0001193125-10-171791 58437000000',
          '2009-07-01 2010-06-30 10-K 2010-07-30 0001193125-10-171791 62484000000',
          '2008-10-01 2009-09-30 10-K 2011-07-28 0001193125-11-200680 60000000000',
          '2010-07-01 2011-06-30 10-K 2011-07-28 0001193125-11-200680 69943000000',
        ]),
      ],
    );
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000789019',
      name: 'MICROSOFT CORPORATION',
      ticker: 'MSFT',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, taxonomy: string, tag: string) => {
        const concept = firstXbrl.facts[taxonomy]?.[tag];
        return concept ? conceptPayload(tag, concept.label ?? '', concept.units) : null;
      },
    );
    mockApi.tryGetCompanyFacts.mockResolvedValue(firstXbrl);

    const result = await runToolContract(getFinancialsTool, {
      company: 'MSFT',
      concept: 'equity',
      period_type: 'annual',
    });

    expect(result.isError).toBeFalsy();
    const output = getFinancialsTool.output.parse(result.structuredContent);
    expect(output.data.map((d) => [d.period, d.value, d.end])).toEqual([
      ['CY2010Q2I', 46_175_000_000, '2010-06-30'],
      ['CY2009Q2I', 39_558_000_000, '2009-06-30'],
      ['CY2008Q2I', 36_286_000_000, '2008-06-30'],
    ]);
    const text = blockText(result.content);
    expect(text).toContain('\nCY2009Q2I: ');
    expect(text).toContain('\nCY2008Q2I: ');
    expect(text).not.toContain('CY2009Q3I');
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  it('caps the inline year ends at limit, disclosing the full count', async () => {
    const ctx = createMockContext({ errors: getFinancialsTool.errors });
    const result = await getFinancialsTool.handler(annual('BSX', 'equity', { limit: 3 }), ctx);

    expect(result.data).toHaveLength(3);
    const enrichment = getEnrichment(ctx);
    expect(enrichment).toMatchObject({ truncated: true, shown: 3, cap: 3 });
    // limit tops out at 100, while omitting it inlines every period.
    expect(enrichment.notice).toBe(
      'Showing the 3 most-recent of 5 periods. Omit limit to return every period inline.',
    );
  });

  it('stages the year ends as an annual dataframe', async () => {
    const registerDataframe = vi.fn().mockResolvedValue({
      name: 'df_ABCDE_FGHIJ',
      rowCount: 5,
      expiresAt: '2026-10-15T00:00:00.000Z',
    });
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_ABCDE_FGHIJ',
      row_count: 5,
      expires_at: '2026-10-15T00:00:00.000Z',
    });

    await getFinancialsTool.handler(
      annual('BSX', 'equity'),
      createMockContext({ errors: getFinancialsTool.errors }),
    );

    const [, registration] = at(registerDataframe.mock.calls);
    expect(registration.queryParams).toMatchObject({
      period_type: 'annual',
      concept: 'StockholdersEquity',
    });
    expect(registration.rows.map((row: { period: string }) => row.period)).toEqual([
      'CY2025Q4I',
      'CY2024Q4I',
      'CY2023Q4I',
      'CY2022Q4I',
      'CY2021Q4I',
    ]);
  });

  it('reads a year-end cover-page count only where the filer dates it at the year end', async () => {
    const result = await getFinancialsTool.handler(
      annual('SOPH', 'shares_outstanding'),
      createMockContext({ errors: getFinancialsTool.errors }),
    );

    expect(result.data.map((d) => [d.period, d.value])).toEqual([
      ['CY2025Q4I', 68_486_338],
      ['CY2024Q4I', 66_687_085],
      ['CY2023Q4I', 65_230_559],
    ]);
  });

  it('fails a cover-page count dated after each year end as no_period_data, on both surfaces', async () => {
    const result = await runToolContract(getFinancialsTool, {
      company: 'BSX',
      concept: 'shares_outstanding',
      period_type: 'annual',
    });

    const error = wireError(result);
    expect(error.data).toMatchObject({
      reason: 'no_period_data',
      tag: 'EntityCommonStockSharesOutstanding',
      period_type: 'annual',
    });
    const hint = String(bag(error.data.recovery).hint);
    expect(hint).toContain('fiscal-year end');
    expect(hint).toContain('period_type: "quarterly" or "all"');
    expect(blockText(result.content)).toContain(hint);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  // Characterization: calls that succeed today return the same values and read no companyfacts.
  it.each([
    ['omitted', {}],
    ['quarterly', { period_type: 'quarterly' }],
    ['all', { period_type: 'all' }],
  ] as const)(
    'keeps the full instant series with period_type %s, with no companyfacts request',
    async (_label, periodType) => {
      const result = await getFinancialsTool.handler(
        getFinancialsTool.input.parse({ company: 'BSX', concept: 'equity', ...periodType }),
        createMockContext({ errors: getFinancialsTool.errors }),
      );

      expect(result.data).toHaveLength(19);
      expect(at(result.data)).toMatchObject({ period: 'CY2026Q2I', value: 24_930_000_000 });
      expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
    },
  );

  it('keeps an explicit annual duration series unchanged, with no companyfacts request', async () => {
    mockApi.tryGetCompanyConcept.mockResolvedValue(mockConceptResponse);
    const result = await getFinancialsTool.handler(
      annual('AAPL', 'revenue'),
      createMockContext({ errors: getFinancialsTool.errors }),
    );

    expect(result.data.map((d) => [d.period, d.value])).toEqual([
      ['CY2023', 383285000000],
      ['CY2022', 394328000000],
    ]);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });

  it('reuses the companyfacts payload a served-empty tag already read', async () => {
    // companyconcept names the tag with no values, so the series itself comes from companyfacts.
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _taxonomy: string, tag: string) =>
        tag === 'StockholdersEquity' ? conceptPayload(tag, EQUITY_LABEL, {}) : null,
    );
    const result = await getFinancialsTool.handler(
      annual('BSX', 'equity', { limit: 1 }),
      createMockContext({ errors: getFinancialsTool.errors }),
    );

    expect(result.data.map((d) => [d.period, d.value])).toEqual([['CY2025Q4I', 24_233_000_000]]);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  describe('when the fiscal-year ends cannot be read', () => {
    it('fails as no_period_data when companyfacts holds nothing for the filer', async () => {
      mockApi.tryGetCompanyFacts.mockResolvedValue(null);
      const err = await caught(
        getFinancialsTool.handler(
          annual('BSX', 'equity'),
          createMockContext({ errors: getFinancialsTool.errors }),
        ),
      );

      expect(err.message).toBe("No annual data for 'StockholdersEquity'.");
      expect(err.data).toMatchObject({ reason: 'no_period_data', period_type: 'annual' });
      expect(recoveryHint(err)).toContain('fiscal-year ends could not be read');
    });

    it('fails as no_period_data, logging the failed read, when companyfacts fails', async () => {
      mockApi.tryGetCompanyFacts.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'SEC EDGAR API request failed after retries',
        ),
      );
      const ctx = createMockContext({ errors: getFinancialsTool.errors });
      const err = await caught(getFinancialsTool.handler(annual('BSX', 'equity'), ctx));

      expect(err.data.reason).toBe('no_period_data');
      expect(recoveryHint(err)).toContain('fiscal-year ends could not be read');
      const log = ctx.log as MockContextLogger;
      expect(log.calls).toContainEqual(
        expect.objectContaining({
          level: 'warning',
          msg: expect.stringContaining('fiscal-year ends'),
        }),
      );
    });

    it('fails a cancelled call with its own error rather than no_period_data', async () => {
      const controller = new AbortController();
      mockApi.tryGetCompanyFacts.mockImplementation(async () => {
        controller.abort();
        throw new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'SEC EDGAR API request failed after retries',
        );
      });
      const err = await caught(
        getFinancialsTool.handler(
          annual('BSX', 'equity'),
          createMockContext({ errors: getFinancialsTool.errors, signal: controller.signal }),
        ),
      );

      expect(err.message).toBe('SEC EDGAR API request failed after retries');
      expect(err.data.reason).toBeUndefined();
    });
  });
});

/**
 * Under ifrs-full the filer's submissions feed is read beside the concept's own reads.
 * When the series ends before the newest XBRL annual report's period and none of its
 * values carries that report's accession, companyfacts is read — reusing a payload in
 * hand — to name a report SEC's XBRL data holds none of the statement facts of, and the
 * #102 staleness caveat then measures against that payload's newest reported period in
 * place of today (#269). The reads' deadline, cancel, and strict-mirror rules are tested
 * at their own seam (`annual-report-reads.test.ts`); this pins the wiring.
 */
describe('annual report missing from SEC’s XBRL data (#269)', () => {
  const TSM = {
    cik: '0001046179',
    name: 'TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD',
    ticker: 'TSM',
  };
  const TSM_2026 = '0001628280-26-025362';
  /** One annual fact from the 20-F filed the April after `year`. */
  const year20F = (year: number, val: number) => ({
    accn: `tsm-${year}`,
    start: `${year}-01-01`,
    end: `${year}-12-31`,
    filed: `${year + 1}-04-17`,
    form: '20-F',
    fp: 'FY',
    frame: `CY${year}`,
    fy: year,
    val,
  });
  /** TSMC's Revenue: TWD through CY2024, beside a USD convenience translation of CY2024. */
  const revenue = conceptPayload('Revenue', 'Revenue', {
    TWD: [year20F(2022, 2_264), year20F(2023, 2_161), year20F(2024, 2_894)],
    USD: [year20F(2024, 88)],
  });
  /** TSMC's companyfacts: ifrs-full statements through CY2024 and a cover fact from its 2026 20-F. */
  const tsmFacts: CompanyFactsResponse = {
    facts: {
      dei: {
        EntityCommonStockSharesOutstanding: {
          label: 'Shares Outstanding',
          units: {
            shares: [
              { ...year20F(2026, 25), accn: TSM_2026, frame: 'CY2026Q1I', end: '2026-03-31' },
            ],
          },
        },
      },
      'ifrs-full': { Revenue: { label: 'Revenue', units: revenue.units } },
    },
  };
  const TSM_FEED = feed([
    ['6-K', '2026-11-12', '2026-10-31', 'tsm-6k', 0],
    ['20-F', '2026-04-16', '2025-12-31', TSM_2026, 1],
    ['20-F', '2025-04-17', '2024-12-31', 'tsm-2024', 1],
  ]);
  const REPORT_CAVEAT = `SEC's XBRL data holds none of the statement facts of this filer's newest annual report, the 20-F for the period ending 2025-12-31, filed 2026-04-16 (accession ${TSM_2026}), so the newest values here come from earlier filings. Read that 20-F's statements with secedgar_get_filing.`;
  const UNIT_CAVEAT =
    'Also reported in USD (1 period, CY2024). This series holds TWD values only — values in different units never share a series; pass unit: "USD" to read another.';
  const caveatsOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { caveats?: string[] }).caveats;
  const callOrder = (fn: { mock: { invocationCallOrder: number[] } }) =>
    fn.mock.invocationCallOrder;

  beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-31T00:00:00.000Z'));
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    mockApi.resolveCik.mockResolvedValue(TSM);
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => (tag === 'Revenue' ? revenue : null),
    );
    mockApi.tryGetCompanyFacts.mockResolvedValue(tsmFacts);
    mockApi.getSubmissions.mockResolvedValue(TSM_FEED);
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
  });

  const run = (input: Record<string, unknown> = {}) =>
    runToolContract(getFinancialsTool, {
      company: 'TSM',
      concept: 'revenue',
      taxonomy: 'ifrs-full',
      ...input,
    });

  /** The answer before #269: the same call with a feed naming no annual report. */
  async function baseline(input: Record<string, unknown> = {}) {
    const feedAnswer = mockApi.getSubmissions.getMockImplementation();
    mockApi.getSubmissions.mockResolvedValue(feed([]));
    const result = await run(input);
    for (const fn of Object.values(mockApi)) fn.mockClear();
    mockApi.getSubmissions.mockImplementation(feedAnswer ?? (async () => TSM_FEED));
    return result;
  }

  it('names TSMC’s 20-F in place of the staleness caveat, leaving the rows as before, on both surfaces', async () => {
    const before = await baseline();
    const staleness = caveatsOf(before)?.[0] ?? '';
    expect(caveatsOf(before)).toEqual([expect.stringContaining('today (2026-12-31)'), UNIT_CAVEAT]);

    const result = await run();

    expect(result.structuredContent).toEqual({
      ...(before.structuredContent as object),
      caveats: [REPORT_CAVEAT, UNIT_CAVEAT],
    });
    const text = blockText(result.content);
    expect(text).toBe(
      blockText(before.content).replace(
        `Caveat: ${escapeMarkdownInline(staleness)}`,
        `Caveat: ${escapeMarkdownInline(REPORT_CAVEAT)}`,
      ),
    );
    expect(readCommonMark(text)).toContain(REPORT_CAVEAT);
  });

  it('starts the feed read beside the concept reads, and reads companyfacts after it', async () => {
    const answers: Array<() => void> = [];
    mockApi.tryGetCompanyConcept.mockImplementation(
      (_cik: string, _tax: string, tag: string) =>
        new Promise((resolve) => {
          answers.push(() => resolve(tag === 'Revenue' ? revenue : null));
        }),
    );

    const call = run();
    await vi.waitFor(() => expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1));
    expect(answers).toHaveLength(2);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
    for (const answer of answers) answer();
    const result = await call;

    expect(mockApi.getSubmissions).toHaveBeenCalledWith(TSM.cik, expect.any(CallScope));
    expect(Math.max(...callOrder(mockApi.tryGetCompanyConcept))).toBeLessThan(
      Math.min(...callOrder(mockApi.getSubmissions)),
    );
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledWith(TSM.cik, expect.any(CallScope));
    expect(Math.max(...callOrder(mockApi.getSubmissions))).toBeLessThan(
      Math.min(...callOrder(mockApi.tryGetCompanyFacts)),
    );
    expect(caveatsOf(result)?.[0]).toBe(REPORT_CAVEAT);
  });

  it('measures a line lagging the filer’s other statements against that payload’s newest period', async () => {
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === 'Revenue'
          ? conceptPayload('Revenue', 'Revenue', {
              TWD: [year20F(2021, 1_587), year20F(2022, 2_264)],
            })
          : null,
    );
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'ifrs-full': {
          ProfitLoss: {
            label: 'Profit',
            units: { TWD: [year20F(2023, 838), year20F(2024, 1_173)] },
          },
        },
      },
    } satisfies CompanyFactsResponse);
    const before = await baseline();
    expect(caveatsOf(before)).toEqual([
      expect.stringContaining('4.0 years before today (2026-12-31)'),
    ]);

    const result = await run();

    expect(caveatsOf(result)).toEqual([
      REPORT_CAVEAT,
      'This series ends at CY2022, period ending 2022-12-31 — 2.0 years before the newest period this filer reports (ending 2024-12-31). Revenue is a current tag, so nothing in the payload marks the gap: a filer that migrates to a different XBRL element, or stops disclosing the line, leaves a series that looks complete and simply stops. Check secedgar_search_concepts for this concept’s other tags and pass the one this filer reports today.',
    ]);
  });

  it('keeps measuring against today when the payload holds the report’s statements', async () => {
    // Revenue stopped at CY2024 while the 2026 20-F's other statements reached SEC's data.
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'ifrs-full': {
          ProfitLoss: {
            label: 'Profit',
            units: {
              TWD: [{ ...year20F(2025, 1_717), accn: TSM_2026, filed: '2026-04-16' }],
            },
          },
        },
      },
    } satisfies CompanyFactsResponse);
    const before = await baseline();

    const result = await run();

    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(result.content).toEqual(before.content);
  });

  it.each([
    [
      'the series reaches the report’s period',
      feed([['20-F', '2025-04-17', '2024-12-31', 'tsm-2024', 1]]),
      revenue,
    ],
    [
      'a value carries the report’s accession',
      TSM_FEED,
      conceptPayload('Revenue', 'Revenue', {
        ...revenue.units,
        // A comparative the 2026 20-F restated, unframed: the report's facts reached SEC.
        TWD: [
          ...(revenue.units.TWD ?? []),
          {
            accn: TSM_2026,
            start: '2024-01-01',
            end: '2024-12-31',
            filed: '2026-04-16',
            form: '20-F',
            fp: 'FY',
            fy: 2025,
            val: 2_894,
          },
        ],
      }),
    ],
  ] as const)('reads no companyfacts when %s', async (_, feedAnswer, payload) => {
    mockApi.getSubmissions.mockResolvedValue(feedAnswer);
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => (tag === 'Revenue' ? payload : null),
    );
    const before = await baseline();

    const result = await run();

    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(result.content).toEqual(before.content);
  });

  describe('when a tag served without values left a companyfacts payload in hand (#141)', () => {
    beforeEach(() => {
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) =>
          tag === 'Revenue' ? revenue : conceptPayload(tag, tag, {}),
      );
    });

    it('reuses it, reading companyfacts once', async () => {
      const result = await run();

      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
      expect(caveatsOf(result)).toEqual([REPORT_CAVEAT, UNIT_CAVEAT]);
    });

    it('reads nothing more when that read found no companyfacts', async () => {
      mockApi.tryGetCompanyFacts.mockResolvedValue(null);
      const before = await baseline();

      const result = await run();

      expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toEqual(before.structuredContent);
    });
  });

  it('leaves the answer as before when the companyfacts read fails', async () => {
    mockApi.tryGetCompanyFacts.mockRejectedValue(new Error('SEC EDGAR answered HTTP 503'));
    const before = await baseline();

    const result = await run();

    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(result.content).toEqual(before.content);
  });

  it('reads neither the feed nor companyfacts under us-gaap', async () => {
    mockApi.tryGetCompanyConcept.mockResolvedValue(revenue);

    const result = await run({ taxonomy: 'us-gaap' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });

  it('fails with a concept read’s failure once the feed read has settled', async () => {
    mockApi.tryGetCompanyConcept.mockRejectedValue(new Error('SEC EDGAR answered HTTP 403'));

    const result = await run();

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('SEC EDGAR answered HTTP 403');
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });
});

/** One companyfacts fact from a row of `[start, end, val, fy, fp, form, filed, accn, frame?]`. */
function ocfFact([start, end, val, fy, fp, form, filed, accn, frame]: readonly [
  string,
  string,
  number,
  number | null,
  string | null,
  string,
  string,
  string,
  string?,
]): CompanyConceptUnit {
  return { start, end, val, fy, fp, form, filed, accn, ...(frame ? { frame } : {}) };
}

const OCF_TAG = 'NetCashProvidedByUsedInOperatingActivities';

describe('year-to-date facts (#284)', () => {
  /**
   * Tesla's payload plus three facts the year-to-date selection must leave out: a
   * 10-Q's unframed trailing twelve months (year-long), a 10-K's unframed second half
   * (half-year, but not from an interim report), and a 10-Q's 61-day stub.
   */
  const tesla = conceptPayload(OCF_TAG, 'Net Cash Provided by (Used in) Operating Activities', {
    USD: [
      ...TSLA_OCF_FACTS,
      ocfFact(['2025-04-01', '2026-03-31', 16_478e6, 2026, 'Q1', '10-Q', '2026-04-23', 'ttm']),
      ocfFact(['2025-07-01', '2025-12-31', 10_051e6, 2025, 'FY', '10-K', '2026-01-29', 'h2']),
      ocfFact(['2026-01-01', '2026-03-03', 1e6, 2026, 'Q1', '10-Q', '2026-04-23', 'stub']),
    ],
  });
  const ROW_KEYS = [
    'accession_number',
    'end',
    'filed',
    'fiscal_period',
    'fiscal_year',
    'form',
    'period',
    'start',
    'tag',
    'value',
  ];
  /** Newest first; only each first quarter carries a frame. */
  const QUARTERS = [
    'CY2026Q3',
    'CY2026Q2',
    'CY2026Q1',
    'CY2025Q4',
    'CY2025Q3',
    'CY2025Q2',
    'CY2025Q1',
    'CY2024Q4',
    'CY2024Q3',
    'CY2024Q2',
    'CY2024Q1',
  ];
  const run = (input: Record<string, unknown>) =>
    runToolContract(getFinancialsTool, {
      company: 'TSLA',
      concept: 'operating_cash_flow',
      ...input,
    });

  beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'));
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001318605',
      name: 'Tesla, Inc.',
      ticker: 'TSLA',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => (tag === OCF_TAG ? tesla : null),
    );
  });
  afterAll(() => {
    vi.setSystemTime(new Date(NOW));
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  });

  describe('annual, quarterly, and all', () => {
    it('annual returns framed rows only', async () => {
      const output = getFinancialsTool.output.parse(
        (await run({ period_type: 'annual' })).structuredContent,
      );
      expect(output.data.map((d) => d.period)).toEqual(['CY2025', 'CY2024']);
      for (const row of output.data) expect(Object.keys(row).sort()).toEqual(ROW_KEYS);
    });

    it('quarterly derives each quarter the year-to-date values bound', async () => {
      const output = getFinancialsTool.output.parse(
        (await run({ period_type: 'quarterly' })).structuredContent,
      );
      expect(output.data.map((d) => d.period)).toEqual(QUARTERS);
      for (const row of output.data) {
        const keys = row.derived_from ? [...ROW_KEYS, 'derived_from'].sort() : ROW_KEYS;
        expect(Object.keys(row).sort()).toEqual(keys);
      }
      expect(output.data.filter((d) => !d.derived_from).map((d) => d.period)).toEqual([
        'CY2026Q1',
        'CY2025Q1',
        'CY2024Q1',
      ]);
      expect(output.caveats).toBeUndefined();
    });

    it('stages every row with its derivation in columns of its own', async () => {
      const registerDataframe = vi.fn().mockResolvedValue({
        name: 'df_ABCDE_FGHIJ',
        rowCount: 5,
        expiresAt: '2027-01-01T00:00:00.000Z',
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
      vi.mocked(toDatasetField).mockReturnValue({
        name: 'df_ABCDE_FGHIJ',
        row_count: 5,
        expires_at: '2027-01-01T00:00:00.000Z',
      });

      await run({ period_type: 'all' });

      const [, { rows, queryParams }] = at(registerDataframe.mock.calls, 0);
      expect(rows.filter((r: { derived: boolean }) => !r.derived)).toHaveLength(5);
      expect(rows.find((r: { period: string }) => r.period === 'CY2025Q4')).toMatchObject({
        value: 3_813e6,
        derived: true,
        derived_from_value: 14_747e6,
        derived_from_start: '2025-01-01',
        derived_from_end: '2025-12-31',
        derived_less_value: 10_934e6,
        derived_less_start: '2025-01-01',
        derived_less_end: '2025-09-30',
      });
      expect(Object.keys(at(rows)).sort()).toEqual([
        'accession_number',
        'cik',
        'concept',
        'derived',
        'derived_from_accession',
        'derived_from_end',
        'derived_from_start',
        'derived_from_value',
        'derived_less_accession',
        'derived_less_end',
        'derived_less_start',
        'derived_less_value',
        'entity_name',
        'filed',
        'first_reported_accession',
        'first_reported_filed',
        'first_reported_value',
        'form',
        'period',
        'period_end',
        'period_start',
        'source_filing_fp',
        'source_filing_fy',
        'tag',
        'taxonomy',
        'unit',
        'value',
      ]);
      expect(queryParams).toMatchObject({ period_type: 'all', unit: 'USD' });
    });
  });

  /** A Tesla row, inline as `data[]` carries it, for an interval's latest-filed fact. */
  const ytdRow = (
    start: string,
    end: string,
    value: number,
    fiscal_year: number,
    fiscal_period: string,
    filed: string,
    accession_number: string,
  ) => ({
    period: `${start}/${end}`,
    value,
    start,
    end,
    fiscal_year,
    fiscal_period,
    form: '10-Q',
    filed,
    accession_number,
    tag: OCF_TAG,
  });
  const TSLA_YTD = [
    ytdRow('2026-01-01', '2026-09-30', 14_897e6, 2026, 'Q3', '2026-10-22', '0001628280-26-066775'),
    ytdRow('2026-01-01', '2026-06-30', 8_634e6, 2026, 'Q2', '2026-07-23', '0001628280-26-049270'),
    ytdRow('2025-01-01', '2025-09-30', 10_934e6, 2026, 'Q3', '2026-10-22', '0001628280-26-066775'),
    ytdRow('2025-01-01', '2025-06-30', 4_696e6, 2026, 'Q2', '2026-07-23', '0001628280-26-049270'),
    ytdRow('2024-01-01', '2024-09-30', 10_109e6, 2025, 'Q3', '2025-10-23', '0001628280-25-045968'),
    ytdRow('2024-01-01', '2024-06-30', 3_854e6, 2025, 'Q2', '2025-07-24', '0001628280-25-035806'),
  ];

  describe('period_type "ytd"', () => {
    it('returns each year-to-date interval once, from its latest filing, on both surfaces', async () => {
      const result = await run({ period_type: 'ytd' });
      const output = getFinancialsTool.output.parse(result.structuredContent);

      // No Q1 or annual row, no unframed quarter- or year-long copy, no 10-K half-year.
      expect(output.data).toEqual(TSLA_YTD);
      expect(output).toMatchObject({ concept: OCF_TAG, unit: 'USD' });
      expect(output.caveats).toBeUndefined();
      const text = blockText(result.content);
      expect(text).toContain(
        '2025-01-01/2025-06-30: $4.70B (raw 4696000000) | 10-Q (FY2026 Q2) filed 2026-07-23 [0001628280-26-049270]',
      );
      expect(text).toContain(
        '2025-01-01/2025-09-30: $10.93B (raw 10934000000) | 10-Q (FY2026 Q3) filed 2026-10-22 [0001628280-26-066775]',
      );
      expect(text).not.toContain('CY2025');
    });

    it('stages the same rows with the interval as period, capping only the inline list', async () => {
      const registerDataframe = vi.fn().mockResolvedValue({
        name: 'df_ABCDE_FGHIJ',
        rowCount: 6,
        expiresAt: '2027-01-01T00:00:00.000Z',
      });
      vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as any);
      vi.mocked(toDatasetField).mockReturnValue({
        name: 'df_ABCDE_FGHIJ',
        row_count: 6,
        expires_at: '2027-01-01T00:00:00.000Z',
      });

      const result = await run({ period_type: 'ytd', limit: 2 });
      const output = getFinancialsTool.output.parse(result.structuredContent);

      expect(output.data).toEqual(TSLA_YTD.slice(0, 2));
      expect(bag(result.structuredContent).truncated).toBe(true);
      const [, { rows, queryParams }] = at(registerDataframe.mock.calls, 0);
      expect(
        rows.map((r: Record<string, unknown>) => [r.period, r.period_start, r.period_end, r.value]),
      ).toEqual(TSLA_YTD.map((r) => [r.period, r.start, r.end, r.value]));
      expect(at(rows, 3)).toMatchObject({
        cik: '0001318605',
        concept: OCF_TAG,
        tag: OCF_TAG,
        unit: 'USD',
        source_filing_fy: 2026,
        source_filing_fp: 'Q2',
        form: '10-Q',
        filed: '2026-07-23',
        accession_number: '0001628280-26-049270',
      });
      expect(queryParams).toMatchObject({ period_type: 'ytd', unit: 'USD' });
      expect(blockText(result.content)).toContain('showing the 2 most-recent of 6 periods inline');
    });

    it('reads a ladder concept once per interval, the leader winning a shared one', async () => {
      const ppe = conceptPayload('PaymentsToAcquirePropertyPlantAndEquipment', 'PP&E', {
        USD: [
          ocfFact(['2013-09-29', '2014-03-29', 3_367e6, 2014, 'Q2', '10-Q', '2014-04-24', 'a']),
          ocfFact(['2013-09-29', '2014-06-28', 5_745e6, 2014, 'Q3', '10-Q', '2014-07-23', 'b']),
        ],
      });
      const productive = conceptPayload('PaymentsToAcquireProductiveAssets', 'Productive', {
        USD: [
          ocfFact(['2013-09-29', '2014-03-29', 3_367e6, 2015, 'Q2', '10-Q', '2015-04-22', 'c']),
          ocfFact(['2013-09-29', '2014-06-28', 5_745e6, 2014, 'Q3', '10-Q', '2014-07-23', 'b']),
          ocfFact(['2016-09-25', '2017-04-01', 6_300e6, 2017, 'Q2', '10-Q', '2017-05-03', 'd']),
        ],
      });
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) =>
          ({ [ppe.tag]: ppe, [productive.tag]: productive })[tag] ?? null,
      );

      const output = getFinancialsTool.output.parse(
        (await run({ concept: 'capex', period_type: 'ytd' })).structuredContent,
      );

      expect(output.data.map((d) => [d.period, d.tag])).toEqual([
        ['2016-09-25/2017-04-01', 'PaymentsToAcquireProductiveAssets'],
        ['2013-09-29/2014-06-28', 'PaymentsToAcquirePropertyPlantAndEquipment'],
        ['2013-09-29/2014-03-29', 'PaymentsToAcquirePropertyPlantAndEquipment'],
      ]);
      expect(output.concept).toBe('PaymentsToAcquireProductiveAssets');
    });

    it('reads only the alternate that wins a coverage concept’s frames', async () => {
      const halfYear = (start: string, end: string, val: number, accn: string) =>
        ocfFact([start, end, val, null, null, '6-K', `${end.slice(0, 4)}-07-28`, accn]);
      const byTag: Record<string, CompanyConceptResponse> = {
        // Index 0, one framed year: under the ladder it would win the shared half-year.
        [EMPLOYEE_TAG]: conceptPayload(EMPLOYEE_TAG, 'Employee scheme expense', {
          EUR: [
            ocfFact([
              '2019-01-01',
              '2019-12-31',
              79e6,
              2019,
              'FY',
              '20-F',
              '2020-02-26',
              'e',
              'CY2019',
            ]),
            halfYear('2025-01-01', '2025-06-30', 40e6, 'e-2025'),
            halfYear('2024-01-01', '2024-06-30', 30e6, 'e-2024'),
          ],
        }),
        [BROAD_TAG]: conceptPayload(BROAD_TAG, 'Share-based payment expense', {
          EUR: [
            ocfFact([
              '2023-01-01',
              '2023-12-31',
              2_220e6,
              2023,
              'FY',
              '20-F',
              '2024-02-22',
              'b',
              'CY2023',
            ]),
            ocfFact([
              '2024-01-01',
              '2024-12-31',
              2_385e6,
              2024,
              'FY',
              '20-F',
              '2025-02-27',
              'c',
              'CY2024',
            ]),
            halfYear('2025-01-01', '2025-06-30', 900e6, 'b-2025'),
          ],
        }),
      };
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) => byTag[tag] ?? null,
      );

      const output = getFinancialsTool.output.parse(
        (
          await run({
            concept: 'stock_based_compensation',
            taxonomy: 'ifrs-full',
            period_type: 'ytd',
          })
        ).structuredContent,
      );

      expect(output.data.map((d) => [d.period, d.value, d.tag])).toEqual([
        ['2025-01-01/2025-06-30', 900e6, BROAD_TAG],
      ]);
    });

    it('reads a 52/53-week filer’s 24- and 36-week durations', async () => {
      // Costco: 12-week fiscal quarters, so year to date runs 167 and 251 days.
      mockApi.tryGetCompanyConcept.mockResolvedValue(
        conceptPayload(OCF_TAG, 'OCF', {
          USD: [
            ocfFact([
              '2024-09-02',
              '2024-11-24',
              3_260e6,
              2025,
              'Q1',
              '10-Q',
              '2024-12-19',
              'q1',
              'CY2024Q4',
            ]),
            ocfFact(['2024-09-02', '2025-02-16', 6_301e6, 2025, 'Q2', '10-Q', '2025-03-13', 'q2']),
            ocfFact(['2024-09-02', '2025-05-11', 9_496e6, 2025, 'Q3', '10-Q', '2025-06-05', 'q3']),
          ],
        }),
      );

      const output = getFinancialsTool.output.parse(
        (await run({ period_type: 'ytd' })).structuredContent,
      );

      expect(output.data.map((d) => d.period)).toEqual([
        '2024-09-02/2025-05-11',
        '2024-09-02/2025-02-16',
      ]);
    });

    it('reads a 6-K half-year under ifrs-full, its fiscal keys null as filed', async () => {
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, tax: string, tag: string) =>
          tax === 'ifrs-full' && tag === 'CashFlowsFromUsedInOperatingActivities'
            ? conceptPayload(tag, 'Cash flows from (used in) operating activities', {
                USD: [
                  ocfFact([
                    '2025-01-01',
                    '2025-06-30',
                    7_421e6,
                    null,
                    null,
                    '6-K',
                    '2025-07-17',
                    'h1',
                  ]),
                  ocfFact([
                    '2024-01-01',
                    '2024-12-31',
                    17_619e6,
                    2024,
                    'FY',
                    '20-F',
                    '2025-01-30',
                    'fy',
                    'CY2024',
                  ]),
                ],
              })
            : null,
      );

      const output = getFinancialsTool.output.parse(
        (await run({ company: 'NVS', taxonomy: 'ifrs-full', period_type: 'ytd' }))
          .structuredContent,
      );

      expect(output.data).toEqual([
        {
          period: '2025-01-01/2025-06-30',
          value: 7_421e6,
          start: '2025-01-01',
          end: '2025-06-30',
          fiscal_year: null,
          fiscal_period: null,
          form: '6-K',
          filed: '2025-07-17',
          accession_number: 'h1',
          tag: 'CashFlowsFromUsedInOperatingActivities',
        },
      ]);
    });

    it('reads the unit asked for, naming the other unit with year-to-date values', async () => {
      const eur = (val: number, filed: string) =>
        ocfFact(['2025-01-01', '2025-06-30', val, 2025, 'Q2', '10-Q', filed, `eur-${val}`]);
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) =>
          tag === OCF_TAG
            ? conceptPayload(OCF_TAG, 'OCF', { ...tesla.units, EUR: [eur(4_000e6, '2025-07-24')] })
            : null,
      );

      const byDefault = getFinancialsTool.output.parse(
        (await run({ period_type: 'ytd' })).structuredContent,
      );
      expect(byDefault.unit).toBe('USD');
      expect(byDefault.caveats).toEqual([
        'Also reported in EUR (1 period, 2025-01-01/2025-06-30). This series holds USD values only — values in different units never share a series; pass unit: "EUR" to read another.',
      ]);

      const inEuros = getFinancialsTool.output.parse(
        (await run({ period_type: 'ytd', unit: 'eur' })).structuredContent,
      );
      expect(inEuros.unit).toBe('EUR');
      expect(inEuros.data.map((d) => [d.period, d.value])).toEqual([
        ['2025-01-01/2025-06-30', 4_000e6],
      ]);
      expect(at(inEuros.caveats)).toContain(
        'Also reported in USD (6 periods, 2024-01-01/2024-06-30 to 2026-01-01/2026-09-30).',
      );
    });

    it('fails as no_unit_data for a unit the concept is not reported in', async () => {
      const error = wireError(await run({ period_type: 'ytd', unit: 'GBP' }));
      expect(error.data).toMatchObject({ reason: 'no_unit_data', units: ['USD'] });
    });

    it('fails an instant concept as no_period_data, saying why, on both surfaces', async () => {
      mockApi.tryGetCompanyConcept.mockResolvedValue(
        conceptPayload('AssetsCurrent', 'Assets, Current', {
          USD: [
            {
              end: '2025-06-30',
              val: 1,
              accn: 'q2',
              fy: 2025,
              fp: 'Q2',
              form: '10-Q',
              filed: '2025-07-24',
              frame: 'CY2025Q2I',
            },
            {
              end: '2025-12-31',
              val: 2,
              accn: 'fy',
              fy: 2025,
              fp: 'FY',
              form: '10-K',
              filed: '2026-01-29',
              frame: 'CY2025Q4I',
            },
          ],
        }),
      );

      const result = await run({ concept: 'AssetsCurrent', period_type: 'ytd' });
      const error = wireError(result);

      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data).toMatchObject({
        reason: 'no_period_data',
        tag: 'AssetsCurrent',
        period_type: 'ytd',
      });
      const hint =
        'AssetsCurrent is an instant (balance-sheet) concept: its values are dated, not accumulated over a period, so it has no year-to-date values. Try period_type: "quarterly" or "all" for every reported date.';
      expect(bag(error.data.recovery).hint).toBe(hint);
      expect(blockText(result.content)).toContain(hint);
    });

    it('fails a duration concept with no interim year-to-date value as no_period_data', async () => {
      mockApi.tryGetCompanyConcept.mockResolvedValue(mockConceptResponse);

      const result = await run({ concept: 'revenue', period_type: 'ytd' });
      const error = wireError(result);

      expect(error.data).toMatchObject({ reason: 'no_period_data', period_type: 'ytd' });
      expect(bag(error.data.recovery).hint).toBe(
        'No 10-Q, 10-QT, or 6-K value of this concept spans more than a quarter and less than a year. Try period_type: "quarterly" or "annual".',
      );
    });

    it('reads no companyfacts for a 10-Q-held annual frame, which no ytd row shows', async () => {
      // An April–March trailing year a 10-Q holds as CY2025, with nothing in its own series to test it (#148).
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) =>
          tag === OCF_TAG
            ? conceptPayload(OCF_TAG, 'OCF', {
                USD: [
                  ...TSLA_OCF_FACTS.filter((f) => f.form === '10-Q'),
                  ocfFact([
                    '2025-04-01',
                    '2026-03-31',
                    16_478e6,
                    2026,
                    'Q1',
                    '10-Q',
                    '2026-04-23',
                    'ttm',
                    'CY2025',
                  ]),
                ],
              })
            : null,
      );

      const ytd = await run({ period_type: 'ytd' });
      expect(getFinancialsTool.output.parse(ytd.structuredContent).data).toEqual(TSLA_YTD);
      expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();

      await run({ period_type: 'annual' });
      expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
    });

    it('measures the staleness caveat from the newest row shown, naming its interval when no frame reaches it', async () => {
      // The nine months to 2026-09-30 end after the newest frame, CY2026Q1.
      vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));

      const output = getFinancialsTool.output.parse(
        (await run({ period_type: 'ytd' })).structuredContent,
      );

      expect(output.data).toEqual(TSLA_YTD);
      expect(output.caveats).toEqual([
        expect.stringContaining(
          'This series ends at 2026-01-01/2026-09-30, period ending 2026-09-30 — 3.3 years before today (2030-01-01).',
        ),
      ]);
    });

    it('stays silent while the newest row shown is inside the two-year floor, though every frame is past it', async () => {
      // CY2026Q1 ends 793 days before 2028-06-01; the nine months to 2026-09-30 end 610 days before.
      vi.setSystemTime(new Date('2028-06-01T00:00:00.000Z'));

      const ytd = getFinancialsTool.output.parse(
        (await run({ period_type: 'ytd' })).structuredContent,
      );
      expect(ytd.caveats).toBeUndefined();

      // The framed series is measured by its own newest frame.
      const annual = getFinancialsTool.output.parse(
        (await run({ period_type: 'annual' })).structuredContent,
      );
      expect(annual.caveats).toEqual([
        expect.stringContaining(
          'This series ends at CY2026Q1, period ending 2026-03-31 — 2.2 years before today (2028-06-01).',
        ),
      ]);
    });

    it('measures the related-tag pointer from the newest row shown, naming its interval', async () => {
      const income = conceptPayload('NetIncomeLoss', 'Net Income (Loss) Attributable to Parent', {
        USD: [
          ocfFact([
            '2025-01-01',
            '2025-12-31',
            7_091e6,
            2025,
            'FY',
            '10-K',
            '2026-01-29',
            'fy25',
            'CY2025',
          ]),
          ocfFact([
            '2026-01-01',
            '2026-03-31',
            409e6,
            2026,
            'Q1',
            '10-Q',
            '2026-04-23',
            'q1',
            'CY2026Q1',
          ]),
          ocfFact(['2026-01-01', '2026-06-30', 1_576e6, 2026, 'Q2', '10-Q', '2026-07-23', 'q2']),
        ],
      });
      const profitLossThrough = (frame: string, start: string, end: string) =>
        conceptPayload('ProfitLoss', 'Profit Loss', {
          USD: [ocfFact([start, end, 900e6, 2026, 'Q3', '10-Q', '2026-10-22', 'pl', frame])],
        });
      let profitLoss = profitLossThrough('CY2026Q2', '2026-04-01', '2026-06-30');
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) =>
          ({ NetIncomeLoss: income, ProfitLoss: profitLoss })[tag] ?? null,
      );
      const caveats = async () =>
        getFinancialsTool.output.parse(
          (await run({ concept: 'net_income', period_type: 'ytd' })).structuredContent,
        ).caveats;

      // The six months reach ProfitLoss's newest quarter, so the concept's own tags cover it.
      expect(await caveats()).toBeUndefined();

      profitLoss = profitLossThrough('CY2026Q3', '2026-07-01', '2026-09-30');
      expect(await caveats()).toEqual([
        expect.stringContaining(
          'This series ends at 2026-01-01/2026-06-30 (period ending 2026-06-30), but this filer reports ProfitLoss through CY2026Q3 (period ending 2026-09-30).',
        ),
      ]);
    });
  });

  it('names the quarters no year-to-date value bounds', async () => {
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === OCF_TAG
          ? conceptPayload(OCF_TAG, 'OCF', {
              USD: TSLA_OCF_FACTS.filter((f) => f.frame !== undefined),
            })
          : null,
    );

    const output = getFinancialsTool.output.parse(
      (await run({ period_type: 'quarterly' })).structuredContent,
    );

    expect(output.data.map((d) => d.period)).toEqual(['CY2026Q1', 'CY2025Q1', 'CY2024Q1']);
    expect(output.caveats).toEqual([
      expect.stringContaining(
        'no quarterly value for 2024-04-01 to 2024-12-31 and 2025-04-01 to 2025-12-31. No two reported periods bound any of them',
      ),
    ]);
  });
});

describe('getFinancialsTool — #290, #291, #292, #301', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    mockApi.getSubmissions.mockResolvedValue(feed([]));
    mockApi.tryGetCompanyFacts.mockResolvedValue(null);
  });

  it('emits revenue subset caveat when Revenues > ASC 606 on newest shown period, keeping values unchanged (#290)', async () => {
    const asc606 = conceptPayload(
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'Revenue from Contract with Customer, Excluding Assessed Tax',
      {
        USD: [
          {
            accn: '0001099219-26-000013',
            start: '2025-01-01',
            end: '2025-12-31',
            filed: '2026-02-19',
            form: '10-K',
            fp: 'FY',
            fy: 2025,
            frame: 'CY2025',
            val: 2_436_000_000,
          },
        ],
      },
    );
    const revenues = conceptPayload('Revenues', 'Revenues', {
      USD: [
        {
          accn: '0001099219-26-000013',
          start: '2025-01-01',
          end: '2025-12-31',
          filed: '2026-02-19',
          form: '10-K',
          fp: 'FY',
          fy: 2025,
          frame: 'CY2025',
          val: 77_084_000_000,
        },
      ],
    });
    mockApi.resolveCik.mockResolvedValue({ cik: '0001099219', name: 'METLIFE INC', ticker: 'MET' });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        ({
          RevenueFromContractWithCustomerExcludingAssessedTax: asc606,
          Revenues: revenues,
        })[tag] ?? null,
    );

    const result = await runToolContract(getFinancialsTool, {
      company: 'MET',
      concept: 'revenue',
      period_type: 'annual',
    });
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(output.concept).toBe('RevenueFromContractWithCustomerExcludingAssessedTax');
    expect(output.data[0]?.value).toBe(2_436_000_000);
    expect(output.caveats).toHaveLength(1);
    expect(output.caveats?.[0]).toContain('CY2025');
    expect(output.caveats?.[0]).toContain('77,084,000,000 USD');
    expect(output.caveats?.[0]).toContain('2,436,000,000 USD');
    expect(output.caveats?.[0]).toContain('"Revenues"');
    expect(blockText(result.content)).toContain(
      `Caveat: ${escapeMarkdownInline(output.caveats![0]!)}`,
    );
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(6);

    // Silent when Revenues is smaller (BNSF), equal, absent, or queried as a raw tag
    for (const [concept, revVal] of [
      ['revenue', 91_000_000],
      ['revenue', 2_436_000_000],
      ['revenue', undefined],
      ['RevenueFromContractWithCustomerExcludingAssessedTax', 77_084_000_000],
    ] as const) {
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) => {
          if (tag === 'RevenueFromContractWithCustomerExcludingAssessedTax') return asc606;
          if (tag === 'Revenues' && revVal !== undefined) {
            return conceptPayload('Revenues', 'Revenues', {
              USD: [{ ...revenues.units.USD![0]!, val: revVal }],
            });
          }
          return null;
        },
      );
      const res = getFinancialsTool.output.parse(
        (
          await runToolContract(getFinancialsTool, {
            company: 'MET',
            concept,
            period_type: 'annual',
          })
        ).structuredContent,
      );
      expect(res.caveats).toBeUndefined();
    }
  });

  it('resolves KHC intangible_assets to total excl. goodwill and points finite/indefinite-only filers to related tags (#291)', async () => {
    const khcTotal = conceptPayload(
      'IntangibleAssetsNetExcludingGoodwill',
      'Intangible Assets, Net (Excluding Goodwill)',
      {
        USD: [
          {
            accn: '0001637459-26-000009',
            end: '2025-12-27',
            filed: '2026-02-11',
            form: '10-K',
            fp: 'FY',
            fy: 2025,
            frame: 'CY2025Q4I',
            val: 37_529_000_000,
          },
        ],
      },
    );
    const khcFinite = conceptPayload('FiniteLivedIntangibleAssetsNet', 'Finite', {
      USD: [
        {
          accn: '0001637459-26-000009',
          end: '2025-12-27',
          filed: '2026-02-11',
          form: '10-K',
          fp: 'FY',
          fy: 2025,
          frame: 'CY2025Q4I',
          val: 3_364_000_000,
        },
      ],
    });
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001637459',
      name: 'KRAFT HEINZ CO',
      ticker: 'KHC',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        ({
          IntangibleAssetsNetExcludingGoodwill: khcTotal,
          FiniteLivedIntangibleAssetsNet: khcFinite,
        })[tag] ?? null,
    );

    const khc = getFinancialsTool.output.parse(
      (await runToolContract(getFinancialsTool, { company: 'KHC', concept: 'intangible_assets' }))
        .structuredContent,
    );
    expect(khc.concept).toBe('IntangibleAssetsNetExcludingGoodwill');
    expect(khc.data[0]?.value).toBe(37_529_000_000);

    // Finite-only filer (MSFT/GM shape) -> no_concept_data pointing to FiniteLivedIntangibleAssetsNet
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === 'FiniteLivedIntangibleAssetsNet' ? khcFinite : null,
    );
    const finiteErr = await runToolContract(getFinancialsTool, {
      company: 'GM',
      concept: 'intangible_assets',
    });
    expect(wireError(finiteErr).data.reason).toBe('no_concept_data');
    expect(String(bag(wireError(finiteErr).data.recovery).hint)).toContain(
      'FiniteLivedIntangibleAssetsNet',
    );

    // Indefinite-only filer (T shape) -> no_concept_data pointing to IndefiniteLivedIntangibleAssetsExcludingGoodwill
    const tIndef = conceptPayload(
      'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
      'Indefinite',
      {
        USD: [
          {
            accn: '0000732717-26-000010',
            end: '2025-12-31',
            filed: '2026-02-15',
            form: '10-K',
            fp: 'FY',
            fy: 2025,
            frame: 'CY2025Q4I',
            val: 130_320_000_000,
          },
        ],
      },
    );
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === 'IndefiniteLivedIntangibleAssetsExcludingGoodwill' ? tIndef : null,
    );
    const indefErr = await runToolContract(getFinancialsTool, {
      company: 'T',
      concept: 'intangible_assets',
    });
    expect(wireError(indefErr).data.reason).toBe('no_concept_data');
    expect(String(bag(wireError(indefErr).data.recovery).hint)).toContain(
      'IndefiniteLivedIntangibleAssetsExcludingGoodwill',
    );
  });

  it('resolves notes_payable to NotesPayable for BIIB/LOW, points ADSK/ORCL to component related tags, and never queries LongTermDebt (#292, #313)', async () => {
    const biibTotal = conceptPayload('NotesPayable', 'Notes Payable', {
      USD: [
        {
          accn: '0000875045-25-000018',
          end: '2025-03-31',
          filed: '2025-05-01',
          form: '10-Q',
          fp: 'Q1',
          fy: 2025,
          frame: 'CY2025Q1I',
          val: 6_297_800_000,
        },
        {
          accn: '0000875045-25-000049',
          end: '2024-12-31',
          filed: '2025-10-30',
          form: '10-Q',
          fp: 'Q3',
          fy: 2025,
          frame: 'CY2024Q4I',
          val: 6_295_800_000,
        },
        {
          accn: '0000875045-25-000005',
          end: '2024-12-31',
          filed: '2025-02-12',
          form: '10-K',
          fp: 'FY',
          fy: 2024,
          val: 6_295_800_000,
        },
      ],
    });
    const biibLongTerm = conceptPayload('LongTermNotesPayable', 'Long-Term Notes Payable', {
      USD: [
        {
          accn: '0000875045-26-000013',
          end: '2024-12-31',
          filed: '2026-02-06',
          form: '10-K',
          fp: 'FY',
          fy: 2025,
          frame: 'CY2024Q4I',
          val: 4_547_200_000,
        },
      ],
    });
    const biibCurrent = conceptPayload('NotesPayableCurrent', 'Notes Payable, Current', {
      USD: [
        {
          accn: '0000875045-25-000049',
          end: '2024-12-31',
          filed: '2025-10-30',
          form: '10-Q',
          fp: 'Q3',
          fy: 2025,
          frame: 'CY2024Q4I',
          val: 1_748_600_000,
        },
      ],
    });

    // Both-tags filer (BIIB): 1 primary read (NotesPayable) + 2 side-reads (LongTermNotesPayable, NotesPayableCurrent).
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000875045',
      name: 'BIOGEN INC.',
      ticker: 'BIIB',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        ({
          NotesPayable: biibTotal,
          LongTermNotesPayable: biibLongTerm,
          NotesPayableCurrent: biibCurrent,
        })[tag] ?? null,
    );
    const biibRes = await runToolContract(getFinancialsTool, {
      company: 'BIIB',
      concept: 'notes_payable',
      period_type: 'quarterly',
    });
    const biib = getFinancialsTool.output.parse(biibRes.structuredContent);
    expect(biib.concept).toBe('NotesPayable');
    expect(biib.tags_tried).toBeUndefined();
    expect(biib.data.find((d) => d.period === 'CY2024Q4I')?.value).toBe(6_295_800_000);
    expect(biib.caveats).toBeUndefined();
    expect(blockText(biibRes.content)).toContain('NotesPayable');
    expect(blockText(biibRes.content)).toContain('(raw 6295800000)');

    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(3);
    const callsByTag = new Map(
      mockApi.tryGetCompanyConcept.mock.calls.map((c) => [c[2] as string, c[3] as CallScope]),
    );
    expect([...callsByTag.keys()]).toEqual([
      'NotesPayable',
      'LongTermNotesPayable',
      'NotesPayableCurrent',
    ]);
    expect(callsByTag.get('NotesPayable')?.sideRead).toBe(false);
    expect(callsByTag.get('LongTermNotesPayable')?.sideRead).toBe(true);
    expect(callsByTag.get('LongTermNotesPayable')?.singleAttempt).toBe(true);
    expect(callsByTag.get('NotesPayableCurrent')?.sideRead).toBe(true);
    expect(callsByTag.get('NotesPayableCurrent')?.singleAttempt).toBe(true);

    // Side-read failure degrades cleanly without failing the primary NotesPayable call.
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => {
        if (tag === 'NotesPayable') return biibTotal;
        throw new Error('transient side-read failure');
      },
    );
    const degradedRes = await runToolContract(getFinancialsTool, {
      company: 'BIIB',
      concept: 'notes_payable',
      period_type: 'quarterly',
    });
    expect(degradedRes.isError).toBeFalsy();
    const degraded = getFinancialsTool.output.parse(degradedRes.structuredContent);
    expect(degraded.data.find((d) => d.period === 'CY2024Q4I')?.value).toBe(6_295_800_000);

    // Total-only filer (LOW): returns NotesPayable cleanly.
    const lowTotal = conceptPayload('NotesPayable', 'Notes Payable', {
      USD: [
        {
          accn: '0000060667-25-000174',
          end: '2025-01-31',
          filed: '2025-08-28',
          form: '10-Q',
          fp: 'Q2',
          fy: 2025,
          frame: 'CY2024Q4I',
          val: 35_012_000_000,
        },
      ],
    });
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000060667',
      name: "LOWE'S COMPANIES, INC.",
      ticker: 'LOW',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) => (tag === 'NotesPayable' ? lowTotal : null),
    );
    const lowRes = await runToolContract(getFinancialsTool, {
      company: 'LOW',
      concept: 'notes_payable',
    });
    const low = getFinancialsTool.output.parse(lowRes.structuredContent);
    expect(low.concept).toBe('NotesPayable');
    expect(low.data[0]?.value).toBe(35_012_000_000);

    // Dual-component filer (ADSK): reports both LongTermNotesPayable and NotesPayableCurrent on the
    // same end date without NotesPayable -> the pointer names both and their sum (#319).
    const adskLt = conceptPayload('LongTermNotesPayable', 'Long-Term Notes Payable', {
      USD: [
        {
          accn: '0000769397-26-000015',
          end: '2025-01-31',
          filed: '2026-03-03',
          form: '10-K',
          fp: 'FY',
          fy: 2026,
          frame: 'CY2024Q4I',
          val: 1_987_000_000,
        },
      ],
    });
    const adskCurr = conceptPayload('NotesPayableCurrent', 'Notes Payable, Current', {
      USD: [
        {
          accn: '0000769397-26-000015',
          end: '2025-01-31',
          filed: '2026-03-03',
          form: '10-K',
          fp: 'FY',
          fy: 2026,
          frame: 'CY2024Q4I',
          val: 300_000_000,
        },
      ],
    });
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000769397',
      name: 'AUTODESK, INC.',
      ticker: 'ADSK',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        ({ LongTermNotesPayable: adskLt, NotesPayableCurrent: adskCurr })[tag] ?? null,
    );
    const adskErr = await runToolContract(getFinancialsTool, {
      company: 'ADSK',
      concept: 'notes_payable',
    });
    expect(wireError(adskErr).data).toMatchObject({
      reason: 'no_concept_data',
      tags_tried: ['NotesPayable'],
    });
    const adskHint = String(bag(wireError(adskErr).data.recovery).hint);
    const adskPointer =
      'None of this concept’s tags carries a standard-period value for this filer, but it reports LongTermNotesPayable through CY2024Q4I (period ending 2025-01-31) and NotesPayableCurrent through CY2024Q4I (period ending 2025-01-31). Each has a different definition, and none is substituted for this concept. LongTermNotesPayable: Noncurrent notes payable only — excludes current maturities. NotesPayableCurrent: Current notes payable only — excludes noncurrent maturities. The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both. Pass "LongTermNotesPayable" or "NotesPayableCurrent" as concept to secedgar_get_financials, or both in concepts to secedgar_compare_companies, to read them.';
    expect(adskHint.startsWith(adskPointer)).toBe(true);
    expect(readCommonMark(blockText(adskErr.content))).toContain(adskPointer);

    // Current-only filer (ORCL): no_concept_data pointing to NotesPayableCurrent.
    const orclCurr = conceptPayload('NotesPayableCurrent', 'Notes Payable, Current', {
      USD: [
        {
          accn: '0000950170-24-134973',
          end: '2024-11-30',
          filed: '2024-12-10',
          form: '10-Q',
          fp: 'Q2',
          fy: 2025,
          frame: 'CY2024Q4I',
          val: 8_162_000_000,
        },
      ],
    });
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001341439',
      name: 'ORACLE CORP',
      ticker: 'ORCL',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === 'NotesPayableCurrent' ? orclCurr : null,
    );
    const orclErr = await runToolContract(getFinancialsTool, {
      company: 'ORCL',
      concept: 'notes_payable',
    });
    expect(wireError(orclErr).data).toMatchObject({
      reason: 'no_concept_data',
      tags_tried: ['NotesPayable'],
    });
    expect(String(bag(wireError(orclErr).data.recovery).hint)).toContain('NotesPayableCurrent');
    expect(blockText(orclErr.content)).toContain('NotesPayableCurrent');

    // No-notes filer (JPM): 1 primary + 2 side-reads, never queries LongTermDebt, no component pointer.
    mockApi.tryGetCompanyConcept.mockClear();
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000019617',
      name: 'JPMORGAN CHASE & CO',
      ticker: 'JPM',
    });
    mockApi.tryGetCompanyConcept.mockResolvedValue(null);
    const jpmErr = await runToolContract(getFinancialsTool, {
      company: 'JPM',
      concept: 'notes_payable',
    });
    expect(wireError(jpmErr).data).toMatchObject({
      reason: 'no_concept_data',
      tags_tried: ['NotesPayable'],
    });
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(3);
    expect(mockApi.tryGetCompanyConcept).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      'LongTermDebt',
      expect.anything(),
    );
    const jpmHint = String(bag(wireError(jpmErr).data.recovery).hint);
    expect(jpmHint).not.toContain('LongTermNotesPayable');
    expect(jpmHint).not.toContain('NotesPayableCurrent');
  });

  it('resolves shares_outstanding under ifrs-full to dei without a submissions side-read (#301)', async () => {
    const shares = conceptPayload(
      'EntityCommonStockSharesOutstanding',
      'Entity Common Stock, Shares Outstanding',
      {
        shares: [
          {
            accn: '0001000184-26-000012',
            end: '2026-02-20',
            filed: '2026-02-26',
            form: '20-F',
            fp: 'FY',
            fy: 2025,
            frame: 'CY2026Q1I',
            val: 1_166_000_000,
          },
        ],
      },
      'dei',
    );
    mockApi.resolveCik.mockResolvedValue({ cik: '0001000184', name: 'SAP SE', ticker: 'SAP' });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, tax: string, tag: string) =>
        tax === 'dei' && tag === 'EntityCommonStockSharesOutstanding' ? shares : null,
    );

    const result = await runToolContract(getFinancialsTool, {
      company: 'SAP',
      concept: 'shares_outstanding',
      taxonomy: 'ifrs-full',
    });
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(output.concept).toBe('EntityCommonStockSharesOutstanding');
    expect(output.data[0]?.value).toBe(1_166_000_000);
    expect(blockText(result.content)).toContain('XBRL tag: EntityCommonStockSharesOutstanding');
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });
});

describe('getFinancialsTool — #293, #289, #302', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    mockApi.getSubmissions.mockResolvedValue(feed([]));
    mockApi.tryGetCompanyFacts.mockResolvedValue(null);
  });

  // ---- #293: single-word TitleCase raw tags & friendly fallback ----

  it('reads raw ifrs-full:Equity for BHP (52.218B) without falling back to EquityAttributableToOwnersOfParent (#293)', async () => {
    const rawEquity = conceptPayload(
      'Equity',
      '',
      {
        USD: [
          {
            accn: '0001193125-25-185641',
            end: '2025-06-30',
            filed: '2025-08-19',
            form: '20-F',
            fp: 'FY',
            fy: 2025,
            frame: 'CY2025Q2I',
            val: 52_218_000_000,
          },
          {
            accn: '0001193125-25-185641',
            end: '2024-06-30',
            filed: '2025-08-19',
            form: '20-F',
            fp: 'FY',
            fy: 2024,
            frame: 'CY2024Q2I',
            val: 49_120_000_000,
          },
        ],
      },
      'ifrs-full',
    );
    const parentEquity = conceptPayload(
      'EquityAttributableToOwnersOfParent',
      'Equity attributable to owners of parent',
      {
        USD: [
          {
            accn: '0001193125-25-185641',
            end: '2025-06-30',
            filed: '2025-08-19',
            form: '20-F',
            fp: 'FY',
            fy: 2025,
            frame: 'CY2025Q2I',
            val: 47_665_000_000,
          },
        ],
      },
      'ifrs-full',
    );
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000811809',
      name: 'BHP GROUP LTD',
      ticker: 'BHP',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, tax: string, tag: string) =>
        tax === 'ifrs-full'
          ? ({ Equity: rawEquity, EquityAttributableToOwnersOfParent: parentEquity }[tag] ?? null)
          : null,
    );

    const result = await runToolContract(getFinancialsTool, {
      company: 'BHP',
      concept: 'Equity',
      taxonomy: 'ifrs-full',
      limit: 2,
    });
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(output.concept).toBe('Equity');
    expect(output.tags_tried).toBeUndefined();
    expect(output.data[0]?.value).toBe(52_218_000_000);
    expect(output.caveats).toBeUndefined();
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(1);
    expect(blockText(result.content)).toContain('XBRL tag: Equity');
    expect(blockText(result.content)).not.toContain('Tags tried:');
  });

  it('falls back from Revenue to friendly revenue under us-gaap with a caveat surviving canvas guidance, truncation, and preserving #290 (#293)', async () => {
    const asc606 = conceptPayload(
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'Revenue from Contract with Customer, Excluding Assessed Tax',
      {
        USD: [
          {
            accn: '0001099219-26-000013',
            start: '2025-01-01',
            end: '2025-12-31',
            filed: '2026-02-19',
            form: '10-K',
            fp: 'FY',
            fy: 2025,
            frame: 'CY2025',
            val: 2_436_000_000,
          },
          {
            accn: '0001099219-25-000013',
            start: '2024-01-01',
            end: '2024-12-31',
            filed: '2025-02-19',
            form: '10-K',
            fp: 'FY',
            fy: 2024,
            frame: 'CY2024',
            val: 2_100_000_000,
          },
        ],
      },
    );
    const revenues = conceptPayload('Revenues', 'Revenues', {
      USD: [
        {
          accn: '0001099219-26-000013',
          start: '2025-01-01',
          end: '2025-12-31',
          filed: '2026-02-19',
          form: '10-K',
          fp: 'FY',
          fy: 2025,
          frame: 'CY2025',
          val: 77_084_000_000,
        },
      ],
    });
    vi.mocked(getCanvasBridge).mockReturnValue({
      registerDataframe: vi.fn().mockResolvedValue({
        name: 'df_REVFB_00001',
        rowCount: 2,
        expiresAt: '2026-12-07T00:00:00.000Z',
      }),
    } as never);
    vi.mocked(toDatasetField).mockReturnValue({
      name: 'df_REVFB_00001',
      row_count: 2,
      expires_at: '2026-12-07T00:00:00.000Z',
    });
    mockApi.resolveCik.mockResolvedValue({ cik: '0001099219', name: 'METLIFE INC', ticker: 'MET' });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        ({
          RevenueFromContractWithCustomerExcludingAssessedTax: asc606,
          Revenues: revenues,
        })[tag] ?? null,
    );

    const result = await runToolContract(getFinancialsTool, {
      company: 'MET',
      concept: 'Revenue',
      period_type: 'annual',
      limit: 1,
    });
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(output.concept).toBe('RevenueFromContractWithCustomerExcludingAssessedTax');
    expect(output.data).toHaveLength(1);
    expect(output.caveats).toEqual(
      expect.arrayContaining([
        expect.stringContaining('No raw XBRL tag "Revenue"'),
        expect.stringContaining('77,084,000,000 USD'),
      ]),
    );
    expect(result.structuredContent).toMatchObject({
      truncated: true,
      notice: expect.stringContaining('df_REVFB_00001'),
    });
    expect(blockText(result.content)).toContain('Caveat: No raw XBRL tag "Revenue"');
  });

  it('reads raw us-gaap:Cash when reported and falls back to friendly cash with a caveat when absent (#293)', async () => {
    const rawCash = conceptPayload('Cash', 'Cash', {
      USD: [
        {
          accn: '0001652044-25-000014',
          end: '2024-12-31',
          filed: '2025-02-05',
          form: '10-K',
          fp: 'FY',
          fy: 2024,
          frame: 'CY2024Q4I',
          val: 12_407_000_000,
        },
      ],
    });
    const carryingCash = conceptPayload(
      'CashAndCashEquivalentsAtCarryingValue',
      'Cash and Cash Equivalents, at Carrying Value',
      {
        USD: [
          {
            accn: '0000320193-25-000079',
            end: '2025-09-27',
            filed: '2025-10-31',
            form: '10-K',
            fp: 'FY',
            fy: 2025,
            frame: 'CY2025Q3I',
            val: 35_934_000_000,
          },
        ],
      },
    );
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001652044',
      name: 'Alphabet Inc.',
      ticker: 'GOOGL',
    });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        ({ Cash: rawCash, CashAndCashEquivalentsAtCarryingValue: carryingCash })[tag] ?? null,
    );

    const rawRes = getFinancialsTool.output.parse(
      (await runToolContract(getFinancialsTool, { company: 'GOOGL', concept: 'Cash' }))
        .structuredContent,
    );
    expect(rawRes.concept).toBe('Cash');
    expect(rawRes.data[0]?.value).toBe(12_407_000_000);
    expect(rawRes.caveats).toBeUndefined();

    // When raw Cash is absent (AAPL shape), falls back to friendly cash with caveat.
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _tax: string, tag: string) =>
        tag === 'CashAndCashEquivalentsAtCarryingValue' ? carryingCash : null,
    );
    const fbResult = await runToolContract(getFinancialsTool, { company: 'AAPL', concept: 'Cash' });
    const fbOutput = getFinancialsTool.output.parse(fbResult.structuredContent);
    expect(fbOutput.concept).toBe('CashAndCashEquivalentsAtCarryingValue');
    expect(fbOutput.data[0]?.value).toBe(35_934_000_000);
    expect(fbOutput.caveats).toEqual([expect.stringContaining('No raw XBRL tag "Cash"')]);
    expect(blockText(fbResult.content)).toContain('Caveat: No raw XBRL tag "Cash"');
  });

  it.each(['Assets', 'Liabilities', 'Goodwill'] as const)(
    'sends only 1 companyconcept request on 404 for single-tag %s (#293)',
    async (tag) => {
      mockApi.resolveCik.mockResolvedValue({
        cik: '0000320193',
        name: 'Apple Inc.',
        ticker: 'AAPL',
      });
      mockApi.tryGetCompanyConcept.mockResolvedValue(null);

      const err = await runToolContract(getFinancialsTool, { company: 'AAPL', concept: tag });
      expect(wireError(err).data.reason).toBe('no_concept_data');
      expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(1);
    },
  );

  // ---- #289: NVS half-year single-quarter caveat integration ----

  it('derives the first quarter of a filer that reports a half year and its second quarter (#289)', async () => {
    const nvsNetIncome = conceptPayload(
      'ProfitLossAttributableToOwnersOfParent',
      'Profit (loss), attributable to owners of parent',
      {
        USD: [
          {
            start: '2025-04-01',
            end: '2025-06-30',
            val: 4_024e6,
            fy: null,
            fp: null,
            form: '6-K',
            filed: '2025-07-17',
            accn: 'nvs-25-q2',
            frame: 'CY2025Q2',
          },
          {
            start: '2025-01-01',
            end: '2025-06-30',
            val: 7_633e6,
            fy: null,
            fp: null,
            form: '6-K',
            filed: '2025-07-17',
            accn: 'nvs-25-q2',
          },
          {
            start: '2024-04-01',
            end: '2024-06-30',
            val: 3_246e6,
            fy: null,
            fp: null,
            form: '6-K',
            filed: '2024-07-18',
            accn: 'nvs-24-q2',
            frame: 'CY2024Q2',
          },
          {
            start: '2024-01-01',
            end: '2024-06-30',
            val: 5_934e6,
            fy: null,
            fp: null,
            form: '6-K',
            filed: '2024-07-18',
            accn: 'nvs-24-q2',
          },
          {
            start: '2023-01-01',
            end: '2023-12-31',
            val: 8_572e6,
            fy: 2023,
            fp: 'FY',
            form: '20-F',
            filed: '2024-01-31',
            accn: 'nvs-23-fy',
            frame: 'CY2023',
          },
        ],
      },
      'ifrs-full',
    );
    mockApi.resolveCik.mockResolvedValue({ cik: '0001114448', name: 'NOVARTIS AG', ticker: 'NVS' });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, tax: string, tag: string) =>
        tax === 'ifrs-full' && tag === 'ProfitLossAttributableToOwnersOfParent'
          ? nvsNetIncome
          : null,
    );

    const result = await runToolContract(getFinancialsTool, {
      company: 'NVS',
      concept: 'net_income',
      taxonomy: 'ifrs-full',
      period_type: 'quarterly',
    });
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(output.data.map((d) => [d.period, d.value, d.derived_from !== undefined])).toEqual([
      ['CY2025Q2', 4_024e6, false],
      ['CY2025Q1', 3_609e6, true],
      ['CY2024Q2', 3_246e6, false],
      ['CY2024Q1', 2_688e6, true],
    ]);
    expect(output.caveats).toEqual([
      expect.stringContaining('no quarterly value for 2024-07-01 to 2024-12-31. No two reported'),
    ]);
  });

  it('derives no quarter of a half-year filer’s earnings per share (#332)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0001114448', name: 'NOVARTIS AG', ticker: 'NVS' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(
      conceptPayload(
        'DilutedEarningsLossPerShare',
        'Diluted earnings (loss) per share',
        {
          'USD/shares': [
            {
              start: '2023-01-01',
              end: '2023-12-31',
              val: 7.5,
              fy: 2023,
              fp: 'FY',
              form: '20-F',
              filed: '2024-01-31',
              accn: 'nvs-23-fy',
              frame: 'CY2023',
            },
            ...[2025, 2024].flatMap((year) => {
              const filing = {
                end: `${year}-06-30`,
                fy: null,
                fp: null,
                form: '6-K',
                filed: `${year}-07-17`,
                accn: `nvs-${year}-q2`,
              };
              return [
                { ...filing, start: `${year}-04-01`, val: 2.06, frame: `CY${year}Q2` },
                { ...filing, start: `${year}-01-01`, val: 3.88 },
              ];
            }),
          ],
        },
        'ifrs-full',
      ),
    );

    const result = await runToolContract(getFinancialsTool, {
      company: 'NVS',
      concept: 'eps_diluted',
      taxonomy: 'ifrs-full',
      period_type: 'quarterly',
    });

    const caveat =
      "SEC's XBRL data holds no quarterly value for 2024-07-01 to 2025-03-31. The quarters of eps_diluted do not add up to the year, so it is not derived from longer periods. Look for it in the earnings release (8-K item 2.02, listed by secedgar_get_material_events, or a foreign private issuer's 6-K).";
    expect(getFinancialsTool.output.parse(result.structuredContent).caveats).toEqual([caveat]);
    expect(readCommonMark(blockText(result.content))).toContain(`Caveat: ${caveat}`);
  });

  // ---- #302 A1 + Fold-in: YTD hints on no_period_data and no_frame_data ----

  it('names period_type "ytd" in no_period_data when quarterly has no frames but YTD facts exist (BHP shape) (#302)', async () => {
    const bhpOcf = conceptPayload(
      'CashFlowsFromUsedInOperatingActivities',
      'Cash flows from (used in) operating activities',
      {
        USD: [
          {
            start: '2024-07-01',
            end: '2025-06-30',
            val: 18_700e6,
            fy: 2025,
            fp: 'FY',
            form: '20-F',
            filed: '2025-08-19',
            accn: 'bhp-25-fy',
            frame: 'CY2025',
          },
          {
            start: '2024-07-01',
            end: '2024-12-31',
            val: 8_300e6,
            fy: null,
            fp: null,
            form: '6-K',
            filed: '2025-02-18',
            accn: 'bhp-25-h1',
          },
        ],
      },
      'ifrs-full',
    );
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000811809',
      name: 'BHP GROUP LTD',
      ticker: 'BHP',
    });
    mockApi.tryGetCompanyConcept.mockResolvedValue(bhpOcf);

    const withYtd = await runToolContract(getFinancialsTool, {
      company: 'BHP',
      concept: 'operating_cash_flow',
      taxonomy: 'ifrs-full',
      period_type: 'quarterly',
    });
    expect(wireError(withYtd).data.reason).toBe('no_period_data');
    expect(String(bag(wireError(withYtd).data.recovery).hint)).toBe(
      'No quarterly data found — try period_type: "ytd", "annual", or "all".',
    );
    expect(blockText(withYtd.content)).toContain('period_type: "ytd"');

    // Without YTD facts, keeps the existing "annual" or "all" hint.
    mockApi.tryGetCompanyConcept.mockResolvedValue(
      conceptPayload('CashFlowsFromUsedInOperatingActivities', 'OCF', {
        USD: [bhpOcf.units.USD![0]!],
      }),
    );
    const withoutYtd = await runToolContract(getFinancialsTool, {
      company: 'BHP',
      concept: 'operating_cash_flow',
      taxonomy: 'ifrs-full',
      period_type: 'quarterly',
    });
    expect(wireError(withoutYtd).data.reason).toBe('no_period_data');
    expect(String(bag(wireError(withoutYtd).data.recovery).hint)).toBe(
      'No quarterly data found — try period_type: "annual" or "all".',
    );
  });

  it('names period_type "ytd" in no_frame_data when a concept carries YTD facts but zero framed facts (#302 fold-in)', async () => {
    const ytdOnly = conceptPayload(
      'CashFlowsFromUsedInOperatingActivities',
      'OCF',
      {
        USD: [
          {
            start: '2025-01-01',
            end: '2025-06-30',
            val: 5_000e6,
            fy: null,
            fp: null,
            form: '6-K',
            filed: '2025-07-17',
            accn: 'h1-only',
          },
        ],
      },
      'ifrs-full',
    );
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000811809',
      name: 'BHP GROUP LTD',
      ticker: 'BHP',
    });
    mockApi.tryGetCompanyConcept.mockResolvedValue(ytdOnly);

    // Works both when unit is omitted and when unit is explicit.
    for (const extra of [{}, { unit: 'USD' }] as const) {
      const result = await runToolContract(getFinancialsTool, {
        company: 'BHP',
        concept: 'operating_cash_flow',
        taxonomy: 'ifrs-full',
        period_type: 'quarterly',
        ...extra,
      });
      expect(wireError(result).data.reason).toBe('no_frame_data');
      expect(String(bag(wireError(result).data.recovery).hint)).toContain('period_type: "ytd"');
      expect(blockText(result.content)).toContain('period_type: "ytd"');
    }
  });

  // ---- #302 B: limitClamp on get_financials ----

  describe('limitClamp (#302)', () => {
    const manyAnnualFacts = (count: number) =>
      conceptPayload('Revenues', 'Revenues', {
        USD: Array.from({ length: count }, (_, i) => {
          const year = 2025 - i;
          return {
            start: `${year}-01-01`,
            end: `${year}-12-31`,
            val: (100 + i) * 1e6,
            fy: year,
            fp: 'FY',
            form: '10-K',
            filed: `${year + 1}-02-15`,
            accn: `0000320193-${String(year + 1).slice(-2)}-000001`,
            frame: `CY${year}`,
          };
        }),
      });

    beforeEach(() => {
      mockApi.resolveCik.mockResolvedValue({
        cik: '0000320193',
        name: 'Apple Inc.',
        ticker: 'AAPL',
      });
    });

    it('clamps limit > 100 to 100, matching limit: 100 for both data.length <= 100 and > 100, logging once', async () => {
      // data.length <= 100: returns all rows without truncation or clamp notice
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) =>
          tag === 'Revenues' ? manyAnnualFacts(12) : null,
      );
      const smallAt100 = await runToolContract(getFinancialsTool, {
        company: 'AAPL',
        concept: 'Revenues',
        limit: 100,
      });
      const smallAt200 = await runToolContract(getFinancialsTool, {
        company: 'AAPL',
        concept: 'Revenues',
        limit: 200,
      });
      expect(smallAt200).toEqual(smallAt100);
      expect(getFinancialsTool.output.parse(smallAt200.structuredContent).data).toHaveLength(12);
      expect((smallAt200.structuredContent as { truncated?: boolean }).truncated).toBeUndefined();

      // data.length > 100: returns 100 rows with cap: 100 and truncated: true
      mockApi.tryGetCompanyConcept.mockImplementation(
        async (_cik: string, _tax: string, tag: string) =>
          tag === 'Revenues' ? manyAnnualFacts(115) : null,
      );
      const largeAt100 = await runToolContract(getFinancialsTool, {
        company: 'AAPL',
        concept: 'Revenues',
        limit: 100,
      });
      const largeAt200 = await runToolContract(getFinancialsTool, {
        company: 'AAPL',
        concept: 'Revenues',
        limit: 200,
      });
      expect(largeAt200).toEqual(largeAt100);
      expect(getFinancialsTool.output.parse(largeAt200.structuredContent).data).toHaveLength(100);
      expect(largeAt200.structuredContent).toMatchObject({ truncated: true, cap: 100 });

      // Logs once when clamped
      const ctx = createMockContext({ errors: getFinancialsTool.errors });
      await getFinancialsTool.handler(
        getFinancialsTool.input.parse({ company: 'AAPL', concept: 'Revenues', limit: 200 }),
        ctx,
      );
      const clampLogs = (ctx.log as MockContextLogger).calls.filter(
        (c) => c.msg === 'Numeric input above its cap served at the cap',
      );
      expect(clampLogs).toHaveLength(1);
    });

    it('advertises 1000 on and 100 off, rejecting 1001 on and 101 off', async () => {
      const maximum = (clampOversizedLimits: boolean) => {
        const def = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits }).find(
          (d) => d.name === 'secedgar_get_financials',
        );
        return (z.toJSONSchema(def!.input, { io: 'input' }) as any).properties.limit.maximum;
      };
      expect(maximum(true)).toBe(1000);
      expect(maximum(false)).toBe(100);

      const overBound = await runToolContract(getFinancialsTool, {
        company: 'AAPL',
        concept: 'Revenues',
        limit: 1001,
      });
      expect(overBound.isError).toBe(true);
      expect(wireError(overBound).code).toBe(JsonRpcErrorCode.InvalidParams);

      const off = createGetFinancialsTool({ clampOversizedLimits: false });
      const rejectedOff = await runToolContract(off, {
        company: 'AAPL',
        concept: 'Revenues',
        limit: 101,
      });
      expect(rejectedOff.isError).toBe(true);
      expect(wireError(rejectedOff).code).toBe(JsonRpcErrorCode.InvalidParams);
    });
  });

  // ---- #302 C: no_concept_data excludes non-callable namespaces ----

  it('excludes non-callable namespaces (ffd, srt) from no_concept_data hint and data.available_namespaces (#302)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(null);
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        dei: { EntityCommonStockSharesOutstanding: { units: {} } },
        'us-gaap': { Revenues: { units: {} } },
        ffd: { FeeTableRow: { units: {} } },
        srt: { ScheduleTag: { units: {} } },
      },
    });

    const result = await runToolContract(getFinancialsTool, {
      company: 'AAPL',
      concept: 'NonExistentTag',
    });
    const error = wireError(result);
    expect(error.data.reason).toBe('no_concept_data');
    expect(error.data.available_namespaces).toEqual(['dei', 'us-gaap']);
    const hint = String(bag(error.data.recovery).hint);
    expect(hint).toContain('dei (1 tags); us-gaap (1 tags)');
    expect(hint).not.toContain('ffd');
    expect(hint).not.toContain('srt');
    expect(blockText(result.content)).not.toContain('ffd');

    // Filer with ONLY non-callable namespaces falls back to static hint and undefined available_namespaces.
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        ffd: { FeeTableRow: { units: {} } },
        srt: { ScheduleTag: { units: {} } },
      },
    });
    const nonCallableOnly = await runToolContract(getFinancialsTool, {
      company: 'AAPL',
      concept: 'NonExistentTag',
    });
    const ncError = wireError(nonCallableOnly);
    expect(ncError.data.reason).toBe('no_concept_data');
    expect(ncError.data.available_namespaces).toBeUndefined();
    expect(String(bag(ncError.data.recovery).hint)).toBe(
      "This company may use a different tag or taxonomy. Try 'ifrs-full' for foreign filers.",
    );
  });

  // ---- #307: no_concept_data reuses shared company-tags matcher for e.g. examples ----

  it('matches camelCase tag tokens and SEC labels in no_concept_data e.g. examples, skipping zero-fact tags (#307)', async () => {
    const sampleFact = {
      accn: '0000719739-23-000021',
      end: '2022-12-31',
      filed: '2023-02-24',
      form: '10-K',
      fp: 'FY',
      fy: 2022,
      val: 100,
    };
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739', name: 'SVB Financial Group' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(null);
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      cik: 719739,
      entityName: 'SVB Financial Group',
      facts: {
        'us-gaap': {
          HeldToMaturitySecurities: {
            label: 'Debt Securities, Held-to-maturity',
            units: { USD: [sampleFact] },
          },
          DebtSecuritiesHeldToMaturityAllowanceForCreditLoss: {
            label: 'Debt Securities, Held-to-maturity, Allowance for Credit Loss',
            units: { USD: [sampleFact] },
          },
          MarketableSecuritiesLabelMatch: {
            label: 'Debt Securities, Held-to-maturity, Carrying Amount',
            units: { USD: [sampleFact] },
          },
          HeldToMaturityZeroFacts: {
            label: 'Held-to-maturity Zero Facts',
            units: {},
          },
        },
      },
    });

    const result = await runToolContract(getFinancialsTool, {
      company: '0000719739',
      concept: 'HeldToMaturity',
    });
    const error = wireError(result);
    expect(error.data.reason).toBe('no_concept_data');
    const hint = String(bag(error.data.recovery).hint);
    expect(hint).toContain(
      'us-gaap (4 tags, e.g. DebtSecuritiesHeldToMaturityAllowanceForCreditLoss, HeldToMaturitySecurities, MarketableSecuritiesLabelMatch)',
    );
    expect(hint).not.toContain('HeldToMaturityZeroFacts');
    expect(blockText(result.content)).toContain('MarketableSecuritiesLabelMatch');
  });
});

/**
 * The precedence is tabled in tests/services/edgar/filer-name.test.ts. These prove which payload
 * of this tool's own reads names the filer, on every surface, with no read added for it.
 */
describe('the filer’s SEC name (#340)', () => {
  const equity = (
    entityName: string,
    units: CompanyConceptResponse['units'] = {
      USD: [
        {
          accn: '0000719739-23-000021',
          end: '2022-12-31',
          filed: '2023-02-24',
          form: '10-K',
          fp: 'FY',
          frame: 'CY2022Q4I',
          fy: 2022,
          val: 16_004_000_000,
        },
      ],
    },
  ): CompanyConceptResponse => ({
    cik: 719739,
    entityName,
    label: 'Stockholders’ Equity',
    tag: 'StockholdersEquity',
    taxonomy: 'us-gaap',
    units,
  });

  async function financialsFor(company: string, concept = 'StockholdersEquity') {
    const registerDataframe = vi.fn().mockResolvedValue({ name: 'df_NAMES_NAMES' });
    vi.mocked(getCanvasBridge).mockReturnValueOnce({ registerDataframe } as never);
    vi.mocked(toDatasetField).mockReturnValueOnce({
      name: 'df_NAMES_NAMES',
      row_count: 1,
      expires_at: '2026-01-01T00:00:00.000Z',
    });
    const result = await runToolContract(getFinancialsTool, { company, concept });
    const rows: Array<Record<string, unknown>> = at(registerDataframe.mock.calls, 0)[1].rows;
    return {
      company: getFinancialsTool.output.parse(result.structuredContent).company,
      entityNames: rows.map((row) => row.entity_name),
      text: blockText(result.content),
    };
  }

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
  ])('names %s from the reads it already makes', async (_case, company, match, served, name) => {
    mockApi.resolveCik.mockResolvedValue(match);
    mockApi.tryGetCompanyConcept.mockResolvedValue(equity(served));

    const result = await financialsFor(company);

    expect(result.company).toBe(name);
    expect(result.entityNames).toEqual([name]);
    expect(result.text).toContain(name);
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });

  it('takes the name from companyfacts when that read answered the tag', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(equity('', {}));
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      entityName: 'SVB Financial Group',
      facts: { 'us-gaap': { StockholdersEquity: equity('') } },
    });

    const result = await financialsFor('719739');

    expect(result.company).toBe('SVB Financial Group');
    expect(result.entityNames).toEqual(['SVB Financial Group']);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  it('takes the name from the friendly concept’s reads after a raw-tag fallback', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739' });
    mockApi.tryGetCompanyConcept.mockImplementation(async (_cik, _taxonomy, tag) =>
      tag === 'StockholdersEquity' ? equity('SVB Financial Group') : null,
    );

    expect((await financialsFor('719739', 'Equity')).company).toBe('SVB Financial Group');
  });

  it('shows the input, and stages a null name, when SEC’s payload names nobody', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000719739' });
    mockApi.tryGetCompanyConcept.mockResolvedValue(equity(''));

    const result = await financialsFor('719739');

    expect(result.company).toBe('719739');
    expect(result.entityNames).toEqual([null]);
  });
});

describe('missing concept routing (#363)', () => {
  const EXPECTED_GUIDANCE =
    'Required — pass one concept name per call (e.g., "revenue"); secedgar_search_concepts lists the names, or call secedgar_get_snapshot for the latest value of every supported concept for a company';

  it.each([
    ['clamped (default)', getFinancialsTool],
    [
      'bounded (clampOversizedLimits: false)',
      createGetFinancialsTool({ clampOversizedLimits: false }),
    ],
  ])(
    'points missing concept calls to secedgar_get_snapshot and secedgar_search_concepts (%s)',
    async (_mode, def) => {
      const cases: Array<{
        label: string;
        input: Record<string, unknown>;
        hintParts: string[];
      }> = [
        {
          label: 'aliased ticker without concept',
          input: { ticker: 'AAPL' },
          hintParts: ['Provide concept.', 'Validated ticker as company.'],
        },
        {
          label: 'canonical company without concept',
          input: { company: 'AAPL' },
          hintParts: ['Provide concept.'],
        },
        {
          label: 'plural concepts key without concept',
          input: { company: 'AAPL', concepts: ['revenue', 'net_income'] },
          hintParts: ['Provide concept.', 'Unknown key concepts.'],
        },
        {
          label: 'empty object missing company and concept',
          input: {},
          hintParts: ['Provide company and concept.'],
        },
      ];

      for (const { input, hintParts } of cases) {
        const result = await runToolContract(def, input as never);
        expect(result.isError).toBe(true);
        const err = wireError(result);
        expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(err.data?.reason).toBe('invalid_arguments');
        expect(err.message).toContain(EXPECTED_GUIDANCE);
        expect(err.message).not.toContain('company., ');

        const issues = err.data?.issues as
          | Array<{ path?: unknown[]; message?: string }>
          | undefined;
        const conceptIssue = issues?.find((i) => i.path?.[0] === 'concept');
        expect(conceptIssue?.message).toBe(EXPECTED_GUIDANCE);

        const text = blockText(result.content);
        expect(text).toContain(EXPECTED_GUIDANCE);

        const hint = bag(err.data.recovery).hint;
        expect(typeof hint).toBe('string');
        for (const part of hintParts) expect(hint).toContain(part);
      }

      expect(mockApi.resolveCik).not.toHaveBeenCalled();
      expect(mockApi.tryGetCompanyConcept).not.toHaveBeenCalled();
      expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
    },
  );

  it('preserves existing errors for empty string, non-string types, and coerced integer concept', async () => {
    const empty = await runToolContract(getFinancialsTool, { company: 'AAPL', concept: '' });
    expect(empty.isError).toBe(true);
    const emptyErr = wireError(empty);
    expect(emptyErr.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(emptyErr.message).toContain('>=1 characters');
    expect(emptyErr.message).not.toContain('secedgar_get_snapshot');

    for (const [bad, typeLabel, expectedHint] of [
      [true, 'boolean', 'Send concept as a string, not a boolean.'],
      [null, 'null', 'Send concept as a string, not null.'],
      [['revenue'], 'array', 'Send concept as a string, not an array.'],
      [1.5, 'number', 'Send concept as a string, not a number.'],
    ] as const) {
      const res = await runToolContract(getFinancialsTool, {
        company: 'AAPL',
        concept: bad as never,
      });
      expect(res.isError).toBe(true);
      const err = wireError(res);
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.message).toContain(`expected string, received ${typeLabel}`);
      expect(err.message).not.toContain('secedgar_get_snapshot');
      expect(bag(err.data.recovery).hint).toContain(expectedHint);
    }

    const integer = await runToolContract(getFinancialsTool, {
      company: 'AAPL',
      concept: 123 as never,
    });
    expect(integer.isError).toBe(true);
    const intErr = wireError(integer);
    expect(intErr.code).toBe(JsonRpcErrorCode.NotFound);
    expect(intErr.data?.reason).toBe('unknown_concept');

    expect(mockApi.resolveCik).not.toHaveBeenCalled();
    expect(mockApi.tryGetCompanyConcept).not.toHaveBeenCalled();
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();
  });
});

/**
 * A filer that reports a concept, but not for the period type asked for, while a related tag
 * has that period type (#395): the failure names the tag, from the reads the call already made.
 */
describe('a related tag holds the period type the concept lacks (#395)', () => {
  type Row = readonly [frame: string, start: string | undefined, end: string, form?: string];
  const values = (rows: readonly Row[], accn = 'a'): CompanyConceptUnit[] =>
    rows.map(([frame, start, end, form = '10-K']) => ({
      accn: `${accn}-${end}`,
      end,
      filed: `${Number(end.slice(0, 4)) + (form === '10-K' ? 1 : 0)}-${form === '10-K' ? '03' : '12'}-15`,
      form,
      fp: form === '10-K' ? 'FY' : 'Q3',
      fy: Number(end.slice(0, 4)),
      val: 100,
      ...(frame ? { frame } : {}),
      ...(start ? { start } : {}),
    }));
  const quarter = (y: number, q: 1 | 2 | 3): Row => [
    `CY${y}Q${q}`,
    `${y}-0${q * 3 - 2}-01`,
    `${y}-0${q * 3}-${q === 1 ? 31 : 30}`,
    '10-Q',
  ];
  const year = (y: number): Row => [`CY${y}`, `${y}-01-01`, `${y}-12-31`];

  /** Answer companyconcept from `tags`: rows, unit-keyed values, a failure, or a 404 for the rest. */
  function serve(tags: Record<string, readonly Row[] | Record<string, readonly Row[]> | Error>) {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000713676', name: 'PNC', ticker: 'PNC' });
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (_cik: string, _taxonomy: string, tag: string) => {
        const answer = tags[tag];
        if (answer instanceof Error) throw answer;
        if (!answer) return null;
        const units = Array.isArray(answer) ? { USD: answer } : answer;
        return conceptPayload(
          tag,
          tag,
          Object.fromEntries(
            Object.entries(units as Record<string, readonly Row[]>).map(([unit, rows]) => [
              unit,
              values(rows, tag),
            ]),
          ),
        );
      },
    );
  }
  const run = (args: Record<string, unknown> = {}) =>
    runToolContract(getFinancialsTool, { company: 'PNC', concept: 'net_income', ...args });
  const miss = async (args: Record<string, unknown> = {}) => {
    const result = await run(args);
    const error = wireError(result);
    expect(error.data.reason).toBe('no_period_data');
    const hint = String(bag(error.data.recovery).hint);
    expect(readCommonMark(blockText(result.content))).toContain(`Recovery: ${hint}`);
    return hint;
  };
  const definition =
    'ProfitLoss has a different definition and is never substituted for this concept: Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total.';

  /** PNC's shape: NetIncomeLoss in current quarters, the years under ProfitLoss alone. */
  const PNC = {
    NetIncomeLoss: [quarter(2024, 1), quarter(2023, 3), quarter(2023, 2)],
    ProfitLoss: [quarter(2024, 1), year(2023), year(2022)],
  };

  it('names ProfitLoss and its newest year, though NetIncomeLoss is as current, and the call returns that year', async () => {
    serve(PNC);
    expect(await miss()).toBe(
      `None of this concept’s tags carries an annual value for this filer, but it reports annual ProfitLoss through CY2023 (period ending 2023-12-31). ${definition} Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "annual" to read it. For this concept’s own values, try period_type: "quarterly" or "all".`,
    );
    // The concept's tag and its related tag, each read once, and nothing else.
    expect(mockApi.tryGetCompanyConcept.mock.calls.map(([, , tag]) => tag)).toEqual([
      'NetIncomeLoss',
      'ProfitLoss',
    ]);
    expect(mockApi.tryGetCompanyFacts).not.toHaveBeenCalled();

    const followed = getFinancialsTool.output.parse(
      (await run({ concept: 'ProfitLoss', period_type: 'annual' })).structuredContent,
    );
    expect(at(followed.data)).toMatchObject({ period: 'CY2023', end: '2023-12-31' });
  });

  it('keeps the hint word for word when the related tag has no year either (Tanger)', async () => {
    serve({ NetIncomeLoss: PNC.NetIncomeLoss, ProfitLoss: [quarter(2024, 1)] });
    expect(await miss()).toBe('No annual data found — try period_type: "quarterly" or "all".');
    serve({ NetIncomeLoss: PNC.NetIncomeLoss });
    expect(await miss()).toBe('No annual data found — try period_type: "quarterly" or "all".');
  });

  it('names the quarters a related tag has, one derived from reported totals included', async () => {
    serve({ [OCF_TAG]: [year(2024), year(2025)] });
    const answer = mockApi.tryGetCompanyConcept.getMockImplementation();
    const continuing = `${OCF_TAG}ContinuingOperations`;
    mockApi.tryGetCompanyConcept.mockImplementation(
      async (cik: string, taxonomy: string, tag: string) =>
        tag === continuing
          ? conceptPayload(continuing, continuing, { USD: TSLA_OCF_FACTS })
          : answer?.(cik, taxonomy, tag),
    );

    expect(await miss({ concept: 'operating_cash_flow', period_type: 'quarterly' })).toBe(
      `None of this concept’s tags carries a quarterly value for this filer, but it reports quarterly ${continuing} through CY2026Q3 (period ending 2026-09-30). ${continuing} has a different definition and is never substituted for this concept: Continuing operations only — excludes discontinued operations; some filers report only this variant. Pass "${continuing}" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "quarterly" to read it. For this concept’s own values, try period_type: "annual" or "all".`,
    );
    const followed = getFinancialsTool.output.parse(
      (await run({ concept: continuing, period_type: 'quarterly' })).structuredContent,
    );
    expect(at(followed.data)).toMatchObject({
      period: 'CY2026Q3',
      end: '2026-09-30',
      derived_from: expect.anything(),
    });
  });

  it('names the year-to-date values a related tag has, though none of them is framed', async () => {
    serve({
      NetIncomeLoss: [year(2023)],
      ProfitLoss: [['', '2024-01-01', '2024-06-30', '10-Q']],
    });
    expect(await miss({ period_type: 'ytd' })).toBe(
      `None of this concept’s tags carries a year-to-date value for this filer, but it reports year-to-date ProfitLoss through 2024-01-01/2024-06-30 (period ending 2024-06-30). ${definition} Pass "ProfitLoss" as concept to secedgar_get_financials with period_type: "ytd" to read it. For this concept’s own values, try period_type: "quarterly" or "annual".`,
    );
    const followed = getFinancialsTool.output.parse(
      (await run({ concept: 'ProfitLoss', period_type: 'ytd' })).structuredContent,
    );
    expect(at(followed.data)?.period).toBe('2024-01-01/2024-06-30');
  });

  it('names a related balance dated on a fiscal-year end, from the companyfacts the call already read', async () => {
    const NCI = 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest';
    const balance = (y: number, q: 1 | 2 | 3 | 4, form = '10-Q'): Row => [
      `CY${y}Q${q}I`,
      undefined,
      `${y}-${String(q * 3).padStart(2, '0')}-${q === 1 || q === 4 ? 31 : 30}`,
      form,
    ];
    const own = [balance(2024, 1), balance(2023, 3)];
    const withNci = [balance(2024, 1), balance(2023, 4, '10-K')];
    serve({ StockholdersEquity: own, [NCI]: withNci });
    mockApi.tryGetCompanyFacts.mockResolvedValue({
      facts: {
        'us-gaap': {
          StockholdersEquity: { label: 'Equity', units: { USD: values(own) } },
          [NCI]: { label: 'Equity with NCI', units: { USD: values(withNci) } },
          Revenues: { label: 'Revenues', units: { USD: values([year(2023)]) } },
        },
      },
    } satisfies CompanyFactsResponse);

    const hint = await miss({ concept: 'equity', period_type: 'annual' });
    expect(hint).toBe(
      `None of this concept’s tags carries an annual value (one dated on a fiscal-year end) for this filer, but it reports annual ${NCI} through CY2023Q4I (period ending 2023-12-31). ${NCI} has a different definition and is never substituted for this concept: Total equity including noncontrolling interests; the primary line for filers with material minority interests. Pass "${NCI}" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "annual" to read it. For this concept’s own values, try period_type: "quarterly" or "all".`,
    );
    expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(2);
    expect(mockApi.tryGetCompanyFacts).toHaveBeenCalledTimes(1);
  });

  describe('when a related-tag read fails', () => {
    const down = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC answered HTTP 503');

    it('says whether the tag has the years is unknown, after the hint as it stands', async () => {
      serve({ ...PNC, ProfitLoss: down });
      expect(await miss()).toBe(
        'No annual data found — try period_type: "quarterly" or "all". Reading ProfitLoss, a related tag of this concept, failed, so whether it has annual values is unknown. Retry to check.',
      );
    });

    it('says so beside the part of a total that answered', async () => {
      const interim: Row[] = [['CY2024Q1I', undefined, '2024-03-31', '10-Q']];
      serve({
        NotesPayable: interim,
        LongTermNotesPayable: down,
        NotesPayableCurrent: [['CY2023Q4I', undefined, '2023-12-31']],
      });
      // Companyfacts answers both tags where the call reads it, so nothing is unknown there.
      mockApi.tryGetCompanyFacts.mockResolvedValue(null);
      expect(await miss({ concept: 'notes_payable', period_type: 'annual' })).toBe(
        'The filer\'s fiscal-year ends could not be read from companyfacts, so its year-end values cannot be picked out — try period_type: "quarterly" or "all" for every reported date. Reading LongTermNotesPayable, a related tag of this concept, failed, so whether it has annual values is unknown. Retry to check.',
      );
    });

    it('says so on a series of quarters read under "all"', async () => {
      serve({ ...PNC, ProfitLoss: down });
      const { caveats } = getFinancialsTool.output.parse(
        (await run({ period_type: 'all' })).structuredContent,
      );
      expect(caveats?.filter((c) => c.includes('ProfitLoss'))).toEqual([
        'Reading ProfitLoss, a related tag of this concept, failed, so whether it has annual values is unknown. Retry to check.',
      ]);
    });
  });

  it('names no related quarters while this concept’s own are withheld for a failed recast check', async () => {
    const OCF = 'NetCashProvidedByUsedInOperatingActivities';
    serve({
      [OCF]: [year(2023)],
      [`${OCF}ContinuingOperations`]: [quarter(2024, 1)],
      NetIncomeLoss: new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC answered HTTP 503'),
    });
    expect(await miss({ concept: 'operating_cash_flow', period_type: 'quarterly' })).toBe(
      'Unframed and derived quarters were withheld because reading NetIncomeLoss to check for restatements failed. Only reported framed periods are shown; retry to include derived quarters. No quarterly data found — try period_type: "annual" or "all".',
    );
  });

  it('reads the unit asked for, and names it in the call when it is not the tag’s default', async () => {
    serve({
      NetIncomeLoss: { USD: [quarter(2023, 3)], CNY: [quarter(2024, 1)] },
      ProfitLoss: { USD: [year(2022)], CNY: [year(2023), quarter(2024, 1)] },
    });
    const hint = await miss({ unit: 'usd' });
    expect(hint).toContain(
      'it reports annual ProfitLoss through CY2022 (period ending 2022-12-31).',
    );
    expect(hint).toContain(
      'Pass "ProfitLoss" as concept to secedgar_get_financials with period_type: "annual" and unit: "USD" to read it.',
    );
    const followed = getFinancialsTool.output.parse(
      (await run({ concept: 'ProfitLoss', period_type: 'annual', unit: 'USD' })).structuredContent,
    );
    expect(followed.unit).toBe('USD');
    expect(at(followed.data)?.period).toBe('CY2022');
  });

  describe('a series that answers the call but lacks one of the period types it asks for', () => {
    const caveatsOf = async (args: Record<string, unknown>) => {
      const result = await run(args);
      const output = getFinancialsTool.output.parse(result.structuredContent);
      const text = readCommonMark(blockText(result.content));
      for (const caveat of output.caveats ?? []) expect(text).toContain(`Caveat: ${caveat}`);
      // What the line says of its related tags, apart from its own gaps and filing history.
      const caveats = output.caveats?.filter(
        (c) => c.includes('never substituted') || /None of this/.test(c),
      );
      return { caveats, periods: output.data.map(({ period }) => period) };
    };
    const ANNUAL = `None of this concept’s tags carries an annual value for this filer, but it reports annual ProfitLoss through CY2023 (period ending 2023-12-31).`;

    it('names the years under "all" when only quarters are reported, and nothing under "quarterly"', async () => {
      serve(PNC);
      expect(await caveatsOf({ period_type: 'all' })).toEqual({
        periods: ['CY2024Q1', 'CY2023Q3', 'CY2023Q2'],
        caveats: [
          `${ANNUAL} ${definition} Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, with period_type: "annual" to read it.`,
        ],
      });
      expect((await caveatsOf({ period_type: 'quarterly' })).caveats).toEqual([]);
    });

    it('adds only the year to the newer-tag pointer of a series that stopped (Kyndryl)', async () => {
      serve({ NetIncomeLoss: [quarter(2023, 2)], ProfitLoss: PNC.ProfitLoss });
      const pointer = `This series ends at CY2023Q2 (period ending 2023-06-30), but this filer reports ProfitLoss through CY2024Q1 (period ending 2024-03-31). ${definition} Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it (period_type "quarterly" reaches CY2024Q1).`;
      expect((await caveatsOf({ period_type: 'quarterly' })).caveats).toEqual([pointer]);
      expect((await caveatsOf({ period_type: 'all' })).caveats).toEqual([pointer, ANNUAL]);
    });

    it('says nothing of the quarters the pointer already gives', async () => {
      serve({ NetIncomeLoss: [year(2023)], ProfitLoss: [year(2023), quarter(2024, 1)] });
      const { caveats } = await caveatsOf({ period_type: 'all' });
      expect(caveats).toHaveLength(1);
      expect(caveats?.[0]).toMatch(/^This series ends at CY2023 .*reaches CY2024Q1\)\.$/);
    });

    it('names the years when the annual view holds only a first period of a few weeks', async () => {
      // SEC frames 2023-12-10 to 2023-12-31 as an instant, so the series passes for a balance.
      const firstWeeks: Row = ['CY2023Q4I', '2023-12-10', '2023-12-31'];
      serve({ NetIncomeLoss: [firstWeeks, quarter(2024, 1)], ProfitLoss: PNC.ProfitLoss });
      const { caveats, periods } = await caveatsOf({});
      expect(periods).toEqual(['CY2024Q1', 'CY2023Q4I']);
      expect(caveats?.filter((c) => c.startsWith(ANNUAL))).toHaveLength(1);
    });

    const weeks: Row = ['CY2025Q4I', '2025-12-10', '2025-12-31'];
    const related = [year(2025), quarter(2025, 3)];

    it('keeps the requested currency beside the same newer frame in another unit (#404)', async () => {
      serve({
        NetIncomeLoss: [['CY2025Q2I', '2025-06-10', '2025-06-30']],
        ProfitLoss: { USD: [year(2025)], CNY: [quarter(2026, 1), year(2025)] },
      });
      const { caveats } = await caveatsOf({ period_type: 'all', unit: 'usd' });
      expect(caveats?.join(' ')).toContain('period_type: "annual" and unit: "USD"');
      expect(caveats?.join(' ').match(/never substituted/g)).toHaveLength(1);
      const retry = await run({ concept: 'ProfitLoss', period_type: 'annual', unit: 'USD' });
      const output = getFinancialsTool.output.parse(retry.structuredContent);
      expect(output.unit).toBe('USD');
      expect(at(output.data).period).toBe('CY2025');
    });

    it('keeps the quarter reachable beside a newer annual definition (#404)', async () => {
      serve({ NetIncomeLoss: [['CY2025Q2I', '2025-06-10', '2025-06-30']], ProfitLoss: related });
      const { caveats } = await caveatsOf({ period_type: 'all' });
      expect(caveats?.join(' ')).toContain('period_type: "quarterly"');
      expect(caveats?.join(' ').match(/never substituted/g)).toHaveLength(1);
      const followed = await caveatsOf({ concept: 'ProfitLoss', period_type: 'quarterly' });
      expect(followed.periods).toEqual(['CY2025Q3']);
    });

    it('keeps the short row without a period pointer when both full periods exist (#404)', async () => {
      serve({ NetIncomeLoss: [weeks, ...related], ProfitLoss: related });
      const { caveats, periods } = await caveatsOf({ period_type: 'all' });
      expect(periods).toContain('CY2025Q4I');
      expect(caveats).toEqual([]);
    });

    it.each([
      ['quarterly', [weeks], false],
      ['all', [weeks], true],
      ['all', [weeks, year(2025)], false],
    ] as const)(
      'names the missing periods under %s beside short rows (#404)',
      async (period_type, own, annual) => {
        serve({ NetIncomeLoss: own, ProfitLoss: related });
        const { caveats } = await caveatsOf({ period_type, limit: 1 });
        const text = caveats?.join(' ');
        expect(text).toContain('quarterly ProfitLoss through CY2025Q3');
        expect(text).toContain('period_type: "quarterly"');
        expect(text?.includes('annual ProfitLoss through CY2025 ')).toBe(annual);
        expect(text?.match(/never substituted/g)).toHaveLength(1);
        expect(mockApi.tryGetCompanyConcept).toHaveBeenCalledTimes(2);
      },
    );

    it('keeps both missing periods unknown when the related tag is unread (#404)', async () => {
      serve({
        NetIncomeLoss: [weeks],
        ProfitLoss: new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC answered HTTP 503'),
      });
      const result = await run({ period_type: 'all' });
      const { caveats } = getFinancialsTool.output.parse(result.structuredContent);
      for (const type of ['annual', 'quarterly']) {
        const unknown = `whether it has ${type} values is unknown`;
        expect(caveats).toContainEqual(expect.stringContaining(unknown));
        expect(readCommonMark(blockText(result.content))).toContain(unknown);
      }
    });

    it('leaves a balance’s full series alone, which has no years to lack', async () => {
      serve({
        StockholdersEquity: [['CY2024Q1I', undefined, '2024-03-31', '10-Q']],
        StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest: [
          ['CY2023Q4I', undefined, '2023-12-31'],
        ],
      });
      expect((await caveatsOf({ concept: 'equity', period_type: 'all' })).caveats).toEqual([]);
      expect((await caveatsOf({ concept: 'equity' })).caveats).toEqual([]);
    });
  });
});
