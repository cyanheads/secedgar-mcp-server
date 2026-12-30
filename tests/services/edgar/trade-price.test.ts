/**
 * @fileoverview When a filed Form 4 price can't be multiplied by its shares. Prices and footnotes
 *   are as filed in SEC's insider transactions data sets, most of them in the first three quarters
 *   of 2026.
 * @module tests/services/edgar/trade-price
 */

import { describe, expect, it } from 'vitest';
import { offMedian, unpricedReason, unstatedPrice } from '@/services/edgar/trade-price.js';
import { expectLinearTime } from '../../support/linear-time.js';

const COMMON = 'Common Stock';
const reason = (price: number | undefined, footnotes = '', title = COMMON) =>
  unpricedReason({ price, title }, footnotes);

describe('unpricedReason', () => {
  it('uses a plain price, and refuses none, 0, and $10,000 or more', () => {
    expect(reason(175.5)).toBeUndefined();
    // NVR, the highest real price of the period.
    expect(reason(8100)).toBeUndefined();
    expect(reason(undefined)).toBe('no_price');
    expect(reason(0)).toBe('zero_price');
    expect(reason(10_000)).toBe('over_10000');
  });

  it('leaves possible decimal slips to the comparison with nearby trades', () => {
    expect(reason(0.01)).toBeUndefined();
    expect(reason(614)).toBeUndefined();
    expect(unstatedPrice({ price: 614, title: COMMON })).toBeUndefined();
  });

  it.each([
    // Berkshire Hathaway, 0000919574-25-001778.
    [2, 775_883.3, 'Class A Common Stock'],
    // Cardinal Ethanol, 0001006020-24-000001.
    [20, 21_000, 'Limited Liability Company Membership Units'],
    [99, 10_000, COMMON],
    // Funds' preferred shares, in the ways their holders title them.
    [234, 25_008.57, 'Auction Preferred Stock'],
    [2242, 24_781.25, 'Auction Rate Preferred'],
    [366, 21_750, 'Series C Auction Preferred Shares'],
    [458, 23_562.5, 'Series T Auction-Rate Preferred Shares'],
    [1550, 100_000, 'MuniFund Preferred Shares'],
    [2438, 100_000, 'Series W-7 Variable Rate Muni Term Preferred Shares'],
    [5644, 25_000, 'Variable Rate MuniFund Term Preferred Shares'],
    [2800, 25_000, 'Floating Rate Municipal Term Preferred Shares, Series 2018'],
    [4880, 25_000, 'Variable Rate Demand Preferred Shares'],
    [1250, 100_000, 'Variable Rate Term Preferred Shares'],
  ])('uses the price of %d shares at %d: %s', (shares, price, title) => {
    expect(unpricedReason({ price, shares, title })).toBeUndefined();
  });

  it.each([
    // Scorpio Tankers, 0001969452-26-000010: the footnote gives the price of all 15,000.
    [15_000, 1_230_435, 'Common Shares'],
    // Eli Lilly, 0000316011-25-000073: 1,031.414 without its decimal point.
    [55_908, 1_031_414, COMMON],
    [100, 17_500, 'Limited Liability Company Membership Units'],
    // Subscriptions to private funds, filed as their totals.
    [49.93, 60_000, 'Units'],
    [0.67, 92_000, 'LLC Membership Interest'],
    // No size at all: the figure is the trade's total.
    [0, 101_000, 'Pine Grove Alternative Institutional Fund'],
    [undefined, 101_000, 'Auction Preferred Stock'],
    // Companies' own preferred stock, which costs what any share does.
    [1500, 50_000, 'Series D Preferred Stock'],
    [2500, 50_000, 'Series A Convertible Preferred Stock'],
    [1000, 80_000, 'Variable Rate Series A Perpetual Preferred Stock'],
    [120, 50_000, 'Series A Variable Rate Convertible Preferred Stock'],
    // No fund's preferred share costs more than 100,000.
    [1550, 100_001, 'MuniFund Preferred Shares'],
    // A fund's own name isn't its preferred shares.
    [1862, 93_797.5, 'MFS MUNICIPAL INCOME TRUST'],
    [1000, 50_000, 'Variable Rate Demand Notes'],
  ])('refuses the price of %d shares at %d: %s', (shares, price, title) => {
    expect(unpricedReason({ price, shares, title })).toBe('over_10000');
  });

  it('takes a high price a footnote gives as one unit’s, and no other wording for it', () => {
    // Cardinal Ethanol, 0001691659-24-000001.
    const units = {
      price: 17_500,
      shares: 100,
      title: 'Limited Liability Company Membership Units',
    };
    expect(unpricedReason(units, 'Per unit.')).toBeUndefined();
    expect(unpricedReason(units, ' per share ')).toBeUndefined();
    expect(unpricedReason({ ...units, shares: 0 }, 'Per unit.')).toBe('over_10000');
    // eGain, 0001351313-12-000002 and 0001236280-13-000001: the footnote's price isn't the one filed.
    for (const note of ['All shares were sold at $6.00 per share.', 'Price per share was $8.00.']) {
      expect(unpricedReason({ price: 21_000, shares: 3500, title: COMMON }, note)).toBe(
        'over_10000',
      );
    }
  });

  it('says what a footnote says of a high price before how high it is', () => {
    const units = { price: 21_000, shares: 10, title: COMMON };
    expect(unpricedReason(units, 'New Taiwan Dollars')).toBe('other_currency');
    expect(unpricedReason({ ...units, shares: 1000 }, 'New Taiwan Dollars')).toBe('other_currency');
  });

  it.each([
    [154.89, 'New Taiwan Dollars'],
    [
      408.33,
      'multiple transactions at prices ranging from $408 to $408.5 New Taiwan Dollars per share',
    ],
    [4.25, 'Amounts stated in Brazilian reais.'],
    [17.28, 'Price in Mexican Pesos (MXN). // at prices ranging from $17.20 MXN to $17.34 MXN'],
    [1091.36, 'The price is in Indian Rupee (INR).'],
    [201.58, 'at prices ranging from 200.45 INR to $203 INR, inclusive.'],
    [17.19, 'Great British Pounds (GBP)'],
    [1.47, 'Price expressed in Canadian dollars, rounded to the nearest one hundredth.'],
    [0.22, 'The Class B Shares were sold at prices ranging from CAN$0.213 to CAN$0.225 per share.'],
  ])('refuses %d, filed in another currency: %s', (price, note) => {
    expect(reason(price, note)).toBe('other_currency');
  });

  it.each([
    ['the original of a converted price', 3.42, 'SALE PRICE OF MXN$59.98'],
    ['a price in euros it was converted from', 28.27, 'euro 24.50'],
    [
      'the rate it was converted at',
      76.2,
      'translated from NT$2,404.3453, at the rate of NT$31.552 to US$1.',
    ],
    ['a par value', 2.75, 'one common share, par value CHF 0.05 per share, was $2.75.'],
    ['a name that starts like a currency', 5.91, 'shares of common stock of AUDIOEYE, Inc.'],
  ])('uses a price whose footnote gives %s', (_label, price, note) => {
    expect(reason(price, note)).toBeUndefined();
  });

  it.each([
    'The price reported is the price per American Depositary Share ("ADS") acquired. Each ADS represents 43,200 ordinary shares.',
    'The reported price is the price of each ADS sold.',
    'The price reported in Column 4 is a weighted average price of ADS.',
    'These ADSs were purchased in multiple transactions at prices ranging from $2.44 to $2.54.',
    'The shares were in the form of American Depository Receipts ("ADRs"). The reported price is the price per ADR.',
  ])('refuses the price of a depositary share on a row of ordinary shares: %s', (note) => {
    expect(reason(2.65, note, 'Ordinary Shares')).toBe('per_ads');
    expect(reason(2.65, note, 'American depositary shares, each representing three Class A')).toBe(
      undefined,
    );
  });

  it.each([
    'The prices sold ranged from $17.26 to $17.82 per ADS (which is equivalent to $8.63 to $8.91 per ordinary share).',
    'represents the converted sales price of the ADSs of $2.04.',
    'The price reported represents the sale price of the ADSs divided by eight (8).',
    'The issuer withheld Class A Ordinary Shares in the form of American Depositary Shares.',
  ])('uses a price per ordinary share beside one per ADS: %s', (note) => {
    expect(reason(8.77, note, 'Ordinary Shares')).toBeUndefined();
  });

  it.each(['1,', 'NT$1 ', '1 to 1 to ', 'per ', '1\n'])(
    'reads a footnote of repeated %j in linear time',
    (part) => {
      expectLinearTime(
        (note) => reason(5, note),
        (chars) => `EUR ${part.repeat(Math.ceil(chars / part.length))}`,
        500,
      );
    },
    0,
  );

  it.each([' ', '-', 'variable ', 'variable rate ', 'auctio ', 'muni'])(
    'reads a title of repeated %j in linear time',
    (part) => {
      expectLinearTime(
        (title) => unpricedReason({ price: 25_000, shares: 500, title }),
        (chars) => `Pref variable${part.repeat(Math.ceil(chars / part.length))}`,
        500,
      );
    },
    0,
  );
});

describe('offMedian', () => {
  const trade = (traded: string, price: number, title = COMMON) => ({ price, title, traded });
  /** Lucky Strike's purchases of August and September 2026. */
  const near = [
    trade('2026-08-28', 6.23),
    trade('2026-08-28', 6.41),
    trade('2026-08-31', 6.25),
    trade('2026-09-09', 5.86),
  ];
  const slipped = trade('2026-09-01', 614);

  it.each([
    // Powell Industries, Synacor and Lucky Strike.
    [0.01, 282.45, 'below'],
    [0.05, 5, 'below'],
    [614, 6.23, 'above'],
    [311.4, 6.23, undefined],
    // Basic Energy Services: new stock at 36.11 after a restructuring, old at 0.42.
    [36.11, 0.42, undefined],
    [99.99, 0.42, undefined],
    [100, 0.42, 'above'],
    [100, 2, undefined],
    [0.05, 2.5, undefined],
  ] as const)('judges %d against a median of %d', (price, median, side) => {
    const target = trade('2026-09-01', price);
    const { above, below } = offMedian([target, ...near.map((row) => trade(row.traded, median))]);
    expect([...above]).toEqual(side === 'above' ? [target] : []);
    expect([...below]).toEqual(side === 'below' ? [target] : []);
  });

  it('tells a price far above the median from one far below it', () => {
    const low = trade('2026-09-01', 0.05);
    const { above, below } = offMedian([...near, slipped, low]);

    expect([...above]).toEqual([slipped]);
    expect([...below]).toEqual([low]);
  });

  it('answers the same whatever order the trades come in', () => {
    expect([...offMedian([slipped, ...near.toReversed()]).above]).toEqual([slipped]);
  });

  it('requires a price over 50 times as high on both earlier and later days', () => {
    const low = trade('2026-09-01', 0.05);
    const sameDay = trade(low.traded, 5);
    const before = trade('2026-08-02', 5);
    const after = trade('2026-10-01', 5);
    expect([...offMedian([low, sameDay, before, after]).below]).toEqual([low]);
    for (const other of [
      sameDay,
      trade('2026-08-01', 5),
      trade('2026-08-02', 2.5),
      trade('2026-08-02', 5, 'Class B'),
    ]) {
      expect(offMedian([low, sameDay, other, after, after]).below.size).toBe(0);
    }
    expect(offMedian([low, sameDay, before, before]).below.size).toBe(0);
    expect(offMedian([low, before, after]).below.size).toBe(0);
  });

  it('keeps a run of low prices even with much higher prices on the same dates', () => {
    // MagneGas, 0001140361-10-040063 and 0001140361-10-043706. Codes S and P on each
    // date, with identical sizes and balances despite the different prices.
    const reports = [
      trade('2010-09-29', 0.23),
      trade('2010-09-30', 0.27),
      trade('2010-10-01', 0.28),
      trade('2010-09-29', 23.2),
      trade('2010-09-30', 27.4),
      trade('2010-10-01', 28.5),
    ];
    expect([...offMedian(reports).below]).toEqual([]);
    const middle = trade('2010-09-30', 0.27);
    const high = reports.slice(3);
    expect([...offMedian([middle, ...high]).below]).toEqual([middle]);
    expect(offMedian([middle, ...high, trade('2010-10-01', 0.27)]).below.size).toBe(0);
    const sameDay = trade('2010-09-30', 0.28);
    expect([...offMedian([middle, ...high, sameDay]).below]).toEqual([middle, sameDay]);
  });

  it('needs four trades, the one judged among them', () => {
    expect([...offMedian([...near.slice(0, 3), slipped]).above]).toEqual([slipped]);
    expect(offMedian([...near.slice(0, 2), slipped]).above.size).toBe(0);
    expect(offMedian([]).above.size).toBe(0);
  });

  it('compares trades of one security, up to 30 days apart', () => {
    const at = (days: string) => trade(days, 614);
    expect(offMedian([...near.slice(0, 3), at('2026-09-27')]).above.size).toBe(1);
    // Two of the three are 31 days before it.
    expect(offMedian([...near.slice(0, 3), at('2026-09-28')]).above.size).toBe(0);
    expect(offMedian([...near, trade('2026-09-01', 614, 'Class B')]).above.size).toBe(0);
  });

  it('gives each trade its own month, not the first one’s', () => {
    // A 1-for-100 reverse split between two runs of trades, and one slip in each.
    const before = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'];
    const after = ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04'];
    const slips = [trade('2026-01-09', 150), trade('2026-06-05', 9000)];
    const { above, below } = offMedian([
      ...before.map((day) => trade(day, 1.5)),
      ...after.map((day) => trade(day, 150)),
      ...slips,
    ]);

    expect([...above]).toEqual(slips);
    expect(below.size).toBe(0);
  });
});
