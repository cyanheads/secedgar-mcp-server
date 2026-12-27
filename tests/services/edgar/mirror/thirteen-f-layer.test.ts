/**
 * @fileoverview The mirror's 13F layer: what it stores of a data set, which quarters it says it
 * covers, how it composes a manager's filings, and that a reader never sees part of a load. It
 * reads through `EdgarMirror`, on the real SQLite store. One case composes several hundred made-up
 * manager quarters both here and with `composeHoldings`, which must agree.
 * @module tests/services/edgar/mirror/thirteen-f-layer
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncMode } from '@cyanheads/mcp-ts-core/mirror';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import { THIRTEEN_F_SETS_URL } from '@/services/edgar/mirror/sec-data-sets.js';
import type { StoredPosition } from '@/services/edgar/mirror/thirteen-f-layer.js';
import {
  type CompositionStep,
  composeHoldings,
  type FiledTable,
  toHoldingRows,
} from '@/services/edgar/thirteen-f.js';
import { type PostedFile, serveDataSets, zipOf } from '../../../support/sec-data-sets.js';
import {
  SET_NAMES,
  type SetFiling,
  type SetRow,
  thirteenFSet,
  thirteenFTables,
} from '../../../support/thirteen-f-set.js';

const Q3 = '2026-09-30';
const Q2 = '2026-06-30';
const NVDA = '67066G104';
const LATER = 'Tue, 22 Dec 2026 15:00:00 GMT';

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
const row = (
  cusip: string,
  amount: number,
  value = amount * 100,
  rest: Partial<SetRow> = {},
): SetRow => ({
  cusip,
  amount,
  value,
  ...rest,
});

describe('the 13F layer', () => {
  let dir: string;
  let mirror: EdgarMirror;
  let files: Map<string, PostedFile>;

  /** Post `sets`, keyed by the quarter each covers, newest first as SEC's page lists them. */
  function post(sets: Partial<Record<keyof typeof SET_NAMES, PostedFile>>) {
    files = new Map(
      Object.entries(SET_NAMES)
        .reverse()
        .flatMap(([period, name]) => {
          const file = sets[period as keyof typeof SET_NAMES];
          return file ? [[name, file] as const] : [];
        }),
    );
    return serveDataSets(THIRTEEN_F_SETS_URL, files);
  }
  const sync = (mode: SyncMode = 'init', signal = new AbortController().signal) =>
    mirror.thirteenF.runSync({ mode, signal });

  const holders = async (cusip: string, periodEnd = Q3) => {
    const found = await mirror.holdersOf(cusip, periodEnd);
    if (!found) throw new Error(`${periodEnd} is not covered`);
    return found;
  };
  const brief = (rows: readonly StoredPosition[]) =>
    rows
      .map((r) => [Number(r.cik), r.kind, r.amount, r.valueUsd])
      .sort((a, b) => (String(a) < String(b) ? -1 : 1));
  /** Shares of `cusip` by CIK. */
  const shares = async (cusip: string, periodEnd = Q3) =>
    Object.fromEntries(
      (await holders(cusip, periodEnd)).rows
        .filter((r) => r.kind === 'shares')
        .map((r) => [Number(r.cik), r.amount]),
    );
  const count = async (sql: string) =>
    (await mirror.thirteenF.raw()).prepare<{ n: number }>(sql).get()?.n;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'thirteen-f-layer-'));
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
  });
  afterEach(async () => {
    await mirror.close();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('sums a filing’s rows per CUSIP and kind, and keeps the kinds apart', async () => {
    post({
      [Q3]: thirteenFSet([
        filing('1', [
          row(NVDA, 100),
          row(NVDA.toLowerCase(), 50),
          row(NVDA, 7, 700, { putCall: 'Put' }),
          row(NVDA, 8, 800, { putCall: 'Call' }),
          row(NVDA, 9, 900, { type: 'PRN' }),
          row('037833100', 5),
        ]),
        filing('2', [row(NVDA, 3)], { name: 'SECOND LLC' }),
      ]),
    });
    await sync();
    const found = await holders(NVDA.toLowerCase());
    expect(brief(found.rows)).toEqual([
      [1, 'principal', 9, 900],
      [1, 'shares', 150, 15_000],
      [1, 'shares_call', 8, 800],
      [1, 'shares_put', 7, 700],
      [2, 'shares', 3, 300],
    ]);
    expect(found.filings).toBe(2);
    expect(found.rows.find((r) => r.cik === '0000000002')).toEqual({
      accession: expect.stringMatching(/^0000000001-26-/),
      amount: 3,
      cik: '0000000002',
      filed: '2026-11-16',
      form: '13F-HR',
      kind: 'shares',
      name: 'SECOND LLC',
      valueUsd: 300,
    });
  });

  it('reads a security no filing lists as held by nobody, in a covered quarter', async () => {
    post({ [Q3]: thirteenFSet([filing('1', [row(NVDA, 1)])]) });
    await sync();
    expect(await holders('000000000')).toMatchObject({ filings: 0, rows: [], prior: [] });
  });

  it('gives the quarter before to compare with, matching a CIK SEC left unpadded', async () => {
    post({
      [Q3]: thirteenFSet([
        filing('0001067983', [row(NVDA, 10)]),
        filing('0000000005', [row(NVDA, 2)]),
        // Filed late for the quarter before, in the newer file.
        filing('7', [row(NVDA, 70)], { period: Q2, filed: '2026-09-20' }),
      ]),
      [Q2]: thirteenFSet([
        filing('1067983', [row(NVDA, 4)], { period: Q2 }),
        filing('6', [row('037833100', 1)], { period: Q2 }),
      ]),
    });
    await sync();
    const found = await holders(NVDA);
    expect(brief(found.rows)).toEqual([
      [1_067_983, 'shares', 10, 1000],
      [5, 'shares', 2, 200],
    ]);
    expect(brief(found.prior)).toEqual([
      [1_067_983, 'shares', 4, 400],
      [7, 'shares', 70, 7000],
    ]);
    // 6 filed and held none; 5 filed nothing, so nothing can be said of its change.
    expect([...found.priorFilers].sort()).toEqual(['0000000006', '0000000007', '0001067983']);
  });

  describe('coverage', () => {
    it('covers nothing before a sync, and answers no quarter', async () => {
      expect(await mirror.newestThirteenFPeriod()).toBeUndefined();
      expect(await mirror.thirteenFCoverage(Q3)).toBeUndefined();
      expect(await mirror.holdersOf(NVDA, Q3)).toBeUndefined();
    });

    it('covers a quarter once the file holding its 45-day deadline is loaded', async () => {
      const q = (period: string, filed: string) =>
        thirteenFSet([filing('1', [row(NVDA, 1)], { period, filed })]);
      post({
        [Q3]: q(Q3, '2026-11-02'),
        [Q2]: q(Q2, '2026-08-03'),
        '2025-12-31': q('2025-12-31', '2026-02-10'),
      });
      await sync();
      const base = { managers: 1, newestCovered: Q3 };
      expect(await mirror.thirteenFCoverage(Q3)).toEqual({
        ...base,
        periodEnd: Q3,
        filedThrough: '2026-11-30',
        priorCovered: true,
      });
      // The March-to-May file is missing, so nothing is known of the quarter before this one.
      expect(await mirror.thirteenFCoverage(Q2)).toEqual({
        ...base,
        periodEnd: Q2,
        filedThrough: '2026-11-30',
        priorCovered: false,
      });
      // Nor of what was filed late for this one after February.
      expect(await mirror.thirteenFCoverage('2025-12-31')).toMatchObject({
        filedThrough: '2026-02-28',
        priorCovered: false,
      });
      expect(await mirror.thirteenFCoverage('2026-03-31')).toBeUndefined();
      expect(await mirror.thirteenFCoverage('2026-12-31')).toBeUndefined();
      expect(await mirror.newestThirteenFPeriod()).toBe(Q3);
      expect((await holders(NVDA, Q2)).prior).toEqual([]);
      expect((await holders(NVDA, Q2)).priorFilers.size).toBe(0);
    });

    it('keeps five files, and drops the oldest with its rows when a sixth arrives', async () => {
      const periods = Object.keys(SET_NAMES) as Array<keyof typeof SET_NAMES>;
      const due = (period: string) => {
        const [, from = ''] = SET_NAMES[period as keyof typeof SET_NAMES].split('-');
        return `${from.slice(5, 9)}-${{ may: '05-15', aug: '08-14', nov: '11-14', feb: '02-14' }[from.slice(2, 5)]}`;
      };
      const set = (period: string) =>
        thirteenFSet([filing('1', [row(NVDA, 1)], { period, filed: due(period) })]);
      const older = periods.slice(0, 6);
      post(Object.fromEntries(older.map((p) => [p, set(p)])));
      await sync();
      expect(await count('SELECT COUNT(*) AS n FROM data_sets')).toBe(5);
      expect(await mirror.thirteenFCoverage('2025-03-31')).toBeUndefined();
      expect(await mirror.thirteenFCoverage('2025-06-30')).toMatchObject({ priorCovered: false });

      post(Object.fromEntries(periods.map((p) => [p, set(p)])));
      await sync('refresh');
      expect(await mirror.thirteenFCoverage('2025-06-30')).toBeUndefined();
      expect(await mirror.newestThirteenFPeriod()).toBe(Q3);
      for (const table of ['filings', 'positions']) {
        expect(await count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(5);
      }
      expect(await count('SELECT COUNT(DISTINCT load) AS n FROM positions')).toBe(5);
    });

    it('leaves out reports for quarters it does not cover, and forms that report no holdings', async () => {
      post({
        [Q3]: thirteenFSet([
          filing('1', [row(NVDA, 1)]),
          filing('2', [row(NVDA, 1)], { period: '2022-06-30' }),
          filing('3', [], { form: '13F-NT' }),
        ]),
      });
      await sync();
      expect(await count('SELECT COUNT(*) AS n FROM filings')).toBe(1);
      expect(await count('SELECT COUNT(*) AS n FROM positions')).toBe(1);
    });
  });

  describe('values', () => {
    it('scales a filing that kept to thousands of dollars, and no other', async () => {
      const cusips = ['A', 'B', 'C', 'D', 'E'].map((c) => c.repeat(9));
      post({
        [Q3]: thirteenFSet([
          filing(
            '80255',
            cusips.map((c) => row(c, 1000, 228)),
          ),
          filing(
            '2',
            cusips.map((c) => row(c, 1000, 228_000)),
          ),
        ]),
      });
      await sync();
      expect(brief((await holders('AAAAAAAAA')).rows)).toEqual([
        [2, 'shares', 1000, 228_000],
        [80_255, 'shares', 1000, 228_000],
      ]);
    });

    describe('an amendment too short to show its unit', () => {
      const FUELS = '292671708';
      const ALCON = 'H01301128';
      /** A table of seven securities at $228 a share, given in thousands. */
      const inThousands = (cik: string, rest: Partial<SetFiling> = {}) =>
        filing(
          cik,
          ['A', 'B', 'C', 'D', 'E', 'F', NVDA].map((c) => row(c, 1000, 228)),
          rest,
        );
      const late = { period: Q2, filed: '2026-09-29', type: 'NEW HOLDINGS' } as const;

      it('takes the unit of the table it amends, unless its own prices rule that out', async () => {
        post({
          [Q3]: thirteenFSet([
            // Greenwich Wealth Management, 2026-Q2: 0001439805-26-000006.
            inThousands('1439805'),
            filing('1439805', [row(FUELS, 300_000, 4353)], { type: 'NEW HOLDINGS' }),
            // Troy Asset Management, 2024-Q2: a table in thousands, then an amendment in dollars.
            inThousands('1601407'),
            filing('1601407', [row(ALCON, 427_118, 38_121_280)], { type: 'NEW HOLDINGS' }),
            // The same first amendment beside a table in dollars.
            filing(
              '3',
              ['A', 'B', 'C', 'D', 'E'].map((c) => row(c, 1000, 228_000)),
            ),
            filing('3', [row(FUELS, 300_000, 4353)], { type: 'NEW HOLDINGS' }),
          ]),
        });
        await sync();
        expect(brief((await holders(FUELS)).rows)).toEqual([
          [1_439_805, 'shares', 300_000, 4_353_000],
          [3, 'shares', 300_000, 4353],
        ]);
        expect(brief((await holders(ALCON)).rows)).toEqual([
          [1_601_407, 'shares', 427_118, 38_121_280],
        ]);
      });

      it('has its total compared in that unit', async () => {
        const moved = [row(NVDA, 1000, 228), row(FUELS, 10_000, 1368)];
        post({
          [Q3]: thirteenFSet([inThousands('1'), filing('1', moved, { type: 'NEW HOLDINGS' })]),
        });
        await sync();
        // 1,596 in both, so the amendment replaces the table.
        expect((await holders('A')).rows).toEqual([]);
        expect(brief((await holders(FUELS)).rows)).toEqual([[1, 'shares', 10_000, 1_368_000]]);
      });

      it('is settled again when SEC replaces the file the table it amends came in', async () => {
        // Files load newest first, so the amendment is stored before the table it amends.
        const newer = thirteenFSet([
          filing('1', [row(FUELS, 300_000, 4353)], late),
          filing('2', [row(NVDA, 1)]),
        ]);
        const original = inThousands('1', { period: Q2 });
        post({ [Q3]: newer, [Q2]: thirteenFSet([original]) });
        await sync();
        const fuels = async () => brief((await holders(FUELS, Q2)).rows);
        expect(await fuels()).toEqual([[1, 'shares', 300_000, 4_353_000]]);

        const inDollars = original.rows.map((r) => ({ ...r, value: 228_000 }));
        post({
          [Q3]: newer,
          [Q2]: thirteenFSet([{ ...original, rows: inDollars }], LATER),
        });
        const reads: Array<Promise<unknown>> = [];
        await mirror.runInit({
          layers: ['13f'],
          signal: new AbortController().signal,
          onProgress: () => reads.push(fuels()),
        });
        const seen = (await Promise.all(reads)).map((r) => JSON.stringify(r));
        expect(seen[0]).toBe('[[1,"shares",300000,4353000]]');
        expect(new Set(seen)).toEqual(new Set([seen[0], '[[1,"shares",300000,4353]]']));
        expect(await fuels()).toEqual([[1, 'shares', 300_000, 4353]]);
      });
    });

    it('gives no value for a position a filing values at 0, nor for a sum that includes one', async () => {
      post({
        [Q3]: thirteenFSet([
          filing('1', [row(NVDA, 5, 0)]),
          filing('2', [row(NVDA, 0, 0)]),
          filing('3', [row(NVDA, 5), row('A', 1), row('B', 1), row('C', 1)]),
          filing('3', [row(NVDA, 6, 0)], { type: 'NEW HOLDINGS' }),
        ]),
      });
      await sync();
      expect(brief((await holders(NVDA)).rows)).toEqual([
        [1, 'shares', 5, undefined],
        [2, 'shares', 0, 0],
        [3, 'shares', 11, undefined],
      ]);
    });
  });

  describe('amendments', () => {
    const others = [row('A', 1), row('B', 2), row('C', 3)];

    it('counts a restated filing once, and names the filing that stands', async () => {
      const original = filing('1', [row(NVDA, 10), ...others]);
      const restated = filing('1', [row(NVDA, 11)], { type: 'RESTATEMENT', filed: '2026-11-25' });
      post({ [Q3]: thirteenFSet([restated, original]) });
      await sync();
      const found = await holders(NVDA);
      expect(found.rows).toEqual([
        expect.objectContaining({ amount: 11, accession: restated.accession, form: '13F-HR/A' }),
      ]);
      expect(found.filings).toBe(2);
      expect((await holders('A')).rows).toEqual([]);
      expect((await holders('A')).filings).toBe(1);
    });

    it('adds a NEW HOLDINGS table, and replaces with one that repeats half', async () => {
      post({
        [Q3]: thirteenFSet([
          filing('1', [row(NVDA, 10), ...others]),
          filing('1', [row(NVDA, 5), row('D', 4)], { type: 'NEW HOLDINGS' }),
          filing('2', [row(NVDA, 10), ...others]),
          filing('2', [row(NVDA, 12), row('A', 1), row('D', 4)], { type: 'NEW HOLDINGS' }),
        ]),
      });
      await sync();
      expect(await shares(NVDA)).toEqual({ 1: 15, 2: 12 });
      expect(await shares('B')).toEqual({ 1: 2 });
      expect(await shares('D')).toEqual({ 1: 4, 2: 4 });
    });

    it('adds nothing for a position a later filing lists unchanged', async () => {
      const original = filing('1', [row(NVDA, 10), ...others]);
      const again = filing('1', [row(NVDA, 10), row('D', 4)], { type: 'NEW HOLDINGS' });
      post({ [Q3]: thirteenFSet([original, again]) });
      await sync();
      expect((await holders(NVDA)).rows).toEqual([
        expect.objectContaining({ amount: 10, valueUsd: 1000, accession: again.accession }),
      ]);
    });

    it('takes the later of two originals, and passes over an amendment with no type', async () => {
      post({
        [Q3]: thirteenFSet([
          filing('1', [row(NVDA, 10)]),
          filing('1', [row(NVDA, 20)]),
          filing('1', [row(NVDA, 99)], { type: '' }),
          // All it filed for the quarter, so all there is to go by.
          filing('2', [row(NVDA, 3)], { type: '' }),
        ]),
      });
      await sync();
      expect(await shares(NVDA)).toEqual({ 1: 20, 2: 3 });
    });

    it('applies an amendment from a later file in the commit that publishes it', async () => {
      const q2 = thirteenFSet([
        filing('1', [row(NVDA, 10), ...others], { period: Q2 }),
        filing('2', [row(NVDA, 5)], { period: Q2 }),
      ]);
      post({ [Q2]: q2 });
      await sync();
      expect(await shares(NVDA, Q2)).toEqual({ 1: 10, 2: 5 });

      const late = { period: Q2, filed: '2026-09-20' };
      const newer = thirteenFSet([
        filing('1', [row(NVDA, 11), ...others], { ...late, type: 'RESTATEMENT' }),
        filing('2', [row('D', 4)], { ...late, type: 'NEW HOLDINGS' }),
        filing('3', [row(NVDA, 1)]),
      ]);
      const reads: Array<Promise<unknown>> = [];
      post({ [Q3]: newer, [Q2]: q2 });
      await mirror.runRefresh({
        layers: ['13f'],
        signal: new AbortController().signal,
        onProgress: () => reads.push(shares(NVDA, Q2)),
      });
      const seen = (await Promise.all(reads)).map((s) => JSON.stringify(s));
      expect(seen.length).toBeGreaterThan(5);
      expect(seen[0]).toBe('{"1":10,"2":5}');
      expect(new Set(seen)).toEqual(new Set(['{"1":10,"2":5}', '{"1":11,"2":5}']));
      expect(await shares(NVDA, Q2)).toEqual({ 1: 11, 2: 5 });
      expect(await shares('D', Q2)).toEqual({ 2: 4 });
    });

    it('settles a quarter again when SEC replaces the file its original came in', async () => {
      const amended = filing('1', [row(NVDA, 1), row('D', 4)], {
        period: Q2,
        filed: '2026-09-20',
        type: 'NEW HOLDINGS',
      });
      const newer = thirteenFSet([amended, filing('3', [row(NVDA, 1)])]);
      const original = (rows: SetRow[]) => [filing('1', rows, { period: Q2 })];
      post({ [Q3]: newer, [Q2]: thirteenFSet(original([row(NVDA, 10), ...others])) });
      await sync();
      expect(await shares(NVDA, Q2)).toEqual({ 1: 11 });
      // The replacement drops three positions, so the same amendment now repeats half of what is left.
      post({ [Q3]: newer, [Q2]: thirteenFSet(original([row(NVDA, 10), row('A', 1)]), LATER) });
      await sync();
      expect(await shares(NVDA, Q2)).toEqual({ 1: 1 });
      expect(await shares('A', Q2)).toEqual({});
    });

    it('composes what `composeHoldings` composes from the same tables', async () => {
      // A small linear congruential generator, so a failure repeats.
      let seed = 20_261_227;
      const next = (below: number) => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return Math.floor((seed / 2_147_483_648) * below);
      };
      const cusips = Array.from({ length: 8 }, (_, i) => `CUSIP000${i}`);
      /** `cents` prices a share at under $0.75, as values in thousands do. */
      const table = (cents: boolean) =>
        cusips
          .filter(() => next(3) > 0)
          .flatMap((c) =>
            Array.from({ length: 1 + next(2) }, () =>
              row(c, 10 * (1 + next(3)), cents ? 1 + next(7) : 20 + next(4000)),
            ),
          );
      const filings: SetFiling[] = [];
      for (let cik = 1; cik <= 400; cik++) {
        const cents = cik % 3 === 0;
        filings.push(filing(String(cik), [...table(cents), row('CUSIP0009', 1, cents ? 1 : 100)]));
        for (let i = next(4); i > 0; i--) {
          const type = next(4) === 0 ? 'RESTATEMENT' : 'NEW HOLDINGS';
          const amended = table(cents && next(4) > 0);
          const rows = next(3) === 0 ? amended : amended.slice(0, 1 + next(3));
          if (rows.length > 0) filings.push(filing(String(cik), rows, { type }));
        }
      }
      post({ [Q3]: thirteenFSet(filings) });
      await sync();

      const stored = new Map<string, [amount: number, usd: number | undefined]>();
      for (const cusip of [...cusips, 'CUSIP0009']) {
        for (const r of (await holders(cusip)).rows)
          stored.set(`${Number(r.cik)} ${cusip}`, [r.amount, r.valueUsd]);
      }
      const composed = new Map<string, [amount: number, usd: number]>();
      let replaced = 0;
      let scaledWithTable = 0;
      for (const [cik, group] of Map.groupBy(filings, (f) => f.cik)) {
        const read = (f: SetFiling, amends?: FiledTable) =>
          toHoldingRows(
            f.rows.map((r) => ({
              cusip: r.cusip,
              investment_discretion: undefined,
              issuer_name: '',
              put_call: undefined,
              shares_or_principal_amount: Number(r.amount),
              shares_or_principal_type: 'SH',
              title_of_class: 'COM',
              value_reported: Number(r.value),
            })),
            f.accession,
            f.filed,
            amends,
          );
        const steps = group.map(
          (f): CompositionStep => ({
            accession: f.accession,
            kind: f.type ? f.type : 'original',
            row: {
              acceptanceDateTime: '',
              accessionNumber: f.accession,
              filingDate: f.filed,
              form: '',
              reportDate: Q3,
            },
            status: 'superseded',
          }),
        );
        const result = await composeHoldings(
          steps,
          read(group[0] as SetFiling),
          async (step, amends) =>
            read(group.find((f) => f.accession === step.accession) as SetFiling, amends),
        );
        if (steps.some((s) => s.kind === 'NEW HOLDINGS' && s.status === 'restatement')) replaced++;
        scaledWithTable += result.inThousands.filter(
          ({ accession }) => (group.find((f) => f.accession === accession)?.rows.length ?? 0) < 5,
        ).length;
        for (const r of result.rows) {
          const key = `${cik} ${r.cusip}`;
          const [amount, usd] = composed.get(key) ?? [0, 0];
          composed.set(key, [
            amount + (r.shares_or_principal_amount ?? 0),
            usd + (r.market_value_usd ?? 0),
          ]);
        }
      }
      expect(replaced).toBeGreaterThan(30);
      expect(scaledWithTable).toBeGreaterThan(30);
      expect(composed.size).toBeGreaterThan(1500);
      expect([...stored].sort()).toEqual([...composed].sort());
    });
  });

  it.each<[string, Partial<Record<string, string>> | SetFiling[], RegExp]>([
    [
      'the rows of one filing in two places',
      (() => {
        const split = filing('1', [row(NVDA, 1)]);
        return [split, filing('2', [row(NVDA, 1)]), split];
      })(),
      /splits the rows of 0000000001-26-/,
    ],
    [
      'a share type it does not know',
      [filing('1', [{ ...row(NVDA, 1), type: 'XX' as 'SH' }])],
      /unreadable share type/,
    ],
    ['no amount', [filing('1', [{ ...row(NVDA, 1), amount: '' }])], /unreadable amount/],
    [
      'a value that is no number',
      [filing('1', [{ ...row(NVDA, 1), value: 'n/a' }])],
      /unreadable value/,
    ],
    [
      'no cover page',
      { 'COVERPAGE.tsv': 'ACCESSION_NUMBER\tAMENDMENTTYPE\tFILINGMANAGER_NAME\n' },
      /unreadable cover page/,
    ],
    [
      'a renamed column',
      { 'SUBMISSION.tsv': 'ACCESSION_NUMBER\tFILED\nx\t1\n' },
      /SUBMISSION\.tsv has no column/,
    ],
  ])(
    'refuses a file with %s, and keeps answering from the ones it has',
    async (_what, broken, message) => {
      post({ [Q2]: thirteenFSet([filing('1', [row(NVDA, 4)], { period: Q2 })]) });
      await sync();
      const tables = Array.isArray(broken)
        ? thirteenFTables(broken)
        : { ...thirteenFTables([filing('1', [row(NVDA, 1)])]), ...broken };
      const good = files.get(SET_NAMES[Q2]) as PostedFile;
      post({
        [Q3]: { lastModified: LATER, zip: zipOf(tables as Record<string, string>) },
        [Q2]: good,
      });
      await expect(sync()).rejects.toThrow(message);
      expect(await mirror.thirteenFCoverage(Q3)).toBeUndefined();
      expect(await mirror.newestThirteenFPeriod()).toBe(Q2);
      expect(await shares(NVDA, Q2)).toEqual({ 1: 4 });
    },
  );

  it('stops for close(), which leaves the store free for the next process', async () => {
    const big = Array.from({ length: 3000 }, (_, i) => row(`C${String(i).padStart(8, '0')}`, 1));
    post({ [Q3]: thirteenFSet([filing('1', big), filing('2', big)]) });
    let pages = 0;
    const running = mirror.runRefresh({
      layers: ['13f'],
      signal: new AbortController().signal,
      onProgress: () => {
        pages += 1;
        if (pages === 4) void mirror.close();
      },
    });
    await expect(running).rejects.toThrow('The EDGAR mirror is closing.');
    await mirror.close();

    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
    expect(await mirror.thirteenFCoverage(Q3)).toBeUndefined();
    await sync('refresh');
    expect(await shares('C00002999')).toEqual({ 1: 1, 2: 1 });
    expect(await count('SELECT COUNT(DISTINCT load) AS n FROM positions')).toBe(1);
  });
});
