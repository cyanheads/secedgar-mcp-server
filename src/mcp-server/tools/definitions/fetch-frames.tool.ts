/**
 * @fileoverview Fetch SEC XBRL frames for one concept × one period across all
 * reporting companies. Inline response returns the top N ranked companies;
 * when a canvas is available, the full upstream frames response (typically
 * 2k–10k rows depending on the concept) is materialized as `df_<id>` for
 * downstream SQL via `secedgar_dataframe_query`.
 *
 * @module mcp-server/tools/definitions/fetch-frames
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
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
  listConcepts,
  resolveConcept,
  resolveConceptTarget,
  resolveTitleCaseFallback,
  type TitleCaseFallback,
} from '@/services/edgar/concept-map.js';
import { relatedTagsFor } from '@/services/edgar/concept-series.js';
import { frameWindowClosesMs, getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { filerName } from '@/services/edgar/filer-name.js';
import { fiscalQ4Caveats } from '@/services/edgar/fiscal-periods.js';
import { reconcileJointFilings } from '@/services/edgar/joint-filings.js';
import {
  type CheckedEntry,
  type CheckedFrame,
  checkProxyHeldRows,
  PROXY_REPEATED_TAGS,
} from '@/services/edgar/proxy-held-frames.js';
import { SIC_CODES, sicCodeTyped, similarSicCodes } from '@/services/edgar/sic-codes.js';
import type { FramesResponse } from '@/services/edgar/types.js';

/**
 * A frame row's business location, or `undefined` when SEC has none. SEC writes
 * `loc` as `<country>-<state>` and a bare `-` when it knows neither; the mirror
 * writes an empty string.
 */
function businessLocation(loc: string): string | undefined {
  return loc && loc !== '-' ? loc : undefined;
}

/** The tags of the catalog's balance-sheet concepts, which filers report only as of a date. */
const BALANCE_SHEET_TAGS: ReadonlySet<string> = new Set(
  listConcepts()
    .filter(
      ({ group, name }) => group === 'balance_sheet' || name === 'deposits' || name === 'loans_net',
    )
    .flatMap(({ relatedTags = [], tags }) => [...tags, ...relatedTags.map(({ tag }) => tag)]),
);

/**
 * The frame `period` names for `tag`: a balance-sheet tag has instant frames alone, so a duration
 * period can only mean the balance at its close (`CY2024` → `CY2024Q4I`, `CY2024Q2` → `CY2024Q2I`).
 */
function framePeriodFor(tag: string, period: string): string {
  if (period.endsWith('I') || !BALANCE_SHEET_TAGS.has(tag)) return period;
  return period.includes('Q') ? `${period}I` : `${period}Q4I`;
}

/** The most ranks checked against filers' own reports, however deep the page asked for is. */
const MAX_RANKS_CHECKED = 200;
/** How long that check may take, queue time included. What is unread by then keeps SEC's value. */
const PROXY_CHECK_MS = 10_000;
/** Companies a caveat names before it counts the rest. */
const UNREAD_NAMED = 10;

/**
 * The frame with its first `through` ranks answered from filers' own annual reports where SEC's
 * row is a proxy statement's. Best-effort: each request is one side read under a shared
 * deadline, so a failure leaves SEC's value and only the caller's cancel rejects.
 */
function checkedFrame(
  frame: FramesResponse,
  { descending, through }: { descending: boolean; through: number },
  ctx: Context,
): Promise<CheckedFrame> {
  const api = getEdgarApiService();
  const scope = new CallScope(AbortSignal.any([ctx.signal, AbortSignal.timeout(PROXY_CHECK_MS)]), {
    sideRead: true,
    singleAttempt: true,
  });
  const attempt = async <T>(what: string, read: Promise<T>): Promise<T | undefined> => {
    try {
      return await read;
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log.warning(`${what} could not be read to check a net income frame`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  };
  return checkProxyHeldRows(
    frame,
    { descending, through },
    {
      facts: async (cik) =>
        (
          await attempt(
            `The facts of CIK ${cik}`,
            api.tryGetCompanyConcept(cik, 'us-gaap', frame.tag, scope),
          )
        )?.units.USD,
      operatingCashFlow: async () => {
        const cashFlow = await attempt(
          'The operating cash flow frame',
          api.tryGetFrames(
            'us-gaap',
            'NetCashProvidedByUsedInOperatingActivities',
            'USD',
            frame.ccp,
            scope,
          ),
        );
        return cashFlow && reconcileJointFilings(cashFlow);
      },
    },
  );
}

/** What was checked of an annual net-income frame, and what still may be a proxy's figure. */
function proxyCaveat(
  tag: string,
  { through, total, unread }: { through: number; total: number; unread: readonly CheckedEntry[] },
): string {
  const named = unread
    .slice(0, UNREAD_NAMED)
    .map(({ cik, entityName }) => `${entityName} (CIK ${cik})`);
  const rest = unread.length - named.length;
  const notRead =
    unread.length === 0
      ? ''
      : ` ${unread.length} of them could not be read and may still be a proxy's figure: ${named.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}.`;
  const unchecked =
    through < total
      ? ` Later ranks, and their rows in the dataset, were not checked: confirm one with secedgar_get_financials, which reads the company's own report.`
      : '';
  return `For many companies SEC's annual ${tag} frame holds the net income repeated in a proxy statement (DEF 14A) under the pay-versus-performance rule, at times in the wrong scale or sign. Ranks 1 to ${Math.min(through, total)} were checked against each company's own filings. A row with frame_value shows its annual report's value in place of the frame's.${notRead}${unchecked}`;
}

/**
 * How long after its start a call may still wait for the files that give filers' industry codes.
 * The check of an annual net income ranking follows it, and the two together stay under the MCP
 * SDK client's 60 s default request timeout.
 */
const INDUSTRY_DEADLINE_MS = 45_000;

/** Similar SIC codes an unlisted one's hint names before it counts the rest. */
const SIMILAR_CODES_NAMED = 12;

/** What to send in place of a code SEC does not list. */
function sicHint(typed: string): string {
  const own = "secedgar_company_search returns a company's own code.";
  const similar = similarSicCodes(typed);
  if (!similar) return `No listed code begins with ${typed.slice(0, 2)}. ${own}`;
  const { codes, prefix } = similar;
  const named = codes.slice(0, SIMILAR_CODES_NAMED).map(([code, title]) => `${code} (${title})`);
  const rest = codes.length - named.length;
  return `Listed codes beginning with ${prefix}: ${named.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}. ${own}`;
}

/** The industry a frame was cut to, and the filers of the whole frame that could not be placed. */
interface Industry {
  readonly code: string;
  /** Companies in the whole frame. */
  readonly framed: number;
  /** Framed companies SEC has assigned no code. */
  readonly noCode: number;
  /** The last day of the newest data set the codes come from. */
  readonly through: string;
  readonly title: string;
  /** Framed companies no data set read lists, the largest value first. */
  readonly unknown: readonly string[];
}

/** Companies of unknown industry a caveat names, since one can be a giant that only just registered. */
const UNKNOWN_NAMED = 5;

/** The rows of `frame` whose filers have the SIC code `code`, as a frame of its own. */
async function industryFrame(
  frame: FramesResponse,
  { code, title, within }: { code: string; title: string; within: number },
  ctx: Context,
): Promise<{ frame: FramesResponse; industry: Industry }> {
  const { codeOf, through } = await getEdgarApiService().getFilerSicCodes(frame.data, {
    signal: ctx.signal,
    within,
  });
  let noCode = 0;
  const unplaced: FramesResponse['data'] = [];
  const data = frame.data.filter((row) => {
    const own = codeOf(row.cik);
    if (own === null) noCode++;
    else if (own === undefined) unplaced.push(row);
    return own === code;
  });
  const unknown = unplaced.sort((a, b) => b.val - a.val).map(({ entityName }) => entityName);
  return {
    frame: { ...frame, data, pts: data.length },
    industry: { code, framed: frame.data.length, noCode, through, title, unknown },
  };
}

const companies = (count: number) => `${count} ${count === 1 ? 'company' : 'companies'}`;

/** What an industry's ranking leaves out. */
function industryCaveat(
  { code, framed, noCode, through, title, unknown }: Industry,
  ranked: number,
  unqueriedTags: readonly string[],
): string {
  const otherTags =
    unqueriedTags.length > 0
      ? ` Companies in this industry that report under another of the concept's tags are missing too: call again with each of ${unqueriedTags.join(', ')} as concept and the same sic.`
      : '';
  const largest = unknown.slice(0, UNKNOWN_NAMED).join('; ');
  const names =
    unknown.length > UNKNOWN_NAMED
      ? `, the largest being ${largest}`
      : unknown.length > 0
        ? ` (${largest})`
        : '';
  return `Only SIC ${code} (${title}) is ranked: ${companies(ranked)} of the ${framed} in the frame. A company's code is the one SEC had for it at its newest XBRL filing through ${through}, and close competitors can be under another code. Left out because they cannot be placed: ${companies(noCode)} SEC has given no code and ${companies(unknown.length)} whose code is unknown here${names}.${otherTags}`;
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
      when: 'Concept resolves but no companies report the tag this call read for the requested period and unit, or none with the sic code does',
      recovery:
        'Check duration vs. instant period and the unit, then query each tag the error lists in unqueried_tags — a tag has frames only for the periods filers reported it in, so another tag the concept maps to can cover a period this one lacks.',
    },
    {
      reason: 'unknown_sic',
      code: JsonRpcErrorCode.NotFound,
      when: "The sic input is not on SEC's list of industry codes, so no request is sent",
      recovery: 'Use a listed four-digit code; secedgar_company_search returns a company’s own.',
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
        'Calendar period. Use duration periods (no I suffix) for income/cash-flow items: "CY2023" (full year), "CY2024Q2" (single quarter). Use instant periods (I suffix) for balance-sheet items: "CY2023Q4I" (snapshot at Q4 close), which "CY2023" reads as.',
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
    sic: z
      .string()
      .regex(/^\d{3,4}$/, 'Expected one SIC code of four digits, such as "3674"')
      .optional()
      .describe(
        'One industry: a four-digit SIC code ("3674" semiconductors, "2834" pharmaceuticals; secedgar_company_search returns a company\'s). Ranks, totals, and the dataset then cover its filers alone.',
      ),
  }),

  output: z.object({
    concept: z.string().describe('XBRL tag queried, after resolving any friendly name.'),
    taxonomy: z
      .string()
      .describe(
        'Frames namespace the tag was read from (us-gaap or dei); a friendly name mapped to dei reads dei.',
      ),
    period: z.string().describe('Calendar period read (a balance reads its instant form).'),
    unit: z.string().describe('Unit of measure, in dashed form (e.g., "USD-per-shares").'),
    label: z.string().describe('Human-readable concept label.'),
    sic: z.string().optional().describe('The SIC code ranked. Absent without sic.'),
    sic_description: z.string().optional().describe("SEC's title for sic."),
    total_companies: z
      .number()
      .describe('Total companies reporting this metric for this period, in the industry with sic.'),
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
            company_name: z
              .string()
              .describe('Current listed name for the reporting CIK, otherwise the frame name.'),
            cik: z.string().describe('Company CIK, zero-padded to 10 digits.'),
            ticker: z.string().optional().describe('Ticker symbol (if available).'),
            value: z.number().describe('Reported value.'),
            frame_value: z
              .number()
              .optional()
              .describe(
                "SEC's frame value, set where the annual report's replaced a proxy statement's.",
              ),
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
        'Dataframe of the full frame, every reporter, or every one in the industry with sic. Absent when canvas is unavailable or staging failed.',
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
        median: z.number().describe('Median reported value across every company ranked.'),
        p95: z.number().describe('95th-percentile reported value.'),
        max: z.number().describe('Maximum reported value.'),
        max_to_p95_ratio: z
          .number()
          .describe(
            "Max ÷ p95. Heavy-tail frames sit near 10–50×; above ~200× usually means a filer-side scale-factor error, so check data's top rows before trusting rankings.",
          ),
      })
      .describe(
        'Distribution across every company ranked; max_to_p95_ratio is the outlier signal, a weak one in a small industry.',
      ),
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
        'Completeness warnings, else empty: SIC exclusions, loan frame coverage, missing fiscal Q4s, ranks checked against annual reports for net income, 10-Q trailing years in annual frames through the next October, and split or scale artifacts in top rows.',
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

    const sic = input.sic && sicCodeTyped(input.sic);
    const sicTitle = sic && SIC_CODES.get(sic);
    if (input.sic && sicTitle === undefined) {
      throw ctx.fail('unknown_sic', `SIC code ${input.sic} is not one SEC lists.`, {
        recovery: { hint: sicHint(input.sic) },
        sic: input.sic,
      });
    }

    const startedAt = Date.now();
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

    let period = framePeriodFor(tag, input.period);
    let framesResponse = await api.tryGetFrames(taxonomy, tag, unit, period, scope);
    let usedFallback: TitleCaseFallback | undefined;
    if (!framesResponse) {
      const fallback = resolveTitleCaseFallback(concept, input.taxonomy);
      const fbTag = fallback?.target.tags[0];
      if (fallback && fbTag && (fallback.target.taxonomy !== taxonomy || fbTag !== tag)) {
        const fbUnit = (fallback.target.unit ?? input.unit).replace('/', '-per-');
        period = framePeriodFor(fbTag, input.period);
        const fbResponse = await api.tryGetFrames(
          fallback.target.taxonomy,
          fbTag,
          fbUnit,
          period,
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
        `No data for ${tag}/${unit}/${period} in the ${taxonomy} frames.${unqueriedNote}`,
        {
          recovery: {
            hint: `Check duration vs. instant period (add "I" for balance sheet items) and the unit (USD-per-shares for EPS). A tag has a frame only for the periods filers reported it in: older periods hold fewer filers, and a tag adopted later has none before it.${alternatesNote}${namespaceNote}`,
          },
          concept: tag,
          taxonomy,
          period,
          unit,
          unqueried_tags: unqueriedTags,
        },
      );
    }

    framesResponse = reconcileJointFilings(framesResponse);

    // Cut to the industry before anything is ranked, so ranks, totals, the distribution, the
    // check below, and the staged table all describe the same companies (#372).
    let industry: Industry | undefined;
    if (sic && sicTitle) {
      const within = Math.max(0, startedAt + INDUSTRY_DEADLINE_MS - Date.now());
      const cut = await industryFrame(framesResponse, { code: sic, title: sicTitle, within }, ctx);
      if (cut.frame.data.length === 0) {
        const { framed, noCode, unknown } = cut.industry;
        throw ctx.fail(
          'no_data',
          `None of the ${companies(framed)} in the ${tag}/${unit}/${period} frame has SIC code ${sic} (${sicTitle}). The code of ${unknown.length} of them is unknown here, and ${noCode} have none at SEC.${unqueriedTags.length > 0 ? ` These other tags '${concept}' maps to were not queried: ${unqueriedTags.join(', ')}.` : ''}`,
          {
            recovery: {
              hint: `Omit sic for the whole frame.${unqueriedTags.length > 0 ? ' Query each unqueried tag as concept with the same sic, since an industry can report under one of them.' : ''} secedgar_company_search returns the code of a company you expect here.`,
            },
            concept: tag,
            taxonomy,
            period,
            unit,
            sic,
            unqueried_tags: unqueriedTags,
          },
        );
      }
      framesResponse = cut.frame;
      industry = cut.industry;
    }

    // Offset paging over the whole sorted frame — the retrieval path for ranks past
    // `limit` when no canvas is available to hold the full set (#89). The frame is
    // fetched whole, so slicing it is contiguous and stable across pages.
    const limit = frameLimit.apply(input.limit, ctx);
    const pageEnd = input.offset + limit;
    const descending = input.sort === 'desc';
    const annualYear = /^CY(\d{4})$/.exec(period)?.[1];
    /**
     * SEC frames the latest-filed fact for a period, which for annual net income is often a
     * proxy statement's. The mirror's assembly reads each fact's form and has already
     * answered those rows with the 10-K (#123).
     */
    const proxyRepeated =
      annualYear !== undefined &&
      unit === 'USD' &&
      PROXY_REPEATED_TAGS.has(tag) &&
      !framesResponse.holderFormsResolved;
    const through = Math.min(pageEnd, MAX_RANKS_CHECKED);
    const { ranked, unread }: CheckedFrame = proxyRepeated
      ? await checkedFrame(framesResponse, { descending, through }, ctx)
      : {
          ranked: framesResponse.data.toSorted((a, b) =>
            descending ? b.val - a.val : a.val - b.val,
          ),
          unread: [],
        };
    const totalCompanies = framesResponse.pts - (framesResponse.data.length - ranked.length);

    const sorted = await Promise.all(
      ranked.map(async (entry) => {
        const cik = String(entry.cik).padStart(10, '0');
        // Joint attribution needs the original SEC name. Only the final CIK supplies a display name.
        const listed = await api.listedCompany(cik, scope);
        const company = filerName(listed ?? { cik }, entry.entityName) ?? entry.entityName;
        return {
          entry,
          cik,
          company,
          ticker: listed?.ticker,
          location: businessLocation(entry.loc),
        };
      }),
    );
    const sliced = sorted.slice(input.offset, pageEnd);
    const nextOffset = pageEnd < sorted.length ? pageEnd : undefined;
    const data = sliced.map(({ entry, cik, company, ticker, location }, i) => ({
      rank: input.offset + i + 1,
      company_name: company,
      cik,
      ticker: ticker || undefined,
      value: entry.val,
      ...(entry.frameVal !== undefined && { frame_value: entry.frameVal }),
      location,
      period_end: entry.end,
      accession_number: entry.accn,
    }));

    let dataset: { name: string; row_count: number; expires_at: string } | undefined;
    const bridge = getCanvasBridge();
    if (bridge) {
      const allRows = sorted.map(({ entry, cik, company, ticker, location }) => ({
        cik,
        company_name: company,
        ticker: ticker ?? null,
        value: entry.val,
        ...(proxyRepeated && { frame_value: entry.frameVal ?? null }),
        location: location ?? null,
        period_start: entry.start ?? null,
        period_end: entry.end,
        accession_number: entry.accn,
      }));

      const registered = await bridge.registerDataframe(ctx, {
        rows: allRows,
        ...(proxyRepeated && { typeWhenAllNull: { frame_value: 'BIGINT' } }),
        sourceTool: 'secedgar_fetch_frames',
        queryParams: {
          concept: tag,
          taxonomy,
          period,
          unit,
          ...(sic && { sic }),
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
        `Offset (${input.offset}) is at or past the ${sorted.length} companies${sic ? ` in SIC ${sic}` : ''} reporting this concept for this period. Lower the offset to page back into the ranking.` +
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

    const sortedValues = ranked.map((e) => e.val).sort((a, b) => a - b);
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

    const sortedEnds = ranked.map((e) => e.end).sort();
    const periodEndRange = {
      min: sortedEnds[0] ?? '',
      max: sortedEnds[sortedEnds.length - 1] ?? '',
    };

    // us-gaap elements: none is named for a read under ifrs-full or dei (#258).
    const relatedTags = [...relatedTagsFor(effectiveConcept, input.taxonomy)];
    const caveats = [
      ...(industry ? [industryCaveat(industry, ranked.length, unqueriedTags)] : []),
      ...(period === input.period
        ? []
        : [
            `${tag} is a balance-sheet amount, which SEC frames only as of a date, so ${input.period} was read as ${period}: each company's balance dated nearest the end of that calendar ${input.period.includes('Q') ? 'quarter' : 'year'}, not the close of its own fiscal period.`,
          ]),
      ...(usedFallback
        ? [
            `No raw XBRL tag "${concept}" frame exists for ${input.period} under ${input.taxonomy}; fell back to friendly concept "${usedFallback.friendlyName}" (${tag}). Pass "${usedFallback.friendlyName}" in lowercase to query the friendly concept directly.`,
          ]
        : []),
      ...fiscalQ4Caveats(period),
    ];

    if (proxyRepeated) caveats.push(proxyCaveat(tag, { through, total: ranked.length, unread }));

    if (taxonomy === 'us-gaap' && resolveConcept('loans_net')?.tags.includes(tag)) {
      caveats.push(
        'SEC loan frames can omit filers with reported balances. Check a missing company’s facts with secedgar_get_financials using concept "loans_net".',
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
      Date.now() < frameWindowClosesMs(period)
    ) {
      caveats.push(
        `${period} has not closed for every filer: until a filer files its annual report for the calendar year, its row can be a trailing-twelve-month figure from a quarterly report (10-Q) rather than a fiscal year, and the frames endpoint does not say which. Check a company's annual value with secedgar_get_financials, which leaves a 10-Q trailing-twelve-month figure out of the annual series.`,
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
      period,
      totalCompanies,
      returned: data.length,
      datasetName: dataset?.name,
      maxToP95Ratio: valueDistribution.max_to_p95_ratio,
    });

    return {
      concept: tag,
      taxonomy,
      period,
      unit,
      label: framesResponse.label || label,
      ...(industry && { sic: industry.code, sic_description: industry.title }),
      total_companies: totalCompanies,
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
    if (result.sic) {
      lines.push(
        `Industry: SIC ${result.sic}, ${escapeMarkdownInline(result.sic_description ?? '')}`,
      );
    }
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
      const frameValue = d.frame_value === undefined ? '' : ` | SEC frame value ${d.frame_value}`;
      lines.push(
        `${d.rank}. ${escapeMarkdownInline(d.company_name)}${ticker} — CIK ${d.cik}: ${formatted} (raw ${d.value})${frameValue} | period end ${d.period_end}${location} [${d.accession_number}]`,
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
      lines.push(`\nCaveat: ${escapeMarkdownInline(c)}`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_fetch_frames` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createFetchFramesTool(options: LimitClampOptions) {
  return withLimitClamps(fetchFramesTool, [frameLimit], options);
}
