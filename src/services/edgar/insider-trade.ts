/**
 * @fileoverview An open-market trade as the mirror's insider layer stores it and the market-wide
 * screen reads it, whichever source it came from: a quarterly data set or a Form 4 of the daily index.
 * @module services/edgar/insider-trade
 */

import type { TradeFacts } from './repeated-trades.js';
import type { UnpricedReason } from './trade-price.js';

/** A reporting owner of the filing a trade is on. */
export interface TradeOwner {
  cik: string;
  name: string;
  officerOrDirector: boolean;
  /** "Director", "Officer (CEO)", "10% Owner", as `secedgar_get_insider_transactions` words it. */
  relationship: string;
}

/** One code P or S row of a Form 4 that no Form 4/A restates. Never a derivative. */
export interface InsiderTrade extends TradeFacts {
  /** Filing date, YYYY-MM-DD. */
  filed: string;
  form: '4' | '4/A';
  issuerName: string;
  /** As filed; absent when the filer put a placeholder such as `NONE` or `N/A` there. */
  issuerTicker?: string | undefined;
  owners: readonly TradeOwner[];
  /** Zero when the filing gives the size only in a footnote. */
  shares: number;
  /** Why `price` can't be multiplied by `shares`; absent when it can. */
  unpriced?: UnpricedReason | undefined;
}

/** What the insider layer holds, by filing date (YYYY-MM-DD, inclusive). */
export interface InsiderCoverage {
  filedFrom: string;
  /** The last day whose filings have all been read or counted in `unread`. */
  filedThrough: string;
  /** Filings within the coverage that could not be fetched or parsed yet. */
  unread: number;
}

/** Which trades to read, by trade date (YYYY-MM-DD, inclusive). */
export interface InsiderTradeQuery {
  code: 'P' | 'S';
  signal: AbortSignal;
  tradedFrom: string;
  tradedTo: string;
}

/** The insider layer as its reader sees it. */
export interface InsiderTradeSource {
  /** `undefined` while nothing is loaded. */
  insiderCoverage(): Promise<InsiderCoverage | undefined>;
  /** The matching trades, one array per issuer, letting the event loop run between arrays. */
  insiderTrades(query: InsiderTradeQuery): AsyncGenerator<InsiderTrade[]>;
}
