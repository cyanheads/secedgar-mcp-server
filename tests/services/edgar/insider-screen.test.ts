/**
 * @fileoverview The insider screen: who and what counts at one issuer, when it has a value, and how
 *   issuers rank. The cases are Form 4s of 2026-Q3; which rows repeat a trade is tabled in
 *   repeated-trades.test.ts, and which prices are usable in trade-price.test.ts.
 * @module tests/services/edgar/insider-screen
 */

import { describe, expect, it } from 'vitest';
import {
  type ScreenFilters,
  screenInsiderTrades,
  screenIssuer,
} from '@/services/edgar/insider-screen.js';
import type { InsiderTrade, TradeOwner } from '@/services/edgar/insider-trade.js';

const person = (name: string, relationship = 'Director'): TradeOwner => ({
  cik: name,
  name,
  relationship,
  officerOrDirector: relationship !== '10% Owner',
});

const TRADE: InsiderTrade = {
  accession: 'a',
  code: 'P',
  filed: '2026-08-19',
  form: '4',
  holders: [],
  indirect: false,
  issuerCik: '0001855747',
  issuerName: 'Blend Labs, Inc.',
  issuerTicker: 'BLND',
  owners: [person('One')],
  price: 10,
  shares: 100,
  sharesAfter: 1000,
  title: 'Class A Common Stock',
  traded: '2026-08-17',
};

/** A trade on a filing of its own by `name`, holding a balance no other trade has. */
const by = (name: string, change: Partial<InsiderTrade> = {}): InsiderTrade => ({
  ...TRADE,
  accession: name,
  owners: [person(name)],
  sharesAfter: 1000 + name.length * 7 + name.charCodeAt(0),
  ...change,
});

const screened = (trades: InsiderTrade[]) => {
  const issuer = screenIssuer(trades);
  if (!issuer) throw new Error('No insider traded.');
  return issuer;
};

describe('screenIssuer', () => {
  it('counts the owners of one joint filing as one insider', () => {
    // Blend Labs, 2026-08-17: seven owners on one Form 4.
    const owners = ['One', 'Two', 'Three', 'Four'].map((name) => person(name));
    const issuer = screened([{ ...TRADE, owners }]);

    expect(issuer).toMatchObject({ insiders: 1, shares: 100, valueUsd: 1000 });
    expect(issuer.counted).toHaveLength(1);
  });

  it('counts two directors who each buy the same number of shares directly', () => {
    const issuer = screened([
      by('One', { sharesAfter: 500 }),
      by('Two', { accession: 'b', sharesAfter: 500 }),
    ]);

    expect(issuer).toMatchObject({ insiders: 2, shares: 200, valueUsd: 2000 });
    expect(issuer.counted).toHaveLength(2);
  });

  it('counts a trade related filers report once, and its filers as one insider', () => {
    // Life Time, 2026-08-10: a fund lists its parts, and a director it appointed files the total.
    const fund = {
      accession: 'fund',
      owners: [
        person('Green Equity Investors VI, L.P.', '10% Owner'),
        person('Fund Director', 'Director'),
      ],
    };
    const issuer = screened([
      by('fund', { ...fund, shares: 5_025_751, sharesAfter: 5_800_858, price: 43.16 }),
      by('fund', { ...fund, shares: 84_836, sharesAfter: 97_921, price: 43.16 }),
      by('fund', { ...fund, shares: 8512, sharesAfter: 9825, price: 43.16 }),
      by('DANHAKL JOHN G', {
        shares: 5_119_099,
        sharesAfter: 5_908_604,
        price: 43.16,
        indirect: true,
        holders: ['green equity investors vi'],
      }),
      // His own trade a day later adds no second insider.
      by('DANHAKL JOHN G', { accession: 'own', traded: '2026-08-18', shares: 1, price: 40 }),
    ]);

    expect(issuer).toMatchObject({
      insiders: 1,
      shares: 5_119_100,
      valueUsd: 220_940_352.84,
      firstTrade: '2026-08-17',
      lastTrade: '2026-08-18',
    });
    expect(new Set(issuer.counted.map((trade) => trade.insiderCik)).size).toBe(1);
    expect(issuer.counted.map(({ trade }) => trade.accession)).toEqual([
      'fund',
      'fund',
      'fund',
      'own',
    ]);
  });

  it('counts once a trade directors tie to a fund that files as a 10% owner alone', () => {
    // Loar Holdings, 2026-11-17: four directors and the fund's managers report one sale by Riva IV CV.
    const names = { indirect: true, holders: ['abrams capital partners ii', 'riva iv cv'] };
    const directors = [
      by('Abrams', { ...names, sharesAfter: 32_013_454 }),
      ...['Carpenito', 'Bomberg', 'Bobbili'].map((name) =>
        by(name, { ...names, sharesAfter: 31_401_634 }),
      ),
    ];
    const fund = by('fund', {
      ...names,
      owners: [
        person('Abrams Capital, LLC', '10% Owner'),
        person('Abrams Capital Partners II, L.P.', '10% Owner'),
      ],
      sharesAfter: 32_013_454,
    });
    const issuer = screened([...directors, fund]);

    expect(issuer).toMatchObject({ insiders: 1, shares: 100, valueUsd: 1000 });
    expect(issuer.counted.map(({ trade }) => trade.accession)).toEqual(['Abrams']);
    // Without the fund's filing nothing says the two holdings are one sale's.
    expect(screened(directors)).toMatchObject({ insiders: 2, shares: 200 });
  });

  it('leaves out a filing by 10% owners alone, and keeps one a director is on', () => {
    const holder = person('Fund', '10% Owner');
    const alone = by('Fund', { owners: [holder] });

    expect(screenIssuer([alone])).toBeUndefined();
    expect(screened([alone, by('One')])).toMatchObject({ insiders: 1, shares: 100 });
    expect(screened([{ ...alone, owners: [holder, person('Partner')] }]).insiders).toBe(1);
  });

  it('uses an excluded filing to connect the TKO directors without counting its owners', () => {
    const shared = { indirect: true, shares: 1202, price: 155.42, sharesAfter: 1_629_080 };
    const durban = by('Durban', {
      ...shared,
      sharesAfter: 1_688_170,
      holders: ['endeavor group', 'endeavor operating'],
    });
    const emanuel = by('Emanuel', { ...shared, holders: ['endeavor operating'] });
    const fund = by('fund', {
      ...shared,
      owners: [person('Endeavor Group Holdings, Inc.', '10% Owner')],
      holders: ['endeavor operating'],
    });
    for (const [a, b] of [
      [durban, emanuel],
      [emanuel, durban],
    ] as const) {
      for (const rows of [
        [a, b, fund],
        [fund, a, b],
        [a, fund, b],
      ]) {
        const issuer = screened(rows);
        expect(issuer).toMatchObject({ insiders: 1, shares: 1202, valueUsd: 186_814.84 });
        expect(issuer.counted.map(({ trade }) => trade)).toEqual([a]);
      }
    }
    expect(screened([durban, emanuel]).insiders).toBe(2);
    expect(screened([durban, emanuel, { ...fund, shares: 100 }]).insiders).toBe(2);
  });

  it('keeps the Alliance director’s detail when a fund links it to another director’s total', () => {
    // Alliance HealthCare, 2010-11-01. One director adds other holdings to the largest balance.
    const detail = [
      [25_307, 1_759_258],
      [5061, 351_899],
      [2531, 175_949],
      [342_101, 24_902_611],
    ] as const;
    const lane = detail.map(([shares, sharesAfter]) =>
      by('Lane', { shares, sharesAfter, indirect: true, holders: ['oaktree'] }),
    );
    const fund = lane.map((row) => ({
      ...row,
      accession: 'fund',
      owners: [person('Oaktree LLC', '10% Owner')],
      sharesAfter: row.shares === 342_101 ? 23_782_451 : row.sharesAfter,
    }));
    const harmon = [
      [342_101, 23_782_451],
      [32_899, 2_287_106],
    ] as const;
    const totals = harmon.map(([shares, sharesAfter]) =>
      by('Harmon', { shares, sharesAfter, indirect: true, holders: ['oaktree'] }),
    );
    for (const rows of [
      [...fund, ...lane, ...totals],
      [...totals, ...lane, ...fund],
    ]) {
      const issuer = screened(rows);
      expect(issuer).toMatchObject({ insiders: 1, shares: 375_000 });
      expect(issuer.counted.map(({ trade }) => trade)).toEqual(lane);
    }
  });

  it('keeps both eligible lots when only an excluded filing breaks one down', () => {
    const owners = [person('Alpine LLC', '10% Owner')];
    const excluded = [300, 300, 400].map((shares) =>
      by('fund', { owners, shares, sharesAfter: shares }),
    );
    const purchases = [500, 500].map((shares) =>
      by('Lee', { shares, sharesAfter: shares, indirect: true, holders: ['alpine'] }),
    );
    expect(screened([...excluded, ...purchases]).counted.map(({ trade }) => trade)).toEqual(
      purchases,
    );
  });

  it('matches both Alliance subtotals only with the holders and a corroborating balance', () => {
    const holders = ['alliance-mts i', 'alliance-mts ii', 'mts health'];
    const lane = [
      [40_491, 1_733_951, 'mts health'],
      [8098, 346_838, 'alliance-mts i'],
      [4049, 173_418, 'alliance-mts ii'],
      [547_362, 24_560_510, 'oaktree'],
    ] as const;
    const detail = lane.map(([shares, sharesAfter, holder]) =>
      by('Lane', { shares, sharesAfter, indirect: true, holders: [holder] }),
    );
    const fund = detail.map((row) => ({
      ...row,
      accession: 'fund',
      owners: [...holders, 'oaktree'].map((name) => person(`${name} LLC`, '10% Owner')),
      sharesAfter: row.shares === 547_362 ? 23_440_350 : row.sharesAfter,
    }));
    const summary = (name: string, sharesAfter: number, names: string[]) => [
      by(name, { shares: 547_362, sharesAfter: 23_440_350, holders: ['oaktree'], indirect: true }),
      by(name, { shares: 52_638, sharesAfter, holders: names, indirect: true }),
    ];
    const bendikson = summary('Bendikson', 22_254_207, holders);
    const harmon = summary('Harmon', 2_254_207, holders);
    const rows = [...detail, ...fund, ...bendikson, ...harmon];
    expect(
      screened([
        ...detail,
        ...fund,
        ...harmon,
        ...summary('Bendikson', 22_254_207, holders.toReversed()),
      ]).shares,
    ).toBe(600_000);
    for (const input of [rows, rows.toReversed()]) {
      expect(screened(input).shares).toBe(600_000);
    }
    expect(screened([...detail, ...fund, ...bendikson]).shares).toBe(652_638);
    expect(
      screened([...detail, ...fund, ...harmon, ...summary('Other', 22_254_207, ['mts health'])])
        .shares,
    ).toBe(652_638);
  });

  it('keeps eligible matches when a longer excluded filing reports the same lots', () => {
    // Old Dominion Freight Line, 2010-10-13. Two reports repeat a lot and one lists a second.
    const lot = { indirect: true, holders: ['trust one'], shares: 2650, sharesAfter: 133_179 };
    const single = by('One', lot);
    const pair = by('Two', lot);
    const other = by('Three', { ...lot, owners: [person('Three', '10% Owner')] });
    const rows = [single, pair, { ...pair }, other, { ...other }, { ...other, shares: 139 }];
    expect(screened(rows)).toMatchObject({ insiders: 1, shares: 5300 });
  });

  it('keeps one eligible total when an excluded filing supplies the only breakdown', () => {
    const owners = [person('Alpine LLC', '10% Owner')];
    const excluded = [600, 400].map((shares) =>
      by('fund', { owners, shares, sharesAfter: shares * 2 }),
    );
    const totals = ['Lee', 'Roe'].map((name) =>
      by(name, { shares: 1000, sharesAfter: 2000, indirect: true, holders: ['alpine'] }),
    );
    expect(screened([...excluded, ...totals])).toMatchObject({ shares: 1000, insiders: 1 });
  });

  it('has no value once a price can’t be used, whatever the others are worth', () => {
    const issuer = screened([
      by('One'),
      by('Two', { price: 230, unpriced: 'other_currency' }),
      by('Three', { price: undefined, unpriced: 'no_price' }),
    ]);

    expect(issuer).toMatchObject({ insiders: 3, shares: 300, unpricedTrades: 2 });
    expect(issuer).not.toHaveProperty('valueUsd');
  });

  it('sets aside a trade filed at zero shares, its person and price with it', () => {
    // Hinge Health: a director’s Form 4 gives the size of its funds’ sales in a footnote.
    const unsized = by('Robinson', { shares: 0, price: 0, unpriced: 'zero_price' });

    expect(screened([unsized, by('One')])).toMatchObject({
      insiders: 1,
      shares: 100,
      valueUsd: 1000,
      unpricedTrades: 0,
      unsizedTrades: 1,
    });
    expect(screened([unsized])).toMatchObject({ insiders: 0, counted: [], unsizedTrades: 1 });
  });

  it('names the issuer as its latest filing does, with the latest ticker one states', () => {
    // Everpure, once Pure Storage; the newest filing gives no ticker.
    const old = { issuerName: 'Pure Storage, Inc.', issuerTicker: 'PSTG', filed: '2026-01-06' };
    const renamed = { issuerName: 'Everpure, Inc.', issuerTicker: 'P', filed: '2026-08-10' };
    const newest = { issuerName: 'Everpure, Inc.', issuerTicker: undefined, filed: '2026-08-11' };

    expect(screened([by('Two', renamed), by('Three', newest), by('One', old)])).toMatchObject({
      issuerName: 'Everpure, Inc.',
      issuerTicker: 'P',
    });
    expect(screened([by('One', { issuerTicker: undefined })]).issuerTicker).toBeUndefined();
  });

  it('adds fractional shares and cents without binary noise', () => {
    const issuer = screened([
      by('One', { shares: 0.1, price: 0.1 }),
      by('Two', { shares: 0.2, price: 0.1 }),
    ]);

    expect(issuer.shares).toBe(0.3);
    expect(issuer.valueUsd).toBe(0.03);
  });
});

describe('screenInsiderTrades', () => {
  async function* issuers(...groups: InsiderTrade[][]) {
    yield* groups;
  }
  /** `count` insiders of the issuer `cik` buying at `price` each, or at none. */
  const buyers = (cik: string, count: number, price?: number) =>
    ['One', 'Two', 'Three', 'Four'].slice(0, count).map((name) =>
      by(name, {
        issuerCik: cik,
        issuerName: `Issuer ${cik}`,
        price,
        ...(price === undefined && { unpriced: 'no_price' as const }),
      }),
    );
  const ranking = async (filters: ScreenFilters, ...groups: InsiderTrade[][]) => {
    const screen = await screenInsiderTrades(issuers(...groups), filters);
    return { ...screen, ranked: screen.ranked.map((issuer) => issuer.issuerCik) };
  };

  it('ranks by insiders, then value with none last, then CIK', async () => {
    const { ranked, mostInsiders } = await ranking(
      { minInsiders: 1 },
      buyers('6', 2),
      buyers('5', 2, 1),
      buyers('4', 2, 1),
      buyers('3', 2, 9),
      buyers('2', 3),
      buyers('1', 1, 5000),
    );

    expect(ranked).toEqual(['2', '3', '4', '5', '6', '1']);
    expect(mostInsiders).toBe(3);
  });

  it('keeps issuers with enough insiders, and says the most any had', async () => {
    const groups = [buyers('1', 2, 1), buyers('2', 3, 1)];

    expect(await ranking({ minInsiders: 3 }, ...groups)).toMatchObject({
      ranked: ['2'],
      mostInsiders: 3,
    });
    expect(await ranking({ minInsiders: 4 }, ...groups)).toMatchObject({
      ranked: [],
      mostInsiders: 3,
    });
  });

  it('leaves out issuers under the value floor, and counts apart those with no value', async () => {
    const groups = [
      buyers('1', 2, 5), // $1,000
      buyers('2', 2, 4.99),
      buyers('3', 2),
      // Too few insiders, so the floor isn’t what leaves it out.
      buyers('4', 1),
    ];

    expect(await ranking({ minInsiders: 2, minValueUsd: 1000 }, ...groups)).toMatchObject({
      ranked: ['1'],
      unvalued: 1,
    });
    // A floor of zero asks nothing of the value.
    for (const minValueUsd of [0, undefined]) {
      expect(await ranking({ minInsiders: 2, minValueUsd }, ...groups)).toMatchObject({
        ranked: ['1', '2', '3'],
        unvalued: 0,
      });
    }
  });

  it('lists trades filed at zero shares at every issuer, ranked or not', async () => {
    const zero = (cik: string) => by('Robinson', { issuerCik: cik, issuerName: cik, shares: 0 });
    const screen = await ranking(
      { minInsiders: 2 },
      [...buyers('1', 2, 1), zero('1')],
      [zero('2'), zero('2')],
      buyers('3', 2, 1),
    );

    expect(screen).toMatchObject({
      ranked: ['1', '3'],
      mostInsiders: 2,
      unsized: [{ trades: 1 }, { issuerName: '2', trades: 2 }],
    });
  });

  it('answers a window with no trades', async () => {
    expect(await ranking({ minInsiders: 1 })).toEqual({
      mostInsiders: 0,
      ranked: [],
      unsized: [],
      unvalued: 0,
    });
    // Nor does an issuer whose only trades have no size, however low the filter.
    const zero = by('Robinson', { shares: 0 });
    expect((await ranking({ minInsiders: 1 }, [zero])).ranked).toEqual([]);
  });
});
