/**
 * @fileoverview The XBRL facts of one filing with their dimensions: figures by segment, product,
 * and region, which SEC's company facts leave out.
 * @module mcp-server/tools/definitions/get-filing-facts
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  type FilingFactsResult,
  filingFactsResultSchema,
  formatFilingFacts,
  toAxisRow,
  toBreakdownRow,
  toFactRow,
  toTableRows,
} from '@/mcp-server/tools/filing-facts-result.js';
import {
  accessionNumberField,
  filerCik,
  normalizeAccessionNumber,
} from '@/mcp-server/tools/filing-inputs.js';
import { factsReadFailure } from '@/mcp-server/tools/filing-read-failure.js';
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
  conceptTags,
  describeUnknownConcepts,
  findUnknownConcept,
  resolveTitleCaseFallback,
} from '@/services/edgar/concept-map.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import {
  axesOf,
  checkBreakdowns,
  nearbyTags,
  selectFacts,
  type TagFilter,
} from '@/services/edgar/fact-selection.js';
import { type FilingFacts, readFilingFacts } from '@/services/edgar/filing-facts.js';
import type { XbrlFact } from '@/services/edgar/xbrl-instance.js';

/** `limit`: a page holds at most 200 facts. */
const factsLimit = limitClamp({
  tool: 'secedgar_get_filing_facts',
  field: 'limit',
  min: 1,
  cap: 200,
  bound: 2000,
  shape: (n) => n.default(50),
  description: 'Facts per page.',
});

/** Most axes an error names. */
const AXES_IN_ERROR = 12;

export const getFilingFactsTool = tool('secedgar_get_filing_facts', {
  description:
    "Read the XBRL facts of one filing, broken down as the filer reports them: revenue by segment, product, or region, debt by instrument, a fund's investments, executive pay in a proxy statement. Take accession_number from secedgar_search_filings. concept picks a figure and axis what it is broken down by; without either, facts come in document order and axes lists every breakdown the filing has. Before adding rows up, read breakdowns: an axis often holds a subtotal beside its parts. Each call stages the whole filing as df_<id>: inspect it with secedgar_dataframe_describe, then query it with secedgar_dataframe_query. For the history of a company-wide figure use secedgar_get_financials.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('What to know before using the rows, and how to read the rest.'),
    truncated: z.boolean().optional().describe('True when more facts match than are shown.'),
    shown: z.number().optional().describe('Facts on this page.'),
    cap: z.number().optional().describe('The limit applied.'),
  },

  errors: [
    {
      reason: 'unknown_concept',
      code: JsonRpcErrorCode.NotFound,
      when: 'concept is neither a supported name, shaped like an XBRL tag, nor prefixed with a namespace, so no request is sent',
      recovery: 'Use a name from secedgar_search_concepts, or a tag such as us-gaap:Revenues.',
    },
    {
      reason: 'no_matching_facts',
      code: JsonRpcErrorCode.NotFound,
      when: 'The filing has XBRL, but none of its facts matches concept and axis',
      recovery: 'Pass a tag or axis the error message names, or leave both out to list the filing.',
    },
    {
      reason: 'no_xbrl',
      code: JsonRpcErrorCode.NotFound,
      when: 'The filing has no XBRL instance, as ownership forms and most filings before mid-2009 do not',
      recovery: 'Read the filing as text with secedgar_get_filing.',
      thrownBy: 'service',
    },
    {
      reason: 'document_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'document names no XBRL instance of the filing',
      recovery: 'Pass one of the instances the error message lists, or leave document out.',
      thrownBy: 'service',
    },
    {
      reason: 'instance_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The instance is listed above 100,000,000 bytes, so it is not requested',
      recovery: 'Read the filing as text with secedgar_get_filing, by section or phrase.',
      thrownBy: 'service',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'offset is at or past the number of matching facts',
      recovery: 'Use an offset below the number of facts the error message gives.',
    },
    {
      reason: 'filing_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No EDGAR source lists the accession number, or the lookups that could show it were unavailable',
      recovery: 'Verify the accession number and pass the company CIK explicitly.',
      thrownBy: 'service',
    },
    {
      reason: 'filing_not_served',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The filing exists, but the SEC archive answered 404 for its listing or its XBRL instance, an answer SEC caches for several minutes',
      recovery:
        'Retry the same call in a few minutes — the SEC archive is not serving this existing filing right now, and nothing in the request needs to change.',
      retryable: true,
      thrownBy: 'service',
    },
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z.object({
    accession_number: accessionNumberField,
    cik: filerCik
      .optional()
      .describe('Filer CIK, digits only. Optional; without it, one more request finds the filer.'),
    concept: z
      .string()
      .min(1)
      .optional()
      .describe(
        'A name from secedgar_search_concepts ("revenue", "operating_income") or a tag: "NetIncomeLoss" in any namespace, "aapl:SomeCustomTag" in one. A name covers all its tags, in us-gaap or ifrs-full, whichever the filing uses.',
      ),
    axis: z
      .string()
      .min(1)
      .optional()
      .describe(
        '"segment", "product", or "geography", which cover the axes filers use for each, or any axis named in axes ("us-gaap:DebtInstrumentAxis"). segment includes eliminations and corporate items.',
      ),
    document: z
      .string()
      .optional()
      .describe(
        'Another XBRL instance of the filing, from other_documents. Omitted or blank: the largest.',
      ),
    limit: factsLimit.schema(true),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe('Facts to skip. Pass next_offset to read the next page.'),
  }),
  inputAliases: { accession: 'accession_number' },

  output: filingFactsResultSchema,

  async handler(input, ctx) {
    const limit = factsLimit.apply(input.limit, ctx);
    const accn = normalizeAccessionNumber(input.accession_number);
    const { axis, offset } = input;
    const concept = input.concept?.trim();
    const document = input.document?.trim() || undefined;

    const named = concept === undefined ? undefined : tagsNamed(concept);
    const unknown = concept !== undefined && !named && findUnknownConcept(concept);
    if (unknown) {
      const { hint, message } = describeUnknownConcepts([unknown]);
      throw ctx.fail('unknown_concept', message, { concept, recovery: { hint } });
    }

    const outcome = await readFilingFacts(
      getEdgarApiService(),
      new CallScope(ctx.signal),
      accn,
      input.cik,
      document,
    );
    if (!outcome.ok) throw factsReadFailure(ctx, accn, outcome, document);
    const filing = outcome.read;
    const { facts, labels } = filing;

    const { readAs, tags } =
      concept === undefined || named ? { tags: named } : rawTag(concept, facts);
    const reported = selectFacts(facts, { tags });
    const matches = axis === undefined ? reported : selectFacts(facts, { axis, tags });
    if (matches.length === 0) {
      const { hint, message } = nothingMatched(accn, facts, reported, { axis, concept, tags });
      throw ctx.fail('no_matching_facts', message, {
        accession_number: accn,
        ...(concept !== undefined && { concept }),
        ...(axis !== undefined && { axis }),
        recovery: { hint },
      });
    }
    if (offset >= matches.length) {
      throw ctx.fail(
        'offset_out_of_range',
        `Offset ${offset} is past the last of the ${matches.length} matching facts.`,
        { offset, facts_total: matches.length },
      );
    }

    const page = matches.slice(offset, offset + limit);
    const next = offset + page.length;
    const breakdowns = checkBreakdowns(page, facts).map(toBreakdownRow);
    const dataset = await stageFacts(ctx, accn, filing);
    const result: FilingFactsResult = {
      accession_number: accn,
      cik: filing.cik,
      company_name: filing.companyName,
      form: filing.form,
      filing_date: filing.filingDate,
      document: filing.instance,
      other_documents: filing.others.length ? filing.others : undefined,
      facts: page.map((fact) => toFactRow(fact, labels)),
      facts_total: matches.length,
      next_offset: next < matches.length ? next : undefined,
      breakdowns,
      axes:
        offset === 0 ? axesOf(reported).map((summary) => toAxisRow(summary, labels)) : undefined,
      dataset,
    };

    const notices = [
      labels ? undefined : LABELS_UNREAD,
      filing.headerUnread
        ? 'The filing header could not be read, so the form and filing date are omitted. The same call tries the header again.'
        : undefined,
      readAs &&
        `No fact of this filing is tagged ${escapeMarkdownInline(concept ?? '')}, so concept was read as ${readAs}.`,
      severalTags(matches, tags),
      ...cautions(result),
    ];
    const staged = dataset && dataframeGuidance(dataset);
    if (result.next_offset === undefined) {
      const notice = [...notices, staged].filter(Boolean).join(' ');
      if (notice) ctx.enrich.notice(notice);
    } else {
      const paging = `Facts ${offset + 1} to ${next} of ${matches.length}: pass offset ${next} for the next page.`;
      ctx.enrich.truncated({
        shown: page.length,
        cap: limit,
        guidance: [...notices, paging, staged].filter(Boolean).join(' '),
      });
    }

    ctx.log.info('Filing facts read', {
      accessionNumber: accn,
      cik: filing.cik,
      instance: filing.instance,
      facts: facts.length,
      matched: matches.length,
      datasetName: dataset?.name,
    });
    return result;
  },

  format: (result) => [{ type: 'text', text: formatFilingFacts(result) }],
});

/** `secedgar_get_filing_facts` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createGetFilingFactsTool(options: LimitClampOptions) {
  return withLimitClamps(getFilingFactsTool, [factsLimit], options);
}

/**
 * The tags `concept` names on its own: those of a catalog name, or a tag given with its
 * namespace, joined by a colon or, as SEC's own files spell it, an underscore. `undefined` for
 * a bare tag, which is looked for in the filing, and for a name that is neither.
 */
function tagsNamed(concept: string): TagFilter | undefined {
  const catalog = conceptTags(concept);
  if (catalog) return catalog;
  const at = concept.search(/[:_]/);
  if (at < 1) return;
  const taxonomy = concept.slice(0, at).trim();
  const tag = concept.slice(at + 1).trim();
  // A misspelled catalog name holds underscores too, but no capital right after a lowercase word.
  const spelled = concept[at] === ':' || (/^[a-z][a-z\d-]*$/.test(taxonomy) && /^[A-Z]/.test(tag));
  return tag && spelled ? [{ tag, taxonomy }] : undefined;
}

/** A bare tag, or, when the filing has no such tag and it is one word (`Revenue`), the catalog name it spells. */
function rawTag(concept: string, facts: readonly XbrlFact[]): { readAs?: string; tags: TagFilter } {
  const tags = [{ tag: concept }];
  const fallback = resolveTitleCaseFallback(concept, 'us-gaap');
  const catalog = fallback && conceptTags(fallback.friendlyName);
  return catalog && selectFacts(facts, { tags }).length === 0
    ? { readAs: fallback.friendlyName, tags: catalog }
    : { tags };
}

const LABELS_UNREAD =
  'The labels could not be read, so tags and members come without them. The same call asks for them again.';

/** Says when a name matched tags that need not measure the same thing. */
function severalTags(
  matches: readonly XbrlFact[],
  tags: TagFilter | undefined,
): string | undefined {
  if (!tags || tags.length < 2) return;
  const found = [...new Set(matches.map(({ tag, taxonomy }) => `${taxonomy}:${tag}`))];
  if (found.length < 2) return;
  return `The rows come from ${found.length} tags (${found.join(', ')}), which can measure different things, so never add one tag's rows to another's.`;
}

/** What could mislead someone adding up or reading this page's rows. */
function cautions({ breakdowns, facts }: FilingFactsResult): Array<string | undefined> {
  const off = breakdowns.filter(
    ({ result }) => result === 'exceeds_total' || result === 'below_total',
  );
  const axes = new Set(breakdowns.map(({ axis }) => axis));
  return [
    facts.some(({ row_type }) => row_type === 'duplicate')
      ? 'A segment figure appears again with a consolidation marker. Rows marked duplicate are excluded from the sum.'
      : undefined,
    off.length > 0
      ? `${off.length === breakdowns.length ? 'No breakdown here adds' : `${off.length} of the ${breakdowns.length} breakdowns here do not add`} up to the company-wide value: an axis can hold a subtotal beside its parts, or one segment with and without its sales to the others, and a filer can leave a part off it.`
      : undefined,
    axes.size > 1 || facts.some(({ row_type }) => row_type === 'cross_tab')
      ? 'Rows on different axes cut the same amount in different ways, so never add them together.'
      : undefined,
    facts.some(({ text_length }) => text_length !== undefined)
      ? 'A value with text_length is HTML, which secedgar_get_filing reads as text.'
      : undefined,
  ];
}

/** Why a filter found nothing, and what in the filing would answer. */
function nothingMatched(
  accn: string,
  facts: readonly XbrlFact[],
  reported: readonly XbrlFact[],
  {
    axis,
    concept,
    tags,
  }: {
    axis: string | undefined;
    concept: string | undefined;
    tags: TagFilter | undefined;
  },
): { hint: string; message: string } {
  const axesText = (from: readonly XbrlFact[]) => {
    const axes = axesOf(from).map((summary) => summary.axis);
    const more = axes.length > AXES_IN_ERROR ? `, and ${axes.length - AXES_IN_ERROR} more` : '';
    return axes.length ? `${axes.slice(0, AXES_IN_ERROR).join(', ')}${more}` : undefined;
  };
  if (concept === undefined) {
    const axes = axesText(facts);
    return {
      message: `No fact of filing ${accn} is on axis '${axis}'. ${axes ? `Its axes: ${axes}.` : 'It breaks nothing down.'}`,
      hint: axes
        ? 'Pass one of the axes the message lists, or leave axis out.'
        : 'Leave axis out: this filing gives company-wide facts only.',
    };
  }

  const { alike, sameTotal } = nearbyTags(facts, { axis, concept, tags });
  const offers = [
    sameTotal.length > 0 &&
      `Tags with the same company-wide value${axis ? ' that are on it' : ''}: ${sameTotal.join(', ')}.`,
    alike.length > 0 && `Similar tags${axis ? ' on it' : ' it has'}: ${alike.join(', ')}.`,
  ];
  if (reported.length === 0) {
    return {
      message: [`Filing ${accn} reports nothing tagged '${concept}'.`, ...offers]
        .filter(Boolean)
        .join(' '),
      hint: offers.some(Boolean)
        ? 'Pass one of the tags the message names as concept, if it measures what you need.'
        : 'Leave concept out to list the facts the filing has.',
    };
  }
  const axes = axesText(reported);
  return {
    message: [
      `Filing ${accn} reports '${concept}', but not on axis '${axis}'.`,
      ...offers,
      axes ? `'${concept}' is on: ${axes}.` : `It gives '${concept}' for the company alone.`,
    ]
      .filter(Boolean)
      .join(' '),
    hint: offers.some(Boolean)
      ? 'Pass one of the tags the message names as concept with the same axis, if it measures what you need, or leave axis out.'
      : 'Leave axis out to read what the filing gives for this concept.',
  };
}

/** The table each tenant has a filing staged under, for as long as the filing itself is kept. */
const stagedTables = new WeakMap<FilingFacts, Map<string, Promise<string | undefined>>>();

/**
 * Stage every fact of the filing, or return the table an earlier call staged while it has more
 * than half its life left. A filing can run to 30,000 facts, and paging through one would
 * otherwise put a copy of it on the shared canvas with every page.
 */
async function stageFacts(
  ctx: Context,
  accn: string,
  filing: FilingFacts,
): Promise<FilingFactsResult['dataset']> {
  const bridge = getCanvasBridge();
  if (!bridge) return;
  const tables = stagedTables.get(filing) ?? new Map<string, Promise<string | undefined>>();
  stagedTables.set(filing, tables);
  const tenant = ctx.tenantId ?? 'default';

  const earlier = tables.get(tenant);
  const name = earlier && (await earlier);
  if (name) {
    // Staging is an extra: a canvas that can't be read leaves the facts whole, and is tried anew below.
    const [meta] = await bridge.describe(ctx, name).catch((error: unknown) => {
      ctx.log.warning('Staged facts could not be looked up', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    });
    if (meta) {
      const expires = Date.parse(meta.expiresAt);
      if (expires - Date.now() > (expires - Date.parse(meta.createdAt)) / 2) {
        return { name, row_count: meta.rowCount, expires_at: meta.expiresAt };
      }
    }
  }

  const staging = bridge.registerDataframe(ctx, {
    sourceTool: 'secedgar_get_filing_facts',
    queryParams: { accession_number: accn, document: filing.instance },
    rows: toTableRows(accn, filing),
    typeWhenAllNull: { decimals: 'BIGINT', text_length: 'BIGINT', value: 'BIGINT' },
  });
  tables.set(
    tenant,
    staging.then((registered) => registered?.tableName),
  );
  const registered = await staging;
  return registered && toDatasetField(registered);
}
