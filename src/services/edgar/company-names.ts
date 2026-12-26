/**
 * @fileoverview Company-name matching: the tiers a typed name is compared with a listed one in,
 * the folding they share (corporate suffixes, punctuation, spaced initials, ASCII spelling), and
 * the word-order index for names SEC writes surname first. Pure functions over names; which list
 * of companies answers, and in what order, is `resolveCik`'s.
 * @module services/edgar/company-names
 */

import { AND } from './fiscal-periods.js';

/**
 * Terminal corporate-suffix token → the canonical long form it compares as. Four
 * separate buckets, never merged: the registry carries real distinct registrants
 * that differ only in which suffix they use (`TORO CO` CIK 0000737758 vs
 * `TORO CORP.` CIK 0001941131), so one shared "has a suffix" marker would compare
 * two different companies equal.
 */
const SUFFIX_CANONICAL = new Map([
  ['corp', 'corporation'],
  ['corporation', 'corporation'],
  ['inc', 'incorporated'],
  ['incorporated', 'incorporated'],
  ['co', 'company'],
  ['company', 'company'],
  ['ltd', 'limited'],
  ['limited', 'limited'],
]);

/**
 * Expand a lowercased company name's trailing corporate-suffix token to its
 * canonical long form, so a query spelling the suffix out matches a registry title
 * abbreviating it (`beacon financial corporation` ↔ `beacon financial corp`) (#107).
 *
 * Only the terminal whitespace-delimited token is considered, and a trailing `.`
 * or `,` is stripped from it as part of recognizing it (`toro corp.`,
 * `society pass incorporated.`). Everything else is left byte-for-byte alone: the
 * long-form words also occur mid-name in titles ending in a different suffix
 * (`american water works company, inc.`), and a terminal token that only contains
 * a suffix (`ltd./adr`) is not one. Names with no recognized terminal suffix come
 * back unchanged, so the result is safe to compare against a raw lowercased name.
 */
export function normalizeCompanySuffix(name: string): string {
  const cut = name.lastIndexOf(' ');
  if (cut < 0) return name;
  const canonical = SUFFIX_CANONICAL.get(name.slice(cut + 1).replace(/[.,]$/, ''));
  return canonical ? `${name.slice(0, cut)} ${canonical}` : name;
}

/**
 * Every terminal token `stripCompanySuffix` drops: the four `SUFFIX_CANONICAL`
 * buckets plus the entity forms that have no bucket — `plc`, `llc`, the `lp` family,
 * `nv`, `sa`, `ag`, `se` — written with or without periods. Dropping only, never
 * normalizing: these forms stay out of `SUFFIX_CANONICAL`, so `lp` never folds into
 * `ltd` (#107). With them, `Rio Tinto` ties RIO TINTO LTD and RIO TINTO PLC instead
 * of silently picking the one whose suffix happens to sit in a bucket (#155).
 */
const DROPPABLE_SUFFIXES = new Set([
  ...SUFFIX_CANONICAL.keys(),
  'plc',
  'llc',
  'l.l.c',
  'lp',
  'l.p',
  'nv',
  'n.v',
  'sa',
  's.a',
  'ag',
  'se',
]);

/**
 * Drop a lowercased company name's terminal entity-suffix token, and a comma before
 * it (`itron, inc.` → `itron`), or return `undefined` when it has none. Applied to
 * registry names only — never to the query, whose own suffix must still match, so
 * `Toro Co` never meets `TORO CORP.` and `Rio Tinto plc` never meets RIO TINTO LTD (#155).
 */
export function stripCompanySuffix(name: string): string | undefined {
  const cut = name.lastIndexOf(' ');
  if (cut < 0 || !DROPPABLE_SUFFIXES.has(name.slice(cut + 1).replace(/[.,]$/, ''))) return;
  return name.slice(0, cut).replace(/,$/, '').trimEnd();
}

/**
 * The end of a lowercased name SEC tags with a state whose code reads as a suffix once its slash
 * folds to a space: Nevada and Colorado. Such a tag is never dropped as one, so `Acme Corp`
 * names ACME CORP/NV no more exactly than ACME CORP/DE (#334).
 */
const SUFFIX_LIKE_STATE_TAG = /\/(?:nv|co)$/;

/**
 * What SEC ends some names with after a slash or backslash: a state, a country, or a note such as
 * `ADR` or `NEW` (`AETNA INC /PA/`, `Edenred/ADR`, `US BANCORP \DE\`, `Imperial Petroleum
 * Inc./Marshall Islands`), or the slash alone. One short word, so the slash inside a name is no
 * tag (`DATA I/O CORP`, `CULLEN/FROST BANKERS, INC.`, `IAC/INTERACTIVECORP`).
 */
const TRAILING_TAG = /[\\/]\s*(?:(?:[A-Z]{1,8}|[A-Z]+ ISLANDS)\s*)?(?:[\\/]\s*)?$/i;

/** `name` without its {@link TRAILING_TAG}, which no one types and 13F information tables leave out. */
export function withoutTrailingTag(name: string): string {
  return name.replace(TRAILING_TAG, '').trimEnd();
}

/**
 * A letter or digit: the characters a name's word boundary falls between (#218), and the
 * word-char guard for leading-`the` stripping (#326). A query with none names no company.
 */
export const NAME_WORD_CHAR = /[\p{L}\p{N}]/u;

/** Lowercase letters no accent comes off, each with the ASCII spelling SEC writes it in (#334). */
const UNDECOMPOSED_LETTERS: ReadonlyMap<string, string> = new Map([
  ['ø', 'o'],
  ['ł', 'l'],
  ['đ', 'd'],
  ['ð', 'd'],
  ['ı', 'i'],
  ['ħ', 'h'],
  ['ŧ', 't'],
  ['æ', 'ae'],
  ['œ', 'oe'],
  ['ß', 'ss'],
  ['þ', 'th'],
]);

/**
 * Spell a lowercased name the way SEC's ASCII ticker file does (#334): accents drop,
 * full-width forms narrow, {@link UNDECOMPOSED_LETTERS} are written out, and every dash and the
 * minus sign become `-`. A character with no ASCII form stays.
 */
function spellInAscii(name: string): string {
  return (
    name
      // Marks go before NFKD as well as after it: it reorders each run of them, which would cost
      // more than linear time. `´` goes too, since NFKD leaves a space in its place.
      .replace(/[\p{M}´]/gu, '')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[\p{Pd}\u2212]/gu, '-')
      .replace(/\P{ASCII}/gu, (letter) => UNDECOMPOSED_LETTERS.get(letter) ?? letter)
  );
}

/**
 * Normalize a lowercased company name for the name passes' folded comparison tiers and the
 * entity index's second request (#327): spell it in ASCII (`spellInAscii`, #334); delete every
 * comma, period, and apostrophe, typographic ones and the backtick included (#210, #334);
 * replace each word-internal hyphen or slash (a letter or digit on both sides) with a space
 * (#326, #334); write `and` between two spaces as `&`, and every `&` with a space on each side
 * (#334); collapse each whitespace run to one space and trim the ends (#219); and drop a
 * leading `the ` when the remainder contains a letter or digit (#326). That lets `QXO Inc` meet
 * `QXO, Inc.`, `U.S. Bancorp` meet `US BANCORP`, `Macys` meet `Macy's, Inc.`, `Estée Lauder`
 * meet `ESTEE LAUDER COMPANIES INC`, `Coca-Cola` meet `COCA COLA CO`, `Novo Nordisk A/S` meet
 * `NOVO NORDISK A S`, `AT and T` meet `AT&T INC.`, and `The Home Depot` meet `HOME DEPOT,
 * INC.`. A period is deleted, never turned into a space, so a dotted initialism meets its
 * undotted spelling. SEC's file holds no word `and`, so writing it as `&` merges no two names.
 * Everything else stays — `\`, a hyphen or slash at a word's edge or doubled, and spaced
 * initials (`joinSpacedInitials` is a separate step) — and a returned name is never folded.
 */
export function foldNamePunctuation(name: string): string {
  // Every name SEC's file holds is ASCII, so the Unicode steps run on a caller's text only.
  const folded = (/\P{ASCII}/u.test(name) ? spellInAscii(name) : name)
    .replace(/[,.'`‘’‛ʼʻ′]/g, '')
    .replace(/(?<=[\p{L}\p{N}])[-/](?=[\p{L}\p{N}])/gu, ' ')
    .replace(/&|(?<=\s)and(?=\s)/gi, ' & ')
    .replace(/\s{2,}|[^\S ]/g, ' ')
    .trim();
  if (folded.length > 4 && folded.slice(0, 4).toLowerCase() === 'the ') {
    const rest = folded.slice(4);
    if (NAME_WORD_CHAR.test(rest)) return rest;
  }
  return folded;
}

/**
 * Join each run of two or more one-letter words into one word (`j m smucker co` →
 * `jm smucker co`), so `JM Smucker` meets the conformed name `J M SMUCKER Co` and
 * `WP Carey` meets `W. P. Carey Inc.` once folded (#219). Reads a folded name: words are
 * split on single spaces, and a word is one letter in any script — a digit or a symbol
 * ends the run. A space joins when a one-letter word sits on each side of it; the
 * lookarounds are fixed-width, so the scan stays linear in the name's length.
 */
export function joinSpacedInitials(name: string): string {
  return name.replace(/(?<=(?:^| )\p{L}) (?=\p{L}(?: |$))/gu, '');
}

/**
 * Whether index `at` of `text` is a word boundary — a letter or digit on exactly one side,
 * regex `\b` read over every script (#218). Either end of the string counts as a side
 * with neither.
 */
function isWordBoundary(text: string, at: number): boolean {
  return NAME_WORD_CHAR.test(text.charAt(at - 1)) !== NAME_WORD_CHAR.test(text.charAt(at));
}

/**
 * Whether `name` contains `query` starting at a word boundary, so a substring hit never
 * begins inside a word: `embassy bancorp, inc.` does not contain `sy bancorp, inc.` (#218).
 * The query may end mid-word (`berkshire hath`). Every occurrence is tried, since the first
 * can sit mid-word and a later one at a word start.
 */
export function containsFromWordStart(name: string, query: string): boolean {
  for (let at = name.indexOf(query); at >= 0; at = name.indexOf(query, at + 1)) {
    if (isWordBoundary(name, at)) return true;
  }
  return false;
}

/**
 * Name-search tiers, strongest first: exact as written (`normalizeCompanySuffix` and
 * `stripCompanySuffix` included), exact once folded (`foldNamePunctuation` on both sides,
 * then the same two), exact once spaced initials join (`joinSpacedInitials` on the folded
 * forms, then the same two), prefix of the joined form ending at a word boundary of the
 * name, substring as written starting at a word boundary of the name (#210, #218, #219, #326,
 * #334). The as-written tiers compare the original strings, so an accented query reaches a name
 * only through the folded ones.
 */
export type NameTier = 0 | 1 | 2 | 3 | 4;
export const NAME_TIERS: readonly NameTier[] = [0, 1, 2, 3, 4];
/** The loosest exact tier: 0–2 are exact, 3 is prefix, 4 is substring. */
export const LAST_EXACT_TIER: NameTier = 2;
/** The query inside the name, starting a word of it: the one tier that need not start the name. */
export const SUBSTRING_TIER = 4 satisfies NameTier;

/** A name query's comparison forms, computed once per search for {@link nameTier}. */
export interface NameQuery {
  readonly folded: string;
  readonly foldedNormalized: string;
  readonly joined: string;
  readonly joinedNormalized: string;
  readonly lower: string;
  readonly lowerNormalized: string;
}

/** The comparison forms of `query` (trimmed) that {@link nameTier} reads. */
export function nameQuery(query: string): NameQuery {
  const lower = query.trim().toLowerCase();
  const folded = foldNamePunctuation(lower);
  const joined = joinSpacedInitials(folded);
  return {
    lower,
    lowerNormalized: normalizeCompanySuffix(lower),
    folded,
    foldedNormalized: normalizeCompanySuffix(folded),
    joined,
    joinedNormalized: normalizeCompanySuffix(joined),
  };
}

/**
 * The {@link NameTier} at which `name` (any case) matches `query`, or `undefined` when no
 * tier reaches it. The three exact tiers also accept a suffix-normalized equality (#107)
 * and the name minus its terminal suffix, so `Apple` names `Apple Inc.` exactly (#155), a
 * state tag aside ({@link SUFFIX_LIKE_STATE_TAG}); the query's own suffix is never dropped, so
 * `Toro Co` never meets `TORO CORP.`.
 */
export function nameTier(name: string, query: NameQuery): NameTier | undefined {
  const lowerName = name.toLowerCase();
  // A suffix-dropped name is a prefix of the full one, so the strip runs on prefix hits only.
  const isExact = (candidate: string, form: string, formNormalized: string): boolean =>
    candidate === form ||
    normalizeCompanySuffix(candidate) === formNormalized ||
    (candidate.startsWith(form) &&
      stripCompanySuffix(candidate) === form &&
      !SUFFIX_LIKE_STATE_TAG.test(lowerName));
  if (isExact(lowerName, query.lower, query.lowerNormalized)) return 0;
  const foldedName = foldNamePunctuation(lowerName);
  if (isExact(foldedName, query.folded, query.foldedNormalized)) return 1;
  const joinedName = joinSpacedInitials(foldedName);
  // With no initials joined on either side, this repeats the folded tier's comparison.
  if (
    (joinedName !== foldedName || query.joined !== query.folded) &&
    isExact(joinedName, query.joined, query.joinedNormalized)
  ) {
    return 2;
  }
  // A query of apostrophes alone (`ʼ` is a letter to Unicode) folds to nothing, which would
  // start every name.
  if (
    query.joined !== '' &&
    joinedName.startsWith(query.joined) &&
    isWordBoundary(joinedName, query.joined.length)
  ) {
    return 3;
  }
  return containsFromWordStart(lowerName, query.lower) ? 4 : undefined;
}

/** Whether `name` is `query` at an exact tier, as written or without its trailing tag (#352). */
export function isWholeName(name: string, query: NameQuery): boolean {
  const isExact = (form: string) => {
    const tier = nameTier(form, query);
    return tier !== undefined && tier <= LAST_EXACT_TIER;
  };
  const untagged = withoutTrailingTag(name);
  return isExact(name) || (untagged !== name && isExact(untagged));
}

/**
 * A joined form's words, sorted: the word-order tier's comparison key (#236). One-letter words
 * around an `&` count as one word, in order, as joined initials do: `M&F Bank` is not F&M BANK
 * CORP (#334).
 */
function sortedWords(joined: string): string {
  return joined
    .replace(/(?<=(?:^| )\p{L}) & (?=\p{L}(?: |$))/gu, '&')
    .split(' ')
    .sort()
    .join(' ');
}

/**
 * The word-order tier's key for a query: its joined form with the terminal suffix normalized,
 * words sorted — the query's own suffix is never dropped (#155). `undefined` for one word,
 * which the exact tiers already compare.
 */
export function wordOrderQueryKey(query: NameQuery): string | undefined {
  return query.joined.includes(' ') ? sortedWords(query.joinedNormalized) : undefined;
}

/**
 * The keys a registry or former name meets the word-order tier under (#236): its words once
 * folded and its initials joined, sorted, with the terminal suffix normalized
 * (`normalizeCompanySuffix`) and, when it has one that is no state tag, dropped
 * (`stripCompanySuffix`) — the exact tiers' rules — so `SCHWAB CHARLES CORP` meets `Charles
 * Schwab Corp` and `Charles Schwab`. A key of one word is left out, since a query of one word
 * never reaches the tier.
 */
function wordOrderKeys(name: string): string[] {
  const lowerName = name.toLowerCase();
  const joined = joinSpacedInitials(foldNamePunctuation(lowerName));
  const stripped = SUFFIX_LIKE_STATE_TAG.test(lowerName) ? undefined : stripCompanySuffix(joined);
  return [normalizeCompanySuffix(joined), ...(stripped === undefined ? [] : [stripped])]
    .filter((form) => form.includes(' '))
    .map(sortedWords);
}

/** `entries` with each CIK's first entry only, in order: a company's current and former names can both match. */
export function matchesByCik<T extends { readonly cik: string }>(entries: readonly T[]): T[] {
  const seen = new Set<string>();
  return entries.filter((entry) => !seen.has(entry.cik) && seen.add(entry.cik));
}

/** `A (CIK …)`, `A (CIK …) and B (CIK …)`: the companies a `resolvedAs` reading names. */
export function namedCompanies(
  companies: ReadonlyArray<{ readonly cik: string; readonly name: string }>,
): string {
  return AND.format(companies.map(({ cik, name }) => `${name} (CIK ${cik})`));
}

/** Word-order key → the entries whose `nameOf` meets it, in `entries` order (#236). */
export function buildWordOrderIndex<T>(
  entries: readonly T[],
  nameOf: (entry: T) => string | undefined,
): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const entry of entries) {
    const name = nameOf(entry);
    if (!name) continue;
    for (const key of wordOrderKeys(name)) {
      const hits = index.get(key);
      if (hits) hits.push(entry);
      else index.set(key, [entry]);
    }
  }
  return index;
}
