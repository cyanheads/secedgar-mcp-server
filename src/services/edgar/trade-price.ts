/**
 * @fileoverview Whether the price a Form 4 states for a purchase or sale can be multiplied by its
 * shares. The form asks for US dollars per share, and filers also put in nothing, zero, the trade's
 * total, a price in another currency, or a slipped decimal point. One such row puts an issuer at
 * the top of a ranking, so a trade without a usable price has no value rather than a wrong one.
 * @module services/edgar/trade-price
 */

/**
 * Why a trade has no usable price. `no_price`: none is filed. `zero_price`: 0, which for a purchase
 * or sale means the price is elsewhere. `other_currency`: a footnote says the figure isn't in US
 * dollars. `per_ads`: a footnote says it is for one American depositary share, while the row counts
 * the ordinary shares behind it, tens or thousands to one. `over_10000`: more than any share but
 * Berkshire Hathaway's class A costs, and mostly a trade's total. `off_median`: 50 times off what
 * the issuer's other trades in that security paid.
 */
export type UnpricedReason =
  'no_price' | 'zero_price' | 'other_currency' | 'per_ads' | 'over_10000' | 'off_median';

/** A price at or over this is a total or a slipped decimal point far more often than a price. */
const HIGHEST_PRICE = 10_000;

/** How far off the median of an issuer's trades a price is a typing error, not a market move. */
const MEDIAN_FACTOR = 50;

/** Trades in one security a median needs before one of them can be judged by it. */
export const MEDIAN_TRADES = 4;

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

/** A trade's price and the title of its security, as filed. */
export interface FiledPrice {
  price?: number | undefined;
  title: string;
}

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
 * Why a trade's price can't be used, or `undefined` when it can: what the filing says of it, then
 * how far off it is. `median` is the median price of the issuer's trades in the same security,
 * absent when fewer than `MEDIAN_TRADES` of them state one.
 */
export function unpricedReason(
  trade: FiledPrice,
  footnotes = '',
  median?: number,
): UnpricedReason | undefined {
  const { price } = trade;
  const unstated = unstatedPrice(trade, footnotes);
  if (unstated || price === undefined) return unstated;
  if (price >= HIGHEST_PRICE) return 'over_10000';
  if (median && (price > median * MEDIAN_FACTOR || price < median / MEDIAN_FACTOR)) {
    return 'off_median';
  }
  return;
}
