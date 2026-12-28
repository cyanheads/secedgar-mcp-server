/**
 * @fileoverview Which CUSIP an issuer's security carried in a past month (#329): picks the
 * tickers to look up in that month's fails-to-deliver files, and reads their CUSIPs from them. A
 * ticker can have moved to another company since, so each row comes with the companies the
 * committed former-ticker record (#237) lists the ticker for; `cusip-issuer.ts` decides which
 * company the CUSIP is.
 * @module services/edgar/issuer-cusip
 */

import {
  type FailsMonth,
  type FailsSecurity,
  failsSymbol,
  fileReadFailed,
} from './fails-to-deliver.js';
import type { FormerHolder, FormerTickerIndex, FormerTickerLookup } from './former-tickers.js';
import { hyphenateClass, listedSymbol } from './listing-codes.js';
import type { CikMatch } from './types.js';

/** The ticker index the lookup reads: every current listing, beside the former ones. */
export interface IssuerListings extends FormerTickerLookup {
  readonly allEntries: readonly CikMatch[];
}

/** A company and every name on record for it: none for a fund's registrant. */
export interface NamedCompany {
  readonly cik: string;
  readonly names: readonly string[];
}

/** A company SEC's ticker file listed a ticker for as late as `month`, and lists it for no more. */
export interface TickerHolder extends FormerHolder, NamedCompany {}

/** Why a ticker has no row in a month's files. */
export type NoRow =
  /** SEC's ticker file lists no ticker for the issuer. */
  | { readonly reason: 'no_ticker' }
  /** The files' spelling of the ticker is not known here. */
  | { readonly reason: 'unknown_spelling'; readonly ticker: string }
  /** Every file SEC serves for the month was read, and none lists the ticker. */
  | { readonly reason: 'not_listed'; readonly filesRead: number; readonly ticker: string }
  /** SEC's page lists neither half of the month. */
  | { readonly reason: 'no_files' }
  /** A file could not be read, so whether it lists the ticker is unknown. */
  | { readonly reason: 'unread' };

/** Another security of the issuer, under its current ticker. */
export interface OtherSecurity {
  readonly cusip: string;
  readonly ticker: string;
}

/** A ticker to look up, the files' symbol for it, and the other companies on record for it. */
interface Wanted {
  readonly holders: readonly TickerHolder[];
  readonly symbol: string;
  readonly ticker: string;
}

/** What to look up in a month's files. */
export interface CusipQuery {
  /** The company the input resolved to. */
  readonly company: NamedCompany;
  /** The files' symbols for the tickers the company has now. */
  readonly current: readonly string[];
  /** Tickers the company had in the month and has no more, its likeliest common stock first. */
  readonly earlier: readonly Wanted[];
  /** The issuer's other tickers worth naming; empty when the input named one ticker. */
  readonly others: readonly Wanted[];
  /** The company's own ticker, or why no file can answer for it. */
  readonly own: Wanted | NoRow;
  /** The ticker the caller typed, whichever company had it in the month. */
  readonly typed?: Wanted;
}

/** A ticker and the security a month's files list it as. */
export interface ListedTicker {
  /** The companies SEC's ticker file listed the ticker for then or since, oldest first. */
  readonly holders: readonly TickerHolder[];
  readonly security: FailsSecurity;
  readonly ticker: string;
}

/** A query's rows in its month's files. */
export interface ListedCusips {
  readonly company: NamedCompany;
  readonly current: readonly string[];
  readonly earlier: readonly ListedTicker[];
  readonly others: readonly ListedTicker[];
  readonly own: ListedTicker | NoRow;
  readonly typed?: ListedTicker;
}

/**
 * The company's former tickers looked up at most. Each costs a search, and the right one is the
 * company's shortest ticker or, when a later one is as short, the next.
 */
const EARLIER_TICKERS_READ = 2;

/**
 * Choose what to look up for `match`, which `resolveCik` returned for `input`, in `month`
 * (YYYY-MM):
 * - a ticker typed as the input, listed today or once: that ticker, whoever had it then
 * - then, or for a name or CIK: the company's main ticker, with its other tickers in `others`,
 *   and the tickers it had then (#356)
 * - any other reading of a ticker (`CFGPH`): the listing it was read as
 */
export function cusipQuery(
  input: string,
  match: CikMatch,
  month: string,
  { allEntries, byCik, byTicker, formerTickers }: IssuerListings,
): CusipQuery {
  const capture = newestCapture(month, formerTickers);
  const company: NamedCompany = {
    cik: match.cik,
    // Fund tickers resolve with a ticker and no name, and keep an empty name list; bare CIKs and
    // named matches collect every current and historical name on record (#354).
    names:
      match.name !== undefined || match.ticker === undefined
        ? namesOf(match.cik, match.name, allEntries, formerTickers)
        : [],
  };
  const wanted = (ticker: string): Wanted | NoRow => {
    const holders = holdersIn(capture, ticker, company.cik, formerTickers).map((holder) => ({
      ...holder,
      names: namesOf(holder.cik, holder.title, allEntries, formerTickers),
    }));
    const symbol = failsSymbol(ticker);
    if (symbol === undefined) return { reason: 'unknown_spelling', ticker };
    if (symbol !== ticker) {
      // A respelled ticker can be another company's own symbol (ARE-C and AREC, both once listed).
      const known = new Set([company.cik, ...holders.map(({ cik }) => cik)]);
      const current = byTicker.get(symbol);
      if (
        (current && !known.has(current.cik)) ||
        holdersIn(capture, symbol, company.cik, formerTickers).some(({ cik }) => !known.has(cik))
      ) {
        return { reason: 'unknown_spelling', ticker };
      }
    }
    return { holders, symbol, ticker };
  };
  const spelled = (tickers: readonly string[]) =>
    tickers.map(wanted).filter((target): target is Wanted => 'symbol' in target);

  const upper = input.trim().toUpperCase();
  const listed = listedSymbol(upper, byTicker)?.ticker;
  // A reading names one ticker, except of a former listed name, which names the company (#352).
  const readAsTicker = match.reading !== undefined && match.listedAs === undefined;
  const main = byCik.get(match.cik)?.ticker;
  const listings = spelled(
    allEntries.flatMap(({ cik, ticker }) => (cik === match.cik && ticker ? [ticker] : [])),
  );
  const current = listings.map(({ symbol }) => symbol);

  if (listed !== undefined && listed === match.ticker) {
    const typed = wanted(listed);
    return {
      company,
      current,
      // Another class typed (`GOOG`, `BAC-PE`) asks for that class alone.
      earlier:
        listed === main ? spelled(earlierTickers(company.cik, capture, main, formerTickers)) : [],
      others: [],
      own: typed,
      ...('symbol' in typed && { typed }),
    };
  }

  const former = hyphenateClass(upper);
  const typed =
    readAsTicker && !byTicker.has(former) && formerTickers.has(former) ? wanted(former) : undefined;
  if (typed && !('symbol' in typed)) {
    return { company, current, earlier: [], others: [], own: typed };
  }

  const ticker = readAsTicker ? match.ticker : main;
  return {
    company,
    current,
    earlier:
      ticker === main ? spelled(earlierTickers(company.cik, capture, main, formerTickers)) : [],
    others: readAsTicker ? [] : listings.filter((other) => other.ticker !== ticker),
    own: ticker === undefined ? { reason: 'no_ticker' } : wanted(ticker),
    ...(typed && { typed }),
  };
}

/** Read a query's CUSIPs from its month's files. */
export function lookUpCusip(query: CusipQuery, month: FailsMonth): ListedCusips {
  const { company, current, own } = query;
  const rowOf = ({ holders, symbol, ticker }: Wanted): ListedTicker | undefined => {
    const security = month.securities.get(symbol);
    return security && { holders, security, ticker };
  };
  const rowsOf = (targets: readonly Wanted[]) =>
    targets.map(rowOf).filter((row) => row !== undefined);
  const typed = query.typed && rowOf(query.typed);
  const ownRow = (): ListedTicker | NoRow => {
    if ('symbol' in own) return rowOf(own) ?? missIn(month, own.ticker);
    // A company listed no more is looked up by the ticker it had, so the files say why it has none.
    const [had] = query.earlier;
    return own.reason === 'no_ticker' && had ? missIn(month, had.ticker) : own;
  };
  return {
    company,
    current,
    earlier: rowsOf(query.earlier).slice(0, EARLIER_TICKERS_READ),
    others: rowsOf(query.others),
    own: ownRow(),
    ...(typed && { typed }),
  };
}

/** Whether a query asks the month's files for anything. */
export function readsFails({ earlier, others, own, typed }: CusipQuery): boolean {
  return typed !== undefined || 'symbol' in own || earlier.length > 0 || others.length > 0;
}

/**
 * Whether SEC's description of a row names `company` and no other company the ticker was listed
 * for. A fund's registrant has no name on record, so its row counts while nobody else had the
 * ticker.
 */
export function describesOnly(company: NamedCompany, { holders, security }: ListedTicker): boolean {
  const { description } = security;
  if (company.names.length === 0) return holders.length === 0;
  return (
    isDescribed(company.names, description) &&
    !holders.some(({ names }) => isDescribed(names, description))
  );
}

/**
 * Whether two CUSIPs are one issuer's: the first six characters number the issuer, the next two
 * its security.
 */
export function sameIssuerNumber(a: FailsSecurity, b: FailsSecurity): boolean {
  return a.cusip.slice(0, 6) === b.cusip.slice(0, 6);
}

/**
 * Whether SEC describes a row as a fund's though `company` has no fund's name. SEC's ticker file
 * can list a company for a ticker another sponsor's fund has since taken (`BTA`, #362).
 */
export function isAnothersFund(company: NamedCompany, { description }: FailsSecurity): boolean {
  const isFund = (name: string) => words(name).some((word) => FUND_WORDS.has(word));
  return isFund(description) && !company.names.some(isFund);
}

/**
 * Whether SEC describes a row by the full name, two words or more, of a listed company that is not
 * `company`. SEC's ticker file can list a security for a company whose place another has taken
 * (Credit Suisse AG's notes, which SEC describes as `UBS AG ETRACS GOLD SHS CVD CAL`, #362).
 */
export function isOpenedByAnother(
  company: NamedCompany,
  { description }: FailsSecurity,
  registrants: readonly CikMatch[],
): boolean {
  if (isDescribed(company.names, description)) return false;
  const described = words(description);
  return registrants.some(({ cik, name }) => {
    if (!name || cik === company.cik) return false;
    const named = words(name);
    return named.length > 1 && named.every((word, i) => word === described[i]);
  });
}

/** Words only a fund's name holds. `TR` and `TRUST` are not among them: a company's trust issues its preferred. */
const FUND_WORDS = new Set(['ETF', 'ETFS', 'FD', 'FDS', 'FUND', 'FUNDS']);

/** Words in an FTD description marking a fund, ETF, trust, or municipal-bond fund (#357). */
const DESC_FUND_MARKER = new Set([...FUND_WORDS, 'TR', 'TST', 'TRUST', 'MUNI', 'MUNICIPAL']);

/** Words in a candidate company name marking a fund, trust, REIT, or municipal-bond fund (#357). */
const NAME_FUND_MARKER = new Set([...DESC_FUND_MARKER, 'REIT']);

/**
 * High-frequency generic opening words shared across many unrelated issuers (`FIRST BANCORP` vs
 * `FIRST TR CBOE VEST`, `NORTHERN TRUST CORP` vs `NORTHERN LTS FD TR II`, #357). When a name opens
 * with one, the next content word must also match or abbreviate so the opening word alone cannot
 * collide across unrelated companies.
 */
const GENERIC_OPENING_WORDS = new Set([
  'ADVANCED',
  'ALLIED',
  'AMERICAN',
  'APPLIED',
  'ATLANTIC',
  'BANK',
  'BLUE',
  'CAPITAL',
  'CENTRAL',
  'CHINA',
  'CITIZENS',
  'COMMUNITY',
  'CONSOLIDATED',
  'CONTINENTAL',
  'DIGITAL',
  'EAST',
  'EASTERN',
  'ENERGY',
  'EQUITY',
  'FEDERAL',
  'FIRST',
  'GENERAL',
  'GLOBAL',
  'GOLD',
  'GOLDEN',
  'GREAT',
  'GREEN',
  'INTERNATIONAL',
  'LIBERTY',
  'METROPOLITAN',
  'MID',
  'NATIONAL',
  'NEW',
  'NORTH',
  'NORTHERN',
  'PACIFIC',
  'PEOPLES',
  'PREMIER',
  'ROYAL',
  'SILVER',
  'SOUTH',
  'SOUTHERN',
  'STANDARD',
  'STRATEGIC',
  'UNITED',
  'UNIVERSAL',
  'US',
  'WEST',
  'WESTERN',
]);

/**
 * Whether SEC's description of a security names a company by one of `names`: it opens with the
 * name's first word, or with SEC's abbreviation of it (`BK OF AMERICA CORP`), or it holds the
 * name's first two words elsewhere (`STATE STREET SPDR S&P 500 ETF`, `CHARLES SCHWAB CORP`). A
 * word further into the name says nothing: Internet Gold is not the gold fund's issuer (#357).
 * A description carrying a fund/ETF/trust marker does not name a non-fund operating company, and a
 * generic opening word (`FIRST`, `GLOBAL`, `NORTHERN`, `AMERICAN`) also requires the next content
 * word to match or abbreviate (#357).
 */
export function isDescribed(names: readonly string[], description: string): boolean {
  const described = words(description);
  const descOpen = openingSpan(described);
  const descHasFund = described.some((word) => DESC_FUND_MARKER.has(word));
  return names.some((name) => {
    const named = words(name);
    if (named.length === 0) return false;
    if (descHasFund && !named.some((word) => NAME_FUND_MARKER.has(word))) return false;
    const nameOpen = openingSpan(named);
    if (abbreviates(descOpen.word, nameOpen.word)) {
      if (!GENERIC_OPENING_WORDS.has(nameOpen.word)) return true;
      const nextName = nextContentWord(named, nameOpen.nextIndex);
      if (nextName === undefined) return true;
      const nextDesc = nextContentWord(described, descOpen.nextIndex);
      return nextDesc !== undefined && abbreviates(nextDesc, nextName);
    }
    return named.length > 1 && named.slice(0, 2).every((word) => described.includes(word));
  });
}

/** Uppercased alphanumeric words of a company or security name, dropping `THE`. */
function words(name: string): string[] {
  return name
    .toUpperCase()
    .replace(/['’]/g, '')
    .split(/[^A-Z0-9]+/)
    .filter((word) => word !== '' && word !== 'THE');
}

/** A name's first word, with the initials that open it joined (`U S`, `L 3`, `T MOBILE`), and the index after it. */
function openingSpan(named: readonly string[]): {
  readonly nextIndex: number;
  readonly word: string;
} {
  const initials = named.findIndex((word) => word.length > 1);
  if (initials === -1) return { nextIndex: named.length, word: named.join('') };
  const end = initials > 1 ? initials : initials + 1;
  return { nextIndex: end, word: named.slice(0, end).join('') };
}

/** The next word at or after `from` that is not a dropped connector (`OF`, `AND`: `BK MONTR` vs `BANK OF MONTREAL`). */
function nextContentWord(list: readonly string[], from: number): string | undefined {
  for (let i = from; i < list.length; i++) {
    const word = list[i];
    if (word !== undefined && word !== 'OF' && word !== 'AND') return word;
  }
  return undefined;
}

/** Whether `short` is `word`, its first letters, or its letters less the vowels (`BK`, `HLDGS`). */
function abbreviates(short: string, word: string): boolean {
  if (short === word) return word !== '';
  if (short.length >= 3 && word.startsWith(short)) return true;
  if (short.length < 2 || short[0] !== word[0] || /[AEIOUY]/.test(short.slice(1))) return false;
  let matched = 0;
  for (const letter of word) if (letter === short[matched]) matched++;
  return matched === short.length;
}

/** `name` (when given) and every current, former-name, and former-ticker title recorded for `cik`. */
function namesOf(
  cik: string,
  name: string | undefined,
  allEntries: readonly CikMatch[],
  formerTickers: FormerTickerIndex,
): string[] {
  const names = new Set<string>(name ? [name] : []);
  for (const entry of allEntries) {
    if (entry.cik === cik && entry.name) names.add(entry.name);
  }
  for (const holders of formerTickers.values()) {
    for (const holder of holders) {
      if (holder.cik === cik && holder.title) names.add(holder.title);
    }
  }
  return [...names];
}

/** What a month's files say of a ticker none of the rows read lists. */
function missIn({ files }: FailsMonth, ticker: string): NoRow {
  if (files.some(fileReadFailed)) return { reason: 'unread' };
  const filesRead = files.filter((state) => state === 'read').length;
  return filesRead === 0 ? { reason: 'no_files' } : { reason: 'not_listed', filesRead, ticker };
}

/**
 * The newest capture of SEC's ticker file taken by the end of `month`. The record dates a holder
 * by the last capture listing it, so one listed in this capture may have had its ticker still.
 */
function newestCapture(month: string, formerTickers: FormerTickerIndex): string {
  let capture = '';
  for (const holders of formerTickers.values()) {
    for (const holder of holders) {
      if (holder.month <= month && holder.month > capture) capture = holder.month;
    }
  }
  return capture;
}

/** The companies but `cik` that `ticker` was listed for in `capture` or since, oldest first. */
function holdersIn(
  capture: string,
  ticker: string,
  cik: string,
  formerTickers: FormerTickerIndex,
): FormerHolder[] {
  return (formerTickers.get(ticker) ?? [])
    .filter((holder) => holder.month >= capture && holder.cik !== cik)
    .reverse();
}

/** Whether a former ticker carries a class hyphen or fifth-letter suffix (warrant, unit, preferred, OTC). */
const SECONDARY_TICKER = /-|^.{5}/;

/**
 * The former tickers of `cik` listed in `capture` or since, common-stock spellings (1–4 letters,
 * no hyphen) ahead of secondary ones, then the one it gave up soonest, then shortest. One that
 * adds letters to another of them is its warrant, unit, note, or preferred (`LMHA` beside `LM`),
 * never the security the company's name asks for. One that adds letters to the ticker it has now
 * can be the stock before a change (`JEC` to `J`, `PSTG` to `P`), so it is tried last, unless it
 * has a class or the fifth letter Nasdaq marks those others with.
 */
function earlierTickers(
  cik: string,
  capture: string,
  main: string | undefined,
  formerTickers: FormerTickerIndex,
): string[] {
  const rows = [...formerTickers].flatMap(([ticker, holders]) =>
    holders
      .filter((holder) => holder.cik === cik && holder.month >= capture)
      .map(({ month }) => ({
        extendsMain: main !== undefined && ticker !== main && ticker.startsWith(main),
        month,
        secondary: SECONDARY_TICKER.test(ticker),
        ticker,
      })),
  );
  return rows
    .filter(
      ({ extendsMain, secondary, ticker }) =>
        !(extendsMain && secondary) &&
        !rows.some((other) => other.ticker !== ticker && ticker.startsWith(other.ticker)),
    )
    .sort(
      (a, b) =>
        Number(a.extendsMain) - Number(b.extendsMain) ||
        Number(a.secondary) - Number(b.secondary) ||
        a.month.localeCompare(b.month) ||
        a.ticker.length - b.ticker.length,
    )
    .map(({ ticker }) => ticker);
}
