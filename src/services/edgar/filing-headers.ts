/**
 * @fileoverview Parsers for a filing's SEC submission header. Each filing archive
 * ships `<accession>-index-headers.html`, which carries the original SGML header
 * twice: raw inside an HTML comment, and HTML-encoded inside a `<PRE>` block together
 * with one `<DOCUMENT>` block per file. The document blocks give every file its
 * canonical SEC TYPE (e.g. "10-K", "EX-21.1", "EX-101.INS", "GRAPHIC") — data the
 * directory listing at `index.json` does not provide (it returns icon hints like
 * "text.gif"). The raw header gives the submission's own form, filing date, and
 * period of report, and each party's file number, which a filing outside the
 * submissions feed's recent window has nowhere else in reach. A filing whose
 * index-headers page is missing still carries the bare header as
 * `<accession>.hdr.sgml`, which `parseSubmissionHeader` reads. Every scan here is
 * one forward pass, linear in the text's length.
 * @module services/edgar/filing-headers
 */

export interface FilingDocumentHeader {
  description?: string | undefined;
  sequence?: string | undefined;
  type?: string | undefined;
}

/** Submission-level fields of the SEC header. Each is absent when the header omits it. */
export interface SubmissionHeader {
  /**
   * The `<FILE-NUMBER>` of each `<FILER>` and `<SUBJECT-COMPANY>` block, keyed by
   * the block's `<CIK>` (10 digits, as the header writes it): a co-registrant's
   * suffixed number (`333-222672-01`) as filed, which is the number its own feed
   * rows carry. A CIK whose blocks carry different numbers is left out, since the
   * header does not say which its feed rows carry. Absent when no block has one.
   */
  fileNumbers?: ReadonlyMap<string, string>;
  /** `<FILING-DATE>` as YYYY-MM-DD — the filing date, not the acceptance timestamp. */
  filingDate?: string;
  /** `<TYPE>` — the submission's form type. */
  form?: string;
  /** `<PERIOD>` as YYYY-MM-DD — absent on forms with no period of report. */
  periodOfReport?: string;
}

/** Everything `index-headers.html` yields. */
export interface FilingHeaders {
  documents: Map<string, FilingDocumentHeader>;
  submission: SubmissionHeader;
}

const DOCUMENT_OPEN = '&lt;DOCUMENT&gt;';
const DOCUMENT_CLOSE = '&lt;/DOCUMENT&gt;';
/** Each document field's pattern; the first match in its block is the value. */
const DOCUMENT_FIELDS = (['TYPE', 'SEQUENCE', 'FILENAME', 'DESCRIPTION'] as const).map(
  (tag) => [tag, new RegExp(`&lt;${tag}&gt;\\s*([^\\r\\n]+)`)] as const,
);
type DocumentField = (typeof DOCUMENT_FIELDS)[number][0];

/**
 * Parse `index-headers.html` into the `filename → document header` map and the
 * submission-level header. Each `<DOCUMENT>` block is HTML-encoded inside `<PRE>`
 * (`&lt;DOCUMENT&gt;…&lt;/DOCUMENT&gt;`) and runs from its opener to the first
 * closer after it; the submission fields come from the raw header in the page's
 * comment block.
 */
export function parseFilingHeaders(text: string): FilingHeaders {
  const documents = new Map<string, FilingDocumentHeader>();
  let open = text.indexOf(DOCUMENT_OPEN);
  while (open >= 0) {
    const start = open + DOCUMENT_OPEN.length;
    const close = text.indexOf(DOCUMENT_CLOSE, start);
    if (close < 0) break;
    const block = text.slice(start, close);
    const fields: Partial<Record<DocumentField, string>> = {};
    for (const [tag, pattern] of DOCUMENT_FIELDS) {
      const m = block.match(pattern);
      if (m?.[1]) fields[tag] = m[1].trim();
    }
    if (fields.FILENAME) {
      documents.set(fields.FILENAME, {
        type: fields.TYPE,
        sequence: fields.SEQUENCE,
        description: fields.DESCRIPTION,
      });
    }
    open = text.indexOf(DOCUMENT_OPEN, close + DOCUMENT_CLOSE.length);
  }
  return { documents, submission: parseSubmissionHeader(text) };
}

/**
 * Read `<TYPE>`, `<FILING-DATE>`, `<PERIOD>`, and each party's `<FILE-NUMBER>`
 * from a raw SGML submission header — a `.hdr.sgml` file, or the raw copy inside
 * `index-headers.html`. Only line-leading raw tags before the first `</SEC-HEADER>`
 * count, so the HTML-encoded copy and any per-document `<TYPE>` after the header
 * are never read. A date not in the header's YYYYMMDD form is dropped rather than
 * passed through.
 */
export function parseSubmissionHeader(text: string): SubmissionHeader {
  const end = text.indexOf('</SEC-HEADER>');
  const header = end === -1 ? text : text.slice(0, end);
  const tag = (name: string) =>
    header.match(new RegExp(`^<${name}>([^\\r\\n<]+)`, 'm'))?.[1]?.trim() || undefined;
  const isoDate = (value: string | undefined) =>
    value && /^\d{8}$/.test(value)
      ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`
      : undefined;

  const form = tag('TYPE');
  const filingDate = isoDate(tag('FILING-DATE'));
  const periodOfReport = isoDate(tag('PERIOD'));
  const fileNumbers = partyFileNumbers(header);
  return {
    ...(form && { form }),
    ...(filingDate && { filingDate }),
    ...(periodOfReport && { periodOfReport }),
    ...(fileNumbers.size > 0 && { fileNumbers }),
  };
}

/** The party blocks whose file number a registration statement's feed rows carry. */
const PARTY_BLOCKS = new Set(['FILER', 'SUBJECT-COMPANY']);

/**
 * Each party block's file number by CIK, read line by line: the `<CIK>` of the
 * block's `<COMPANY-DATA>` paired with the `<FILE-NUMBER>` of its `<FILING-VALUES>`.
 * A block counts only once its own closer is reached, so a block cut short — by
 * the next block opening, or by the header's end — names nothing, and a block
 * listing two numbers names neither. A `<FILED-BY>` block (an F-6 depositary)
 * carries no number of the registration statement, so only `<FILER>` and
 * `<SUBJECT-COMPANY>` blocks are read.
 */
function partyFileNumbers(header: string): Map<string, string> {
  const numbers = new Map<string, string>();
  const clashing = new Set<string>();
  const record = (cik: string, fileNumber: string) => {
    const known = numbers.get(cik);
    if (known === undefined) numbers.set(cik, fileNumber);
    else if (known !== fileNumber) clashing.add(cik);
  };

  let block: string | undefined;
  let section: string | undefined;
  let cik: string | undefined;
  /** The open block's number; `null` once it has listed two. */
  let fileNumber: string | null | undefined;
  for (const line of header.split('\n')) {
    if (line[0] !== '<') continue;
    const close = line.indexOf('>');
    if (close < 0) continue;
    const name = line.slice(1, close);
    if (PARTY_BLOCKS.has(name)) {
      block = name;
      section = undefined;
      cik = undefined;
      fileNumber = undefined;
      continue;
    }
    if (block === undefined) continue;
    if (name === `/${block}`) {
      if (cik !== undefined && fileNumber) record(cik, fileNumber);
      block = undefined;
    } else if (name === 'COMPANY-DATA' || name === 'FILING-VALUES') {
      section = name;
    } else if (name === `/${section}`) {
      section = undefined;
    } else if (name === 'CIK' || name === 'FILE-NUMBER') {
      const value = line.slice(close + 1).trim();
      if (!value) continue;
      if (name === 'CIK' && section === 'COMPANY-DATA') cik ??= value;
      else if (name === 'FILE-NUMBER' && section === 'FILING-VALUES') {
        fileNumber = fileNumber === undefined || fileNumber === value ? value : null;
      }
    }
  }
  for (const cik of clashing) numbers.delete(cik);
  return numbers;
}
