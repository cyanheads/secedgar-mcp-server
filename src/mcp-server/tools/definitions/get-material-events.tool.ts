/**
 * @fileoverview A company's 8-K filing history with item codes decoded and
 * filterable — the only surface that can scope material events by what the event
 * actually was (earnings, officer departure, non-reliance) rather than by form.
 * @module mcp-server/tools/definitions/get-material-events
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import { checkFilingDates, filingDateField } from '@/mcp-server/tools/filing-dates.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { readFilerFeed } from '@/mcp-server/tools/resolve-filer.js';
import { resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
import { SEC_UPSTREAM_ERRORS } from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService, suggestCompanies } from '@/services/edgar/edgar-api-service.js';
import {
  counterpartItems,
  type DecodedEightKItem,
  decodeEightKItem,
  EIGHT_K_ITEM_CODES,
  EIGHT_K_RENUMBERING_DATE,
  eightKItemColumns,
  isMaterialEventForm,
  parseEightKItems,
} from '@/services/edgar/eight-k-items.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import { SubmissionsArchiveWalk } from '@/services/edgar/submissions-archive.js';
import type { FilingsRecent } from '@/services/edgar/types.js';

/**
 * One decoded 8-K item, the object this tool's filings and `secedgar_search_filings`'
 * 8-K rows both carry (#277).
 */
export const eightKItemSchema = z
  .object({
    code: z.string().describe('Item code exactly as EDGAR reported it.'),
    label: z
      .string()
      .optional()
      .describe('Form 8-K item title; absent for a code neither regime defines.'),
    regime: z
      .enum(['current', 'legacy'])
      .optional()
      .describe(
        `"current" (dotted, since ${EIGHT_K_RENUMBERING_DATE}) or "legacy" (single integer, before). Absent for an unrecognized code.`,
      ),
  })
  .describe('One reported 8-K item.');

/** One decoded item as `format()` lists it, in both tools that return items. */
export function eightKItemText(item: DecodedEightKItem): string {
  return `${escapeMarkdownInline(item.code)} ${item.label ?? '(code not in the Form 8-K item list)'} [${item.regime ?? 'unrecognized numbering'}]`;
}

/** One 8-K filing with its item codes decoded. */
interface EventRow {
  accession_number: string;
  description: string | undefined;
  filing_date: string;
  form: string;
  item_codes: string[];
  items: DecodedEightKItem[];
  primary_document: string | undefined;
  report_date: string | undefined;
}

/** Form 6-K and its amendments: a foreign private issuer's current report, filed in place of 8-K. */
function isSixKForm(form: string): boolean {
  const upper = form.toUpperCase();
  return upper === '6-K' || upper.startsWith('6-K/');
}

/** The Form 6-K rows a call read inside its window, for the zero-8-K notice (#274). */
interface SixKTally {
  count: number;
  newest: string | undefined;
}

/**
 * The notice for a scan that found no 8-K, by how far it reached (#274): the whole
 * history back to the first filing, a window read in full, or a scan the archive page
 * cap cut short, which keeps its depth sentence. When the rows read hold Form 6-K
 * reports, it names them and a `secedgar_search_filings` call listing them, as a code
 * span (#220); otherwise it points to `secedgar_company_search`, and only a window
 * read in full is told to widen. The call carries the window the caller set, which the
 * count also kept to. `name` arrives escaped for Markdown.
 */
function noEightKNotice(args: {
  name: string;
  cik: string;
  filedAfter: string | undefined;
  filedBefore: string | undefined;
  windowText: string;
  historyScannedThrough: string | undefined;
  depthNote: string;
  sixK: SixKTally;
}): string {
  const { name, depthNote, sixK } = args;
  const hasWindow = Boolean(args.filedAfter || args.filedBefore);
  if (!hasWindow && !args.historyScannedThrough) return `${name} has no filings on EDGAR.`;
  const opening = depthNote
    ? `${name} filed no 8-K ${args.windowText}${hasWindow ? ' as far back as the scan reached' : ''}.${depthNote}`
    : hasWindow
      ? `${name} filed no 8-K ${args.windowText}.`
      : `${name} filed no 8-K in its EDGAR history, read back to its first filing on ${args.historyScannedThrough}.`;
  if (sixK.count === 0) {
    return `${opening} ${hasWindow && !depthNote ? 'Widen the date range, or list' : 'List'} every form type with secedgar_company_search.`;
  }
  const where = depthNote
    ? 'in the filings read'
    : hasWindow
      ? 'in that window'
      : 'in that history';
  const reports =
    sixK.count === 1
      ? `1 Form 6-K report ${where}, on ${sixK.newest}; list it`
      : `${sixK.count} Form 6-K reports ${where}, the newest on ${sixK.newest}; list them`;
  const call = {
    query: `cik:${args.cik}`,
    forms: ['6-K'],
    ...(args.filedAfter && { filed_after: args.filedAfter }),
    ...(args.filedBefore && { filed_before: args.filedBefore }),
  };
  return `${opening} It filed ${reports} with secedgar_search_filings ${markdown().inlineCode(JSON.stringify(call)).build()}.`;
}

/** Zip a submissions parallel-array block into 8-K rows with items decoded. */
function zipEightKs(block: FilingsRecent): EventRow[] {
  const rows: EventRow[] = [];
  for (let i = 0; i < block.accessionNumber.length; i++) {
    const form = block.form[i] ?? '';
    if (!isMaterialEventForm(form)) continue;
    const codes = parseEightKItems(block.items?.[i]);
    rows.push({
      accession_number: block.accessionNumber[i] ?? '',
      form,
      filing_date: block.filingDate[i] ?? '',
      report_date: block.reportDate[i] || undefined,
      primary_document: block.primaryDocument[i] || undefined,
      description: block.primaryDocDescription[i] || undefined,
      item_codes: codes,
      items: codes.map(decodeEightKItem),
    });
  }
  return rows;
}

/**
 * The filings an items filter passes over that report the same event under its number in the other
 * numbering, as a sentence with a leading space, or empty: SEC renumbered every item at once, so
 * `2.02` never matches a results announcement filed as item `12`.
 */
function renumberedNote(filter: readonly string[] | undefined, passedOver: EventRow[]): string {
  const counterparts = new Set(filter?.flatMap(counterpartItems));
  const codes = [...counterparts].filter((code) =>
    passedOver.some((row) => row.item_codes.includes(code)),
  );
  if (codes.length === 0) return '';
  const count = passedOver.filter((row) => row.item_codes.some((c) => codes.includes(c))).length;
  const add = codes.map((code) => `"${code}"`).join(', ');
  return ` ${count} more of the 8-Ks scanned ${count === 1 ? 'reports' : 'report'} the same kind of event under its number across the ${EIGHT_K_RENUMBERING_DATE} renumbering; add ${add} to items to include ${count === 1 ? 'it' : 'them'}.`;
}

/** `limit`: the inline list holds at most 100 filings (#197). */
const eventsLimit = limitClamp({
  tool: 'secedgar_get_material_events',
  field: 'limit',
  min: 1,
  cap: 100,
  bound: 1000,
  shape: (n) => n.default(20),
  description:
    'Filings returned inline, newest first. Every scanned filing that passes the filter is materialized as a dataframe when there are more than this and a canvas is available. Default 20.',
});

export const getMaterialEventsTool = tool('secedgar_get_material_events', {
  title: 'Get Material Events',
  description:
    "Retrieve a company's 8-K filings with their item codes decoded, optionally filtered to specific items: 1.01 material agreements, 2.02 results of operations, 4.02 non-reliance on previously issued financials, 5.02 officer and director changes. Read an 8-K with secedgar_get_filing; its press release is usually an EX-99 exhibit, not the primary document. This tool reads one company; secedgar_search_filings returns each 8-K's decoded items across companies, so a cross-company item screen filters its dataframe on item_codes. Without a date window the scan reads back only as far as it needs to fill limit, so pass one to cover a longer span. When the scan reads more matches than limit, all of them are staged as df_<id> — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'No company matches the query',
      recovery:
        'Use a ticker symbol or 10-digit CIK for an exact match, or find the company with secedgar_company_search.',
    },
    {
      reason: 'ambiguous_company',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The company input resolves to multiple entities and the target is ambiguous',
      recovery: 'Use a ticker symbol or 10-digit CIK from the matches list for an exact match.',
    },
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z
    .object({
      company: z
        .string()
        .trim()
        .min(1, 'Company cannot be blank')
        .describe(
          'Company ticker symbol (e.g. "AAPL"), name (e.g. "Apple"), or CIK number (e.g. "320193"). Ticker is the exact lookup; name search matches current and former names.',
        ),
      items: z
        .array(z.enum(EIGHT_K_ITEM_CODES))
        .max(20)
        .optional()
        .describe(
          'Item codes; a filing matches when it reports any. Omit for every 8-K. Codes are dotted ("2.02") from 2004-08-23 and bare integers ("12") before, with no overlap, so pair them ("2.02", "12") for a window spanning the change. Decode table: the secedgar://filing-types resource.',
        ),
      filed_after: filingDateField(
        'Only include filings filed on or after this date (YYYY-MM-DD). A date filter routes the scan into the older submissions archive pages, so it reaches 8-K filings that predate the recent window (the last year or 1,000 filings of every form, whichever holds more).',
      ),
      filed_before: filingDateField(
        'Only include filings filed on or before this date (YYYY-MM-DD). Use alone or with filed_after; together they bound the archive-page scan.',
      ),
      limit: eventsLimit.schema(true),
    })
    .superRefine(checkFilingDates),
  // Other spellings of the company and filing-date parameters in use across tools (#115),
  // and company_search's name for its filing count (#212).
  inputAliases: {
    ticker: 'company',
    cik: 'company',
    ticker_or_cik: 'company',
    start_date: 'filed_after',
    date_from: 'filed_after',
    end_date: 'filed_before',
    date_to: 'filed_before',
    filing_limit: 'limit',
  },

  output: z.object({
    cik: z.string().describe('Resolved CIK, zero-padded to 10 digits.'),
    company_name: z.string().describe('SEC-conformed company name.'),
    items_filter: z
      .array(z.string())
      .optional()
      .describe('The item codes filtered on, echoed. Absent when no filter was applied.'),
    total_matched: z
      .number()
      .describe('Filings matching every filter across the scan; can exceed limit.'),
    total_8k_scanned: z
      .number()
      .describe('8-K filings in the date window before the items filter; compare total_matched.'),
    item_distribution: z
      .record(z.string(), z.number())
      .describe(
        'Scanned 8-K filings per item code, before the items filter. Empty when none were scanned.',
      ),
    history_scanned_through: z
      .string()
      .optional()
      .describe(
        'Oldest filing date the scan examined (YYYY-MM-DD). Absent when nothing was scanned.',
      ),
    older_filings_unexamined: z
      .boolean()
      .optional()
      .describe(
        'Present with history_scanned_through: true when older filings in the requested range went unexamined; false when none did.',
      ),
    filings: z
      .array(
        z
          .object({
            accession_number: z
              .string()
              .describe('Accession number, dash format, for secedgar_get_filing.'),
            form: z.string().describe('Form type — "8-K", or "8-K/A" for an amendment.'),
            filing_date: z.string().describe('Date the filing was submitted (YYYY-MM-DD).'),
            report_date: z
              .string()
              .optional()
              .describe(
                'Date of the reported event (YYYY-MM-DD), usually before filing_date. Absent when SEC records none.',
              ),
            primary_document: z
              .string()
              .optional()
              .describe(
                'Primary document filename for secedgar_get_filing; press releases are usually EX-99 exhibits. Absent on older filings, which resolve from the accession number alone.',
              ),
            description: z
              .string()
              .optional()
              .describe('SEC-provided filing description. Absent when SEC published none.'),
            items: z
              .array(eightKItemSchema)
              .describe(
                'Items this filing reports, decoded. Empty when EDGAR records none (some older filings).',
              ),
          })
          .describe('One 8-K filing.'),
      )
      .describe('Matching filings, newest first, capped at limit.'),
    dataset: datasetSchema
      .extend({
        truncated: z
          .boolean()
          .describe(
            'True when archive pages in range went unread (the page cap, or an undated scan stopping at limit), so older matches may exist; pass filed_after / filed_before to reach them.',
          ),
      })
      .optional()
      .describe(
        "Dataframe of every scanned 8-K passing the filter; item_codes is comma-separated (unnest(string_split(item_codes, ','))). Absent when the result fits inline, canvas is unavailable, or staging failed.",
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Why nothing matched (no 8-K in range, with any 6-K reports read; or an items filter excluding everything); when the 10-page archive cap left pages in range unread, how far the scan reached and a filed_before window going further.',
      ),
    truncated: z.boolean().optional().describe('True when the inline filings list was capped.'),
    shown: z.number().optional().describe('Number of filings shown inline.'),
    cap: z.number().optional().describe('The limit cap applied.'),
    resolvedAs: resolvedAsField,
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  async handler(input, ctx) {
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);
    const resolved = await api.resolveCik(input.company, scope);

    if (Array.isArray(resolved)) {
      if (resolved.length === 0) {
        const suggestions = suggestCompanies(input.company, await api.getAllEntries(scope));
        const suggestionNote =
          suggestions.length > 0
            ? ` Near matches: ${suggestions.map((s) => `${s.name ?? s.cik}${s.ticker ? ` (${s.ticker})` : ''}`).join(', ')}.`
            : '';
        const listingNote = nonUsListingNote(input.company.trim());
        throw ctx.fail(
          'no_match',
          `No company found for '${input.company}'.${suggestionNote}${listingNote ? ` ${listingNote}` : ''}`,
          suggestions.length > 0 ? { suggestions } : {},
        );
      }
      if (resolved.length > 1) {
        const { list, showing, data } = ambiguousMatches(resolved);
        throw ctx.fail(
          'ambiguous_company',
          `'${input.company}' matches multiple companies: ${list}. Retry with one of these tickers or 10-digit CIKs.${showing}`,
          data,
        );
      }
    }

    const match = Array.isArray(resolved) ? resolved[0] : resolved;
    if (!match) {
      throw ctx.fail('no_match', `No company found for '${input.company}'.`);
    }
    if (match.reading) ctx.enrich({ resolvedAs: match.reading });

    const submissions = await readFilerFeed(api, match, scope);
    if (!submissions) throw ctx.fail('no_match', `No company found for '${input.company}'.`);

    // Every read of the limit takes the applied value, so a call above the cap answers
    // exactly as the same call at the cap does, archive walk included (#197).
    const limit = eventsLimit.apply(input.limit, ctx);
    const filedAfter = input.filed_after || undefined;
    const filedBefore = input.filed_before || undefined;
    const hasDateFilter = Boolean(filedAfter || filedBefore);
    const itemsFilter = input.items?.length ? input.items : undefined;
    const inWindow = (date: string) =>
      (!filedAfter || date >= filedAfter) && (!filedBefore || date <= filedBefore);
    const eightKsInWindow = (block: FilingsRecent) =>
      zipEightKs(block).filter((row) => inWindow(row.filing_date));

    const passesItems = (row: EventRow) =>
      !itemsFilter || row.item_codes.some((code) => itemsFilter.includes(code));

    // A foreign private issuer files 6-K where a domestic one files 8-K, so the zero-8-K
    // notice names the 6-Ks of every block this call reads, at no added request (#274).
    const sixK: SixKTally = { count: 0, newest: undefined };
    const tallySixKs = (block: FilingsRecent) => {
      block.form.forEach((form, i) => {
        const date = block.filingDate[i] ?? '';
        if (!isSixKForm(form) || !inWindow(date)) return;
        sixK.count++;
        if (!sixK.newest || date > sixK.newest) sixK.newest = date;
      });
    };

    const scanned: EventRow[] = eightKsInWindow(submissions.filings.recent);
    tallySixKs(submissions.filings.recent);

    // Page into the older archive when the caller targets a date range that may
    // predate the recent window, or when that window under-fills the inline list.
    // A date window reads every page overlapping it, up to the cap; the under-fill
    // walk stops on the page that fills `limit` with rows passing the items filter,
    // since an undated call asks for the newest `limit` and nothing older (#134).
    // Entry counts the same filtered rows as the stop test, so recent 8-Ks the
    // filter rejects never stand in for matches (#139).
    const walk = new SubmissionsArchiveWalk(
      api,
      submissions,
      { filedAfter, filedBefore, order: 'newest-first' },
      scope,
    );
    let matchedSoFar = scanned.filter(passesItems).length;
    if (hasDateFilter || matchedSoFar < limit) {
      for await (const { block } of walk) {
        const rows = eightKsInWindow(block);
        tallySixKs(block);
        scanned.push(...rows);
        matchedSoFar += rows.filter(passesItems).length;
        if (!hasDateFilter && matchedSoFar >= limit) break;
      }
    }
    // Oldest date reached — the deepest archive page read, else the recent window's tail.
    const historyScannedThrough =
      walk.scannedThrough ?? submissions.filings.recent.filingDate.at(-1);
    // Window-aware: true only when selected pages overlapping the range went unread (#300).
    const olderFilingsUnexamined =
      historyScannedThrough === undefined ? undefined : walk.olderPagesUnread;
    const archiveTruncated = walk.truncated;

    scanned.sort((a, b) => b.filing_date.localeCompare(a.filing_date));

    const itemDistribution: Record<string, number> = {};
    for (const row of scanned) {
      for (const code of row.item_codes) {
        itemDistribution[code] = (itemDistribution[code] ?? 0) + 1;
      }
    }

    const matched = scanned.filter(passesItems);

    let dataset:
      | { name: string; row_count: number; expires_at: string; truncated: boolean }
      | undefined;
    const bridge = getCanvasBridge();
    if (bridge && matched.length > limit) {
      const registered = await bridge.registerDataframe(ctx, {
        rows: matched.map((row) => ({
          cik: match.cik,
          company_name: submissions.name,
          accession_number: row.accession_number,
          form: row.form,
          filing_date: row.filing_date,
          report_date: row.report_date ?? null,
          primary_document: row.primary_document,
          description: row.description ?? null,
          ...eightKItemColumns(row.items),
        })),
        sourceTool: 'secedgar_get_material_events',
        queryParams: {
          cik: match.cik,
          items: input.items,
          filed_after: filedAfter,
          filed_before: filedBefore,
        },
        truncated: archiveTruncated,
      });
      if (registered) dataset = { ...toDatasetField(registered), truncated: archiveTruncated };
    }

    const windowText =
      filedAfter && filedBefore
        ? `between ${filedAfter} and ${filedBefore}`
        : filedAfter
          ? `on or after ${filedAfter}`
          : filedBefore
            ? `on or before ${filedBefore}`
            : 'in the scanned history';

    // Whenever the 10-page archive cap ends the walk with selected pages unread (at any
    // match count, without firing on undated early stops below the cap), say how far the
    // scan reached and how to go further (#300). `ctx.enrich.notice` is last-wins, so it
    // rides on the zero-hit and inline-truncation notices alike. The walk runs newest
    // first, so only an earlier upper bound reaches older filings.
    const depthNote = walk.hitScanCap
      ? ` The archive scan stopped after ${walk.pagesRead} pages, at filings from ${historyScannedThrough}; ${
          hasDateFilter
            ? `narrow the window with filed_before=${historyScannedThrough} to reach older ones.`
            : `pass filed_before=${historyScannedThrough}, or a filed_after / filed_before window, to reach older 8-K filings.`
        }`
      : '';

    const numberingNote = renumberedNote(
      itemsFilter,
      scanned.filter((row) => !passesItems(row)),
    );

    if (scanned.length === 0) {
      // Cut short by the cap, the empty result covers only the span scanned, and a
      // wider range would reach nothing further — the depth sentence names the lever.
      // Undated and not cut short, the walk read every page: the scan reached the first
      // filing, so nothing wider exists to try (#274).
      // The notice is authored Markdown, so SEC's entity name inside it is escaped.
      ctx.enrich.notice(
        noEightKNotice({
          name: escapeMarkdownInline(submissions.name),
          cik: match.cik,
          filedAfter,
          filedBefore,
          windowText,
          historyScannedThrough,
          depthNote,
          sixK,
        }),
      );
    } else if (matched.length === 0) {
      const present = Object.keys(itemDistribution).sort().join(', ');
      ctx.enrich.notice(
        `${scanned.length} 8-K filings found ${windowText}, none reporting items [${(itemsFilter ?? []).join(', ')}]. Items actually reported in this window: ${present}. Filings before ${EIGHT_K_RENUMBERING_DATE} use single-integer item codes, so a dotted filter never matches them.${numberingNote}${depthNote}`,
      );
    } else if (matched.length > limit) {
      const guidance = dataset
        ? dataframeGuidance(dataset)
        : 'Narrow the date range or the items filter to see the rest.';
      ctx.enrich.truncated({
        shown: limit,
        cap: limit,
        guidance: `${guidance}${depthNote}${numberingNote}`,
      });
    } else if (depthNote || numberingNote) {
      ctx.enrich.notice(`${depthNote}${numberingNote}`.trimStart());
    }

    ctx.log.info('Material events retrieved', {
      cik: match.cik,
      scanned: scanned.length,
      matched: matched.length,
      items: input.items,
      datasetName: dataset?.name,
    });

    return {
      cik: match.cik,
      company_name: submissions.name,
      items_filter: itemsFilter ? [...itemsFilter] : undefined,
      total_matched: matched.length,
      total_8k_scanned: scanned.length,
      item_distribution: itemDistribution,
      history_scanned_through: historyScannedThrough,
      older_filings_unexamined: olderFilingsUnexamined,
      filings: matched.slice(0, limit),
      dataset,
    };
  },

  format: (result) => {
    const filterText = result.items_filter?.length
      ? ` | items [${result.items_filter.join(', ')}]`
      : '';
    // SEC's entity name and filing descriptions render through escapeMarkdownInline, so
    // content[] reads back the structuredContent value as text (#221).
    const lines = [
      `**8-K material events** — ${escapeMarkdownInline(result.company_name)} (CIK ${result.cik})${filterText}`,
      `${result.total_matched} matching of ${result.total_8k_scanned} 8-K filings scanned; showing ${result.filings.length}`,
    ];

    for (const f of result.filings) {
      const reported = f.report_date ? ` (event: ${f.report_date})` : '';
      const desc = f.description ? ` — ${escapeMarkdownInline(f.description)}` : '';
      const doc = f.primary_document ? ` — ${f.primary_document}` : '';
      lines.push('');
      lines.push(`**${f.form} ${f.filing_date}**${reported}${desc}${doc} [${f.accession_number}]`);
      if (f.items.length === 0) {
        lines.push('- no items recorded');
      }
      for (const item of f.items) {
        lines.push(`- ${eightKItemText(item)}`);
      }
    }

    const dist = Object.entries(result.item_distribution)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, count]) => `${code}: ${count}`)
      .join(', ');
    if (dist) {
      lines.push(`\nItem distribution across the scanned window: ${dist}`);
    }
    if (result.history_scanned_through) {
      // Only a known false claims the requested range complete (#300).
      const older =
        result.older_filings_unexamined === false
          ? 'no unexamined filings in range'
          : 'older filings not examined';
      lines.push(`History scanned through: ${result.history_scanned_through} (${older}).`);
    }
    if (result.dataset) {
      const truncatedNote = result.dataset.truncated
        ? ' (truncated — older filings exist beyond the scanned history)'
        : '';
      lines.push(
        `Dataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${truncatedNote} — query with secedgar_dataframe_query.`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_get_material_events` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createGetMaterialEventsTool(options: LimitClampOptions) {
  return withLimitClamps(getMaterialEventsTool, [eventsLimit], options);
}
