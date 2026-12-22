/**
 * @fileoverview Blockholder ownership parsed from the structured SCHEDULE 13D / SCHEDULE 13G
 * XML that SEC has required since 2024-12-18: the schedules filed about one issuer, or under
 * role `filer` those one holder filed across issuers. Completes the ownership triangle
 * alongside secedgar_get_insider_transactions (Form 4 officers and directors) and
 * secedgar_get_institutional_holdings (13F portfolios): this tool covers the 5%-and-over
 * stakes, activist and passive. Discovery runs off the company's own submissions feed, which
 * lists each schedule it is party to on one side — about it, or filed by it — so each role
 * reads its own side and counts the other before any document is read (#276). A date window
 * also reads the archive pages behind `recent`, and `offset` continues a truncated scan (#279).
 * @module mcp-server/tools/definitions/get-beneficial-owners
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { blockquote } from '@/mcp-server/tools/blockquote.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import {
  checkFilingDates,
  describeWindow,
  filingDateField,
} from '@/mcp-server/tools/filing-dates.js';
import { groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { entityIndexMatch, resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
import {
  EFTS_DEGRADED_ERROR,
  SEC_UPSTREAM_ERRORS,
} from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import {
  type BeneficialOwner,
  type BeneficialOwnershipForm,
  formNameToSchedule,
  parseBeneficialOwnershipXml,
} from '@/services/edgar/beneficial-ownership-parser.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import {
  getEdgarApiService,
  NAME_WORD_CHAR,
  rawDocumentName,
} from '@/services/edgar/edgar-api-service.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import { sameCik } from '@/services/edgar/same-cik.js';
import {
  ARCHIVE_PAGE_SCAN_CAP,
  SubmissionsArchiveWalk,
  selectArchivePages,
} from '@/services/edgar/submissions-archive.js';
import type { CikMatch, FilingsRecent } from '@/services/edgar/types.js';

/**
 * First filing date on which every beneficial-ownership filing arrived in the structured
 * format. The legacy `SC 13D` / `SC 13G` names stop dead here: EDGAR full-text search counts
 * 37 legacy filings on 2024-12-17 and zero on 2024-12-18, against 44 structured ones the
 * same day. Filings before it are text or HTML documents with no XML to parse. A few keep the
 * legacy name after it, still text, such as a tender offer's combined SC TO-T/A + SC 13D/A
 * amendment: EDGAR's quarterly indexes list 36 SC 13D/A accessions from 2025-Q1 through 2026-Q3.
 */
const STRUCTURED_FROM = '2024-12-18';

/** Maximum schedule documents examined in one newest-first scan. */
const FILING_SCAN_CAP = 50;

/** Maximum matching filings one call returns. */
const FILING_RESULT_CAP = 20;

/** Legacy form names that carry the same disclosure with no parseable XML. */
const LEGACY_FORMS = ['SC 13D', 'SC 13D/A', 'SC 13G', 'SC 13G/A'];

/** The structured form names, as a secedgar_search_filings `forms` value. */
const SCHEDULE_FORMS = '["SCHEDULE 13D","SCHEDULE 13D/A","SCHEDULE 13G","SCHEDULE 13G/A"]';

/** Which side of its schedules a call reads: those about the company, or those it filed (#276). */
type Role = 'issuer' | 'filer';

/**
 * The side a schedule row of a company's own submissions feed sits on. EDGAR files a schedule
 * under its subject company's `005-` file number and lists it in two feeds: the subject's,
 * whose row carries that number, and its one filer's, whose row carries none — the inverse of
 * a Form 4 (#260). Only an empty file number marks the filer's side, so a feed without the
 * column reads as all subject-side: the issuer role reads every row, its issuer check after
 * the read deciding (#189), and the filer role selects none.
 */
function sideOf(fileNumbers: string[] | undefined, i: number): Role {
  return fileNumbers?.[i] === '' ? 'filer' : 'issuer';
}

/**
 * The notice sentence counting the schedules on the side `role` leaves unread, naming the
 * role that reads them. `scope` places them: "in its recent submissions", or the window.
 */
function otherSideSentence(role: Role, count: number, scope: string): string {
  const one = count === 1;
  const lead = `${count} ${one ? 'schedule' : 'schedules'} ${scope}`;
  return role === 'issuer'
    ? `${lead} ${one ? 'was' : 'were'} filed by this company itself and ${one ? 'was' : 'were'} not read. Pass role: "filer" to read ${one ? 'it' : 'them'} as this company's own ${one ? 'stake' : 'stakes'}.`
    : `${lead} ${one ? 'names' : 'name'} this company as the subject, which omitting role reads.`;
}

/** Descending code-point order, for the ISO dates, timestamps, and accession numbers compared. */
const descending = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);

/**
 * Newest first: filing date, then acceptance time, then accession number — the order the feed
 * lists schedules in, made explicit so `offset` counts the same schedules across calls that read
 * different blocks (#279).
 */
function newestFirst(a: FilingRef, b: FilingRef): number {
  return (
    descending(a.filingDate, b.filingDate) ||
    descending(a.acceptance, b.acceptance) ||
    descending(a.accessionNumber, b.accessionNumber)
  );
}

/**
 * Character bound on the Item 4 purpose-of-transaction prose, line breaks counted. Item 4 is
 * the substantive 13D field, so the bound sits just above the 90th percentile of 48 sampled
 * 13D Item 4s (4,916 characters): 44 fit whole, where a 1,200 bound would cut 34. The longest
 * ran 14,465 characters; uncut, a few of those put one filing's narrative ahead of every other
 * filing's ownership data. The dataframe carries every purpose uncut.
 */
const PURPOSE_MAX_CHARS = 5000;

/**
 * Character bound on one reporting person's cover-page footnote, above the longest of 77
 * sampled (1,852). A bound stays because a filing's reporting persons are unbounded.
 */
const NOTES_MAX_CHARS = 2000;

/** A bound as the caller reads it, e.g. "5,000". */
const charCount = (n: number) => n.toLocaleString('en-US');

/**
 * Filer text cut to its first `max` characters, line breaks and all, with nothing appended:
 * the flag carries the cut, so the kept text stays the filer's own.
 */
function clip(text: string | undefined, max: number): { text: string | undefined; cut: boolean } {
  if (text === undefined || text.length <= max) return { text, cut: false };
  return { text: text.slice(0, max), cut: true };
}

/** One blockholder filing selected from the issuer's submissions feed. */
interface FilingRef {
  /** EDGAR's acceptance timestamp; empty on a feed without the column. */
  acceptance: string;
  accessionNumber: string;
  document: string;
  filingDate: string;
  form: string;
  schedule: BeneficialOwnershipForm;
}

/** `limit`: a call returns at most 20 matching filings (#197). */
const filingsLimit = limitClamp({
  tool: 'secedgar_get_beneficial_owners',
  field: 'limit',
  min: 1,
  cap: FILING_RESULT_CAP,
  bound: 1000,
  shape: (n) => n.default(10),
  description:
    'Parsed filings to return, newest first. Other-issuer schedules and failed documents do not consume this limit; at most 50 documents are examined. Default 10.',
});

export const getBeneficialOwnersTool = tool('secedgar_get_beneficial_owners', {
  title: 'Get Beneficial Owners',
  description:
    'List the 5%-and-over beneficial owners of a public company from the structured SCHEDULE 13D and 13G filings made about it. The input is the ISSUER, the company held — the reverse of secedgar_get_institutional_holdings, whose input is the manager; with role "filer" it is a holder instead, and the result is the schedules that holder filed, across issuers. 13D is the activist form and states the filer\'s purpose; 13G is the passive form, with no purpose field. Each reporting person is listed separately: voting power, dispositive power, and percent of class are reported per person even on a joint filing, where a fund, its adviser, and its principal report the same shares, so summing them double-counts. Coverage starts 2024-12-18, when SEC replaced the legacy SC 13D / SC 13G text filings with this XML; earlier ones are readable but not parseable, and the response counts them. The full parsed set is materialized as df_<id> when a canvas is available, one row per reporting person, joining the insider, 13F, and NPORT-P dataframes — inspect it with secedgar_dataframe_describe, then query it with secedgar_dataframe_query.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'issuer_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The issuer input does not resolve to a known EDGAR company',
      recovery: 'Use secedgar_company_search to find the issuer ticker or 10-digit CIK.',
    },
    {
      reason: 'ambiguous_issuer',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The issuer name matches several EDGAR companies',
      recovery:
        'Retry with the ticker or the 10-digit CIK of the intended issuer from the matches list.',
    },
    {
      reason: 'no_filings_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'On an undated call, no structured SCHEDULE 13D/13G matching the form filters sits on either side of the recent filings — none about the company and none it filed',
      recovery:
        'Use secedgar_search_filings with forms ["SC 13D","SC 13G"] to reach the pre-2024-12-18 text filings, then read them with secedgar_get_filing.',
    },
    ...SEC_UPSTREAM_ERRORS,
    EFTS_DEGRADED_ERROR,
  ],

  input: z
    .object({
      issuer: z
        .string()
        .trim()
        .min(1, 'Issuer cannot be blank')
        .describe(
          'The company whose blockholders you want, or under role filer the holder whose own schedules to read: a ticker ("AAPL"), 10-digit CIK ("0000320193"), or name; role filer also searches EDGAR by unlisted holder name.',
        ),
      role: z
        .enum(['issuer', 'filer'])
        .default('issuer')
        .describe(
          '"issuer" (default): read the schedules filed about the company, naming its holders. "filer": those it filed, its own stakes across issuers. A co-reporting person named only on another filer\'s cover page is found instead by secedgar_search_filings on its quoted 10-digit CIK.',
        ),
      form_kind: z
        .enum(['all', '13D', '13G'])
        .default('all')
        .describe(
          '"13D": the activist form, from a holder that may seek to influence control, with a stated purpose. "13G": the passive form, for institutions and holders under 20% certifying no control intent. "all" (default): both, newest first.',
        ),
      include_amendments: z
        .boolean()
        .default(true)
        .describe(
          'Include amendments (SCHEDULE 13D/A, 13G/A), true by default: they carry the current position of an ongoing stake. False returns only filings that opened a position.',
        ),
      limit: filingsLimit.schema(true),
      filed_after: filingDateField(
        'Only schedules filed on or after this date (YYYY-MM-DD). An undated call reads the recent submissions (last year or 1,000 filings); a window also reads the archive, from 2024-12-18 on.',
      ),
      filed_before: filingDateField(
        'Only schedules filed on or before this date (YYYY-MM-DD). Use alone or with filed_after.',
      ),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Matching schedules to skip, newest first by filing date, acceptance time, then accession number. A truncated result names the filed_before and offset that continue it.',
        ),
    })
    .superRefine(checkFilingDates),
  // The company-identifier keys other tools take. `issuer` is this tool's only company
  // input, so each maps one-to-one (#152); the filing-date spellings are the insider tool's.
  inputAliases: {
    company: 'issuer',
    ticker: 'issuer',
    cik: 'issuer',
    ticker_or_cik: 'issuer',
    filing_limit: 'limit',
    start_date: 'filed_after',
    date_from: 'filed_after',
    end_date: 'filed_before',
    date_to: 'filed_before',
  },

  output: z.object({
    issuer: z.string().describe('The issuer input, echoed.'),
    issuer_cik: z.string().describe('Resolved CIK, zero-padded to 10 digits.'),
    issuer_name: z.string().describe('EDGAR-conformed name of the resolved CIK.'),
    role: z.literal('filer').optional().describe('Role filer only; issuer_* then name the filer.'),
    form_kind: z
      .enum(['all', '13D', '13G'])
      .describe('The schedule filter applied (default "all").'),
    total_structured_filings: z
      .number()
      .describe(
        'Role-side schedules matching the filters and window, from offset on, in the feed blocks read.',
      ),
    filings_parsed: z.number().describe('Matching parsed filings, capped by limit.'),
    filings_examined: z.number().describe('Matches + exclusions + failures; at most 50 documents.'),
    filings_excluded_other_issuer: z
      .number()
      .describe('Schedules naming another issuer; no rows returned.'),
    filings_not_examined: z
      .number()
      .describe('Indexed schedules beyond the result limit or 50-document ceiling.'),
    filings_failed: z
      .array(
        z
          .object({
            accession_number: z.string().describe('Accession to inspect with secedgar_get_filing.'),
            reason: z
              .enum(['document_not_found', 'unparseable'])
              .describe('Document returned 404, or could not be parsed with a usable issuer CIK.'),
          })
          .describe('One failed document.'),
      )
      .describe('Failures in scan order; successes retained.'),
    partial: z
      .boolean()
      .describe('True when filings_failed is nonempty, independently of truncation.'),
    structured_coverage_from: z
      .string()
      .describe('First date of the XML format (YYYY-MM-DD); earlier filings are not parsed.'),
    legacy_filings_before_coverage: z
      .number()
      .describe(
        'Role-side legacy SC 13D / SC 13G text filings in the window and feed blocks read, so a floor; find them with secedgar_search_filings.',
      ),
    filings: z
      .array(
        z
          .object({
            form: z.string().describe('EDGAR form name, e.g. "SCHEDULE 13D" or "SCHEDULE 13G/A".'),
            schedule: z.enum(['13D', '13G']).describe('13D activist or 13G passive.'),
            is_amendment: z.boolean().describe('True when the form ends in /A.'),
            amendment_number: z
              .string()
              .optional()
              .describe('Amendment number from the cover page; absent on an original.'),
            accession_number: z.string().describe('Accession number for secedgar_get_filing.'),
            filing_date: z.string().describe('Filing date (YYYY-MM-DD).'),
            issuer_cik: z
              .string()
              .optional()
              .describe('Subject CIK, zero-padded (role filer only).'),
            issuer_name: z.string().optional().describe('Subject name as filed (role filer only).'),
            event_date: z
              .string()
              .optional()
              .describe(
                'Date of the event that required the filing (YYYY-MM-DD). Absent when the cover page omits it.',
              ),
            security_class: z
              .string()
              .optional()
              .describe(
                'Class of securities the schedule covers; percentages are of this class only.',
              ),
            cusips: z
              .array(z.string())
              .describe('CUSIPs of the subject class from the cover page. Empty when none listed.'),
            purpose_of_transaction: z
              .string()
              .optional()
              .describe(
                'Item 4 purpose of transaction as filed; absent on 13G and on a 13D amendment restating none.',
              ),
            purpose_truncated: z
              .boolean()
              .describe(
                `True when purpose_of_transaction holds only its first ${charCount(PURPOSE_MAX_CHARS)} characters; secedgar_get_filing has it whole.`,
              ),
            reporting_persons: z
              .array(
                z
                  .object({
                    name: z.string().describe('Reporting person as named on the cover page.'),
                    cik: z
                      .string()
                      .optional()
                      .describe(
                        'Reporting person CIK. 13D only; the 13G cover page has no CIK field.',
                      ),
                    citizenship: z
                      .string()
                      .optional()
                      .describe(
                        'SEC citizenship or place-of-organization code: a US state ("DE") or SEC country code ("E9" Cayman Islands).',
                      ),
                    percent_of_class: z
                      .number()
                      .optional()
                      .describe(
                        'Percent of the class this person beneficially owns (0-100). Joint filers report overlapping shares, so these do not sum.',
                      ),
                    aggregate_amount_owned: z
                      .number()
                      .optional()
                      .describe(
                        'Shares beneficially owned by this person. Absent when none is reported, as on an exit amendment.',
                      ),
                    sole_voting_power: z
                      .number()
                      .optional()
                      .describe('Shares this person alone may vote.'),
                    shared_voting_power: z
                      .number()
                      .optional()
                      .describe('Shares this person votes jointly with another party.'),
                    sole_dispositive_power: z
                      .number()
                      .optional()
                      .describe('Shares this person alone may sell or transfer.'),
                    shared_dispositive_power: z
                      .number()
                      .optional()
                      .describe(
                        'Shares this person may sell or transfer jointly with another party.',
                      ),
                    person_types: z
                      .array(z.string())
                      .describe(
                        'SEC reporting-person codes: IN individual, CO corporation, PN partnership, IA investment adviser, HC holding company, OO other.',
                      ),
                    excludes_certain_shares: z
                      .boolean()
                      .optional()
                      .describe(
                        'True when the aggregate excludes shares this person disclaims; absent when unstated.',
                      ),
                    notes: z
                      .string()
                      .optional()
                      .describe(
                        "The filer's cover-page footnote as filed, often the share count behind the percentage.",
                      ),
                    notes_truncated: z
                      .boolean()
                      .describe(
                        `True when notes holds only its first ${charCount(NOTES_MAX_CHARS)} characters; secedgar_get_filing has it whole.`,
                      ),
                  })
                  .describe('One reporting person from the schedule cover page.'),
              )
              .describe(
                'Every reporting person; a joint filing lists each fund, adviser, and principal separately.',
              ),
          })
          .describe('One SCHEDULE 13D or 13G filing.'),
      )
      .describe('Parsed filings, newest first, capped at limit.'),
    dataset: datasetSchema
      .extend({
        truncated: z
          .boolean()
          .describe(
            'True when schedules remain past those examined, or may on unread archive pages.',
          ),
      })
      .optional()
      .describe(
        'One row per reporting person across parsed filings; joins insider dataframes on issuer_cik, 13F and NPORT-P ones on cusip. Absent without a canvas or when nothing parsed.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Unread side, exclusions, failures, scan bounds, cut text, dataframe guidance, continuation.',
      ),
    truncated: z.boolean().optional().describe('True when the notice names a continuation.'),
    shown: z.number().optional().describe('Filings returned.'),
    cap: z
      .number()
      .optional()
      .describe('Result limit, 50-document ceiling, or 10-page archive cap that stopped the scan.'),
    resolvedAs: resolvedAsField,
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  async handler(input, ctx) {
    const limit = filingsLimit.apply(input.limit, ctx);
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);

    const resolved = await api.resolveCik(input.issuer, scope);
    const candidates = Array.isArray(resolved) ? resolved : [resolved];
    if (candidates.length > 1) {
      const { shown, showing, data } = ambiguousMatches(candidates);
      const list = shown.map((c) => `${c.ticker ?? c.cik} (${c.name ?? 'Unknown'})`).join(', ');
      throw ctx.fail(
        'ambiguous_issuer',
        `'${input.issuer}' matches multiple EDGAR companies: ${list}.${showing}`,
        data,
      );
    }
    let match: CikMatch | undefined = candidates[0];
    if (!match) {
      const trimmed = input.issuer.trim();
      const note = nonUsListingNote(trimmed);
      if (input.role === 'filer' && !note && NAME_WORD_CHAR.test(trimmed)) {
        const index = await api.resolveEntityByName(trimmed, scope);
        if (index.matches.length > 1) {
          const { shown, showing, data } = ambiguousMatches(index.matches, {
            total: index.total && {
              count: index.total.value,
              lowerBound: index.total.relation === 'gte',
            },
          });
          const list = shown.map((c) => `${c.ticker ?? c.cik} (${c.name ?? 'Unknown'})`).join(', ');
          throw ctx.fail(
            'ambiguous_issuer',
            `'${input.issuer}' matches multiple EDGAR companies: ${list}.${showing}`,
            data,
          );
        }
        const [hit] = index.matches;
        if (hit) {
          match = entityIndexMatch(trimmed, hit);
        }
      }
      if (!match) {
        throw ctx.fail(
          'issuer_not_found',
          `Issuer '${input.issuer}' not found in EDGAR.${note ? ` ${note}` : ''}`,
        );
      }
    }
    if (match.reading) ctx.enrich({ resolvedAs: match.reading });

    // Bare-CIK fallback: convert a non-existent CIK's submissions 404 to issuer_not_found
    // instead of leaking the raw SEC URL (#296); cache-hit 404s propagate unchanged.
    const isBareCikFallback = !match.name && !match.ticker;
    let submissions: Awaited<ReturnType<typeof api.getSubmissions>>;
    try {
      submissions = await api.getSubmissions(match.cik, scope);
    } catch (err) {
      if (isBareCikFallback && err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        ctx.log.debug('CIK has no submissions feed', { cik: match.cik });
        throw ctx.fail(
          'issuer_not_found',
          `No EDGAR filer found for CIK ${match.cik}. If this looks like an accession-number prefix, it's the filing agent, not the issuer — use secedgar_company_search to find the company.`,
          { ...ctx.recoveryFor('issuer_not_found') },
        );
      }
      throw err;
    }
    const filer = input.role === 'filer';
    const filedAfter = input.filed_after || undefined;
    const filedBefore = input.filed_before || undefined;
    const dated = Boolean(filedAfter || filedBefore);
    const { offset } = input;
    const inWindow = (date: string) =>
      (!filedAfter || date >= filedAfter) && (!filedBefore || date <= filedBefore);

    // SEC lists a 13D/G in the feed of every CIK party to it, so the company's own feed holds
    // both sides — no entity-scoped search needed. The role's side is read; the other side's
    // matching schedules are only counted, for the notice that names the role reading them.
    const roleRows: FilingRef[] = [];
    const matching: Record<Role, number> = { issuer: 0, filer: 0 };
    let legacyCount = 0;
    /** Counts one feed block's rows and keeps its role-side matches; returns its oldest filing date. */
    const take = (block: FilingsRecent): string => {
      let oldest = '';
      for (let i = 0; i < block.form.length; i++) {
        const filingDate = block.filingDate[i] ?? '';
        if (!oldest || filingDate < oldest) oldest = filingDate;
        if (!inWindow(filingDate)) continue;
        const form = block.form[i] ?? '';
        const side = sideOf(block.fileNumber, i);
        if (LEGACY_FORMS.includes(form)) {
          if (side === input.role) legacyCount++;
          continue;
        }
        const schedule = formNameToSchedule(form);
        if (!schedule) continue;
        if (input.form_kind !== 'all' && schedule !== input.form_kind) continue;
        if (!input.include_amendments && form.endsWith('/A')) continue;
        matching[side]++;
        if (side === input.role) {
          roleRows.push({
            form,
            schedule,
            acceptance: block.acceptanceDateTime?.[i] ?? '',
            accessionNumber: block.accessionNumber[i] ?? '',
            filingDate,
            document: rawDocumentName(block.primaryDocument[i]),
          });
        }
      }
      return oldest;
    };
    /** Oldest filing date of any row read, in the window or not: where the blocks read end. */
    let oldestRead = take(submissions.filings.recent);

    // A window also reads the archive pages behind `recent`, newest first, until the role-side
    // schedules past `offset` exceed the 50-document scan or the shared page cap ends the walk.
    // No page ends before structured coverage starts, so a window ending earlier reads none.
    // An offset with no window pages `recent` alone, as an undated call reads it.
    const walkFloor = filedAfter && filedAfter > STRUCTURED_FROM ? filedAfter : STRUCTURED_FROM;
    let walk: SubmissionsArchiveWalk | undefined;
    if (dated && !(filedBefore && filedBefore < STRUCTURED_FROM)) {
      walk = new SubmissionsArchiveWalk(
        api,
        submissions,
        { filedAfter: walkFloor, filedBefore, order: 'newest-first' },
        scope,
      );
      if (roleRows.length <= offset + FILING_SCAN_CAP) {
        for await (const { block } of walk) {
          const reached = take(block);
          if (reached && (!oldestRead || reached < oldestRead)) oldestRead = reached;
          if (roleRows.length > offset + FILING_SCAN_CAP) break;
        }
      }
    }

    // Undated calls read `recent` only (#279); check manifest coverage with zero fetches so
    // heavy filers whose archive pages still overlap structured coverage (>= 2024-12-18) say so (#296).
    const hasPostCoverageArchive =
      !dated &&
      !(oldestRead && oldestRead <= STRUCTURED_FROM) &&
      selectArchivePages(submissions.filings.files ?? [], {
        filedAfter: STRUCTURED_FROM,
        order: 'newest-first',
      }).length > 0;

    roleRows.sort(newestFirst);
    const pending = roleRows.slice(offset);
    const selected = pending.slice(0, FILING_SCAN_CAP);
    const totalMatching = pending.length;
    const otherSide = matching[filer ? 'issuer' : 'filer'];
    const kindLabel =
      input.form_kind === 'all' ? 'SCHEDULE 13D/13G' : `SCHEDULE ${input.form_kind}`;

    if (!dated && roleRows.length === 0 && otherSide === 0) {
      const archiveHint = hasPostCoverageArchive
        ? ` Its recent submissions window${oldestRead ? ` ends at ${oldestRead}` : ' holds no dated filings'}, and older archive pages back to ${STRUCTURED_FROM} were not read; pass filed_after or filed_before to search them.`
        : '';
      const legacyHint =
        legacyCount > 0
          ? `Its submissions window does hold ${legacyCount} legacy SC 13D/SC 13G filings ${filer ? 'it filed ' : ''}from before ${STRUCTURED_FROM}; those are text filings with no XML to parse — read them with secedgar_get_filing.`
          : `Blockholder filings from before ${STRUCTURED_FROM} use the legacy SC 13D / SC 13G names and are not parseable into this schema — search for them with secedgar_search_filings.`;
      throw ctx.fail(
        'no_filings_found',
        `No structured ${kindLabel} filings found for ${submissions.name} (CIK ${match.cik}).${archiveHint} ${legacyHint}`,
        {
          issuer_cik: match.cik,
          issuer_name: submissions.name,
          legacy_filings_before_coverage: legacyCount,
        },
      );
    }

    // Each examined document has exactly one outcome: matching, other issuer, or failed.
    // Failures and exclusions do not spend the caller's matching-filing limit.
    let examined = 0;
    let otherIssuer = 0;
    const failed: Array<{
      accession_number: string;
      reason: 'document_not_found' | 'unparseable';
    }> = [];
    const filings: Array<{
      form: string;
      schedule: BeneficialOwnershipForm;
      is_amendment: boolean;
      amendment_number: string | undefined;
      accession_number: string;
      filing_date: string;
      /** The schedule's own subject, on a `filer` filing only. */
      issuer_cik?: string;
      issuer_name?: string;
      event_date: string | undefined;
      security_class: string | undefined;
      cusips: string[];
      purpose_of_transaction: string | undefined;
      purpose_truncated: boolean;
      reporting_persons: Array<BeneficialOwner & { notes_truncated: boolean }>;
    }> = [];
    // One row per reporting person — the grain the ownership question is asked at, and the
    // grain that joins to the insider dataframes on issuer_cik and the 13F and NPORT-P ones on
    // cusip. Rows take the filer text from the parse, uncut, where the inline result is bounded,
    // and name the resolved issuer, or under `filer` each schedule's own subject.
    const rows: Record<string, unknown>[] = [];

    for (const ref of selected) {
      if (filings.length >= limit) break;
      ctx.signal.throwIfAborted();
      const xml = await api.tryGetFilingDocument(
        match.cik,
        ref.accessionNumber,
        ref.document,
        scope,
      );
      examined++;
      const parsed = xml ? parseBeneficialOwnershipXml(xml) : undefined;
      if (
        !parsed?.issuer_cik ||
        !/^\d+$/.test(parsed.issuer_cik) ||
        !/[1-9]/.test(parsed.issuer_cik)
      ) {
        failed.push({
          accession_number: ref.accessionNumber,
          reason: xml === null ? 'document_not_found' : 'unparseable',
        });
        continue;
      }
      // The feed placed this schedule on the issuer's side; its own cover page has the last
      // word on whose holders it reports (#189). Under `filer` every subject is kept.
      if (!filer && !sameCik(parsed.issuer_cik, match.cik)) {
        otherIssuer++;
        continue;
      }
      const subjectCik = parsed.issuer_cik.padStart(10, '0');
      const purpose = clip(parsed.purpose_of_transaction, PURPOSE_MAX_CHARS);
      const filing = {
        form: ref.form,
        schedule: ref.schedule,
        is_amendment: ref.form.endsWith('/A'),
        amendment_number: parsed.amendment_number,
        accession_number: ref.accessionNumber,
        filing_date: ref.filingDate,
        ...(filer && {
          issuer_cik: subjectCik,
          ...(parsed.issuer_name && { issuer_name: parsed.issuer_name }),
        }),
        event_date: parsed.event_date,
        security_class: parsed.security_class,
        cusips: parsed.issuer_cusips,
        purpose_of_transaction: purpose.text,
        purpose_truncated: purpose.cut,
        reporting_persons: parsed.owners.map((o) => {
          const notes = clip(o.notes, NOTES_MAX_CHARS);
          return {
            name: o.name,
            cik: o.cik,
            citizenship: o.citizenship,
            percent_of_class: o.percent_of_class,
            aggregate_amount_owned: o.aggregate_amount_owned,
            sole_voting_power: o.sole_voting_power,
            shared_voting_power: o.shared_voting_power,
            sole_dispositive_power: o.sole_dispositive_power,
            shared_dispositive_power: o.shared_dispositive_power,
            person_types: o.person_types,
            excludes_certain_shares: o.excludes_certain_shares,
            notes: notes.text,
            notes_truncated: notes.cut,
          };
        }),
      };
      filings.push(filing);
      for (const o of parsed.owners) {
        rows.push({
          issuer_cik: filer ? subjectCik : match.cik,
          issuer_name: filer ? (parsed.issuer_name ?? null) : submissions.name,
          form: filing.form,
          schedule: filing.schedule,
          is_amendment: filing.is_amendment,
          accession_number: filing.accession_number,
          filing_date: filing.filing_date,
          event_date: filing.event_date ?? null,
          security_class: filing.security_class ?? null,
          cusip: filing.cusips[0] ?? null,
          reporting_person: o.name,
          reporting_person_cik: o.cik ?? null,
          citizenship: o.citizenship ?? null,
          percent_of_class: o.percent_of_class ?? null,
          aggregate_amount_owned: o.aggregate_amount_owned ?? null,
          sole_voting_power: o.sole_voting_power ?? null,
          shared_voting_power: o.shared_voting_power ?? null,
          sole_dispositive_power: o.sole_dispositive_power ?? null,
          shared_dispositive_power: o.shared_dispositive_power ?? null,
          person_types: o.person_types.join(',') || null,
          has_stated_purpose: parsed.purpose_of_transaction !== undefined,
          notes: o.notes ?? null,
          purpose_of_transaction: parsed.purpose_of_transaction ?? null,
        });
      }
    }

    const notExamined = totalMatching - examined;
    // The page cap ended the walk while it could still reach schedules within the 50-document
    // scan past `offset`, so unread pages in the window may hold more. Once a block read reaches
    // before the floor, no unread page holds a schedule in the window.
    const capped = Boolean(
      walk?.truncated && roleRows.length <= offset + FILING_SCAN_CAP && !(oldestRead < walkFloor),
    );
    const truncated = notExamined > 0 || capped;

    // The call continuing this one: from the date of the last schedule examined while schedules
    // remain past it in the blocks read — or, when a capped walk left none unexamined, where the
    // blocks read end, so the next call's walk starts past the pages this one read — skipping
    // that date's schedules this call and earlier ones examined or skipped. Same-day schedules on
    // unread pages follow them in the order, so no schedule is skipped or read twice (#279).
    let continuation: string | undefined;
    if (truncated) {
      const anchor =
        (notExamined > 0 ? pending[examined - 1]?.filingDate : undefined) ??
        (filedBefore && filedBefore < oldestRead ? filedBefore : oldestRead);
      const skip = offset + examined - roleRows.filter((r) => r.filingDate > anchor).length;
      continuation = `To continue, repeat the call with filed_before=${anchor} and offset=${skip}, its other arguments unchanged.`;
    }

    const datasetTruncated = truncated || hasPostCoverageArchive;
    let dataset:
      | { name: string; row_count: number; expires_at: string; truncated: boolean }
      | undefined;
    const bridge = getCanvasBridge();
    if (bridge && rows.length > 0) {
      const registered = await bridge.registerDataframe(ctx, {
        rows,
        typeWhenAllNull: {
          percent_of_class: 'BIGINT',
          aggregate_amount_owned: 'BIGINT',
          sole_voting_power: 'BIGINT',
          shared_voting_power: 'BIGINT',
          sole_dispositive_power: 'BIGINT',
          shared_dispositive_power: 'BIGINT',
        },
        sourceTool: 'secedgar_get_beneficial_owners',
        queryParams: {
          issuer: input.issuer,
          issuer_cik: match.cik,
          role: input.role,
          form_kind: input.form_kind,
          include_amendments: input.include_amendments,
          limit,
          ...(filedAfter && { filed_after: filedAfter }),
          ...(filedBefore && { filed_before: filedBefore }),
          ...(offset > 0 && { offset }),
        },
        truncated: datasetTruncated,
      });
      if (registered) dataset = { ...toDatasetField(registered), truncated: datasetTruncated };
    }

    const scopeText = dated
      ? `dated ${describeWindow(filedAfter, filedBefore)}`
      : 'in its recent submissions';
    const guidance: string[] = [];
    if (roleRows.length === 0) {
      // A capped walk claims none only as far as it read; its cap sentence follows.
      guidance.push(
        `No structured ${kindLabel} filing ${scopeText} ${filer ? 'was filed by this company' : 'names this company as the subject'}${capped ? ' as far back as the scan reached' : ''}.`,
      );
      if (filedBefore && filedBefore < STRUCTURED_FROM) {
        guidance.push(
          `Structured coverage starts ${STRUCTURED_FROM}, so a window ending before it holds none; secedgar_search_filings with forms ["SC 13D","SC 13G"] reaches the legacy text filings.`,
        );
      }
    }
    if (otherSide > 0) guidance.push(otherSideSentence(input.role, otherSide, scopeText));
    if (roleRows.length > 0 && pending.length === 0 && !capped) {
      const count = roleRows.length;
      guidance.push(
        `Offset ${offset} is at or past the ${count} matching ${count === 1 ? 'schedule' : 'schedules'} ${scopeText}; lower it to read ${count === 1 ? 'it' : 'them'}.`,
      );
    }
    if (otherIssuer > 0)
      guidance.push(
        `${otherIssuer} examined filings name another issuer and contribute no ownership rows.`,
      );
    if (failed.length > 0)
      guidance.push(
        `${failed.length} documents failed; this is a partial result. Inspect the accessions in filings_failed with secedgar_get_filing; document_not_found means SEC returned 404, and unparseable means no schedule with a usable issuer CIK could be read.`,
      );
    if (notExamined > 0) {
      // A filer's own schedules: a limit that reads every one, when one call can, leads, since
      // full-text search does not index them all (Elliott's lists 16 of its 19). A capped walk
      // may have more on unread pages, so no limit reads them all.
      const levers =
        filer && !capped && totalMatching <= FILING_RESULT_CAP
          ? `Pass limit: ${totalMatching} to read all ${totalMatching} in one call.`
          : limit < FILING_RESULT_CAP
            ? 'Raise limit to reach further back, or narrow with form_kind or include_amendments=false.'
            : 'Narrow with form_kind or include_amendments=false.';
      guidance.push(
        examined === FILING_SCAN_CAP
          ? `${notExamined} indexed schedules remain unexamined after the 50-document scan ceiling. Narrow with form_kind or include_amendments=false; raising limit does not extend this ceiling.`
          : `${notExamined} indexed schedules remain unexamined after the ${limit}-filing result limit. ${levers}`,
      );
    }
    if (truncated && filer) {
      guidance.push(
        `secedgar_search_filings with query "cik:${match.cik}" and forms ${SCHEDULE_FORMS} lists the ones full-text search has indexed, along with those filed about this company.`,
      );
    }
    if (dataset) guidance.push(dataframeGuidance(dataset));
    const purposesCut = filings.filter((f) => f.purpose_truncated).length;
    const notesCut = filings
      .flatMap((f) => f.reporting_persons)
      .filter((p) => p.notes_truncated).length;
    if (purposesCut > 0 || notesCut > 0) {
      const cuts: string[] = [];
      const columns: string[] = [];
      if (purposesCut > 0) {
        cuts.push(
          `purpose_of_transaction in ${purposesCut} ${purposesCut === 1 ? 'filing' : 'filings'} (first ${charCount(PURPOSE_MAX_CHARS)} characters, purpose_truncated)`,
        );
        columns.push('purpose_of_transaction');
      }
      if (notesCut > 0) {
        cuts.push(
          `notes of ${notesCut} reporting ${notesCut === 1 ? 'person' : 'persons'} (first ${charCount(NOTES_MAX_CHARS)} characters, notes_truncated)`,
        );
        columns.push('notes');
      }
      const filingPointer = 'each filing through secedgar_get_filing on its accession_number';
      const whole = dataset
        ? `the dataframe's ${columns.join(' and ')} ${columns.length === 1 ? 'column' : 'columns'}, and in ${filingPointer}`
        : filingPointer;
      guidance.push(
        `Filer text cut to its bound: ${cuts.join(' and ')}. The whole text is in ${whole}.`,
      );
    }
    if (capped && walk) {
      guidance.push(
        `The archive scan stopped after ${walk.pagesRead} pages, at filings from ${walk.scannedThrough}; older schedules in the window were not read.`,
      );
    }
    if (hasPostCoverageArchive) {
      const end = oldestRead ? ` ends at ${oldestRead}` : ' holds no dated filings';
      guidance.push(
        `This undated call read only the recent submissions window (which${end}); older archive pages back to ${STRUCTURED_FROM} were not read. Pass filed_after or filed_before to search them.`,
      );
    }
    if (continuation) guidance.push(continuation);
    if (truncated) {
      ctx.enrich.truncated({
        shown: filings.length,
        cap:
          examined === FILING_SCAN_CAP
            ? FILING_SCAN_CAP
            : notExamined > 0
              ? limit
              : ARCHIVE_PAGE_SCAN_CAP,
        guidance: guidance.join(' '),
      });
    } else if (guidance.length > 0) {
      ctx.enrich.notice(guidance.join(' '));
    }

    ctx.log.info('Beneficial owners retrieved', {
      cik: match.cik,
      role: input.role,
      formKind: input.form_kind,
      offset,
      archivePagesRead: walk?.pagesRead ?? 0,
      totalMatching,
      otherSide,
      parsed: filings.length,
      owners: rows.length,
      datasetName: dataset?.name,
    });

    return {
      issuer: input.issuer,
      issuer_cik: match.cik,
      issuer_name: submissions.name,
      ...(filer && { role: 'filer' as const }),
      form_kind: input.form_kind,
      total_structured_filings: totalMatching,
      filings_parsed: filings.length,
      filings_examined: examined,
      filings_excluded_other_issuer: otherIssuer,
      filings_not_examined: notExamined,
      filings_failed: failed,
      partial: failed.length > 0,
      structured_coverage_from: STRUCTURED_FROM,
      legacy_filings_before_coverage: legacyCount,
      filings,
      dataset,
    };
  },

  format: (result) => {
    // Filer-written strings, the issuer's EDGAR name, and the caller's issuer input render
    // through escapeMarkdownInline, the free text as a blockquote, so content[] reads back
    // the structuredContent value as text (#200, #221).
    const lines: string[] = [
      result.role === 'filer'
        ? `**5%+ stakes filed by ${escapeMarkdownInline(result.issuer_name)}** (CIK ${result.issuer_cik}) — input "${escapeMarkdownInline(result.issuer)}" (role: filer)`
        : `**5%+ beneficial owners of ${escapeMarkdownInline(result.issuer_name)}** (CIK ${result.issuer_cik}) — input "${escapeMarkdownInline(result.issuer)}"`,
      `Schedule filter: ${result.form_kind} | ${result.filings_parsed} of ${result.total_structured_filings} structured filings parsed`,
      `${result.filings_examined} examined | ${result.filings_excluded_other_issuer} excluded for another issuer | ${result.filings_failed.length} failed | ${result.filings_not_examined} not examined | partial: ${result.partial}`,
      `Structured coverage starts ${result.structured_coverage_from}; ${result.legacy_filings_before_coverage} legacy SC 13D/SC 13G filings sit before it in the submissions window (read those with secedgar_get_filing).`,
    ];

    for (const failure of result.filings_failed) {
      lines.push(`Failed document: ${failure.accession_number} — ${failure.reason}`);
    }

    for (const f of result.filings) {
      lines.push('');
      const amendment = f.is_amendment
        ? ` (amendment${f.amendment_number ? ` no. ${escapeMarkdownInline(f.amendment_number)}` : ''})`
        : '';
      lines.push(`## ${f.form}${amendment} — filed ${f.filing_date} [${f.accession_number}]`);
      const bits = [`Schedule ${f.schedule}`];
      const subject = [
        f.issuer_name && escapeMarkdownInline(f.issuer_name),
        f.issuer_cik && `(CIK ${f.issuer_cik})`,
      ].filter(Boolean);
      if (subject.length > 0) bits.push(`subject ${subject.join(' ')}`);
      if (f.event_date) bits.push(`event ${f.event_date}`);
      if (f.security_class) bits.push(escapeMarkdownInline(f.security_class));
      if (f.cusips.length > 0) bits.push(`CUSIP ${escapeMarkdownInline(f.cusips.join(', '))}`);
      lines.push(bits.join(' | '));

      for (const p of f.reporting_persons) {
        const pct =
          p.percent_of_class !== undefined ? `${p.percent_of_class}% of class` : 'percent N/A';
        const owned =
          p.aggregate_amount_owned !== undefined
            ? `${groupedDigits(p.aggregate_amount_owned)} shares`
            : 'amount N/A';
        const idBits: string[] = [];
        if (p.cik) idBits.push(`CIK ${escapeMarkdownInline(p.cik)}`);
        if (p.citizenship) idBits.push(escapeMarkdownInline(p.citizenship));
        if (p.person_types.length > 0) idBits.push(escapeMarkdownInline(p.person_types.join('/')));
        lines.push(
          `- **${escapeMarkdownInline(p.name)}**${idBits.length > 0 ? ` (${idBits.join(', ')})` : ''}`,
        );
        lines.push(`  ${owned} | ${pct}`);
        lines.push(
          `  voting sole/shared: ${p.sole_voting_power ?? 'N/A'} / ${p.shared_voting_power ?? 'N/A'} | dispositive sole/shared: ${p.sole_dispositive_power ?? 'N/A'} / ${p.shared_dispositive_power ?? 'N/A'}`,
        );
        if (p.excludes_certain_shares !== undefined) {
          lines.push(`  Excludes disclaimed shares: ${p.excludes_certain_shares ? 'yes' : 'no'}`);
        }
        if (p.notes) {
          lines.push('  Note:', ...blockquote(p.notes, '  '));
          // The blank line ends the quote; without it the marker would continue its paragraph.
          if (p.notes_truncated) {
            lines.push(
              '',
              `  (Note cut after its first ${charCount(NOTES_MAX_CHARS)} characters.)`,
            );
          }
        }
      }

      // The blank line closes the person list, so nothing below continues its last quote.
      lines.push('');
      if (f.purpose_of_transaction) {
        lines.push('**Purpose of transaction:**', ...blockquote(f.purpose_of_transaction));
        if (f.purpose_truncated) {
          lines.push(
            '',
            `(Item 4 cut after its first ${charCount(PURPOSE_MAX_CHARS)} characters.)`,
          );
        }
      } else {
        lines.push(
          f.schedule === '13G'
            ? '**Purpose of transaction:** not applicable — 13G is the passive form and has no purpose item.'
            : '**Purpose of transaction:** not stated in this filing.',
        );
      }
    }

    if (result.dataset) {
      const note = result.dataset.truncated
        ? ' (truncated — indexed schedules remain unexamined)'
        : '';
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} reporting-person rows, expires ${result.dataset.expires_at})${note} — query with secedgar_dataframe_query.`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_get_beneficial_owners` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createGetBeneficialOwnersTool(options: LimitClampOptions) {
  return withLimitClamps(getBeneficialOwnersTool, [filingsLimit], options);
}
