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

/** Real SEC FTD rows from 2020-06 and 2017-06b, LF-delimited as SEC serves them (#346). */
const FTD_HEADER = 'SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE';
const FTD_2020_06 = zipped(
  [
    FTD_HEADER,
    '20200625|25459Y116|CHAD|1200|DIREXION SHS ETF TR DAILY CSI|45.10',
    '20200630|78462F103|SPY|50000|SPDR S&P 500 ETF TR|308.36',
    '20200630|922908363|VOO|10000|VANGUARD INDEX FDS S&P 500 ETF|283.90',
    '20200630|063679864|FNGD|500|MICROSECTORS FANG+ INDEX -3X I|12.40',
    '20200630|002120202|LIFE|2500|ATYR PHARMA INC COM NEW|4.15',
  ].join('\n'),
);
const FTD_2017_06 = zipped(
  [
    FTD_HEADER,
    '20170627|G06242104|TEAM|3400|ATLASSIAN CORP PLC CLA (GBR)|35.20',
    '20170630|46090K109|SNOW|900|INTRAWEST RESORTS HOLDINGS INC|23.70',
    '20170628|254687106|DIS|8100|WALT DISNEY CO-DISNEY COMMON|106.25',
    '20170628|02079K305|GOOGL|4000|ALPHABET INC CAP STK CL A|940.00',
    '20170629|02079K107|GOOG|2000|ALPHABET INC CAP STK CL C|918.00',
  ].join('\n'),
);

const FTD_2025_03 = zipped(
  [FTD_HEADER, '20250331|82889N715|FIG|700|SIMPLIFY EXCHANGE TRADED FDS S|24.10'].join('\n'),
);
const FTD_2023_09 = zipped(
  [FTD_HEADER, '20230929|82889N566|HARD|300|SIMPLIFY EXCHANGE TRADED FDS C|27.60'].join('\n'),
);

/** Extra real SEC `company_tickers.json` entries merged for #346 tool-level tests. */
const EXTRA_TICKERS: Record<string, { cik_str: number; ticker: string; title: string }> = {
  '900': { cik_str: 1805526, ticker: 'CHAD', title: 'DeFi Development Corp.' },
  '901': { cik_str: 1650372, ticker: 'TEAM', title: 'Atlassian Corp' },
  '902': { cik_str: 884394, ticker: 'SPY', title: 'SPDR S&P 500 ETF TRUST' },
  '903': { cik_str: 1640147, ticker: 'SNOW', title: 'Snowflake Inc.' },
  '904': { cik_str: 1744489, ticker: 'DIS', title: 'Walt Disney Co' },
  '905': { cik_str: 1788451, ticker: 'LIFE', title: 'Ethos Technologies Inc.' },
  '906': { cik_str: 1579878, ticker: 'FIG', title: 'Figma, Inc.' },
};

const EXTENDED_TICKER_FILE = JSON.stringify({
  ...(JSON.parse(TICKER_FILE) as Record<string, unknown>),
  ...EXTRA_TICKERS,
});

/** A file's answer: its bytes, a page, a bare status, or `'silent'` for headers that never come. */
type FileAnswer = Uint8Array<ArrayBuffer> | string | number;

/** Every SEC request the stub answered, in order. */
let requested: string[];
/** What `company_tickers.json` returns for the current test. */
let tickerFile: string;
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

/** Quarter end matching the filing window's start date (`YYYY-07-01` -> `YYYY-06-30`). */
function periodEndingFor(startdt: string | null): string {
  if (!startdt) throw new Error('a holder search always sends its filing window');
  return new Date(Date.parse(startdt) - 86_400_000).toISOString().slice(0, 10);
}

function searchAnswer(url: URL): Response {
  const total = totals[url.searchParams.get('q') ?? ''] ?? 1;
  const periodEnding = periodEndingFor(url.searchParams.get('startdt'));
  const fileDate =
    periodEnding === '2026-09-30' ? '2026-11-10' : `${periodEnding.slice(0, 4)}-08-10`;
  const hits = Array.from({ length: Math.min(total, 100) }, (_, i) => {
    const adsh = `0000000000-26-${String(i).padStart(6, '0')}`;
    const cik = String(i + 1).padStart(10, '0');
    return {
      _id: `${adsh}:infotable.xml`,
      _source: {
        adsh,
        ciks: [cik],
        display_names: [`MANAGER ${i}  (CIK ${cik})`],
        file_date: fileDate,
        form: '13F-HR',
        period_ending: periodEnding,
      },
    };
  });
  return Response.json({ hits: { hits, total: { value: total, relation: 'eq' } } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  requested = [];
  tickerFile = TICKER_FILE;
  totals = {};
  files = { '202609a': FIRST_HALF, '202609b': SECOND_HALF };
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      requested.push(input);
      const url = new URL(input);
      if (url.pathname.endsWith('/company_tickers.json')) return new Response(tickerFile);
      if (url.pathname.endsWith('/company_tickers_mf.json')) {
        return Response.json({
          fields: ['cik', 'seriesId', 'classId', 'symbol'],
          data: [
            [36405, 'S000002839', 'C000092055', 'VOO'],
            [1810747, 'S000079963', 'C000241460', 'HARD'],
          ],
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

      expect(filesRead()).toEqual([]);
      expect(searched()).toEqual(['"Supernus, Inc."']);
      expect(result.structuredContent).toMatchObject({
        search_mode: 'name',
        resolved_issuer_cik: '0001625297',
        notice: `SEC's ticker file listed SUPN for SUPERNUS PHARMACEUTICALS, INC. (CIK 0001356576) as late as 2026-11, so its CUSIP in 2026-09 may be that company's. ${NAME_MATCH}`,
      });
    },
  );
});

describe('findHoldersTool — ETF mismatch guard and stale-holder verification (#346)', () => {
  beforeEach(() => {
    tickerFile = EXTENDED_TICKER_FILE;
    files = {
      '202006a': 404,
      '202006b': FTD_2020_06,
      '201706a': 404,
      '201706b': FTD_2017_06,
    };
  });

  it.each(['CHAD', '0001805526', 'DeFi Development Corp.'])(
    'falls back to name search for %s in 2020-Q2 and names the ETF description and CUSIP on both surfaces',
    async (issuer) => {
      const result = await holders({ issuer, quarter: '2020-Q2' });

      expect(result.isError).toBeFalsy();
      expect(searched()).toEqual(['"DeFi Development Corp."']);
      const expectedNotice = `SEC's fails-to-deliver data for 2020-06 lists CHAD as DIREXION SHS ETF TR DAILY CSI (CUSIP 25459Y116, settled 2020-06-25), which appears to be an unrelated fund or trust rather than this issuer. ${NAME_MATCH}`;
      expect(result.structuredContent).toMatchObject({
        resolved_issuer_name: 'DeFi Development Corp.',
        resolved_issuer_cik: '0001805526',
        search_mode: 'name',
        search_key: '"DeFi Development Corp."',
        notice: expectedNotice,
      });
      const text = readCommonMark(allText(result));
      expect(text).toContain('DIREXION SHS ETF TR DAILY CSI');
      expect(text).toContain('25459Y116');
      expect(text).toContain(expectedNotice);
    },
  );

  it.each(['0001650372', 'Atlassian Corp', 'TEAM'])(
    'searches verified CUSIP G06242104 for %s in 2017-Q2 on both surfaces',
    async (issuer) => {
      const result = await holders({ issuer, quarter: '2017-Q2' });

      expect(result.isError).toBeFalsy();
      expect(searched()).toEqual(['G06242104']);
      const expectedReading =
        'TEAM read as CUSIP G06242104 (ATLASSIAN CORP PLC CLA (GBR)) from SEC fails-to-deliver data settled 2017-06-27';
      expect(result.structuredContent).toMatchObject({
        resolved_issuer_name: 'Atlassian Corp',
        resolved_issuer_cik: '0001650372',
        search_mode: 'cusip',
        search_key: 'G06242104',
      });
      expect(String(bag(result.structuredContent).resolvedAs)).toContain(expectedReading);
      expect(readCommonMark(allText(result))).toContain(expectedReading);
      expect(result.structuredContent).not.toHaveProperty('notice');
    },
  );

  it('reuses the cached 2017-06 FTD month across CIK, name, and ticker calls with zero duplicate fetches', async () => {
    await holders({ issuer: '0001650372', quarter: '2017-Q2' });
    await holders({ issuer: 'Atlassian Corp', quarter: '2017-Q2' });
    await holders({ issuer: 'TEAM', quarter: '2017-Q2' });

    expect(filesRead()).toEqual(['201706a', '201706b']);
    expect(searched()).toEqual(['G06242104', 'G06242104', 'G06242104']);
  });

  it('unlocks verified primary and secondary tickers for Alphabet in 2017-Q2', async () => {
    const result = await holders({ issuer: 'Alphabet Inc.', quarter: '2017-Q2' });

    expect(result.structuredContent).toMatchObject({
      search_mode: 'cusip',
      search_key: '02079K305',
      notice:
        "The issuer's other securities in SEC's data, by CUSIP: GOOG (02079K107). Pass one as issuer or cusip to search it.",
    });
  });

  it.each([
    ['0001640147', 'Snowflake Inc.', 'SNOW', 'Intrawest Resorts Holdings, Inc.'],
    ['0001744489', 'Walt Disney Co', 'DIS', 'Walt Disney Co'],
  ])(
    'keeps stale former-holder CIK %s (%s) in name mode when FTD matches %s',
    async (cik, name, ticker, formerTitle) => {
      const result = await holders({ issuer: cik, quarter: '2017-Q2' });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_cik: cik,
        resolved_issuer_name: name,
        search_mode: 'name',
        search_key: `"${name}"`,
      });
      expect(String(bag(result.structuredContent).notice)).toContain(
        `SEC's ticker file listed ${ticker} for ${formerTitle}`,
      );
      expect(readCommonMark(allText(result))).toContain(formerTitle);
    },
  );

  it.each([
    ['SPY', '78462F103', '0000884394'],
    ['VOO', '922908363', '0000036405'],
    ['FNGD', '063679864', '0000927971'],
  ])(
    'keeps genuine ETF, fund, and bank ETN ticker %s in cusip mode for 2020-Q2',
    async (issuer, cusip, cik) => {
      const result = await holders({ issuer, quarter: '2020-Q2' });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_cik: cik,
        search_mode: 'cusip',
        search_key: cusip,
      });
      expect(searched()).toEqual([cusip]);
    },
  );

  it('attributes typed ticker LIFE in 2020-Q2 to aTYR PHARMA INC when both stale and non-stale holders exist', async () => {
    const result = await holders({ issuer: 'LIFE', quarter: '2020-Q2' });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'aTYR PHARMA INC',
      resolved_issuer_cik: '0001339970',
      search_mode: 'cusip',
      search_key: '002120202',
    });
    const text = readCommonMark(allText(result));
    expect(text).toContain('aTYR PHARMA INC (CIK 0001339970)');
    expect(text).toContain('002120202');
  });
});

describe('findHoldersTool — a fund’s row the description words another way (#350)', () => {
  beforeEach(() => {
    tickerFile = EXTENDED_TICKER_FILE;
    files = { '202503b': FTD_2025_03, '202309b': FTD_2023_09 };
  });

  it.each(['FIG', '0001579878'])('searches %s by name, not as the fund’s CUSIP', async (issuer) => {
    const result = await holders({ issuer, quarter: '2025-Q1' });

    expect(searched()).toEqual(['"Figma, Inc."']);
    const notice = `SEC's fails-to-deliver data for 2025-03 lists FIG as SIMPLIFY EXCHANGE TRADED FDS S (CUSIP 82889N715, settled 2025-03-31), which appears to be an unrelated fund or trust rather than this issuer. ${NAME_MATCH}`;
    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'Figma, Inc.',
      search_mode: 'name',
      notice,
    });
    expect(readCommonMark(allText(result))).toContain(notice);
  });

  it('searches a fund’s own ticker as the fund, naming no issuer the record cannot settle', async () => {
    const result = await holders({ issuer: 'HARD', quarter: '2023-Q3' });

    expect(result.isError).toBeFalsy();
    expect(searched()).toEqual(['82889N566']);
    const structured = bag(result.structuredContent);
    expect(structured).toMatchObject({ search_mode: 'cusip', search_key: '82889N566' });
    expect(structured.resolved_issuer_name).toBeUndefined();
    expect(structured.resolved_issuer_cik).toBeUndefined();
    const text = readCommonMark(allText(result));
    expect(text).not.toContain('Resolved issuer');
    expect(structured.resolvedAs).toContain(
      'HARD read as CUSIP 82889N566 (SIMPLIFY EXCHANGE TRADED FDS C) from SEC fails-to-deliver data settled 2023-09-29; it is a fund none of the companies named here issued, and its issuer is not identified',
    );
    expect(text).toContain(String(structured.resolvedAs));
  });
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

/** The names come from the committed former-ticker asset (#352). */
describe('findHoldersTool — a name SEC’s ticker file used to list (#352)', () => {
  const NO_TICKER = `SEC's ticker file lists no ticker for this issuer. ${NAME_MATCH}`;

  it('searches a delisted company by its name, on both surfaces', async () => {
    const result = await holders({ issuer: 'Twitter', quarter: '2022-Q1' });

    const reading =
      "'Twitter' read as TWITTER, INC. (CIK 0001418091), listed in SEC's ticker file as late as 2023-02";
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'TWITTER, INC.',
      resolved_issuer_cik: '0001418091',
      search_mode: 'name',
      search_key: '"TWITTER, INC."',
      holders_in_quarter: 1,
      resolvedAs: reading,
      notice: NO_TICKER,
    });
    expect(searched()).toEqual(['"TWITTER, INC."']);
    expect(filesRead()).toEqual([]);
    const text = readCommonMark(allText(result));
    expect(text).toContain('Resolved issuer: TWITTER, INC. (CIK 0001418091)');
    expect(text).toContain(reading);
    expect(text).toContain(NO_TICKER);
  });

  it.each([
    // SEC's ticker file listed CIK 0000055067 as KELLOGG CO through 2023-10, then as KELLANOVA.
    ['Kellogg', '2022-Q1', 'KELLOGG CO'],
    ['Kellanova', '2022-Q1', 'KELLOGG CO'],
    ['Kellogg', '2025-Q3', 'KELLANOVA'],
    // Past the last capture listing it, the last name.
    ['Kellogg', '2026-Q3', 'KELLANOVA'],
  ])('searches %s in %s by the name listed then, %s', async (issuer, quarter, name) => {
    const result = await holders({ issuer, quarter });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'KELLANOVA',
      resolved_issuer_cik: '0000055067',
      search_key: `"${name}"`,
    });
    expect(searched()).toEqual([`"${name}"`]);
  });

  it.each([
    // The two CIKs an ambiguous `Bed Bath & Beyond` and a `Kellogg` answer print.
    ['0000886158', '2022-Q2', 'BED BATH & BEYOND INC', 'BED BATH & BEYOND INC'],
    ['55067', '2022-Q1', 'KELLANOVA', 'KELLOGG CO'],
  ])(
    'searches CIK %s, listed no more, in %s by its listed name',
    async (issuer, quarter, name, phrase) => {
      const result = await holders({ issuer, quarter });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_name: name,
        resolved_issuer_cik: issuer.padStart(10, '0'),
        search_mode: 'name',
        search_key: `"${phrase}"`,
        notice: NO_TICKER,
      });
    },
  );

  it('leaves the tag off the name searched', async () => {
    const result = await holders({ issuer: 'Aetna', quarter: '2018-Q1' });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'AETNA INC /PA/',
      search_key: '"AETNA INC"',
    });
  });

  describe('for a company listed under another name now', () => {
    beforeEach(() => {
      tickerFile = JSON.stringify({
        ...(JSON.parse(TICKER_FILE) as Record<string, unknown>),
        '900': { cik_str: 1409970, ticker: 'HAPN', title: 'Happen, Inc.' },
        '901': { cik_str: 1409970, ticker: 'HAPN-PA', title: 'Happen, Inc.' },
      });
      files = {
        '202609b': zipped(
          [
            FTD_HEADER,
            '20260928|41137A105|HAPN|1200|HAPPEN INC COM|21.10',
            '20260928|41137A204|HAPNPRA|1200|HAPPEN INC PFD SER A|25.10',
          ].join('\n'),
        ),
      };
    });

    it('searches its current ticker’s CUSIP and names its other securities', async () => {
      const result = await holders({ issuer: 'LendingClub', quarter: '2026-Q3' });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_name: 'Happen, Inc.',
        search_mode: 'cusip',
        search_key: '41137A105',
        resolvedAs:
          "'LendingClub' read as Happen, Inc. (HAPN, CIK 0001409970), listed as LendingClub Corp in SEC's ticker file as late as 2026-04; HAPN read as CUSIP 41137A105 (HAPPEN INC COM) from SEC fails-to-deliver data settled 2026-09-28",
        notice:
          "The issuer's other securities in SEC's data, by CUSIP: HAPN-PA (41137A204). Pass one as issuer or cusip to search it.",
      });
    });

    it.each([
      ['2025-Q1', 'LendingClub Corp'],
      ['2026-Q2', 'Happen, Inc.'],
    ])('searches the name listed in %s when no file gives a CUSIP', async (quarter, name) => {
      const result = await holders({ issuer: 'LendingClub', quarter });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_name: 'Happen, Inc.',
        search_mode: 'name',
        search_key: `"${name}"`,
      });
    });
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
