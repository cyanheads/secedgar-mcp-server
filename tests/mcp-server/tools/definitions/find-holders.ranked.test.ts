/**
 * @fileoverview `secedgar_find_holders` with SEC's 13F data sets stored (#369): which calls get
 * the ranked answer and which keep the full-text search, what each sends to SEC, and what both
 * surfaces carry. Runs the real `EdgarApiService` and a real `EdgarMirror` store, loaded from
 * small data-set zips, over one stubbed `fetch`. The ranking's own rules are tabled in
 * `tests/mcp-server/tools/ranked-holders.test.ts`.
 * @module tests/mcp-server/tools/definitions/find-holders.ranked
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EdgarMirror as Mirror } from '@/services/edgar/mirror/edgar-mirror.js';

const { config, current } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  },
  current: { mirror: undefined as Mirror | undefined },
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => current.mirror }));
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { findHoldersTool } from '@/mcp-server/tools/definitions/find-holders.tool.js';
import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { disposeEdgarApiService, initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import { THIRTEEN_F_SETS_URL } from '@/services/edgar/mirror/sec-data-sets.js';
import { allText, at, bag, records, untypedWhenAllNull } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';
import { serveDataSets, zipOf } from '../../../support/sec-data-sets.js';
import {
  SET_NAMES,
  type SetFiling,
  type SetRow,
  thirteenFSet,
} from '../../../support/thirteen-f-set.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../fixtures/fails-to-deliver/${name}`, import.meta.url), 'utf8');
const TICKER_FILE = fixture('company_tickers.json');
const FAILS = {
  '202609a': zipOf({ 'cnsfails.txt': fixture('cnsfails202609a.txt') }),
  '202609b': zipOf({ 'cnsfails.txt': fixture('cnsfails202609b.txt') }),
};

const Q3 = '2026-09-30';
const Q2 = '2026-06-30';
/** Procter & Gamble's CUSIP, which the fails-to-deliver fixtures list under PG. */
const PG = '742718109';
const NOTE = '25809KAB1';
const OPTIONS_ONLY = '78463V907';
const ZEROED = '00857U107';
const RETIRED = '30231G102';
const NOBODY = '000000000';

let accessions = 0;
/** A filing with an accession after every one made before it. */
const filing = (cik: string, rows: SetRow[], rest: Partial<SetFiling> = {}): SetFiling => ({
  accession: `0000000001-26-${String(++accessions).padStart(6, '0')}`,
  cik,
  filed: rest.period === Q2 ? '2026-08-14' : '2026-11-16',
  period: Q3,
  rows,
  ...rest,
});
const row = (cusip: string, amount: number, value = amount * 100, rest: Partial<SetRow> = {}) => ({
  cusip,
  amount,
  value,
  ...rest,
});

/** Two quarters' files, small. 2026-Q3 has a prior quarter to compare with; 2026-Q2 has none. */
function filesOf() {
  accessions = 0;
  const newest = [
    filing('1', [row(PG, 100), row(PG, 4, 400, { putCall: 'Put' }), row(NOTE, 5, 5)]),
    filing('2', [row(PG, 900), row(NOTE, 2000, 2000, { type: 'PRN' })], {
      name: 'PIPES | *Stars* & Co',
    }),
    // An original replaced by its restatement: two filings, one position.
    filing('3', [row(PG, 9999)]),
    filing('3', [row(PG, 300)], { type: 'RESTATEMENT', filed: '2026-11-25' }),
    filing('4', [row(PG, 50), row(NOTE, 1000, 1000, { type: 'PRN' })]),
    filing('5', [row(PG, 40, 1)]),
    filing('6', [row(OPTIONS_ONLY, 700, 700, { putCall: 'Call' }), row(ZEROED, 0, 0)]),
    filing('7', [row(PG, 60), row(RETIRED, 5)]),
  ];
  const before = [
    filing('2', [row(PG, 1000)], { period: Q2 }),
    filing('4', [row(ZEROED, 1)], { period: Q2 }),
    ...Array.from({ length: 12 }, (_, i) =>
      filing(String(50 + i), [row(RETIRED, 10)], { period: Q2 }),
    ),
  ];
  return new Map([
    [SET_NAMES[Q3], thirteenFSet(newest)],
    [SET_NAMES[Q2], thirteenFSet(before)],
  ]);
}

let dir: string;
/** Every request sent since the store was loaded. */
let requested: string[];
/** Answers a holder search; `searchHits` by default. */
let answerSearch: (url: URL, signal?: AbortSignal | null) => Response | Promise<Response>;

/** Two managers for whatever quarter the search's window follows. */
function searchHits(url: URL): Response {
  const start = Date.parse(url.searchParams.get('startdt') ?? '');
  const period = new Date(start - 86_400_000).toISOString().slice(0, 10);
  const hits = [1, 2].map((n) => ({
    _id: `0000000009-26-00000${n}:infotable.xml`,
    _source: {
      adsh: `0000000009-26-00000${n}`,
      ciks: [String(n).padStart(10, '0')],
      display_names: [`SEARCHED ${n}  (CIK ${String(n).padStart(10, '0')})`],
      file_date: `${period.slice(0, 4)}-11-10`,
      form: '13F-HR',
      period_ending: period,
    },
  }));
  return Response.json({ hits: { hits, total: { value: 2, relation: 'eq' } } });
}

function answer(input: string, init?: RequestInit): Response | Promise<Response> {
  requested.push(input);
  const url = new URL(input);
  if (url.pathname.endsWith('/company_tickers.json')) return new Response(TICKER_FILE);
  if (url.pathname.endsWith('/company_tickers_mf.json')) {
    return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] });
  }
  const half = /cnsfails(\w+)\.zip$/.exec(url.pathname)?.[1];
  if (half) {
    const zip = FAILS[half as keyof typeof FAILS];
    return zip ? new Response(zip) : new Response('none', { status: 404 });
  }
  if (url.hostname === 'efts.sec.gov') {
    return isHolderSearch(input)
      ? answerSearch(url, init?.signal)
      : Response.json({ hits: { hits: [], total: { value: 0, relation: 'eq' } } });
  }
  return new Response('not found', { status: 404 });
}

/** Whether a request is the full-text search for a security's 13F-HR filings. */
const isHolderSearch = (input: string) => {
  const url = new URL(input);
  return url.hostname === 'efts.sec.gov' && url.searchParams.get('forms') === '13F-HR';
};
const holderSearches = () => requested.filter(isHolderSearch);

type Args = Record<string, unknown>;
const call = (args: Args, signal?: AbortSignal) =>
  runToolContract(findHoldersTool, args as never, signal && { context: { signal } });
const noticeOf = (result: Awaited<ReturnType<typeof call>>) =>
  String(bag(result.structuredContent).notice ?? '');
const ranked = (result: Awaited<ReturnType<typeof call>>) =>
  records(bag(result.structuredContent).holders).map((h) => [
    Number(h.filer_cik),
    h.shares_or_principal_amount,
    h.amount_change,
  ]);

/**
 * Load `files` into the store and leave `fetch` answering for SEC. The load runs on real timers,
 * and the calls after it on a clock set to the day and moving by itself.
 */
async function load(files: ReturnType<typeof filesOf>) {
  vi.useRealTimers();
  serveDataSets(THIRTEEN_F_SETS_URL, files, (url, init) => answer(url, init) as Response);
  const { signal } = new AbortController();
  await current.mirror?.thirteenF.runSync({ mode: 'init', signal });
  requested = [];
  vi.useFakeTimers({ now: new Date('2026-12-21T12:00:00.000Z'), shouldAdvanceTime: true });
}

const POINTER =
  'This server can rank every holder by position size for 2026-Q3, the newest quarter whose 13F filings it has stored:';

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'find-holders-ranked-'));
  answerSearch = searchHits;
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  current.mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
  await load(filesOf());
  initEdgarApiService();
});

afterEach(async () => {
  disposeEdgarApiService();
  await current.mirror?.close();
  current.mirror = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('findHoldersTool — a covered CUSIP is ranked from the store (#369)', () => {
  it('ranks every manager and sends SEC nothing for a CUSIP given', async () => {
    const result = await call({ issuer: 'P&G', cusip: PG, quarter: '2026-Q3' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      dataset: undefined,
      fetched: 7,
      filed_from: '2026-10-01',
      filed_to: '2026-11-30',
      holders_in_quarter: 6,
      quarter: '2026-Q3',
      ranked_by: 'shares',
      search_key: PG,
      search_mode: 'cusip',
      total_filings: 7,
      total_is_exact: true,
    });
    expect(ranked(result)).toEqual([
      [2, 900, -100],
      [3, 300, undefined],
      [1, 100, undefined],
      [7, 60, undefined],
      [4, 50, 50],
      [5, 40, undefined],
    ]);
    expect(requested).toEqual([]);
  });

  it('names the restatement that counts, its value, and a row whose figures disagree', async () => {
    const result = await call({ issuer: 'P&G', cusip: PG.toLowerCase() });

    const holders = records(bag(result.structuredContent).holders);
    expect(at(holders, 1)).toEqual({
      accession_number: '0000000001-26-000004',
      filer_cik: '0000000003',
      filer_name: 'MANAGER 3',
      filing_date: '2026-11-25',
      form: '13F-HR/A',
      market_value_usd: 30_000,
      shares_or_principal_amount: 300,
    });
    expect(holders.map((h) => h.figures_disagree)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    ]);
  });

  it('looks a ticker’s CUSIP up as before, then searches no 13F-HR text', async () => {
    const result = await call({ issuer: 'PG' });

    expect(result.structuredContent).toMatchObject({
      ranked_by: 'shares',
      resolved_issuer_cik: '0000080424',
      resolvedAs:
        'PG read as CUSIP 742718109 (PROCTER & GAMBLE;COM NPV) from SEC fails-to-deliver data settled 2026-09-28',
      search_key: PG,
    });
    expect(holderSearches()).toEqual([]);
    expect(requested.filter((url) => url.includes('cnsfails')).length).toBeGreaterThan(0);
  });

  it('carries the lookup’s own notices', async () => {
    const result = await call({ issuer: 'Alphabet' });

    expect(result.structuredContent).toMatchObject({ holders_in_quarter: 0, ranked_by: 'shares' });
    expect(noticeOf(result)).toMatch(
      /by CUSIP: GOOG \(02079K107\), .+\. Pass one as issuer or cusip to search it\.$/,
    );
  });

  it('says what the ranking covers and leaves out, on both surfaces', async () => {
    const result = await call({ issuer: 'P&G', cusip: PG });

    const ordering =
      'Managers are ranked by the shares they reported for 2026-Q3, largest first, equal ones by CIK.';
    const notice = [
      'Positions come from 13F-HR filings made through 2026-11-30; a report or amendment filed since is not counted.',
      'Options under this CUSIP are not ranked: 1 manager reports puts on 4 shares.',
      '1 of the 6 rows shown is marked figures_disagree: the value and amount filed give a price over twice or under half the median, so one of the two is likely wrong.',
    ].join(' ');
    expect(result.structuredContent).toMatchObject({ ordering, notice });
    const text = readCommonMark(allText(result));
    expect(text).toContain(ordering);
    expect(text).toContain(notice);
  });

  it('ranks a note by principal and counts who reports it in shares', async () => {
    const result = await call({ issuer: 'DoorDash note', cusip: NOTE });

    expect(result.structuredContent).toMatchObject({ ranked_by: 'principal_amount' });
    expect(ranked(result).map(([cik, amount]) => [cik, amount])).toEqual([
      [2, 2000],
      [4, 1000],
    ]);
    expect(bag(result.structuredContent).ordering).toContain('ranked by the principal amount');
    expect(noticeOf(result)).toContain('1 manager reports shares of it');
    expect(allText(result)).toContain('| Principal amount |');
  });

  it('prints every field of every row as a table that reads back as written', async () => {
    const result = await call({ issuer: 'P&G', cusip: PG, limit: 2 });

    const text = allText(result);
    expect(text).toContain('**13F holders of P&G** — 2026-Q3, filed 2026-10-01 to 2026-11-30');
    expect(text).toContain('Matched by cusip: 742718109');
    expect(text).toContain('Ranked by: shares | Managers: 6, 2 shown');
    expect(text).toContain('Filings for the quarter that list it: 7 (exact count), 7 read');
    const parsed = readCommonMark(text);
    const cells = parsed
      .slice(parsed.indexOf('⟨tbody_open⟩'), parsed.indexOf('⟨tbody_close⟩'))
      .split('\n\n')
      .filter((part) => part && !part.startsWith('⟨'));
    expect(cells).toEqual([
      ...['1', 'PIPES | *Stars* & Co', '0000000002', '900', '$90,000', '-100'],
      ...['13F-HR', '2026-11-16', '0000000001-26-000002'],
      ...['2', 'MANAGER 3', '0000000003', '300', '$30,000', 'unknown'],
      ...['13F-HR/A', '2026-11-25', '0000000001-26-000004'],
    ]);
  });

  it('marks disagreeing figures in the table', async () => {
    const result = await call({ issuer: 'P&G', cusip: PG });
    expect(allText(result)).toContain('| 40 | $1 (figures disagree) | unknown |');
  });
});

describe('findHoldersTool — a covered CUSIP nobody ranks for (#369)', () => {
  it('is an exact zero, found without a request', async () => {
    const result = await call({ issuer: 'Nobody', cusip: NOBODY });

    expect(result.structuredContent).toMatchObject({
      fetched: 0,
      holders: [],
      holders_in_quarter: 0,
      ranked_by: 'shares',
      total_filings: 0,
      total_is_exact: true,
    });
    expect(noticeOf(result)).toContain(
      'No 13F-HR filing for 2026-Q3 lists CUSIP 000000000. Verify the CUSIP identifies a 13(f)-reportable security and covers the intended share class, or drop cusip to look the issuer up instead.',
    );
    expect(requested).toEqual([]);
    expect(allText(result)).not.toContain('| --- |');
  });

  it('says what a looked-up CUSIP’s absence means', async () => {
    const result = await call({ issuer: 'LUV' });
    expect(noticeOf(result)).toContain(
      "No 13F-HR filing for 2026-Q3 lists CUSIP 844741108. SEC's data listed LUV under that CUSIP on",
    );
    expect(holderSearches()).toEqual([]);
  });

  it('tells a CUSIP held only through options from one held by nobody', async () => {
    const result = await call({ issuer: 'SPDR calls', cusip: OPTIONS_ONLY });

    expect(result.structuredContent).toMatchObject({ holders_in_quarter: 0, total_filings: 1 });
    expect(noticeOf(result)).toContain(
      '1 13F-HR filing for 2026-Q3 lists CUSIP 78463V907, and none reports holding it outright.',
    );
    expect(noticeOf(result)).toContain('1 manager reports calls on 700 shares.');
  });

  it('tells a position listed at zero', async () => {
    const result = await call({ issuer: 'Zeroed', cusip: ZEROED });
    expect(noticeOf(result)).toContain(
      '1 13F-HR filing for 2026-Q3 lists CUSIP 00857U107, and none reports holding it outright: the amount is zero, or a later filing dropped it.',
    );
  });

  it('gives the count from the quarter before for a CUSIP since retired', async () => {
    const result = await call({ issuer: 'Exxon', cusip: RETIRED });
    expect(ranked(result)).toEqual([[7, 5, undefined]]);
    expect(noticeOf(result)).toContain(
      '1 manager reports this CUSIP for 2026-Q3 and 12 did for 2026-Q2, so it may have been retired or replaced in between. Omit cusip',
    );
  });
});

describe('findHoldersTool — managers past the inline limit (#369)', () => {
  const stubBridge = () => ({
    registerDataframe: vi.fn(
      async (_ctx: unknown, opts: { rows: Array<Record<string, unknown>> } & Args) => ({
        tableName: 'df_TEST0_TEST1',
        rowCount: opts.rows.length,
        expiresAt: '2026-12-31T00:00:00.000Z',
        columnSchema: [],
      }),
    ),
  });

  it('stages every manager with what was measured, typed when a column is empty', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const result = await call({ issuer: 'P&G', cusip: PG, limit: 1 });

    expect(result.structuredContent).toMatchObject({
      cap: 1,
      dataset: { name: 'df_TEST0_TEST1', row_count: 6, truncated: false },
      shown: 1,
      truncated: true,
    });
    expect(noticeOf(result)).toContain('Full set staged as df_TEST0_TEST1 (6 rows)');
    const staged = at(bridge.registerDataframe.mock.calls)[1];
    expect(at(staged.rows)).toEqual({
      accession_number: '0000000001-26-000002',
      amount_change: -100,
      figures_disagree: false,
      filer_cik: '0000000002',
      filer_name: 'PIPES | *Stars* & Co',
      filing_date: '2026-11-16',
      form: '13F-HR',
      issuer: 'P&G',
      issuer_cik: null,
      issuer_cusip: PG,
      market_value_usd: 90_000,
      quarter: '2026-Q3',
      reporting_period: Q3,
      shares_or_principal_amount: 900,
      shares_or_principal_type: 'SH',
    });
    expect(at(staged.rows, 1)).toMatchObject({ amount_change: null });
    expect(staged).toMatchObject({ truncated: false });
    expect(untypedWhenAllNull(staged as never, ['shares_or_principal_amount'])).toEqual([]);
  });

  it('points at limit without a canvas', async () => {
    const result = await call({ issuer: 'P&G', cusip: PG, limit: 5 });
    expect(noticeOf(result)).toMatch(/^Raise limit to see more inline\. Positions come from/);
    expect(result.structuredContent).toMatchObject({ truncated: true, shown: 5 });
  });

  it('says at the cap that the rest are smaller, and how to read one', async () => {
    const files = filesOf();
    const many = Array.from({ length: 103 }, (_, i) =>
      filing(String(1000 + i), [row(PG, 500 - i)]),
    );
    files.set(
      SET_NAMES[Q3],
      thirteenFSet([...many, filing('9999', [row(PG, 1)])], 'Tue, 22 Dec 2026 15:00:00 GMT'),
    );
    await load(files);
    const result = await call({ issuer: 'P&G', cusip: PG, limit: 1000 });

    expect(result.structuredContent).toMatchObject({ holders_in_quarter: 104, shown: 100 });
    expect(records(bag(result.structuredContent).holders)).toHaveLength(100);
    expect(noticeOf(result)).toMatch(
      /^4 more managers hold no more than the last one shown, and this server has no dataframe to list them in\. Read one with secedgar_get_institutional_holdings, by its CIK and quarter "2026-Q3"\. /,
    );
    expect(noticeOf(result)).not.toContain('secedgar_search_filings');
  });
});

describe('findHoldersTool — the search stands where the store has no answer (#369)', () => {
  /** The same call with no mirror at all, which is the answer every one of these must repeat. */
  async function withoutMirror(args: Args) {
    const { mirror } = current;
    current.mirror = undefined;
    const result = await call(args);
    current.mirror = mirror;
    requested = [];
    return result;
  }

  it.each([
    [
      'an uncovered quarter',
      { issuer: 'P&G', cusip: PG, quarter: '2025-Q4' },
      'pass quarter "2026-Q3".',
    ],
    [
      'a name search in a covered quarter',
      { issuer: 'CUMMINS INC', quarter: '2026-Q3' },
      'pass cusip.',
    ],
    [
      'a name search in another quarter',
      { issuer: 'CUMMINS INC', quarter: '2025-Q4' },
      'pass cusip and quarter "2026-Q3".',
    ],
  ])('%s is searched as before, and names the newest stored quarter', async (_, args, how) => {
    const plain = await withoutMirror(args);
    const result = await call(args);

    expect(result.structuredContent).not.toHaveProperty('ranked_by');
    expect(holderSearches()).toHaveLength(1);
    expect(noticeOf(result)).toBe(`${POINTER} ${how} ${noticeOf(plain)}`.trim());
    const { notice: _with, ...rest } = bag(result.structuredContent);
    const { notice: _without, ...plainRest } = bag(plain.structuredContent);
    expect(rest).toEqual(plainRest);
  });

  it('a store with nothing loaded changes no byte of the answer', async () => {
    const args = { issuer: 'P&G', cusip: PG };
    const plain = await withoutMirror(args);
    await current.mirror?.close();
    const empty = mkdtempSync(join(dir, 'empty-'));
    current.mirror = new EdgarMirror({ dir: empty, userAgent: 'test test@example.com' });
    const result = await call(args);

    expect(result).toEqual(plain);
    expect(plain.structuredContent).not.toHaveProperty('ranked_by');
    expect(noticeOf(plain)).toBe('');
  });

  const UNREAD =
    "This server's stored 13F filings could not be read, so this answer is a full-text search, not a ranking by position size. Retry to have the store read again.";

  it('a store that cannot open is said so, and the search answers', async () => {
    await current.mirror?.close();
    const broken = mkdtempSync(join(dir, 'broken-'));
    writeFileSync(join(broken, 'thirteenf.sqlite'), 'this is not a database file'.repeat(99));
    current.mirror = new EdgarMirror({ dir: broken, userAgent: 'test test@example.com' });
    const result = await call({ issuer: 'P&G', cusip: PG });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ fetched: 2, holders_in_quarter: 2 });
    expect(result.structuredContent).not.toHaveProperty('ranked_by');
    expect(noticeOf(result)).toBe(UNREAD);
    expect(readCommonMark(allText(result))).toContain(UNREAD);
  });

  it('a name search, which the store could not have ranked, says nothing of it', async () => {
    const args = { issuer: 'CUMMINS INC' };
    const plain = await withoutMirror(args);
    vi.spyOn(current.mirror as EdgarMirror, 'newestThirteenFPeriod').mockRejectedValue(
      databaseError('Failed to open mirror store "thirteenf.sqlite".'),
    );
    expect(noticeOf(await call(args))).toBe(noticeOf(plain));
  });

  const CANCELLED = { error: { code: JsonRpcErrorCode.RequestCancelled } };

  it('a call cancelled while the store is read ends, and searches nothing', async () => {
    const controller = new AbortController();
    vi.spyOn(current.mirror as EdgarMirror, 'holdersOf').mockImplementation(async () => {
      controller.abort(new DOMException('cancelled', 'AbortError'));
      throw databaseError('Failed to open mirror store "thirteenf.sqlite".');
    });
    const result = await call({ issuer: 'P&G', cusip: PG }, controller.signal);

    expect(result.structuredContent).toMatchObject(CANCELLED);
    expect(requested).toEqual([]);
  });

  it('a call cancelled as the store answers ends too', async () => {
    const controller = new AbortController();
    const { mirror } = current;
    const read = mirror?.holdersOf.bind(mirror);
    vi.spyOn(mirror as EdgarMirror, 'holdersOf').mockImplementation(async (...args) => {
      const stored = await read?.(...args);
      controller.abort(new DOMException('cancelled', 'AbortError'));
      return stored;
    });
    const result = await call({ issuer: 'P&G', cusip: PG }, controller.signal);

    expect(result.structuredContent).toMatchObject(CANCELLED);
  });
});
