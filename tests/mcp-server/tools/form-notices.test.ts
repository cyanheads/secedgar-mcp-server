/**
 * @fileoverview What the two tools with a `forms` filter say about it (#335): every notice a call
 * can carry opens with how a respelled form was read, an empty result ends with the forms close to
 * a name neither tool knows, and a call spelled as EDGAR spells it answers as it did.
 * @module tests/mcp-server/tools/form-notices
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { companySearchTool } from '@/mcp-server/tools/definitions/company-search.tool.js';
import { searchFilingsTool } from '@/mcp-server/tools/definitions/search-filings.tool.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importActual) => ({
  ...(await importActual<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
}));

vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, bag } from '../../support/assertions.js';

const mockApi = {
  searchFilings: vi.fn(),
  resolveCik: vi.fn(),
  getSubmissions: vi.fn(),
  fetchArchivePage: vi.fn(),
  fetchFullIndexQuarter: vi.fn(),
};

const CIK = '0000320193';

/** `count` 10-K full-text hits, one per filing, out of `total`. */
function fullTextHits(count: number, total = count) {
  return {
    hits: {
      total: { value: total, relation: 'eq' },
      hits: Array.from({ length: count }, (_, i) => ({
        _id: `0000320193-24-${String(i).padStart(6, '0')}:a.htm`,
        _score: 1,
        _source: { form: '10-K', file_date: '2024-01-02', display_names: ['A'], ciks: [CIK] },
      })),
    },
    query: { from: 0, size: 100, query: '' },
  };
}

/** A submissions block of `count` 10-K filings dated in `year`. */
function filingsBlock(count: number, year: number) {
  const rows = Array.from({ length: count }, (_, i) => i);
  return {
    accessionNumber: rows.map((i) => `0000320193-${year}-${String(i).padStart(6, '0')}`),
    form: rows.map(() => '10-K'),
    filingDate: rows.map(() => `${year}-06-01`),
    reportDate: rows.map(() => ''),
    primaryDocument: rows.map(() => ''),
    primaryDocDescription: rows.map(() => ''),
  };
}

/** A filer with `count` recent 10-Ks in `year` and one archive page per listed year. */
function serveSubmissions(count: number, year: number, archiveYears: number[] = []) {
  mockApi.getSubmissions.mockResolvedValue({
    cik: CIK,
    name: 'APPLE INC',
    tickers: ['AAPL'],
    exchanges: ['Nasdaq'],
    sic: '3571',
    sicDescription: 'Electronic Computers',
    filings: {
      recent: filingsBlock(count, year),
      files: archiveYears.map((y) => ({
        name: String(y),
        filingCount: 1,
        filingFrom: `${y}-01-01`,
        filingTo: `${y}-12-31`,
      })),
    },
  });
  mockApi.fetchArchivePage.mockImplementation(async (year: string) => filingsBlock(1, +year));
}

const serveCanvas = () =>
  vi.mocked(getCanvasBridge).mockReturnValue({
    registerDataframe: vi.fn(async (_ctx: unknown, { rows }: { rows: unknown[] }) => ({
      tableName: 'df_ABCDE_FGHIJ',
      rowCount: rows.length,
      expiresAt: '2027-01-01T00:00:00.000Z',
      columnSchema: [],
    })),
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  mockApi.resolveCik.mockResolvedValue({ cik: CIK, name: 'Apple Inc.', ticker: 'AAPL' });
  mockApi.searchFilings.mockResolvedValue(fullTextHits(0));
  serveSubmissions(3, 1999);
});

type Input = Record<string, unknown>;
const call = (tool: 'search' | 'company', input: Input) =>
  tool === 'search'
    ? runToolContract(searchFilingsTool, input)
    : runToolContract(companySearchTool, input as never);

const PRE_2001 = { query: 'cik:320193', filed_before: '2000-12-31' };

/** One archive page a year, more of them than one call reads. */
const FOURTEEN_YEARS = Array.from({ length: 14 }, (_, i) => 2019 - i);

/** Each notice a call can carry, by the path that emits it, and `undefined` for a call with none. */
const NOTICES: Array<[string, 'search' | 'company', Input, () => void, RegExp | undefined]> = [
  ['a full-text search with no match', 'search', { query: 'x' }, () => {}, /^No filings matched/],
  [
    'a relevance page past the matches',
    'search',
    { query: 'x', sort: 'relevance', offset: 200 },
    () => mockApi.searchFilings.mockResolvedValue(fullTextHits(0, 150)),
    /^Offset \(200\) is past/,
  ],
  [
    'a date-sorted offset past the matches',
    'search',
    { query: 'x', offset: 50 },
    () => mockApi.searchFilings.mockResolvedValue(fullTextHits(0, 3)),
    /^Offset \(50\) is past the 3 matching documents/,
  ],
  [
    'a page with more behind it',
    'search',
    { query: 'x', limit: 2 },
    () => mockApi.searchFilings.mockResolvedValue(fullTextHits(3)),
    /^Page on with offset 2/,
  ],
  [
    'a last page beside its dataframe',
    'search',
    { query: 'x', limit: 2, offset: 2 },
    () => {
      serveCanvas();
      // EDGAR pages by document. The last hit still stages a table when its
      // other parties exceed the inline preview.
      const page = fullTextHits(1, 3);
      page.query.from = 2;
      for (const { _source } of page.hits.hits) {
        _source.ciks.push(
          '0000000001',
          '0000000002',
          '0000000003',
          '0000000004',
          '0000000005',
          '0000000006',
        );
      }
      mockApi.searchFilings.mockResolvedValue(page);
    },
    /df_ABCDE_FGHIJ/,
  ],
  [
    'a full-text page holding every match',
    'search',
    { query: 'x' },
    () => mockApi.searchFilings.mockResolvedValue(fullTextHits(3)),
    undefined,
  ],
  [
    'an archive browse with no match',
    'search',
    PRE_2001,
    () => serveSubmissions(0, 1999),
    /^No filings matched/,
  ],
  [
    'an archive offset past the matches',
    'search',
    { ...PRE_2001, offset: 50 },
    () => {},
    /^Offset \(50\) exceeds/,
  ],
  [
    'an archive page with more behind it',
    'search',
    { ...PRE_2001, limit: 2 },
    () => {},
    /Page on with offset 2/,
  ],
  [
    'a last archive page beside its dataframe',
    'search',
    { ...PRE_2001, limit: 2, offset: 2 },
    serveCanvas,
    /df_ABCDE_FGHIJ/,
  ],
  [
    'an archive browse reaching before 1993',
    'search',
    { filed_after: '1992-10-01', filed_before: '1993-01-31' },
    () =>
      mockApi.fetchFullIndexQuarter.mockResolvedValue([
        {
          accessionNumber: '0000320193-93-000001',
          form: '10-K',
          filingDate: '1993-01-05',
          companyName: 'A',
          cik: CIK,
        },
      ]),
    /^EDGAR full-index archives start/,
  ],
  ['an archive page holding every match', 'search', PRE_2001, () => {}, undefined],
  [
    'a company with no such filing',
    'company',
    { query: 'AAPL' },
    () => serveSubmissions(0, 1999),
    /^No filings matched form types/,
  ],
  [
    'a company with more filings than shown',
    'company',
    { query: 'AAPL', filing_limit: 2 },
    () => {},
    /^Showing 2 of 3 matching filings/,
  ],
  [
    'a company history past the page cap',
    'company',
    { query: 'AAPL', filing_limit: 50 },
    () => serveSubmissions(1, 2020, FOURTEEN_YEARS),
    /^The archive scan stopped after 10 pages/,
  ],
  ['a company with every filing shown', 'company', { query: 'AAPL' }, () => {}, undefined],
];

describe('how a respelled form was read', () => {
  it.each(NOTICES)('opens the notice of %s', async (_label, tool, input, serve, today) => {
    serve();
    const asEdgarSpells = await call(tool, { ...input, forms: ['10-K'] });
    const respelled = await call(tool, { ...input, forms: ['Form 10K'] });

    const { notice, ...rest } = bag(asEdgarSpells.structuredContent);
    if (today) expect(notice).toMatch(today);
    else expect(notice).toBeUndefined();

    // The same answer as the real form's, its notice opened by the reading.
    const reading = 'Read forms "Form 10K" as 10-K.';
    expect(bag(respelled.structuredContent)).toEqual({
      ...rest,
      notice: notice ? `${reading} ${notice}` : reading,
    });
    expect(allText(respelled)).toContain('Read forms "Form 10K" as 10-K.');
    expect(allText(asEdgarSpells)).not.toContain('Read forms');
  });

  it.each([['10-k'], [' 10-K '], ['10-K,10-K'], ['']])(
    'says nothing of %j, which differs only in case, spaces, or commas',
    async (typed) => {
      mockApi.searchFilings.mockResolvedValue(fullTextHits(3));
      for (const tool of ['search', 'company'] as const) {
        const result = await call(tool, { query: 'AAPL', forms: [typed] });
        expect(bag(result.structuredContent).notice).toBeUndefined();
      }
    },
  );

  it('names each respelled form once, as typed, on both surfaces', async () => {
    const result = await call('search', {
      query: 'x',
      forms: ['10-K', ' form_4 ', 'Form 4', '10K, *10–Q*,10Q', 'Form 4'],
    });

    expect(bag(result.structuredContent).notice).toMatch(
      /^Read forms "Form 4" as 4, "10K" as 10-K, "10Q" as 10-Q\. No filings matched/,
    );
    expect(allText(result)).toContain('Read forms "Form 4" as 4, "10K" as 10-K, "10Q" as 10-Q.');
  });

  it('leaves an entity lookup that reads no filings without a notice', async () => {
    const result = await call('company', {
      query: 'AAPL',
      include_filings: false,
      forms: ['Form 4'],
    });
    expect(bag(result.structuredContent).notice).toBeUndefined();
  });

  it('searches the real form on both sides of 2001', async () => {
    await call('search', {
      query: 'cik:320193',
      forms: ['Form 10K', '8K/A'],
      filed_after: '1999-01-01',
      filed_before: '2002-12-31',
    });
    expect(mockApi.searchFilings.mock.calls.map(([params]) => params.forms)).toEqual([
      ['10-K'],
      ['8-K/A'],
    ]);
  });
});

describe('forms close to an unfamiliar one', () => {
  const NEAR = 'Common forms like "13F": 13F-HR, 13F-NT; like "13D": SCHEDULE 13D, SC 13D.';

  it.each([
    ['full-text search', 'search', { query: 'x' }],
    ['the archives', 'search', PRE_2001],
    ['a company’s history', 'company', { query: 'AAPL' }],
  ] as const)('end the notice of an empty result from %s', async (_label, tool, input) => {
    const result = await call(tool, { ...input, forms: ['13F', '10-Q', 'Form 13D', 'S-1MEF'] });

    const { notice } = bag(result.structuredContent);
    expect(notice).toMatch(/^Read forms "Form 13D" as 13D\. No filings matched .+ Common forms/);
    expect(String(notice).endsWith(` ${NEAR}`)).toBe(true);
    expect(allText(result)).toContain(NEAR);
  });

  it('are not suggested when something matched', async () => {
    mockApi.searchFilings.mockResolvedValue(fullTextHits(3));
    for (const [tool, input] of [
      ['search', { query: 'x' }],
      ['search', PRE_2001],
      ['company', { query: 'AAPL' }],
    ] as const) {
      const result = await call(tool, { ...input, forms: ['10-K', '13F'] });
      expect(allText(result)).not.toContain('Common forms like');
    }
  });

  it('are not suggested for an offset past the matches', async () => {
    mockApi.searchFilings.mockResolvedValue(fullTextHits(0, 3));
    const result = await call('search', { query: 'x', forms: ['10-K', '13F'], offset: 50 });
    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ from: 50, sort: 'desc' }),
      expect.anything(),
    );
    expect(bag(result.structuredContent).notice).toBe(
      'Offset (50) is past the 3 matching documents — under filing_date_desc offset counts documents, not filings, so lower it.',
    );
    expect(allText(result)).not.toContain('Common forms like');
  });
});
