/**
 * @fileoverview Tests for get-material-events — 8-K filings filtered by item code.
 * Covers item decoding across both numbering regimes, the item filter, the archive
 * scan and its page cap, both zero-hit causes, and the 6-K count a filer with no 8-K
 * gets.
 * @module tests/mcp-server/tools/definitions/get-material-events.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, notFound } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGetMaterialEventsTool,
  getMaterialEventsTool,
} from '@/mcp-server/tools/definitions/get-material-events.tool.js';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { searchFilingsTool } from '@/mcp-server/tools/definitions/search-filings.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import type { FilingsRecent, SubmissionsResponse } from '@/services/edgar/types.js';
import { allText, bag, blockText, records, wireError } from '../../../support/assertions.js';
import { codeSpansIn, readCommonMark } from '../../../support/commonmark.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/edgar/edgar-api-service.js')>();
  return {
    ...actual,
    getEdgarApiService: vi.fn(),
    initEdgarApiService: vi.fn(),
  };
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

function stubBridge() {
  return {
    registerDataframe: vi.fn(
      async (
        _ctx: unknown,
        opts: { rows: Array<Record<string, unknown>>; truncated?: boolean },
      ) => ({
        tableName: 'df_TEST0_TEST1',
        rowCount: opts.rows.length,
        expiresAt: '2026-12-31T00:00:00.000Z',
        columnSchema: [],
      }),
    ),
  };
}

interface FilingSpec {
  accession: string;
  date: string;
  description?: string;
  doc?: string;
  form?: string;
  items?: string;
  report?: string;
}

function block(filings: FilingSpec[]): FilingsRecent {
  return {
    accessionNumber: filings.map((f) => f.accession),
    filingDate: filings.map((f) => f.date),
    form: filings.map((f) => f.form ?? '8-K'),
    items: filings.map((f) => f.items ?? ''),
    primaryDocDescription: filings.map((f) => f.description ?? '8-K'),
    primaryDocument: filings.map((f) => f.doc ?? 'doc.htm'),
    reportDate: filings.map((f) => f.report ?? f.date),
  };
}

function buildSubmissions(opts: {
  filings: FilingSpec[];
  files?: Array<{ name: string; filingCount: number; filingFrom: string; filingTo: string }>;
  name?: string;
}): SubmissionsResponse {
  return {
    cik: '0000320193',
    entityType: 'operating',
    exchanges: ['Nasdaq'],
    filings: { recent: block(opts.filings), files: opts.files ?? [] },
    fiscalYearEnd: '0930',
    name: opts.name ?? 'Apple Inc.',
    sic: '3571',
    sicDescription: 'Electronic Computers',
    tickers: ['AAPL'],
  };
}

const mockApi = {
  resolveCik: vi.fn(),
  getSubmissions: vi.fn(),
  fetchArchivePage: vi.fn(),
  getAllEntries: vi.fn(),
};

const RECENT_FILINGS: FilingSpec[] = [
  { accession: '0000320193-26-000011', date: '2026-04-30', items: '2.02,9.01' },
  { accession: '0001140361-26-015711', date: '2026-04-20', items: '5.02', report: '2026-04-17' },
  { accession: '0001140361-26-006577', date: '2026-02-24', items: '5.07,9.01' },
  { accession: '0000320193-26-000005', date: '2026-01-29', items: '2.02,9.01' },
  { accession: '0000320193-25-000100', date: '2025-11-03', items: '8.01', form: '8-K/A' },
  { accession: '0000320193-25-000090', date: '2025-10-30', form: '10-Q', items: '' },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCanvasBridge).mockReturnValue(undefined as never);
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
  mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings: RECENT_FILINGS }));
  mockApi.getAllEntries.mockResolvedValue([]);
});

describe('getMaterialEventsTool', () => {
  it('returns 8-K filings with items decoded, excluding other forms', async () => {
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL' });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.cik).toBe('0000320193');
    expect(result.total_8k_scanned).toBe(5);
    expect(result.filings.map((f) => f.form)).toEqual(['8-K', '8-K', '8-K', '8-K', '8-K/A']);
    expect(result.filings[0]?.items).toEqual([
      { code: '2.02', label: 'Results of Operations and Financial Condition', regime: 'current' },
      { code: '9.01', label: 'Financial Statements and Exhibits', regime: 'current' },
    ]);
  });

  it('counts item codes across the scanned window before the filter', async () => {
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL' });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.item_distribution).toEqual({
      '2.02': 2,
      '9.01': 3,
      '5.02': 1,
      '5.07': 1,
      '8.01': 1,
    });
  });

  it('keeps a filing reporting any of the requested items', async () => {
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['2.02', '5.02'] });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.items_filter).toEqual(['2.02', '5.02']);
    expect(result.total_matched).toBe(3);
    expect(result.total_8k_scanned).toBe(5);
    expect(result.filings.map((f) => f.accession_number)).toEqual([
      '0000320193-26-000011',
      '0001140361-26-015711',
      '0000320193-26-000005',
    ]);
  });

  it('decodes pre-2004 filings against the legacy regime', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          { accession: '0000320193-98-000010', date: '1998-12-23', items: '1', doc: '' },
          { accession: '0000320193-97-000012', date: '1997-07-28', items: '4', doc: '' },
        ],
      }),
    );
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL' });
    const result = await getMaterialEventsTool.handler(input, ctx);

    // Legacy 1 is a control change, not the current 1.01 material agreement, and
    // legacy 4 is the auditor change that the current regime numbers 4.01.
    expect(result.filings[0]?.items).toEqual([
      { code: '1', label: 'Changes in Control of Registrant', regime: 'legacy' },
    ]);
    expect(result.filings[1]?.items).toEqual([
      { code: '4', label: "Changes in Registrant's Certifying Accountant", regime: 'legacy' },
    ]);
    // EDGAR records no primary document for filings this old.
    expect(result.filings[0]?.primary_document).toBeUndefined();
  });

  it('never matches a legacy filing with a dotted filter', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [{ accession: '0001104659-04-019574', date: '2004-07-14', items: '12,7' }],
      }),
    );
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['2.02'] });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.total_matched).toBe(0);
    expect(result.total_8k_scanned).toBe(1);
  });

  it('spans the 2004 changeover when both regimes are in the filter', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          { accession: '0000320193-04-000200', date: '2004-10-13', items: '2.02,9.01' },
          { accession: '0001104659-04-019574', date: '2004-07-14', items: '12,7' },
          { accession: '0000320193-04-000050', date: '2004-05-01', items: '5,7' },
        ],
      }),
    );
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['2.02', '12'] });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.filings.map((f) => f.accession_number)).toEqual([
      '0000320193-04-000200',
      '0001104659-04-019574',
    ]);
    expect(result.filings[1]?.items[0]?.regime).toBe('legacy');
  });

  it.each([
    // Costco's 8-Ks of 2004 and 2005: results filed as item 12, then as 2.02.
    [
      ['2.02'],
      '1 more of the 8-Ks scanned reports the same kind of event under its number across the 2004-08-23 renumbering; add "12" to items to include it.',
    ],
    [
      ['12', '5'],
      '2 more of the 8-Ks scanned report the same kind of event under its number across the 2004-08-23 renumbering; add "2.02", "8.01" to items to include them.',
    ],
    [['2.02', '12'], undefined],
    // Non-reliance on earlier financials had no item before the renumbering.
    [['4.02', '1.01'], undefined],
  ])(
    'names what an items filter of %j passes over in the other numbering',
    async (items, notice) => {
      mockApi.getSubmissions.mockResolvedValue(
        buildSubmissions({
          filings: [
            { accession: '0001193125-05-111111', date: '2005-04-07', items: '1.01,8.01' },
            { accession: '0001193125-05-040237', date: '2005-03-02', items: '2.02,9.01' },
            { accession: '0000909832-04-000010', date: '2004-05-27', items: '12' },
            { accession: '0000909832-04-000004', date: '2004-02-12', items: '5,7' },
          ],
        }),
      );

      const result = await runToolContract(getMaterialEventsTool, { company: 'COST', items });

      expect(bag(result.structuredContent).notice).toBe(notice);
      if (notice) expect(allText(result)).toContain(notice);
    },
  );

  it('pages into the archive for a date window older than the recent block', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: RECENT_FILINGS,
        files: [
          {
            name: 'CIK0000320193-submissions-001.json',
            filingCount: 1236,
            filingFrom: '1994-01-26',
            filingTo: '2015-05-27',
          },
        ],
      }),
    );
    mockApi.fetchArchivePage.mockResolvedValue(
      block([{ accession: '0000320193-96-000006', date: '1996-04-12', items: '1' }]),
    );

    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({
      company: 'AAPL',
      filed_after: '1996-01-01',
      filed_before: '1999-12-31',
    });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(mockApi.fetchArchivePage).toHaveBeenCalledWith(
      'CIK0000320193-submissions-001.json',
      expect.any(CallScope),
    );
    // The scope carries the caller's own signal, so a cancel reaches SEC (#179).
    expect(mockApi.fetchArchivePage.mock.calls[0]?.[1].signal).toBe(ctx.signal);
    expect(result.total_matched).toBe(1);
    expect(result.history_scanned_through).toBe('1994-01-26');
  });

  it('stops the archive scan at the page cap and flags the dataframe truncated', async () => {
    const files = Array.from({ length: 14 }, (_, i) => ({
      name: `CIK0000320193-submissions-${String(i + 1).padStart(3, '0')}.json`,
      filingCount: 100,
      filingFrom: `19${80 + i}-01-01`,
      filingTo: `19${80 + i}-12-31`,
    }));
    mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings: [], files }));
    mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
      block([
        { accession: `${name}-a`, date: '1990-01-01', items: '5' },
        { accession: `${name}-b`, date: '1990-02-01', items: '5' },
      ]),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({
      company: 'AAPL',
      filed_after: '1980-01-01',
      filed_before: '1995-12-31',
      limit: 5,
    });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
    expect(result.total_matched).toBe(20);
    expect(result.dataset?.truncated).toBe(true);
  });

  it('reports an empty date window as having no 8-K filings at all', async () => {
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({
      company: 'AAPL',
      filed_after: '2000-01-01',
      filed_before: '2000-12-31',
    });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.total_8k_scanned).toBe(0);
    expect(result.total_matched).toBe(0);
    expect(getEnrichment(ctx).notice).toContain('filed no 8-K between 2000-01-01 and 2000-12-31');
  });

  it('separates an items filter that excluded everything from an empty window', async () => {
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['4.02'] });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.total_8k_scanned).toBe(5);
    expect(result.total_matched).toBe(0);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('none reporting items [4.02]');
    // Echoing what IS present is the difference between "widen the window" and
    // "pick a different item".
    expect(notice).toContain(
      'Items actually reported in this window: 2.02, 5.02, 5.07, 8.01, 9.01',
    );
  });

  it('materializes the full filtered set with item codes on every row', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL', limit: 2 });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.filings).toHaveLength(2);
    expect(result.dataset?.row_count).toBe(5);
    const rows = bridge.registerDataframe.mock.calls[0]?.[1].rows;
    expect(rows?.[0]).toMatchObject({
      accession_number: '0000320193-26-000011',
      item_codes: '2.02,9.01',
      item_labels:
        'Results of Operations and Financial Condition | Financial Statements and Exhibits',
      item_regime: 'current',
    });
    expect(getEnrichment(ctx).truncated).toBe(true);
    // The rows past the inline cap are only reachable through the dataframe (#104).
    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('df_TEST0_TEST1');
    expect(notice).toContain('secedgar_dataframe_describe');
    expect(notice).toContain('secedgar_dataframe_query');
    expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
  });

  it('promises no dataframe pointer when the canvas is unavailable (#104)', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'AAPL', limit: 2 });
    const result = await getMaterialEventsTool.handler(input, ctx);

    expect(result.dataset).toBeUndefined();
    const notice = String(getEnrichment(ctx).notice);
    expect(getEnrichment(ctx).truncated).toBe(true);
    expect(notice).not.toContain('secedgar_dataframe_describe');
    expect(notice).toContain('Narrow the date range');
  });

  it('fails with suggestions when the company does not resolve', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'Nonexistent Co' });

    await expect(getMaterialEventsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });
  });

  it('fails on an ambiguous company rather than picking one', async () => {
    mockApi.resolveCik.mockResolvedValue([
      { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' },
      { cik: '0001604778', name: 'Apple Hospitality REIT', ticker: 'APLE' },
    ]);
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: 'Apple' });

    await expect(getMaterialEventsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'ambiguous_company' },
    });
  });

  it('converts a bare-CIK submissions 404 into a no-match', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '9999999999' });
    mockApi.getSubmissions.mockRejectedValue(notFound('not found'));
    const ctx = createMockContext({ errors: getMaterialEventsTool.errors });
    const input = getMaterialEventsTool.input.parse({ company: '9999999999' });

    await expect(getMaterialEventsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_match' },
    });
  });

  it('rejects unknown item codes and out-of-range inputs at the schema', () => {
    expect(() => getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['2.99'] })).toThrow();
    expect(() => getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['13'] })).toThrow();
    expect(() =>
      getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['earnings'] }),
    ).toThrow();
    expect(() =>
      getMaterialEventsTool.input.parse({ company: 'AAPL', filed_after: '04/30/2026' }),
    ).toThrow();
    // Above the 1000 rejection bound; 101 through 1000 is served at the 100 cap (#197).
    expect(() => getMaterialEventsTool.input.parse({ company: 'AAPL', limit: 1001 })).toThrow();
    expect(() => getMaterialEventsTool.input.parse({ company: '  ' })).toThrow();
    expect(
      getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['2.02', '12'] }).items,
    ).toEqual(['2.02', '12']);
  });

  it('renders decoded items and the distribution into format()', () => {
    const text = getMaterialEventsTool.format?.({
      cik: '0000320193',
      company_name: 'Apple Inc.',
      items_filter: ['2.02'],
      total_matched: 1,
      total_8k_scanned: 5,
      item_distribution: { '2.02': 2, '9.01': 3 },
      history_scanned_through: '2015-06-10',
      filings: [
        {
          accession_number: '0000320193-26-000011',
          form: '8-K',
          filing_date: '2026-04-30',
          report_date: '2026-04-30',
          primary_document: 'aapl-20260430.htm',
          description: '8-K',
          items: [
            {
              code: '2.02',
              label: 'Results of Operations and Financial Condition',
              regime: 'current',
            },
          ],
        },
      ],
      dataset: undefined,
    })?.[0];

    const rendered = text?.type === 'text' ? text.text : '';
    expect(rendered).toContain('2.02 Results of Operations and Financial Condition [current]');
    expect(rendered).toContain('Item distribution across the scanned window: 2.02: 2, 9.01: 3');
    expect(rendered).toContain('History scanned through: 2015-06-10');
  });

  // SEC's strings are not the tool's text: content[] escapes them, so a CommonMark
  // parse reads back each structuredContent value (#221).
  it('reads back the company name and filing description as structuredContent carries them (#221)', async () => {
    const name = 'ACME *Corp* _x_ [a](b) \\DE\\';
    const description = 'PRESS RELEASE *DRAFT* `v2` &amp; <i>x</i> \\';
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          { accession: '0000320193-26-000011', date: '2026-04-30', items: '2.02', description },
        ],
        name,
      }),
    );

    const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL' });

    expect(result.isError).toBeFalsy();
    const output = getMaterialEventsTool.output.parse(result.structuredContent);
    expect(output.company_name).toBe(name);
    expect(output.filings[0]?.description).toBe(description);
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(`⟨strong⟩8-K material events⟨/strong⟩ — ${name} (CIK 0000320193)\n`);
    expect(text).toContain(
      `⟨strong⟩8-K 2026-04-30⟨/strong⟩ (event: 2026-04-30) — ${description} — doc.htm [0000320193-26-000011]`,
    );
  });
});

/**
 * A name matching several companies fails as ambiguous_company, with get_financials' reason and
 * wording, before any submissions read (#228); the list is cut to 10 with the full count beside
 * it (#229). One company, or none, answers as before.
 */
describe('getMaterialEventsTool — a name matching several companies (#228)', () => {
  const BLUE_OWL = [
    { cik: '0001823945', name: 'BLUE OWL CAPITAL INC.', ticker: 'OWL' },
    { cik: '0001655888', name: 'Blue Owl Capital Corp', ticker: 'OBDC' },
  ];
  const call = (args: Record<string, unknown>) =>
    runToolContract(getMaterialEventsTool, args as never);

  it('fails as ambiguous_company listing both CIKs, reading no submissions', async () => {
    mockApi.resolveCik.mockResolvedValue(BLUE_OWL);

    const result = await call({ company: 'Blue Owl Capital', limit: 1 });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toBe(
      "'Blue Owl Capital' matches multiple companies: 0001823945 BLUE OWL CAPITAL INC. (OWL), 0001655888 Blue Owl Capital Corp (OBDC). Retry with one of these tickers or 10-digit CIKs.",
    );
    expect(error.data).toMatchObject({
      reason: 'ambiguous_company',
      matches: BLUE_OWL,
      total_matches: 2,
      recovery: {
        hint: 'Use a ticker symbol or 10-digit CIK from the matches list for an exact match.',
      },
    });
    expect(readCommonMark(blockText(result.content))).toContain(
      '0001823945 BLUE OWL CAPITAL INC. (OWL), 0001655888 Blue Owl Capital Corp (OBDC).',
    );
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('lists 10 of 15 candidates, with the full count and the Showing sentence', async () => {
    const companies = Array.from({ length: 15 }, (_, i) => ({
      cik: String(i).padStart(10, '0'),
      name: `Blue ${i}`,
      ticker: `B${i}`,
    }));
    mockApi.resolveCik.mockResolvedValue(companies);

    const error = wireError(await call({ company: 'Blue', limit: 1 }));

    expect(error.data).toMatchObject({
      reason: 'ambiguous_company',
      matches: companies.slice(0, 10),
      total_matches: 15,
    });
    expect(error.message).toMatch(
      /, 0000000009 Blue 9 \(B9\)\. Retry with one of these tickers or 10-digit CIKs\. Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK\.$/,
    );
    expect(error.message).not.toContain('Blue 10');
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it.each([
    ['a ticker', 'OWL'],
    ['a CIK', '1823945'],
    ['a name naming one company', 'Blue Owl Capital Inc'],
  ])('answers %s as before', async (_label, company) => {
    mockApi.resolveCik.mockResolvedValue(BLUE_OWL[0]);

    const result = await call({ company, limit: 1 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ cik: '0001823945' });
    expect(mockApi.getSubmissions).toHaveBeenCalledWith('0001823945', expect.any(CallScope));
  });

  it('fails a name matching nothing as no_match, naming near matches', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.getAllEntries.mockResolvedValue(BLUE_OWL);

    const error = wireError(await call({ company: 'Blue Owl Capitol', limit: 1 }));

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('no_match');
    expect(records(error.data.suggestions).map((s) => s.cik)).toContain('0001823945');
  });

  it('declares ambiguous_company as get_financials does, and no multiple_matches', () => {
    const defs = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits: true });
    const errors = (name: string) => defs.find((d) => d.name === name)?.errors ?? [];
    const entry = (name: string) => errors(name).find((e) => e.reason === 'ambiguous_company');

    expect(entry('secedgar_get_material_events')).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
    });
    expect(entry('secedgar_get_material_events')).toEqual(entry('secedgar_get_financials'));
    expect(errors('secedgar_get_material_events').map((e) => e.reason)).not.toContain(
      'multiple_matches',
    );
  });
});

/**
 * A ticker spelling EDGAR does not list, read as one it does (#235): the note reaches both
 * surfaces as `resolvedAs`, and a non-US listing's miss says why, after any near matches. Values
 * are tabled at their own seams; these cases prove the wiring, one per side.
 */
describe('getMaterialEventsTool — ticker readings (#235)', () => {
  const NON_US =
    'The .L suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.';
  const call = (args: Record<string, unknown>) =>
    runToolContract(getMaterialEventsTool, args as never);

  it('carries the reading on both surfaces', async () => {
    const reading = 'AAPL.O read as AAPL (Apple Inc.)';
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000320193',
      name: 'Apple Inc.',
      ticker: 'AAPL',
      reading,
    });

    const result = await call({ company: 'AAPL.O', limit: 1 });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(reading);
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${reading}⟩`,
    );
  });

  it('carries no note for a match no reading produced', async () => {
    const result = await call({ company: 'AAPL', limit: 1 });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).not.toHaveProperty('resolvedAs');
    expect(allText(result)).not.toContain('Resolved as');
  });

  it('adds the non-US listing sentence to no_match after its near matches, reading no submissions', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.getAllEntries.mockResolvedValue([
      { cik: '0001823945', name: 'BLUE OWL CAPITAL INC.', ticker: 'OWL' },
    ]);

    const result = await call({ company: 'OWL.L', limit: 1 });

    const error = wireError(result);
    expect(error.message).toBe(
      `No company found for 'OWL.L'. Near matches: BLUE OWL CAPITAL INC. (OWL). ${NON_US}`,
    );
    expect(error.data).toMatchObject({
      reason: 'no_match',
      recovery: {
        hint: 'Use a ticker symbol or 10-digit CIK for an exact match, or find the company with secedgar_company_search.',
      },
    });
    expect(readCommonMark(blockText(result.content))).toContain(NON_US);
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('keeps the message unchanged for any other miss', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const error = wireError(await call({ company: 'XYZNOTREAL', limit: 1 }));

    expect(error.message).toBe("No company found for 'XYZNOTREAL'.");
    expect(error.data).toMatchObject({ reason: 'no_match' });
  });
});

// With no date filter the archive walk runs only to fill `limit`, and stops on the
// page that fills it rather than reading every page up to the cap (#134).
describe('getMaterialEventsTool — under-filled archive walk (#134)', () => {
  /** Fourteen archive pages, newest first, all older than the recent block. */
  const FILES = Array.from({ length: 14 }, (_, i) => ({
    name: `CIK0000320193-submissions-${String(i + 1).padStart(3, '0')}.json`,
    filingCount: 10,
    filingFrom: `${2014 - i}-01-01`,
    filingTo: `${2014 - i}-12-31`,
  }));

  /** Ten 8-Ks per page, dated inside the page's own year. */
  function pageOf(name: string, items = '8.01') {
    const n = Number(name.slice(-8, -5));
    const year = 2014 - (n - 1);
    return block(
      Array.from({ length: 10 }, (_, j) => ({
        accession: `${name}-${j}`,
        date: `${year}-${String(12 - j).padStart(2, '0')}-01`,
        items,
      })),
    );
  }

  beforeEach(() => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: RECENT_FILINGS, files: FILES }),
    );
    mockApi.fetchArchivePage.mockImplementation(async (name: string) => pageOf(name));
  });

  it('stops after the page that fills limit and flags the unread pages truncated', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
    // 5 recent 8-Ks + 10 on page 001 = 15 < 20; page 002 fills it.
    const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL', limit: 20 });

    expect(result.isError).toBeFalsy();
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(2);
    expect(mockApi.fetchArchivePage).toHaveBeenLastCalledWith(
      'CIK0000320193-submissions-002.json',
      expect.any(CallScope),
    );
    expect(result.structuredContent).toMatchObject({
      total_matched: 25,
      history_scanned_through: '2013-01-01',
      dataset: { truncated: true },
    });
    const text = blockText(result.content);
    expect(text).toContain('History scanned through: 2013-01-01');
    expect(text).toContain('truncated — older filings exist beyond the scanned history');
  });

  it('counts only rows passing the items filter toward limit', async () => {
    // Pages 001–003 carry 8.01 only; page 004 onward reports 5.02.
    mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
      pageOf(name, Number(name.slice(-8, -5)) >= 4 ? '5.02' : '8.01'),
    );
    const result = await runToolContract(getMaterialEventsTool, {
      company: 'AAPL',
      items: ['5.02'],
      limit: 11,
    });

    // Recent holds one 5.02; page 004 brings ten more → 11 fills the limit there.
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(4);
    expect(result.structuredContent).toMatchObject({
      total_matched: 11,
      history_scanned_through: '2011-01-01',
    });
  });

  it('reads to the page cap when the history never fills limit', async () => {
    mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
      block([{ accession: `${name}-0`, date: '2000-01-01', items: '8.01' }]),
    );
    const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL', limit: 16 });

    // 5 recent + one per page never reaches 16, so the cap ends the walk at page 010.
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
    expect(result.structuredContent).toMatchObject({
      total_matched: 15,
      history_scanned_through: '2005-01-01',
    });
    // Under-filled with pages 011–014 unread: the depth sentence is the whole notice (#139).
    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toBe(
      'The archive scan stopped after 10 pages, at filings from 2005-01-01; pass filed_before=2005-01-01, or a filed_after / filed_before window, to reach older 8-K filings.',
    );
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(notice);
  });

  it('is not truncated when the walk exhausts every page before the cap', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: RECENT_FILINGS, files: FILES.slice(0, 3) }),
    );
    mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
      block([
        { accession: `${name}-0`, date: '2000-01-01', items: '8.01' },
        { accession: `${name}-1`, date: '2000-01-01', items: '8.01' },
      ]),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
    const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL', limit: 10 });

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({
      total_matched: 11,
      dataset: { truncated: false },
    });
  });

  it('sends no archive request when the recent block already fills limit', async () => {
    const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL', limit: 5 });

    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      total_matched: 5,
      history_scanned_through: '2025-10-30',
    });
  });

  it('flags a dataframe built from the recent block alone truncated while pages go unread', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
    const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL', limit: 4 });

    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      total_matched: 5,
      dataset: { row_count: 5, truncated: true },
    });
  });

  it('sends no archive request for a window starting on or after the recent block’s oldest date', async () => {
    const result = await runToolContract(getMaterialEventsTool, {
      company: 'AAPL',
      filed_after: '2025-10-30',
      limit: 50,
    });

    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ total_matched: 5 });
  });

  it('keeps reading every page overlapping a date window, past a filled limit', async () => {
    const result = await runToolContract(getMaterialEventsTool, {
      company: 'AAPL',
      filed_after: '2010-01-01',
      filed_before: '2012-12-31',
      limit: 5,
    });

    // Pages 003–005 cover 2010–2012, and 002 (from 2013-01-01) and 006 (to 2009-12-31)
    // sit a day outside it, kept for manifest drift (#137). A date window reads all five
    // though limit fills early, and the out-of-window rows are filtered out.
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(5);
    expect(result.structuredContent).toMatchObject({
      total_matched: 30,
      history_scanned_through: '2009-01-01',
    });
  });

  // The walk's entry test counts the same rows as its stop test — rows passing the
  // items filter — and an under-filled result with pages left unread says how far the
  // scan reached (#139).
  describe('items-filtered entry and depth notice (#139)', () => {
    const notice = (result: { structuredContent?: unknown }) =>
      String((result.structuredContent as { notice?: string }).notice);

    it('sends no archive request when the recent rows passing the filter fill limit', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      // Recent holds two 2.02 filings; limit 1 is filled before any page.
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        items: ['2.02'],
        limit: 1,
      });

      expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        total_matched: 2,
        history_scanned_through: '2025-10-30',
        dataset: { row_count: 2, truncated: true },
      });
    });

    it('walks the archive when recent holds limit 8-Ks but fewer pass the filter', async () => {
      // Page 001 carries 8.01 only; page 002 onward reports 5.02.
      mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
        pageOf(name, Number(name.slice(-8, -5)) >= 2 ? '5.02' : '8.01'),
      );
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      // Five recent 8-Ks meet limit 5, but only one is a 5.02.
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        items: ['5.02'],
        limit: 5,
      });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(2);
      expect(mockApi.fetchArchivePage).toHaveBeenLastCalledWith(
        'CIK0000320193-submissions-002.json',
        expect.any(CallScope),
      );
      expect(result.structuredContent).toMatchObject({
        total_matched: 11,
        total_8k_scanned: 25,
        history_scanned_through: '2013-01-01',
        dataset: { row_count: 11, truncated: true },
      });
      expect((result.structuredContent as { filings: unknown[] }).filings).toHaveLength(5);
      expect(notice(result)).not.toContain('archive scan stopped');
    });

    it('appends the depth sentence to the item-filter notice when the cap ends a zero-match walk', async () => {
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        items: ['4.02'],
        limit: 5,
      });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      expect(result.structuredContent).toMatchObject({
        total_matched: 0,
        total_8k_scanned: 105,
        history_scanned_through: '2005-01-01',
      });
      const text = notice(result);
      expect(text).toMatch(
        /^105 8-K filings found in the scanned history, none reporting items \[4\.02\]\. /,
      );
      expect(text).toContain('Items actually reported in this window: 2.02, 5.02, 5.07, 8.01');
      expect(text).toMatch(
        / The archive scan stopped after 10 pages, at filings from 2005-01-01; pass filed_before=2005-01-01, or a filed_after \/ filed_before window, to reach older 8-K filings\.$/,
      );
      // The content[] trailer carries the same notice for content-only clients.
      expect(result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')).toContain(
        text,
      );
    });

    it('emits the depth sentence alone when the cap ends an under-filled filtered walk', async () => {
      // One 5.02 and one 8.01 per page: 1 recent + 10 pages = 11 matches, short of 20.
      mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
        block([
          { accession: `${name}-0`, date: '2000-01-02', items: '5.02' },
          { accession: `${name}-1`, date: '2000-01-01', items: '8.01' },
        ]),
      );
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        items: ['5.02'],
        limit: 20,
      });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      expect(result.structuredContent).toMatchObject({ total_matched: 11 });
      expect(notice(result)).toBe(
        'The archive scan stopped after 10 pages, at filings from 2005-01-01; pass filed_before=2005-01-01, or a filed_after / filed_before window, to reach older 8-K filings.',
      );
    });

    it('words the depth sentence for a dated call to narrow the window', async () => {
      mockApi.fetchArchivePage.mockImplementation(async (name: string) => {
        const year = 2014 - (Number(name.slice(-8, -5)) - 1);
        return block([{ accession: `${name}-0`, date: `${year}-06-01`, items: '8.01' }]);
      });
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        filed_after: '1990-01-01',
        filed_before: '2014-12-31',
        limit: 20,
      });

      // All fourteen pages overlap the window; the cap reads ten, one 8-K each. The
      // newest-first walk reaches older filings only through an earlier upper bound,
      // so the sentence names it — a later filed_after would re-read the same pages.
      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      expect(result.structuredContent).toMatchObject({ total_matched: 10 });
      expect(notice(result)).toBe(
        'The archive scan stopped after 10 pages, at filings from 2005-01-01; narrow the window with filed_before=2005-01-01 to reach older ones.',
      );
    });

    it('appends the depth sentence to the empty-window notice, claiming only the span scanned', async () => {
      mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
        block([{ accession: `${name}-0`, date: '2000-01-01', form: '10-Q' }]),
      );
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        filed_after: '1990-01-01',
        filed_before: '2014-12-31',
      });

      // Pages 011–014 overlap the window unread, so "no 8-K in the window" is unproven
      // and widening the range would reach nothing further.
      expect(result.structuredContent).toMatchObject({ total_8k_scanned: 0 });
      expect(notice(result)).toBe(
        'Apple Inc. filed no 8-K between 1990-01-01 and 2014-12-31 as far back as the scan reached. The archive scan stopped after 10 pages, at filings from 2005-01-01; narrow the window with filed_before=2005-01-01 to reach older ones. List every form type with secedgar_company_search.',
      );
    });

    it('drops the widen-the-range advice from an undated empty result the cap cut short', async () => {
      mockApi.getSubmissions.mockResolvedValue(
        buildSubmissions({
          filings: [{ accession: '0000320193-25-000090', date: '2025-10-30', form: '10-Q' }],
          files: FILES,
        }),
      );
      mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
        block([{ accession: `${name}-0`, date: '2000-01-01', form: '10-Q' }]),
      );
      const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL' });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      expect(result.structuredContent).toMatchObject({ total_8k_scanned: 0 });
      expect(notice(result)).toBe(
        'Apple Inc. filed no 8-K in the scanned history. The archive scan stopped after 10 pages, at filings from 2005-01-01; pass filed_before=2005-01-01, or a filed_after / filed_before window, to reach older 8-K filings. List every form type with secedgar_company_search.',
      );
    });

    it('composes the depth sentence with inline/dataframe guidance when a dated call exceeds limit at the 10-page cap (#300)', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        filed_after: '1990-01-01',
        filed_before: '2014-12-31',
        limit: 5,
      });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      expect(result.structuredContent).toMatchObject({
        total_matched: 100,
        history_scanned_through: '2005-01-01',
        older_filings_unexamined: true,
        truncated: true,
        dataset: { row_count: 100, truncated: true },
      });
      const text = notice(result);
      expect(text).toContain('df_TEST0_TEST1');
      expect(text).toContain(
        'The archive scan stopped after 10 pages, at filings from 2005-01-01; narrow the window with filed_before=2005-01-01 to reach older ones.',
      );
      const rendered = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(rendered).toContain('filed_before=2005-01-01');
    });

    it('composes the depth sentence with inline guidance when canvas is unavailable and a dated call exceeds limit at the 10-page cap (#300)', async () => {
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        filed_after: '1990-01-01',
        filed_before: '2014-12-31',
        limit: 5,
      });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      expect(result.structuredContent).toMatchObject({
        total_matched: 100,
        truncated: true,
        shown: 5,
        cap: 5,
      });
      expect(notice(result)).toBe(
        'Narrow the date range or the items filter to see the rest. The archive scan stopped after 10 pages, at filings from 2005-01-01; narrow the window with filed_before=2005-01-01 to reach older ones.',
      );
    });

    it('emits the depth sentence when a dated call matches exactly limit at the 10-page cap (#300)', async () => {
      mockApi.fetchArchivePage.mockImplementation(async (name: string) => {
        const year = 2014 - (Number(name.slice(-8, -5)) - 1);
        return block([{ accession: `${name}-0`, date: `${year}-06-01`, items: '8.01' }]);
      });
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        filed_after: '1990-01-01',
        filed_before: '2014-12-31',
        limit: 10,
      });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      expect(result.structuredContent).toMatchObject({
        total_matched: 10,
        history_scanned_through: '2005-01-01',
        older_filings_unexamined: true,
      });
      expect(notice(result)).toBe(
        'The archive scan stopped after 10 pages, at filings from 2005-01-01; narrow the window with filed_before=2005-01-01 to reach older ones.',
      );
    });
  });

  /**
   * older_filings_unexamined on both surfaces, in both states, for each way the scan ends.
   * The walk's own signal is tabled in tests/services/edgar/submissions-archive.test.ts (#248).
   */
  describe('older filings left unexamined (#248)', () => {
    /** Apple-shaped: one archive page back to its first filing. */
    const ONLY_PAGE = [
      {
        name: 'CIK0000320193-submissions-001.json',
        filingCount: 1236,
        filingFrom: '1994-01-26',
        filingTo: '2015-05-27',
      },
    ];
    const rowsPerPage = (n: number) => async (name: string) =>
      block(
        Array.from({ length: n }, (_, j) => ({
          accession: `${name}-${j}`,
          date: '2000-01-01',
          items: '8.01',
        })),
      );

    it.each([
      [
        'false with no archive pages, for a history short of limit',
        [],
        undefined,
        { company: 'AAPL' },
        0,
        '2025-10-30',
        false,
      ],
      [
        'false once the only archive page is read for an items filter nothing matches',
        ONLY_PAGE,
        undefined,
        { company: 'AAPL', items: ['4.02'] },
        1,
        '1994-01-26',
        false,
      ],
      [
        'false when an undated walk fills limit on the oldest page',
        FILES.slice(0, 3),
        rowsPerPage(2),
        { company: 'AAPL', limit: 10 },
        3,
        '2012-01-01',
        false,
      ],
      [
        'true when the recent window fills limit and no page is read',
        FILES,
        undefined,
        { company: 'AAPL', limit: 5 },
        0,
        '2025-10-30',
        true,
      ],
      [
        'true when an undated walk fills limit before the oldest page',
        FILES,
        undefined,
        { company: 'AAPL', limit: 20 },
        2,
        '2013-01-01',
        true,
      ],
      [
        'true when the 10-page cap leaves older pages unread',
        FILES,
        rowsPerPage(1),
        { company: 'AAPL', limit: 16 },
        10,
        '2005-01-01',
        true,
      ],
      [
        'false when filed_after leaves older pages unselected and every selected page is read (#300)',
        FILES,
        undefined,
        { company: 'AAPL', filed_after: '2010-01-01' },
        6,
        '2009-01-01',
        false,
      ],
      [
        'false when recent covers a bounded window with no archive pages selected (#300)',
        FILES,
        undefined,
        { company: 'AAPL', filed_after: '2026-01-01', filed_before: '2026-01-01' },
        0,
        '2025-10-30',
        false,
      ],
    ] as const)('%s', async (_case, files, page, args, pagesRead, through, older) => {
      mockApi.getSubmissions.mockResolvedValue(
        buildSubmissions({ filings: RECENT_FILINGS, files: [...files] }),
      );
      if (page) mockApi.fetchArchivePage.mockImplementation(page);

      const result = await runToolContract(getMaterialEventsTool, args as never);

      expect(result.isError).toBeFalsy();
      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(pagesRead);
      expect(result.structuredContent).toMatchObject({
        history_scanned_through: through,
        older_filings_unexamined: older,
      });
      expect(blockText(result.content)).toContain(
        `History scanned through: ${through} (${older ? 'older filings not examined' : 'no unexamined filings in range'}).`,
      );
      expect(blockText(result.content)).not.toContain('no older filings on EDGAR');
    });

    it('carries neither field for a filer whose submissions list no filing', async () => {
      mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings: [] }));

      const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
      const structured = bag(result.structuredContent);
      expect(structured.total_8k_scanned).toBe(0);
      expect(structured.history_scanned_through).toBeUndefined();
      expect(structured.older_filings_unexamined).toBeUndefined();
      expect(blockText(result.content)).not.toContain('History scanned through');
    });

    it('format() claims no unexamined filings only for an explicit false', () => {
      const text = blockText(
        getMaterialEventsTool.format!({
          cik: '0000320193',
          company_name: 'Apple Inc.',
          total_matched: 0,
          total_8k_scanned: 0,
          item_distribution: {},
          history_scanned_through: '2001-01-02',
          filings: [],
        }),
      );

      expect(text).toContain('History scanned through: 2001-01-02 (older filings not examined).');
      expect(text).not.toContain('no unexamined filings');
      expect(text).not.toContain('no older filings');
    });
  });
});

// Through the real argument-parsing path, where `inputAliases` is applied (#115).
describe('getMaterialEventsTool parameter names (#115)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getMaterialEventsTool, args as never);

  it.each([
    ['ticker', 'AAPL'],
    ['cik', '320193'],
    ['ticker_or_cik', 'AAPL'],
  ])('accepts %s as an alias of company', async (key, value) => {
    const result = await call({ [key]: value });

    expect(result.isError).toBeFalsy();
    expect(mockApi.resolveCik).toHaveBeenCalledWith(value, expect.any(CallScope));
    expect(result.structuredContent).toMatchObject({ cik: '0000320193', total_8k_scanned: 5 });
    expect(blockText(result.content)).toContain('Apple Inc.');
  });

  it.each([
    ['filed_after', 'filed_before'],
    ['start_date', 'end_date'],
    ['date_from', 'date_to'],
  ])('bounds the filing date with %s / %s, both ends inclusive', async (after, before) => {
    // Both bounds land exactly on a filing date, and both of those filings stay in.
    const result = await call({ company: 'AAPL', [after]: '2026-02-24', [before]: '2026-04-20' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ total_matched: 2 });
    const text = blockText(result.content);
    expect(text).toContain('0001140361-26-015711');
    expect(text).toContain('0001140361-26-006577');
    expect(text).not.toContain('0000320193-26-000011');
  });

  it('still rejects an unrelated unknown key by name', async () => {
    const result = await call({ company: 'AAPL', bogus: true });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('bogus');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  // company_search's name for its filing count (#212).
  it('accepts filing_limit as an alias of limit', async () => {
    const viaLimit = await call({ company: 'AAPL', limit: 2 });
    const viaAlias = await call({ company: 'AAPL', filing_limit: 2 });

    expect(viaAlias.isError).toBeFalsy();
    expect(viaAlias).toEqual(viaLimit);
    expect(viaAlias.structuredContent).toMatchObject({ shown: 2, cap: 2 });
  });
});

// Wiring only, in both clamp modes: the calendar and window rules are tabled in
// tests/mcp-server/tools/filing-dates.test.ts (#272).
describe('getMaterialEventsTool — impossible dates and inverted windows (#272)', () => {
  const modes = [
    ['clamps on', getMaterialEventsTool],
    ['clamps off', createGetMaterialEventsTool({ clampOversizedLimits: false })],
  ] as const;

  it.each(modes)(
    '%s: fails an impossible date sent as start_date, naming filed_after, before any request',
    async (_mode, definition) => {
      const result = await runToolContract(definition, {
        company: 'AAPL',
        start_date: '2026-02-30',
      } as never);

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      const text = blockText(result.content);
      expect(text).toContain('filed_after: 2026-02-30 is not a calendar date');
      expect(text).toContain('start_date');
      expect(mockApi.resolveCik).not.toHaveBeenCalled();
      expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    },
  );

  it.each(modes)(
    '%s: fails filed_after later than filed_before with one issue naming both',
    async (_mode, definition) => {
      const result = await runToolContract(definition, {
        company: 'AAPL',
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
      expect(mockApi.resolveCik).not.toHaveBeenCalled();
    },
  );

  it('answers equal bounds', async () => {
    const result = await runToolContract(getMaterialEventsTool, {
      company: 'AAPL',
      filed_after: '2026-04-20',
      filed_before: '2026-04-20',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ total_matched: 1 });
  });
});

// Wiring only: the archive walk's entry and stop tests, the staging test, and the page
// take the applied limit when the switch is on. The mechanism itself is tabled in
// tests/mcp-server/tools/limit-clamp.test.ts (#197).
describe('getMaterialEventsTool — limit above the 100 cap (#197)', () => {
  /** `n` 8-Ks, one a day, newest first from 2026-09-30. */
  const recent = (n: number): FilingSpec[] =>
    Array.from({ length: n }, (_, i) => ({
      accession: `0000320193-26-${String(i).padStart(6, '0')}`,
      date: new Date(Date.UTC(2026, 8, 30 - i)).toISOString().slice(0, 10),
      items: '8.01',
    }));
  const FILES = [1, 2].map((n) => ({
    name: `CIK0000320193-submissions-00${n}.json`,
    filingCount: 10,
    filingFrom: `${2015 - n}-01-01`,
    filingTo: `${2015 - n}-12-31`,
  }));

  beforeEach(() => {
    mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
      block(
        Array.from({ length: 10 }, (_, j) => ({
          accession: `${name}-${j}`,
          date: `2014-${String(12 - j).padStart(2, '0')}-01`,
          items: '8.01',
        })),
      ),
    );
  });

  /** The calls at 100 and at 101: both surfaces, and the archive pages each read. */
  const atCapAndAbove = async () => {
    const run = async (limit: number) => {
      mockApi.fetchArchivePage.mockClear();
      const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL', limit });
      return { result, pagesRead: mockApi.fetchArchivePage.mock.calls.map(([name]) => name) };
    };
    return { at100: await run(100), at101: await run(101) };
  };

  it('stops the archive walk at 100 when asked for 101', async () => {
    // The recent block holds exactly 100 8-Ks: 100 fills the limit, 101 would walk the archive.
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: recent(100), files: FILES }),
    );
    const { at100, at101 } = await atCapAndAbove();

    expect(at100.pagesRead).toEqual([]);
    expect(at101).toEqual(at100);
    expect(at101.result.structuredContent).toMatchObject({
      total_matched: 100,
      history_scanned_through: '2026-06-23',
    });
  });

  it('stops the archive walk on the page that fills 100 when asked for 101', async () => {
    // 90 recent 8-Ks: the first archive page fills 100, 101 would read the second.
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: recent(90), files: FILES }),
    );
    const { at100, at101 } = await atCapAndAbove();

    expect(at100.pagesRead).toEqual(['CIK0000320193-submissions-001.json']);
    expect(at101).toEqual(at100);
    expect(at101.result.structuredContent).toMatchObject({
      total_matched: 100,
      // The first archive file's filingFrom: the walk stopped there.
      history_scanned_through: '2014-01-01',
    });
  });

  it('stages the same dataframe and shows 100 with cap 100 at 101', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    // 101 8-Ks: more than the applied 100 stages and truncates, more than a requested 101
    // would not.
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: recent(101), files: FILES }),
    );
    const { at100, at101 } = await atCapAndAbove();

    expect(bridge.registerDataframe).toHaveBeenCalledTimes(2);
    expect(bridge.registerDataframe.mock.calls[1]?.[1]).toEqual(
      bridge.registerDataframe.mock.calls[0]?.[1],
    );
    expect(at101).toEqual(at100);
    expect(at101.result.structuredContent).toMatchObject({
      truncated: true,
      shown: 100,
      cap: 100,
      dataset: { row_count: 101 },
    });
    expect((at101.result.structuredContent as { filings: unknown[] }).filings).toHaveLength(100);
  });

  it('advertises 1000 as the maximum with the switch on and 100 with it off, which rejects 101', async () => {
    const maximum = (clampOversizedLimits: boolean) => {
      const def = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits }).find(
        (d) => d.name === 'secedgar_get_material_events',
      );
      return (z.toJSONSchema(def!.input, { io: 'input' }) as any).properties.limit.maximum;
    };
    expect(maximum(true)).toBe(1000);
    expect(maximum(false)).toBe(100);

    const off = createGetMaterialEventsTool({ clampOversizedLimits: false });
    const rejected = await runToolContract(off, { company: 'AAPL', limit: 101 });
    expect(rejected.isError).toBe(true);
    expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });
});

/**
 * A foreign private issuer reports current events on Form 6-K. When no 8-K turns up, the
 * notice reads by how far the scan reached, and counts the 6-K and 6-K/A rows of the
 * blocks the call already read — inside any window — naming a secedgar_search_filings
 * call that lists them (#274).
 */
describe('getMaterialEventsTool — a filer with no 8-K (#274)', () => {
  const TSM = {
    cik: '0001046179',
    name: 'TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD',
    ticker: 'TSM',
  };
  const notice = (result: { structuredContent?: unknown }) =>
    String(bag(result.structuredContent).notice);
  const searchCall = (window: Record<string, string> = {}) =>
    JSON.stringify({ query: 'cik:0001046179', forms: ['6-K'], ...window });
  /** The JSON argument objects content[] shows as code. */
  const jsonSpans = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    codeSpansIn(allText(result)).filter((span) => span.startsWith('{'));

  /** Current reports on 6-K and 6-K/A, the annual report on 20-F; no 8-K anywhere. */
  const RECENT_6K: FilingSpec[] = [
    { accession: '0001046179-26-000100', date: '2026-11-25', form: '6-K' },
    { accession: '0001046179-26-000090', date: '2026-10-22', form: '6-K' },
    { accession: '0001046179-26-000085', date: '2026-10-09', form: '6-K/A' },
    { accession: '0001046179-26-000080', date: '2026-10-01', form: '6-K' },
    { accession: '0001046179-26-000070', date: '2026-09-30', form: '6-K' },
    { accession: '0001046179-26-000040', date: '2026-04-16', form: '20-F' },
  ];
  const ONLY_PAGE = [
    {
      name: 'CIK0001046179-submissions-001.json',
      filingCount: 823,
      filingFrom: '1998-02-11',
      filingTo: '2015-04-08',
    },
  ];
  const PAGE_001 = block([
    { accession: '0001046179-15-000020', date: '2015-03-25', form: '6-K' },
    { accession: '0001046179-10-000011', date: '2010-06-01', form: '6-K/A' },
    { accession: '0001046179-02-000030', date: '2002-06-28', form: '20-F' },
    { accession: '0001046179-02-000001', date: '2002-01-25', form: '6-K' },
    { accession: '0000950103-98-000100', date: '1998-02-11', form: 'F-1' },
  ]);

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue(TSM);
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: RECENT_6K, files: ONLY_PAGE, name: TSM.name }),
    );
    mockApi.fetchArchivePage.mockResolvedValue(PAGE_001);
  });

  it('counts every 6-K of the history it read to the first filing, with no widen advice', async () => {
    const result = await runToolContract(getMaterialEventsTool, { company: 'TSM', limit: 5 });

    expect(result.isError).toBeFalsy();
    // The count comes from the blocks the scan read anyway: no added request.
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      total_8k_scanned: 0,
      history_scanned_through: '1998-02-11',
      older_filings_unexamined: false,
    });
    const call = searchCall();
    expect(notice(result)).toBe(
      `TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD filed no 8-K in its EDGAR history, read back to its first filing on 1998-02-11. It filed 8 Form 6-K reports in that history, the newest on 2026-11-25; list them with secedgar_search_filings \`${call}\`.`,
    );
    // content[] shows the call as code a client reads back as the JSON arguments.
    expect(allText(result)).toContain(notice(result));
    expect(jsonSpans(result)).toEqual([call]);
    expect(searchFilingsTool.input.parse(JSON.parse(call))).toMatchObject({
      query: 'cik:0001046179',
      forms: ['6-K'],
    });
  });

  it('counts only the 6-Ks inside a window, naming the window in the call', async () => {
    const window = { filed_after: '2026-10-01', filed_before: '2026-10-31' };
    const result = await runToolContract(getMaterialEventsTool, { company: 'TSM', ...window });

    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    const call = searchCall(window);
    expect(notice(result)).toBe(
      `TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD filed no 8-K between 2026-10-01 and 2026-10-31. It filed 3 Form 6-K reports in that window, the newest on 2026-10-22; list them with secedgar_search_filings \`${call}\`.`,
    );
    expect(jsonSpans(result)).toEqual([call]);
  });

  it('carries a lone bound into the call as given', async () => {
    const result = await runToolContract(getMaterialEventsTool, {
      company: 'TSM',
      filed_after: '2026-10-01',
    });

    expect(notice(result)).toBe(
      `TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD filed no 8-K on or after 2026-10-01. It filed 4 Form 6-K reports in that window, the newest on 2026-11-25; list them with secedgar_search_filings \`${searchCall({ filed_after: '2026-10-01' })}\`.`,
    );
  });

  it('counts the 6-Ks of archive pages a window reaches', async () => {
    const window = { filed_after: '2002-01-01', filed_before: '2015-12-31' };
    const result = await runToolContract(getMaterialEventsTool, { company: 'TSM', ...window });

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(1);
    expect(notice(result)).toBe(
      `TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD filed no 8-K between 2002-01-01 and 2015-12-31. It filed 3 Form 6-K reports in that window, the newest on 2015-03-25; list them with secedgar_search_filings \`${searchCall(window)}\`.`,
    );
  });

  it('words a single 6-K in the singular', async () => {
    const window = { filed_after: '2026-11-01', filed_before: '2026-11-30' };
    const result = await runToolContract(getMaterialEventsTool, { company: 'TSM', ...window });

    expect(notice(result)).toBe(
      `TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD filed no 8-K between 2026-11-01 and 2026-11-30. It filed 1 Form 6-K report in that window, on 2026-11-25; list it with secedgar_search_filings \`${searchCall(window)}\`.`,
    );
  });

  describe('a scan the archive page cap cut short', () => {
    /** Fourteen archive pages, each holding one 6-K and one 20-F. */
    const FILES = Array.from({ length: 14 }, (_, i) => ({
      name: `CIK0001046179-submissions-${String(i + 1).padStart(3, '0')}.json`,
      filingCount: 2,
      filingFrom: `${2014 - i}-01-01`,
      filingTo: `${2014 - i}-12-31`,
    }));

    beforeEach(() => {
      mockApi.getSubmissions.mockResolvedValue(
        buildSubmissions({ filings: RECENT_6K, files: FILES, name: TSM.name }),
      );
      mockApi.fetchArchivePage.mockImplementation(async (name: string) => {
        const year = 2014 - (Number(name.slice(-8, -5)) - 1);
        return block([
          { accession: `${name}-0`, date: `${year}-06-01`, form: '6-K' },
          { accession: `${name}-1`, date: `${year}-03-01`, form: '20-F' },
        ]);
      });
    });

    it('keeps the depth sentence and counts only the rows of the pages read', async () => {
      const result = await runToolContract(getMaterialEventsTool, { company: 'TSM' });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      // Five recent 6-Ks and one on each of the ten pages read; pages 011–014 go uncounted.
      expect(notice(result)).toBe(
        `TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD filed no 8-K in the scanned history. The archive scan stopped after 10 pages, at filings from 2005-01-01; pass filed_before=2005-01-01, or a filed_after / filed_before window, to reach older 8-K filings. It filed 15 Form 6-K reports in the filings read, the newest on 2026-11-25; list them with secedgar_search_filings \`${searchCall()}\`.`,
      );
    });

    it('carries a dated call’s window into the search call', async () => {
      const window = { filed_after: '1990-01-01', filed_before: '2026-10-15' };
      const result = await runToolContract(getMaterialEventsTool, { company: 'TSM', ...window });

      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      expect(notice(result)).toBe(
        `TAIWAN SEMICONDUCTOR MANUFACTURING CO LTD filed no 8-K between 1990-01-01 and 2026-10-15 as far back as the scan reached. The archive scan stopped after 10 pages, at filings from 2005-01-01; narrow the window with filed_before=2005-01-01 to reach older ones. It filed 13 Form 6-K reports in the filings read, the newest on 2026-10-09; list them with secedgar_search_filings \`${searchCall(window)}\`.`,
      );
    });
  });

  describe('a filer with no 6-K either', () => {
    const DOMESTIC: FilingSpec[] = [
      { accession: '0000320193-25-000090', date: '2025-10-30', form: '10-Q' },
      { accession: '0000320193-25-000070', date: '2025-08-01', form: '10-Q' },
    ];

    beforeEach(() => {
      mockApi.resolveCik.mockResolvedValue({
        cik: '0000320193',
        name: 'Apple Inc.',
        ticker: 'AAPL',
      });
    });

    it('says the history was read to its first filing, pointing to company_search', async () => {
      mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings: DOMESTIC }));
      const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL' });

      expect(notice(result)).toBe(
        'Apple Inc. filed no 8-K in its EDGAR history, read back to its first filing on 2025-08-01. List every form type with secedgar_company_search.',
      );
      expect(jsonSpans(result)).toEqual([]);
    });

    it('keeps the widen advice for a window', async () => {
      mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings: DOMESTIC }));
      const result = await runToolContract(getMaterialEventsTool, {
        company: 'AAPL',
        filed_after: '2026-11-10',
        filed_before: '2026-11-30',
      });

      expect(notice(result)).toBe(
        'Apple Inc. filed no 8-K between 2026-11-10 and 2026-11-30. Widen the date range, or list every form type with secedgar_company_search.',
      );
    });

    it('says EDGAR lists no filing for a filer with none', async () => {
      mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings: [] }));
      const result = await runToolContract(getMaterialEventsTool, { company: 'AAPL' });

      expect(notice(result)).toBe('Apple Inc. has no filings on EDGAR.');
    });
  });

  it('leaves a result holding any 8-K unchanged, 6-Ks or not', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          ...RECENT_6K,
          { accession: '0001046179-25-000001', date: '2025-12-01', items: '8.01' },
        ],
        name: TSM.name,
      }),
    );
    const result = await runToolContract(getMaterialEventsTool, {
      company: 'TSM',
      items: ['4.02'],
    });

    expect(result.structuredContent).toMatchObject({ total_8k_scanned: 1, total_matched: 0 });
    expect(notice(result)).not.toContain('6-K');
    expect(notice(result)).toMatch(/^1 8-K filings found in the scanned history, none reporting/);
  });
});

// secedgar_search_filings carries each 8-K row's items, so the description no longer
// says it cannot see them (#277); the shared item schema is asserted in its own tests.
describe('getMaterialEventsTool — items across companies (#277)', () => {
  it('points a cross-company item screen to secedgar_search_filings', () => {
    expect(getMaterialEventsTool.description).toContain(
      "secedgar_search_filings returns each 8-K's decoded items across companies",
    );
    expect(getMaterialEventsTool.description).not.toContain('neither of which can see items');
  });
});

describe('getMaterialEventsTool — Item 6.10 (#312)', () => {
  it('accepts items: ["6.10"], filters matching 8-Ks, and decodes it in structuredContent and content[]', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          { accession: '0000320193-26-000010', date: '2026-03-01', items: '6.10,9.01' },
          { accession: '0000320193-26-000009', date: '2026-02-01', items: '2.02' },
        ],
      }),
    );

    const parsed = getMaterialEventsTool.input.parse({ company: 'AAPL', items: ['6.10'] });
    expect(parsed.items).toEqual(['6.10']);

    const result = await runToolContract(getMaterialEventsTool, {
      company: 'AAPL',
      items: ['6.10'],
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      total_matched: 1,
      total_8k_scanned: 2,
      items_filter: ['6.10'],
      filings: [
        {
          accession_number: '0000320193-26-000010',
          items: [
            {
              code: '6.10',
              label: 'Alternative Filings of Asset-Backed Issuers',
              regime: 'current',
            },
            {
              code: '9.01',
              label: 'Financial Statements and Exhibits',
              regime: 'current',
            },
          ],
        },
      ],
    });
    expect(blockText(result.content)).toContain(
      '- 6.10 Alternative Filings of Asset-Backed Issuers [current]',
    );
  });
});
