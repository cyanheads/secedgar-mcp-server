/**
 * @fileoverview Search EDGAR filings since 1993 — EFTS full-text for 2001-present,
 * archive-backed browse (submissions history + quarterly full-index) for pre-2001
 * date ranges, a bounded local document scan for pre-2001 entity-scoped free text,
 * and an auto-split merge for a range straddling the full-text floor.
 * @module mcp-server/tools/definitions/search-filings
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import {
  eightKItemSchema,
  eightKItemText,
} from '@/mcp-server/tools/definitions/get-material-events.tool.js';
import { checkFilingDates, filingDateField } from '@/mcp-server/tools/filing-dates.js';
import { normalizeFormFilter } from '@/mcp-server/tools/form-filter.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import {
  EFTS_DEGRADED_ERROR,
  SEC_UPSTREAM_ERRORS,
} from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import {
  cleanDisplayName,
  getEdgarApiService,
  quartersInRange,
} from '@/services/edgar/edgar-api-service.js';
import {
  type DecodedEightKItem,
  decodeEightKItem,
  eightKItemColumns,
  isMaterialEventForm,
  parseEightKItems,
} from '@/services/edgar/eight-k-items.js';
import { filingToExtract } from '@/services/edgar/filing-to-text.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import { SubmissionsArchiveWalk } from '@/services/edgar/submissions-archive.js';
import type { EftsHit, EftsResponse, FilingSource, FilingsRecent } from '@/services/edgar/types.js';

/**
 * The EFTS full-text index only covers filings from this date onward, even
 * though the archives reach 1993. A date range entirely before this floor is
 * routed to the archive-backed paths; a range straddling it is split at the
 * floor and the two sides merged (#87).
 */
const EFTS_FULLTEXT_FLOOR = '2001-01-01';

/** Last day the archive arms serve when a range is split at {@link EFTS_FULLTEXT_FLOOR}. */
const ARCHIVE_ERA_END = '2000-12-31';

/** First day of EDGAR's archives — where a lone pre-2001 `filed_before` starts. */
const EDGAR_ARCHIVE_START = '1993-01-01';

/**
 * The deepest `from` EDGAR full-text search answers. It returns 100 documents from
 * `from` whatever `size` asks, within a 10,000-document result window, and refuses
 * any `from` past this with a `ResponseError` body, with or without query terms
 * (#214). `find_holders`' continuation recipe names the same bound.
 */
export const MAX_RELEVANCE_OFFSET = 9_900;

/**
 * The inclusive filing-date window a call searches, or `undefined` when no bound
 * was given (`""` counts as absent). EFTS honors a custom range only with both
 * ends — `startdt` or `enddt` alone returns the same hits as no dates — so a lone
 * bound is paired here, before routing: `filed_after` runs through today (UTC,
 * read per call), and `filed_before` starts where its route's coverage does —
 * the full-text floor from 2001 on, the archive start before it (#185). `filled`
 * marks a window the caller did not spell out, which the full-text path then
 * discloses in `effectiveQuery`.
 */
function dateWindow(
  filedAfter: string | undefined,
  filedBefore: string | undefined,
): { startDate: string; endDate: string; filled: boolean } | undefined {
  if (filedAfter && filedBefore) {
    return { startDate: filedAfter, endDate: filedBefore, filled: false };
  }
  if (filedAfter) {
    return { startDate: filedAfter, endDate: new Date().toISOString().slice(0, 10), filled: true };
  }
  if (filedBefore) {
    const startDate = filedBefore < EFTS_FULLTEXT_FLOOR ? EDGAR_ARCHIVE_START : EFTS_FULLTEXT_FLOOR;
    return { startDate, endDate: filedBefore, filled: true };
  }
  return;
}

/**
 * Cap on quarterly full-index files fetched in one unscoped pre-2001 browse.
 * Each `master.idx` is a multi-MB whole-quarter download and is not
 * form-filterable server-side, so this arm is the heaviest — the cap bounds it
 * hard. When older quarters go unscanned, `effectiveQuery` and the notice name the
 * quarters read and `total_is_exact` / `dataset.truncated` turn false / true.
 */
const FULL_INDEX_QUARTER_SCAN_CAP = 8;

/**
 * Cap on filing documents fetched in one pre-2001 local text scan. The cost is
 * SEC's rate limit, not the work: a document fetches in ~47ms and converts in
 * ~16ms, so at `EDGAR_RATE_LIMIT_RPS` (default 10) a full 50-document scan is
 * ~5s of throttling and little else. `scan.capped` discloses when candidates
 * were left unscanned (#87).
 */
const DOCUMENT_SCAN_CAP = 50;

/** Assembled-path guidance when the sources held more matches than were read. */
const MORE_MATCHES_BEYOND_ROWS = 'More matches exist beyond the rows fetched — narrow the range.';

/**
 * One document of a filing that matched a full-text query. `name` is the filename
 * `secedgar_get_filing` takes as `document`; `type` is EDGAR's document type
 * (`10-K`, `EX-99.1`), which tells the body from an exhibit.
 */
type MatchedDocument = { name: string; type?: string | undefined };

/**
 * Canonical, fully-keyed row for one filing — one shape across all three
 * sources (efts, submissions, full-index) so the canvas schema is stable and a
 * `source` column is always present. Absent fields are `null`; the inline
 * result mapper drops nulls to `undefined` for the optional output fields.
 * `items` is an 8-K or 8-K/A row's decoded items (`[]` when EDGAR records none),
 * and `null` on every other form and on full-index rows, whose index has none (#277).
 */
type SearchRow = {
  accession_number: string;
  form: string | null;
  filing_date: string;
  period_ending: string | null;
  company_name: string;
  cik: string | null;
  ticker: string | null;
  file_description: string | null;
  matched_documents: MatchedDocument[] | null;
  items: DecodedEightKItem[] | null;
  sic: string | null;
  location: string | null;
  source: FilingSource;
};

/**
 * Rows from one archive-backed collector, plus whether its page/quarter cap bound
 * before the requested range was exhausted (which makes the row count a lower bound).
 * `quarterCap` is the full-index arm's account of a bound cap: the quarters it read
 * and the range end that reaches the next older ones.
 */
type ArchiveRows = {
  rows: SearchRow[];
  scanTruncated: boolean;
  quarterCap?: QuarterCap | undefined;
};

/**
 * The quarters a capped full-index browse read, out of the `count` its range spans —
 * `read` and `range` as `1998Q1–1999Q4` — and `olderEnd`, the last day of the
 * newest quarter left unread, where a follow-up range ends to read on.
 */
type QuarterCap = { read: string; range: string; count: number; olderEnd: string };

/**
 * Disclosure for the pre-2001 local text scan: how many filings the form+date
 * pre-filter produced, how many of those documents were actually read, and how
 * many matched. `capped` is true when candidates outran {@link DOCUMENT_SCAN_CAP}.
 */
type ScanSummary = { candidates: number; scanned: number; matched: number; capped: boolean };

/**
 * The tool's domain return shape — shared by the EFTS and archive-backed paths.
 * Optionals carry an explicit `| undefined` to match `z.infer` of the output
 * schema under `exactOptionalPropertyTypes` (the EFTS mapping emits present-but-
 * undefined optional fields).
 */
type SearchFilingsResult = {
  total: number;
  total_is_exact: boolean;
  total_documents?: number | undefined;
  next_offset?: number | undefined;
  results: Array<{
    accession_number: string;
    form?: string | undefined;
    filing_date: string;
    period_ending?: string | undefined;
    company_name: string;
    cik: string;
    ticker?: string | undefined;
    file_description?: string | undefined;
    matched_documents?: MatchedDocument[] | undefined;
    items?: DecodedEightKItem[] | undefined;
    sic?: string | undefined;
    location?: string | undefined;
    source?: FilingSource | undefined;
  }>;
  form_distribution?: Record<string, number> | undefined;
  scan?: ScanSummary | undefined;
  dataset?: { name: string; row_count: number; expires_at: string; truncated: boolean } | undefined;
};

/**
 * Collapse full-text hits into one row per filing, in first-occurrence order. EFTS
 * answers one hit per matching document (`_id` is `<accession>:<filename>`), so a
 * filing whose body and exhibits both match arrives several times. A row takes its
 * first-ranked hit's fields — the filing-level ones agree across a filing's hits —
 * and lists every matching document in rank order (#124). Every hit of an 8-K carries
 * the filing's `items`, an exhibit's too, decoded on 8-K rows alone (#277).
 */
function collapseEftsHits(hits: EftsHit[]): SearchRow[] {
  const rows = new Map<string, SearchRow>();
  for (const hit of hits) {
    const [idAccession, filename] = hit._id.split(':');
    const accession = hit._source.adsh || idAccession || hit._id;
    const document: MatchedDocument[] = filename
      ? [{ name: filename, ...(hit._source.file_type && { type: hit._source.file_type }) }]
      : [];
    const existing = rows.get(accession);
    if (existing) {
      existing.matched_documents?.push(...document);
      continue;
    }
    const displayName = hit._source.display_names?.[0] || '';
    const form = hit._source.form ?? null;
    rows.set(accession, {
      accession_number: accession,
      form,
      filing_date: hit._source.file_date,
      period_ending: hit._source.period_ending ?? null,
      company_name: cleanDisplayName(displayName),
      cik: hit._source.ciks?.[0] ?? null,
      ticker: extractTicker(displayName),
      file_description: hit._source.file_description ?? null,
      matched_documents: document,
      items:
        form && isMaterialEventForm(form) ? (hit._source.items ?? []).map(decodeEightKItem) : null,
      sic: hit._source.sics?.[0] ?? null,
      location: hit._source.biz_locations?.[0] ?? null,
      source: 'efts',
    });
  }
  return [...rows.values()];
}

/**
 * True when one EFTS window holds every matching document — fetched from 0, as
 * many hits as the reported total, and a total EFTS calls exact. Only then do a
 * search's collapsed rows count every matching filing; otherwise they are a lower
 * bound, because a search matches documents and no request yields its filing count
 * (#124). A browse is the exception: it matches one document per filing.
 */
function windowHoldsEveryMatch(response: EftsResponse, from: number): boolean {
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
async function searchFormGroups(
  scope: CallScope,
  groups: Array<string[] | undefined>,
  params: {
    query: string;
    ciks: string[] | undefined;
    startDate: string | undefined;
    endDate: string | undefined;
    from: number;
    size: number;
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
function windowHits(windows: FormWindow[], byScore: boolean): EftsHit[] {
  const hits = windows.flatMap((window) => window.response.hits.hits);
  return byScore && windows.length > 1 ? hits.sort((a, b) => hitScore(b) - hitScore(a) || 0) : hits;
}

/** Why a forms list naming base and `/A` forms runs as two searches, for the notices naming both windows. */
const SPLIT_SEARCH_NOTE =
  'searched apart, since EDGAR full-text search cannot match base forms and /A forms in one request';

/** How far each window of a split search reached, as `[10-K] 100 of 150, [8-K/A] 1 of 1`. */
function windowsCoverage(windows: FormWindow[]): string {
  return windows
    .map(({ forms, response }) => {
      const { value, relation } = response.hits.total;
      // The forms are caller text inside authored Markdown.
      const named = escapeMarkdownInline((forms ?? []).join(', '));
      return `[${named}] ${response.hits.hits.length} of ${value}${relation === 'eq' ? '' : '+'}`;
    })
    .join(', ');
}

/** Map a fully-keyed {@link SearchRow} to an inline output row (nulls → omitted optionals). */
function toInlineResult(row: SearchRow): SearchFilingsResult['results'][number] {
  return {
    accession_number: row.accession_number,
    ...(row.form != null && { form: row.form }),
    filing_date: row.filing_date,
    ...(row.period_ending != null && { period_ending: row.period_ending }),
    company_name: row.company_name,
    cik: row.cik ?? '',
    ...(row.ticker != null && { ticker: row.ticker }),
    ...(row.file_description != null && { file_description: row.file_description }),
    ...(row.matched_documents != null &&
      row.matched_documents.length > 0 && { matched_documents: row.matched_documents }),
    ...(row.items != null && { items: row.items }),
    ...(row.sic != null && { sic: row.sic }),
    ...(row.location != null && { location: row.location }),
    source: row.source,
  };
}

/**
 * Map a {@link SearchRow} to its dataframe row: matched documents ride as a
 * comma-separated filename column (EDGAR filenames carry no commas), null on
 * archive rows, so the column stays VARCHAR. Items ride as the columns
 * `secedgar_get_material_events` stages, null on rows without items, so the two
 * tools' tables union (#277).
 */
function toCanvasRow(row: SearchRow): Record<string, unknown> {
  const { items, ...fields } = row;
  return {
    ...fields,
    matched_documents: row.matched_documents?.length
      ? row.matched_documents.map((doc) => doc.name).join(',')
      : null,
    ...(items
      ? eightKItemColumns(items)
      : { item_codes: null, item_labels: null, item_regime: null }),
  };
}

/**
 * True when a filing's form matches a requested form, counting amendments
 * (requested "10-K" matches "10-K" and "10-K/A"), mirroring EFTS forms
 * semantics so the archive-backed arms honor the same forms contract as the
 * post-2001 full-text path. `requestedForms` arrives normalized (uppercase,
 * trimmed, no blanks — `normalizeFormFilter`).
 */
function formMatches(filingForm: string, requestedForms: string[]): boolean {
  const f = filingForm.toUpperCase();
  return requestedForms.some((r) => f === r || f.startsWith(`${r}/`));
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
function fullTextFormGroups(forms: string[] | undefined): Array<string[] | undefined> {
  if (!forms) return [undefined];
  const listed = new Set(forms);
  const bases = [...listed].filter((form) => !form.endsWith('/A'));
  const amendments = [...listed].filter(
    (form) => form.endsWith('/A') && !listed.has(form.slice(0, -2)),
  );
  if (bases.length > 0 && amendments.length > 0) return [bases, amendments];
  return [bases.length > 0 ? bases : amendments];
}

/** Count filings by form, dropping the field when nothing carried a form. */
function buildFormDistribution(
  forms: Iterable<string | null | undefined>,
): Record<string, number> | undefined {
  const dist: Record<string, number> = {};
  for (const form of forms) {
    if (form) dist[form] = (dist[form] ?? 0) + 1;
  }
  return Object.keys(dist).length > 0 ? dist : undefined;
}

/**
 * Pull the primary ticker out of `display_names[0]`. Strips the CIK parenthetical
 * first, then captures the trailing parens iff they look like ticker symbols
 * (uppercase letters, digits, dots, hyphens — optionally a comma-separated list
 * for multi-class issuers like BRK-A/BRK-B). Returns null when no ticker
 * parenthetical is present (private filers, foreign filers, filings with no
 * exchange listing).
 */
function extractTicker(displayName: string): string | null {
  const withoutCik = displayName.replace(/\s*\(CIK\s*\d+\)/gi, '');
  const match = withoutCik.match(/\(([A-Z][A-Z0-9.-]*(?:,\s*[A-Z][A-Z0-9.-]*)*)\)\s*$/);
  if (!match?.[1]) return null;
  const first = match[1].split(',')[0]?.trim();
  return first ? first : null;
}

/** A `ticker:` or `cik:` term in a query (#243). */
interface EntityToken {
  /** Where {@link EntityToken.text} ends in the query. */
  end: number;
  kind: 'ticker' | 'cik';
  /** Led by `-` or a `NOT` term: an exclusion, which no entity scope can express. */
  negated: boolean;
  /** Where {@link EntityToken.text} starts in the query. */
  start: number;
  /** The term as typed, its `+`, `-`, or `NOT ` included. */
  text: string;
  /** What follows the colon, up to the next whitespace, `)`, or `"`. */
  value: string;
}

/** A word boundary, then `ticker:` or `cik:` and a value stopping before whitespace, `)`, or `"`; never backtracks. */
const ENTITY_TOKEN_RE = /\b(ticker|cik):([^\s)"]+)/gi;

/**
 * Expand `[start, end)` outward across immediately enclosing empty `()` or `""`
 * wrappers, given the number of `"` characters strictly before `start`. Quote
 * parity ensures a token between two quoted phrases (`"Apple" ticker:AAPL "Inc"`)
 * never steals their quotes (#299).
 */
function enclosingWrapperSpan(
  query: string,
  start: number,
  end: number,
  quotesBefore: number,
): { lo: number; hi: number } {
  let lo = start;
  let hi = end;
  let qb = quotesBefore;
  while (lo > 0 && hi < query.length) {
    let left = lo;
    while (left > 0 && /\s/.test(query[left - 1] ?? '')) left--;
    let right = hi;
    while (right < query.length && /\s/.test(query[right] ?? '')) right++;
    const open = query[left - 1];
    const close = query[right];
    if (open === '(' && close === ')') {
      lo = left - 1;
      hi = right + 1;
    } else if (open === '"' && close === '"' && (qb - 1) % 2 === 0) {
      lo = left - 1;
      hi = right + 1;
      qb--;
    } else {
      break;
    }
  }
  return { lo, hi };
}

/** Return the start index of a standalone uppercase `NOT` immediately preceding `pos` (across whitespace), or `-1`. */
function precedingNotIndex(query: string, pos: number): number {
  let gap = pos;
  while (gap > 0 && /\s/.test(query[gap - 1] ?? '')) gap--;
  const notStart = gap - 3;
  if (
    gap < pos &&
    notStart >= 0 &&
    query.slice(notStart, gap) === 'NOT' &&
    (notStart === 0 || /[\s(]/.test(query[notStart - 1] ?? ''))
  ) {
    return notStart;
  }
  return -1;
}

/**
 * Every entity token in the query, in order. A `-` or `+` touching the token is part of it, and
 * so is an uppercase `NOT` term before it (EDGAR full-text search reads `NOT` as exclusion) —
 * including `-` or `NOT` immediately before an enclosing `()` or `""` wrapper that
 * `stripEntityToken` peels (#299). One forward scan over the query, so linear in its length.
 */
function entityTokens(query: string): EntityToken[] {
  const tokens: EntityToken[] = [];
  let quoteScan = 0;
  let quotesBefore = 0;
  for (const match of query.matchAll(ENTITY_TOKEN_RE)) {
    const at = match.index;
    const end = at + match[0].length;
    const kind = match[1]?.toLowerCase() === 'cik' ? 'cik' : 'ticker';
    const value = match[2] ?? '';
    const sign = query[at - 1];
    if (sign === '-') {
      tokens.push({
        kind,
        value,
        negated: true,
        text: query.slice(at - 1, end),
        start: at - 1,
        end,
      });
      continue;
    }
    // A `+` is part of the token; a NOT term before it still negates it.
    const lead = sign === '+' ? at - 1 : at;
    const bareNot = precedingNotIndex(query, lead);
    if (bareNot >= 0) {
      const term = query.slice(lead, end);
      tokens.push({
        kind,
        value,
        negated: true,
        text: `NOT ${term}`,
        start: bareNot,
        end,
      });
      continue;
    }
    while (quoteScan < lead) {
      if (query[quoteScan++] === '"') quotesBefore++;
    }
    const wrap = enclosingWrapperSpan(query, lead, end, quotesBefore);
    if (wrap.lo < lead) {
      if (query[wrap.lo - 1] === '-') {
        tokens.push({
          kind,
          value,
          negated: true,
          text: query.slice(wrap.lo - 1, wrap.hi),
          start: wrap.lo - 1,
          end: wrap.hi,
        });
        continue;
      }
      const wrappedNot = precedingNotIndex(query, wrap.lo);
      if (wrappedNot >= 0) {
        tokens.push({
          kind,
          value,
          negated: true,
          text: `NOT ${query.slice(wrap.lo, wrap.hi)}`,
          start: wrappedNot,
          end: wrap.hi,
        });
        continue;
      }
    }
    tokens.push({
      kind,
      value,
      negated: false,
      text: query.slice(lead, end),
      start: lead,
      end,
    });
  }
  return tokens;
}

/**
 * Extract entity targeting (cik: or ticker:) from a query string and resolve it
 * to a CIK. Returns the free-text query with the token stripped (no company name
 * injected) plus the resolved CIK — the caller applies the CIK to EFTS's
 * server-side `ciks` param, so the scope is independent of the document's name
 * text and filings made under a former company name (same CIK) are matched (#35).
 *
 * An unresolved `ticker:` or non-numeric `cik:` token fails with a typed
 * validation error instead of stripping the token and proceeding unscoped —
 * a silently-broadened search misleads, and a stripped token can leave EFTS
 * with a blank query it rejects (#61). A `ticker:` token naming several companies
 * fails the same way, listing them, rather than scoping to the first (#223).
 *
 * One bare token scopes, a `+` before it removed with it. A token led by `-` or `NOT`, or a
 * second token, fails `unsupported_entity_scope` before any request: EDGAR's `ciks` param only
 * scopes in, full-text search ignores a `-ticker:` term, and a second token sent as text matches
 * nothing (#243). A token inside a quoted phrase scopes like a bare one.
 *
 * `reading` is how `resolveCik` read a ticker spelling EDGAR does not list (#235), for the
 * caller to name beside the CIK in `effectiveQuery`; every page of a search resolves the token
 * again, so it reads the same each time.
 */
/**
 * Remove `[start, end)` from `query`, peeling any immediately enclosing empty
 * `()` or `""` wrappers left behind so EFTS never receives empty parens or quotes
 * (#299). Tracks quote parity in one linear pass so a token between two quoted
 * phrases (`"Apple" ticker:AAPL "Inc"`) never steals their quotes.
 */
function stripEntityToken(query: string, start: number, end: number): string {
  let quotesBefore = 0;
  for (let i = 0; i < start; i++) {
    if (query[i] === '"') quotesBefore++;
  }
  const { lo, hi } = enclosingWrapperSpan(query, start, end, quotesBefore);
  return `${query.slice(0, lo)}${query.slice(hi)}`.replace(/\s+/g, ' ').trim();
}

async function resolveEntityTargeting(
  query: string,
  ctx: Context,
  scope: CallScope,
): Promise<{ query: string; entityCik?: string; reading?: string | undefined }> {
  const tokens = entityTokens(query);
  const negated = tokens.find((token) => token.negated);
  if (negated) {
    throw validationError(
      `Entity targeting token '${negated.text}' is negated; an entity token scopes a search to a company and cannot exclude one.`,
      {
        reason: 'unsupported_entity_scope',
        recovery: {
          hint: "To leave a company out, drop the token and skip the result rows whose cik is that company's.",
        },
      },
    );
  }
  if (tokens.length > 1) {
    throw validationError(
      `The query holds ${tokens.length} entity targeting tokens (${tokens.map((t) => `'${t.text}'`).join(', ')}); a search is scoped to one company.`,
      {
        reason: 'unsupported_entity_scope',
        recovery: { hint: 'Keep one ticker: or cik: token and run one search per company.' },
      },
    );
  }
  const [token] = tokens;
  if (!token) return { query };
  const rest = stripEntityToken(query, token.start, token.end);

  if (token.kind === 'ticker') {
    const resolved = await getEdgarApiService().resolveCik(token.value, scope);
    if (Array.isArray(resolved) && resolved.length > 1) {
      // The token stops at whitespace, so a fuller name with spaces cannot be retried through it.
      const { list, showing, data } = ambiguousMatches(resolved, { singleToken: true });
      throw validationError(
        `Entity targeting token 'ticker:${token.value}' matches multiple companies: ${list}. Retry with ticker: or cik: and one of these tickers or 10-digit CIKs.${showing}`,
        {
          reason: 'ambiguous_company',
          ...ctx.recoveryFor('ambiguous_company'),
          ...data,
        },
      );
    }
    const match = Array.isArray(resolved) ? resolved[0] : resolved;
    if (!match?.cik) {
      const note = nonUsListingNote(token.value);
      throw validationError(
        `Entity targeting token 'ticker:${token.value}' does not resolve to a known company.${note ? ` ${note}` : ''}`,
        { reason: 'unresolved_ticker', ...ctx.recoveryFor('unresolved_ticker') },
      );
    }
    return { query: rest, entityCik: match.cik, reading: match.reading };
  }

  if (!/^\d{1,10}$/.test(token.value)) {
    throw validationError(
      `Entity targeting token 'cik:${token.value}' is not a valid CIK — expected 1-10 digits.`,
      { reason: 'invalid_cik', ...ctx.recoveryFor('invalid_cik') },
    );
  }
  return { query: rest, entityCik: token.value.padStart(10, '0') };
}

/**
 * A free-text query compiled for the pre-2001 local document scan. `groups` are
 * OR-alternatives — a document matches when every term of any one group is
 * present — mirroring the query syntax the 2001+ full-text path documents:
 * quoted phrases, `-exclusion`, `wildcard*` suffix, and terms AND'd by default.
 */
type LocalQuery = { groups: RegExp[][]; exclusions: RegExp[] };

/**
 * Compile one query term to a matcher over converted filing text. Bare words and
 * phrases are word-boundary anchored so `revenue` does not match `unrevenued`;
 * a `*` suffix drops the trailing boundary for prefix matching. Whitespace inside
 * a phrase matches any run, because line wrapping in the converted text is not
 * the filer's.
 */
function termToRegExp(term: string): RegExp {
  const wildcard = term.endsWith('*');
  const body = wildcard ? term.slice(0, -1) : term;
  const escaped = body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const lead = /^\w/.test(body) ? '\\b' : '';
  const tail = wildcard ? '' : /\w$/.test(body) ? '\\b' : '';
  return new RegExp(`${lead}${escaped}${tail}`, 'i');
}

/**
 * Parse a free-text query into {@link LocalQuery}. Tokens are whitespace-separated
 * except inside double quotes; a leading `-` marks an exclusion; a bare uppercase
 * `OR` opens a new alternative group (EDGAR's own convention — lowercase "or" is
 * an ordinary search term).
 */
function parseLocalQuery(query: string): LocalQuery {
  const groups: RegExp[][] = [];
  const exclusions: RegExp[] = [];
  let current: RegExp[] = [];
  for (const token of query.match(/-?"[^"]*"|\S+/g) ?? []) {
    if (token === 'OR') {
      groups.push(current);
      current = [];
      continue;
    }
    const negated = token.startsWith('-');
    const term = (negated ? token.slice(1) : token).replaceAll('"', '').trim();
    if (!term) continue;
    if (negated) exclusions.push(termToRegExp(term));
    else current.push(termToRegExp(term));
  }
  groups.push(current);
  return { groups: groups.filter((group) => group.length > 0), exclusions };
}

/** True when the converted filing text satisfies the compiled query. */
function matchesLocalQuery(text: string, parsed: LocalQuery): boolean {
  if (parsed.exclusions.some((re) => re.test(text))) return false;
  if (parsed.groups.length === 0) return true;
  return parsed.groups.some((group) => group.every((re) => re.test(text)));
}

/**
 * Order rows for the inline window. The archives carry no relevance score, so
 * relevance collapses to date-descending; only an explicit ascending request
 * reorders. Also picks which end of a candidate list the scan cap keeps.
 */
function sortRows(
  rows: SearchRow[],
  sort: 'filing_date_desc' | 'filing_date_asc' | 'relevance',
): SearchRow[] {
  return [...rows].sort((a, b) =>
    sort === 'filing_date_asc'
      ? a.filing_date.localeCompare(b.filing_date)
      : b.filing_date.localeCompare(a.filing_date),
  );
}

/**
 * Shared tail for every row set this tool assembles in memory (the pre-2001 arms
 * and the straddling merge): sort, slice the inline window, recompute the form
 * distribution, register the full set to the canvas (source-tagged), and emit the
 * query echo / boundary notices.
 *
 * **`offset` model.** `offset` indexes the sorted row list assembled by this call
 * — every row the tool holds, across every source it read. The 2001+ full-text
 * path instead offsets into the filings of a single 100-document EFTS window (or,
 * under sort=relevance, EDGAR's server-side pagination). The assembled-list model is
 * the only one a merge can honor: once archive rows interleave with EFTS rows by
 * date, an offset relative to either source's own window addresses nothing the
 * caller can see.
 *
 * `total` is the assembled filing count. When `totalIsExact` is false the sources
 * held more than was read (an archive cap, a scan cap, or a full-text window short
 * of its document total), so the dataframe is flagged truncated and the truncation
 * notice says to narrow even on the last page, since no offset reaches those rows.
 * `next_offset` names the next page while assembled rows lie past this one (#259).
 */
async function finishAssembledResult(
  ctx: Context,
  args: {
    matched: SearchRow[];
    totalIsExact: boolean;
    /** The full-text side's matching-document count, when a full-text side ran. */
    totalDocuments?: number | undefined;
    sort: 'filing_date_desc' | 'filing_date_asc' | 'relevance';
    limit: number;
    offset: number;
    queryParams: Record<string, unknown>;
    effectiveQuery: string;
    coverageNote: string;
    floorNote?: string | undefined;
    zeroHitCriteria: string;
    scan?: ScanSummary | undefined;
  },
): Promise<SearchFilingsResult> {
  const sorted = sortRows(args.matched, args.sort);
  const total = sorted.length;
  const truncated = !args.totalIsExact;
  const pageEnd = args.offset + args.limit;
  const nextOffset = pageEnd < total ? pageEnd : undefined;
  const results = sorted.slice(args.offset, pageEnd).map(toInlineResult);

  const formDistribution = buildFormDistribution(sorted.map((row) => row.form));

  let dataset:
    | { name: string; row_count: number; expires_at: string; truncated: boolean }
    | undefined;
  const bridge = getCanvasBridge();
  if (bridge && total > args.limit) {
    const registered = await bridge.registerDataframe(ctx, {
      rows: sorted.map(toCanvasRow),
      sourceTool: 'secedgar_search_filings',
      queryParams: args.queryParams,
      truncated,
    });
    if (registered) dataset = { ...toDatasetField(registered), truncated };
  }

  ctx.enrich.echo(args.effectiveQuery);
  if (total === 0) {
    ctx.enrich.notice(`No filings matched ${args.zeroHitCriteria}. ${args.coverageNote}`);
  } else if (results.length === 0) {
    // When the sources held more than was read, the coverage note names the way to
    // the rest (a window searched on its own, a capped scan), as the truncation does.
    const notice = [
      `Offset (${args.offset}) exceeds the ${total} filings this search assembled — lower the offset.`,
    ];
    if (truncated) notice.push(args.coverageNote, MORE_MATCHES_BEYOND_ROWS);
    else if (args.floorNote) notice.push(args.floorNote);
    if (dataset) notice.push(dataframeGuidance(dataset));
    ctx.enrich.notice(notice.join(' '));
  } else if (nextOffset !== undefined || truncated) {
    // `notice` is last-wins across notice/truncated, so every applicable clause —
    // coverage, the next page, the fetch boundary, the staged-dataframe pointer — is
    // composed into this one guidance string rather than emitted as competing notices (#104).
    const guidance = [args.coverageNote];
    if (nextOffset !== undefined) guidance.push(`Page on with offset ${nextOffset}.`);
    if (truncated) guidance.push(MORE_MATCHES_BEYOND_ROWS);
    if (dataset) guidance.push(dataframeGuidance(dataset));

    ctx.enrich.truncated({
      shown: results.length,
      cap: args.limit,
      guidance: guidance.join(' '),
    });
  } else if (dataset) {
    ctx.enrich.notice(`${args.coverageNote} ${dataframeGuidance(dataset)}`);
  } else if (args.floorNote) {
    ctx.enrich.notice(args.floorNote);
  }

  return {
    total,
    total_is_exact: args.totalIsExact,
    total_documents: args.totalDocuments,
    next_offset: nextOffset,
    results,
    form_distribution: formDistribution,
    scan: args.scan,
    dataset,
  };
}

/**
 * Pre-2001 entity-scoped rows: the CIK's full submissions history (the `recent`
 * window plus the `filings.files[]` archive pages reused from #78) filtered by
 * form + date, read through the shared archive walk (`SubmissionsArchiveWalk`,
 * newest-first, page cap included). Rows are tagged `source: 'submissions'`; the EFTS-only fields
 * (period_ending, ticker, file_description, matched_documents, sic, location) are left
 * null for a uniform archive-row shape. An 8-K row's items come from the feed's own
 * `items` column, which carries pre-2001 codes too (#277).
 */
async function collectSubmissionsRows(
  ctx: Context,
  scope: CallScope,
  args: {
    entityCik: string;
    forms: string[] | undefined;
    startDate: string;
    endDate: string;
  },
): Promise<ArchiveRows> {
  const api = getEdgarApiService();

  // A `cik:` targeting token is only shape-validated (1-10 digits), never checked
  // against the ticker cache, so a well-formed filing-agent/transmitter CIK reaches
  // the submissions feed and 404s. Resolve it here to tell a cache-hit registrant
  // from a bare CIK, then convert only the bare-CIK 404 into the declared contract
  // error — no raw SEC URL (#93). A registrant that 404s is an EDGAR-side problem
  // and propagates unchanged, same reasoning as #55 and #76. The lookup is confined
  // to this pre-2001 arm (already multi-fetch) so the EFTS path stays untouched.
  const resolved = await api.resolveCik(args.entityCik, scope);
  const cacheMatch = Array.isArray(resolved) ? resolved[0] : resolved;
  const isBareCikFallback = !cacheMatch?.name && !cacheMatch?.ticker;

  let submissions: Awaited<ReturnType<typeof api.getSubmissions>>;
  try {
    submissions = await api.getSubmissions(args.entityCik, scope);
  } catch (err) {
    if (isBareCikFallback && err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
      ctx.log.debug('CIK has no submissions feed', { cik: args.entityCik });
      throw notFound(
        `No EDGAR filer found for CIK ${args.entityCik}. If this looks like an accession-number prefix, it's the filing agent, not the issuer — use secedgar_company_search to find the company.`,
        { reason: 'entity_not_found', ...ctx.recoveryFor('entity_not_found') },
        { cause: err },
      );
    }
    throw err;
  }
  const companyName = submissions.name;

  const rows: SearchRow[] = [];
  const pushBlock = (block: FilingsRecent) => {
    for (let i = 0; i < block.accessionNumber.length; i++) {
      const form = block.form[i] ?? '';
      const filingDate = block.filingDate[i] ?? '';
      if (filingDate < args.startDate || filingDate > args.endDate) continue;
      if (args.forms && !formMatches(form, args.forms)) continue;
      rows.push({
        accession_number: block.accessionNumber[i] ?? '',
        form: form || null,
        filing_date: filingDate,
        period_ending: null,
        company_name: companyName,
        cik: args.entityCik,
        ticker: null,
        file_description: null,
        matched_documents: null,
        items: isMaterialEventForm(form)
          ? parseEightKItems(block.items?.[i]).map(decodeEightKItem)
          : null,
        sic: null,
        location: null,
        source: 'submissions',
      });
    }
  };

  pushBlock(submissions.filings.recent);

  // Older filings live in the archive pages covering the requested pre-2001 range.
  const walk = new SubmissionsArchiveWalk(
    api,
    submissions,
    { filedAfter: args.startDate, filedBefore: args.endDate, order: 'newest-first' },
    scope,
  );
  for await (const { block } of walk) pushBlock(block);

  return { rows, scanTruncated: walk.truncated };
}

/**
 * Pre-2001 unscoped browse rows: fetch the quarterly full-index (`master.idx`)
 * files spanning the range and filter by form + date client-side (the index is
 * not form-filterable server-side). Bounded by FULL_INDEX_QUARTER_SCAN_CAP —
 * the heaviest arm. Rows are tagged `source: 'full-index'`.
 *
 * `master.idx` lists a filing once per CIK it names — a Schedule 13G under the
 * filer and the subject company — so lines collapse to one row per accession,
 * keeping the first line's `cik` and `company_name`; the index carries no
 * filer/subject role to choose by (#124).
 *
 * Quarters are read newest first, so a capped browse covers the end of its range;
 * `quarterCap` names that slice, which `effectiveQuery` and the notice disclose.
 */
async function collectFullIndexRows(
  scope: CallScope,
  args: {
    forms: string[];
    startDate: string;
    endDate: string;
  },
): Promise<ArchiveRows> {
  const api = getEdgarApiService();
  // EDGAR full-index quarters start on EDGAR_ARCHIVE_START (1993-01-01); earlier
  // quarters return HTTP 403 and must not count toward FULL_INDEX_QUARTER_SCAN_CAP (#299).
  const effectiveStart =
    args.startDate < EDGAR_ARCHIVE_START ? EDGAR_ARCHIVE_START : args.startDate;
  const quarters =
    effectiveStart <= args.endDate ? quartersInRange(effectiveStart, args.endDate) : [];
  const quarterLimit = Math.min(quarters.length, FULL_INDEX_QUARTER_SCAN_CAP);
  const scanTruncated = quarters.length > quarterLimit;

  const rows: SearchRow[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < quarterLimit; i++) {
    const quarter = quarters[i];
    if (!quarter) break;
    const entries = await api.fetchFullIndexQuarter(quarter.year, quarter.quarter, scope);
    for (const entry of entries) {
      if (entry.filingDate < effectiveStart || entry.filingDate > args.endDate) continue;
      if (!formMatches(entry.form, args.forms)) continue;
      if (seen.has(entry.accessionNumber)) continue;
      seen.add(entry.accessionNumber);
      rows.push({
        accession_number: entry.accessionNumber,
        form: entry.form || null,
        filing_date: entry.filingDate,
        period_ending: null,
        company_name: entry.companyName,
        cik: entry.cik,
        ticker: null,
        file_description: null,
        matched_documents: null,
        // `master.idx` lists no items, so an 8-K's are unknown here, not none.
        items: null,
        sic: null,
        location: null,
        source: 'full-index',
      });
    }
  }

  // A quarter past the limit exists only when the cap bound.
  const newestUnread = quarters[quarterLimit];
  const newest = quarters[0];
  const oldestRead = quarters[quarterLimit - 1];
  const oldest = quarters.at(-1);
  if (!newestUnread || !newest || !oldestRead || !oldest) return { rows, scanTruncated };
  const label = (q: { year: number; quarter: number }) => `${q.year}Q${q.quarter}`;
  const quarterEnd = ['03-31', '06-30', '09-30', '12-31'][newestUnread.quarter - 1];
  return {
    rows,
    scanTruncated,
    quarterCap: {
      read: `${label(oldestRead)}–${label(newest)}`,
      range: `${label(oldest)}–${label(newest)}`,
      count: quarters.length,
      olderEnd: `${newestUnread.year}-${quarterEnd}`,
    },
  };
}

/**
 * Read candidate filings and keep the ones whose text satisfies the query — the
 * pre-2001 entity-scoped free-text arm. There is no pre-2001 full-text index, so
 * the match is local and the candidate set must already be bounded by the form +
 * date pre-filter that produced it.
 *
 * The unit fetched is the whole accession `.txt`. A pre-1997 filing's index lists
 * its exhibits with **empty `name` fields**, so per-document URLs do not exist —
 * SEC's original flat-submission format concatenates every exhibit into that one
 * file as SGML `<DOCUMENT>` blocks (Apple's 1996 10-K holds 7). A hit can
 * therefore land in an attached exhibit rather than the primary form's body,
 * which is why the scan discloses its shape rather than presenting a match as
 * necessarily being in the requested form.
 *
 * Candidates arrive pre-sorted, so the cap keeps the end the caller's `sort`
 * asked for. Documents are fetched concurrently; `EdgarApiService`'s throttle
 * serializes them at the configured request rate, which is the real cost.
 */
async function scanFilingText(
  ctx: Context,
  scope: CallScope,
  candidates: SearchRow[],
  parsed: LocalQuery,
): Promise<{ rows: SearchRow[]; scan: ScanSummary }> {
  const api = getEdgarApiService();
  const targets = candidates.slice(0, DOCUMENT_SCAN_CAP);

  const outcomes = await Promise.all(
    targets.map(async (row) => {
      const text = await api.tryGetFilingDocument(
        row.cik ?? '',
        row.accession_number,
        `${row.accession_number}.txt`,
        scope,
      );
      if (text === null) return null;
      return matchesLocalQuery(filingToExtract(text), parsed) ? row : null;
    }),
  );

  const rows = outcomes.filter((row): row is SearchRow => row !== null);
  const scan: ScanSummary = {
    candidates: candidates.length,
    scanned: targets.length,
    matched: rows.length,
    capped: candidates.length > targets.length,
  };
  ctx.log.info('Pre-2001 local text scan completed', scan);
  return { rows, scan };
}

/**
 * Fetch one 100-document EFTS window per forms group, collapsed to its filings, plus
 * the index's own document total. Used by the straddling merge for the ≥2001 side,
 * where the rows join an archive row set and are sorted and sliced together — so each
 * window is always fetched from offset 0 regardless of the caller's `offset`, which
 * addresses the merged list instead. The groups' matches are disjoint, so their
 * document totals sum, and the rows are every match only when every window held its own.
 */
async function fetchEftsRows(
  scope: CallScope,
  args: {
    query: string;
    formGroups: Array<string[] | undefined>;
    entityCik: string | undefined;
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

/** `limit`: a page holds at most 100 filings, one EDGAR full-text window (#197). */
const resultsLimit = limitClamp({
  tool: 'secedgar_search_filings',
  field: 'limit',
  min: 1,
  cap: 100,
  bound: 1000,
  shape: (n) => n.default(20),
  description: 'Results per page.',
});

export const searchFilingsTool = tool('secedgar_search_filings', {
  description:
    "Search EDGAR filings since 1993. Full-text search covers 2001-present (the EFTS index floor); pre-2001 date ranges (to 1993) are served from the archives by form and entity/date. Pre-2001 free text needs entity scope (ticker:/cik:) — with it, the tool reads the entity's matching filings and matches the terms locally, which costs a few seconds (SEC's request rate caps the scan at roughly 5s for the 50-document maximum). A range crossing 2001-01-01 is split at the boundary and the two eras merged, each row tagged with its source. Supports exact phrases, boolean operators, wildcards, and entity targeting (ticker:AAPL or cik:320193 in query). 8-K rows carry their decoded item codes. When the match set outruns the inline list it is also staged as df_<id> — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  // Agent-facing context for the success path — the query as EDGAR executed it and
  // an optional notice for empty, truncated, or over-offset results. Populated via
  // ctx.enrich so it reaches both structuredContent and content[]; kept out of the
  // domain return.
  enrichment: {
    effectiveQuery: z
      .string()
      .describe(
        'The query as executed: "(entity scope: CIK …)" for a ticker:/cik: token, with any reading of the ticker; "(browse: forms …)" for a forms browse; a pre-2001 range\'s archive route, dates, and quarters read if capped; "(filed <after> to <before>)" if given one bound.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Why nothing matched, how to reach filings past this page, or that offset passed the filings available.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when filings lie past this page: next_offset reaches them, or only narrowing does.',
      ),
    shown: z.number().optional().describe('Results shown inline.'),
    cap: z.number().optional().describe('The limit applied.'),
  },

  errors: [
    {
      reason: 'unresolved_ticker',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A ticker: targeting token in the query does not resolve to a known company',
      recovery:
        'Verify the symbol with secedgar_company_search, or target by CIK with cik:<number> instead.',
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_company',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A ticker: targeting token in the query resolves to multiple companies and the target is ambiguous',
      recovery:
        'Use ticker: or cik: with a ticker symbol or 10-digit CIK from the matches list for an exact match.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cik',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A cik: targeting token in the query is not a 1-10 digit number',
      recovery:
        'Pass a numeric CIK such as cik:320193 — find it with secedgar_company_search if unknown.',
      thrownBy: 'service',
    },
    {
      reason: 'unsupported_entity_scope',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A ticker: or cik: token in the query is led by - or a NOT term, or follows another entity token',
      recovery:
        "Keep one ticker: or cik: token as its own term with no - or NOT before it. To leave a company out, drop the token and skip the result rows whose cik is that company's.",
      thrownBy: 'service',
    },
    {
      reason: 'entity_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'A cik: targeting token on a pre-2001 date range names a CIK with no EDGAR submissions history',
      recovery:
        'Confirm the CIK with secedgar_company_search — an accession-number prefix names the filing agent, not the issuer.',
      thrownBy: 'service',
    },
    {
      reason: 'missing_criteria',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither a full-text query nor a forms filter was provided (a date range cannot stand alone)',
      recovery:
        'Provide search terms, or browse by form type (forms: ["S-1"]) or entity (ticker:AAPL / cik:320193 in the query) — optionally narrowed by date.',
    },
    {
      reason: 'pre2001_full_text_unscoped',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date range reaching before 2001-01-01 carries free-text terms with no entity scope — no pre-2001 full-text index exists, and nothing bounds a local scan',
      recovery:
        'Add ticker: or cik: entity scope to the query, drop the text terms and browse by form type (forms: ["10-K"]) and date, or, for a range that reaches 2001, start the range at 2001-01-01.',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: `A sort=relevance search with no date range reaching before 2001 and no base form beside another form's /A asks for an offset above ${MAX_RELEVANCE_OFFSET}, past the deepest page EDGAR full-text search serves`,
      recovery: `Use an offset of ${MAX_RELEVANCE_OFFSET} or less — a page there with limit 100 reaches EDGAR's 10,000-document cap — or narrow the search with a shorter filed_after/filed_before window, a forms filter, or more specific terms so fewer documents match.`,
      retryable: false,
    },
    ...SEC_UPSTREAM_ERRORS,
    EFTS_DEGRADED_ERROR,
  ],

  input: z
    .object({
      query: z
        .union([
          z.literal(''),
          z
            .string()
            .trim()
            .min(1, 'Query cannot be blank')
            .describe(
              'Full-text search query. Supports: exact phrases ("material weakness"), boolean operators (revenue OR income), exclusion (-preliminary), wildcard suffix (account*), entity targeting (one ticker:AAPL or cik:320193 term, never led by - or NOT). Terms are AND\'d by default.',
            ),
        ])
        .optional()
        .describe(
          'Full-text search terms. Omit or pass "" to browse by forms and/or ticker:/cik: scope instead; a date range alone is not a search. Full text covers 2001 onward: an earlier range needs ticker:/cik: scope, or no text terms and a forms filter. ticker: reads tickers as secedgar_company_search does.',
        ),
      forms: z
        .array(z.string())
        .optional()
        .describe(
          'Form types to filter to (e.g. ["10-K", "8-K"]); omit for all. "10-K" also matches 10-K/A. "SC 13D"/"SC 13G" became "SCHEDULE 13D"/"SCHEDULE 13G" on 2024-12-18; list both across that date. Forms 3, 4, 5 index by reporting person, with no trades; secedgar_get_insider_transactions parses Form 4.',
        ),
      filed_after: filingDateField(
        'Only include filings filed on or after this date (YYYY-MM-DD). Use alone or with filed_before; alone, the search runs through today (UTC).',
      ),
      filed_before: filingDateField(
        'Only include filings filed on or before this date (YYYY-MM-DD). Use alone or with filed_after; alone, the search starts at 2001-01-01, or at 1993-01-01 (the archive start) for a date before 2001.',
      ),
      limit: resultsLimit.schema(true),
      offset: z
        .number()
        .int()
        .min(0)
        .max(9999)
        .default(0)
        .describe(
          `Where the page starts; pass next_offset to page on. It counts documents (a filing can recur; max ${MAX_RELEVANCE_OFFSET}) under sort=relevance on a 2001-onward search with no base form beside another form's /A, else this call's filings. The notice says when only narrowing reaches more.`,
        ),
      sort: z
        .enum(['filing_date_desc', 'filing_date_asc', 'relevance'])
        .default('filing_date_desc')
        .describe(
          '"filing_date_desc" (default, newest first), "filing_date_asc", or "relevance" (SEC\'s search score). Date sorts reorder the top 100 hits, so a broad search without ticker:/cik: scope can miss newer filings past them. A no-query browse and pre-2001 rows have no score; there relevance is newest first.',
        ),
    })
    .superRefine(checkFilingDates),
  // This tool's former date spellings, and other spellings in use across tools (#115):
  // company_search names its filing count filing_limit (#212).
  inputAliases: {
    start_date: 'filed_after',
    date_from: 'filed_after',
    end_date: 'filed_before',
    date_to: 'filed_before',
    form_types: 'forms',
    filing_limit: 'limit',
  },

  output: z.object({
    total: z
      .number()
      .describe(
        "Matching filings, one per accession; can exceed the rows returned. A search with terms counts the filings among the full-text documents fetched (100 per request): a lower bound unless total_is_exact. A forms- or entity-only browse from 2001 on gives EDGAR's own count; earlier ranges count rows read.",
      ),
    total_is_exact: z
      .boolean()
      .describe(
        "False when total is a lower bound: a term search's 100-document window missed matches (or a relevance page past offset 0), EDGAR's 10,000 cap was hit, or a pre-2001 archive or text scan hit its cap.",
      ),
    total_documents: z
      .number()
      .optional()
      .describe(
        "EDGAR's count of matching full-text documents, capped at 10,000; a search counts a filing once per matching document, a browse one document per filing. Absent on pure pre-2001 archive paths.",
      ),
    next_offset: z
      .number()
      .optional()
      .describe(
        "The next page's offset, in offset's unit. Absent on the last page or when only narrowing reaches more.",
      ),
    results: z
      .array(
        z
          .object({
            accession_number: z.string().describe('Accession number for secedgar_get_filing.'),
            form: z
              .string()
              .optional()
              .describe('Form type (e.g. "10-K"). Absent when the index has none.'),
            filing_date: z.string().describe('Date the filing was submitted (YYYY-MM-DD).'),
            period_ending: z
              .string()
              .optional()
              .describe(
                'Period the filing reports on (YYYY-MM-DD). Absent for forms without one (proxy statements, ownership reports).',
              ),
            company_name: z
              .string()
              .describe('Filing entity, with ticker/CIK parentheticals stripped.'),
            cik: z.string().describe('Filing entity CIK, zero-padded to 10 digits.'),
            ticker: z
              .string()
              .optional()
              .describe(
                'Primary ticker; the first class for multi-class issuers (BRK-A / BRK-B). Absent for private filers, foreign filers without a US listing, and display names that omit it.',
              ),
            file_description: z
              .string()
              .optional()
              .describe(
                'SEC description of the first-ranked matching document (e.g., "EX-99.1"). Absent when SEC published none.',
              ),
            matched_documents: z
              .array(
                z
                  .object({
                    name: z
                      .string()
                      .describe(
                        'Document filename — pass as secedgar_get_filing document to read it.',
                      ),
                    type: z
                      .string()
                      .optional()
                      .describe(
                        'EDGAR document type (e.g., "EX-99.1"), telling body from exhibit. Absent when the index has none.',
                      ),
                  })
                  .describe('One document of this filing that matched the query.'),
              )
              .optional()
              .describe(
                'Documents of this filing that matched, in rank order; a comma-separated filename column in the dataframe.',
              ),
            items: z
              .array(eightKItemSchema)
              .optional()
              .describe(
                '8-K and 8-K/A rows: items decoded as in secedgar_get_material_events, [] when EDGAR records none; absent on full-index rows. Dataframe: item_codes ("4.02,9.01"), item_labels, item_regime.',
              ),
            sic: z
              .string()
              .optional()
              .describe('SIC industry code. Absent for filers without one.'),
            location: z
              .string()
              .optional()
              .describe('Business location (state or country code). Absent when SEC has none.'),
            source: z
              .enum(['efts', 'submissions', 'full-index'])
              .optional()
              .describe(
                '"efts" (2001+ full-text), "submissions" (pre-2001 entity history), or "full-index" (pre-2001 quarterly index). A range crossing 2001-01-01 mixes sources; total sums its archive rows and the filings of a 100-document full-text window per forms group.',
              ),
          })
          .describe(
            'One matching filing. period_ending, ticker, file_description, matched_documents, sic, and location are absent on pre-2001 archive rows (source submissions or full-index).',
          ),
      )
      .describe('Matching filings.'),
    form_distribution: z
      .record(z.string(), z.number())
      .optional()
      .describe(
        'Filings in hand by form: every row assembled (what a dataframe holds), not only the page shown. Sums to total when every match is in hand with a form.',
      ),
    scan: z
      .object({
        candidates: z.number().describe('Filings the form and date pre-filter selected.'),
        scanned: z.number().describe('Candidates fetched and matched, at most 50 per call.'),
        matched: z.number().describe('Scanned filings whose text satisfied the query.'),
        capped: z
          .boolean()
          .describe(
            'True when candidates exceeded the 50-document cap; unread filings may match, so narrow forms or dates.',
          ),
      })
      .optional()
      .describe(
        "Pre-2001 entity-scoped free-text path only; each candidate's whole accession .txt is read, so a match may sit in an exhibit.",
      ),
    dataset: datasetSchema
      .extend({
        truncated: z
          .boolean()
          .describe(
            'True when matches exist beyond the staged rows: the full-text window was exceeded, or an archive scan hit its cap.',
          ),
      })
      .optional()
      .describe(
        'Dataframe of every filing assembled (the full-text window, or the full pre-2001 match set). Absent when the rows fit inline, canvas is unavailable, or staging failed.',
      ),
  }),

  async handler(input, ctx): Promise<SearchFilingsResult> {
    // Every route below reads this one list, never `input.forms` (#194), and every
    // full-text request takes one of its groups, so a base form beside an /A form keeps
    // both (#286).
    const forms = normalizeFormFilter(input.forms);
    const formGroups = fullTextFormGroups(forms);
    // ...and this applied limit, never the requested one, so a call above the cap answers
    // exactly as the same call at the cap does, the relevance fetch size included (#197).
    const limit = resultsLimit.apply(input.limit, ctx);

    // Browse mode (#79): EFTS accepts a forms-only or entity-scoped request with no
    // full-text term, but rejects one with neither ("Blank search not valid"). Guard
    // the both-absent shape here — checked against the RAW query (before the entity
    // token is stripped), so a bare cik:/ticker: query still passes (it has raw content
    // even though it strips to blank). A date range does not stand alone, and neither
    // does a forms list of blanks.
    if (!input.query?.trim() && !forms) {
      throw ctx.fail(
        'missing_criteria',
        'A full-text query or a forms filter is required — a date range alone is not a valid search.',
      );
    }

    // Date-based routing at the EFTS full-text floor (2001-01-01). EFTS only
    // indexes filings from 2001, so a range reaching earlier is served from the
    // archives — entirely, or (when it also reaches 2001 onward) as the older half
    // of a two-source merge split at the floor (#77, #87). A lone bound is paired
    // first, so it routes exactly as the equivalent explicit pair would (#185).
    const dates = dateWindow(input.filed_after, input.filed_before);
    const split = formGroups.length > 1;
    // EFTS scores by relevance and exposes no sort param. Date sorts over-fetch one
    // 100-document window and reorder client-side; split forms groups also fetch each
    // from 0 because a document offset counts one ranked list (#286). Non-split
    // sort=relevance (including entity-scoped via server-side `ciks`) passes `from`
    // directly up to MAX_RELEVANCE_OFFSET (#308).
    const wideFetch = split || input.sort !== 'relevance';

    // The one path that sends `offset` to EDGAR as `from`, which it refuses past
    // MAX_RELEVANCE_OFFSET whatever the query — fail here before resolving any ticker
    // or sending any SEC request (#214, #308).
    if (
      (!dates || dates.startDate >= EFTS_FULLTEXT_FLOOR) &&
      !wideFetch &&
      input.offset > MAX_RELEVANCE_OFFSET
    ) {
      throw ctx.fail(
        'offset_out_of_range',
        `Offset ${input.offset} is past the deepest sort=relevance page EDGAR full-text search serves, offset ${MAX_RELEVANCE_OFFSET}.`,
        { offset: input.offset, max_offset: MAX_RELEVANCE_OFFSET },
      );
    }

    // Resolve ticker:/cik: entity targeting → stripped query + CIK for the
    // server-side ciks param. Throws typed validation errors on bad tokens (#61).
    // Default to '' so a browse request (undefined query) resolves cleanly.
    const scope = new CallScope(ctx.signal);
    const { query, entityCik, reading } = await resolveEntityTargeting(
      input.query ?? '',
      ctx,
      scope,
    );
    // The scope as effectiveQuery names it on every path: the CIK, and how a ticker spelling
    // EDGAR does not list was read (#235).
    const entityNote = entityCik && `CIK ${entityCik}${reading ? `, ${reading}` : ''}`;

    const hasFreeText = query.trim().length > 0;
    if (dates && dates.startDate < EFTS_FULLTEXT_FLOOR) {
      const { startDate, endDate } = dates;
      const straddles = endDate >= EFTS_FULLTEXT_FLOOR;
      const archiveEnd = straddles ? ARCHIVE_ERA_END : endDate;

      // Free text before 2001 is matched by reading documents, which only an entity
      // scope bounds. Unscoped, the pre-2001 half of the range cannot be served at
      // all — reject rather than answer half a range and call it the answer. Starting
      // at the floor is a way out only for a range that reaches it.
      if (hasFreeText && !entityCik) {
        const ways = straddles
          ? `Add ticker:/cik: entity scope to match those filings by reading them, drop the text terms and browse by form type (forms: ["10-K"]) and date, or start the range at ${EFTS_FULLTEXT_FLOOR}.`
          : 'Add ticker:/cik: entity scope to match those filings by reading them, or drop the text terms and browse by form type (forms: ["10-K"]) and date.';
        throw ctx.fail(
          'pre2001_full_text_unscoped',
          `Full-text search is unavailable before ${EFTS_FULLTEXT_FLOOR} (where the EFTS index starts), so the ${startDate}..${archiveEnd} part of this range has no index to search. ${ways}`,
          straddles
            ? undefined
            : {
                recovery: {
                  hint: 'Add ticker: or cik: entity scope to the query, or drop the text terms and browse by form type (forms: ["10-K"]) and date.',
                },
              },
        );
      }

      let archive: ArchiveRows;
      let scan: ScanSummary | undefined;
      if (entityCik) {
        archive = await collectSubmissionsRows(ctx, scope, {
          entityCik,
          forms,
          startDate,
          endDate: archiveEnd,
        });
        if (hasFreeText) {
          const scanned = await scanFilingText(
            ctx,
            scope,
            sortRows(archive.rows, input.sort),
            parseLocalQuery(query),
          );
          archive = { rows: scanned.rows, scanTruncated: archive.scanTruncated };
          scan = scanned.scan;
        }
      } else {
        // Unscoped + no free text → forms are guaranteed present by the missing_criteria guard.
        archive = await collectFullIndexRows(scope, {
          forms: forms ?? [],
          startDate,
          endDate: archiveEnd,
        });
      }

      const efts = straddles
        ? await fetchEftsRows(scope, {
            query,
            formGroups,
            entityCik,
            startDate: EFTS_FULLTEXT_FLOOR,
            endDate,
          })
        : undefined;

      // `total` counts both eras' filings: the archive side's is exact within what it
      // scanned, and the full-text side's is exact only when its one window held every
      // matching document — EFTS counts documents, never filings (#124).
      const archiveIncomplete = archive.scanTruncated || (scan?.capped ?? false);
      const eftsWindowIncomplete = efts !== undefined && !efts.totalIsExact;

      const formsNote = forms ? `, forms ${forms.join(', ')}` : '';
      const scopeNote = entityNote || 'full-index browse';
      const archiveSource = entityCik
        ? 'the entity submissions history'
        : 'the quarterly EDGAR full-index';
      const scanNote = scan
        ? ` Read ${scan.scanned} of ${scan.candidates} candidate filings for the text terms${scan.capped ? ` (document cap ${DOCUMENT_SCAN_CAP})` : ''}; ${scan.matched} matched. Each read covers the whole accession .txt, so a match may sit in an attached exhibit rather than the body of the requested form.`
        : '';
      // The archive side contributes every row it matched; the full-text side contributes the
      // filings of one document window. When that window is short of the document total,
      // the merged list runs out of full-text rows and drops straight into the archive era —
      // a gap in the middle of the date order that neither offset nor the dataframe reaches,
      // since both address the rows this call assembled.
      const windowNote =
        !efts || !eftsWindowIncomplete
          ? ''
          : efts.windows.length > 1
            ? ` The ${EFTS_FULLTEXT_FLOOR}-onward side contributed the ${efts.rows.length} filings of the first 100-document window of each forms group, ${SPLIT_SEARCH_NOTE} (${windowsCoverage(efts.windows)}), so the merged rows jump from the end of those windows straight to ${ARCHIVE_ERA_END} — search ${EFTS_FULLTEXT_FLOOR} to ${endDate} on its own, one forms group per call, to page through the rest.`
            : ` The ${EFTS_FULLTEXT_FLOOR}-onward side contributed the ${efts.rows.length} filings of one 100-document window of its ${efts.totalDocuments} matching documents, so the merged rows jump from the end of that window straight to ${ARCHIVE_ERA_END} — search ${EFTS_FULLTEXT_FLOOR} to ${endDate} on its own to page through the rest.`;
      const floorNote =
        !entityCik && startDate < EDGAR_ARCHIVE_START
          ? `EDGAR full-index archives start on ${EDGAR_ARCHIVE_START}; dates before ${EDGAR_ARCHIVE_START} were not scanned.`
          : undefined;
      const floorClause = floorNote ? ` ${floorNote}` : '';
      // A capped full-index browse covers only the newest quarters of its range, which
      // the stated dates alone would hide.
      const { quarterCap } = archive;
      const quarterRead = quarterCap
        ? `; quarters read ${quarterCap.read} of ${quarterCap.range}`
        : '';
      const quarterNote = quarterCap
        ? ` The full-index browse read the newest ${FULL_INDEX_QUARTER_SCAN_CAP} of the ${quarterCap.count} quarters in range, ${quarterCap.read}; end the range at ${quarterCap.olderEnd} to read the older ones.`
        : '';

      return await finishAssembledResult(ctx, {
        matched: [...archive.rows, ...(efts?.rows ?? [])],
        totalIsExact: !archiveIncomplete && !eftsWindowIncomplete,
        totalDocuments: efts?.totalDocuments,
        sort: input.sort,
        limit,
        offset: input.offset,
        queryParams: {
          query: hasFreeText ? query : undefined,
          entity_cik: entityCik,
          forms,
          filed_after: startDate,
          filed_before: endDate,
          source: straddles ? 'efts+archive' : entityCik ? 'submissions' : 'full-index',
        },
        effectiveQuery: straddles
          ? `${hasFreeText ? `${query} ` : ''}(split at ${EFTS_FULLTEXT_FLOOR}: ${scopeNote}${formsNote}, ${startDate} to ${endDate}${quarterRead})`
          : `${hasFreeText ? `${query} ` : ''}(pre-2001 archive: ${scopeNote}${formsNote}, ${startDate} to ${endDate}${quarterRead})`,
        coverageNote: straddles
          ? `Merged across the ${EFTS_FULLTEXT_FLOOR} boundary — filings from ${EFTS_FULLTEXT_FLOOR} on come from the full-text index, earlier ones from ${archiveSource}. Read each row's source; the EFTS-only fields (period_ending, ticker, file_description, matched_documents, sic, location) are null on archive rows.${windowNote}${floorClause}${quarterNote}${scanNote}`
          : `Served from ${archiveSource} — full-text search covers 2001-present only.${floorClause}${quarterNote}${scanNote}`,
        floorNote,
        zeroHitCriteria: [
          // The notice is authored Markdown, so the caller's text inside it is escaped.
          ...(hasFreeText ? [`"${escapeMarkdownInline(query)}"`] : []),
          ...(entityCik ? [`CIK ${entityCik}`] : []),
          ...(forms ? [`forms [${escapeMarkdownInline(forms.join(', '))}]`] : []),
          `dates ${startDate} to ${endDate}`,
        ].join(', '),
        scan,
      });
    }

    const fetchFrom = wideFetch ? 0 : input.offset;
    const fetchSize = wideFetch ? 100 : limit;

    const windows = await searchFormGroups(scope, formGroups, {
      query,
      ciks: entityCik ? [entityCik] : undefined,
      startDate: dates?.startDate,
      endDate: dates?.endDate,
      from: fetchFrom,
      size: fetchSize,
    });

    // EFTS scopes by the server-side `ciks` param (set above when entity targeting
    // was used), so no client-side CIK post-filter is involved. A search with terms
    // answers one hit per matching document, so the window collapses to one row per
    // filing and `total` counts those filings — every match when the window held every
    // document, else a lower bound — beside EFTS's own document count (#124). A forms-
    // or entity-only browse matches each filing's primary document alone, so there
    // EFTS's count is the filing count, trusted while the window bears it out with one
    // document per accession. A split search's windows read as one: their matches are
    // disjoint, so their counts sum, and a filing both windows hold collapses to one row,
    // which leaves the browse count untrusted (#286).
    const hits = windowHits(windows, input.sort === 'relevance' && query !== '');
    const totalDocuments = windows.reduce((sum, w) => sum + w.response.hits.total.value, 0);
    const documentsExact = windows.every((w) => w.response.hits.total.relation === 'eq');
    const fetchedDocuments = hits.length;
    const windowComplete = windows.every((w) => windowHoldsEveryMatch(w.response, fetchFrom));
    const collapsed = collapseEftsHits(hits);
    const countsFilings = !query && collapsed.length === fetchedDocuments;
    // Filings of one date keep their rank order (the sort is stable). A split browse has no
    // score to interleave by, so its relevance order is newest first, as one browse's is.
    const rows =
      input.sort === 'relevance' && (query !== '' || !split)
        ? collapsed
        : sortRows(collapsed, input.sort);
    const total = countsFilings ? totalDocuments : rows.length;
    const totalIsExact = countsFilings ? documentsExact : windowComplete;

    // EDGAR pages sort=relevance by document, and the window runs past the page, so a
    // page lists the filings among its own `limit` documents — the window's first rows,
    // since collapsing keeps first-occurrence order. `limit` filings from the whole
    // window would reappear on the next page, `limit` documents on (#124).
    const pageRows = wideFetch
      ? rows.slice(input.offset, input.offset + limit)
      : rows.slice(0, collapseEftsHits(hits.slice(0, limit)).length);
    const results = pageRows.map(toInlineResult);

    // The next page in this path's `offset` unit, named only when that offset returns rows
    // (#259). Under sort=relevance it is a document offset EDGAR serves, short of a total it
    // calls exact — never offset plus the documents fetched, since EDGAR answers up to 100
    // from `from` whatever `size` asks; elsewhere a row of the one window this call sorted.
    // `unreachable` marks matches no offset reaches: past that one window, or past the
    // deepest relevance page EDGAR serves.
    const pageEnd = input.offset + limit;
    const documentsPastPage = !documentsExact || pageEnd < totalDocuments;
    const nextOffset = wideFetch
      ? pageEnd < rows.length
        ? pageEnd
        : undefined
      : documentsPastPage && pageEnd <= MAX_RELEVANCE_OFFSET
        ? pageEnd
        : undefined;
    const unreachable = wideFetch
      ? !windowComplete
      : documentsPastPage && pageEnd > MAX_RELEVANCE_OFFSET;

    // The filings in hand — the rows the dataframe holds. EFTS's own form_filter
    // aggregation counts documents by root form (amendments folded in), so it
    // describes neither these rows nor `total` (#6, #124).
    const formDistribution = buildFormDistribution(rows.map((row) => row.form));

    let dataset:
      | { name: string; row_count: number; expires_at: string; truncated: boolean }
      | undefined;
    const bridge = getCanvasBridge();
    // Materialize the filings already fetched — no additional EFTS calls. Skip when
    // the response fits inline or when there's no canvas.
    if (bridge && rows.length > limit) {
      // Truncated when matches exist beyond the window fetched — the dataframe then
      // holds a sample of the matching filings.
      const truncated = !windowComplete;
      const registered = await bridge.registerDataframe(ctx, {
        rows: rows.map(toCanvasRow),
        sourceTool: 'secedgar_search_filings',
        queryParams: {
          query,
          forms,
          filed_after: dates?.startDate,
          filed_before: dates?.endDate,
          entity_cik: entityCik,
          source: 'efts',
        },
        truncated,
      });
      if (registered) dataset = { ...toDatasetField(registered), truncated };
    }

    ctx.log.info('Filing search completed', {
      query: input.query,
      total,
      totalDocuments,
      resultCount: results.length,
      datasetName: dataset?.name,
    });

    const searched = entityNote
      ? `${query ? `${query} ` : ''}(entity scope: ${entityNote})`
      : query ||
        (forms ? `(browse: forms ${formGroups.flatMap((group) => group ?? []).join(', ')})` : '');
    // A window the caller spelled out is already in their arguments; a filled one is not.
    const effectiveQuery = dates?.filled
      ? `${searched} (filed ${dates.startDate} to ${dates.endDate})`
      : searched;
    ctx.enrich.echo(effectiveQuery);
    const narrowBy = (): string => {
      if (entityCik) return split ? 'dates' : 'forms or dates';
      return split ? 'dates or entity targeting' : 'forms, dates, or entity targeting';
    };

    // EDGAR caps its count at 10,000 and calls it `gte` there: a floor, not the count.
    const documentCount = `${totalDocuments}${documentsExact ? '' : '+'}`;
    if (totalDocuments === 0) {
      // Genuine no-match — EFTS returned zero hits. Echo all active criteria; on the
      // browse path (no query text) lead with the form/entity criteria instead of an
      // empty quoted query. The notice is authored Markdown, so the query and forms are escaped.
      const criteria: string[] = [];
      if (query) criteria.push(`"${escapeMarkdownInline(query)}"`);
      if (entityCik) criteria.push(`entity CIK ${entityCik}`);
      if (forms) criteria.push(`forms [${escapeMarkdownInline(forms.join(', '))}]`);
      if (dates) criteria.push(`dates ${dates.startDate} to ${dates.endDate}`);
      const criteriaText = criteria.length > 0 ? criteria.join(', ') : 'the given criteria';
      ctx.enrich.notice(
        `No filings matched ${criteriaText}. Broaden the query, remove the form filter, or widen the date range.`,
      );
    } else if (results.length === 0 && !wideFetch) {
      // A relevance page past the last match: EDGAR's `from` counts documents, which on
      // a browse are filings.
      ctx.enrich.notice(
        countsFilings
          ? `Offset (${input.offset}) is past the ${total} matching filings — lower it.`
          : `Offset (${input.offset}) is past the ${totalDocuments} matching documents — under sort=relevance offset counts documents, not filings, so lower it.`,
      );
    } else if (results.length === 0) {
      // The offset exceeded the client-side window (wideFetch fetches one 100-document
      // window for date sorts, or one per forms group for split searches). The
      // materialized dataframe holds the same window, so SQL paging reaches no further.
      // Non-split date sorts (with or without entity scope) can switch to sort=relevance
      // for EDGAR-side pagination (#308); a split search pages deeper one forms group per call.
      const deeperPaging = split
        ? `search one forms group per call for EDGAR-side pagination under sort=relevance, or narrow the search with ${narrowBy()}`
        : `switch to sort=relevance for EDGAR-side pagination up to 10,000 matching documents, or narrow the search with ${narrowBy()}`;
      const unit = countsFilings ? 'filings' : 'documents';
      const fetchedWindow = split
        ? `the fetched windows (the first of each forms group, ${SPLIT_SEARCH_NOTE}: ${windowsCoverage(windows)} matching ${unit})`
        : `the fetched window (the first ${fetchedDocuments} of ${documentCount} matching ${unit} — date sorts fetch a single window)`;
      ctx.enrich.notice(
        (windowComplete
          ? `Offset (${input.offset}) exceeds the ${rows.length} matching filings — lower the offset.`
          : `Offset (${input.offset}) exceeds the ${rows.length} filings in ${fetchedWindow}: ${deeperPaging}.`) +
          (dataset ? ` ${dataframeGuidance(dataset)}` : ''),
      );
    } else if (nextOffset !== undefined || unreachable) {
      // `notice` is last-wins across notice/truncated, so the next page, the window
      // boundary, and the dataframe pointer compose into one guidance string (#104).
      const guidance: string[] = [];
      const ofTotal = `${total}${totalIsExact ? '' : '+'} matching filings`;
      const ofDocuments = `${documentCount} matching documents`;
      if (wideFetch) {
        if (nextOffset !== undefined) guidance.push(`Page on with offset ${nextOffset}.`);
        if (unreachable) {
          const reach = split
            ? `search one forms group per call to page deeper under sort=relevance, or narrow with ${narrowBy()}`
            : `switch to sort=relevance to page deeper, or narrow with ${narrowBy()}`;
          const of = countsFilings
            ? `${rows.length} of ${ofTotal}`
            : `${fetchedDocuments} of ${ofDocuments}`;
          const fetched = split
            ? `${of}, from the first window of each forms group, ${SPLIT_SEARCH_NOTE}: ${windowsCoverage(windows)}`
            : `the first ${of}`;
          guidance.push(
            countsFilings
              ? `The rows fetched are ${fetched} — ${reach} to reach the rest.`
              : `total counts the filings among ${fetched} — ${reach} to reach the rest.`,
          );
        }
      } else {
        const fetched = countsFilings
          ? `The rows fetched are the ${rows.length} filings from offset ${input.offset} of ${ofTotal}`
          : `total counts the filings among the ${fetchedDocuments} documents fetched from offset ${input.offset} of ${ofDocuments}`;
        const recur = countsFilings
          ? ''
          : ', which counts documents under sort=relevance, so a filing can recur on the next page';
        // A page from 0 whose window held every match has nothing to qualify about total.
        guidance.push(
          nextOffset === undefined
            ? `${fetched} — EDGAR serves no sort=relevance page past offset ${MAX_RELEVANCE_OFFSET}, so narrow the search with a shorter filed_after/filed_before window, a forms filter, or more specific terms to reach the rest.`
            : windowComplete
              ? `Page on with offset ${nextOffset}${recur}.`
              : `${fetched} — page on with offset ${nextOffset}${recur}.`,
        );
      }
      if (dataset) guidance.push(dataframeGuidance(dataset));
      ctx.enrich.truncated({ shown: results.length, cap: limit, guidance: guidance.join(' ') });
    } else if (dataset) {
      ctx.enrich.notice(dataframeGuidance(dataset));
    }

    return {
      total,
      total_is_exact: totalIsExact,
      total_documents: totalDocuments,
      next_offset: nextOffset,
      results,
      form_distribution: formDistribution,
      dataset,
    };
  },

  format: (result) => {
    // Only the pure pre-2001 archive paths report no document count.
    const exactness = result.total_is_exact
      ? 'exact'
      : result.total_documents === undefined
        ? 'partial — scan cap reached, more may exist'
        : 'lower bound — more may exist beyond what was read';
    const documents =
      result.total_documents === undefined
        ? ''
        : ` — ${result.total_documents}${result.total_documents >= 10_000 ? '+' : ''} matching documents in the full-text index`;
    const lines = [`Found ${result.total} filings (${exactness})${documents}`];
    if (result.next_offset !== undefined) {
      lines.push(`Next offset: ${result.next_offset} — pass as offset to read the next page.`);
    }
    // Names, descriptions, filenames, and locations are SEC text, escaped to read back as written.
    for (const r of result.results) {
      const period = r.period_ending ? ` (period: ${r.period_ending})` : '';
      const desc = r.file_description ? ` — ${escapeMarkdownInline(r.file_description)}` : '';
      const matched = r.matched_documents?.length
        ? ` | matched documents: ${r.matched_documents
            .map((d) => {
              const name = escapeMarkdownInline(d.name);
              return d.type ? `${name} (${escapeMarkdownInline(d.type)})` : name;
            })
            .join(', ')}`
        : '';
      const sic = r.sic ? ` | SIC ${r.sic}` : '';
      const loc = r.location ? ` | ${escapeMarkdownInline(r.location)}` : '';
      const src = r.source ? ` | source: ${r.source}` : '';
      const ident = r.ticker ? `${r.ticker}, CIK ${r.cik}` : `CIK ${r.cik}`;
      lines.push(
        `- ${r.form ?? 'N/A'} ${r.filing_date}${period} — ${escapeMarkdownInline(r.company_name)} (${ident})${sic}${loc}${desc}${matched}${src} [${r.accession_number}]`,
      );
      // An 8-K row's items, nested under it; an empty list is EDGAR recording none.
      if (r.items) {
        if (r.items.length === 0) lines.push('  - no items recorded');
        for (const item of r.items) lines.push(`  - ${eightKItemText(item)}`);
      }
    }
    if (result.form_distribution) {
      const dist = Object.entries(result.form_distribution)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
      lines.push(`\nForm distribution: ${dist}`);
    }
    if (result.scan) {
      const cappedNote = result.scan.capped
        ? `Capped — the remaining ${result.scan.candidates - result.scan.scanned} went unread; narrow the form or date filter to reach them.`
        : 'Not capped — every candidate was read.';
      lines.push(
        `\nPre-2001 text scan: read ${result.scan.scanned} of ${result.scan.candidates} candidate filings, ${result.scan.matched} matched. ${cappedNote} Each read covers the whole accession .txt, so a match may sit in an attached exhibit rather than the body of the requested form.`,
      );
    }
    if (result.dataset) {
      const truncatedNote = result.dataset.truncated
        ? ' (truncated — more matches exist beyond the materialized set)'
        : '';
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${truncatedNote} — query with secedgar_dataframe_query.`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_search_filings` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createSearchFilingsTool(options: LimitClampOptions) {
  return withLimitClamps(searchFilingsTool, [resultsLimit], options);
}
