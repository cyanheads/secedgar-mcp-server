/**
 * @fileoverview The side of `secedgar_search_filings` EDGAR full-text search does not index,
 * filings before 2001: a company's submissions history, the quarterly full index for every filer,
 * and the scan that reads a company's filings for the query's text.
 * @module mcp-server/tools/search-archive
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound } from '@cyanheads/mcp-ts-core/errors';
import { readFilerFeed } from '@/mcp-server/tools/resolve-filer.js';
import { EFTS_FULLTEXT_FLOOR } from '@/mcp-server/tools/search-full-text.js';
import { formMatches, type SearchRow } from '@/mcp-server/tools/search-rows.js';
import type { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService, quartersInRange } from '@/services/edgar/edgar-api-service.js';
import {
  decodeEightKItem,
  isMaterialEventForm,
  parseEightKItems,
} from '@/services/edgar/eight-k-items.js';
import { filingToExtract } from '@/services/edgar/filing-to-text.js';
import { SubmissionsArchiveWalk } from '@/services/edgar/submissions-archive.js';
import type { FilingsRecent } from '@/services/edgar/types.js';

/** Last day the archive arms serve when a range is split at {@link EFTS_FULLTEXT_FLOOR}. */
export const ARCHIVE_ERA_END = '2000-12-31';

/** First day of EDGAR's archives — where a lone pre-2001 `filed_before` starts. */
export const EDGAR_ARCHIVE_START = '1993-01-01';

/**
 * Cap on quarterly full-index files fetched in one unscoped pre-2001 browse.
 * Each `master.idx` is a multi-MB whole-quarter download and is not
 * form-filterable server-side, so this arm is the heaviest — the cap bounds it
 * hard. When older quarters go unscanned, `effectiveQuery` and the notice name the
 * quarters read and `total_is_exact` / `dataset.truncated` turn false / true.
 */
export const FULL_INDEX_QUARTER_SCAN_CAP = 8;

/**
 * Cap on filing documents fetched in one pre-2001 local text scan. The cost is
 * SEC's rate limit, not the work: a document fetches in ~47ms and converts in
 * ~16ms, so at `EDGAR_RATE_LIMIT_RPS` (default 10) a full 50-document scan is
 * ~5s of throttling and little else. `scan.capped` discloses when candidates
 * were left unscanned (#87).
 */
export const DOCUMENT_SCAN_CAP = 50;

/**
 * Rows from one archive-backed collector, plus whether its page/quarter cap bound
 * before the requested range was exhausted (which makes the row count a lower bound).
 * `quarterCap` is the full-index arm's account of a bound cap: the quarters it read
 * and the range end that reaches the next older ones.
 */
export type ArchiveRows = {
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
export type ScanSummary = { candidates: number; scanned: number; matched: number; capped: boolean };

/**
 * Pre-2001 entity-scoped rows: the CIK's full submissions history (the `recent`
 * window plus the `filings.files[]` archive pages reused from #78) filtered by
 * form + date, read through the shared archive walk (`SubmissionsArchiveWalk`,
 * newest-first, page cap included). Rows are tagged `source: 'submissions'`; the EFTS-only fields
 * (period_ending, ticker, file_description, matched_documents, sic, location) are left
 * null for a uniform archive-row shape. An 8-K row's items come from the feed's own
 * `items` column, which carries pre-2001 codes too (#277).
 */
export async function collectSubmissionsRows(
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

  // A `cik:` token is only checked for its shape, so a filing agent's CIK reaches the feed.
  // Resolved first, it tells one of those from a registrant whose feed SEC fails to serve (#93).
  const [registrant] = [await api.resolveCik(args.entityCik, scope)].flat();
  const submissions = await readFilerFeed(api, { ...registrant, cik: args.entityCik }, scope);
  if (!submissions) {
    throw notFound(
      `No EDGAR filer found for CIK ${args.entityCik}. If this looks like an accession-number prefix, it's the filing agent, not the issuer — use secedgar_company_search to find the company.`,
      { reason: 'entity_not_found', ...ctx.recoveryFor('entity_not_found') },
    );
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
        other_parties: null,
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
export async function collectFullIndexRows(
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
        other_parties: null,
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
export async function scanFilingText(
  ctx: Context,
  scope: CallScope,
  candidates: SearchRow[],
  matches: (text: string) => boolean,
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
      return matches(filingToExtract(text)) ? row : null;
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
