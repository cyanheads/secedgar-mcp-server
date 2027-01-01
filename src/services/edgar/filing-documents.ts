/**
 * @fileoverview Sorts a filing's archive listing into the documents a caller can read, and picks
 * its primary document and the names SEC serves each one under.
 * @module services/edgar/filing-documents
 */

import type { FilingDocumentHeader, FilingHeaders } from './filing-headers.js';
import type { FilingIndex, SubmissionsResponse } from './types.js';

export type FilingIndexItem = FilingIndex['directory']['item'][number];

/**
 * What SEC records about a filing beyond its directory listing: the header page
 * (`null` when the archive has none, as for many older filings) and the filer's
 * submissions feed. Both name the primary document, so they are read once per
 * call before the body (#161).
 */
export interface FilingRecords {
  headers: FilingHeaders | null;
  submissions: SubmissionsResponse;
}

/** The document a failed read's hint names in place of the one that failed. */
export interface ReadableDocument {
  name: string;
  role: 'extract' | 'other' | 'primary';
}

export interface DocumentEntry {
  /** True when the entry holds binary bytes and cannot be read as text. */
  binary?: boolean | undefined;
  description?: string | undefined;
  name: string;
  size?: number | undefined;
  type: string;
}

export interface CategorizedDocuments {
  auxiliary: DocumentEntry[];
  exhibits: DocumentEntry[];
  images?: { count: number; bytes?: number | undefined } | undefined;
  primary: DocumentEntry[];
  xbrl?: DocumentEntry[] | undefined;
}

/** Hide graphics only in a read's response. Selection, saves and cached filings retain every file. */
export function summarizeImages(documents: CategorizedDocuments): CategorizedDocuments {
  let count = 0;
  let bytes: number | undefined = 0;
  const auxiliary = documents.auxiliary.filter((entry) => {
    if (entry.type.toUpperCase() !== 'GRAPHIC') return true;
    count++;
    bytes = bytes === undefined || entry.size === undefined ? undefined : bytes + entry.size;
    return false;
  });
  if (!count) return documents;
  return { ...documents, auxiliary, images: bytes === undefined ? { count } : { count, bytes } };
}

/**
 * The document a failed read's hint names (#343): the filing's first text extract
 * by sequence, else its primary, else another listed document — never a binary
 * entry, one of `failed`, or the full submission file.
 */
export function findReadableDocument(
  documents: CategorizedDocuments,
  extracts: string[],
  accessionNumber: string,
  failed: string[],
): ReadableDocument | undefined {
  const isReadable = ({ binary, name }: DocumentEntry) =>
    !binary && name !== `${accessionNumber}.txt` && !failed.includes(name);
  const extract = extracts.find((name) => !failed.includes(name));
  if (extract) return { name: extract, role: 'extract' };
  const primary = documents.primary.find(isReadable);
  if (primary) return { name: primary.name, role: 'primary' };
  const other = [...documents.exhibits, ...documents.auxiliary].find(isReadable);
  return other && { name: other.name, role: 'other' };
}

/** SEC's XBRL viewer pages (`R1.htm`, `R2.htm`, …), which can outweigh a filing's own documents. */
const RENDERER_PAGE = /^R\d+\.html?$/;

/** SEC writes the instance of an inline filing beside it, under the document's name and this. */
const INLINE_INSTANCE = /_htm\.xml$/i;

/** A filing's XBRL instance: the file holding its tagged values. */
export interface XbrlInstanceFile {
  /** The size the listing gives, absent when it gives none. */
  bytes: number | undefined;
  /** The listed file its labels are read from: SEC's `MetaLinks.json` for an inline filing, the label linkbase for an older one. */
  labels: string | undefined;
  name: string;
}

/**
 * The filing's XBRL instances, largest first. An inline filing's end `_htm.xml`, one for each
 * inline document SEC took as its own report. An older filing's is the `.xml` with a schema of
 * the same name (`adm-20100630.xml`, `adm-20100630.xsd`), which no other file has.
 */
export function xbrlInstances(items: FilingIndexItem[]): XbrlInstanceFile[] {
  const listed = new Map(items.map(({ name }) => [name.toLowerCase(), name]));
  const inline = items.filter(({ name }) => INLINE_INSTANCE.test(name));
  const stemOf = (name: string) => name.slice(0, -'.xml'.length).toLowerCase();
  const instances = inline.length
    ? inline
    : items.filter(({ name }) => /\.xml$/i.test(name) && listed.has(`${stemOf(name)}.xsd`));
  return instances
    .map(({ name, size }) => ({
      bytes: listedBytes(size),
      labels: listed.get(inline.length ? 'metalinks.json' : `${stemOf(name)}_lab.xml`),
      name,
    }))
    .sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
}

/** A listing's size in bytes, absent where it is blank or zero. */
export function listedBytes(size: string | undefined): number | undefined {
  return Number.parseInt(size ?? '', 10) || undefined;
}

/** The `<TYPE>` EDGAR gives the text copy it files beside a PDF letter (#343). */
const TEXT_EXTRACT_TYPE = 'TEXT-EXTRACT';

/** The documents the header page describes and the index lists, by `<SEQUENCE>`. */
function documentsBySequence(
  items: FilingIndexItem[],
  headers: FilingHeaders | null,
): Array<[string, FilingDocumentHeader]> {
  if (!headers) return [];
  const listed = new Set(items.map((item) => item.name));
  const position = ({ sequence }: FilingDocumentHeader) =>
    Number.parseInt(sequence ?? '', 10) || Number.MAX_SAFE_INTEGER;
  return [...headers.documents]
    .filter(([name]) => listed.has(name))
    .sort(([, a], [, b]) => position(a) - position(b));
}

/** Whether a header entry is a text extract EDGAR filed of another document. */
function isTextExtract([name, { type }]: [string, FilingDocumentHeader]): boolean {
  return type?.toUpperCase() === TEXT_EXTRACT_TYPE && binaryType(name, type) === undefined;
}

/**
 * The filing's text extracts in sequence (#343). Only the header page types one:
 * the directory listing gives an extract the icon of any text file.
 */
export function textExtractNames(
  items: FilingIndexItem[],
  headers: FilingHeaders | null,
): string[] {
  return documentsBySequence(items, headers)
    .filter(isTextExtract)
    .map(([name]) => name);
}

/**
 * The filing's primary document: the first name SEC records for it (see
 * {@link recordedPrimaryNames}) that the index lists. A filing with a text extract
 * and no such name — a staff letter outside the feed's window, typed `LETTER` on
 * form `UPLOAD` — takes the first document by sequence that is not an extract
 * (#343). Otherwise the largest readable document stands in, preferring real filing
 * documents over SEC index pages. Size alone picks a press-release exhibit over a
 * shorter 8-K, so it is only the fallback (#161).
 */
export function findPrimaryDocument(
  items: FilingIndexItem[],
  accessionNumber: string,
  records: FilingRecords,
): string | undefined {
  const listed = recordedPrimaryNames(accessionNumber, records).find(
    (name) => name && items.some((item) => item.name === name),
  );
  if (listed) return listed;

  const described = documentsBySequence(items, records.headers);
  if (described.some(isTextExtract)) {
    return (described.find((entry) => !isTextExtract(entry)) ?? described[0])?.[0];
  }

  const htmlDocs = items.filter(
    (item) =>
      !isArchiveFile(item.name, accessionNumber) &&
      (item.name.endsWith('.htm') || item.name.endsWith('.html')) &&
      !RENDERER_PAGE.test(item.name),
  );
  if (htmlDocs.length > 0) return getLargestDocument(htmlDocs)?.name;

  const instances = instanceNames(items);
  const xmlDocs = items.filter(
    (item) =>
      !isArchiveFile(item.name, accessionNumber) &&
      item.name.endsWith('.xml') &&
      !isXbrlArtifact(item.name, undefined, instances),
  );
  if (xmlDocs.length > 0) return getLargestDocument(xmlDocs)?.name;

  const textDocs = items.filter((item) => item.name.endsWith('.txt'));
  if (textDocs.length > 0) return getLargestDocument(textDocs)?.name;

  return (items.find((item) => !isArchiveFile(item.name, accessionNumber)) ?? items[0])?.name;
}

/**
 * The names SEC records for a filing's primary document, most authoritative
 * first: the submissions feed's `primaryDocument` when the accession sits in the
 * feed's recent window, then the document the header page types with the
 * submission's form. The feed records an XML form through its stylesheet path
 * (`xslF345X06/form4.xml`), so only the last segment names the archive file.
 */
function recordedPrimaryNames(
  accessionNumber: string,
  { headers, submissions }: FilingRecords,
): Array<string | undefined> {
  const fromFeed = feedPrimaryDocument(accessionNumber, submissions)?.split('/').pop();
  const form = headers?.submission.form;
  const typed =
    headers && form ? [...headers.documents].find(([, doc]) => doc.type === form)?.[0] : undefined;
  return [fromFeed, typed];
}

/** The `primaryDocument` the submissions feed records for the accession, when it sits in the recent window. */
function feedPrimaryDocument(
  accessionNumber: string,
  submissions: SubmissionsResponse,
): string | undefined {
  const recent = submissions.filings.recent;
  const row = recent.accessionNumber.indexOf(accessionNumber);
  return row >= 0 ? recent.primaryDocument[row] : undefined;
}

/**
 * A 2000–2001 sequence-numbered document name (`0001.htm`, `0002.txt`). Anchored,
 * one quantified class after a fixed prefix: linear in a caller-named document.
 */
const SEQUENCE_NUMBERED_NAME = /^\d{4}\.\w+$/;

/** A stylesheet path the submissions feed records an XML form through (`xslF345X06/form4.xml`). */
export const RENDERING_PATH = /^xsl[^/]+\/[^/]+$/;

/**
 * The largest raw XML file whose SEC rendering is read in its place (#216). A
 * holdings report's rendering runs to about 20 times its raw file — an NPORT-P
 * listing 505 positions is 500,525 bytes raw and 9,777,862 rendered — and the
 * converter reads at most 16,777,216 characters ({@link readFilingText}), 28 times
 * this bound, so a raw file past it is read as filed. A 13D or Form 4 is far below it.
 */
const MAX_RENDERED_RAW_BYTES = 600_000;

/**
 * The name a link to a listed document takes when no read has shown which one SEC serves (#374):
 * the accession-prefixed spelling (`<accession>-0001.htm`) of a sequence-numbered name, which
 * answered for all 22 such primaries of 62 filings read from 2001, else `name` as listed.
 */
export function linkedName(name: string, accessionNumber: string): string {
  return SEQUENCE_NUMBERED_NAME.test(name) ? `${accessionNumber}-${name}` : name;
}

/**
 * The names to read a listed document under, in order: `name`, then — for a 2000–2001
 * sequence-numbered name the archive may not serve as listed — its accession-prefixed
 * spelling, under which SEC serves the same document (#213).
 */
export function archiveSpellings(name: string, accessionNumber: string): string[] {
  return [...new Set([name, linkedName(name, accessionNumber)])];
}

/**
 * The stylesheet path the submissions feed records the filing's primary through
 * when `file` is that primary (`xslSCHEDULE_13D_X02/primary_doc.xml` for
 * `primary_doc.xml`): SEC serves its rendering of the form there (#216).
 */
export function renderingOf(
  file: string,
  accessionNumber: string,
  { submissions }: FilingRecords,
): string | undefined {
  const recorded = feedPrimaryDocument(accessionNumber, submissions);
  return recorded !== undefined && RENDERING_PATH.test(recorded) && recorded.endsWith(`/${file}`)
    ? recorded
    : undefined;
}

/** Automatic rendering requires a known raw size within the converter's budget (#216). */
export function canRender(file: string, items: FilingIndexItem[]): boolean {
  const bytes = listedBytes(items.find((item) => item.name === file)?.size);
  return bytes !== undefined && bytes <= MAX_RENDERED_RAW_BYTES;
}

/**
 * The listed filename a caller's `document` means: the part after the filing's own
 * directory in a pasted SEC URL, a filename in any case, or the SEC type of exactly
 * one document — as filed ("EX-99.1"), else the type it opens ("EX-21" for the one
 * "EX-21.1"). Anything else comes back as given. A URL into another filing is left
 * whole, since filers reuse names such as `primary_doc.xml`.
 */
export function documentNamed(
  requested: string,
  accessionNumber: string,
  items: FilingIndexItem[],
  headers: FilingHeaders | null,
): string {
  const directory = `/${accessionNumber.replaceAll('-', '')}/`;
  const at = requested.indexOf(directory);
  const path = (at === -1 ? requested : requested.slice(at + directory.length)).trim();
  const wanted = path.replace(/[?#].*$/, '').toUpperCase();
  const listed =
    items.find(({ name }) => name === path) ??
    items.find(({ name }) => name.toUpperCase() === wanted);
  if (listed) return listed.name;
  const typed = documentsBySequence(items, headers);
  const only = (matches: (type: string) => boolean) => {
    const found = typed.filter(([, { type }]) => type !== undefined && matches(type.toUpperCase()));
    return found.length === 1 ? found[0]?.[0] : undefined;
  };
  return only((type) => type === wanted) ?? only((type) => type.startsWith(`${wanted}.`)) ?? path;
}

/**
 * The names a caller-named document is read under, in order, or `undefined` when
 * the filing holds no such document: a listed name, then its accession-prefixed
 * spelling (see {@link archiveSpellings}); the prefixed spelling of a listed
 * sequence-numbered name, then that name (#213); or a rendering confirmed by SEC (#216, #378).
 */
export function requestedReadNames(
  requested: string,
  accessionNumber: string,
  items: FilingIndexItem[],
  rendering: string | undefined,
): string[] | undefined {
  const listed = (name: string) => items.some((item) => item.name === name);
  if (listed(requested)) return archiveSpellings(requested, accessionNumber);
  const prefix = `${accessionNumber}-`;
  if (requested.startsWith(prefix)) {
    const name = requested.slice(prefix.length);
    if (SEQUENCE_NUMBERED_NAME.test(name) && listed(name)) return [requested, name];
  }
  return requested === rendering ? [requested] : undefined;
}

function getLargestDocument(items: FilingIndexItem[]): FilingIndexItem | undefined {
  return [...items].sort(
    (a, b) => (Number.parseInt(b.size, 10) || 0) - (Number.parseInt(a.size, 10) || 0),
  )[0];
}

/**
 * Whether a listed file is one SEC adds to every filing that gives a caller nothing
 * to read: the listing itself, as a page or JSON, and a zip of the documents.
 * Matched by accession, since a filer's document can be named for an index fund.
 * The full submission `<accession>.txt` is not one: it holds text, some of it in no
 * other file.
 */
function isArchiveFile(name: string, accessionNumber: string): boolean {
  return name.startsWith(`${accessionNumber}-index`) || name === `${accessionNumber}.zip`;
}

/**
 * Categorize filing documents into primary / exhibits / auxiliary / xbrl buckets.
 * Uses canonical SEC TYPE values from the submission header when present, falling
 * back to filename-pattern inference. SEC's own index pages and zip are left out
 * ({@link isArchiveFile}), and XBRL viewer artifacts and taxonomy files are
 * suppressed unless `includeXbrl` is true.
 */
export function categorizeDocuments(
  items: FilingIndexItem[],
  accessionNumber: string,
  primaryName: string,
  headers: Map<string, FilingDocumentHeader> | null,
  includeXbrl: boolean,
): CategorizedDocuments {
  const primary: DocumentEntry[] = [];
  const exhibits: DocumentEntry[] = [];
  const auxiliary: DocumentEntry[] = [];
  const xbrl: DocumentEntry[] = [];
  const instances = instanceNames(items);

  for (const item of items) {
    if (item.name !== primaryName && isArchiveFile(item.name, accessionNumber)) continue;
    const header = headers?.get(item.name);
    const type =
      header?.type ??
      (item.name === `${accessionNumber}.txt`
        ? 'FULL-SUBMISSION'
        : inferTypeFromName(item.name, instances));
    const entry: DocumentEntry = {
      name: item.name,
      type,
      description: header?.description,
      size: listedBytes(item.size),
      ...(binaryType(item.name, type) ? { binary: true } : {}),
    };

    if (item.name === primaryName) {
      primary.push(entry);
    } else if (isXbrlArtifact(item.name, type, instances)) {
      xbrl.push(entry);
    } else if (/^EX-/i.test(type) || type === 'exhibit') {
      exhibits.push(entry);
    } else {
      auxiliary.push(entry);
    }
  }

  return includeXbrl ? { primary, exhibits, auxiliary, xbrl } : { primary, exhibits, auxiliary };
}

/** The files SEC's XBRL viewer adds to a filing, and the type each is given. */
const XBRL_VIEWER_ASSETS: ReadonlyMap<string, string> = new Map([
  ['MetaLinks.json', 'XBRL-METADATA'],
  ['FilingSummary.xml', 'FILING-SUMMARY'],
  ['Show.js', 'XBRL-VIEWER-ASSET'],
  ['report.css', 'XBRL-VIEWER-ASSET'],
  ['defnref.xml', 'XBRL-VIEWER-ASSET'],
  ['Financial_Report.xlsx', 'FINANCIAL-REPORT'],
  ['Financial_Report.xls', 'FINANCIAL-REPORT'],
]);

function instanceNames(items: FilingIndexItem[]): ReadonlySet<string> {
  return new Set(xbrlInstances(items).map(({ name }) => name));
}

/** The type of an XBRL file by its name, `undefined` for any other. `instances` names the filing's own. */
function xbrlTypeFromName(name: string, instances: ReadonlySet<string>): string | undefined {
  if (/^R\d+\.(?:htm|xml)$/i.test(name)) return 'XBRL-VIEWER'; // .xml in 2010 and early 2011
  if (/_(?:cal|def|lab|pre|sch)\.xml$/i.test(name)) return 'XBRL-LINKBASE';
  if (instances.has(name)) return 'XBRL-INSTANCE';
  if (/\.xsd$/i.test(name)) return 'XBRL-SCHEMA';
  if (/-xbrl\.zip$/i.test(name)) return 'XBRL-BUNDLE';
  return XBRL_VIEWER_ASSETS.get(name);
}

/** `type` is the header page's when it gives one: EX-101.INS, .CAL, .DEF, .LAB, .PRE, or .SCH. */
function isXbrlArtifact(
  name: string,
  type: string | undefined,
  instances: ReadonlySet<string>,
): boolean {
  return xbrlTypeFromName(name, instances) !== undefined || /^EX-101/i.test(type ?? '');
}

/**
 * Common exhibit filename conventions across EDGAR filers/printers:
 * `ex-21.htm` / `ex21.htm` / `ex_10.1.htm` (bare or separator-prefixed "ex" + number),
 * `exhibit21.htm` / `a10-kexhibit21109272025.htm` ("exhibit" + number),
 * `d123456dex991.htm` / `aapl-20230930xex21d1.htm` (printer "dex"/"xex" + number).
 */
const EXHIBIT_NAME_PATTERN = /(?:^|[^a-z])ex[-_.]?\d|exhibit[-_.]?\d|\d[dx]ex[-_.]?\d/i;

/**
 * Binary file extensions EDGAR filings carry, mapped to the type label reported
 * for them. Images use SEC's own canonical TYPE (`GRAPHIC`) so header-derived and
 * inferred types read identically. The set is deliberately extension-driven: it
 * is the one signal every filing carries, header page or not, and it works for a
 * binary entry in any bucket — a PDF exhibit is typed `EX-99.*` in the
 * submission header and lands under exhibits, not among the graphics.
 */
const BINARY_EXTENSIONS: Array<[RegExp, string]> = [
  [/\.(?:jpe?g|gif|png|bmp|tiff?)$/i, 'GRAPHIC'],
  [/\.pdf$/i, 'PDF'],
  [/\.(?:zip|xlsx?)$/i, 'BINARY'],
];

/** Type label for a binary filename, or undefined when the name reads as text. */
function binaryTypeFromName(name: string): string | undefined {
  for (const [pattern, label] of BINARY_EXTENSIONS) {
    if (pattern.test(name)) return label;
  }
  return;
}

/**
 * Type label for an entry that holds bytes rather than text, or undefined when it
 * reads as text. The filename's label comes first; the header type adds the cases
 * a filer named oddly, since SEC types every scanned page `GRAPHIC` regardless of
 * extension. One rule for the fetch guard and the catalog's `binary` flag.
 */
export function binaryType(name: string, type: string | undefined): string | undefined {
  return binaryTypeFromName(name) ?? (type?.toUpperCase() === 'GRAPHIC' ? 'GRAPHIC' : undefined);
}

/** Fallback type label when the submission header is unavailable. */
function inferTypeFromName(name: string, instances: ReadonlySet<string>): string {
  const xbrl = xbrlTypeFromName(name, instances);
  if (xbrl) return xbrl;
  // Scanned pages often carry the exhibit number in their filename. An explicit
  // SEC exhibit type still wins before filename inference.
  const binary = binaryTypeFromName(name);
  if (binary === 'GRAPHIC') return binary;
  if (EXHIBIT_NAME_PATTERN.test(name)) return 'exhibit';
  return binary ?? 'unknown';
}
