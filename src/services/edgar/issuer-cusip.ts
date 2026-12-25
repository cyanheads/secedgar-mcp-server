/**
 * @fileoverview Which CUSIP an issuer's security carried in a past month (#329): picks the
 * ticker to look up in that month's fails-to-deliver files, and reads its CUSIP from them. A
 * ticker can have moved to another company since, so the committed former-ticker record (#237)
 * decides whose it was then.
 * @module services/edgar/issuer-cusip
 */

import { type FailsMonth, type FailsSecurity, failsSymbol } from './fails-to-deliver.js';
import {
  type FormerHolder,
  type FormerTickerIndex,
  type FormerTickerLookup,
  LAST_STALE_CAPTURE,
} from './former-tickers.js';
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
  /** The fails-to-deliver row describes an unrelated ETF or investment trust, not this issuer. */
  | { readonly reason: 'other_security'; readonly security: FailsSecurity; readonly ticker: string }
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
      /**
       * The company that held a typed ticker then, when a different one lists it now. `'unknown'`
       * when the record gives the month to a company that never issued the fund in the row (#350).
       */
      readonly holder?: FormerHolder | 'unknown';
      readonly security: FailsSecurity;
      readonly ticker: string;
    }
  | { readonly kind: 'unmapped'; readonly miss: CusipMiss }
);

/** A ticker to look up, and the files' symbol for it. */
interface Wanted {
  /** Stale former holders (`<= LAST_STALE_CAPTURE`) that must be ruled out against the row. */
  readonly staleHolders?: readonly FormerHolder[];
  readonly symbol: string;
  readonly ticker: string;
}

/** What to look up in a month's files. */
export interface CusipQuery {
  /** CIK → every name on record for each of `primary.holders`. */
  readonly holderNames?: ReadonlyMap<string, readonly string[]>;
  /** Current and former names of the matched operating company; absent for fund tickers. */
  readonly issuerNames?: readonly string[];
  /** Quarter's last month (YYYY-MM), used when disambiguating multiple former holders. */
  readonly month?: string;
  /** The issuer's other tickers worth naming; empty when the input named one ticker. */
  readonly others: readonly Wanted[];
  /** The security to search, or why no file can answer for it. */
  readonly primary: (Wanted & { readonly holders?: readonly FormerHolder[] }) | CusipMiss;
}

/**
 * Words SEC's 30-character fails-to-deliver descriptions use for an exchange-traded fund, or for
 * a family's funds together (#346, #350). The files cut and abbreviate "exchange traded" a dozen
 * ways (`EXC TR`, `EXCH-TRAD`, `EXCHG TRADED`).
 */
const FTD_ETF_MARKER = /\b(?:ETFS?|ET\s+SELF\s+IDXD|EXC(?:H|HG|HANGE)?[-\s]+TR[ADE]*|FDS|FUNDS)\b/i;

/**
 * Fund families whose descriptions often name only the family and the index (#350). A family that
 * shares its name with operating companies is left out unless a second word settles it:
 * `GORES GUGGENHEIM INC` was a blank-check company, and `COINSHARES PLC` is a manager.
 */
const FTD_FUND_FAMILY_MARKER =
  /\b(?:(?:I|ADVISOR|BIO|BULLET|CURRENCY|FLEX|KRANE|POWER|PRO|QUANT|TRUE|VICTORY)SHARES?|SPDR|X-?TRACKERS|DIREXION|VANECK|WISDOMTREE|GLOBAL\s+X|FT\s+(?:CBOE\s+)?VEST|GUGGENHEIM\s+S&P|CLAYMORE\b.*\bGUGGENHEIM)\b/i;

/** Fund, trust, and municipal-fund words, `TRUST` cut by the 30-character limit among them. */
const FTD_FUND_OR_TRUST_MARKER =
  /\b(?:TR|TRUS?$|TRUST|TST|FD|FND|FUND|MUN(?:I(?:HLDGS|VEST|YIELD|YLD|C(?!H)\w*)?)?)\b/i;

/** Exchange-traded notes, which are a bank's own debt though a row can call one exchange traded. */
const FTD_NOTE_MARKER = /\b(?:ETNS?|ETRACS|IPATH|MICROSECTORS|NOTES|VELOCITYSH(?:ARE)?S)\b/i;

/** Debt, preferred, certificate, and royalty-trust markers excluded from the fund/trust guard. */
const FTD_DEBT_OR_PREF_MARKER =
  /\b(?:PFD|PRF|PREF|(?:CAP(?:ITAL)?|COLLATERAL|RTY)\s+T(?:R|ST)|NT|NOTE|DEB|CERT|CORTS)\b/i;

/** Operating-company names that are themselves ETFs, trusts, or funds. */
const ISSUER_ETF_OR_TRUST_MARKER = /\b(?:ETFS?|TRUSTS?|FUNDS?)\b/i;

/** Issuers that legitimately issue trust/fund-titled securities in fails-to-deliver data. */
const ISSUER_TRUST_LIKE_MARKER =
  /\b(?:ETFS?|TRUSTS?|FUNDS?|REIT|REALTY|BANCORP|BANK|BANKS|STRATS|DEPOSITOR|ROYALTY|ROYALTIES|PARTNERS)\b/i;

/**
 * Choose what to look up for `match`, which `resolveCik` returned for `input`, in `month`
 * (YYYY-MM):
 * - a listed ticker typed as the input: that ticker, whoever held it then
 * - a former ticker typed as the input (`AMRK`): that ticker while the issuer still held it
 * - any other reading of a ticker (`CFGPH`): the listing it was read as
 * - a name or CIK: the issuer's preferred ticker, with its other tickers in `others`
 *
 * Only a typed listed ticker may belong to another company in `month`. For the rest, a non-stale
 * former holder (`> LAST_STALE_CAPTURE`) is an immediate miss; stale-only former holders
 * (`<= LAST_STALE_CAPTURE`) are verified against the month's fails-to-deliver description (#346).
 */
export function cusipQuery(
  input: string,
  match: CikMatch,
  month: string,
  listings: IssuerListings,
): CusipQuery {
  const formerHolders = formerHoldersIn(month, listings.formerTickers);
  // A fund ticker resolves without a name.
  const issuerNames = match.name && namesOf(match.cik, match.name, listings.allEntries);
  const meta = { ...(issuerNames && { issuerNames }), month };
  /** Former holders of `symbol` other than any CIK in `allowed`, oldest first. */
  const otherHoldersFor = (symbol: string, allowed: ReadonlySet<string>) =>
    formerHolders(symbol).filter((holder) => !allowed.has(holder.cik));
  const wanted = (ticker: string, allowedCiks: readonly string[]): Wanted | CusipMiss => {
    const symbol = failsSymbol(ticker);
    if (symbol === undefined) return { reason: 'unknown_spelling', ticker };
    if (symbol !== ticker) {
      // A respelled ticker can be another company's own symbol (ARE-C and AREC, both once listed).
      const allowed = new Set(allowedCiks);
      const currentCik = listings.byTicker.get(symbol)?.cik;
      if (
        (currentCik !== undefined && !allowed.has(currentCik)) ||
        otherHoldersFor(symbol, allowed).length > 0
      ) {
        return { reason: 'unknown_spelling', ticker };
      }
    }
    return { symbol, ticker };
  };

  const typed = input.trim().toUpperCase();
  const listed = listedSymbol(typed, listings.byTicker);
  if (listed?.ticker !== undefined && listed.ticker === match.ticker) {
    const candidates = formerHolders(listed.ticker).filter((holder) => holder.cik !== match.cik);
    // Named only when at least one former holder stayed listed past the month's end.
    const moved = candidates.some((holder) => holder.month > month);
    const primary = wanted(
      listed.ticker,
      moved ? candidates.map((holder) => holder.cik) : [match.cik],
    );
    return {
      ...meta,
      ...(moved && {
        holderNames: new Map(
          candidates.map(({ cik, title }) => [cik, namesOf(cik, title, listings.allEntries)]),
        ),
      }),
      others: [],
      primary: moved && !('reason' in primary) ? { ...primary, holders: candidates } : primary,
    };
  }

  const former = hyphenateClass(typed);
  if (match.reading !== undefined && !listings.byTicker.has(former)) {
    const holders = formerHolders(former);
    if (holders.length > 0 && holders.every((holder) => holder.cik === match.cik)) {
      return { ...meta, others: [], primary: wanted(former, [match.cik]) };
    }
  }

  // A reading names one ticker, except of a former listed name, which names the company (#352).
  const readAsTicker = match.reading !== undefined && match.listedAs === undefined;
  const ticker = readAsTicker ? match.ticker : listings.byCik.get(match.cik)?.ticker;
  if (ticker === undefined) return { ...meta, others: [], primary: { reason: 'no_ticker' } };
  const matchOnly = new Set([match.cik]);
  const others: Wanted[] = readAsTicker
    ? []
    : listings.allEntries.flatMap((entry) => {
        if (entry.cik !== match.cik || !entry.ticker || entry.ticker === ticker) return [];
        const holders = otherHoldersFor(entry.ticker, matchOnly);
        if (holders.some((holder) => holder.month > LAST_STALE_CAPTURE)) return [];
        const target = wanted(entry.ticker, [match.cik]);
        if ('reason' in target) return [];
        return [holders.length > 0 ? { ...target, staleHolders: holders } : target];
      });
  const holders = otherHoldersFor(ticker, matchOnly);
  const newest = holders.at(-1);
  if (newest && holders.some((holder) => holder.month > LAST_STALE_CAPTURE)) {
    return {
      ...meta,
      others,
      primary: { reason: 'other_holder', holder: newest, ticker },
    };
  }
  const target = wanted(ticker, [match.cik]);
  if (newest) {
    return {
      ...meta,
      others,
      primary:
        'reason' in target
          ? { reason: 'other_holder', holder: newest, ticker }
          : { ...target, staleHolders: holders },
    };
  }
  return { ...meta, others, primary: target };
}

/** Uppercased alphanumeric words of a company or security name, dropping `"THE"`. */
function words(name: string): string[] {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, '')
    .split(/\s+/)
    .filter((word) => word !== '' && word !== 'THE');
}

/** `name` and every current and former name recorded for `cik`. */
function namesOf(cik: string, name: string, allEntries: readonly CikMatch[]): string[] {
  const names = new Set([name]);
  for (const entry of allEntries) {
    if (entry.cik === cik && entry.name) names.add(entry.name);
  }
  return [...names];
}

/** Whether `description` contains the first significant word of `name`. */
function firstWordInDescription(name: string, description: string): boolean {
  const [first] = words(name);
  return first !== undefined && words(description).includes(first);
}

/** Whether any name in `names` positively matches `description` by its first significant word. */
function matchesIssuerName(names: readonly string[], description: string): boolean {
  return names.some((name) => firstWordInDescription(name, description));
}

/** Whether any name in `names` shares its first word or any 4+ character word with `description`. */
function sharesSignificantWord(names: readonly string[], description: string): boolean {
  const descWords = new Set(words(description));
  return names.some((name) =>
    words(name).some((word, i) => (i === 0 || word.length >= 4) && descWords.has(word)),
  );
}

/**
 * Whether a fails-to-deliver description names an unrelated ETF or investment trust rather than
 * an issuer whose current or former names are `names` (#346). Excludes debt, exchange-traded
 * notes, trust-preferreds, royalty trusts, fund/trust-like issuers, and descriptions sharing a
 * significant word.
 */
function isUnrelatedFund(names: readonly string[], description: string): boolean {
  if (sharesSignificantWord(names, description) || FTD_NOTE_MARKER.test(description)) return false;
  if (
    (FTD_ETF_MARKER.test(description) || FTD_FUND_FAMILY_MARKER.test(description)) &&
    !names.some((name) => ISSUER_ETF_OR_TRUST_MARKER.test(name))
  ) {
    return true;
  }
  return (
    FTD_FUND_OR_TRUST_MARKER.test(description) &&
    !FTD_DEBT_OR_PREF_MARKER.test(description) &&
    !names.some((name) => ISSUER_TRUST_LIKE_MARKER.test(name))
  );
}

/**
 * Whether a former holder had the symbol the security traded under. One the ticker file listed
 * only through {@link LAST_STALE_CAPTURE} may have lost it years before, so SEC's description,
 * which opens with the issuer's name, has to name it.
 */
function heldThen(holder: FormerHolder, { description }: FailsSecurity): boolean {
  if (holder.month > LAST_STALE_CAPTURE) return true;
  return firstWordInDescription(holder.title, description);
}

/**
 * Pick which former holder held a typed listed ticker in `queryMonth`, when one or more former
 * holders stayed listed past that month.
 */
function pickHolder(
  holders: readonly FormerHolder[],
  queryMonth: string | undefined,
  security: FailsSecurity,
): FormerHolder | undefined {
  if (holders.length === 0) return undefined;
  if (holders.length === 1) {
    const [holder] = holders;
    return holder && heldThen(holder, security) ? holder : undefined;
  }
  const byName = holders.filter((holder) =>
    firstWordInDescription(holder.title, security.description),
  );
  if (byName.length > 0) {
    const postMonth = queryMonth ? byName.filter((holder) => holder.month > queryMonth) : [];
    return (postMonth.length > 0 ? postMonth : byName)[0];
  }
  const nonStalePost = holders.filter(
    (holder) =>
      holder.month > LAST_STALE_CAPTURE && (queryMonth === undefined || holder.month > queryMonth),
  );
  return nonStalePost.length === 1 ? nonStalePost[0] : undefined;
}

/** Read a query's CUSIPs from its month's files. */
export function lookUpCusip(
  { holderNames, issuerNames, month: queryMonth, others, primary }: CusipQuery,
  month: FailsMonth,
): CusipLookup {
  const found = others.flatMap(({ staleHolders, symbol, ticker }) => {
    const security = month.securities.get(symbol);
    if (!security) return [];
    if (staleHolders && staleHolders.length > 0) {
      if (staleHolders.some((candidate) => heldThen(candidate, security))) return [];
      if (!issuerNames || !matchesIssuerName(issuerNames, security.description)) return [];
    }
    if (issuerNames && isUnrelatedFund(issuerNames, security.description)) return [];
    return [{ cusip: security.cusip, ticker }];
  });
  const unmapped = (miss: CusipMiss): CusipLookup => ({ kind: 'unmapped', miss, others: found });
  if ('reason' in primary) return unmapped(primary);
  const { holders, staleHolders, symbol, ticker } = primary;
  const security = month.securities.get(symbol);

  const fallbackHolder = staleHolders?.at(-1);
  if (fallbackHolder && staleHolders) {
    if (!security) return unmapped({ reason: 'other_holder', holder: fallbackHolder, ticker });
    const matchedFormer = staleHolders.findLast((candidate) => heldThen(candidate, security));
    if (matchedFormer) return unmapped({ reason: 'other_holder', holder: matchedFormer, ticker });
    if (issuerNames && isUnrelatedFund(issuerNames, security.description)) {
      return unmapped({ reason: 'other_security', security, ticker });
    }
    if (!issuerNames || !matchesIssuerName(issuerNames, security.description)) {
      return unmapped({ reason: 'other_holder', holder: fallbackHolder, ticker });
    }
    return { kind: 'mapped', others: found, security, ticker };
  }

  if (!security) return unmapped(missIn(month, ticker));
  const { description } = security;
  const mapped = { kind: 'mapped', others: found, security, ticker } as const;
  const picked = holders ? pickHolder(holders, queryMonth, security) : undefined;
  // An earlier name of the holder counts only when the row gives it: Centerspace was a trust, but
  // not the one in every trust's row.
  if (
    picked &&
    (!isUnrelatedFund([picked.title], description) ||
      matchesIssuerName(holderNames?.get(picked.cik) ?? [], description))
  ) {
    return { ...mapped, holder: picked };
  }
  if (issuerNames && isUnrelatedFund(issuerNames, description)) {
    return unmapped({ reason: 'other_security', security, ticker });
  }
  // An operating company SEC's file listed under a fund's ticker (HARD) never issued the fund, and
  // the ticker's registrant today need not be the fund's either (FLAG), unless the row names it.
  if (picked && !(issuerNames && sharesSignificantWord(issuerNames, description))) {
    return { ...mapped, holder: 'unknown' };
  }
  return mapped;
}

/** What a month's files say of a ticker none of the rows read lists. */
function missIn({ files }: FailsMonth, ticker: string): CusipMiss {
  if (files.includes('unread')) return { reason: 'unread' };
  const filesRead = files.filter((state) => state === 'read').length;
  return filesRead === 0 ? { reason: 'no_files' } : { reason: 'not_listed', filesRead, ticker };
}

/**
 * The former holders of a symbol who may still have held it when `month` ended, oldest first.
 * The record dates each by the last capture listing it. A non-stale holder (`> LAST_STALE_CAPTURE`)
 * listed past the month held the symbol through it, so nobody later counts; stale captures kept
 * defunct listings, so scanning continues past them until a non-stale post-month holder is reached.
 * One last listed in the newest capture up to the month may have given it up before or after.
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
    const through = holders.findIndex(
      (holder) => holder.month > month && holder.month > LAST_STALE_CAPTURE,
    );
    return through === -1 ? holders : holders.slice(0, through + 1);
  };
}
