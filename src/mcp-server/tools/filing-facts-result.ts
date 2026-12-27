/**
 * @fileoverview What `secedgar_get_filing_facts` returns, how it prints, and the rows it stages.
 * @module mcp-server/tools/filing-facts-result
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import { groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
  type AxisSummary,
  type Breakdown,
  isConsolidation,
  memberOn,
  rowTypeOf,
} from '@/services/edgar/fact-selection.js';
import type { FilingFacts } from '@/services/edgar/filing-facts.js';
import type { XbrlFact } from '@/services/edgar/xbrl-instance.js';

const factSchema = z
  .object({
    taxonomy: z.string().describe("us-gaap, ifrs-full, dei, or the filer's own namespace."),
    tag: z.string().describe('XBRL element name.'),
    label: z.string().optional().describe("The filer's printed name for the tag."),
    value: z.number().optional().describe('Reported number, signed and in full units.'),
    text: z.string().optional().describe('Reported text.'),
    text_length: z.number().optional().describe('Characters of a value in HTML, left out here.'),
    nil: z.boolean().optional().describe('True when reported as empty.'),
    unit: z.string().optional().describe('USD, shares, USD/shares, pure, or a custom unit.'),
    period_start: z.string().optional().describe('Absent on a balance.'),
    period_end: z.string().optional().describe('Last day covered, or the day of a balance.'),
    row_type: z
      .enum(['total', 'subtotal', 'breakdown', 'reconciling', 'cross_tab'])
      .describe(
        'total: company-wide. subtotal: all segments together. breakdown: a part on one axis. reconciling: between segments and company, such as eliminations. cross_tab: a part on several axes.',
      ),
    dimensions: z
      .array(
        z
          .object({
            axis: z.string().describe('Axis name.'),
            member: z.string().describe('Member name, or its text on a typed axis.'),
            label: z.string().optional().describe('Its printed name; two members can share one.'),
          })
          .describe('One axis and the part on it.'),
      )
      .describe('Empty on a total.'),
  })
  .describe('One fact.');

const breakdownSchema = z
  .object({
    axis: z.string().describe('Axis the parts are on.'),
    taxonomy: z.string().describe('Namespace of the tag.'),
    tag: z.string().describe('Tag broken down.'),
    unit: z.string().describe('Unit of both amounts.'),
    period_start: z.string().optional().describe('First day covered.'),
    period_end: z.string().optional().describe('Last day covered.'),
    rows_sum: z.number().describe("Sum of the filing's breakdown rows."),
    company_total: z.number().optional().describe('Company-wide value, when the filing gives one.'),
    result: z
      .enum(['adds_up', 'adds_up_with_reconciling', 'exceeds_total', 'below_total', 'no_total'])
      .describe('no_total: not known, since no single company-wide value is given.'),
  })
  .describe('One tag, period, and axis.');

export const filingFactsResultSchema = z.object({
  accession_number: z.string().describe('Filing read.'),
  cik: z.string().describe('Filer CIK.'),
  company_name: z.string().optional().describe('Filer name.'),
  form: z.string().optional().describe('Form type.'),
  filing_date: z.string().optional().describe('Filing date (YYYY-MM-DD).'),
  document: z.string().describe('XBRL instance read.'),
  other_documents: z
    .array(z.string())
    .optional()
    .describe("The filing's other instances, to pass as document."),
  facts: z
    .array(factSchema)
    .describe(
      'With concept or axis, newest period first, then by row_type; else in document order. Repeats of a figure are merged.',
    ),
  facts_total: z.number().describe('Facts that match.'),
  next_offset: z.number().optional().describe('Offset of the next page. Absent on the last.'),
  breakdowns: z
    .array(breakdownSchema)
    .describe(
      'Whether the parts on an axis add up to the company, for each breakdown on this page of two or more parts. Rates and per-share amounts are not checked.',
    ),
  axes: z
    .array(
      z
        .object({
          axis: z.string().describe('Name to pass as axis.'),
          label: z.string().optional().describe('Its printed name.'),
          facts: z.number().describe('Facts on it.'),
          members: z.number().describe('Distinct members.'),
        })
        .describe('One axis.'),
    )
    .optional()
    .describe(
      'Axes of the facts matching concept, or of the whole filing without one. First page only.',
    ),
  dataset: datasetSchema
    .optional()
    .describe(
      "Dataframe of every fact in the filing. segment, product, and geography hold the member's label; dimensions is JSON, read as dimensions->>'srt:ProductOrServiceAxis'. Absent without canvas.",
    ),
});

export type FilingFactsResult = z.infer<typeof filingFactsResultSchema>;
type FactRow = FilingFactsResult['facts'][number];

type Labels = FilingFacts['labels'];

/** One fact as the response gives it. */
export function toFactRow(fact: XbrlFact, labels: Labels): FactRow {
  const { context, tag, taxonomy, unit } = fact;
  return {
    taxonomy,
    tag,
    label: labels?.get(`${taxonomy}:${tag}`),
    ...(fact.kind === 'number' && { value: fact.value }),
    ...(fact.kind === 'text' && { text: fact.text }),
    ...(fact.kind === 'html' && { text_length: fact.textLength }),
    ...(fact.kind === 'nil' && { nil: true }),
    unit,
    period_start: context.periodStart,
    period_end: context.periodEnd,
    row_type: rowTypeOf(context),
    // The part a row is comes before which side of the consolidation it is on.
    dimensions: context.dimensions
      .toSorted((a, b) => Number(isConsolidation(a)) - Number(isConsolidation(b)))
      .map(({ axis, member }) => ({ axis, member, label: labels?.get(member) })),
  };
}

export function toBreakdownRow(check: Breakdown): FilingFactsResult['breakdowns'][number] {
  return {
    axis: check.axis,
    taxonomy: check.taxonomy,
    tag: check.tag,
    unit: check.unit,
    period_start: check.periodStart,
    period_end: check.periodEnd,
    rows_sum: check.rowsSum,
    company_total: check.companyTotal,
    result: check.result,
  };
}

export function toAxisRow(
  { axis, facts, members }: AxisSummary,
  labels: Labels,
): NonNullable<FilingFactsResult['axes']>[number] {
  return { axis, label: labels?.get(axis), facts, members };
}

/**
 * Every fact of the filing as a table row. Numbers, text, and empty values have columns of
 * their own, so that `value` stays numeric and `SUM(value)` works beside the text.
 */
export function toTableRows(accessionNumber: string, filing: FilingFacts) {
  const { cik, companyName, facts, filingDate, form, labels } = filing;
  const shown = (member: string | undefined) => member && (labels?.get(member) ?? member);
  return facts.map((fact, order) => {
    const { context, tag, taxonomy, unit } = fact;
    const { dimensions } = context;
    return {
      cik,
      entity_name: companyName ?? null,
      accession_number: accessionNumber,
      form: form ?? null,
      filed: filingDate ?? null,
      taxonomy,
      tag,
      label: labels?.get(`${taxonomy}:${tag}`) ?? null,
      value: fact.kind === 'number' ? fact.value : null,
      unit: unit ?? null,
      decimals: (fact.kind === 'number' ? fact.decimals : undefined) ?? null,
      text: fact.kind === 'text' ? fact.text : null,
      text_length: fact.kind === 'html' ? fact.textLength : null,
      nil: fact.kind === 'nil',
      period_start: context.periodStart ?? null,
      period_end: context.periodEnd ?? null,
      row_type: rowTypeOf(context),
      segment: shown(memberOn(context, 'segment')) ?? null,
      product: shown(memberOn(context, 'product')) ?? null,
      geography: shown(memberOn(context, 'geography')) ?? null,
      dimension_count: dimensions.length,
      dimensions: dimensions.length
        ? Object.fromEntries(dimensions.map(({ axis, member }) => [axis, member]))
        : null,
      document_order: order,
    };
  });
}

/** `2025-09-28 to 2026-09-26`, or `at 2026-09-26`. */
function periodText({
  period_end,
  period_start,
}: {
  period_end?: string | undefined;
  period_start?: string | undefined;
}): string {
  if (period_end === undefined) return 'no dates';
  return period_start === undefined ? `at ${period_end}` : `${period_start} to ${period_end}`;
}

/** The one of its values a fact has, which its unit follows. */
function valueText(fact: FactRow): string {
  const unit = fact.unit === undefined ? '' : ` ${escapeMarkdownInline(fact.unit)}`;
  const parts: string[] = [];
  if (fact.value !== undefined) parts.push(`${groupedDigits(fact.value)}${unit}`);
  if (fact.text !== undefined) parts.push(`"${escapeMarkdownInline(fact.text)}"`);
  if (fact.text_length !== undefined) parts.push(`HTML of ${fact.text_length} characters`);
  if (fact.nil) parts.push(`reported as empty (nil)${unit}`);
  return parts.join(', ');
}

function dimensionText({ axis, label, member }: FactRow['dimensions'][number]): string {
  const name = `${escapeMarkdownInline(axis)} = ${escapeMarkdownInline(member)}`;
  return label === undefined ? name : `${escapeMarkdownInline(label)} (${name})`;
}

/** Facts of one tag and period that follow each other, which print under one heading. */
function runsOfOneFigure(facts: readonly FactRow[]): Array<[FactRow, ...FactRow[]]> {
  const runs: Array<[FactRow, ...FactRow[]]> = [];
  for (const fact of facts) {
    const run = runs.at(-1);
    if (run && headingText(run[0]) === headingText(fact)) run.push(fact);
    else runs.push([fact]);
  }
  return runs;
}

/** The tag, label, and dates a run of facts has in common. */
function headingText(fact: FactRow): string {
  const tag = escapeMarkdownInline(`${fact.taxonomy}:${fact.tag}`);
  const name = fact.label === undefined ? tag : `${escapeMarkdownInline(fact.label)} (${tag})`;
  return `**${name}**, ${periodText(fact)}`;
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function formatFilingFacts(result: FilingFactsResult): string {
  const { axes, breakdowns, dataset, document, facts, facts_total, next_offset } = result;
  const filing = [
    result.form && `${escapeMarkdownInline(result.form)}`,
    result.filing_date && `filed ${result.filing_date}`,
    `accession ${result.accession_number}`,
    `XBRL ${escapeMarkdownInline(document)}`,
  ];
  const { cik, company_name } = result;
  const name = company_name
    ? `**${escapeMarkdownInline(company_name)}** (CIK ${cik})`
    : `CIK ${cik}`;
  const lines = [`${name}: ${filing.filter(Boolean).join(', ')}`];
  if (result.other_documents) {
    lines.push(
      `Other instances, to pass as document: ${result.other_documents.map(escapeMarkdownInline).join(', ')}`,
    );
  }
  lines.push(
    `${facts.length} of ${facts_total} facts${next_offset === undefined ? '' : `; next_offset ${next_offset}`}`,
  );

  lines.push('');
  for (const [first, ...rest] of runsOfOneFigure(facts)) {
    const rows = [first, ...rest].map((fact) => {
      const where = fact.dimensions.length
        ? `, ${fact.dimensions.map(dimensionText).join('; ')}`
        : '';
      return `${valueText(fact)} | ${fact.row_type}${where}`;
    });
    if (rest.length === 0) lines.push(`- ${headingText(first)}: ${rows[0]}`);
    else lines.push(`- ${headingText(first)}`, ...rows.map((row) => `  - ${row}`));
  }

  if (breakdowns.length > 0) {
    lines.push('', '**Do the parts add up?**', '');
    for (const check of breakdowns) {
      const unit = escapeMarkdownInline(check.unit);
      const total =
        check.company_total === undefined
          ? 'no single company-wide value'
          : `company ${groupedDigits(check.company_total)} ${unit}`;
      lines.push(
        `- ${escapeMarkdownInline(`${check.taxonomy}:${check.tag}`)} on ${escapeMarkdownInline(check.axis)}, ${periodText(check)}: rows ${groupedDigits(check.rows_sum)} ${unit}, ${total} | ${check.result}`,
      );
    }
  }
  if (axes && axes.length > 0) {
    lines.push('', '**Axes**', '');
    for (const { axis, facts: count, label, members } of axes) {
      const name = label === undefined ? '' : ` (${escapeMarkdownInline(label)})`;
      lines.push(
        `- ${escapeMarkdownInline(axis)}${name}: ${counted(count, 'fact')}, ${counted(members, 'member')}`,
      );
    }
  }
  if (dataset) {
    lines.push(
      '',
      `Dataset: ${dataset.name} (${dataset.row_count} rows, expires ${dataset.expires_at}). Inspect it with secedgar_dataframe_describe, then query it with secedgar_dataframe_query.`,
    );
  }
  return lines.join('\n');
}
