/**
 * @fileoverview Tells a table-of-contents row from the heading it names, and follows its link to
 * the section.
 * @module services/edgar/toc-rows
 */

import {
  BARE_MARKER_HEADING_RE,
  type FilingHeading,
  foldForHeadingMatch,
  ITEM_CODE,
  PAGE_NUMBER,
  PAGE_WORD_CELL,
  stripPageNumberTail,
  TITLE_RUN_IN,
  TOC_PAGE_TAIL_RE,
} from './filing-headings.js';
import type { InDocumentLink } from './link-markers.js';

/**
 * A TOC page cell on a line of its own: a page number, a lettered
 * financial-statement page ("F-3"), or a lowercase roman front-matter page
 * ("ii"), any of them optionally after a `Page` word ("Page 3", "Page ii"), which
 * may list pages and ranges ({@link PAGE_WORD_CELL}: "Pages 29-32"). Roman cells
 * count only on their own line — at the end of a line set off by spaces,
 * "Part    iv" would read as a page cell.
 */
const PAGE_CELL_LINE_RE = new RegExp(
  String.raw`^[^\S\n]*(?:${PAGE_WORD_CELL}|(?:(?:Page|PAGE)[^\S\n]+)?[ivxlc]{1,7}|${PAGE_NUMBER})[^\S\n]*$`,
);
/**
 * A line opening on an Item or Part marker, bare, titled, or run straight into
 * its title ({@link TITLE_RUN_IN}, #180: "Item 1Financial Statements"). Non-global:
 * a predicate.
 */
const MARKER_LINE_RE = new RegExp(
  String.raw`^(?:item[^\S\n]+${ITEM_CODE}|part[^\S\n]+[ivx]{1,4})(?:\b|${TITLE_RUN_IN})`,
  'i',
);

/** A line with content and the index just past its newline. */
interface ContentLine {
  end: number;
  line: string;
}

/**
 * The first line at or after `from` holding anything but whitespace (NBSP
 * spacer rows count as whitespace), or undefined when none does. An HTML TOC
 * table renders each cell on its own line with spacer lines between ("Legal
 * Proceedings\n\n \n\n31"). A loop rather than a sticky `(?:[^\S\n]*\n)*`
 * regex, which kept a backtrack frame per spacer line and stepped up past about
 * 100,000 characters of them.
 */
export function nextContentLine(text: string, from: number): ContentLine | undefined {
  for (let at = from; at < text.length; ) {
    const newline = text.indexOf('\n', at);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(at, end);
    if (/\S/.test(line)) return { end: end + 1, line };
    at = end + 1;
  }
  return;
}

/**
 * The last line before the one starting at `lineStart` that holds anything but
 * whitespace, or undefined when none does: {@link nextContentLine} read backward.
 */
function previousContentLine(text: string, lineStart: number): string | undefined {
  for (let end = lineStart - 1; end > 0; ) {
    const start = text.lastIndexOf('\n', end - 1) + 1;
    const line = text.slice(start, end);
    if (/\S/.test(line)) return line;
    end = start - 1;
  }
  return;
}

/**
 * Whether `line` is an entry row of a table of contents: it holds a tab, ends in
 * a page cell ({@link TOC_PAGE_TAIL_RE}), and has a field with text before the
 * cell, every such field holding a letter ("Operating Segment Results→→21"). A
 * figure row that ends in a short number has a field holding none
 * ("Revenue→→$→9,350→→$→812").
 */
function isTocEntryRow(line: string): boolean {
  if (!line.includes('\t') || !TOC_PAGE_TAIL_RE.test(line)) return false;
  const fields = stripPageNumberTail(line)
    .split('\t')
    .filter((field) => /\S/.test(field));
  return fields.length > 0 && fields.every((field) => /\p{L}/u.test(field));
}

/**
 * Whether a table row (#257) holds a figure cell ahead of its last cell: a field
 * after its first, before the page cell {@link TOC_PAGE_TAIL_RE} reads, with no
 * letter. A figure row whose last figure is short ends like a TOC row ("Net
 * income→→$→295→→$→63", Apple's 10-Q 0001104659-05-003520), and as one it was
 * skipped as a section line; a TOC row's fields before its page cell are titles,
 * its first field a title, a marker, or a number ("1.→Business→4"). A line with
 * no tab holds no cells.
 */
function holdsFigureCells(line: string): boolean {
  if (!line.includes('\t')) return false;
  let first = true;
  for (const field of stripPageNumberTail(line).split('\t')) {
    if (!/\S/.test(field)) continue;
    if (!first && !/\p{L}/u.test(field)) return true;
    first = false;
  }
  return false;
}

/**
 * Whether `line`, whose newline ends just before `after`, is a TOC row. Its page
 * cell sits at its end ({@link TOC_PAGE_TAIL_RE}) or on the next line with
 * content ({@link PAGE_CELL_LINE_RE}), spacer lines passed over. A line holding
 * no tab between two entry rows ({@link isTocEntryRow}) is a group label of the
 * table (#257): Intel's 10-K (0000050863-26-000011) sets "Management's
 * Discussion and Analysis" over "Operating Segment Results→→21" and under "Our
 * Business→→6", and as a prefix line it took `management's discussion` from the
 * body. Both neighbours are required, and entry rows rather than any line ending
 * in a page cell: figure rows, year headers, and page footers end in a short
 * number too, and a caption or heading sits by them. A line that
 * is not itself a marker, followed directly by an Item/Part marker, is a title
 * cell of a TOC with no page column ("Business Overview" above the next row's
 * "Item 1A."). A marker line (a Part over its first Item) is a TOC row when that
 * Item row is: the Item line ends in a page cell, or the line below it holds one
 * or ends in one (a title cell, or a wrapped title: "Item 5. Market for…Issuer
 * Purchases / of Equity Securities.......  12"), or — a bare marker — the line
 * below its title holds one ("PART IV / Item 15. / Exhibit and Financial
 * Statement Schedules / 93"). A body Part sits over its Item too, but prose, not
 * a page cell, follows. A table row ending in a short figure reads as a page
 * cell only when it holds no figure cells before it ({@link holdsFigureCells}).
 */
export function isTocRow(text: string, line: string, after: number): boolean {
  if (TOC_PAGE_TAIL_RE.test(line) && !holdsFigureCells(line)) return true;
  const item = nextContentLine(text, after);
  if (item === undefined) return false;
  if (PAGE_CELL_LINE_RE.test(item.line)) return true;
  if (!line.includes('\t') && isTocEntryRow(item.line)) {
    const before = previousContentLine(text, after - 1 - line.length);
    if (before !== undefined && isTocEntryRow(before)) return true;
  }
  if (!MARKER_LINE_RE.test(item.line.trim())) return false;
  if (!MARKER_LINE_RE.test(line.trim())) return true;
  if (TOC_PAGE_TAIL_RE.test(item.line)) return true;
  const below = nextContentLine(text, item.end);
  if (below === undefined) return false;
  if (PAGE_CELL_LINE_RE.test(below.line) || TOC_PAGE_TAIL_RE.test(below.line)) return true;
  if (!BARE_MARKER_HEADING_RE.test(item.line.trim())) return false;
  const page = nextContentLine(text, below.end);
  return page !== undefined && PAGE_CELL_LINE_RE.test(page.line);
}

/**
 * Whether a detected heading sits on a table-of-contents row, so `section` ranks
 * it after every body heading of its tier (#174). The test runs on the heading's
 * title line: its own line, or for a bare marker or a marker joined to a later
 * title, the next line with content. That line is a TOC row by {@link isTocRow}
 * (the line tiers' own test), or when the next line with content ends in a page
 * cell — a TOC title wrapped onto a second line (Aware's "Item 5. Market for…
 * Issuer Purchases / of Equity Securities.......  12").
 *
 * A title can also wrap once with its page cell on a line of its own under the
 * wrap (#183): DRDGOLD's "ITEM 14." / "MATERIAL MODIFICATIONS TO THE RIGHTS OF
 * SECURITY HOLDERS AND USE OF" / "PROCEEDS" / "79". That reads as a TOC row only
 * when the title line, the continuation, and a page-cell line
 * ({@link PAGE_CELL_LINE_RE}) sit on three consecutive lines and the
 * continuation keeps the title line's case — no lowercase letter under an
 * all-caps title line, an opening lowercase one under a mixed-case title line
 * ("of Equity Securities"). A body heading over one line of body text and a page
 * number has the same three lines: across 26 sampled filings, the step without
 * those two conditions flagged 47 body headings ("Item 4. Mine Safety
 * Disclosures" / "Not applicable." / "31", spacer lines between or not), and
 * with them only DRDGOLD's TOC row and its title cell. One body shape still
 * reads as a TOC row: an all-caps heading over a one-word all-caps line and a
 * page number ("ITEM 4. MINE SAFETY DISCLOSURES" / "NONE" / "31").
 *
 * Three TOC shapes survive dedup: a body heading worded apart from its TOC row
 * (First Bancorp's 8-K: "Item 9.01 Financial Statements and Exhibits.    Page 1"
 * over the body's "…Pro Forma Financial Information and Exhibits."), a bare
 * all-caps marker over a title cell and a page cell (DRDGOLD's 20-F: "ITEM 3." /
 * "KEY INFORMATION" / "6"), and the title cell itself.
 *
 * The test reads a page number under a body heading the same way (CCC's 10-K sets
 * "Item 6. Reserved." over its page number), which is why a TOC row is only
 * ranked last in its tier rather than dropped: alone in the tier, it still lands.
 * A heading's offset can sit one past its line start (an NBSP-led Item, #176), so
 * the line is found from the newline before it.
 */
export function isTocHeading(text: string, heading: FilingHeading): boolean {
  const lineStart = text.lastIndexOf('\n', heading.offset - 1) + 1;
  const newline = text.indexOf('\n', heading.offset);
  const lineEnd = newline === -1 ? text.length : newline;
  const title = isTitledAt(text, heading)
    ? { line: text.slice(lineStart, lineEnd), end: lineEnd + 1 }
    : nextContentLine(text, lineEnd + 1);
  if (title === undefined) return false;
  if (isTocRow(text, title.line, title.end)) return true;
  const below = nextContentLine(text, title.end);
  if (below === undefined) return false;
  if (TOC_PAGE_TAIL_RE.test(below.line)) return true;
  // The title wrapped once, its page cell on the line under the wrap (#183).
  if (below.end - below.line.length - 1 !== title.end) return false;
  const continuation = below.line.trimStart();
  const sameCase = /\p{Ll}/u.test(title.line)
    ? /^\p{Ll}/u.test(continuation)
    : !/\p{Ll}/u.test(continuation);
  if (!sameCase) return false;
  const pageEnd = text.indexOf('\n', below.end);
  return PAGE_CELL_LINE_RE.test(text.slice(below.end, pageEnd === -1 ? text.length : pageEnd));
}

/**
 * Whether a heading's text is printed at its offset — not a bare marker, nor a
 * marker joined to a title printed on a later line ({@link titleAfterMarkerLine}).
 * The line is compared folded ({@link foldForHeadingMatch}), since a heading on
 * a table row joins its marker and title fields with one space where the row
 * has tabs ({@link tableRowHeading}).
 */
function isTitledAt(text: string, heading: FilingHeading): boolean {
  if (BARE_MARKER_HEADING_RE.test(heading.heading)) return false;
  if (text.startsWith(heading.heading, heading.offset)) return true;
  const newline = text.indexOf('\n', heading.offset);
  const line = text.slice(heading.offset, newline === -1 ? text.length : newline);
  return (
    line.includes('\t') &&
    foldForHeadingMatch(line).startsWith(foldForHeadingMatch(heading.heading))
  );
}

/** The span of a {@link ContentLine}, its newline excluded. */
function lineSpan(line: ContentLine): { end: number; start: number } {
  return { start: line.end - 1 - line.line.length, end: line.end - 1 };
}

/**
 * Where `section` continues when it lands on a table-of-contents row
 * ({@link isTocHeading}) that links forward to its section (#239): the start of
 * the line holding the first text after the link's target, or undefined when
 * the heading is no TOC row or its row carries no such link — every other
 * landing stays where it is. A row is the heading's own line; for a heading not
 * printed at its offset (a bare marker joined to a later title), that title's
 * line too; then the next line with content when it is a page cell. A link
 * counts when its text starts on one of those lines and its target lies past
 * the row, so a back-link to the table of contents never moves a landing.
 *
 * Anthropic, PBC's S-1/A (0001628280-26-068676) prints its table of contents in
 * capitals, a detected heading, and each section's own heading in mixed case,
 * which detection does not list, so `risk factors` took the TOC row alone. Over
 * 61 sampled 2008–2026 filings × 60 section values this moves 20 landings, each
 * off a TOC row onto its section, and no other. `links` is in text order; one
 * pass up to the row's end.
 */
export function linkedSectionStart(
  text: string,
  heading: FilingHeading,
  links: readonly InDocumentLink[],
): number | undefined {
  if (links.length === 0 || !isTocHeading(text, heading)) return;
  const newline = text.indexOf('\n', heading.offset);
  const own = {
    start: text.lastIndexOf('\n', heading.offset - 1) + 1,
    end: newline === -1 ? text.length : newline,
  };
  const row = [own];
  let after = own.end + 1;
  if (!isTitledAt(text, heading)) {
    const title = nextContentLine(text, after);
    if (title !== undefined) {
      row.push(lineSpan(title));
      after = title.end;
    }
  }
  const page = nextContentLine(text, after);
  if (page !== undefined && PAGE_CELL_LINE_RE.test(page.line)) row.push(lineSpan(page));
  const rowEnd = row[row.length - 1]?.end ?? own.end;
  for (const link of links) {
    if (link.offset > rowEnd) break;
    if (link.target <= rowEnd) continue;
    if (row.some((line) => link.offset >= line.start && link.offset < line.end)) {
      return text.lastIndexOf('\n', link.target - 1) + 1;
    }
  }
  return;
}
