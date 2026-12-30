/**
 * @fileoverview `secedgar_screen_insider_trades` (#371): the window a call means, what the answer
 *   says of the dates and trades it lacks, its errors, the staged rows, and both surfaces. Runs over
 *   a stubbed insider source; who and what counts is tabled in insider-screen.test.ts.
 * @module tests/mcp-server/tools/definitions/screen-insider-trades.tool
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screenInsiderTradesTool } from '@/mcp-server/tools/definitions/screen-insider-trades.tool.js';
import type {
  InsiderCoverage,
  InsiderTrade,
  InsiderTradeQuery,
} from '@/services/edgar/insider-trade.js';

vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: vi.fn() }));
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import {
  getCanvasBridge,
  type RegisterDataframeOptions,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarMirror } from '@/services/edgar/mirror/index.js';
import { allText, at, bag, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

/** Wednesday 2026-09-30 is the last filing date stored, so a trade of the 28th was due by then. */
const COVERAGE: InsiderCoverage = {
  filedFrom: '2025-07-01',
  filedThrough: '2026-09-30',
  unread: 0,
};
const LATE =
  'A Form 4 is due two business days after its trade, so many trades since 2026-09-29 were not filed by 2026-09-30.';

const TRADE: InsiderTrade = {
  accession: '0001855747-26-000001',
  code: 'P',
  filed: '2026-09-17',
  form: '4',
  holders: [],
  indirect: false,
  issuerCik: '0001855747',
  issuerName: 'Blend *Labs*, Inc.',
  issuerTicker: 'BLND',
  owners: [
    { cik: '0000000001', name: 'Ghamsari Nima', relationship: 'Director', officerOrDirector: true },
  ],
  price: 2.5,
  shares: 1000,
  sharesAfter: 5000,
  title: 'Class A Common Stock',
  traded: '2026-09-15',
};

/** `count` insiders of one issuer, each with one trade. */
const buyers = (count: number, change: Partial<InsiderTrade> = {}): InsiderTrade[] =>
  Array.from({ length: count }, (_, i) => ({
    ...TRADE,
    accession: `${change.issuerCik ?? TRADE.issuerCik}-${i}`,
    owners: [
      { cik: `P${i}`, name: `Person ${i}`, relationship: 'Director', officerOrDirector: true },
    ],
    sharesAfter: 5000 + i,
    ...change,
  }));

const queries: InsiderTradeQuery[] = [];

/** Serve `groups`, one array per issuer, under `coverage`; `null` for a store with nothing in it. */
function store(groups: InsiderTrade[][], coverage: Partial<InsiderCoverage> | null = {}) {
  vi.mocked(getEdgarMirror).mockReturnValue({
    insiderCoverage: async () => (coverage ? { ...COVERAGE, ...coverage } : undefined),
    async *insiderTrades(query: InsiderTradeQuery) {
      queries.push(query);
      for (const group of groups) {
        query.signal.throwIfAborted();
        yield group;
      }
    },
  } as never);
}

const run = (args: Record<string, unknown> = {}) =>
  runToolContract(screenInsiderTradesTool, args as never);
const answer = async (args?: Record<string, unknown>) => bag((await run(args)).structuredContent);

beforeEach(() => {
  queries.length = 0;
  vi.mocked(getCanvasBridge).mockReturnValue(undefined);
  store([buyers(3)]);
});

describe('the window', () => {
  it.each<[string, Record<string, unknown>, from: string, to: string]>([
    ['neither bound', {}, '2026-09-01', '2026-09-30'],
    ['blank bounds', { traded_after: '', traded_before: '' }, '2026-09-01', '2026-09-30'],
    ['a start alone', { traded_after: '2026-01-05' }, '2026-01-05', '2026-09-30'],
    ['an end alone', { traded_before: '2026-03-31' }, '2026-03-02', '2026-03-31'],
    ['an end past the data', { traded_before: '2026-12-31' }, '2026-09-01', '2026-12-31'],
    ['an end just inside it', { traded_before: '2025-07-10' }, '2025-07-01', '2025-07-10'],
    [
      'one day',
      { traded_after: '2026-08-10', traded_before: '2026-08-10' },
      '2026-08-10',
      '2026-08-10',
    ],
    [
      'other names',
      { start_date: '2026-08-10', date_to: '2026-08-11' },
      '2026-08-10',
      '2026-08-11',
    ],
    ['366 days', { traded_after: '2025-09-30' }, '2025-09-30', '2026-09-30'],
  ])('reads %s', async (_label, args, from, to) => {
    expect(await answer(args)).toMatchObject({
      traded_after: from,
      traded_before: to,
      filed_through: '2026-09-30',
    });
    expect(queries).toEqual([
      expect.objectContaining({ code: 'P', tradedFrom: from, tradedTo: to }),
    ]);
  });

  it('counts a year from the last date stored, not from a later end', async () => {
    const past = { traded_after: '2025-10-15', traded_before: '9999-12-31' };
    expect(await answer(past)).toMatchObject({ traded_before: '9999-12-31' });
  });

  it.each([
    { traded_after: '2026-10-01', traded_before: '2026-09-01' },
    { traded_after: '2026-02-30' },
    { traded_before: '2026-9-1' },
  ])('refuses %o before reading anything', async (args) => {
    expect(wireError(await run(args))).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(queries).toEqual([]);
  });
});

describe('errors', () => {
  it.each([
    ['nothing stored', null],
    ['no mirror', undefined],
  ])('fails with its own reason with %s', async (_label, coverage) => {
    if (coverage === null) store([], null);
    else vi.mocked(getEdgarMirror).mockReturnValue(undefined);
    const result = await run();

    expect(wireError(result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'insider_data_not_loaded' },
    });
    expect(allText(result)).toContain('secedgar_get_insider_transactions');
  });

  it.each([
    [{ traded_before: '2025-06-30' }, 'No trades on or before 2025-06-30 are stored'],
    [{ traded_after: '2026-10-01' }, 'No trades on or after 2026-10-01 are stored'],
    [
      { traded_after: '2020-01-01', traded_before: '2020-02-01' },
      'No trades between 2020-01-01 and 2020-02-01 are stored',
    ],
  ])('names the dates stored for %o, wholly outside them', async (args, lead) => {
    const result = await run(args);

    expect(wireError(result)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'window_not_covered',
        filed_from: '2025-07-01',
        filed_through: '2026-09-30',
      },
    });
    expect(allText(result)).toContain(
      `${lead}: the Form 4s stored were filed from 2025-07-01 to 2026-09-30.`,
    );
  });

  it('offers both ends of a window past 366 days, and each offer is one the tool takes', async () => {
    const result = await run({ traded_after: '2025-09-29' });

    expect(wireError(result)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'window_too_long' },
    });
    expect(allText(result)).toContain(
      'Pass traded_after=2025-09-30 to read its last 366, or traded_before=2026-09-29 with the same traded_after to read its first.',
    );
    for (const args of [
      { traded_after: '2025-09-30' },
      { traded_after: '2025-09-29', traded_before: '2026-09-29' },
    ]) {
      expect((await run(args)).isError).toBeFalsy();
    }
  });

  it('ends with the caller’s cancel, not with an answer', async () => {
    const stop = new AbortController();
    vi.mocked(getEdgarMirror).mockReturnValue({
      insiderCoverage: async () => COVERAGE,
      async *insiderTrades({ signal }: InsiderTradeQuery) {
        yield buyers(3);
        stop.abort();
        signal.throwIfAborted();
      },
    } as never);
    const result = await runToolContract(
      screenInsiderTradesTool,
      {},
      { context: { signal: stop.signal } },
    );

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });
});

describe('what the answer says it lacks', () => {
  const notice = async (args: Record<string, unknown>) => String((await answer(args)).notice ?? '');
  const settled = { traded_after: '2026-08-01', traded_before: '2026-09-28' };

  it('says nothing of a window whose filings are all due and stored', async () => {
    expect(await notice(settled)).toBe('');
  });

  it('says recent trades are still being filed, across a weekend too', async () => {
    expect(await notice({ traded_before: '2026-09-29' })).toBe(LATE);
    // Monday: Friday’s trades are not due until Tuesday.
    store([buyers(3)], { filedThrough: '2026-09-28' });
    expect(await notice({})).toContain('so many trades since 2026-09-25 were not filed');
  });

  it('says a window starts before the data, runs past it, and holds unread filings, all at once', async () => {
    store([buyers(3)], { filedFrom: '2026-07-01', unread: 2 });
    const all = [
      'The Form 4s stored were filed from 2026-07-01 on, so most trades before that date are missing.',
      'The window runs past 2026-09-30, the last filing date stored, so later trades are missing.',
      LATE,
      '2 Form 4s filed by 2026-09-30 could not be read yet, so any trades there are missing.',
    ].join(' ');
    const wide = { traded_after: '2026-06-01', traded_before: '2026-10-15' };

    expect(await notice(wide)).toBe(all);
    expect(allText(await run(wide))).toContain(
      '2 Form 4s filed by 2026-09-30 could not be read yet',
    );
    // On an empty answer too.
    store([], { filedFrom: '2026-07-01', unread: 2 });
    expect(await notice(wide)).toBe(
      `No open-market purchase by an officer or director is stored for trade dates between 2026-06-01 and 2026-10-15. ${all}`,
    );
  });

  it('names issuers whose trades state no number of shares, and marks the ones listed', async () => {
    const unsized = { ...TRADE, code: 'S' as const, accession: 'z', shares: 0 };
    const sellers = buyers(3, { code: 'S', issuerName: 'Hinge Health, Inc.' });
    store([
      [...sellers, { ...unsized, issuerName: 'Hinge Health, Inc.' }],
      [{ ...unsized, issuerName: 'Service_Titan_, Inc.', issuerCik: '2' }],
    ]);
    const result = await run({ ...settled, transaction_type: 'sale' });
    const { issuers, notice: said } = bag(result.structuredContent);

    expect(issuers).toEqual([expect.objectContaining({ trades: 3, unsized_trades: 1 })]);
    expect(readCommonMark(String(said))).toBe(
      'No figure includes 2 sales filed without a number of shares, which most of those Form 4s give in a footnote: Hinge Health, Inc. (1); Service_Titan_, Inc. (1). Read them with secedgar_get_insider_transactions.',
    );
    expect(allText(result)).toContain('1 more sale filed without a number of shares, not included');
  });

  it('counts the issuers min_value_usd leaves out for having no value', async () => {
    const unpriced = { price: undefined, unpriced: 'no_price' as const };
    store([buyers(3), buyers(3, { ...unpriced, issuerCik: '2' })]);

    expect(await answer({ ...settled, min_value_usd: 7500 })).toMatchObject({
      total_issuers: 1,
      notice:
        'min_value_usd left out 1 issuer with 3 or more insiders and no value_usd, since a trade there has no usable price.',
    });
    expect(await answer({ ...settled, min_value_usd: 7500.01 })).toMatchObject({
      total_issuers: 0,
      notice: expect.stringMatching(
        /^No issuer with 3 insiders or more reached min_value_usd .* Lower min_value_usd or leave it out\. min_value_usd left out 1 issuer/,
      ),
    });
  });

  it('gives the min_insiders that would list some issuers', async () => {
    store([buyers(2), buyers(1, { issuerCik: '2' })]);

    expect(await notice(settled)).toBe(
      'No issuer had 3 or more insiders with an open-market purchase between 2026-08-01 and 2026-09-28. The most any had is 2: pass min_insiders=2 to list those.',
    );
    expect(await answer({ ...settled, min_insiders: 2 })).toMatchObject({ total_issuers: 1 });
  });
});

describe('the list', () => {
  const settled = { traded_after: '2026-08-01', traded_before: '2026-09-28' };

  it('gives one row per issuer, alike on both surfaces', async () => {
    const result = await run(settled);

    expect(result.structuredContent).toMatchObject({
      transaction_type: 'purchase',
      total_issuers: 1,
      issuers: [
        {
          issuer_name: 'Blend *Labs*, Inc.',
          issuer_cik: '0001855747',
          issuer_ticker: 'BLND',
          insiders: 3,
          trades: 3,
          shares: 3000,
          value_usd: 7500,
          first_trade: '2026-09-15',
          last_trade: '2026-09-15',
        },
      ],
    });
    const text = readCommonMark(allText(result));
    expect(text).toContain(
      'traded 2026-08-01 to 2026-09-28, from Form 4s filed through 2026-09-30',
    );
    expect(text).toContain('1 issuer found, 1 shown');
    expect(text).toContain(
      '⟨strong⟩Blend *Labs*, Inc.⟨/strong⟩ (BLND, CIK 0001855747): 3 insiders, 3 trades, 3,000 shares, $7.50K ($7,500) | 2026-09-15 to 2026-09-15',
    );
  });

  it('gives an issuer with an unusable price no value, and never a zero or a part of one', async () => {
    // United Microelectronics sells in New Taiwan dollars.
    const [first, ...rest] = buyers(3, { issuerTicker: undefined });
    store([[{ ...first, unpriced: 'other_currency' } as InsiderTrade, ...rest]]);
    const result = await run(settled);
    const [issuer] = bag(result.structuredContent).issuers as unknown[];

    expect(issuer).toMatchObject({ trades: 3, unpriced_trades: 1 });
    expect(issuer).not.toHaveProperty('value_usd');
    expect(issuer).not.toHaveProperty('issuer_ticker');
    expect(allText(result)).toContain('value unknown (1 of the 3 trades has no usable price)');
    expect(allText(result)).not.toContain('$');
  });

  it('cuts at limit, says so, and names the way to the rest', async () => {
    store(['1', '2', '3'].map((issuerCik) => buyers(3, { issuerCik })));

    expect(await answer({ ...settled, limit: 2 })).toMatchObject({
      total_issuers: 3,
      issuers: [{ issuer_cik: '1' }, { issuer_cik: '2' }],
      truncated: true,
      shown: 2,
      cap: 2,
      notice: 'Raise limit (at most 100) or min_insiders, or shorten the window.',
    });
    expect(await answer({ ...settled, limit: 3 })).not.toHaveProperty('truncated');
  });
});

describe('the dataframe', () => {
  it('stages only eligible TKO reports and includes a priced BNED purchase at the floor', async () => {
    const registerDataframe = vi.fn(async (_ctx: unknown, { rows }: RegisterDataframeOptions) => ({
      tableName: 'df_ABCDE_FGHIJ',
      rowCount: rows.length,
      expiresAt: '2026-10-01T00:00:00.000Z',
      columnSchema: [],
    }));
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
    const reports = [
      ['fund', 'Endeavor Group Holdings, Inc.', false],
      ['durban', 'Durban Egon', true],
      ['emanuel', 'Emanuel Ariel', true],
    ] as const;
    const purchases = [
      [600, 154.58, 1_686_968],
      [1202, 155.42, 1_629_080],
      [9201, 156.85, 1_697_371],
      [62_597, 157.78, 1_759_968],
      [20_561, 158.47, 1_780_529],
    ] as const;
    const tko = reports.flatMap(([accession, name, officerOrDirector]) =>
      purchases.map(([shares, price, balance]) => ({
        ...TRADE,
        accession,
        issuerTicker: 'TKO',
        issuerName: 'TKO Group Holdings, Inc.',
        issuerCik: '0001973266',
        owners: [
          {
            cik: accession,
            name,
            officerOrDirector,
            relationship: officerOrDirector ? 'Director' : '10% Owner',
          },
        ],
        indirect: true,
        holders:
          accession === 'durban'
            ? ['endeavor operating', 'endeavor group']
            : ['endeavor operating'],
        shares,
        price,
        sharesAfter: accession === 'durban' && shares === 1202 ? 1_688_170 : balance,
      })),
    );
    const bned = {
      ...TRADE,
      issuerCik: '0001634117',
      issuerTicker: 'BNED',
      issuerName: 'Barnes & Noble Education, Inc.',
      shares: 208_200,
      price: 0.05,
    };
    store([tko, [bned]]);
    const result = await run({ min_insiders: 1, min_value_usd: 10_410 });
    expect(result.structuredContent).toMatchObject({
      issuers: [
        { issuer_ticker: 'TKO', trades: 5, insiders: 1, shares: 94_161, value_usd: 14_857_596.02 },
        { issuer_ticker: 'BNED', trades: 1, value_usd: 10_410 },
      ],
    });
    expect(allText(result)).toContain('94,161 shares');
    expect(allText(result)).toContain('$10,410');
    const { rows } = at(at(registerDataframe.mock.calls), 1) as RegisterDataframeOptions;
    expect(rows).toHaveLength(6);
    expect(rows.slice(0, 5).map((r) => r.accession_number)).toEqual(Array(5).fill('durban'));
    expect(rows[5]).toMatchObject({ price_per_share: 0.05, unpriced: null });
  });

  it('stages the counted trades of every issuer found, past limit, with why a price is unusable', async () => {
    const registerDataframe = vi.fn(async (_ctx: unknown, { rows }: RegisterDataframeOptions) => ({
      tableName: 'df_ABCDE_FGHIJ',
      rowCount: rows.length,
      expiresAt: '2026-10-01T00:00:00.000Z',
      columnSchema: [],
    }));
    vi.mocked(getCanvasBridge).mockReturnValue({ registerDataframe } as never);
    const joint = {
      ...TRADE,
      accession: 'joint',
      indirect: true,
      nature: 'By Fund',
      unpriced: 'over_10000' as const,
      price: 25_000,
      owners: [
        ...TRADE.owners,
        { cik: '0000000002', name: 'A Fund', relationship: '10% Owner', officerOrDirector: false },
      ],
    };
    store([[...buyers(3), joint], buyers(3, { issuerCik: '2' }), buyers(1, { issuerCik: '3' })]);
    const result = await run({ limit: 1 });
    const { rows } = at(at(registerDataframe.mock.calls), 1) as RegisterDataframeOptions;

    // Three trades and the joint one, three more past limit, none of the issuer with one insider.
    expect(rows).toHaveLength(7);
    expect(rows[3]).toEqual({
      issuer_cik: '0001855747',
      issuer_ticker: 'BLND',
      issuer_name: 'Blend *Labs*, Inc.',
      insider_cik: '0000000001',
      reporting_person: 'Ghamsari Nima',
      reporting_person_cik: '0000000001',
      relationship: 'Director',
      joint_filers: 'A Fund (CIK 0000000002, 10% Owner)',
      security_title: 'Class A Common Stock',
      transaction_date: '2026-09-15',
      filing_date: '2026-09-17',
      transaction_code: 'P',
      transaction_type: 'purchase',
      shares_traded: 1000,
      price_per_share: 25_000,
      unpriced: 'over_10000',
      shares_owned_after: 5000,
      ownership_type: 'indirect',
      ownership_nature: 'By Fund',
      accession_number: 'joint',
      form: '4',
    });
    expect(rows[0]).toMatchObject({ joint_filers: null, unpriced: null, ownership_type: 'direct' });
    expect(result.structuredContent).toMatchObject({
      dataset: { name: 'df_ABCDE_FGHIJ', row_count: 7 },
      notice: `Full set staged as df_ABCDE_FGHIJ (7 rows) — use secedgar_dataframe_describe to inspect its columns, then secedgar_dataframe_query to analyze it with SQL. ${LATE}`,
    });
    expect(allText(result)).toContain('Dataset: df_ABCDE_FGHIJ (7 rows');
  });
});
