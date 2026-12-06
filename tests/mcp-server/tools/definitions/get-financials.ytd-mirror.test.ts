/**
 * @fileoverview Mirror parity for `secedgar_get_financials` under `period_type: "ytd"` (#284).
 * Year-to-date rows are unframed 10-Q facts, so they reach the tool only when a concept read
 * returns each tag's units whole. The real handler runs over the real `EdgarApiService` twice:
 * once on a real `EdgarMirror`, built by `runInit` from a companyfacts zip and read in strict
 * mode (`mirrorFallbackLive: false`, nothing sent to SEC), and once with no mirror, the live
 * companyconcept API stubbed from the same facts. The rows, caveats, staged dataframe rows, and
 * the absence of any companyfacts read must match across the two. Runs against the real SQLite
 * store: `better-sqlite3` under Node, `bun:sqlite` under Bun.
 * @module tests/mcp-server/tools/definitions/get-financials.ytd-mirror
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { strToU8, zipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { config, mirrorRef } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  },
  mirrorRef: { current: undefined as EdgarMirror | undefined },
}));

vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => config,
}));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => mirrorRef.current }));
// Partial mock: only the bridge accessor is stubbed, to capture the rows the call stages.
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { getFinancialsTool } from '@/mcp-server/tools/definitions/get-financials.tool.js';
import {
  type CanvasBridge,
  getCanvasBridge,
  type RegisterDataframeResult,
} from '@/services/canvas-bridge/canvas-bridge.js';
import {
  disposeEdgarApiService,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';
import type { CompanyFactsFile } from '@/services/edgar/mirror/companyfacts-sync.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import {
  COMPANY_FACTS_ZIP_URL,
  MF_TICKERS_URL,
  TICKERS_URL,
} from '@/services/edgar/mirror/types.js';
import type { CompanyConceptResponse } from '@/services/edgar/types.js';
import { bag, blockText } from '../../../support/assertions.js';
import { type FactRow, fact, TSLA, TSLA_OCF_FACTS } from '../../../support/tsla-ocf-facts.js';

const TSLA_CIK = '0001318605';
const OCF_TAG = 'NetCashProvidedByUsedInOperatingActivities';
const OCF_LABEL = 'Net Cash Provided by (Used in) Operating Activities';
const OCF_DESCRIPTION =
  'Amount of cash inflow (outflow) from operating activities, including discontinued operations.';
/** `operating_cash_flow`'s related tag (#258), read beside it; Tesla reports none. */
const RELATED_TAG = 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations';
const CONCEPT_PREFIX = `https://data.sec.gov/api/xbrl/companyconcept/CIK${TSLA_CIK}/us-gaap/`;
const conceptUrl = (tag: string) => `${CONCEPT_PREFIX}${tag}.json`;
/** The companyfacts archive's `Last-Modified`; strict mode never consults the checkpoint. */
const LM = 'Thu, 03 Dec 2026 03:00:00 GMT';

/**
 * Unframed facts the year-to-date selection leaves out: a 10-Q's trailing twelve months
 * (year-long), a 10-K's second half (half-year, but not from an interim report), and a 10-Q's
 * 61-day stub (shorter than a quarter).
 */
const EXCLUDED: Readonly<Record<'ttm' | 'h2' | 'stub', FactRow>> = {
  ttm: ['2025-04-01', '2026-03-31', 16_478e6, TSLA.fy26q1],
  h2: ['2025-07-01', '2025-12-31', 10_051e6, TSLA.fy25k],
  stub: ['2026-01-01', '2026-03-03', 1e6, TSLA.fy26q1],
};

const OCF_FACTS = [...TSLA_OCF_FACTS, ...Object.values(EXCLUDED).map(fact)];

/** Tesla's entry in companyfacts.zip, which the mirror ingests. */
const TSLA_FACTS: CompanyFactsFile = {
  cik: 1318605,
  entityName: 'Tesla, Inc.',
  facts: {
    'us-gaap': {
      [OCF_TAG]: { label: OCF_LABEL, description: OCF_DESCRIPTION, units: { USD: OCF_FACTS } },
    },
  },
};

/** The same facts as the live companyconcept API serves them. */
const TSLA_CONCEPT: CompanyConceptResponse = {
  cik: 1318605,
  entityName: 'Tesla, Inc.',
  taxonomy: 'us-gaap',
  tag: OCF_TAG,
  label: OCF_LABEL,
  description: OCF_DESCRIPTION,
  units: { USD: OCF_FACTS },
};

const TICKERS = { '0': { cik_str: 1318605, ticker: 'TSLA', title: 'Tesla, Inc.' } };
const MF_TICKERS = { fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] };

/** A JSON body serialized per request, so neither path can share an object with the other. */
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json', ...headers },
  });

/** SEC's bulk files as `runInit` downloads them. */
function bulkSec(url: string, init?: RequestInit): Response {
  if (url === TICKERS_URL) return json(TICKERS, { 'last-modified': LM });
  if (url === MF_TICKERS_URL) return new Response(null, { status: 404 });
  if (url === COMPANY_FACTS_ZIP_URL) {
    return init?.method === 'HEAD'
      ? new Response(null, { status: 200, headers: { 'last-modified': LM } })
      : new Response(zipSync({ 'CIK0001318605.json': strToU8(JSON.stringify(TSLA_FACTS)) }), {
          headers: { 'last-modified': LM },
        });
  }
  throw new Error(`unexpected bulk fetch: ${url}`);
}

/** SEC as the live path reads it: the ticker files and Tesla's companyconcept; any other tag 404s. */
function liveSec(url: string): Response {
  if (url === TICKERS_URL) return json(TICKERS);
  if (url === MF_TICKERS_URL) return json(MF_TICKERS);
  if (url === conceptUrl(OCF_TAG)) return json(TSLA_CONCEPT);
  if (url.startsWith(CONCEPT_PREFIX)) return new Response('Not Found', { status: 404 });
  throw new Error(`unexpected live fetch: ${url}`);
}

/** A row of `data[]` for a year-to-date interval's latest-filed fact. */
const ytdRow = (
  start: string,
  end: string,
  value: number,
  fiscal_year: number,
  fiscal_period: string,
  filed: string,
  accession_number: string,
) => ({
  period: `${start}/${end}`,
  value,
  start,
  end,
  fiscal_year,
  fiscal_period,
  form: '10-Q',
  filed,
  accession_number,
  tag: OCF_TAG,
});

/**
 * Every six- and nine-month interval once, newest first, from its latest filing: the 2024 and
 * 2025 intervals from the next year's comparative, so `fiscal_year`/`fiscal_period` name that
 * filing. No Q1, annual, trailing-year, second-half, or stub row.
 */
const TSLA_YTD = [
  ytdRow('2026-01-01', '2026-09-30', 14_897e6, 2026, 'Q3', '2026-10-22', '0001628280-26-066775'),
  ytdRow('2026-01-01', '2026-06-30', 8_634e6, 2026, 'Q2', '2026-07-23', '0001628280-26-049270'),
  ytdRow('2025-01-01', '2025-09-30', 10_934e6, 2026, 'Q3', '2026-10-22', '0001628280-26-066775'),
  ytdRow('2025-01-01', '2025-06-30', 4_696e6, 2026, 'Q2', '2026-07-23', '0001628280-26-049270'),
  ytdRow('2024-01-01', '2024-09-30', 10_109e6, 2025, 'Q3', '2025-10-23', '0001628280-25-045968'),
  ytdRow('2024-01-01', '2024-06-30', 3_854e6, 2025, 'Q2', '2025-07-24', '0001628280-25-035806'),
];

type Mode = 'live' | 'mirror';

interface StagedFrame {
  queryParams: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
}

interface ModeRun {
  /** `tryGetCompanyFacts` calls: the #148 fiscal-year-end read and the no-data probe. */
  companyFactsReads: number;
  /** Tags `EdgarMirror.getCompanyConcept` was asked for. */
  mirrorConceptReads: string[];
  /** Every URL `fetch` was asked for during the call. */
  requests: string[];
  result: Awaited<ReturnType<typeof runToolContract>>;
  /** What the call staged as a dataframe, when it staged one. */
  staged: StagedFrame | undefined;
}

describe('get_financials period_type "ytd" with the local mirror on (#284)', () => {
  let dir: string;
  let mirror: EdgarMirror;

  beforeAll(async () => {
    // The date is pinned for the staleness floor but keeps moving: the service's pacer
    // schedules each request start from `Date.now()`, so a frozen clock never releases one.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, advanceTimeDelta: 1 });
    dir = mkdtempSync(join(tmpdir(), 'get-financials-ytd-mirror-'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => bulkSec(String(url), init)),
    );
    mirror = new EdgarMirror({ dir, userAgent: config.userAgent });
    await mirror.runInit({ signal: new AbortController().signal });
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    // Inside the staleness floor of the series' newest frame, CY2026Q1.
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    mirrorRef.current = undefined;
  });

  afterAll(async () => {
    disposeEdgarApiService();
    await mirror.close();
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  /**
   * One tool call on a fresh service. `mirror`: the real store in strict mode, where any request
   * fails the call. `live`: no mirror, SEC stubbed from the same facts.
   */
  async function runIn(mode: Mode, input: Record<string, unknown>): Promise<ModeRun> {
    const requests: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        requests.push(u);
        if (mode === 'mirror') throw new Error(`strict mirror mode sent ${u}`);
        return liveSec(u);
      }),
    );
    mirrorRef.current = mode === 'mirror' ? mirror : undefined;
    config.mirrorFallbackLive = mode === 'live';
    disposeEdgarApiService();
    initEdgarApiService();
    const companyFacts = vi.spyOn(getEdgarApiService(), 'tryGetCompanyFacts');
    const mirrorConcept = vi.spyOn(mirror, 'getCompanyConcept');
    const registerDataframe = vi.fn(
      async (_ctx: unknown, frame: StagedFrame): Promise<RegisterDataframeResult> => ({
        tableName: 'df_ABCDE_FGHIJ',
        rowCount: frame.rows.length,
        expiresAt: '2027-01-01T00:00:00.000Z',
        columnSchema: [],
      }),
    );
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as unknown as CanvasBridge);
    try {
      const result = await runToolContract(getFinancialsTool, {
        company: 'TSLA',
        concept: 'operating_cash_flow',
        ...input,
      });
      const frame = registerDataframe.mock.calls[0]?.[1];
      return {
        companyFactsReads: companyFacts.mock.calls.length,
        mirrorConceptReads: mirrorConcept.mock.calls.map(([, , tag]) => tag),
        requests,
        result,
        staged: frame && { queryParams: frame.queryParams, rows: frame.rows },
      };
    } finally {
      mirrorConcept.mockRestore();
    }
  }

  /** The same call live, then from the mirror. */
  async function bothModes(input: Record<string, unknown>) {
    const live = await runIn('live', input);
    const fromMirror = await runIn('mirror', input);
    return { live, fromMirror };
  }

  const structured = (run: ModeRun) => bag(run.result.structuredContent);
  const output = (run: ModeRun) => getFinancialsTool.output.parse(run.result.structuredContent);

  it('answers the mirror call from the store alone and the live call from SEC', async () => {
    const { live, fromMirror } = await bothModes({ period_type: 'ytd' });

    expect(fromMirror.result.isError).toBeFalsy();
    expect(fromMirror.requests).toEqual([]);
    expect([...fromMirror.mirrorConceptReads].sort()).toEqual([OCF_TAG, RELATED_TAG]);
    expect(live.result.isError).toBeFalsy();
    expect(live.mirrorConceptReads).toEqual([]);
    expect([...live.requests].sort()).toEqual(
      [TICKERS_URL, MF_TICKERS_URL, conceptUrl(OCF_TAG), conceptUrl(RELATED_TAG)].sort(),
    );
  });

  it('returns each year-to-date interval once, from its latest filing, in both modes', async () => {
    const { live, fromMirror } = await bothModes({ period_type: 'ytd' });

    expect(structured(fromMirror).data).toEqual(structured(live).data);
    // Raw structuredContent, so a key the output schema would strip still fails the match.
    expect(structured(fromMirror).data).toEqual(TSLA_YTD);
    const periods = output(fromMirror).data.map((row) => row.period);
    for (const [start, end] of Object.values(EXCLUDED)) {
      expect(periods).not.toContain(`${start}/${end}`);
    }
    expect(fromMirror.result.structuredContent).toEqual(live.result.structuredContent);
    expect(blockText(fromMirror.result.content)).toBe(blockText(live.result.content));
    expect(blockText(fromMirror.result.content)).toContain(
      '2025-01-01/2025-06-30: $4.70B (raw 4696000000) | 10-Q (FY2026 Q2) filed 2026-07-23 [0001628280-26-049270]',
    );
  });

  it.each([
    ['inside the staleness floor', '2026-12-05T00:00:00.000Z', undefined],
    [
      'once the series has gone stale',
      '2030-01-01T00:00:00.000Z',
      [
        expect.stringContaining(
          'This series ends at 2026-01-01/2026-09-30, period ending 2026-09-30',
        ),
      ],
    ],
  ])(
    'reports the same unit, concept, and caveats in both modes %s',
    async (_when, now, caveats) => {
      vi.setSystemTime(new Date(now));

      const { live, fromMirror } = await bothModes({ period_type: 'ytd' });

      const [liveOut, mirrorOut] = [output(live), output(fromMirror)];
      expect(mirrorOut.unit).toBe(liveOut.unit);
      expect(mirrorOut.concept).toBe(liveOut.concept);
      expect(mirrorOut.caveats).toEqual(liveOut.caveats);
      expect(mirrorOut).toMatchObject({ unit: 'USD', concept: OCF_TAG });
      expect(mirrorOut.caveats).toEqual(caveats);
      expect(mirrorOut.data).toEqual(TSLA_YTD);
    },
  );

  it('stages the same dataframe rows in both modes, the inline list capped by limit', async () => {
    const { live, fromMirror } = await bothModes({ period_type: 'ytd', limit: 2 });

    expect(fromMirror.staged).toEqual(live.staged);
    expect(
      fromMirror.staged?.rows.map((r) => [
        r.period,
        r.period_start,
        r.period_end,
        r.value,
        r.source_filing_fy,
        r.source_filing_fp,
        r.form,
        r.accession_number,
      ]),
    ).toEqual(
      TSLA_YTD.map((r) => [
        r.period,
        r.start,
        r.end,
        r.value,
        r.fiscal_year,
        r.fiscal_period,
        r.form,
        r.accession_number,
      ]),
    );
    expect(fromMirror.staged?.queryParams).toMatchObject({
      cik: TSLA_CIK,
      concept: OCF_TAG,
      period_type: 'ytd',
      unit: 'USD',
    });
    expect(output(fromMirror).data).toEqual(TSLA_YTD.slice(0, 2));
    expect(fromMirror.result.structuredContent).toEqual(live.result.structuredContent);
  });

  it('reads no companyfacts in either mode', async () => {
    const { live, fromMirror } = await bothModes({ period_type: 'ytd' });

    expect(live.companyFactsReads).toBe(0);
    expect(fromMirror.companyFactsReads).toBe(0);
  });

  it('puts the same one-quarter-a-year caveat, naming ytd, on a quarterly series in both modes', async () => {
    const { live, fromMirror } = await bothModes({ period_type: 'quarterly' });

    const [liveOut, mirrorOut] = [output(live), output(fromMirror)];
    expect(mirrorOut.caveats).toEqual(liveOut.caveats);
    expect(mirrorOut.caveats).toEqual([
      expect.stringContaining('Pass period_type: "ytd" for them'),
    ]);
    expect(mirrorOut.data.map((row) => row.period)).toEqual(['CY2026Q1', 'CY2025Q1', 'CY2024Q1']);
    expect(fromMirror.result.structuredContent).toEqual(live.result.structuredContent);
    expect(blockText(fromMirror.result.content)).toContain(
      'Caveat: Only one quarter a year carries',
    );
  });
});
