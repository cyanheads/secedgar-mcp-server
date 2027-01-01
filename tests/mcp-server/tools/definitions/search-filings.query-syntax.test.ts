/**
 * @fileoverview How `secedgar_search_filings` reads boolean syntax on both sides of 2001-01-01
 * (#333): the pre-2001 local scan evaluates the query, the 2001-onward search is sent text EDGAR
 * full-text search reads the same way, and a range neither can answer fails before any request.
 * An OR between words that may be phrases left unquoted is answered as typed, and says so (#376).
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

import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, bag, records, wireError } from '../../../support/assertions.js';
import { codeSpansIn, readCommonMark } from '../../../support/commonmark.js';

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

describe('searchFilingsTool — phrases typed without quotation marks beside an OR (#376)', () => {
  /** `count` 10-K full-text hits filed from 2003 on, one per filing. */
  const serveFullText = (count: number) =>
    mockApi.searchFilings.mockImplementation(async ({ from }: { from: number }) => ({
      hits: {
        total: { value: count, relation: 'eq' },
        hits: Array.from({ length: count }, (_, i) => ({
          _id: `0000320193-03-${String(i).padStart(6, '0')}:a.htm`,
          _score: 1,
          _source: {
            form: '10-K',
            file_date: `2003-01-0${i + 1}`,
            display_names: ['APPLE COMPUTER INC'],
            ciks: [APPLE.cik],
          },
        })).slice(from),
      },
      query: { from: 0, size: 100, query: '' },
    }));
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
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  });

  it('answers a query it can run as typed, and says how OR read it', async () => {
    serveFullText(3);
    const result = await run({ query: 'ticker:WFC data breach OR ransomware attack' });

    const search = 'ticker:WFC "data breach" OR "ransomware attack"';
    expect(bag(result.structuredContent)).toMatchObject({
      total: 3,
      effectiveQuery: 'data breach OR ransomware attack (entity scope: CIK 0000320193, Apple Inc.)',
      notice: `OR joins only the word or quoted phrase on each side: this search matched breach or ransomware, and required data and attack. If you meant phrases, search \`${search}\`.`,
    });
    expect(sentQueries()).toEqual(['data breach OR ransomware attack']);
    expect(codeSpansIn(allText(result))).toContain(search);
  });

  it('opens the hint of a query it refuses with the phrases, before the split searches', async () => {
    const result = await run({
      query: 'ticker:WFC asset cap OR consent order OR enforcement action',
    });

    const search = 'ticker:WFC "asset cap" OR "consent order" OR "enforcement action"';
    const searches = [
      'ticker:WFC asset cap OR consent order action',
      'ticker:WFC asset cap OR consent enforcement action',
    ];
    const hint = `OR joins only the word or quoted phrase on each side. If you meant phrases, search ${search}. Otherwise, run these searches and combine their rows: ${searches.join(' ; ')}`;
    const error = wireError(result);
    expect(error.data).toMatchObject({
      reason: 'unsupported_query_syntax',
      recovery: { hint },
      searches,
    });
    expect(error.message).toBe(
      `EDGAR full-text search (2001 onward) takes one OR group per search, not 2: cap OR consent and order OR enforcement. ${hint}`,
    );
    expect(codeSpansIn(allText(result))).toEqual(expect.arrayContaining([search, ...searches]));
    noRequestSent();
  });

  it.each([
    ['lawsuit OR class action', 'lawsuit OR "class action"'],
    ['Johnson & Johnson OR Procter & Gamble', '"Johnson & Johnson" OR "Procter & Gamble"'],
    [
      '(poison pill OR shareholder rights plan) -redeemed',
      '"poison pill" OR "shareholder rights plan" NOT redeemed',
    ],
    [
      'sales practices OR fake accounts cik:72971',
      'cik:72971 "sales practices" OR "fake accounts"',
    ],
    ["'asset cap' OR 'consent order'", '"asset cap" OR "consent order"'],
    ['asset AND cap OR consent order', 'asset AND cap OR "consent order"'],
    ['risks & <i>gains</i> OR `net` loss', '"risks & <i>gains</i>" OR "`net` loss"'],
  ])('prints the phrases of %j so they can be sent back', async (query, expected) => {
    const first = await run({ query, ...FROM_2001 });
    expect(first.isError).toBeFalsy();
    // The notice and content[] both hold it as code.
    expect(codeSpansIn(String(bag(first.structuredContent).notice))).toEqual([expected]);
    expect(codeSpansIn(allText(first))).toContain(expected);

    const again = await run({ query: expected, ...FROM_2001 });
    expect(again.isError).toBeFalsy();
    expect(allText(again)).not.toContain('OR joins only');
  });

  it.each([
    ['before 2001', PRE_2001, '"ransom* attack" OR "data breach"'],
    ['from 2001 on', FROM_2001, undefined],
    ['across 2001', STRADDLING, undefined],
  ])('offers a phrase holding * on a range %s only if it can run', async (_l, window, search) => {
    const result = await run({ query: 'cik:320193 ransom* attack OR data breach', ...window });

    expect(result.isError).toBeFalsy();
    const spans = codeSpansIn(allText(result));
    if (search) expect(spans).toContain(`cik:320193 ${search}`);
    else expect(allText(result)).not.toContain('OR joins only');
  });

  /**
   * The same query twice: AND parts the words, so the second reads as the first does and holds no
   * phrase. What the two answers differ by is the notice alone.
   */
  const LOOSE = 'cik:320193 net sales OR Macintosh unit';
  const PARTED = 'cik:320193 net AND sales OR Macintosh AND unit';
  const READING =
    'OR joins only the word or quoted phrase on each side: this search matched sales or Macintosh, and required net and unit. If you meant phrases, search `cik:320193 "net sales" OR "Macintosh unit"`.';
  const RESPELLED = 'Read forms "10K" as 10-K.';

  describe.each([
    ['before 2001', PRE_2001],
    ['from 2001 on', FROM_2001],
    ['across 2001', STRADDLING],
  ])('on a range %s', (_range, window) => {
    it.each([
      ['a page holding every match', {}, () => serveFullText(5), undefined],
      [
        'a second page',
        { limit: 2, offset: 2 },
        () => serveFullText(5),
        window === FROM_2001
          ? /page on with offset 4, which counts documents under filing_date_desc/
          : /Page on with offset 4\./,
      ],
      ['an offset past the matches', { offset: 90 }, () => serveFullText(5), /^Offset \(90\)/],
      [
        'a staged dataframe',
        { limit: 2 },
        () => {
          serveFullText(5);
          serveCanvas();
        },
        /df_ABCDE_FGHIJ/,
      ],
      [
        'a search with no match',
        {},
        () => mockApi.tryGetFilingDocument.mockResolvedValue('<html><body>Net.</body></html>'),
        /^No filings matched/,
      ],
    ] as const)('opens the notice of %s', async (_label, page, serve, today) => {
      serve();
      for (const [forms, respelled] of [
        [['10-K'], []],
        [['10K'], [RESPELLED]],
      ] as const) {
        const call = async (query: string) =>
          bag((await run({ query, forms, ...window, ...page })).structuredContent);
        const { notice: plain, ...rest } = await call(PARTED);
        const { notice, ...answer } = await call(LOOSE);

        const said = respelled.length > 0 ? String(plain).slice(RESPELLED.length + 1) : plain;
        if (today) expect(said).toMatch(today);
        else expect(said || undefined).toBeUndefined();
        expect(notice).toBe([...respelled, READING, ...(said ? [said] : [])].join(' '));
        expect(answer).toEqual(rest);
      }
    });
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

describe('searchFilingsTool — spaced NEAR (n) normalization (#347)', () => {
  /**
   * Real Apple 10-K / 10-K/A EFTS hits captured live for `iPod NEAR(5) nano`
   * (CIK 0000320193, 2001-01-01 onward): 13 matching filings (12 10-K, 1 10-K/A).
   */
  const CAPTURED_APPLE_NEAR_HITS = [
    [
      '0001628280-16-020309',
      'a201610-k9242016.htm',
      '10-K',
      '2016-10-26',
      '2016-09-24',
      'APPLE INC (AAPL) (CIK 0000320193)',
      '10-K',
    ],
    [
      '0001193125-15-356351',
      'd17062d10k.htm',
      '10-K',
      '2015-10-28',
      '2015-09-26',
      'APPLE INC (AAPL) (CIK 0000320193)',
      'FORM 10-K',
    ],
    [
      '0001193125-14-383437',
      'd783162d10k.htm',
      '10-K',
      '2014-10-27',
      '2014-09-27',
      'APPLE INC (AAPL) (CIK 0000320193)',
      '10-K',
    ],
    [
      '0001193125-13-416534',
      'd590790d10k.htm',
      '10-K',
      '2013-10-30',
      '2013-09-28',
      'APPLE INC (AAPL) (CIK 0000320193)',
      'FORM 10-K',
    ],
    [
      '0001193125-12-444068',
      'd411355d10k.htm',
      '10-K',
      '2012-10-31',
      '2012-09-29',
      'APPLE INC (AAPL) (CIK 0000320193)',
      'FORM 10-K',
    ],
    [
      '0001193125-11-282113',
      'd220209d10k.htm',
      '10-K',
      '2011-10-26',
      '2011-09-24',
      'APPLE INC (AAPL) (CIK 0000320193)',
      'FORM 10-K',
    ],
    [
      '0001193125-10-238044',
      'd10k.htm',
      '10-K',
      '2010-10-27',
      '2010-09-25',
      'APPLE INC (AAPL) (CIK 0000320193)',
      'FOR THE FISCAL YEAR ENDED SEPTEMBER 25, 2010',
    ],
    [
      '0001193125-10-012091',
      'd10ka.htm',
      '10-K/A',
      '2010-01-25',
      '2009-09-26',
      'APPLE INC (AAPL) (CIK 0000320193)',
      'AMENDMENT NO. 1 TO FORM 10-K',
    ],
    [
      '0001193125-09-214859',
      'd10k.htm',
      '10-K',
      '2009-10-27',
      '2009-09-26',
      'APPLE INC (AAPL) (CIK 0000320193)',
      'FOR THE FISCAL YEAR ENDED SEPTEMBER 26, 2009',
    ],
    [
      '0001193125-08-224958',
      'd10k.htm',
      '10-K',
      '2008-11-05',
      '2008-09-27',
      'APPLE INC (AAPL) (CIK 0000320193)',
      'FORM 10-K',
    ],
    [
      '0001047469-07-009340',
      'a2181030z10-k.htm',
      '10-K',
      '2007-11-15',
      '2007-09-29',
      'APPLE INC (AAPL) (CIK 0000320193)',
      '10-K',
    ],
    [
      '0001104659-06-084288',
      'a06-25759_210k.htm',
      '10-K',
      '2006-12-29',
      '2006-09-30',
      'APPLE COMPUTER INC (AAPL) (CIK 0000320193)',
      'ANNUAL REPORT PURSUANT TO SECTION 13 AND 15(D)',
    ],
    [
      '0001104659-05-058421',
      'a05-20674_110k.htm',
      '10-K',
      '2005-12-01',
      '2005-09-24',
      'APPLE COMPUTER INC (AAPL) (CIK 0000320193)',
      'ANNUAL REPORT PURSUANT TO SECTION 13 AND 15(D)',
    ],
  ] as const;

  const capturedEftsResponse = {
    hits: {
      total: { value: CAPTURED_APPLE_NEAR_HITS.length, relation: 'eq' as const },
      hits: CAPTURED_APPLE_NEAR_HITS.map(
        ([adsh, file, form, fileDate, periodEnding, displayName, fileDescription]) => ({
          _id: `${adsh}:${file}`,
          _score: 1,
          _source: {
            adsh,
            form,
            file_type: form,
            file_date: fileDate,
            period_ending: periodEnding,
            display_names: [displayName],
            ciks: [APPLE.cik],
            file_description: fileDescription,
            sics: ['3571'],
            biz_locations: ['Cupertino, CA'],
          },
        }),
      ),
    },
    query: { from: 0, size: 100, query: 'iPod NEAR(5) nano' },
  };

  it('matches NEAR(5) identically on NEAR (5) with structuredContent and content[] parity', async () => {
    mockApi.searchFilings.mockResolvedValue(capturedEftsResponse);

    const spaced = await run({
      query: 'cik:320193 iPod NEAR (5) nano',
      forms: ['10-K'],
      ...FROM_2001,
    });
    const tight = await run({
      query: 'cik:320193 iPod NEAR(5) nano',
      forms: ['10-K'],
      ...FROM_2001,
    });

    expect(sentQueries()).toEqual(['iPod NEAR(5) nano', 'iPod NEAR(5) nano']);
    expect(mockApi.searchFilings).toHaveBeenCalledTimes(2);
    expect(spaced.structuredContent).toEqual(tight.structuredContent);
    expect(allText(spaced)).toBe(allText(tight));

    const structured = bag(spaced.structuredContent);
    expect(structured).toMatchObject({
      total: 13,
      total_is_exact: true,
      total_documents: 13,
      form_distribution: { '10-K': 12, '10-K/A': 1 },
      effectiveQuery: 'iPod NEAR(5) nano (entity scope: CIK 0000320193)',
    });
    expect(records(structured.results)).toHaveLength(13);
    expect(allText(spaced)).toContain('Found 13 filings (exact)');
    expect(allText(spaced)).toContain('iPod NEAR(5) nano (entity scope: CIK 0000320193)');
  });

  it.each([
    ['iPod NEAR (5) nano', 'iPod NEAR(5) nano'],
    ['iPod NEAR  (5) nano', 'iPod NEAR(5) nano'],
    ['iPod NEAR\t(5) nano', 'iPod NEAR(5) nano'],
    ['iPod NEAR\n(5) nano', 'iPod NEAR(5) nano'],
    ['iPod NEAR( 5 ) nano', 'iPod NEAR(5) nano'],
    ['iPod NEAR ( 5 ) nano', 'iPod NEAR(5) nano'],
    ['iPod NEAR () nano', 'iPod NEAR() nano'],
    ['iPod NEAR( ) nano', 'iPod NEAR() nano'],
    ['iPod NEAR (0) nano', 'iPod NEAR(0) nano'],
    ['a NEAR (5) b NEAR (3) c', 'a NEAR(5) b NEAR(3) c'],
    ['a NEAR(5) b NEAR (3) c', 'a NEAR(5) b NEAR(3) c'],
    ['"iPod" NEAR (5) nano', '"iPod" NEAR(5) nano'],
    ['iPod NEAR (5) (nano)', 'iPod NEAR(5) nano'],
    ['iPod NEAR (5) nano AND shuffle', 'iPod NEAR(5) nano shuffle'],
    ['(iPod NEAR (5) nano) shuffle', 'iPod NEAR(5) nano shuffle'],
  ])('normalizes %s to %s on 2001+ search', async (query, expected) => {
    const result = await run({ query, forms: ['10-K'], ...FROM_2001 });

    expect(result.isError).toBeFalsy();
    expect(sentQueries()).toEqual([expected]);
    expect(bag(result.structuredContent).effectiveQuery).toBe(expected);
    expect(allText(result)).toContain(expected);
  });

  it.each([
    ['pre-2001', PRE_2001, 'cik:320193 iPod nano'],
    ['straddling 2001', STRADDLING, 'cik:320193 iPod nano'],
  ])(
    'refuses NEAR (5) identically to NEAR(5) on %s with 0 SEC requests',
    async (_label, window, search) => {
      const spaced = await run({ query: 'cik:320193 iPod NEAR (5) nano', ...window });
      const tight = await run({ query: 'cik:320193 iPod NEAR(5) nano', ...window });

      const spacedError = wireError(spaced);
      const tightError = wireError(tight);
      expect(spacedError.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(spacedError).toEqual(tightError);
      expect(spacedError.data).toMatchObject({
        reason: 'unsupported_query_syntax',
        searches: [search],
      });
      expect(allText(spaced)).toBe(allText(tight));
      noRequestSent();
    },
  );

  it.each([
    ['iPod NEAR (5)', ['iPod']],
    ['NEAR (5) nano', ['nano']],
    ['iPod NEAR (5) "a b"', ['iPod "a b"']],
    ['iPod NEAR (5) (nano OR shuffle)', ['iPod nano OR shuffle']],
    ['iPod NEAR (5) nano OR Newton', ['iPod NEAR(5) nano', 'Newton']],
    ['NOT (iPod NEAR (5) nano)', [] as string[]],
  ])('refuses malformed %s before any SEC request with searches %j', async (query, searches) => {
    const result = await run({ query, forms: ['10-K'], ...FROM_2001 });

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ reason: 'unsupported_query_syntax', searches });
    const read = readCommonMark(allText(result)).replace(/⟨code_inline:(.*?)⟩/g, '$1');
    for (const search of searches) {
      expect(error.message).toContain(search);
      expect(allText(result)).toContain(`\`${search}\``);
    }
    expect(read).toContain(error.message);
    noRequestSent();
  });

  it.each([
    ['iPod near (5) nano', 'iPod near 5 nano'],
    ['iPod Near (5) nano', 'iPod Near 5 nano'],
    ['iPod NEAR (-1) nano', 'iPod NEAR NOT 1 nano'],
    ['iPod NEAR (abc) nano', 'iPod NEAR abc nano'],
    ['iPod NEAR "" nano', 'iPod NEAR nano'],
    ['iPod NEAR ((5)) nano', 'iPod NEAR 5 nano'],
    ['"NEAR (5)"', '"NEAR (5)"'],
    ['NEAR (5)a', 'NEAR (5)a'],
    ['NEAR (5)(a)', 'NEAR (5)(a)'],
  ])('does not read %s as NEAR() on 2001+ or pre-2001', async (query, expected) => {
    const post = await run({ query, forms: ['10-K'], ...FROM_2001 });
    expect(post.isError).toBeFalsy();
    expect(sentQueries()).toEqual([expected]);
    expect(bag(post.structuredContent).effectiveQuery).toBe(expected);
    expect(allText(post)).toContain(expected);

    const pre = await run({ query: `cik:320193 ${query}`, forms: ['10-K'], ...PRE_2001 });
    expect(pre.isError).toBeFalsy();
  });
});
