/**
 * @fileoverview Tests for the company-facts ingester: the pure `fileToRows`
 * expansion (including sparse SEC payloads, and the `cik` SEC serves as a number
 * for some filers and a zero-padded string for others, #263) and the fflate
 * streaming path that turns a zip of `CIK*.json` entries into mirror rows, plus
 * the refresh short-circuit when the bulk archive is unchanged. The string-`cik`
 * filer is also synced into a real store and read back through the frame assembly.
 * @module tests/services/edgar/mirror/companyfacts-sync
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MirrorLogger, MirrorRow, SyncContext, SyncPage } from '@cyanheads/mcp-ts-core/mirror';
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CompanyFactsFile,
  fileToRows,
  makeCompanyFactsSync,
} from '@/services/edgar/mirror/companyfacts-sync.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import { lastModifiedToIso } from '@/services/edgar/mirror/types.js';
import type { CompanyFactsConcept } from '@/services/edgar/types.js';

const LM = 'Sat, 31 May 2026 03:00:00 GMT';
const LM_ISO = new Date(LM).toISOString();

/** The raw bytes of a companyfacts fixture: SEC's payload for the filer, trimmed to a few concepts. */
const fixtureText = (cik: string) =>
  readFileSync(new URL(`../../../fixtures/companyfacts/CIK${cik}.json`, import.meta.url), 'utf8');
const fixture = (cik: string) => JSON.parse(fixtureText(cik)) as CompanyFactsFile;

/** Veradermics: SEC serves its `cik` as the zero-padded string `"0001827635"`. */
const VERADERMICS = '0001827635';
/** Apple: SEC serves its `cik` as the number `320193`. */
const APPLE = '0000320193';

describe('lastModifiedToIso (#305)', () => {
  it('parses a valid HTTP Last-Modified header into ISO-8601 UTC', () => {
    expect(lastModifiedToIso(LM)).toBe('2026-05-31T03:00:00.000Z');
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty string', ''],
    ['whitespace', '   '],
    ['unparseable text', 'not-a-date'],
  ])('returns undefined for %s', (_label, input) => {
    expect(lastModifiedToIso(input)).toBeUndefined();
  });
});

describe('fileToRows', () => {
  it('expands one company into per-(taxonomy, tag) rows with a units blob', () => {
    const rows = fileToRows({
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
                  accn: 'a',
                  end: '2023-09-30',
                  filed: '2023-11-03',
                  form: '10-K',
                  fp: 'FY',
                  frame: 'CY2023',
                  fy: 2023,
                  val: 383285000000,
                },
              ],
            },
          },
        },
      },
    });
    expect(rows).toHaveLength(1);
    const row = rows[0] as MirrorRow;
    expect(row.id).toBe('0000320193|us-gaap|Revenues');
    expect(row.cik).toBe('0000320193');
    expect(row.entity_name).toBe('Apple Inc.');
    expect(row.label).toBe('Revenues');
    expect(row.description).toBe('Total revenue');
    expect((JSON.parse(String(row.units_json)) as Record<string, unknown[]>).USD).toHaveLength(1);
  });

  it('falls back to the tag for a missing label and null for a missing description', () => {
    const rows = fileToRows({
      cik: 1,
      entityName: 'X',
      facts: { 'us-gaap': { Assets: { units: { USD: [] } } } },
    });
    expect(rows[0]?.label).toBe('Assets');
    expect(rows[0]?.description).toBeNull();
  });

  it('skips concepts without units, and companies without facts or a readable cik', () => {
    // A concept carrying no `units` cannot occur in a well-formed payload — the
    // cast feeds the ingester the malformed shape this assertion is about.
    const noUnits = {} as unknown as CompanyFactsConcept;
    expect(fileToRows({ cik: 1, facts: { 'us-gaap': { NoUnits: noUnits } } })).toHaveLength(0);
    expect(fileToRows({ entityName: 'no cik' })).toHaveLength(0);
    expect(fileToRows({ cik: 'x' as unknown as number, facts: {} })).toHaveLength(0);
  });

  it('keys a payload whose cik SEC serves as a number by the zero-padded cik', () => {
    const apple = fixture(APPLE);
    expect(apple.cik).toBe(320193);

    const rows = fileToRows(apple);

    expect(rows.map((r) => r.id)).toEqual([
      '0000320193|dei|EntityCommonStockSharesOutstanding',
      '0000320193|us-gaap|NetIncomeLoss',
    ]);
    expect(rows.every((r) => r.cik === APPLE && r.entity_name === 'Apple Inc.')).toBe(true);
  });

  it('keys a payload whose cik SEC serves as a zero-padded string the same way (#263)', () => {
    const veradermics = fixture(VERADERMICS);
    expect(veradermics.cik).toBe('0001827635');

    const rows = fileToRows(veradermics);

    expect(rows.map((r) => r.id)).toEqual([
      '0001827635|dei|EntityCommonStockSharesOutstanding',
      '0001827635|us-gaap|NetIncomeLoss',
    ]);
    expect(rows.every((r) => r.cik === VERADERMICS && r.entity_name === 'Veradermics, Inc')).toBe(
      true,
    );
    const netIncome = rows.find((r) => r.tag === 'NetIncomeLoss');
    expect(netIncome?.label).toBe('Net Income (Loss) Attributable to Parent');
    const units = JSON.parse(String(netIncome?.units_json)) as Record<string, { val: number }[]>;
    expect(units.USD?.map((fact) => fact.val)).toEqual([-26488000]);
  });

  it.each([
    ['the number', 1827635],
    ['an unpadded digit string', '1827635'],
  ])(
    'reads %s naming the same filer into the same rows as the padded string (#263)',
    (_form, cik) => {
      const served = fileToRows(fixture(VERADERMICS));

      expect(served).toHaveLength(2);
      expect(fileToRows({ ...fixture(VERADERMICS), cik })).toEqual(served);
    },
  );

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not digits', 'n/a'],
    ['padded with a space', ' 1827635'],
    ['signed', '-1827635'],
    ['longer than ten digits', '18276350000'],
    ['zero', '0000000000'],
    ['a negative number', -1827635],
    ['a fraction', 1827635.5],
    ['a number longer than ten digits', 18276350000],
    ['the number zero', 0],
    ['null', null],
  ])('returns no rows for a cik that names no filer: %s (#263)', (_form, cik) => {
    const payload = { ...fixture(VERADERMICS), cik } as unknown as CompanyFactsFile;

    expect(fileToRows(payload)).toEqual([]);
  });

  it('emits one row per tag across taxonomies', () => {
    const rows = fileToRows({
      cik: 5,
      entityName: 'Multi',
      facts: {
        'us-gaap': { Revenues: { units: { USD: [] } }, Assets: { units: { USD: [] } } },
        dei: { EntityCommonStockSharesOutstanding: { units: { shares: [] } } },
      },
    });
    expect(rows.map((r) => r.id).sort()).toEqual([
      '0000000005|dei|EntityCommonStockSharesOutstanding',
      '0000000005|us-gaap|Assets',
      '0000000005|us-gaap|Revenues',
    ]);
  });
});

describe('makeCompanyFactsSync', () => {
  afterEach(() => vi.unstubAllGlobals());

  function chunkedResponse(bytes: Uint8Array, chunkSize: number): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkSize) {
          controller.enqueue(bytes.slice(i, i + chunkSize));
        }
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'last-modified': LM } });
  }

  it('streams a zip of CIK*.json entries into mirror rows (ignoring other entries)', async () => {
    const apple: CompanyFactsFile = {
      cik: 320193,
      entityName: 'Apple Inc.',
      facts: {
        'us-gaap': {
          Revenues: {
            units: {
              USD: [
                {
                  accn: 'a',
                  end: '2023-09-30',
                  filed: '2023-11-03',
                  form: '10-K',
                  fp: 'FY',
                  fy: 2023,
                  val: 1,
                },
              ],
            },
          },
        },
      },
    };
    const msft: CompanyFactsFile = {
      cik: 789019,
      entityName: 'Microsoft',
      facts: { 'us-gaap': { Revenues: { units: { USD: [] } }, Assets: { units: { USD: [] } } } },
    };
    const zip = zipSync({
      'CIK0000320193.json': strToU8(JSON.stringify(apple)),
      'CIK0000789019.json': strToU8(JSON.stringify(msft)),
      'README.txt': strToU8('ignored'),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'HEAD'
          ? new Response(null, { status: 200, headers: { 'last-modified': LM } })
          : chunkedResponse(zip, 48),
      ),
    );

    const sync = makeCompanyFactsSync({ userAgent: 'test test@example.com' });
    const ctx: SyncContext = { mode: 'init', signal: new AbortController().signal };
    const pages: SyncPage[] = [];
    for await (const page of sync(ctx)) pages.push(page);
    const records = pages.flatMap((p) => p.records);

    expect(records.map((r) => r.id).sort()).toEqual([
      '0000320193|us-gaap|Revenues',
      '0000789019|us-gaap|Assets',
      '0000789019|us-gaap|Revenues',
    ]);
    // #33: the checkpoint marks completion, so it is emitted only on a terminal
    // (zero-record) page after the whole archive drained — never on a data page.
    // An interrupted ingest therefore persists no checkpoint, and the next refresh
    // re-streams instead of skipping a partial store as already-synced.
    for (const page of pages) {
      if (page.records.length > 0) expect(page.checkpoint).toBeUndefined();
    }
    expect(pages.filter((p) => p.checkpoint !== undefined)).toHaveLength(1);
    const last = pages.at(-1);
    expect(last?.records).toHaveLength(0);
    expect(last?.checkpoint).toBe(LM_ISO);
  });

  it('stores a filer whose cik is a string beside one whose cik is a number, and counts each entry it skips (#263)', async () => {
    const zip = zipSync({
      [`CIK${APPLE}.json`]: strToU8(fixtureText(APPLE)),
      [`CIK${VERADERMICS}.json`]: strToU8(fixtureText(VERADERMICS)),
      'CIK0000000001.json': strToU8(JSON.stringify({ ...fixture(VERADERMICS), cik: 'n/a' })),
      'CIK0000000002.json': strToU8('{"cik":'),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'HEAD'
          ? new Response(null, { status: 200, headers: { 'last-modified': LM } })
          : chunkedResponse(zip, 64),
      ),
    );
    const log = { info: vi.fn(), notice: vi.fn(), warning: vi.fn() } satisfies MirrorLogger;

    const sync = makeCompanyFactsSync({ userAgent: 'test test@example.com', log });
    const pages: SyncPage[] = [];
    for await (const page of sync({ mode: 'init', signal: new AbortController().signal })) {
      pages.push(page);
    }

    expect(
      pages
        .flatMap((p) => p.records)
        .map((r) => r.id)
        .sort(),
    ).toEqual([
      '0000320193|dei|EntityCommonStockSharesOutstanding',
      '0000320193|us-gaap|NetIncomeLoss',
      '0001827635|dei|EntityCommonStockSharesOutstanding',
      '0001827635|us-gaap|NetIncomeLoss',
    ]);
    expect(log.warning.mock.calls).toEqual([
      ['Skipping companyfacts entry whose cik names no filer', { name: 'CIK0000000001.json' }],
      ['Skipping unparseable companyfacts entry', { name: 'CIK0000000002.json' }],
    ]);
    expect(log.notice.mock.calls).toEqual([
      ['companyfacts sync complete with skips', { completedFiles: 4, skipped: 2 }],
    ]);
  });

  it('short-circuits a refresh (HEAD only, no GET) when the archive is unchanged', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('HEAD');
      return new Response(null, { status: 200, headers: { 'last-modified': LM } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const sync = makeCompanyFactsSync({ userAgent: 'test test@example.com' });
    const ctx: SyncContext = {
      mode: 'refresh',
      checkpoint: LM_ISO,
      signal: new AbortController().signal,
    };
    const pages = [];
    for await (const page of sync(ctx)) pages.push(page);

    expect(pages).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing', {}],
    ['unparseable', { 'last-modified': 'not-a-date' }],
  ] as const)(
    'falls back to HEAD Last-Modified when GET Last-Modified is %s (#305)',
    async (_label, getHeaders) => {
      const zip = zipSync({ [`CIK${APPLE}.json`]: strToU8(fixtureText(APPLE)) });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) =>
          init?.method === 'HEAD'
            ? new Response(null, { status: 200, headers: { 'last-modified': LM } })
            : new Response(zip, { headers: getHeaders }),
        ),
      );

      const sync = makeCompanyFactsSync({ userAgent: 'test test@example.com' });
      const pages: SyncPage[] = [];
      for await (const page of sync({ mode: 'init', signal: new AbortController().signal })) {
        pages.push(page);
      }

      const last = pages.at(-1);
      expect(last?.records).toHaveLength(0);
      expect(last?.checkpoint).toBe(LM_ISO);
    },
  );

  it('omits checkpoint on the terminal page when HEAD is unparseable and GET omits Last-Modified (#305)', async () => {
    const zip = zipSync({ [`CIK${APPLE}.json`]: strToU8(fixtureText(APPLE)) });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'HEAD'
          ? new Response(null, { status: 200, headers: { 'last-modified': 'not-a-date' } })
          : new Response(zip),
      ),
    );

    const sync = makeCompanyFactsSync({ userAgent: 'test test@example.com' });
    const pages: SyncPage[] = [];
    for await (const page of sync({ mode: 'init', signal: new AbortController().signal })) {
      pages.push(page);
    }

    const last = pages.at(-1);
    expect(last?.records).toHaveLength(0);
    expect(last?.checkpoint).toBeUndefined();
    expect(last && 'checkpoint' in last).toBe(false);
  });
});

describe('a filer whose cik SEC serves as a string, synced into the store (#263)', () => {
  let dir: string | undefined;
  let mirror: EdgarMirror | undefined;

  afterEach(async () => {
    await mirror?.close();
    vi.unstubAllGlobals();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('is held by the store and answers its closed-period frame beside a numeric-cik filer', async () => {
    const zip = zipSync({
      [`CIK${APPLE}.json`]: strToU8(fixtureText(APPLE)),
      [`CIK${VERADERMICS}.json`]: strToU8(fixtureText(VERADERMICS)),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'HEAD'
          ? new Response(null, { status: 200, headers: { 'last-modified': LM } })
          : new Response(zip, { headers: { 'last-modified': LM } }),
      ),
    );
    dir = mkdtempSync(join(tmpdir(), 'companyfacts-sync-test-'));
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });

    await mirror.companyFacts.runSync({ mode: 'init', signal: new AbortController().signal });

    expect(await mirror.companyFactsComplete()).toBe(true);
    const frame = await mirror.getFrames('us-gaap', 'NetIncomeLoss', 'USD', 'CY2024');
    expect(
      frame?.data
        .map((d) => [d.cik, d.entityName, d.val, d.accn])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [320193, 'Apple Inc.', 93736000000, '0000320193-26-000026'],
      [1827635, 'Veradermics, Inc', -26488000, '0001827635-26-000013'],
    ]);
    expect(frame?.pts).toBe(2);
    expect(await mirror.holdsFiler('1827635')).toBe(true);
    expect((await mirror.getCompanyFacts(VERADERMICS))?.cik).toBe(1827635);
  });

  it('preserves the stored checkpoint on refresh when neither HEAD nor GET carries a valid Last-Modified (#305)', async () => {
    const zip = zipSync({ [`CIK${APPLE}.json`]: strToU8(fixtureText(APPLE)) });
    let phase: 'init' | 'refresh' = 'init';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (phase === 'init') {
          return init?.method === 'HEAD'
            ? new Response(null, { status: 200, headers: { 'last-modified': LM } })
            : new Response(zip, { headers: { 'last-modified': LM } });
        }
        return init?.method === 'HEAD'
          ? new Response(null, { status: 200, headers: { 'last-modified': 'garbage' } })
          : new Response(zip);
      }),
    );
    dir = mkdtempSync(join(tmpdir(), 'companyfacts-sync-test-'));
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });

    await mirror.companyFacts.runSync({ mode: 'init', signal: new AbortController().signal });
    expect(await mirror.companyFactsCheckpoint()).toBe(LM_ISO);

    phase = 'refresh';
    await mirror.companyFacts.runSync({ mode: 'refresh', signal: new AbortController().signal });
    expect(await mirror.companyFactsCheckpoint()).toBe(LM_ISO);
  });
});
