/**
 * @fileoverview How `secedgar_search_filings` reads boolean syntax on both sides of 2001-01-01
 * (#333): the pre-2001 local scan evaluates the query, the 2001-onward search is sent text EDGAR
 * full-text search reads the same way, and a range neither can answer fails before any request.
 * The grammar itself is tabled in `tests/mcp-server/tools/filing-query.test.ts`.
 * @module tests/mcp-server/tools/definitions/search-filings.query-syntax
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { searchFilingsTool } from '@/mcp-server/tools/definitions/search-filings.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importActual) => ({
  ...(await importActual<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
}));

vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, bag, records, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

const APPLE = { cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' };

const mockApi = {
  searchFilings: vi.fn(),
  resolveCik: vi.fn(),
  getSubmissions: vi.fn(),
  fetchArchivePage: vi.fn(),
  fetchFullIndexQuarter: vi.fn(),
  tryGetFilingDocument: vi.fn(),
};

/** Six annual reports holding every term but `zebrafish` and `unicorn`, and a seventh holding only the plan. */
const REPORT =
  'Macintosh and PowerBook unit sales did not fall. Net sales grew. Management’s Discussion follows. The 401(k) plan.';
const ACCESSIONS = Array.from({ length: 7 }, (_, i) => `0000320193-9${i + 3}-000001`);

function serveArchive() {
  mockApi.getSubmissions.mockResolvedValue({
    cik: APPLE.cik,
    name: 'APPLE COMPUTER INC',
    filings: {
      recent: {
        accessionNumber: ACCESSIONS,
        form: ACCESSIONS.map(() => '10-K'),
        filingDate: ACCESSIONS.map((_, i) => `199${i + 3}-12-01`),
        reportDate: ACCESSIONS.map(() => ''),
        primaryDocument: ACCESSIONS.map(() => ''),
        primaryDocDescription: ACCESSIONS.map(() => ''),
      },
      files: [],
    },
  });
  mockApi.tryGetFilingDocument.mockImplementation(
    async (_cik: string, accession: string) =>
      `<html><body>${accession === ACCESSIONS[6] ? 'The 401(k) plan alone.' : REPORT}</body></html>`,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  mockApi.resolveCik.mockResolvedValue(APPLE);
  mockApi.searchFilings.mockResolvedValue({
    hits: { total: { value: 0, relation: 'eq' }, hits: [] },
    query: { from: 0, size: 100, query: '' },
  });
  serveArchive();
});

const PRE_2001 = { filed_before: '2000-12-31' };
const FROM_2001 = { filed_after: '2001-01-01', filed_before: '2026-12-21' };
const STRADDLING = { filed_after: '1995-01-01', filed_before: '2005-12-31' };

const run = (input: Record<string, unknown>) => runToolContract(searchFilingsTool, input);
const sentQueries = () => mockApi.searchFilings.mock.calls.map(([params]) => params.query);
const noRequestSent = () => {
  for (const request of Object.values(mockApi)) expect(request).not.toHaveBeenCalled();
};

describe('searchFilingsTool — boolean syntax before 2001 (#333)', () => {
  it.each([
    // The issue's table.
    ['Macintosh', 6],
    ['Macintosh -PowerBook', 0],
    ['Macintosh NOT PowerBook', 0],
    ['Macintosh NOT zebrafish', 6],
    ['(Macintosh OR PowerBook)', 6],
    ['("net sales" OR zebrafish)', 6],
    ['+Macintosh', 6],
    ['"net sales"', 6],
    ['“net sales”', 6],
    // Both operands of an apostrophe fold, whichever style the filer used.
    ['"Management\'s Discussion"', 6],
    ['"Management’s Discussion"', 6],
    // What only a range before 2001 can evaluate.
    ['Macintosh OR (zebrafish unicorn)', 6],
    ['(zebrafish OR Macintosh) (unicorn OR PowerBook)', 6],
    ['(zebrafish OR Macintosh) (unicorn OR narwhal)', 0],
    ['Macintosh NOT (PowerBook zebrafish)', 6],
    ['Macintosh NOT (PowerBook "net sales")', 0],
    ['Macintosh OR -PowerBook', 7],
    ['Macin* OR zebrafish', 6],
    ['Macintosh -Power*', 0],
    ['"net sa*"', 6],
    ['"n* sales"', 6],
    // OR binds tighter than AND.
    ['Macintosh OR zebrafish unicorn', 0],
    ['zebrafish OR Macintosh PowerBook', 6],
    // Search text, not syntax.
    ['401(k)', 7],
    ['(401(k) OR zebrafish)', 7],
    ['macintosh not powerbook', 6],
    ['Macintosh AND PowerBook', 6],
    ['-zebrafish', 7],
    ['"net sales" -zebrafish', 6],
    ['Macintosh NOT (PowerBook OR zebrafish)', 0],
  ])('matches %s in %i of 7 filings', async (terms, matching) => {
    const result = await run({ query: `cik:320193 ${terms}`, forms: ['10-K'], ...PRE_2001 });

    const structured = bag(result.structuredContent);
    expect(structured).toMatchObject({ total: matching, total_is_exact: true });
    expect(records(structured.results)).toHaveLength(matching);
    expect(allText(result)).toContain(`Found ${matching} filings (exact)`);
    expect(mockApi.searchFilings).not.toHaveBeenCalled();
  });

  it('names the query as read in effectiveQuery, keeping a typed one without this syntax', async () => {
    const effective = async (terms: string) =>
      bag((await run({ query: `cik:320193 ${terms}`, ...PRE_2001 })).structuredContent)
        .effectiveQuery;
    const route = '(pre-2001 archive: CIK 0000320193, 1993-01-01 to 2000-12-31)';

    expect(await effective('( Macintosh OR zebrafish ) +PowerBook')).toBe(
      `Macintosh OR zebrafish PowerBook ${route}`,
    );
    expect(await effective('Macintosh  -zebrafish')).toBe(`Macintosh -zebrafish ${route}`);
    expect(await effective('Macintosh AND (zebrafish OR (PowerBook unicorn))')).toBe(
      `Macintosh (zebrafish OR (PowerBook unicorn)) ${route}`,
    );
  });

  it.each([
    ['a range before 2001', PRE_2001, 'cik:320193 Macintosh computers'],
    ['a range crossing 2001', STRADDLING, 'cik:320193 Macintosh computers'],
  ])('fails NEAR() on %s, sending nothing', async (_label, window, search) => {
    const result = await run({ query: 'cik:320193 Macintosh NEAR(5) computers', ...window });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ reason: 'unsupported_query_syntax', searches: [search] });
    expect(error.message).toContain('Macintosh NEAR(5) computers');
    expect(error.message.includes('Start the range at 2001-01-01')).toBe(window === STRADDLING);
    noRequestSent();
  });
});

describe('searchFilingsTool — boolean syntax from 2001 on (#333)', () => {
  it.each([
    ['“nano iPod”', '"nano iPod"'],
    ['( Newton OR iPod ) shuffle', 'Newton OR iPod shuffle'],
    ['("nano iPod" OR Newton) shuffle', '"nano iPod" OR Newton shuffle'],
    ['iPod NOT (nano OR shuffle)', 'iPod NOT nano NOT shuffle'],
    ['iPod -("nano shuffle")', 'iPod NOT "nano shuffle"'],
    ['Newton AND (nano OR shuffle)', 'Newton nano OR shuffle'],
    ['+iPod', 'iPod'],
    // EDGAR reads an uppercase NOT, or a leading -, inside a phrase as an exclusion.
    ['"NOT applicable"', '"not applicable"'],
    ['"does NOT apply"', '"does not apply"'],
    ['"-nano" iPod', '"nano" iPod'],
    ['((a)(1)) iPod', '(a)(1) iPod'],
    ['(nano)(iPod OR shuffle)', 'nano iPod OR shuffle'],
    ['((a)(1))(iPod OR shuffle)', '(a)(1) iPod OR shuffle'],
  ])('sends %s as %s, and says so in effectiveQuery', async (query, sent) => {
    const result = await run({ query, forms: ['10-K'] });

    expect(result.isError).toBeFalsy();
    expect(sentQueries()).toEqual([sent]);
    expect(bag(result.structuredContent).effectiveQuery).toBe(sent);
    // The trailer renders the query as code, so content[] reads back the same string.
    expect(allText(result)).toContain(sent);
  });

  it.each([
    ['revenue'],
    ['Newton OR iPod shuffle'],
    ['Newton OR iPod NOT nano'],
    ['Newton OR iPod -nano'],
    ['iPod  -nano   NOT "iPod shuffle"'],
    ['iPod NEAR(5) nano'],
    ['shuff* Newton OR nano'],
    ['shuff* NOT Newton'],
    ['401(k) not or and'],
    ['"nano OR iPod (gross)" 13(d)'],
    ["Management’s 'discussion' ‘analysis’"],
    ['iPod "nano shuffle'],
    ['iPod - nano'],
    ['net sales (re)insurance, C++ AT&T 10-K405'],
    ['CANNOT FOR near'],
    // Section references: EDGAR reads touching pairs as one term, matched as adjacent words.
    ['Exhibit (a)(1)(A)'],
    ['Section 4 (a)(2) OR 4(a)(6) exempt'],
    // EDGAR pairs a quoted single word as it pairs a bare one.
    ['"iPod" NEAR(50) "nano"'],
  ])('sends %s byte for byte as typed', async (query) => {
    const result = await run({ query, forms: ['10-K'] });

    expect(result.isError).toBeFalsy();
    expect(sentQueries()).toEqual([query]);
    expect(bag(result.structuredContent).effectiveQuery).toBe(query);
  });

  const NOTHING_TO_SEND: string[] = [];
  it.each([
    // The issue's list.
    ['Newton OR (iPod nano)', ['Newton', 'iPod nano']],
    ['iPod NOT (nano shuffle)', ['iPod NOT nano', 'iPod NOT shuffle']],
    ['(a1 OR b1) (c1 OR d1)', ['a1 OR b1 c1', 'a1 OR b1 d1']],
    ['a1 OR b1 c1 OR d1', ['a1 OR b1 c1', 'a1 OR b1 d1']],
    ['a1 OR NOT b1', ['a1', 'NOT b1']],
    ['shuff* OR nan*', ['shuff*', 'nan*']],
    // The other places EDGAR reads * as text.
    ['iPod -nan*', ['iPod']],
    ['"nano iP*"', ['nano iP*']],
    // NEAR() where EDGAR compiles something other than what was typed.
    ['iPod NEAR(5) nano OR Newton', ['iPod NEAR(5) nano', 'Newton']],
    ['Newton NOT (iPod NEAR(5) nano)', ['Newton']],
    ['"nano iPod" NEAR(5) shuffle', ['"nano iPod" shuffle']],
    ['iPod NEAR(5) nan*', ['iPod nan*']],
    ['well-known NEAR(5) seasoned', ['well-known seasoned']],
    ['-nan*', NOTHING_TO_SEND],
  ])('fails %s, sending nothing and naming %j', async (query, searches) => {
    const result = await run({ query, forms: ['10-K'], ...FROM_2001 });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ reason: 'unsupported_query_syntax', searches });
    // Both surfaces carry each search as a string the caller can send back.
    const read = readCommonMark(allText(result)).replace(/⟨code_inline:(.*?)⟩/g, '$1');
    for (const search of searches) {
      expect(error.message).toContain(search);
      expect(allText(result)).toContain(`\`${search}\``);
    }
    expect(read).toContain(error.message);
    noRequestSent();
  });

  it('accepts every search a refusal hands back, sent as printed', async () => {
    const refused = [
      'cik:320193 Newton OR (iPod nano)',
      'cik:320193 iPod NOT (nano shuffle)',
      'cik:320193 (Newton OR iPod) (shuffle OR nano)',
      'ticker:AAPL "nano iP*" -shuff*',
      '(cik:320193) iPod NEAR(5) "nano shuffle" OR Newton',
    ];
    for (const query of refused) {
      const { searches } = wireError(await run({ query, ...STRADDLING })).data as {
        searches: string[];
      };
      expect(searches.length, query).toBeGreaterThan(0);
      for (const search of searches) {
        vi.clearAllMocks();
        serveArchive();
        const retried = await run({ query: search, ...STRADDLING });
        expect(retried.isError, search).toBeFalsy();
        expect(mockApi.searchFilings).toHaveBeenCalledWith(
          expect.objectContaining({
            query: search.replace(/^(?:cik:320193|ticker:AAPL) /, ''),
            ciks: [APPLE.cik],
          }),
          expect.any(CallScope),
        );
      }
    }
  });

  it('declares unsupported_query_syntax', () => {
    expect(searchFilingsTool.errors?.find((e) => e.reason === 'unsupported_query_syntax')).toEqual(
      expect.objectContaining({ code: JsonRpcErrorCode.ValidationError }),
    );
  });
});

describe('searchFilingsTool — one reading across a range spanning 2001-01-01 (#333)', () => {
  it('reads NOT the same way on both halves', async () => {
    const result = await run({ query: 'cik:320193 Macintosh NOT PowerBook', ...STRADDLING });

    expect(bag(result.structuredContent).scan).toMatchObject({ matched: 0 });
    expect(sentQueries()).toEqual(['Macintosh NOT PowerBook']);
  });

  it('evaluates and sends one rewritten query', async () => {
    const result = await run({
      query: 'cik:320193 ( Macintosh OR zebrafish ) NOT (unicorn OR narwhal)',
      ...STRADDLING,
    });

    const sent = 'Macintosh OR zebrafish NOT unicorn NOT narwhal';
    expect(bag(result.structuredContent)).toMatchObject({
      scan: { matched: 4 },
      effectiveQuery: `${sent} (split at 2001-01-01: CIK 0000320193, 1995-01-01 to 2005-12-31)`,
    });
    expect(sentQueries()).toEqual([sent]);
  });

  it('fails what the full-text half cannot evaluate, though the archive half could', async () => {
    const error = wireError(
      await run({ query: 'cik:320193 Macintosh OR (zebrafish unicorn)', ...STRADDLING }),
    );

    expect(error.data).toMatchObject({
      reason: 'unsupported_query_syntax',
      searches: ['cik:320193 Macintosh', 'cik:320193 zebrafish unicorn'],
    });
    noRequestSent();
  });
});

describe('searchFilingsTool — entity tokens beside boolean syntax (#333)', () => {
  it.each([
    ['(cik:320193 revenue)', 'revenue'],
    ['“cik:320193” revenue', 'revenue'],
    ['(cik:320193 OR revenue)', 'revenue'],
    ['revenue AND cik:320193', 'revenue'],
    ['cik:320193 OR revenue', 'revenue'],
    ['(revenue OR "net sales") cik:320193', 'revenue OR "net sales"'],
    ['cik:320193 ()', ''],
  ])('scopes %s and sends %j', async (query, sent) => {
    await run({ query });

    expect(mockApi.searchFilings).toHaveBeenCalledWith(
      expect.objectContaining({ query: sent, ciks: [APPLE.cik] }),
      expect.any(CallScope),
    );
  });

  it.each([
    ['revenue (NOT ticker:AAPL) OR (a1 b1)', 'unsupported_entity_scope'],
    ['cik:320193 cik:789019 a1 OR (b1 c1)', 'unsupported_entity_scope'],
    ['cik:ABC a1 OR (b1 c1)', 'invalid_cik'],
  ])('fails %s on its token first', async (query, reason) => {
    expect(wireError(await run({ query })).data.reason).toBe(reason);
    noRequestSent();
  });

  it('checks the syntax before resolving a ticker', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const error = wireError(await run({ query: 'ticker:ZZZZ a1 OR (b1 c1)' }));

    expect(error.data).toMatchObject({
      reason: 'unsupported_query_syntax',
      searches: ['ticker:ZZZZ a1', 'ticker:ZZZZ b1 c1'],
    });
    noRequestSent();
  });

  it.each([['()'], ['""'], ['“ ”'], ['AND'], ['( OR )'], ['-'], ['NOT ()'], ['&']])(
    'fails %s with no forms as missing_criteria, and browses with them',
    async (query) => {
      expect(wireError(await run({ query })).data.reason).toBe('missing_criteria');
      noRequestSent();

      const browse = await run({ query, forms: ['10-K'] });
      expect(sentQueries()).toEqual(['']);
      expect(bag(browse.structuredContent).effectiveQuery).toBe('(browse: forms 10-K)');
    },
  );
});
