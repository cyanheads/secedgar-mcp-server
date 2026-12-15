/**
 * @fileoverview Fetch SEC XBRL frames for one concept × one period across all
 * reporting companies. Inline response returns the top N ranked companies;
 * when a canvas is available, the full upstream frames response (typically
 * 2k–10k rows depending on the concept) is materialized as `df_<id>` for
 * downstream SQL via `secedgar_dataframe_query`.
 *
 * @module mcp-server/tools/definitions/fetch-frames
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import { formatUsd, groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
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
  type TitleCaseFallback,
} from '@/services/edgar/concept-map.js';
import { relatedTagsFor } from '@/services/edgar/concept-series.js';
import { frameWindowClosesMs, getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { fiscalQ4Caveats } from '@/services/edgar/fiscal-periods.js';

/**
 * A frame row's business location, or `undefined` when SEC has none. SEC writes
 * `loc` as `<country>-<state>` and a bare `-` when it knows neither; the mirror
 * writes an empty string.
 */
function businessLocation(loc: string): string | undefined {
  return loc && loc !== '-' ? loc : undefined;
}

/** `limit`: a page holds at most 100 companies (#197). */
const frameLimit = limitClamp({
  tool: 'secedgar_fetch_frames',
  field: 'limit',
  min: 1,
  cap: 100,
  bound: 1000,
  shape: (n) => n.default(25),
  description: 'Number of companies to return.',
});

export const fetchFramesTool = tool('secedgar_fetch_frames', {
  description:
    'Fetch SEC XBRL frames for one concept × one period across all reporting companies. Inline response returns a page of the ranked companies — start at the top or pass offset/next_offset to walk further down the ranking; the full frames response (all reporters) is materialized as df_<id> when a canvas is available — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query. Accepts friendly names like "revenue" or "assets" (discover via secedgar_search_concepts) or raw XBRL tags. One call hits one XBRL tag — when a friendly name maps to multiple same-meaning tags, the response\'s `unqueried_tags` lists the others; call again per tag and UNION/COALESCE in SQL with an analysis-specific priority (e.g. SalesRevenueGoodsNet is goods-only). The response\'s `related_tags` separately flags alternate-DEFINITION tags a meaningful share of filers report instead (e.g. cash incl. restricted cash, equity incl. noncontrolling interest) — a whole-universe screen on the base tag silently omits those filers; query them separately, but do not blindly union (the semantics differ). Response includes `value_distribution` and `period_end_range` to flag XBRL scale-factor anomalies and fiscal-year mixing. SEC publishes frames for us-gaap and dei tags only, and `taxonomy` picks which of the two a raw tag is read from (dei for cover-page tags such as EntityCommonStockSharesOutstanding); a friendly name keeps its own mapped taxonomy. There are no ifrs-full frames, so IFRS (20-F) filers are absent from every frame; read them per company with secedgar_get_financials or secedgar_compare_companies under taxonomy ifrs-full.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Guidance when the requested offset lands past the end of the ranked list.'),
    truncated: z.boolean().optional().describe('True when the inline data[] was capped by limit.'),
    shown: z.number().optional().describe('Number of companies shown inline.'),
    cap: z.number().optional().describe('The limit cap applied.'),
  },

  errors: [
    {
      reason: 'unknown_concept',
      code: JsonRpcErrorCode.NotFound,
      when: 'The concept input is neither a supported friendly name nor shaped like an XBRL tag, so no request is sent',
      recovery: 'Use a friendly name from secedgar_search_concepts or a valid raw XBRL tag.',
    },
    {
      reason: 'no_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'Concept resolves but no companies report the tag this call read for the requested period and unit',
      recovery:
        'Check duration vs. instant period and the unit, then query each tag the error lists in unqueried_tags — a tag has frames only for the periods filers reported it in, so another tag the concept maps to can cover a period this one lacks.',
    },
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z.object({
    concept: z
      .string()
      .min(1)
      .describe(
        'Financial concept — same friendly names and spellings as secedgar_get_financials (e.g., "revenue", "assets", "eps_basic", "capital_expenditures") or raw XBRL tag.',
      ),
    taxonomy: z
      .enum(['us-gaap', 'dei'])
      .default('us-gaap')
      .describe(
        'Namespace a raw tag is read from: us-gaap for statement tags, dei for cover-page tags (EntityCommonStockSharesOutstanding); SEC has frames for no other. A friendly name keeps its mapped taxonomy (shares_outstanding reads dei) unless dei is passed, as in secedgar_get_financials.',
      ),
    period: z
      .string()
      .min(1)
      .regex(/^CY\d{4}(Q[1-4]I?)?$/, 'Expected CY####, CY####Q#, or CY####Q#I')
      .describe(
        'Calendar period. Use duration periods (no I suffix) for income/cash-flow items: "CY2023" (full year), "CY2024Q2" (single quarter). Use instant periods (I suffix) for balance-sheet items: "CY2023Q4I" (snapshot at Q4 close).',
      ),
    unit: z
      .enum(['USD', 'USD-per-shares', 'USD/shares', 'shares', 'pure'])
      .default('USD')
      .describe(
        'Unit of measure. Use "USD-per-shares" (or equivalently "USD/shares") for EPS, "shares" for share counts, "pure" for ratios. Ignored when concept resolves to a friendly name with a known unit.',
      ),
    limit: frameLimit.schema(true),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Rank to start the page at, 0-based, over the sorted frame. Pass the next_offset from the previous response to read the next page — the ranked list is fetched whole and sliced, so paging is stable and gap-free. An offset at or past total_companies returns an empty page.',
      ),
    sort: z
      .enum(['desc', 'asc'])
      .default('desc')
      .describe(
        'Sort direction. "desc" for highest values first (typical for revenue, assets). "asc" for lowest values.',
      ),
  }),

  output: z.object({
    concept: z.string().describe('XBRL tag queried, after resolving any friendly name.'),
    taxonomy: z
      .string()
      .describe(
        'Frames namespace the tag was read from (us-gaap or dei); a friendly name mapped to dei reads dei.',
      ),
    period: z.string().describe('Calendar period the data was fetched for, echoed from input.'),
    unit: z.string().describe('Unit of measure, in dashed form (e.g., "USD-per-shares").'),
    label: z.string().describe('Human-readable concept label.'),
    total_companies: z.number().describe('Total companies reporting this metric for this period.'),
    offset: z.number().describe('Rank the returned page starts at, 0-based.'),
    next_offset: z
      .number()
      .optional()
      .describe('Offset for the next page down the ranking. Absent on the last page.'),
    data: z
      .array(
        z
          .object({
            rank: z.number().describe('Rank in sorted order.'),
            company_name: z.string().describe('Entity name.'),
            cik: z.string().describe('Company CIK, zero-padded to 10 digits.'),
            ticker: z.string().optional().describe('Ticker symbol (if available).'),
            value: z.number().describe('Reported value.'),
            location: z
              .string()
              .optional()
              .describe('Business location (state or country). Absent when SEC has none.'),
            period_end: z.string().describe('Period end date (YYYY-MM-DD).'),
            accession_number: z.string().describe('Source filing for secedgar_get_filing.'),
          })
          .describe("One company's reported value for this metric and period."),
      )
      .describe('Ranked companies for this metric.'),
    dataset: datasetSchema
      .optional()
      .describe(
        'Dataframe of the full frame, every reporter. Absent when canvas is unavailable or staging failed.',
      ),
    unqueried_tags: z
      .array(z.string())
      .describe(
        'Same-meaning mapped tags not queried (e.g., SalesRevenueNet for revenue), whose filers are absent from data: fetch each and UNION/COALESCE in SQL. Empty for raw tags and single-tag concepts.',
      ),
    related_tags: z
      .array(
        z
          .object({
            tag: z.string().describe('Alternate XBRL tag those filers report under.'),
            note: z.string().describe('How this tag differs in definition from the queried tag.'),
          })
          .describe('One alternate-definition tag and the reason it differs.'),
      )
      .describe(
        'Alternate-definition tags many filers report instead (e.g., cash including restricted cash, or one part of a total), whose filers are absent from data: fetch each separately, never blindly UNION. Empty when none is known.',
      ),
    value_distribution: z
      .object({
        median: z.number().describe('Median reported value across all reporters in the frame.'),
        p95: z.number().describe('95th-percentile reported value.'),
        max: z.number().describe('Maximum reported value.'),
        max_to_p95_ratio: z
          .number()
          .describe(
            "Max ÷ p95. Heavy-tail frames sit near 10–50×; above ~200× usually means a filer-side scale-factor error, so check data's top rows before trusting rankings.",
          ),
      })
      .describe('Distribution across the full frame; max_to_p95_ratio is the outlier signal.'),
    period_end_range: z
      .object({
        min: z.string().describe('Earliest period_end across all rows (YYYY-MM-DD).'),
        max: z.string().describe('Latest period_end across all rows (YYYY-MM-DD).'),
      })
      .describe(
        'Range of period_end dates; filers report on their own fiscal years, so "CY2023" can span 2023-01-31 to 2024-12-31, mixing fiscal periods.',
      ),
    caveats: z
      .array(z.string())
      .describe(
        'Completeness warnings, else empty: fiscal-Q4 filers missing from quarterly frames (CY####Q#), proxy pay-versus-performance NetIncomeLoss rows in annual frames, 10-Q trailing-twelve-month figures in an annual frame through October of the next year, split or scale artifacts in top rows.',
      ),
  }),

  async handler(input, ctx) {
    /**
     * A name that is neither a catalog entry nor tag-shaped fails before the
     * frames request, which interpolates the tag into its path (#128). What
     * passes is a friendly name or a well-formed tag, so a 404 below is always
     * `no_data` — a deprecated or unreported tag, never a malformed one (#45).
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

    const concept = input.concept.trim();
    let effectiveConcept = concept;
    let mapping = resolveConcept(concept);
    /**
     * The taxonomy rule `get_financials` applies: a catalog name keeps its own
     * mapped taxonomy under the `us-gaap` default (`dei` for shares_outstanding),
     * an explicit `dei` reads its tags from `dei`, and a raw tag reads from the
     * requested namespace (#143). Single-word TitleCase inputs (`Cash`, `Revenue`, …)
     * read as raw tags first and fall back to the matching friendly concept on a
     * miss, with a caveat naming the substitution (#293).
     */
    const target = resolveConceptTarget(concept, input.taxonomy);
    let tag = target.tags[0] ?? concept;
    let { label, taxonomy } = target;
    let unit = (target.unit ?? input.unit).replace('/', '-per-');
    /** One call reads one tag; the rest of a friendly name's tags are reported either way. */
    let unqueriedTags = target.tags.slice(1);

    let framesResponse = await api.tryGetFrames(taxonomy, tag, unit, input.period, scope);
    let usedFallback: TitleCaseFallback | undefined;
    if (!framesResponse) {
      const fallback = resolveTitleCaseFallback(concept, input.taxonomy);
      const fbTag = fallback?.target.tags[0];
      if (fallback && fbTag && (fallback.target.taxonomy !== taxonomy || fbTag !== tag)) {
        const fbUnit = (fallback.target.unit ?? input.unit).replace('/', '-per-');
        const fbResponse = await api.tryGetFrames(
          fallback.target.taxonomy,
          fbTag,
          fbUnit,
          input.period,
          scope,
        );
        effectiveConcept = fallback.friendlyName;
        mapping = resolveConcept(fallback.friendlyName);
        tag = fbTag;
        label = fallback.target.label;
        taxonomy = fallback.target.taxonomy;
        unit = fbUnit;
        unqueriedTags = fallback.target.tags.slice(1);
        if (fbResponse) {
          framesResponse = fbResponse;
          usedFallback = fallback;
        }
      }
    }
    if (!framesResponse) {
      /**
       * A tag has frames only for the periods filers reported it in — revenue's
       * ASC 606 tag has no annual frame before CY2014 — so a 404 on the tag read
       * says nothing about the other tags the name maps to. The message names
       * them because `content[]` renders the message, not error data.
       */
      const unqueriedNote =
        unqueriedTags.length > 0
          ? ` One call reads one tag, so these other tags '${concept}' maps to were not queried: ${unqueriedTags.join(', ')}.`
          : '';
      const outsideMappedTaxonomy = mapping !== undefined && mapping.taxonomy !== taxonomy;
      /** Outside the mapped taxonomy the other tags 404 too, so the namespace note is the next step. */
      const alternatesNote =
        unqueriedTags.length > 0 && !outsideMappedTaxonomy
          ? ' Query each unqueried tag as concept, with the same period and unit.'
          : '';
      /** A tag SEC frames only in the other namespace 404s here too, so say which one was read. */
      const namespaceNote = mapping
        ? outsideMappedTaxonomy
          ? ` '${concept}' maps to ${mapping.taxonomy} tags; omit taxonomy to read them from ${mapping.taxonomy}.`
          : ''
        : taxonomy === 'dei'
          ? ' This read the dei frames; a financial-statement tag needs taxonomy: us-gaap.'
          : ' This read the us-gaap frames; a cover-page tag such as EntityCommonStockSharesOutstanding needs taxonomy: dei.';
      throw ctx.fail(
        'no_data',
        `No data for ${tag}/${unit}/${input.period} in the ${taxonomy} frames.${unqueriedNote}`,
        {
          recovery: {
            hint: `Check duration vs. instant period (add "I" for balance sheet items) and the unit (USD-per-shares for EPS). A tag has a frame only for the periods filers reported it in: older periods hold fewer filers, and a tag adopted later has none before it.${alternatesNote}${namespaceNote}`,
          },
          concept: tag,
          taxonomy,
          period: input.period,
          unit,
          unqueried_tags: unqueriedTags,
        },
      );
    }

    const enriched = await Promise.all(
      framesResponse.data.map(async (entry) => {
        const cik = String(entry.cik).padStart(10, '0');
        const ticker = await api.cikToTicker(cik, scope);
        return { entry, cik, ticker, location: businessLocation(entry.loc) };
      }),
    );

    const sorted = [...enriched].sort((a, b) =>
      input.sort === 'desc' ? b.entry.val - a.entry.val : a.entry.val - b.entry.val,
    );

    // Offset paging over the whole sorted frame — the retrieval path for ranks past
    // `limit` when no canvas is available to hold the full set (#89). The frame is
    // fetched whole, so slicing it is contiguous and stable across pages.
    const limit = frameLimit.apply(input.limit, ctx);
    const pageEnd = input.offset + limit;
    const sliced = sorted.slice(input.offset, pageEnd);
    const nextOffset = pageEnd < sorted.length ? pageEnd : undefined;
    const data = sliced.map(({ entry, cik, ticker, location }, i) => ({
      rank: input.offset + i + 1,
      company_name: entry.entityName,
      cik,
      ticker: ticker || undefined,
      value: entry.val,
      location,
      period_end: entry.end,
      accession_number: entry.accn,
    }));

    let dataset: { name: string; row_count: number; expires_at: string } | undefined;
    const bridge = getCanvasBridge();
    if (bridge) {
      const allRows = enriched.map(({ entry, cik, ticker, location }) => ({
        cik,
        company_name: entry.entityName,
        ticker: ticker ?? null,
        value: entry.val,
        location: location ?? null,
        period_start: entry.start ?? null,
        period_end: entry.end,
        accession_number: entry.accn,
      }));

      const registered = await bridge.registerDataframe(ctx, {
        rows: allRows,
        sourceTool: 'secedgar_fetch_frames',
        queryParams: {
          concept: tag,
          taxonomy,
          period: input.period,
          unit,
        },
      });
      if (registered) dataset = toDatasetField(registered);
    }

    // Emitted after registration so the pointer can name a table that exists —
    // `registerDataframe` returns undefined when the canvas is off or the row
    // set was empty (#104). `notice` is last-wins across notice/truncated, so
    // each arm composes one string.
    if (sliced.length === 0 && input.offset > 0) {
      ctx.enrich.notice(
        `Offset (${input.offset}) is at or past the ${sorted.length} companies reporting this concept for this period. Lower the offset to page back into the ranking.` +
          (dataset ? ` ${dataframeGuidance(dataset)}` : ''),
      );
    } else if (nextOffset !== undefined) {
      ctx.enrich.truncated({
        shown: sliced.length,
        cap: limit,
        guidance: dataset ? dataframeGuidance(dataset) : `Continue with offset=${nextOffset}.`,
      });
    } else if (dataset) {
      ctx.enrich.notice(dataframeGuidance(dataset));
    }

    const sortedValues = framesResponse.data.map((e) => e.val).sort((a, b) => a - b);
    const n = sortedValues.length;
    const median = n > 0 ? (sortedValues[Math.floor(n / 2)] ?? 0) : 0;
    const p95 = n > 0 ? (sortedValues[Math.floor(n * 0.95)] ?? 0) : 0;
    const maxVal = n > 0 ? (sortedValues[n - 1] ?? 0) : 0;
    const valueDistribution = {
      median,
      p95,
      max: maxVal,
      max_to_p95_ratio: p95 > 0 ? Math.round((maxVal / p95) * 10) / 10 : 0,
    };

    const sortedEnds = framesResponse.data.map((e) => e.end).sort();
    const periodEndRange = {
      min: sortedEnds[0] ?? '',
      max: sortedEnds[sortedEnds.length - 1] ?? '',
    };

    // us-gaap elements: none is named for a read under ifrs-full or dei (#258).
    const relatedTags = [...relatedTagsFor(effectiveConcept, input.taxonomy)];
    const caveats = [
      ...(usedFallback
        ? [
            `No raw XBRL tag "${concept}" frame exists for ${input.period} under ${input.taxonomy}; fell back to friendly concept "${usedFallback.friendlyName}" (${tag}). Pass "${usedFallback.friendlyName}" in lowercase to query the friendly concept directly.`,
          ]
        : []),
      ...fiscalQ4Caveats(input.period),
    ];

    /**
     * SEC frames the latest-filed fact for a period, and since the
     * pay-versus-performance rule a DEF 14A re-tags five years of annual
     * `NetIncomeLoss` — so the frame row is often the proxy's figure, and the
     * frames API carries no form to detect it by. The mirror's assembly reads the
     * form and has already answered those rows with the 10-K (#123).
     */
    const annualYear = /^CY(\d{4})$/.exec(input.period)?.[1];
    if (tag === 'NetIncomeLoss' && annualYear && !framesResponse.holderFormsResolved) {
      caveats.push(
        "SEC assigns an annual NetIncomeLoss frame to the latest-filed fact for the period, and since the pay-versus-performance rule a filer's DEF 14A proxy statement re-tags five years of net income — so for many filers this frame row is the proxy's figure, often rounded and sometimes mis-scaled or sign-flipped, not the 10-K's. The frames endpoint does not say which form a row came from; check a company's value with secedgar_get_financials, which answers the period from the filer's own report, before relying on a ranking.",
      );
    }

    /**
     * SEC frames any year-long duration as `CY####`, including the
     * trailing-twelve-month figure a 10-Q discloses, and the frames API carries
     * no form to tell one apart. That row holds a filer's annual frame while its
     * fiscal year for the calendar year is still open — through the next October
     * (`frameWindowClosesMs` closes November 1, covering June fiscal year ends
     * plus four months to file, #142, #311). Closed years are left alone: a TTM
     * row survives there only in rare non-statement tags, and a caveat on every
     * annual frame would drown the ones that matter. The mirror reads the form
     * and drops those rows itself.
     */
    if (
      annualYear &&
      !framesResponse.holderFormsResolved &&
      Date.now() < frameWindowClosesMs(input.period)
    ) {
      caveats.push(
        `${input.period} has not closed for every filer: until a filer files its annual report for the calendar year, its row can be a trailing-twelve-month figure from a quarterly report (10-Q) rather than a fiscal year, and the frames endpoint does not say which. Check a company's annual value with secedgar_get_financials, which leaves a 10-Q trailing-twelve-month figure out of the annual series.`,
      );
    }

    /**
     * Artifact caveat (#49): when max/p95 ratio is suspiciously high, warn that
     * top values may be reverse-split or tiny-denominator artifacts. Use a lower
     * threshold for per-share units (USD-per-shares) where split artifacts are
     * especially common.
     */
    const artifactThreshold = unit === 'USD-per-shares' ? 50 : 200;
    if (valueDistribution.max_to_p95_ratio > artifactThreshold) {
      caveats.push(
        'Top values may be split/denominator artifacts — verify value_distribution before trusting absolute rankings.',
      );
    }

    ctx.log.info('Frames fetched', {
      concept: tag,
      period: input.period,
      totalCompanies: framesResponse.pts,
      returned: data.length,
      datasetName: dataset?.name,
      maxToP95Ratio: valueDistribution.max_to_p95_ratio,
    });

    return {
      concept: tag,
      taxonomy,
      period: input.period,
      unit,
      label: framesResponse.label || label,
      total_companies: framesResponse.pts,
      offset: input.offset,
      next_offset: nextOffset,
      data,
      dataset,
      unqueried_tags: unqueriedTags,
      related_tags: relatedTags,
      value_distribution: valueDistribution,
      period_end_range: periodEndRange,
      caveats,
    };
  },

  format: (result) => {
    // The SEC label, filer-typed entity name, and location render through escapeMarkdownInline,
    // so a CommonMark parse reads back the structuredContent value (#221).
    const lines = [
      `**${escapeMarkdownInline(result.label)}** [XBRL: ${result.taxonomy}:${result.concept}] — ${result.period} (${result.unit}, ${result.total_companies} companies)`,
    ];
    lines.push(`Page offset: ${result.offset} (${result.data.length} shown)`);
    if (result.next_offset !== undefined) {
      lines.push(`Next offset: ${result.next_offset} — pass as offset to read the next page.`);
    }
    for (const d of result.data) {
      const ticker = d.ticker ? ` (${d.ticker})` : '';
      const formatted =
        result.unit === 'USD'
          ? formatUsd(d.value)
          : result.unit === 'USD-per-shares'
            ? formatUsd(d.value, 'per-share')
            : groupedDigits(d.value);
      const location = d.location ? ` | ${escapeMarkdownInline(d.location)}` : '';
      lines.push(
        `${d.rank}. ${escapeMarkdownInline(d.company_name)}${ticker} — CIK ${d.cik}: ${formatted} (raw ${d.value}) | period end ${d.period_end}${location} [${d.accession_number}]`,
      );
    }
    if (result.dataset) {
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at}) — inspect with secedgar_dataframe_describe, then query with secedgar_dataframe_query.`,
      );
    }

    const tagCount = result.unqueried_tags.length + 1;
    const alsoUnder =
      result.unqueried_tags.length > 0 ? ` — also: ${result.unqueried_tags.join(', ')}` : '';
    lines.push(`Coverage: 1 of ${tagCount} XBRL tags queried${alsoUnder}`);
    if (result.related_tags.length > 0) {
      const rel = result.related_tags.map((r) => `${r.tag} (${r.note})`).join('; ');
      lines.push(
        `Related tags (alternate definitions — not in data/df; query separately, don't blindly union): ${rel}`,
      );
    }
    const { median, p95, max, max_to_p95_ratio } = result.value_distribution;
    lines.push(
      `Value dispersion: median ${groupedDigits(median)}, p95 ${groupedDigits(p95)}, max ${groupedDigits(max)}, max/p95 ${max_to_p95_ratio}×`,
    );
    lines.push(`Period ends: ${result.period_end_range.min} → ${result.period_end_range.max}`);
    for (const c of result.caveats) {
      lines.push(`\nCaveat: ${c}`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_fetch_frames` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createFetchFramesTool(options: LimitClampOptions) {
  return withLimitClamps(fetchFramesTool, [frameLimit], options);
}
