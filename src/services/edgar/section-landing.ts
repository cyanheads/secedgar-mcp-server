/**
 * @fileoverview Decides where a caller's `section` opens in a filing: at a detected heading, at a
 * financial statement, or at a line of the document.
 * @module services/edgar/section-landing
 */

import {
  type FilingHeading,
  foldForHeadingMatch,
  headingKey,
  isStructuralHeading,
  MARKER_TITLE_RE,
  printedHeadingKey,
  spaceRunInMarker,
  withoutSubItemLabel,
} from './filing-headings.js';
import type { InDocumentLink } from './link-markers.js';
import { matchSectionLine } from './section-lines.js';
import { findStatement } from './statement-titles.js';
import { isTocHeading, linkedSectionStart } from './toc-rows.js';

/**
 * A heading or `section` value folded for {@link sectionMatchRank}: Unicode
 * whitespace runs, dashes and typographic quotes folded on both operands, so a heading
 * re-sent from a rendered outline still matches the bytes it came from (#106),
 * with a space read in where a marker runs straight into its title
 * ({@link spaceRunInMarker}, #180) before the fold lowercases the capital that
 * marks it.
 */
function foldForSectionMatch(value: string): string {
  return foldForHeadingMatch(spaceRunInMarker(value));
}

/**
 * How a folded `section` needle matches a folded heading: 0 for a substring
 * match, 1 for a match only where a needle ending in a digit runs on into a
 * letter, undefined for none. Rank 0 is falsy, so a caller tests for undefined.
 *
 * A needle ending in a number never continues into a longer one. A trailing
 * digit never runs on into another digit — `item 1` matches `Item 1.` and `Item
 * 1A`, never `Item 12`. Plain-text outlines keep their TOC rows (they are worded
 * differently from the body heading, so dedup leaves them), and a TOC row for
 * Item 10–16 precedes the body Item 1, so a bare substring test landed `item 1`
 * on the wrong Item (#136). A trailing roman numeral (`part i`, a word of `i`,
 * `v`, and `x`) ends at a space, punctuation, or the heading's end, so `part i`
 * never matches `PART II`, `PART III`, or `PART IV` — a 10-Q printing Part I only
 * in its table of contents otherwise landed `part i` on its body `PART II -
 * OTHER INFORMATION`.
 *
 * A digit running on into a letter ranks 1, after every match where the number
 * ends: `item 9` takes Item 9 ahead of Items 9A–9C, and `item 7` Item 7 ahead of
 * Item 7A. Intel's 10-K (0000050863-26-000011) prints Item 9 only on a
 * cross-reference index row, and `item 9` landed on its Item 9C row (#257).
 *
 * Every occurrence is checked and the best kept, not just the first ("ITEM 1A
 * AND ITEM 1" ranks 0 for `item 1`). Both operands arrive folded with a run-in
 * marker spaced ({@link foldForSectionMatch}), so the numeral of "Part
 * IFinancial Information" ends where heading detection ends it (#180).
 */
function sectionMatchRank(heading: string, needle: string): 0 | 1 | undefined {
  const endsInDigit = /\d$/.test(needle);
  if (!endsInDigit && !/(?:^|\s)[ivx]{1,4}$/.test(needle)) {
    return heading.includes(needle) ? 0 : undefined;
  }
  let rank: 1 | undefined;
  for (let at = heading.indexOf(needle); at !== -1; at = heading.indexOf(needle, at)) {
    at += needle.length;
    const next = heading.charAt(at);
    if (!/[\p{L}\p{N}]/u.test(next)) return 0;
    if (endsInDigit && !/\d/.test(next)) rank = 1;
  }
  return rank;
}

/**
 * Whether an Item or Part heading's title — the text after its marker — opens on
 * the keyed value `key`, which ends where no letter or digit follows: "Item 15.
 * Exhibits and Financial Statement Schedules" opens on `exhibits`; "Item 16. Form
 * 10-K Summary" does not open on `summary`, and no title opens on a marker value
 * (`item 6`).
 */
function titleOpensOn(heading: FilingHeading, key: string): boolean {
  const title = MARKER_TITLE_RE.exec(headingKey(heading.heading))?.[2];
  return title?.startsWith(key) === true && !/[\p{L}\p{N}]/u.test(title.charAt(key.length));
}

/** A filing document's text, with the headings and links found in it. */
export interface SectionedText {
  headings: FilingHeading[];
  links: readonly InDocumentLink[];
  text: string;
}

/**
 * Where `section` lands, and on what: a detected heading, or the section its
 * table-of-contents row links to (#239); a financial statement, by its printed
 * title ({@link findStatement}); or a document line. `line` is a line no heading
 * tier supplied; `line-over-heading` is an equal line that outranked a heading
 * merely containing the value; `line-over-toc` is a line that a table-of-contents
 * row pointing at its section gave way to (#257). The notice words each apart.
 */
export interface SectionLanding {
  offset: number;
  /** What the value was read as, when the document prints it no closer: "Item 7", "Item 1A of Part II". */
  readAs?: string;
  source: 'heading' | 'line' | 'line-over-heading' | 'line-over-toc' | 'statement';
  /** The statement's title as printed, on a `statement` landing. */
  title?: string;
}

/** The ways callers shorten the name of the MD&A, which a filing prints in full, folded. */
const MDA_RE = /^(?:md ?& ?a|mda|managements? discussion)\b/;

/**
 * A folded value that opens on an Item number, a Part before it or not, however the
 * two and the rest are punctuated: "part ii, item 1a", "item1a", "item 1(a)", "item 7
 * md&a", but not "item 5.0", which is no Item's number. Captures the Part's numeral,
 * the number, and its letter, in parentheses or not.
 */
const ITEM_VALUE_RE =
  /^(?:part ([ivx]{1,4})[^\p{L}\p{N}]*)?item ?(\d{1,2}(?:\.\d{2})?)(?: ?(?:([a-z])|\(([a-z])\)))?(?![\p{L}\p{N}]|\.\d)/u;

/**
 * Where `section` lands in a filing. The value is taken as given ({@link landValue}),
 * the short names of the MD&A spelled out first. One that lands nowhere but names an
 * Item lands on that Item: a 10-Q numbers its Items from 1 in each Part, so naming the
 * Part is how a caller tells its two Item 1s apart, and no heading prints the two
 * together. `readAs` then says so.
 */
export function resolveSection(
  document: SectionedText,
  section: string,
  proxy: boolean,
): SectionLanding | undefined {
  const folded = foldForHeadingMatch(section);
  const landing =
    (MDA_RE.test(folded) ? landValue(document, "management's discussion", proxy) : undefined) ??
    landValue(document, section, proxy);
  if (landing) return landing;
  const [, part, number, letter, paragraph] = ITEM_VALUE_RE.exec(folded) ?? [];
  if (number === undefined) return;
  // "Item 1(a)" is Item 1A of a 10-K, and paragraph (a) of Item 1 on a form with no Item 1A.
  const codes = paragraph ? [`${number}${paragraph}`, number] : [`${number}${letter ?? ''}`];
  const markers = part === undefined ? [] : printedMarkers(document);
  const scope = part === undefined ? undefined : withinPart(document, markers, part);
  for (const code of codes) {
    // With no heading to open the Part, only an Item numbered once is certain to be the one meant.
    const numbered = markers.filter(({ marker }) => marker === `item ${code}`);
    if (scope === undefined && numbered.length > 1) continue;
    const found = landValue(scope?.document ?? document, `item ${code}`, proxy);
    if (found && found.offset >= (scope?.from ?? 0)) {
      const item = `Item ${code.toUpperCase()}`;
      return { ...found, readAs: scope ? `${item} of Part ${part?.toUpperCase()}` : item };
    }
  }
  return;
}

/** The marker a heading opens on, keyed ("item 1a", "part ii"), and where it is printed. */
interface PrintedMarker {
  heading: FilingHeading;
  marker: string;
}

/** The Item or Part marker of every heading that opens on one. */
function printedMarkers({ headings }: SectionedText): PrintedMarker[] {
  return headings.flatMap((heading) => {
    const marker = MARKER_TITLE_RE.exec(headingKey(heading.heading))?.[1];
    return marker === undefined ? [] : [{ heading, marker }];
  });
}

/**
 * The document cut to one Part, which runs from `from`, the last heading for that numeral
 * that is no table-of-contents row, to the next Part's. The text before the Part stays,
 * since every offset counts from it. Undefined when no heading opens the Part.
 */
function withinPart(
  { headings, links, text }: SectionedText,
  markers: PrintedMarker[],
  numeral: string,
): { document: SectionedText; from: number } | undefined {
  const parts = markers.filter(
    ({ heading, marker }) => marker.startsWith('part ') && !isTocHeading(text, heading),
  );
  const from = parts.findLast(({ marker }) => marker === `part ${numeral}`)?.heading.offset;
  if (from === undefined) return;
  const end = parts.find(({ heading }) => heading.offset > from)?.heading.offset ?? text.length;
  return {
    document: {
      headings: headings.filter(({ offset }) => offset >= from && offset < end),
      links,
      text: text.slice(0, end),
    },
    from,
  };
}

/**
 * Where `section` lands, over every detected heading (#169) and the document's
 * own lines (#166), in five tiers — first hit wins (#177):
 * 1. Exact — the first heading whose {@link headingKey} equals the needle's, or
 *    whose title after its Item/Part marker does; failing that, the first equal
 *    once a leading 20-F sub-item label is removed ("D. RISK FACTORS", #175), so
 *    an earlier "A. RISK FACTORS" never takes "risk factors" from "Item 1A. Risk
 *    Factors". The needle is compared as given. A bare marker ("ITEM 1.", "Part
 *    II") has no title and is never a candidate here. This tier keeps "risk
 *    factors" on "Item 1A. Risk Factors." when an earlier all-caps heading
 *    merely contains the words. A TOC row equal to the value that links nowhere
 *    gives way to an equal line: Intel's index prints "Item 1A.→Risk Factors→Pages
 *    37-51", and its body "Risk Factors" in mixed case.
 *
 *    A value that names a financial statement then lands on the statement
 *    ({@link findStatement}), since filers title one statement many ways and
 *    print its name all over their notes.
 * 2. The first Item or Part heading that contains the value
 *    ({@link sectionMatchRank}): a value inside an Item title names that Item
 *    ("compensation" → "Item 11. Executive Compensation"), where a line equal to
 *    it is often a table-row label. A TOC row here whose title opens on the
 *    value ({@link titleOpensOn}) points at a section printed under a line, so
 *    it gives way to tiers 3–5 and lands only when no line matches the value
 *    (#257): Intel's 10-K (0000050863-26-000011) prints its Items only on a
 *    cross-reference index, and its "Item 15. Exhibits and Financial Statement
 *    Schedules" row took `exhibits` from the body's "Exhibits" line. A marker
 *    value (`item 6`) opens no title, so a TOC row still takes it (#174).
 * 3. A document line equal to the value ({@link matchSectionLine}) that labels
 *    no table row.
 * 4. The first other heading that contains the value. One that merely holds the
 *    word ("NOTE 3. BUSINESS COMBINATIONS" for "business", "COST OF REVENUES"
 *    for "revenue") ranks after a line printing the value alone.
 * 5. A document line equal to the value that labels a table row, else one
 *    starting with the value, else a table's column-header row whose first cell
 *    equals it (#257). A row label ranks after every heading containing the
 *    value (#184): every line equal to `revenue` in Microsoft's 2004 10-K labels
 *    a row, and in tier 3 one took the value from its MD&A heading.
 *
 * Inside each heading tier, a heading on a table-of-contents row
 * ({@link isTocHeading}) ranks after every body heading of the tier, and lands
 * only when it is the tier's one match (#174) — in tier 1, after the labelled
 * body headings too, so a TOC row equal as printed never outranks a body "D.
 * RISK FACTORS". TOC rows that survive dedup — a bare marker over its title and
 * page cells, a row worded apart from its body heading — otherwise came first
 * by offset and took every `item N` in a 20-F whose TOC prints one cell per
 * line. They are not pushed behind the line tiers: a body heading over a page
 * number reads as a TOC row too, and behind the line tiers CCC's `item 6` left
 * its body "Item 6. Reserved." for a bare TOC marker line. The line tiers skip
 * TOC rows already. In tiers 2 and 4 the match rank goes first: a value's number
 * ending (`item 9` in "Item 9.") ahead of one running on into a letter ("Item
 * 9A"), so the order is exact body, exact TOC, letter body, letter TOC.
 *
 * The line tiers share one pass over the text, run only when tiers 1 and 2 miss
 * or tier 2's match is a TOC row that gives way.
 *
 * A proxy statement (`proxy`) keeps tier 1, then every heading containing the
 * value, then the line tiers: its ITEM headings are ballot proposals, not the
 * Regulation S-K item taxonomy, and its lines equal to a value are mostly table
 * cells. Tiers 2–4 there took Goldman Sachs' DEF 14A `compensation` from the
 * CD&A to "ITEM 2. … SAY ON PAY" 151,000 characters on, and `summary` from
 * "EXECUTIVE SUMMARY" to a Pay versus Performance column header.
 */
function landValue(
  { headings, links, text }: SectionedText,
  section: string,
  proxy: boolean,
): SectionLanding | undefined {
  /**
   * The earliest heading in the lowest slot: `rank` gives each heading's match
   * rank (0, then 1; undefined is no match), and `slot` places a match by its
   * rank and whether it sits on a TOC row — read for matches only.
   */
  const best = (
    rank: (h: FilingHeading) => 0 | 1 | undefined,
    slot: (rank: 0 | 1, toc: 0 | 1) => number,
  ): FilingHeading | undefined => {
    const earliest: Array<FilingHeading | undefined> = [];
    for (const h of headings) {
      const r = rank(h);
      if (r === undefined) continue;
      const s =
        2 * slot(r, isTocHeading(text, h) ? 1 : 0) +
        (printedNeedle && !printedHeadingKey(h.heading).includes(printedNeedle) ? 1 : 0);
      if (s === 0) return h;
      earliest[s] ??= h;
    }
    return earliest.find((h) => h !== undefined);
  };
  // Resolve a tie within a tier by the spelling copied from the outline.
  const exactNeedle = headingKey(section);
  const printedNeedle = exactNeedle.includes('-') ? printedHeadingKey(section) : undefined;
  // Tier 1: every body heading ahead of every TOC row, then the equal ahead of the labelled.
  const exact = best(
    (h) => {
      const key = headingKey(h.heading);
      const title = MARKER_TITLE_RE.exec(key)?.[2];
      if (title === '') return;
      if (key === exactNeedle || title === exactNeedle) return 0;
      const labelled = [key, title].some(
        (k) => k !== undefined && withoutSubItemLabel(k) === exactNeedle,
      );
      return labelled ? 1 : undefined;
    },
    (r, toc) => r + 2 * toc,
  );
  /** On a heading, or where its table-of-contents row links to (#239). */
  const onHeading = (heading: FilingHeading): SectionLanding => ({
    offset: linkedSectionStart(text, heading, links) ?? heading.offset,
    source: 'heading',
  });
  if (exact) {
    const landing = onHeading(exact);
    if (landing.offset !== exact.offset || !isTocHeading(text, exact)) return landing;
    const line = matchSectionLine(text, section);
    return line?.equal ? { offset: line.offset, source: 'line-over-toc' } : landing;
  }
  const statement = findStatement(text, section);
  if (statement) return { ...statement, source: 'statement' };
  const needle = foldForSectionMatch(section);
  /** The first heading `keep` accepts that contains the value, ranked as tiers 2 and 4 rank. */
  const firstContaining = (keep: (h: FilingHeading) => boolean) =>
    best(
      (h) => (keep(h) ? sectionMatchRank(foldForSectionMatch(h.heading), needle) : undefined),
      (r, toc) => 2 * r + toc,
    );
  if (proxy) {
    const heading = firstContaining(() => true);
    if (heading) return onHeading(heading);
    const line = matchSectionLine(text, section);
    return line ? { offset: line.offset, source: 'line' } : undefined;
  }
  const itemOrPart = firstContaining(isStructuralHeading);
  const pointer =
    itemOrPart !== undefined &&
    titleOpensOn(itemOrPart, exactNeedle) &&
    isTocHeading(text, itemOrPart);
  if (itemOrPart && !pointer) return onHeading(itemOrPart);
  const line = matchSectionLine(text, section);
  if (itemOrPart && !line) return onHeading(itemOrPart);
  const other = firstContaining((h) => !isStructuralHeading(h));
  const lineSource = itemOrPart ? 'line-over-toc' : 'line';
  if (line?.equal) return { offset: line.offset, source: other ? 'line-over-heading' : lineSource };
  if (other) return onHeading(other);
  if (line) return { offset: line.offset, source: lineSource };
  return;
}
