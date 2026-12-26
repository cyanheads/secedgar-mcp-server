/**
 * @fileoverview The names SEC's ticker file used to list companies under (#352): the titles in
 * the former-ticker asset (`data/former-tickers.json`), for a company delisted or renamed since.
 * `resolveCik` reads a name as one of them in its name fallback, once every other pass has missed.
 * @module services/edgar/former-listed-names
 */

import {
  buildWordOrderIndex,
  isWholeName,
  matchesByCik,
  type NameQuery,
  namedCompanies,
  nameQuery,
  nameTier,
  withoutTrailingTag,
  wordOrderQueryKey,
} from './company-names.js';
import { type FormerTickerRow, LAST_STALE_CAPTURE } from './former-tickers.js';
import type { ListingIndex } from './listing-codes.js';
import type { CikMatch } from './types.js';

/** One name the ticker file listed a company under. */
interface ListedName {
  readonly cik: string;
  /** The last capture month listing the company under it, `YYYY-MM`. */
  readonly month: string;
  readonly name: string;
}

/** The former listed names, and what the file listed beside them. */
export interface FormerListedNames {
  /** Word-order key → the names meeting it without their tag (#236), built when first needed. */
  readonly byWords: () => ReadonlyMap<string, readonly ListedName[]>;
  /** The names, the most recently listed first. */
  readonly names: readonly ListedName[];
  /** CIK → the symbols the file listed it under, the most recently listed first. */
  readonly symbols: ReadonlyMap<string, readonly string[]>;
}

/** Index the asset's rows by the name and the company they list. */
export function buildFormerListedNames(rows: readonly FormerTickerRow[]): FormerListedNames {
  const newestFirst = rows.toSorted(([, , a], [, , b]) => (a < b ? 1 : a > b ? -1 : 0));
  const names = new Map<string, ListedName>();
  const symbols = new Map<string, string[]>();
  for (const [symbol, cik, month, name] of newestFirst) {
    const key = `${cik} ${name}`;
    if (!names.has(key)) names.set(key, { cik, month, name });
    const held = symbols.get(cik);
    if (held) held.push(symbol);
    else symbols.set(cik, [symbol]);
  }
  const listed = [...names.values()];
  let byWords: ReadonlyMap<string, readonly ListedName[]> | undefined;
  return {
    byWords: () =>
      (byWords ??= buildWordOrderIndex(listed, ({ name }) => withoutTrailingTag(name))),
    names: listed,
    symbols,
  };
}

/**
 * The former listed names `query` is, whole (the exact tiers 0–2, which tie, since names apart
 * only by them differ only in punctuation), as listed or without their trailing tag (`Aetna` for
 * `AETNA INC /PA/`). The two tie as well: `Tesco` is TESCO PLC /FI as much as TESCO CORP.
 */
export function wholeListedNames(query: NameQuery, { names }: FormerListedNames): ListedName[] {
  return names.filter(({ name }) => isWholeName(name, query));
}

/** The former listed names holding `query`'s words in another order (`C R Bard` for `BARD C R INC /NJ/`, #236). */
export function reorderedListedNames(
  query: NameQuery,
  { byWords }: FormerListedNames,
): readonly ListedName[] {
  const key = wordOrderQueryKey(query);
  return (key === undefined ? undefined : byWords().get(key)) ?? [];
}

/**
 * The companies `hits` list, one match per CIK: each as its current listing when it has one, and
 * otherwise under the name it was last listed by, with no ticker. A match's `reading` names the
 * name `input` matched, when SEC last listed it, and the other companies whose listed name starts
 * with `input`: E2open Parent Holdings, Inc. was listed for years after E2open Inc.
 */
export function formerListingMatches(
  input: string,
  hits: readonly ListedName[],
  listed: FormerListedNames,
  listings: ListingIndex,
): CikMatch[] {
  const matched = matchesByCik(hits);
  if (matched.length === 0) return [];
  const query = nameQuery(input);
  const ciks = new Set(matched.map(({ cik }) => cik));
  const longer = matchesByCik(
    listed.names.filter(({ cik, name }) => !ciks.has(cik) && nameTier(name, query) === 3),
  );
  return matched.map((hit) => {
    const match = matchFor(input, hit, listed, listings);
    return longer.length === 0
      ? match
      : {
          ...match,
          reading: `${match.reading}; longer names the file also listed: ${namedCompanies(longer)}`,
        };
  });
}

/**
 * Whether SEC's ticker file listed the match as a foreign company's receipts or home shares: its
 * `/ADR` (or `/ADR/`) registrant files only the depositary's F-6, and its `/FI` (or `/FI/`) one
 * furnished home-country papers. The company's own registrant, if it has one, is another CIK.
 */
export function isForeignShareListing({ listedAs }: CikMatch): boolean {
  return listedAs !== undefined && /[\\/]\s*(?:ADR|FI)(?:\s*[\\/])?\s*$/i.test(listedAs);
}

/** The name `cik` was last listed by, or `undefined` when none is on record. */
export function lastListedName(cik: string, { names }: FormerListedNames): string | undefined {
  return names.find((listed) => listed.cik === cik)?.name;
}

/**
 * The former listed name `cik` went by when `month` (`YYYY-MM`) ended: of its names still listed
 * in a capture that month or later, the one listed no longer soonest. `undefined` when none was,
 * so that it went by the name listed now or, listed no more, by its last.
 */
export function listedNameIn(
  cik: string,
  month: string,
  { names }: FormerListedNames,
): string | undefined {
  return names.findLast((listed) => listed.cik === cik && listed.month >= month)?.name;
}

/** The match a former listed name makes, with the reading `resolvedAs` prints. */
function matchFor(
  input: string,
  hit: ListedName,
  listed: FormerListedNames,
  { byCik, byTicker }: ListingIndex,
): CikMatch {
  const { cik } = hit;
  const listing = byCik.get(cik);
  const name = listing?.name ?? lastListedName(cik, listed) ?? hit.name;
  const ticker = listing?.ticker;
  const match = { cik, name, ...(ticker && { ticker }), listedAs: hit.name };
  const under = name === hit.name ? '' : ` as ${hit.name}`;
  const reading = `'${input}' read as ${name} (${ticker ? `${ticker}, ` : ''}CIK ${cik}), listed${under} in SEC's ticker file as late as ${hit.month}`;
  if (listing) return { ...match, reading };
  const dated =
    hit.month <= LAST_STALE_CAPTURE
      ? `${reading} (the file kept long-delisted companies until ${LAST_STALE_CAPTURE})`
      : reading;
  for (const symbol of listed.symbols.get(cik) ?? []) {
    const holder = byTicker.get(symbol);
    if (holder?.name && holder.cik !== cik) {
      return {
        ...match,
        reading: `${dated}; ${symbol} is now the ticker of ${holder.name} (CIK ${holder.cik})`,
      };
    }
  }
  return { ...match, reading: dated };
}
