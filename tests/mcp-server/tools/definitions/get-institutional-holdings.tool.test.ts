/**
 * @fileoverview Tests for get-institutional-holdings tool — 13F-HR quarterly holdings parsing.
 * @module tests/mcp-server/tools/definitions/get-institutional-holdings.tool
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGetInstitutionalHoldingsTool,
  getInstitutionalHoldingsTool,
} from '@/mcp-server/tools/definitions/get-institutional-holdings.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import {
  comparePositions,
  hasCompleteInfoTable,
  positionKey,
} from '@/services/edgar/thirteen-f.js';
import type { FilingIndex, FilingsRecent, SubmissionsResponse } from '@/services/edgar/types.js';

// The index-listing wiring case runs the real service's index.json read over a
// stubbed `fetch`; these are the config fields its constructor and requests read.
vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({
    userAgent: 'test test@example.com',
    rateLimitRps: 10,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  }),
}));

vi.mock('@/services/edgar/edgar-api-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
  initEdgarApiService: vi.fn(),
}));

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
  at,
  bag,
  blockAt,
  blockText,
  caught,
  records,
  recoveryHint,
  untypedWhenAllNull,
  wireError,
} from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';
import { EVERY_TICKER, tickersFrom } from '../../../support/cusip-tickers.js';
import { expectLinearTime } from '../../../support/linear-time.js';

/** A canvas bridge stub whose registerDataframe echoes the row count it received. */
function stubBridge() {
  return {
    registerDataframe: vi.fn(
      async (
        _ctx: unknown,
        opts: { rows: Array<Record<string, unknown>>; sourceTool: string; truncated?: boolean },
      ) => ({
        tableName: 'df_TEST0_TEST1',
        rowCount: opts.rows.length,
        expiresAt: '2026-12-31T00:00:00.000Z',
        columnSchema: [],
      }),
    ),
  };
}

const INFO_TABLE_XML = `<?xml version="1.0" ?>
<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
  <infoTable>
    <nameOfIssuer>APPLE INC</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>037833100</cusip>
    <value>5000000</value>
    <shrsOrPrnAmt>
      <sshPrnamt>26000</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
    <investmentDiscretion>SOLE</investmentDiscretion>
    <votingAuthority>
      <Sole>26000</Sole>
      <Shared>0</Shared>
      <None>0</None>
    </votingAuthority>
  </infoTable>
  <infoTable>
    <nameOfIssuer>MICROSOFT CORP</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>594918104</cusip>
    <value>3000000</value>
    <shrsOrPrnAmt>
      <sshPrnamt>8500</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
    <investmentDiscretion>SOLE</investmentDiscretion>
    <votingAuthority>
      <Sole>8500</Sole>
      <Shared>0</Shared>
      <None>0</None>
    </votingAuthority>
  </infoTable>
</informationTable>`;

// One issuer (APPLE) split across two info-table sub-lines plus a distinct issuer (MICROSOFT)
// — exercises consolidation (sub-line collapse, value sum, sort) and the raw-rows opt-out.
const SUBLINE_INFO_TABLE_XML = `<?xml version="1.0" ?>
<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
  <infoTable>
    <nameOfIssuer>APPLE INC</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>037833100</cusip>
    <value>3000000</value>
    <shrsOrPrnAmt>
      <sshPrnamt>10000</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
    <investmentDiscretion>SOLE</investmentDiscretion>
  </infoTable>
  <infoTable>
    <nameOfIssuer>APPLE INC</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>037833100</cusip>
    <value>2000000</value>
    <shrsOrPrnAmt>
      <sshPrnamt>8000</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
    <investmentDiscretion>DFND</investmentDiscretion>
  </infoTable>
  <infoTable>
    <nameOfIssuer>MICROSOFT CORP</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>594918104</cusip>
    <value>4000000</value>
    <shrsOrPrnAmt>
      <sshPrnamt>5000</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
    <investmentDiscretion>SOLE</investmentDiscretion>
  </infoTable>
</informationTable>`;

const PRIMARY_DOC_XML = `<?xml version="1.0"?>
<edgarSubmission>
  <filingManager>
    <name>Vanguard Group Inc</name>
  </filingManager>
  <periodOfReport>12-31-2024</periodOfReport>
</edgarSubmission>`;

const mockFilingIndex: FilingIndex = {
  directory: {
    name: '000102909124000001',
    item: [
      { name: 'primary_doc.xml', type: 'text/xml', size: '3000', 'last-modified': '2024-02-15' },
      {
        name: 'infotable.xml',
        type: 'text/xml',
        size: '250000',
        'last-modified': '2024-02-15',
      },
    ],
  },
};

/**
 * Build a SubmissionsResponse from a filing list + identity, for the direct
 * getSubmissions path the tool now takes (#76/#86). Only the fields the handler reads
 * (filings.recent, name, tickers) carry meaningful values.
 */
interface FilingSpec {
  acceptanceDateTime?: string;
  accessionNumber: string;
  filingDate: string;
  form: string;
  primaryDocument?: string;
  reportDate?: string;
}

/** A submissions parallel-array block — the recent window or one archive page. */
function filingsBlock(filings: FilingSpec[]): FilingsRecent {
  return {
    ...(filings.some((f) => f.acceptanceDateTime) && {
      acceptanceDateTime: filings.map((f) => f.acceptanceDateTime ?? ''),
    }),
    accessionNumber: filings.map((f) => f.accessionNumber),
    filingDate: filings.map((f) => f.filingDate),
    form: filings.map((f) => f.form),
    primaryDocDescription: filings.map(() => ''),
    primaryDocument: filings.map((f) => f.primaryDocument ?? 'primary_doc.xml'),
    reportDate: filings.map((f) => f.reportDate ?? ''),
  };
}

function buildSubmissions(opts: {
  name?: string;
  tickers?: string[];
  filings: FilingSpec[];
  files?: SubmissionsResponse['filings']['files'];
}): SubmissionsResponse {
  return {
    cik: '0000102909',
    entityType: 'other',
    exchanges: [],
    filings: {
      recent: filingsBlock(opts.filings),
      files: opts.files ?? [],
    },
    fiscalYearEnd: null,
    name: opts.name ?? 'VANGUARD GROUP INC',
    sic: '',
    sicDescription: '',
    tickers: opts.tickers ?? [],
  };
}

const mockApi = {
  resolveCik: vi.fn(),
  resolveEntityByName: vi.fn(),
  resolveNameFallback: vi.fn(),
  getSubmissions: vi.fn(),
  searchFilings: vi.fn(),
  tryGetFilingIndex: vi.fn(),
  tryGetFilingDocument: vi.fn(),
  fetchArchivePage: vi.fn(),
  getCusipTickers: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  // Today decides whether a report is out of date (#330). On this day the default fixture's
  // 2024-Q4 report is the newest one due.
  vi.setSystemTime(new Date('2025-05-15T12:00:00Z'));
  // Default to no canvas — individual tests opt in by returning a stub bridge.
  vi.mocked(getCanvasBridge).mockReturnValue(undefined as never);
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as any);
  // An archive read nobody arranged is a bug in the walk, not a fixture gap.
  mockApi.fetchArchivePage.mockRejectedValue(new Error('unexpected archive page read'));
  mockApi.getCusipTickers.mockResolvedValue(EVERY_TICKER);
  mockApi.resolveCik.mockResolvedValue({
    cik: '0000102909',
    name: 'Vanguard Group Inc',
    ticker: undefined,
  });
  // A name the index holds no hit for was never listed either, unless a test says so (#352).
  mockApi.resolveNameFallback.mockResolvedValue([]);
  mockApi.searchFilings.mockResolvedValue({
    hits: { total: { value: 0, relation: 'eq' }, hits: [] },
  });
  // Ticker-cache miss falls back to EFTS entity-autocomplete; default to no hit so tests
  // opt into name resolution explicitly.
  mockApi.resolveEntityByName.mockResolvedValue({
    matches: [],
    total: { value: 0, relation: 'eq' },
  });
  mockApi.getSubmissions.mockResolvedValue(
    buildSubmissions({
      filings: [
        {
          form: '13F-HR',
          accessionNumber: '0000102909-24-000001',
          filingDate: '2024-02-15',
          reportDate: '2024-12-31',
        },
      ],
    }),
  );
  mockApi.tryGetFilingIndex.mockResolvedValue(mockFilingIndex);
  mockApi.tryGetFilingDocument.mockImplementation(
    async (_cik: string, _accn: string, docName: string) => {
      if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
      if (docName === 'infotable.xml') return INFO_TABLE_XML;
      return null;
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getInstitutionalHoldingsTool', () => {
  it.each([
    { relation: 'eq', value: 501 },
    { relation: 'gte', value: 2 },
  ])('never selects a lone partial name on a cut document page ($relation)', async (total) => {
    mockApi.resolveCik.mockResolvedValue([{ cik: '0000000001' }, { cik: '0000000002' }]);
    const hit = (cik: string, period: string) => ({
      _source: {
        form: '13F-HR/A',
        period_ending: period,
        ciks: [cik],
        display_names: [`Visa Foundation (CIK ${cik})`],
      },
    });
    mockApi.searchFilings.mockResolvedValueOnce({
      hits: { total, hits: [hit('0001709478', '2024-12-31'), hit('0000000003', '2024-09-30')] },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: 'Visa',
      quarter: '2024-Q4',
    });
    const error = wireError(result);
    expect(error.data).toMatchObject({
      reason: 'ambiguous_entity',
      total_matches: 1,
      total_matches_is_lower_bound: true,
      matches: [{ cik: '0001709478' }],
    });
    expect(allText(result)).toContain('incomplete search');
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });
  it('keeps an earlier manager when an empty period and a failed lookup could mislead', async () => {
    mockApi.searchFilings.mockRejectedValue(new Error('unexpected search'));
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: 'Vanguard Group',
      quarter: '2025-Q1',
    });
    expect(wireError(result).data.reason).toBe('no_filings_found');
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
  });
  it('disambiguates the manager by its reporting period, even across a calendar year (#411)', async () => {
    mockApi.resolveCik.mockResolvedValue([
      { cik: '0000735286', name: 'VANGUARD GROUP INC' },
      { cik: '0000102909', name: 'VANGUARD GROUP INC' },
    ]);
    mockApi.searchFilings.mockResolvedValueOnce({
      hits: {
        total: { value: 1, relation: 'eq' },
        hits: [
          {
            _source: {
              form: '13F-HR',
              adsh: '0000102909-24-000001',
              period_ending: '2024-12-31',
              ciks: ['0000102909'],
              display_names: ['VANGUARD GROUP INC (CIK 0000102909)'],
            },
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const result = await getInstitutionalHoldingsTool.handler(
      getInstitutionalHoldingsTool.input.parse({ company: 'Vanguard Group', quarter: '2024-Q4' }),
      ctx,
    );
    expect(result.filer_cik).toBe('0000102909');
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({
        query: '"Vanguard Group"',
        forms: ['13F-HR'],
        startDate: '2025-01-01',
        endDate: '2025-03-31',
      }),
      expect.any(CallScope),
    );
  });
  it.each([
    null,
    '<edgarSubmission/>',
    '<amendmentInfo><amendmentType>UNKNOWN</amendmentType></amendmentInfo>',
  ])('retains amendment identity when its header is unreadable: %s', async (header) => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR/A',
            accessionNumber: 'amend',
            filingDate: '2025-08-14',
            reportDate: '2024-12-31',
          },
          {
            form: '13F-HR',
            accessionNumber: 'original',
            filingDate: '2025-02-15',
            reportDate: '2024-12-31',
          },
        ],
      }),
    );
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik, accession, document) =>
      accession === 'amend'
        ? header
        : document === 'primary_doc.xml'
          ? PRIMARY_DOC_XML
          : INFO_TABLE_XML,
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      total_positions: 2,
      amendments: [
        {
          accession_number: 'amend',
          filing_date: '2025-08-14',
          amendment_type: 'UNAVAILABLE',
          unavailable_reason: header ? 'unreadable_header' : 'missing_header',
        },
      ],
    });
    expect(blockText(result.content)).toContain('UNAVAILABLE');
    expect(blockText(result.content)).toContain(header ? 'unreadable_header' : 'missing_header');
  });

  it.each([0, 1, 100])(
    'composes amendment, paging and dataframe notices at offset %s',
    async (offset) => {
      mockApi.getSubmissions.mockResolvedValue(
        buildSubmissions({
          filings: [
            {
              form: '13F-HR/A',
              accessionNumber: 'amend',
              filingDate: '2025-08-14',
              reportDate: '2024-12-31',
            },
            {
              form: '13F-HR',
              accessionNumber: 'original',
              filingDate: '2025-02-15',
              reportDate: '2024-12-31',
            },
          ],
        }),
      );
      const bridge = stubBridge();
      vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
      const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
      const result = await getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '0000102909', limit: 1, offset }),
        ctx,
      );
      expect(result.holdings).toHaveLength(offset >= 2 ? 0 : 1);
      expect(bridge.registerDataframe.mock.calls[0]?.[1].rows).toHaveLength(2);
      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toContain(
        'amend (filed 2025-08-14, UNAVAILABLE: unreadable_header, not_applied)',
      );
      expect(notice).toContain(
        'Not applied, since the type or information table could not be read: amend — inspect with secedgar_get_filing.',
      );
      expect(notice).toContain('df_TEST0_TEST1');
      if (offset === 100) expect(notice).toContain('at or past');
      if (offset === 0) expect(getEnrichment(ctx).truncated).toBe(true);
    },
  );

  it('continues the archive after finding the original and keeps recent same-period amendments', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR/A',
            accessionNumber: 'recent-amend',
            filingDate: '2026-08-14',
            reportDate: '2024-12-31',
          },
          { form: '8-K', accessionNumber: 'recent-other', filingDate: '2026-01-01' },
        ],
        files: [
          { name: 'older', filingCount: 2, filingFrom: '2024-12-31', filingTo: '2025-03-31' },
          { name: 'later', filingCount: 1, filingFrom: '2025-04-01', filingTo: '2025-12-31' },
        ],
      }),
    );
    mockApi.fetchArchivePage.mockImplementation(async (name) =>
      filingsBlock(
        name === 'older'
          ? [
              {
                form: '13F-HR',
                accessionNumber: 'original',
                filingDate: '2025-02-15',
                reportDate: '2024-12-31',
              },
            ]
          : [
              {
                form: '13F-HR/A',
                accessionNumber: 'later-amend',
                filingDate: '2025-08-14',
                reportDate: '2024-12-31',
              },
              {
                form: '13F-HR/A',
                accessionNumber: 'other-period',
                filingDate: '2025-08-14',
                reportDate: '2025-03-31',
              },
            ],
      ),
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      quarter: '2024-Q4',
    });
    expect(result.structuredContent).toMatchObject({
      accession_number: 'original',
      amendment_search_complete: true,
      amendments: [{ accession_number: 'recent-amend' }, { accession_number: 'later-amend' }],
    });
    expect(mockApi.fetchArchivePage.mock.calls.map((c) => c[0])).toEqual(['older', 'later']);
    const scopes = [
      ...mockApi.fetchArchivePage.mock.calls.map((c) => c[1]),
      ...mockApi.tryGetFilingDocument.mock.calls.map((c) => c[3]),
    ];
    expect(new Set(scopes).size).toBe(1);
  });

  it('keeps an original when optional archive discovery fails operationally', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR',
            accessionNumber: 'original',
            filingDate: '2025-02-15',
            reportDate: '2024-12-31',
          },
        ],
        files: [
          { name: 'archive', filingCount: 1, filingFrom: '2024-12-31', filingTo: '2025-01-31' },
        ],
      }),
    );
    mockApi.fetchArchivePage.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC unavailable'),
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });
    expect(result.structuredContent).toMatchObject({
      total_positions: 2,
      amendment_search_complete: false,
    });
    expect(blockText(result.content)).toContain('discovery incomplete');
  });

  it('marks bounded amendment discovery incomplete at ten pages', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR',
            accessionNumber: 'original',
            filingDate: '2025-12-31',
            reportDate: '2024-12-31',
          },
        ],
        files: Array.from({ length: 11 }, (_, i) => ({
          name: `archive-${i}`,
          filingCount: 1,
          filingFrom: `2025-${String(i + 1).padStart(2, '0')}-01`,
          filingTo: `2025-${String(i + 1).padStart(2, '0')}-28`,
        })),
      }),
    );
    mockApi.fetchArchivePage.mockResolvedValue(filingsBlock([]));
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
    expect(result.structuredContent).toMatchObject({ amendment_search_complete: false });
    const text = result.content.map((_, i) => blockText(result.content, i)).join('\n');
    expect(text).toContain('10 pages');
    expect(text).toContain('Additional amendments may exist');
  });
  it('characterizes original-only rows with an unrelated-period amendment', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR/A',
            accessionNumber: 'amend-other',
            filingDate: '2025-08-14',
            reportDate: '2024-09-30',
          },
          {
            form: '13F-HR',
            accessionNumber: 'original',
            filingDate: '2025-02-15',
            reportDate: '2024-12-31',
          },
        ],
      }),
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      limit: 1,
    });
    expect(result.structuredContent).toMatchObject({
      accession_number: 'original',
      total_positions: 2,
      next_offset: 1,
      holdings: [{ cusip: '037833100', market_value_usd: 5000000 }],
    });
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(2);
  });

  it('discloses a same-period amendment and pages the composed rows', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR/A',
            accessionNumber: 'amend',
            filingDate: '2025-08-14',
            reportDate: '2024-12-31',
          },
          {
            form: '13F-HR',
            accessionNumber: 'original',
            filingDate: '2025-02-15',
            reportDate: '2024-12-31',
          },
        ],
      }),
    );
    const added = SUBLINE_INFO_TABLE_XML.replaceAll('037833100', '67066G104').replace(
      '594918104',
      '02079K305',
    );
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik, accession, document) =>
      accession === 'amend'
        ? document === 'primary_doc.xml'
          ? '<edgarSubmission><formData><coverPage><amendmentInfo><amendmentType>NEW HOLDINGS</amendmentType></amendmentInfo></coverPage></formData></edgarSubmission>'
          : added
        : document === 'primary_doc.xml'
          ? PRIMARY_DOC_XML
          : INFO_TABLE_XML,
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      limit: 1,
    });
    expect(result.structuredContent).toMatchObject({
      accession_number: 'original',
      total_holdings_in_filing: 2,
      total_holdings_composed: 5,
      total_positions: 4,
      next_offset: 1,
      amendments: [
        {
          accession_number: 'amend',
          filing_date: '2025-08-14',
          amendment_type: 'NEW HOLDINGS',
          applied_as: 'new_holdings',
        },
      ],
    });
    const text = result.content.map((_, i) => blockText(result.content, i)).join('\n');
    expect(text).toContain('NEW HOLDINGS');
    expect(text).toContain('applied as new_holdings');
    expect(text).toContain('Composed from: original, amend');
  });
  it('returns holdings for a valid institution', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.filer_cik).toBe('0000102909');
    expect(result.filing_date).toBe('2024-02-15');
    expect(result.accession_number).toBe('0000102909-24-000001');
    expect(result.total_holdings_in_filing).toBe(2);
    expect(result.holdings).toHaveLength(2);
  });

  it('parses reporting period from primary_doc.xml in MM-DD-YYYY format', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    // MM-DD-YYYY → YYYY-MM-DD
    expect(result.reporting_period).toBe('2024-12-31');
  });

  it('extracts filer name from primary_doc.xml filingManager', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.filer_name).toBe('Vanguard Group Inc');
  });

  it('falls back to resolved name when primary_doc.xml is unavailable', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return null;
        if (docName === 'infotable.xml') return INFO_TABLE_XML;
        return null;
      },
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.filer_name).toBe('Vanguard Group Inc'); // from resolveCik
    expect(result.reporting_period).toBeUndefined();
  });

  it('applies limit to holdings rows', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      limit: 1,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.holdings).toHaveLength(1);
    expect(result.total_holdings_in_filing).toBe(2); // total unchanged
  });

  it('parses holdings row fields correctly', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    // consolidate=false to assert raw-row fields (consolidation drops investment_discretion).
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      consolidate: false,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    const apple = result.holdings.find((h) => h.issuer_name === 'APPLE INC')!;
    expect(apple.cusip).toBe('037833100');
    expect(apple.title_of_class).toBe('COM');
    expect(apple.market_value_usd).toBe(5000000); // post-2023 filing → whole USD, unscaled
    expect(apple.shares_or_principal_amount).toBe(26000);
    expect(apple.shares_or_principal_type).toBe('SH');
    expect(apple.investment_discretion).toBe('SOLE');
    expect(apple.put_call).toBeUndefined();
  });

  it('normalizes pre-2023 filing values from thousands to whole USD', async () => {
    // Filing date before 2023-01-03 → Information Table Column 4 was reported in thousands.
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR',
            accessionNumber: '0000102909-22-000001',
            filingDate: '2022-11-14',
          },
        ],
      }),
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      consolidate: false,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    const apple = result.holdings.find((h) => h.issuer_name === 'APPLE INC')!;
    expect(apple.market_value_usd).toBe(5_000_000_000); // raw 5,000,000 thousands → 5B USD
  });

  it('consolidates info-table sub-lines into distinct positions sorted by value', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
        if (docName === 'infotable.xml') return SUBLINE_INFO_TABLE_XML;
        return null;
      },
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.total_holdings_in_filing).toBe(3); // raw info-table rows
    expect(result.total_positions).toBe(2); // distinct positions
    expect(result.holdings).toHaveLength(2);
    // Sorted by value desc: APPLE (3M + 2M = 5M) ahead of MICROSOFT (4M).
    expect(result.holdings[0]!.issuer_name).toBe('APPLE INC');
    expect(result.holdings[0]!.market_value_usd).toBe(5000000);
    expect(result.holdings[0]!.shares_or_principal_amount).toBe(18000); // 10000 + 8000
    expect(result.holdings[0]!.investment_discretion).toBeUndefined(); // dropped on rollup
    expect(result.holdings[1]!.issuer_name).toBe('MICROSOFT CORP');
  });

  it('returns raw info-table rows in filing order when consolidate=false', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
        if (docName === 'infotable.xml') return SUBLINE_INFO_TABLE_XML;
        return null;
      },
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      consolidate: false,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.total_holdings_in_filing).toBe(3);
    expect(result.total_positions).toBeUndefined();
    expect(result.holdings).toHaveLength(3);
    expect(result.holdings[0]!.issuer_name).toBe('APPLE INC');
    expect(result.holdings[0]!.investment_discretion).toBe('SOLE'); // preserved in raw mode
    expect(result.holdings[2]!.issuer_name).toBe('MICROSOFT CORP');
  });

  it('applies limit to consolidated positions, not raw rows', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
        if (docName === 'infotable.xml') return SUBLINE_INFO_TABLE_XML;
        return null;
      },
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      limit: 1,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.holdings).toHaveLength(1);
    expect(result.holdings[0]!.issuer_name).toBe('APPLE INC'); // largest position
    expect(result.total_positions).toBe(2); // distinct positions before limit
  });

  it('selects the filing matching the requested quarter by reportDate', async () => {
    // Submissions list several 13F-HRs; the handler picks the one whose reportDate matches.
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR',
            accessionNumber: '0000102909-25-000050',
            filingDate: '2025-02-14',
            reportDate: '2024-12-31',
          },
          {
            form: '13F-HR',
            accessionNumber: '0000102909-24-000999',
            filingDate: '2024-08-14',
            reportDate: '2024-06-30',
          },
        ],
      }),
    );

    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      quarter: '2024-Q2',
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(mockApi.searchFilings).not.toHaveBeenCalled(); // EFTS is not used for the quarter path
    expect(result.accession_number).toBe('0000102909-24-000999'); // the Q2 2024 filing
  });

  it('throws no_filings_found when no 13F-HR matches the requested quarter', async () => {
    // Filings exist, but none for the requested quarter — must not substitute another (issue #31).
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR',
            accessionNumber: '0000102909-25-000050',
            filingDate: '2025-02-14',
            reportDate: '2024-12-31',
          },
          {
            form: '13F-HR',
            accessionNumber: '0000102909-24-000700',
            filingDate: '2024-05-10',
            reportDate: '2024-03-31',
          },
        ],
      }),
    );

    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      quarter: '2024-Q2',
    });

    await expect(getInstitutionalHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_filings_found' },
    });
  });

  it('throws company_not_found when resolveCik returns empty array', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: 'XYZNOTREAL' });

    await expect(getInstitutionalHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'company_not_found' },
    });
  });

  it('throws no_filings_found when the entity files no 13F and shows no operating-company signal', async () => {
    // Submissions exist but carry no 13F-HR and no 10-K/10-Q/8-K — a true non-13F,
    // non-operating filer (e.g. a filing agent). Stays the generic no_filings_found.
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'SOME FILING AGENT',
        filings: [
          { form: 'TA-1', accessionNumber: '0000000000-24-000001', filingDate: '2024-01-01' },
        ],
      }),
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });

    await expect(getInstitutionalHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_filings_found' },
    });
  });

  it('throws no_info_table when filing index fetch fails', async () => {
    mockApi.tryGetFilingIndex.mockResolvedValue(null);
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });

    await expect(getInstitutionalHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_info_table' },
    });
  });

  it('throws no_info_table when filing index has no XML documents', async () => {
    mockApi.tryGetFilingIndex.mockResolvedValue({
      directory: {
        name: 'test',
        item: [
          {
            name: '0000102909-24-000001-index.html',
            type: 'text/html',
            size: '100',
            'last-modified': '2024-02-15',
          },
        ],
      },
    });
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });

    await expect(getInstitutionalHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_info_table' },
    });
  });

  it('throws no_info_table when info table XML document fetch returns null', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
        return null; // infotable.xml fetch fails
      },
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });

    await expect(getInstitutionalHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_info_table' },
    });
  });

  it('throws no_info_table for an XML document that is no information table, rather than report no holdings', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) =>
        docName === 'primary_doc.xml' ? PRIMARY_DOC_XML : '<exhibit><title>Notes</title></exhibit>',
    );

    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });

    expect(wireError(result).data.reason).toBe('no_info_table');
    expect(blockText(result.content)).toContain('Failed to parse information table XML');
  });

  it('enrichment notice set when holdings table is empty', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
        // Return an info table with no rows
        return '<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable"></informationTable>';
      },
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.holdings).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('13F-HR');
  });

  it('resolves form13fInfoTable.xml doc name variant', async () => {
    mockApi.tryGetFilingIndex.mockResolvedValue({
      directory: {
        name: 'test',
        item: [
          {
            name: 'primary_doc.xml',
            type: 'text/xml',
            size: '1000',
            'last-modified': '2024-02-15',
          },
          {
            name: 'form13fInfoTable.xml',
            type: 'text/xml',
            size: '200000',
            'last-modified': '2024-02-15',
          },
        ],
      },
    });
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
        if (docName === 'form13fInfoTable.xml') return INFO_TABLE_XML;
        return null;
      },
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.holdings).toHaveLength(2);
  });

  it('default input values are applied', () => {
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    expect(input.limit).toBe(20);
    expect(input.quarter).toBeUndefined();
  });

  it('validates company must be non-empty', () => {
    expect(() => getInstitutionalHoldingsTool.input.parse({ company: '' })).toThrow();
  });

  it('formats holdings output correctly', () => {
    const output = {
      filer_name: 'Vanguard Group Inc',
      filer_cik: '0000102909',
      reporting_period: '2024-12-31',
      filing_date: '2025-02-14',
      accession_number: '0000102909-25-000001',
      composed_accessions: ['0000102909-25-000001'],
      total_holdings_in_filing: 2,
      total_holdings_composed: 2,
      offset: 0,
      holdings: [
        {
          issuer_name: 'APPLE INC',
          title_of_class: 'COM',
          cusip: '037833100',
          market_value_usd: 5000000,
          shares_or_principal_amount: 26000,
          shares_or_principal_type: 'SH' as const,
          put_call: undefined,
          investment_discretion: 'SOLE' as const,
          source_accession_numbers: ['0000102909-25-000001'],
        },
        {
          issuer_name: 'NVIDIA CORP',
          title_of_class: 'COM',
          cusip: '67066G104',
          market_value_usd: 2_500_000_000,
          shares_or_principal_amount: 6000,
          shares_or_principal_type: 'SH' as const,
          put_call: 'Call' as const,
          investment_discretion: 'DFND' as const,
          source_accession_numbers: ['0000102909-25-000001'],
        },
      ],
    };
    const blocks = getInstitutionalHoldingsTool.format!(output);
    expect(blocks).toHaveLength(1);
    expect(blockAt(blocks).type).toBe('text');
    expect(blockText(blocks)).toContain('Vanguard Group Inc');
    expect(blockText(blocks)).toContain('0000102909');
    expect(blockText(blocks)).toContain('APPLE INC');
    expect(blockText(blocks)).toContain('037833100');
    expect(blockText(blocks)).toContain('$5.00M'); // Apple position, millions scale
    expect(blockText(blocks)).toContain('$2.50B'); // NVIDIA position, billions scale
    expect(blockText(blocks)).toContain('26,000');
    expect(blockText(blocks)).toContain('[Call]');
    expect(blockText(blocks)).toContain('DFND');
    expect(blockText(blocks)).toContain('2 of 2');
    expect(blockText(blocks)).toContain('period: 2024-12-31');
  });

  it('formats empty holdings list', () => {
    const output = {
      filer_name: 'Test Fund',
      filer_cik: '0000000001',
      reporting_period: undefined,
      filing_date: '2024-01-01',
      accession_number: 'X-1',
      composed_accessions: ['X-1'],
      total_holdings_in_filing: 0,
      total_holdings_composed: 0,
      offset: 0,
      holdings: [],
    };
    const blocks = getInstitutionalHoldingsTool.format!(output);
    expect(blockText(blocks)).toContain('0 of 0');
  });

  // Security: injection in ticker input
  it('handles path-traversal-style ticker gracefully', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '../../../etc/passwd',
    });
    await expect(getInstitutionalHoldingsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'company_not_found' },
    });
  });

  // Security: env var should not appear in output
  it('output does not contain EDGAR_USER_AGENT env var', async () => {
    process.env.EDGAR_USER_AGENT = 'SecretAgent secret@example.com';
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('SecretAgent secret@example.com');
  });

  // Security: limit schema bounded (served at 500 above 500, #197)
  it('rejects limit above 1000', () => {
    expect(() =>
      getInstitutionalHoldingsTool.input.parse({ company: '0000102909', limit: 1001 }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// available_documents through the service's index.json read (#203)
// ---------------------------------------------------------------------------

describe('getInstitutionalHoldingsTool — available_documents leaves out nameless index entries (#203)', () => {
  const DIR = '/Archives/edgar/data/102909/000010290924000001';
  let dispose: () => void = () => {};

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@/services/edgar/edgar-api-service.js')>(
      '@/services/edgar/edgar-api-service.js',
    );
    actual.initEdgarApiService();
    const real = actual.getEdgarApiService();
    dispose = () => real.dispose();
    // The listing comes through the service's own index.json read; every other read stays mocked.
    mockApi.tryGetFilingIndex.mockImplementation((cik: string, accn: string, scope: CallScope) =>
      real.tryGetFilingIndex(cik, accn, scope),
    );
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.sec.gov' && url.pathname === `${DIR}/index.json`) {
        return Response.json({
          directory: {
            item: [
              {
                'last-modified': '2024-02-15',
                name: '0000102909-24-000001-index.html',
                type: 'text.gif',
                size: '',
              },
              {
                'last-modified': '2024-02-15',
                name: '0000102909-24-000001.txt',
                type: 'text.gif',
                size: '',
              },
              { 'last-modified': '2024-02-15', name: '', type: '', size: '73605' },
            ],
            name: DIR,
          },
        });
      }
      throw new Error(`unrouted fetch: ${input}`);
    });
  });

  afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
  });

  it('says the filing carries no XML information table and names only the listed files', async () => {
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });

    const error = wireError(result);
    expect(error.data.reason).toBe('no_info_table');
    expect(error.data.available_documents).toEqual([
      '0000102909-24-000001-index.html',
      '0000102909-24-000001.txt',
    ]);
    expect(error.data).toMatchObject({
      accession_number: '0000102909-24-000001',
      recovery: {
        hint: 'Use secedgar_get_filing with the accession number to inspect the filing documents directly.',
      },
    });
    const message =
      'Filing 0000102909-24-000001 (filed 2024-02-15) has no XML information table among its documents, so its holdings cannot be parsed; the documents it does carry are listed in available_documents.';
    expect(error.message).toBe(message);
    expect(blockText(result.content)).toContain(message);
  });
});

// ---------------------------------------------------------------------------
// quarter parameter handling
// ---------------------------------------------------------------------------

describe('quarter parameter handling', () => {
  it('rejects a malformed quarter string', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      quarter: 'badformat',
    });

    // 'badformat' doesn't match YYYY-QN — rejected outright, not silently treated as "latest".
    await expect(getInstitutionalHoldingsTool.handler(input, ctx)).rejects.toThrow(/quarter/i);
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('reads a lowercase quarter letter as the uppercase one', async () => {
    const upper = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      quarter: '2024-Q4',
    });
    const lower = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      quarter: '2024-q4',
    });

    expect(upper.isError).toBeFalsy();
    expect(upper.structuredContent).toMatchObject({ reporting_period: '2024-12-31' });
    expect(lower.structuredContent).toEqual(upper.structuredContent);
  });

  it('reads a blank quarter as omitted', async () => {
    const blank = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      quarter: '',
    });
    const omitted = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });

    expect(blank.isError).toBeFalsy();
    expect(blank).toEqual(omitted);
  });

  it.each(['2026Q2', 'Q2 2026', '2026-Q5', '2026-q5', '2026-Q02', ' 2026-Q2', 'badformat'])(
    'fails %j as invalid_quarter before resolving the company (#272)',
    async (quarter) => {
      // A name the ticker file misses would otherwise reach EDGAR entity search first.
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: 'Some Asset Management',
        quarter,
      });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'invalid_quarter', retryable: false });
      expect(error.message).toContain(`Invalid quarter "${quarter}"`);
      expect(String(bag(error.data.recovery).hint)).toContain('"2025-Q4"');
      expect(blockText(result.content)).toContain(`Invalid quarter "${quarter}"`);
      expect(mockApi.resolveCik).not.toHaveBeenCalled();
      expect(mockApi.resolveEntityByName).not.toHaveBeenCalled();
    },
  );

  it('characterizes uncompared output keys and staged dataframe columns when compare_to is omitted', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      quarter: '2024-Q4',
    });

    expect(result.isError).toBeFalsy();
    const out = bag(result.structuredContent);
    const presentKeys = Object.entries(out)
      .filter(([, v]) => v !== undefined)
      .map(([k]) => k)
      .sort();
    expect(presentKeys).toEqual([
      'accession_number',
      'amendment_search_complete',
      'composed_accessions',
      'dataset',
      'filer_cik',
      'filer_name',
      'filing_date',
      'holdings',
      'notice',
      'offset',
      'reporting_period',
      'total_holdings_composed',
      'total_holdings_in_filing',
      'total_market_value_usd',
      'total_positions',
    ]);
    const rows = records(bridge.registerDataframe.mock.calls[0]?.[1].rows);
    expect(Object.keys(at(rows, 0)).sort()).toEqual([
      'accession_number',
      'cusip',
      'filer_cik',
      'filer_name',
      'filing_date',
      'investment_discretion',
      'issuer_name',
      'market_value_usd',
      'put_call',
      'reporting_period',
      'shares_or_principal_amount',
      'shares_or_principal_type',
      'source_accession_numbers',
      'ticker',
      'title_of_class',
    ]);
  });
});

// ---------------------------------------------------------------------------
// canvas dataframe registration (#39)
// ---------------------------------------------------------------------------

describe('getInstitutionalHoldingsTool — canvas registration (#39)', () => {
  it('omits dataset when the canvas is unavailable', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.dataset).toBeUndefined();
  });

  it('registers the full position set and caps the inline list at limit', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      limit: 1,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    // Inline preview is capped; the full 2-position set lands on the canvas.
    expect(result.holdings).toHaveLength(1);
    expect(bridge.registerDataframe).toHaveBeenCalledTimes(1);
    const opts = bridge.registerDataframe.mock.calls[0]![1];
    expect(opts.sourceTool).toBe('secedgar_get_institutional_holdings');
    expect(opts.rows).toHaveLength(2);
    expect(untypedWhenAllNull(opts)).toEqual([]);
    // Filer + period metadata is denormalized onto every row for self-contained joins.
    expect(opts.rows[0]).toMatchObject({
      filer_cik: '0000102909',
      reporting_period: '2024-12-31',
      filing_date: '2024-02-15',
      accession_number: '0000102909-24-000001',
    });
    expect(result.dataset).toMatchObject({ name: 'df_TEST0_TEST1', row_count: 2 });
  });

  it('registers raw sub-line rows (with investment_discretion) when consolidate=false', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) =>
        docName === 'primary_doc.xml' ? PRIMARY_DOC_XML : SUBLINE_INFO_TABLE_XML,
    );
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      consolidate: false,
    });
    await getInstitutionalHoldingsTool.handler(input, ctx);

    const rows = bridge.registerDataframe.mock.calls[0]![1].rows;
    expect(rows).toHaveLength(3); // raw sub-lines, not consolidated
    expect(rows.some((r) => r.investment_discretion === 'DFND')).toBe(true);
  });

  it('does not register a dataframe for an empty info table', async () => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) =>
        docName === 'primary_doc.xml'
          ? PRIMARY_DOC_XML
          : '<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable"></informationTable>',
    );
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(bridge.registerDataframe).not.toHaveBeenCalled();
    expect(result.dataset).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// entity resolution & routing (#73 name→CIK, #76 no-submissions 404, #86 operating-company)
// ---------------------------------------------------------------------------

describe('getInstitutionalHoldingsTool — entity resolution & routing', () => {
  it('resolves a name to one filer via EFTS entity-autocomplete (#73)', async () => {
    // Ticker cache misses the institutional name; EFTS resolves it to a single CIK.
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [{ cik: '0000102909', name: 'VANGUARD GROUP INC' }],
      total: { value: 1, relation: 'eq' },
    });
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: 'vanguard group inc' });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(mockApi.resolveEntityByName).toHaveBeenCalledWith(
      'vanguard group inc',
      expect.any(CallScope),
    );
    // The scope carries the caller's own signal, so a cancel reaches SEC (#179).
    expect(mockApi.resolveEntityByName.mock.calls[0]?.[1].signal).toBe(ctx.signal);
    expect(result.filer_cik).toBe('0000102909');
    expect(result.holdings).toHaveLength(2);
  });

  it('returns ambiguous_entity when a name resolves to multiple filers (#73)', async () => {
    // "vanguard group" resolves to the transfer agent AND the 13F filer — must list both.
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [
        { cik: '0000735286', name: 'VANGUARD GROUP INC' },
        { cik: '0000102909', name: 'VANGUARD GROUP INC' },
      ],
      total: { value: 2, relation: 'eq' },
    });
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: 'vanguard group' });

    const err = await caught(getInstitutionalHoldingsTool.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data.reason).toBe('ambiguous_entity');
    expect(records(err.data.matches).map((m) => m.cik)).toEqual(['0000735286', '0000102909']);
    // Both CIKs surface in the message so the caller can disambiguate; never auto-picks.
    expect(err.message).toContain('0000735286');
    expect(err.message).toContain('0000102909');
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('lists an entity-search candidate with the ticker split from its name (#236)', async () => {
    // resolveEntityByName splits SEC's `SCHWAB CHARLES CORP (SCHW, SCHW-PJ, SCHW-PD)`.
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [
        { cik: '0000923738', name: 'Schwab Charles R.' },
        { cik: '0000316709', name: 'SCHWAB CHARLES CORP', ticker: 'SCHW' },
      ],
      total: { value: 2, relation: 'eq' },
    });

    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: 'Charles Schwab',
    });

    const error = wireError(result);
    expect(error.data.reason).toBe('ambiguous_entity');
    expect(error.data.matches).toEqual([
      { cik: '0000923738', name: 'Schwab Charles R.' },
      { cik: '0000316709', name: 'SCHWAB CHARLES CORP', ticker: 'SCHW' },
    ]);
    expect(error.message).toBe(
      "'Charles Schwab' matches multiple EDGAR entities: 0000923738 (Schwab Charles R.), 0000316709 (SCHWAB CHARLES CORP). Retry with the exact 10-digit CIK.",
    );
  });

  it('returns ambiguous_entity when the ticker cache returns multiple matches (#73)', async () => {
    // The handler previously took resolved[0] silently — now the >1 branch fires.
    mockApi.resolveCik.mockResolvedValue([
      { cik: '0000111111', name: 'CAPITAL GROUP A', ticker: 'CGA' },
      { cik: '0000222222', name: 'CAPITAL GROUP B', ticker: 'CGB' },
    ]);
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: 'capital group' });

    const err = await caught(getInstitutionalHoldingsTool.handler(input, ctx));
    expect(err.data.reason).toBe('ambiguous_entity');
    expect(mockApi.resolveEntityByName).not.toHaveBeenCalled(); // cache already had hits
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('converts a bare-CIK 404 to company_not_found with the SEC URL stripped (#76)', async () => {
    // A numeric CIK absent from the ticker cache resolves to a bare { cik }; its
    // submissions feed 404s (a filer/transmitter CIK). Convert to a declared error.
    mockApi.resolveCik.mockResolvedValue({ cik: '0001193125' });
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK0001193125.json',
        { url: 'https://data.sec.gov/submissions/CIK0001193125.json', status: 404 },
      ),
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0001193125' });

    const err = await caught(getInstitutionalHoldingsTool.handler(input, ctx));
    expect(err.data.reason).toBe('company_not_found');
    expect(err.message).toMatch(/accession-number prefix/i);
    // No raw SEC URL leaked anywhere on the message or the structured data.
    expect(err.message).not.toContain('data.sec.gov');
    expect(err.message).not.toContain('https://');
    expect(JSON.stringify(err.data)).not.toContain('data.sec.gov');
  });

  it('propagates a 404 unchanged when the match came from the ticker cache (#76)', async () => {
    // Default resolveCik returns a name-bearing (cache-hit) match. A 404 here is an
    // EDGAR-side anomaly, not a bad query — propagate raw, never reclassify.
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK0000102909.json',
        { url: 'https://data.sec.gov/submissions/CIK0000102909.json', status: 404 },
      ),
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000102909' });

    const err = await caught(getInstitutionalHoldingsTool.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data?.reason).toBeUndefined(); // not reclassified to a declared reason
    expect(err.message).toContain('data.sec.gov'); // raw error propagated unchanged
  });

  it('classifies an operating-company CIK on no-13F and routes to the right tools (#86)', async () => {
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000789019',
      name: 'MICROSOFT CORP',
      ticker: 'MSFT',
    });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'MICROSOFT CORP',
        tickers: ['MSFT'],
        filings: [
          {
            form: '10-K',
            accessionNumber: 'a',
            filingDate: '2024-07-30',
            reportDate: '2024-06-30',
          },
          {
            form: '10-Q',
            accessionNumber: 'b',
            filingDate: '2024-10-24',
            reportDate: '2024-09-30',
          },
          { form: '8-K', accessionNumber: 'c', filingDate: '2024-11-01' },
        ],
      }),
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0000789019' });

    const err = await caught(getInstitutionalHoldingsTool.handler(input, ctx));
    expect(err.data.reason).toBe('no_filings_found');
    expect(err.message).toContain('MICROSOFT CORP');
    expect(err.message).toContain('operating company');
    expect(err.message).toContain('MSFT');
    expect(err.data.resolved_cik).toBe('0000789019');
    // An issuer passed here is nearly always a reverse-lookup attempt, so
    // secedgar_find_holders leads the routing (#81); the financial/filing tools
    // stay behind it for callers who wanted the company itself.
    expect(records(err.data.suggestions).map((s) => s.tool)).toEqual([
      'secedgar_find_holders',
      'secedgar_get_financials',
      'secedgar_search_filings',
    ]);
    // Recovery hint mirrors to the text surface and names the routed tool.
    expect(recoveryHint(err)).toContain('secedgar_find_holders');
  });

  it('does not classify a bare-CIK match that has submissions but no operating forms (#86)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0001193125' });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'SOME FILING AGENT',
        filings: [{ form: 'TA-1', accessionNumber: 'x', filingDate: '2024-01-01' }],
      }),
    );
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({ company: '0001193125' });

    const err = await caught(getInstitutionalHoldingsTool.handler(input, ctx));
    expect(err.data.reason).toBe('no_filings_found');
    expect(err.data.suggestions).toBeUndefined(); // no operating-company routing
    expect(err.message).toContain('SOME FILING AGENT');
  });
});

/**
 * A ticker spelling EDGAR does not list, read as one it does (#235): the note reaches both
 * surfaces as `resolvedAs`, and a non-US listing's miss says why without calling EDGAR entity
 * search (#314). Values are tabled at their own seams; these cases prove the wiring, one per side.
 */
describe('getInstitutionalHoldingsTool — ticker readings (#235)', () => {
  const NON_US =
    'The .ME suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.';
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInstitutionalHoldingsTool, args as never);

  it('carries the reading on both surfaces', async () => {
    const reading = 'BRK read as BERKSHIRE HATHAWAY INC (BRK-A, BRK-B)';
    mockApi.resolveCik.mockResolvedValue({
      cik: '0001067983',
      name: 'BERKSHIRE HATHAWAY INC',
      ticker: 'BRK-B',
      reading,
    });

    const result = await call({ company: 'BRK' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(reading);
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${reading}⟩`,
    );
  });

  it('carries no note for a match no reading produced', async () => {
    const result = await call({ company: '0000102909' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).not.toHaveProperty('resolvedAs');
    expect(allText(result)).not.toContain('Resolved as');
  });

  it('adds the non-US listing sentence to company_not_found, before any submissions read', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await call({ company: 'ROSN.ME' });

    const error = wireError(result);
    expect(error.message).toBe(`Entity 'ROSN.ME' not found. ${NON_US}`);
    expect(error.data).toMatchObject({
      reason: 'company_not_found',
      recovery: {
        hint: 'Use secedgar_company_search to find the correct CIK or full entity name.',
      },
    });
    expect(readCommonMark(blockText(result.content))).toContain(NON_US);
    expect(mockApi.resolveEntityByName).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('keeps the message unchanged for any other miss', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const error = wireError(await call({ company: 'Nonexistent Fund Managers' }));

    expect(error.message).toBe("Entity 'Nonexistent Fund Managers' not found.");
    expect(error.data).toMatchObject({ reason: 'company_not_found' });
  });
});

describe('getInstitutionalHoldingsTool — entity-index fallback guards & resolvedAs (#314)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInstitutionalHoldingsTool, args as never);

  it.each([
    ['Tokyo (.T)', '7203.T', '.T'],
    ['trimmed Tokyo (.T)', '  7203.T  ', '.T'],
    ['Moscow (.ME)', 'ROSN.ME', '.ME'],
    ['London (.L)', 'BARC.L', '.L'],
    ['Hong Kong (.HK)', '0700.HK', '.HK'],
    ['Toronto (.TO)', 'RY.TO', '.TO'],
  ] as const)(
    'sends zero EFTS requests for non-US listing %s and preserves its note',
    async (_label, company, suffix) => {
      mockApi.resolveCik.mockResolvedValue([]);

      const result = await call({ company });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data.reason).toBe('company_not_found');
      const note = `The ${suffix} suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.`;
      expect(error.message).toBe(`Entity '${company}' not found. ${note}`);
      expect(readCommonMark(blockText(result.content))).toContain(note);
      expect(mockApi.resolveEntityByName).not.toHaveBeenCalled();
      expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['punctuation-only dots', '...'],
    ['whitespace-only spaces', '   '],
    ['punctuation-only dashes', '---'],
  ] as const)(
    'sends zero EFTS requests for %s and fails company_not_found without a non-US note',
    async (_label, company) => {
      mockApi.resolveCik.mockResolvedValue([]);

      const result = await call({ company });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data.reason).toBe('company_not_found');
      expect(error.message).toBe(`Entity '${company}' not found.`);
      expect(mockApi.resolveEntityByName).not.toHaveBeenCalled();
      expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['mixed-case .t name', 'elliott.t'],
    ['trailing-dot name', 'A.G. Edwards.'],
  ] as const)('still queries EFTS for %s', async (_label, company) => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [],
      total: { value: 0, relation: 'eq' },
    });

    const result = await call({ company });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('company_not_found');
    expect(mockApi.resolveEntityByName).toHaveBeenCalledWith(company, expect.any(CallScope));
  });

  it('trims padded whitespace before EFTS lookup and surfaces tickerless resolvedAs on both surfaces', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [{ cik: '0001791786', name: 'Elliott Investment Management L.P.' }],
      total: { value: 1, relation: 'eq' },
    });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'Elliott Investment Management L.P.',
        filings: [
          {
            form: '13F-HR',
            accessionNumber: '0001791786-25-000001',
            filingDate: '2025-02-14',
            reportDate: '2024-12-31',
          },
        ],
      }),
    );

    const result = await call({ company: '  Elliott Investment Management  ' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.resolveEntityByName).toHaveBeenCalledWith(
      'Elliott Investment Management',
      expect.any(CallScope),
    );
    const expectedReading =
      "'Elliott Investment Management' matched Elliott Investment Management L.P. (CIK 0001791786) in EDGAR's entity index, with no listed ticker";
    expect(bag(result.structuredContent)).toMatchObject({
      filer_cik: '0001791786',
      resolvedAs: expectedReading,
    });
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${expectedReading}⟩`,
    );
  });

  it('answers a former listed name the index holds no hit for, with resolvedAs on both surfaces (#352)', async () => {
    const listedAs = 'Pzena Investment Management, Inc.';
    const reading = `'Pzena' read as ${listedAs} (CIK 0001399249), listed in SEC's ticker file as late as 2022-11`;
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [],
      total: { value: 0, relation: 'eq' },
    });
    mockApi.resolveNameFallback.mockResolvedValue([
      { cik: '0001399249', name: listedAs, listedAs, reading },
    ]);

    const result = await call({ company: 'Pzena' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.getSubmissions).toHaveBeenCalledWith('0001399249', expect.any(CallScope));
    expect(bag(result.structuredContent)).toMatchObject({
      filer_cik: '0001399249',
      resolvedAs: reading,
    });
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${reading}⟩`,
    );
  });

  it('lists several former listed names as ambiguous_entity (#352)', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [],
      total: { value: 0, relation: 'eq' },
    });
    mockApi.resolveNameFallback.mockResolvedValue([
      { cik: '0000886158', name: 'BED BATH & BEYOND INC' },
      { cik: '0001130713', name: 'NEIGHBORHOOD INTELLIGENCE, INC.', ticker: 'NXH' },
    ]);

    const error = wireError(await call({ company: 'Bed Bath and Beyond' }));

    expect(error.message).toBe(
      "'Bed Bath and Beyond' matches multiple EDGAR entities: 0000886158 (BED BATH & BEYOND INC), 0001130713 (NEIGHBORHOOD INTELLIGENCE, INC.). Retry with the exact 10-digit CIK.",
    );
    expect(error.data).toMatchObject({ reason: 'ambiguous_entity', total_matches: 2 });
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('surfaces tickered EFTS match in resolvedAs on both surfaces', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [{ cik: '0001067983', name: 'BERKSHIRE HATHAWAY INC', ticker: 'BRK-B' }],
      total: { value: 1, relation: 'eq' },
    });

    const result = await call({ company: 'Berkshire Hathaway' });

    expect(result.isError).toBeFalsy();
    const expectedReading =
      "'Berkshire Hathaway' matched BERKSHIRE HATHAWAY INC (BRK-B, CIK 0001067983) in EDGAR's entity index";
    expect(bag(result.structuredContent).resolvedAs).toBe(expectedReading);
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${expectedReading}⟩`,
    );
  });

  it.each([
    ['efts_degraded_response', JsonRpcErrorCode.ServiceUnavailable],
    ['sec_unavailable', JsonRpcErrorCode.ServiceUnavailable],
    ['rate_limited', JsonRpcErrorCode.RateLimited],
  ] as const)('propagates %s from resolveEntityByName', async (reason, code) => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockRejectedValue(
      new McpError(code, `upstream ${reason}`, { reason, retryable: true }),
    );

    const result = await call({ company: 'Elliott Investment Management' });

    const error = wireError(result);
    expect(error.code).toBe(code);
    expect(error.data.reason).toBe(reason);
  });
});

/**
 * An ambiguous_entity error keeps its own item wording and counts every candidate beside the
 * 10 it lists, and a partial list says so (#229); from entity search, the count is SEC's own
 * (#230). The wording is tabled in tests/mcp-server/tools/ambiguous-matches.test.ts.
 */
describe('getInstitutionalHoldingsTool — ambiguous_entity total_matches', () => {
  const RETRY = 'Retry with the exact 10-digit CIK.';
  const SHOWING_15 =
    'Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.';
  const filers = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      cik: String(i).padStart(10, '0'),
      name: `Capital ${i}`,
      ticker: `K${i}`,
    }));
  const listed = (n: number) =>
    filers(n)
      .map((f) => `${f.cik} (${f.name})`)
      .join(', ');

  describe('from the ticker registry (#229)', () => {
    it('counts a complete list as its length, with no sentence', async () => {
      mockApi.resolveCik.mockResolvedValue(filers(2));

      const result = await runToolContract(getInstitutionalHoldingsTool, { company: 'Capital' });

      const error = wireError(result);
      expect(error.message).toBe(
        `'Capital' matches multiple EDGAR entities: 0000000000 (Capital 0), 0000000001 (Capital 1). ${RETRY}`,
      );
      expect(error.data).toMatchObject({
        reason: 'ambiguous_entity',
        matches: filers(2),
        total_matches: 2,
      });
      expect(readCommonMark(blockText(result.content))).toContain(listed(2));
    });

    it('lists 10 of 15 and ends the message with the Showing sentence', async () => {
      mockApi.resolveCik.mockResolvedValue(filers(15));

      const result = await runToolContract(getInstitutionalHoldingsTool, { company: 'Capital' });

      const error = wireError(result);
      expect(error.message).toBe(
        `'Capital' matches multiple EDGAR entities: ${listed(10)}. ${RETRY} ${SHOWING_15}`,
      );
      expect(error.data).toMatchObject({
        reason: 'ambiguous_entity',
        matches: filers(10),
        total_matches: 15,
      });
      expect(readCommonMark(blockText(result.content))).toContain(SHOWING_15);
      expect(mockApi.resolveEntityByName).not.toHaveBeenCalled();
      expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    });
  });

  /** SEC's entity search returns its first 10 hits and counts the rest in hits.total. */
  describe('from EDGAR entity search (#230)', () => {
    const entities = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        cik: String(2026150 + i).padStart(10, '0'),
        name: `Wealth Management ${i} LLC`,
      }));
    const entityList = (n: number) =>
      entities(n)
        .map((e) => `${e.cik} (${e.name})`)
        .join(', ');
    const call = (total: { value: number; relation: string } | undefined, n = 10) => {
      mockApi.resolveCik.mockResolvedValue([]);
      mockApi.resolveEntityByName.mockResolvedValue({ matches: entities(n), total });
      return runToolContract(getInstitutionalHoldingsTool, { company: 'Wealth Management LLC' });
    };

    it("lists SEC's 10 hits of an exact 598 and ends the message with the Showing sentence", async () => {
      const result = await call({ value: 598, relation: 'eq' });

      const error = wireError(result);
      const showing =
        'Showing 10 of 598 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.';
      expect(error.message).toBe(
        `'Wealth Management LLC' matches multiple EDGAR entities: ${entityList(10)}. ${RETRY} ${showing}`,
      );
      expect(error.data).toMatchObject({
        reason: 'ambiguous_entity',
        matches: entities(10),
        total_matches: 598,
      });
      expect(error.data).not.toHaveProperty('total_matches_is_lower_bound');
      expect(readCommonMark(blockText(result.content))).toContain(showing);
      expect(mockApi.getSubmissions).not.toHaveBeenCalled();
    });

    it('reads a gte total as a floor, in the sentence and in data', async () => {
      const result = await call({ value: 10000, relation: 'gte' });

      const error = wireError(result);
      const showing =
        'Showing 10 of at least 10,000 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.';
      expect(error.message).toBe(
        `'Wealth Management LLC' matches multiple EDGAR entities: ${entityList(10)}. ${RETRY} ${showing}`,
      );
      expect(error.data).toMatchObject({
        reason: 'ambiguous_entity',
        matches: entities(10),
        total_matches: 10000,
        total_matches_is_lower_bound: true,
      });
      expect(readCommonMark(blockText(result.content))).toContain(showing);
    });

    it.each([
      ['a total equal to the hits listed', { value: 2, relation: 'eq' }],
      ['no total in the response', undefined],
    ])('counts the hits listed with no sentence for %s', async (_case, total) => {
      const error = wireError(await call(total, 2));

      expect(error.message).toBe(
        `'Wealth Management LLC' matches multiple EDGAR entities: ${entityList(2)}. ${RETRY}`,
      );
      expect(error.data).toMatchObject({ matches: entities(2), total_matches: 2 });
      expect(error.data).not.toHaveProperty('total_matches_is_lower_bound');
    });
  });
});

// --- Offset pagination fallback when no canvas is available (#94) ---

/** An information table of `n` distinct positions with strictly descending values. */
function infoTableWith(n: number): string {
  const rows = Array.from(
    { length: n },
    (_, i) => `  <infoTable>
    <nameOfIssuer>ISSUER ${String(i).padStart(3, '0')}</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>${String(100000000 + i)}</cusip>
    <value>${(n - i) * 1000}</value>
    <shrsOrPrnAmt>
      <sshPrnamt>${(n - i) * 10}</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
    <investmentDiscretion>SOLE</investmentDiscretion>
  </infoTable>`,
  ).join('\n');
  return `<?xml version="1.0" ?>
<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
${rows}
</informationTable>`;
}

/** Identity of one returned holding — CUSIP + market value, independent of page position. */
const holdingIds = (result: {
  holdings: Array<{ cusip?: string | undefined; market_value_usd?: number | undefined }>;
}) => result.holdings.map((h) => `${h.cusip}:${h.market_value_usd}`);

describe('getInstitutionalHoldingsTool offset pagination (#94)', () => {
  beforeEach(() => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
        if (docName === 'infotable.xml') return infoTableWith(12);
        return null;
      },
    );
  });

  it('pages contiguously — two half pages reconstruct the double page exactly', async () => {
    const run = async (offset: number, limit: number) => {
      const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
      const input = getInstitutionalHoldingsTool.input.parse({
        company: '0000102909',
        limit,
        offset,
      });
      return await getInstitutionalHoldingsTool.handler(input, ctx);
    };

    const first = await run(0, 5);
    const second = await run(5, 5);
    const combined = await run(0, 10);

    expect([...holdingIds(first), ...holdingIds(second)]).toEqual(holdingIds(combined));
    expect(first.offset).toBe(0);
    expect(first.next_offset).toBe(5);
    expect(second.offset).toBe(5);
    expect(second.next_offset).toBe(10);
  });

  it('omits next_offset on the last page', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      limit: 5,
      offset: 10,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.holdings).toHaveLength(2);
    expect(result.next_offset).toBeUndefined();
  });

  it('explains an offset past the end instead of claiming an empty information table', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      limit: 5,
      offset: 50,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(result.holdings).toHaveLength(0);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('50');
    expect(notice).not.toContain('13F-NT');
  });

  it('renders both paging controls in format() so content[] matches structuredContent', async () => {
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      limit: 5,
      offset: 5,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);
    const text = blockText(getInstitutionalHoldingsTool.format!(result));

    expect(text).toContain('Page offset: 5');
    expect(text).toContain('Next offset: 10');
  });

  it('leaves the dataframe holding every position regardless of the page window', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
    const input = getInstitutionalHoldingsTool.input.parse({
      company: '0000102909',
      limit: 5,
      offset: 5,
    });
    const result = await getInstitutionalHoldingsTool.handler(input, ctx);

    expect(bridge.registerDataframe.mock.calls[0]![1].rows).toHaveLength(12);
    expect(result.dataset?.row_count).toBe(12);
  });

  describe('staged-dataframe pointer (#104)', () => {
    it('carries the pointer in the truncation guidance when a page caps the positions', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
      const input = getInstitutionalHoldingsTool.input.parse({
        company: '0000102909',
        limit: 5,
      });
      await getInstitutionalHoldingsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      const notice = String(enrichment.notice);
      expect(notice).toContain('df_TEST0_TEST1');
      expect(notice).toContain('secedgar_dataframe_describe');
      expect(notice).toContain('secedgar_dataframe_query');
      expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
    });

    it('names both dataframe tools when the whole filing fit on one page', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
      const input = getInstitutionalHoldingsTool.input.parse({
        company: '0000102909',
        limit: 500,
      });
      await getInstitutionalHoldingsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBeUndefined();
      expect(String(enrichment.notice)).toContain('secedgar_dataframe_describe');
    });

    it('composes the pointer into the offset-past-the-end notice', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
      const input = getInstitutionalHoldingsTool.input.parse({
        company: '0000102909',
        offset: 999,
      });
      const result = await getInstitutionalHoldingsTool.handler(input, ctx);

      expect(result.holdings).toHaveLength(0);
      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toContain('Offset (999)');
      expect(notice).toContain('secedgar_dataframe_describe');
      expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
    });

    it('promises no pointer when the canvas is unavailable', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(undefined);
      const ctx = createMockContext({ errors: getInstitutionalHoldingsTool.errors });
      const input = getInstitutionalHoldingsTool.input.parse({
        company: '0000102909',
        limit: 5,
      });
      const result = await getInstitutionalHoldingsTool.handler(input, ctx);

      expect(result.dataset).toBeUndefined();
      expect(getEnrichment(ctx).truncated).toBe(true);
      expect(String(getEnrichment(ctx).notice ?? '')).not.toContain('secedgar_dataframe_describe');
    });
  });
});

// Through the real argument-parsing path, where `inputAliases` is applied (#115).
describe('getInstitutionalHoldingsTool parameter names (#115)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInstitutionalHoldingsTool, args as never);

  it.each([
    ['company', '0000102909'],
    ['cik', '0000102909'],
    ['ticker', '0000102909'],
    ['ticker_or_cik', '0000102909'],
  ])('accepts %s and hands its value to the handler as company', async (key, value) => {
    const result = await call({ [key]: value });

    expect(result.isError).toBeFalsy();
    expect(mockApi.resolveCik).toHaveBeenCalledWith(value, expect.any(CallScope), {
      nameFallback: false,
    });
    expect(result.structuredContent).toMatchObject({
      filer_cik: '0000102909',
      accession_number: '0000102909-24-000001',
    });
    expect(blockText(result.content)).toContain('13F-HR Holdings');
    expect(blockText(result.content)).toContain('CIK 0000102909');
  });

  it('still rejects an unrelated unknown key by name', async () => {
    const result = await call({ company: '0000102909', bogus: true });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('bogus');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  it('keeps issuer out of the alias set — it names the other direction', async () => {
    const result = await call({ issuer: 'AAPL' });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('issuer');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });
});

// --- Quarters older than the recent window (#117), 13F-NT notices (#133) ---

/** Vanguard-shaped recent window: begins 2025-08-27, holds two 13F-HRs and a 13F-NT. */
const VANGUARD_RECENT: FilingSpec[] = [
  {
    form: '13F-NT',
    accessionNumber: '0000102909-26-002714',
    filingDate: '2026-08-13',
    reportDate: '2026-06-30',
  },
  {
    form: '13F-HR',
    accessionNumber: '0000102909-26-000200',
    filingDate: '2026-01-29',
    reportDate: '2025-12-31',
  },
  {
    form: '13F-HR',
    accessionNumber: '0000102909-25-000900',
    filingDate: '2025-11-07',
    reportDate: '2025-09-30',
  },
  { form: 'SCHEDULE 13G/A', accessionNumber: '0000102909-25-000800', filingDate: '2025-08-27' },
];

const VANGUARD_FILES = [
  {
    name: 'CIK0000102909-submissions-001.json',
    filingCount: 3000,
    filingFrom: '2024-11-04',
    filingTo: '2025-08-25',
  },
  {
    name: 'CIK0000102909-submissions-002.json',
    filingCount: 3000,
    filingFrom: '2023-06-01',
    filingTo: '2024-11-01',
  },
];

const VANGUARD_PAGES: Record<string, FilingsRecent> = {
  'CIK0000102909-submissions-001.json': filingsBlock([
    { form: 'SCHEDULE 13G/A', accessionNumber: 'x-1', filingDate: '2025-08-25' },
    {
      form: '13F-HR',
      accessionNumber: '0001752724-25-100000',
      filingDate: '2025-05-12',
      reportDate: '2025-03-31',
    },
    {
      form: '13F-HR',
      accessionNumber: '0001752724-25-022205',
      filingDate: '2025-02-11',
      reportDate: '2024-12-31',
    },
  ]),
  'CIK0000102909-submissions-002.json': filingsBlock([
    {
      form: '13F-HR',
      accessionNumber: '0001752724-24-200000',
      filingDate: '2024-08-13',
      reportDate: '2024-06-30',
    },
    {
      form: '13F-NT',
      accessionNumber: '0000102909-24-000111',
      filingDate: '2024-05-14',
      reportDate: '2024-03-31',
    },
  ]),
};

describe('getInstitutionalHoldingsTool — quarters older than the recent window (#117)', () => {
  beforeEach(() => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: VANGUARD_RECENT, files: VANGUARD_FILES }),
    );
    mockApi.fetchArchivePage.mockImplementation(async (name: string) => {
      const page = VANGUARD_PAGES[name];
      if (!page) throw new Error(`unexpected archive page ${name}`);
      return page;
    });
  });

  const call = (args: Record<string, unknown>) =>
    runToolContract(getInstitutionalHoldingsTool, args as never);

  it('finds a quarter filed before the recent window on the page covering its end', async () => {
    const result = await call({ ticker_or_cik: '0000102909', quarter: '2024-Q4' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(1);
    expect(mockApi.fetchArchivePage).toHaveBeenCalledWith(
      'CIK0000102909-submissions-001.json',
      expect.any(CallScope),
    );
    expect(result.structuredContent).toMatchObject({
      accession_number: '0001752724-25-022205',
      filing_date: '2025-02-11',
    });
    expect(blockText(result.content)).toContain('Accession: 0001752724-25-022205');
    expect(mockApi.tryGetFilingIndex).toHaveBeenCalledWith(
      '0000102909',
      '0001752724-25-022205',
      expect.any(CallScope),
    );
  });

  it('reads no archive page for a quarter ending on or after the recent window’s oldest date', async () => {
    const result = await call({ company: '0000102909', quarter: '2025-Q3' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ accession_number: '0000102909-25-000900' });
  });

  it('reads no archive page and reports the miss for an in-window quarter with no filing', async () => {
    const err = await caught(
      getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '0000102909', quarter: '2026-Q1' }),
        createMockContext({ errors: getInstitutionalHoldingsTool.errors }),
      ),
    );

    expect(err.data.reason).toBe('no_filings_found');
    expect(err.message).toContain('"2026-Q1"');
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
  });

  it('walks forward and reports the quarter after the pages read hold no match', async () => {
    const err = await caught(
      getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '0000102909', quarter: '2023-Q4' }),
        createMockContext({ errors: getInstitutionalHoldingsTool.errors }),
      ),
    );

    // Forward from the page covering 2023-12-31: page 002, then page 001.
    expect(mockApi.fetchArchivePage.mock.calls.map(([name]) => name)).toEqual([
      'CIK0000102909-submissions-002.json',
      'CIK0000102909-submissions-001.json',
    ]);
    expect(err.data.reason).toBe('no_filings_found');
    expect(err.message).toContain('for quarter "2023-Q4"');
    expect(err.message).toContain('2 archive pages');
    expect(err.message).not.toContain('operating company');
  });

  it('takes the newest-filed 13F-HR for the period within the page that holds it', async () => {
    mockApi.fetchArchivePage.mockResolvedValue(
      filingsBlock([
        {
          form: '13F-HR',
          accessionNumber: '0001752724-25-099999',
          filingDate: '2025-03-01',
          reportDate: '2024-12-31',
        },
        {
          form: '13F-HR',
          accessionNumber: '0001752724-25-022205',
          filingDate: '2025-02-11',
          reportDate: '2024-12-31',
        },
      ]),
    );
    const result = await call({ company: '0000102909', quarter: '2024-Q4' });

    expect(result.structuredContent).toMatchObject({ accession_number: '0001752724-25-099999' });
  });

  it('stops at the shared archive page cap', async () => {
    const files = Array.from({ length: 14 }, (_, i) => ({
      name: `CIK0000102909-submissions-${String(i + 1).padStart(3, '0')}.json`,
      filingCount: 100,
      filingFrom: `${2024 - i}-01-01`,
      filingTo: `${2024 - i}-12-31`,
    }));
    mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings: VANGUARD_RECENT, files }));
    mockApi.fetchArchivePage.mockResolvedValue(
      filingsBlock([
        {
          form: '13F-HR',
          accessionNumber: 'other-period',
          filingDate: '2000-02-01',
          reportDate: '1999-12-31',
        },
      ]),
    );

    const err = await caught(
      getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '0000102909', quarter: '2009-Q4' }),
        createMockContext({ errors: getInstitutionalHoldingsTool.errors }),
      ),
    );

    // All 14 pages end after 2009-12-31; forward from the oldest (014), 10 are read.
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
    expect(mockApi.fetchArchivePage).toHaveBeenNthCalledWith(
      1,
      'CIK0000102909-submissions-014.json',
      expect.any(CallScope),
    );
    expect(err.data.reason).toBe('no_filings_found');
    expect(err.message).toContain('10 archive pages');
    expect(err.message).toContain('page cap');
  });

  it('still routes an operating company to the right tools after the walk (#86)', async () => {
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000789019',
      name: 'MICROSOFT CORP',
      ticker: 'MSFT',
    });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'MICROSOFT CORP',
        tickers: ['MSFT'],
        filings: [
          {
            form: '10-K',
            accessionNumber: 'a',
            filingDate: '2026-07-30',
            reportDate: '2026-06-30',
          },
          { form: '8-K', accessionNumber: 'c', filingDate: '2020-08-07' },
        ],
        files: [
          {
            name: 'CIK0000789019-submissions-001.json',
            filingCount: 2002,
            filingFrom: '2008-08-13',
            filingTo: '2020-08-05',
          },
          {
            name: 'CIK0000789019-submissions-002.json',
            filingCount: 1521,
            filingFrom: '1994-02-14',
            filingTo: '2008-08-11',
          },
        ],
      }),
    );
    mockApi.fetchArchivePage.mockResolvedValue(
      filingsBlock([
        { form: '10-Q', accessionNumber: 'q', filingDate: '2020-04-29', reportDate: '2020-03-31' },
        { form: '10-Q', accessionNumber: 'r', filingDate: '2020-01-29', reportDate: '2019-12-31' },
      ]),
    );

    const err = await caught(
      getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '789019', quarter: '2019-Q4' }),
        createMockContext({ errors: getInstitutionalHoldingsTool.errors }),
      ),
    );

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(1);
    expect(mockApi.fetchArchivePage).toHaveBeenCalledWith(
      'CIK0000789019-submissions-001.json',
      expect.any(CallScope),
    );
    expect(err.data.reason).toBe('no_filings_found');
    expect(err.message).toContain('operating company');
    expect(records(err.data.suggestions).map((s) => s.tool)).toContain('secedgar_find_holders');
  });

  it('walks nothing for a call without a quarter', async () => {
    const result = await call({ company: '0000102909' });

    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ accession_number: '0000102909-26-000200' });
  });
});

describe('getInstitutionalHoldingsTool — 13F-NT notice for the quarter (#133)', () => {
  beforeEach(() => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: VANGUARD_RECENT, files: VANGUARD_FILES }),
    );
    mockApi.fetchArchivePage.mockImplementation(async (name: string) => {
      const page = VANGUARD_PAGES[name];
      if (!page) throw new Error(`unexpected archive page ${name}`);
      return page;
    });
  });

  it('says the manager filed a notice for the quarter, naming its accession', async () => {
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      quarter: '2026-Q2',
    } as never);

    expect(result.isError).toBe(true);
    const text = blockText(result.content);
    expect(text).toContain('13F-NT');
    expect(text).toContain('0000102909-26-002714');
    expect(text).toContain('reported by other managers');
    expect(text).not.toContain('check that the entity is an institutional investment manager');
    expect(text).toContain('secedgar_get_filing');
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'no_filings_found',
          notice_accession_number: '0000102909-26-002714',
          notice_form: '13F-NT',
        },
      },
    });
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
  });

  it('finds a notice on an archive page and stops the walk there', async () => {
    const err = await caught(
      getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '0000102909', quarter: '2024-Q1' }),
        createMockContext({ errors: getInstitutionalHoldingsTool.errors }),
      ),
    );

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(1);
    expect(mockApi.fetchArchivePage).toHaveBeenCalledWith(
      'CIK0000102909-submissions-002.json',
      expect.any(CallScope),
    );
    expect(err.data.notice_accession_number).toBe('0000102909-24-000111');
    expect(recoveryHint(err)).toContain('0000102909-24-000111');
  });

  it('recognizes an amended notice (13F-NT/A)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-NT/A',
            accessionNumber: '0000102909-26-003000',
            filingDate: '2026-09-01',
            reportDate: '2026-06-30',
          },
          ...VANGUARD_RECENT.slice(1),
        ],
      }),
    );
    const err = await caught(
      getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '0000102909', quarter: '2026-Q2' }),
        createMockContext({ errors: getInstitutionalHoldingsTool.errors }),
      ),
    );

    expect(err.data.notice_form).toBe('13F-NT/A');
    expect(err.message).toContain('0000102909-26-003000');
  });

  it('prefers a 13F-HR over a notice for the same period', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          ...VANGUARD_RECENT,
          {
            form: '13F-HR',
            accessionNumber: '0000102909-26-002000',
            filingDate: '2026-08-01',
            reportDate: '2026-06-30',
          },
        ],
      }),
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      quarter: '2026-Q2',
    } as never);

    expect(result.structuredContent).toMatchObject({ accession_number: '0000102909-26-002000' });
  });

  it('names the newest notice for a notice-only manager called without a quarter', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'NOTICE ONLY ADVISORS LLC',
        filings: [
          {
            form: '13F-NT',
            accessionNumber: '0000900000-26-000020',
            filingDate: '2026-08-10',
            reportDate: '2026-06-30',
          },
          {
            form: '13F-NT',
            accessionNumber: '0000900000-26-000010',
            filingDate: '2026-05-11',
            reportDate: '2026-03-31',
          },
          { form: 'SCHEDULE 13G', accessionNumber: 'x', filingDate: '2026-02-01' },
        ],
      }),
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000900000',
    } as never);

    expect(result.isError).toBe(true);
    const text = blockText(result.content);
    expect(text).toContain('13F-NT notice');
    expect(text).toContain('0000900000-26-000020');
    expect(text).toContain('2026-06-30');
    expect(text).toContain('reported by other managers');
    expect(text).not.toContain('not a 13F institutional filer');
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'no_filings_found',
          notice_accession_number: '0000900000-26-000020',
          notice_form: '13F-NT',
          notice_period: '2026-06-30',
        },
      },
    });
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
  });

  it('gives a notice-only manager the quarter miss, not the not-a-13F-filer classification', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'NOTICE ONLY ADVISORS LLC',
        filings: [
          {
            form: '13F-NT',
            accessionNumber: '0000900000-26-000020',
            filingDate: '2026-08-10',
            reportDate: '2026-06-30',
          },
          { form: 'SCHEDULE 13G', accessionNumber: 'x', filingDate: '2026-02-01' },
        ],
      }),
    );
    const err = await caught(
      getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '0000900000', quarter: '2025-Q4' }),
        createMockContext({ errors: getInstitutionalHoldingsTool.errors }),
      ),
    );

    expect(err.data.reason).toBe('no_filings_found');
    expect(err.message).toContain('for quarter "2025-Q4"');
    expect(err.message).not.toContain('not a 13F institutional filer');
    expect(err.data.notice_accession_number).toBeUndefined();
  });

  it('keeps the #86 routing for an entity with neither a 13F-HR nor a 13F-NT, called without a quarter', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'MICROSOFT CORP',
        tickers: ['MSFT'],
        filings: [{ form: '10-K', accessionNumber: 'a', filingDate: '2026-07-30' }],
      }),
    );
    const err = await caught(
      getInstitutionalHoldingsTool.handler(
        getInstitutionalHoldingsTool.input.parse({ company: '789019' }),
        createMockContext({ errors: getInstitutionalHoldingsTool.errors }),
      ),
    );

    expect(err.message).toContain('operating company');
    expect(err.data.notice_accession_number).toBeUndefined();
  });
});

/** Calls each service method received, by name; every one of them but `resolveCik` reaches SEC. */
function serviceCalls(): Record<string, number> {
  return Object.fromEntries(
    Object.entries(mockApi)
      .map(([method, fn]) => [method, fn.mock.calls.length] as const)
      .filter(([, count]) => count > 0),
  );
}

/** The `content[]` text a CommonMark parse reads, asserting it holds each `data` value named. */
function expectDataInText(
  result: Awaited<ReturnType<typeof runToolContract>>,
  keys: readonly string[],
): string {
  const { data } = wireError(result);
  const text = readCommonMark(blockText(result.content));
  for (const key of keys) {
    expect(typeof data[key]).toBe('string');
    expect(text).toContain(String(data[key]));
  }
  return text;
}

/**
 * A quarter the manager filed no 13F-HR for names the filer it resolved to and the newest
 * original 13F-HR the call read, from rows already in hand (#254).
 */
describe('getInstitutionalHoldingsTool — the quarter miss names the filer and its newest 13F-HR (#254)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInstitutionalHoldingsTool, args as never);
  const retryArgs = (cik: string, quarter: string) => JSON.stringify({ company: cik, quarter });
  const listArgs = (cik: string, forms: string[]) => JSON.stringify({ query: cik, forms });
  const retryHint = (cik: string, quarter: string) =>
    `Call this tool with ${retryArgs(cik, quarter)} for the newest 13F-HR found, or list this filer's 13F-HR filings and their periods with secedgar_company_search ${listArgs(cik, ['13F-HR'])}.`;
  const listHint = (cik: string) =>
    `List this filer's 13F-HR and 13F-NT filings and their periods with secedgar_company_search ${listArgs(cik, ['13F-HR', '13F-NT'])}, then call this tool with a quarter one of its 13F-HR filings covers.`;

  /** 13F-HRs for 2024-Q4 (filed 2025-02-14) and 2024-Q1, none for 2024-Q2. */
  const REPORTS: FilingSpec[] = [
    {
      form: '13F-HR',
      accessionNumber: '0000102909-25-000050',
      filingDate: '2025-02-14',
      reportDate: '2024-12-31',
    },
    {
      form: '13F-HR',
      accessionNumber: '0000102909-24-000700',
      filingDate: '2024-05-10',
      reportDate: '2024-03-31',
    },
  ];

  it('names the filer, its CIK, and the newest 13F-HR quarter on both surfaces, sending no request for them', async () => {
    mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings: REPORTS }));

    const result = await call({ company: '0000102909', quarter: '2024-Q2' });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe(
      `No 13F-HR filings found for '0000102909' (VANGUARD GROUP INC, CIK 0000102909) for quarter "2024-Q2". The newest 13F-HR found covers 2024-Q4, filed 2025-02-14.`,
    );
    expect(error.data).toEqual({
      reason: 'no_filings_found',
      recovery: { hint: retryHint('0000102909', '2024-Q4') },
      resolved_cik: '0000102909',
      resolved_name: 'VANGUARD GROUP INC',
      latest_quarter: '2024-Q4',
    });
    const text = expectDataInText(result, ['resolved_cik', 'resolved_name', 'latest_quarter']);
    expect(text).toContain('filed 2025-02-14');
    // The hint's calls render as code, so a copied call carries no Markdown escapes.
    expect(text).toContain(`⟨code_inline:${retryArgs('0000102909', '2024-Q4')}⟩`);
    expect(text).toContain(`⟨code_inline:${listArgs('0000102909', ['13F-HR'])}⟩`);
    expect(text).not.toContain('check that the entity is an institutional investment manager');
    expect(serviceCalls()).toEqual({ resolveCik: 1, getSubmissions: 1 });
  });

  it.each([
    {
      path: 'a name EDGAR entity search resolves',
      company: 'Coatue Management',
      arrange: () => {
        mockApi.resolveCik.mockResolvedValue([]);
        mockApi.resolveEntityByName.mockResolvedValue({
          matches: [{ cik: '0001135730', name: 'COATUE MANAGEMENT LLC' }],
          total: { value: 1, relation: 'eq' },
        });
      },
      cik: '0001135730',
      name: 'COATUE MANAGEMENT LLC',
      // The name fallback reads the ticker index alone, for a company once listed by the name.
      requests: {
        resolveCik: 1,
        resolveEntityByName: 1,
        resolveNameFallback: 1,
        getSubmissions: 1,
      },
    },
    {
      path: 'a CIK absent from the ticker file',
      company: '0001135730',
      arrange: () => mockApi.resolveCik.mockResolvedValue({ cik: '0001135730' }),
      cik: '0001135730',
      name: 'COATUE MANAGEMENT LLC',
      requests: { resolveCik: 1, getSubmissions: 1 },
    },
    {
      path: 'a ticker',
      company: 'BRK-B',
      arrange: () =>
        mockApi.resolveCik.mockResolvedValue({
          cik: '0001067983',
          name: 'BERKSHIRE HATHAWAY INC',
          ticker: 'BRK-B',
        }),
      cik: '0001067983',
      name: 'BERKSHIRE HATHAWAY INC',
      requests: { resolveCik: 1, getSubmissions: 1 },
    },
  ])('carries the same fields for $path', async ({ company, arrange, cik, name, requests }) => {
    arrange();
    mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ name, filings: REPORTS }));

    const result = await call({ company, quarter: '2026-Q4' });

    const error = wireError(result);
    expect(error.message).toBe(
      `No 13F-HR filings found for '${company}' (${name}, CIK ${cik}) for quarter "2026-Q4". The newest 13F-HR found covers 2024-Q4, filed 2025-02-14.`,
    );
    expect(error.data).toMatchObject({
      reason: 'no_filings_found',
      resolved_cik: cik,
      resolved_name: name,
      latest_quarter: '2024-Q4',
      recovery: { hint: retryHint(cik, '2024-Q4') },
    });
    expectDataInText(result, ['resolved_cik', 'resolved_name', 'latest_quarter']);
    expect(serviceCalls()).toEqual(requests);
  });

  it('never takes a later-period 13F-HR/A for the newest 13F-HR', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR/A',
            accessionNumber: '0000102909-25-000090',
            filingDate: '2025-05-20',
            reportDate: '2025-03-31',
          },
          ...REPORTS,
        ],
      }),
    );

    const error = wireError(await call({ company: '0000102909', quarter: '2024-Q2' }));

    expect(error.data.latest_quarter).toBe('2024-Q4');
    expect(error.message).toContain('The newest 13F-HR found covers 2024-Q4, filed 2025-02-14.');
  });

  it('never takes a later-period 13F-NT for the newest 13F-HR', async () => {
    // VANGUARD_RECENT: a 13F-NT for 2026-06-30 above 13F-HRs for 2025-12-31 and 2025-09-30.
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: VANGUARD_RECENT, files: VANGUARD_FILES }),
    );

    const result = await call({ company: '0000102909', quarter: '2026-Q1' });

    const error = wireError(result);
    expect(error.data.latest_quarter).toBe('2025-Q4');
    expect(error.message).toBe(
      `No 13F-HR filings found for '0000102909' (VANGUARD GROUP INC, CIK 0000102909) for quarter "2026-Q1". The newest 13F-HR found covers 2025-Q4, filed 2026-01-29.`,
    );
    expect(serviceCalls()).toEqual({ resolveCik: 1, getSubmissions: 1 });
  });

  it('takes a calendar quarter end only, never a later 13F-HR period off one', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR',
            accessionNumber: '0000102909-25-000070',
            filingDate: '2025-03-10',
            reportDate: '2025-01-31',
          },
          ...REPORTS,
        ],
      }),
    );

    const error = wireError(await call({ company: '0000102909', quarter: '2024-Q2' }));

    expect(error.data.latest_quarter).toBe('2024-Q4');
  });

  it('takes the latest period, never a 13F-HR for an older quarter filed after it', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          // A late original for 2024-Q1, filed after the 2024-Q4 report.
          {
            form: '13F-HR',
            accessionNumber: '0000102909-25-000120',
            filingDate: '2025-03-20',
            reportDate: '2024-03-31',
          },
          {
            form: '13F-HR',
            accessionNumber: '0000102909-25-000050',
            filingDate: '2025-02-14',
            reportDate: '2024-12-31',
          },
        ],
      }),
    );

    const error = wireError(await call({ company: '0000102909', quarter: '2024-Q2' }));

    expect(error.data.latest_quarter).toBe('2024-Q4');
    expect(error.data.recovery).toEqual({ hint: retryHint('0000102909', '2024-Q4') });
    expect(error.message).toBe(
      `No 13F-HR filings found for '0000102909' (VANGUARD GROUP INC, CIK 0000102909) for quarter "2024-Q2". The newest 13F-HR found covers 2024-Q4, filed 2025-02-14.`,
    );
  });

  it.each([
    ['newest filed first', ['0000102909-25-000080', '0000102909-25-000050']],
    ['oldest filed first', ['0000102909-25-000050', '0000102909-25-000080']],
  ])('names the newest-filed 13F-HR for a period filed twice, listed %s', async (_, order) => {
    const filed: Record<string, string> = {
      '0000102909-25-000080': '2025-03-01',
      '0000102909-25-000050': '2025-02-14',
    };
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: order.map((accessionNumber) => ({
          form: '13F-HR',
          accessionNumber,
          filingDate: filed[accessionNumber] ?? '',
          reportDate: '2024-12-31',
        })),
      }),
    );

    const error = wireError(await call({ company: '0000102909', quarter: '2024-Q2' }));

    expect(error.message).toContain('The newest 13F-HR found covers 2024-Q4, filed 2025-03-01.');
  });

  it("names a notice-only manager and carries no newest quarter, the notice's later period included", async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000900000' });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'NOTICE ONLY ADVISORS LLC',
        filings: [
          {
            form: '13F-NT',
            accessionNumber: '0000900000-26-000020',
            filingDate: '2026-08-10',
            reportDate: '2026-06-30',
          },
          { form: 'SCHEDULE 13G', accessionNumber: 'x', filingDate: '2026-02-01' },
        ],
      }),
    );

    const result = await call({ company: '0000900000', quarter: '2025-Q4' });

    const error = wireError(result);
    expect(error.message).toBe(
      `No 13F-HR filings found for '0000900000' (NOTICE ONLY ADVISORS LLC, CIK 0000900000) for quarter "2025-Q4".`,
    );
    expect(error.data).toEqual({
      reason: 'no_filings_found',
      recovery: { hint: listHint('0000900000') },
      resolved_cik: '0000900000',
      resolved_name: 'NOTICE ONLY ADVISORS LLC',
    });
    const text = expectDataInText(result, ['resolved_cik', 'resolved_name']);
    expect(text).not.toContain('newest 13F-HR');
    expect(text).toContain(`⟨code_inline:${listArgs('0000900000', ['13F-HR', '13F-NT'])}⟩`);
  });

  it('keeps the Searched sentence after a walk and counts 13F-HRs on the pages read', async () => {
    // No 13F row in the recent window; the pages read hold 13F-HRs up to 2025-03-31.
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [{ form: 'SCHEDULE 13G/A', accessionNumber: 'x', filingDate: '2025-08-27' }],
        files: VANGUARD_FILES,
      }),
    );
    mockApi.fetchArchivePage.mockImplementation(async (name: string) => {
      const page = VANGUARD_PAGES[name];
      if (!page) throw new Error(`unexpected archive page ${name}`);
      return page;
    });

    const result = await call({ company: '0000102909', quarter: '2023-Q4' });

    const error = wireError(result);
    expect(error.message).toBe(
      `No 13F-HR filings found for '0000102909' (VANGUARD GROUP INC, CIK 0000102909) for quarter "2023-Q4". Searched the recent submissions window and 2 archive pages filed from 2023-06-01 forward. The newest 13F-HR found covers 2025-Q1, filed 2025-05-12.`,
    );
    expect(error.data.latest_quarter).toBe('2025-Q1');
    expect(error.data.recovery).toEqual({ hint: retryHint('0000102909', '2025-Q1') });
    expectDataInText(result, ['resolved_cik', 'resolved_name', 'latest_quarter']);
    // The walk's two pages, and no read past them for the miss.
    expect(serviceCalls()).toEqual({ resolveCik: 1, getSubmissions: 1, fetchArchivePage: 2 });
  });

  it('keeps the whole Searched sentence after a walk the recent window answers the newest 13F-HR for', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ filings: VANGUARD_RECENT, files: VANGUARD_FILES }),
    );
    mockApi.fetchArchivePage.mockImplementation(async (name: string) => {
      const page = VANGUARD_PAGES[name];
      if (!page) throw new Error(`unexpected archive page ${name}`);
      return page;
    });

    const error = wireError(await call({ company: '0000102909', quarter: '2023-Q4' }));

    expect(error.message).toContain(
      ' Searched the recent submissions window and 2 archive pages filed from 2023-06-01 forward.',
    );
    expect(serviceCalls()).toEqual({ resolveCik: 1, getSubmissions: 1, fetchArchivePage: 2 });
  });

  it('says "in its recent submissions window", not a quarter, for a call without one whose window holds only amendments', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        filings: [
          {
            form: '13F-HR/A',
            accessionNumber: '0000102909-26-000300',
            filingDate: '2026-03-01',
            reportDate: '2025-12-31',
          },
        ],
      }),
    );

    const result = await call({ company: '0000102909' });

    const error = wireError(result);
    expect(error.message).toBe(
      `No 13F-HR filings found for '0000102909' (VANGUARD GROUP INC, CIK 0000102909) in its recent submissions window.`,
    );
    expect(error.data).toEqual({
      reason: 'no_filings_found',
      recovery: { hint: listHint('0000102909') },
      resolved_cik: '0000102909',
      resolved_name: 'VANGUARD GROUP INC',
    });
    expect(blockText(result.content)).not.toContain('undefined');
    // The contract's `when` for the reason names this path.
    const declared = getInstitutionalHoldingsTool.errors?.find(
      (e) => e.reason === 'no_filings_found',
    );
    expect(declared?.when).toContain(
      'with no quarter the recent window holds only 13F-HR/A amendments',
    );
  });
});

/**
 * With no quarter the tool reads the 13F-HR with the latest period, and says when the manager
 * has filed a 13F for a later one or none for a quarter whose reports are in (#330). Filing
 * rows are SEC's own unless a case names its own.
 */
describe('getInstitutionalHoldingsTool — the newest report, and whether it is current (#330)', () => {
  const row = (
    form: string,
    reportDate: string,
    filingDate: string,
    accessionNumber: string,
  ): FilingSpec => ({ form, reportDate, filingDate, accessionNumber });

  /** Serve `filings`, a cover for `period`, and hold today to `today`. */
  function file(
    filings: FilingSpec[],
    {
      period,
      today = '2026-12-21',
      files = [],
    }: { period: string; today?: string; files?: SubmissionsResponse['filings']['files'] },
  ) {
    vi.setSystemTime(new Date(`${today}T12:00:00Z`));
    mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings, files }));
    const [year, month, day] = period.split('-');
    const cover = PRIMARY_DOC_XML.replace('12-31-2024', period ? `${month}-${day}-${year}` : '');
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik, _accession, document) =>
      document === 'primary_doc.xml' ? cover : INFO_TABLE_XML,
    );
  }

  const call = (args: Record<string, unknown> = {}) =>
    runToolContract(getInstitutionalHoldingsTool, { company: '0000102909', ...args } as never);
  const noticeOf = (result: Awaited<ReturnType<typeof call>>) =>
    (result.structuredContent as { notice?: string }).notice;
  const accessionOf = (result: Awaited<ReturnType<typeof call>>) =>
    (result.structuredContent as { accession_number?: string }).accession_number;
  const NOT_CURRENT = 'are not current';

  const VANGUARD = [
    row('13F-NT', '2026-09-30', '2026-11-13', '0000102909-26-002727'),
    row('13F-NT', '2026-06-30', '2026-08-13', '0000102909-26-002714'),
    row('13F-NT', '2026-03-31', '2026-05-08', '0000102909-26-002707'),
    row('13F-HR', '2025-12-31', '2026-01-29', '0000102909-26-000031'),
    row('13F-HR', '2025-09-30', '2025-11-07', '0000102909-25-000353'),
  ];
  const VANGUARD_SUPERSEDED =
    "These holdings are as of 2025-12-31 and are not current: a 13F-NT for the later period 2026-09-30 is on file (accession 0000102909-26-002727, filed 2026-11-13), so other managers now report this manager's holdings. Read notice 0000102909-26-002727 with secedgar_get_filing — its cover page lists the managers reporting these holdings — then call this tool with one of those managers' CIKs.";

  it('names the newest 13F-NT covering a later period, on both surfaces, with no added request (Vanguard)', async () => {
    file(VANGUARD, { period: '2025-12-31' });
    const result = await call();

    expect(accessionOf(result)).toBe('0000102909-26-000031');
    expect(noticeOf(result)).toBe(VANGUARD_SUPERSEDED);
    expect(readCommonMark(allText(result))).toContain(VANGUARD_SUPERSEDED);
    expect(serviceCalls()).toEqual({
      resolveCik: 1,
      getSubmissions: 1,
      tryGetFilingIndex: 1,
      tryGetFilingDocument: 2,
      getCusipTickers: 1,
    });
  });

  it('leaves a call that names the quarter as it was', async () => {
    file(VANGUARD, { period: '2025-12-31' });
    const result = await call({ quarter: '2025-Q4' });

    expect(accessionOf(result)).toBe('0000102909-26-000031');
    expect(noticeOf(result)).toBeUndefined();
  });

  it('returns the latest period, never an older quarter filed after it (Permanent Capital)', async () => {
    file(
      [
        row('13F-HR', '2024-03-31', '2026-12-11', '0001951757-26-002006'),
        row('13F-HR', '2024-09-30', '2026-12-11', '0001951757-26-002005'),
        row('13F-HR', '2025-06-30', '2026-12-11', '0001951757-26-002004'),
        row('13F-HR', '2026-09-30', '2026-11-12', '0001951757-26-001913'),
        row('13F-HR', '2026-06-30', '2026-08-12', '0001951757-26-001242'),
      ],
      { period: '2026-09-30' },
    );
    const result = await call();

    expect(accessionOf(result)).toBe('0001951757-26-001913');
    expect(noticeOf(result)).toBeUndefined();
  });

  it('takes the latest filed of two 13F-HRs for the latest period, whatever the listing order', async () => {
    file(
      [
        row('13F-HR', '2026-09-30', '2026-11-02', 'first'),
        row('13F-HR', '2026-09-30', '2026-11-13', 'second'),
      ],
      { period: '2026-09-30' },
    );
    expect(accessionOf(await call())).toBe('second');
  });

  const BLACKROCK_FINANCE = [
    row('13F-HR', '2024-06-30', '2024-08-13', '0001086364-24-008417'),
    row('13F-HR', '2024-03-31', '2024-05-10', '0001086364-24-007638'),
    row('13F-HR', '2023-12-31', '2024-02-13', '0001086364-24-006999'),
  ];

  it('says no later 13F is on file, on both surfaces, for a manager that filed none (BlackRock Finance)', async () => {
    file(BLACKROCK_FINANCE, { period: '2024-06-30' });
    const result = await call();
    const notice =
      'These holdings are as of 2024-06-30 and are not current: no later 13F is on file for any period after that, and 2026-Q3 ended more than 50 days ago.';

    expect(accessionOf(result)).toBe('0001086364-24-008417');
    expect(noticeOf(result)).toBe(notice);
    expect(readCommonMark(allText(result))).toContain(notice);
    expect(notice).not.toMatch(/late\b|delinquent|overdue|stopped/i);
  });

  it.each([
    // 2026-Q3 ended 09-30: 11-19 is day 50, 11-20 day 51.
    ['2026-06-30', '2026-11-19', undefined],
    ['2026-06-30', '2026-11-20', '2026-Q3'],
    // The year turns: 2025-Q4 ended 12-31, so 2026-02-19 is day 50.
    ['2025-09-30', '2026-02-19', undefined],
    ['2025-09-30', '2026-02-20', '2025-Q4'],
    // The newest quarter due is the report's own.
    ['2026-09-30', '2026-12-21', undefined],
    ['2026-09-30', '2027-02-19', undefined],
    // A 13F-HR dated a day short of its quarter's end is that quarter's report
    // (Research Affiliates, 0001337848-08-000005, period 2008-03-30).
    ['2008-03-30', '2008-05-21', undefined],
    ['2008-03-30', '2008-08-20', '2008-Q2'],
  ])('a report for %s, read on %s, is behind %s', async (period, today, quarter) => {
    file([row('13F-HR', period, today, 'only')], { period, today });
    const result = await call();

    expect(accessionOf(result)).toBe('only');
    expect(noticeOf(result)).toBe(
      quarter &&
        `These holdings are as of ${period} and are not current: no later 13F is on file for any period after that, and ${quarter} ended more than 50 days ago.`,
    );
  });

  it.each<[string, FilingSpec[]]>([
    ['the same period', [row('13F-NT', '2026-09-30', '2026-11-16', 'nt')]],
    ['an earlier period', [row('13F-NT', '2026-06-30', '2026-08-14', 'nt')]],
    [
      'an old period, amended recently (PIMCO filed 2017 periods in 2024)',
      [row('13F-NT/A', '2017-09-30', '2026-12-01', 'nt-a')],
    ],
  ])('adds nothing for a notice covering %s', async (_label, notices) => {
    file([...notices, row('13F-HR', '2026-09-30', '2026-11-13', 'report')], {
      period: '2026-09-30',
    });
    const result = await call();

    expect(accessionOf(result)).toBe('report');
    expect(noticeOf(result)).toBeUndefined();
  });

  it.each<[string, string, FilingSpec[]]>([
    [
      'the 13F-NT/A filed after the 13F-NT (Mendon Capital)',
      '13F-NT/A for the later period 2026-09-30 is on file (accession 0001177043-26-000007, filed 2026-11-17)',
      [
        row('13F-NT', '2026-09-30', '2026-11-13', '0001177043-26-000006'),
        row('13F-NT/A', '2026-09-30', '2026-11-17', '0001177043-26-000007'),
      ],
    ],
    [
      'the latest period over an earlier one amended after it (Research Affiliates)',
      '13F-NT/A for the later period 2025-12-31 is on file (accession 0001337848-26-000002, filed 2026-03-04)',
      [
        row('13F-NT/A', '2025-09-30', '2026-03-04', '0001337848-26-000003'),
        row('13F-NT/A', '2025-12-31', '2026-03-04', '0001337848-26-000002'),
        row('13F-NT', '2025-12-31', '2026-02-06', '0001337848-26-000001'),
      ],
    ],
  ])('names %s', async (_label, named, notices) => {
    file([...notices, row('13F-HR', '2025-06-30', '2025-08-11', 'report')], {
      period: '2025-06-30',
    });
    expect(noticeOf(await call())).toContain(named);
  });

  it('adds nothing for a manager back to filing its own report after a notice', async () => {
    file(
      [
        row('13F-HR', '2026-09-30', '2026-11-13', 'newest'),
        row('13F-NT', '2026-06-30', '2026-08-13', 'notice'),
        row('13F-HR', '2026-03-31', '2026-05-13', 'older'),
      ],
      { period: '2026-09-30' },
    );
    const result = await call();

    expect(accessionOf(result)).toBe('newest');
    expect(noticeOf(result)).toBeUndefined();
  });

  it.each([
    ['blank in the feed and on the cover page', '', '', undefined],
    ['off a quarter end', '2026-08-31', '2026-08-31', undefined],
    // The cover page supplies what the feed leaves out.
    ['blank in the feed only', '', '2024-06-30', '2024-06-30'],
  ])('returns the only 13F-HR when its period is %s', async (_label, feed, cover, asOf) => {
    file([row('13F-HR', feed, '2026-11-13', 'only')], { period: cover });
    const result = await call();

    expect(result.isError).toBeFalsy();
    expect(accessionOf(result)).toBe('only');
    if (asOf) expect(noticeOf(result)).toContain(`as of ${asOf} and ${NOT_CURRENT}`);
    // An unknown period supports no claim about being current.
    else expect(noticeOf(result) ?? '').not.toContain(NOT_CURRENT);
  });

  it('prefers a dated 13F-HR to one with a blank period', async () => {
    file(
      [
        row('13F-HR', '', '2026-12-01', 'undated'),
        row('13F-HR', '2026-09-30', '2026-11-13', 'dated'),
      ],
      { period: '2026-09-30' },
    );
    expect(accessionOf(await call())).toBe('dated');
  });

  /** A late report for 2024-Q1 alone in the recent window, its later filings on an archive page. */
  const LATE = row('13F-HR', '2024-03-31', '2026-12-11', 'late');
  const ARCHIVE = [
    { name: 'archive', filingCount: 1, filingFrom: '2024-04-01', filingTo: '2026-12-10' },
  ];

  it.each<[string, FilingSpec[], string]>([
    [
      'a 13F-HR, over a notice for the same period, with the quarter to pass',
      [
        row('13F-NT/A', '2026-09-30', '2026-11-20', 'nt'),
        row('13F-HR', '2026-09-30', '2026-11-13', 'newer'),
        row('13F-NT', '2026-06-30', '2026-08-13', 'nt-2'),
      ],
      'a 13F-HR for the later period 2026-09-30 is on file (accession newer, filed 2026-11-13). Pass quarter "2026-Q3" to read it.',
    ],
    [
      'a 13F-HR no quarter names, by accession',
      [row('13F-HR', '2026-08-31', '2026-11-13', 'off')],
      'a 13F-HR for the later period 2026-08-31 is on file (accession off, filed 2026-11-13). Read it with secedgar_get_filing.',
    ],
    [
      'an amendment whose original was not found, by accession',
      [row('13F-HR/A', '2026-09-30', '2026-11-13', 'hr-a')],
      'a 13F-HR/A for the later period 2026-09-30 is on file (accession hr-a, filed 2026-11-13). Read it with secedgar_get_filing.',
    ],
  ])('names a later report the amendment search found: %s', async (_label, archived, named) => {
    file([LATE], { period: '2024-03-31', files: ARCHIVE });
    mockApi.fetchArchivePage.mockResolvedValue(filingsBlock(archived));
    const result = await call();

    expect(accessionOf(result)).toBe('late');
    expect(noticeOf(result)).toBe(
      `These holdings are as of 2024-03-31 and are not current: ${named}`,
    );
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => void]>([
    [
      'SEC fails the archive read',
      () =>
        mockApi.fetchArchivePage.mockRejectedValue(
          new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC unavailable'),
        ),
    ],
    ['the page cap stops it', () => mockApi.fetchArchivePage.mockResolvedValue(filingsBlock([]))],
  ])('claims no absence when the filings read are incomplete: %s', async (_label, arrange) => {
    file([LATE], {
      period: '2024-03-31',
      files: Array.from({ length: 11 }, (_, i) => ({ ...at(ARCHIVE, 0), name: `archive-${i}` })),
    });
    arrange();
    const result = await call();

    expect(result.structuredContent).toMatchObject({ amendment_search_complete: false });
    const notice = noticeOf(result) ?? '';
    expect(notice).toMatch(
      /^These holdings are as of 2024-03-31 and are not current: 2026-Q3 ended more than 50 days ago\. No 13F for a later period was found, but the filings read do not cover every one since then, so one may be on file\. Amendment discovery is incomplete/,
    );
    expect(notice).not.toContain('no later 13F is on file');
  });

  it('still names a later notice when the archive read fails', async () => {
    file([row('13F-NT', '2026-09-30', '2026-12-14', 'nt'), LATE], {
      period: '2024-03-31',
      files: ARCHIVE,
    });
    mockApi.fetchArchivePage.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'SEC unavailable'),
    );
    expect(noticeOf(await call())).toMatch(
      /^These holdings are as of 2024-03-31 and are not current: a 13F-NT for the later period 2026-09-30 is on file .* Amendment discovery is incomplete/,
    );
  });

  it.each([
    ['a capped page', { limit: 1 }, 'secedgar_dataframe_describe'],
    ['a whole page', {}, 'secedgar_dataframe_describe'],
    ['an offset past the end', { offset: 50 }, 'Offset (50) is at or past the 2 positions'],
  ])('comes first in the one notice, before the text for %s', async (_label, args, after) => {
    file(VANGUARD, { period: '2025-12-31' });
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
    const notice = noticeOf(await call(args)) ?? '';

    expect(notice.startsWith(VANGUARD_SUPERSEDED)).toBe(true);
    expect(notice.indexOf(after)).toBeGreaterThan(VANGUARD_SUPERSEDED.length);
  });

  it('comes before the empty-table text', async () => {
    file(BLACKROCK_FINANCE, { period: '2024-06-30' });
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik, _accession, document) =>
      document === 'primary_doc.xml'
        ? PRIMARY_DOC_XML.replace('12-31-2024', '06-30-2024')
        : '<informationTable/>',
    );
    expect(noticeOf(await call())).toMatch(
      /^These holdings are as of 2024-06-30 and are not current: .* ago\. The information table for this filing contained no holdings rows\./,
    );
  });

  it('names a notice-only manager’s notice for the latest period, not the last filed', async () => {
    file(
      [
        row('13F-NT/A', '2025-09-30', '2026-03-04', '0001337848-26-000003'),
        row('13F-NT/A', '2025-12-31', '2026-03-04', '0001337848-26-000002'),
        row('13F-NT', '2025-12-31', '2026-02-06', '0001337848-26-000001'),
      ],
      { period: '2025-12-31' },
    );
    const error = wireError(await call());

    expect(error.data).toMatchObject({
      reason: 'no_filings_found',
      notice_accession_number: '0001337848-26-000002',
      notice_period: '2025-12-31',
    });
  });
});

/**
 * The #86 operating-company miss carries `resolved_cik` and its `suggestions` in `data`; its
 * message names the CIK and every suggested tool, so `content[]` carries the same facts (#254).
 */
describe('getInstitutionalHoldingsTool — operating-company miss on both surfaces (#86, #254)', () => {
  const OPERATING_FORMS: FilingSpec[] = [
    { form: '10-K', accessionNumber: 'a', filingDate: '2025-10-31', reportDate: '2025-09-27' },
    { form: '10-Q', accessionNumber: 'b', filingDate: '2026-05-01', reportDate: '2026-03-28' },
    { form: '8-K', accessionNumber: 'c', filingDate: '2026-04-30' },
    { form: '8-K/A', accessionNumber: 'd', filingDate: '2026-03-02' },
  ];

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ name: 'Apple Inc.', tickers: ['AAPL'], filings: OPERATING_FORMS }),
    );
  });

  const call = (args: Record<string, unknown>) =>
    runToolContract(getInstitutionalHoldingsTool, args as never);

  it('keeps its reason, data keys, and suggestions', async () => {
    const { code, data } = wireError(await call({ company: 'AAPL', quarter: '2026-Q2' }));

    expect(code).toBe(JsonRpcErrorCode.NotFound);
    expect(Object.keys(data).sort()).toEqual([
      'reason',
      'recovery',
      'resolved_cik',
      'resolved_name',
      'suggestions',
    ]);
    expect(data).toMatchObject({
      reason: 'no_filings_found',
      resolved_cik: '0000320193',
      resolved_name: 'Apple Inc.',
    });
    expect(records(data.suggestions).map((s) => s.tool)).toEqual([
      'secedgar_find_holders',
      'secedgar_get_financials',
      'secedgar_search_filings',
    ]);
  });

  it('names the CIK and every suggested tool in content[]', async () => {
    const result = await call({ company: 'AAPL', quarter: '2026-Q2' });

    const text = expectDataInText(result, ['resolved_cik', 'resolved_name']);
    expect(text).toContain('resolves to Apple Inc. (AAPL, CIK 0000320193), an operating company');
    for (const { tool } of records(wireError(result).data.suggestions)) {
      expect(text).toContain(String(tool));
    }
  });

  it('names the CIK alone for a filer with no ticker', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000999999' });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({ name: 'PRIVATE OPERATOR INC', filings: OPERATING_FORMS }),
    );

    const result = await call({ company: '0000999999' });

    const text = expectDataInText(result, ['resolved_cik', 'resolved_name']);
    expect(text).toContain(
      'resolves to PRIVATE OPERATOR INC (CIK 0000999999), an operating company',
    );
  });

  // A newly listed foreign issuer (MDA Space) has filed 6-Ks and nothing else yet.
  it.each(['20-F', '20-F/A', '40-F', '40-F/A', '6-K', '6-K/A'])(
    'routes a foreign issuer whose only report is a %s (#396)',
    async (form) => {
      mockApi.resolveCik.mockResolvedValue({ cik: '0001857047' });
      mockApi.getSubmissions.mockResolvedValue(
        buildSubmissions({
          name: 'MDA Space Ltd.',
          tickers: ['MDA'],
          filings: [
            { form, accessionNumber: 'a', filingDate: '2026-11-10', reportDate: '2026-09-30' },
            { form: 'SCHEDULE 13G', accessionNumber: 'b', filingDate: '2026-11-13' },
          ],
        }),
      );

      const result = await call({ company: 'MDA' });

      expect(blockText(result.content)).toContain(
        `resolves to MDA Space Ltd. (MDA, CIK 0001857047), an operating company (files ${form}), not an institutional investment manager. To find which managers hold it, use secedgar_find_holders`,
      );
      const { data } = wireError(result);
      expect(records(data.suggestions).map((s) => s.tool)).toEqual([
        'secedgar_find_holders',
        'secedgar_get_financials',
        'secedgar_search_filings',
      ]);
      expect(bag(data.recovery).hint).toContain('secedgar_find_holders with issuer "MDA"');
    },
  );

  it('keeps the notice answer for a foreign bank that files 6-Ks and 13F notices (#396)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000312069' });
    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'BARCLAYS PLC',
        filings: [
          { form: '6-K', accessionNumber: 'a', filingDate: '2026-11-20' },
          {
            form: '13F-NT',
            accessionNumber: 'b',
            filingDate: '2026-11-13',
            reportDate: '2026-09-30',
          },
        ],
      }),
    );

    const text = blockText((await call({ company: '0000312069' })).content);

    expect(text).toContain('it filed a 13F-NT notice');
    expect(text).not.toContain('operating company');
  });
});

describe('getInstitutionalHoldingsTool — filer_name entity decoding (#132)', () => {
  const primaryDoc = (name: string, prefix = '') => `<?xml version="1.0"?>
<${prefix}edgarSubmission>
  <${prefix}headerData><${prefix}filerInfo><${prefix}periodOfReport>12-31-2025</${prefix}periodOfReport></${prefix}filerInfo></${prefix}headerData>
  <${prefix}formData><${prefix}coverPage>
    <${prefix}reportCalendarOrQuarter>12-31-2025</${prefix}reportCalendarOrQuarter>
    <${prefix}filingManager><${prefix}name>${name}</${prefix}name><${prefix}address><${prefix}city>NEW YORK</${prefix}city></${prefix}address></${prefix}filingManager>
  </${prefix}coverPage>
  <${prefix}signatureBlock><${prefix}name>Jane Signer</${prefix}name></${prefix}signatureBlock></${prefix}formData>
</${prefix}edgarSubmission>`;

  function servePrimaryDoc(xml: string) {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return xml;
        if (docName === 'infotable.xml') return INFO_TABLE_XML;
        return null;
      },
    );
  }

  it('decodes &amp; in structuredContent, content, and the dataframe', async () => {
    servePrimaryDoc(primaryDoc('JPMORGAN CHASE &amp; CO'));
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
    } as never);

    expect(result.structuredContent).toMatchObject({
      filer_name: 'JPMORGAN CHASE & CO',
      reporting_period: '2025-12-31',
    });
    expect(blockText(result.content)).toContain('**13F-HR Holdings** — JPMORGAN CHASE & CO');
    expect(blockText(result.content)).not.toContain('&amp;');
    const rows = bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [];
    expect(rows[0]?.filer_name).toBe('JPMORGAN CHASE & CO');
  });

  it('decodes the predefined entities and numeric references, leaving unknown ones untouched', async () => {
    servePrimaryDoc(
      primaryDoc('A &lt;B&gt; &quot;C&quot; &apos;D&apos; &#38; &#x26; &foo; &constructor;'),
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
    } as never);

    expect(result.structuredContent).toMatchObject({
      filer_name: `A <B> "C" 'D' & & &foo; &constructor;`,
    });
  });

  it('reads a namespace-prefixed cover page the same way', async () => {
    servePrimaryDoc(primaryDoc('SMITH &amp; WESSON ADVISORS', 'ns1:'));
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
    } as never);

    expect(result.structuredContent).toMatchObject({
      filer_name: 'SMITH & WESSON ADVISORS',
      reporting_period: '2025-12-31',
    });
  });
});

// ---------------------------------------------------------------------------
// content[] values: market value scale (#222) and SEC strings (#221)
// ---------------------------------------------------------------------------

/**
 * A position's market value scaled by magnitude beside its exact amount (#222). The scale rule
 * itself is tabled in tests/mcp-server/tools/format-usd.test.ts; these cases prove the wiring.
 */
describe('getInstitutionalHoldingsTool — market value rendering (#222)', () => {
  /** format() text of a one-position page whose market value is `value`. */
  const render = (value: number) =>
    blockText(
      getInstitutionalHoldingsTool.format!(
        getInstitutionalHoldingsTool.output.parse({
          filer_name: 'Manager LLC',
          filer_cik: '0000102909',
          filing_date: '2025-02-14',
          accession_number: '0000102909-25-000001',
          composed_accessions: ['0000102909-25-000001'],
          total_holdings_in_filing: 1,
          total_holdings_composed: 1,
          offset: 0,
          holdings: [
            {
              issuer_name: 'ISSUER',
              title_of_class: 'COM',
              cusip: '037833100',
              market_value_usd: value,
              shares_or_principal_amount: 100,
              shares_or_principal_type: 'SH',
              investment_discretion: 'SOLE',
              source_accession_numbers: ['0000102909-25-000001'],
            },
          ],
        }),
      ),
    );

  it('scales the value by magnitude beside its exact amount', () => {
    // Characterization: a positive position reads as it did before the shared formatter.
    expect(render(5_000_000)).toContain('100 SH | $5.00M ($5,000,000) |');
  });

  it("puts a negative value's sign before the $ in both the scaled and the exact amount", () => {
    expect(render(-375_000)).toContain('100 SH | -$375.00K (-$375,000) |');
  });
});

/** A share or principal amount prints every digit structuredContent carries. */
describe('getInstitutionalHoldingsTool — share amounts in content[]', () => {
  it.each([
    ['1234567.89125', 1_234_567.89125, '1,234,567.89125 SH'],
    ['0.0004', 0.0004, '0.0004 SH'],
    ['26000', 26_000, '26,000 SH'],
  ])('prints %s with every digit', async (filed, amount, printed) => {
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik, _accession, document) =>
      document === 'primary_doc.xml'
        ? PRIMARY_DOC_XML
        : INFO_TABLE_XML.replace('<sshPrnamt>26000</sshPrnamt>', `<sshPrnamt>${filed}</sshPrnamt>`),
    );
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });

    expect(result.structuredContent).toMatchObject({
      holdings: [{ shares_or_principal_amount: amount }, {}],
    });
    expect(allText(result)).toContain(`${printed} |`);
  });
});

/**
 * SEC strings in content[] read back under CommonMark as structuredContent carries them (#221):
 * the filer name after the bold heading, the issuer name in bold, the title of class in
 * parentheses, and the ticker after the CUSIP.
 */
describe('getInstitutionalHoldingsTool — SEC strings read back from content[] (#221)', () => {
  it('renders the filer name, issuer name, title of class, and ticker so a CommonMark parse reads each back', async () => {
    mockApi.getCusipTickers.mockResolvedValue(tickersFrom(() => '*T*'));
    const filer = 'ACME *x* _y_ `z` [a](b) &amp; \\DE\\';
    const issuer = '# ISSUER *x* _y_ `z` [a](b) &amp; \\DE\\';
    const title = 'CL _A_ *x* `w` [l](u) &amp; \\';
    /** XML character data that decodes to `value`. */
    const xmlText = (value: string) => value.replaceAll('&', '&amp;');
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') {
          return `<edgarSubmission><formData><coverPage><reportCalendarOrQuarter>12-31-2024</reportCalendarOrQuarter><filingManager><name>${xmlText(filer)}</name></filingManager></coverPage></formData></edgarSubmission>`;
        }
        if (docName === 'infotable.xml') {
          return `<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable"><infoTable><nameOfIssuer>${xmlText(issuer)}</nameOfIssuer><titleOfClass>${xmlText(title)}</titleOfClass><cusip>037833100</cusip><value>5000000</value><shrsOrPrnAmt><sshPrnamt>26000</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt><investmentDiscretion>SOLE</investmentDiscretion></infoTable></informationTable>`;
        }
        return null;
      },
    );

    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
    } as never);
    const output = getInstitutionalHoldingsTool.output.parse(result.structuredContent);
    const holding = at(output.holdings);
    expect([output.filer_name, holding.issuer_name, holding.title_of_class]).toEqual([
      filer,
      issuer,
      title,
    ]);

    const lines = readCommonMark(blockText(result.content)).split('\n');
    expect(lines).toContain(
      `⟨strong⟩13F-HR Holdings⟨/strong⟩ — ${output.filer_name} (CIK 0000102909)`,
    );
    expect(lines).toContain(
      `⟨strong⟩${holding.issuer_name}⟨/strong⟩ (${holding.title_of_class}) CUSIP 037833100 ticker *T*`,
    );
    expect(holding.ticker).toBe('*T*');
  });
});

// ---------------------------------------------------------------------------
// same-period amendment composition (#198)
// ---------------------------------------------------------------------------

describe('getInstitutionalHoldingsTool — amendment composition (#198)', () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`../../../fixtures/13f/${name}`, import.meta.url), 'utf8');

  /** A cover page carrying an amendment type (or none, for an original). */
  const cover = (type?: string, period = '12-31-2024') =>
    `<edgarSubmission><formData><coverPage><reportCalendarOrQuarter>${period}</reportCalendarOrQuarter>${type ? `<isAmendment>true</isAmendment><amendmentInfo><amendmentType>${type}</amendmentType></amendmentInfo>` : ''}<filingManager><name>Manager LLC</name></filingManager></coverPage></formData></edgarSubmission>`;

  interface Row {
    cusip: string;
    discretion?: string;
    name?: string;
    putCall?: string;
    shares: number;
    shareType?: string;
    title?: string;
    value: number;
  }
  const table = (rows: Row[]) =>
    `<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">${rows
      .map(
        (r) =>
          `<infoTable><nameOfIssuer>${r.name ?? `ISSUER ${r.cusip}`}</nameOfIssuer><titleOfClass>${r.title ?? 'COM'}</titleOfClass><cusip>${r.cusip}</cusip><value>${r.value}</value><shrsOrPrnAmt><sshPrnamt>${r.shares}</sshPrnamt><sshPrnamtType>${r.shareType ?? 'SH'}</sshPrnamtType></shrsOrPrnAmt>${r.putCall ? `<putCall>${r.putCall}</putCall>` : ''}<investmentDiscretion>${r.discretion ?? 'SOLE'}</investmentDiscretion></infoTable>`,
      )
      .join('')}</informationTable>`;

  interface Served {
    cover: string | null;
    index?: FilingIndex | null;
    table?: string | null;
  }

  /** Route every read by accession; a read of an unlisted accession fails the test. */
  function serve(filings: Record<string, Served>) {
    mockApi.tryGetFilingIndex.mockImplementation(async (_cik: string, accession: string) => {
      const f = filings[accession];
      if (!f) throw new Error(`unexpected index read: ${accession}`);
      return f.index === undefined ? mockFilingIndex : f.index;
    });
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, accession: string, doc: string) => {
        const f = filings[accession];
        if (!f) throw new Error(`unexpected document read: ${accession}/${doc}`);
        if (doc === 'primary_doc.xml') return f.cover;
        if (doc === 'infotable.xml') return f.table ?? null;
        return null;
      },
    );
  }

  /** Accessions whose information table was requested, in request order. */
  const tableReads = () =>
    mockApi.tryGetFilingDocument.mock.calls
      .filter((c) => c[2] !== 'primary_doc.xml')
      .map((c) => c[1]);

  const submissionsOf = (filings: FilingSpec[]) =>
    mockApi.getSubmissions.mockResolvedValue(buildSubmissions({ filings }));
  /** An original 13F-HR or a 13F-HR/A row for the 2024-Q4 period unless another is given. */
  const hr = (accessionNumber: string, filingDate: string, reportDate = '2024-12-31') => ({
    form: '13F-HR',
    accessionNumber,
    filingDate,
    reportDate,
  });
  const hra = (accessionNumber: string, filingDate: string, reportDate = '2024-12-31') => ({
    ...hr(accessionNumber, filingDate, reportDate),
    form: '13F-HR/A',
  });

  const contentOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    readCommonMark(result.content.map((_, i) => blockText(result.content, i)).join('\n'));

  type Holding = { cusip?: string; source_accession_numbers?: string[] } & Record<string, unknown>;
  const holdingsOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { holdings: Holding[] }).holdings;

  /** The notice, or the guidance a truncated page carries in its place. */
  const noticeText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    String(bag(result.structuredContent).notice ?? '');

  const BRK_ORIGINAL = '0000950123-25-005701';
  const BRK_NEW = '0000950123-25-008361';

  function serveBerkshire() {
    submissionsOf([
      {
        form: '13F-HR/A',
        accessionNumber: BRK_NEW,
        filingDate: '2025-08-14',
        reportDate: '2025-03-31',
        acceptanceDateTime: '2025-08-14T20:10:02.000Z',
      },
      {
        form: '13F-HR',
        accessionNumber: BRK_ORIGINAL,
        filingDate: '2025-05-15',
        reportDate: '2025-03-31',
        acceptanceDateTime: '2025-05-15T20:06:43.000Z',
      },
    ]);
    serve({
      [BRK_ORIGINAL]: {
        cover: fixture('berkshire-2025q1-original-primary_doc.xml'),
        table: fixture('berkshire-2025q1-original-infotable.xml'),
      },
      [BRK_NEW]: {
        cover: fixture('berkshire-2025q1-new-holdings-primary_doc.xml'),
        table: fixture('berkshire-2025q1-new-holdings-infotable.xml'),
      },
    });
  }

  it('appends a NEW HOLDINGS amendment and consolidates across filings (Berkshire 2025-Q1)', async () => {
    serveBerkshire();
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0001067983',
      quarter: '2025-Q1',
      limit: 500,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      accession_number: BRK_ORIGINAL,
      filing_date: '2025-05-15',
      total_holdings_in_filing: 110,
      total_holdings_composed: 114,
      total_positions: 39,
      composed_accessions: [BRK_ORIGINAL, BRK_NEW],
      amendments: [
        { accession_number: BRK_NEW, amendment_type: 'NEW HOLDINGS', applied_as: 'new_holdings' },
      ],
    });
    const holdings = holdingsOf(result);
    expect(holdings).toHaveLength(39);
    expect(holdings.find((h) => h.cusip === '670346105')).toMatchObject({
      market_value_usd: 692_738_413,
      source_accession_numbers: [BRK_NEW],
    });
    expect(holdings.find((h) => h.cusip === '526057302')).toMatchObject({
      shares_or_principal_amount: 152_774,
      market_value_usd: 16_663_060,
      source_accession_numbers: [BRK_ORIGINAL, BRK_NEW],
    });
    expect(holdings.find((h) => h.cusip === 'H1467J104')).toMatchObject({
      source_accession_numbers: [BRK_ORIGINAL],
    });
    // content[] carries the composed counts, each amendment's role, and each row's sources.
    const text = contentOf(result);
    expect(text).toContain('Showing 39 of 39 positions (consolidated from 114 info-table rows)');
    expect(text).toContain(
      `Composed from: ${BRK_ORIGINAL}, ${BRK_NEW} (114 rows; original 13F-HR: 110)`,
    );
    expect(text).toContain(
      `Amendment: ${BRK_NEW}, filed 2025-08-14, NEW HOLDINGS — applied as new_holdings.`,
    );
    expect(text).toContain(`source: ${BRK_ORIGINAL}, ${BRK_NEW}`);
  });

  it('returns the original rows in filing order, then the amendment rows, with consolidate=false', async () => {
    serveBerkshire();
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0001067983',
      quarter: '2025-Q1',
      limit: 500,
      consolidate: false,
    });
    const holdings = holdingsOf(result);
    expect(holdings).toHaveLength(114);
    expect(holdings[0]?.cusip).toBe('02005N100');
    expect(holdings[109]?.cusip).toBe('H1467J104');
    // Raw rows are never merged, so each names exactly the one accession it came from.
    expect(holdings.slice(0, 110).map((h) => h.source_accession_numbers)).toEqual(
      Array.from({ length: 110 }, () => [BRK_ORIGINAL]),
    );
    expect(holdings.slice(110).map((h) => [h.cusip, h.source_accession_numbers])).toEqual([
      ['23331A109', [BRK_NEW]],
      ['526057104', [BRK_NEW]],
      ['526057302', [BRK_NEW]],
      ['670346105', [BRK_NEW]],
    ]);
  });

  it('totals the composed rows, whatever the page, as the cover pages do', async () => {
    serveBerkshire();
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0001067983',
      quarter: '2025-Q1',
      limit: 1,
    });
    // tableValueTotal on the two summary pages: 258,701,144,516 and 1,106,550,356.
    expect(result.structuredContent).toMatchObject({ total_market_value_usd: 259_807_694_872 });
    expect(contentOf(result)).toContain(
      'Total market value, all rows: $259.81B ($259,807,694,872)',
    );
    expect(noticeText(result)).not.toContain('puts');
  });

  it('says a put or call is valued at its underlying shares (Scion 2025-Q3)', async () => {
    const accession = '0001649339-25-000007';
    submissionsOf([hr(accession, '2025-11-03', '2025-09-30')]);
    serve({
      [accession]: {
        cover: cover(undefined, '09-30-2025'),
        table: table([
          { cusip: '406216101', shares: 2_500_000, value: 61_500_000, putCall: 'Call' },
          { cusip: '60855R100', shares: 125_000, value: 23_920_000 },
          { cusip: '69608A108', shares: 5_000_000, value: 912_100_000, putCall: 'Put' },
        ]),
      },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0001649339',
      quarter: '2025-Q3',
      limit: 1,
    });
    expect(result.structuredContent).toMatchObject({ total_market_value_usd: 997_520_000 });
    expect(noticeText(result)).toContain(
      '2 of the 3 composed rows are puts or calls, $973.60M of total_market_value_usd. Form 13F values an option at its underlying shares, so that is not what the manager paid or could lose.',
    );
  });

  it('pages and stages the composed set, keeping the original on the accession column', async () => {
    serveBerkshire();
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const page = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0001067983',
      quarter: '2025-Q1',
      consolidate: false,
      limit: 3,
      offset: 111,
    });
    expect(page.structuredContent).toMatchObject({ offset: 111, next_offset: undefined });
    expect(holdingsOf(page).map((h) => h.cusip)).toEqual(['526057104', '526057302', '670346105']);
    const rows = bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [];
    expect(rows).toHaveLength(114);
    expect(rows[113]).toMatchObject({
      accession_number: BRK_ORIGINAL,
      cusip: '670346105',
      source_accession_numbers: [BRK_NEW],
    });
    expect(page.structuredContent).toMatchObject({ dataset: { row_count: 114 } });
  });

  const A: Row = { cusip: 'AAAAAAAA1', shares: 100, value: 1000, discretion: 'SOLE' };
  const B: Row = { cusip: 'BBBBBBBB2', shares: 200, value: 2000, discretion: 'DFND' };
  const C: Row = { cusip: 'CCCCCCCC3', shares: 300, value: 3000 };

  it('applies a NEW HOLDINGS amendment that repeats every composed row as a restatement (First Eagle shape)', async () => {
    submissionsOf([hra('fe-amend', '2026-09-01'), hr('fe-orig', '2026-08-14')]);
    serve({
      'fe-orig': { cover: cover(), table: table([A, B]) },
      // Every original row again (value is not part of the match), plus one new row.
      'fe-amend': { cover: cover('NEW HOLDINGS'), table: table([{ ...A, value: 1100 }, B, C]) },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      consolidate: false,
    });
    expect(result.structuredContent).toMatchObject({
      total_holdings_in_filing: 2,
      total_holdings_composed: 3,
      composed_accessions: ['fe-amend'],
      amendments: [{ accession_number: 'fe-amend', applied_as: 'restatement' }],
    });
    expect(
      holdingsOf(result).map((h) => [h.cusip, h.market_value_usd, h.source_accession_numbers]),
    ).toEqual([
      ['AAAAAAAA1', 1100, ['fe-amend']],
      ['BBBBBBBB2', 2000, ['fe-amend']],
      ['CCCCCCCC3', 3000, ['fe-amend']],
    ]);
  });

  it('applies a NEW HOLDINGS amendment that repeats half the positions as a restatement (#369)', async () => {
    // Cantor Fitzgerald Investment Advisors, 2026-Q3 (0001710477-26-000005): every security of
    // the original, some at new amounts, under the type meant for additions.
    submissionsOf([hra('nh', '2026-10-21'), hr('orig', '2026-10-16')]);
    serve({
      orig: { cover: cover(), table: table([A, B]) },
      nh: { cover: cover('NEW HOLDINGS'), table: table([{ ...A, shares: 101, value: 1010 }, C]) },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });
    expect(result.structuredContent).toMatchObject({
      total_market_value_usd: 4010,
      composed_accessions: ['nh'],
      amendments: [{ accession_number: 'nh', applied_as: 'restatement' }],
    });
    expect(contentOf(result)).toContain('applied as restatement');
  });

  it('adds a NEW HOLDINGS amendment that repeats less, without the positions it lists unchanged (#369)', async () => {
    submissionsOf([hra('nh', '2026-10-21'), hr('orig', '2026-10-16')]);
    serve({
      orig: { cover: cover(), table: table([A, B, C]) },
      nh: {
        cover: cover('NEW HOLDINGS'),
        table: table([A, { cusip: 'DDDDDDDD4', shares: 400, value: 4000 }]),
      },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      consolidate: false,
    });
    expect(result.structuredContent).toMatchObject({
      total_holdings_composed: 4,
      total_market_value_usd: 10_000,
      composed_accessions: ['orig', 'nh'],
      amendments: [{ accession_number: 'nh', applied_as: 'new_holdings' }],
    });
  });

  describe('a filing that kept to thousands of dollars after 2023 (#369)', () => {
    /** Rows of T. Rowe Price's 2026-Q3 table (0000080255-26-000736), a $993.7 billion portfolio. */
    const IN_THOUSANDS: Row[] = [
      { cusip: '156431108', value: 3067, shares: 85_239 },
      { cusip: '156492100', value: 82, shares: 77_933 },
      { cusip: '156504300', value: 2139, shares: 35_487 },
      { cusip: '156944100', value: 213_044, shares: 3_005_268 },
      { cusip: '67066G104', value: 76_183_696, shares: 333_583_045 },
      { cusip: '67066G104', value: 8_187_080, shares: 35_848_498 },
    ];
    const NOTICE =
      "Values read as thousands of dollars and scaled to whole dollars: trowe (median $0.060 a share). The form has required whole dollars since 2023-01-03, but as filed these would price most of the filing's shares under a dollar.";
    const Q3 = '2026-09-30';
    const Q2 = '2026-06-30';

    it('scales its values and says so, with the price that shows it, on both surfaces', async () => {
      submissionsOf([hr('trowe', '2026-11-16', Q3)]);
      serve({ trowe: { cover: cover(undefined, '09-30-2026'), table: table(IN_THOUSANDS) } });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000102909',
        quarter: '2026-Q3',
      });
      expect(result.structuredContent).toMatchObject({ total_market_value_usd: 84_589_108_000 });
      expect(holdingsOf(result)[0]).toMatchObject({
        cusip: '67066G104',
        shares_or_principal_amount: 369_431_543,
        market_value_usd: 84_370_776_000,
      });
      expect(noticeText(result)).toContain(NOTICE);
      expect(contentOf(result)).toContain(NOTICE);
    });

    it('leaves a penny-stock portfolio filed in dollars alone, and says nothing', async () => {
      // BIOS Capital Management, 2026-Q3 (0001813845-26-000009).
      const pennies: Row[] = [
        { cusip: '005083100', value: 6_703_430, shares: 8_594_141 },
        { cusip: '00887A204', value: 1_413_734, shares: 1_758_375 },
        { cusip: '19243B102', value: 5_279_909, shares: 5_499_905 },
        { cusip: '45674E208', value: 107_673, shares: 80_957 },
        { cusip: '51654W101', value: 238_254, shares: 235_895 },
        { cusip: '67577R102', value: 17_827_796, shares: 3_683_429 },
      ];
      submissionsOf([hr('bios', '2026-11-13', Q3)]);
      serve({ bios: { cover: cover(undefined, '09-30-2026'), table: table(pennies) } });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000102909',
        quarter: '2026-Q3',
      });
      expect(result.structuredContent).toMatchObject({ total_market_value_usd: 31_570_796 });
      expect(noticeText(result)).not.toContain('thousands');
    });

    it('names the comparison quarter when that is the filing in thousands', async () => {
      submissionsOf([hr('dollars', '2026-11-16', Q3), hr('trowe', '2026-08-14', Q2)]);
      serve({
        dollars: {
          cover: cover(undefined, '09-30-2026'),
          table: table(IN_THOUSANDS.map((r) => ({ ...r, value: r.value * 1000 }))),
        },
        trowe: { cover: cover(undefined, '06-30-2026'), table: table(IN_THOUSANDS) },
      });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000102909',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      expect(result.structuredContent).toMatchObject({
        total_market_value_usd: 84_589_108_000,
        compared_total_market_value_usd: 84_589_108_000,
      });
      expect(noticeText(result)).toContain(`Comparison quarter 2026-Q2: ${NOTICE}`);
      expect(noticeText(result).split('Values read as thousands')).toHaveLength(2);
    });

    it('scales a one-row amendment with the table it amends, and names both', async () => {
      // Greenwich Wealth Management's 2026-Q2 amendment (0001439805-26-000006), whole.
      const energyFuels = { cusip: '292671708', value: 4353, shares: 300_000 };
      submissionsOf([hra('added', '2026-12-01', Q3), hr('trowe', '2026-11-16', Q3)]);
      serve({
        trowe: { cover: cover(undefined, '09-30-2026'), table: table(IN_THOUSANDS) },
        added: { cover: cover('NEW HOLDINGS', '09-30-2026'), table: table([energyFuels]) },
      });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000102909',
        quarter: '2026-Q3',
      });
      expect(result.structuredContent).toMatchObject({
        total_market_value_usd: 84_589_108_000 + 4_353_000,
        composed_accessions: ['trowe', 'added'],
      });
      expect(holdingsOf(result).find((h) => h.cusip === '292671708')).toMatchObject({
        market_value_usd: 4_353_000,
      });
      const notice = NOTICE.replace('a share).', 'a share), added (median $0.015 a share).');
      expect(noticeText(result)).toContain(notice);
      expect(contentOf(result)).toContain(notice);
    });
  });

  describe('a filing in whole dollars from before 2023', () => {
    /** Rows of AIG's 2015-Q4 table (0000950123-16-014138), a $24.3 billion portfolio. */
    const IN_DOLLARS: Row[] = [
      { cusip: '004006508', value: 130_000, shares: 5850 },
      { cusip: '00404A109', value: 80_000, shares: 1284 },
      { cusip: '004225108', value: 1_664_000, shares: 46_681 },
      { cusip: '004239109', value: 1_643_000, shares: 49_561 },
      { cusip: '00430H102', value: 271_000, shares: 12_600 },
    ];
    const NOTICE =
      "Values read as whole dollars and left as filed: aig (median $33.15 a share). The form asked for thousands of dollars before 2023-01-03, but in thousands these would price at least half of the filing's shares at $3,000 or more.";
    const Q4 = '2015-12-31';

    it('is left as it is, with the price that shows it, on both surfaces', async () => {
      submissionsOf([hr('aig', '2016-02-11', Q4)]);
      serve({ aig: { cover: cover(undefined, '12-31-2015'), table: table(IN_DOLLARS) } });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000005272',
        quarter: '2015-Q4',
      });
      expect(result.structuredContent).toMatchObject({ total_market_value_usd: 3_788_000 });
      expect(noticeText(result)).toContain(NOTICE);
      expect(contentOf(result)).toContain(NOTICE);
    });

    it('is named as the comparison quarter, beside a report in thousands that needs no word', async () => {
      const thousands = IN_DOLLARS.map((r) => ({ ...r, value: r.value / 1000 }));
      submissionsOf([hr('next', '2016-05-12', '2016-03-31'), hr('aig', '2016-02-11', Q4)]);
      serve({
        next: { cover: cover(undefined, '03-31-2016'), table: table(thousands) },
        aig: { cover: cover(undefined, '12-31-2015'), table: table(IN_DOLLARS) },
      });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000005272',
        quarter: '2016-Q1',
        compare_to: '2015-Q4',
      });
      expect(result.structuredContent).toMatchObject({
        total_market_value_usd: 3_788_000,
        compared_total_market_value_usd: 3_788_000,
      });
      expect(noticeText(result)).toContain(`Comparison quarter 2015-Q4: ${NOTICE}`);
      expect(noticeText(result).split('Values read as')).toHaveLength(2);
    });
  });

  it('keeps only the last restatement and reads no superseded table (Corient shape)', async () => {
    submissionsOf([hra('r2', '2026-09-20'), hra('r1', '2026-09-10'), hr('orig', '2026-08-14')]);
    serve({
      orig: { cover: cover(), table: table([A, B]) },
      r1: { cover: cover('RESTATEMENT'), table: table([A]) },
      r2: { cover: cover('RESTATEMENT'), table: table([B, C]) },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      consolidate: false,
    });
    expect(result.structuredContent).toMatchObject({
      accession_number: 'orig',
      total_holdings_in_filing: 2,
      total_holdings_composed: 2,
      composed_accessions: ['r2'],
      amendments: [
        { accession_number: 'r2', applied_as: 'restatement' },
        { accession_number: 'r1', applied_as: 'superseded' },
      ],
    });
    expect(holdingsOf(result).map((h) => h.cusip)).toEqual(['BBBBBBBB2', 'CCCCCCCC3']);
    expect(tableReads()).toEqual(['orig', 'r2']);
    expect(mockApi.tryGetFilingIndex.mock.calls.map((c) => c[1])).toEqual(['orig', 'r2']);
  });

  it('applies a restatement, then a later NEW HOLDINGS, superseding the original (Berkshire 2023-Q3 shape)', async () => {
    submissionsOf([
      hra('nh', '2027-05-15'),
      hra('restate', '2026-09-01'),
      hr('orig', '2026-08-14'),
    ]);
    serve({
      orig: { cover: cover(), table: table([A]) },
      restate: { cover: cover('RESTATEMENT'), table: table([B]) },
      nh: { cover: cover('NEW HOLDINGS'), table: table([C]) },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      consolidate: false,
    });
    expect(result.structuredContent).toMatchObject({
      composed_accessions: ['restate', 'nh'],
      amendments: [
        { accession_number: 'nh', applied_as: 'new_holdings' },
        { accession_number: 'restate', applied_as: 'restatement' },
      ],
    });
    expect(holdingsOf(result).map((h) => [h.cusip, h.source_accession_numbers])).toEqual([
      ['BBBBBBBB2', ['restate']],
      ['CCCCCCCC3', ['nh']],
    ]);
  });

  it('orders same-day amendments by acceptance time, not accession or listing order (AAM 2020-Q2 shape)', async () => {
    submissionsOf([
      {
        form: '13F-HR/A',
        accessionNumber: '0001999371-26-018935',
        filingDate: '2026-08-27',
        reportDate: '2024-12-31',
        acceptanceDateTime: '2026-08-27T17:49:03.000Z',
      },
      {
        form: '13F-HR/A',
        accessionNumber: '0001999371-26-018936',
        filingDate: '2026-08-27',
        reportDate: '2024-12-31',
        acceptanceDateTime: '2026-08-27T17:48:03.000Z',
      },
      {
        form: '13F-HR',
        accessionNumber: 'orig',
        filingDate: '2020-08-14',
        reportDate: '2024-12-31',
        acceptanceDateTime: '2020-08-14T16:00:00.000Z',
      },
    ]);
    serve({
      orig: { cover: cover(), table: table([A]) },
      '0001999371-26-018936': { cover: cover('RESTATEMENT'), table: table([B]) },
      '0001999371-26-018935': { cover: cover('NEW HOLDINGS'), table: table([C]) },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      consolidate: false,
    });
    expect(result.structuredContent).toMatchObject({
      composed_accessions: ['0001999371-26-018936', '0001999371-26-018935'],
    });
    // The 2026 restatement reports whole dollars; only the 2020 original was in thousands.
    expect(holdingsOf(result).map((h) => [h.cusip, h.market_value_usd])).toEqual([
      ['BBBBBBBB2', 2000],
      ['CCCCCCCC3', 3000],
    ]);
  });

  it('normalizes each accession by its own filing date (Whitebox 2022-Q3 shape)', async () => {
    submissionsOf([
      hra('nh-2026', '2026-05-01', '2022-09-30'),
      hr('orig-2022', '2022-11-14', '2022-09-30'),
    ]);
    serve({
      'orig-2022': { cover: cover(undefined, '09-30-2022'), table: table([A]) },
      'nh-2026': {
        cover: cover('NEW HOLDINGS', '09-30-2022'),
        table: table([{ ...C, value: 3105 }]),
      },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      consolidate: false,
    });
    expect(holdingsOf(result).map((h) => [h.cusip, h.market_value_usd])).toEqual([
      ['AAAAAAAA1', 1_000_000],
      ['CCCCCCCC3', 3105],
    ]);
  });

  it('supersedes an amendment accepted before the original it would amend, reading no table for it', async () => {
    submissionsOf([hr('late-orig', '2026-09-01'), hra('early-nh', '2026-08-01')]);
    serve({
      'late-orig': { cover: cover(), table: table([A]) },
      'early-nh': { cover: cover('NEW HOLDINGS'), table: table([C]) },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });
    expect(result.structuredContent).toMatchObject({
      composed_accessions: ['late-orig'],
      amendments: [{ accession_number: 'early-nh', applied_as: 'superseded' }],
    });
    expect(tableReads()).toEqual(['late-orig']);
  });

  it.each<[string, Served]>([
    ['its index is unavailable', { cover: cover('NEW HOLDINGS'), index: null }],
    [
      'its index lists no information table',
      {
        cover: cover('NEW HOLDINGS'),
        index: {
          directory: {
            name: 'x',
            item: [{ name: 'primary_doc.xml', type: '', size: '1', 'last-modified': '' }],
          },
        },
      },
    ],
    ['its table is unavailable', { cover: cover('NEW HOLDINGS'), table: null }],
    ['its table holds no rows', { cover: cover('NEW HOLDINGS'), table: table([]) }],
  ])(
    'does not apply a NEW HOLDINGS amendment when %s, and names it in the notice',
    async (_label, served) => {
      submissionsOf([hra('bad', '2026-09-01'), hr('orig', '2026-08-14')]);
      serve({ orig: { cover: cover(), table: table([A]) }, bad: served });
      const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        composed_accessions: ['orig'],
        total_holdings_composed: 1,
        amendments: [
          { accession_number: 'bad', amendment_type: 'NEW HOLDINGS', applied_as: 'not_applied' },
        ],
      });
      const text = contentOf(result);
      expect(text).toContain(
        'Not applied, since the type or information table could not be read: bad',
      );
    },
  );

  it('falls back to the earlier base when the last restatement table cannot be read', async () => {
    submissionsOf([
      hra('nh', '2026-09-20'),
      hra('r-bad', '2026-09-10'),
      hra('r-good', '2026-09-01'),
      hr('orig', '2026-08-14'),
    ]);
    serve({
      orig: { cover: cover(), table: table([A]) },
      'r-good': { cover: cover('RESTATEMENT'), table: table([B]) },
      'r-bad': { cover: cover('RESTATEMENT'), table: null },
      nh: { cover: cover('NEW HOLDINGS'), table: table([C]) },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, {
      company: '0000102909',
      consolidate: false,
    });
    expect(result.structuredContent).toMatchObject({
      composed_accessions: ['r-good', 'nh'],
      amendments: [
        { accession_number: 'nh', applied_as: 'new_holdings' },
        { accession_number: 'r-bad', applied_as: 'not_applied' },
        { accession_number: 'r-good', applied_as: 'restatement' },
      ],
    });
    expect(holdingsOf(result).map((h) => h.cusip)).toEqual(['BBBBBBBB2', 'CCCCCCCC3']);
  });

  it('does not apply an amendment whose type is unavailable, and reads no table for it', async () => {
    submissionsOf([hra('untyped', '2026-09-01'), hr('orig', '2026-08-14')]);
    serve({
      orig: { cover: cover(), table: table([A]) },
      untyped: { cover: cover(), table: table([C]) },
    });
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });
    expect(result.structuredContent).toMatchObject({
      composed_accessions: ['orig'],
      amendments: [
        {
          amendment_type: 'UNAVAILABLE',
          unavailable_reason: 'unreadable_header',
          applied_as: 'not_applied',
        },
      ],
    });
    expect(tableReads()).toEqual(['orig']);
  });

  it('skips an amendment SEC fails with an HTTP 5xx, keeping the original (#233)', async () => {
    submissionsOf([hra('failing', '2026-09-01'), hr('orig', '2026-08-14')]);
    serve({ orig: { cover: cover(), table: table([A]) } });
    const served = mockApi.tryGetFilingDocument.getMockImplementation();
    mockApi.tryGetFilingDocument.mockImplementation(
      async (cik: string, accession: string, doc: string, scope: CallScope) => {
        if (accession !== 'failing') return served?.(cik, accession, doc, scope);
        throw new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'SEC EDGAR (www.sec.gov) answered HTTP 503 on the last of 3 attempts.',
          { reason: 'sec_unavailable', retryable: true, status: 503 },
        );
      },
    );

    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      composed_accessions: ['orig'],
      amendments: [
        {
          accession_number: 'failing',
          amendment_type: 'UNAVAILABLE',
          unavailable_reason: 'lookup_failed',
          applied_as: 'not_applied',
        },
      ],
    });
    expect(holdingsOf(result).map((h) => h.cusip)).toEqual(['AAAAAAAA1']);
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledWith(
      expect.any(String),
      'failing',
      'primary_doc.xml',
      expect.any(CallScope),
    );
  });

  it('adds only the additive fields to a quarter with no amendment', async () => {
    const result = await runToolContract(getInstitutionalHoldingsTool, { company: '0000102909' });
    expect(result.structuredContent).toMatchObject({
      accession_number: '0000102909-24-000001',
      total_holdings_in_filing: 2,
      total_holdings_composed: 2,
      total_positions: 2,
      composed_accessions: ['0000102909-24-000001'],
      holdings: [
        {
          cusip: '037833100',
          market_value_usd: 5000000,
          source_accession_numbers: ['0000102909-24-000001'],
        },
        {
          cusip: '594918104',
          market_value_usd: 3000000,
          source_accession_numbers: ['0000102909-24-000001'],
        },
      ],
    });
    expect((result.structuredContent as { amendments?: unknown }).amendments).toBeUndefined();
    expect(mockApi.tryGetFilingIndex).toHaveBeenCalledTimes(1);
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(2);
  });

  it('shares one CallScope across every cover, index, and table read', async () => {
    serveBerkshire();
    await runToolContract(getInstitutionalHoldingsTool, {
      company: '0001067983',
      quarter: '2025-Q1',
    });
    const scopes = [
      ...mockApi.tryGetFilingIndex.mock.calls.map((c) => c[2]),
      ...mockApi.tryGetFilingDocument.mock.calls.map((c) => c[3]),
    ];
    expect(scopes).toHaveLength(6);
    expect(new Set(scopes).size).toBe(1);
    expect(scopes[0]).toBeInstanceOf(CallScope);
  });

  /**
   * A cover page can say its table is not the whole portfolio: other managers report the rest,
   * or positions were omitted under a confidential treatment request (#336). The parse is tabled
   * in tests/services/edgar/ownership-parser.test.ts; these cases prove which cover answers.
   */
  describe('what the cover page says is missing (#336)', () => {
    interface Page {
      managers?: string[];
      omitted?: boolean;
      reportType?: string;
      type?: string;
    }
    const page = ({ managers = [], omitted, reportType, type }: Page) =>
      cover(type)
        .replace(
          '</coverPage>',
          `${reportType ? `<reportType>${reportType}</reportType>` : ''}${managers.length > 0 ? `<otherManagersInfo>${managers.map((name) => `<otherManager><name>${name}</name></otherManager>`).join('')}</otherManagersInfo>` : ''}</coverPage>`,
        )
        .replace(
          '</formData>',
          `${omitted === undefined ? '' : `<summaryPage><isConfidentialOmitted>${omitted}</isConfidentialOmitted></summaryPage>`}</formData>`,
        );

    const call = (args: Record<string, unknown> = {}) =>
      runToolContract(getInstitutionalHoldingsTool, { company: '0000102909', ...args } as never);
    type Result = Awaited<ReturnType<typeof call>>;
    const noticeOf = (result: Result) =>
      (result.structuredContent as { notice?: string }).notice ?? '';
    /** The three cover-page fields as returned, absent ones left out. */
    const coverFields = (result: Result) =>
      Object.fromEntries(
        Object.entries(result.structuredContent as Record<string, unknown>).filter(
          ([key, value]) =>
            value !== undefined &&
            ['report_type', 'other_managers_reporting', 'confidential_omitted'].includes(key),
        ),
      );

    const ROYCE_NOTICE =
      "This report carries only part of the manager's holdings: its cover page is marked 13F COMBINATION REPORT, so other managers' 13F filings carry the rest: FRANKLIN TEMPLETON INC (CIK 0000038777).";

    it('returns a combination report’s type and the managers reporting the rest (Royce 2026-Q3)', async () => {
      const accession = '0000906304-26-000218';
      submissionsOf([hr(accession, '2026-11-09', '2026-09-30')]);
      serve({
        [accession]: { cover: fixture('royce-2026q3-primary_doc.xml'), table: table([A]) },
      });
      const result = await call();

      expect(coverFields(result)).toEqual({
        report_type: '13F COMBINATION REPORT',
        other_managers_reporting: [
          { name: 'FRANKLIN TEMPLETON INC', cik: '0000038777', file_number: '028-00734' },
        ],
      });
      expect(noticeOf(result)).toBe(ROYCE_NOTICE);
      const text = contentOf(result);
      expect(text).toContain('Report type: 13F COMBINATION REPORT');
      expect(text).toContain(
        'Other managers reporting: FRANKLIN TEMPLETON INC (CIK 0000038777, file 028-00734)',
      );
      expect(text).toContain(ROYCE_NOTICE);
      expect(text).not.toContain('confidentially');
      expect(serviceCalls()).toEqual({
        resolveCik: 1,
        getSubmissions: 1,
        tryGetFilingIndex: 1,
        tryGetFilingDocument: 2,
        getCusipTickers: 1,
      });
    });

    it('returns an omission the original states and its amendment does not (Berkshire 2025-Q1)', async () => {
      serveBerkshire();
      const result = await call({ quarter: '2025-Q1' });

      // Neither the 14 managers the original's table includes nor the amendment's "false".
      expect(coverFields(result)).toEqual({
        report_type: '13F HOLDINGS REPORT',
        confidential_omitted: true,
      });
      const notice = `The cover page of ${BRK_ORIGINAL} says positions were omitted under a confidential treatment request, so a security absent here may still be held. NEW HOLDINGS amendments composed in: ${BRK_NEW}. They may add omitted positions, but nothing says they add all of them.`;
      expect(noticeOf(result).startsWith(`${notice} Holdings and dataframe compose`)).toBe(true);
      const text = contentOf(result);
      expect(text).toContain('Positions confidentially omitted: yes');
      expect(text).toContain(notice);
      expect(text).not.toContain('Other managers reporting');
      // An index, a cover, and a table for each of the two filings.
      expect(mockApi.tryGetFilingIndex).toHaveBeenCalledTimes(2);
      expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(4);
    });

    it.each<[string, Page, Record<string, unknown>]>([
      [
        'a holdings report that omits nothing',
        { reportType: '13F HOLDINGS REPORT', omitted: false },
        { report_type: '13F HOLDINGS REPORT', confidential_omitted: false },
      ],
      // Schema-valid, and SEC's own rendering shows no such list on a holdings report.
      [
        'a holdings report that lists other managers',
        { reportType: '13F HOLDINGS REPORT', managers: ['Stray LLC'] },
        {
          report_type: '13F HOLDINGS REPORT',
          other_managers_reporting: [{ name: 'Stray LLC' }],
        },
      ],
      ['a page stating none of the three', {}, {}],
    ])('adds no notice for %s', async (_label, original, fields) => {
      submissionsOf([hr('orig', '2025-02-14')]);
      serve({ orig: { cover: page(original), table: table([A]) } });
      const result = await call();

      expect(coverFields(result)).toEqual(fields);
      expect(noticeOf(result)).toBe('');
      if (original.omitted === false) {
        expect(contentOf(result)).toContain('Positions confidentially omitted: no');
      }
    });

    it.each([null, '', '<html><body>Undergoing maintenance</body></html>', '<edgarSubmission/>'])(
      'leaves all three absent for an unreadable cover page: %j',
      async (unreadable) => {
        submissionsOf([hr('orig', '2025-02-14')]);
        serve({ orig: { cover: unreadable, table: table([A]) } });
        const result = await call();

        expect(result.isError).toBeFalsy();
        expect(coverFields(result)).toEqual({});
        expect(noticeOf(result)).toBe('');
      },
    );

    it.each<[string[], string]>([
      [[], '13F filings carry the rest, and the page names none of them.'],
      [['M1', 'M2', 'M3'], '13F filings carry the rest: M1, M2, and M3.'],
      [
        ['M1', 'M2', 'M3', 'M4'],
        '13F filings carry the rest: M1, M2, M3, and 1 more in other_managers_reporting.',
      ],
      [
        ['M1', 'M2', 'M3', 'M4', 'M5'],
        '13F filings carry the rest: M1, M2, M3, and 2 more in other_managers_reporting.',
      ],
    ])('names up to three other managers and counts the rest: %j', async (managers, tail) => {
      submissionsOf([hr('orig', '2025-02-14')]);
      serve({
        orig: {
          cover: page({ reportType: '13F COMBINATION REPORT', managers }),
          table: table([A]),
        },
      });
      const result = await call();

      expect(noticeOf(result).endsWith(tail)).toBe(true);
      expect(coverFields(result).other_managers_reporting).toEqual(
        managers.length > 0 ? managers.map((name) => ({ name })) : undefined,
      );
      // content[] lists every manager, not only the three the notice names.
      if (managers.length > 0) {
        expect(contentOf(result)).toContain(`Other managers reporting: ${managers.join('; ')}`);
      }
    });

    it('renders a manager name so a CommonMark parse reads it back', async () => {
      const name = 'Smith *Growth* [II] & <Co>_LP_';
      submissionsOf([hr('orig', '2025-02-14')]);
      serve({
        orig: {
          cover: page({
            reportType: '13F COMBINATION REPORT',
            managers: [name.replaceAll('&', '&amp;').replaceAll('<', '&lt;')],
          }),
          table: table([A]),
        },
      });
      const result = await call();

      expect(coverFields(result).other_managers_reporting).toEqual([{ name }]);
      const text = contentOf(result);
      expect(text).toContain(`Other managers reporting: ${name}`);
      expect(text).toContain(`carry the rest: ${name}.`);
    });

    const COMBINATION = { reportType: '13F COMBINATION REPORT', managers: ['Rest LLC'] };
    const HOLDINGS = { reportType: '13F HOLDINGS REPORT' };
    const combined = {
      report_type: '13F COMBINATION REPORT',
      other_managers_reporting: [{ name: 'Rest LLC' }],
    };
    const omissionFrom = (accession: string, added?: string) =>
      `The cover page of ${accession} says positions were omitted under a confidential treatment request, so a security absent here may still be held. ${added ? `NEW HOLDINGS amendments composed in: ${added}. They may add omitted positions, but nothing says they add all of them.` : 'No NEW HOLDINGS amendment is composed in to add any of them.'}`;

    it.each<
      [
        string,
        {
          amendment: Page;
          fields: Record<string, unknown>;
          omission?: string;
          original: Page;
          rows?: Row[] | null;
        },
      ]
    >([
      [
        'takes the type and managers from an applied restatement',
        {
          original: { ...HOLDINGS, omitted: false },
          amendment: { type: 'RESTATEMENT', ...COMBINATION },
          // The restatement omits the element, so nothing is known of its rows.
          fields: combined,
        },
      ],
      [
        'keeps the original’s type and managers beside an added NEW HOLDINGS',
        {
          original: { ...COMBINATION, omitted: false },
          amendment: { type: 'NEW HOLDINGS', ...HOLDINGS, omitted: false },
          fields: { ...combined, confidential_omitted: false },
        },
      ],
      [
        'drops an omission a restatement replaced',
        {
          original: { ...HOLDINGS, omitted: true },
          amendment: { type: 'RESTATEMENT', ...HOLDINGS, omitted: false },
          fields: { report_type: '13F HOLDINGS REPORT', confidential_omitted: false },
        },
      ],
      [
        'reports an omission a restatement still states',
        {
          original: { ...HOLDINGS, omitted: true },
          amendment: { type: 'RESTATEMENT', ...HOLDINGS, omitted: true },
          fields: { report_type: '13F HOLDINGS REPORT', confidential_omitted: true },
          omission: omissionFrom('amend'),
        },
      ],
      [
        'reports an omission only the NEW HOLDINGS states',
        {
          original: { ...HOLDINGS, omitted: false },
          amendment: { type: 'NEW HOLDINGS', omitted: true },
          fields: { report_type: '13F HOLDINGS REPORT', confidential_omitted: true },
          omission: omissionFrom('amend', 'amend'),
        },
      ],
      [
        'takes no "no" from a NEW HOLDINGS when the original does not say',
        {
          original: HOLDINGS,
          amendment: { type: 'NEW HOLDINGS', omitted: false },
          fields: { report_type: '13F HOLDINGS REPORT' },
        },
      ],
      [
        'reads a NEW HOLDINGS that repeats every row as the restatement it is',
        {
          original: { ...HOLDINGS, omitted: true },
          amendment: { type: 'NEW HOLDINGS', ...COMBINATION, omitted: true },
          rows: [A, B],
          fields: { ...combined, confidential_omitted: true },
          omission: omissionFrom('amend', 'amend'),
        },
      ],
      [
        'ignores an amendment that was not applied, and says none is composed in',
        {
          original: { ...HOLDINGS, omitted: true },
          amendment: { type: 'NEW HOLDINGS', ...COMBINATION },
          rows: null,
          fields: { report_type: '13F HOLDINGS REPORT', confidential_omitted: true },
          omission: omissionFrom('orig'),
        },
      ],
      [
        'ignores the omission of a restatement that was not applied',
        {
          original: HOLDINGS,
          amendment: { type: 'RESTATEMENT', ...COMBINATION, omitted: true },
          rows: null,
          fields: { report_type: '13F HOLDINGS REPORT' },
        },
      ],
    ])('%s', async (_label, { original, amendment, rows = [B], fields, omission }) => {
      submissionsOf([hra('amend', '2025-04-01'), hr('orig', '2025-02-14')]);
      serve({
        orig: { cover: page(original), table: table([A]) },
        amend: { cover: page(amendment), table: rows && table(rows) },
      });
      const result = await call();

      expect(coverFields(result)).toEqual(fields);
      const notice = noticeOf(result);
      if (omission) expect(notice).toContain(omission);
      else expect(notice).not.toContain('confidential treatment');
      const isCombination = fields.report_type === '13F COMBINATION REPORT';
      expect(notice.includes('carries only part of')).toBe(isCombination);
      if (isCombination) expect(notice).toContain('carry the rest: Rest LLC.');
    });

    it.each<[string, Record<string, unknown>, Row[], string]>([
      ['a capped page', { limit: 1 }, [A, B], 'df_TEST0_TEST1'],
      ['a whole page', {}, [A], 'df_TEST0_TEST1'],
      ['an offset past the end', { offset: 50 }, [A], 'Offset (50) is at or past'],
      ['an empty table', {}, [], 'contained no holdings rows'],
    ])('orders every notice into one, before the text for %s', async (_label, args, rows, last) => {
      vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
      vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      submissionsOf([
        { ...hr('nt', '2026-11-13', '2026-09-30'), form: '13F-NT' },
        hra('unread', '2025-04-01'),
        hr('orig', '2025-02-14'),
      ]);
      serve({
        orig: { cover: page({ ...COMBINATION, omitted: true }), table: table(rows) },
        unread: { cover: null },
      });
      const result = await call(args);

      const notice = noticeOf(result);
      const positions = [
        'a 13F-NT for the later period 2026-09-30 is on file',
        'its cover page is marked 13F COMBINATION REPORT',
        omissionFrom('orig'),
        'Holdings and dataframe compose',
        'Not applied, since the type or information table could not be read: unread',
        last,
      ].map((part) => notice.indexOf(part));
      expect(positions).not.toContain(-1);
      expect(positions).toEqual(positions.toSorted((a, b) => a - b));
      expect(contentOf(result)).toContain('carry the rest: Rest LLC.');
    });
  });
});

// A limit above the 500-row page is served at 500 while EDGAR_CLAMP_OVERSIZED_LIMITS is
// on; the mechanism itself is tabled in tests/mcp-server/tools/limit-clamp.test.ts (#197).
describe('getInstitutionalHoldingsTool — limit above the 500 cap (#197)', () => {
  beforeEach(() => {
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, _accn: string, docName: string) => {
        if (docName === 'primary_doc.xml') return PRIMARY_DOC_XML;
        if (docName === 'infotable.xml') return infoTableWith(600);
        return null;
      },
    );
  });

  const args = { company: '0000102909' };

  it('answers limit 501 exactly as limit 500, cap and next_offset included', async () => {
    const at500 = await runToolContract(getInstitutionalHoldingsTool, { ...args, limit: 500 });
    const at501 = await runToolContract(getInstitutionalHoldingsTool, { ...args, limit: 501 });

    expect(at501).toEqual(at500);
    expect(at501.structuredContent).toMatchObject({ next_offset: 500, cap: 500, shown: 500 });
    expect(readCommonMark(blockText(at501.content))).toContain('Next offset: 500');
  });

  it('answers limit 501 exactly as limit 500 when the positions are staged as a dataframe', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const at500 = await runToolContract(getInstitutionalHoldingsTool, { ...args, limit: 500 });
    const at501 = await runToolContract(getInstitutionalHoldingsTool, { ...args, limit: 501 });

    expect(bridge.registerDataframe).toHaveBeenCalledTimes(2);
    expect(bridge.registerDataframe.mock.calls[1]?.[1]).toEqual(
      bridge.registerDataframe.mock.calls[0]?.[1],
    );
    expect(at501).toEqual(at500);
  });

  it('accepts up to 1000 with the switch on; off, advertises 500 and rejects 501', async () => {
    const maximum = (clampOversizedLimits: boolean) => {
      const { input } = createGetInstitutionalHoldingsTool({ clampOversizedLimits });
      const limit = z.toJSONSchema(input, { io: 'input' }).properties?.limit;
      return typeof limit === 'object' ? limit.maximum : undefined;
    };
    expect(maximum(true)).toBe(1000);
    expect(maximum(false)).toBe(500);
    expect(getInstitutionalHoldingsTool.input.safeParse({ ...args, limit: 1000 }).success).toBe(
      true,
    );

    const off = createGetInstitutionalHoldingsTool({ clampOversizedLimits: false });
    const rejected = await runToolContract(off, { ...args, limit: 501 });
    expect(rejected.isError).toBe(true);
    expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
  });
});

// ---------------------------------------------------------------------------
// cross-quarter comparison (#360)
// ---------------------------------------------------------------------------

describe('getInstitutionalHoldingsTool — cross-quarter comparison (#360)', () => {
  interface TestRow {
    cusip?: string;
    discretion?: 'SOLE' | 'DFND' | 'OTR';
    issuer: string;
    putCall?: 'Put' | 'Call';
    shares?: number;
    shareType?: 'SH' | 'PRN';
    title?: string;
    value?: number;
  }

  const xmlTable = (rows: TestRow[]) =>
    `<?xml version="1.0"?><informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">${rows
      .map(
        (r) =>
          `<infoTable><nameOfIssuer>${r.issuer}</nameOfIssuer>${r.title ? `<titleOfClass>${r.title}</titleOfClass>` : ''}${r.cusip ? `<cusip>${r.cusip}</cusip>` : ''}${r.value !== undefined ? `<value>${r.value}</value>` : ''}${r.shares !== undefined ? `<shrsOrPrnAmt><sshPrnamt>${r.shares}</sshPrnamt><sshPrnamtType>${r.shareType ?? 'SH'}</sshPrnamtType></shrsOrPrnAmt>` : ''}${r.putCall ? `<putCall>${r.putCall}</putCall>` : ''}<investmentDiscretion>${r.discretion ?? 'SOLE'}</investmentDiscretion></infoTable>`,
      )
      .join('')}</informationTable>`;

  const xmlCover = (
    opts: {
      amendmentType?: 'RESTATEMENT' | 'NEW HOLDINGS';
      managers?: string[];
      omitted?: boolean;
      period?: string;
      reportType?: string;
    } = {},
  ) =>
    `<edgarSubmission><formData><coverPage><filingManager><name>Berkshire Hathaway Inc</name></filingManager><reportCalendarOrQuarter>${opts.period ?? '09-30-2026'}</reportCalendarOrQuarter>${opts.amendmentType ? `<amendmentInfo><amendmentType>${opts.amendmentType}</amendmentType></amendmentInfo>` : ''}${opts.reportType ? `<reportType>${opts.reportType}</reportType>` : ''}${opts.managers?.length ? `<otherManagersInfo>${opts.managers.map((m) => `<otherManager><name>${m}</name></otherManager>`).join('')}</otherManagersInfo>` : ''}</coverPage>${opts.omitted !== undefined ? `<summaryPage><isConfidentialOmitted>${opts.omitted}</isConfidentialOmitted></summaryPage>` : ''}</formData></edgarSubmission>`;

  const Q3_ACC = '0001193125-26-463399';
  const Q2_ACC = '0001193125-26-352200';
  const Q1_ACC = '0001193125-26-226661';

  const setupTwoQuarters = (opts?: {
    extraFilings?: FilingSpec[];
    files?: SubmissionsResponse['filings']['files'];
    q2Cover?: string | null;
    q2Rows?: TestRow[];
    q3Cover?: string | null;
    q3Rows?: TestRow[];
  }) => {
    const q3Rows: TestRow[] = opts?.q3Rows ?? [
      // Increased across sub-lines
      {
        issuer: 'LENNAR CORP',
        title: 'CL A',
        cusip: '526057104',
        value: 1_500_000,
        shares: 18_000_000,
        discretion: 'SOLE',
      },
      {
        issuer: 'LENNAR CORP',
        title: 'CL A',
        cusip: '526057104',
        value: 624_149_633,
        shares: 8_034_436,
        discretion: 'DFND',
      },
      // Decreased
      {
        issuer: 'BANK OF AMER CORP',
        title: 'COM',
        cusip: '060505104',
        value: 24_812_509_222,
        shares: 455_860_908,
      },
      // Unchanged
      {
        issuer: 'COCA COLA CO',
        title: 'COM',
        cusip: '191216100',
        value: 34_432_000_000,
        shares: 400_000_000,
      },
      // New position
      {
        issuer: 'BENDING SPOONS SPA',
        title: 'COM',
        cusip: '08180D100',
        value: 689_379_305,
        shares: 20_689_655,
      },
      // Put option on same CUSIP as COCA COLA — distinct positionKey
      {
        issuer: 'COCA COLA CO',
        title: 'COM',
        cusip: '191216100',
        value: 50_000_000,
        shares: 500_000,
        putCall: 'Put',
      },
    ];
    const q2Rows: TestRow[] = opts?.q2Rows ?? [
      {
        issuer: 'LENNAR CORP',
        title: 'CL A',
        cusip: '526057104',
        value: 1_186_481_443,
        shares: 13_111_741,
      },
      {
        issuer: 'BANK OF AMER CORP',
        title: 'COM',
        cusip: '060505104',
        value: 27_543_790_975,
        shares: 483_394_015,
      },
      {
        issuer: 'COCA COLA CO',
        title: 'COM',
        cusip: '191216100',
        value: 32_508_000_000,
        shares: 400_000_000,
      },
      // Exited positions (unsorted in Q2 XML to verify value-desc sort on exited_positions)
      {
        issuer: 'SMALL EXIT CO',
        title: 'COM',
        cusip: '111111111',
        value: 12_000_000,
        shares: 100_000,
      },
      {
        issuer: 'CONSTELLATION BRANDS INC',
        title: 'CL A',
        cusip: '21036P108',
        value: 94_933_500,
        shares: 632_890,
      },
    ];

    mockApi.getSubmissions.mockResolvedValue(
      buildSubmissions({
        name: 'BERKSHIRE HATHAWAY INC',
        filings: [
          {
            form: '13F-HR',
            accessionNumber: Q3_ACC,
            filingDate: '2026-11-16',
            reportDate: '2026-09-30',
          },
          {
            form: '13F-HR',
            accessionNumber: Q2_ACC,
            filingDate: '2026-08-14',
            reportDate: '2026-06-30',
          },
          ...(opts?.extraFilings ?? []),
        ],
        files: opts?.files ?? [],
      }),
    );

    const docs = new Map<string, { cover: string | null; table: string | null }>([
      [
        Q3_ACC,
        {
          cover: opts?.q3Cover !== undefined ? opts.q3Cover : xmlCover({ period: '09-30-2026' }),
          table: xmlTable(q3Rows),
        },
      ],
      [
        Q2_ACC,
        {
          cover: opts?.q2Cover !== undefined ? opts.q2Cover : xmlCover({ period: '06-30-2026' }),
          table: xmlTable(q2Rows),
        },
      ],
    ]);

    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, accn: string, doc: string) => {
        const entry = docs.get(accn);
        if (!entry) return null;
        return doc === 'primary_doc.xml' ? entry.cover : entry.table;
      },
    );

    return { docs };
  };

  describe('pre-SEC validation', () => {
    it.each(['2026Q2', 'Q2 2026', '2026-Q5', '2026-q0', ' 2026-Q2', 'badformat'])(
      'rejects malformed compare_to %j as invalid_quarter before any SEC call',
      async (compare_to) => {
        const result = await runToolContract(getInstitutionalHoldingsTool, {
          company: 'Some Asset Management',
          compare_to,
        });
        const error = wireError(result);
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data).toMatchObject({ reason: 'invalid_quarter', retryable: false });
        expect(error.message).toContain(`Invalid compare_to "${compare_to}"`);
        expect(mockApi.resolveCik).not.toHaveBeenCalled();
        expect(mockApi.resolveEntityByName).not.toHaveBeenCalled();
        expect(mockApi.getSubmissions).not.toHaveBeenCalled();
      },
    );

    it.each(['2026-Q2', '2026-q2'])(
      'rejects compare_to %j with consolidate=false as compare_requires_consolidate before any SEC call',
      async (compare_to) => {
        const result = await runToolContract(getInstitutionalHoldingsTool, {
          company: '0000102909',
          compare_to,
          consolidate: false,
        });
        const error = wireError(result);
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data).toMatchObject({
          reason: 'compare_requires_consolidate',
          retryable: false,
        });
        expect(String(bag(error.data.recovery).hint).split(/\s+/).length).toBeGreaterThanOrEqual(5);
        expect(blockText(result.content)).toContain('consolidate=true');
        expect(mockApi.resolveCik).not.toHaveBeenCalled();
        expect(mockApi.getSubmissions).not.toHaveBeenCalled();
      },
    );

    it('keeps { compare_to: "", consolidate: false } valid and identical to omitting compare_to', async () => {
      const withBlank = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000102909',
        compare_to: '',
        consolidate: false,
      });
      const omitted = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000102909',
        consolidate: false,
      });
      expect(withBlank.isError).toBeFalsy();
      expect(withBlank).toEqual(omitted);
    });

    it('keeps { compare_to: "" } with consolidate=true identical to omitting compare_to', async () => {
      const withBlank = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000102909',
        compare_to: '',
      });
      const omitted = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0000102909',
      });
      expect(withBlank.isError).toBeFalsy();
      expect(withBlank).toEqual(omitted);
    });
  });

  describe('matching, exited positions, and content[] mirroring', () => {
    it('compares two quarters in one submissions read, returning matched, new, and value-sorted exited positions on both surfaces', async () => {
      setupTwoQuarters();
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-q2',
        limit: 50,
      });

      expect(result.isError).toBeFalsy();
      // Single submissions read reused across both quarters.
      expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
      expect(mockApi.tryGetFilingIndex).toHaveBeenCalledTimes(2);
      expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(4);

      const out = bag(result.structuredContent);
      expect(out).toMatchObject({
        reporting_period: '2026-09-30',
        total_positions: 5,
        compared_quarter: '2026-Q2',
        compared_reporting_period: '2026-06-30',
        compared_accessions: [Q2_ACC],
        compared_total_positions: 5,
        compared_total_market_value_usd: 61_345_205_918,
        exited_positions_total: 2,
      });

      const holdings = records(out.holdings);
      const lennar = holdings.find((h) => h.cusip === '526057104');
      expect(lennar).toMatchObject({
        shares_or_principal_amount: 26_034_436,
        market_value_usd: 625_649_633,
        compared_shares_or_principal_amount: 13_111_741,
        compared_market_value_usd: 1_186_481_443,
      });

      const boa = holdings.find((h) => h.cusip === '060505104');
      expect(boa).toMatchObject({
        shares_or_principal_amount: 455_860_908,
        compared_shares_or_principal_amount: 483_394_015,
        compared_market_value_usd: 27_543_790_975,
      });

      const bending = holdings.find((h) => h.cusip === '08180D100');
      expect(bending?.compared_shares_or_principal_amount).toBeUndefined();
      expect(bending?.compared_market_value_usd).toBeUndefined();

      // Put option on COCA COLA has a distinct positionKey from stock — treated as new.
      const koPut = holdings.find((h) => h.cusip === '191216100' && h.put_call === 'Put');
      expect(koPut?.compared_shares_or_principal_amount).toBeUndefined();

      const exited = records(out.exited_positions);
      expect(exited.map((e) => [e.cusip, e.market_value_usd])).toEqual([
        ['21036P108', 94_933_500],
        ['111111111', 12_000_000],
      ]);

      // Full CommonMark mirroring on content[].
      const text = readCommonMark(allText(result));
      expect(text).toContain('Compared to: 2026-Q2 (period: 2026-06-30)');
      expect(text).toContain(`Compared accessions: ${Q2_ACC}`);
      expect(text).toContain('Compared positions: 5');
      expect(text).toContain('Exited positions: showing 2 of 2');
      expect(text).toContain('Compared (2026-Q2): 13,111,741 SH | $1.19B ($1,186,481,443)');
      expect(text).toContain('Compared (2026-Q2): no prior figures (new or unreported)');
      expect(text).toContain(
        '⟨strong⟩Exited Positions⟨/strong⟩ (held in 2026-Q2, absent in primary quarter)',
      );
      expect(text).toContain('CONSTELLATION BRANDS INC');
      expect(text).toContain('632,890 SH | $94.93M ($94,933,500)');
    });

    it('does not mislabel a matched holding as new position when compare_to omitted both shares and value', async () => {
      setupTwoQuarters({
        q3Rows: [
          { issuer: 'APPLE INC', title: 'COM', cusip: '037833100', value: 5000, shares: 50 },
        ],
        q2Rows: [{ issuer: 'APPLE INC', title: 'COM', cusip: '037833100' }],
      });
      const bridge = stubBridge();
      vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      expect(result.isError).toBeFalsy();
      const out = bag(result.structuredContent);
      expect(out.exited_positions_total).toBe(0);
      expect(at(records(out.holdings), 0).compared_shares_or_principal_amount).toBeUndefined();
      expect(at(records(out.holdings), 0).compared_market_value_usd).toBeUndefined();

      const staged = bridge.registerDataframe.mock.calls[0]?.[1] as {
        rows: Array<Record<string, unknown>>;
      };
      expect(at(staged.rows, 0)).toMatchObject({
        cusip: '037833100',
        status: 'held',
        compared_shares_or_principal_amount: null,
        compared_market_value_usd: null,
      });

      const text = readCommonMark(allText(result));
      expect(text).not.toContain('Compared (2026-Q2): new position');
      expect(text).toContain('Compared (2026-Q2): no prior figures (new or unreported)');
    });

    it('escapes Markdown metacharacters in exited issuer names and class titles for CommonMark round-trip', async () => {
      const trickyName = 'Smith *Growth* [II] & <Co>_LP_';
      const trickyClass = 'CL_A [New]';
      setupTwoQuarters({
        q3Rows: [
          { issuer: 'APPLE INC', title: 'COM', cusip: '037833100', value: 1000, shares: 10 },
        ],
        q2Rows: [
          {
            issuer: trickyName.replaceAll('&', '&amp;').replaceAll('<', '&lt;'),
            title: trickyClass,
            cusip: '999999999',
            value: 500,
            shares: 5,
          },
        ],
      });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      const text = readCommonMark(allText(result));
      expect(text).toContain(`⟨strong⟩${trickyName}⟨/strong⟩ (${trickyClass}) CUSIP 999999999`);
    });

    it('treats CUSIP changes and class-title renames as exit + new position', async () => {
      setupTwoQuarters({
        q3Rows: [
          { issuer: 'ACME CORP', title: 'CL B', cusip: '123456789', value: 2000, shares: 20 },
        ],
        q2Rows: [
          { issuer: 'ACME CORP', title: 'CL A', cusip: '123456789', value: 1500, shares: 20 },
        ],
      });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      const out = bag(result.structuredContent);
      expect(at(records(out.holdings), 0).compared_shares_or_principal_amount).toBeUndefined();
      expect(out.exited_positions_total).toBe(1);
      expect(at(records(out.exited_positions), 0).title_of_class).toBe('CL A');
    });
  });

  describe('same-quarter short-circuit (0 extra SEC requests)', () => {
    it('short-circuits when compare_to equals explicit quarter (case-insensitive)', async () => {
      setupTwoQuarters();
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-q3',
      });
      expect(result.isError).toBeFalsy();
      expect(mockApi.tryGetFilingIndex).toHaveBeenCalledTimes(1);
      expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(2);
      const out = bag(result.structuredContent);
      expect(out.compared_quarter).toBeUndefined();
      expect(out.exited_positions).toBeUndefined();
      expect(String(out.notice)).toContain('Comparison skipped');
      expect(String(out.notice)).toContain('2026-Q3');
    });

    it('short-circuits when quarter is omitted and compare_to matches the defaulted newest quarter', async () => {
      setupTwoQuarters();
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        compare_to: '2026-Q3',
      });
      expect(result.isError).toBeFalsy();
      expect(mockApi.tryGetFilingIndex).toHaveBeenCalledTimes(1);
      expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(2);
      const out = bag(result.structuredContent);
      expect(out.compared_quarter).toBeUndefined();
      expect(String(out.notice)).toContain('Comparison skipped');
    });
  });

  describe('upstream 13F forms on compare_to', () => {
    it('composes 13F-HR/A amendments on compare_to in acceptance order', async () => {
      const Q2_RESTATE = '0001193125-26-360001';
      const Q2_NEW = '0001193125-26-370002';
      const { docs } = setupTwoQuarters({
        extraFilings: [
          {
            form: '13F-HR/A',
            accessionNumber: Q2_NEW,
            filingDate: '2026-09-10',
            reportDate: '2026-06-30',
            acceptanceDateTime: '2026-09-10T16:00:00.000Z',
          },
          {
            form: '13F-HR/A',
            accessionNumber: Q2_RESTATE,
            filingDate: '2026-09-01',
            reportDate: '2026-06-30',
            acceptanceDateTime: '2026-09-01T16:00:00.000Z',
          },
        ],
        q3Rows: [
          { issuer: 'RESTATED CO', title: 'COM', cusip: 'RRRRRRRR1', value: 5000, shares: 50 },
        ],
        q2Rows: [{ issuer: 'OLD CO', title: 'COM', cusip: 'OOOOOOOO1', value: 1000, shares: 10 }],
      });
      docs.set(Q2_RESTATE, {
        cover: xmlCover({ amendmentType: 'RESTATEMENT', period: '06-30-2026' }),
        table: xmlTable([
          { issuer: 'RESTATED CO', title: 'COM', cusip: 'RRRRRRRR1', value: 4000, shares: 40 },
        ]),
      });
      docs.set(Q2_NEW, {
        cover: xmlCover({ amendmentType: 'NEW HOLDINGS', period: '06-30-2026' }),
        table: xmlTable([
          {
            issuer: 'ADDED THEN EXITED',
            title: 'COM',
            cusip: 'AAAAAAAA1',
            value: 3000,
            shares: 30,
          },
        ]),
      });

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      const out = bag(result.structuredContent);
      expect(out).toMatchObject({
        compared_quarter: '2026-Q2',
        compared_accessions: [Q2_RESTATE, Q2_NEW],
        compared_total_positions: 2,
        compared_total_market_value_usd: 7000,
        exited_positions_total: 1,
      });
      expect(at(records(out.holdings), 0)).toMatchObject({
        cusip: 'RRRRRRRR1',
        compared_shares_or_principal_amount: 40,
        compared_market_value_usd: 4000,
      });
      expect(at(records(out.exited_positions), 0)).toMatchObject({
        cusip: 'AAAAAAAA1',
        market_value_usd: 3000,
        source_accession_numbers: [Q2_NEW],
      });
    });

    it('scales pre-2023 compare_to values from thousands to whole USD', async () => {
      const PRE_2023_ACC = '0001193125-22-999999';
      const { docs } = setupTwoQuarters({
        extraFilings: [
          {
            form: '13F-HR',
            accessionNumber: PRE_2023_ACC,
            filingDate: '2022-11-14',
            reportDate: '2022-09-30',
          },
        ],
        q3Rows: [
          {
            issuer: 'APPLE INC',
            title: 'COM',
            cusip: '037833100',
            value: 5_000_000,
            shares: 25_000,
          },
        ],
      });
      docs.set(PRE_2023_ACC, {
        cover: xmlCover({ period: '09-30-2022' }),
        // Pre-2023 raw XML values are in thousands: 4000 → $4,000,000; 2500 → $2,500,000.
        table: xmlTable([
          { issuer: 'APPLE INC', title: 'COM', cusip: '037833100', value: 4000, shares: 20_000 },
          { issuer: 'OLD HOLD', title: 'COM', cusip: '777777777', value: 2500, shares: 10_000 },
        ]),
      });

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2022-Q3',
      });
      const out = bag(result.structuredContent);
      expect(out.compared_total_market_value_usd).toBe(6_500_000);
      expect(at(records(out.holdings), 0).compared_market_value_usd).toBe(4_000_000);
      expect(at(records(out.exited_positions), 0).market_value_usd).toBe(2_500_000);
    });

    it('finds compare_to in archive pages without re-fetching pages already read by the primary walk', async () => {
      const OLD_Q4 = '0001193125-25-000001';
      const OLD_Q3 = '0001193125-24-000001';
      mockApi.getSubmissions.mockResolvedValue(
        buildSubmissions({
          name: 'BERKSHIRE HATHAWAY INC',
          filings: [{ form: '8-K', accessionNumber: 'recent-8k', filingDate: '2026-01-15' }],
          files: [
            { name: 'page-2024', filingCount: 1, filingFrom: '2024-09-30', filingTo: '2024-12-20' },
            { name: 'page-2025', filingCount: 1, filingFrom: '2025-01-01', filingTo: '2025-12-31' },
          ],
        }),
      );
      mockApi.fetchArchivePage.mockImplementation(async (name: string) =>
        filingsBlock(
          name === 'page-2025'
            ? [
                {
                  form: '13F-HR',
                  accessionNumber: OLD_Q4,
                  filingDate: '2025-02-14',
                  reportDate: '2024-12-31',
                },
              ]
            : [
                {
                  form: '13F-HR',
                  accessionNumber: OLD_Q3,
                  filingDate: '2024-11-14',
                  reportDate: '2024-09-30',
                },
              ],
        ),
      );
      mockApi.tryGetFilingDocument.mockImplementation(
        async (_cik: string, accn: string, doc: string) => {
          if (doc === 'primary_doc.xml') {
            return xmlCover({ period: accn === OLD_Q4 ? '12-31-2024' : '09-30-2024' });
          }
          return xmlTable([
            {
              issuer: 'APPLE INC',
              title: 'COM',
              cusip: '037833100',
              value: accn === OLD_Q4 ? 2000 : 1000,
              shares: accn === OLD_Q4 ? 20 : 10,
            },
          ]);
        },
      );

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2024-Q4',
        compare_to: '2024-Q3',
      });
      expect(result.isError).toBeFalsy();
      expect(bag(result.structuredContent)).toMatchObject({
        accession_number: OLD_Q4,
        compared_quarter: '2024-Q3',
        compared_accessions: [OLD_Q3],
      });
      // Each archive page is fetched once across both quarters (no duplicate page-2025 read).
      expect(mockApi.fetchArchivePage.mock.calls.map((c) => c[0])).toEqual([
        'page-2025',
        'page-2024',
      ]);
    });

    it('flags combination report, confidential omissions, and unapplied amendments on compare_to in notice', async () => {
      const Q2_BAD_AMEND = '0001193125-26-399999';
      const { docs } = setupTwoQuarters({
        extraFilings: [
          {
            form: '13F-HR/A',
            accessionNumber: Q2_BAD_AMEND,
            filingDate: '2026-09-15',
            reportDate: '2026-06-30',
          },
        ],
        q2Cover: xmlCover({
          period: '06-30-2026',
          reportType: '13F COMBINATION REPORT',
          managers: ['OTHER MGR LLC'],
          omitted: true,
        }),
      });
      docs.set(Q2_BAD_AMEND, { cover: null, table: null });

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      expect(result.isError).toBeFalsy();
      const notice = String(bag(result.structuredContent).notice);
      expect(notice).toContain('Comparison quarter 2026-Q2');
      expect(notice).toContain('13F COMBINATION REPORT');
      expect(notice).toContain('confidential treatment request');
      expect(notice).toContain(Q2_BAD_AMEND);
    });

    it('handles an empty compare_to information table cleanly', async () => {
      setupTwoQuarters({ q2Rows: [] });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      const out = bag(result.structuredContent);
      expect(out).toMatchObject({
        compared_quarter: '2026-Q2',
        compared_total_positions: 0,
        exited_positions_total: 0,
        exited_positions: [],
      });
      expect(out.compared_total_market_value_usd).toBeUndefined();
      for (const h of records(out.holdings)) {
        expect(h.compared_shares_or_principal_amount).toBeUndefined();
      }
    });
  });

  describe('degradation on compare_to failures and caller cancel propagation', () => {
    it('degrades to uncompared with a notice when compare_to is a 13F-NT notice', async () => {
      setupTwoQuarters({
        extraFilings: [
          {
            form: '13F-NT',
            accessionNumber: Q1_ACC,
            filingDate: '2026-05-15',
            reportDate: '2026-03-31',
          },
        ],
      });
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q1',
      });
      expect(result.isError).toBeFalsy();
      // Only the primary quarter's table was read.
      expect(mockApi.tryGetFilingIndex).toHaveBeenCalledTimes(1);
      const out = bag(result.structuredContent);
      expect(out.compared_quarter).toBeUndefined();
      expect(String(out.notice)).toContain('Could not compare against 2026-Q1');
      expect(String(out.notice)).toContain('13F-NT');
      expect(String(out.notice)).toContain(Q1_ACC);
    });

    it('degrades to uncompared with a notice when compare_to has no 13F-HR on file', async () => {
      setupTwoQuarters();
      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2025-Q1',
      });
      expect(result.isError).toBeFalsy();
      const out = bag(result.structuredContent);
      expect(out.compared_quarter).toBeUndefined();
      expect(String(out.notice)).toContain('Could not compare against 2025-Q1');
      expect(String(out.notice)).toContain('no 13F-HR is on file');
    });

    it('degrades to uncompared naming the archive cap when compare_to is not found within 10 archive pages', async () => {
      setupTwoQuarters({
        files: Array.from({ length: 12 }, (_, i) => {
          const year = i < 9 ? 2020 : 2021;
          const month = i < 9 ? i + 4 : i - 8;
          const mm = String(month).padStart(2, '0');
          return {
            name: `old-${i}`,
            filingCount: 1,
            filingFrom: `${year}-${mm}-01`,
            filingTo: `${year}-${mm}-28`,
          };
        }),
      });
      mockApi.fetchArchivePage.mockResolvedValue(filingsBlock([]));

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2020-Q1',
      });
      expect(result.isError).toBeFalsy();
      expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
      const out = bag(result.structuredContent);
      expect(out.compared_quarter).toBeUndefined();
      expect(String(out.notice)).toContain('Could not compare against 2020-Q1');
      expect(String(out.notice)).toContain('10-page cap');
    });

    it.each<[string, () => void, string]>([
      [
        'no_index',
        () =>
          mockApi.tryGetFilingIndex.mockImplementation(async (_cik: string, accn: string) =>
            accn === Q2_ACC ? null : mockFilingIndex,
          ),
        'index could not be fetched',
      ],
      [
        'no_document',
        () =>
          mockApi.tryGetFilingIndex.mockImplementation(async (_cik: string, accn: string) =>
            accn === Q2_ACC
              ? {
                  directory: {
                    name: Q2_ACC,
                    item: [{ name: 'primary_doc.xml', type: '', size: '1', 'last-modified': '' }],
                  },
                }
              : mockFilingIndex,
          ),
        'has no XML information table',
      ],
      [
        'unparseable',
        () => {
          const orig = mockApi.tryGetFilingDocument.getMockImplementation();
          mockApi.tryGetFilingDocument.mockImplementation(
            async (cik: string, accn: string, doc: string, scope: CallScope) =>
              accn === Q2_ACC && doc !== 'primary_doc.xml'
                ? '<html>not xml</html>'
                : orig?.(cik, accn, doc, scope),
          );
        },
        'could not be parsed',
      ],
      [
        'truncated XML without closing </informationTable>',
        () => {
          const orig = mockApi.tryGetFilingDocument.getMockImplementation();
          mockApi.tryGetFilingDocument.mockImplementation(
            async (cik: string, accn: string, doc: string, scope: CallScope) =>
              accn === Q2_ACC && doc !== 'primary_doc.xml'
                ? '<?xml version="1.0"?><informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable"><infoTable><nameOfIssuer>APPLE INC</nameOfIssuer><cusip>037833100</cusip><value>5000</value></infoTable><infoTable><nameOfIssuer>CUT OFF'
                : orig?.(cik, accn, doc, scope),
          );
        },
        'could not be parsed',
      ],
    ])(
      'degrades cleanly when compare_to readInfoTable returns %s',
      async (_kind, arrange, expected) => {
        setupTwoQuarters();
        arrange();
        const result = await runToolContract(getInstitutionalHoldingsTool, {
          company: '0001067983',
          quarter: '2026-Q3',
          compare_to: '2026-Q2',
        });
        expect(result.isError).toBeFalsy();
        const out = bag(result.structuredContent);
        expect(out.compared_quarter).toBeUndefined();
        expect(String(out.notice)).toContain('Could not compare against 2026-Q2');
        expect(String(out.notice)).toContain(expected);
      },
    );

    it('rejects a primary 13F infotable.xml truncated before closing </informationTable>', async () => {
      setupTwoQuarters();
      const orig = mockApi.tryGetFilingDocument.getMockImplementation();
      mockApi.tryGetFilingDocument.mockImplementation(
        async (cik: string, accn: string, doc: string, scope: CallScope) =>
          accn === Q3_ACC && doc !== 'primary_doc.xml'
            ? '<?xml version="1.0"?><informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable"><infoTable><nameOfIssuer>APPLE INC</nameOfIssuer><cusip>037833100</cusip><value>5000</value></infoTable><infoTable><nameOfIssuer>TRUNCATED'
            : orig?.(cik, accn, doc, scope),
      );

      const error = wireError(
        await runToolContract(getInstitutionalHoldingsTool, {
          company: '0001067983',
          quarter: '2026-Q3',
        }),
      );
      expect(error.data.reason).toBe('no_info_table');
      expect(error.message).toContain('Failed to parse information table XML');
    });

    it.each<[string, JsonRpcErrorCode, string]>([
      ['429 RateLimited', JsonRpcErrorCode.RateLimited, 'rate-limited'],
      ['503 ServiceUnavailable', JsonRpcErrorCode.ServiceUnavailable, 'unavailable'],
      ['Timeout', JsonRpcErrorCode.Timeout, 'timed out'],
      ['403 Forbidden', JsonRpcErrorCode.Forbidden, 'HTTP 403'],
    ])(
      'degrades cleanly on optional SEC %s during compare_to read and uses sideRead + singleAttempt scope',
      async (_label, code, expectedText) => {
        setupTwoQuarters();
        let capturedCompareScope: CallScope | undefined;
        mockApi.tryGetFilingIndex.mockImplementation(
          async (_cik: string, accn: string, scope: CallScope) => {
            if (accn === Q2_ACC) {
              capturedCompareScope = scope;
              throw new McpError(code, 'upstream failure');
            }
            return mockFilingIndex;
          },
        );

        const result = await runToolContract(getInstitutionalHoldingsTool, {
          company: '0001067983',
          quarter: '2026-Q3',
          compare_to: '2026-Q2',
        });
        expect(result.isError).toBeFalsy();
        expect(capturedCompareScope).toBeInstanceOf(CallScope);
        expect(capturedCompareScope?.sideRead).toBe(true);
        expect(capturedCompareScope?.singleAttempt).toBe(true);
        const out = bag(result.structuredContent);
        expect(out.compared_quarter).toBeUndefined();
        expect(out.total_positions).toBe(5);
        expect(String(out.notice)).toContain('Could not compare against 2026-Q2');
        expect(String(out.notice)).toContain(expectedText);
      },
    );

    it('skips compare_to with 0 extra requests when primary amendment discovery hit a 429', async () => {
      const Q3_AMEND = '0001193125-26-499999';
      setupTwoQuarters({
        extraFilings: [
          {
            form: '13F-HR/A',
            accessionNumber: Q3_AMEND,
            filingDate: '2026-12-01',
            reportDate: '2026-09-30',
          },
        ],
      });
      const orig = mockApi.tryGetFilingDocument.getMockImplementation();
      mockApi.tryGetFilingDocument.mockImplementation(
        async (cik: string, accn: string, doc: string, scope: CallScope) => {
          if (accn === Q3_AMEND) throw new McpError(JsonRpcErrorCode.RateLimited, '429');
          return orig?.(cik, accn, doc, scope);
        },
      );

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      expect(result.isError).toBeFalsy();
      expect(mockApi.tryGetFilingIndex).toHaveBeenCalledTimes(1);
      const out = bag(result.structuredContent);
      expect(out.compared_quarter).toBeUndefined();
      expect(String(out.notice)).toContain('Could not compare against 2026-Q2');
      expect(String(out.notice)).toContain('rate-limited or spent');
    });

    it('rethrows caller cancellation during compare_to read rather than degrading', async () => {
      setupTwoQuarters();
      const controller = new AbortController();
      mockApi.tryGetFilingIndex.mockImplementation(async (_cik: string, accn: string) => {
        if (accn === Q2_ACC) {
          controller.abort(new Error('cancel comparison'));
          throw controller.signal.reason;
        }
        return mockFilingIndex;
      });

      const result = await runToolContract(
        getInstitutionalHoldingsTool,
        { company: '0001067983', quarter: '2026-Q3', compare_to: '2026-Q2' },
        { context: { signal: controller.signal } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      expect(blockText(result.content)).toContain('cancel comparison');
    });
  });

  describe('pagination boundaries with exited_positions', () => {
    it('pages past holdings into exited_positions and sets next_offset over max(holdings, exited)', async () => {
      setupTwoQuarters({
        q3Rows: [
          { issuer: 'ONLY CURRENT', title: 'COM', cusip: '000000001', value: 5000, shares: 50 },
        ],
        q2Rows: [
          { issuer: 'EXIT 1', title: 'COM', cusip: '111111111', value: 4000, shares: 40 },
          { issuer: 'EXIT 2', title: 'COM', cusip: '222222222', value: 3000, shares: 30 },
          { issuer: 'EXIT 3', title: 'COM', cusip: '333333333', value: 2000, shares: 20 },
        ],
      });

      // Page 1: 1 holding + 2 exited; next_offset = 2 because exited has 3 rows.
      const p1 = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
        limit: 2,
        offset: 0,
      });
      const s1 = bag(p1.structuredContent);
      expect(records(s1.holdings)).toHaveLength(1);
      expect(records(s1.exited_positions)).toHaveLength(2);
      expect(s1.next_offset).toBe(2);
      expect(s1.truncated).toBe(true);
      expect(String(s1.notice)).toContain('offset: 2');
      expect(String(s1.notice)).toContain('exited_positions');
      expect(String(s1.notice)).not.toContain('Results capped at');
      expect(allText(p1)).toContain('Page offset: 0 (1 holdings, 2 exited shown)');

      // Page 2: offset past holdings (0 holdings) but inside exited (1 exited row).
      const p2 = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
        limit: 2,
        offset: 2,
      });
      const s2 = bag(p2.structuredContent);
      expect(records(s2.holdings)).toHaveLength(0);
      expect(records(s2.exited_positions)).toHaveLength(1);
      expect(at(records(s2.exited_positions), 0).cusip).toBe('333333333');
      expect(s2.next_offset).toBeUndefined();
      expect(String(s2.notice ?? '')).not.toContain('at or past');
      expect(allText(p2)).toContain('Page offset: 2 (0 holdings, 1 exited shown)');

      // Page 3: offset past both holdings and exited.
      const p3 = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
        limit: 2,
        offset: 3,
      });
      const s3 = bag(p3.structuredContent);
      expect(records(s3.holdings)).toHaveLength(0);
      expect(records(s3.exited_positions)).toHaveLength(0);
      expect(s3.next_offset).toBeUndefined();
      expect(String(s3.notice)).toContain('at or past');
    });

    it('returns empty exited_positions array when offset is past exited_positions but inside holdings', async () => {
      setupTwoQuarters({
        q3Rows: [
          { issuer: 'CUR 1', title: 'COM', cusip: '000000001', value: 5000, shares: 50 },
          { issuer: 'CUR 2', title: 'COM', cusip: '000000002', value: 4000, shares: 40 },
          { issuer: 'CUR 3', title: 'COM', cusip: '000000003', value: 3000, shares: 30 },
        ],
        q2Rows: [{ issuer: 'EXIT 1', title: 'COM', cusip: '111111111', value: 1000, shares: 10 }],
      });

      const page = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
        limit: 2,
        offset: 2,
      });
      const out = bag(page.structuredContent);
      expect(records(out.holdings)).toHaveLength(1);
      expect(records(out.exited_positions)).toEqual([]);
      expect(out.exited_positions_total).toBe(1);
      expect(out.next_offset).toBeUndefined();
    });
  });

  describe('canvas dataframe staging with comparison', () => {
    it('stages held, new, and exited rows with typed comparison columns', async () => {
      setupTwoQuarters();
      const bridge = stubBridge();
      vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
        limit: 2,
      });

      expect(bridge.registerDataframe).toHaveBeenCalledTimes(1);
      const staged = bridge.registerDataframe.mock.calls[0]?.[1] as {
        rows: Array<Record<string, unknown>>;
        typeWhenAllNull?: Record<string, string>;
      };
      // 5 current positions + 2 exited positions = 7 rows staged.
      expect(staged.rows).toHaveLength(7);
      expect(untypedWhenAllNull(staged)).toEqual([]);
      expect(staged.typeWhenAllNull).toMatchObject({
        shares_or_principal_amount: 'BIGINT',
        market_value_usd: 'BIGINT',
        compared_shares_or_principal_amount: 'BIGINT',
        compared_market_value_usd: 'BIGINT',
      });

      const heldRow = staged.rows.find((r) => r.cusip === '526057104');
      expect(heldRow).toMatchObject({
        status: 'held',
        compared_reporting_period: '2026-06-30',
        shares_or_principal_amount: 26_034_436,
        compared_shares_or_principal_amount: 13_111_741,
      });

      const newRow = staged.rows.find((r) => r.cusip === '08180D100');
      expect(newRow).toMatchObject({
        status: 'new',
        compared_shares_or_principal_amount: null,
        compared_market_value_usd: null,
      });

      const exitedRow = staged.rows.find((r) => r.cusip === '21036P108');
      expect(exitedRow).toMatchObject({
        status: 'exited',
        shares_or_principal_amount: null,
        market_value_usd: null,
        compared_shares_or_principal_amount: 632_890,
        compared_market_value_usd: 94_933_500,
      });

      expect(bag(result.structuredContent).dataset).toMatchObject({ row_count: 7 });
    });

    it('keeps BIGINT typeWhenAllNull for compared_* on an all-new portfolio', async () => {
      setupTwoQuarters({
        q3Rows: [{ issuer: 'NEW A', title: 'COM', cusip: 'AAAAAAAA1', value: 1000, shares: 10 }],
        q2Rows: [],
      });
      const bridge = stubBridge();
      vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

      await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });

      const staged = bridge.registerDataframe.mock.calls[0]?.[1] as {
        rows: Array<Record<string, unknown>>;
        typeWhenAllNull?: Record<string, string>;
      };
      expect(staged.rows).toHaveLength(1);
      expect(at(staged.rows, 0)).toMatchObject({
        status: 'new',
        compared_shares_or_principal_amount: null,
        compared_market_value_usd: null,
      });
      expect(staged.typeWhenAllNull).toEqual({
        shares_or_principal_amount: 'BIGINT',
        market_value_usd: 'BIGINT',
        compared_shares_or_principal_amount: 'BIGINT',
        compared_market_value_usd: 'BIGINT',
      });
    });

    it('stages exited rows when primary table is empty but compare_to had holdings', async () => {
      setupTwoQuarters({
        q3Rows: [],
        q2Rows: [
          { issuer: 'EXITED ALL', title: 'COM', cusip: '999999991', value: 1000, shares: 10 },
        ],
      });
      const bridge = stubBridge();
      vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

      const result = await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      expect(bridge.registerDataframe).toHaveBeenCalledTimes(1);
      const out = bag(result.structuredContent);
      expect(out.exited_positions_total).toBe(1);
      expect(out.dataset).toMatchObject({ row_count: 1 });
    });

    it('leaves staged columns unchanged when compare_to degrades to uncompared', async () => {
      setupTwoQuarters();
      const bridge = stubBridge();
      vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

      await runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2025-Q1',
      });

      const staged = bridge.registerDataframe.mock.calls[0]?.[1] as {
        rows: Array<Record<string, unknown>>;
      };
      expect(at(staged.rows, 0)).not.toHaveProperty('status');
      expect(at(staged.rows, 0)).not.toHaveProperty('compared_shares_or_principal_amount');
    });
  });

  describe('positionKey and comparePositions unit checks', () => {
    it('falls back to issuer_name when cusip is absent and preserves zero prior shares', () => {
      const a = {
        issuer_name: 'NO CUSIP CO',
        title_of_class: 'COM',
        cusip: undefined,
        market_value_usd: 100,
        shares_or_principal_amount: 10,
        shares_or_principal_type: 'SH' as const,
        put_call: undefined,
        investment_discretion: undefined,
        source_accession_numbers: ['a1'],
      };
      const prior = {
        ...a,
        shares_or_principal_amount: 0,
        market_value_usd: 0,
        source_accession_numbers: ['a0'],
      };
      expect(positionKey(a)).toBe('NO CUSIP CO|COM|');
      const cmp = comparePositions([a], [prior]);
      expect(cmp.exited).toEqual([]);
      expect(at(cmp.holdings, 0)).toMatchObject({
        compared_shares_or_principal_amount: 0,
        compared_market_value_usd: 0,
      });
    });

    it.each([
      ['<informationTable><infoTable/></informationTable>', true],
      [
        '<ns1:informationTable xmlns:ns1="http://example.com"><ns1:infoTable/></ns1:informationTable>',
        true,
      ],
      ['<informationTable/>', true],
      ['<ns1:informationTable xmlns:ns1="http://example.com" />', true],
      ['<informationTable></informationTable >', true],
      ['<informationTable><infoTable><nameOfIssuer>CUT', false],
      ['<informationTable xmlns="http://example.com', false],
      ['<informationTable xmlns="http://example.com" <infoTable/>', false],
      ['<ns1:informationTable></informationTable>', false],
      ['<html>not xml</html>', false],
    ])('hasCompleteInfoTable(%s) === %s', (xml, expected) => {
      expect(hasCompleteInfoTable(xml)).toBe(expected);
    });

    it('checks complete informationTable tags in linear time on adversarial inputs', () => {
      expectLinearTime(
        hasCompleteInfoTable,
        (n) => `<informationTable>${'</'.repeat(Math.floor(n / 2))}`,
        200,
      );
      expectLinearTime(
        hasCompleteInfoTable,
        (n) => `<informationTable>${'</informationTable   '.repeat(Math.floor(n / 21))}`,
        200,
      );
      expectLinearTime(
        hasCompleteInfoTable,
        (n) => '<informationTable '.repeat(Math.floor(n / 18)),
        200,
      );
    }, 0);
  });

  describe('real EdgarApiService / SecClient seam for compare_to', () => {
    let dispose: () => void = () => {};

    beforeEach(async () => {
      vi.useFakeTimers();
      const actual = await vi.importActual<typeof import('@/services/edgar/edgar-api-service.js')>(
        '@/services/edgar/edgar-api-service.js',
      );
      actual.initEdgarApiService();
      const real = actual.getEdgarApiService();
      dispose = () => real.dispose();
      vi.mocked(getEdgarApiService).mockReturnValue(real);
    });

    afterEach(() => {
      dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('gives a failing compare_to read only one attempt (singleAttempt) and preserves primary holdings', async () => {
      let q2IndexAttempts = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          const url = new URL(input);
          if (url.pathname === '/files/company_tickers.json') {
            return Response.json({
              0: { cik_str: 1067983, ticker: 'BRK-B', title: 'BERKSHIRE HATHAWAY INC' },
            });
          }
          if (url.pathname === '/files/company_tickers_mf.json') return Response.json({ data: [] });
          if (url.pathname === '/submissions/CIK0001067983.json') {
            return Response.json(
              buildSubmissions({
                name: 'BERKSHIRE HATHAWAY INC',
                filings: [
                  {
                    form: '13F-HR',
                    accessionNumber: Q3_ACC,
                    filingDate: '2026-11-16',
                    reportDate: '2026-09-30',
                  },
                  {
                    form: '13F-HR',
                    accessionNumber: Q2_ACC,
                    filingDate: '2026-08-14',
                    reportDate: '2026-06-30',
                  },
                ],
              }),
            );
          }
          if (url.pathname.includes(Q2_ACC.replaceAll('-', ''))) {
            q2IndexAttempts++;
            return new Response('Service Unavailable', { status: 503 });
          }
          if (url.pathname.endsWith('/index.json')) {
            return Response.json({
              directory: { item: [{ name: 'primary_doc.xml' }, { name: 'infotable.xml' }] },
            });
          }
          if (url.pathname.endsWith('/primary_doc.xml')) {
            return new Response(xmlCover({ period: '09-30-2026' }));
          }
          if (url.pathname.endsWith('/infotable.xml')) {
            return new Response(
              xmlTable([
                { issuer: 'APPLE INC', title: 'COM', cusip: '037833100', value: 5000, shares: 50 },
              ]),
            );
          }
          throw new Error(`unrouted fetch: ${input}`);
        }),
      );

      const pending = runToolContract(getInstitutionalHoldingsTool, {
        company: '0001067983',
        quarter: '2026-Q3',
        compare_to: '2026-Q2',
      });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;

      expect(result.isError).toBeFalsy();
      // singleAttempt: true prevents 3x retry amplification on optional comparison reads.
      expect(q2IndexAttempts).toBe(1);
      const out = bag(result.structuredContent);
      expect(out.total_positions).toBe(1);
      expect(out.compared_quarter).toBeUndefined();
      expect(String(out.notice)).toContain('Could not compare against 2026-Q2');
      expect(String(out.notice)).toContain('unavailable');
    });
  });
});
