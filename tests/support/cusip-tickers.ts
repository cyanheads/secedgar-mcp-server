/**
 * @fileoverview What `EdgarApiService.getCusipTickers` answers in the holdings tools' tests.
 * @module tests/support/cusip-tickers
 */

import type { CusipTickers, SecurityIds } from '@/services/edgar/cusip-tickers.js';
import type { FailsFileState } from '@/services/edgar/fails-to-deliver.js';

/** The three months of 2024-Q4 with every file read, or as `states` has the last ones, oldest first. */
export function tickersFrom(
  tickerOf: (ids: SecurityIds) => string | undefined,
  ...states: readonly FailsFileState[]
): CusipTickers {
  const all = [...Array<FailsFileState>(6 - states.length).fill('read'), ...states];
  return {
    months: ['2024-10', '2024-11', '2024-12'].map((month, i) => ({
      files: all.slice(i * 2, i * 2 + 2),
      month,
      symbols: new Map(),
    })),
    tickerOf,
  };
}

/** Every position has a ticker, so no notice speaks of one: for the tests of everything else. */
export const EVERY_TICKER = tickersFrom(() => 'TKR');
