/**
 * @fileoverview The inputs that name one filing, as every tool that opens one by accession number
 * takes them.
 * @module mcp-server/tools/filing-inputs
 */

import { z } from '@cyanheads/mcp-ts-core';

/** `accession_number`, in either format; {@link normalizeAccessionNumber} reads it. */
export const accessionNumberField = z
  .string()
  .regex(
    /^(?:\d{10}-\d{2}-\d{6}|\d{18})$/,
    'Expected dash format (0000320193-23-000106) or 18-digit no-dash format (000032019323000106)',
  )
  .describe(
    'Filing accession number in either format: "0000320193-23-000106" (dashes) or "000032019323000106" (no dashes). Obtained from secedgar_company_search or secedgar_search_filings results.',
  );

/** A filer's CIK as digits, padded or not; each tool describes what leaving it out costs. */
export const filerCik = z.string().regex(/^\d{1,10}$/, 'Expected a CIK of 1-10 digits');

/**
 * Normalize a schema-validated accession number to dash format (0000320193-23-000106).
 * Input shape is guaranteed by {@link accessionNumberField}: dash format or 18-digit no-dash.
 */
export function normalizeAccessionNumber(input: string): string {
  if (input.includes('-')) return input;
  return `${input.slice(0, 10)}-${input.slice(10, 12)}-${input.slice(12)}`;
}
