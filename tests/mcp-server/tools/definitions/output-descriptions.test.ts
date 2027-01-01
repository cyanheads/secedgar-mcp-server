/**
 * @fileoverview Bounds what every tool advertises in `tools/list`. Output and
 *   enrichment descriptions (#131): their total size, the size of each, sentences
 *   repeated across one tool's descriptions, and a description on every field.
 *   Input descriptions (#262): the size of each, at any depth. The whole surface
 *   (#262): tool descriptions plus input and output schemas, summed.
 * @module tests/mcp-server/tools/definitions/output-descriptions
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';

/**
 * Combined UTF-8 bytes of every output and enrichment description, across all tools.
 * Raised from 40,000 for the 0.21.0 output fields (`items`, `later_filings`,
 * `retry_taxonomy`/`retry_tag`, reporting-owner and joint-filer rows, the `role` echo),
 * then for the insider `rule10b5_1`, `footnotes`, and `footnote_texts` fields, the
 * `ytd` period, and the beneficial-owner window and continuation, then for
 * `secedgar_search_concepts` company-mode output (`company`, `cik`, `reported_tags`,
 * truncation/resolvedAs enrichment) and the updated caveat/archive-cap descriptions, then
 * for that mode's `dataset` (#321), `related_tags` naming the parts of a total (#319), and
 * the fund `available_report_periods` saying it is partial (#320), then for the insider
 * `equity_swap` flag (#331) and derivative terms (#339), the 13F cover-page fields (#336),
 * the fund debt and derivative terms (#338), and `first_reported` (#337), then for
 * `derived_from` on a computed quarter, `frame_value`, `open_market_by_month` and its totals,
 * the 13F `total_market_value_usd`, and the notices of `secedgar_dataframe_describe`
 * and `secedgar_get_filing`, then for the 13F cross-quarter comparison fields
 * (`compared_*`, `exited_positions*`, #360), then for `secedgar_get_filing_facts` (#370),
 * `secedgar_screen_insider_trades` (#371), `secedgar_save_document` (#375), the ranked answer of
 * `secedgar_find_holders` (#369), and the `sic` (#372), `ticker` (#373), and `documents_url`
 * (#374) fields, then for company profiles, fund names, other filing parties,
 * image summaries and banking concepts.
 */
const TOTAL_BYTE_BUDGET = 57_637;
/**
 * Combined UTF-8 bytes, across every definition, of the tool description plus the
 * serialized `z.toJSONSchema` of its input schema (as clients see it, `io: 'input'`)
 * and of `output.extend(enrichment)` — the whole surface this repo writes into
 * `tools/list`, short of the error envelope the framework adds (#262). Set at the size
 * after the 0.21.0 output fields and inputs, trimmed, then raised for the insider footnote
 * fields, the `ytd` period, the beneficial-owner `filed_after`, `filed_before`, and
 * `offset` inputs, and the `secedgar_search_concepts` `company`/`limit` mode, `get_financials`
 * limit clamp, 8-K item `6.10`, and updated input/output descriptions, then for the
 * `secedgar_search_concepts` `dataset` and the sentence naming it in its description (#321),
 * and the `related_tags` (#319) and `available_report_periods` (#320) wording, then for the
 * fields of #331, #336, #337, #338, and #339 and the `search_filings` `query` syntax (#333),
 * then for the output fields `TOTAL_BYTE_BUDGET` last names and the `get_filing` `document`
 * and `section` wordings, then for `get_institutional_holdings` `compare_to` and its
 * comparison output fields (#360), then for the three tools and the fields
 * `TOTAL_BYTE_BUDGET` last names, location filters and image selection.
 * A change that adds bytes pays for itself in the same change: trim elsewhere, or raise this
 * constant deliberately.
 */
const SURFACE_BYTE_BUDGET = 164_821;
/** UTF-8 bytes any one description may take, input and output alike. */
const DESCRIPTION_BYTE_LIMIT = 300;
/** Sentences at least this long may appear in only one description string per tool. */
const REPEATED_SENTENCE_MIN_LENGTH = 40;

interface DefinitionSchemas {
  description: string;
  enrichment?: z.ZodRawShape;
  input: z.ZodObject;
  name: string;
  output: z.ZodObject;
}

const encoder = new TextEncoder();

/**
 * Every definition, the drop tool included while its gate is off, with the success
 * schema the framework advertises — `output.extend(enrichment)`.
 */
const tools = (
  buildToolDefinitions({
    dropEnabled: false,
    clampOversizedLimits: true,
  }) as unknown as DefinitionSchemas[]
).map((def) => ({
  name: def.name,
  description: def.description,
  input: def.input,
  schema: def.output.extend(def.enrichment ?? {}),
}));

/** Every `description` string in a JSON Schema, in document order. */
function descriptionsIn(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(descriptionsIn);
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'description' && typeof value === 'string' ? [value] : descriptionsIn(value),
  );
}

/** Paths of `properties` entries that carry no description. */
function undescribedFields(node: unknown, path: string): string[] {
  if (Array.isArray(node))
    return node.flatMap((item, i) => undescribedFields(item, `${path}[${i}]`));
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => {
    if (key !== 'properties' || value === null || typeof value !== 'object') {
      return undescribedFields(value, `${path}/${key}`);
    }
    return Object.entries(value).flatMap(([field, schema]) => {
      const description = (schema as { description?: unknown }).description;
      const missing =
        typeof description === 'string' && description.trim() ? [] : [`${path}.${field}`];
      return [...missing, ...undescribedFields(schema, `${path}.${field}`)];
    });
  });
}

const bytesOf = (text: string) => encoder.encode(text).length;

describe('output and enrichment descriptions', () => {
  it(`total at most ${TOTAL_BYTE_BUDGET} bytes across every tool`, () => {
    const total = tools
      .flatMap(({ schema }) => descriptionsIn(z.toJSONSchema(schema)))
      .reduce((sum, text) => sum + bytesOf(text), 0);

    expect(total).toBeLessThanOrEqual(TOTAL_BYTE_BUDGET);
  });

  it(`keep each description to ${DESCRIPTION_BYTE_LIMIT} bytes`, () => {
    const oversized = tools.flatMap(({ name, schema }) =>
      descriptionsIn(z.toJSONSchema(schema))
        .filter((text) => bytesOf(text) > DESCRIPTION_BYTE_LIMIT)
        .map((text) => `${name} (${bytesOf(text)} bytes): ${text}`),
    );

    expect(oversized).toEqual([]);
  });

  /**
   * `reused: 'ref'` emits a subschema used at several paths once, under `$defs`,
   * so a reused schema's strings count once while the same text written on two
   * separate fields counts twice.
   */
  it(`state no sentence of ${REPEATED_SENTENCE_MIN_LENGTH}+ characters in two descriptions of one tool`, () => {
    const repeated = tools.flatMap(({ name, schema }) => {
      const firstSeenIn = new Map<string, number>();
      return descriptionsIn(z.toJSONSchema(schema, { reused: 'ref' })).flatMap((text, index) =>
        text
          .split(/(?<=[.!?])\s+/)
          .filter((sentence) => sentence.length >= REPEATED_SENTENCE_MIN_LENGTH)
          .flatMap((sentence) => {
            const first = firstSeenIn.get(sentence);
            if (first === undefined) firstSeenIn.set(sentence, index);
            return first === undefined || first === index ? [] : [`${name}: ${sentence}`];
          }),
      );
    });

    expect(repeated).toEqual([]);
  });

  it('describe every field', () => {
    const undescribed = tools.flatMap(({ name, schema }) =>
      undescribedFields(z.toJSONSchema(schema), name),
    );

    expect(undescribed).toEqual([]);
  });
});

describe('input descriptions', () => {
  /** Every property, array `items`, and `anyOf` branch: `descriptionsIn` walks the whole schema. */
  it(`keep each description to ${DESCRIPTION_BYTE_LIMIT} bytes, at any depth`, () => {
    const oversized = tools.flatMap(({ name, input }) =>
      descriptionsIn(z.toJSONSchema(input, { io: 'input' }))
        .filter((text) => bytesOf(text) > DESCRIPTION_BYTE_LIMIT)
        .map((text) => `${name} (${bytesOf(text)} bytes): ${text}`),
    );

    expect(oversized).toEqual([]);
  });
});

describe('tools/list surface', () => {
  it(`total at most ${SURFACE_BYTE_BUDGET} bytes of tool descriptions and schemas`, () => {
    const total = tools.reduce(
      (sum, { description, input, schema }) =>
        sum +
        bytesOf(description) +
        bytesOf(JSON.stringify(z.toJSONSchema(input, { io: 'input' }))) +
        bytesOf(JSON.stringify(z.toJSONSchema(schema))),
      0,
    );

    expect(total).toBeLessThanOrEqual(SURFACE_BYTE_BUDGET);
  });
});
