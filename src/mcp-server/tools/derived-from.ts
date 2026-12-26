/**
 * @fileoverview How the XBRL tools show a derived quarter: the `derived_from` output field,
 * its text line, and its dataframe columns. All three return the same rows, so a computed
 * value is marked the same way wherever it is read.
 * @module mcp-server/tools/derived-from
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { DerivedFrom, DurationFact } from '@/services/edgar/unframed-quarters.js';

/** `derived_from`: present only on a value no filing states. */
export const derivedFromField = z
  .array(
    z
      .object({
        value: z.number().describe('Reported value.'),
        start: z.string().describe('Its period start (YYYY-MM-DD).'),
        end: z.string().describe('Its period end (YYYY-MM-DD).'),
        accession_number: z.string().describe('Its filing.'),
      })
      .describe('One reported duration.'),
  )
  .optional()
  .describe(
    'Set only when no filing states the value: the first reported duration less the second (fiscal Q4 is the year less nine months). Rounding can put it a unit or two off the earnings release.',
  );

export type DerivedFromOutput = z.infer<typeof derivedFromField>;

const reported = ({ accn, end, start, val }: DurationFact) => ({
  value: val,
  start,
  end,
  accession_number: accn,
});

/** The field to spread into a row: nothing for a reported value. */
export function derivedFromOf(row: { derivedFrom?: DerivedFrom }): {
  derived_from?: NonNullable<DerivedFromOutput>;
} {
  const from = row.derivedFrom;
  return from ? { derived_from: [reported(from.longer), reported(from.shorter)] } : {};
}

/** ` | derived, not reported: A (dates) [accession] − B (dates) [accession]`; empty for a reported value. */
export function derivedFromText(
  from: DerivedFromOutput,
  amount: (value: number) => string = String,
): string {
  if (!from) return '';
  const parts = from.map(
    ({ accession_number, end, start, value }) =>
      `${amount(value)} (${start} → ${end}) [${accession_number}]`,
  );
  return ` | derived, not reported: ${parts.join(' − ')}`;
}

/** A row's dataframe columns; `derived` is set on every row, so SQL can leave computed values out. */
export function derivedFromColumns(from: DerivedFromOutput) {
  const [longer, shorter] = from ?? [];
  return {
    derived: from !== undefined,
    derived_from_value: longer?.value ?? null,
    derived_from_start: longer?.start ?? null,
    derived_from_end: longer?.end ?? null,
    derived_from_accession: longer?.accession_number ?? null,
    derived_less_value: shorter?.value ?? null,
    derived_less_start: shorter?.start ?? null,
    derived_less_end: shorter?.end ?? null,
    derived_less_accession: shorter?.accession_number ?? null,
  };
}

/** Column types for a table with no derived row, whose number columns would otherwise be text. */
export const DERIVED_COLUMN_TYPES = {
  derived_from_value: 'BIGINT',
  derived_less_value: 'BIGINT',
} as const;
