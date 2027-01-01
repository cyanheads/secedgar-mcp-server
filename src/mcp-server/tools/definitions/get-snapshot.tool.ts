/**
 * @fileoverview One-call financial profile for a company. Reads the filer's
 * whole XBRL fact set once and resolves every mapped friendly concept against
 * it, instead of one upstream request per concept. Values come from the same
 * frame dedup and tag priority `secedgar_get_financials` uses, so the two agree
 * for any concept they both report.
 * @module mcp-server/tools/definitions/get-snapshot
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { AnnualReportReads } from '@/mcp-server/tools/annual-report-reads.js';
import {
  derivedFromField,
  derivedFromOf,
  derivedFromText,
} from '@/mcp-server/tools/derived-from.js';
import { resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
import { SEC_UPSTREAM_ERRORS } from '@/mcp-server/tools/sec-upstream-errors.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { listConcepts, resolveConceptTarget } from '@/services/edgar/concept-map.js';
import {
  annualReportGapCaveat,
  companyFactsUnits,
  conceptLineCaveats,
  type FramedUnit,
  isSnapshot,
  newerTaxonomy,
  newestReportedPeriod,
  type RelatedTagPeriod,
  type RelatedTagReading,
  relatedTagPeriodCaveats,
  relatedTagPeriods,
  relatedTagReadings,
  relatedTagsAhead,
  relatedTagsFor,
  seriesFromCompanyFacts,
  seriesStalenessCaveats,
  taxonomyRetry,
  totalPartsFor,
} from '@/services/edgar/concept-series.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { hasAnnualReport } from '@/services/edgar/fact-periods.js';
import { filerName } from '@/services/edgar/filer-name.js';
import { type QuarterGap, quarterGapCaveats } from '@/services/edgar/fiscal-periods.js';
import { newRegistrantCaveat } from '@/services/edgar/former-tickers.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import { revenueSubsetCaveat } from '@/services/edgar/revenue-subset.js';
import type { ConceptTaxonomy } from '@/services/edgar/types.js';
import {
  companyQuarterlySeries,
  companyRecastDates,
  newestValue,
  type QuarterRow,
  quarterlySeries,
} from '@/services/edgar/unframed-quarters.js';

/** The taxonomies the `taxonomy` input accepts — the only ones a retry may name. */
const TAXONOMIES = ['us-gaap', 'ifrs-full'] as const satisfies readonly ConceptTaxonomy[];

/** Full-year duration frame — `CY2024`. */
const ANNUAL = /^CY\d{4}$/;
/** Point-in-time frame — `CY2024Q2I`. Balance-sheet and entity-info concepts. */
const INSTANT = /^CY\d{4}Q[1-4]I$/;

/** One reported value, trimmed to what a profile line needs. */
const pointSchema = z
  .object({
    period: z.string().describe('Calendar period label, in the form the parent field names.'),
    value: z
      .number()
      .describe("Reported value, in the line's unit, or a derived one where derived_from is set."),
    period_end: z.string().describe('Period end date (YYYY-MM-DD).'),
    form: z.string().describe('Source filing type (10-K, 10-Q, 20-F).'),
    accession_number: z.string().describe('Accession number for secedgar_get_filing.'),
    tag: z.string().describe("XBRL tag behind this value; can differ from the line's tag."),
    derived_from: derivedFromField,
  })
  .describe('One reported value with its period, source filing, and source tag.');

type Point = z.infer<typeof pointSchema>;

/** A value as the profile shows it, named by its frame or, for a quarter without one, its period. */
function pointOf(row: FramedUnit | QuarterRow): Point {
  return {
    period: 'period' in row ? row.period : row.frame,
    value: row.val,
    period_end: row.end,
    form: row.form,
    accession_number: row.accn,
    tag: row.tag,
    ...('period' in row ? derivedFromOf(row) : {}),
  };
}

/** Most recent value whose frame matches `pattern`, or undefined when none does. */
function latest(series: readonly FramedUnit[], pattern: RegExp): Point | undefined {
  const hit = series.find((u) => pattern.test(u.frame));
  return hit && pointOf(hit);
}

/** One concept as read, held until the caveats about its series can be worded. */
interface CheckedLine {
  concept: string;
  /** What its related tags have of each period type it has no value of, worded. */
  lacked: string[];
  /** Its own newest value; absent when its tags hold none. */
  newest: FramedUnit | QuarterRow | undefined;
  related: RelatedTagReading[];
  /** The tag describing the line; absent for a gap. */
  resolved?: { tag: string; label: string };
  revenueSubset?: string;
}

export const getSnapshotTool = tool('secedgar_get_snapshot', {
  description:
    'Build a company financial profile in one call from the filer’s companyfacts. Each line uses the same tag priority and frame selection as secedgar_get_financials. Balances, including deposits and loans, show the latest reported date. Flows and per-share amounts show the latest full year and single quarter. A quarter derived from two reported totals is marked with derived_from. Missing lines appear in gaps with the tags tried. Banking gaps appear only for deposit reporters. Use secedgar_get_financials for one line’s history or secedgar_compare_companies to compare filers.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  enrichment: {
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
      reason: 'no_company_facts',
      code: JsonRpcErrorCode.NotFound,
      when: 'The filer has no XBRL facts at all — pre-XBRL, foreign private issuer, or a non-operating registrant',
      recovery:
        'Check the filer files XBRL financial statements, or read the filings directly with secedgar_search_filings.',
    },
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z.object({
    company: z
      .string()
      .min(1)
      .describe('Ticker ("AAPL", preferred: the exact lookup), company name, or CIK.'),
    taxonomy: z
      .enum(TAXONOMIES)
      .default('us-gaap')
      .describe(
        'XBRL taxonomy concepts resolve under. dei entity-info concepts (shares_outstanding) resolve under both; ifrs-full covers concepts with confirmed IFRS tags and lists the rest under gaps. Default us-gaap for domestic filers.',
      ),
    period_type: z
      .enum(['annual', 'quarterly', 'both'])
      .default('both')
      .describe(
        'Which duration periods to report per concept: the latest full year, the latest single quarter, or both (default). Balance-sheet and entity-info concepts are point-in-time and always report their latest instant value regardless of this setting.',
      ),
  }),
  // Other spellings of the company parameter in use across tools (#115).
  inputAliases: { ticker: 'company', cik: 'company', ticker_or_cik: 'company' },

  output: z.object({
    company: z.string().describe('Resolved entity name (SEC-conformed).'),
    cik: z.string().describe('Resolved CIK, zero-padded to 10 digits.'),
    taxonomy: z.string().describe('Taxonomy the concepts resolved under, echoed from input.'),
    period_type: z.string().describe('Duration periods reported, echoed from input.'),
    concepts_resolved: z.number().describe('Concepts that produced at least one value.'),
    concepts_total: z.number().describe('Displayed lines plus gaps.'),
    lines: z
      .array(
        z
          .object({
            concept: z.string().describe('Friendly concept name (e.g. "revenue").'),
            label: z.string().describe('Human-readable concept label.'),
            group: z
              .string()
              .describe(
                'Statement group: income_statement, balance_sheet, banking, cash_flow, per_share, or entity_info.',
              ),
            taxonomy: z.string().describe('Taxonomy the value was read from.'),
            tag: z.string().describe('XBRL tag behind the newest value; each point names its own.'),
            unit: z
              .string()
              .describe(
                'Unit of every point on the line (e.g., "USD"). A concept in several units reads its newest value\'s unit, then the one with more periods; secedgar_get_financials reads the others.',
              ),
            annual: pointSchema.optional().describe('Latest full-year (CY####) value.'),
            quarterly: pointSchema
              .optional()
              .describe(
                'Latest single-quarter value: CY####Q#, or start/end when another quarter holds that label.',
              ),
            instant: pointSchema.optional().describe('Latest point-in-time (CY####Q#I) value.'),
          })
          .describe(
            'One concept with its latest values: duration concepts carry annual and quarterly as period_type allows; point-in-time concepts carry instant only.',
          ),
      )
      .describe('Resolved concepts, ordered by statement group then concept name.'),
    gaps: z
      .array(
        z
          .object({
            concept: z.string().describe('Friendly concept name that produced no value.'),
            label: z.string().describe('Human-readable concept label.'),
            group: z.string().describe('Statement group the concept belongs to.'),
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
          .describe('One concept the filer does not report.'),
      )
      .describe(
        'Concepts with no value, never zero-filled or interpolated. Banking gaps appear only for deposit reporters.',
      ),
    caveats: z
      .array(z.string())
      .describe(
        'Warnings, else empty: a newer taxonomy to retry, annual reports missing XBRL statements, quarters closed since the latest shown and why they lack values, and concept-prefixed stale lines, related tags or ASC 606 revenue below a broader measure.',
      ),
  }),

  async handler(input, ctx) {
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);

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

    // The filer's newest XBRL annual report is read beside its facts under ifrs-full (#269).
    const factsRead = api.tryGetCompanyFacts(match.cik, scope);
    const [facts, reports] = await new AnnualReportReads([match.cik], input.taxonomy, ctx).settle(
      factsRead,
    );
    if (!facts || Object.keys(facts.facts).length === 0) {
      throw ctx.fail('no_company_facts', `No XBRL facts on file for CIK ${match.cik}.`, {
        cik: match.cik,
      });
    }

    const wantAnnual = input.period_type !== 'quarterly';
    const wantQuarterly = input.period_type !== 'annual';

    const lines: Array<{
      concept: string;
      label: string;
      group: string;
      taxonomy: string;
      tag: string;
      unit: string;
      annual?: Point;
      quarterly?: Point;
      instant?: Point;
    }> = [];
    const gaps: Array<{
      concept: string;
      label: string;
      group: string;
      tags_tried: string[];
      retry_taxonomy?: (typeof TAXONOMIES)[number];
      retry_tag?: string;
    }> = [];
    /**
     * A gap the other taxonomy answers names it (#271): read from this payload, and
     * only for a concept with no framed value under the requested taxonomy, so a gap
     * `period_type` emptied names nothing.
     */
    const gap = (concept: string, label: string, group: string, tagsTried: string[]) => {
      const retry = taxonomyRetry(concept, input.taxonomy, facts.facts, TAXONOMIES);
      gaps.push({
        concept,
        label,
        group,
        tags_tried: tagsTried,
        ...(retry ? { retry_taxonomy: retry.input, retry_tag: retry.tag } : {}),
      });
    };
    /** Quarters the filer closed after the latest one shown, per concept. */
    const quarterGaps: Array<{ concept: string; gaps: QuarterGap[] }> = [];
    const recasts = wantQuarterly ? companyRecastDates(facts, input.taxonomy) : [];
    /**
     * One entry per concept, held until every concept is read: a resolved line's
     * staleness is measured against the newest period this filer reports
     * anywhere in the same payload, which is only known once the loop ends
     * (#102). A gap has no series to call stale and keeps only what the same payload
     * says of its related tags: the pointer to a newer one (#258), and which has the
     * period type the concept reports no value of (#395).
     */
    const checkedLines: CheckedLine[] = [];
    const reportsDeposits = TAXONOMIES.some((taxonomy) =>
      resolveConceptTarget('deposits', taxonomy).tags.some((tag) =>
        Object.values(facts.facts[taxonomy]?.[tag]?.units ?? {}).some(
          (values) => values.length > 0,
        ),
      ),
    );

    for (const entry of listConcepts()) {
      const target = resolveConceptTarget(entry.name, input.taxonomy);
      const series = seriesFromCompanyFacts(
        facts,
        target.taxonomy,
        target.tags,
        target.tagSelection,
      );
      const quarters =
        series && wantQuarterly
          ? companyQuarterlySeries(facts, target, series, recasts)
          : undefined;
      const [newestQuarter] = quarters?.rows ?? [];
      const annualRow = wantAnnual ? series?.series.find((u) => ANNUAL.test(u.frame)) : undefined;
      const annual = annualRow && pointOf(annualRow);
      const quarterly = newestQuarter && pointOf(newestQuarter);
      const instant = latest(series?.series ?? [], INSTANT);
      if (entry.group === 'banking' && !reportsDeposits && !annual && !quarterly && !instant)
        continue;
      const relatedTags = relatedTagsFor(entry.name, input.taxonomy);
      const checked: CheckedLine = {
        concept: entry.name,
        lacked: [],
        newest: newestValue(series?.series[0], newestQuarter),
        related: relatedTagReadings(facts, relatedTags),
      };
      checkedLines.push(checked);

      if (!series) {
        gap(entry.name, target.label, entry.group, target.tags);
        continue;
      }

      // A balance has neither period type to lack, and shows its latest date whatever was asked.
      const isBalance = series.series.some(isSnapshot);
      if (checked.newest && !isBalance && relatedTags.length > 0) {
        const defined: RelatedTagPeriod[] = [];
        for (const [type, missing] of [
          ['annual', wantAnnual && !annual],
          ['quarterly', wantQuarterly && !quarterly],
        ] as const) {
          if (!missing) continue;
          const periods = relatedTagPeriods(
            companyFactsUnits(facts, target.taxonomy, target.tags),
            facts,
            relatedTags,
            type,
            (framed, unitFacts) => quarterlySeries(framed, unitFacts, recasts).rows,
          );
          checked.lacked.push(
            ...relatedTagPeriodCaveats(type, periods, {
              defined,
              parts: totalPartsFor(entry.name, input.taxonomy),
              pointed: relatedTagsAhead(checked.newest, checked.related),
            }),
          );
          defined.push(...periods);
        }
      }
      if (!annual && !quarterly && !instant) {
        gap(entry.name, target.label, entry.group, series.tagsTried);
        continue;
      }

      const unit = series.unit || target.unit || '';
      const shownDuration = [annualRow, newestQuarter]
        .flatMap((row) =>
          row && !('derivedFrom' in row && row.derivedFrom)
            ? [{ ...row, period: 'period' in row ? row.period : row.frame }]
            : [],
        )
        .sort((a, b) => b.end.localeCompare(a.end));
      const revenueSubset = revenueSubsetCaveat(entry.name, target.taxonomy, shownDuration, {
        kind: 'facts',
        facts,
      });

      if (newestQuarter) {
        const gaps = quarters?.gapsSince(newestQuarter.end) ?? [];
        quarterGaps.push({ concept: entry.name, gaps });
      }
      const lineTag = checked.newest?.tag ?? series.tag;
      const lineLabel =
        lineTag === series.tag
          ? series.label
          : (facts.facts[series.taxonomy]?.[lineTag]?.label ?? '');
      checked.resolved = { tag: lineTag, label: lineLabel };
      if (revenueSubset) checked.revenueSubset = revenueSubset;

      lines.push({
        concept: entry.name,
        label: entry.group === 'banking' ? target.label : lineLabel || target.label,
        group: entry.group,
        taxonomy: series.taxonomy,
        tag: lineTag,
        unit,
        ...(annual ? { annual } : {}),
        ...(quarterly ? { quarterly } : {}),
        ...(instant ? { instant } : {}),
      });
    }

    /**
     * The filer's own newest reported period, not today: it isolates the lines
     * that lag the rest of this profile, and it collapses to silence for a filer
     * that stopped filing altogether — whose every line is equally old and would
     * otherwise repeat the same warning two dozen times (#102).
     */
    const reference = newestReportedPeriod(facts, input.taxonomy);

    /**
     * The profile the other taxonomy carries further (#271): a per-gap retry misses a
     * filer whose stale namespace still answers most concepts (Toyota under us-gaap).
     */
    const newer = newerTaxonomy(facts, input.taxonomy, TAXONOMIES);
    const report = reports.get(match.cik);
    const reportGap = report && annualReportGapCaveat(facts, report, reference);

    const newRegistrant = !hasAnnualReport(facts);
    if (match.reading && !(newRegistrant && match.reading === match.earlierHolderReading)) {
      ctx.enrich({ resolvedAs: match.reading });
    }

    const caveats = [
      ...(newer
        ? [
            `Retry with taxonomy: "${newer.input}" — this filer's financial statements run through a period ending ${newer.newest} under ${newer.input}, against ${newer.requestedNewest || 'none'} under ${input.taxonomy}.`,
          ]
        : []),
      ...(reportGap ? [reportGap] : []),
      ...(newRegistrant
        ? [
            newRegistrantCaveat(match, {
              periodType: input.period_type,
              retryPeriodTypes: ['quarterly', 'both'],
            }),
          ]
        : []),
      ...quarterGapCaveats(quarterGaps).map(
        ({ caveat, concepts }) => `${concepts.join(', ')}: ${caveat}`,
      ),
      ...checkedLines.flatMap(({ concept, lacked, newest, related, resolved, revenueSubset }) =>
        [
          ...conceptLineCaveats(
            newest,
            related,
            resolved
              ? seriesStalenessCaveats(resolved.tag, resolved.label, newest, {
                  date: reference,
                  kind: 'reported-period',
                })
              : [],
            totalPartsFor(concept, input.taxonomy),
          ),
          ...lacked,
          ...(revenueSubset ? [revenueSubset] : []),
        ].map((caveat) => `${concept}: ${caveat}`),
      ),
    ];

    ctx.log.info('Snapshot built', {
      company: match.cik,
      resolved: lines.length,
      gaps: gaps.length,
    });

    return {
      company: filerName(match, facts.entityName) ?? input.company,
      cik: match.cik,
      taxonomy: input.taxonomy,
      period_type: input.period_type,
      concepts_resolved: lines.length,
      concepts_total: lines.length + gaps.length,
      lines,
      gaps,
      caveats,
    };
  },

  format: (result) => {
    // SEC's entity name, each line's label (SEC's companyfacts label when it serves one),
    // and each caveat with the SEC label it can quote render through escapeMarkdownInline
    // here rather than where the caveat is composed, so content[] reads back the
    // structuredContent value and structuredContent keeps the label as SEC serves it (#221).
    const out = [
      `**Financial snapshot** — ${escapeMarkdownInline(result.company)} (CIK ${result.cik}, ${result.taxonomy}, periods: ${result.period_type})`,
      `${result.concepts_resolved} of ${result.concepts_total} concepts resolved`,
    ];

    /** A point from the line's own tag carries it in the line header above. */
    const point = (kind: string, p: Point, lineTag: string) =>
      `  ${kind} ${p.period} = ${p.value}${derivedFromText(p.derived_from)} | ends ${p.period_end} | ${p.form} [${p.accession_number}]${
        p.tag === lineTag ? '' : ` | tag ${p.tag}`
      }`;

    let group = '';
    for (const line of result.lines) {
      if (line.group !== group) {
        group = line.group;
        out.push('', `### ${group}`);
      }
      out.push(
        `- ${escapeMarkdownInline(line.label)} [${line.concept} → ${line.taxonomy}:${line.tag}, ${line.unit}]`,
      );
      if (line.annual) out.push(point('annual', line.annual, line.tag));
      if (line.quarterly) out.push(point('quarterly', line.quarterly, line.tag));
      if (line.instant) out.push(point('instant', line.instant, line.tag));
    }

    if (result.gaps.length > 0) {
      out.push('', `### Not reported (${result.gaps.length})`);
      for (const gap of result.gaps) {
        out.push(
          `- ${gap.label} [${gap.concept}, ${gap.group}] — tried: ${gap.tags_tried.join(', ')}${
            gap.retry_taxonomy ? ` — resolves under ${gap.retry_taxonomy}` : ''
          }${gap.retry_tag ? ` to ${gap.retry_tag}` : ''}`,
        );
      }
    }

    for (const caveat of result.caveats) out.push('', `Caveat: ${escapeMarkdownInline(caveat)}`);

    return [{ type: 'text', text: out.join('\n') }];
  },
});
