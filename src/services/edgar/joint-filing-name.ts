/**
 * @fileoverview Joint report names shared by frame reconciliation and index generation.
 * @module services/edgar/joint-filing-name
 */
import {
  foldNamePunctuation,
  normalizeCompanySuffix,
  withoutTrailingTag,
} from './company-names.js';

/** Ignore registry tags, punctuation and interchangeable legal suffixes. */
export function jointFilingName(name: string): string {
  return normalizeCompanySuffix(foldNamePunctuation(withoutTrailingTag(name.toLowerCase())));
}
