/**
 * @fileoverview Finds the headings of a converted filing, and the comparison key that decides when
 * two of them, or a heading and a caller's `section`, are the same.
 * @module services/edgar/filing-headings
 */

import { CURRENT_EIGHT_K_ITEMS } from './eight-k-items.js';

/** A detected heading with its character offset into the extracted text. */
export interface FilingHeading {
  heading: string;
  offset: number;
}

/**
 * An Item marker's code: one or two digits with an optional letter suffix (the
 * 20-F's `16A`–`16K`), or a current Form 8-K item's two-digit decimal (`5.02`,
 * #165). Without the decimal, the `.02` of `Item 5.02` broke every Item pattern.
 */
export const ITEM_CODE = String.raw`\d{1,2}(?:\.\d{2}|[a-z])?`;

/**
 * A title run straight into its Item code or Part numeral, with no period or
 * space between (#180): a capital followed by a lowercase letter, matched
 * case-sensitively inside the case-insensitive patterns (the `(?-i:)` modifier
 * group). The title's shape is what ends the marker — `Item 1Financial
 * Statements` is Item `1` and `Part IFinancial Information` Part `I`, while a
 * lettered code (`Item 16KCybersecurity`) and a longer numeral (`Part IVExhibits`)
 * read whole, and an all-caps run-in (`Item 1ARISK FACTORS`) matches nothing.
 * A fixed-width lookahead, so it adds no quantifier to a scan.
 */
export const TITLE_RUN_IN = '(?-i:(?=[A-Z][a-z]))';

/**
 * Regexes that match SEC document headings, anchored to start-of-line:
 * - All-caps forms — "ITEM N" / "ITEM NA" lines (10-K, 10-Q structure) and
 *   all-caps lines of 9+ characters (registration statement TOC headings like
 *   "RISK FACTORS"; older filings). The all-caps line admits hyphens and en/em
 *   dashes ("NON-GAAP FINANCIAL MEASURES", "PART II — OTHER INFORMATION"),
 *   digits, and apostrophes; {@link isAllCapsHeadingText} then holds the last
 *   two to a section number and a possessive (#170). A colon stays out: every
 *   colon line it admitted across 26 sampled documents was a financial-statement
 *   caption ("CURRENT ASSETS:").
 * - Mixed-case Item/Part forms — modern styled filings render headings as
 *   "Item 1A. Risk Factors" / "Part II" spans (#71). The Item arm requires a
 *   title after the marker on the same line, and {@link sameLineTitleFits} bounds
 *   it so unwrapped body paragraphs that begin with "Item ..." don't register. A
 *   dotted 8-K marker may also abut its title or carry a paragraph suffix
 *   ("Item 9.01Financial Statements…", "Item 9.01(d).    Financial…"), and then
 *   the title must start with a letter, so a bare "Item 5.02." line never matches
 *   on its own (#165). Any other code may abut its title past its period ("Item
 *   2.Management’s Discussion…", "Item 1A.Risk Factors"), the title again
 *   opening on a letter, while a digit there stays part of the code ("Item
 *   2.02"; "Item 2.0 something" is no heading); with no period, a code or a Part
 *   numeral runs into a title only at {@link TITLE_RUN_IN}'s capital and
 *   lowercase letter ("Item 1Financial Statements", "Part IFinancial
 *   Information"), the shapes html-to-text leaves when marker and title are
 *   separate spans with no space between (#180). A Part line may carry a title
 *   after whitespace and an optional dash, colon, or period ("Part II — Other
 *   Information"), which must start uppercase (#170).
 * - Bare Item markers — a marker alone on its line, title supplied further
 *   down (see {@link titleAfterMarkerLine}).
 *
 * Every whitespace match is horizontal-only (`[^\S\n]`, or the class-set
 * difference `[\s--\n]` nested in the all-caps arm's class): a heading is one
 * line, and a `\s` that matches `\n` fuses a run of consecutive all-caps lines
 * into one composite match (#105). Horizontal whitespace is not the same as
 * space-or-tab — filings put non-breaking spaces both between a marker and its
 * title and inside an all-caps heading (`MICROSOFT<NBSP>CORPORATION`), so the
 * all-caps arm has to admit them without admitting `\n`. That arm is one class
 * (the `v` flag's set syntax) rather than an alternation of the class and
 * `[^\S\n]`: the quantified alternation kept a backtrack frame per character
 * and fell off a cliff past about 100,000 characters — a 160,000-character
 * all-caps line ending in a lowercase letter took 25 ms against 0.4 ms at
 * 80,000 — while a single class scans the line flat.
 *
 * The Item suffix spans the full 20-F range (`Item 16A`–`Item 16K`, not just
 * `[a-c]`) and the marker's trailing period is optional — 20-F filers write
 * the lettered markers unpunctuated.
 *
 * An indented line is no heading — admitting indentation fills the outline with
 * centered cover legends and promotes indented TOC rows — with one exception: a
 * same-line Item line, on either Item arm, may open on one NBSP (#176). An
 * `&nbsp;` ahead of a styled marker leaves the extracted line starting on
 * U+00A0 (Horizon Space's 8-K: "<NBSP>Item 1.01. Entry into a Material
 * Definitive Agreement."), and the line anchor kept that Item out of the
 * outline. A lookahead admits the NBSP only before an Item marker, and
 * {@link itemEntryOffset} records the entry at the marker and drops a line that
 * is a bare marker once its page cell is stripped. Part lines get no such
 * allowance: Microsoft's 2004 10-K stamps an NBSP-led "Part I" on every page,
 * and counting those would turn its body Parts into running-header furniture.
 *
 * Both all-caps alternatives already absorb trailing whitespace, so that arm
 * ends at `$` with no `[^\S\n]*` of its own: the two quantifiers competing for one
 * whitespace run backtracked quadratically on a long run before a lowercase
 * letter — 3.5 s for an 80,000-character line. The same-line Item title runs to
 * the end of the line for the same reason; its bound is checked afterwards.
 *
 * Capture groups: the all-caps scan's 2 is the all-caps line (not an `ITEM N`
 * line). The Item/Part scan's 2 is the Item code, 3 the Item title, and 4 the
 * Part title.
 *
 * Heuristics — best-effort, not guaranteed to match all or only headings.
 */
const ALL_CAPS_HEADING_RE =
  /^(?:\xA0(?=ITEM[^\S\n]+\d+[A-Z]?\b))?(ITEM[^\S\n]+\d+[A-Z]?\b[^\n]*|([A-Z][[A-Z0-9,\(\)\&.\/'’–—\-][\s--\n]]{8,}))$/gmv;
const ITEM_PART_HEADING_RE = new RegExp(
  String.raw`^(?:\xA0(?=item[^\S\n]))?(item[^\S\n]+(${ITEM_CODE})(?:\.?[^\S\n]+|(?<=\.\d{2})(?:\([a-z]\))?\.?[^\S\n]*(?=[a-z])|\.(?=[a-z])|${TITLE_RUN_IN})(\S[^\n]*)` +
    String.raw`|part[^\S\n]+[ivx]{1,4}(?:\b|${TITLE_RUN_IN})\.?(?:[^\S\n]*(?:[-–—:.][^\S\n]*)?([a-z][^\n]{0,140}))?)[^\S\n]*$`,
  'gim',
);
/** The one leading character a same-line Item heading may open on (#176). */
const NBSP = '\xA0';
const BARE_ITEM_MARKER_RE = new RegExp(
  String.raw`^(item[^\S\n]+(${ITEM_CODE})\.?)[^\S\n]*$`,
  'gim',
);

/**
 * An Item marker with no period or colon after it, capturing the first
 * character of what follows — the title's capital when the title runs straight
 * into the code ({@link TITLE_RUN_IN}, #180). Non-global: a predicate, not a
 * scanner.
 */
const UNPUNCTUATED_ITEM_RE = new RegExp(
  String.raw`^item[^\S\n]+${ITEM_CODE}(?:(?![.:\w])[^\S\n]*|${TITLE_RUN_IN})(\S)`,
  'i',
);
/**
 * A line that ends mid-sentence — on a comma or a semicolon. A line ending on a
 * lowercase word is no evidence: running page headers end that way ("Table of
 * Contents" above "Item 5 — Other information" at the top of a page).
 */
const MID_SENTENCE_END_RE = /[,;]$/;

/**
 * Whether the line before the one starting at `lineStart` ends mid-sentence. A
 * table row ({@link formatTableRows}, a line holding a tab) is no sentence: its
 * last cell ends on a comma in a date header ("June 30,") as often as not.
 */
export function followsMidSentence(text: string, lineStart: number): boolean {
  if (lineStart === 0) return false;
  const previousLine = text.slice(text.lastIndexOf('\n', lineStart - 2) + 1, lineStart - 1);
  return !previousLine.includes('\t') && MID_SENTENCE_END_RE.test(previousLine.trimEnd());
}

/**
 * The title of an all-caps table-of-contents row — one title field and one page
 * cell ({@link TOC_PAGE_TAIL_RE}), "RISK FACTORS→27" — or undefined for any other
 * table row (#257). Every other row of capitals is cells ("AC→→→CC→→→NCGC",
 * "FWGR 1→—→—"), never a heading. A TOC row stays one: Anthropic's S-1/A prints
 * its contents in capitals and its section headings in mixed case, which
 * detection does not list, so its TOC rows are what `section` lands on and
 * follows through their links (#239).
 */
function tocRowTitle(line: string): string | undefined {
  const title = stripPageNumberTail(line);
  return title !== line && !title.includes('\t') ? title.trimEnd() : undefined;
}

/**
 * An Item or Part heading printed on a table row ({@link formatTableRows}, #257):
 * its marker field and, when that field is a bare marker, the next field with
 * text — its title — joined by one space. Later fields are dropped as a TOC page
 * cell is: a cross-reference index row "Item 1A.→→→Risk Factors→→→Pages 37-51"
 * reads "Item 1A. Risk Factors", and "ITEM 3.→KEY INFORMATION→6" "ITEM 3. KEY
 * INFORMATION". A page number in the title's place leaves the bare marker. Like a
 * marker joined to a title on a later line, the heading is not the line's bytes;
 * {@link isTitledAt} compares it folded.
 */
function tableRowHeading(line: string): string {
  const fields = line.split('\t');
  let kept = 1;
  if (BARE_MARKER_HEADING_RE.test((fields[0] ?? '').trim())) {
    while (kept < fields.length && (fields[kept] ?? '').trim() === '') kept++;
    kept++;
  }
  return stripPageNumberTail(fields.slice(0, kept).join('\t'))
    .split('\t')
    .map((field) => field.trim())
    .filter((field) => field !== '')
    .join(' ');
}

/** A whitespace-delimited token holding a digit must be a section number: `10`, `14A`, `2.`. */
const SECTION_NUMBER_TOKEN_RE = /^\d{1,2}[A-Z]?\.?$/;
/** An apostrophe inside a word ("MANAGEMENT'S") or after a word-final S ("STOCKHOLDERS’ EQUITY"). */
const HEADING_APOSTROPHE_RE = /(?<=[A-Z])['’](?=[A-Z])|(?<=S)['’](?=\s)/g;

/**
 * Whether an all-caps line's length, digits, and apostrophes fit a heading
 * (#170). The heading text runs at most {@link MAX_TITLE_CHARS} characters: past
 * it the line is a paragraph set in capitals (a 308-character risk-factor coda,
 * an 860-character tax legend), which the widened class otherwise admits. A
 * digit may appear only in a whitespace-delimited section-number token ("NOTE
 * 10", "SCHEDULE 14A"), so table rows ("EMEA 2,222 2,365"), footnoted names
 * ("FMR LLC(4)"), and cover-page lines ("WASHINGTON, D.C. 20549", "…ACT OF
 * 1934") stay out: digits admitted freely added 61 lines across 26 sampled
 * documents, 12 of them numeric table rows, against 20 and none under the token
 * rule. The digits are judged on the whole line, a TOC row's page cell
 * included. An apostrophe must sit inside a word or after a word-final S,
 * judged on the heading text the line yields, so a heading never opens or
 * closes on one.
 */
function isAllCapsHeadingText(line: string): boolean {
  const heading = stripPageNumberTail(line).trim();
  if (heading.length > MAX_TITLE_CHARS) return false;
  const tokens = line.trim().split(/\s+/);
  if (!tokens.every((token) => !/\d/.test(token) || SECTION_NUMBER_TOKEN_RE.test(token))) {
    return false;
  }
  return !/['’]/.test(heading.replace(HEADING_APOSTROPHE_RE, ''));
}

/**
 * A second Item marker after the one an Item line opens on: after whitespace, or
 * abutting the period, digit, or parenthesis that ends the cell before it
 * ("Item 2.Item 3.", "Item 9.01Item 9.02", "Properties 3Item 3.", #180). An
 * opening quote or parenthesis before it is a title citing another Item ("(Item
 * 408 of Regulation S-K)"), not a second cell. Non-global: a predicate.
 */
const LATER_ITEM_MARKER_RE = /(?:[^\S\n]|[.\d)])item[^\S\n]+\d/i;
/**
 * A TOC page cell inside a line rather than at its end: a page number, a
 * lettered page, or either after a `Page` word, set off by whitespace before it
 * and two or more whitespace characters before the next cell. Non-global: a
 * predicate.
 */
const MID_LINE_PAGE_CELL_RE =
  /[^\S\n](?:(?:Page|PAGE)[^\S\n]+)?(?:\d{1,4}|[A-Z]-\d{1,3})[^\S\n]{2,}\S/;

/**
 * Whether an Item line is a table of contents run together on one line: it
 * carries a second Item marker or a page cell mid-line. Amazon's 8-K
 * 0001104659-26-107526 prints its whole TOC as one 238-character line ("ITEM
 * 8.01. OTHER EVENTS. 3     ITEM 9.01. FINANCIAL STATEMENTS AND EXHIBITS. 4
 * SIGNATURES 5 …"), which as one heading took `item 8`, `item 9`, and
 * `exhibits` from the body Items. The test is on shape, not length: a proxy's
 * proposal heading runs as long ("ITEM 1 – TO APPROVE THE PROPOSAL TO AMEND
 * THE Amended and Restated Articles…", 185 characters) and is the meeting's one
 * heading. Across 104 cached filings, 244 all-caps and 568 mixed-case Item lines,
 * it flags only that TOC line.
 */
function isRunTogetherToc(line: string): boolean {
  return LATER_ITEM_MARKER_RE.test(line) || MID_LINE_PAGE_CELL_RE.test(line);
}

/** A title that opens on another Item or Part marker. Non-global: a predicate. */
const MARKER_OPENER_RE = /^(?:item|part)\b/i;

/**
 * Whether a titled Part line is a cross-reference rather than a heading: its
 * title opens on another marker — a cross-reference index row ("Part II — Item 5.
 * Market for Registrant’s Common Equity") — or it sits under a line ending
 * mid-sentence, a wrapped reference ("…described in our Form 10-K,\nPART II —
 * OTHER INFORMATION"). Either would take `section: "part ii"`, and the first
 * would also displace the bare body Part it names (`dropBarePartsTitledLater`).
 */
function isPartCrossReference(text: string, lineStart: number, title: string): boolean {
  return MARKER_OPENER_RE.test(title) || followsMidSentence(text, lineStart);
}

/**
 * Whether a same-line Item title fits the title bound. That arm has always
 * counted the bound after the title's first character (`\S[^\n]{0,140}`), one
 * more than a title on a line of its own.
 */
function sameLineTitleFits(code: string, title: string): boolean {
  return title.trimEnd().length <= maxTitleChars(code) + 1;
}

/**
 * The title bound for a current Form 8-K item. Item 5.02's title runs 146
 * characters, past {@link MAX_TITLE_CHARS} (#165), and is the longest any of 53
 * sampled 8-Ks prints; the 14-character margin admits a short trailing note
 * ("(continued)", a paragraph list) while a paragraph opening on the marker
 * line ("Item 5.02(b) On June 2, 2026, the Board…") runs to hundreds of
 * characters and stays out.
 */
const EIGHT_K_MAX_TITLE_CHARS = 160;

/**
 * The title bound for an Item code: {@link EIGHT_K_MAX_TITLE_CHARS} for a code
 * in the current Form 8-K item table, {@link MAX_TITLE_CHARS} for every other
 * marker. Keyed on the table rather than the dotted shape, so a dotted code
 * outside it ("Item 7.09") keeps the tighter bound.
 */
function maxTitleChars(code: string): number {
  return Object.hasOwn(CURRENT_EIGHT_K_ITEMS, code) ? EIGHT_K_MAX_TITLE_CHARS : MAX_TITLE_CHARS;
}

/**
 * Whether an Item line that starts at `lineStart` is a wrapped sentence, not a
 * heading. Plain-text filings wrap prose at a fixed column, so a cross-reference
 * can land at the start of a line ("…and in Part II,\nItem 8 on this Form 10-K in
 * the Notes…"), where it matches the heading patterns and, as the earlier
 * occurrence, takes `section: "item 8"` ahead of the real heading (#136). A
 * heading puts a period or colon after its marker, or a capitalized title ("Item 6
 * Selected Financial Data", "Item 1 - Legal Proceedings"). An unpunctuated marker
 * — a title run straight into the code included ("…in Part II,\nItem 8Financial
 * Statements of this report", #180) — reads as prose when the word after it
 * starts lowercase ("Item 1 is the election of…") or when the line before it ends
 * on a comma or semicolon.
 */
export function isWrappedProse(text: string, lineStart: number, line: string): boolean {
  const marker = UNPUNCTUATED_ITEM_RE.exec(line);
  if (marker === null) return false;
  if (/[a-z]/.test(marker[1] ?? '')) return true;
  return followsMidSentence(text, lineStart);
}

/**
 * Sticky: the marker line's own newline, at least one blank line, then the first
 * non-blank line. The separated form — "Item 3.\n\nKey Information".
 */
const SEPARATED_TITLE_RE = /\n[^\S\n]*\n(?:[^\S\n]*\n)*[^\S\n]*(\S[^\n]*)/y;
/**
 * Sticky: the marker line's own newline, the immediately following line, and the
 * line after that. The tight form — "Item 16K\nCybersecurity" — which is also the
 * shape a TOC table takes when each cell lands on its own line. The second group
 * is what separates them: a TOC row puts its page-number cell directly under the
 * title ("Item 1.\nBusiness\n1\n"), a body heading does not (#71, #105).
 */
const TIGHT_TITLE_RE = /\n[^\S\n]*(\S[^\n]*)\n?([^\n]*)/y;
/** A whole line holding nothing but a page number — the TOC-cell tell. */
const PAGE_NUMBER_LINE_RE = /^[^\S\n]*\d{1,4}[^\S\n]*$/;
/** A TOC page number: up to four digits, or a lettered financial-statement page ("F-3"). */
export const PAGE_NUMBER = String.raw`(?:\d{1,4}|[A-Z]-\d{1,3})`;
/** A page or a range of pages ("29-32"). */
export const PAGE_SPAN = `${PAGE_NUMBER}(?:[-–]${PAGE_NUMBER})?`;
/**
 * A page cell opening on a `Page` or `Pages` word, which may go on to list pages
 * and ranges: "Page 1", "Pages 29-32", "Pages 56-108, 110-115".
 */
export const PAGE_WORD_CELL = String.raw`(?:Pages?|PAGES?)[^\S\n]+${PAGE_SPAN}(?:,[^\S\n]*${PAGE_SPAN})*`;
/**
 * A TOC row's page cell at the end of its line, set off by a tab or two or more
 * spaces ("Key Information      3", "Consolidated Balance Sheets    F-3"): a page
 * number, or a `Page` word's cell ({@link PAGE_WORD_CELL}). The word form reads
 * "Item 8.01 Other Events      Page 1", the cell First Bancorp's 8-K TOC prints,
 * which otherwise kept the row from deduping against its body Item and took
 * `item 8`; and the page lists of Intel's 10-K cross-reference index
 * (0000050863-26-000011), "Liquidity and capital resources→→Pages 29-32" under
 * its Item 7 row, which otherwise read as a body heading and took `management's
 * discussion` from the body (#257). A range with no `Page` word before it
 * ("37-51") stays text. One space is not enough: a heading can end in its own
 * number ("PROPOSAL NO. 1", "ARTICLE 5", "…Exchange Act of 1934", "…as of June
 * 30, 2026"), which a single-space rule stripped or read as a TOC row (#172,
 * #166). The lookbehind starts a try only where a whitespace run begins; a try
 * from inside the run rescanned the rest of it, quadratic on a long run.
 */
export const TOC_PAGE_TAIL_RE = new RegExp(
  String.raw`(?<![^\S\n])(?:[^\S\n]{2,}|\t)(?:${PAGE_WORD_CELL}|${PAGE_NUMBER})[^\S\n]*$`,
);
/**
 * The title bound for an Item marker's title, a titled Part's title, and an
 * all-caps heading line — past it the line reads as body prose. The same-line
 * Item arm counts it after the title's first character, one more
 * ({@link sameLineTitleFits}), and a current 8-K item takes
 * {@link EIGHT_K_MAX_TITLE_CHARS}.
 */
export const MAX_TITLE_CHARS = 140;
/**
 * A line repeated this many times is page furniture (a running header), not a
 * heading. The two populations sit far apart: a heading printed once in the TOC
 * and once in the body occurs twice, while a running header occurs about once
 * per page — 129 "TABLE OF CONTENTS" lines in C3is' FY2025 20-F, 47 "PART I"
 * lines in a 10-Q.
 *
 * What the furniture costs the outline depends on its shape, so it is handled
 * two ways (#105):
 * - A bare marker ({@link BARE_MARKER_HEADING_RE} — "Item 1", "PART I") carries
 *   no navigable text, so no occurrence of it earns an entry and every one is
 *   dropped.
 * - Anything else keeps its FIRST occurrence and drops the rest. A filing that
 *   runs a section's own heading across every page of that section ("NOTES TO
 *   THE CONSOLIDATED FINANCIAL STATEMENTS" through an S-1's financial
 *   statements) prints it first at the section start, so the first occurrence is
 *   the section and the remainder is furniture. Keep-later — the rule for a
 *   heading under the bound — would instead land it on the section's last page.
 */
const RUNNING_HEADER_MIN_OCCURRENCES = 5;

/**
 * A line or heading that is nothing but a structural marker, with no title of
 * its own: a bare Part line, or an Item marker alone on its line or reached the
 * outline unjoined. Non-global on purpose — a predicate, not a scanner, so it
 * carries no `lastIndex`.
 */
export const BARE_MARKER_HEADING_RE = new RegExp(
  String.raw`^(?:item[^\S\n]+${ITEM_CODE}|part[^\S\n]+[ivx]{1,4})\.?$`,
  'i',
);
/** A bare Part heading, capturing its numeral. */
const BARE_PART_HEADING_RE = /^part[^\S\n]+([ivx]{1,4})\.?$/i;
/**
 * A Part heading with a title after its numeral ("PART II — OTHER INFORMATION",
 * "Part I. Financial Information"), capturing the numeral and the title, which
 * opens on a letter, or runs straight into the numeral (#180).
 */
const TITLED_PART_HEADING_RE = new RegExp(
  String.raw`^part[^\S\n]+([ivx]{1,4})(?:\b|${TITLE_RUN_IN})\.?[^\S\n]*(?:[-–—:.][^\S\n]*)?([a-z][^\n]*)`,
  'i',
);

/**
 * Drop each bare Part entry that a later titled heading for the same numeral
 * follows (#170). A 10-Q's TOC prints "Part II" as a bare row and its body prints
 * "PART II — OTHER INFORMATION"; the two keys differ, so dedup keeps both and
 * `section: "part ii"` lands on the TOC row, 50,000 characters early (Apple's
 * Q3 FY2026 10-Q). A bare Part with no later titled heading stays — it is the
 * only entry for that Part. A title must open uppercase and on neither marker,
 * the same test the detection arms apply ({@link isPartCrossReference}).
 */
function dropBarePartsTitledLater(headings: FilingHeading[]): FilingHeading[] {
  const titledLater = new Set<string>();
  const kept: FilingHeading[] = [];
  for (const entry of [...headings].reverse()) {
    const [, numeral, title = ''] = TITLED_PART_HEADING_RE.exec(entry.heading) ?? [];
    if (numeral !== undefined && /^[A-Z]/.test(title) && !MARKER_OPENER_RE.test(title)) {
      titledLater.add(numeral.toLowerCase());
    } else {
      const bare = BARE_PART_HEADING_RE.exec(entry.heading)?.[1]?.toLowerCase();
      if (bare !== undefined && titledLater.has(bare)) continue;
    }
    kept.push(entry);
  }
  return kept.reverse();
}

/** Drop a TOC line's trailing page cell so it dedups against the body heading. */
export function stripPageNumberTail(heading: string): string {
  return heading.replace(TOC_PAGE_TAIL_RE, '');
}

/**
 * A folded key's Item or Part marker — an Item code with an optional 8-K
 * paragraph suffix, or a Part numeral — capturing the marker and the title
 * after it, past an optional period and one dash, colon, or period separator. A
 * bare marker captures an empty title.
 */
export const MARKER_TITLE_RE =
  /^(item \d{1,2}(?:\.\d{2}|[a-z])?(?:\([a-z]\))?|part [ivx]{1,4}\b)\.? ?(?:[-–—:.] ?)?(.*)$/;

/**
 * An Item or Part marker whose title runs straight into it ({@link TITLE_RUN_IN}),
 * capturing any leading whitespace and the marker as heading detection reads
 * it. Anchored: one try per key.
 */
const RUN_IN_MARKER_RE = new RegExp(
  String.raw`^(\s*(?:item[^\S\n]+\d{1,2}[a-z]?|part[^\S\n]+[ivx]{1,4}))${TITLE_RUN_IN}`,
  'i',
);

/**
 * `heading` with a space read in where its Item or Part marker runs straight
 * into its title ({@link RUN_IN_MARKER_RE}, #180) — "Part IFinancial
 * Information" → "Part I Financial Information" — so a test written for a
 * spaced marker reads the run-in one the way heading detection does. Any other
 * heading comes back unchanged.
 */
export function spaceRunInMarker(heading: string): string {
  return heading.replace(RUN_IN_MARKER_RE, '$1 ');
}

/** Terminal sentence punctuation on a folded key. */
const TERMINAL_PUNCTUATION_RE = /(?<![.,;:])[.,;:]+$/;

/**
 * Identity of a printed heading. Two schedules in one filing can differ only
 * by dash style. Keep both so copying either heading opens its own section.
 * {@link foldPrintedHeading} covers the whitespace and quote differences a
 * filing prints between its TOC and its body. Two remain:
 * - Terminal sentence punctuation: C3is' 20-F writes "Item 16J Insider Trading
 *   Policies" in the TOC and "…Policies." in the body.
 * - The separator between an Item or Part marker and its title: Worthington
 *   Steel's 10-Q prints "Item 1A. Risk Factors" in its TOC and "Item 1A. – Risk
 *   Factors" in its body, so both kept an entry and `section` landed on the TOC
 *   row (#174). A marker key is rebuilt as the marker, one space, and the title
 *   ("item 1a risk factors"), whatever period, dash, or colon stood between them.
 *   A title run straight into its marker gets the space read where heading
 *   detection ends the marker, before the fold lowercases the capital that marks
 *   it: "Item 1Financial Statements" keys as "item 1 financial statements", and
 *   dedups against a TOC row's "Item 1. Financial Statements" (#180).
 *
 * Key-only — the entry keeps the document's own heading text.
 */
export function printedHeadingKey(heading: string): string {
  const key = printedKey(spaceRunInMarker(heading));
  const [, marker, title] = MARKER_TITLE_RE.exec(key) ?? [];
  if (marker === undefined) return key;
  return title ? `${marker} ${title}` : marker;
}

/** Section comparisons also accept a typed hyphen for a printed dash. */
export function headingKey(heading: string): string {
  return foldDashes(printedHeadingKey(heading));
}

/**
 * A heading's printed form for the running-header count: {@link headingKey}
 * short of the marker-separator fold. Page furniture repeats one printed form;
 * counted on the dedup key, a 10-Q's per-page "Part I. Financial Information"
 * pooled with its TOC row and body heading "PART I – FINANCIAL INFORMATION",
 * and the TOC row, first of the pool, took the body heading's place.
 */
function printedKey(heading: string): string {
  return foldPrintedHeading(heading).replace(TERMINAL_PUNCTUATION_RE, '');
}

/**
 * A 20-F sub-item label opening a folded key: a digit-led one ("3d. ") or a
 * single letter ("b. "). Anchored, so it costs the same on any key.
 */
const SUB_ITEM_LABEL_RE = /^(?:\d{1,2}[a-z]|[a-z])\. /;

/**
 * A folded key with its leading 20-F sub-item label removed ("3d. risk factors"
 * → "risk factors"), or undefined when it opens on none (#175). 20-F filers label
 * sub-items ("3D. RISK FACTORS", "B. Business Overview"), so a plain-phrase
 * `section` never equalled the line. Comparison-time only: `section`'s exact and
 * line tiers compare a heading or line key both with and without its label,
 * while the caller's value is compared as given, and no labelled line becomes a
 * detected heading. A line opening on an initial ("L. John Doerr") strips the
 * same way, so it matches a value equal to the rest of the line.
 */
export function withoutSubItemLabel(key: string): string | undefined {
  const label = SUB_ITEM_LABEL_RE.exec(key);
  return label === null ? undefined : key.slice(label[0].length);
}

/**
 * The title for a bare Item marker whose line ends at `markerLineEnd`, or
 * undefined when the following lines supply none.
 *
 * A blank line between marker and title admits the pair outright. Without one,
 * the pair is a TOC row's marker and title cells just as plausibly as a heading,
 * so it is admitted only when no page-number cell sits under the title — the
 * three-tight-line shape #71's bare-marker guard was written to reject. The test
 * is one-way: it rejects a TOC row, it does not certify a heading. Anything else
 * that puts a marker on its own line — a page footer, an unwrapped body
 * paragraph — is admitted too, taking the next line as its title; the entry's
 * offset is the marker's, so `section` still lands in the right place.
 * `maxChars` is the marker's title bound ({@link maxTitleChars}).
 */
function titleAfterMarkerLine(
  text: string,
  markerLineEnd: number,
  maxChars: number,
): string | undefined {
  SEPARATED_TITLE_RE.lastIndex = markerLineEnd;
  const separated = SEPARATED_TITLE_RE.exec(text)?.[1];
  if (separated !== undefined) return usableTitle(separated, maxChars);

  TIGHT_TITLE_RE.lastIndex = markerLineEnd;
  const tight = TIGHT_TITLE_RE.exec(text);
  if (tight === null) return;
  const [, title = '', lineBelow = ''] = tight;
  if (PAGE_NUMBER_LINE_RE.test(lineBelow)) return;
  return usableTitle(title, maxChars);
}

/**
 * A candidate title line reduced to heading text, or undefined when it is not a
 * title at all — empty, a bare page number, the next marker, or longer than
 * `maxChars`, where it reads as body prose. On a table row the title is the
 * first field with text (#257).
 */
function usableTitle(raw: string, maxChars: number): string | undefined {
  const title = (stripPageNumberTail(raw).trim().split('\t', 1)[0] ?? '').trim();
  if (title.length === 0 || title.length > maxChars) return;
  if (/^\d+$/.test(title)) return;
  if (MARKER_OPENER_RE.test(title)) return;
  return title;
}

/**
 * The offset of the entry a heading match at `lineStart` records: the line
 * start, or past the one NBSP a same-line Item line may open on (#176). An
 * NBSP-led line yields no entry when its page cell stripped leaves a bare marker
 * ("ITEM 2.02", "Item 1.    3"), since the exception admits titled headings only.
 */
function itemEntryOffset(text: string, lineStart: number, heading: string): number | undefined {
  if (!text.startsWith(NBSP, lineStart)) return lineStart;
  if (BARE_MARKER_HEADING_RE.test(stripPageNumberTail(heading).trim())) return;
  return lineStart + 1;
}

/**
 * Detect every heading in extracted text and return them with their offsets,
 * sorted by offset. Deduplicates by {@link headingKey}, keeping the later
 * occurrence (handles TOC vs body duplicate headings — the body occurrence is
 * the more useful landing spot), drops running page headers, and drops a bare
 * Part entry that a later titled heading for the same Part follows. Uncapped:
 * `section` matches every heading, and the rendered outline makes its own cut.
 */
export function detectHeadings(text: string): FilingHeading[] {
  const matches: Array<{ heading: string; index: number }> = [];
  const add = (heading: string, index: number): void => {
    const trimmed = stripPageNumberTail(heading).trim();
    if (trimmed.length > 0) matches.push({ heading: trimmed, index });
  };

  // The guards read a line from its real start (`match.index`), the one NBSP an
  // Item line may open on included (#176); `itemEntryOffset` places the entry.
  ALL_CAPS_HEADING_RE.lastIndex = 0;
  for (
    let match = ALL_CAPS_HEADING_RE.exec(text);
    match !== null;
    match = ALL_CAPS_HEADING_RE.exec(text)
  ) {
    const [, line, capsLine] = match;
    if (line === undefined || isWrappedProse(text, match.index, line)) continue;
    if (capsLine === undefined) {
      if (isRunTogetherToc(line)) continue;
    } else {
      const title = capsLine.includes('\t') ? tocRowTitle(capsLine) : capsLine;
      if (title === undefined || !isAllCapsHeadingText(title)) continue;
      const partTitle = TITLED_PART_HEADING_RE.exec(title)?.[2];
      if (partTitle !== undefined && isPartCrossReference(text, match.index, partTitle)) continue;
    }
    const heading = line.includes('\t') ? tableRowHeading(line) : line;
    const offset = itemEntryOffset(text, match.index, heading);
    if (offset !== undefined) add(heading, offset);
  }

  ITEM_PART_HEADING_RE.lastIndex = 0;
  for (
    let match = ITEM_PART_HEADING_RE.exec(text);
    match !== null;
    match = ITEM_PART_HEADING_RE.exec(text)
  ) {
    const [, line, itemCode, itemTitle = '', partTitle] = match;
    if (line === undefined || isWrappedProse(text, match.index, line)) continue;
    // On a table row the title is one field; the bound counts it alone (#257).
    const titleField = itemTitle.split('\t', 1)[0] ?? '';
    if (
      itemCode !== undefined &&
      (!sameLineTitleFits(itemCode, titleField) || isRunTogetherToc(line))
    ) {
      continue;
    }
    if (
      partTitle !== undefined &&
      (!/^[A-Z]/.test(partTitle) || isPartCrossReference(text, match.index, partTitle))
    ) {
      continue;
    }
    const heading = line.includes('\t') ? tableRowHeading(line) : line;
    const offset = itemEntryOffset(text, match.index, heading);
    if (offset !== undefined) add(heading, offset);
  }

  // Bare marker, title on a later line — the shape every Item takes in a 20-F
  // rendered one cell per line, in both the TOC and the body (#105).
  const bareMarkers: Array<{ marker: string; code: string; index: number; lineEnd: number }> = [];
  BARE_ITEM_MARKER_RE.lastIndex = 0;
  for (
    let match = BARE_ITEM_MARKER_RE.exec(text);
    match !== null;
    match = BARE_ITEM_MARKER_RE.exec(text)
  ) {
    const [, marker, code] = match;
    if (marker === undefined || code === undefined) continue;
    bareMarkers.push({
      marker: marker.trim(),
      code,
      index: match.index,
      lineEnd: match.index + match[0].length,
    });
  }

  // The running-header test below cannot reach these: a page-footer marker's
  // "title" is whatever prose the next page opens with, so every composite it
  // produces is a different string and only the marker line repeats. Count the
  // marker on its own, keyed by `foldForHeadingMatch` rather than `headingKey`:
  // a filing that stamps a bare `Item 1` on every page still writes `Item 1.`
  // for the real heading, and stripping the period would merge the two forms
  // and suppress that as well.
  const markerCounts = new Map<string, number>();
  for (const { marker } of bareMarkers) {
    const key = foldForHeadingMatch(marker);
    markerCounts.set(key, (markerCounts.get(key) ?? 0) + 1);
  }

  for (const { marker, code, index, lineEnd } of bareMarkers) {
    if ((markerCounts.get(foldForHeadingMatch(marker)) ?? 0) >= RUNNING_HEADER_MIN_OCCURRENCES) {
      continue;
    }
    const title = titleAfterMarkerLine(text, lineEnd, maxTitleChars(code));
    if (title !== undefined) add(`${marker} ${title}`, index);
  }

  matches.sort((a, b) => a.index - b.index);

  // Distinct offsets, not raw match count: an all-caps "ITEM 1 BUSINESS" line
  // satisfies both the all-caps and the mixed-case arm, and counting it twice
  // would read three occurrences of one heading as page furniture.
  const positions = new Map<string, Set<number>>();
  for (const { heading, index } of matches) {
    const key = printedKey(heading);
    const seen = positions.get(key) ?? new Set<number>();
    seen.add(index);
    positions.set(key, seen);
  }

  // Keep the later occurrence of a heading (body vs TOC dedup heuristic — also
  // collapses "Part I" TOC vs "PART I" body). Page furniture inverts that: it
  // keeps the first occurrence, or none at all when it is a bare marker.
  // `matches` is offset-sorted, so the first write wins for furniture and the
  // last for everything else. Furniture keeps its first occurrence in a map of
  // its own, so a TOC row or body heading sharing its dedup key in another
  // separator form neither joins the count nor gives way to it.
  const byHeading = new Map<string, FilingHeading>();
  const furniture = new Map<string, FilingHeading>();
  for (const { heading, index } of matches) {
    const printed = printedKey(heading);
    if ((positions.get(printed)?.size ?? 0) >= RUNNING_HEADER_MIN_OCCURRENCES) {
      if (BARE_MARKER_HEADING_RE.test(heading)) continue;
      if (!furniture.has(printed)) furniture.set(printed, { heading, offset: index });
      continue;
    }
    byHeading.set(printedHeadingKey(heading), { heading, offset: index });
  }
  // An all-caps marker line ("ITEM 2.02") matches the all-caps arm on its own
  // and also joins the title below it; when both survive dedup at one offset,
  // the bare entry is the same heading listed twice.
  const entries = [...byHeading.values(), ...furniture.values()];
  const titledOffsets = new Set(
    entries.filter((h) => !BARE_MARKER_HEADING_RE.test(h.heading)).map((h) => h.offset),
  );
  const sorted = entries
    .filter((h) => !(BARE_MARKER_HEADING_RE.test(h.heading) && titledOffsets.has(h.offset)))
    .sort((a, b) => a.offset - b.offset);
  return dropBarePartsTitledLater(sorted);
}

/** Shared by section comparisons and the offset-preserving phrase scan. */
function foldDashes(value: string): string {
  return value.replace(/[\p{Pd}−]/gu, '-');
}

function foldPrintedHeading(value: string): string {
  return value
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Fold a heading or a `section` needle into a comparison form: typographic
 * quotes, dashes and the minus sign become ASCII and every Unicode whitespace run
 * (`\s` covers NBSP and the other space separators) collapses to one plain
 * space, then the result is trimmed and lowercased. EDGAR HTML routinely puts
 * NBSP runs and curly quotes inside headings, so a caller re-sending an
 * outline heading through a UI that normalizes either one otherwise never
 * byte-matches the heading it came from (#106). Deduplication keeps dash style.
 *
 * Comparison-time only — {@link FilingHeading.heading}, the rendered outline,
 * and every character offset keep the document's own bytes.
 */
export function foldForHeadingMatch(value: string): string {
  return foldDashes(foldPrintedHeading(value));
}

/** An Item or Part heading's opening, bare marker included. Non-global: a predicate. */
const STRUCTURAL_HEADING_RE = /^(?:items?\s+\d|part\s+[ivx]{1,4}\b)/i;

/**
 * Whether a heading is an Item or Part heading — the document's structure. Read
 * with its run-in marker spaced ({@link spaceRunInMarker}), so "Part
 * IFinancial Information" is Part I's heading (#180), while a numeral running on
 * into a lowercase letter ("Part Ivory") stays out.
 */
export function isStructuralHeading(h: FilingHeading): boolean {
  return STRUCTURAL_HEADING_RE.test(spaceRunInMarker(h.heading));
}
