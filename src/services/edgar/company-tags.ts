/**
 * @fileoverview Shared companyfacts tag tokenizer, tiered matcher, and metadata extractor (#307).
 * Backs filer-scoped XBRL tag discovery in `secedgar_search_concepts` and per-namespace
 * tag suggestions in `secedgar_get_financials` `no_concept_data` errors.
 * @module services/edgar/company-tags
 */

import type {
  CompanyFactsConcept,
  CompanyFactsResponse,
  ConceptTaxonomy,
} from '@/services/edgar/types.js';

/** Taxonomies accepted by `secedgar_get_financials` and `secedgar_search_concepts`. */
export const CALLABLE_TAXONOMIES = [
  'us-gaap',
  'ifrs-full',
  'dei',
] as const satisfies readonly ConceptTaxonomy[];

/** One matched XBRL tag reported by a filer, with its summary metadata. */
export interface ReportedTagMatch {
  fact_count: number;
  label?: string;
  newest_period_end?: string;
  tag: string;
  taxonomy: ConceptTaxonomy;
  units: string[];
}

/** Filters for {@link searchCompanyTags}. */
export interface SearchCompanyTagsOptions {
  search?: string | undefined;
  taxonomy?: ConceptTaxonomy | undefined;
}

const UNICODE_WORD_CHAR = /^[\p{L}\p{N}]$/u;

/** 0 = separator, 1 = ASCII uppercase, 2 = lowercase/Unicode letter, 3 = ASCII digit. */
function charKind(text: string, i: number): 0 | 1 | 2 | 3 {
  const code = text.charCodeAt(i);
  if (code >= 65 && code <= 90) return 1;
  if (code >= 97 && code <= 122) return 2;
  if (code >= 48 && code <= 57) return 3;
  if (code < 128 || (code >= 0xd800 && code <= 0xdfff)) return 0;
  return UNICODE_WORD_CHAR.test(text.charAt(i)) ? 2 : 0;
}

/**
 * Single-pass O(N) tokenizer for camelCase XBRL tags, SEC labels, and search queries.
 * Splits on non-alphanumeric separators, camelCase/acronym boundaries (`USGovernment` →
 * `us`, `government`; `WithdrawalNOW` → `withdrawal`, `now`), and letter↔digit transitions
 * (`TimeDeposits100000OrMore` → `time`, `deposits`, `100000`, `or`, `more`).
 */
export function tokenizeTagText(text: string): string[] {
  const tokens: string[] = [];
  const len = text.length;
  let start = -1;
  let prevKind: 0 | 1 | 2 | 3 = 0;

  for (let i = 0; i < len; i++) {
    const kind = charKind(text, i);
    if (kind === 0) {
      if (start !== -1) {
        tokens.push(text.slice(start, i).toLowerCase());
        start = -1;
      }
      prevKind = 0;
      continue;
    }
    if (start === -1) {
      start = i;
    } else if (
      (prevKind === 3) !== (kind === 3) ||
      (prevKind === 2 && kind === 1) ||
      (prevKind === 1 && kind === 1 && i + 1 < len && charKind(text, i + 1) === 2)
    ) {
      tokens.push(text.slice(start, i).toLowerCase());
      start = i;
    }
    prevKind = kind;
  }
  if (start !== -1) {
    tokens.push(text.slice(start).toLowerCase());
  }
  return tokens;
}

interface PreparedQuery {
  lower: string;
  normalized: string;
  uniqueTokens: readonly string[];
}

function prepareQuery(search: string | undefined): PreparedQuery | undefined {
  const trimmed = search?.trim();
  if (!trimmed) return undefined;
  const tokens = tokenizeTagText(trimmed);
  return {
    lower: trimmed.toLowerCase(),
    normalized: tokens.join(' '),
    uniqueTokens: [...new Set(tokens)],
  };
}

/**
 * Match rank for one (tag, label) pair against a prepared query:
 * - `1`: exact tag match (case-insensitive)
 * - `2`: all query tokens present as whole tokens in tag or label
 * - `3`: substring match in raw or token-normalized tag or label
 * - `undefined`: no match
 */
function matchRank(
  tag: string,
  label: string | undefined,
  query: PreparedQuery,
): 1 | 2 | 3 | undefined {
  const tagLower = tag.toLowerCase();
  if (tagLower === query.lower) return 1;

  const tagTokens = tokenizeTagText(tag);
  const labelTokens = label ? tokenizeTagText(label) : [];

  if (query.uniqueTokens.length > 0) {
    const tokenSet = new Set(tagTokens);
    for (const t of labelTokens) tokenSet.add(t);
    if (
      query.uniqueTokens.length <= tokenSet.size &&
      query.uniqueTokens.every((t) => tokenSet.has(t))
    ) {
      return 2;
    }
  }

  if (tagLower.includes(query.lower)) return 3;
  if (label?.toLowerCase().includes(query.lower)) return 3;
  if (query.normalized.length > 0) {
    if (tagTokens.join(' ').includes(query.normalized)) return 3;
    if (labelTokens.length > 0 && labelTokens.join(' ').includes(query.normalized)) return 3;
  }
  return undefined;
}

/** Summarize one reported tag, returning `undefined` when it carries zero facts. */
function summarizeTag(
  taxonomy: ConceptTaxonomy,
  tag: string,
  concept: CompanyFactsConcept,
): ReportedTagMatch | undefined {
  const units: string[] = [];
  let factCount = 0;
  let newestEnd: string | undefined;

  for (const [unitKey, entries] of Object.entries(concept.units ?? {})) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    units.push(unitKey);
    factCount += entries.length;
    for (const entry of entries) {
      if (entry.end && (newestEnd === undefined || entry.end > newestEnd)) {
        newestEnd = entry.end;
      }
    }
  }

  if (factCount === 0) return undefined;
  units.sort();
  const label = concept.label?.trim();

  return {
    taxonomy,
    tag,
    ...(label ? { label } : {}),
    units,
    ...(newestEnd ? { newest_period_end: newestEnd } : {}),
    fact_count: factCount,
  };
}

/**
 * Search the callable XBRL tags a filer reports in `companyfacts`.
 * Excludes zero-fact tags and non-callable namespaces (`ffd`, `srt`) when `taxonomy` is omitted.
 * Ranked by match tier (1 exact tag, 2 whole tokens in tag or label, 3 substring; one tier when
 * `search` is omitted or blank), then latest period, fact count, and `tag`. A filer's facts keep
 * every tag it ever used, so a tag order would fill the first page with ones it stopped using: of
 * JPMorgan's 215 `securities` tags, the alphabetical first 50 hold 11 of the 102 still reported.
 */
export function searchCompanyTags(
  facts: CompanyFactsResponse,
  options: SearchCompanyTagsOptions = {},
): ReportedTagMatch[] {
  const taxonomies: readonly ConceptTaxonomy[] = options.taxonomy
    ? [options.taxonomy]
    : CALLABLE_TAXONOMIES;
  const query = prepareQuery(options.search);
  const scored: Array<{ match: ReportedTagMatch; rank: number }> = [];

  for (const taxonomy of taxonomies) {
    const namespace = facts.facts[taxonomy];
    if (!namespace) continue;
    for (const [tag, concept] of Object.entries(namespace)) {
      const rank = query ? matchRank(tag, concept.label?.trim() || undefined, query) : 0;
      if (rank === undefined) continue;
      const summary = summarizeTag(taxonomy, tag, concept);
      if (summary) scored.push({ match: summary, rank });
    }
  }

  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      (b.match.newest_period_end ?? '').localeCompare(a.match.newest_period_end ?? '') ||
      b.match.fact_count - a.match.fact_count ||
      a.match.tag.localeCompare(b.match.tag) ||
      a.match.taxonomy.localeCompare(b.match.taxonomy),
  );
  return scored.map((entry) => entry.match);
}
