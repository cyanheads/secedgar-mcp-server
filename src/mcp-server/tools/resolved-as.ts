/**
 * @fileoverview The `resolvedAs` enrichment field the company-resolving tools share: how the
 * input was read when it was more than a current listing or name match (`CikMatch.reading`) —
 * an unlisted ticker spelling (#235), a former ticker or a listed one's earlier holders (#237),
 * or an EDGAR entity-index match (#236).
 * @module mcp-server/tools/resolved-as
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { EntityNameMatch } from '@/services/edgar/edgar-api-service.js';
import type { CikMatch } from '@/services/edgar/types.js';

export const resolvedAsField = z
  .string()
  .optional()
  .describe(
    'How the input was read: a ticker spelling, former ticker, earlier holder, or entity-index match.',
  );

/** `resolvedAs` reading for a match EDGAR's entity index made (#236, #309). */
function entityIndexReading(query: string, hit: EntityNameMatch): string {
  return hit.ticker === undefined
    ? `'${query}' matched ${hit.name} (CIK ${hit.cik}) in EDGAR's entity index, with no listed ticker`
    : `'${query}' matched ${hit.name} (${hit.ticker}, CIK ${hit.cik}) in EDGAR's entity index`;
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
