/**
 * @fileoverview Get historical XBRL financial data for a company.
 * Handles friendly concept name resolution, multi-tag lookup, and automatic deduplication.
 * @module mcp-server/tools/definitions/get-financials
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { AnnualReportReads } from '@/mcp-server/tools/annual-report-reads.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import {
  DERIVED_COLUMN_TYPES,
  derivedFromColumns,
  derivedFromField,
  derivedFromOf,
  derivedFromText,
} from '@/mcp-server/tools/derived-from.js';
import { formatUsd, groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
import { SEC_UPSTREAM_ERRORS } from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { CALLABLE_TAXONOMIES, searchCompanyTags } from '@/services/edgar/company-tags.js';
import {
  describeUnknownConcepts,
  findUnknownConcept,
  resolveConcept,
  resolveConceptTarget,
  resolveTitleCaseFallback,
  type TitleCaseFallback,
} from '@/services/edgar/concept-map.js';
import {
  annualReportGapCaveat,
  conceptLineCaveats,
  describingTag,
  type FramedUnit,
  type MissingPeriodType,
  matchesPeriodType,
  newestReportedPeriod,
  type RelatedTagPeriod,
  type RelatedTagReading,
  rankSeriesUnits,
  relatedTagPeriodCaveats,
  relatedTagPeriods,
  relatedTagReadings,
  relatedTagsAhead,
  relatedTagsFor,
  resolveFrameSeriesByUnit,
  resolveYtdSeriesByUnit,
  type SourcedUnit,
  type StalenessReference,
  seriesStalenessCaveats,
  type TagPrioritizedUnit,
  taxonomyRetry,
  totalPartsFor,
  unitsByKey,
  type YtdUnit,
} from '@/services/edgar/concept-series.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import {
  filerFiscalYearEnds,
  filerFiscalYearEndsWithComparatives,
  hasAnnualReport,
  isAnnualReportForm,
  isQuarterlyForm,
  shiftDate,
} from '@/services/edgar/fact-periods.js';
import { filerName } from '@/services/edgar/filer-name.js';
import { quarterGapCaveats, quarterSum } from '@/services/edgar/fiscal-periods.js';
import { earlierHolderHint, newRegistrantCaveat } from '@/services/edgar/former-tickers.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import { financialRevenueCaveat } from '@/services/edgar/revenue-subset.js';
import { annualHoleCaveat } from '@/services/edgar/series-holes.js';
import {
  basisBreakCaveat,
  firstReported,
  indexPeriodFacts,
  type SeriesRow,
} from '@/services/edgar/series-revisions.js';
import type {
  CompanyConceptUnit,
  CompanyFactsConcept,
  CompanyFactsResponse,
  ConceptTaxonomy,
} from '@/services/edgar/types.js';
import {
  companyRecastDates,
  type QuarterlySeries,
  type QuarterRow,
  quarterlySeries,
  recastDates,
} from '@/services/edgar/unframed-quarters.js';

/** Membership lookup for the taxonomies the `taxonomy` input accepts. */
const CALLABLE_TAXONOMY_SET: ReadonlySet<string> = new Set(CALLABLE_TAXONOMIES);

/**
 * The `no_concept_data` hint's lead when another taxonomy answers the concept
 * (#164). It names the namespace the concept resolves to, which this tool's
 * `taxonomy` accepts as given (`dei` for `shares_outstanding`).
 */
function taxonomyRetryHint(
  concept: string,
  requested: ConceptTaxonomy,
  namespaces: CompanyFactsResponse['facts'],
): string | undefined {
  const name = concept.trim();
  const retry = taxonomyRetry(name, requested, namespaces, CALLABLE_TAXONOMIES);
  if (!retry) return;
  return resolveConcept(name)
    ? `Retry with taxonomy: "${retry.taxonomy}" — ${name} resolves there to ${retry.tag}.`
    : `${name} is reported under ${retry.taxonomy} — retry with taxonomy: "${retry.taxonomy}".`;
}

/**
 * The reported unit key a `unit` input names: exact after `fetch_frames`' dashed
 * spelling (`USD-per-shares`) is folded to SEC's slash, else the one key equal
 * to it ignoring case. `undefined` when no reported key matches.
 */
function matchUnitKey(requested: string, reported: readonly string[]): string | undefined {
  const wanted = requested.trim().replaceAll('-per-', '/');
  if (reported.includes(wanted)) return wanted;
  const folded = reported.filter((key) => key.toLowerCase() === wanted.toLowerCase());
  return folded.length === 1 ? folded[0] : undefined;
}

/**
 * `USD (3 periods, CY2016–CY2018)` — a unit's periods, oldest to newest, each named by
 * its key: a frame, or a year-to-date interval, whose span `joiner` reads ` to `.
 */
function describeUnitPeriods(
  unitKey: string,
  periods: ReadonlyMap<string, SourcedUnit>,
  joiner: '–' | ' to ',
): string {
  const ordered = [...periods].sort(([, a], [, b]) => a.end.localeCompare(b.end));
  const first = ordered[0]?.[0];
  const last = ordered.at(-1)?.[0];
  const span = first === last ? first : `${first}${joiner}${last}`;
  return `${unitKey} (${ordered.length} period${ordered.length === 1 ? '' : 's'}, ${span})`;
}

/** How far back a series names the quarters it lacks. Older ones are seldom asked for. */
const GAP_WINDOW_DAYS = 4 * 366;

/** How long the related-tag reads may take, queue time included, before they are dropped. */
const RELATED_READ_DEADLINE_MS = 3_000;

/** How long the net-income recast-check side reads may take before derived quarters are withheld. */
const RECAST_READ_DEADLINE_MS = 3_000;

/** What the related-tag reads brought back. */
interface RelatedReads {
  /** The facts of each tag SEC answered, under `facts['us-gaap']` as companyfacts holds them. */
  facts: CompanyFactsResponse;
  /** Tags whose read failed or ran out of time, so whether the filer reports them is unknown. */
  unread: string[];
}

/**
 * The filer's related-tag facts (#258), one companyconcept read per tag. Best-effort:
 * each read gets one attempt as a side read, yielding its pacer slot to primary reads
 * (#283), within the remaining budget beside the caller's signal, so a 404, a failure, a
 * stall, or a wait for a slot that outlasts the deadline only leaves that tag out — a
 * cancelled call still fails. `undefined` when the concept has no related tags.
 */
async function readRelatedFacts(
  cik: string,
  tags: readonly string[],
  ctx: Context,
  deadlineMs = RELATED_READ_DEADLINE_MS,
): Promise<RelatedReads | undefined> {
  ctx.signal.throwIfAborted();
  if (tags.length === 0 || deadlineMs <= 0) return;
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException('Related-tag read deadline passed', 'TimeoutError')),
    deadlineMs,
  );
  const scope = new CallScope(AbortSignal.any([ctx.signal, deadline.signal]), {
    singleAttempt: true,
    sideRead: true,
  });
  try {
    const reads = await Promise.allSettled(
      tags.map((tag) => getEdgarApiService().tryGetCompanyConcept(cik, 'us-gaap', tag, scope)),
    );
    ctx.signal.throwIfAborted();
    // Keyed by the catalog's own tag names, never by a string from the response.
    const namespace: Record<string, CompanyFactsConcept> = {};
    const unread: string[] = [];
    for (const [index, tag] of tags.entries()) {
      const read = reads[index];
      if (read?.status === 'rejected') {
        unread.push(tag);
        ctx.log.warning('related-tag companyconcept read failed', {
          cik,
          tag,
          error: read.reason instanceof Error ? read.reason.message : String(read.reason),
        });
      } else if (read?.value) {
        const { description, label, units } = read.value;
        namespace[tag] = { label, units, ...(description ? { description } : {}) };
      }
    }
    return { facts: { facts: { 'us-gaap': namespace } }, unread };
  } finally {
    clearTimeout(timer);
  }
}

/** `limit`: inline slice caps at 100 periods (#302). */
const financialsLimit = limitClamp({
  tool: 'secedgar_get_financials',
  field: 'limit',
  min: 1,
  cap: 100,
  bound: 1000,
  shape: (n) => n.optional(),
  description:
    'Cap the inline data[] to the most-recent N periods (newest-first). The full series is always staged to the dataframe for SQL via secedgar_dataframe_query. Omit to return every period inline.',
});

export const getFinancialsTool = tool('secedgar_get_financials', {
  description:
    'Get historical XBRL financial data for a company. Accepts friendly concept names (e.g., "revenue", "net_income", "assets") or raw XBRL tags. Discover available friendly names with secedgar_search_concepts. Handles historical tag changes and deduplicates data automatically. A quarter no filing states, such as the fiscal fourth, is derived from two reported totals and marked with derived_from. The full series is also staged as df_<id> when a canvas is available — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query.',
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
        'Guidance when the inline series was capped or the full series is staged as a dataframe.',
      ),
    truncated: z.boolean().optional().describe('True when the inline data[] was capped by limit.'),
    shown: z.number().optional().describe('Number of periods shown inline.'),
    cap: z.number().optional().describe('The limit cap applied.'),
    resolvedAs: resolvedAsField,
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  errors: [
    {
      reason: 'company_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The company input does not resolve to a CIK',
      recovery: 'Use a ticker symbol or 10-digit CIK number for an exact match.',
    },
    {
      reason: 'ambiguous_company',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The company input resolves to multiple entities and the target is ambiguous',
      recovery: 'Use a ticker symbol or 10-digit CIK from the matches list for an exact match.',
    },
    {
      reason: 'unknown_concept',
      code: JsonRpcErrorCode.NotFound,
      when: 'The concept input is neither a supported friendly name nor shaped like an XBRL tag, so no request is sent',
      recovery: 'Use a friendly name from secedgar_search_concepts or a valid raw XBRL tag.',
    },
    {
      reason: 'no_concept_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'The company does not report any XBRL data for the resolved concept and taxonomy',
      recovery:
        'Retry with the taxonomy the hint names, try a raw XBRL tag, or use a related concept.',
    },
    {
      reason: 'no_frame_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'Concept exists but has no frame-aligned (standard calendar period) entries',
      recovery: 'Try a related concept that reports against standard calendar periods.',
    },
    {
      reason: 'no_period_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'Concept has data but the period_type filter excluded all of it — under "annual", an instant concept with no value dated on a fiscal-year end',
      recovery:
        'Read the related tag the hint names, or switch period_type to "quarterly" or "all" to read every reported period.',
    },
    {
      reason: 'no_unit_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'The unit input names a unit the resolved concept is not reported in for this company',
      recovery: 'Pass one of the units the error lists, or omit unit to read the default series.',
    },
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z.object({
    company: z
      .string()
      .min(1)
      .describe('Ticker ("AAPL", preferred: the exact lookup), company name, or CIK.'),
    concept: z
      .string({
        error: (issue) =>
          issue.input === undefined
            ? 'Required — pass one concept name per call (e.g., "revenue"); secedgar_search_concepts lists the names, or call secedgar_get_snapshot for the latest value of every supported concept for a company'
            : undefined,
      })
      .min(1)
      .describe(
        'Friendly name ("revenue", "eps_diluted") or raw XBRL tag ("AccountsPayableCurrent"). Friendly names follow historical tag changes and match in any case or separator form, in lowerCamelCase ("operatingIncome"), or by label ("capital_expenditures" for capex); UpperCamelCase is always a raw tag.',
      ),
    taxonomy: z
      .enum(CALLABLE_TAXONOMIES)
      .default('us-gaap')
      .describe(
        'XBRL taxonomy. us-gaap for US companies, ifrs-full for foreign filers, dei for entity info (shares outstanding).',
      ),
    period_type: z
      .enum(['annual', 'quarterly', 'all', 'ytd'])
      .optional()
      .describe(
        'Annual (FY) or quarterly (Q1-Q4) periods; "all" returns both. "ytd" returns only year-to-date values: 10-Q/6-K durations longer than a quarter, keyed by start/end. An instant concept\'s "annual" is its fiscal-year-end values. Omitted: "annual", or an instant concept\'s full series.',
      ),
    unit: z
      .string()
      .min(1)
      .optional()
      .describe(
        'SEC unit key, for a concept reported in several (e.g. "ZAR" beside a "USD" translation, or "USD/EUR"); "USD-per-shares" reads as "USD/shares". Omitted: the unit of the newest value, then the one with more periods; caveats name the other units.',
      ),
    limit: financialsLimit.schema(true),
  }),
  // Other spellings of the company parameter in use across tools (#115).
  inputAliases: { ticker: 'company', cik: 'company', ticker_or_cik: 'company' },

  output: z.object({
    company: z.string().describe('Resolved entity name (SEC-conformed).'),
    cik: z.string().describe('Resolved CIK, zero-padded to 10 digits.'),
    concept: z.string().describe('XBRL tag behind the newest value; each row names its own tag.'),
    label: z.string().describe('Taxonomy label of the concept tag.'),
    description: z
      .string()
      .optional()
      .describe(
        'Tag definition and any catalog notes on scope or sign. The definition is often absent for extension tags and older concepts.',
      ),
    unit: z
      .string()
      .describe(
        'Unit of every value in data (e.g., "USD", "USD/shares"): the unit input (an unreported one fails with no_unit_data), else the newest value\'s unit, then the one with more periods.',
      ),
    data: z
      .array(
        z
          .object({
            period: z
              .string()
              .describe(
                'Calendar period label (e.g., "CY2023", "CY2023Q3"), or the start/end interval: under ytd, and for a quarter whose label another one holds.',
              ),
            value: z
              .number()
              .describe('Reported value, or a derived one where derived_from is set.'),
            start: z
              .string()
              .optional()
              .describe('Period start date (YYYY-MM-DD). Duration items only.'),
            end: z.string().describe('Period end date (YYYY-MM-DD).'),
            fiscal_year: z
              .number()
              .nullable()
              .describe(
                "Fiscal year of the source filing, not of the data period (restated comparatives carry the filing's year); key time on end. Null when not encoded.",
              ),
            fiscal_period: z
              .string()
              .nullable()
              .describe(
                'Fiscal period of the source filing (FY, Q1–Q4), not of the data period. Null when not encoded.',
              ),
            form: z
              .string()
              .describe(
                'Source filing type (10-K, 10-Q); for a derived value, that of its longer duration.',
              ),
            filed: z.string().describe('Date the source filing was submitted (YYYY-MM-DD).'),
            accession_number: z
              .string()
              .describe('Source filing accession number for secedgar_get_filing.'),
            tag: z
              .string()
              .describe(
                'XBRL tag this value was reported under; differs from concept when an older or successor tag answers this period.',
              ),
            first_reported: z
              .object({
                value: z.number().describe('The value before any restatement.'),
                accession_number: z.string().describe('Accession number of its filing.'),
                filed: z.string().describe('Its filing date (YYYY-MM-DD).'),
              })
              .optional()
              .describe(
                "Earliest value SEC's XBRL data holds for this period under this tag. Present only when a later filing changed it by more than rounding.",
              ),
            derived_from: derivedFromField,
          })
          .describe('One reported value with its period, source filing, and tag.'),
      )
      .describe(
        "Deduplicated series, newest first, one value per period. A proxy-framed period takes the filer's own report; an annual frame held by a 10-Q trailing-twelve-month figure is left out. An instant's annual values are its fiscal-year-end values (CY2025Q2I for a June year end).",
      ),
    tags_tried: z
      .array(z.string())
      .optional()
      .describe('XBRL tags tried, when a friendly name maps to several.'),
    dataset: datasetSchema
      .optional()
      .describe(
        'Dataframe of the series: company is entity_name, start/end are period_start/period_end, fiscal keys are source_filing_fy/source_filing_fp, first_reported is first_reported_value/_accession/_filed, derived marks computed values; order by period_end. Absent without canvas.',
      ),
    caveats: z
      .array(z.string())
      .optional()
      .describe(
        'Warnings, absent when none: annual reports missing XBRL statements, missing recent quarters and why, missing years, mixed reporting bases, stale series, related tags, ASC 606 revenue below a broader measure or other units.',
      ),
  }),

  async handler(input, ctx) {
    /**
     * A name that is neither a catalog entry nor tag-shaped can match nothing
     * SEC holds, so it fails here — before company resolution, and before the
     * tag is interpolated into a request path (#128).
     */
    const unknown = findUnknownConcept(input.concept);
    if (unknown) {
      const { message, hint } = describeUnknownConcepts([unknown]);
      throw ctx.fail('unknown_concept', message, {
        recovery: { hint },
        concept: unknown.concept,
        suggestions: unknown.suggestions,
        ...(unknown.derivation ? { derivation: unknown.derivation } : {}),
      });
    }

    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);

    // Resolve company to CIK
    const resolved = await api.resolveCik(input.company, scope);
    const match = Array.isArray(resolved) ? resolved[0] : resolved;
    if (!match) {
      const note = nonUsListingNote(input.company.trim());
      throw ctx.fail(
        'company_not_found',
        `Company '${input.company}' not found.${note ? ` ${note}` : ''}`,
      );
    }
    if (Array.isArray(resolved) && resolved.length > 1) {
      const { list, showing, data } = ambiguousMatches(resolved);
      throw ctx.fail(
        'ambiguous_company',
        `'${input.company}' matches multiple companies: ${list}. Retry with one of these tickers or 10-digit CIKs.${showing}`,
        data,
      );
    }
    const holderHint = earlierHolderHint(match);

    // Resolve concept to taxonomy + XBRL tag(s). The mapping's own taxonomy wins
    // over the `us-gaap` default (e.g. `dei` for shares_outstanding); ifrs-full
    // uses the confirmed IFRS variants when the mapping has them. Single-word
    // TitleCase inputs (`Equity`, `Cash`, `Revenue`, …) read as raw tags first and
    // fall back to the matching friendly concept when the raw tag carries no facts (#293).
    const rawTag = input.concept.trim();
    let effectiveConcept = input.concept;
    let { label, tagSelection, tags, taxonomy } = resolveConceptTarget(
      input.concept,
      input.taxonomy,
    );
    const rawTaxonomy = taxonomy;

    // Default to "annual" for unset period_type; post-fetch fallback handles instant concepts (#48).
    const effectivePeriodType = input.period_type ?? 'annual';
    /** Year-to-date values are a series of their own, never mixed with frames (#284). */
    const ytd = effectivePeriodType === 'ytd';

    // Read every tag. `tryGetCompanyConcept` returns null for 404 (tag not reported
    // by this company); other errors fail the call.
    /** Taxonomy metadata of every tag that carried values, keyed by tag. */
    const responses = new Map<string, { label: string; description: string | undefined }>();
    const tagsTried: string[] = [];
    /**
     * Each value is augmented with its source tag, the tag's array position, and
     * its unit key: the position resolves collisions by tag priority (#44, index
     * 0 = preferred total), the tag and unit key are the value's provenance and
     * scope the proxy-frame swap (#123, #125).
     */
    const allUnits: TagPrioritizedUnit[] = [];
    const collect = (
      tag: string,
      tagIndex: number,
      units: Record<string, CompanyConceptUnit[]>,
      meta: { label: string; description: string | undefined },
    ) => {
      responses.set(tag, meta);
      for (const [unit, values] of Object.entries(units)) {
        for (const value of values) allUnits.push({ ...value, tag, tagIndex, unit });
      }
    };
    /**
     * The filer's companyfacts payload, read at most once: it answers every tag
     * companyconcept served empty — the same filer's companyfacts carries those
     * facts well-formed — supplies the fiscal-year ends a 10-Q-held annual frame
     * or an instant concept's annual view may need, and backs the no-data probe
     * below. `undefined` until read.
     */
    let facts: CompanyFactsResponse | null | undefined;
    /** The filer's name in the companyconcept payloads, which can carry an empty one (#340). */
    let conceptEntityName = '';
    /** Set when the fiscal-year-end read below fails, leaving those frames untested (#148). */
    let yearEndsUnread = false;

    const unwrapSettled = <T>(settled: PromiseSettledResult<T>[]): T[] =>
      settled.map((read) => {
        if (read.status === 'rejected') throw read.reason;
        return read.value;
      });

    /**
     * Ingest settled companyconcept reads, falling back to `companyfacts` for any tag
     * whose companyconcept payload named the tag but carried no values. SEC serves some
     * filers' units as an object where an array belongs, and the service edge drops
     * those; a well-formed payload always carries a unit, since SEC answers an
     * unreported tag with a 404 (#141).
     */
    const ingestConceptReads = async (
      readTags: readonly string[],
      reads: ReadonlyArray<Awaited<ReturnType<typeof api.tryGetCompanyConcept>>>,
      nsTaxonomy: ConceptTaxonomy,
    ) => {
      const servedEmpty: Array<{ tag: string; tagIndex: number }> = [];
      for (const [tagIndex, tag] of readTags.entries()) {
        if (!tagsTried.includes(tag)) tagsTried.push(tag);
        const resp = reads[tagIndex];
        if (!resp) continue;
        conceptEntityName ||= resp.entityName;
        if (Object.keys(resp.units).length === 0) {
          servedEmpty.push({ tag, tagIndex });
          continue;
        }
        collect(tag, tagIndex, resp.units, {
          label: resp.label,
          description: resp.description ?? undefined,
        });
      }
      if (servedEmpty.length === 0) return;
      if (facts === undefined) facts = await api.tryGetCompanyFacts(match.cik, scope);
      const namespace = facts?.facts[nsTaxonomy];
      for (const { tag, tagIndex } of servedEmpty) {
        const concept = namespace?.[tag];
        if (!concept) continue;
        // An absent label falls back to the concept's own at the return below.
        collect(tag, tagIndex, concept.units, {
          label: concept.label ?? '',
          description: concept.description,
        });
      }
    };

    /**
     * Every tag's companyconcept read starts before any is awaited: the pacer spaces them,
     * and a slow answer SEC still gives is never charged to the failure budget, so reads
     * one after another could sum past the client's request timeout. They settle together,
     * and a failure fails the call as the first in tag order once none is left running.
     * Each related tag (#258) is read beside them, so a concept the filer reports only
     * under one already has its pointer when its own reads come back empty. Under
     * `ifrs-full` the filer's newest XBRL annual report is read from its submissions feed
     * behind them, best-effort (#269).
     */
    let related = relatedTagsFor(input.concept, input.taxonomy);
    const ownReads = Promise.all([
      Promise.allSettled(
        tags.map((tag) => api.tryGetCompanyConcept(match.cik, taxonomy, tag, scope)),
      ),
      readRelatedFacts(
        match.cik,
        related.map((r) => r.tag),
        ctx,
      ),
    ]).then(([settled, relatedRead]) => [unwrapSettled(settled), relatedRead] as const);
    const reportReads = new AnnualReportReads([match.cik], taxonomy, ctx);
    const [[conceptReads, primaryRelatedReads], reports] = await reportReads.settle(ownReads);
    let relatedReads = primaryRelatedReads;
    const report = reports.get(match.cik);
    await ingestConceptReads(tags, conceptReads, taxonomy);

    /**
     * Single-word TitleCase fallback (#293): when the raw tag carried no facts
     * and the lowercased friendly concept maps to a different tag list under the
     * requested taxonomy, read the friendly concept's tags (skipping the already-
     * tried raw tag when it appears in the same taxonomy's ladder, e.g. ifrs-full
     * `Revenue`) and record the substitution for `caveats`.
     */
    let usedFallback: TitleCaseFallback | undefined;
    if (allUnits.length === 0) {
      const fallback = resolveTitleCaseFallback(input.concept, input.taxonomy);
      if (fallback) {
        usedFallback = fallback;
        effectiveConcept = fallback.friendlyName;
        ({ label, tagSelection, tags, taxonomy } = fallback.target);
        related = relatedTagsFor(effectiveConcept, input.taxonomy);
        const alreadyTried = taxonomy === rawTaxonomy ? rawTag : undefined;
        const [fbSettled, fbRelatedReads] = await Promise.all([
          Promise.allSettled(
            tags.map((tag) =>
              tag === alreadyTried
                ? Promise.resolve(null)
                : api.tryGetCompanyConcept(match.cik, taxonomy, tag, scope),
            ),
          ),
          readRelatedFacts(
            match.cik,
            related.map((r) => r.tag),
            ctx,
          ),
        ]);
        const fbReads = unwrapSettled(fbSettled);
        relatedReads = fbRelatedReads;
        await ingestConceptReads(tags, fbReads, taxonomy);
      }
    }

    /**
     * Reads companyfacts for the filer's fiscal-year ends unless a payload is
     * already in hand. Best-effort: a failed read is logged and sets
     * `yearEndsUnread`, which also stops a second attempt, and each caller falls
     * back to the answer it gives without the ends — a read the call's spent failure
     * budget refused included; a cancelled call still fails (#179).
     */
    const readFactsForYearEnds = async () => {
      if (facts !== undefined || yearEndsUnread) return;
      try {
        facts = await api.tryGetCompanyFacts(match.cik, scope);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        yearEndsUnread = true;
        ctx.log.warning('companyfacts read for fiscal-year ends failed', {
          cik: match.cik,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    /**
     * The dates the filer recast an earlier quarter of its own year, which no quarter may be
     * derived across. Its net income shows them: one best-effort side read per tag (single
     * attempt, under its own deadline beside the caller's signal), sent only when a quarter
     * could be derived and this call does not hold those facts already. A 404 is not a failure
     * (the filer does not report that tag); an operational SEC failure withholds unframed and
     * derived quarters rather than deriving without a basis-recast check. A cancelled call
     * still fails.
     */
    const readRecastDates = async (): Promise<
      { ok: true; dates: string[] } | { ok: false; failedTags: string[] }
    > => {
      const derivable = allUnits.some(
        ({ start, tag, unit }) => start && quarterSum(tag, unit) === 'always',
      );
      if (!derivable) return { ok: true, dates: [] };
      if (facts) return { ok: true, dates: companyRecastDates(facts, input.taxonomy) };
      const netIncome = resolveConceptTarget('net_income', input.taxonomy);
      const tagsToRead = netIncome.tags.filter((tag) => !responses.has(tag));
      if (tagsToRead.length === 0) {
        return {
          ok: true,
          dates: recastDates(
            netIncome.tags.flatMap((tag) => allUnits.filter((unit) => unit.tag === tag)),
          ),
        };
      }
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new DOMException('Recast-check read deadline passed', 'TimeoutError')),
        RECAST_READ_DEADLINE_MS,
      );
      const recastScope = new CallScope(AbortSignal.any([ctx.signal, deadline.signal]), {
        singleAttempt: true,
        sideRead: true,
      });
      try {
        const settled = await Promise.allSettled(
          tagsToRead.map((tag) =>
            api.tryGetCompanyConcept(match.cik, netIncome.taxonomy, tag, recastScope),
          ),
        );
        const fetchedUnits: SourcedUnit[] = [];
        const failedTags: string[] = [];
        for (const [index, tag] of tagsToRead.entries()) {
          const read = settled[index];
          if (read?.status === 'rejected') {
            if (ctx.signal.aborted) throw read.reason;
            failedTags.push(tag);
            ctx.log.warning('recast-check companyconcept read failed', {
              cik: match.cik,
              tag,
              error: read.reason instanceof Error ? read.reason.message : String(read.reason),
            });
          } else if (read?.value) {
            for (const [unit, values] of Object.entries(read.value.units)) {
              for (const value of values) fetchedUnits.push({ ...value, tag, unit });
            }
          }
        }
        ctx.signal.throwIfAborted();
        if (failedTags.length > 0) return { ok: false, failedTags };
        const inHand = netIncome.tags
          .filter((tag) => responses.has(tag))
          .flatMap((tag) => allUnits.filter((unit) => unit.tag === tag));
        return { ok: true, dates: recastDates([...inHand, ...fetchedUnits]) };
      } finally {
        clearTimeout(timer);
      }
    };

    /**
     * Each related tag's newest standard-period value (#258): from companyfacts when
     * this call read it, else from the related-tag reads; none when neither is in hand.
     */
    const relatedReadings = (): RelatedTagReading[] => {
      const source = facts ?? relatedReads?.facts;
      return source ? relatedTagReadings(source, related) : [];
    };

    /**
     * Where the concept's own series stands ({@link conceptLineCaveats}). A pointer built
     * from the related-tag reads also names any of them that failed, so one part of a
     * total never reads as all this filer reports (#319).
     */
    const seriesCaveats = (
      newest: FramedUnit | YtdUnit | undefined,
      staleness: readonly string[] = [],
    ): string[] => {
      const readings = relatedReadings();
      const parts = totalPartsFor(effectiveConcept, input.taxonomy);
      const unread =
        !facts && relatedTagsAhead(newest, readings).length > 0 ? (relatedReads?.unread ?? []) : [];
      return [
        ...conceptLineCaveats(newest, readings, staleness, parts),
        ...unread.map(
          (tag) =>
            `Reading ${tag}, another related tag of this concept, failed, so whether this filer reports it too is unknown. Retry to check.`,
        ),
      ];
    };

    /**
     * Collapse to one value per standard calendar period within each unit key —
     * frame-bearing entries only, a proxy-held frame answered by the filer's
     * reporting-form fact, same-frame collisions resolved by tag priority then
     * latest `filed` (#44, #123) — then read one unit: the one asked for, else
     * the default ranking (#146). An empty map means the concept exists but has
     * no frame-aligned entries in that unit.
     *
     * A 10-Q-held annual frame its own tag and unit cannot test is tested
     * against the filer's fiscal-year ends, which only companyfacts carries
     * (#148). The first pass records whether any frame needs them; only then is
     * companyfacts read — reusing the payload a served-empty tag already read —
     * and the series resolved again, so no other series pays the request. A
     * year-to-date series shows no frame, so it skips that read; its caveats
     * keep the first pass.
     */
    let needsYearEnds = false;
    let byUnit = resolveFrameSeriesByUnit(allUnits, tagSelection, () => {
      needsYearEnds = true;
    });
    if (needsYearEnds && !ytd) {
      // A failed read keeps those frames untested, and a caveat names them.
      await readFactsForYearEnds();
      if (!yearEndsUnread) {
        const yearEnds = facts ? filerFiscalYearEnds(facts) : undefined;
        byUnit = resolveFrameSeriesByUnit(allUnits, tagSelection, () => yearEnds);
      }
    }
    /**
     * Year-to-date values (#284) — interim-report durations longer than a quarter,
     * one per `start`/`end` interval within each unit key, by the frame series'
     * tag rule. They are the rows under `ytd`; elsewhere they say whether the
     * one-quarter-a-year caveat has anything to point at. Both maps hold the same
     * unit keys, and the series shown ranks its own.
     */
    const ytdByUnit = resolveYtdSeriesByUnit(allUnits, tagSelection);
    const shownByUnit: ReadonlyMap<string, ReadonlyMap<string, SourcedUnit>> = ytd
      ? ytdByUnit
      : byUnit;
    /** Under `quarterly` and `all`, each unit's quarters with those SEC gives no frame (#358). */
    const quartersByUnit = new Map<string, QuarterlySeries>();
    /** Net-income tags whose recast-check read failed, withholding derived quarters. */
    let recastFailedTags: string[] = [];
    let recasts: readonly string[] = [];
    if (effectivePeriodType === 'quarterly' || effectivePeriodType === 'all') {
      const recastRead = await readRecastDates();
      if (recastRead.ok) {
        recasts = recastRead.dates;
        for (const [key, unitFacts] of unitsByKey(allUnits, tagSelection)) {
          const framed = byUnit.get(key)?.values() ?? [];
          quartersByUnit.set(key, quarterlySeries(framed, unitFacts, recasts));
        }
      } else {
        recastFailedTags = recastRead.failedTags;
      }
    }
    const recastWithheldCaveat =
      recastFailedTags.length > 0
        ? `Unframed and derived quarters were withheld because reading ${recastFailedTags.join(', ')} to check for restatements failed. Only reported framed periods are shown; retry to include derived quarters.`
        : undefined;
    // A line with no framed value at all is read in the unit of the quarters found for it.
    const framedUnits = rankSeriesUnits(shownByUnit);
    const rankedUnits =
      framedUnits.length > 0
        ? framedUnits
        : rankSeriesUnits(
            new Map(
              [...quartersByUnit].map(([key, { rows }]) => [
                key,
                new Map(rows.map((row) => [row.period, row])),
              ]),
            ),
          );
    const unitKey =
      input.unit === undefined ? rankedUnits[0] : matchUnitKey(input.unit, [...byUnit.keys()]);
    const byFrameClean =
      (unitKey === undefined ? undefined : byUnit.get(unitKey)) ?? new Map<string, FramedUnit>();
    const ytdClean =
      (unitKey === undefined ? undefined : ytdByUnit.get(unitKey)) ?? new Map<string, YtdUnit>();
    const quarters = unitKey === undefined ? undefined : quartersByUnit.get(unitKey);
    const unframedQuarters = quarters?.rows.filter(({ frame }) => !frame) ?? [];

    /**
     * What a series with no value of one period type says of its related tags (#395), from
     * the facts {@link relatedReadings} reads: the periods they have, and the caveats that
     * name them and any tag whose read failed. `pointed` are the tags the newer-tag pointer
     * names, which also names the failed reads. Nothing is said of quarters while the recast
     * check is missing, since this concept's own may only be withheld.
     */
    const missingPeriod = (
      missing: MissingPeriodType,
      pointed: readonly RelatedTagReading[] = [],
      defined: readonly RelatedTagPeriod[] = [],
    ): { caveats: string[]; periods: RelatedTagPeriod[] } => {
      if (missing === 'quarterly' && recastWithheldCaveat) return { caveats: [], periods: [] };
      const source = facts ?? relatedReads?.facts;
      const asked = input.unit === undefined ? undefined : unitKey;
      const periods = source
        ? relatedTagPeriods(
            allUnits,
            source,
            related,
            missing,
            (framed, unitFacts) => quarterlySeries(framed, unitFacts, recasts).rows,
            asked,
          )
        : [];
      const caveats = relatedTagPeriodCaveats(missing, periods, {
        defined,
        parts: totalPartsFor(effectiveConcept, input.taxonomy),
        pointed,
        unread: facts || pointed.length > 0 ? [] : (relatedReads?.unread ?? []),
        ...(asked === undefined ? {} : { unit: asked }),
      });
      return { caveats, periods };
    };
    /**
     * The `no_period_data` hint. A related tag with the period type leads, and `elsewhere`,
     * the period types to try for this concept's own values, follows it; with none, `alone`
     * is the hint, and only a failed related read adds to it.
     */
    const missingPeriodHint = (missing: MissingPeriodType, elsewhere: string, alone: string) => {
      const { caveats, periods } = missingPeriod(missing);
      return periods.length > 0
        ? [...caveats, `For this concept’s own values, try period_type: ${elsewhere}.`].join(' ')
        : [alone, ...caveats].join(' ');
    };
    /**
     * The concept is described by the tag behind its newest value: a successor
     * behind an older leader answers the recent frames (#125), and under a
     * `coverage` selection only the winner contributes at all (#101).
     */
    const conceptTag = describingTag(
      [...(ytd ? ytdClean : byFrameClean).values(), ...unframedQuarters],
      allUnits,
      tagSelection,
    );
    const conceptResponse = conceptTag !== undefined ? responses.get(conceptTag) : undefined;

    if (conceptTag === undefined || !conceptResponse) {
      // Probe companyfacts to discover what namespaces and tags this filer actually reports,
      // and which other taxonomy carries the concept (#164). Only on the error path — one
      // extra request, never on the happy path.
      if (facts === undefined) facts = await api.tryGetCompanyFacts(match.cik, scope);
      const availableNamespaces = facts
        ? Object.keys(facts.facts).filter((ns): ns is ConceptTaxonomy =>
            CALLABLE_TAXONOMY_SET.has(ns),
          )
        : [];

      /** A taxonomy that answers the concept leads, then a related tag the filer reports (#258). */
      let retry: string | undefined;
      let summary: string;
      if (facts && availableNamespaces.length > 0) {
        const companyFacts = facts;
        const { facts: namespaces } = companyFacts;
        const searchTerm = tagsTried[0] ?? '';
        const namespaceSummary = availableNamespaces
          .map((ns) => {
            const nsTagCount = Object.keys(namespaces[ns] ?? {}).length;
            // Surface up to three matching reported tags (camelCase + SEC labels) per namespace (#307).
            const matchingTags = searchTerm
              ? searchCompanyTags(companyFacts, { search: searchTerm, taxonomy: ns })
                  .slice(0, 3)
                  .map((m) => m.tag)
              : [];
            return matchingTags.length > 0
              ? `${ns} (${nsTagCount} tags, e.g. ${matchingTags.join(', ')})`
              : `${ns} (${nsTagCount} tags)`;
          })
          .join('; ');
        summary = `This filer reports under: ${namespaceSummary}. Try a raw XBRL tag from one of these namespaces, or switch taxonomy to match.`;
        retry =
          taxonomyRetryHint(input.concept, input.taxonomy, namespaces) ??
          (usedFallback
            ? taxonomyRetryHint(effectiveConcept, input.taxonomy, namespaces)
            : undefined);
      } else {
        summary =
          taxonomy === 'ifrs-full'
            ? 'Try a raw XBRL tag instead of a friendly name, or check the company uses IFRS.'
            : "This company may use a different tag or taxonomy. Try 'ifrs-full' for foreign filers.";
      }
      const hint = [holderHint, retry, ...seriesCaveats(undefined), summary]
        .filter(Boolean)
        .join(' ');

      throw ctx.fail(
        'no_concept_data',
        `No XBRL data for '${input.concept}' under ${taxonomy} for this company.`,
        {
          recovery: { hint },
          concept: input.concept,
          taxonomy,
          tags_tried: tagsTried,
          available_namespaces: availableNamespaces.length > 0 ? availableNamespaces : undefined,
        },
      );
    }

    if (input.unit !== undefined && unitKey === undefined) {
      const reportedUnits = [...byUnit.keys()].sort();
      throw ctx.fail(
        'no_unit_data',
        `'${conceptTag}' is not reported in ${input.unit} for this company — it is reported in ${reportedUnits.join(', ')}.`,
        {
          recovery: {
            hint: `Pass unit as one of ${reportedUnits.join(', ')}, or omit unit to read the default series.`,
          },
          tag: conceptTag,
          unit: input.unit,
          units: reportedUnits,
        },
      );
    }

    /**
     * Read from the full deduped set, not the period-filtered slice: an annual
     * view that stops a year behind a still-current quarterly series is a
     * property of the filter, not of the concept. Undefined exactly when no
     * value carried a frame.
     */
    const newestFramed = [...byFrameClean.values()].reduce<FramedUnit | undefined>(
      (newest, unit) => (!newest || unit.end > newest.end ? unit : newest),
      undefined,
    );

    /** The rows shown, newest first, each named by its period: a frame, or a year-to-date interval. */
    let shown: (SeriesRow & Pick<QuarterRow, 'derivedFrom'>)[];
    /** The unit of every shown value. */
    let shownUnit: string;
    // resolvedPeriodType tracks the actual period type after the instant fallback (#48).
    let resolvedPeriodType = effectivePeriodType;
    /** The 10-Q-held years shown that a failed companyfacts read may have left untested (#148). */
    let untestedYears: string[] = [];
    /** The newest row shown that carries no frame: year to date, or a quarter SEC does not frame. */
    let newestUnframed: YtdUnit | undefined;
    if (ytd) {
      const ytdRows = [...ytdClean.values()].sort(
        (a, b) => b.end.localeCompare(a.end) || b.start.localeCompare(a.start),
      );
      const [newest] = ytdRows;
      newestUnframed = newest;
      if (!newest) {
        // Only an instant concept has no value with a start: it accumulates nothing.
        const hint = allUnits.some((unit) => unit.start)
          ? missingPeriodHint(
              'ytd',
              '"quarterly" or "annual"',
              'No 10-Q, 10-QT, or 6-K value of this concept spans more than a quarter and less than a year. Try period_type: "quarterly" or "annual".',
            )
          : `${conceptTag} is an instant (balance-sheet) concept: its values are dated, not accumulated over a period, so it has no year-to-date values. Try period_type: "quarterly" or "all" for every reported date.`;
        throw ctx.fail('no_period_data', `No year-to-date data for '${conceptTag}'.`, {
          recovery: { hint },
          tag: conceptTag,
          period_type: effectivePeriodType,
        });
      }
      shown = ytdRows;
      shownUnit = newest.unit;
    } else {
      const newestValue = newestFramed ?? unframedQuarters[0];
      if (!newestValue) {
        const hasYtd =
          input.unit !== undefined
            ? ytdClean.size > 0
            : [...ytdByUnit.values()].some((m) => m.size > 0);
        const ytdHint = hasYtd
          ? 'This concept has cumulative interim values that SEC does not frame — try period_type: "ytd".'
          : undefined;
        const hint = [recastWithheldCaveat, ytdHint, ...seriesCaveats(undefined)]
          .filter(Boolean)
          .join(' ');
        throw ctx.fail(
          'no_frame_data',
          `'${conceptTag}' exists for this company but has no standard-period data.`,
          { ...(hint ? { recovery: { hint } } : {}), tag: conceptTag },
        );
      }

      // Filter by period type using frame pattern (fp reflects the filing, not the data point)
      let filtered = Array.from(byFrameClean.values()).filter((u) =>
        matchesPeriodType(u.frame, effectivePeriodType),
      );

      // If period_type filter removed everything, check for instant-concept fallback (#48)
      if (filtered.length === 0 && unframedQuarters.length === 0) {
        const sample = byFrameClean.values().next().value;
        const hasInstant = sample && /I$/.test(sample.frame);

        /**
         * Post-fetch instant fallback (#48): when `period_type` was NOT explicitly set
         * and the annual filter emptied a non-empty series whose frames are all instant
         * (CY####Q#I), return the full set. The caller asked for the concept's default
         * period — the right answer is the series that actually exists, not an error.
         */
        if (hasInstant && input.period_type === undefined) {
          filtered = Array.from(byFrameClean.values());
          resolvedPeriodType = 'all';
        } else {
          const missing = effectivePeriodType === 'quarterly' ? 'quarterly' : 'annual';
          /** The period types that may hold this concept's own values, as an input would name them. */
          let elsewhere = '"quarterly" or "all"';
          let alone: string;
          if (hasInstant) {
            /**
             * An explicit annual view of an instant concept is its values dated on
             * the filer's fiscal-year ends (#167) — each annual report's own year
             * and the comparative years it restates, the same set
             * `compare_companies` aligns on, read from companyfacts only here, where
             * the call otherwise fails, and reusing a payload already read. Keyed
             * on the framed value's `end`, never its holder's form or quarter: a
             * year end SEC framed on a later 10-Q keeps that holder's provenance,
             * and a June year end lands on `Q2I`.
             */
            await readFactsForYearEnds();
            const yearEnds = facts
              ? new Set(filerFiscalYearEndsWithComparatives(facts))
              : undefined;
            filtered = yearEnds
              ? [...byFrameClean.values()].filter((u) => /I$/.test(u.frame) && yearEnds.has(u.end))
              : [];
            alone = yearEnds
              ? 'No value is dated on one of the filer\'s fiscal-year ends — a cover-page figure such as shares outstanding is dated after the year closes. Try period_type: "quarterly" or "all" for every reported date.'
              : 'The filer\'s fiscal-year ends could not be read from companyfacts, so its year-end values cannot be picked out — try period_type: "quarterly" or "all" for every reported date.';
          } else {
            if (missing === 'quarterly') {
              elsewhere = ytdClean.size > 0 ? '"ytd", "annual", or "all"' : '"annual" or "all"';
            }
            alone = `No ${missing} data found — try period_type: ${elsewhere}.`;
          }
          if (filtered.length === 0) {
            const hint = missingPeriodHint(missing, elsewhere, alone);
            throw ctx.fail(
              'no_period_data',
              `No ${effectivePeriodType} data for '${conceptTag}'.`,
              {
                recovery: {
                  hint: [holderHint, recastWithheldCaveat, hint].filter(Boolean).join(' '),
                },
                tag: conceptTag,
                period_type: effectivePeriodType,
              },
            );
          }
        }
      }

      shown = [...filtered.map((u) => ({ ...u, period: u.frame })), ...unframedQuarters].sort(
        (a, b) => b.end.localeCompare(a.end),
      );
      shownUnit = newestValue.unit;
      newestUnframed = unframedQuarters[0];
      if (yearEndsUnread) {
        untestedYears = shown.flatMap(({ form, frame }) =>
          frame && isQuarterlyForm(form) && matchesPeriodType(frame, 'annual') ? [frame] : [],
        );
      }
    }

    /**
     * Staleness reads the concept across units, so a convenience translation
     * the filer stopped publishing is not reported as a series that stopped;
     * the unit caveat names each unit's span instead (#146). Once every unit
     * has stopped, the caveat describes the series shown, by its own end.
     */
    const newestAcrossUnits = [...byUnit.values()]
      .flatMap((frames) => [...frames.values()])
      .reduce<FramedUnit | undefined>(
        (newest, unit) => (!newest || unit.end > newest.end ? unit : newest),
        newestFramed,
      );
    /**
     * Rows without a frame are the same concept line and can end after every frame (a
     * 10-Q's nine months, or the quarter they close): the newest row shown then measures
     * the line, named by its own period (#284).
     */
    const throughUnframed = (framed: FramedUnit | undefined): FramedUnit | YtdUnit | undefined =>
      newestUnframed && (!framed || newestUnframed.end > framed.end) ? newestUnframed : framed;
    const seriesNewest = throughUnframed(newestAcrossUnits);

    /**
     * The filer's newest XBRL annual report may be one SEC's XBRL data holds none of the
     * statement facts of (#269). Only a series ending before that report's period, with
     * no value from it, can be missing it, and only companyfacts can say whether the
     * filer's other statements are too: it is read for that alone, reusing a payload in
     * hand and never retrying one that found nothing. Where the caveat fires, that
     * payload's newest period is the staleness reference, so the gap is named once, by
     * its cause, rather than also measured against today.
     */
    let reportGap: string | undefined;
    let stalenessReference: StalenessReference = {
      date: new Date().toISOString().slice(0, 10),
      kind: 'current-date',
    };
    if (
      report &&
      newestAcrossUnits &&
      newestAcrossUnits.end < report.reportDate &&
      !allUnits.some((unit) => unit.accn === report.accessionNumber)
    ) {
      const payload =
        facts === undefined ? await reportReads.companyFacts(match.cik) : (facts ?? undefined);
      if (payload) {
        const reported = newestReportedPeriod(payload, input.taxonomy);
        reportGap = annualReportGapCaveat(payload, report, reported);
        if (reportGap) stalenessReference = { date: reported, kind: 'reported-period' };
      }
    }
    const conceptStopped =
      seriesStalenessCaveats(conceptTag, conceptResponse.label, seriesNewest, stalenessReference)
        .length > 0;
    const otherUnits = rankedUnits.filter((key) => key !== shownUnit);
    const otherUnitSpans = otherUnits
      .map((key) => describeUnitPeriods(key, shownByUnit.get(key) ?? new Map(), ytd ? ' to ' : '–'))
      .join('; ');

    /** The newest reported row: a derived one has no broader revenue tag to be read against. */
    const newestShown = shown.find(({ derivedFrom }) => !derivedFrom);
    const resolvedFacts = !yearEndsUnread && facts ? facts : undefined;
    const componentDeadline = Date.now() + RELATED_READ_DEADLINE_MS;
    const revenueSubset = newestShown
      ? await financialRevenueCaveat(
          effectiveConcept,
          taxonomy,
          newestShown,
          { kind: 'units', units: allUnits, ytd, facts: resolvedFacts ?? relatedReads?.facts },
          resolvedFacts
            ? undefined
            : async (tag) =>
                (await readRelatedFacts(match.cik, [tag], ctx, componentDeadline - Date.now()))
                  ?.facts,
        )
      : undefined;

    /**
     * The interior holes of the annual rows (#342), read over the full series rather than
     * the `limit` slice, since the dataframe holds all of it. Under `all` only a duration's
     * annual rows are checked: an instant's full series has no annual cadence to break. A
     * related tag the pointer below already defines is named here without its note.
     */
    const readings = relatedReadings();
    const pointed = relatedTagsAhead(seriesNewest, readings);
    const annualRows = shown.flatMap((row): FramedUnit[] =>
      row.frame &&
      (resolvedPeriodType === 'annual' || (row.start && matchesPeriodType(row.frame, 'annual')))
        ? [{ ...row, frame: row.frame }]
        : [],
    );
    /**
     * A duration's rows can answer the call and still lack a period type it asks for (#395):
     * `all` asks for years and quarters, as a snapshot of both does, and SEC frames a duration
     * of a few weeks as an instant, so such rows pass for the annual view of one.
     */
    const duration = shown.some(({ start }) => start);
    const missingYears =
      duration &&
      (effectivePeriodType === 'annual' || effectivePeriodType === 'all') &&
      !shown.some(({ frame }) => frame && matchesPeriodType(frame, 'annual'))
        ? missingPeriod('annual', pointed)
        : undefined;
    const missingQuarters =
      duration &&
      (effectivePeriodType === 'quarterly' || effectivePeriodType === 'all') &&
      !quarters?.rows.length
        ? missingPeriod('quarterly', pointed, missingYears?.periods)
        : undefined;
    const holes = annualHoleCaveat(annualRows, {
      defined: [
        ...pointed,
        ...(missingYears?.periods ?? []),
        ...(missingQuarters?.periods ?? []),
      ].map(({ tag }) => tag),
      facts: allUnits,
      related: readings,
      unread: facts ? [] : (relatedReads?.unread ?? []),
      yearEnds: facts ? filerFiscalYearEndsWithComparatives(facts) : [],
    });
    /**
     * Restated rows are marked over the full series; a basis break is named only between
     * rows the caller sees (#337). Older breaks stay visible in `first_reported`, and
     * naming them all puts a caveat on a third of ordinary filers' annual series.
     */
    const limit = financialsLimit.apply(input.limit, ctx);
    const periodFacts = indexPeriodFacts(allUnits);
    /**
     * What stays missing among the recent quarters shown, by its dates and its reason. When
     * this registrant has no annual report for the concept, that is named first, since its
     * gaps are periods it did not file — and any earlier-holder reading stays in that caveat
     * rather than duplicating into `resolvedAs` (#359).
     */
    const conceptName = effectiveConcept.trim();
    const rowsShown = shown.slice(0, limit);
    const basisBreaks = basisBreakCaveat(rowsShown, periodFacts, resolvedPeriodType);
    const windowStart = shiftDate(rowsShown[0]?.end ?? '', -GAP_WINDOW_DAYS);
    const since = rowsShown.map(({ end }) => end).findLast((end) => end >= windowStart) ?? '';
    const quarterGaps = quarterGapCaveats([
      { concept: conceptName, gaps: quarters?.gapsSince(since) ?? [] },
    ]);
    const newRegistrant =
      resolvedPeriodType !== 'annual' &&
      !conceptStopped &&
      !(resolvedFacts && hasAnnualReport(resolvedFacts)) &&
      !allUnits.some(({ form }) => isAnnualReportForm(form));
    if (match.reading && !(newRegistrant && match.reading === match.earlierHolderReading)) {
      ctx.enrich({ resolvedAs: match.reading });
    }
    const caveats = [
      ...(usedFallback
        ? [
            `No raw XBRL tag "${rawTag}" was reported under ${rawTaxonomy}; fell back to friendly concept "${usedFallback.friendlyName}" (${tags.join(', ')}). Pass "${usedFallback.friendlyName}" in lowercase to query the friendly concept directly.`,
          ]
        : []),
      ...(reportGap ? [reportGap] : []),
      ...(newRegistrant ? [newRegistrantCaveat(match, conceptName)] : []),
      ...(recastWithheldCaveat ? [recastWithheldCaveat] : []),
      ...quarterGaps.map(({ caveat }) => caveat),
      ...(holes ? [holes] : []),
      ...(basisBreaks ? [basisBreaks] : []),
      /**
       * The tag that won the walk can be one SEC retired years ago, which
       * happens exactly when no current tag reports for this filer; the values
       * look ordinary and the taxonomy label is the only tell (#98). A current
       * tag whose series simply stops carries no tell at all, so the gap to
       * today is the signal — the concept's companyconcept payloads hold no
       * filer-wide period to compare against (#102), unless the #269 read above
       * brought one. Every related tag the filer reports past the concept's own
       * newest value is named in their place (#258, #319).
       */
      ...seriesCaveats(
        seriesNewest,
        conceptStopped
          ? seriesStalenessCaveats(
              conceptTag,
              conceptResponse.label,
              throughUnframed(newestFramed),
              stalenessReference,
            )
          : [],
      ),
      ...(missingYears?.caveats ?? []),
      ...(missingQuarters?.caveats ?? []),
      ...(revenueSubset ? [revenueSubset] : []),
      ...(otherUnits.length > 0
        ? [
            `Also reported in ${otherUnitSpans}. This series holds ${shownUnit} values only — values in different units never share a series; pass unit: "${otherUnits[0]}" to read another.`,
          ]
        : []),
      ...(untestedYears.length > 0
        ? [
            `Annual periods held by a 10-Q (${untestedYears.join(', ')}) are kept without the fiscal-year-end test, because reading the filer's fiscal-year ends from companyfacts failed. One whose own tag reports no full fiscal year may be a trailing-twelve-month figure rather than a closed fiscal year; retry to run the test.`,
          ]
        : []),
    ];

    const rows = shown.map((row) => ({ ...row, first: firstReported(row, periodFacts) }));
    const data = rows.map(({ first, ...u }) => ({
      period: u.period,
      value: u.val,
      start: u.start || undefined,
      end: u.end,
      fiscal_year: u.fy,
      fiscal_period: u.fp,
      form: u.form,
      filed: u.filed,
      accession_number: u.accn,
      tag: u.tag,
      ...(first && {
        first_reported: { value: first.val, accession_number: first.accn, filed: first.filed },
      }),
      ...derivedFromOf(u),
    }));

    const secName = filerName(match, conceptEntityName || facts?.entityName);

    let dataset: { name: string; row_count: number; expires_at: string } | undefined;
    const bridge = getCanvasBridge();
    if (bridge && data.length > 0) {
      const staged = rows.map(({ first, ...u }) => ({
        cik: match.cik,
        entity_name: secName ?? null,
        concept: conceptTag,
        tag: u.tag,
        taxonomy,
        unit: u.unit,
        period: u.period,
        value: u.val,
        period_start: u.start || null,
        period_end: u.end,
        // Named for what they are — the SOURCE FILING's fy/fp, not the data
        // period. Bare fiscal_year/fiscal_period invited ORDER BY/GROUP BY
        // against the wrong key; period_end is the time key (#72).
        source_filing_fy: u.fy,
        source_filing_fp: u.fp,
        form: u.form,
        filed: u.filed,
        accession_number: u.accn,
        first_reported_value: first?.val ?? null,
        first_reported_accession: first?.accn ?? null,
        first_reported_filed: first?.filed ?? null,
        ...derivedFromColumns(derivedFromOf(u).derived_from),
      }));
      const registered = await bridge.registerDataframe(ctx, {
        rows: staged,
        typeWhenAllNull: { first_reported_value: 'BIGINT', ...DERIVED_COLUMN_TYPES },
        sourceTool: 'secedgar_get_financials',
        queryParams: {
          company: input.company,
          cik: match.cik,
          concept: conceptTag,
          taxonomy,
          period_type: resolvedPeriodType,
          unit: shownUnit,
        },
      });
      if (registered) dataset = toDatasetField(registered);
    }

    // Slice inline view when a limit was requested; the dataframe holds the
    // full series, so older periods stay queryable via the dataframe handle (#32).
    const inlineData = limit ? data.slice(0, limit) : data;
    if (limit && data.length > limit) {
      ctx.enrich.truncated({
        shown: inlineData.length,
        cap: limit,
        guidance: `Showing the ${inlineData.length} most-recent of ${data.length} periods. ${
          dataset ? dataframeGuidance(dataset) : 'Omit limit to return every period inline.'
        }`,
      });
    } else if (dataset) {
      ctx.enrich.notice(dataframeGuidance(dataset));
    }

    ctx.log.info('Financials retrieved', {
      company: match.cik,
      concept: conceptTag,
      dataPoints: data.length,
      datasetName: dataset?.name,
    });

    return {
      company: secName ?? input.company,
      cik: match.cik,
      concept: conceptTag,
      label: conceptResponse.label || label,
      description:
        [conceptResponse.description, resolveConcept(effectiveConcept)?.description]
          .filter(Boolean)
          .join(' ') || undefined,
      unit: shownUnit,
      data: inlineData,
      tags_tried: tagsTried.length > 1 ? tagsTried : undefined,
      dataset,
      caveats: caveats.length > 0 ? caveats : undefined,
    };
  },

  format: (result) => {
    /**
     * The SEC label and description, the company name, and the caveats — which quote the SEC
     * label as served — render through escapeMarkdownInline, so a CommonMark parse reads back
     * the structuredContent value (#221). Escaping here, not where a caveat is composed, keeps
     * structuredContent free of escapes.
     */
    const lines = [
      `**${escapeMarkdownInline(result.label)}** — ${escapeMarkdownInline(result.company)} (CIK ${result.cik}, ${result.unit})`,
    ];
    lines.push(`XBRL tag: ${result.concept}`);
    if (result.description) lines.push(escapeMarkdownInline(result.description));
    if (result.tags_tried?.length) {
      lines.push(`Tags tried: ${result.tags_tried.join(', ')}`);
    }
    lines.push('');
    const amount = (value: number) =>
      result.unit === 'USD'
        ? formatUsd(value)
        : result.unit === 'USD/shares'
          ? formatUsd(value, 'per-share')
          : groupedDigits(value);
    for (const d of result.data) {
      const fy = d.fiscal_year != null ? `FY${d.fiscal_year}` : null;
      const fp = d.fiscal_period ?? null;
      const fiscalCtx = [fy, fp].filter(Boolean).join(' ');
      // A year-to-date row's period is already its start/end interval.
      const range =
        d.period === `${d.start}/${d.end}` ? '' : ` | ${d.start ? `${d.start} → ${d.end}` : d.end}`;
      const filingCtx = fiscalCtx
        ? `${d.form} (${fiscalCtx}) filed ${d.filed} [${d.accession_number}]`
        : `${d.form} filed ${d.filed} [${d.accession_number}]`;
      // Rows from the concept tag carry it in the header line above.
      const tagCtx = d.tag === result.concept ? '' : ` | tag ${d.tag}`;
      const first = d.first_reported;
      const firstCtx = first
        ? ` | first reported ${amount(first.value)} (raw ${first.value}) filed ${first.filed} [${first.accession_number}]`
        : '';
      lines.push(
        `${d.period}: ${amount(d.value)} (raw ${d.value})${derivedFromText(d.derived_from)}${range} | ${filingCtx}${tagCtx}${firstCtx}`,
      );
    }
    if (result.dataset) {
      const sliceNote =
        result.dataset.row_count > result.data.length
          ? ` — showing the ${result.data.length} most-recent of ${result.dataset.row_count} periods inline; full series on the dataframe`
          : '';
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${sliceNote} — query with secedgar_dataframe_query.`,
      );
    }
    for (const caveat of result.caveats ?? []) {
      lines.push(`\nCaveat: ${escapeMarkdownInline(caveat)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_get_financials` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createGetFinancialsTool(options: LimitClampOptions) {
  return withLimitClamps(getFinancialsTool, [financialsLimit], options);
}
