/**
 * @fileoverview The side of `secedgar_search_filings` EDGAR full-text search answers, filings from
 * 2001 on: which form lists take a request each, the 100-document windows those return, and what
 * a window says about the matches past it.
 * @module mcp-server/tools/search-full-text
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { collapseEftsHits, formMatches, type SearchRow } from '@/mcp-server/tools/search-rows.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import type { EftsHit, EftsResponse } from '@/services/edgar/types.js';

/**
 * The EFTS full-text index only covers filings from this date onward, even
 * though the archives reach 1993. A date range entirely before this floor is
 * routed to the archive-backed paths; a range straddling it is split at the
 * floor and the two sides merged (#87).
 */
export const EFTS_FULLTEXT_FLOOR = '2001-01-01';

/**
 * True when one EFTS window holds every matching document — fetched from 0, as
 * many hits as the reported total, and a total EFTS calls exact. Only then do a
 * search's collapsed rows count every matching filing; otherwise they are a lower
 * bound, because a search matches documents and no request yields its filing count
 * (#124). A browse is the exception: it matches one document per filing.
 */
export function windowHoldsEveryMatch(response: EftsResponse, from: number): boolean {
  return (
    from === 0 &&
    response.hits.hits.length >= response.hits.total.value &&
    response.hits.total.relation === 'eq'
  );
}

/** One forms group's full-text window: the forms it searched and EDGAR's answer. */
type FormWindow = { forms: string[] | undefined; response: EftsResponse };

/**
 * Search each group of {@link fullTextFormGroups} with the same parameters. Every answer is
 * a primary read, so either failing fails the call, as one request's failure does. Two
 * groups run side by side under a scope of their own: the call's signal, plus one the first
 * failure fires with that same error, so the other request ends at once instead of running
 * on after the call returns, and the call fails with the first failure, never a cancellation
 * (#286). That scope starts at the call's spent failure budget and charges the call what it
 * spends, so both requests draw on the call's one budget.
 */
export async function searchFormGroups(
  scope: CallScope,
  groups: Array<string[] | undefined>,
  params: {
    query: string;
    ciks: string[] | undefined;
    startDate: string | undefined;
    endDate: string | undefined;
    from: number;
    size: number;
    sort?: 'asc' | 'desc' | undefined;
    locationCodes?: string[] | undefined;
    locationType?: 'business' | 'incorporated' | undefined;
  },
): Promise<FormWindow[]> {
  const api = getEdgarApiService();
  const search = (forms: string[] | undefined, under: CallScope): Promise<FormWindow> =>
    api.searchFilings({ ...params, forms }, under).then((response) => ({ forms, response }));
  if (groups.length < 2) return Promise.all(groups.map((forms) => search(forms, scope)));

  const firstFailure = new AbortController();
  const groupScope = new CallScope(AbortSignal.any([scope.signal, firstFailure.signal]), {
    singleAttempt: scope.singleAttempt,
    sideRead: scope.sideRead,
  });
  const spentBefore = scope.spentMs;
  groupScope.charge(spentBefore);
  try {
    return await Promise.all(
      groups.map((forms) =>
        search(forms, groupScope).catch((err: unknown) => {
          // The other request ends with this same error, so whichever rejection lands first is it.
          firstFailure.abort(err);
          throw err;
        }),
      ),
    );
  } finally {
    scope.charge(groupScope.spentMs - spentBefore);
  }
}

/** A hit's relevance score: EDGAR sends `_score` on a search with terms and null on a browse. */
function hitScore(hit: EftsHit): number {
  return hit._score ?? Number.NEGATIVE_INFINITY;
}

/**
 * Every hit of a search's windows as one list. Two windows of a search with terms interleave
 * by score, highest first, when `byScore`: EDGAR scores a document the same whichever group's
 * filter it passed, so the two lists' scores compare. Otherwise the windows follow each other,
 * for the date sort to reorder.
 */
export function windowHits(windows: FormWindow[], byScore: boolean): EftsHit[] {
  const hits = windows.flatMap((window) => window.response.hits.hits);
  return byScore && windows.length > 1 ? hits.sort((a, b) => hitScore(b) - hitScore(a) || 0) : hits;
}

/** Why a forms list naming base and `/A` forms runs as two searches, for the notices naming both windows. */
export const SPLIT_SEARCH_NOTE =
  'searched apart, since EDGAR full-text search cannot match base forms and /A forms in one request';

/** How far each window of a split search reached, as `[10-K] 100 of 150, [8-K/A] 1 of 1`. */
export function windowsCoverage(windows: FormWindow[]): string {
  return windows
    .map(({ forms, response }) => {
      const { value, relation } = response.hits.total;
      // The forms are caller text inside authored Markdown.
      const named = escapeMarkdownInline((forms ?? []).join(', '));
      return `[${named}] ${response.hits.hits.length} of ${value}${relation === 'eq' ? '' : '+'}`;
    })
    .join(', ');
}

/**
 * The form lists a search sends EDGAR full-text search, one request each (#286). Full-text
 * search matches a listed base form by root form, its amendments included, and a listed `/A`
 * form by exact form, and when a list names both kinds it requires both: `10-K` beside
 * `10-K/A` returns only the amendments, and `10-K` beside `8-K/A` returns nothing. So an `/A`
 * form whose base is listed is dropped, since the base already matches it, and a list still
 * naming both kinds becomes two lists, its base forms and its `/A` forms, whose matches are
 * disjoint: no `/A` form left has its base listed. Duplicates drop too; `[undefined]` searches
 * every form. The archive arms read the whole list through {@link formMatches}, which already
 * matches either kind.
 */
export function fullTextFormGroups(forms: string[] | undefined): Array<string[] | undefined> {
  if (!forms) return [undefined];
  const listed = new Set(forms);
  const bases = [...listed].filter((form) => !form.endsWith('/A'));
  const amendments = [...listed].filter(
    (form) => form.endsWith('/A') && !listed.has(form.slice(0, -2)),
  );
  if (bases.length > 0 && amendments.length > 0) return [bases, amendments];
  return [bases.length > 0 ? bases : amendments];
}

/**
 * Fetch one 100-document EFTS window per forms group, collapsed to its filings, plus
 * the index's own document total. Used by the straddling merge for the ≥2001 side,
 * where the rows join an archive row set and are sorted and sliced together — so each
 * window is always fetched from offset 0 regardless of the caller's `offset`, which
 * addresses the merged list instead. The groups' matches are disjoint, so their
 * document totals sum, and the rows are every match only when every window held its own.
 */
export async function fetchEftsRows(
  scope: CallScope,
  args: {
    query: string;
    formGroups: Array<string[] | undefined>;
    entityCik: string | undefined;
    sort?: 'asc' | 'desc' | undefined;
    startDate: string;
    endDate: string;
  },
): Promise<{
  rows: SearchRow[];
  totalIsExact: boolean;
  totalDocuments: number;
  windows: FormWindow[];
}> {
  const windows = await searchFormGroups(scope, args.formGroups, {
    query: args.query,
    ciks: args.entityCik ? [args.entityCik] : undefined,
    startDate: args.startDate,
    endDate: args.endDate,
    sort: args.sort,
    from: 0,
    size: 100,
  });
  return {
    rows: collapseEftsHits(windowHits(windows, false)),
    totalIsExact: windows.every((window) => windowHoldsEveryMatch(window.response, 0)),
    totalDocuments: windows.reduce((sum, window) => sum + window.response.hits.total.value, 0),
    windows,
  };
}
