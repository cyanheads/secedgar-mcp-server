/**
 * @fileoverview The `resolvedAs` enrichment field the company-resolving tools share: how the
 * input was read when it was more than a current listing or name match (`CikMatch.reading`) —
 * an unlisted ticker spelling (#235), a former ticker or a listed one's earlier holders (#237),
 * an EDGAR entity-index match (#236), or a name SEC's ticker file used to list (#352).
 * @module mcp-server/tools/resolved-as
 */

import { z } from '@cyanheads/mcp-ts-core';
import { namedCompanies } from '@/services/edgar/company-names.js';
import type { EntityNameMatch } from '@/services/edgar/edgar-api-service.js';
import type { CikMatch } from '@/services/edgar/types.js';

export const resolvedAsField = z
  .string()
  .optional()
  .describe(
    'How the input was read: ticker spelling, former ticker or name, earlier holder, entity index, filer role or fund series.',
  );

/** `resolvedAs` reading for a match EDGAR's entity index made (#236, #309). */
function entityIndexReading(query: string, hit: EntityNameMatch): string {
  return hit.ticker === undefined
    ? `'${query}' matched ${hit.name} (CIK ${hit.cik}) in EDGAR's entity index, with no listed ticker`
    : `'${query}' matched ${hit.name} (${hit.ticker}, CIK ${hit.cik}) in EDGAR's entity index`;
}

/** `match` with its reading naming the companies of `others` that are not it, which `verb` introduces. */
function withNamesakes(
  match: CikMatch,
  verb: string,
  others: readonly (CikMatch | EntityNameMatch)[],
): CikMatch {
  const namesakes = others.filter(({ cik }) => cik !== match.cik);
  if (namesakes.length === 0) return match;
  const names = namesakes.map(({ cik, name = 'a company' }) => ({ cik, name }));
  const note = `${verb} ${namedCompanies(names)} under that name`;
  return { ...match, reading: match.reading ? `${match.reading}; ${note}` : note };
}

/**
 * `match` with its reading naming the entity index's other exact hits for the name (#352): the
 * index can hold a registrant SEC's ticker file never listed, such as the adviser beside its parent.
 */
export function withIndexNamesakes(match: CikMatch, hits: readonly EntityNameMatch[]): CikMatch {
  return withNamesakes(match, "EDGAR's entity index also holds", hits);
}

/**
 * `match`, which the entity index made, with its reading naming the other companies SEC's ticker
 * file listed by the name (#353): the index holds a company's name of today alone, so it answers
 * `LendingClub` with a subsidiary of the company listed by it until 2026.
 */
export function withListedNamesakes(match: CikMatch, listed: readonly CikMatch[]): CikMatch {
  return withNamesakes(match, "SEC's ticker file listed", listed);
}

/** Convert an EDGAR entity-index hit into a {@link CikMatch} carrying its `resolvedAs` reading (#236, #309). */
export function entityIndexMatch(query: string, hit: EntityNameMatch): CikMatch {
  return {
    cik: hit.cik,
    name: hit.name,
    ...(hit.ticker !== undefined && { ticker: hit.ticker }),
    reading: entityIndexReading(query, hit),
  };
}
