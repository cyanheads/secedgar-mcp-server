/**
 * @fileoverview Search supported XBRL financial concepts by keyword, statement group, or taxonomy,
 * or pass `company` to search the raw XBRL tags a specific filer actually reports in companyfacts.
 * Discovery tool for the friendly names accepted by secedgar_get_financials,
 * secedgar_compare_companies, and secedgar_fetch_frames, and for industry-specific raw tags (#307).
 * @module mcp-server/tools/definitions/search-concepts
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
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
  findUnknownConcept,
  searchConcepts,
  unknownConceptLead,
} from '@/services/edgar/concept-map.js';
import { relatedTagsFor } from '@/services/edgar/concept-series.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { filerName } from '@/services/edgar/filer-name.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import type { ConceptGroup } from '@/services/edgar/types.js';

const GROUP_VALUES = [
  'income_statement',
  'balance_sheet',
  'banking',
  'cash_flow',
  'per_share',
  'entity_info',
] as const satisfies readonly ConceptGroup[];

const TAXONOMY_VALUES = CALLABLE_TAXONOMIES;

/** Default number of reported tags returned inline when `company` is set (#307). */
const DEFAULT_COMPANY_LIMIT = 50;

/** Most reported tags returned inline when `company` is set (#307). */
const COMPANY_LIMIT_CAP = 100;

const searchConceptsLimit = limitClamp({
  tool: 'secedgar_search_concepts',
  field: 'limit',
  min: 1,
  cap: COMPANY_LIMIT_CAP,
  bound: 1000,
  shape: (n) => n.optional(),
  description:
    'Max reported tags returned when company is set (default 50). Ignored without company.',
});

export const searchConceptsTool = tool('secedgar_search_concepts', {
  description:
    'Search supported XBRL concepts by keyword, statement group, or taxonomy, or pass company to search the raw XBRL tags a specific filer actually reports. Use before secedgar_get_financials, secedgar_compare_companies, or secedgar_fetch_frames to discover friendly names, reverse-lookup a raw tag (e.g., "NetIncomeLoss"), or find industry-specific tags on a filer. When limit cuts a filer\'s tag list, the full list is staged as df_<id> if a canvas is available — inspect it with secedgar_dataframe_describe, then analyze it with secedgar_dataframe_query.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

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

  input: z
    .object({
      search: z
        .string()
        .optional()
        .describe(
          'Keywords or a raw XBRL tag. Without company, matches friendly names, aliases, labels, and tags (e.g., "cash", "diluted eps", "NetIncomeLoss"). With company, matches the filer\'s reported tag names and SEC labels (camelCase- and word-tokenized). Omit to list all.',
        ),
      group: z
        .enum(GROUP_VALUES)
        .optional()
        .describe(
          'Statement group (offline catalog only, invalid with company): income_statement, balance_sheet (instant periods), banking (deposits, loans and interest), cash_flow, per_share (EPS, diluted shares, dividends per share), or entity_info (DEI items).',
        ),
      taxonomy: z
        .enum(TAXONOMY_VALUES)
        .optional()
        .describe(
          'Filter to a single XBRL taxonomy. us-gaap for US filers, ifrs-full for foreign filers, dei for entity info.',
        ),
      company: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Ticker, company name, or CIK. When set, searches the XBRL tags this filer actually reports in companyfacts instead of the static catalog.',
        ),
      limit: searchConceptsLimit.schema(true),
    })
    .superRefine((val, ctx) => {
      if (val.company !== undefined && val.group !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['group'],
          message:
            'group filters the static concept catalog and cannot be combined with company; omit group or omit company.',
        });
      }
    }),
  // Other spellings of the company and search parameters in use across tools (#115, #307, #325).
  inputAliases: { ticker: 'company', cik: 'company', ticker_or_cik: 'company', query: 'search' },

  // Agent-facing context — empty-result guidance, truncation metadata, and ticker reading
  // populated via ctx.enrich so they reach structuredContent and content[] automatically.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Guidance when no items matched or when reported_tags was capped by limit.'),
    truncated: z.boolean().optional().describe('True when reported_tags was capped by limit.'),
    shown: z.number().optional().describe('Number of reported tags shown inline.'),
    cap: z.number().optional().describe('The limit cap applied in company mode.'),
    resolvedAs: resolvedAsField,
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  output: z.object({
    total: z
      .number()
      .describe('Number of matching concepts, or matching reported tags when company is set.'),
    concepts: z
      .array(
        z
          .object({
            name: z
              .string()
              .describe(
                'Friendly name to pass as `concept` to secedgar_get_financials or secedgar_fetch_frames, or in `concepts` to secedgar_compare_companies.',
              ),
            label: z.string().describe('Human-readable concept label.'),
            description: z
              .string()
              .optional()
              .describe('Scope or sign convention where the label alone is ambiguous.'),
            tags: z
              .array(z.string())
              .describe(
                'XBRL tags under us-gaap, tried in order; several cover historical renames (pre- and post-ASC 606 revenue), possibly a retired tag as last resort.',
              ),
            ifrs_tags: z
              .array(z.string())
              .optional()
              .describe(
                'Tags under taxonomy "ifrs-full", tried in order; a different element set from tags, each seen in a live 20-F. Absent when there is no IFRS equivalent.',
              ),
            related_tags: z
              .array(
                z
                  .object({
                    tag: z
                      .string()
                      .describe('Alternate-definition XBRL tag some filers report instead.'),
                    note: z
                      .string()
                      .describe('How this tag differs in definition from the mapped tags.'),
                  })
                  .describe('One alternate-definition tag and the reason it differs.'),
              )
              .optional()
              .describe(
                'Alternate-definition tags (not synonyms) many filers report instead, as secedgar_fetch_frames flags them (e.g., cash including restricted cash, or one part of a total). Query them separately, never blindly unioned. Absent when none is known.',
              ),
            taxonomy: z
              .enum(TAXONOMY_VALUES)
              .describe(
                'XBRL taxonomy this concept lives in: us-gaap (US filers), ifrs-full (foreign filers), or dei (entity info).',
              ),
            unit: z
              .string()
              .describe(
                'Unit of measure (USD, USD/shares, shares, pure); secedgar_fetch_frames also takes the dashed form.',
              ),
            group: z.enum(GROUP_VALUES).describe('Catalog group for this line.'),
          })
          .describe('One XBRL concept mapping with its friendly name, tags, and grouping.'),
      )
      .describe('Matching concepts, ordered by group then alphabetical by name.'),
    company: z
      .string()
      .optional()
      .describe('Resolved entity name (SEC-conformed). Present when company is set.'),
    cik: z.string().optional().describe('Resolved 10-digit CIK. Present when company is set.'),
    reported_tags: z
      .array(
        z
          .object({
            taxonomy: z
              .enum(TAXONOMY_VALUES)
              .describe('XBRL taxonomy: us-gaap, ifrs-full, or dei.'),
            tag: z
              .string()
              .describe('Raw XBRL tag name to pass as concept to secedgar_get_financials.'),
            label: z
              .string()
              .optional()
              .describe('SEC taxonomy label for the tag. Absent when SEC serves no label.'),
            units: z
              .array(z.string())
              .describe('Sorted unit keys carrying at least one reported fact (e.g., "USD").'),
            newest_period_end: z
              .string()
              .optional()
              .describe('Latest fact period end date (YYYY-MM-DD). Absent if no fact carries end.'),
            fact_count: z
              .number()
              .describe('Total reported fact entries across all units for this tag.'),
          })
          .describe('One XBRL tag reported by the company with its metadata.'),
      )
      .optional()
      .describe(
        'Matching tags reported by the company, ranked by match tier, then latest period, then fact count.',
      ),
    dataset: datasetSchema
      .optional()
      .describe(
        'Dataframe of every matching reported tag, one row each, 1-based rank in reported_tags order; units is comma-separated. Absent when reported_tags holds every match, canvas is unavailable, or staging failed.',
      ),
  }),

  async handler(input, ctx) {
    if (input.company !== undefined) {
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
      if (match.reading) ctx.enrich({ resolvedAs: match.reading });

      const facts = await api.tryGetCompanyFacts(match.cik, scope);
      if (!facts || Object.keys(facts.facts).length === 0) {
        throw ctx.fail('no_company_facts', `No XBRL facts on file for CIK ${match.cik}.`, {
          cik: match.cik,
        });
      }

      const companyName = filerName(match, facts.entityName) ?? input.company;
      const matches = searchCompanyTags(facts, {
        search: input.search,
        taxonomy: input.taxonomy,
      });
      const limit = searchConceptsLimit.apply(input.limit ?? DEFAULT_COMPANY_LIMIT, ctx);
      const shownTags = matches.slice(0, limit);

      // Only a cut list is staged: a whole one is already in reported_tags (#321).
      let dataset: z.infer<typeof datasetSchema> | undefined;
      const bridge = getCanvasBridge();
      if (bridge && matches.length > limit) {
        const registered = await bridge.registerDataframe(ctx, {
          rows: matches.map((tag, i) => ({
            cik: match.cik,
            company_name: companyName,
            rank: i + 1,
            taxonomy: tag.taxonomy,
            tag: tag.tag,
            label: tag.label ?? null,
            units: tag.units.join(','),
            newest_period_end: tag.newest_period_end ?? null,
            fact_count: tag.fact_count,
          })),
          sourceTool: 'secedgar_search_concepts',
          queryParams: { cik: match.cik, search: input.search, taxonomy: input.taxonomy },
        });
        if (registered) dataset = toDatasetField(registered);
      }

      ctx.log.info('Company XBRL tag search completed', {
        cik: match.cik,
        search: input.search,
        taxonomy: input.taxonomy,
        matches: matches.length,
        shown: shownTags.length,
        datasetName: dataset?.name,
      });

      if (matches.length === 0) {
        const searchTerm = input.search?.trim();
        const taxSuffix = input.taxonomy ? ` under ${input.taxonomy}` : '';
        const lead = searchTerm
          ? `No reported XBRL tags matched "${escapeMarkdownInline(searchTerm)}"`
          : 'No reported XBRL tags found';
        const actions = [
          ...(searchTerm ? ['try broader keywords'] : []),
          ...(input.taxonomy ? ['omit taxonomy'] : []),
          'omit company to browse the static catalog',
        ];
        const joinedActions =
          actions.length === 3
            ? `${actions[0]}, ${actions[1]}, or ${actions[2]}`
            : actions.join(' or ');
        const actionHint = `${joinedActions[0]?.toUpperCase()}${joinedActions.slice(1)}.`;
        ctx.enrich.notice(
          `${lead} for ${escapeMarkdownInline(companyName)} (CIK ${match.cik})${taxSuffix}. ${actionHint}`,
        );
      } else if (matches.length > shownTags.length) {
        // `ctx.enrich` notices are last-wins, so the levers and the dataframe pointer ride in one.
        const levers = cutListLevers(limit, input.taxonomy !== undefined, dataset !== undefined);
        ctx.enrich.truncated({
          shown: shownTags.length,
          cap: limit,
          guidance: [
            `Showing ${shownTags.length} of ${matches.length} matching reported tags.`,
            ...(levers ? [levers] : []),
            ...(dataset ? [dataframeGuidance(dataset)] : []),
          ].join(' '),
        });
      }

      return {
        total: matches.length,
        concepts: [],
        company: companyName,
        cik: match.cik,
        reported_tags: shownTags,
        ...(dataset ? { dataset } : {}),
      };
    }

    // Offline static catalog search — zero SEC requests, exact { total, concepts } output.
    // Pass taxonomy to searchConcepts so ifrs-full queries are pre-filtered to
    // concepts with confirmed IFRS tag mappings, rather than falling back to
    // us-gaap-only entries whose taxonomy field never equals 'ifrs-full'.
    let results = searchConcepts(input.search ?? '', input.taxonomy);

    if (input.group) {
      results = results.filter((c) => c.group === input.group);
    }
    if (input.taxonomy && input.taxonomy !== 'ifrs-full') {
      // ifrs-full filtering is handled inside searchConcepts; standard taxonomy
      // filtering (us-gaap, dei) still uses the taxonomy field on the entry.
      results = results.filter((c) => c.taxonomy === input.taxonomy);
    }

    ctx.log.info('Concept search completed', {
      search: input.search,
      group: input.group,
      taxonomy: input.taxonomy,
      matches: results.length,
    });

    if (results.length === 0) {
      const search = input.search?.trim() ?? '';
      const filters = [
        ...(input.group ? [`group=${input.group}`] : []),
        ...(input.taxonomy ? [`taxonomy=${input.taxonomy}`] : []),
      ];
      const outside = search && filters.length ? searchConcepts(search) : [];
      const unknown = search && outside.length === 0 ? findUnknownConcept(search) : undefined;
      // The notice is authored Markdown, so the caller's search text is escaped.
      ctx.enrich.notice(
        [
          `No concepts matched${search ? ` "${escapeMarkdownInline(search)}"` : ''}${filters.length ? ` with filters (${filters.join(', ')})` : ''}.`,
          outside.length ? `Without them it matches ${outside.map((c) => c.name).join(', ')}.` : '',
          (unknown && unknownConceptLead(unknown)) ?? '',
          'Omit every input to list the full catalog, or pass company to search all the XBRL tags one filer reports.',
        ]
          .filter(Boolean)
          .join(' '),
      );
    }

    return {
      total: results.length,
      concepts: results.map((c) => {
        // us-gaap elements: none is listed under an ifrs-full filter (#258).
        const related = relatedTagsFor(c.name, input.taxonomy ?? 'us-gaap');
        return {
          name: c.name,
          label: c.label,
          ...(c.description && { description: c.description }),
          tags: c.tags,
          ...(c.ifrsTags?.length ? { ifrs_tags: c.ifrsTags } : {}),
          ...(related.length ? { related_tags: [...related] } : {}),
          taxonomy: c.taxonomy,
          unit: c.unit,
          group: c.group,
        };
      }),
    };
  },

  format: (result) => {
    const lines: string[] = [];

    if (result.reported_tags !== undefined) {
      const companyLabel = result.company ? escapeMarkdownInline(result.company) : 'Unknown';
      const cikSuffix = result.cik ? ` (CIK ${result.cik})` : '';
      if (result.total === 0) {
        lines.push(`Found 0 reported XBRL tags for ${companyLabel}${cikSuffix}.`);
      } else {
        const showingSuffix =
          result.reported_tags.length < result.total
            ? ` (showing ${result.reported_tags.length})`
            : '';
        lines.push(
          `Found ${result.total} reported XBRL tag${result.total === 1 ? '' : 's'} for ${companyLabel}${cikSuffix}${showingSuffix}:`,
          '',
        );
        for (const t of result.reported_tags) {
          const labelPart = t.label ? ` — ${escapeMarkdownInline(t.label)}` : '';
          const unitsPart = t.units.map(escapeMarkdownInline).join(', ');
          const newestPart = t.newest_period_end
            ? `, latest ${escapeMarkdownInline(t.newest_period_end)}`
            : '';
          const factsWord = t.fact_count === 1 ? 'fact' : 'facts';
          lines.push(
            `- ${t.taxonomy}:${escapeMarkdownInline(t.tag)}${labelPart} (${unitsPart}; ${t.fact_count} ${factsWord}${newestPart})`,
          );
        }
      }
      if (result.dataset) {
        lines.push(
          `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at}) — query with secedgar_dataframe_query.`,
        );
      }
    }

    if (result.concepts.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push(`Found ${result.total} concept${result.total === 1 ? '' : 's'}:`, '');
      let currentGroup: string | undefined;
      for (const c of result.concepts) {
        if (c.group !== currentGroup) {
          if (currentGroup) lines.push('');
          lines.push(`## ${formatGroup(c.group)} (\`${c.group}\`)`);
          currentGroup = c.group;
        }
        const tagList = c.tags.map((t) => `\`${t}\``).join(', ');
        lines.push(`- \`${c.name}\` — ${c.label} (${c.taxonomy}, ${c.unit}) → ${tagList}`);
        if (c.description) lines.push(`    ${c.description}`);
        if (c.ifrs_tags?.length) {
          lines.push(`    ifrs-full: ${c.ifrs_tags.map((t) => `\`${t}\``).join(', ')}`);
        }
        if (c.related_tags?.length) {
          const rel = c.related_tags.map((r) => `\`${r.tag}\` (${r.note})`).join('; ');
          lines.push(`    related (alternate definition): ${rel}`);
        }
      }
    } else if (result.reported_tags === undefined) {
      lines.push('Found 0 concepts.');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_search_concepts` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createSearchConceptsTool(options: LimitClampOptions) {
  return withLimitClamps(searchConceptsTool, [searchConceptsLimit], options);
}

/**
 * The inputs that still reach tags a cut list left out, or `undefined` when the staged
 * dataframe is the route (#321): `limit` only below its cap, `taxonomy` only when the
 * call set none, and at the cap narrowing only without a dataframe.
 */
function cutListLevers(limit: number, taxonomySet: boolean, staged: boolean): string | undefined {
  const narrowing = taxonomySet ? 'search' : 'search or taxonomy';
  if (limit < COMPANY_LIMIT_CAP) {
    return `Raise limit (up to ${COMPANY_LIMIT_CAP}), or narrow with ${narrowing}, to see more.`;
  }
  return staged ? undefined : `Narrow with ${narrowing} to see the rest.`;
}

function formatGroup(group: ConceptGroup): string {
  return group
    .split('_')
    .map((w) => w[0]?.toUpperCase() + w.slice(1))
    .join(' ');
}
