/**
 * @fileoverview Converts a filing document, HTML or an SGML submission, to plain text.
 * @module services/edgar/filing-to-text
 */

import type { HtmlToTextOptions } from 'html-to-text';
import { convert } from 'html-to-text';
import { formatImage, formatInput } from './form-controls.js';
import { type InDocumentLink, markInDocumentLinks, stripSentinels } from './link-markers.js';
import { preservePlainTextBodies } from './sgml-submission.js';
import { formatTableRows } from './table-rows.js';

/**
 * html-to-text walks the DOM recursively, so markup nested deeply enough overflows
 * the stack (#118). `maxDepth` stops the walk and prints `ellipsis` in place of
 * what lies below. The bound has to hold on both runtimes this server ships under:
 * a fresh Node process overflows at about 1,360 levels of nested lists (its most
 * stack-hungry shape) and Bun near 13,000, so 512 leaves Node over 2.5× headroom
 * while sitting far above real filings — HTML documents measure under 25 levels,
 * and a legacy text document under 100 once its `<PAGE>` markers are neutralized
 * (see {@link neutralizePageMarkers}). `limits` deep-merges with the library's
 * defaults, so `maxInputLength` turns off its own cut, which it makes without
 * telling the caller; {@link readFilingText} makes that cut and reports it.
 *
 * SEC's XSL rendering of a structured form (#216) prints filer-written text — a
 * 13D's Items, a reporting person's cover-page note — in `div.largetext`, styled
 * `white-space: pre-wrap`, so its line breaks are the filer's paragraphs. The
 * parser ignores CSS, so that div takes the `pre` formatter, which keeps the
 * text's whitespace as the stylesheet shows it, with a plain div's single line
 * break before and after.
 *
 * A table prints one row per line, its cells tab-separated
 * ({@link formatTableRows}, #257). A ticked box prints `[x]` and an unticked one `[ ]`
 * ({@link formatImage}, {@link formatInput}, #368); no other image prints anything.
 */
const CONVERT_OPTIONS: HtmlToTextOptions = {
  wordwrap: false,
  formatters: { controlImage: formatImage, input: formatInput, tableRows: formatTableRows },
  selectors: [
    { selector: 'a', options: { ignoreHref: true } },
    { selector: 'img', format: 'controlImage' },
    { selector: 'input', format: 'input' },
    { selector: 'table', format: 'tableRows' },
    {
      selector: 'div.largetext',
      format: 'pre',
      options: { leadingLineBreaks: 1, trailingLineBreaks: 1 },
    },
  ],
  limits: { maxDepth: 512, ellipsis: '[…]', maxInputLength: Number.POSITIVE_INFINITY },
};

/**
 * The most markup converted, since the parser holds the whole document in memory.
 * Counted after {@link stripUnprintedMarkup}: the largest annual report sampled,
 * HSBC's 57-million-character 20-F (0001089113-26-000010), is 7.8 million then.
 * Past it are data files, such as an asset-backed issuer's loan-level XML.
 */
const MAX_CONVERT_CHARS = 16_777_216;

/** A filing document as text. */
export interface FilingText {
  /** The document's own links, in text order, as offsets into `text` (#239). */
  links: InDocumentLink[];
  text: string;
  /** Characters of markup past {@link MAX_CONVERT_CHARS}, whose text is missing; 0 for a whole document. */
  unread: number;
}

/**
 * Replace legacy SGML `<PAGE>` markers with a line break before parsing. The
 * parser never closes them, so each page nests one level below the last and a
 * text document's depth grows with its page count — an 800-page document would
 * be cut at {@link CONVERT_OPTIONS}' depth limit partway through. The marker
 * contributes no text of its own; in a plain-text body the line break stands
 * where the page broke (see {@link preservePlainTextBodies}).
 */
function neutralizePageMarkers(html: string): string {
  return html.replace(/<PAGE>/gi, '\n');
}

/**
 * Drop the markup of a modern filing that prints nothing: the `<ix:header>` block
 * of hidden XBRL facts, every other `ix:` tag (its content stays), and `style`
 * attributes, which the parser ignores. Inline XBRL filers style every span, so
 * the attributes are most of a report — 20.5 of the 24.9 million characters in
 * ASML's 20-F (0001628280-26-011378), whose financial statements fall past
 * {@link MAX_CONVERT_CHARS} while they are kept. Every pass is linear: a header
 * with no closer ends its scan, and neither pattern reads past the next `<`.
 */
function stripUnprintedMarkup(html: string): string {
  const opener = /<ix:header\b/gi;
  const closer = /<\/ix:header>/gi;
  const kept: string[] = [];
  let copied = 0;
  for (let open = opener.exec(html); open !== null; open = opener.exec(html)) {
    closer.lastIndex = open.index;
    if (closer.exec(html) === null) break;
    kept.push(html.slice(copied, open.index));
    copied = closer.lastIndex;
    opener.lastIndex = copied;
  }
  kept.push(html.slice(copied));
  return kept
    .join('')
    .replace(/<\/?ix:[^<>]*>/gi, '')
    .replace(/(<[a-z][^<>]*?)\sstyle="[^"]*"/gi, '$1');
}

/** A tag that closes a document's body, or one that opens a document or ends its `<TEXT>` wrapper. */
const DOCUMENT_EDGE_RE = /<\/(?:body|html)\s*>|<(?:body|head|html)\b|<\/TEXT>/gi;
const DOCUMENT_CLOSER_RE = /^<\/(?:body|html)/i;

/**
 * Drop each `</body>` or `</html>` that more of the same document follows (#368). SEC's renderings
 * of Forms N-MFP3, SBSE, and SBSE-A close both after a title block and put the whole report behind
 * them, where the parser, which converts only what `<body>` holds, read none of it. Browsers show
 * such markup as part of the body. What follows a closer belongs to its document up to the next `<html>`,
 * `<head>`, or `<body>`, or the end of the `<TEXT>` it sits in; when that is nothing but
 * whitespace and closers, every closer stays. One forward pass: closers wait until the first
 * character of either kind settles them.
 */
function reopenClosedBodies(html: string): string {
  const visible = /\S/g;
  const kept: string[] = [];
  let copied = 0;
  let waiting: Array<{ end: number; start: number }> = [];
  /** Drop the waiting closers when something stands between `from` and the edge at `to`. */
  const settle = (from: number, to: number) => {
    if (waiting.length === 0) return;
    visible.lastIndex = from;
    if ((visible.exec(html)?.index ?? to) >= to) return;
    for (const { end, start } of waiting) {
      kept.push(html.slice(copied, start));
      copied = end;
    }
    waiting = [];
  };
  let from = 0;
  for (const { 0: tag, index } of html.matchAll(DOCUMENT_EDGE_RE)) {
    settle(from, index);
    from = index + tag.length;
    if (DOCUMENT_CLOSER_RE.test(tag)) waiting.push({ end: from, start: index });
    else waiting = [];
  }
  settle(from, html.length);
  return copied === 0 ? html : kept.join('') + html.slice(copied);
}

/** The markup `convert()` receives: an SGML submission's readable documents, or the HTML as filed. */
function convertibleMarkup(html: string): string {
  return preservePlainTextBodies(
    neutralizePageMarkers(reopenClosedBodies(stripUnprintedMarkup(html))),
  );
}

/**
 * A filing document's text and its in-document links. Every readable document of
 * an SGML submission converts in order, plain-text `<TEXT>` bodies keeping their
 * lines ({@link preservePlainTextBodies}).
 *
 * The links come from sentinels placed in the input before the first character
 * rendered as text after each link's and target's start tag, and read back out of
 * the output, so the text is byte-identical to an unmarked conversion (#239).
 * Input that already holds a sentinel is converted unmarked and yields no links.
 */
export function readFilingText(html: string): FilingText {
  const markup = convertibleMarkup(html);
  const input = markup.slice(0, MAX_CONVERT_CHARS);
  const unread = markup.length - input.length;
  const marking = markInDocumentLinks(input);
  if (marking === undefined) return { links: [], text: convert(input, CONVERT_OPTIONS), unread };
  const { offsets, text } = stripSentinels(
    convert(marking.marked, CONVERT_OPTIONS),
    marking.markers,
  );
  const links: InDocumentLink[] = [];
  for (const link of marking.links) {
    const offset = offsets[link.marker] ?? -1;
    const target = offsets[link.target] ?? -1;
    if (offset !== -1 && target !== -1) links.push({ offset, target });
  }
  return { links, text, unread };
}

/** A filing document's text alone, as {@link readFilingText} gives it. */
export function filingToExtract(html: string): string {
  return convert(convertibleMarkup(html).slice(0, MAX_CONVERT_CHARS), CONVERT_OPTIONS);
}
