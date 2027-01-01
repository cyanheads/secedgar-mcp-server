/**
 * @fileoverview The rows of a `secedgar_search_filings` result: one per filing whichever side of
 * 2001 found it, with their order, their inline and dataframe shapes, and the form counts.
 * @module mcp-server/tools/search-rows
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { ScanSummary } from '@/mcp-server/tools/search-archive.js';
import { getCanvasBridge, toDatasetField } from '@/services/canvas-bridge/canvas-bridge.js';
import { cleanDisplayName } from '@/services/edgar/edgar-api-service.js';
import {
  type DecodedEightKItem,
  decodeEightKItem,
  eightKItemColumns,
  isMaterialEventForm,
} from '@/services/edgar/eight-k-items.js';
import type { EftsHit, FilingSource } from '@/services/edgar/types.js';

/**
 * One document of a filing that matched a full-text query. `name` is the filename
 * `secedgar_get_filing` takes as `document`; `type` is EDGAR's document type
 * (`10-K`, `EX-99.1`), which tells the body from an exhibit.
 */
type MatchedDocument = { name: string; type?: string | undefined };
type Party = { name?: string; cik?: string; ticker?: string };
const PARTY_PREVIEW = 5;

/** A missing name or CIK leaves its own slot empty. Prefer the CIK EDGAR
 * embeds in the display name if one array skipped an entry. */
function otherParties({
  display_names: names = [],
  ciks = [],
}: EftsHit['_source']): Party[] | null {
  if (names.length <= 1 && ciks.length <= 1) return null;
  const parties: Party[] = [];
  const seen = new Set<string>();
  if (ciks[0]) seen.add(ciks[0]);
  for (let i = 1; i < names.length; i++) {
    const display = names[i] ?? '';
    const name = cleanDisplayName(display);
    const ticker = extractTicker(display);
    const cik = display.match(/\(CIK\s*(\d+)\)/i)?.[1] ?? ciks[i];
    if (cik) seen.add(cik);
    if (name || cik || ticker)
      parties.push({ ...(name && { name }), ...(cik && { cik }), ...(ticker && { ticker }) });
  }
  for (const cik of ciks) {
    if (cik && !seen.has(cik)) parties.push({ cik });
  }
  return parties.length ? parties : null;
}

/**
 * Canonical, fully-keyed row for one filing — one shape across all three
 * sources (efts, submissions, full-index) so the canvas schema is stable and a
 * `source` column is always present. Absent fields are `null`; the inline
 * result mapper drops nulls to `undefined` for the optional output fields.
 * `items` is an 8-K or 8-K/A row's decoded items (`[]` when EDGAR records none),
 * and `null` on every other form and on full-index rows, whose index has none (#277).
 */
export type SearchRow = {
  accession_number: string;
  form: string | null;
  filing_date: string;
  period_ending: string | null;
  company_name: string;
  cik: string | null;
  ticker: string | null;
  file_description: string | null;
  matched_documents: MatchedDocument[] | null;
  other_parties: Party[] | null;
  items: DecodedEightKItem[] | null;
  sic: string | null;
  location: string | null;
  source: FilingSource;
};

/**
 * The tool's domain return shape — shared by the EFTS and archive-backed paths.
 * Optionals carry an explicit `| undefined` to match `z.infer` of the output
 * schema under `exactOptionalPropertyTypes` (the EFTS mapping emits present-but-
 * undefined optional fields).
 */
export type SearchFilingsResult = {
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
    other_parties?: Party[] | undefined;
    other_party_count?: number | undefined;
    items?: DecodedEightKItem[] | undefined;
    sic?: string | undefined;
    location?: string | undefined;
    source?: FilingSource | undefined;
  }>;
  form_distribution?: Record<string, number> | undefined;
  scan?: ScanSummary | undefined;
  dataset?: { name: string; row_count: number; expires_at: string; truncated: boolean } | undefined;
};

/** One identity for the filing collapse and for counting filings in a document page. */
export function hitAccession(hit: EftsHit): string {
  return hit._source.adsh || hit._id.split(':', 1)[0] || hit._id;
}

/**
 * Collapse full-text hits into one row per filing, in first-occurrence order. EFTS
 * answers one hit per matching document (`_id` is `<accession>:<filename>`), so a
 * filing whose body and exhibits both match arrives several times. A row takes its
 * first-ranked hit's fields — the filing-level ones agree across a filing's hits —
 * and lists every matching document in rank order (#124). Every hit of an 8-K carries
 * the filing's `items`, an exhibit's too, decoded on 8-K rows alone (#277).
 */
export function collapseEftsHits(hits: EftsHit[]): SearchRow[] {
  const rows = new Map<string, SearchRow>();
  for (const hit of hits) {
    const [, filename] = hit._id.split(':');
    const accession = hitAccession(hit);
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
      other_parties: otherParties(hit._source),
      items:
        form && isMaterialEventForm(form) ? (hit._source.items ?? []).map(decodeEightKItem) : null,
      sic: hit._source.sics?.[0] ?? null,
      location: hit._source.biz_locations?.[0] ?? null,
      source: 'efts',
    });
  }
  return [...rows.values()];
}

/** Map a fully-keyed {@link SearchRow} to an inline output row (nulls → omitted optionals). */
function toInlineResult(row: SearchRow, staged: boolean): SearchFilingsResult['results'][number] {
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
    ...(row.other_parties && {
      other_parties: staged ? row.other_parties.slice(0, PARTY_PREVIEW) : row.other_parties,
      other_party_count: row.other_parties.length,
    }),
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
  const { items, other_parties: parties, ...fields } = row;
  // JSON arrays preserve commas in names and nulls at the same position in each column.
  const column = (key: keyof Party) =>
    parties ? JSON.stringify(parties.map((party) => party[key])) : null;
  return {
    ...fields,
    other_party_count: parties?.length ?? null,
    other_party_names: column('name'),
    other_party_ciks: column('cik'),
    other_party_tickers: column('ticker'),
    matched_documents: row.matched_documents?.length
      ? row.matched_documents.map((doc) => doc.name).join(',')
      : null,
    ...(items
      ? eightKItemColumns(items)
      : { item_codes: null, item_labels: null, item_regime: null }),
  };
}

/** Only a successful registration makes it safe to show a party preview (#415). */
export async function searchPage(
  ctx: Context,
  rows: SearchRow[],
  page: SearchRow[],
  limit: number,
  truncated: boolean,
  queryParams: Record<string, unknown>,
) {
  const bridge = getCanvasBridge();
  let dataset: SearchFilingsResult['dataset'];
  if (
    bridge &&
    (rows.length > limit || page.some((row) => (row.other_parties?.length ?? 0) > PARTY_PREVIEW))
  ) {
    const registered = await bridge.registerDataframe(ctx, {
      rows: rows.map(toCanvasRow),
      sourceTool: 'secedgar_search_filings',
      queryParams,
      truncated,
      typeWhenAllNull: { other_party_count: 'BIGINT' },
    });
    if (registered) dataset = { ...toDatasetField(registered), truncated };
  }
  return { results: page.map((row) => toInlineResult(row, !!dataset)), dataset };
}

/**
 * True when a filing's form matches a requested form, counting amendments
 * (requested "10-K" matches "10-K" and "10-K/A"), mirroring EFTS forms
 * semantics so the archive-backed arms honor the same forms contract as the
 * post-2001 full-text path. `requestedForms` arrives normalized (uppercase,
 * trimmed, no blanks — `normalizeFormFilter`).
 */
export function formMatches(filingForm: string, requestedForms: string[]): boolean {
  const f = filingForm.toUpperCase();
  return requestedForms.some((r) => f === r || f.startsWith(`${r}/`));
}

/** Count filings by form, dropping the field when nothing carried a form. */
export function buildFormDistribution(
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

/**
 * Order rows for the inline window. The archives carry no relevance score, so
 * relevance collapses to date-descending; only an explicit ascending request
 * reorders. Also picks which end of a candidate list the scan cap keeps.
 */
export function sortRows(
  rows: SearchRow[],
  sort: 'filing_date_desc' | 'filing_date_asc' | 'relevance',
): SearchRow[] {
  return [...rows].sort((a, b) =>
    sort === 'filing_date_asc'
      ? a.filing_date.localeCompare(b.filing_date)
      : b.filing_date.localeCompare(a.filing_date),
  );
}
