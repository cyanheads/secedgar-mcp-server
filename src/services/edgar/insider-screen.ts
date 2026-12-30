/**
 * @fileoverview Ranks issuers by how many of their insiders bought or sold in the open market. Each
 * person counts once, and so does each trade that several Form 4s tie to one holder. An issuer has a
 * value only when every trade counted has a usable price. Reads one issuer's trades at a time and does no I/O.
 * @module services/edgar/insider-screen
 */

import type { InsiderTrade } from './insider-trade.js';
import { cents } from './open-market-trades.js';
import { dropRepeatedTrades, joinPeople } from './repeated-trades.js';

/** A trade the screen counts. */
export interface CountedTrade {
  /** One CIK for everyone who counts as one insider with the trade's reporting owners. */
  insiderCik: string;
  trade: InsiderTrade;
}

/** One issuer's trades in the window. */
export interface ScreenedIssuer {
  counted: CountedTrade[];
  firstTrade: string;
  insiders: number;
  issuerCik: string;
  issuerName: string;
  issuerTicker?: string | undefined;
  lastTrade: string;
  shares: number;
  /** Counted trades whose price can't be multiplied by their shares. */
  unpricedTrades: number;
  /** Trades filed with a share count of zero, which nothing else here includes. */
  unsizedTrades: number;
  /** Absent when `unpricedTrades` isn't zero, since a sum over the rest would read as the whole. */
  valueUsd?: number | undefined;
}

/** What an issuer needs to be ranked. */
export interface ScreenFilters {
  minInsiders: number;
  /** Leaves out an issuer without a value too. */
  minValueUsd?: number | undefined;
}

/** The issuers that pass the filters, ranked, and what the filters and the filings left out. */
export interface InsiderScreen {
  /** The most insiders any issuer of the window has; 0 when none traded. */
  mostInsiders: number;
  ranked: ScreenedIssuer[];
  /** Every issuer, ranked or not, with trades filed at a share count of zero. */
  unsized: Array<{ issuerName: string; trades: number }>;
  /** Issuers with enough insiders that `minValueUsd` left out for having no value. */
  unvalued: number;
}

/** The issuer as its latest filing names it, and the ticker of the latest filing that states one. */
function identity(trades: readonly InsiderTrade[]) {
  const newestFirst = trades.toSorted(
    (a, b) => b.filed.localeCompare(a.filed) || b.accession.localeCompare(a.accession),
  );
  return {
    issuerName: newestFirst[0]?.issuerName ?? '',
    issuerTicker: newestFirst.find((trade) => trade.issuerTicker)?.issuerTicker,
  };
}

/**
 * One issuer's trades with each counted once, or `undefined` when no officer or director is behind
 * any of them. `trades` share an issuer and a code.
 *
 * Leaves out, in this order: filings by 10% owners alone; trades filed at zero shares, which mostly
 * give the size in a footnote; and trades another filing repeats. The owners of one filing are one
 * insider, and so are those of two filings that report one trade.
 */
export function screenIssuer(trades: readonly InsiderTrade[]): ScreenedIssuer | undefined {
  const byInsiders = trades.filter(({ owners }) => owners.some((owner) => owner.officerOrDirector));
  const [first] = byInsiders;
  if (!first) return;
  const sized = byInsiders.filter((trade) => trade.shares > 0);
  // A fund that files as a 10% owner alone isn't counted, and still ties the directors who name it.
  const { kept, repeats } = dropRepeatedTrades(sized, trades);
  const ciks = (trade: InsiderTrade) => trade.owners.map((owner) => owner.cik);
  const person = joinPeople([
    ...kept.map(ciks),
    ...repeats.map(({ counted, repeat }) => [...ciks(counted), ...ciks(repeat)]),
  ]);

  const counted = kept.map((trade) => ({ insiderCik: person(ciks(trade)[0] ?? ''), trade }));
  const dates = kept.map((trade) => trade.traded).sort();
  const unpricedTrades = kept.filter((trade) => trade.unpriced).length;
  return {
    ...identity(byInsiders),
    issuerCik: first.issuerCik,
    counted,
    // Every filing here has an officer or director, so every person counted is one of them.
    insiders: new Set(counted.map(({ insiderCik }) => insiderCik)).size,
    // SEC's data sets round each share count to 0.01, so the sum has no digits past that either.
    shares: cents(kept.reduce((sum, trade) => sum + trade.shares, 0)),
    firstTrade: dates[0] ?? '',
    lastTrade: dates.at(-1) ?? '',
    unpricedTrades,
    unsizedTrades: byInsiders.length - sized.length,
    ...(unpricedTrades === 0 && {
      valueUsd: cents(kept.reduce((sum, { price = 0, shares }) => sum + shares * price, 0)),
    }),
  };
}

/** Most insiders first, then the larger value, an issuer without one last, then by CIK. */
const byRank = (a: ScreenedIssuer, b: ScreenedIssuer) =>
  b.insiders - a.insiders ||
  (b.valueUsd ?? -1) - (a.valueUsd ?? -1) ||
  a.issuerCik.localeCompare(b.issuerCik);

/** Screens a window's trades, which come as one array per issuer, all of one code. */
export async function screenInsiderTrades(
  issuers: AsyncIterable<readonly InsiderTrade[]>,
  { minInsiders, minValueUsd = 0 }: ScreenFilters,
): Promise<InsiderScreen> {
  const screen: InsiderScreen = { mostInsiders: 0, ranked: [], unsized: [], unvalued: 0 };
  for await (const trades of issuers) {
    const issuer = screenIssuer(trades);
    if (!issuer) continue;
    const { insiders, issuerName, unsizedTrades, valueUsd } = issuer;
    if (unsizedTrades > 0) screen.unsized.push({ issuerName, trades: unsizedTrades });
    screen.mostInsiders = Math.max(screen.mostInsiders, insiders);
    if (insiders < Math.max(minInsiders, 1)) continue;
    // A floor of zero asks nothing, so an issuer without a value passes it.
    if (minValueUsd > 0 && valueUsd === undefined) screen.unvalued++;
    else if (minValueUsd === 0 || (valueUsd ?? 0) >= minValueUsd) screen.ranked.push(issuer);
  }
  screen.ranked.sort(byRank);
  return screen;
}
