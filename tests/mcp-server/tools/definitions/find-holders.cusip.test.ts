/**
 * @fileoverview `secedgar_find_holders` without a `cusip` (#329): the issuer's ticker is mapped
 * to the CUSIP SEC's fails-to-deliver files list it under in the last month of the quarter
 * searched, and the issuer's name is searched, with a notice, when they give none. Runs the real
 * `EdgarApiService` over a stubbed `fetch`: the two September 2026 files and the ticker file are
 * rows cut from SEC's own (`tests/fixtures/fails-to-deliver/`), zipped here as SEC serves them.
 * Which ticker is looked up is tabled in `tests/services/edgar/issuer-cusip.test.ts`, and the
 * load itself in `edgar-api-service.fails-to-deliver.test.ts`.
 * @module tests/mcp-server/tools/definitions/find-holders.cusip
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  },
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { findHoldersTool } from '@/mcp-server/tools/definitions/find-holders.tool.js';
import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { disposeEdgarApiService, initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, bag, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../fixtures/fails-to-deliver/${name}`, import.meta.url), 'utf8');

const TICKER_FILE = fixture('company_tickers.json');
/** One half-month file as SEC serves it: a zip holding one text file. */
const zipped = (text: string) => zipSync({ 'cnsfails.txt': strToU8(text) });
const FIRST_HALF = zipped(fixture('cnsfails202609a.txt'));
const SECOND_HALF = zipped(fixture('cnsfails202609b.txt'));

/** A file's answer: its bytes, a page, a bare status, or `'silent'` for headers that never come. */
type FileAnswer = Uint8Array<ArrayBuffer> | string | number;

/** Every SEC request the stub answered, in order. */
let requested: string[];
/** What each fails-to-deliver file answers, by its month and half; any other answers 404. */
let files: Record<string, FileAnswer>;
/** The documents each full-text query matches; any other query matches one. */
let totals: Record<string, number>;

function answerFile(answer: FileAnswer, signal?: AbortSignal | null): Response | Promise<Response> {
  if (answer === 'silent') {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }
  return typeof answer === 'number'
    ? new Response(`status ${answer}`, { status: answer })
    : new Response(answer);
}

function searchAnswer(url: URL): Response {
  const total = totals[url.searchParams.get('q') ?? ''] ?? 1;
  const hits = Array.from({ length: Math.min(total, 100) }, (_, i) => {
    const adsh = `0000000000-26-${String(i).padStart(6, '0')}`;
    const cik = String(i + 1).padStart(10, '0');
    return {
      _id: `${adsh}:infotable.xml`,
      _source: {
        adsh,
        ciks: [cik],
        display_names: [`MANAGER ${i}  (CIK ${cik})`],
        file_date: '2026-11-10',
        form: '13F-HR',
        period_ending: '2026-09-30',
      },
    };
  });
  return Response.json({ hits: { hits, total: { value: total, relation: 'eq' } } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  requested = [];
  totals = {};
  files = { '202609a': FIRST_HALF, '202609b': SECOND_HALF };
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      requested.push(input);
      const url = new URL(input);
      if (url.pathname.endsWith('/company_tickers.json')) return new Response(TICKER_FILE);
      if (url.pathname.endsWith('/company_tickers_mf.json')) {
        return Response.json({
          fields: ['cik', 'seriesId', 'classId', 'symbol'],
          data: [[36405, 'S000002839', 'C000092055', 'VOO']],
        });
      }
      const half = /\/files\/data\/fails-deliver-data\/cnsfails(\w+)\.zip$/.exec(url.pathname)?.[1];
      if (half) return answerFile(files[half] ?? 404, init?.signal);
      if (url.hostname === 'efts.sec.gov') return searchAnswer(url);
      throw new Error(`unrouted fetch: ${input}`);
    }),
  );
  initEdgarApiService();
});

afterEach(() => {
  disposeEdgarApiService();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Args = Record<string, unknown>;

/** One tool call, `ms` of any wait elapsing around it. */
async function holders(args: Args, ms = 200, signal?: AbortSignal) {
  const call = runToolContract(findHoldersTool, args as never, signal && { context: { signal } });
  await vi.advanceTimersByTimeAsync(ms);
  return call;
}

/** The fails-to-deliver requests sent, as their month and half. */
const filesRead = () => requested.flatMap((url) => /cnsfails(\w+)\.zip$/.exec(url)?.[1] ?? []);
/** The full-text queries sent. */
const searched = () =>
  requested.flatMap((url) => {
    const { hostname, searchParams } = new URL(url);
    return hostname === 'efts.sec.gov' ? (searchParams.get('q') ?? '') : [];
  });

const NAME_MATCH =
  "Holders were matched by name instead, which misses managers that write the name differently, so this count is not the holder count; pass cusip for an exact match (secedgar_get_beneficial_owners can return the issuer's in cusips).";

describe('findHoldersTool — a ticker is searched by its CUSIP (#329)', () => {
  it.each([
    ['PG', '742718109'],
    ['LUV', '844741108'],
    ['GOOG', '02079K107'],
    ['GOOGL', '02079K305'],
    ['BRK-B', '084670702'],
    ['BRK.B', '084670702'],
    ['TSM', '874039100'],
    ['WFRD', 'G48833118'],
    ['BAC-PE', '060505815'],
    ['T-PC', '00206R706'],
    ['TPC', '901109108'],
    ['DCOM-P', '25432X201'],
    ['VOO', '922908363'],
  ])('%s searches %s for 2026-Q3', async (issuer, cusip) => {
    const result = await holders({ issuer, quarter: '2026-Q3' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ search_mode: 'cusip', search_key: cusip });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(searched()).toEqual([cusip]);
    expect(filesRead()).toEqual(['202609a', '202609b']);
  });

  it('reads the default quarter’s last month, not the newest files', async () => {
    files['202611a'] = zipped('unread');
    const result = await holders({ issuer: 'WFRD' });

    expect(result.structuredContent).toMatchObject({ quarter: '2026-Q3', search_key: 'G48833118' });
    expect(filesRead()).toEqual(['202609a', '202609b']);
  });

  it('names the CUSIP, the security and the settlement date on both surfaces', async () => {
    const result = await holders({ issuer: 'PG' });

    const expected =
      'PG read as CUSIP 742718109 (PROCTER & GAMBLE;COM NPV) from SEC fails-to-deliver data settled 2026-09-28';
    expect(bag(result.structuredContent).resolvedAs).toBe(expected);
    expect(readCommonMark(allText(result))).toContain(expected);
  });

  it('answers a fund ticker, which has no name, with its registrant CIK on both surfaces', async () => {
    const result = await holders({ issuer: 'VOO' });

    expect(result.structuredContent).toMatchObject({ resolved_issuer_cik: '0000036405' });
    expect(bag(result.structuredContent).resolved_issuer_name).toBeUndefined();
    expect(allText(result)).toContain('Resolved issuer: CIK 0000036405');
  });

  it('stages the CUSIP searched with every row', async () => {
    const registerDataframe = vi.fn(async (_ctx: unknown, _opts: Record<string, unknown>) => null);
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
    totals['742718109'] = 5;

    await holders({ issuer: 'PG', limit: 2 });

    expect(registerDataframe.mock.calls[0]?.[1]).toMatchObject({
      rows: Array.from({ length: 5 }, () => ({
        issuer: 'PG',
        issuer_cusip: '742718109',
        issuer_cik: '0000080424',
      })),
      queryParams: { cusip: '742718109', search_mode: 'cusip' },
    });
  });

  it('reads no file for a call that passes cusip', async () => {
    const result = await holders({ issuer: 'PG', cusip: '742718109' });

    expect(result.structuredContent).toMatchObject({ search_mode: 'cusip' });
    expect(result.structuredContent).not.toHaveProperty('resolvedAs');
    expect(requested).toHaveLength(1);
  });

  it('tells a zero match on a looked-up CUSIP nothing about a cusip the caller never passed', async () => {
    totals['742718109'] = 0;
    const result = await holders({ issuer: 'PG' });

    expect(bag(result.structuredContent).notice).toBe(
      "No 13F-HR filings matched CUSIP 742718109 filed 2026-10-01 to 2026-12-31. SEC's data listed PG under that CUSIP on 2026-09-28, but managers report only securities on SEC's 13(f) list, and this one may not be on it.",
    );
  });

  it('keeps the advice for a zero match on the caller’s own cusip', async () => {
    totals['742718108'] = 0;
    const result = await holders({ issuer: 'PG', cusip: '742718108' });

    expect(bag(result.structuredContent).notice).toContain('Verify the CUSIP');
  });

  it.each([
    ['PG', undefined, 'Raise limit to see more inline.'],
    [
      'CMI',
      undefined,
      'Raise limit to see more inline, or narrow to a single share class with cusip.',
    ],
    ['PG', '742718109', 'Raise limit to see more inline.'],
  ])(
    'offers cusip only to a name search over the inline limit: %s, %s',
    async (issuer, cusip, advice) => {
      totals['742718109'] = 5;
      totals['"CUMMINS INC"'] = 5;
      const result = await holders({ issuer, limit: 2, ...(cusip && { cusip }) });

      const notice = String(bag(result.structuredContent).notice);
      expect(notice.startsWith(advice)).toBe(true);
    },
  );
});

describe('findHoldersTool — a name or CIK is searched by its main ticker (#329)', () => {
  it('searches the preferred class and names the others', async () => {
    const result = await holders({ issuer: 'Alphabet' });

    const others =
      "The issuer's other securities in SEC's data, by CUSIP: GOOG (02079K107), GOOGM (02079K404), GOOGN (02079K602). Pass one as issuer or cusip to search it.";
    expect(result.structuredContent).toMatchObject({
      search_key: '02079K305',
      resolvedAs:
        'GOOGL read as CUSIP 02079K305 (ALPHABET INC CAP STK CL A) from SEC fails-to-deliver data settled 2026-09-30',
      notice: others,
    });
    expect(readCommonMark(allText(result))).toContain(others);
  });

  it('names ten of a long list and counts the rest', async () => {
    const result = await holders({ issuer: '927971' });

    const notice = String(bag(result.structuredContent).notice);
    const [, named = '', rest] = /by CUSIP: (.*), and (\d+) more\./.exec(notice) ?? [];
    expect(named.split(', ')).toHaveLength(10);
    expect(Number(rest)).toBeGreaterThan(20);
    expect(bag(result.structuredContent).search_key).toBe('063671101');
  });

  it('reads a former name as the company listed now, and says so', async () => {
    const result = await holders({ issuer: 'Weatherford International Ltd' });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'Weatherford International Corp',
      search_key: 'G48833118',
      resolvedAs:
        'Weatherford International Ltd read as a former name of Weatherford International Corp (WFRD); WFRD read as CUSIP G48833118 (WEATHERFORD INTL PLC ORD SHS N) from SEC fails-to-deliver data settled 2026-09-22',
    });
  });

  it('searches the listed name of a former one when no file answers', async () => {
    files = {};
    const result = await holders({ issuer: 'Weatherford International Ltd' });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'Weatherford International Corp',
      search_key: '"Weatherford International Corp"',
      resolvedAs:
        'Weatherford International Ltd read as a former name of Weatherford International Corp (WFRD)',
    });
  });
});

// SUPN was Supernus Pharmaceuticals (CIK 0001356576) through 2026-11, and is now the ticker of
// the company that was Indivior (CIK 0001625297), which traded as INDV that September.
describe('findHoldersTool — a ticker another company held then (#329)', () => {
  it('searches a typed ticker as the company that held it, and resolves to that company', async () => {
    const result = await holders({ issuer: 'SUPN' });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'SUPERNUS PHARMACEUTICALS, INC.',
      resolved_issuer_cik: '0001356576',
      search_key: '868459108',
      resolvedAs:
        "SUPN was earlier the ticker of SUPERNUS PHARMACEUTICALS, INC. (CIK 0001356576) as late as 2026-11 in SEC's ticker file; SUPN read as CUSIP 868459108 (SUPERNUS PHARMACEUTICALS INC C) from SEC fails-to-deliver data settled 2026-09-25",
    });
  });

  it.each(['1625297', 'Supernus, Inc.'])(
    'never searches its CUSIP for the company listed under it now: %s',
    async (issuer) => {
      const result = await holders({ issuer });

      expect(searched()).toEqual(['"Supernus, Inc."']);
      expect(result.structuredContent).toMatchObject({
        search_mode: 'name',
        resolved_issuer_cik: '0001625297',
        notice: `SEC's ticker file listed SUPN for SUPERNUS PHARMACEUTICALS, INC. (CIK 0001356576) as late as 2026-11, so its CUSIP in 2026-09 may be that company's. ${NAME_MATCH}`,
      });
    },
  );
});

describe('findHoldersTool — no CUSIP for the issuer (#329)', () => {
  const HTML = '<!DOCTYPE html><html><body>Page unavailable</body></html>';
  const UNREAD =
    "SEC's fails-to-deliver files for 2026-09 could not all be read, so a retry in a minute may find the CUSIP.";
  const ABSENT =
    'SEC serves no fails-to-deliver file for 2026-09 at the address this server reads.';

  it.each<[string, FileAnswer, string]>([
    ['404', 404, ABSENT],
    ['503', 503, UNREAD],
    ['an HTML page under a 200', HTML, UNREAD],
    ['an empty body', '', UNREAD],
    ['a zip cut short', FIRST_HALF.slice(0, FIRST_HALF.length - 40), UNREAD],
    ['no headers', 'silent', UNREAD],
  ])('searches by name and says why when both files answer %s', async (_label, answer, why) => {
    files = { '202609a': answer, '202609b': answer };
    // Ten seconds at most: the clock runs no further than that and the search it leads to.
    const result = await holders({ issuer: 'PG' }, 10_200);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      search_mode: 'name',
      search_key: '"PROCTER & GAMBLE Co"',
      notice: `${why} ${NAME_MATCH}`,
    });
    expect(filesRead()).toEqual(['202609a', '202609b']);
    expect(readCommonMark(allText(result))).toContain(NAME_MATCH);
  });

  it.each<[string, Record<string, FileAnswer>, string]>([
    [
      'neither file lists it',
      {},
      'The two fails-to-deliver files SEC serves for 2026-09 do not list CMI.',
    ],
    [
      'the one file served does not list it',
      { '202609b': 404 },
      'The one fails-to-deliver file SEC serves for 2026-09 does not list CMI.',
    ],
    ['the file that might list it was not read', { '202609b': 503 }, UNREAD],
  ])('%s', async (_label, answers, why) => {
    files = { ...files, ...answers };
    const result = await holders({ issuer: 'CMI' });

    expect(bag(result.structuredContent).notice).toBe(`${why} ${NAME_MATCH}`);
  });

  it.each([404, 503])('uses the other file when one answers %s', async (status) => {
    files['202609b'] = status;
    const result = await holders({ issuer: 'GOSS' });

    expect(result.structuredContent).toMatchObject({
      search_key: '38341P201',
      resolvedAs:
        'GOSS read as CUSIP 38341P201 (GOSSAMER BIO INC COM NEW) from SEC fails-to-deliver data settled 2026-09-14',
    });
  });

  it('reads no file for a ticker the files spell in a way not known here', async () => {
    const result = await holders({ issuer: 'AAC-UN' });

    expect(result.structuredContent).toMatchObject({
      search_mode: 'name',
      notice: `How SEC's fails-to-deliver files spell AAC-UN is not known here. ${NAME_MATCH}`,
    });
    expect(filesRead()).toEqual([]);
  });

  it('opens a zero match with what was searched, then the name-match notice', async () => {
    files = {};
    totals['"PROCTER & GAMBLE Co"'] = 0;
    const result = await holders({ issuer: 'PG' });

    expect(bag(result.structuredContent).notice).toBe(
      `No 13F-HR filings matched the phrase "PROCTER & GAMBLE Co" filed 2026-10-01 to 2026-12-31. ${ABSENT} ${NAME_MATCH}`,
    );
  });

  it.each<[FileAnswer, string]>([
    [503, UNREAD],
    [404, ABSENT],
  ])('fails issuer_not_found for a fund ticker when the files answer %s', async (answer, why) => {
    files = { '202609a': answer, '202609b': answer };
    const error = wireError(await holders({ issuer: 'VOO' }));

    expect(error.message).toBe(
      `No EDGAR company name found for issuer 'VOO', so there is nothing to match against 13F information tables. ${why}`,
    );
    expect(error.data).toMatchObject({ reason: 'issuer_not_found' });
    expect(searched()).toEqual([]);
  });

  it('fails a bare CIK as it does today, reading no file', async () => {
    const error = wireError(await holders({ issuer: '9999999999' }));

    expect(error.message).toBe(
      "No EDGAR company name found for issuer '9999999999', so there is nothing to match against 13F information tables.",
    );
    expect(filesRead()).toEqual([]);
  });
});

describe('findHoldersTool — the caller’s cancel during the file read (#329)', () => {
  it('ends that call without a name search, and leaves another call waiting on the same read', async () => {
    files = { '202609a': 'silent', '202609b': 'silent' };
    const caller = new AbortController();
    const cancelled = holders({ issuer: 'PG' }, 0, caller.signal);
    const other = holders({ issuer: 'LUV' }, 0);
    await vi.advanceTimersByTimeAsync(500);
    caller.abort('client cancelled');

    expect((await cancelled).structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(searched()).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect((await other).structuredContent).toMatchObject({ search_mode: 'name' });
    expect(searched()).toEqual(['"SOUTHWEST AIRLINES CO"']);
    expect(filesRead()).toEqual(['202609a', '202609b']);
  });
});
