/**
 * @fileoverview Reads the SGML wrapper of an EDGAR submission file: its `<TEXT>` bodies, which of
 * them hold text, and the form each is converted in.
 * @module services/edgar/sgml-submission
 */

/** EDGAR writes the SGML body wrapper uppercase; an inline SVG `<text>` element is not one. */
const TEXT_OPEN = '<TEXT>';
const TEXT_CLOSE = '</TEXT>';
/**
 * A `<TEXT>` body holds HTML when one of these tags opens anywhere in it. The
 * list is broad on purpose: misreading HTML as plain text would wreck it, while
 * misreading plain text as HTML is only the pre-#136 conversion. `\b` keeps the
 * SGML tags plain bodies carry (`<PAGE>`, `<PDF>`, EX-27's `<PP&E>` and
 * `<PERIOD-TYPE>`) from tripping `<p`, and `<table` is absent because EDGAR
 * ASCII tables are `<TABLE>`. `<xml` keeps XML bodies (Form 4 and the like in a
 * full submission) on the HTML path.
 */
const HTML_BODY_RE = /<(?:html|body|p|div|br|font|tr|td|xml)\b/i;
/** Any tag a plain body carries — `<TABLE>`, `<CAPTION>`, `<S>`, `<C>`, `<FN>`, EX-27 fields. */
const SGML_TAG_RE = /<[A-Za-z/!?][^<>]*>/g;
/** html-to-text converts only `<body>` elements when the input holds one. */
const BODY_TAG_RE = /<body\b/i;
/**
 * A uuencoded payload — a GRAPHIC, ZIP, or EXCEL document, or a PDF behind its
 * `<PDF>` tag. Most classify as plain; a PDF's encoded lines can also spell out
 * an HTML-looking tag (`<BR`) and pass {@link HTML_BODY_RE}.
 */
const UUENCODED_BODY_RE = /^\s*(?:<PDF>\s*)?begin [0-7]{3,4} /;
const FILENAME_TAG = '<FILENAME>';
const TYPE_TAG = '<TYPE>';
/**
 * The submission `<TYPE>` EDGAR gives the files its XBRL renderer generates —
 * the `R1.htm`, `R2.htm`, … viewer pages, `Show.js`, `report.css`, and
 * `FilingSummary.xml`, all described `IDEA: XBRL DOCUMENT`. No filed document
 * carries it: an inline-XBRL primary is typed by its form, an exhibit `EX-…`.
 */
const RENDERER_TYPE = 'XML';
/**
 * Plain-text documents a modern full submission carries that no one reads as
 * text: XBRL schemas and linkbases, and the EDGAR renderer's stylesheet,
 * script, and metadata files.
 */
const MACHINE_READABLE_EXTENSIONS = new Set(['xml', 'xsd', 'css', 'js', 'json']);

/** One `<TEXT>` body of an SGML file, as offsets into it. */
interface TextBody {
  /** False when no `</TEXT>` follows, so the body runs to the end of the input. */
  closed: boolean;
  /** Where the body ends: at its `</TEXT>`. */
  end: number;
  /** Where this document's header begins: past the previous body's `</TEXT>`. */
  headerStart: number;
  /** Where its `<TEXT>` tag opens, which ends the header. */
  open: number;
  /** Where the body starts, past that tag. */
  start: number;
}

/**
 * Every `<TEXT>` body of an SGML file in one forward scan: each runs from its
 * opener to the first `</TEXT>` after it. An opener with no closer after it is the
 * last one yielded, since no later opener can have one either.
 */
function* textBodies(sgml: string): Generator<TextBody> {
  let headerStart = 0;
  for (;;) {
    const open = sgml.indexOf(TEXT_OPEN, headerStart);
    if (open === -1) return;
    const start = open + TEXT_OPEN.length;
    const close = sgml.indexOf(TEXT_CLOSE, start);
    const closed = close !== -1;
    const end = closed ? close : sgml.length;
    yield { closed, end, headerStart, open, start };
    if (!closed) return;
    headerStart = close + TEXT_CLOSE.length;
  }
}

/**
 * Render one plain-text `<TEXT>` body as a `<pre>` block: every tag dropped,
 * then `&`, `<`, and `>` escaped so the parser reads the rest as text. Tags are
 * dropped rather than left to the parser because it formats `<TABLE>` and
 * `<CAPTION>` as blocks, which breaks the `<pre>` whitespace, and a stray `<word`
 * in prose would swallow the text up to the next `>`. Dropping them matches what
 * the parser already did with tags it does not know, so the text content is
 * unchanged; only the lines and the column-aligning spaces survive now.
 */
function plainTextBodyAsPre(body: string): string {
  const text = body
    .replace(SGML_TAG_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<pre>${text}</pre>`;
}

/**
 * The value on the last `tag` line of a document header — the input between the
 * previous `</TEXT>` and this document's `<TEXT>`, so its last `<TYPE>` and
 * `<FILENAME>` are this document's.
 */
function headerValue(header: string, tag: string): string | undefined {
  const at = header.lastIndexOf(tag);
  if (at === -1) return;
  const lineEnd = header.indexOf('\n', at);
  return header.slice(at + tag.length, lineEnd === -1 ? undefined : lineEnd).trim();
}

/** Whether a document's header names a machine-readable file, by its `<FILENAME>` extension. */
function isMachineReadable(header: string): boolean {
  const filename = headerValue(header, FILENAME_TAG) ?? '';
  const dot = filename.lastIndexOf('.');
  return dot !== -1 && MACHINE_READABLE_EXTENSIONS.has(filename.slice(dot + 1).toLowerCase());
}

/**
 * Wrap every plain-text SGML `<TEXT>` body in `<pre>` so the conversion keeps
 * its line breaks (#136). The parser collapses each newline run to a space, and a
 * plain-text filing body lost the line structure `detectHeadings` anchors on —
 * a pre-2001 full submission or a 2000s ASCII primary document came back with an
 * empty outline. A body holding HTML is left untouched, so input with no plain
 * body reaches the parser byte-identical and converts exactly as before.
 *
 * When the input holds a `<body>` element, the parser converts only `<body>`
 * elements, so a submission with an HTML document lost its plain exhibits (#159).
 * There each plain `<pre>` goes inside a `<body>` of its own, and so does an HTML
 * document with no `<body>` tag (a run of `<P>`/`<TABLE>` fragments), so every
 * document converts in order, separated by the same block break the parser
 * already puts between two HTML documents. The SEC header stays outside, dropped
 * as it always was for these submissions. A machine-readable file is cut from the
 * input, and so is a renderer file ({@link RENDERER_TYPE}), since its viewer pages
 * carry `<body>` elements of their own (#160). Input with no `<body>` — a
 * plain-only submission — converts whole, header included.
 *
 * A uuencoded payload is cut from either kind: no one reads it as text, and one
 * large image outweighs the documents around it.
 *
 * A body with no closer ({@link textBodies}) is left as it is.
 */
export function preservePlainTextBodies(sgml: string): string {
  const bodyElementsOnly = BODY_TAG_RE.test(sgml);
  let out = '';
  let copied = 0;
  for (const { headerStart, open, start, end, closed } of textBodies(sgml)) {
    if (!closed) break;
    const body = sgml.slice(start, end);
    let replacement: string | undefined;
    if (UUENCODED_BODY_RE.test(body)) replacement = '';
    else if (!bodyElementsOnly) {
      if (!HTML_BODY_RE.test(body)) replacement = plainTextBodyAsPre(body);
    } else {
      const header = sgml.slice(headerStart, open);
      if (headerValue(header, TYPE_TAG)?.toUpperCase() === RENDERER_TYPE) replacement = '';
      else if (!HTML_BODY_RE.test(body)) {
        replacement = isMachineReadable(header) ? '' : `<body>${plainTextBodyAsPre(body)}</body>`;
      } else if (!BODY_TAG_RE.test(body) && !isMachineReadable(header)) {
        replacement = `<body>${body}</body>`;
      }
    }
    if (replacement !== undefined) {
      out += sgml.slice(copied, start) + replacement;
      copied = end;
    }
  }
  return copied === 0 ? sgml : out + sgml.slice(copied);
}

/** Whether a `<TEXT>` body holds nothing but whitespace and SGML tags such as `<PAGE>`. */
function isBlankBody(body: string): boolean {
  return body.replace(SGML_TAG_RE, '').trim() === '';
}

/**
 * Whether an archive document holds no text (#343). Its SGML wrapper extracts to a
 * line of its own (`TEXT-EXTRACT 2 filename2.txt`), so the `<TEXT>` bodies decide,
 * and the whole document does when it has no wrapper.
 */
export function isBlankDocument(document: string): boolean {
  let wrapped = false;
  for (const { start, end } of textBodies(document)) {
    if (!isBlankBody(document.slice(start, end))) return false;
    wrapped = true;
  }
  return wrapped || isBlankBody(document);
}

/**
 * The `<FILENAME>` of every encoded document in a full submission that holds no
 * readable one (#343): each `<TEXT>` body is a uuencoded payload or blank, and at
 * least one is encoded. `undefined` when any body holds text, and for a file with
 * no encoded body. An encoded document with no filename is an empty string.
 */
export function encodedDocumentNames(sgml: string): string[] | undefined {
  const names: string[] = [];
  for (const { headerStart, open, start, end } of textBodies(sgml)) {
    const body = sgml.slice(start, end);
    if (UUENCODED_BODY_RE.test(body)) {
      names.push(headerValue(sgml.slice(headerStart, open), FILENAME_TAG) ?? '');
    } else if (!isBlankBody(body)) return;
  }
  return names.length > 0 ? names : undefined;
}
