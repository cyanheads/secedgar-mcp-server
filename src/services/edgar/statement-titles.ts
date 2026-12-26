/**
 * @fileoverview Finds the financial statement a caller's `section` names, whatever title the filer
 * prints over it.
 * @module services/edgar/statement-titles
 */

import { headingKey, MAX_TITLE_CHARS } from './filing-headings.js';
import { isFigureRow } from './section-lines.js';
import { isTocRow, nextContentLine } from './toc-rows.js';

/** Lines with content read below a title for its figures: past the units, date, and caption rows. */
const LINES_BELOW_TITLE = 24;
/**
 * Figure rows among them that make the title a statement's. The statements of 32
 * sampled annual and quarterly reports print eight or more; a title in an index, or in
 * the list of restated statements in GoPro's 10-K/A, sits over at most five.
 */
const MIN_FIGURE_ROWS = 7;

/** Statement names that mean one statement, each by the name it is compared under. */
const SYNONYMS = new Map([
  ['statement of assets and liabilities', 'balance sheet'],
  ['statement of condition', 'balance sheet'],
  ['statement of financial position', 'balance sheet'],
  ['statement of financial condition', 'balance sheet'],
  ['statement of operation', 'statement of income'],
  ['statement of earning', 'statement of income'],
  ['statement of net income', 'statement of income'],
  ['statement of loss', 'statement of income'],
  ['statement of profit or loss', 'statement of income'],
  ['statement of profit and loss', 'statement of income'],
]);

/**
 * The statement a {@link headingKey} names, or undefined when it names none. The words
 * that differ from filer to filer and from caller to caller go: "consolidated" and its
 * kind, the company's name ("Johnson & Johnson and subsidiaries consolidated balance
 * sheets"), plurals, parentheses, a second statement sharing the title ("… and
 * comprehensive loss"), and word order ("cash flow statement", "statements of cash flows").
 */
function statementName(key: string): string | undefined {
  const name = key
    .replace(/ ?\([^()]*\)/g, '')
    .replace(/'/g, '')
    .replace(/^.+ subsidiar(?:ies|y companies) /, '')
    .replace(/\b(?:combined|condensed|consolidated|interim|unaudited) /g, '')
    .replace(/\b(earning|flow|operation|sheet|statement)s\b/g, '$1')
    .replace(/\b(stockholder|shareholder|shareowner)s\b/g, 'stockholder')
    .replace(/ of changes in /, ' of ')
    .replace(/ and(?: (?:other )?comprehensive (?:earning|income|loss))?$/, '')
    .replace(
      /^(cash flow|(?:comprehensive )?income|profit (?:and|or) loss) statement$/,
      'statement of $1',
    );
  return name === 'balance sheet' || name.startsWith('statement of ')
    ? (SYNONYMS.get(name) ?? name)
    : undefined;
}

/** Whether the lines from `after` on hold a statement's figures. */
function sitsOverFigures(text: string, after: number): boolean {
  let figures = 0;
  let at = after;
  for (let read = 0; read < LINES_BELOW_TITLE; read++) {
    const below = nextContentLine(text, at);
    if (below === undefined) return false;
    if (isFigureRow(below.line) && ++figures === MIN_FIGURE_ROWS) return true;
    at = below.end;
  }
  return false;
}

/**
 * The financial statement `section` names: the first line of `text` that prints a title
 * of it ({@link statementName}) over figures, a consolidated one first, since a report
 * goes on to the parent company's own. Undefined when `section` names no statement or
 * the document prints none under such a title.
 */
export function findStatement(
  text: string,
  section: string,
): { offset: number; title: string } | undefined {
  const wanted = statementName(headingKey(section));
  if (wanted === undefined) return;
  let first: { offset: number; title: string } | undefined;
  for (let start = 0; start < text.length; ) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end);
    const offset = start + line.length - line.trimStart().length;
    start = end + 1;
    if (!/statement|sheet/i.test(line)) continue;
    // A filer can set its own name beside the title, in the next cell or past a run of spaces.
    const title = line.trim().split(/\t|\s{3,}/, 1)[0] ?? '';
    if (title.length > MAX_TITLE_CHARS) continue;
    const key = headingKey(title);
    if (statementName(key) !== wanted) continue;
    if (isTocRow(text, line, start) || !sitsOverFigures(text, start)) continue;
    if (key.includes('consolidated ')) return { offset, title };
    first ??= { offset, title };
  }
  return first;
}
