/**
 * @fileoverview The one name a tool gives the filer its input resolved to (#340).
 * @module services/edgar/filer-name
 */

import type { CikMatch } from '@/services/edgar/types.js';

/**
 * SEC's current name for a matched filer. The ticker file's name wins for a listed company. A
 * match without a ticker can carry a former name, in lowercase, or none at all, so the name in
 * the filer's own SEC payload (`entityName`, or a submissions document's `name`) comes first
 * there. `payloadName` can be empty, as the mirror stores a missing `entityName`. Undefined when
 * neither names the filer: a tool that must show something falls back to its input.
 */
export function filerName(match: CikMatch, payloadName: string | undefined): string | undefined {
  if (match.ticker && match.name) return match.name;
  return payloadName || match.name || undefined;
}
