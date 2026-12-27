/**
 * @fileoverview Monthly open-market totals of Form 4 rows: which rows count, how people and
 *   amounts add up, and when an amount is left out.
 * @module tests/services/edgar/open-market-trades
 */

import { describe, expect, it } from 'vitest';
import { openMarketByMonth } from '@/services/edgar/open-market-trades.js';

type Row = Parameters<typeof openMarketByMonth>[0] extends Iterable<infer T> ? T : never;

/** A direct sale by Apple's general counsel, as filed in 0001140361-26-049485. */
const SALE: Row = {
  accession_number: '0001140361-26-049485',
  filing_date: '2026-12-23',
  transaction_code: 'S',
  transaction_date: '2026-12-22',
  is_derivative: false,
  security_title: 'Common Stock',
  shares_traded: 2480,
  price_per_share: 345.04,
  shares_owned_after: undefined,
  ownership_type: 'direct',
  ownership_nature: undefined,
  reporting_person: 'Newstead Jennifer',
  reporting_person_cik: '0001780525',
};

const totals = (rows: Row[], footnotes: Record<string, Record<string, string>> = {}) =>
  openMarketByMonth(rows, {
    footnotes: new Map(
      Object.entries(footnotes).map(([accession, texts]) => [
        accession,
        new Map(Object.entries(texts)),
      ]),
    ),
    issuerName: 'Life Time Group Holdings, Inc.',
  });
const monthsOf = (...args: Parameters<typeof totals>) => totals(...args).months;

describe('openMarketByMonth', () => {
  it('adds each month’s purchases and sales, newest month first, counting a person once', () => {
    expect(
      monthsOf([
        { ...SALE, transaction_date: '2026-11-30', transaction_code: 'P', price_per_share: 10.5 },
        SALE,
        { ...SALE, transaction_date: '2026-12-15', shares_traded: -2398, price_per_share: 332.42 },
        {
          ...SALE,
          shares_traded: 114,
          price_per_share: 326.64,
          reporting_person: 'Borders Ben',
          reporting_person_cik: '0002100523',
        },
      ]),
    ).toEqual([
      {
        month: '2026-12',
        purchases: 0,
        buyers: 0,
        purchased_usd: 0,
        sales: 3,
        sellers: 2,
        sold_usd: 1_690_079.32,
      },
      {
        month: '2026-11',
        purchases: 1,
        buyers: 1,
        purchased_usd: 26_040,
        sales: 0,
        sellers: 0,
        sold_usd: 0,
      },
    ]);
  });

  it.each([
    ['an exercise', { transaction_code: 'M' }],
    ['tax withholding', { transaction_code: 'F' }],
    ['a derivative trade', { is_derivative: true }],
    ['a row a 4/A restates', { amended_by: '0001140361-26-049999' }],
  ])('leaves out %s', (_label, change) => {
    expect(monthsOf([{ ...SALE, ...change }])).toEqual([]);
  });

  it.each(['price_per_share', 'shares_traded'] as const)(
    'states no amount for a side with a trade missing %s, and still counts it',
    (missing) => {
      const [month] = monthsOf([SALE, { ...SALE, [missing]: undefined }, SALE]);

      expect(month).toEqual({
        month: '2026-12',
        purchases: 0,
        buyers: 0,
        purchased_usd: 0,
        sales: 3,
        sellers: 1,
      });
    },
  );

  it('states no amount for a side with a trade filed at 0 shares, its size being in a footnote', () => {
    const [month] = monthsOf([SALE, { ...SALE, shares_traded: 0 }]);
    expect(month).toMatchObject({ sales: 2, sellers: 1 });
    expect(month).not.toHaveProperty('sold_usd');
  });

  it('states no amount for a side with a trade filed at a price of 0', () => {
    // Lockheed Martin's August 2026 sales near $600, six of them filed at 0.
    const [month] = monthsOf([
      { ...SALE, shares_traded: 196, price_per_share: 600.115 },
      { ...SALE, shares_traded: 120, price_per_share: 0 },
    ]);

    expect(month).toMatchObject({ sales: 2, purchased_usd: 0 });
    expect(month).not.toHaveProperty('sold_usd');
  });

  it.each([
    [
      // United Microelectronics, July 2026.
      'in New Taiwan dollars',
      { shares_traded: 1_900_000, price_per_share: 154.89, security_title: 'Common Shares' },
      'New Taiwan Dollars',
    ],
    [
      // SaverOne: one ADS stands for 43,200 of the shares the row counts.
      'for one depositary share',
      { shares_traded: 86_875_200, price_per_share: 2.65, security_title: 'Ordinary Shares' },
      'The price reported is the price per American Depositary Share ("ADS") acquired in an open-market transaction.',
    ],
  ])('states no amount over a price a footnote says is %s', (_label, change, note) => {
    const row: Row = {
      ...SALE,
      ...change,
      footnotes: [{ id: 'F1', field: 'price_per_share' }],
    };
    const notes = { [SALE.accession_number]: { F1: note } };

    expect(monthsOf([SALE, row], notes)[0]).not.toHaveProperty('sold_usd');
    // The same note on another field says nothing of the price.
    const elsewhere: Row = { ...row, footnotes: [{ id: 'F1', field: 'shares_owned_after' }] };
    expect(monthsOf([SALE, elsewhere], notes)[0]).toHaveProperty('sold_usd');
  });

  describe('one trade several related filers report', () => {
    /** Life Time's sale of 2026-08-10: three funds on one Form 4, and each director's own Form 4 of the total. */
    const FUND: Row = {
      ...SALE,
      accession_number: 'funds',
      transaction_date: '2026-08-10',
      price_per_share: 43.16,
      reporting_person: 'Green Equity Investors VI, L.P.',
      reporting_person_cik: '0001560105',
      joint_filers: [{ cik: '0001560106', name: 'GREEN EQUITY INVESTORS SIDE VI, L.P.' }],
    };
    const funds = [
      { ...FUND, shares_traded: 5_025_751, shares_owned_after: 5_800_858 },
      { ...FUND, shares_traded: 84_836, shares_owned_after: 97_921 },
      { ...FUND, shares_traded: 8512, shares_owned_after: 9825 },
    ];
    const director = (name: string, cik: string): Row => ({
      ...FUND,
      accession_number: name,
      joint_filers: [],
      reporting_person: name,
      reporting_person_cik: cik,
      shares_traded: 5_119_099,
      shares_owned_after: 5_908_604,
      ownership_type: 'indirect',
      ownership_nature: 'Held by Green Equity Investors VI, L.P. and others',
    });
    const directors = [
      director('DANHAKL JOHN G', '0001194396'),
      director('Galashan John Kristofer', '0001583062'),
    ];

    it('counts it once, its filers as one seller, whichever filing comes first', () => {
      for (const rows of [
        [...funds, ...directors],
        [...directors, ...funds],
      ]) {
        expect(monthsOf(rows)).toEqual([
          {
            month: '2026-08',
            purchases: 0,
            buyers: 0,
            purchased_usd: 0,
            sales: 3,
            sellers: 1,
            sold_usd: 220_940_312.84,
          },
        ]);
      }
    });

    it('names each row left out beside the one counted', () => {
      const { repeats } = totals([...funds, ...directors]);

      expect(
        repeats.map(({ counted, repeat }) => [counted.accession_number, repeat.accession_number]),
      ).toEqual([
        ['funds', 'DANHAKL JOHN G'],
        ['funds', 'Galashan John Kristofer'],
      ]);
      expect(totals([SALE]).repeats).toEqual([]);
    });

    it('reads who holds the shares from the footnote on the holding', () => {
      const cited = directors.map(
        (row): Row => ({
          ...row,
          ownership_nature: 'See footnote.',
          footnotes: [{ id: 'F2', field: 'ownership_nature' }],
        }),
      );
      const text =
        'Mr. Danhakl may be deemed to share voting power over the shares held by Green Equity Investors VI, L.P.';
      const notes = Object.fromEntries(
        directors.map((row) => [row.accession_number, { F2: text }]),
      );

      expect(monthsOf([...funds, ...cited], notes)).toEqual([
        expect.objectContaining({ sales: 3, sellers: 1 }),
      ]);
      // Without the text nothing ties the directors to the funds, so the three stay apart.
      expect(monthsOf([...funds, ...cited])).toEqual([
        expect.objectContaining({ sales: 5, sellers: 3 }),
      ]);
    });

    it('counts a filer whose own trade stands beside the repeated one as the same seller', () => {
      const own: Row = {
        ...SALE,
        transaction_date: '2026-08-11',
        reporting_person: 'DANHAKL JOHN G',
        reporting_person_cik: '0001194396',
      };

      expect(monthsOf([...funds, ...directors, own])).toEqual([
        expect.objectContaining({ sales: 4, sellers: 1 }),
      ]);
    });

    it('keeps two directors’ equal direct trades apart', () => {
      const equal = directors.map((row) => ({
        ...row,
        ownership_type: 'direct' as const,
        ownership_nature: undefined,
      }));

      expect(monthsOf(equal)).toEqual([expect.objectContaining({ sales: 2, sellers: 2 })]);
    });
  });
});
