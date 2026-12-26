/**
 * @fileoverview Purchases and sales of Form 4 rows by month, so a caller can see whether insiders
 * are buying more or less without adding rows up. Covers codes P and S, the trades an insider
 * chooses to make; grants, exercises, tax withholding, and gifts say nothing about that.
 * @module services/edgar/open-market-trades
 */

import type { InsiderTransaction } from './ownership-parser.js';

/** What a month's totals read of a transaction row. */
interface TradeRow
  extends Pick<
    InsiderTransaction,
    'is_derivative' | 'price_per_share' | 'shares_traded' | 'transaction_code' | 'transaction_date'
  > {
  amended_by?: string;
  reporting_person: string;
  reporting_person_cik?: string;
}

/** One month's open-market trades. An amount is absent when one of its trades states no price. */
export interface OpenMarketMonth {
  /** Distinct reporting persons, a joint filing counting as its first. */
  buyers: number;
  /** YYYY-MM of the transaction date. */
  month: string;
  purchased_usd?: number;
  purchases: number;
  sales: number;
  sellers: number;
  sold_usd?: number;
}

/** One side of a month, `usd` undefined once a trade without a price or share count joins it. */
interface Side {
  people: Set<string>;
  trades: number;
  usd: number | undefined;
}

const emptySide = (): Side => ({ people: new Set(), trades: 0, usd: 0 });

/** A sum of price × shares to the cent, dropping the binary noise of the addition. */
const cents = (usd: number) => Math.round(usd * 100) / 100;

/**
 * Totals of the code P and S rows by transaction month, newest first. Leaves out derivative rows,
 * and rows a Form 4/A restates, whose corrected row counts instead. `shares_traded` may carry
 * either sign.
 */
export function openMarketByMonth(rows: Iterable<TradeRow>): OpenMarketMonth[] {
  const months = new Map<string, Record<'P' | 'S', Side>>();
  for (const row of rows) {
    const { transaction_code: code, transaction_date: date } = row;
    if ((code !== 'P' && code !== 'S') || !date || row.is_derivative || row.amended_by) continue;
    const month = date.slice(0, 7);
    let sides = months.get(month);
    if (!sides) {
      sides = { P: emptySide(), S: emptySide() };
      months.set(month, sides);
    }
    const side = sides[code];
    side.trades++;
    side.people.add(row.reporting_person_cik ?? row.reporting_person);
    side.usd =
      side.usd === undefined || row.shares_traded === undefined || row.price_per_share === undefined
        ? undefined
        : side.usd + Math.abs(row.shares_traded) * row.price_per_share;
  }
  return [...months]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([month, { P, S }]) => ({
      month,
      purchases: P.trades,
      buyers: P.people.size,
      ...(P.usd !== undefined && { purchased_usd: cents(P.usd) }),
      sales: S.trades,
      sellers: S.people.size,
      ...(S.usd !== undefined && { sold_usd: cents(S.usd) }),
    }));
}
