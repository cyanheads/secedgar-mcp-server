/**
 * @fileoverview Which ticker a holding's CUSIP had at its report date (#373). The rows are SEC's,
 * from the files of June to September 2026.
 * @module tests/services/edgar/cusip-tickers
 */

import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { cusipTickers, monthsThrough } from '@/services/edgar/cusip-tickers.js';
import { listedSpellings, parseFailsFile } from '@/services/edgar/fails-to-deliver.js';

const HEADER = 'SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE';
const month = (name: string, ...rows: string[]) => ({
  files: ['read', 'read'] as const,
  month: name,
  symbols: parseFailsFile(
    zipSync({ 'cnsfails.txt': strToU8([HEADER, ...rows.map((row) => `${row}|1|X|1`)].join('\n')) }),
  ).symbols,
});

const spellings = listedSpellings(new Map(['BRK-B', 'BAC-PE', 'AAPL'].map((t) => [t, null])));
const { tickerOf } = cusipTickers(
  [
    month(
      '2026-07',
      '20260702|30231G102|XOM',
      '20260714|30231G102|XOMXXXX',
      '20260702|30233Q108|XOMZZZZ',
      '20260714|30233Q108|XOM',
      '20260716|45782C359|EAPR',
      '20260710|42330P107|HLX',
      '20260710|G47791101|IRXXXX',
    ),
    month(
      '2026-08',
      '20260820|084670702|BRKB',
      '20260806|29664W105|ESPR',
      '20260814|060505682|BACPRE',
    ),
    month(
      '2026-09',
      '20260930|037833100|AAPL',
      '20260914|42330P107|HOS',
      '20260904|14888U101|CPRX',
      '20260911|05965X109|BSAC',
      '20260917|13321L108|CCJ',
    ),
  ],
  spellings,
);

describe('monthsThrough', () => {
  it.each([
    ['2026-09-30', ['2026-07', '2026-08', '2026-09']],
    // A year's start, and period ends that are not a month's last day.
    ['2026-01-31', ['2025-11', '2025-12', '2026-01']],
    ['2026-08-29', ['2026-06', '2026-07', '2026-08']],
    ['2024-02-29', ['2023-12', '2024-01', '2024-02']],
    ['2025-03-31', ['2025-01', '2025-02', '2025-03']],
  ])('%s', (date, months) => {
    expect(monthsThrough(date)).toEqual(months);
  });
});

describe('cusipTickers', () => {
  it.each([
    ['one in the last month', '037833100', 'AAPL'],
    ['one in an earlier month only', '45782C359', 'EAPR'],
    ['the newest of two', '42330P107', 'HOS'],
    ['a retired CUSIP', '30231G102', 'XOM'],
    ['the CUSIP that replaced it', '30233Q108', 'XOM'],
    ['a CUSIP with a placeholder alone', 'G47791101', 'IR'],
    ['a class as SEC lists it', '084670702', 'BRK-B'],
    ['a preferred as SEC lists it', '060505682', 'BAC-PE'],
    ['a symbol that looks like a preferred', '29664W105', 'ESPR'],
    ['another', '14888U101', 'CPRX'],
  ])('gives %s its ticker', (_label, cusip, ticker) => {
    expect(tickerOf({ cusip })).toBe(ticker);
  });

  it('reads a CUSIP filed in lowercase', () => {
    expect(tickerOf({ cusip: '05965x109' })).toBe('BSAC');
  });

  it.each([
    ['a US ISIN', 'US05965X1090', 'BSAC'],
    ['a Canadian ISIN', 'CA13321L1085', 'CCJ'],
    ['one in lowercase', 'us05965x1090', 'BSAC'],
    ['another country’s, whose number is no CUSIP', 'CL05965X1090', undefined],
    ['one cut short', 'US05965X109', undefined],
  ])('reads the CUSIP inside %s', (_label, isin, ticker) => {
    expect(tickerOf({ isin })).toBe(ticker);
  });

  it('goes by the CUSIP filed when both are', () => {
    expect(tickerOf({ cusip: '999999999', isin: 'US0378331005' })).toBeUndefined();
  });

  it.each([
    ['an option’s own CUSIP', { cusip: '78462F903' }],
    ['a CUSIP with no fail in three months', { cusip: '084670108' }],
    ['a position with no identifier', {}],
  ])('gives %s none', (_label, ids) => {
    expect(tickerOf(ids)).toBeUndefined();
  });
});
