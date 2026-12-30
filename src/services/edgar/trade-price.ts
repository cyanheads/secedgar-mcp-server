/**
 * @fileoverview Whether the price a Form 4 states for a purchase or sale can be multiplied by its
 * shares. The form asks for US dollars per share, and filers also put in nothing, zero, the trade's
 * total, a price in another currency, or a slipped decimal point. One such row puts an issuer at
 * the top of a ranking, so a trade without a usable price has no value rather than a wrong one.
 * @module services/edgar/trade-price
 */

import { shiftDate } from './fact-periods.js';

/**
 * Why a trade has no usable price. `no_price`: none is filed. `zero_price`: 0, which for a purchase
 * or sale means the price is elsewhere. `other_currency`: a footnote says the figure isn't in US
 * dollars. `per_ads`: a footnote says it is for one American depositary share, while the row counts
 * the ordinary shares behind it, tens or thousands to one. `over_10000`: $10,000 or more where
 * nothing on the row makes that a price (`costsThatMuch`), so mostly a trade's
 * total. `off_median`: 50 times off what the issuer's other trades in that security paid.
 */
export type UnpricedReason =
  'no_price' | 'zero_price' | 'other_currency' | 'per_ads' | 'over_10000' | 'off_median';

/** A price at or over this is a total or a slipped decimal point far more often than a price. */
const HIGHEST_PRICE = 10_000;

/**
 * Whole shares from which a price of `HIGHEST_PRICE` or more is no price. Over 25 quarters of
 * filings, 123 of the 125 rows with fewer are priced right: Berkshire Hathaway's class A, units of
 * ethanol plants, partnership interests. Of the 522 with this many, funds' preferred shares aside, one is.
 */
const MANY_SHARES = 100;

/** The most a fund's preferred share is issued at. */
const HIGHEST_FUND_PREFERRED = 100_000;

/**
 * Titles of the preferred shares closed-end funds sell to institutions at $25,000 to $100,000 each,
 * beside the word itself: "Auction Rate Preferred", "Variable Rate Demand Preferred Shares", "Series
 * W-7 Variable Rate Muni Term Preferred Shares". A company's own variable-rate preferred stock is
 * perpetual or convertible and costs what any share does.
 */
const FUND_PREFERRED = /\bauction|\bmuni|\bvariable[ -]+rate[ -]+(?:demand|term)\b/i;

/**
 * A price footnote that says the filed figure is one share's and nothing else. One that goes on to
 * state a price usually corrects a total: "All shares were sold at $6.00 per share." on 21,000.
 */
const PER_SHARE_ALONE = /^\s*per (?:share|unit)\.?\s*$/i;

/** How far off the median of an issuer's trades a price is a typing error, not a market move. */
const MEDIAN_FACTOR = 50;

/**
 * A price under this is never too high for the median. The real ones that far above it are new
 * shares after a reverse split or a restructuring, and all cost less; the errors all read more.
 */
const LOWEST_TOO_HIGH = 100;

/** Trades in one security a median needs before one of them can be judged by it. */
const MEDIAN_TRADES = 4;

/**
 * Days either side of a trade whose prices its own is compared with. Two trades of one security a
 * year apart can differ fifty times over without an error, through a reverse split above all: over
 * three quarters of 2026, 90 days put a real price 49 times off and every stored trade put seven past
 * it, while 30 days left the nearest real one at 39 times and caught the same three typing errors.
 */
export const COMPARED_DAYS = 30;

/** Every way a price footnote names money that isn't US dollars, symbols and codes first. */
const OTHER_CURRENCY = [
  '(?:AR|AU|A|CA|CAN|CDN|CAD|AUD|C|HK|MX|MXN|NT|NZ|R|S)\\$',
  '(?:ARS|AUD|BRL|CAD|CHF|CLP|CNY|COP|DKK|EUR|GBP|GBX|HKD|IDR|ILS|INR|JPY|KRW|MXN|NIS|NOK|NZD|PEN|PHP|PLN|RMB|SEK|SGD|THB|TRY|TWD|ZAR)(?![a-z])',
  '[€£¥₪₩₹]',
  '(?:australian|canadian|hong kong|new taiwan|new zealand|singapore|taiwan) dollars?',
  '(?:argentine|chilean|colombian|mexican|philippine) pesos?|pesos?',
  '(?:brazilian )?reais|brazilian real',
  '(?:indian |indonesian )?rup(?:ees?|iahs?)',
  '(?:new )?(?:israeli )?shekels?',
  '(?:great )?british pounds?|pounds? sterling|pence sterling',
  '(?:danish |norwegian |swedish )?kron(?:e|a|or|er)',
  'euros?|renminbi|swiss francs?|japanese yen|south african rand|korean won|thai baht|turkish lira|polish zloty',
].join('|');

const NAMES_OTHER_CURRENCY = new RegExp(`(?<![a-z])(?:${OTHER_CURRENCY})(?![a-z])`, 'i');

/** Words of a footnote that explains how the filed US dollar figure was reached. */
const STATES_DOLLARS =
  /convert|conversion|translat|equivalent|exchange rate|US ?\$|U\.?S\.? ?dollar|\bUSD\b|United States dollar/i;

const AMOUNT = '\\$? ?(\\d[\\d,]*(?:\\.\\d+)?)';

/** An amount beside another currency's name, before it or after it, or a range of them. */
const OTHER_AMOUNT = new RegExp(
  `(?<![a-z])(?:${OTHER_CURRENCY}) ?${AMOUNT}(?: ?(?:to|and|-|–) ?${AMOUNT})?|${AMOUNT}(?: ?[A-Z]{3})?(?: ?(?:to|and|-|–) ?${AMOUNT})? ?(?:${OTHER_CURRENCY})(?![a-z])`,
  'gi',
);

/**
 * Whether the footnotes on a price say it isn't in US dollars. A note that only names another
 * currency ("New Taiwan Dollars.") says so. One that states an amount in it says so when the filed
 * price is that amount; when the two differ, the filer converted it and gave the original.
 */
function inOtherCurrency(price: number, footnotes: string): boolean {
  if (!NAMES_OTHER_CURRENCY.test(footnotes) || STATES_DOLLARS.test(footnotes)) return false;
  const amounts = [...footnotes.matchAll(OTHER_AMOUNT)].flatMap(([, ...figures]) =>
    figures.filter(Boolean).map((figure) => Number(figure.replaceAll(',', ''))),
  );
  if (amounts.length === 0) return true;
  return price >= Math.min(...amounts) * 0.99 && price <= Math.max(...amounts) * 1.01;
}

const DEPOSITARY = '(?:ADSs?|ADRs?|American Deposit[ao]ry (?:Shares?|Receipts?))(?![a-z])';

/** A price footnote giving the price of a depositary share: "per ADS", "price of each ADS", "these ADSs were sold". */
const DEPOSITARY_PRICE = new RegExp(
  `\\b(?:per|prices? (?:of|for)|in terms of) (?:each |an? |one |the )?${DEPOSITARY}|\\bthese ${DEPOSITARY} were (?:purchased|sold|acquired)`,
  'i',
);

/** Words of a footnote that turns such a price into one per ordinary share: "the sale price of the ADSs divided by eight". */
const PER_ORDINARY_SHARE =
  /convert|equivalent|\bdivid(?:ed|ing)\b|per (?:class [a-z] )?(?:ordinary|common|underlying) share/i;

/** Whether a row's security is the depositary share itself, not the ordinary shares behind one. */
const isDepositary = (title: string) =>
  /^\W*(?:american deposit[ao]ry|ads|adr)/i.test(title) ||
  (/deposit[ao]ry|\badss?\b|\badrs?\b/i.test(title) &&
    !/ordinary|common|participation/i.test(title));

/** Whether a price is for one depositary share on a row that counts ordinary shares. */
const pricedPerAds = (title: string, footnotes: string) =>
  DEPOSITARY_PRICE.test(footnotes) && !PER_ORDINARY_SHARE.test(footnotes) && !isDepositary(title);

/** A trade's price, its size, and the title of its security, as filed. */
export interface FiledPrice {
  price?: number | undefined;
  /** Always positive; zero or absent when the filing gives no size. */
  shares?: number | undefined;
  title: string;
}

/**
 * Whether a price of `HIGHEST_PRICE` or more can be one share's: of a few whole shares, of a fund's
 * preferred ones, or because its footnote says so.
 */
const costsThatMuch = (price: number, shares: number, title: string, footnotes: string) =>
  shares > 0 &&
  ((Number.isInteger(shares) && shares < MANY_SHARES) ||
    PER_SHARE_ALONE.test(footnotes) ||
    (price <= HIGHEST_FUND_PREFERRED && /pref/i.test(title) && FUND_PREFERRED.test(title)));

/**
 * Why the filing itself gives no US dollar price per share, or `undefined` when it gives one.
 * `footnotes` is the text of every footnote on the price.
 */
export function unstatedPrice(
  { price, title }: FiledPrice,
  footnotes = '',
): Exclude<UnpricedReason, 'over_10000' | 'off_median'> | undefined {
  if (price === undefined) return 'no_price';
  if (price === 0) return 'zero_price';
  if (inOtherCurrency(price, footnotes)) return 'other_currency';
  if (pricedPerAds(title, footnotes)) return 'per_ads';
  return;
}

/**
 * Why the filing alone rules out a price, before {@link offMedian} compares nearby trades.
 */
export function unpricedReason(
  trade: FiledPrice,
  footnotes = '',
): Exclude<UnpricedReason, 'off_median'> | undefined {
  const { price, shares = 0, title } = trade;
  const unstated = unstatedPrice(trade, footnotes);
  if (unstated || price === undefined) return unstated;
  if (price >= HIGHEST_PRICE && !costsThatMuch(price, shares, title, footnotes)) {
    return 'over_10000';
  }
  return;
}

/** A trade with a price, and the date it is compared by. */
interface PricedTrade extends FiledPrice {
  price: number;
  /** YYYY-MM-DD. */
  traded: string;
}

/** Where `value` is, or would go, in `sorted`. */
function sortedIndex(sorted: readonly number[], value: number): number {
  let [low, high] = [0, sorted.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] as number) < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Both sides of the date need a much higher price. A second low day rules out an isolated dip. */
function isolatedLowThreshold(nearby: readonly PricedTrade[], date: string, low: number): number {
  let earlier = 0;
  let later = 0;
  for (const { traded, price } of nearby) {
    if (traded === date) continue;
    if (price < low) return 0;
    if (traded < date) earlier = Math.max(earlier, price);
    else later = Math.max(later, price);
  }
  return Math.min(earlier, later) / MEDIAN_FACTOR;
}

/**
 * The trades of one issuer whose price is far off the median of its trades in the same security
 * within `COMPARED_DAYS`, itself included, by the side it is on. `trades` are the issuer's trades
 * whose price is otherwise usable: a total among them would move the median. Goes through each
 * security's trades by date. A reverse split can put every earlier price far below the median.
 * Reject a low price only when confined to one date, with trades on both earlier and later days
 * exceeding it by the same factor. A run of low prices can be the real prices among misfiled ones.
 */
export function offMedian<T extends PricedTrade>(
  trades: Iterable<T>,
): Record<'above' | 'below', ReadonlySet<T>> {
  const off = { above: new Set<T>(), below: new Set<T>() };
  for (const unordered of Map.groupBy(trades, ({ title }) => title).values()) {
    if (unordered.length < MEDIAN_TRADES) continue;
    const alike = unordered.toSorted((a, b) => a.traded.localeCompare(b.traded));
    /** The prices of `alike` from `first` up to `next`, sorted. */
    const near: number[] = [];
    let first = 0;
    let next = 0;
    for (const [date, ofDay] of Map.groupBy(alike, ({ traded }) => traded)) {
      const [from, to] = [shiftDate(date, -COMPARED_DAYS), shiftDate(date, COMPARED_DAYS)];
      for (let added = alike[next]; added && added.traded <= to; added = alike[++next]) {
        near.splice(sortedIndex(near, added.price), 0, added.price);
      }
      for (let past = alike[first]; past && past.traded < from; past = alike[++first]) {
        near.splice(sortedIndex(near, past.price), 1);
      }
      if (near.length < MEDIAN_TRADES) continue;
      const median = near[Math.floor(near.length / 2)] as number;
      const low = median / MEDIAN_FACTOR;
      let surroundedBelow: number | undefined;
      for (const trade of ofDay) {
        if (trade.price >= LOWEST_TOO_HIGH && trade.price > median * MEDIAN_FACTOR) {
          off.above.add(trade);
        }
        if (trade.price >= low) continue;
        // Only a low outlier needs this scan, shared by all the day's lots.
        surroundedBelow ??= isolatedLowThreshold(alike.slice(first, next), date, low);
        if (trade.price < surroundedBelow) off.below.add(trade);
      }
    }
  }
  return off;
}
