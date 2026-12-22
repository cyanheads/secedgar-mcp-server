/**
 * @fileoverview Which CUSIP an issuer's security carried in a past month (#329): picks the
 * ticker to look up in that month's fails-to-deliver files, and reads its CUSIP from them. A
 * ticker can have moved to another company since, so the committed former-ticker record (#237)
 * decides whose it was then.
 * @module services/edgar/issuer-cusip
 */

import { type FailsMonth, type FailsSecurity, failsSymbol } from './fails-to-deliver.js';
import type { FormerHolder, FormerTickerIndex, FormerTickerLookup } from './former-tickers.js';
import { hyphenateClass, listedSymbol } from './listing-codes.js';
import type { CikMatch } from './types.js';

/** The ticker index the lookup reads: every current listing, beside the former ones. */
export interface IssuerListings extends FormerTickerLookup {
  readonly allEntries: readonly CikMatch[];
}

/** Why no CUSIP was found. */
export type CusipMiss =
  /** SEC's ticker file lists no ticker for the issuer. */
  | { readonly reason: 'no_ticker' }
  /** The files' spelling of the ticker is not known here. */
  | { readonly reason: 'unknown_spelling'; readonly ticker: string }
  /** Another company held the issuer's ticker that month, or may have. */
  | { readonly reason: 'other_holder'; readonly holder: FormerHolder; readonly ticker: string }
  /** Every file SEC serves for the month was read, and none lists the ticker. */
  | { readonly reason: 'not_listed'; readonly filesRead: number; readonly ticker: string }
  /** SEC answered 404 for both files. */
  | { readonly reason: 'no_files' }
  /** A file could not be read, so whether it lists the ticker is unknown. */
  | { readonly reason: 'unread' };

/** Another security of the issuer, under its current ticker. */
export interface OtherSecurity {
  readonly cusip: string;
  readonly ticker: string;
}

/** An issuer's CUSIP in a past month, or why there is none. */
export type CusipLookup = {
  /** The issuer's other securities the files list, when the input named the company alone. */
  readonly others: readonly OtherSecurity[];
} & (
  | {
      readonly kind: 'mapped';
      /** The company that held a typed ticker then, when a different one lists it now. */
      readonly holder?: FormerHolder;
      readonly security: FailsSecurity;
      readonly ticker: string;
    }
  | { readonly kind: 'unmapped'; readonly miss: CusipMiss }
);

/** A ticker to look up, and the files' symbol for it. */
interface Wanted {
  readonly symbol: string;
  readonly ticker: string;
}

/** What to look up in a month's files. */
export interface CusipQuery {
  /** The issuer's other tickers worth naming; empty when the input named one ticker. */
  readonly others: readonly Wanted[];
  /** The security to search, or why no file can answer for it. */
  readonly primary: (Wanted & { readonly holder?: FormerHolder }) | CusipMiss;
}

/**
 * Choose what to look up for `match`, which `resolveCik` returned for `input`, in `month`
 * (YYYY-MM):
 * - a listed ticker typed as the input: that ticker, whoever held it then
 * - a former ticker typed as the input (`AMRK`): that ticker while the issuer still held it
 * - any other reading of a ticker (`CFGPH`): the listing it was read as
 * - a name or CIK: the issuer's preferred ticker, with its other tickers in `others`
 *
 * Only a typed listed ticker may belong to another company in `month`. For the rest it is a
 * miss: the CUSIP found would be that company's.
 */
export function cusipQuery(
  input: string,
  match: CikMatch,
  month: string,
  listings: IssuerListings,
): CusipQuery {
  const formerHolders = formerHoldersIn(month, listings.formerTickers);
  /** The last company but `cik` that may have held `symbol` when the month ended. */
  const otherHolder = (symbol: string, cik: string) =>
    formerHolders(symbol).findLast((holder) => holder.cik !== cik);
  const wanted = (ticker: string, cik: string): Wanted | CusipMiss => {
    const symbol = failsSymbol(ticker);
    // A respelled ticker can be another company's own symbol (ARE-C and AREC, both once listed).
    const taken =
      symbol !== undefined &&
      symbol !== ticker &&
      ((listings.byTicker.get(symbol)?.cik ?? cik) !== cik ||
        otherHolder(symbol, cik) !== undefined);
    return symbol === undefined || taken
      ? { reason: 'unknown_spelling', ticker }
      : { symbol, ticker };
  };

  const typed = input.trim().toUpperCase();
  const listed = listedSymbol(typed, listings.byTicker);
  if (listed?.ticker !== undefined && listed.ticker === match.ticker) {
    const [holder, ...rest] = formerHolders(listed.ticker);
    // Named only when the record settles it: one company, listed past the month's end.
    const moved = holder && rest.length === 0 && holder.month > month && holder.cik !== match.cik;
    const primary = wanted(listed.ticker, moved ? holder.cik : match.cik);
    return {
      others: [],
      primary: moved && !('reason' in primary) ? { ...primary, holder } : primary,
    };
  }

  const former = hyphenateClass(typed);
  if (match.reading !== undefined && !listings.byTicker.has(former)) {
    const holders = formerHolders(former);
    if (holders.length > 0 && holders.every((holder) => holder.cik === match.cik)) {
      return { others: [], primary: wanted(former, match.cik) };
    }
  }

  const ticker = match.reading ? match.ticker : listings.byCik.get(match.cik)?.ticker;
  if (ticker === undefined) return { others: [], primary: { reason: 'no_ticker' } };
  const others = match.reading
    ? []
    : listings.allEntries
        .flatMap((entry) =>
          entry.cik === match.cik && entry.ticker && entry.ticker !== ticker ? [entry.ticker] : [],
        )
        .filter((other) => otherHolder(other, match.cik) === undefined)
        .map((other) => wanted(other, match.cik))
        .filter((other) => 'symbol' in other);
  const holder = otherHolder(ticker, match.cik);
  return {
    others,
    primary: holder ? { reason: 'other_holder', holder, ticker } : wanted(ticker, match.cik),
  };
}

/**
 * The last capture of SEC's ticker file that kept companies long gone, such as Wachovia under
 * Weibo's `WB`: over 8,000 of the record's pairs end by it.
 */
const LAST_STALE_CAPTURE = '2020-05';

/**
 * Whether a former holder had the symbol the security traded under. One the ticker file listed
 * only through {@link LAST_STALE_CAPTURE} may have lost it years before, so SEC's description,
 * which opens with the issuer's name, has to name it.
 */
function heldThen(holder: FormerHolder, { description }: FailsSecurity): boolean {
  if (holder.month > LAST_STALE_CAPTURE) return true;
  const words = (name: string) =>
    name
      .toUpperCase()
      .replace(/[^A-Z0-9\s]/g, '')
      .split(/\s+/)
      .filter((word) => word !== '' && word !== 'THE');
  const [first] = words(holder.title);
  return first !== undefined && words(description).includes(first);
}

/** Read a query's CUSIPs from its month's files. */
export function lookUpCusip({ others, primary }: CusipQuery, month: FailsMonth): CusipLookup {
  const found = others.flatMap(({ symbol, ticker }) => {
    const security = month.securities.get(symbol);
    return security ? [{ cusip: security.cusip, ticker }] : [];
  });
  if ('reason' in primary) return { kind: 'unmapped', miss: primary, others: found };
  const { holder, symbol, ticker } = primary;
  const security = month.securities.get(symbol);
  if (security) {
    const credited = holder && heldThen(holder, security);
    return { kind: 'mapped', others: found, security, ticker, ...(credited && { holder }) };
  }
  return { kind: 'unmapped', miss: missIn(month, ticker), others: found };
}

/** What a month's files say of a ticker none of the rows read lists. */
function missIn({ files }: FailsMonth, ticker: string): CusipMiss {
  if (files.includes('unread')) return { reason: 'unread' };
  const filesRead = files.filter((state) => state === 'read').length;
  return filesRead === 0 ? { reason: 'no_files' } : { reason: 'not_listed', filesRead, ticker };
}

/**
 * The former holders of a symbol who may still have held it when `month` ended, oldest first.
 * The record dates each by the last capture listing it. One listed past the month held the
 * symbol through it, so nobody later counts. One last listed in the newest capture up to the
 * month may have given it up before the month ended, or after.
 */
function formerHoldersIn(
  month: string,
  formerTickers: FormerTickerIndex,
): (symbol: string) => FormerHolder[] {
  let capture = '';
  for (const holders of formerTickers.values()) {
    for (const holder of holders) {
      if (holder.month <= month && holder.month > capture) capture = holder.month;
    }
  }
  return (symbol) => {
    const holders = (formerTickers.get(symbol) ?? [])
      .filter((holder) => holder.month >= capture)
      .reverse();
    const through = holders.findIndex((holder) => holder.month > month);
    return through === -1 ? holders : holders.slice(0, through + 1);
  };
}
