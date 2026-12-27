/**
 * @fileoverview The rules behind `secedgar_find_holders`' ranked answer (#369), tabled on
 * positions written by hand: which unit is ranked, how a position's change and its two figures
 * are judged, and which caveats an answer carries. The call around them, on a real store, is in
 * `tests/mcp-server/tools/definitions/find-holders.ranked.test.ts`.
 * @module tests/mcp-server/tools/ranked-holders
 */

import { describe, expect, it } from 'vitest';
import { rankedTable, rankHolders } from '@/mcp-server/tools/ranked-holders.js';
import type {
  PositionKind,
  StoredHolders,
  StoredPosition,
} from '@/services/edgar/mirror/thirteen-f-layer.js';
import { at } from '../../support/assertions.js';

const cikOf = (n: number) => String(n).padStart(10, '0');

/** One stored position of manager `n`, worth $100 a share unless told otherwise. */
const held = (n: number, amount: number, rest: Partial<StoredPosition> = {}): StoredPosition => ({
  accession: `0000000001-26-${String(n).padStart(6, '0')}`,
  amount,
  cik: cikOf(n),
  filed: '2026-11-16',
  form: '13F-HR',
  kind: 'shares',
  name: `MANAGER ${n}`,
  valueUsd: amount > 0 ? amount * 100 : 0,
  ...rest,
});
const as = (kind: PositionKind, n: number, amount: number) => held(n, amount, { kind });
/** Managers `from` to `to`, each with `amount`. */
const each = (from: number, to: number, amount: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => held(from + i, amount));

/** What the store gives for 2026-Q3. Every manager in `prior` filed for that quarter. */
const stored = (
  rows: StoredPosition[],
  { prior = [], priorCovered = true, priorFilers = [], ...rest }: StoredArgs = {},
): StoredHolders => ({
  coverage: {
    filedThrough: '2026-11-30',
    managers: 9000,
    newestCovered: '2026-09-30',
    periodEnd: '2026-09-30',
    priorCovered,
  },
  filings: new Set(rows.map((r) => r.accession)).size,
  prior,
  priorFilers: new Set([...prior.map((r) => r.cik), ...priorFilers.map(cikOf)]),
  rows,
  ...rest,
});
interface StoredArgs {
  filings?: number;
  prior?: StoredPosition[];
  priorCovered?: boolean;
  priorFilers?: number[];
}

const rank = (rows: StoredPosition[], args?: StoredArgs, shown = 20) =>
  rankHolders(stored(rows, args), { cusipGiven: true, shown });
const amounts = ({ holders }: ReturnType<typeof rank>) =>
  holders.map((h) => [Number(h.filer_cik), h.shares_or_principal_amount]);
const caveats = (...args: Parameters<typeof rank>) => rank(...args).caveats.join(' ');

describe('rankHolders — what is ranked', () => {
  it('puts the largest first and equal positions in CIK order', () => {
    expect(amounts(rank([held(3, 50), held(2, 900), held(1, 50), held(4, 1000)]))).toEqual([
      [4, 1000],
      [2, 900],
      [1, 50],
      [3, 50],
    ]);
  });

  it('leaves out a position of zero', () => {
    expect(amounts(rank([held(1, 0), held(2, 5)]))).toEqual([[2, 5]]);
  });

  it.each([
    ['more managers report shares', { sh: 3, prn: 2 }, 'shares', 3],
    ['as many report either', { sh: 2, prn: 2 }, 'shares', 2],
    ['more report principal', { sh: 2, prn: 3 }, 'principal_amount', 3],
  ] as const)('ranks one unit when %s', (_, { sh, prn }, rankedBy, managers) => {
    const rows = [
      ...Array.from({ length: sh }, (_x, i) => as('shares', i + 1, 10)),
      ...Array.from({ length: prn }, (_x, i) => as('principal', i + 101, 9_000_000)),
    ];
    const ranking = rank(rows);
    expect(ranking.rankedBy).toBe(rankedBy);
    expect(ranking.holders).toHaveLength(managers);
  });

  it('counts no zero position towards the unit', () => {
    const ranking = rank([held(1, 0), held(2, 0), held(3, 0), as('principal', 4, 1000)]);
    expect(ranking.rankedBy).toBe('principal_amount');
  });

  it('keeps the unit a security had the quarter before when nobody reports it now', () => {
    const notes = Array.from({ length: 12 }, (_, i) => as('principal', i + 1, 1000));
    const matured = rank([], { prior: notes });
    expect(matured.rankedBy).toBe('principal_amount');
    expect(matured.caveats.join(' ')).toContain('0 managers report this CUSIP for 2026-Q3 and 12');
    expect(rank([as('shares_put', 1, 10)], { prior: notes }).rankedBy).toBe('principal_amount');
    expect(rank([]).rankedBy).toBe('shares');
  });

  it('adds neither options nor the other unit to a manager’s shares', () => {
    const ranking = rank([
      held(1, 100),
      as('shares_put', 1, 7),
      as('shares_call', 1, 8),
      as('principal', 1, 9),
      held(2, 101),
    ]);
    expect(amounts(ranking)).toEqual([
      [2, 101],
      [1, 100],
    ]);
  });

  it('names each manager by the filing the store gives', () => {
    const [holder] = rank([
      held(7, 3, { accession: 'a-1', filed: '2026-11-25', form: '13F-HR/A', valueUsd: undefined }),
    ]).holders;
    expect(holder).toEqual({
      accession_number: 'a-1',
      filer_cik: '0000000007',
      filer_name: 'MANAGER 7',
      filing_date: '2026-11-25',
      form: '13F-HR/A',
      shares_or_principal_amount: 3,
    });
  });
});

describe('rankHolders — amount_change', () => {
  const change = (rows: StoredPosition[], args?: StoredArgs) =>
    at(rank(rows, args).holders).amount_change;

  it.each([
    ['grew', 10, 4, 6],
    ['shrank', 4, 10, -6],
    ['stayed', 4, 4, 0],
  ])('is the difference when the position %s', (_, now, before, difference) => {
    expect(change([held(1, now)], { prior: [held(1, before)] })).toBe(difference);
  });

  it('is the whole position for a manager that filed and held none', () => {
    expect(change([held(1, 10)], { priorFilers: [1] })).toBe(10);
    expect(change([held(1, 10)], { prior: [held(1, 0)] })).toBe(10);
    expect(change([held(1, 10)], { prior: [as('shares_put', 1, 500)] })).toBe(10);
  });

  it('is absent for a manager that filed no 13F-HR for the quarter before', () => {
    expect(change([held(1, 10)], { prior: [held(2, 5)] })).toBeUndefined();
  });

  it('is absent when the quarter before is not stored', () => {
    expect(change([held(1, 10)], { priorCovered: false })).toBeUndefined();
  });

  it('is absent when the manager reported the other unit then', () => {
    const prior = [as('principal', 1, 10)];
    expect(change([held(1, 10)], { prior })).toBeUndefined();
    // Holding both then, its shares are still known.
    expect(change([held(1, 10)], { prior: [...prior, held(1, 4)] })).toBe(6);
  });
});

describe('rankHolders — figures_disagree', () => {
  /** Four managers at $100 a share, and a fifth at `price`. The median stays $100. */
  const fifth = (price: number, others = 4) =>
    at(
      rank([
        ...each(1, others, 10),
        held(9, 1000, { valueUsd: price === 0 ? undefined : price * 1000 }),
      ]).holders,
    ).figures_disagree;

  it.each([
    [200, false],
    [200.001, true],
    [50, false],
    [49.999, true],
    [0.1, true],
    [100_000, true],
  ])('a price of $%d against a median of $100: %s', (price, disagrees) => {
    expect(fifth(price)).toBe(disagrees);
  });

  it('judges nothing by fewer than five prices, nor a position without a value', () => {
    expect(fifth(0.1, 3)).toBeUndefined();
    expect(fifth(0, 5)).toBeUndefined();
  });

  it('keeps the row in its place', () => {
    const ranking = rank([...each(1, 5, 10), held(9, 1000, { valueUsd: 1 })]);
    expect(at(ranking.holders)).toMatchObject({ filer_cik: cikOf(9), figures_disagree: true });
  });
});

describe('rankHolders — caveats', () => {
  it('gives the last filing date stored', () => {
    expect(caveats([held(1, 5)])).toBe(
      'Positions come from 13F-HR filings made through 2026-11-30; a report or amendment filed since is not counted.',
    );
  });

  it('says when no change can be told', () => {
    expect(caveats([held(1, 5)], { priorCovered: false })).toContain(
      'This server has not stored 2026-Q2, so no amount_change is given.',
    );
  });

  it('counts the managers and amounts in options, by side and unit', () => {
    const text = caveats([
      held(1, 5),
      as('shares_put', 1, 1000),
      as('shares_put', 2, 500),
      as('shares_call', 3, 70),
      as('principal_call', 4, 2000),
      as('shares_put', 5, 0),
    ]);
    expect(text).toContain(
      'Options under this CUSIP are not ranked: 2 managers report puts on 1,500 shares, 1 manager reports calls on 70 shares, and 1 manager reports calls on 2,000 of principal.',
    );
  });

  it('counts the managers reporting the unit that is not ranked', () => {
    expect(caveats([held(1, 5), held(2, 5), as('principal', 3, 9)])).toContain(
      '1 manager reports a principal amount of it, which is not ranked or added to the shares.',
    );
    expect(
      caveats([held(1, 5), held(4, 5), ...[1, 2, 3].map((n) => as('principal', n, 9))]),
    ).toContain(
      '2 managers report shares of it, which are not ranked or added to the principal amounts.',
    );
  });

  it('counts the rows shown whose figures disagree, never those past them', () => {
    const rows = [...each(1, 6, 10), held(8, 1000, { valueUsd: 1 }), held(9, 1, { valueUsd: 1 })];
    expect(caveats(rows, {}, 8)).toContain('2 of the 8 rows shown are marked figures_disagree');
    expect(caveats(rows, {}, 7)).toContain('1 of the 7 rows shown is marked figures_disagree');
    expect(caveats(each(1, 6, 10))).not.toContain('figures_disagree');
  });

  describe('a median change of half again or more', () => {
    const moved = (managers: number, now: number) =>
      caveats(each(1, managers, now), { prior: each(1, managers, 100) });

    it.each([
      [400, '4'],
      [150, '1.5'],
      [67, '0.67'],
      [25, '0.25'],
      [2214, '22.1'],
    ])('%d for every 100 is given as %s times', (now, ratio) => {
      expect(moved(10, now)).toContain(
        `The median of the 10 managers that held it in both quarters reports ${ratio} times its 2026-Q2 amount. A stock split moves every position that way, and amount_change is not adjusted for one.`,
      );
    });

    it.each([
      [10, 149],
      [10, 68],
      [10, 100],
      [9, 400],
    ])('%d managers at %d for every 100 say nothing', (managers, now) => {
      expect(moved(managers, now)).not.toContain('median of the');
    });
  });

  describe('a CUSIP most managers did not report the quarter before', () => {
    const fresh = (added: number, kept: number, unknown = 0) =>
      caveats([...each(1, added + kept, 10), ...each(500, 499 + unknown, 10)], {
        prior: each(1, kept, 10),
        priorFilers: Array.from({ length: added }, (_, i) => kept + i + 1),
      });
    const said = 'did not report this CUSIP for 2026-Q2, so theirs is the whole position.';

    it('says so past half of the changes known', () => {
      expect(fresh(6, 5)).toContain(
        `6 of the 11 managers with an amount_change ${said} A new security reads that way, and so does one whose CUSIP changed.`,
      );
      expect(fresh(10, 0, 40)).toContain(`10 of the 10 managers with an amount_change ${said}`);
    });

    it.each([
      [5, 5, 0],
      [9, 0, 0],
      [5, 4, 30],
    ])('says nothing with %d new, %d kept, and %d unknown', (added, kept, unknown) => {
      expect(fresh(added, kept, unknown)).not.toContain('did not report this CUSIP');
    });
  });

  describe('a CUSIP most managers no longer report', () => {
    const gone = (now: number, before: number, cusipGiven = true) =>
      rankHolders(stored(each(1, now, 10), { prior: each(1, before, 10) }), {
        cusipGiven,
        shown: 20,
      }).caveats.join(' ');

    it('gives both counts, and how to find the one that replaced it', () => {
      expect(gone(4, 10)).toContain(
        '4 managers report this CUSIP for 2026-Q3 and 10 did for 2026-Q2, so it may have been retired or replaced in between. Omit cusip to have the one the issuer had at the end of 2026-Q3 looked up.',
      );
      expect(gone(1, 3917)).toContain('1 manager reports this CUSIP for 2026-Q3 and 3,917 did');
      expect(gone(4, 10, false)).not.toContain('Omit cusip');
    });

    it('says so of one nobody reports now, whose empty answer has its own next step', () => {
      expect(gone(0, 88)).toContain('0 managers report this CUSIP for 2026-Q3 and 88 did');
      expect(gone(0, 88)).not.toContain('Omit cusip');
    });

    it.each([
      [5, 10],
      [4, 9],
      [0, 0],
    ])('says nothing at %d now and %d before', (now, before) => {
      expect(gone(now, before)).not.toContain('retired');
    });
  });
});

describe('rankedTable', () => {
  it('marks a figure the filings do not give as unknown', () => {
    const lines = rankedTable(rank([held(1, 5, { valueUsd: undefined })]).holders, 'shares');
    expect(at(lines, 2)).toBe(
      '| 1 | MANAGER 1 | 0000000001 | 5 | unknown | unknown | 13F-HR | 2026-11-16 | 0000000001-26-000001 |',
    );
  });

  it('signs a change and names the unit', () => {
    const { holders } = rank([held(1, 1_000_005), held(2, 7), held(3, 2)], {
      prior: [held(1, 5), held(2, 1007), held(3, 2)],
    });
    const lines = rankedTable(holders, 'principal_amount');
    expect(at(lines)).toContain('| Principal amount |');
    const changes = lines.slice(2).map((line) => line.split(' | ')[5]);
    expect(changes).toEqual(['+1,000,000', '-1,000', '0']);
  });
});
