/**
 * @fileoverview Picks and prints the outline of a filing: its headings, cut to what a page can carry.
 * @module services/edgar/filing-outline
 */

import {
  type FilingHeading,
  headingKey,
  isStructuralHeading,
  MARKER_TITLE_RE,
} from './filing-headings.js';

/** Most headings an outline renders, on the first page and in a section_not_found message. */
const OUTLINE_MAX_ENTRIES = 50;
/**
 * The Item and Part headings an outline keeps. Past {@link OUTLINE_MAX_ENTRIES}
 * of them, each bare marker that a later titled heading for the same Item or
 * Part repeats is left out — the table-of-contents copy of a body heading. A
 * 20-F whose TOC renders every Item as a bare marker (31 of them in DRDGOLD's
 * FY2026 20-F) otherwise filled the cut with TOC copies and pushed the body's
 * Items 16A–19 out. A bare marker no titled heading repeats stays.
 */
function outlineStructuralHeadings(headings: FilingHeading[]): FilingHeading[] {
  const structural = headings.filter(isStructuralHeading);
  if (structural.length <= OUTLINE_MAX_ENTRIES) return structural;
  const titledLater = new Set<string>();
  const kept: FilingHeading[] = [];
  for (const h of [...structural].reverse()) {
    const [, marker, title] = MARKER_TITLE_RE.exec(headingKey(h.heading)) ?? [];
    if (marker !== undefined && title === '' && titledLater.has(marker)) continue;
    if (marker !== undefined && title) titledLater.add(marker);
    kept.push(h);
  }
  return kept.reverse();
}

/**
 * The outline for a document's detected headings: all of them up to
 * {@link OUTLINE_MAX_ENTRIES}; past it, every Item and Part heading the outline
 * keeps ({@link outlineStructuralHeadings}) plus the earliest other headings up
 * to the cap, in offset order. A cut by offset alone let a heavy 10-K's
 * financial-statement captions push Items 9B–16 out (#169).
 */
export function selectOutline(headings: FilingHeading[]): FilingHeading[] {
  if (headings.length <= OUTLINE_MAX_ENTRIES) return headings;
  const structural = new Set(outlineStructuralHeadings(headings));
  let otherSlots = OUTLINE_MAX_ENTRIES - structural.size;
  const outline: FilingHeading[] = [];
  for (const h of headings) {
    if (structural.has(h)) outline.push(h);
    else if (otherSlots > 0 && !isStructuralHeading(h)) {
      outline.push(h);
      otherSlots--;
    }
  }
  return outline.slice(0, OUTLINE_MAX_ENTRIES);
}

/**
 * The guidance sentence disclosing an outline cut, or undefined when nothing was
 * cut. It claims every Item and Part heading only when the outline holds them,
 * and names the bare TOC copies {@link outlineStructuralHeadings} left out.
 */
export function outlineCutNote(
  outline: FilingHeading[],
  detected: FilingHeading[],
): string | undefined {
  if (outline.length === detected.length) return;
  const kept = outlineStructuralHeadings(detected).length;
  const structural = detected.filter(isStructuralHeading).length;
  const scope =
    kept > OUTLINE_MAX_ENTRIES
      ? ''
      : kept < structural
        ? ', every Item and Part heading among them, bare table-of-contents copies of titled ones aside'
        : ', every Item and Part heading among them';
  return `The outline lists ${outline.length} of ${detected.length} detected headings${scope}; section matches all of them.`;
}

/**
 * Render outline entries as `  [offset] HEADING` lines. Shared by format()
 * and the section_not_found error message, so both surfaces read identically.
 * Both render a {@link selectOutline} cut, which bounds the block at
 * {@link OUTLINE_MAX_ENTRIES} entries. Headings go in as given: format() passes
 * them escaped, while the error message takes them raw, since the framework
 * escapes the whole message when it renders it (#221).
 */
export function renderOutline(outline: Array<{ heading: string; offset: number }>): string {
  return outline.map((h) => `  [${h.offset}] ${h.heading}`).join('\n');
}
