/**
 * @fileoverview `secedgar_find_holders` without a `cusip` (#329): the issuer's ticker is mapped
 * to the CUSIP SEC's fails-to-deliver files list it under in the last month of the quarter
 * searched, and the issuer's name is searched, with a notice, when they give none. Runs the real
 * `EdgarApiService` over a stubbed `fetch`: the two September 2026 files and the ticker file are
 * rows cut from SEC's own (`tests/fixtures/fails-to-deliver/`), zipped here as SEC serves them,
 * and the 13D and 13G filings on a CUSIP are cut from EDGAR full-text search's answers
 * (`tests/fixtures/ownership-schedules.json`). Which ticker is looked up is tabled in
 * `tests/services/edgar/issuer-cusip.test.ts`, whose security a row is in `cusip-issuer.test.ts`,
 * and the load itself in `edgar-api-service.fails-to-deliver.test.ts`.
 * @module tests/mcp-server/tools/definitions/find-holders.cusip
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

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
import type { CallScope } from '@/services/edgar/call-scope.js';
import {
  disposeEdgarApiService,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';
import { allText, bag, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../fixtures/fails-to-deliver/${name}`, import.meta.url), 'utf8');

const TICKER_FILE = fixture('company_tickers.json');
/** CUSIP → the 13D and 13G filings recorded on it, as accession, date, form, CIKs, and names. */
const SCHEDULES = new Map(
  Object.entries(
    JSON.parse(
      readFileSync(new URL('../../../fixtures/ownership-schedules.json', import.meta.url), 'utf8'),
    ) as Record<string, [string, string, string, string[], string[]][]>,
  ),
);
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

/** A file's answer: its bytes, a page, a bare status, `'silent'`, or a custom responder. */
type FileAnswer =
  | Uint8Array<ArrayBuffer>
  | string
  | number
  | ((signal?: AbortSignal | null) => Response | Promise<Response>);

/** Every SEC request the stub answered, in order. */
let requested: string[];
/** What `company_tickers.json` returns for the current test. */
let tickerFile: string;
/** The rows of `company_tickers_mf.json`: CIK, series, class, and symbol. */
let funds: [number, string, string, string][];
/** What each fails-to-deliver file answers, by its month and half; any other answers 404. */
let files: Record<string, FileAnswer>;
/** Override the directory page to distinguish an outage from confirmed absence. */
let linksPage: FileAnswer | undefined;
/** The documents each full-text query matches; any other query matches one. */
let totals: Record<string, number>;
/** What a search for the 13D and 13G filings on a CUSIP answers: those recorded, or a failure. */
let schedules: 'recorded' | 'silent' | number;
/** Per-test 13D/13G rows keyed by CUSIP, merged ahead of the recorded fixture. */
let extraSchedules: Record<string, [string, string, string, string[], string[]][]>;
/** CIK → the date of its first registration or periodic report, or how the search for one fails. */
let reports: Record<string, string> | 'silent' | number;
/** How many searches for a first report answer 500 before `reports` answers. */
let reportFailures: number;

function answerFile(answer: FileAnswer, signal?: AbortSignal | null): Response | Promise<Response> {
  if (typeof answer === 'function') return answer(signal);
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

/** Whether a full-text search is for the 13D and 13G filings on a CUSIP, not for its holders. */
const isScheduleSearch = (url: URL) => url.searchParams.get('forms')?.includes('13G') ?? false;

function scheduleAnswer(url: URL): Response {
  const cusip = url.searchParams.get('q') ?? '';
  const hits = (extraSchedules[cusip] ?? SCHEDULES.get(cusip) ?? []).map(
    ([adsh, file_date, form, ciks, display_names]) => ({
      _id: `${adsh}:cover.htm`,
      _source: { adsh, ciks, display_names, file_date, form },
    }),
  );
  return Response.json({ hits: { hits, total: { value: hits.length, relation: 'eq' } } });
}

/** Whether a full-text search is for a company's registrations and periodic reports. */
const isReportSearch = (url: URL) => url.searchParams.get('forms')?.includes('10-K') ?? false;

function reportAnswer(url: URL, first: Record<string, string>): Response {
  const filed = first[url.searchParams.get('ciks') ?? ''];
  const value = filed !== undefined && filed <= (url.searchParams.get('enddt') ?? '') ? 1 : 0;
  return Response.json({ hits: { hits: [], total: { value, relation: 'eq' } } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  requested = [];
  tickerFile = TICKER_FILE;
  funds = [
    [36405, 'S000002839', 'C000092055', 'VOO'],
    [1810747, 'S000079963', 'C000241460', 'HARD'],
  ];
  totals = {};
  schedules = 'recorded';
  extraSchedules = {};
  reports = {};
  reportFailures = 0;
  files = { '202609a': FIRST_HALF, '202609b': SECOND_HALF };
  linksPage = undefined;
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
          data: funds,
        });
      }
      const half = /\/files\/data\/fails-deliver-data\/cnsfails(\w+)\.zip$/.exec(url.pathname)?.[1];
      if (half) return answerFile(files[half] ?? 404, init?.signal);
      if (url.pathname === '/data-research/sec-markets-data/fails-deliver-data') {
        if (linksPage !== undefined) return answerFile(linksPage, init?.signal);
        const listed = Object.keys(files).filter((key) => files[key] !== 404);
        return new Response(
          [...listed, '200907a']
            .map((key) => `<a href="/files/data/fails-deliver-data/cnsfails${key}.zip">File</a>`)
            .join(''),
        );
      }
      if (url.hostname === 'efts.sec.gov' && isScheduleSearch(url)) {
        return schedules === 'recorded' ? scheduleAnswer(url) : answerFile(schedules, init?.signal);
      }
      if (url.hostname === 'efts.sec.gov' && isReportSearch(url)) {
        if (reportFailures > 0) {
          reportFailures--;
          return answerFile(500);
        }
        return typeof reports === 'object'
          ? reportAnswer(url, reports)
          : answerFile(reports, init?.signal);
      }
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
const fullTextSearches = (sentFor: (url: URL) => boolean) =>
  requested
    .map((input) => new URL(input))
    .filter((url) => url.hostname === 'efts.sec.gov' && sentFor(url));
/** The full-text queries sent for holders. */
const searched = () =>
  fullTextSearches((url) => !isScheduleSearch(url) && !isReportSearch(url)).map(
    (url) => url.searchParams.get('q') ?? '',
  );
/** The CUSIPs whose 13D and 13G filings were searched for. */
const checked = () => fullTextSearches(isScheduleSearch).map((url) => url.searchParams.get('q'));
/** The companies whose registrations and periodic reports were searched for, and by what date. */
const reportsRead = () =>
  fullTextSearches(isReportSearch).map(({ searchParams }) => [
    searchParams.get('ciks'),
    searchParams.get('enddt'),
  ]);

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
        "SUPN was earlier the ticker of SUPERNUS PHARMACEUTICALS, INC. (CIK 0001356576) as late as 2026-11 in SEC's ticker file; SUPN read as CUSIP 868459108 (SUPERNUS PHARMACEUTICALS INC C) from SEC fails-to-deliver data settled 2026-09-25; that description names SUPERNUS PHARMACEUTICALS, INC. (CIK 0001356576), which had the ticker before, not Supernus, Inc. (CIK 0001625297), the company the ticker is read as now",
    });
  });

  it.each(['1625297', 'Supernus, Inc.'])(
    'never searches its CUSIP for the company listed under it now: %s',
    async (issuer) => {
      const result = await holders({ issuer });

      expect(checked()).toEqual(['868459108']);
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

  it.each(['0001805526', 'DeFi Development Corp.'])(
    'falls back to name search for %s in 2020-Q2 and names the ETF description and CUSIP on both surfaces',
    async (issuer) => {
      const result = await holders({ issuer, quarter: '2020-Q2' });

      expect(result.isError).toBeFalsy();
      // CIK 0001805526 was listed as Janover Inc. in SEC's ticker file through 2025-04 (#354, #356).
      expect(searched()).toEqual(['"Janover Inc."']);
      const expectedNotice = `SEC's fails-to-deliver data for 2020-06 lists CHAD as DIREXION SHS ETF TR DAILY CSI (CUSIP 25459Y116, settled 2020-06-25), which does not name this issuer. ${NAME_MATCH}`;
      expect(result.structuredContent).toMatchObject({
        resolved_issuer_name: 'DeFi Development Corp.',
        resolved_issuer_cik: '0001805526',
        search_mode: 'name',
        search_key: '"Janover Inc."',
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

  it('searches CIK 0001640147 by name when SEC describes the row as the ticker’s former holder', async () => {
    const result = await holders({ issuer: '0001640147', quarter: '2017-Q2' });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_cik: '0001640147',
      resolved_issuer_name: 'Snowflake Inc.',
      search_mode: 'name',
      search_key: '"Snowflake Inc."',
    });
    const holder = "SEC's ticker file listed SNOW for Intrawest Resorts Holdings, Inc.";
    expect(String(bag(result.structuredContent).notice)).toContain(holder);
    expect(readCommonMark(allText(result))).toContain(holder);
  });

  it.each([
    ['SPY', '78462F103', '0000884394'],
    ['VOO', '922908363', '0000036405'],
  ])(
    'keeps ETF ticker %s in cusip mode for 2020-Q2, its issuer named by description or CIK',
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

  // A description that names nobody on record is a bank's note as often as another company's fund.
  it.each([
    [
      'CHAD',
      '25459Y116',
      'DIREXION SHS ETF TR DAILY CSI',
      '2020-06-25',
      'DeFi Development Corp. (CIK 0001805526, the company it is read as now) or CHAD THERAPEUTICS INC (CIK 0000713492, listed under it as late as 2020-05)',
    ],
    [
      'FNGD',
      '063679864',
      'MICROSECTORS FANG+ INDEX -3X I',
      '2020-06-30',
      'BANK OF MONTREAL /CAN/ (CIK 0000927971, the company it is read as now)',
    ],
  ])(
    'searches what %s was in 2020-Q2 and gives no issuer when nothing names one',
    async (issuer, cusip, description, settled, company) => {
      const result = await holders({ issuer, quarter: '2020-Q2' });

      expect(searched()).toEqual([cusip]);
      const structured = bag(result.structuredContent);
      expect(structured).toMatchObject({ search_mode: 'cusip', search_key: cusip });
      expect(structured.resolved_issuer_cik).toBeUndefined();
      const notice = `SEC describes CUSIP ${cusip}, which ${issuer} had on ${settled}, as ${description}. That does not name ${company}, and no SCHEDULE 13D or 13G filing settles its issuer. These may be another company's holders, so no issuer is given.`;
      const text = readCommonMark(allText(result));
      expect(text).toContain(notice);
      expect(text).not.toContain('Resolved issuer');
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

  it('searches Figma’s CIK by name, not as the CUSIP of the fund that had its ticker', async () => {
    const result = await holders({ issuer: '0001579878', quarter: '2025-Q1' });

    expect(searched()).toEqual(['"Figma, Inc."']);
    const notice = `SEC's fails-to-deliver data for 2025-03 lists FIG as SIMPLIFY EXCHANGE TRADED FDS S (CUSIP 82889N715, settled 2025-03-31), which does not name this issuer. ${NAME_MATCH}`;
    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'Figma, Inc.',
      search_mode: 'name',
      notice,
    });
    expect(readCommonMark(allText(result))).toContain(notice);
  });

  it('names the fund’s registrant for its own ticker, once an operating company’s', async () => {
    const result = await holders({ issuer: 'HARD', quarter: '2023-Q3' });

    expect(searched()).toEqual(['82889N566']);
    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'Simplify Exchange Traded Funds',
      resolved_issuer_cik: '0001810747',
      search_mode: 'cusip',
    });
    expect(readCommonMark(allText(result))).toContain(
      'Resolved issuer: Simplify Exchange Traded Funds (CIK 0001810747)',
    );
  });
});

/**
 * Rows (their quantity and price aside) and filings as SEC served them, for tickers whose company
 * changed (#354, #357), and for companies whose ticker did (#356).
 */
describe('findHoldersTool — the 13D and 13G filings on a CUSIP name its issuer', () => {
  const FTD_ROWS: Record<string, string[]> = {
    '201709b': ['20170928|G28195124|EAGL|100|DOUBLE EAGLE ACQUISITION CORP|10.00'],
    '201806a': ['20180606|95709T100|WR|100|WESTAR ENERGY INC|10.00'],
    '201812b': [
      '20181231|042873109|ASNS|100|ARSANIS INC COM USA|10.00',
      '20181231|96812T102|WRD|100|WILDHORSE RESOURCE DEV CORP CO|10.00',
      '20181231|254687106|DIS|100|WALT DISNEY CO-DISNEY COMMON|10.00',
      '20181226|46261V306|IPAS|100|IPASS INC|10.00',
      '20181231|86881Y108|SURG|100|SURGE HLDGS INC|10.00',
    ],
    '201909a': ['20190913|761402106|REVB|100|REVERE BK LAUREL MD COM|10.00'],
    '202006b': [
      '20200630|524901105|LM|100|LEGG MASON INC|10.00',
      '20200619|524901501|LMHA|100|LEGG MASON INC JR SUB NT|10.00',
      '20200630|524901600|LMHB|100|LEGG MASON INC 5.45 JR SUB NT|10.00',
      '20200630|97717W786|DOO|100|WISDOMTREE TR INTL DIVID EX FI|10.00',
    ],
    '202109b': ['20210930|06746P480|JJN|100|BARCLAYS BK PLC IPATH SER B BL|10.00'],
    '202112b': [
      '20211230|30303M102|FB|100|META PLATFORMS, INC. CLASS A C|10.00',
      '20211231|53656F417|META|100|LISTED FDS TR ROUNDHILL BALL M|10.00',
    ],
    '202203b': ['20220330|90184L102|TWTR|100|TWITTER INC COM STK (DE)|10.00'],
    '202206b': [
      '20220629|33733E856|IGLD|100|FIRST TR CBOE VEST GOLD STRATE|10.00',
      '20220628|690370101|OSTK|100|OVERSTOCK COM INC DEL|10.00',
      '20220630|075896100|BBBY|100|BED BATH & BEYOND INC|10.00',
      '20220615|G1792A100|BPAC|100|BULLPEN PARLAY ACQUISITION CO|10.00',
      '20220630|254687106|DIS|100|WALT DISNEY CO-DISNEY COMMON|10.00',
    ],
    '202309b': ['20230929|66538F157|GGM|100|NORTHERN LTS FD TR II GGM MACR|10.00'],
    '202406b': [
      '20240612|81947T201|SHPW|100|SHAPEWAYS HLDGS INC COM NEW (D|10.00',
      '20240626|81947T110|SHPWW|100|SHAPEWAYS HLDGS INC WT EXP 09/|10.00',
    ],
    '202603b': ['20260331|77926X494|GLDW|100|ROUNDHILL ETF TR GOLD WEEKLYPA|10.00'],
    // The newest file: what the companies' tickers of now are.
    '202611b': [
      '20261123|00503R508|ASNS|100|ACTELIS NETWORKS INC COM PAR $|10.00',
      '20261130|950915108|WRD|100|WERIDE INC ADS (CYM)|10.00',
      '20261118|76135L887|REVB|100|REVELATION BIOSCIENCES INC COM|10.00',
      '20261130|254687106|DIS|100|WALT DISNEY CO-DISNEY COMMON|10.00',
      '20261130|30303M102|META|100|META PLATFORMS, INC. CLASS A C|10.00',
      '20261124|05577W200|DOO|100|BRP INC COM SHS SUB VTG (CDA)|10.00',
      '20261127|690370101|NXH|100|NEIGHBORHOOD INTELLIGENCE, INC|10.00',
    ],
  };
  const LISTED: [number, string, string][] = [
    [1141284, 'ASNS', 'ACTELIS NETWORKS INC'],
    [1867729, 'WRD', 'WeRide Inc.'],
    [1810560, 'REVB', 'REVELATION BIOSCIENCES, INC.'],
    [1744489, 'DIS', 'Walt Disney Co'],
    [1326801, 'META', 'Meta Platforms, Inc.'],
    [2064177, 'BPAC', 'Blueport Acquisition Ltd'],
    [1748797, 'DOO', 'BRP Inc.'],
    [1130713, 'NXH', 'NEIGHBORHOOD INTELLIGENCE, INC.'],
    [312070, 'ATMP', 'BARCLAYS BANK PLC'],
    [1392694, 'SURG', 'SurgePays, Inc.'],
  ];
  /** Registrants of the funds listed under these tickers today; the series and classes are made up. */
  const FUNDS: [number, string, string, string][] = [
    [1969674, 'S000081400', 'C000245000', 'EAGL'],
    [2078265, 'S000081401', 'C000245001', 'WR'],
    [1329377, 'S000081402', 'C000245002', 'IGLD'],
    [1976517, 'S000081403', 'C000245003', 'GLDW'],
    [1518042, 'S000081404', 'C000245004', 'GGM'],
  ];

  beforeEach(() => {
    tickerFile = JSON.stringify(
      Object.fromEntries(
        LISTED.map(([cik_str, ticker, title], i) => [i, { cik_str, ticker, title }]),
      ),
    );
    funds = FUNDS;
    files = Object.fromEntries(
      Object.entries(FTD_ROWS).map(([half, rows]) => [
        half,
        zipped([FTD_HEADER, ...rows].join('\n')),
      ]),
    );
  });

  it.each([
    ['ASNS', '2018-Q4', '042873109', 'Arsanis, Inc.', '0001501697'],
    ['WRD', '2018-Q4', '96812T102', 'WildHorse Resource Development Corp', '0001681714'],
    ['EAGL', '2017-Q3', 'G28195124', 'Double Eagle Acquisition Corp.', '0001647088'],
    ['WR', '2018-Q2', '95709T100', 'WESTAR ENERGY INC /KS', '0000054507'],
    ['IGLD', '2022-Q2', '33733E856', 'FIRST TRUST EXCHANGE-TRADED FUND', '0001329377'],
    ['BPAC', '2022-Q2', 'G1792A100', 'Bullpen Parlay Acquisition Co', '0001856724'],
    // Three of its four filings list the filer first.
    ['DOO', '2020-Q2', '97717W786', 'WisdomTree Trust', '0001350487'],
    // The filings with a mistyped CUSIP name Maptelligent.
    ['TWTR', '2022-Q1', '90184L102', 'TWITTER, INC.', '0001418091'],
    // Walt Disney's second CIK took the ticker in 2019, and the schedules after it.
    ['DIS', '2018-Q4', '254687106', 'WALT DISNEY CO/', '0001001039'],
    ['DIS', '2022-Q2', '254687106', 'Walt Disney Co', '0001744489'],
  ])('%s in %s is CUSIP %s, issued by %s', async (issuer, quarter, cusip, name, cik) => {
    const result = await holders({ issuer, quarter });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: name,
      resolved_issuer_cik: cik,
      search_mode: 'cusip',
      search_key: cusip,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(checked()).toEqual([cusip]);
    expect(searched()).toEqual([cusip]);
  });

  it('says in the reading that the company is not the ticker’s now', async () => {
    const result = await holders({ issuer: 'ASNS', quarter: '2018-Q4' });

    const reading =
      'ASNS read as CUSIP 042873109 (ARSANIS INC COM USA) from SEC fails-to-deliver data settled 2018-12-31; SCHEDULE 13D and 13G filings on that CUSIP name its issuer as Arsanis, Inc. (CIK 0001501697), not ACTELIS NETWORKS INC (CIK 0001141284), the company the ticker is read as now';
    expect(bag(result.structuredContent).resolvedAs).toBe(reading);
    expect(readCommonMark(allText(result))).toContain(reading);
  });

  it.each([
    ['ASNS’s company', '0001141284', '2018-Q4', '"ACTELIS NETWORKS INC"', 'Arsanis, Inc.'],
    ['WRD’s company', 'WeRide Inc.', '2018-Q4', '"WeRide Inc."', 'WildHorse Resource Development'],
    ['BPAC’s company', '0002064177', '2022-Q2', '"Blueport Acquisition Ltd"', 'Bullpen Parlay'],
  ])(
    'never searches for %s (%s) what its ticker was in %s',
    async (_label, issuer, quarter, phrase, other) => {
      const result = await holders({ issuer, quarter });

      expect(searched()).toEqual([phrase]);
      expect(result.structuredContent).toMatchObject({ search_mode: 'name', search_key: phrase });
      const notice = String(bag(result.structuredContent).notice);
      expect(notice).toContain(`SCHEDULE 13D and 13G filings name ${other}`);
      expect(notice).toContain(NAME_MATCH);
    },
  );

  it('keeps a CIK that shares its CUSIP with its predecessor', async () => {
    const result = await holders({ issuer: '0001744489', quarter: '2018-Q4' });

    expect(result.structuredContent).toMatchObject({
      resolved_issuer_name: 'Walt Disney Co',
      resolved_issuer_cik: '0001744489',
      search_mode: 'cusip',
      search_key: '254687106',
    });
  });

  describe('when no filing is on the CUSIP', () => {
    it.each([
      ['IPAS', '2018-Q4', '46261V306', 'IPASS INC', '0001053374'],
      ['JJN', '2021-Q3', '06746P480', 'BARCLAYS BANK PLC', '0000312070'],
    ])(
      'keeps the company SEC’s description names for %s',
      async (issuer, quarter, cusip, name, cik) => {
        const result = await holders({ issuer, quarter });

        expect(result.structuredContent).toMatchObject({
          resolved_issuer_name: name,
          resolved_issuer_cik: cik,
          search_key: cusip,
        });
        expect(result.structuredContent).not.toHaveProperty('notice');
      },
    );

    // SurgePays was Surge Holdings until 2020, a name on record for it.
    it('reads SEC’s description by a company’s former names too', async () => {
      const result = await holders({ issuer: 'SURG', quarter: '2018-Q4' });

      expect(result.structuredContent).toMatchObject({ resolved_issuer_cik: '0001392694' });
      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it.each([
      ['GLDW', '2026-Q1', '77926X494', 'World Gold Trust (CIK 0001618181,'],
      ['GGM', '2023-Q3', '66538F157', 'Guggenheim Credit Allocation Fund (CIK 0001551949,'],
      ['REVB', '2019-Q3', '761402106', 'REVELATION BIOSCIENCES, INC. (CIK 0001810560,'],
    ])('names no issuer for %s in %s, and says why', async (issuer, quarter, cusip, company) => {
      const result = await holders({ issuer, quarter });

      const structured = bag(result.structuredContent);
      expect(structured).toMatchObject({ search_mode: 'cusip', search_key: cusip });
      expect(structured.resolved_issuer_name).toBeUndefined();
      expect(structured.resolved_issuer_cik).toBeUndefined();
      expect(String(structured.resolvedAs)).toContain('; its issuer is not identified');
      const text = readCommonMark(allText(result));
      expect(text).toContain(`That does not name ${company}`);
      expect(text).toContain('so no issuer is given.');
    });
  });

  describe('for a company whose ticker changed (#356)', () => {
    it.each([
      // NXH now. BBBY, a later ticker of its own, was Bed Bath & Beyond's then.
      ['Overstock.com', '2022-Q2', '690370101', '0001130713', ['690370101', '075896100']],
      ['NXH', '2022-Q2', '690370101', '0001130713', ['690370101', '075896100']],
      ['0001130713', '2022-Q2', '690370101', '0001130713', ['690370101', '075896100']],
      ['Twitter', '2022-Q1', '90184L102', '0001418091', ['90184L102']],
      // LMHA and LMHB are its notes.
      ['0000704051', '2020-Q2', '524901105', '0000704051', ['524901105']],
      // META was Roundhill's fund that quarter.
      ['Meta Platforms', '2021-Q4', '30303M102', '0001326801', ['53656F417', '30303M102']],
      // Four filings are on its warrants, SHPWW, and one on its stock.
      ['0001784851', '2024-Q2', '81947T201', '0001784851', ['81947T201']],
    ])('%s in %s is searched by CUSIP %s', async (issuer, quarter, cusip, cik, read) => {
      const result = await holders({ issuer, quarter });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_cik: cik,
        search_mode: 'cusip',
        search_key: cusip,
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(checked()).toEqual(read);
      expect(searched()).toEqual([cusip]);
    });

    it('names the ticker the company had then', async () => {
      const result = await holders({ issuer: 'NXH', quarter: '2022-Q2' });

      const reading =
        'OSTK, the ticker it had in 2022-06, read as CUSIP 690370101 (OVERSTOCK COM INC DEL) from SEC fails-to-deliver data settled 2022-06-28';
      expect(bag(result.structuredContent)).toMatchObject({
        resolved_issuer_name: 'NEIGHBORHOOD INTELLIGENCE, INC.',
        resolvedAs: reading,
      });
      expect(readCommonMark(allText(result))).toContain(reading);
    });

    it('keeps the name search when no filing names the company on the CUSIP, and gives the CUSIP', async () => {
      const result = await holders({ issuer: '0001053374', quarter: '2018-Q4' });

      expect(searched()).toEqual(['"IPASS INC"']);
      expect(bag(result.structuredContent).notice).toBe(
        `SEC's fails-to-deliver data for 2018-12 lists IPAS, a former ticker of this issuer, as IPASS INC (CUSIP 46261V306), but no SCHEDULE 13D or 13G filing read names the issuer on it. ${NAME_MATCH}`,
      );
    });

    it('preserves own miss and searches former listed name when only a later-adopted recycled ticker appears in FTD (#356)', async () => {
      // Drop OSTK from 2022-06 FTD so only BBBY (which belonged to 0000886158 then) is present.
      files['202206b'] = zipped(
        [FTD_HEADER, '20220630|075896100|BBBY|100|BED BATH & BEYOND INC|10.00'].join('\n'),
      );
      const result = await holders({ issuer: '0001130713', quarter: '2022-Q2' });

      expect(searched()).toEqual(['"OVERSTOCK.COM, INC"']);
      const notice = String(bag(result.structuredContent).notice);
      expect(notice).not.toContain('BBBY');
      expect(notice).toContain(
        'The one fails-to-deliver file SEC serves for 2022-06 does not list NXH.',
      );
      expect(readCommonMark(allText(result))).toContain('"OVERSTOCK.COM, INC"');
    });

    it('uses formerListedNameIn on name fallback for a currently listed renamed issuer (#354, #356)', async () => {
      tickerFile = JSON.stringify({
        ...(JSON.parse(tickerFile) as Record<string, unknown>),
        '99': { cik_str: 1174891, ticker: 'TVLT', title: 'TerraVolt Holdings, Inc.' },
      });
      files = {};
      const result = await holders({ issuer: '0001174891', quarter: '2023-Q3' });

      expect(searched()).toEqual(['"CalEthos, Inc."']);
      expect(result.structuredContent).toMatchObject({
        resolved_issuer_cik: '0001174891',
        resolved_issuer_name: 'TerraVolt Holdings, Inc.',
        search_mode: 'name',
        search_key: '"CalEthos, Inc."',
      });
      expect(readCommonMark(allText(result))).toContain('"CalEthos, Inc."');
    });
  });

  describe('when the search for the filings fails', () => {
    const UNCHECKED =
      "The search for the SCHEDULE 13D and 13G filings that name a CUSIP's issuer failed, so the issuer was not checked against them: this answer rests on SEC's ticker file and fails-to-deliver descriptions. Retry to have it checked.";

    it.each([
      // Described as the ticker's company, and as neither company on record for it.
      ['TWTR', '2022-Q1', '90184L102', '0001418091'],
      ['WRD', '2018-Q4', '96812T102', undefined],
    ])(
      'still returns the holders of %s in %s with a single side-read attempt, and says so (#354)',
      async (issuer, quarter, cusip, cik) => {
        schedules = 500;
        const result = await holders({ issuer, quarter }, 200);

        const structured = bag(result.structuredContent);
        expect(structured).toMatchObject({ search_key: cusip, holders_in_quarter: 1 });
        expect(structured.resolved_issuer_cik).toBe(cik);
        // Single attempt only — never burns primary retry ladder on EFTS 5xx.
        expect(checked()).toEqual([cusip]);
        expect(String(structured.notice)).toContain(UNCHECKED);
        expect(String(structured.notice)).not.toContain('no SCHEDULE 13D or 13G filing settles');
        expect(readCommonMark(allText(result))).toContain(UNCHECKED);
      },
    );

    it('runs the 13D/13G issuer check under a sideRead + singleAttempt CallScope (#354)', async () => {
      const scopes: CallScope[] = [];
      const api = getEdgarApiService();
      const orig = api.searchFilings.bind(api);
      vi.spyOn(api, 'searchFilings').mockImplementation((params, scope) => {
        if (params.forms?.includes('SC 13G')) scopes.push(scope);
        return orig(params, scope);
      });

      const result = await holders({ issuer: 'ASNS', quarter: '2018-Q4' });

      expect(result.isError).toBeFalsy();
      expect(scopes).toHaveLength(1);
      expect(scopes[0]).toMatchObject({ sideRead: true, singleAttempt: true });
    });

    it('ends the call when the caller cancels during it', async () => {
      schedules = 'silent';
      const caller = new AbortController();
      const call = holders({ issuer: 'TWTR', quarter: '2022-Q1' }, 200, caller.signal);
      await vi.advanceTimersByTimeAsync(500);
      expect(checked()).toEqual(['90184L102']);
      caller.abort('client cancelled');

      expect((await call).structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      expect(searched()).toEqual([]);
    });
  });
});

/**
 * Companies SEC's description and the filings on a CUSIP both miss: EDGAR translates their names,
 * and files the schedules under an older registrant of theirs or none (#362). Rows, filings, and
 * the dates of first reports are SEC's own.
 */
describe('findHoldersTool — a listing the company still has settles its CUSIP (#362)', () => {
  const BBD = '059460303|BBD|100|BANCO BRADESCO ADS REP ONE PFD|10.00';
  const BBDO = '059460402|BBDO|100|BANCO BRADESCO SA|10.00';
  const SQM = '833635105|SQM|100|SOCIEDAD QUIMICA Y M CHILE ADS|10.00';
  const FMX = '344419106|FMX|100|FOMENTO ECONOMICO|10.00';
  const BCH = '059520106|BCH|100|BANCO DE CHILE ADS (REP 200 SH|10.00';
  const NVGS = 'Y62132108|NVGS|100|NAVIGATOR HOLDINGS LTD. ORDINA|10.00';
  const PBR = '71654V408|PBR|100|PETRO BRAS SA PETROBAS ADS (EA|10.00';
  const PBT = '714236106|PBT|100|PERMIAN BASIN RTY TR UNIT BEN|10.00';
  const BTA = '664925765|BTA|100|NORTHERN LTS FD TR II BEACON T|10.00';
  const file = (settled: string, ...rows: string[]) =>
    zipped([FTD_HEADER, ...rows.map((row) => `${settled}|${row}`)].join('\n'));
  /** The newest files SEC serves, two months after the default quarter's last. */
  const NEWEST = file(
    '20261125',
    ...[BBD, BBDO, SQM, FMX, BCH, NVGS, PBR, PBT, BTA],
    '20441B704|ELPC|100|COMPANHIA PARANAENSE DE ENERGI|10.00',
    '30303M102|META|100|META PLATFORMS, INC. CLASS A C|10.00',
    '76135L887|REVB|100|REVELATION BIOSCIENCES INC COM|10.00',
    '254687106|DIS|100|WALT DISNEY CO-DISNEY COMMON|10.00',
  );
  const COMPANIES: [number, string, string][] = [
    [1160330, 'BBD', 'BANK BRADESCO'],
    [1160330, 'BBDO', 'BANK BRADESCO'],
    [909037, 'SQM', 'CHEMICAL & MINING CO OF CHILE INC'],
    [1061736, 'FMX', 'MEXICAN ECONOMIC DEVELOPMENT INC'],
    [1161125, 'BCH', 'BANK OF CHILE'],
    [1041792, 'ELPC', 'ENERGY CO OF PARANA'],
    [2152859, 'NVGS', 'Navigator Gas plc'],
    [1119639, 'PBR', 'PETROBRAS - PETROLEO BRASILEIRO SA'],
    [2142855, 'PBT', 'PBT Land & Minerals, Inc.'],
    [1343793, 'BTA', 'BlackRock Long-Term Municipal Advantage Trust'],
    [1326801, 'META', 'Meta Platforms, Inc.'],
    [1810560, 'REVB', 'REVELATION BIOSCIENCES, INC.'],
    [1744489, 'DIS', 'Walt Disney Co'],
  ];
  const UNCOMPARED = (cusip: string, ticker: string, month: string, company: string, why: string) =>
    `Whether CUSIP ${cusip}, which ${ticker} had in ${month}, is ${company}'s could not be checked against the company's listing since: ${why}`;
  const UNCOMPARED_FILE_FAILED =
    "SEC's fails-to-deliver files for a later month could not be read. Retry to have it checked.";
  const UNCOMPARED_NOT_OUT =
    "SEC's fails-to-deliver files for a later month are not out yet; they take SEC a few weeks.";
  const UNCOMPARED_REPORTS =
    "the company's filings could not be searched. Retry to have it checked.";
  const UNCOMPARED_NO_FAILS = (symbols: string) =>
    `SEC's later fails-to-deliver files list no fails for ${symbols}.`;
  const UNCOMPARED_HALF_POSTED = (symbols: string) =>
    `SEC's newest fails-to-deliver month is only half posted, and no later file read lists fails for ${symbols}; the second half takes SEC a few weeks.`;

  beforeEach(() => {
    tickerFile = JSON.stringify(
      Object.fromEntries(
        COMPANIES.map(([cik_str, ticker, title], i) => [i, { cik_str, ticker, title }]),
      ),
    );
    funds = [];
    files = {
      '201812b': file('20181231', PBR, '254687106|DIS|100|WALT DISNEY CO-DISNEY COMMON|10.00'),
      '201909a': file('20190913', '761402106|REVB|100|REVERE BK LAUREL MD COM|10.00'),
      '202112b': file('20211231', '53656F417|META|100|LISTED FDS TR ROUNDHILL BALL M|10.00'),
      '202206b': file('20220630', '20441B605|ELP|100|COMPANHIA PARANAENSE DE ENERGI|10.00'),
      '202403b': file('20240328', PBT),
      '202609b': file('20260929', BBD, BBDO, SQM, FMX, BCH, NVGS, BTA),
      '202611b': NEWEST,
    };
    reports = {
      '0001160330': '2002-01-18',
      '0000909037': '2002-03-21',
      '0001061736': '2002-02-20',
      '0001161125': '2002-02-14',
      '0001041792': '2002-02-04',
      '0002152859': '2026-12-02',
      '0001119639': '2001-03-27',
      '0002142855': '2026-11-20',
      '0001343793': '2006-05-30',
      '0001326801': '2012-05-14',
      '0001810560': '2020-10-07',
      '0001744489': '2019-03-20',
    };
  });

  it.each([
    ['BBD', '0001160330', 'BANK BRADESCO', '059460303'],
    ['SQM', '0000909037', 'CHEMICAL & MINING CO OF CHILE INC', '833635105'],
    ['FMX', '0001061736', 'MEXICAN ECONOMIC DEVELOPMENT INC', '344419106'],
    ['BCH', '0001161125', 'BANK OF CHILE', '059520106'],
  ])(
    'searches %s and %s, %s, by CUSIP %s and credits the company',
    async (ticker, cik, name, cusip) => {
      for (const issuer of [ticker, cik, name]) {
        requested = [];
        const result = await holders({ issuer, quarter: '2026-Q3' });

        expect(result.isError).toBeFalsy();
        expect(searched()).toEqual([cusip]);
        const structured = bag(result.structuredContent);
        expect(structured).toMatchObject({
          resolved_issuer_name: name,
          resolved_issuer_cik: cik,
          search_mode: 'cusip',
          search_key: cusip,
        });
        expect(String(structured.resolvedAs)).not.toMatch(/not identified|name its issuer as/);
        expect(String(structured.notice)).not.toMatch(/another company's holders|by name instead/);
        expect(readCommonMark(allText(result))).toContain(`Resolved issuer: ${name} (CIK ${cik})`);
        expect(reportsRead()).toEqual([[cik, '2026-09-30']]);
      }
      // Each month's two files are read once for the three calls.
      const reads = vi.mocked(fetch).mock.calls.filter(([url]) => /cnsfails/.test(String(url)));
      expect(reads).toHaveLength(4);
    },
  );

  /** FMX has no row in SEC's own first half of November 2026, and one in the second. */
  describe('while only the first half of the newest month is out', () => {
    it.each(['FMX', '0001061736'])('compares %s with the month before it', async (issuer) => {
      files = {
        '202609b': file('20260929', FMX),
        '202610b': file('20261030', FMX),
        '202611a': file('20261113', BBD),
      };
      const result = await holders({ issuer, quarter: '2026-Q3' });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_cik: '0001061736',
        search_mode: 'cusip',
        search_key: '344419106',
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(readCommonMark(allText(result))).toContain('(CIK 0001061736)');
    });

    it('says the listing was not compared when no month since has a row', async () => {
      files = { '202609b': file('20260929', FMX), '202611a': file('20261113', BBD) };
      const result = await holders({ issuer: 'FMX', quarter: '2026-Q3' });

      const notice = UNCOMPARED(
        '344419106',
        'FMX',
        '2026-09',
        'MEXICAN ECONOMIC DEVELOPMENT INC (CIK 0001061736)',
        UNCOMPARED_HALF_POSTED('FMX'),
      );
      expect(bag(result.structuredContent).resolved_issuer_cik).not.toBe('0001061736');
      expect(String(bag(result.structuredContent).notice)).toContain(notice);
      expect(String(bag(result.structuredContent).notice)).not.toContain('Retry');
      expect(readCommonMark(allText(result))).toContain(notice);
      expect(reportsRead()).toEqual([]);
    });

    it('takes the ticker’s row under another number as an answer', async () => {
      files = {
        '202609b': file('20260929', FMX),
        '202610b': file('20261030', FMX),
        '202611a': file('20261113', '34441X100|FMX|100|SOMEONE ELSE INC|10.00'),
      };
      const result = await holders({ issuer: 'FMX', quarter: '2026-Q3' });

      expect(bag(result.structuredContent).resolved_issuer_cik).not.toBe('0001061736');
      expect(String(bag(result.structuredContent).notice)).not.toContain('could not be checked');
      expect(reportsRead()).toEqual([]);
    });
  });

  it('gives no issuer for a note SEC describes by another listed company’s name', async () => {
    const GLDI = '22542D233|GLDI|100|UBS AG ETRACS GOLD SHS CVD CAL|10.00';
    tickerFile = JSON.stringify({
      0: { cik_str: 1053092, ticker: 'GLDI', title: 'CREDIT SUISSE AG' },
      1: { cik_str: 1114446, ticker: 'AMUB', title: 'UBS AG' },
    });
    files = { '202609b': file('20260901', GLDI), '202611b': file('20261125', GLDI) };
    reports = { '0001053092': '2002-01-02' };
    const result = await holders({ issuer: 'GLDI', quarter: '2026-Q3' });

    expect(bag(result.structuredContent)).toMatchObject({ search_key: '22542D233' });
    expect(bag(result.structuredContent).resolved_issuer_cik).toBeUndefined();
    const why = 'as UBS AG ETRACS GOLD SHS CVD CAL. That does not name CREDIT SUISSE AG';
    expect(bag(result.structuredContent).notice).toContain(why);
    expect(readCommonMark(allText(result))).toContain(why);
  });

  it('names the issuer’s other securities by their shared issuer number', async () => {
    const result = await holders({ issuer: '0001160330', quarter: '2026-Q3' });

    const others =
      "The issuer's other securities in SEC's data, by CUSIP: BBDO (059460402). Pass one as issuer or cusip to search it.";
    expect(bag(result.structuredContent).notice).toBe(others);
    expect(readCommonMark(allText(result))).toContain(others);
  });

  it.each([
    // ELP, a former ticker, has the issuer number ELPC has now.
    ['ELP', '2022-Q2', '20441B605', 'ENERGY CO OF PARANA', '0001041792'],
    // The filings made by then name Petrobras' older registrant.
    ['PBR', '2018-Q4', '71654V408', 'PETROBRAS - PETROLEO BRASILEIRO SA', '0001119639'],
  ])(
    'credits %s in %s, typed, to the company that still has it',
    async (issuer, quarter, cusip, name, cik) => {
      const result = await holders({ issuer, quarter });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_name: name,
        resolved_issuer_cik: cik,
        search_key: cusip,
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
    },
  );

  it.each([
    // It had filed merger papers by September, and took the ticker over in December.
    ['NVGS', '2026-Q3', 'Y62132108', 'Navigator Holdings Ltd.', '0001581804'],
    ['PBT', '2024-Q1', '714236106', 'PERMIAN BASIN ROYALTY TRUST', '0000319654'],
    // The ticker file lists the older registrant for the ticker, so it is on record for it.
    ['DIS', '2018-Q4', '254687106', 'WALT DISNEY CO/', '0001001039'],
  ])(
    'keeps %s in %s with the registrant it had then',
    async (issuer, quarter, cusip, name, cik) => {
      const result = await holders({ issuer, quarter });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_name: name,
        resolved_issuer_cik: cik,
        search_key: cusip,
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
    },
  );

  it.each([
    ['REVB', '2019-Q3', '761402106'],
    ['META', '2021-Q4', '53656F417'],
    // SEC's ticker file still lists the BlackRock trust for a ticker another sponsor's fund has.
    ['BTA', '2026-Q3', '664925765'],
  ])('still names no issuer for %s in %s', async (issuer, quarter, cusip) => {
    const result = await holders({ issuer, quarter });

    const structured = bag(result.structuredContent);
    expect(structured).toMatchObject({ search_mode: 'cusip', search_key: cusip });
    expect(structured.resolved_issuer_cik).toBeUndefined();
    expect(String(structured.notice)).toContain('so no issuer is given.');
    expect(String(structured.notice)).not.toContain('could not be checked');
    expect(reportsRead()).toEqual([]);
  });

  it('never searches for a successor the CUSIP its predecessor had', async () => {
    const result = await holders({ issuer: '0002152859', quarter: '2026-Q3' });

    expect(searched()).toEqual(['"Navigator Gas plc"']);
    expect(String(bag(result.structuredContent).notice)).toContain(
      'SCHEDULE 13D and 13G filings name Navigator Holdings Ltd. (CIK 0001581804) as the issuer',
    );
    expect(reportsRead()).toEqual([['0002152859', '2026-09-30']]);
  });

  describe('when the later files or the company’s filings cannot be read', () => {
    it.each<[string, () => void, string]>([
      ['no later month is served', () => delete files['202611b'], UNCOMPARED_NOT_OUT],
      [
        'the later files fail',
        () => Object.assign(files, { '202611a': 503, '202611b': 503 }),
        UNCOMPARED_FILE_FAILED,
      ],
      ['the search for its filings fails', () => (reports = 500), UNCOMPARED_REPORTS],
    ])('keeps the answer it had and says so: %s', async (_label, fail, why) => {
      fail();
      const typed = bag(
        (await holders({ issuer: 'BBD', quarter: '2026-Q3' }, 5_000)).structuredContent,
      );
      expect(typed).toMatchObject({
        resolved_issuer_cik: '0001035683',
        search_key: '059460303',
        notice: UNCOMPARED('059460303', 'BBD', '2026-09', 'BANK BRADESCO (CIK 0001160330)', why),
      });

      const named = await holders({ issuer: '0001161125', quarter: '2026-Q3' }, 5_000);
      const notice = UNCOMPARED(
        '059520106',
        'BCH',
        '2026-09',
        'BANK OF CHILE (CIK 0001161125)',
        why,
      );
      expect(bag(named.structuredContent)).toMatchObject({ search_mode: 'name' });
      expect(String(bag(named.structuredContent).notice)).toContain(notice);
      expect(readCommonMark(allText(named))).toContain(notice);
    });

    it('reports Case A when an older later month fails after a newer whole month has no row (#365)', async () => {
      vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
      const withoutBch = file('20261125', BBD);
      files = {
        '202609b': file('20260929', BCH),
        '202611a': withoutBch,
        '202611b': withoutBch,
        '202610a': withoutBch,
        '202610b': 503,
      };
      const expected = UNCOMPARED(
        '059520106',
        'BCH',
        '2026-09',
        'BANK OF CHILE (CIK 0001161125)',
        UNCOMPARED_FILE_FAILED,
      );

      const byTicker = await holders({ issuer: 'BCH', quarter: '2026-Q3' });
      expect(bag(byTicker.structuredContent).resolved_issuer_cik).toBeUndefined();
      expect(String(bag(byTicker.structuredContent).notice)).toContain(expected);
      expect(readCommonMark(allText(byTicker))).toContain(expected);

      const byCik = await holders({ issuer: '0001161125', quarter: '2026-Q3' });
      expect(bag(byCik.structuredContent)).toMatchObject({ search_mode: 'name' });
      expect(String(bag(byCik.structuredContent).notice)).toContain(expected);
      expect(readCommonMark(allText(byCik))).toContain(expected);

      // Control: once 202610b succeeds with BCH (uncached because sideRead unread is not cached),
      // the check settles to BANK OF CHILE with no notice.
      files['202610b'] = file('20261030', BCH);
      const settled = await holders({ issuer: 'BCH', quarter: '2026-Q3' });
      expect(settled.structuredContent).toMatchObject({
        resolved_issuer_cik: '0001161125',
        resolved_issuer_name: 'BANK OF CHILE',
        search_key: '059520106',
      });
      expect(settled.structuredContent).not.toHaveProperty('notice');
    });

    it('reports Case B when the only later month posted is whole with no row for the ticker (#365)', async () => {
      vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));
      const withoutBch = file('20261030', BBD);
      files = {
        '202609b': file('20260929', BCH),
        '202610a': withoutBch,
        '202610b': withoutBch,
      };
      const expected = UNCOMPARED(
        '059520106',
        'BCH',
        '2026-09',
        'BANK OF CHILE (CIK 0001161125)',
        UNCOMPARED_NO_FAILS('BCH'),
      );

      const byCik = await holders({ issuer: '0001161125', quarter: '2026-Q3' });
      expect(bag(byCik.structuredContent)).toMatchObject({ search_mode: 'name' });
      expect(String(bag(byCik.structuredContent).notice)).toContain(expected);
      expect(String(bag(byCik.structuredContent).notice)).not.toContain('Retry');
      expect(readCommonMark(allText(byCik))).toContain(expected);

      const byTicker = await holders({ issuer: 'BCH', quarter: '2026-Q3' });
      expect(bag(byTicker.structuredContent).resolved_issuer_cik).toBeUndefined();
      expect(String(bag(byTicker.structuredContent).notice)).toContain(expected);
      expect(readCommonMark(allText(byTicker))).toContain(expected);
    });

    it('reports Case C when every later month is whole without the ticker (#365)', async () => {
      vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
      const withoutBch = file('20261125', BBD);
      files = {
        '202609b': file('20260929', BCH),
        '202611a': withoutBch,
        '202611b': withoutBch,
        '202610a': withoutBch,
        '202610b': withoutBch,
      };
      const expected = UNCOMPARED(
        '059520106',
        'BCH',
        '2026-09',
        'BANK OF CHILE (CIK 0001161125)',
        UNCOMPARED_NO_FAILS('BCH'),
      );

      const byTicker = await holders({ issuer: 'BCH', quarter: '2026-Q3' });
      expect(bag(byTicker.structuredContent).resolved_issuer_cik).toBeUndefined();
      expect(String(bag(byTicker.structuredContent).notice)).toContain(expected);
      expect(String(bag(byTicker.structuredContent).notice)).not.toContain('Retry');
      expect(readCommonMark(allText(byTicker))).toContain(expected);

      const byCik = await holders({ issuer: '0001161125', quarter: '2026-Q3' });
      expect(bag(byCik.structuredContent)).toMatchObject({ search_mode: 'name' });
      expect(String(bag(byCik.structuredContent).notice)).toContain(expected);
      expect(readCommonMark(allText(byCik))).toContain(expected);
    });

    it('names the speaking current ticker in the no-later-fails notice for a former ticker (#365)', async () => {
      vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
      const withoutElpc = file('20261125', BBD);
      files = {
        '202206b': file('20220630', '20441B605|ELP|100|COMPANHIA PARANAENSE DE ENERGI|10.00'),
        '202611a': withoutElpc,
        '202611b': withoutElpc,
        '202610a': withoutElpc,
        '202610b': withoutElpc,
        '202609a': withoutElpc,
        '202609b': withoutElpc,
      };
      const result = await holders({ issuer: 'ELP', quarter: '2022-Q2' });
      const expected = UNCOMPARED(
        '20441B605',
        'ELP',
        '2022-06',
        'ENERGY CO OF PARANA (CIK 0001041792)',
        UNCOMPARED_NO_FAILS('ELPC'),
      );
      expect(bag(result.structuredContent).resolved_issuer_cik).toBeUndefined();
      expect(String(bag(result.structuredContent).notice)).toContain(expected);
      expect(readCommonMark(allText(result))).toContain(expected);
    });

    it('reports file_failed rather than not_out when laterFails hits the 15 s check timeout (#365)', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const timer = new AbortController();
        setTimeout(() => timer.abort(new DOMException('timed out', 'TimeoutError')), ms);
        return timer.signal;
      });
      onTestFinished(() => timeout.mockRestore());
      // 202611 finishes at 8 s (under FAILS_WAIT_MS = 10 s, without BCH), then 202610 stalls so the
      // 15 s checkSignal aborts getFailsMonthAfter before 202610's own 10 s wait expires.
      const withoutBch = file('20261125', BBD);
      const delayedWithoutBch: FileAnswer = () =>
        new Promise((resolve) => setTimeout(() => resolve(new Response(withoutBch)), 8_000));
      files = {
        '202609b': file('20260929', BCH),
        '202611a': withoutBch,
        '202611b': delayedWithoutBch,
        '202610a': 'silent',
        '202610b': 'silent',
      };
      const result = await holders({ issuer: 'BCH', quarter: '2026-Q3' }, 15_300);
      const notice = String(bag(result.structuredContent).notice);
      expect(notice).toContain(UNCOMPARED_FILE_FAILED);
      expect(notice).not.toContain('not out yet');
      expect(readCommonMark(allText(result))).toContain(UNCOMPARED_FILE_FAILED);
    });

    // SEC fails about one of these searches in fifty, and the next attempt gets through.
    it.each([1, 2])('settles it when the search for its filings fails %i times', async (times) => {
      reportFailures = times;
      const result = await holders({ issuer: '0001061736', quarter: '2026-Q3' }, 5_000);

      expect(result.structuredContent).toMatchObject({
        search_mode: 'cusip',
        search_key: '344419106',
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(reportsRead()).toHaveLength(times + 1);
    });

    it('reads the month before when the newest is not out', async () => {
      files['202610a'] = NEWEST;
      delete files['202611b'];
      const result = await holders({ issuer: 'BBD', quarter: '2026-Q3' });

      expect(result.structuredContent).toMatchObject({ resolved_issuer_cik: '0001160330' });
      expect(filesRead()).toEqual([
        '202609a',
        '202609b',
        '202611a',
        '202611b',
        '202610a',
        '202610b',
      ]);
    });

    it('never compares a quarter with its own last month', async () => {
      vi.setSystemTime(new Date('2026-10-20T12:00:00.000Z'));
      const result = await holders({ issuer: 'BBD', quarter: '2026-Q3' });

      expect(result.structuredContent).toMatchObject({ resolved_issuer_cik: '0001035683' });
      expect(String(bag(result.structuredContent).notice)).toContain(UNCOMPARED_NOT_OUT);
      expect(String(bag(result.structuredContent).notice)).not.toContain('Retry');
      expect(filesRead()).toEqual(['202609a', '202609b']);
    });

    it('settles it without the 13D and 13G filings when their search fails', async () => {
      schedules = 500;
      const result = await holders({ issuer: 'BBD', quarter: '2026-Q3' });

      expect(result.structuredContent).toMatchObject({ resolved_issuer_cik: '0001160330' });
      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it('gives up at fifteen seconds, retries included, and still returns the holders', async () => {
      // The platform's timer, put on the fake clock.
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const timer = new AbortController();
        setTimeout(() => timer.abort(new DOMException('timed out', 'TimeoutError')), ms);
        return timer.signal;
      });
      onTestFinished(() => timeout.mockRestore());
      reportFailures = 1;
      reports = 'silent';
      const result = await holders({ issuer: 'BBD', quarter: '2026-Q3' }, 15_300);

      expect(result.structuredContent).toMatchObject({ holders_in_quarter: 1 });
      expect(String(bag(result.structuredContent).notice)).toContain('could not be checked');
    });

    it.each<[string, () => void]>([
      ['the later files', () => Object.assign(files, { '202611a': 'silent', '202611b': 'silent' })],
      ['the company’s filings', () => (reports = 'silent')],
    ])('ends the call when the caller cancels while it reads %s', async (_label, stall) => {
      stall();
      const caller = new AbortController();
      const call = holders({ issuer: 'BBD', quarter: '2026-Q3' }, 200, caller.signal);
      await vi.advanceTimersByTimeAsync(500);
      caller.abort('client cancelled');

      expect((await call).structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      expect(searched()).toEqual([]);
    });
  });

  describe('when 13D and 13G filings name another currently listed company (#366)', () => {
    const ZZQ = '123456107|ZZQ|100|NORDIC MARINE HLDGS INC COM|10.00';
    const ZZQW = '123456115|ZZQW|100|NORDIC MARINE HLDGS INC WT|2.00';
    const NORDIC_SCHEDULES: [string, string, string, string[], string[]][] = [
      [
        '0000900002-26-000001',
        '2026-05-14',
        'SCHEDULE 13G',
        ['0000900002', '0000900101'],
        ['Nordic Marine Holdings  (CIK 0000900002)', 'FILER ONE  (CIK 0000900101)'],
      ],
      [
        '0000900002-26-000002',
        '2026-06-14',
        'SCHEDULE 13G',
        ['0000900002', '0000900102'],
        ['Nordic Marine Holdings  (CIK 0000900002)', 'FILER TWO  (CIK 0000900102)'],
      ],
    ];

    beforeEach(() => {
      tickerFile = JSON.stringify({
        0: { cik_str: 900001, ticker: 'ZZQ', title: 'Alder Creek Therapeutics, Inc.' },
        1: { cik_str: 900001, ticker: 'ZZQW', title: 'Alder Creek Therapeutics, Inc.' },
        2: { cik_str: 900002, ticker: 'NMHWW', title: 'Nordic Marine Holdings' },
      });
      funds = [];
      files = {
        '202609b': file('20260929', ZZQ, ZZQW),
        '202611b': file('20261125', ZZQ, ZZQW),
      };
      extraSchedules = { '123456107': NORDIC_SCHEDULES };
      reports = { '0000900001': '2020-01-15' };
    });

    it('keeps the 13D/13G issuer for a typed ticker and skips laterFails and hasReportedBy', async () => {
      const result = await holders({ issuer: 'ZZQ', quarter: '2026-Q3' });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_cik: '0000900002',
        resolved_issuer_name: 'Nordic Marine Holdings',
        search_mode: 'cusip',
        search_key: '123456107',
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(String(bag(result.structuredContent).resolvedAs)).toContain(
        'SCHEDULE 13D and 13G filings on that CUSIP name its issuer as Nordic Marine Holdings (CIK 0000900002), not Alder Creek Therapeutics, Inc. (CIK 0000900001)',
      );
      expect(readCommonMark(allText(result))).toContain(
        'Resolved issuer: Nordic Marine Holdings (CIK 0000900002)',
      );
      expect(filesRead()).toEqual(['202609a', '202609b']);
      expect(reportsRead()).toEqual([]);
    });

    it.each(['0000900001', 'Alder Creek Therapeutics, Inc.'])(
      'rejects the CUSIP on %s, keeps others clean of shared prefix, and skips laterFails',
      async (issuer) => {
        const result = await holders({ issuer, quarter: '2026-Q3' });

        expect(result.structuredContent).toMatchObject({
          resolved_issuer_cik: '0000900001',
          resolved_issuer_name: 'Alder Creek Therapeutics, Inc.',
          search_mode: 'name',
          search_key: '"Alder Creek Therapeutics, Inc."',
        });
        const notice = String(bag(result.structuredContent).notice);
        expect(notice).toContain(
          'SCHEDULE 13D and 13G filings name Nordic Marine Holdings (CIK 0000900002) as the issuer of CUSIP 123456107',
        );
        expect(notice).not.toContain('could not be checked');
        expect(notice).not.toContain('123456115');
        expect(readCommonMark(allText(result))).toContain(notice);
        expect(filesRead()).toEqual(['202609a', '202609b']);
        expect(reportsRead()).toEqual([]);
      },
    );

    it('also skips hasListingStill when the 13D/13G issuer is listed only in company_tickers_mf.json', async () => {
      tickerFile = JSON.stringify({
        0: { cik_str: 900001, ticker: 'ZZQ', title: 'Alder Creek Therapeutics, Inc.' },
      });
      funds = [[900002, 'S000090001', 'C000090001', 'NMHF']];

      const result = await holders({ issuer: 'ZZQ', quarter: '2026-Q3' });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_cik: '0000900002',
        resolved_issuer_name: 'Nordic Marine Holdings',
        search_key: '123456107',
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(filesRead()).toEqual(['202609a', '202609b']);
      expect(reportsRead()).toEqual([]);
    });

    it('does not skip hasListingStill when the 13D/13G issuer appears only in data/former-names.json', async () => {
      // 0001618756 is in data/former-names.json with no current ticker.
      tickerFile = JSON.stringify({
        0: { cik_str: 900001, ticker: 'ZZQ', title: 'Alder Creek Therapeutics, Inc.' },
      });
      extraSchedules = {
        '123456107': [
          [
            '0001618756-26-000001',
            '2026-05-14',
            'SCHEDULE 13G',
            ['0001618756', '0000900101'],
            [
              '1011773 B.C. UNLIMITED LIABILITY CO  (CIK 0001618756)',
              'FILER ONE  (CIK 0000900101)',
            ],
          ],
          [
            '0001618756-26-000002',
            '2026-06-14',
            'SCHEDULE 13G',
            ['0001618756', '0000900102'],
            [
              '1011773 B.C. UNLIMITED LIABILITY CO  (CIK 0001618756)',
              'FILER TWO  (CIK 0000900102)',
            ],
          ],
        ],
      };

      const result = await holders({ issuer: 'ZZQ', quarter: '2026-Q3' });

      expect(result.structuredContent).toMatchObject({
        resolved_issuer_cik: '0000900001',
        resolved_issuer_name: 'Alder Creek Therapeutics, Inc.',
        search_key: '123456107',
      });
      expect(filesRead()).toEqual(['202609a', '202609b', '202611a', '202611b']);
      expect(reportsRead()).toEqual([['0000900001', '2026-09-30']]);
    });
  });
});

describe('findHoldersTool — no CUSIP for the issuer (#329)', () => {
  const HTML = '<!DOCTYPE html><html><body>Page unavailable</body></html>';
  const UNREAD =
    "SEC's fails-to-deliver files for 2026-09 could not all be read, so a retry in a minute may find the CUSIP.";
  const ABSENT = "No half-month fails-to-deliver file for 2026-09 was found on SEC's site.";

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

  it.each([503, '<a href="/files/data/fails-deliver-data/cnsfails202609b.zip">File</a>'])(
    'reports an unconfirmed 404 on both surfaces when the links page returns %s',
    async (page) => {
      files = {};
      linksPage = page;
      const result = await holders({ issuer: 'PG' });
      expect(filesRead()).toEqual(['202609a', '202609b']);
      expect(result.structuredContent).toMatchObject({
        search_mode: 'name',
        notice: `${UNREAD} ${NAME_MATCH}`,
      });
      expect(readCommonMark(allText(result))).toContain(UNREAD);
    },
  );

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
  // The stub serves no file for these quarters.
  const noFile = (month: string) =>
    `No half-month fails-to-deliver file for ${month} was found on SEC's site. ${NAME_MATCH}`;

  it('searches a delisted company by its name when no file gives its CUSIP, on both surfaces', async () => {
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
      notice: noFile('2022-03'),
    });
    expect(searched()).toEqual(['"TWITTER, INC."']);
    const text = readCommonMark(allText(result));
    expect(text).toContain('Resolved issuer: TWITTER, INC. (CIK 0001418091)');
    expect(text).toContain(reading);
    expect(text).toContain(noFile('2022-03'));
  });

  it('reads no file for a quarter after the company’s last listing', async () => {
    const result = await holders({ issuer: 'Twitter', quarter: '2026-Q3' });

    expect(bag(result.structuredContent).notice).toBe(
      `SEC's ticker file lists no ticker for this issuer. ${NAME_MATCH}`,
    );
    expect(filesRead()).toEqual([]);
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
        notice: noFile(quarter === '2022-Q2' ? '2022-06' : '2022-03'),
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
