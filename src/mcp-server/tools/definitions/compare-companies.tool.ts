/**
 * @fileoverview Period-aligned comparison of several named companies across
 * several XBRL concepts. Sits between `secedgar_get_financials` (one company ×
 * one concept over time) and `secedgar_fetch_frames` (one concept × one period
 * across the whole market). Reads one companyfacts payload per company and
 * resolves values through the shared frame dedup, so numbers match
 * `secedgar_get_financials` for the same concept.
 * @module mcp-server/tools/definitions/compare-companies
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { AnnualReportReads } from '@/mcp-server/tools/annual-report-reads.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import {
  DERIVED_COLUMN_TYPES,
  type DerivedFromOutput,
  derivedFromColumns,
  derivedFromField,
  derivedFromOf,
  derivedFromText,
} from '@/mcp-server/tools/derived-from.js';
import {
  batchClamp,
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { SEC_UPSTREAM_ERRORS } from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import {
  describeUnknownConcepts,
  findUnknownConcept,
  resolveConcept,
  resolveConceptTarget,
  resolveTitleCaseFallback,
  type UnknownConcept,
  unknownConceptHint,
} from '@/services/edgar/concept-map.js';
import {
  annualReportGapCaveat,
  companyFactsUnits,
  conceptLineCaveats,
  type FramedUnit,
  isShortDuration,
  isSnapshot,
  newerTaxonomy,
  newestReportedPeriod,
  OR,
  type RelatedTagPeriod,
  type RelatedTagReading,
  relatedTagDefinitions,
  relatedTagPeriodCaveats,
  relatedTagPeriods,
  relatedTagReadings,
  relatedTagsAhead,
  relatedTagsFor,
  revenueSubsetCaveat,
  seriesFromCompanyFacts,
  seriesStalenessCaveats,
  taxonomyRetry,
  totalPartsFor,
} from '@/services/edgar/concept-series.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import {
  filerFiscalYearEndsWithComparatives,
  hasAnnualReport,
} from '@/services/edgar/fact-periods.js';
import { filerName } from '@/services/edgar/filer-name.js';
import { AND, quarterGapCaveats } from '@/services/edgar/fiscal-periods.js';
import { newRegistrantCaveat } from '@/services/edgar/former-tickers.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import { annualHoleCaveat } from '@/services/edgar/series-holes.js';
import {
  basisBreakCaveat,
  indexPeriodFacts,
  type SeriesRow,
} from '@/services/edgar/series-revisions.js';
import type {
  CikMatch,
  CompanyFactsResponse,
  ConceptMapping,
  ConceptTaxonomy,
  RelatedTag,
} from '@/services/edgar/types.js';
import {
  companyQuarterlySeries,
  companyRecastDates,
  newestValue,
  type QuarterlySeries,
  type QuarterRow,
  quarterlySeries,
} from '@/services/edgar/unframed-quarters.js';

/** The taxonomies the `taxonomy` input accepts — the only ones a retry may name. */
const TAXONOMIES = ['us-gaap', 'ifrs-full'] as const satisfies readonly ConceptTaxonomy[];
type Taxonomy = (typeof TAXONOMIES)[number];

/** The `no_comparable_data` hint for a matrix emptied only by off-year-end snapshots (#171). */
const QUARTERLY_SNAPSHOT_HINT =
  'Retry with period_type: "quarterly" — it aligns point-in-time snapshots on the calendar quarter they fall in. Omitting period_type does not help: it defaults to annual.';

/** Full-year duration frame — `CY2024`. */
const ANNUAL_FRAME = /^CY(\d{4})$/;
/** Single-quarter duration frame — `CY2024Q2`. */
const QUARTER_FRAME = /^CY(\d{4}Q[1-4])$/;

/**
 * Ceiling on inline matrix cells. The caps multiply out to 10 companies x 8
 * concepts x 12 periods (a longer list is answered only up to them), a payload
 * no caller can read in one response, so the inline window drops older periods
 * until it fits. The dataframe still carries the full aligned series, and the
 * drop is disclosed through the truncation enrichment.
 */
const MAX_INLINE_CELLS = 120;

/** Most recent periods the inline matrix can be asked for (`periods`). */
const MAX_PERIODS = 12;

/**
 * How many of the newest periods a call for `periods` shows inline, given each period's cell
 * count, newest first. It stops at the first period that would pass {@link MAX_INLINE_CELLS},
 * and the newest period always shows.
 */
function inlinePeriodCount(cellCounts: readonly number[], periods: number): number {
  const asked = cellCounts.slice(0, periods);
  let total = 0;
  const past = asked.findIndex((count, i) => {
    total += count;
    return i > 0 && total > MAX_INLINE_CELLS;
  });
  return past === -1 ? asked.length : past;
}

/**
 * Where to read the values of the `outside` companies the inline window leaves out: `action`
 * is offered for the `reached` ones alone, since it brings no other company's inline (#341).
 */
function readElsewhere(
  outside: number,
  reached: readonly string[],
  action: string | undefined,
  dataframe: string | undefined,
): string {
  const table =
    dataframe &&
    `those values are in dataframe ${dataframe} — query it with secedgar_dataframe_query`;
  if (!action || reached.length === 0) {
    return table ?? 'secedgar_get_financials returns each company’s full history of the concept';
  }
  if (reached.length === outside) {
    return table
      ? `${table} — or ${action} to bring them inline`
      : `${action} to bring those values inline`;
  }
  const inline = `${action} to bring the values of ${AND.format(reached)} inline`;
  return table
    ? `${table} — or ${inline}`
    : `${inline}; secedgar_get_financials returns the full history of the concept for the rest`;
}

/** Company inputs one call reads, in input order (`companies`). */
const MAX_COMPANIES = 10;

/** Distinct concepts one call compares (`concepts`). */
const MAX_CONCEPTS = 8;

/**
 * Longest `companies` or `concepts` list accepted. Past the cap a list is only
 * echoed back, and a screen wider than this is `secedgar_fetch_frames`' job (#201).
 */
const LIST_BOUND = 100;

/** `companies`: inputs past the first {@link MAX_COMPANIES} are returned unread (#201). */
const companiesBatch = batchClamp({
  tool: 'secedgar_compare_companies',
  field: 'companies',
  item: z.string().min(1).describe('Ticker, company name, or CIK.'),
  min: 2,
  cap: MAX_COMPANIES,
  bound: LIST_BOUND,
  description:
    'Companies to compare, by ticker (preferred), name, or CIK. A company that does not resolve is reported in failed_companies and the rest of the comparison still runs.',
  overCap: `The first ${MAX_COMPANIES} inputs are read; a longer list, up to ${LIST_BOUND}, returns the rest unread in deferred_companies.`,
});

/** `concepts`: inputs past the first {@link MAX_CONCEPTS} distinct concepts are returned unread (#201). */
const conceptsBatch = batchClamp({
  tool: 'secedgar_compare_companies',
  field: 'concepts',
  item: z.string().min(1).describe('Friendly concept name or raw XBRL tag.'),
  min: 1,
  cap: MAX_CONCEPTS,
  bound: LIST_BOUND,
  description:
    'Concepts to compare: friendly names ("revenue") in any spelling secedgar_get_financials accepts, or raw XBRL tags; list them with secedgar_search_concepts.',
  overCap: `The first ${MAX_CONCEPTS} distinct concepts are read; a longer list, up to ${LIST_BOUND}, returns the inputs naming further ones in deferred_concepts.`,
});

/** The inputs a call left past its caps, each list present only when non-empty (#201). */
interface Deferred {
  deferred_companies?: string[];
  deferred_concepts?: string[];
}

/**
 * `'a', 'b'` — inputs quoted as supplied, so surrounding whitespace stays visible.
 * Inputs go in as given: format() passes them escaped, while {@link unreadNote}
 * passes them raw into error messages, which the framework escapes whole (#221).
 */
function quoted(inputs: readonly string[]): string {
  return inputs.map((i) => `'${i}'`).join(', ');
}

/**
 * The notice a deferral adds: what this call took, where the rest is, and the
 * re-calls that compare it. With both lists deferred the unread cells are three
 * sets — deferred companies x compared concepts, compared companies x deferred
 * concepts, deferred x deferred — so three re-calls each read one; a re-call
 * pairing a deferred list with the other full input list would pass the other
 * cap and repeat what another re-call reads. `companies` needs two entries, so a
 * lone deferred company is re-called beside one this call took, which then
 * leaves the compared-companies re-call.
 */
function deferralNotice(suppliedCompanies: number, deferred: Deferred): string | undefined {
  const { deferred_companies: companies, deferred_concepts: concepts } = deferred;
  const lone = companies?.length === 1;
  if (companies && concepts) {
    return `This call takes the first ${MAX_COMPANIES} of ${suppliedCompanies} companies and the first ${MAX_CONCEPTS} distinct concepts; deferred_companies and deferred_concepts list the rest. To compare them, re-call three times with the same other inputs: (1) deferred_companies as companies with those ${MAX_CONCEPTS} concepts, (2) those ${MAX_COMPANIES} companies with deferred_concepts as concepts, and (3) deferred_companies as companies with deferred_concepts as concepts.${lone ? ` Since companies takes at least two, add one of those ${MAX_COMPANIES} beside the lone deferred company in calls 1 and 3, and leave it out of call 2.` : ''}`;
  }
  if (companies) {
    return `This call takes the first ${MAX_COMPANIES} of ${suppliedCompanies} companies; deferred_companies lists the rest. Re-call with deferred_companies as companies and the same other inputs to compare them.${lone ? ' Add a company from this call beside the lone deferred one, since companies takes at least two.' : ''}`;
  }
  if (!concepts) return;
  return `This call takes the first ${MAX_CONCEPTS} distinct concepts; deferred_concepts lists the rest. Re-call with deferred_concepts as concepts and the same other inputs to compare them.`;
}

/** What an error raised after the split appends: the inputs it never read (#201). */
function unreadNote(deferred: Deferred): string {
  const past: string[] = [];
  const lists: string[] = [];
  if (deferred.deferred_companies) {
    past.push(`the first ${MAX_COMPANIES} companies`);
    lists.push(`deferred_companies: ${quoted(deferred.deferred_companies)}`);
  }
  if (deferred.deferred_concepts) {
    past.push(`the first ${MAX_CONCEPTS} distinct concepts`);
    lists.push(`deferred_concepts: ${quoted(deferred.deferred_concepts)}`);
  }
  return past.length === 0
    ? ''
    : ` Inputs past ${past.join(' and ')} were not read — ${lists.join('; ')}.`;
}

/** `periods`: a larger value is served at {@link MAX_PERIODS} (#197). */
const periodsLimit = limitClamp({
  tool: 'secedgar_compare_companies',
  field: 'periods',
  min: 1,
  cap: MAX_PERIODS,
  bound: 1000,
  shape: (n) => n.default(4),
  description:
    'Most recent periods the inline matrix covers, newest first; an upper bound, since older periods drop when companies x concepts x periods is too large to return. The dataframe holds the full series.',
});

/**
 * The calendar year SEC frames a fiscal year ending on `end` under: the year its
 * second half starts in. A year ending 2025-06-30 is `CY2025`, one ending
 * 2025-06-27 or 2026-05-31 is `CY2024` / `CY2025` — the day after the end, six
 * months back, lands in that year. Checked against SEC's frames for two
 * late-June 52/53-week filers (Seagate, Western Digital): every year ending
 * 2008-06-27 through 2026-07-03 matches but the one both ended 2012-06-29, which
 * SEC frames `CY2012` — why a framed duration's own key wins in {@link fiscalYearKeys}.
 */
function frameYearOfFiscalYear(end: string): string {
  const day = new Date(`${end}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  day.setUTCMonth(day.getUTCMonth() - 6);
  return `CY${day.getUTCFullYear()}`;
}

/**
 * The annual period key of each fiscal year a companyfacts payload closes, by its
 * end date — each annual report's own year and the comparative years it restates
 * ({@link filerFiscalYearEndsWithComparatives}), so the first XBRL report's
 * prior-year balance keys too.
 *
 * The key is the frame SEC gives an annual duration ending that day, read from
 * any concept in the payload — so a balance lands beside its fiscal year's income
 * lines whether or not those lines are in the matrix. A year with no framed
 * duration ending on its last day takes the year SEC's framing would give it
 * ({@link frameYearOfFiscalYear}), so the balance still sits where that year's
 * income lines would.
 */
function fiscalYearKeys(facts: CompanyFactsResponse): Map<string, string> {
  const keys = new Map<string, string | undefined>(
    filerFiscalYearEndsWithComparatives(facts).map((end) => [end, undefined]),
  );
  for (const namespace of Object.values(facts.facts)) {
    for (const concept of Object.values(namespace)) {
      for (const values of Object.values(concept.units)) {
        if (!Array.isArray(values)) continue;
        for (const { end, frame } of values) {
          if (frame && keys.has(end) && keys.get(end) === undefined && ANNUAL_FRAME.test(frame)) {
            keys.set(end, frame);
          }
        }
      }
    }
  }
  return new Map([...keys].map(([end, frame]) => [end, frame ?? frameYearOfFiscalYear(end)]));
}

/** The cell an instant frame points to. A balance fits there, a short duration does not. */
function instantKey(
  unit: FramedUnit,
  periodType: 'annual' | 'quarterly',
  fiscalYearKey: () => ReadonlyMap<string, string>,
): string | undefined {
  return periodType === 'annual' ? fiscalYearKey().get(unit.end) : unit.frame.slice(0, -1);
}

/**
 * A full quarter or year keys on its frame. A balance keys on the calendar
 * quarter or the fiscal year it closes, leaving interim and cover-date
 * snapshots out of the annual matrix (#171). SEC also frames a few weeks as
 * an instant, but the comparison can only name that value by its dates (#405).
 */
function periodKey(
  unit: FramedUnit,
  periodType: 'annual' | 'quarterly',
  fiscalYearKey: () => ReadonlyMap<string, string>,
): string | undefined {
  const duration = periodType === 'annual' ? ANNUAL_FRAME : QUARTER_FRAME;
  if (duration.test(unit.frame)) return unit.frame;
  return isSnapshot(unit) ? instantKey(unit, periodType, fiscalYearKey) : undefined;
}

/** One value placed in the matrix; `frame` repeats `period` for a quarter SEC gives no frame. */
type AlignedRow = FramedUnit & SeriesRow & Pick<QuarterRow, 'derivedFrom'>;

/** One company-concept pair as read, held until the caveats about its series can be worded. */
interface CheckedLine {
  concept: string;
  /** For a concept with values but none of the period type compared, the related tags with one (#395). */
  lacked?: RelatedTagPeriod[];
  /** The concept's own newest value; absent for a gap whose tags hold none. */
  newest: FramedUnit | QuarterRow | undefined;
  /** The related tags that are the parts of the concept's total ({@link totalPartsFor}). */
  parts: readonly string[];
  related: RelatedTagReading[];
  /** The tag describing the line; absent for a gap. */
  resolved?: { tag: string; label: string };
}

/** A related tag a gap's company reports, with the period type that reaches it when the requested one cannot. */
interface LeverTag extends RelatedTag {
  /** Only get_financials can read a short duration, under `all`. */
  periodType?: 'annual' | 'quarterly' | 'all';
}

/** The related tags that answer a concept's gap, and the companies they answer it for. */
interface RelatedLever {
  companies: string[];
  concept: string;
  /** Each company whose own tags hold only the other period type, with the tags that have this one. */
  lacked: Array<{ company: string; periods: readonly RelatedTagPeriod[] }>;
  parts: readonly string[];
  tags: LeverTag[];
}

/**
 * The newest period of the type compared under each related tag, for the companies whose own
 * tags hold only the other type (#395): ` Newest annual ProfitLoss period: for A and B,
 * CY2025 (period ending 2025-12-31); for C, CY2025 (period ending 2026-03-31).` Empty when
 * a lever has no such company.
 */
function newestLeverPeriods(
  lacked: RelatedLever['lacked'],
  compared: 'annual' | 'quarterly',
): string {
  const rows = lacked.flatMap(({ company, periods }) =>
    periods.map(({ end, period, tag }) => ({
      company,
      newest: `${period} (period ending ${end})`,
      tag,
    })),
  );
  return [...Map.groupBy(rows, ({ tag }) => tag)]
    .map(([tag, held]) => {
      const spans = [...Map.groupBy(held, ({ newest }) => newest)].map(
        ([newest, group]) => `for ${AND.format(group.map(({ company }) => company))}, ${newest}`,
      );
      return ` Newest ${compared} ${tag} period: ${spans.join('; ')}.`;
    })
    .join('');
}

/**
 * One sentence group per lever for the `no_comparable_data` hint: who reports which
 * related tags, what each covers, and the call that compares them. Several tags naming a
 * concept's whole total carry the sum once per concept, however many levers it has (#319).
 */
function relatedLeverSentences(
  levers: readonly RelatedLever[],
  compared: 'annual' | 'quarterly',
): string[] {
  const summed = new Set<string>();
  return levers.map(({ companies, concept, lacked, parts, tags }) => {
    const newest = newestLeverPeriods(lacked, compared);
    const reporters = `${AND.format(companies)} ${companies.length === 1 ? 'reports' : 'report'}`;
    const calls = [...Map.groupBy(tags, ({ periodType }) => periodType)].map(
      ([periodType, group]) => {
        const names = group.map(({ tag }) => `"${tag}"`);
        if (periodType === 'all') {
          return `${OR.format(names)} as concept to secedgar_get_financials with period_type: "all"`;
        }
        return `${AND.format(names)} in concepts${periodType ? ` with period_type: "${periodType}"` : ''}`;
      },
    );
    const action = tags.some(({ periodType }) => periodType === 'all') ? 'read' : 'compare';
    const [first] = tags;
    if (tags.length === 1 && first) {
      return `${reporters} ${first.tag}, which has a different definition and is never substituted for ${concept}: ${first.note} Pass ${calls[0]} to ${action} it.${newest}`;
    }
    const definitions = relatedTagDefinitions(tags, summed.has(concept) ? [] : parts);
    summed.add(concept);
    return `${reporters} ${AND.format(tags.map(({ tag }) => tag))}. Each has a different definition, and none is substituted for ${concept}. ${definitions} Pass ${calls.join(', and ')}${calls.length > 1 ? ',' : ''} to ${action} them.${newest}`;
  });
}

/** One aligned value in the comparison matrix. */
interface Cell {
  accession_number: string;
  cik: string;
  company: string;
  concept: string;
  derived_from?: DerivedFromOutput;
  form: string;
  frame: string;
  period: string;
  period_end: string;
  tag: string;
  taxonomy: string;
  unit: string;
  value: number;
}

export const compareCompaniesTool = tool('secedgar_compare_companies', {
  description:
    'Compare 2-10 named companies across 1-8 XBRL concepts, aligned on fiscal years (annual) or calendar quarters (quarterly). Use it when the question names the companies: secedgar_get_financials reads one company and one concept over its full history, and secedgar_fetch_frames ranks every reporting company on one concept and period. Values follow the same tag priority as secedgar_get_financials, so the numbers agree. An annual matrix puts each company’s fiscal-year-end balances beside that year’s income-statement lines; a quarterly one puts each balance in the calendar quarter it falls in, and derives a quarter no filing states, such as the fiscal fourth, from two reported totals (marked derived_from). A company that does not resolve and a concept a company does not report are listed, never interpolated or zero-filled, and the rest is compared. The full aligned series is staged as df_<id> for growth rates and spreads — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  enrichment: {
    // Declared so the staged-dataframe pointer reaches the wire at all: the
    // framework parses the handler result against output.extend(enrichment) and
    // strips any key the block does not declare, including the `notice` that
    // ctx.enrich.truncated writes (#104).
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance on deferred inputs, periods the inline matrix dropped, or the staged dataframe.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when the aligned series has more periods than the inline matrix shows.'),
    shown: z.number().optional().describe('Number of periods shown inline.'),
    cap: z.number().optional().describe('The periods cap applied.'),
  },

  errors: [
    {
      reason: 'no_companies_resolved',
      code: JsonRpcErrorCode.NotFound,
      when: 'None of the company inputs read resolved to a CIK; inputs past the caps were not read and are named in deferred_companies and deferred_concepts',
      recovery: 'Use ticker symbols or 10-digit CIK numbers for exact matches.',
    },
    {
      reason: 'no_comparable_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'Companies resolved but not one of them reports any of the requested concepts for the requested period type; any company or concept inputs past the caps are named, unread, in deferred_companies and deferred_concepts',
      recovery:
        'Retry with the taxonomy or related tag the hint names, switch period_type, or discover reported concept names with secedgar_search_concepts.',
    },
    {
      reason: 'unknown_concept',
      code: JsonRpcErrorCode.NotFound,
      when: 'Every requested concept is neither a supported friendly name nor shaped like an XBRL tag, so no request is sent',
      recovery: 'Use a friendly name from secedgar_search_concepts or a valid raw XBRL tag.',
    },
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z.object({
    companies: companiesBatch.schema(true),
    concepts: conceptsBatch.schema(true),
    taxonomy: z
      .enum(TAXONOMIES)
      .default('us-gaap')
      .describe(
        'XBRL taxonomy to resolve concepts under. Use ifrs-full only when every company in the list reports under IFRS; mixing IFRS and US GAAP filers in one call resolves them all under the same taxonomy.',
      ),
    period_type: z
      .enum(['annual', 'quarterly'])
      .default('annual')
      .describe(
        'Align on fiscal years, each under the calendar-year key SEC frames it as (annual), or on calendar quarters (quarterly). A quarter that has no value is named in caveats.',
      ),
    periods: periodsLimit.schema(true),
  }),

  output: z.object({
    period_type: z.string().describe('Period alignment used, echoed from input.'),
    taxonomy: z.string().describe('Taxonomy the concepts resolved under, echoed from input.'),
    periods: z
      .array(z.string())
      .describe(
        'Inline period keys, newest first; fewer than requested when the cell count shrank the window (see notice).',
      ),
    companies: z
      .array(
        z
          .object({
            input: z.string().describe('The company string as supplied.'),
            cik: z.string().describe('Resolved CIK, zero-padded to 10 digits.'),
            name: z.string().describe('Resolved entity name (SEC-conformed).'),
            ticker: z.string().optional().describe('Ticker symbol when SEC lists one.'),
          })
          .describe('One company that contributed to the matrix.'),
      )
      .describe('Companies in the comparison.'),
    failed_companies: z
      .array(
        z
          .object({
            input: z.string().describe('The company string as supplied.'),
            reason: z
              .enum(['not_found', 'ambiguous', 'no_company_facts'])
              .describe(
                'not_found: no CIK matched. ambiguous: several matched; the message lists up to 10. no_company_facts: resolved, but the filer reports no XBRL. Match on this, not the message.',
              ),
            message: z.string().describe('What went wrong and how to fix this one input.'),
          })
          .describe('One company that could not be included.'),
      )
      .describe('Companies excluded from the matrix; the rest still compare.'),
    deferred_companies: z
      .array(z.string())
      .optional()
      .describe('Company inputs past the first 10, unread, as supplied.'),
    concepts: z
      .array(
        z
          .object({
            concept: z.string().describe('Concept as supplied — friendly name or raw XBRL tag.'),
            label: z.string().describe('Human-readable concept label.'),
            units: z
              .array(z.string())
              .describe(
                'Units this concept resolved to across companies; more than one means values are not directly comparable.',
              ),
          })
          .describe('One requested concept and the units it resolved to.'),
      )
      .describe(
        'Concepts covered, in input order; spellings of one concept appear once, under the first.',
      ),
    cells: z
      .array(
        z
          .object({
            cik: z.string().describe('Company CIK, zero-padded to 10 digits.'),
            company: z.string().describe('Company name.'),
            concept: z.string().describe('Concept the value belongs to.'),
            period: z.string().describe('Aligned calendar period key (e.g. "CY2024", "CY2024Q2").'),
            value: z
              .number()
              .describe('Reported value, or a derived one where derived_from is set.'),
            unit: z.string().describe('Unit of measure for this value.'),
            taxonomy: z.string().describe('Taxonomy the value was read from.'),
            tag: z
              .string()
              .describe(
                'XBRL tag this value was reported under; can differ between periods of one company.',
              ),
            frame: z
              .string()
              .describe(
                'Underlying XBRL frame; differs from period for point-in-time concepts (CY2024Q3I under CY2024). A quarter SEC gives no frame repeats its period.',
              ),
            period_end: z
              .string()
              .describe(
                'Period end date (YYYY-MM-DD); differs across off-calendar filers in one aligned period.',
              ),
            form: z.string().describe('Source filing type (10-K, 10-Q, 20-F).'),
            accession_number: z
              .string()
              .describe('Source filing accession number — pass to secedgar_get_filing.'),
            derived_from: derivedFromField,
          })
          .describe('One company-concept-period value.'),
      )
      .describe('Inline matrix values, covering the periods listed in periods[].'),
    gaps: z
      .array(
        z
          .object({
            cik: z.string().describe('Company CIK that reports nothing for this concept.'),
            company: z.string().describe('Company name.'),
            concept: z.string().describe('Concept with no value for this company.'),
            tags_tried: z
              .array(z.string())
              .describe('XBRL tags attempted, in priority order, before giving up.'),
            retry_taxonomy: z
              .enum(TAXONOMIES)
              .optional()
              .describe(
                'Taxonomy this filer reports the concept under; pass it when the requested one holds no value.',
              ),
            retry_tag: z
              .string()
              .optional()
              .describe('Tag the concept resolves to under retry_taxonomy.'),
          })
          .describe('One company-concept pair with no reported value.'),
      )
      .describe(
        'Company-concept pairs with no value in any period, never zero-filled; a pair with values only before the inline window is in caveats instead.',
      ),
    unknown_concepts: z
      .array(
        z
          .object({
            concept: z.string().describe('Concept as supplied, trimmed.'),
            derivation: z
              .string()
              .optional()
              .describe(
                'Formula over supported concepts, when it is a standard combination (e.g., "operating_cash_flow − capex").',
              ),
            suggestions: z
              .array(z.string())
              .describe(
                'Up to three closest supported friendly names. Empty when a derivation applies or no name is close.',
              ),
          })
          .describe('One concept not queried for any company.'),
      )
      .describe(
        'Concepts neither a supported name nor an XBRL tag, reported once rather than as per-company gaps; secedgar_search_concepts lists the supported names.',
      ),
    deferred_concepts: z
      .array(z.string())
      .optional()
      .describe('Inputs naming a concept past the first 8 distinct, unread, as supplied.'),
    caveats: z
      .array(z.string())
      .describe(
        'Warnings (company ones prefixed): a newer taxonomy; an annual report missing XBRL; missing quarters or annual years; mixed reporting bases, period ends, or units; stale lines, related tags, or ASC 606 revenue below Revenues; annual instants off year-end; merged inputs; ticker readings.',
      ),
    dataset: datasetSchema
      .optional()
      .describe(
        'Dataframe of the full aligned series, every period, with cells[] columns; derived marks computed values. Absent when canvas is unavailable.',
      ),
  }),

  async handler(input, ctx) {
    const periods = periodsLimit.apply(input.periods, ctx);
    /**
     * The cap counts company inputs as given — one that fails to resolve, or
     * names a company an earlier input already did, still takes its place — so
     * no input past it is ever resolved (#201, #217).
     */
    const companyInputs = input.companies.slice(0, MAX_COMPANIES);
    const deferredCompanies = input.companies.slice(MAX_COMPANIES);
    /**
     * A name that is neither a catalog entry nor tag-shaped is reported once,
     * apart from the per-company gaps it would otherwise fill with "reports no
     * X" rows. Only a call whose every concept is unknown fails, and it fails
     * before any company is resolved (#128).
     */
    const unknownConcepts: UnknownConcept[] = [];
    /**
     * Each concept is compared once, keyed by what it resolves to — the catalog
     * entry, or the trimmed raw tag — under the first spelling supplied, so
     * `revenue` and `REVENUE` do not double every cell, gap, and caveat. A
     * catalog name and a raw tag it walks stay separate: they are different
     * concepts that share a tag (#145).
     */
    const knownByIdentity = new Map<
      ConceptMapping | string,
      { concept: string; merged: string[] }
    >();
    /**
     * The cap counts distinct known concepts, so a later spelling of one already
     * compared merges into it and an unknown name takes no place; an input that
     * would open a concept past the cap is returned as supplied (#201).
     */
    const conceptInputs: string[] = [];
    const deferredConcepts: string[] = [];
    for (const concept of input.concepts) {
      const unknown = findUnknownConcept(concept);
      if (unknown) {
        if (!unknownConcepts.some((u) => u.concept === unknown.concept)) {
          unknownConcepts.push(unknown);
        }
        conceptInputs.push(concept);
        continue;
      }
      const identity = resolveConcept(concept) ?? concept.trim();
      const known = knownByIdentity.get(identity);
      if (!known) {
        if (knownByIdentity.size === MAX_CONCEPTS) {
          deferredConcepts.push(concept);
          continue;
        }
        knownByIdentity.set(identity, { concept, merged: [] });
      } else if (concept !== known.concept && !known.merged.includes(concept)) {
        known.merged.push(concept);
      }
      conceptInputs.push(concept);
    }
    const knownConcepts = [...knownByIdentity.values()];
    if (knownConcepts.length === 0) {
      const { message, hint } = describeUnknownConcepts(unknownConcepts);
      throw ctx.fail('unknown_concept', message, {
        recovery: { hint },
        unknown_concepts: unknownConcepts,
      });
    }
    companiesBatch.defer(deferredCompanies, ctx);
    conceptsBatch.defer(deferredConcepts, ctx);
    const deferred: Deferred = {
      ...(deferredCompanies.length > 0 ? { deferred_companies: deferredCompanies } : {}),
      ...(deferredConcepts.length > 0 ? { deferred_concepts: deferredConcepts } : {}),
    };

    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);

    /**
     * `merged` holds later inputs naming the same company, read under this one (#217).
     * `listedTicker` is the ticker the company's CIK is listed under, which a match made on a
     * former name lacks. It stays apart from the match's own `ticker`, which tells
     * {@link filerName} that the match carries the listed name.
     */
    const resolvedCompanies: Array<
      CikMatch & { input: string; listedTicker: string | undefined; merged: string[] }
    > = [];
    const failed: Array<{
      input: string;
      reason: 'not_found' | 'ambiguous' | 'no_company_facts';
      message: string;
    }> = [];
    /** One note per input a reading resolved, merged inputs included (#235). */
    const readings: string[] = [];

    for (const supplied of companyInputs) {
      const resolved = await api.resolveCik(supplied, scope);
      if (Array.isArray(resolved) && resolved.length === 0) {
        const note = nonUsListingNote(supplied.trim());
        failed.push({
          input: supplied,
          reason: 'not_found',
          message: `'${supplied}' did not resolve to a CIK. Use a ticker symbol or 10-digit CIK.${note ? ` ${note}` : ''}`,
        });
        continue;
      }
      if (Array.isArray(resolved) && resolved.length > 1) {
        // The message carries the cut alone: failed_companies takes no field beyond its three.
        const { list, showing } = ambiguousMatches(resolved);
        failed.push({
          input: supplied,
          reason: 'ambiguous',
          message: `'${supplied}' matches multiple companies: ${list}. Retry with one of these tickers or 10-digit CIKs.${showing}`,
        });
        continue;
      }
      const match = Array.isArray(resolved) ? resolved[0] : resolved;
      if (!match) continue;
      if (match.reading) readings.push(match.reading);
      const earlier = resolvedCompanies.find((c) => c.cik === match.cik);
      if (!earlier) {
        const listedTicker = match.ticker ?? (await api.cikToTicker(match.cik, scope));
        resolvedCompanies.push({ ...match, input: supplied, listedTicker, merged: [] });
      } else if (supplied !== earlier.input && !earlier.merged.includes(supplied)) {
        earlier.merged.push(supplied);
      }
    }

    if (resolvedCompanies.length === 0) {
      // Each failure's own message, so content[] carries the candidates data.failed_companies
      // does — a text-only client is otherwise told to retry with nothing to pick from (#231).
      const reasons = failed.map((f) => ` ${f.message}`).join('');
      throw ctx.fail(
        'no_companies_resolved',
        `None of the ${deferredCompanies.length > 0 ? 'first ' : ''}${companyInputs.length} supplied companies resolved to a CIK.${reasons}${unreadNote(deferred)}`,
        { failed_companies: failed, ...deferred },
      );
    }

    const targets = knownConcepts.map(({ concept }) => ({
      concept,
      target: resolveConceptTarget(concept, input.taxonomy),
      related: relatedTagsFor(concept, input.taxonomy),
    }));

    const cells: Cell[] = [];
    /** Each company-concept series behind the cells, newest first, with the facts it was read from. */
    const alignedLines: Array<{
      concept: string;
      defined: string[];
      facts: CompanyFactsResponse;
      fiscalYearKey: () => ReadonlyMap<string, string>;
      name: string;
      quarters: QuarterlySeries | undefined;
      related: RelatedTagReading[];
      rows: AlignedRow[];
      target: { tags: readonly string[]; taxonomy: string };
    }> = [];
    const gaps: Array<{
      cik: string;
      company: string;
      concept: string;
      tags_tried: string[];
      retry_taxonomy?: Taxonomy;
      retry_tag?: string;
    }> = [];
    const included: Array<{ input: string; cik: string; name: string; ticker?: string }> = [];
    const unitsByConcept = new Map<string, Set<string>>();
    /** Deduped so a caveat shared by several concepts is stated once. */
    const caveatSet = new Set<string>();
    /** Company-concept pairs an annual matrix left empty for holding only off-year-end snapshots. */
    const offYearEndPairs: string[] = [];
    /** Values that would occupy an otherwise empty cell solely because of their instant frame. */
    const shortPeriods: string[] = [];
    /**
     * What `no_comparable_data`'s hint names, since caveats never reach an error: the
     * companies each other taxonomy answers (#271), and the related tags the gaps'
     * companies report, keyed by concept and the tags a company reports, each with the
     * period type that reaches it when the requested one cannot (#258, #270, #319).
     */
    const retryCompanies = new Map<Taxonomy, string[]>();
    const relatedLevers = new Map<string, RelatedLever>();
    for (const reading of readings) caveatSet.add(reading);
    for (const { input: first, merged } of resolvedCompanies) {
      if (merged.length === 0) continue;
      const one = merged.length === 1;
      caveatSet.add(
        `${merged.map((m) => `'${m}'`).join(' and ')} ${one ? 'names' : 'name'} the same company as '${first}', so the comparison reads ${one ? 'it' : 'them'} once, under '${first}'.`,
      );
    }
    for (const { concept, merged } of knownConcepts) {
      if (merged.length === 0) continue;
      const one = merged.length === 1;
      caveatSet.add(
        `${merged.map((m) => `'${m}'`).join(' and ')} ${one ? 'resolves' : 'resolve'} to the same concept as '${concept}', so the comparison reads ${one ? 'it' : 'them'} once, under '${concept}'.`,
      );
    }

    /**
     * Every company's facts read starts before any is awaited: the pacer spaces them, and a
     * slow answer SEC still gives is never charged to the failure budget, so reads one after
     * another could sum past the client's request timeout. They settle together, and a
     * failure fails the call as the first in input order once none is left running. Under
     * ifrs-full each company's newest XBRL annual report is read behind them (#269). `name` is
     * the one name every cell, gap, caveat, and dataframe row gives the company (#340).
     */
    const factsReads = Promise.allSettled(
      resolvedCompanies.map(async (company) => {
        const facts = await api.tryGetCompanyFacts(company.cik, scope);
        return { company, facts, name: filerName(company, facts?.entityName) ?? company.input };
      }),
    ).then((reads) =>
      reads.map((read) => {
        if (read.status === 'rejected') throw read.reason;
        return read.value;
      }),
    );
    const [companyFacts, reports] = await new AnnualReportReads(
      resolvedCompanies.map((company) => company.cik),
      input.taxonomy,
      ctx,
    ).settle(factsReads);

    /**
     * Per-call single-word TitleCase fallback (#293): fall back to the friendly
     * concept ONLY when no resolved company with facts reports the raw tag, so
     * one comparison column never mixes raw and friendly definitions. When that
     * fallback lands on a friendly concept already requested in this call (e.g.
     * `["equity", "Equity"]` or `["Equity", "equity"]`), merge it into the
     * friendly entry so cells, dataframe rows, and caveats never duplicate.
     */
    const companiesWithFacts = companyFacts.filter(
      ({ facts }) => facts && Object.keys(facts.facts).length > 0,
    );
    const resolvedTargets: Array<{
      concept: string;
      effectiveConcept: string;
      target: ReturnType<typeof resolveConceptTarget>;
      related: ReturnType<typeof relatedTagsFor>;
      usedFallback: boolean;
    }> = [];
    for (const entry of targets) {
      const fallback = resolveTitleCaseFallback(entry.concept, input.taxonomy);
      if (!fallback || companiesWithFacts.length === 0) {
        resolvedTargets.push({ ...entry, effectiveConcept: entry.concept, usedFallback: false });
        continue;
      }
      const rawTag = entry.concept.trim();
      const hasRawFacts = companiesWithFacts.some(({ facts }) => {
        const conceptData = facts?.facts[entry.target.taxonomy]?.[rawTag];
        return Boolean(
          conceptData?.units &&
            Object.values(conceptData.units).some(
              (values) => Array.isArray(values) && values.length > 0,
            ),
        );
      });
      if (hasRawFacts) {
        resolvedTargets.push({ ...entry, effectiveConcept: entry.concept, usedFallback: false });
        continue;
      }
      const fallbackCanonical = resolveConcept(fallback.friendlyName);
      const existingFriendly = fallbackCanonical
        ? knownByIdentity.get(fallbackCanonical)?.concept
        : undefined;
      if (existingFriendly !== undefined) {
        caveatSet.add(
          `No company in this comparison reports raw XBRL tag "${rawTag}" under ${entry.target.taxonomy}; fell back to friendly concept "${fallback.friendlyName}" and merged '${entry.concept}' with '${existingFriendly}' so the comparison reads it once.`,
        );
        continue;
      }
      caveatSet.add(
        `No company in this comparison reports raw XBRL tag "${rawTag}" under ${entry.target.taxonomy}; fell back to friendly concept "${fallback.friendlyName}" (${fallback.target.tags.join(', ')}) for "${entry.concept}". Pass "${fallback.friendlyName}" in lowercase to query the friendly concept directly.`,
      );
      resolvedTargets.push({
        concept: entry.concept,
        effectiveConcept: fallback.friendlyName,
        target: fallback.target,
        related: relatedTagsFor(fallback.friendlyName, input.taxonomy),
        usedFallback: true,
      });
    }

    for (const { company, facts, name } of companyFacts) {
      if (!facts || Object.keys(facts.facts).length === 0) {
        failed.push({
          input: company.input,
          reason: 'no_company_facts',
          message: `'${company.input}' (CIK ${company.cik}) has no XBRL facts on file. Read its filings directly with secedgar_search_filings.`,
        });
        continue;
      }
      included.push({
        input: company.input,
        cik: company.cik,
        name,
        ...(company.listedTicker ? { ticker: company.listedTicker } : {}),
      });

      const retryUnder = (taxonomy: Taxonomy) => {
        const names = retryCompanies.get(taxonomy) ?? [];
        if (!names.includes(name)) names.push(name);
        retryCompanies.set(taxonomy, names);
      };
      /**
       * A profile the other taxonomy carries further (#271) is named per company, ahead
       * of its other caveats: a per-gap retry misses a filer whose stale namespace still
       * answers (Toyota under us-gaap), and `taxonomy` applies to every company in a call.
       */
      const newer = newerTaxonomy(facts, input.taxonomy, TAXONOMIES);
      if (newer) {
        retryUnder(newer.input);
        caveatSet.add(
          `${name}: Retry with taxonomy: "${newer.input}" in a separate call — this company’s financial statements run through a period ending ${newer.newest} under ${newer.input}, against ${newer.requestedNewest || 'none'} under ${input.taxonomy}, and taxonomy applies to every company in a call.`,
        );
      }

      if (!hasAnnualReport(facts)) {
        // The caveat carries the earlier-holder reading, already listed above on its own (#359).
        if (company.earlierHolderReading) caveatSet.delete(company.earlierHolderReading);
        caveatSet.add(
          `${name}: ${newRegistrantCaveat(company, { periodType: input.period_type, retryPeriodTypes: ['quarterly'] })}`,
        );
      }
      const recasts =
        input.period_type === 'quarterly' ? companyRecastDates(facts, input.taxonomy) : [];
      /** Read once, and only when an annual matrix meets an instant. */
      let yearKeys: Map<string, string> | undefined;
      const fiscalYearKey = () => {
        yearKeys ??= fiscalYearKeys(facts);
        return yearKeys;
      };
      /**
       * A gap names the taxonomy that answers it — only for a concept with no framed
       * value under the requested one, so a gap the annual matrix or `period_type`
       * emptied names none (#271) — and keeps for the error hint every related tag the
       * company reports past the concept, each with the period type that reaches it when
       * the requested one holds none of it, so the hint's call returns it (#270, #319),
       * and every one that has the period type the concept lacks (#395).
       */
      const gap = (
        { concept, lacked = [], newest, related, parts }: CheckedLine,
        effectiveConcept: string,
        usedFallback: boolean,
        tagsTried: string[],
      ) => {
        const retry =
          taxonomyRetry(concept, input.taxonomy, facts.facts, TAXONOMIES) ??
          (usedFallback
            ? taxonomyRetry(effectiveConcept, input.taxonomy, facts.facts, TAXONOMIES)
            : undefined);
        gaps.push({
          cik: company.cik,
          company: name,
          concept,
          tags_tried: tagsTried,
          ...(retry ? { retry_taxonomy: retry.input, retry_tag: retry.tag } : {}),
        });
        if (retry) retryUnder(retry.input);
        const otherType = input.period_type === 'annual' ? 'quarterly' : 'annual';
        const ahead = relatedTagsAhead(newest, related);
        const tags = relatedTagsFor(effectiveConcept, input.taxonomy).flatMap(
          ({ tag, note }): LeverTag[] => {
            if (lacked.some((period) => period.tag === tag)) return [{ tag, note }];
            if (!ahead.some((reading) => reading.tag === tag)) return [];
            const series = seriesFromCompanyFacts(facts, 'us-gaap', [tag])?.series ?? [];
            const reached = series.some(
              (unit) => periodKey(unit, input.period_type, fiscalYearKey) !== undefined,
            );
            if (!reached && !series.some((unit) => periodKey(unit, otherType, fiscalYearKey)))
              return [{ tag, note, periodType: 'all' }];
            return [{ tag, note, ...(reached ? {} : { periodType: otherType }) }];
          },
        );
        if (tags.length === 0) return;
        const key = [
          concept,
          ...tags.flatMap(({ tag, periodType }) => [tag, periodType ?? '']),
        ].join('\u0000');
        const lever = relatedLevers.get(key) ?? {
          companies: [],
          concept,
          lacked: [],
          parts,
          tags,
        };
        lever.companies.push(name);
        if (lacked.length > 0) lever.lacked.push({ company: name, periods: lacked });
        relatedLevers.set(key, lever);
      };
      /**
       * Every company-concept pair, held until this company's concepts are all read —
       * see the reference below. A gap has no series to call stale and keeps only the
       * related-tag pointer, read from the same payload (#258).
       */
      const checkedLines: CheckedLine[] = [];
      for (const { concept, effectiveConcept, target, related, usedFallback } of resolvedTargets) {
        const series = seriesFromCompanyFacts(
          facts,
          target.taxonomy,
          target.tags,
          target.tagSelection,
        );
        const quarters =
          series && input.period_type === 'quarterly'
            ? companyQuarterlySeries(facts, target, series, recasts)
            : undefined;
        const checked: CheckedLine = {
          concept,
          newest: newestValue(series?.series[0], quarters?.rows[0]),
          related: relatedTagReadings(facts, related),
          parts: totalPartsFor(effectiveConcept, input.taxonomy),
        };
        if (!series || !checked.newest) {
          gap(checked, effectiveConcept, usedFallback, series?.tagsTried ?? target.tags);
          checkedLines.push(checked);
          continue;
        }

        /**
         * Series is newest-first, so the first frame mapping to a period key wins
         * and later (older) frames for the same key are skipped. An annual matrix
         * keys only fiscal-year-end instants, one per fiscal year, so no interim
         * snapshot can take a year's place. A quarter SEC gives no frame joins under the
         * calendar key it falls in, and has no cell when another quarter holds that key.
         */
        const seen = new Set<string>();
        const aligned: AlignedRow[] = [];
        const units = unitsByConcept.get(concept) ?? new Set<string>();
        /** Newest instant an annual matrix left out for not falling on a fiscal-year end. */
        let offYearEnd: FramedUnit | undefined;
        const unframed = (quarters?.rows ?? []).flatMap((row) =>
          !row.frame && QUARTER_FRAME.test(row.period) ? [{ ...row, frame: row.period }] : [],
        );
        const values: Array<FramedUnit & Pick<QuarterRow, 'derivedFrom'>> = [
          ...series.series,
          ...unframed,
        ].sort((a, b) => b.end.localeCompare(a.end));
        const short = new Map<string, FramedUnit>();
        for (const unit of values) {
          if (isShortDuration(unit)) {
            const key = instantKey(unit, input.period_type, fiscalYearKey);
            if (key && !short.has(key)) short.set(key, unit);
            continue;
          }
          const period = periodKey(unit, input.period_type, fiscalYearKey);
          if (!period && input.period_type === 'annual' && isSnapshot(unit)) offYearEnd ??= unit;
          if (!period || seen.has(period)) continue;
          seen.add(period);
          units.add(unit.unit);
          aligned.push({ ...unit, period });
          cells.push({
            cik: company.cik,
            company: name,
            concept,
            period,
            value: unit.val,
            unit: unit.unit,
            taxonomy: series.taxonomy,
            tag: unit.tag,
            frame: unit.frame,
            period_end: unit.end,
            form: unit.form,
            accession_number: unit.accn,
            ...derivedFromOf(unit),
          });
        }

        for (const [key, unit] of short) {
          if (seen.has(key)) continue;
          shortPeriods.push(
            `${name} / ${concept}: ${unit.val} ${unit.unit} from ${unit.start} to ${unit.end} spans only a few weeks. SEC assigned frame ${unit.frame}, but the value cannot fill ${key}.`,
          );
        }
        if (seen.size === 0) {
          checked.lacked = relatedTagPeriods(
            companyFactsUnits(facts, target.taxonomy, target.tags),
            facts,
            related,
            input.period_type,
            (framed, unitFacts) => quarterlySeries(framed, unitFacts, recasts).rows,
          );
          gap(checked, effectiveConcept, usedFallback, series.tagsTried);
          // The gap alone would read as "never reported" for a cover-date or interim-only line.
          if (offYearEnd) {
            caveatSet.add(
              `${name} / ${concept}: every value is a point-in-time snapshot off the company’s fiscal-year ends (newest ${offYearEnd.end}, frame ${offYearEnd.frame}), so the annual matrix holds none — period_type "quarterly" aligns them on calendar quarters.`,
            );
            offYearEndPairs.push(`${name} / ${concept} (newest ${offYearEnd.end})`);
          }
          checkedLines.push(checked);
          continue;
        }
        unitsByConcept.set(concept, units);
        alignedLines.push({
          concept,
          defined: relatedTagsAhead(checked.newest, checked.related).map(({ tag }) => tag),
          facts,
          fiscalYearKey,
          name,
          quarters,
          related: checked.related,
          rows: aligned,
          target,
        });
        checkedLines.push({ ...checked, resolved: { tag: series.tag, label: series.label } });
      }

      /**
       * A concept whose series stops years back for this filer alone sits next to
       * current values from the other companies, and the spread reads as a
       * business fact unless the gap is named — whether the cause is a retired tag
       * (#98) or a current one the filer stopped tagging (#102). Measured against
       * this company's own newest reported period, so a filer that is simply
       * behind on everything is not flagged concept by concept. Every related tag the
       * company reports past the concept's own series is named in its place (#258, #319).
       */
      const reference = newestReportedPeriod(facts, input.taxonomy);
      // The newest annual report SEC's XBRL data lacks, named once per company (#269).
      const report = reports.get(company.cik);
      const reportGap = report && annualReportGapCaveat(facts, report, reference);
      if (reportGap) caveatSet.add(`${name}: ${reportGap}`);
      for (const { concept, lacked = [], newest, related, parts, resolved } of checkedLines) {
        const staleness = resolved
          ? seriesStalenessCaveats(resolved.tag, resolved.label, newest, {
              date: reference,
              kind: 'reported-period',
            })
          : [];
        for (const caveat of [
          ...conceptLineCaveats(newest, related, staleness, parts),
          ...relatedTagPeriodCaveats(input.period_type, lacked, {
            parts,
            pointed: relatedTagsAhead(newest, related),
          }),
        ]) {
          caveatSet.add(`${name} / ${concept}: ${caveat}`);
        }
      }
    }

    if (cells.length === 0) {
      const unknownNote =
        unknownConcepts.length > 0 ? ` ${describeUnknownConcepts(unknownConcepts).message}` : '';
      /**
       * Caveats never reach an error. Name excluded short periods and
       * off-year-end snapshots here so neither reads as unreported.
       */
      const message =
        shortPeriods.length > 0
          ? `None of the ${included.length} resolved companies has a comparable ${input.period_type} value. ${shortPeriods.join(' ')}${offYearEndPairs.length ? ` Snapshots off fiscal-year ends: ${offYearEndPairs.join('; ')}.` : ''}`
          : offYearEndPairs.length > 0
            ? `None of the ${included.length} resolved companies has a value an annual matrix can hold. Every value found is a point-in-time snapshot dated off its company’s fiscal-year ends — a cover-page or interim date, which an annual matrix cannot pair with fiscal-year-end income lines: ${offYearEndPairs.join('; ')}.`
            : `None of the ${included.length} resolved companies report any of the requested concepts for ${input.period_type} periods.`;
      /**
       * The levers the payloads support, in order: the other taxonomy (#271), the
       * related tags (#270), quarterly alignment of off-year-end snapshots (#171). Each
       * is one call with the same other inputs; with none, the generic next steps.
       */
      const levers = [
        ...[...retryCompanies].map(
          ([taxonomy, names]) =>
            `Retry with taxonomy: "${taxonomy}" — ${AND.format(names)} ${names.length === 1 ? 'reports' : 'report'} under ${taxonomy}.`,
        ),
        ...relatedLeverSentences([...relatedLevers.values()], input.period_type),
        ...(offYearEndPairs.length > 0 ? [QUARTERLY_SNAPSHOT_HINT] : []),
        ...(shortPeriods.length > 0
          ? ['Read the short periods with secedgar_get_financials and period_type: "all".']
          : []),
      ];
      throw ctx.fail(
        'no_comparable_data',
        `${message}${unknownNote}${unreadNote(deferred)}`,
        {
          gaps,
          ...(unknownConcepts.length > 0 ? { unknown_concepts: unknownConcepts } : {}),
          ...deferred,
          recovery: {
            hint:
              levers.length > 0
                ? levers.join(' ')
                : 'Switch period_type, or discover reported concept names with secedgar_search_concepts.',
          },
        },
        {
          literals: [
            ...retryCompanies.keys(),
            ...[...relatedLevers.values()].flatMap(({ tags }) => tags.map(({ tag }) => tag)),
          ],
        },
      );
    }

    const allPeriods = [...new Set(cells.map((c) => c.period))].sort((a, b) => b.localeCompare(a));
    const cellsPerPeriod = new Map<string, number>();
    for (const cell of cells) {
      cellsPerPeriod.set(cell.period, (cellsPerPeriod.get(cell.period) ?? 0) + 1);
    }
    /** Newest first, as {@link inlinePeriodCount} reads them. */
    const cellCounts = allPeriods.map((period) => cellsPerPeriod.get(period) ?? 0);
    const inlinePeriods = allPeriods.slice(0, inlinePeriodCount(cellCounts, periods));
    const inlineSet = new Set(inlinePeriods);
    const inlineCells = cells.filter((c) => inlineSet.has(c.period));

    /**
     * The quarters each company has no value for inside the window, by date and reason. The
     * prefix names the concepts too unless the caveat covers every one compared (#332).
     */
    for (const lines of Map.groupBy(alignedLines, ({ facts }) => facts).values()) {
      const name = lines[0]?.name ?? '';
      const inWindow = lines.flatMap(({ concept, quarters, rows }) => {
        const oldest = rows.findLast(({ period }) => inlineSet.has(period));
        return quarters && oldest ? [{ concept, quarters, since: oldest.end }] : [];
      });
      const gaps = inWindow.map(({ concept, quarters, since }) => ({
        concept,
        gaps: quarters.gapsSince(since),
      }));
      for (const { caveat, concepts } of quarterGapCaveats(gaps)) {
        const every = concepts.length === resolvedTargets.length;
        caveatSet.add(`${name}${every ? '' : ` / ${concepts.join(', ')}`}: ${caveat}`);
      }
      const unaligned = new Set(
        inWindow.flatMap(({ quarters, since }) =>
          quarters.rows.flatMap(({ end, period }) =>
            end >= since && !QUARTER_FRAME.test(period) ? [period.replaceAll('/', ' to ')] : [],
          ),
        ),
      );
      if (unaligned.size > 0) {
        caveatSet.add(
          `${name}: the matrix has no cell for ${AND.format([...unaligned])}, because another of its quarters ends nearer that calendar quarter. secedgar_get_financials with period_type: "quarterly" returns every quarter.`,
        );
      }
    }

    // Interior annual holes (#344, over the full aligned series) and restatements separating
    // values shown side by side (#337), per company and concept — both from facts in hand.
    for (const {
      concept,
      defined,
      facts,
      fiscalYearKey,
      name,
      related,
      rows,
      target,
    } of alignedLines) {
      const ownFacts = companyFactsUnits(facts, target.taxonomy, target.tags);
      if (input.period_type === 'annual') {
        const hole = annualHoleCaveat(rows, {
          defined,
          facts: ownFacts,
          periodOf: (fact) =>
            fact.frame
              ? periodKey({ ...fact, frame: fact.frame }, 'annual', fiscalYearKey)
              : undefined,
          related,
          target: 'compare_companies',
          yearEnds: rows[0]?.start === undefined ? filerFiscalYearEndsWithComparatives(facts) : [],
        });
        if (hole) caveatSet.add(`${name} / ${concept}: ${hole}`);
      }
      const caveat = basisBreakCaveat(
        rows.filter(({ period }) => inlineSet.has(period)),
        indexPeriodFacts(ownFacts),
        input.period_type,
      );
      if (caveat) caveatSet.add(`${name} / ${concept}: ${caveat}`);
    }

    /**
     * Period ends inside each inline period. An annual key holds each company's
     * fiscal year under the calendar year SEC frames it as, so fiscal years ending
     * up to a year apart share it; a quarterly key holds calendar quarters, whose
     * cut-offs differ by weeks across fiscal calendars. Every column is checked —
     * the newest can hold one company alone, the filer that has reached it — and
     * one caveat spells out the newest mixed column and names the others.
     */
    const endsByPeriod = new Map<string, Map<string, { company: string; end: string }>>();
    for (const cell of inlineCells) {
      const ends =
        endsByPeriod.get(cell.period) ?? new Map<string, { company: string; end: string }>();
      if (!ends.has(cell.cik)) ends.set(cell.cik, { company: cell.company, end: cell.period_end });
      endsByPeriod.set(cell.period, ends);
    }
    const mixedPeriods = inlinePeriods.flatMap((period) => {
      const ends = [...(endsByPeriod.get(period)?.values() ?? [])];
      return new Set(ends.map((e) => e.end.slice(0, 7))).size > 1 ? [{ period, ends }] : [];
    });
    const [newestMixed, ...olderMixed] = mixedPeriods;
    if (newestMixed) {
      const spread = newestMixed.ends.map((e) => `${e.company} ends ${e.end}`).join(', ');
      const also =
        olderMixed.length > 0 ? `; also inside ${olderMixed.map((m) => m.period).join(', ')}` : '';
      const why =
        input.period_type === 'annual'
          ? 'Each company’s fiscal year sits under the calendar year SEC frames it as, and fiscal years ending months apart share that column'
          : 'Filers on different fiscal calendars land in the same aligned period with cut-off dates weeks apart';
      caveatSet.add(
        `Period ends differ inside ${newestMixed.period} — ${spread}${also}. ${why}, so the comparison is approximate; each cell carries its own period_end.`,
      );
    }
    // Each company's series reads one unit (#146), so a second unit here is another company's.
    for (const [concept, units] of unitsByConcept) {
      if (units.size > 1) {
        caveatSet.add(
          `Concept '${concept}' resolved to more than one unit across these companies (${[...units].join(', ')}). Values in different units are not directly comparable — each cell carries its own unit.`,
        );
      }
    }
    // Check each company's newest shown inline revenue cell against broader `Revenues` (#290).
    for (const { company, facts, name } of companyFacts) {
      if (!facts) continue;
      for (const { concept, effectiveConcept, target } of resolvedTargets) {
        const newestCell = inlineCells.find(
          (c) => c.cik === company.cik && c.concept === concept && !c.derived_from,
        );
        if (!newestCell) continue;
        const caveat = revenueSubsetCaveat(
          effectiveConcept,
          target.taxonomy,
          [
            {
              period: newestCell.frame,
              tag: newestCell.tag,
              unit: newestCell.unit,
              val: newestCell.value,
            },
          ],
          { kind: 'facts', facts },
        );
        if (caveat) caveatSet.add(`${name} / ${concept}: ${caveat}`);
      }
    }

    /**
     * The window follows whichever filer has reached the newest period, so a
     * company reporting a concept only for older periods has no value inline —
     * and, since it does report the concept, no gap either (#144). Each such
     * pair keeps its newest aligned period; companies stay in input order.
     */
    const inlinePairs = new Set(inlineCells.map((c) => `${c.cik}|${c.concept}`));
    const outsideWindow = new Map<string, Map<string, { company: string; newest: string }>>();
    for (const cell of cells) {
      if (inlinePairs.has(`${cell.cik}|${cell.concept}`)) continue;
      const byCompany =
        outsideWindow.get(cell.concept) ?? new Map<string, { company: string; newest: string }>();
      const known = byCompany.get(cell.cik);
      if (!known || cell.period.localeCompare(known.newest) > 0) {
        byCompany.set(cell.cik, { company: cell.company, newest: cell.period });
      }
      outsideWindow.set(cell.concept, byCompany);
    }

    let dataset: { name: string; row_count: number; expires_at: string } | undefined;
    const bridge = getCanvasBridge();
    if (bridge) {
      const registered = await bridge.registerDataframe(ctx, {
        rows: cells.map(({ derived_from, ...cell }) => ({
          ...cell,
          ...derivedFromColumns(derived_from),
        })),
        typeWhenAllNull: DERIVED_COLUMN_TYPES,
        sourceTool: 'secedgar_compare_companies',
        queryParams: {
          companies: included.map((c) => c.cik),
          concepts: conceptInputs,
          taxonomy: input.taxonomy,
          period_type: input.period_type,
        },
      });
      if (registered) dataset = toDatasetField(registered);
    }

    /**
     * The one change to the call that widens the inline window, and how many of the newest
     * periods it can bring inline (#341). `reach` is the window's length at the most
     * `periods` allows: below it raising `periods` helps, and where the cell ceiling holds
     * it under `periods` narrowing the call does. At `periods` equal to `reach`, neither
     * does alone. Read only when the window dropped periods.
     */
    const reach = inlinePeriodCount(cellCounts, MAX_PERIODS);
    let widen: { action: string; reaches: number } | undefined;
    if (periods < reach) widen = { action: 'raise periods', reaches: reach };
    else if (reach < periods) widen = { action: 'narrow companies or concepts', reaches: periods };

    // One line per concept in input order, after registration so it can name a table that exists.
    for (const { concept } of resolvedTargets) {
      const outside = [...(outsideWindow.get(concept)?.values() ?? [])];
      if (outside.length === 0) continue;
      const named = outside.map((m) => `${m.company} (newest ${m.newest})`).join(', ');
      const subject = outside.length === 1 ? 'It' : 'Each';
      const reaches = widen?.reaches ?? 0;
      const reached = outside.filter(({ newest }) => allPeriods.indexOf(newest) < reaches);
      const elsewhere = readElsewhere(
        outside.length,
        reached.map(({ company }) => company),
        widen?.action,
        dataset?.name,
      );
      caveatSet.add(
        `${concept}: no value inside the inline periods (${inlinePeriods.join(', ')}) for ${named}. ${subject} reports ${concept} for earlier periods only; ${elsewhere}.`,
      );
    }

    /**
     * Emitted after registration so the pointer names a table that exists (#104).
     * `notice` is last-wins, so a deferral leads whichever single call fires (#201).
     */
    const deferral = deferralNotice(input.companies.length, deferred);
    const lead = deferral ? `${deferral} ` : '';
    if (allPeriods.length > inlinePeriods.length) {
      let widening: string;
      if (periods < reach) {
        widening = `Raise periods (up to ${MAX_PERIODS}) to fit more periods inline.`;
      } else if (reach < periods) {
        widening = 'Narrow companies or concepts to fit more periods inline.';
      } else if (periods < MAX_PERIODS) {
        widening = `Narrow companies or concepts and raise periods (up to ${MAX_PERIODS}) to fit more periods inline; neither alone adds one.`;
      } else {
        widening = `${MAX_PERIODS} is the most periods the inline matrix shows; secedgar_get_financials returns one company’s full history of a concept.`;
      }
      ctx.enrich.truncated({
        shown: inlinePeriods.length,
        cap: periods,
        guidance: `${lead}Showing the ${inlinePeriods.length} most-recent of ${allPeriods.length} aligned periods. ${
          dataset ? dataframeGuidance(dataset) : widening
        }`,
      });
    } else if (dataset) {
      ctx.enrich.notice(`${lead}${dataframeGuidance(dataset)}`);
    } else if (deferral) {
      ctx.enrich.notice(deferral);
    }

    ctx.log.info('Comparison built', {
      companies: included.length,
      failed: failed.length,
      cells: cells.length,
      datasetName: dataset?.name,
    });

    return {
      period_type: input.period_type,
      taxonomy: input.taxonomy,
      periods: inlinePeriods,
      companies: included,
      failed_companies: failed,
      concepts: resolvedTargets.map(({ concept, target }) => ({
        concept,
        label: target.label,
        units: [...(unitsByConcept.get(concept) ?? [])],
      })),
      cells: inlineCells,
      gaps,
      unknown_concepts: unknownConcepts,
      ...deferred,
      caveats: [...caveatSet, ...shortPeriods],
      dataset,
    };
  },

  format: (result) => {
    // SEC's names and the caller's inputs, failure messages, and caveats render through
    // escapeMarkdownInline here, so content[] reads back the structuredContent value (#221).
    const out = [
      `**Company comparison** — ${result.companies.length} companies x ${result.concepts.length} concepts (${result.taxonomy}, ${result.period_type})`,
      `Periods: ${result.periods.join(', ')}`,
      `Companies: ${result.companies.map((c) => `${escapeMarkdownInline(c.name)} [${escapeMarkdownInline(c.input)} → CIK ${c.cik}${c.ticker ? `, ${c.ticker}` : ''}]`).join('; ')}`,
    ];

    for (const failure of result.failed_companies) {
      out.push(
        `Excluded: ${escapeMarkdownInline(failure.input)} (${failure.reason}) — ${escapeMarkdownInline(failure.message)}`,
      );
    }
    if (result.deferred_companies) {
      out.push(
        `Deferred companies (not read): ${quoted(result.deferred_companies.map(escapeMarkdownInline))}`,
      );
    }

    for (const concept of result.concepts) {
      out.push(
        `Concept: ${concept.label} [${concept.concept}] — units: ${concept.units.join(', ') || 'none'}`,
      );
    }
    for (const unknown of result.unknown_concepts) {
      out.push(
        `Unknown concept: ${escapeMarkdownInline(unknown.concept)} — not queried. ${unknownConceptHint(unknown)}`,
      );
    }
    if (result.deferred_concepts) {
      out.push(
        `Deferred concepts (not read): ${quoted(result.deferred_concepts.map(escapeMarkdownInline))}`,
      );
    }

    // Cells are rendered as a flat, sorted list rather than a lookup grid: every
    // value carries its own provenance, and a company-concept-period with no
    // value is already accounted for under gaps.
    const ordered = [...result.cells].sort(
      (a, b) =>
        a.concept.localeCompare(b.concept) ||
        a.company.localeCompare(b.company) ||
        b.period.localeCompare(a.period),
    );
    out.push('', '### Values');
    for (const cell of ordered) {
      out.push(
        `- ${cell.concept} | ${escapeMarkdownInline(cell.company)} (CIK ${cell.cik}) | ${cell.period} = ${cell.value} ${cell.unit}${derivedFromText(cell.derived_from)} | ${cell.taxonomy}:${cell.tag} | frame ${cell.frame} | ends ${cell.period_end} | ${cell.form} [${cell.accession_number}]`,
      );
    }

    if (result.gaps.length > 0) {
      out.push('', `### Not reported (${result.gaps.length})`);
      for (const gap of result.gaps) {
        out.push(
          `- ${escapeMarkdownInline(gap.company)} (CIK ${gap.cik}) reports no ${result.period_type} ${gap.concept} — tried: ${gap.tags_tried.join(', ')}${
            gap.retry_taxonomy ? ` — resolves under ${gap.retry_taxonomy}` : ''
          }${gap.retry_tag ? ` to ${gap.retry_tag}` : ''}`,
        );
      }
    }

    if (result.dataset) {
      out.push(
        '',
        `Dataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at}) — full aligned series, query with secedgar_dataframe_query.`,
      );
    }

    for (const caveat of result.caveats) out.push('', `Caveat: ${escapeMarkdownInline(caveat)}`);

    return [{ type: 'text', text: out.join('\n') }];
  },
});

/** `secedgar_compare_companies` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createCompareCompaniesTool(options: LimitClampOptions) {
  return withLimitClamps(
    compareCompaniesTool,
    [companiesBatch, conceptsBatch, periodsLimit],
    options,
  );
}
