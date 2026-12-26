/**
 * @fileoverview Cuts a filing's text into pages, and places a page and its snippets around a phrase.
 * @module services/edgar/text-page
 */

import type { PhraseOccurrence } from './find-phrase.js';

/** How far before an occurrence a `find` page may open: to its line's start, else a word's. */
const FIND_PAGE_LEAD_CHARS = 200;
/** Characters of document text an occurrence's `context` keeps on each side of the match. */
const OCCURRENCE_CONTEXT_CHARS = 40;
/**
 * The share of a page a line break may be looked for in, from its end. Over 53
 * filings at 50,000 characters a page, the last line starts within 3,900
 * characters of the cut, so a page gives up a few percent at most.
 */
const LINE_CUT_SHARE = 0.2;

/** One page of a document's text. */
export interface TextPage {
  /** Where the next page starts; absent on the last. */
  nextOffset?: number;
  text: string;
  totalLength: number;
  truncated: boolean;
}

/** Whether the character at `at` is whitespace as `\s` reads it; false past either end. */
function isSpaceAt(text: string, at: number): boolean {
  return /\s/.test(text.charAt(at));
}

/** Whether a code unit is the second half of a surrogate pair. */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Where a `find` page opens for an occurrence at `at` (#238): the start of the
 * occurrence's line when that is at most {@link FIND_PAGE_LEAD_CHARS} characters
 * earlier, else the first word starting within those characters, else the
 * occurrence itself. Reads at most that many characters back.
 */
export function findPageStart(text: string, at: number): number {
  const floor = Math.max(0, at - FIND_PAGE_LEAD_CHARS);
  const newline = text.slice(floor, at).lastIndexOf('\n');
  if (newline !== -1) return floor + newline + 1;
  return wordStart(text, floor, at);
}

/** The first word start from `from` up to `limit`, or `limit` when none starts before it. */
function wordStart(text: string, from: number, limit: number): number {
  for (let at = from; at < limit; at++) {
    if (!isSpaceAt(text, at) && (at === 0 || isSpaceAt(text, at - 1))) return at;
  }
  return limit;
}

/** The last word end from `from` down to `limit`, or `limit` when none ends after it. */
function wordEnd(text: string, from: number, limit: number): number {
  for (let at = from; at > limit; at--) {
    if (!isSpaceAt(text, at - 1) && (at === text.length || isSpaceAt(text, at))) return at;
  }
  return limit;
}

/**
 * An occurrence's `context`: the match and the whole words within
 * {@link OCCURRENCE_CONTEXT_CHARS} characters of it on each side, each whitespace
 * run shown as one space.
 */
export function occurrenceContext(text: string, { offset, end }: PhraseOccurrence): string {
  const start = wordStart(text, Math.max(0, offset - OCCURRENCE_CONTEXT_CHARS), offset);
  const stop = wordEnd(text, Math.min(text.length, end + OCCURRENCE_CONTEXT_CHARS), end);
  return text.slice(start, stop).replace(/\s+/g, ' ');
}

/**
 * The page of `full` that starts at `offset`, at most `limit` characters. A page
 * short of the document's end stops after its last line break, so no table row is
 * split from its label, when one falls in its last {@link LINE_CUT_SHARE}; else
 * before its last space; else at the limit. Pages joined in order give the text back.
 */
export function windowText(full: string, offset: number, limit: number): TextPage {
  const totalLength = full.length;
  const slice = full.slice(offset, offset + limit);
  if (offset + limit >= totalLength) return { text: slice, truncated: false, totalLength };
  const line = slice.lastIndexOf('\n') + 1;
  const nearEnd = line > slice.length * (1 - LINE_CUT_SHARE);
  let end = nearEnd ? line : Math.max(line, slice.lastIndexOf(' '));
  if (end <= 0) end = slice.length;
  if (isLowSurrogate(full.charCodeAt(offset + end))) end--;
  return { text: slice.slice(0, end), truncated: true, totalLength, nextOffset: offset + end };
}
