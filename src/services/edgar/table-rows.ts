/**
 * @fileoverview Prints an HTML table as one line per row, its cells separated by tabs: the `table`
 * formatter of the filing conversion.
 * @module services/edgar/table-rows
 */

import type { DomNode, FormatCallback, FormatOptions, RecursiveCallback } from 'html-to-text';
import {
  isConvertWhitespace,
  SENTINEL_CLOSE,
  SENTINEL_OPEN,
  SENTINEL_RE,
  sentinelEnd,
  sentinelStart,
  sentinelsIn,
} from './link-markers.js';

/** The text builder a formatter writes to. */
type TextBuilder = Parameters<FormatCallback>[2];

/**
 * The widest field run a cell's `colspan` opens. Workiva tables in a 14-filing
 * sample reach 51; HTML's own cap is 1,000, and a run that wide would print ~45
 * tabs per input character, so a crafted table could inflate the text far past
 * its input.
 */
const MAX_TABLE_COLSPAN = 100;
/**
 * How many wrapper levels between the table and its rows (or a row and its
 * cells) {@link formatTableRows} reads through: `thead`/`tbody`/`tfoot`, and the
 * `font` or `form` an older filing wraps rows in. Deeper markup is printed as a
 * field of its own, its text kept.
 */
const MAX_TABLE_WRAPPER_DEPTH = 8;
/** The `colspan` {@link formatTableRows} gives content outside any cell, marking it for the printer. */
const LOOSE_FIELD = 0;

/**
 * What a node is to {@link formatTableRows}: a row, a cell, a wrapper holding
 * either, nothing to print (a comment, or text the parser reads as whitespace),
 * or content to print as a field of its own.
 */
function tableNodeKind(
  node: DomNode,
  depth: number,
): 'blank' | 'cell' | 'other' | 'row' | 'wrapper' {
  if (node.type === 'comment') return 'blank';
  if (node.type === 'text') {
    const data = node.data ?? '';
    for (let at = 0; at < data.length; at++) {
      if (!isConvertWhitespace(data.charCodeAt(at))) return 'other';
    }
    return 'blank';
  }
  if (node.type !== 'tag') return 'other';
  if (node.name === 'tr') return 'row';
  if (node.name === 'td' || node.name === 'th') return 'cell';
  if (node.name === 'table') return 'other';
  return holdsTableStructure(node, MAX_TABLE_WRAPPER_DEPTH - depth) ? 'wrapper' : 'other';
}

/** Whether a row or cell sits within `levels` levels below `node`, no nested table crossed. */
function holdsTableStructure(node: DomNode, levels: number): boolean {
  if (levels <= 0) return false;
  return node.children.some(
    (child) =>
      child.type === 'tag' &&
      child.name !== 'table' &&
      (child.name === 'tr' ||
        child.name === 'td' ||
        child.name === 'th' ||
        holdsTableStructure(child, levels - 1)),
  );
}

/** A cell's `colspan` as HTML reads it (leading digits), 1 when absent or invalid, at most {@link MAX_TABLE_COLSPAN}. */
function colspanOf(cell: DomNode): number {
  const colspan = Number.parseInt(String(cell.attribs?.colspan ?? ''), 10);
  return colspan >= 1 ? Math.min(colspan, MAX_TABLE_COLSPAN) : 1;
}

/**
 * The `table` formatter (#257): each row prints as one line, each cell as one
 * field, fields joined by a tab. html-to-text's own `table` format prints a
 * table as a plain block unless the table is listed in its deprecated `tables`
 * option, so rows and cells got no breaks: an inline-XBRL statement whose cells
 * hold spans came back as one line with labels run into their figures, and a
 * table whose cells hold `<p>` lost its rows. Its `dataTable` format pads
 * columns to a width and wraps cells, which interleaves a cell's second line
 * with its neighbours' first (814 multi-word cell texts no longer contiguous over
 * 14 filings) and counts the #239 link sentinels into column widths, so the text
 * changes once they are stripped.
 *
 * Rows are the table's `tr` elements, read through `thead`/`tbody`/`tfoot` and
 * any other wrapper holding rows (up to {@link MAX_TABLE_WRAPPER_DEPTH} levels);
 * cells outside any row print as a row of their own. Every other node — a
 * caption, stray text, content between a row's cells — prints in its place as a
 * field, so no text the block format printed is lost. Rowspan is ignored. Line
 * breaks before and after the table are a block's, as the `table` format had.
 */
export function formatTableRows(
  elem: DomNode,
  walk: RecursiveCallback,
  builder: TextBuilder,
  formatOptions: FormatOptions,
): void {
  const field = (nodes: DomNode[], colspan: number) => {
    builder.openTableCell();
    walk(nodes, builder);
    builder.closeTableCell({ colspan, rowspan: 1 });
  };
  const cells = (nodes: DomNode[], depth: number) => {
    let loose: DomNode[] = [];
    for (const node of nodes) {
      const kind = tableNodeKind(node, depth);
      if (kind === 'blank') continue;
      if (kind === 'other') {
        loose.push(node);
        continue;
      }
      if (loose.length > 0) field(loose, LOOSE_FIELD);
      loose = [];
      if (kind === 'cell') field(node.children, colspanOf(node));
      else cells(node.children, depth + 1);
    }
    if (loose.length > 0) field(loose, LOOSE_FIELD);
  };
  const rows = (nodes: DomNode[], depth: number) => {
    let outsideRows: DomNode[] = [];
    const flush = () => {
      if (outsideRows.length === 0) return;
      builder.openTableRow();
      cells(outsideRows, depth);
      builder.closeTableRow();
      outsideRows = [];
    };
    for (const node of nodes) {
      const kind = tableNodeKind(node, depth);
      if (kind === 'blank') continue;
      if (kind === 'row') {
        flush();
        builder.openTableRow();
        cells(node.children, depth + 1);
        builder.closeTableRow();
      } else if (kind === 'wrapper') {
        flush();
        rows(node.children, depth + 1);
      } else {
        outsideRows.push(node);
      }
    }
    flush();
  };
  builder.openTable();
  rows(elem.children, 0);
  builder.closeTable({
    tableToString: printTableRows,
    leadingLineBreaks: formatOptions.leadingLineBreaks ?? 1,
    trailingLineBreaks: formatOptions.trailingLineBreaks ?? 1,
  });
}

/** Whether a character is whitespace as `String.prototype.trim` reads it, NBSP included. */
const isTrimSpace = (char: string) => /\s/.test(char);

/** Whether a character is one of html-to-text's whitespace characters ({@link isConvertWhitespace}); NBSP is not. */
const isConvertSpace = (char: string) => isConvertWhitespace(char.charCodeAt(0));

/**
 * `text` with its ends trimmed of `space` — by default whitespace as
 * `String.prototype.trim` reads it, NBSP included — while every #239 sentinel at
 * either end is kept, so a marked field trims to the unmarked field plus its
 * sentinels. Two passes over the ends, each sentinel read once.
 */
function trimField(text: string, isSpace: (char: string) => boolean = isTrimSpace): string {
  let start = 0;
  for (let next = 0; start < text.length; start = next) {
    next = text.charAt(start) === SENTINEL_OPEN ? sentinelEnd(text, start) : -1;
    if (next === -1 && isSpace(text.charAt(start))) next = start + 1;
    if (next === -1) break;
  }
  let end = text.length;
  for (let previous = 0; end > start; end = previous) {
    previous = text.charAt(end - 1) === SENTINEL_CLOSE ? sentinelStart(text, end) : -1;
    if (previous === -1 && isSpace(text.charAt(end - 1))) previous = end - 1;
    if (previous === -1) break;
  }
  return sentinelsIn(text.slice(0, start)) + text.slice(start, end) + sentinelsIn(text.slice(end));
}

/** `line` with its trailing tabs removed, any sentinel among them kept at the line's end. */
function trimTrailingTabs(line: string): string {
  let end = line.length;
  for (let previous = 0; end > 0; end = previous) {
    previous = line.charAt(end - 1) === SENTINEL_CLOSE ? sentinelStart(line, end) : -1;
    if (previous === -1 && line.charAt(end - 1) === '\t') previous = end - 1;
    if (previous === -1) break;
  }
  return line.slice(0, end) + line.slice(end).replaceAll('\t', '');
}

/** A table cell as html-to-text hands it to {@link printTableRows}. */
type TableField = { colspan: number; text: string };

/** Whether a trimmed field holds text beyond the #239 sentinels. */
function holdsText(field: TableField): boolean {
  return field.text.replace(SENTINEL_RE, '') !== '';
}

/**
 * Print {@link formatTableRows}' rows, one line each, by how many of a row's
 * fields hold text:
 *
 * - Two or more: a data row. Each field's own line breaks and tabs (a nested
 *   table's) fold to one space, since a break inside a cell would split the
 *   row; a `colspan` of N is followed by N−1 empty fields, so a period's figures
 *   stay under its header's span; fields are joined by a tab, trailing tabs
 *   trimmed.
 * - One: a layout row — a spacer cell beside a paragraph, a caption cell, a
 *   one-cell wrapper around a nested table. It prints its text as the block
 *   layout did: line breaks and a nested table's rows kept, no empty fields, and
 *   only html-to-text's whitespace trimmed, so an NBSP-indented caption stays
 *   indented and out of the outline as before (Goldman Sachs' committee table
 *   "  COMPENSATION"). SEC's 13D rendering sets the filer's Item paragraphs in
 *   such a row (#216).
 * - None: nothing.
 *
 * A data row's fields are trimmed of all whitespace, NBSP included. No padding,
 * no wrapping. Every trim and emptiness test passes over the #239 sentinels, so
 * the marked conversion strips to the unmarked one byte for byte: a sentinel at a
 * field's end stays at the trimmed end, a layout row keeps its empty fields'
 * sentinels in document order around its text, and the sentinels of a field or
 * row that prints nothing move to the start of the next field or row that does
 * (to the end of the last row when none follows). A table printing no row drops
 * its sentinels, so a target in it records no link, as a target with no text
 * after it does.
 */
function printTableRows(rows: TableField[][]): string {
  const lines: string[] = [];
  let carried = '';
  for (const row of rows) {
    const fields = row.map((cell) => ({
      colspan: cell.colspan,
      raw: cell.text,
      text: trimField(cell.text),
    }));
    const textFields = fields.filter(holdsText).length;
    if (textFields === 0) {
      // A field without text trims to its sentinels alone.
      carried += fields.map((field) => field.text).join('');
      continue;
    }
    const line =
      textFields === 1
        ? fields
            .map((field) => (holdsText(field) ? trimField(field.raw, isConvertSpace) : field.text))
            .join('')
        : printDataRow(fields);
    lines.push(carried + line);
    carried = '';
  }
  if (carried !== '' && lines.length > 0) lines[lines.length - 1] += carried;
  return lines.join('\n');
}

/**
 * One data row of {@link printTableRows}: trimmed fields folded and tab-joined,
 * content outside a cell with no text dropped, its sentinels handed on.
 */
function printDataRow(fields: TableField[]): string {
  const printed: string[] = [];
  let pending = '';
  for (const field of fields) {
    if (field.colspan === LOOSE_FIELD && !holdsText(field)) {
      pending += field.text;
      continue;
    }
    printed.push(
      pending + field.text.replace(/[ \t\n]+/g, (run) => (/[\t\n]/.test(run) ? ' ' : run)),
    );
    pending = '';
    for (let k = 1; k < field.colspan; k++) printed.push('');
  }
  return trimTrailingTabs(printed.join('\t')) + pending;
}
