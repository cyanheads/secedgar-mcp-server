/**
 * @fileoverview Page boundaries of `secedgar_search_filings` under sort=relevance:
 *   EDGAR pages server-side by matching document, so each page lists the filings of
 *   its own `limit` documents and stepping offset by limit shows a filing again only
 *   when its matching documents straddle a page edge (#124). `next_offset` names that
 *   step until offset plus limit reaches an exact document total, or the deepest page
 *   EDGAR serves (#259).
 * @module tests/mcp-server/tools/definitions/search-filings.relevance-pages
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { searchFilingsTool } from '@/mcp-server/tools/definitions/search-filings.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importActual) => ({
  ...(await importActual<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
  initEdgarApiService: vi.fn(),
}));

vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, blockText } from '../../../support/assertions.js';

/** One matching document as an EFTS hit; `id` is `<accession>:<filename>`. */
function documentHit(id: string) {
  const [accession = ''] = id.split(':');
  return {
    _id: id,
    _source: {
      adsh: accession,
      form: '8-K',
      file_type: id.endsWith('ex99.htm') ? 'EX-99.1' : '8-K',
      file_date: '2025-04-02',
      display_names: ['Example Corp  (EXMP)  (CIK 0000000001)'],
      ciks: ['0000000001'],
    },
  };
}

/**
 * Six matching documents of three filings, in rank order: each filing's body and its
 * press-release exhibit both match.
 */
const RANKED = [
  '0000000001-25-000001:a8k.htm',
  '0000000001-25-000001:aex99.htm',
  '0000000001-25-000002:b8k.htm',
  '0000000001-25-000002:bex99.htm',
  '0000000001-25-000003:c8k.htm',
  '0000000001-25-000003:cex99.htm',
].map(documentHit);

/** EFTS ignores `size`: it answers up to 100 documents from `from`, whatever was asked. */
const searchFilings = vi.fn(async ({ from = 0 }: { from?: number }) => ({
  hits: {
    total: { value: RANKED.length, relation: 'eq' },
    hits: RANKED.slice(from, from + 100),
  },
}));

type SearchContent = ReturnType<typeof searchFilingsTool.output.parse>;

const page = async (offset: number) => {
  const result = await runToolContract(searchFilingsTool, {
    query: 'tariff',
    sort: 'relevance',
    limit: 2,
    offset,
  } as never);
  return { result, out: result.structuredContent as SearchContent };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue({ searchFilings } as never);
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
});

describe('searchFilingsTool — sort=relevance pages (#124)', () => {
  it('lists the filings of the first limit documents only', async () => {
    const { result, out } = await page(0);

    expect(searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ from: 0, size: 2 }),
      expect.any(CallScope),
    );
    expect(out.results.map((r) => r.accession_number)).toEqual(['0000000001-25-000001']);
    expect(out.results[0]?.matched_documents).toEqual([
      { name: 'a8k.htm', type: '8-K' },
      { name: 'aex99.htm', type: 'EX-99.1' },
    ]);
    // The window held every match, so total still counts all three filings.
    expect(out.total).toBe(3);
    expect(out.total_is_exact).toBe(true);
    const text = blockText(result.content);
    expect(text).toContain('[0000000001-25-000001]');
    expect(text).not.toContain('[0000000001-25-000002]');
  });

  it('shows each filing once when stepping offset by limit and no filing straddles an edge', async () => {
    const seen: string[] = [];
    for (const offset of [0, 2, 4]) {
      const { out } = await page(offset);
      seen.push(...out.results.map((r) => r.accession_number));
    }

    expect(seen).toEqual(['0000000001-25-000001', '0000000001-25-000002', '0000000001-25-000003']);
  });

  it('shows a filing on both pages when its matching documents straddle the edge', async () => {
    const pages: string[][] = [];
    for (const offset of [1, 3]) {
      const { out } = await page(offset);
      pages.push(out.results.map((r) => r.accession_number));
    }

    // Documents 1–2 hold filings 1 and 2; documents 3–4 hold filings 2 and 3.
    expect(pages).toEqual([
      ['0000000001-25-000001', '0000000001-25-000002'],
      ['0000000001-25-000002', '0000000001-25-000003'],
    ]);
  });
});

/** The `i`th ranked document of a match set whose filings each match `perFiling` documents. */
const nthDocument = (i: number, perFiling = 1) =>
  documentHit(`0000000001-26-${String(Math.floor(i / perFiling) + 1).padStart(6, '0')}:d${i}.htm`);

/**
 * EDGAR over `count` ranked documents, reporting `total` with `relation`: it answers up
 * to 100 documents from `from`, whatever `size` asks.
 */
const serving = (count: number, total = count, relation: 'eq' | 'gte' = 'eq', perFiling = 1) =>
  vi.fn(async ({ from = 0 }: { from?: number }) => ({
    hits: {
      total: { value: total, relation },
      hits: Array.from({ length: Math.max(0, Math.min(100, count - from)) }, (_, k) =>
        nthDocument(from + k, perFiling),
      ),
    },
  }));

/** A contract result's structuredContent: the domain output plus the enrichment fields. */
type PageContent = SearchContent & { truncated?: boolean; notice?: string };

/** One relevance page through the contract, against `edgar`. */
const relevancePage = async (edgar: unknown, offset: number, limit: number) => {
  vi.mocked(getEdgarApiService).mockReturnValue({ searchFilings: edgar } as never);
  const result = await runToolContract(searchFilingsTool, {
    query: '"going concern"',
    sort: 'relevance',
    offset,
    limit,
  } as never);
  // Every text block: the format() block and the enrichment trailer carrying the notice.
  return { out: result.structuredContent as PageContent, text: allText(result) };
};

/** Every page from `offset`, following next_offset until a page omits it. */
const walk = async (edgar: unknown, offset: number, limit: number) => {
  const pages: PageContent[] = [];
  let next: number | undefined = offset;
  while (next !== undefined && pages.length < 20) {
    const { out } = await relevancePage(edgar, next, limit);
    pages.push(out);
    next = out.next_offset;
  }
  return pages;
};

const accessions = (page: PageContent) => page.results.map((r) => r.accession_number);

describe('searchFilingsTool — the last relevance page and next_offset (#259)', () => {
  it('ends where offset plus limit reaches an exact document total, short of what EDGAR fetched', async () => {
    // 181 matching documents; the page at 150 holds the last 31.
    const { out, text } = await relevancePage(serving(181), 150, 50);

    expect(out.results).toHaveLength(31);
    expect(out.total_is_exact).toBe(false);
    expect(out.next_offset).toBeUndefined();
    expect(out.truncated).toBeUndefined();
    expect(out.notice).toBeUndefined();
    expect(text).not.toContain('Next offset');
    expect(text).not.toContain('page on');
  });

  it('names offset plus limit as next_offset, never offset plus the documents fetched', async () => {
    // EDGAR answers 81 documents from offset 100 whatever the 50 asked.
    const { out, text } = await relevancePage(serving(181), 100, 50);

    expect(out.results).toHaveLength(50);
    expect(out.next_offset).toBe(150);
    expect(out.truncated).toBe(true);
    expect(out.notice).toBe(
      'total counts the filings among the 81 documents fetched from offset 100 of 181 matching documents — page on with offset 150, which counts documents under sort=relevance, so a filing can recur on the next page.',
    );
    expect(text).toContain('Next offset: 150 — pass as offset to read the next page.');
    expect(text).toContain(String(out.notice));
  });

  it('walks every filing by next_offset and stops on the last page', async () => {
    // Three documents per filing, so the edges at 50 and 100 each split a filing.
    const edgar = serving(181, 181, 'eq', 3);
    const pages = await walk(edgar, 0, 50);

    expect(edgar.mock.calls.map(([params]) => params.from)).toEqual([0, 50, 100, 150]);
    expect(pages.map((p) => p.next_offset)).toEqual([50, 100, 150, undefined]);
    expect(pages.map((p) => p.truncated)).toEqual([true, true, true, undefined]);
    // 181 documents of 61 filings, every one listed, the two split ones twice.
    const listed = pages.flatMap(accessions);
    expect(new Set(listed).size).toBe(61);
    expect(listed).toHaveLength(63);
    expect(pages.map((p) => accessions(p)[0])).toEqual([
      '0000000001-26-000001',
      '0000000001-26-000017',
      '0000000001-26-000034',
      '0000000001-26-000051',
    ]);
  });

  it('lists a filing whose documents straddle offset plus limit on both pages, skipping no document', async () => {
    const pages = await walk(searchFilings, 1, 2);

    expect(searchFilings.mock.calls.map(([params]) => params.from)).toEqual([1, 3, 5]);
    expect(pages.map((p) => p.next_offset)).toEqual([3, 5, undefined]);
    expect(pages.map(accessions)).toEqual([
      ['0000000001-25-000001', '0000000001-25-000002'],
      ['0000000001-25-000002', '0000000001-25-000003'],
      ['0000000001-25-000003'],
    ]);
  });

  it('steps next_offset past a page holding no new filing', async () => {
    // One filing matches five documents, then two filings one each.
    const ranked = [
      ...Array.from({ length: 5 }, (_, i) => documentHit(`0000000001-26-000001:a${i}.htm`)),
      documentHit('0000000001-26-000002:b.htm'),
      documentHit('0000000001-26-000003:c.htm'),
    ];
    const edgar = vi.fn(async ({ from = 0 }: { from?: number }) => ({
      hits: {
        total: { value: ranked.length, relation: 'eq' },
        hits: ranked.slice(from, from + 100),
      },
    }));

    const pages = await walk(edgar, 0, 2);

    expect(pages.map((p) => p.next_offset)).toEqual([2, 4, 6, undefined]);
    expect(pages.map(accessions)).toEqual([
      ['0000000001-26-000001'],
      ['0000000001-26-000001'],
      ['0000000001-26-000001', '0000000001-26-000002'],
      ['0000000001-26-000003'],
    ]);
  });

  it('counts next_offset from the request, not the hits, when EDGAR serves one page twice', async () => {
    // EDGAR answering every offset with the first documents.
    const edgar = vi.fn(async (_params: { from?: number }) => ({
      hits: { total: { value: RANKED.length, relation: 'eq' }, hits: RANKED.slice(0, 100) },
    }));

    const pages = await walk(edgar, 0, 2);

    expect(edgar.mock.calls.map(([params]) => params.from)).toEqual([0, 2, 4]);
    expect(pages.map((p) => p.next_offset)).toEqual([2, 4, undefined]);
    expect(pages.map(accessions)).toEqual([
      ['0000000001-25-000001'],
      ['0000000001-25-000001'],
      ['0000000001-25-000001'],
    ]);
  });

  it('names 9900, the deepest page EDGAR serves, as next_offset on a gte total', async () => {
    const { out, text } = await relevancePage(serving(10_000, 10_000, 'gte'), 9850, 50);

    expect(out.next_offset).toBe(9900);
    expect(out.truncated).toBe(true);
    expect(out.notice).toBe(
      'total counts the filings among the 100 documents fetched from offset 9850 of 10000+ matching documents — page on with offset 9900, which counts documents under sort=relevance, so a filing can recur on the next page.',
    );
    expect(text).toContain('Next offset: 9900 — pass as offset to read the next page.');
  });

  it.each([
    ['a gte total at 9900', 10_000, 'gte' as const, 9900, 50, 100, '10000+'],
    ['an exact total past the next page at 9890', 9960, 'eq' as const, 9890, 20, 70, '9960'],
  ])(
    'keeps truncated and says to narrow, naming no next_offset, on %s',
    async (_label, total, relation, offset, limit, fetched, count) => {
      const { out, text } = await relevancePage(serving(total, total, relation), offset, limit);

      expect(out.next_offset).toBeUndefined();
      expect(out.truncated).toBe(true);
      expect(out.notice).toBe(
        `total counts the filings among the ${fetched} documents fetched from offset ${offset} of ${count} matching documents — EDGAR serves no sort=relevance page past offset 9900, so narrow the search with a shorter filed_after/filed_before window, a forms filter, or more specific terms to reach the rest.`,
      );
      expect(text).not.toContain('Next offset');
      expect(text).toContain(String(out.notice));
    },
  );

  it('names no next_offset on a page past the last match', async () => {
    const { out } = await relevancePage(serving(181), 200, 50);

    expect(out.results).toEqual([]);
    expect(out.next_offset).toBeUndefined();
    expect(out.truncated).toBeUndefined();
  });

  it('pages a window that held every match from offset 0, naming the step alone', async () => {
    const { out } = await relevancePage(searchFilings, 0, 2);

    expect(out.total_is_exact).toBe(true);
    expect(out.next_offset).toBe(2);
    expect(out.notice).toBe(
      'Page on with offset 2, which counts documents under sort=relevance, so a filing can recur on the next page.',
    );
  });
});
