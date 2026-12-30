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

  describe('a price that is no price of one share', () => {
    const sale = (change: Partial<Row>): Row => ({ ...SALE, transaction_code: 'S', ...change });
    const buy = (change: Partial<Row>): Row => ({ ...SALE, transaction_code: 'P', ...change });

    it.each<[string, Row[]]>([
      [
        // Scorpio Tankers, 0001969452-26-000010.
        'the total of all its shares',
        [sale({ shares_traded: 15_000, price_per_share: 1_230_435 })],
      ],
      [
        // Eli Lilly, 0000316011-25-000073, two of whose four rows lost their decimal point.
        'without its decimal point',
        [
          sale({ shares_traded: 103_871, price_per_share: 1030.31 }),
          sale({ shares_traded: 55_908, price_per_share: 1_031_414 }),
          sale({ shares_traded: 949, price_per_share: 1033.16 }),
        ],
      ],
    ])('states no amount for a side with a price that is %s', (_label, rows) => {
      const [month] = monthsOf(rows);

      expect(month).toMatchObject({ sales: rows.length, sellers: 1, purchased_usd: 0 });
      expect(month).not.toHaveProperty('sold_usd');
    });

    it('keeps the amount of shares that do cost $10,000 or more', () => {
      const units = { security_title: 'Limited Liability Company Membership Units' };
      const auction = (series: string, shares: number) =>
        sale({
          transaction_date: '2023-02-21',
          security_title: `Series ${series} Auction Preferred Shares`,
          shares_traded: -shares,
          price_per_share: 21_750,
        });
      expect(
        monthsOf([
          // Berkshire Hathaway, 0000919574-25-001778.
          sale({
            transaction_date: '2025-03-04',
            security_title: 'Class A Common Stock',
            shares_traded: 2,
            price_per_share: 775_883.3,
          }),
          // Cardinal Ethanol, 0001471498-24-000001 and 0001006020-24-000001.
          buy({
            ...units,
            transaction_date: '2024-02-01',
            shares_traded: 10,
            price_per_share: 21_000,
          }),
          buy({
            ...units,
            transaction_date: '2024-02-01',
            shares_traded: 20,
            price_per_share: 21_000,
          }),
          // Eaton Vance Limited Duration, 0001140361-23-008299.
          ...[auction('A', 194), auction('B', 164), auction('C', 366), auction('D', 154)],
          auction('E', 134),
        ]),
      ).toMatchObject([
        { month: '2025-03', sales: 1, sold_usd: 1_551_766.6 },
        { month: '2024-02', purchases: 2, purchased_usd: 630_000 },
        { month: '2023-02', sales: 5, sold_usd: 22_011_000 },
      ]);
    });

    it('keeps the amount of a price its footnote gives as one unit’s, unless it is far off', () => {
      // Cardinal Ethanol, 0001691659-24-000001.
      const units = { security_title: 'Limited Liability Company Membership Units' };
      const noted = buy({
        ...units,
        accession_number: '0001691659-24-000001',
        transaction_date: '2024-10-01',
        shares_traded: 100,
        price_per_share: 17_500,
        footnotes: [{ id: 'F1', field: 'price_per_share' }],
      });
      const notes = { '0001691659-24-000001': { F1: 'Per unit.' } };
      const others = [5, 13, 10, 1].map((shares_traded) =>
        buy({ ...units, transaction_date: '2024-10-01', shares_traded, price_per_share: 17_000 }),
      );

      expect(totals([noted, ...others], notes).months).toMatchObject([
        { month: '2024-10', purchases: 5, purchased_usd: 2_243_000 },
      ]);
      const slipped = { ...noted, price_per_share: 1_750_000 };
      expect(totals([slipped, ...others], notes).months[0]).not.toHaveProperty('purchased_usd');
    });

    /** Lucky Strike's purchases around 0001628280-26-059899, whose third row reads 614 for 6.14. */
    const strikes = (
      [
        ['2026-08-28', 2800, 6.23],
        ['2026-08-28', 9350, 6.41],
        ['2026-08-31', 400, 6.25],
        ['2026-09-01', 1000, 614],
      ] as const
    ).map(([transaction_date, shares_traded, price_per_share]) =>
      buy({ transaction_date, shares_traded, price_per_share }),
    );

    it('states no amount over a price of $100 or more far above the security’s other trades', () => {
      const [september, august] = monthsOf(strikes);

      expect(september).toMatchObject({ month: '2026-09', purchases: 1 });
      expect(september).not.toHaveProperty('purchased_usd');
      expect(august).toMatchObject({ month: '2026-08', purchased_usd: 79_877.5 });
      // Sales are trades in the security too, and three trades are too few to judge by.
      const mixed = strikes.map((row, i) => (i < 2 ? { ...row, transaction_code: 'S' } : row));
      expect(monthsOf(mixed)[0]).not.toHaveProperty('purchased_usd');
      expect(monthsOf(strikes.slice(1))[0]).toHaveProperty('purchased_usd', 614_000);
    });

    it('compares only prices that are one share’s', () => {
      // The three totals would make 614 the lower half of the four.
      const totalsBeside = strikes.map((row, i) =>
        i < 3 ? { ...row, price_per_share: 1_000_000 } : row,
      );

      expect(monthsOf(totalsBeside)[0]).toHaveProperty('purchased_usd', 614_000);
    });

    it('keeps a price far below the others, such as one before a reverse split', () => {
      // Barnes & Noble Education, 0001634117-24-000063.
      const rows = [
        buy({ transaction_date: '2024-06-10', shares_traded: 208_200, price_per_share: 0.05 }),
        ...[6.98, 6.74, 7.18, 7.29].map((price_per_share) =>
          buy({ transaction_date: '2024-07-08', shares_traded: 10_000, price_per_share }),
        ),
      ];

      expect(monthsOf(rows)[1]).toMatchObject({ month: '2024-06', purchased_usd: 10_410 });
    });

    it('compares a trade of one owner only with trades of the same issuer', () => {
      // Texas Pacific Land trades near $1,989, and its shares are "Common Stock" like the others'.
      const land = buy({
        transaction_date: '2026-09-01',
        shares_traded: 3,
        price_per_share: 1989,
        issuer_cik: '0001811074',
      });
      const others = strikes.slice(0, 3).map((row) => ({ ...row, issuer_cik: '0001840572' }));

      expect(monthsOf([...others, land])[0]).toHaveProperty('purchased_usd', 5967);
      const slip = { ...land, price_per_share: 614, issuer_cik: '0001840572' };
      expect(monthsOf([...others, slip])[0]).not.toHaveProperty('purchased_usd');
    });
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

    it('counts a director’s second equal sale separately from the fund’s parts', () => {
      const first = { ...director('Director', '123'), shares_owned_after: 6_000_000 };
      const second = { ...first, shares_owned_after: 880_901 };
      const result = totals([...funds, first, second]);
      expect(result.months).toMatchObject([{ sales: 4, sellers: 1, sold_usd: 441_880_625.68 }]);
      expect(result.repeats).toEqual([{ counted: funds[0], repeat: first }]);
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

    it('counts it once where a director’s holding takes in another fund, naming one filing', () => {
      // ProFrac, 2026-08-24: THRC Holdings' purchase, which Dan Wilks reports with shares of his own.
      const thrc: Row = {
        ...SALE,
        accession_number: 'thrc',
        transaction_code: 'P',
        shares_owned_after: 60_000,
        reporting_person: 'THRC Holdings, LP',
        reporting_person_cik: '0001799208',
      };
      const wilks: Row = {
        ...thrc,
        accession_number: 'wilks',
        reporting_person: 'Wilks Dan H.',
        reporting_person_cik: '0001799207',
        shares_owned_after: 75_000,
        ownership_type: 'indirect',
        ownership_nature: 'By THRC Holdings, LP',
      };
      const { months, repeats } = totals([wilks, thrc]);

      expect(months).toEqual([
        expect.objectContaining({ purchases: 1, buyers: 1, purchased_usd: 855_699.2 }),
      ]);
      expect(repeats).toEqual([{ counted: wilks, repeat: thrc }]);
    });

    it('reads the footnote of a joint filing agreement as naming no holder', () => {
      const [funds, others] = ['Ravenswood Investments III, L.P.', 'Spruce House Partners LP'].map(
        (name, i): Row => ({
          ...SALE,
          accession_number: name,
          reporting_person: name,
          reporting_person_cik: name,
          ownership_type: 'indirect',
          shares_owned_after: 1000 + i,
          footnotes: [{ id: 'F5', field: 'ownership_nature' }],
        }),
      ) as [Row, Row];
      const sales = (note: string) =>
        monthsOf([funds, others], {
          [funds.accession_number]: { F5: note },
        })[0]?.sales;

      expect(sales('Held with Spruce House Partners LP.')).toBe(1);
      expect(
        sales('A group with Spruce House Partners LP, due to a Joint Filing Agreement among them.'),
      ).toBe(2);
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
