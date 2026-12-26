/**
 * @fileoverview Follows a document's own links through the HTML conversion: marks each link and
 * its target in the input, and reads the marks back out of the text as offsets.
 * @module services/edgar/link-markers
 */

/**
 * One in-document link of an extraction (#239): where the link's text starts and
 * where the text after its target begins, both as offsets into the extracted
 * text. A target is the first element carrying the link's fragment as its `id`,
 * else the first `<a>` carrying it as its `name`, as a browser resolves it.
 */
export interface InDocumentLink {
  offset: number;
  target: number;
}

/**
 * The sentinels that frame a marker's index in the input `convert()` receives
 * (#239): two noncharacters, distinct so the strip pass reads the decimal index
 * between them. The parser passes them through as text and no case transform
 * changes them or the digits, so each lands in the output where its text does.
 */
export const SENTINEL_OPEN = '﷐';
export const SENTINEL_CLOSE = '﷑';

/**
 * The named references the parser decodes to one of its whitespace characters:
 * a tab, a line feed, and five spellings of U+200B. Named references are
 * case-sensitive, so `&tab;` stays text.
 */
const WHITESPACE_NAMED_REFERENCES = [
  '&Tab;',
  '&NewLine;',
  '&ZeroWidthSpace;',
  '&NegativeVeryThinSpace;',
  '&NegativeThinSpace;',
  '&NegativeMediumSpace;',
  '&NegativeThickSpace;',
];

/**
 * Whether a code unit is one of html-to-text's whitespace characters
 * (`whitespaceCharacters`: space, tab, CR, LF, form feed, U+200B), which it
 * collapses and trims. NBSP is not one: the parser keeps it as text.
 */
export function isConvertWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x200b
  );
}

/** Whether a code unit is an ASCII letter — the first character of a tag name. */
function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

/** Whether a code unit is HTML's ASCII whitespace, which ends a tag or attribute name and an unquoted value. */
function isHtmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

/**
 * The code point a numeric character reference at `at` (`&#…`) decodes to, and
 * the index just past it, or undefined when `at` opens none. It takes every
 * digit that follows and its `;` is optional, as the parser reads it: `&#32` is
 * a space, and `&#x9b` is U+009B, not a tab and a `b`. A value past U+10FFFF,
 * which the parser replaces, is clamped there.
 */
function numericReference(html: string, at: number): { end: number; value: number } | undefined {
  const hex = (html.charCodeAt(at + 2) | 0x20) === 0x78; /* x or X */
  const digits = at + (hex ? 3 : 2);
  let end = digits;
  let value = 0;
  for (; end < html.length; end++) {
    const digit = Number.parseInt(html.charAt(end), hex ? 16 : 10);
    if (Number.isNaN(digit)) break;
    value = Math.min(value * (hex ? 16 : 10) + digit, 0x110000);
  }
  if (end === digits) return;
  return { end: html.charCodeAt(end) === 0x3b /* ; */ ? end + 1 : end, value };
}

/**
 * The index just past a character reference at `at` that the parser decodes to
 * one of its whitespace characters, or -1 when the reference at `at` decodes to
 * anything else.
 */
function whitespaceReferenceEnd(html: string, at: number): number {
  if (html.charCodeAt(at + 1) !== 0x23 /* # */) {
    const named = WHITESPACE_NAMED_REFERENCES.find((name) => html.startsWith(name, at));
    return named === undefined ? -1 : at + named.length;
  }
  const reference = numericReference(html, at);
  return reference && isConvertWhitespace(reference.value) ? reference.end : -1;
}

/**
 * Whether `input` holds a sentinel, literal or as a numeric reference the parser
 * decodes to one (`&#xFDD0;`, `&#64977`). One forward pass over the `&#` openers.
 */
function holdsSentinel(input: string): boolean {
  if (input.includes(SENTINEL_OPEN) || input.includes(SENTINEL_CLOSE)) return true;
  for (let at = input.indexOf('&#'); at !== -1; ) {
    const reference = numericReference(input, at);
    if (reference?.value === 0xfdd0 || reference?.value === 0xfdd1) return true;
    at = input.indexOf('&#', reference?.end ?? at + 2);
  }
  return false;
}

/** The index of the first `</name` at or after `from`, any case, or -1 — a `script` or `style` body's end. */
function rawTextEnd(html: string, name: string, from: number): number {
  for (let at = html.indexOf('</', from); at !== -1; at = html.indexOf('</', at + 2)) {
    if (html.slice(at + 2, at + 2 + name.length).toLowerCase() === name) return at;
  }
  return -1;
}

/** What one start tag names: its fragment link and its target names. */
interface TagAnchors {
  /** The fragment an `<a href="#…">` points to. */
  href?: string | undefined;
  /** The element's `id`. */
  id?: string | undefined;
  /** An `<a>` element's `name`. */
  name?: string | undefined;
}

/**
 * The `href`, `id`, and `name` attributes of a start tag whose attributes run
 * from `from` to `to` (the closing `>`), read by hand: names are
 * case-insensitive, values quoted with `"` or `'` or unquoted, and a quote left
 * open ends at `to`. Every index is read once, so the pass stays linear.
 */
function readTagAnchors(html: string, tag: string, from: number, to: number): TagAnchors {
  const anchors: TagAnchors = {};
  const endsName = (code: number) =>
    isHtmlSpace(code) || code === 0x2f /* / */ || code === 0x3d; /* = */
  for (let at = from; at < to; ) {
    if (endsName(html.charCodeAt(at))) {
      at++;
      continue;
    }
    const nameStart = at;
    while (at < to && !endsName(html.charCodeAt(at))) at++;
    const attribute = html.slice(nameStart, at).toLowerCase();
    while (at < to && isHtmlSpace(html.charCodeAt(at))) at++;
    if (at >= to || html.charCodeAt(at) !== 0x3d /* = */) continue;
    at++;
    while (at < to && isHtmlSpace(html.charCodeAt(at))) at++;
    const quote = html.charAt(at);
    let value: string;
    if (quote === '"' || quote === "'") {
      let close = at + 1;
      while (close < to && html.charAt(close) !== quote) close++;
      value = html.slice(at + 1, close);
      at = close + 1;
    } else {
      const valueStart = at;
      while (at < to && !isHtmlSpace(html.charCodeAt(at))) at++;
      value = html.slice(valueStart, at);
    }
    if (attribute === 'id') anchors.id ??= value;
    else if (tag === 'a' && attribute === 'name') anchors.name ??= value;
    else if (tag === 'a' && attribute === 'href') {
      const href = value.trim();
      if (href.length > 1 && href.startsWith('#')) anchors.href ??= href.slice(1);
    }
  }
  return anchors;
}

/** One link or target the markup scan found, at the next text character after its start tag (-1: none). */
interface MarkupAnchor {
  at: number;
  fragment: string;
  kind: 'href' | 'id' | 'name';
}

/**
 * Every fragment link and fragment target in `html`, each placed at the first
 * character the parser renders as text after its start tag: tags, comments,
 * `script` and `style` bodies, and its whitespace — literal or a reference — are
 * passed over, so a mark there joins the next word instead of standing alone. A
 * mark right after the tag would leave a blank line where an empty target `div`
 * sits, and a doubled space after an empty link before a `&#8203;` cell.
 *
 * One forward pass: a `<` opening a tag (a letter, `/`, `!`, or `?` after it)
 * reads to the next `>`, and one with no `>` after it ends the scan, since the
 * parser renders nothing past it either; a `script` or `style` body runs to its
 * closer, and one with no closer ends the scan too. Anchors waiting for text are
 * held until the next text character, which places them all at once; while none
 * waits, the scan jumps from text to the next `<`.
 */
function scanMarkupAnchors(html: string): MarkupAnchor[] {
  const anchors: MarkupAnchor[] = [];
  let waiting = 0;
  const place = (at: number) => {
    for (let k = anchors.length - waiting; k < anchors.length; k++) {
      const anchor = anchors[k];
      if (anchor) anchor.at = at;
    }
    waiting = 0;
  };
  for (let at = 0; at < html.length; ) {
    const code = html.charCodeAt(at);
    if (code === 0x3c /* < */) {
      const next = html.charCodeAt(at + 1);
      const opensTag = isAsciiLetter(next);
      if (opensTag || next === 0x2f /* / */ || next === 0x21 /* ! */ || next === 0x3f /* ? */) {
        if (next === 0x21 && html.startsWith('--', at + 2)) {
          // `<!-->` and `<!--->` close at once, as the parser reads them.
          const close = html.indexOf('-->', at + 2);
          if (close === -1) break;
          at = close + 3;
          continue;
        }
        const end = html.indexOf('>', at + 1);
        if (end === -1) break;
        if (!opensTag) {
          at = end + 1;
          continue;
        }
        let nameEnd = at + 1;
        while (
          nameEnd < end &&
          !isHtmlSpace(html.charCodeAt(nameEnd)) &&
          html.charCodeAt(nameEnd) !== 0x2f /* / */
        ) {
          nameEnd++;
        }
        const tag = html.slice(at + 1, nameEnd).toLowerCase();
        const found = readTagAnchors(html, tag, nameEnd, end);
        for (const kind of ['href', 'id', 'name'] as const) {
          const fragment = found[kind];
          if (fragment === undefined) continue;
          anchors.push({ at: -1, fragment, kind });
          waiting++;
        }
        at = end + 1;
        if (tag === 'script' || tag === 'style') {
          at = rawTextEnd(html, tag, at);
          if (at === -1) break;
        }
        continue;
      }
    } else if (waiting === 0) {
      const lt = html.indexOf('<', at + 1);
      if (lt === -1) break;
      at = lt;
      continue;
    } else if (isConvertWhitespace(code)) {
      at++;
      continue;
    } else if (code === 0x26 /* & */) {
      const end = whitespaceReferenceEnd(html, at);
      if (end !== -1) {
        at = end;
        continue;
      }
    }
    // A text character: a `<` that opens no tag, an `&` that is no whitespace, anything else.
    if (waiting > 0) place(at);
    at++;
  }
  return anchors;
}

/** The marked input for one conversion, and which markers pair up as links. */
interface LinkMarking {
  /** Each recorded link as the indices of its own marker and its target's. */
  links: Array<{ marker: number; target: number }>;
  marked: string;
  markers: number;
}

/**
 * Mark `input` — the string `convert()` receives — with a sentinel before each
 * in-document link's and each linked target's first text character (#239).
 * `undefined` when there is nothing to mark, or when the input already carries a
 * sentinel, literal or as a reference, so marking could change the conversion.
 */
export function markInDocumentLinks(input: string): LinkMarking | undefined {
  if (holdsSentinel(input)) return;
  const anchors = scanMarkupAnchors(input);
  const byId = new Map<string, MarkupAnchor>();
  const byName = new Map<string, MarkupAnchor>();
  for (const anchor of anchors) {
    if (anchor.kind === 'id' && !byId.has(anchor.fragment)) byId.set(anchor.fragment, anchor);
    if (anchor.kind === 'name' && !byName.has(anchor.fragment)) byName.set(anchor.fragment, anchor);
  }
  const markerOf = new Map<MarkupAnchor, number>();
  const pairs: Array<[MarkupAnchor, MarkupAnchor]> = [];
  for (const anchor of anchors) {
    if (anchor.kind !== 'href' || anchor.at === -1) continue;
    const target = byId.get(anchor.fragment) ?? byName.get(anchor.fragment);
    if (target === undefined || target.at === -1) continue;
    pairs.push([anchor, target]);
    markerOf.set(anchor, -1);
    markerOf.set(target, -1);
  }
  if (pairs.length === 0) return;
  // Anchors come out of the scan in input order with nondecreasing positions,
  // so the marked string is built in one forward pass.
  const parts: string[] = [];
  let copied = 0;
  let markers = 0;
  for (const anchor of anchors) {
    if (!markerOf.has(anchor)) continue;
    const sentinel = `${SENTINEL_OPEN}${markers}${SENTINEL_CLOSE}`;
    markerOf.set(anchor, markers++);
    parts.push(input.slice(copied, anchor.at), sentinel);
    copied = anchor.at;
  }
  parts.push(input.slice(copied));
  return {
    links: pairs.map(([link, target]) => ({
      marker: markerOf.get(link) ?? -1,
      target: markerOf.get(target) ?? -1,
    })),
    marked: parts.join(''),
    markers,
  };
}

/**
 * The converted text with every sentinel removed, and each marker's offset in
 * that text (-1 for a marker whose text the parser never rendered, such as one
 * inside an attribute value). One forward pass. Every sentinel in the output is
 * one {@link markInDocumentLinks} placed — it refuses input that already holds
 * one — so an opener without its closer is a broken invariant, not filing text.
 */
export function stripSentinels(
  converted: string,
  markers: number,
): { offsets: Int32Array; text: string } {
  const offsets = new Int32Array(markers).fill(-1);
  const parts: string[] = [];
  let length = 0;
  let copied = 0;
  for (let open = converted.indexOf(SENTINEL_OPEN); open !== -1; ) {
    const close = converted.indexOf(SENTINEL_CLOSE, open + 1);
    if (close === -1)
      throw new Error('Unclosed in-document link sentinel in converted filing text');
    parts.push(converted.slice(copied, open));
    length += open - copied;
    offsets[Number(converted.slice(open + 1, close))] = length;
    copied = close + 1;
    open = converted.indexOf(SENTINEL_OPEN, copied);
  }
  parts.push(converted.slice(copied));
  return { offsets, text: parts.join('') };
}

/** One marker as {@link markInDocumentLinks} writes it. Global: a scanner over a field. */
export const SENTINEL_RE = new RegExp(`${SENTINEL_OPEN}\\d+${SENTINEL_CLOSE}`, 'g');

/** A sentinel starting at `lastIndex`. Sticky: a test at one position. */
const SENTINEL_AT_RE = new RegExp(`${SENTINEL_OPEN}\\d+${SENTINEL_CLOSE}`, 'y');

/**
 * The index just past a sentinel starting at `at`, or -1 when none does — a
 * noncharacter the document itself holds (its conversion is never marked) is
 * text.
 */
export function sentinelEnd(text: string, at: number): number {
  SENTINEL_AT_RE.lastIndex = at;
  return SENTINEL_AT_RE.test(text) ? SENTINEL_AT_RE.lastIndex : -1;
}

/** The index of a sentinel ending just before `end`, or -1 when none does. */
export function sentinelStart(text: string, end: number): number {
  const open = text.lastIndexOf(SENTINEL_OPEN, end - 1);
  return open !== -1 && sentinelEnd(text, open) === end ? open : -1;
}

/** The #239 sentinels in `text`, in order. */
export function sentinelsIn(text: string): string {
  return text.match(SENTINEL_RE)?.join('') ?? '';
}
