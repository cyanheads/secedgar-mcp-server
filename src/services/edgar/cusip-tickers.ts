/**
 * @fileoverview The ticker a holding's CUSIP had at its report date (#373), read from the
 * fails-to-deliver files of the three months ending with it. A security has a row only on days
 * it had a fail, so one month misses large companies: over the 13F tables of 2026-Q3, three
 * months gave 99.1% of the rows that are no option a ticker, and the last month alone 96.6%.
 * @module services/edgar/cusip-tickers
 */

import {
  type FailsFileState,
  type FailsSymbol,
  type FailsSymbols,
  outranks,
  tickerIn,
} from './fails-to-deliver.js';

/** One month's files, as far as they came. */
export interface TickerMonth {
  /** Its first half's file, then its second's. */
  readonly files: readonly FailsFileState[];
  /** YYYY-MM. */
  readonly month: string;
  readonly symbols: FailsSymbols;
}

/** What a holding is looked up by. */
export interface SecurityIds {
  readonly cusip?: string | undefined;
  readonly isin?: string | undefined;
}

/** The tickers three months of files give, and what the files came to. */
export interface CusipTickers {
  /** Oldest first. */
  readonly months: readonly TickerMonth[];
  /** The ticker of a security, or `undefined` when no file read names one. */
  tickerOf(ids: SecurityIds): string | undefined;
}

/** The three months (YYYY-MM) ending with the one `date` (YYYY-MM-DD) is in, oldest first. */
export function monthsThrough(date: string): string[] {
  const [year, month] = date.split('-').map(Number) as [number, number];
  return [2, 1, 0].map((back) =>
    new Date(Date.UTC(year, month - 1 - back, 1)).toISOString().slice(0, 7),
  );
}

/** Look securities up in `months`, spelling a share class as `spellings` has it. */
export function cusipTickers(
  months: readonly TickerMonth[],
  spellings: ReadonlyMap<string, string>,
): CusipTickers {
  return {
    months,
    tickerOf(ids) {
      const cusip = cusipOf(ids);
      if (cusip === undefined) return;
      let best: FailsSymbol | undefined;
      for (const { symbols } of months) {
        const found = symbols.get(cusip);
        if (found && (!best || outranks(found, best))) best = found;
      }
      if (!best) return;
      const ticker = tickerIn(best.symbol);
      return spellings.get(ticker) ?? ticker;
    },
  };
}

/**
 * A security's CUSIP as the files write it: the one filed, in uppercase, or the nine characters
 * a US or Canadian ISIN holds after its country code.
 */
function cusipOf({ cusip, isin }: SecurityIds): string | undefined {
  if (cusip !== undefined) return cusip.toUpperCase();
  return /^(?:US|CA)([0-9A-Z]{9})\d$/.exec(isin?.toUpperCase() ?? '')?.[1];
}
