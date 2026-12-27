/**
 * @fileoverview When a filed Form 4 price can't be multiplied by its shares. Prices and footnotes
 *   are as filed in SEC's insider transactions data sets for the first three quarters of 2026.
 * @module tests/services/edgar/trade-price
 */

import { describe, expect, it } from 'vitest';
import { unpricedReason, unstatedPrice } from '@/services/edgar/trade-price.js';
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

  it('reads the price only against a median the caller gives it', () => {
    // Powell Industries' sale at 0.01, and Lucky Strike's purchase at 614 for 6.14.
    expect(unpricedReason({ price: 0.01, title: COMMON }, '', 282.45)).toBe('off_median');
    expect(unpricedReason({ price: 614, title: COMMON }, '', 6.23)).toBe('off_median');
    expect(unpricedReason({ price: 311.4, title: COMMON }, '', 6.23)).toBeUndefined();
    expect(unstatedPrice({ price: 614, title: COMMON })).toBeUndefined();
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
});
