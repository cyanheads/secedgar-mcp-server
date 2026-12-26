/**
 * @fileoverview Finds a phrase in a filing's text, ignoring case, whitespace runs, and quote style,
 * and reports where it occurs by offsets into the text as written.
 * @module services/edgar/find-phrase
 */

/** One whitespace code point, as `\s` reads it — the run {@link foldForHeadingMatch} collapses. */
const WHITESPACE_CHAR_RE = /^\s$/u;

/**
 * The {@link foldForHeadingMatch} fold of one code point that is not
 * whitespace: a typographic quote becomes its ASCII counterpart, anything else
 * its lowercase form, which can be longer than the source (U+0130 lowercases to
 * two code units).
 */
function foldCodePoint(codePoint: number): string {
  if (codePoint === 0x2018 || codePoint === 0x2019) return "'";
  if (codePoint === 0x201c || codePoint === 0x201d) return '"';
  return String.fromCodePoint(codePoint).toLowerCase();
}

/**
 * Feed `text` through the {@link foldForHeadingMatch} fold one code point at a
 * time: each whitespace run as one space, every other code point as its folded
 * code units, each unit with the offset and end of the code point it came from.
 * Folding per code point is what lets every unit map back to a document offset,
 * since a lowercase form can be longer than its source.
 */
function foldEach(text: string, emit: (unit: number, offset: number, end: number) => void): void {
  let inSpace = false;
  for (let at = 0; at < text.length; ) {
    const code = text.charCodeAt(at);
    if (code < 0x80) {
      const space = code === 0x20 || (code >= 0x09 && code <= 0x0d);
      if (!space) emit(code >= 0x41 && code <= 0x5a ? code + 0x20 : code, at, at + 1);
      else if (!inSpace) emit(0x20, at, at + 1);
      inSpace = space;
      at++;
      continue;
    }
    const codePoint = text.codePointAt(at) ?? code;
    const end = at + (codePoint > 0xffff ? 2 : 1);
    const char = text.slice(at, end);
    if (WHITESPACE_CHAR_RE.test(char)) {
      if (!inSpace) emit(0x20, at, end);
      inSpace = true;
    } else {
      const folded = foldCodePoint(codePoint);
      for (let k = 0; k < folded.length; k++) emit(folded.charCodeAt(k), at, end);
      inSpace = false;
    }
    at = end;
  }
}

/** One occurrence {@link findPhrase} found, as offsets into the text: where it starts and where it ends. */
export interface PhraseOccurrence {
  end: number;
  offset: number;
}

/** What {@link findPhrase} found in a document. */
export interface PhraseMatches {
  /** Occurrences starting before the search start. */
  before: number;
  /** The first occurrences starting at or after the search start, in order, up to the limit. */
  listed: PhraseOccurrence[];
  /** Occurrences in the whole text. */
  total: number;
}

/**
 * Every occurrence of `phrase` in `text` under the {@link foldForHeadingMatch}
 * fold (#238) — case, whitespace runs, and quote style ignored, so a phrase
 * broken across a line or set with a non-breaking space matches — counted over
 * the whole text, with the first `limit` that start at or after `from` listed by
 * their document offsets. Substring matching; occurrences do not overlap.
 * `phrase` must hold something besides whitespace.
 *
 * Both operands fold one code point at a time ({@link foldEach}), and each
 * folded unit keeps the offset of the code point it came from, so a lowercase
 * form longer than its source (U+0130) shifts no later offset. One forward pass
 * of Knuth–Morris–Pratt over the folded units, holding the offsets of the last
 * `phrase`-length units in a ring: linear in the text, and memory bounded by
 * the phrase and `limit`, whatever the occurrence count.
 */
export function findPhrase(
  text: string,
  phrase: string,
  from: number,
  limit: number,
): PhraseMatches {
  const units: number[] = [];
  foldEach(phrase, (unit) => {
    if (unit !== 0x20 || (units.length > 0 && units[units.length - 1] !== 0x20)) units.push(unit);
  });
  if (units[units.length - 1] === 0x20) units.pop();
  const length = units.length;
  const fallback = new Int32Array(length);
  for (let i = 1, k = 0; i < length; i++) {
    while (k > 0 && units[i] !== units[k]) k = fallback[k - 1] ?? 0;
    if (units[i] === units[k]) k++;
    fallback[i] = k;
  }
  const starts = new Int32Array(length);
  const matches: PhraseMatches = { before: 0, listed: [], total: 0 };
  let seen = 0;
  let matched = 0;
  foldEach(text, (unit, offset, end) => {
    starts[seen++ % length] = offset;
    while (matched > 0 && unit !== units[matched]) matched = fallback[matched - 1] ?? 0;
    if (unit === units[matched]) matched++;
    if (matched < length) return;
    matched = 0;
    const start = starts[seen % length] ?? offset;
    matches.total++;
    if (start < from) matches.before++;
    else if (matches.listed.length < limit) matches.listed.push({ offset: start, end });
  });
  return matches;
}
