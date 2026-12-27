/**
 * @fileoverview The Form 4 footnotes the trade rules read, by the field that cites them: who holds
 * the shares, and what the price means.
 * @module services/edgar/form4-footnotes
 */

import type { FootnoteRef } from './ownership-parser.js';

/** Fields whose footnotes say who holds a row's shares, mostly under a nature of "See footnote". */
export const HOLDER_FOOTNOTE_FIELDS: ReadonlySet<string> = new Set([
  'ownership_nature',
  'ownership_type',
  'shares_owned_after',
  'shares_traded',
  'security_title',
]);

/** Fields whose footnotes say what a row's price is. */
export const PRICE_FOOTNOTE_FIELDS: ReadonlySet<string> = new Set(['price_per_share']);

/** The text of each footnote a row's `fields` cite, once, in citation order; `texts` are its filing's by id. */
export function citedTexts(
  refs: readonly FootnoteRef[] | undefined,
  texts: ReadonlyMap<string, string> | undefined,
  fields: ReadonlySet<string>,
): string[] {
  const ids = new Set(refs?.filter((ref) => fields.has(ref.field)).map((ref) => ref.id));
  return [...ids].flatMap((id) => texts?.get(id) ?? []);
}
