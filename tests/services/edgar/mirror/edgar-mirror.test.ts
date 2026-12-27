/**
 * @fileoverview Integration test for the EDGAR mirror: a full `runInit` (live
 * SEC fetch mocked) streams a small zip + ticker directory into temp SQLite
 * stores, then the read helpers are exercised — concept reconstruction, the
 * cross-company frame assembly, the dashed→slashed unit mapping, and the absent
 * `loc`. Ticker syncs on their own stores pin what a refresh deletes and what a
 * refused one leaves, and the layer runs pin that both layers sync whichever
 * fails (#247). Runs against the real SQLite store: `better-sqlite3` under
 * Node, `bun:sqlite` under Bun.
 * @module tests/services/edgar/mirror/edgar-mirror
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncMode } from '@cyanheads/mcp-ts-core/mirror';
import { strToU8, zipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { seriesFromCompanyFacts } from '@/services/edgar/concept-series.js';
import type { CompanyFactsFile } from '@/services/edgar/mirror/companyfacts-sync.js';
import { EdgarMirror, FISCAL_YEAR_END_READ_BUDGET } from '@/services/edgar/mirror/edgar-mirror.js';
import type { CompanyConceptUnit } from '@/services/edgar/types.js';
import { FILE_A, FILE_B, type TickerEntry, tickerFile } from '../../../support/ticker-files.js';

const LM = 'Sat, 31 May 2026 03:00:00 GMT';

/** The layers these tests serve files for; the two built from data sets have tests of their own. */
const BULK_LAYERS = ['tickers', 'companyfacts'] as const;

const FX_TAG =
  'EffectOfExchangeRateOnCashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents';

/**
 * Amazon's Q1-2022 10-Q shape (#148): an April–March trailing-twelve-month
 * figure SEC framed CY2021, and the quarter beside it.
 */
function q1TrailingYear(accn: string): CompanyConceptUnit[] {
  const q1 = { accn, fy: 2022, fp: 'Q1', form: '10-Q', filed: '2022-04-29' };
  return [
    { ...q1, start: '2021-04-01', end: '2022-03-31', val: -55000000, frame: 'CY2021' },
    { ...q1, start: '2022-01-01', end: '2022-03-31', val: 16000000, frame: 'CY2022Q1' },
  ];
}

/**
 * December fiscal years from 10-K accessions, one fact per accession, until
 * their JSON passes `minChars` (one fact at least).
 */
function decemberYears(minChars: number): CompanyConceptUnit[] {
  const facts: CompanyConceptUnit[] = [];
  let chars = 0;
  for (let i = 0; chars < minChars || facts.length === 0; i++) {
    const year = 2021 - (i % 30);
    const fact = {
      start: `${year}-01-01`,
      end: `${year}-12-31`,
      val: i,
      accn: `k-${i}`,
      fy: year,
      fp: 'FY',
      form: '10-K',
      filed: `${year + 1}-02-15`,
    };
    facts.push(fact);
    chars += JSON.stringify(fact).length + 1;
  }
  return facts;
}

const apple: CompanyFactsFile = {
  cik: 320193,
  entityName: 'Apple Inc.',
  facts: {
    'us-gaap': {
      Revenues: {
        label: 'Revenues',
        description: 'Total revenue',
        units: {
          USD: [
            {
              end: '2023-09-30',
              val: 383285000000,
              frame: 'CY2023',
              accn: '0000320193-23-000106',
              fy: 2023,
              fp: 'FY',
              form: '10-K',
              filed: '2023-11-03',
            },
            {
              end: '2022-09-24',
              val: 394328000000,
              frame: 'CY2022',
              accn: 'older',
              fy: 2022,
              fp: 'FY',
              form: '10-K',
              filed: '2022-10-28',
            },
          ],
        },
      },
      EarningsPerShareDiluted: {
        label: 'EPS diluted',
        units: {
          'USD/shares': [
            {
              end: '2023-09-30',
              val: 6.13,
              frame: 'CY2023',
              accn: 'eps',
              fy: 2023,
              fp: 'FY',
              form: '10-K',
              filed: '2023-11-03',
            },
          ],
        },
      },
    },
  },
};

const msft: CompanyFactsFile = {
  cik: 789019,
  entityName: 'Microsoft Corporation',
  facts: {
    'us-gaap': {
      Revenues: {
        label: 'Revenues',
        units: {
          USD: [
            {
              end: '2023-06-30',
              val: 211915000000,
              frame: 'CY2023',
              accn: 'msft',
              fy: 2023,
              fp: 'FY',
              form: '10-K',
              filed: '2023-07-27',
            },
          ],
        },
      },
      // A June fiscal year: SEC frames FY2026 (July 2025 → June 2026) as CY2026.
      NetIncomeLoss: {
        label: 'Net Income (Loss)',
        units: {
          USD: [
            {
              start: '2025-07-01',
              end: '2026-06-30',
              val: 104000000000,
              frame: 'CY2026',
              accn: 'msft-fy2026',
              fy: 2026,
              fp: 'FY',
              form: '10-K',
              filed: '2026-07-29',
            },
          ],
        },
      },
      [FX_TAG]: {
        label: 'Effect of Exchange Rate',
        units: {
          USD: [
            {
              start: '2020-07-01',
              end: '2021-06-30',
              val: -29000000,
              frame: 'CY2021',
              accn: 'msft-fy2021',
              fy: 2021,
              fp: 'FY',
              form: '10-K',
              filed: '2021-07-29',
            },
          ],
        },
      },
    },
  },
};

/**
 * Amazon's shape (#142): FY2025 from the 10-K, then its Q2-2026 10-Q's
 * trailing-twelve-month figure holding the CY2026 frame.
 */
const amazon: CompanyFactsFile = {
  cik: 1018724,
  entityName: 'AMAZON COM INC',
  facts: {
    'us-gaap': {
      NetIncomeLoss: {
        label: 'Net Income (Loss)',
        units: {
          USD: [
            {
              start: '2025-01-01',
              end: '2025-12-31',
              val: 77670000000,
              frame: 'CY2025',
              accn: 'amzn-10k',
              fy: 2025,
              fp: 'FY',
              form: '10-K',
              filed: '2026-02-06',
            },
            {
              start: '2025-07-01',
              end: '2026-06-30',
              val: 135281000000,
              frame: 'CY2026',
              accn: '0001018724-26-000026',
              fy: 2026,
              fp: 'Q2',
              form: '10-Q',
              filed: '2026-07-31',
            },
          ],
        },
      },
      // Nothing but its Q1-2022 10-Q (#148): the CY2021 frame holds an
      // April–March trailing-twelve-month figure its own series cannot test.
      [FX_TAG]: {
        label: 'Effect of Exchange Rate',
        units: { USD: q1TrailingYear('amzn-q1-2022') },
      },
    },
  },
};

/** A filer that has filed only quarterly reports — no fiscal-year end of its own (#148). */
const quarterlyOnlyFiler: CompanyFactsFile = {
  cik: 1990000,
  entityName: 'QUARTERLY ONLY INC',
  facts: {
    'us-gaap': {
      [FX_TAG]: { label: 'Effect of Exchange Rate', units: { USD: q1TrailingYear('qo-q1-2022') } },
    },
  },
};

/**
 * A filer whose fact set alone overruns the fiscal-year-end read budget: its
 * 10-Ks close each December, so its April–March `BudgetProbe` figure would leave
 * the frame if its rows were read (#148).
 */
const oversizedFiler: CompanyFactsFile = {
  cik: 1990001,
  entityName: 'OVERSIZED FILER INC',
  facts: {
    'us-gaap': {
      Filler: { label: 'Filler', units: { USD: decemberYears(FISCAL_YEAR_END_READ_BUDGET) } },
      BudgetProbe: { label: 'Budget Probe', units: { USD: q1TrailingYear('big-q1-2022') } },
    },
  },
};

/** Scanned after the oversized filer, once the budget is spent (#148). */
const laterFiler: CompanyFactsFile = {
  cik: 1990002,
  entityName: 'LATER FILER INC',
  facts: {
    'us-gaap': {
      NetIncomeLoss: { label: 'Net Income (Loss)', units: { USD: decemberYears(1) } },
      BudgetProbe: { label: 'Budget Probe', units: { USD: q1TrailingYear('late-q1-2022') } },
    },
  },
};

/**
 * Merck's shape (#123): the DEF 14A pay-versus-performance fact holds the
 * CY2021 frame at a rounded figure; the 10-K reporting the same period carries
 * no frame. `Assets` is served the malformed way SEC serves some filers' units
 * (#141) — an object where an array belongs.
 */
const merck: CompanyFactsFile = {
  cik: 310158,
  entityName: 'Merck & Co., Inc.',
  facts: {
    'us-gaap': {
      NetIncomeLoss: {
        label: 'Net Income (Loss) Attributable to Parent',
        units: {
          USD: [
            {
              start: '2021-01-01',
              end: '2021-12-31',
              val: 12345000000,
              frame: 'CY2021',
              accn: '0001193125-26-147704',
              fy: null,
              fp: null,
              form: 'DEF 14A',
              filed: '2026-04-08',
            },
            {
              start: '2021-01-01',
              end: '2021-12-31',
              val: 13049000000,
              accn: '0000310158-22-000010',
              fy: 2021,
              fp: 'FY',
              form: '10-K',
              filed: '2022-02-25',
            },
          ],
        },
      },
      Revenues: {
        label: 'Revenues',
        units: { USD: {} as never },
      },
      // SEC serves some tags with no label; the ingester stores the tag in its place.
      InterestExpenseNonoperating: {
        units: {
          USD: [
            {
              start: '2025-01-01',
              end: '2025-12-31',
              val: 1100000000,
              frame: 'CY2025',
              accn: 'mrk-int',
              fy: 2025,
              fp: 'FY',
              form: '10-K',
              filed: '2026-02-24',
            },
          ],
        },
      },
      // A closed year only a later 10-Q frames (#142): CY2020 sits in the Q3-2021
      // 10-Q alone, and ends on the fiscal-year end the 10-K's CY2019 shows.
      AccountsReceivableSale: {
        label: 'Accounts Receivable, Sale',
        units: {
          USD: [
            {
              start: '2019-01-01',
              end: '2019-12-31',
              val: 1,
              frame: 'CY2019',
              accn: 'mrk-10k-2019',
              fy: 2019,
              fp: 'FY',
              form: '10-K',
              filed: '2020-02-26',
            },
            {
              start: '2020-01-01',
              end: '2020-12-31',
              val: 2,
              frame: 'CY2020',
              accn: 'mrk-q3-2021',
              fy: 2021,
              fp: 'Q3',
              form: '10-Q',
              filed: '2021-11-05',
            },
          ],
        },
      },
    },
  },
};

const tickersJson = {
  '0': { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' },
  '1': { cik_str: 789019, ticker: 'MSFT', title: 'MICROSOFT CORP' },
};

function makeFetchMock() {
  const zip = zipSync(
    {
      'CIK0000320193.json': strToU8(JSON.stringify(apple)),
      'CIK0000789019.json': strToU8(JSON.stringify(msft)),
      'CIK0000310158.json': strToU8(JSON.stringify(merck)),
      'CIK0001018724.json': strToU8(JSON.stringify(amazon)),
      'CIK0001990000.json': strToU8(JSON.stringify(quarterlyOnlyFiler)),
      // Ingest order is scan order: the oversized filer's row comes before the later one's.
      'CIK0001990001.json': strToU8(JSON.stringify(oversizedFiler)),
      'CIK0001990002.json': strToU8(JSON.stringify(laterFiler)),
    },
    { level: 1 },
  );
  return vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('company_tickers.json')) {
      return new Response(JSON.stringify(tickersJson), { headers: { 'last-modified': LM } });
    }
    if (u.includes('companyfacts.zip')) {
      return init?.method === 'HEAD'
        ? new Response(null, { status: 200, headers: { 'last-modified': LM } })
        : new Response(zip, { headers: { 'last-modified': LM } });
    }
    throw new Error(`unexpected fetch: ${u}`);
  });
}

describe('EdgarMirror — init + read helpers', () => {
  let dir: string;
  let mirror: EdgarMirror;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'edgar-mirror-test-'));
    vi.stubGlobal('fetch', makeFetchMock());
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
    await mirror.runInit({ layers: BULK_LAYERS, signal: new AbortController().signal });
  });

  afterAll(async () => {
    await mirror.close();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('marks both layers ready after init', async () => {
    expect(await mirror.tickersReady()).toBe(true);
    expect(await mirror.companyFactsReady()).toBe(true);
  });

  it('reports the company-facts layer complete after a clean init (#29)', async () => {
    // The frames aggregation gates on this stricter marker, not on the durable
    // readiness flag; a clean init leaves status === 'complete'.
    expect(await mirror.companyFactsComplete()).toBe(true);
  });

  it('returns all ticker rows', async () => {
    const rows = await mirror.getTickerRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.ticker === 'AAPL')?.cik).toBe('0000320193');
  });

  it('reconstructs a company concept in companyconcept shape', async () => {
    const concept = await mirror.getCompanyConcept('320193', 'us-gaap', 'Revenues');
    expect(concept?.entityName).toBe('Apple Inc.');
    expect(concept?.tag).toBe('Revenues');
    expect(concept?.description).toBe('Total revenue');
    expect(concept?.units.USD).toHaveLength(2);
    expect(concept?.units.USD?.[0]?.val).toBe(383285000000);
  });

  it('returns null for an unmirrored concept or unknown cik', async () => {
    expect(await mirror.getCompanyConcept('320193', 'us-gaap', 'NotReported')).toBeNull();
    expect(await mirror.getCompanyConcept('000000', 'us-gaap', 'Revenues')).toBeNull();
  });

  it("reassembles one filer's whole fact set in companyfacts shape", async () => {
    const facts = await mirror.getCompanyFacts('320193');
    expect(facts?.cik).toBe(320193);
    expect(facts?.entityName).toBe('Apple Inc.');
    // Only this filer's rows — the cik index scopes the read.
    expect(Object.keys(facts?.facts['us-gaap'] ?? {}).sort()).toEqual([
      'EarningsPerShareDiluted',
      'Revenues',
    ]);
    const revenues = facts?.facts['us-gaap']?.Revenues;
    expect(revenues?.label).toBe('Revenues');
    expect(revenues?.description).toBe('Total revenue');
    expect(revenues?.units.USD).toHaveLength(2);
    expect(revenues?.units.USD?.[0]?.frame).toBe('CY2023');
    expect(revenues?.units.USD?.[0]?.val).toBe(383285000000);
  });

  it('accepts an unpadded cik and returns null for an unmirrored one', async () => {
    expect(await mirror.getCompanyFacts('789019')).not.toBeNull();
    expect(await mirror.getCompanyFacts('0000789019')).not.toBeNull();
    expect(await mirror.getCompanyFacts('999999')).toBeNull();
  });

  it('says whether the store holds any row for a filer, padded or not (#234)', async () => {
    expect(await mirror.holdsFiler('320193')).toBe(true);
    expect(await mirror.holdsFiler('0000789019')).toBe(true);
    expect(await mirror.holdsFiler('999999')).toBe(false);
  });

  it('reports the company-facts checkpoint: the bulk archive’s Last-Modified at the last sync (#234)', async () => {
    expect(await mirror.companyFactsCheckpoint()).toBe('2026-05-31T03:00:00.000Z');
  });

  it('assembles a cross-company frame for one concept × period', async () => {
    const frame = await mirror.getFrames('us-gaap', 'Revenues', 'USD', 'CY2023');
    expect(frame?.pts).toBe(2);
    const byCik = new Map(frame?.data.map((d) => [d.cik, d]));
    expect(byCik.get(320193)?.val).toBe(383285000000);
    expect(byCik.get(789019)?.val).toBe(211915000000);
    expect(byCik.get(320193)?.accn).toBe('0000320193-23-000106');
    // companyfacts carries no business location — loc is empty (tool treats as absent).
    expect(byCik.get(320193)?.loc).toBe('');
  });

  it('maps the dashed unit wire form (USD-per-shares) to the companyfacts key (USD/shares)', async () => {
    const frame = await mirror.getFrames(
      'us-gaap',
      'EarningsPerShareDiluted',
      'USD-per-shares',
      'CY2023',
    );
    expect(frame?.pts).toBe(1);
    expect(frame?.data[0]?.val).toBe(6.13);
    expect(frame?.uom).toBe('USD-per-shares');
  });

  it('answers a proxy-held frame with the latest fact from another form (#123)', async () => {
    const frame = await mirror.getFrames('us-gaap', 'NetIncomeLoss', 'USD', 'CY2021');
    expect(frame?.data).toEqual([
      {
        accn: '0000310158-22-000010',
        cik: 310158,
        end: '2021-12-31',
        entityName: 'Merck & Co., Inc.',
        loc: '',
        start: '2021-01-01',
        val: 13049000000,
      },
    ]);
    // The tool reads this to skip the live-frames caveats.
    expect(frame?.holderFormsResolved).toBe(true);
  });

  it('leaves a 10-Q trailing-twelve-month row out of an annual frame, keeping a June fiscal year (#142)', async () => {
    const frame = await mirror.getFrames('us-gaap', 'NetIncomeLoss', 'USD', 'CY2026');
    expect(frame?.data.map((d) => [d.cik, d.val, d.end])).toEqual([
      [789019, 104000000000, '2026-06-30'],
    ]);
    expect(frame?.pts).toBe(1);
    // The same filer's closed year stays in its own frame.
    const prior = await mirror.getFrames('us-gaap', 'NetIncomeLoss', 'USD', 'CY2025');
    expect(prior?.data.map((d) => [d.cik, d.val])).toEqual([[1018724, 77670000000]]);
  });

  it('reads a label the ingester filled with the tag as no label', async () => {
    const concept = await mirror.getCompanyConcept(
      '310158',
      'us-gaap',
      'InterestExpenseNonoperating',
    );
    expect(concept?.tag).toBe('InterestExpenseNonoperating');
    expect(concept?.label).toBe('');
    const facts = await mirror.getCompanyFacts('310158');
    const reported = facts?.facts['us-gaap']?.InterestExpenseNonoperating;
    expect(reported?.units.USD).toHaveLength(1);
    expect(reported).not.toHaveProperty('label');
    // A real label still reads through.
    expect(facts?.facts['us-gaap']?.NetIncomeLoss?.label).toBe(
      'Net Income (Loss) Attributable to Parent',
    );
  });

  it('resolves that tag with an empty label, so callers fall back to the concept label', async () => {
    const facts = await mirror.getCompanyFacts('310158');
    if (!facts) throw new Error('Expected mirrored company facts for 310158.');
    const series = seriesFromCompanyFacts(facts, 'us-gaap', ['InterestExpenseNonoperating']);
    expect(series?.tag).toBe('InterestExpenseNonoperating');
    expect(series?.label).toBe('');
  });

  it('keeps a real frame label, including a one-word tag’s own name', async () => {
    const frame = await mirror.getFrames('us-gaap', 'Revenues', 'USD', 'CY2023');
    expect(frame?.label).toBe('Revenues');
  });

  it('answers a frame for a tag SEC serves without a label with an empty label, as the live API does', async () => {
    // Live frames/us-gaap/InterestExpenseNonoperating/USD/CY2025.json carries `"label":""`.
    const frame = await mirror.getFrames('us-gaap', 'InterestExpenseNonoperating', 'USD', 'CY2025');
    expect(frame?.data.map((d) => d.cik)).toEqual([310158]);
    expect(frame?.label).toBe('');
  });

  it('keeps a closed fiscal year that only a later 10-Q frames (#142)', async () => {
    const frame = await mirror.getFrames('us-gaap', 'AccountsReceivableSale', 'USD', 'CY2020');
    expect(frame?.data).toEqual([
      expect.objectContaining({ cik: 310158, accn: 'mrk-q3-2021', end: '2020-12-31', val: 2 }),
    ]);
  });

  it('skips a unit served as an object instead of an array (#141)', async () => {
    // Merck's Revenues row carries `{"USD":{}}`; the other two filers still answer.
    const frame = await mirror.getFrames('us-gaap', 'Revenues', 'USD', 'CY2023');
    expect(frame?.data.map((d) => d.cik).sort()).toEqual([320193, 789019]);
  });

  it('tests a row its own series cannot test against the filer’s fiscal-year ends (#148)', async () => {
    // Amazon's 10-Ks close each December, so its April–March CY2021 leaves the
    // frame; the quarterly-only filer has no year end to test against and stays.
    const frame = await mirror.getFrames('us-gaap', FX_TAG, 'USD', 'CY2021');
    expect(frame?.data.map((d) => [d.cik, d.val, d.end])).toEqual([
      [789019, -29000000, '2021-06-30'],
      [1990000, -55000000, '2022-03-31'],
    ]);
    expect(frame?.pts).toBe(2);
    const quarter = await mirror.getFrames('us-gaap', FX_TAG, 'USD', 'CY2022Q1');
    expect(quarter?.data.map((d) => d.cik)).toEqual([1018724, 1990000]);
  });

  it('keeps untested rows once a filer overruns the per-call read budget (#148)', async () => {
    // The later filer has Amazon's shape and December year ends, so it too would
    // leave the frame — but the oversized filer before it spent the budget.
    const frame = await mirror.getFrames('us-gaap', 'BudgetProbe', 'USD', 'CY2021');
    expect(frame?.data.map((d) => d.cik)).toEqual([1990001, 1990002]);
  });

  it('returns null when no company reports the requested frame', async () => {
    expect(await mirror.getFrames('us-gaap', 'Revenues', 'USD', 'CY1999')).toBeNull();
    expect(await mirror.getFrames('us-gaap', 'Nope', 'USD', 'CY2023')).toBeNull();
  });
});

/** A Last-Modified after {@link LM}: a ticker sync that yielded its page would advance the checkpoint to it. */
const NEWER_LM = 'Sun, 01 Nov 2026 03:00:00 GMT';

/** Fund rows both files list throughout, so the deletions under test stay within a refresh's quarter. */
const PAD_FUNDS = Array.from({ length: 3 }, (_, i) => [36405, `S90${i}`, `C90${i}`, `PADF${i}`]);

const fundFile = (...symbols: string[]) => ({
  fields: ['cik', 'seriesId', 'classId', 'symbol'],
  data: [...PAD_FUNDS, ...symbols.map((symbol, i) => [36405, `S${i}`, `C${i}`, symbol])],
});

/** The first sync's fund file adds VOO and OLDFX (0000036405); the refresh's drops OLDFX. */
const MF_A = fundFile('VOO', 'OLDFX');
const MF_B = fundFile('VOO');

/** Every symbol a pair of ticker files lists, sorted. */
const listed = (tickers: Record<string, TickerEntry>, mf: { data: unknown[][] }) =>
  [...Object.values(tickers).map((e) => e.ticker), ...mf.data.map((row) => String(row[3]))].sort();

describe('EdgarMirror — a ticker sync against the stored rows (#247)', () => {
  let dir: string;
  let mirror: EdgarMirror;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'edgar-mirror-tickers-'));
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
  });

  afterEach(async () => {
    await mirror.close();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Serve the two ticker files under `lastModified` (a number answers with that status) and run one ticker sync. */
  function syncTickers(mode: SyncMode, tickers: unknown, mf: unknown, lastModified = LM) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = String(url).includes('company_tickers_mf.json') ? mf : tickers;
        if (typeof body === 'number') return new Response(null, { status: body });
        return new Response(JSON.stringify(body), { headers: { 'last-modified': lastModified } });
      }),
    );
    return mirror.tickers.runSync({ mode, signal: new AbortController().signal });
  }

  const storedSymbols = async () => (await mirror.getTickerRows()).map((row) => row.ticker).sort();

  /** What a failed sync leaves as it was: every stored row, the row total, the checkpoint, and readiness. */
  async function layerState() {
    const status = await mirror.tickers.status();
    const rows = await mirror.getTickerRows();
    return {
      rows: rows.sort((a, b) => a.ticker.localeCompare(b.ticker)),
      total: status.total,
      checkpoint: status.checkpoint,
      ready: status.ready,
    };
  }

  it('leaves exactly the symbols the refresh’s two files list, counted in status.total', async () => {
    await syncTickers('init', FILE_A, MF_A);
    const result = await syncTickers('refresh', FILE_B, MF_B, NEWER_LM);

    const expected = listed(FILE_B, MF_B);
    expect(await storedSymbols()).toEqual(expected);
    expect(result).toMatchObject({ tombstonesApplied: 3, total: expected.length });
    expect((await mirror.tickers.status()).total).toBe(expected.length);
    expect((await mirror.getTickerRows()).filter((row) => row.cik === '0001591588')).toEqual([
      { ticker: 'GOLD', cik: '0001591588', name: 'Gold.com, Inc.' },
    ]);
  });

  it('deletes no fund row when the refresh’s fund file fails, still deleting the dropped operating-company symbols', async () => {
    await syncTickers('init', FILE_A, MF_A);
    await syncTickers('refresh', FILE_B, 503, NEWER_LM);

    expect(await storedSymbols()).toEqual(
      [
        ...Object.values(FILE_B).map((e) => e.ticker),
        ...MF_A.data.map((row) => String(row[3])),
      ].sort(),
    );
  });

  it('fails a refresh whose company_tickers.json is a 200 holding no ticker entry, leaving every row, the total, the checkpoint, and readiness as they were', async () => {
    await syncTickers('init', FILE_A, MF_A);
    const before = await layerState();

    await expect(syncTickers('refresh', {}, MF_B, NEWER_LM)).rejects.toThrow(
      /company_tickers\.json listed no ticker/,
    );

    expect((await mirror.tickers.status()).status).toBe('error');
    expect(await layerState()).toEqual(before);
    expect(before).toMatchObject({ ready: true, total: listed(FILE_A, MF_A).length });
  });

  it.each([
    ['company_tickers.json', tickerFile(), MF_A, '3 of the 9'],
    ['company_tickers_mf.json', FILE_A, fundFile(), '2 of the 5'],
  ])(
    'fails a refresh deleting more than a quarter of the stored %s symbols, leaving the store as it was, and init applies the same files',
    async (file, tickers, mf, share) => {
      await syncTickers('init', FILE_A, MF_A);
      const before = await layerState();

      await expect(syncTickers('refresh', tickers, mf, NEWER_LM)).rejects.toThrow(
        `would delete ${share} stored ${file} symbols`,
      );
      expect((await mirror.tickers.status()).status).toBe('error');
      expect(await layerState()).toEqual(before);

      await syncTickers('init', tickers, mf, NEWER_LM);
      expect(await storedSymbols()).toEqual(listed(tickers, mf));
      expect(await mirror.tickers.status()).toMatchObject({
        status: 'complete',
        total: listed(tickers, mf).length,
      });
    },
  );
});

describe('EdgarMirror — both layers sync on every run (#247)', () => {
  let dir: string;
  let mirror: EdgarMirror;
  let requested: string[];

  /** company_tickers.json answers `tickersStatus`, or the file; companyfacts.zip answers `factsStatus` to its GET, or Apple's facts. */
  function serveSec(answers: { factsStatus?: number; tickersStatus?: number }) {
    const zip = zipSync({ 'CIK0000320193.json': strToU8(JSON.stringify(apple)) });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        requested.push(init?.method === 'HEAD' ? `HEAD ${u}` : u);
        if (u.includes('company_tickers.json')) {
          return answers.tickersStatus
            ? new Response('unavailable', { status: answers.tickersStatus })
            : new Response(JSON.stringify(tickersJson), { headers: { 'last-modified': LM } });
        }
        if (u.includes('company_tickers_mf.json')) return new Response(null, { status: 404 });
        if (u.includes('companyfacts.zip')) {
          if (init?.method === 'HEAD') {
            return new Response(null, { status: 200, headers: { 'last-modified': LM } });
          }
          return answers.factsStatus
            ? new Response('unavailable', { status: answers.factsStatus })
            : new Response(zip, { headers: { 'last-modified': LM } });
        }
        throw new Error(`unexpected fetch: ${u}`);
      }),
    );
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'edgar-mirror-layers-'));
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
    requested = [];
  });

  afterEach(async () => {
    await mirror.close();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['runInit', 'runRefresh'] as const)(
    '%s syncs company facts when the ticker download fails, then rejects with the ticker failure',
    async (run) => {
      serveSec({ tickersStatus: 503 });

      await expect(
        mirror[run]({ layers: BULK_LAYERS, signal: new AbortController().signal }),
      ).rejects.toThrow('SEC company_tickers.json download failed (HTTP 503)');

      const status = await mirror.status();
      expect(status.tickers.status).toBe('error');
      expect(status.companyFacts.status).toBe('complete');
      expect(await mirror.getCompanyConcept('320193', 'us-gaap', 'Revenues')).not.toBeNull();
    },
  );

  it('rejects with the company-facts failure when only that layer fails, the ticker layer synced', async () => {
    serveSec({ factsStatus: 503 });

    await expect(
      mirror.runRefresh({ layers: BULK_LAYERS, signal: new AbortController().signal }),
    ).rejects.toThrow('SEC companyfacts.zip download failed (HTTP 503)');

    const status = await mirror.status();
    expect(status.tickers.status).toBe('complete');
    expect(status.companyFacts.status).toBe('error');
  });

  it.each(['runInit', 'runRefresh'] as const)(
    '%s rejects with the first failure, the ticker download’s, when both layers fail',
    async (run) => {
      serveSec({ tickersStatus: 503, factsStatus: 503 });

      await expect(
        mirror[run]({ layers: BULK_LAYERS, signal: new AbortController().signal }),
      ).rejects.toThrow('SEC company_tickers.json download failed (HTTP 503)');

      const status = await mirror.status();
      expect(status.tickers.status).toBe('error');
      expect(status.companyFacts.status).toBe('error');
    },
  );

  it('starts no company-facts sync once the caller has stopped the run', async () => {
    serveSec({});
    const controller = new AbortController();
    controller.abort();

    await expect(
      mirror.runRefresh({ layers: BULK_LAYERS, signal: controller.signal }),
    ).rejects.toThrow();

    expect(requested.some((url) => url.includes('companyfacts.zip'))).toBe(false);
    expect((await mirror.status()).companyFacts.status).toBe('pending');
  });
});
