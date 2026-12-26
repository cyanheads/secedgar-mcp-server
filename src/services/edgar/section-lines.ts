/**
 * @fileoverview Finds the document line a caller's `section` names, for a subheading that heading
 * detection does not list.
 * @module services/edgar/section-lines
 */

import {
  followsMidSentence,
  headingKey,
  isWrappedProse,
  MAX_TITLE_CHARS,
  PAGE_SPAN,
  withoutSubItemLabel,
} from './filing-headings.js';
import { isTocRow, nextContentLine } from './toc-rows.js';

/**
 * Whether a prefix line runs on past a one-word needle into a longer Title Case
 * title — the next word opens on a capital in a line that is not all caps. One
 * word heads many unrelated titles: `business` reached "Business Combinations.",
 * "Business Seasonality and Product Introductions", and a cross-reference line
 * "Business Overview—Governmental regulations…" across the sampled filings. A
 * needle of two or more words is specific enough to keep its continuation
 * ("Human Capital" → "Human Capital Management"), and a suffix opening
 * lowercase ("as of June 30, 2026") or on punctuation ("(continued)",
 * "—Parent Company Only") continues the needle's own heading. `key` is the
 * line's {@link headingKey}, which starts with `needle` — for a labelled line,
 * the key and the line both past the label (#175); folding maps every whitespace
 * run to one space, so the needle is exactly the line's first word.
 */
function continuesIntoLongerTitle(line: string, key: string, needle: string): boolean {
  if (needle.includes(' ') || key.charAt(needle.length) !== ' ') return false;
  if (!/\p{Ll}/u.test(line)) return false;
  return /^\p{Lu}/u.test(line.trim().split(/\s+/)[1] ?? '');
}

/**
 * Whether a line whose key is `key` is a prefix-tier landing for `needle`: the
 * key starts with it at a word boundary, runs at most {@link MAX_TITLE_CHARS}
 * characters, and does not run on into a longer title.
 */
function startsWithTitle(line: string, key: string, needle: string): boolean {
  return (
    key.length <= MAX_TITLE_CHARS &&
    key.startsWith(needle) &&
    !/[\p{L}\p{N}]/u.test(key.charAt(needle.length)) &&
    !continuesIntoLongerTitle(line, key, needle)
  );
}

/** The longest row label: a figure row's own, or one {@link labelsTableRow} reads past. */
const MAX_ROW_LABEL_CHARS = 60;
/** A lone currency or nil cell, or a table row of them (#257). */
const NIL_CELLS_RE = /^[$€£\-–—](?:\t+[$€£\-–—])*$/;

/**
 * Whether a line is a table row's figure cells: a lone currency or nil cell
 * (`$`, `-`, `–`, `—`), or a line whose text after its last letter holds a
 * digit and — when the line has a letter — opens on a dotted leader, a tab, or
 * two or more spaces, behind a label of at most {@link MAX_ROW_LABEL_CHARS}
 * characters ("Product sales.......  $4,759", "$ 7,746    $ `7,835" with a
 * stray backtick in a 2004 cell). One space never sets figures off: "The
 * effective rate was 21%." is prose. Past the label bound the line is a whole
 * table set on one line (AMC Robotics' S-1 MD&A "Revenue" over "Three months
 * ended June 30,  2026  2025  $ Change …"), which a heading may sit over. A nil
 * cell is the only figure some rows print (Worthington Steel's "Goodwill" over
 * "-"). A table row ({@link formatTableRows}, #257) sets its figures off by a
 * tab and may print only nil cells, alone ("—→—") or behind its label
 * ("Goodwill→—→—"), and its fields after the label are figures when none holds
 * a letter and one a digit, whatever ends the label ("Basic (A/B)→$→18.00"). A
 * field with a letter keeps a row of years a column header ("Three months ended
 * June 30,→2026→2025→$ Change"), which a heading sits over. One backward pass to
 * the last letter.
 */
export function isFigureRow(line: string): boolean {
  const content = line.trim();
  if (NIL_CELLS_RE.test(content)) return true;
  const [label = '', ...cells] = content.split('\t');
  if (
    label.length <= MAX_ROW_LABEL_CHARS &&
    cells.some((cell) => /\d/.test(cell)) &&
    cells.every((cell) => !/\p{L}/u.test(cell))
  ) {
    return true;
  }
  let lastLetter = content.length - 1;
  while (lastLetter >= 0 && !/\p{L}/u.test(content.charAt(lastLetter))) lastLetter--;
  const tail = content.slice(lastLetter + 1);
  if (lastLetter < MAX_ROW_LABEL_CHARS && tail.startsWith('\t') && NIL_CELLS_RE.test(tail.trim())) {
    return true;
  }
  if (!/\d/.test(tail)) return false;
  if (lastLetter === -1) return true;
  return lastLetter < MAX_ROW_LABEL_CHARS && /^(?:\.{2,}|[^\S\n]{2,}|\t)/.test(tail);
}

/**
 * Whether the line whose newline ends just before `after` labels a table row
 * (#184): the next line with content, spacer lines passed over, is a figure row
 * ({@link isFigureRow}), or is a label — at most {@link MAX_ROW_LABEL_CHARS}
 * characters, opening uppercase, ending on no `.`, `:`, `;`, or `,`, closing
 * quotes and brackets passed over ("See “Item 18. Financial Statements.”") —
 * whose next line with content is one (Microsoft's 2004 segment table: "Revenue"
 * / "Client" / "$ 9,350 …"). Reads at most two content lines.
 */
function labelsTableRow(text: string, after: number): boolean {
  const next = nextContentLine(text, after);
  if (next === undefined) return false;
  if (isFigureRow(next.line)) return true;
  const label = next.line.trim();
  if (
    label.length > MAX_ROW_LABEL_CHARS ||
    !/^\p{Lu}/u.test(label) ||
    /[.:;,]["'”’)\]]*$/.test(label)
  ) {
    return false;
  }
  const below = nextContentLine(text, next.end);
  return below !== undefined && isFigureRow(below.line);
}

/**
 * Whether a line whose label equals a `section` value labels a table row: its
 * own later fields are figures, read with a tab as the cell separator
 * (`content` a table row whose first tab is at `tab`, #257: "Revenue→→$→9,350"),
 * or {@link labelsTableRow} reads figures on the lines below it.
 */
function labelsRow(text: string, content: string, tab: number, after: number): boolean {
  return (tab !== -1 && isFigureRow(content.slice(tab))) || labelsTableRow(text, after);
}

/**
 * Whether the fields after a table row's label (`later`, from its first tab)
 * are column headers (#257): two or more fields with text, each a header cell
 * ({@link isColumnHeaderCell}). JPMorgan Chase's DEF 14A (0000019617-26-000096)
 * prints its voting table's header as "Proposal→Voting options→Vote
 * requirement→Effect of abstentions1→…", and as an equal line its first cell
 * took `proposal` from the proposal lines before it. A row with one later field
 * keeps its equal-line reading: a side heading beside its text ("Competition→We
 * face intense competition…") or a two-column row ("Proposal→Recommendation of
 * the Board", Apple's DEF 14A). One pass over the row's fields.
 */
function isColumnHeaderRow(later: string): boolean {
  let cells = 0;
  for (const field of later.split('\t')) {
    const cell = field.trim();
    if (cell.length === 0) continue;
    if (!isColumnHeaderCell(cell)) return false;
    cells++;
  }
  return cells >= 2;
}

/**
 * Whether a trimmed table cell reads as a column header: at most
 * {@link MAX_ROW_LABEL_CHARS} characters, ending on no period (closing quotes
 * and brackets passed over), holding a letter and no digit before its last
 * letter — a footnote mark after it is passed ("Effect of abstentions1"). A
 * sentence, a longer cell, or a figure with its unit ("$193.5 billion (1)",
 * NVIDIA's DEF 14A 0001045810-26-000036) is not one.
 */
function isColumnHeaderCell(cell: string): boolean {
  if (cell.length > MAX_ROW_LABEL_CHARS || /\.["'”’)\]]*$/.test(cell)) return false;
  let lastLetter = cell.length - 1;
  while (lastLetter >= 0 && !/\p{L}/u.test(cell.charAt(lastLetter))) lastLetter--;
  return lastLetter !== -1 && !/\d/.test(cell.slice(0, lastLetter));
}

/**
 * Whether a later field of a table row (`later`, from its first tab) opens on
 * `needle` with a figure after it, so the row ranks as a line starting with the
 * value (#257). JPMorgan Chase's DEF 14A (0000019617-26-000096) prints its
 * highlights as label-and-figure cells, "Revenue $182.4B Reported→…→Net income
 * $57.0B→…" over "$185.6B Managed1,2→…→Earnings per share (“EPS”) $20.02→…":
 * read by its first field alone, `net income` passed the firm-wide row for a
 * segment's and `earnings per share` landed nowhere. A field opening lowercase
 * is prose, a field equal to the value is a label cell, and a field with no
 * digit past the value is a label, not a figure ("Human capital management" in
 * a skills matrix). One pass over the row's fields.
 */
function laterFieldLabelsFigure(later: string, needle: string): boolean {
  for (const field of later.split('\t')) {
    const cell = field.trim();
    if (/^\p{Ll}/u.test(cell)) continue;
    const key = headingKey(cell);
    if (
      key !== needle &&
      startsWithTitle(cell, key, needle) &&
      /\d/.test(key.slice(needle.length))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * A page reference alone on its line, parenthesized, in any case: "(page 34)",
 * "(See page 126)", "(pages 34 and 35)", "(pages 34-36, 40)", "(page A-1)", a
 * period after it optional. A merger proxy's summary prints one under each
 * entry's title (#275). Each separator opens on a comma or `and`, so a
 * whitespace run backtracks one character at a time; anchored, so linear.
 */
const PAGE_REFERENCE_LINE_RE = new RegExp(
  String.raw`^[^\S\n]*\((?:see[^\S\n]+)?pages?[^\S\n]+${PAGE_SPAN}(?:[^\S\n]*(?:,[^\S\n]*(?:and[^\S\n]+)?|and[^\S\n]+)${PAGE_SPAN})*\)\.?[^\S\n]*$`,
  'i',
);

/** A document line `section` names: where it starts, and the tier it ranks in. */
export interface SectionLine {
  /**
   * True for a line equal to the needle that labels no table row and heads no
   * table's columns, a summary entry over its page reference included (#275);
   * false for a table-row label or column-header row equal to the needle, or a
   * line that only starts with it — the three `section` ranks after every
   * heading containing the value (#184, #257).
   */
  equal: boolean;
  offset: number;
}

/**
 * The document line `section` names — a mixed-case subheading ("Liquidity and
 * Capital Resources") that {@link detectHeadings} never lists (#166). Lines
 * compare by {@link headingKey} on both sides, in four tiers:
 * 1. A line equal to the needle that labels no table row and heads no table's
 *    columns. A summary entry — an equal line whose next line with content is a
 *    page reference ({@link PAGE_REFERENCE_LINE_RE}) — lands only when no other
 *    line of this tier does (#275): ADT's DEFM14A (0001628280-26-076564) prints
 *    "Background of the Merger" over "(page 34)" and a one-sentence pointer, and
 *    as the first equal line it took the value from the section at 145951. Its
 *    link is not followed, since some filing agents link a page reference to the
 *    top of the printed page rather than the section.
 * 2. Only when tier 1 finds none: an equal line that labels a table row
 *    ({@link labelsTableRow}, #184). Every line equal to `revenue` in
 *    Microsoft's 2004 10-K labels one (the selected-data row, a segment table's
 *    label over a client label over figures), and as an equal line one took the
 *    value from the MD&A heading containing it; demoted rather than skipped, the
 *    income-statement "Total revenue" row still answers `total revenue`.
 * 3. Only when neither finds one: a line that starts with the needle at a word
 *    boundary and runs at most {@link MAX_TITLE_CHARS} characters — a heading
 *    with a date suffix ("Consolidated Schedule of Investments as of June 30,
 *    2026") — unless it runs on into a longer title
 *    ({@link continuesIntoLongerTitle}). Equality goes first because the prefix
 *    tier alone would take a bullet such as "Competition among vendors…" ahead
 *    of the "Competition" heading. A table row whose later field opens on the
 *    needle and a figure ranks here too, landing at the row's start
 *    ({@link laterFieldLabelsFigure}, #257).
 * 4. Only when none of those finds one: an equal line that heads a table's
 *    columns and labels no row ({@link isColumnHeaderRow}, #257). JPMorgan
 *    Chase's DEF 14A voting-table header "Proposal→Voting options→…" took
 *    `proposal` from its "PROPOSAL 1:" lines; a figure-row label ranks ahead of
 *    a prefix line (#184), so the header goes after it. Demoted rather than
 *    skipped, a header that is the value's only line still lands.
 *
 * The result says which tier hit, because `section` ranks them apart (#177): a
 * tier-1 line (`equal: true`) ahead of a heading that only contains the value,
 * a row label, prefix line, or column header (`equal: false`) after every
 * heading. One pass yields all four, so a caller needing each pays for one scan.
 *
 * Every tier also compares the line's key with a leading 20-F sub-item label
 * removed ({@link withoutSubItemLabel}, #175), so `risk factors` reaches "3D.
 * RISK FACTORS"; the longer-title test then judges the line after its label
 * ("B. Business Overview" keeps `business` out). The needle is never stripped,
 * so a labelled value still matches its own line. The landing is the line's
 * first character, label included.
 *
 * In every tier a line is skipped when it opens on a lowercase letter (a
 * wrapped sentence or bullet: "competition in our market…", a lone "business."
 * ending a wrapped paragraph), sits under a line ending mid-sentence or opens on
 * an unpunctuated Item marker followed by a lowercase word (a wrapped
 * cross-reference, the guards heading detection applies: "…in Part II,\nItem 8
 * on this Form 10-K…"), or is a TOC row ({@link isTocRow}). The first remaining
 * line of the best tier wins; its offset is the line's first non-blank
 * character. One forward pass over the text, the row-label test reading at most
 * two content lines past an equal line and the summary-entry test one; a line
 * too short to key as the needle is never folded.
 */
export function matchSectionLine(text: string, section: string): SectionLine | undefined {
  const needle = headingKey(section);
  if (needle.length === 0) return;
  let summaryHit: number | undefined;
  let labelHit: number | undefined;
  let prefixHit: number | undefined;
  let headerHit: number | undefined;
  for (let start = 0; start <= text.length; ) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end);
    const lineStart = start;
    start = end + 1;
    // The key of a line whose marker runs into its title gains a space (#180).
    if (line.length + 1 < needle.length) continue;
    const content = line.trimStart();
    // A table row (#257) is compared by its first field with text, its label.
    const tab = content.indexOf('\t');
    const label = tab === -1 ? line : content.slice(0, tab);
    const key = headingKey(label);
    const unlabelled = withoutSubItemLabel(key);
    const equal = key === needle || unlabelled === needle;
    if (
      !equal &&
      (prefixHit !== undefined ||
        !(
          startsWithTitle(label, key, needle) ||
          (unlabelled !== undefined &&
            startsWithTitle(label.trimStart().replace(/^\S+\s+/, ''), unlabelled, needle)) ||
          (tab !== -1 && laterFieldLabelsFigure(content.slice(tab), needle))
        ))
    ) {
      continue;
    }
    if (/^\p{Ll}/u.test(content)) continue;
    if (followsMidSentence(text, lineStart) || isWrappedProse(text, lineStart, content)) continue;
    if (isTocRow(text, line, start)) continue;
    const offset = lineStart + line.length - content.length;
    if (!equal) prefixHit = offset;
    else if (PAGE_REFERENCE_LINE_RE.test(nextContentLine(text, start)?.line ?? '')) {
      summaryHit ??= offset;
    } else if (labelsRow(text, content, tab, start)) labelHit ??= offset;
    else if (tab !== -1 && isColumnHeaderRow(content.slice(tab))) headerHit ??= offset;
    else return { equal, offset };
  }
  if (summaryHit !== undefined) return { equal: true, offset: summaryHit };
  const fallback = labelHit ?? prefixHit ?? headerHit;
  return fallback === undefined ? undefined : { equal: false, offset: fallback };
}
