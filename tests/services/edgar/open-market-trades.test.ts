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
  transaction_code: 'S',
  transaction_date: '2026-12-22',
  is_derivative: false,
  shares_traded: 2480,
  price_per_share: 345.04,
  reporting_person: 'Newstead Jennifer',
  reporting_person_cik: '0001780525',
};

describe('openMarketByMonth', () => {
  it('adds each month’s purchases and sales, newest month first, counting a person once', () => {
    expect(
      openMarketByMonth([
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
    expect(openMarketByMonth([{ ...SALE, ...change }])).toEqual([]);
  });

  it.each(['price_per_share', 'shares_traded'] as const)(
    'states no amount for a side with a trade missing %s, and still counts it',
    (missing) => {
      const [month] = openMarketByMonth([SALE, { ...SALE, [missing]: undefined }, SALE]);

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
});
