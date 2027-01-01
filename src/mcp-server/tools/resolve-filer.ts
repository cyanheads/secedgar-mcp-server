/**
 * @fileoverview How a tool reading a filer's own feed resolves the filer it is given: a 13F
 * manager, a Form 3/4/5 reporting owner, or a Schedule 13D/G filer. Most were never listed under
 * a ticker, so a name the ticker file misses is looked up in EDGAR's entity index (#73, #309).
 * It also reads the resolved filer's submissions feed.
 * @module mcp-server/tools/resolve-filer
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { MatchTotal } from '@/mcp-server/tools/ambiguous-matches.js';
import { entityIndexMatch, withListedNamesakes } from '@/mcp-server/tools/resolved-as.js';
import type { CallScope } from '@/services/edgar/call-scope.js';
import { NAME_WORD_CHAR } from '@/services/edgar/company-names.js';
import type { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import type { CikMatch, SubmissionsResponse } from '@/services/edgar/types.js';
import { type FilingRole, filingParties } from './filing-parties.js';

/** The filers an input names: none is a miss, one the filer, and several an ambiguity to list. */
export interface FilerCandidates {
  candidates: readonly CikMatch[];
  /** The sole candidate's feed, when it was already read to check the role. */
  feed?: SubmissionsResponse;
  /** SEC's count of the index's hits, which exceeds the ten it returns (#230). */
  total?: MatchTotal | undefined;
}

/**
 * Resolve `input` to the filers it names. The first of these to find any decides:
 * - the listings and names `resolveCik` reads, short of its name fallback
 * - EDGAR's entity index, one hit carrying the `reading` that says so and names any other company
 *   SEC's ticker file listed by the name
 * - the name fallback, former listed names above all (#352). It runs last because the index
 *   knows filers the ticker file never listed: `Pzena Investment Management` is also the LLC
 *   that files the 13Fs, not only the parent once listed.
 *
 * A non-US listing code (`7203.T`) and an input with no letter or digit stop at the first. A
 * failed index request fails the call, since the fallback cannot stand in for hits it never saw.
 */
export async function resolveFiler(
  api: ReturnType<typeof getEdgarApiService>,
  input: string,
  scope: CallScope,
  role?: FilingRole,
): Promise<FilerCandidates> {
  const local = [await api.resolveCik(input, scope, { nameFallback: false })].flat();
  const name = input.trim();
  const refine = (result: FilerCandidates) =>
    role ? filingParties(api, name, scope, result, role) : result;
  if (local.length > 0 || nonUsListingNote(name) || !NAME_WORD_CHAR.test(name)) {
    // Listed spellings, former tickers and explicit CIKs identify the entity independently of role.
    if (
      role &&
      local.length &&
      !/^\d+$/.test(name) &&
      !local.some(
        (m) => m.ticker === name.toUpperCase().replace(/[./]/g, '-') || (m.reading && !m.listedAs),
      )
    )
      return refine({ candidates: local });
    return { candidates: local };
  }

  const { matches, total } = await api.resolveEntityByName(name, scope);
  const [first] = matches;
  if (matches.length <= 1) {
    const listed = await api.resolveNameFallback(name, scope);
    return refine({
      candidates: first ? [withListedNamesakes(entityIndexMatch(name, first), listed)] : listed,
    });
  }
  return refine({
    candidates: matches,
    total: total && { count: total.value, lowerBound: total.relation === 'gte' },
  });
}

/**
 * The submissions feed of a resolved filer, or undefined when `match` is a bare CIK that has
 * none, such as a filing agent's, copied from the front of an accession number (#76, #91, #296).
 * A match with a name or ticker came from an EDGAR index, so a 404 for one is SEC's failure and
 * propagates.
 */
export async function readFilerFeed(
  api: ReturnType<typeof getEdgarApiService>,
  match: CikMatch,
  scope: CallScope,
): Promise<SubmissionsResponse | undefined> {
  try {
    return await api.getSubmissions(match.cik, scope);
  } catch (err) {
    if (
      !match.name &&
      !match.ticker &&
      err instanceof McpError &&
      err.code === JsonRpcErrorCode.NotFound
    ) {
      return;
    }
    throw err;
  }
}
