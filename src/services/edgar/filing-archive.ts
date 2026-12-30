/**
 * @fileoverview Reads one document of a filing as text, and keeps the last eight: what stands in for a
 * primary SEC does not serve or that holds no text, and which documents are refused as binary.
 * @module services/edgar/filing-archive
 */

import { untilAborted } from './abort-waits.js';
import { CallScope } from './call-scope.js';
import { type DocumentMiss, DocumentSearch, type OpenDirectory } from './document-search.js';
import type { getEdgarApiService } from './edgar-api-service.js';
import { unlessSecUnavailable } from './filing-directories.js';
import {
  archiveSpellings,
  binaryType,
  type CategorizedDocuments,
  categorizeDocuments,
  type FilingIndexItem,
  findReadableDocument,
  RENDERING_PATH,
  type ReadableDocument,
  textExtractNames,
} from './filing-documents.js';
import type { FilingHeaders, SubmissionHeader } from './filing-headers.js';
import { type FilingText, readFilingText } from './filing-to-text.js';
import { indexedRendering, type LabeledCopy, readRendering } from './indexed-rendering.js';
import { LruMap } from './lru-map.js';
import { encodedDocumentNames, isBlankDocument } from './sgml-submission.js';
import type { SubmissionsResponse } from './types.js';

type EdgarApiService = ReturnType<typeof getEdgarApiService>;

/**
 * One document of a filing as read, with everything a page of it reports besides
 * the filer's feed. SEC never changes a filing, so all of it is kept together.
 */
export interface FilingDocument extends FilingText {
  /** The CIK whose archive directory served it, padded to 10 digits. */
  cik: string;
  /** The filing's header page, or `null` when SEC has none. */
  headers: FilingHeaders | null;
  /** The filing's archive listing. */
  items: FilingIndexItem[];
  /** The name SEC served it under. */
  name: string;
  /** The filing's primary document, by the name the listing gives it. */
  primary: string;
  /** The listed name of the document the caller asked for; absent when none was. */
  requested?: string | undefined;
  /** SEC's bare header once {@link readSubmissionHeader} has asked for it, `null` when missing. */
  submissionHeader?: SubmissionHeader | null;
  /** The binary primary this text extract was read in place of (#343). */
  textExtract?: TextExtractRead | undefined;
  /**
   * SEC's labeled copy of this XML form, when it could not be read and the text is the raw file's:
   * what a call from the start looks for again. Absent when SEC lists none, when the form is read
   * as filed for its size, and when the caller named the document.
   */
  unreadCopy?: LabeledCopy | undefined;
  /**
   * The primary the listing names, when the archive did not serve it and the full
   * submission was read in its place (#158).
   */
  unservedPrimary?: string | undefined;
}

/** The binary primary a default call read EDGAR's text extract in place of (#343). */
export interface TextExtractRead {
  /**
   * True when the extract is the filing's first by sequence, which is the
   * primary's. A later one, read because those before it are blank, may be an
   * extract of another document.
   */
  ofPrimary: boolean;
  primary: string;
  /** Type label of the primary: GRAPHIC, PDF, or BINARY. */
  primaryType: string;
  /** The extracts after the one read, in sequence, which the call left unread. */
  unread: string[];
}

/** A document's markup as the archive served it, before conversion. */
interface ServedDocument extends Omit<FilingDocument, keyof FilingText | 'submissionHeader'> {
  html: string;
  ok: true;
  submissions: SubmissionsResponse;
}

/** Why {@link readFiling} has no document to give. */
export type ReadMiss = BinaryOutcome | DocumentMiss;

interface BinaryOutcome {
  /** The CIK whose directory listed the filing, padded to 10 digits. */
  cik: string;
  /** Filing documents grouped by category, typed as on the success path. */
  documents: CategorizedDocuments;
  /** Type label of the rejected entry — GRAPHIC, PDF, or BINARY. */
  documentType: string;
  kind: 'binary_document';
  /**
   * What was read and held no text: the filing's text extracts, or its full
   * submission file, whose documents are all encoded (#343). Absent when the
   * refusal came before any read.
   */
  noTextIn?: 'extract' | 'submission' | undefined;
  ok: false;
  readable: ReadableDocument | undefined;
  requestedDocument: string;
}

/** Filings kept as read. A text runs to millions of characters, so the bound is tight. */
const MAX_CACHED_DOCUMENTS = 8;

/** Accessions {@link rawLengths} remembers, a number each. */
const MAX_RAW_LENGTHS = 1000;

/**
 * How long a call waits while a labeled copy is looked for again, its turn behind other requests
 * included. SEC renders a form when it is asked for: the largest under the size limit, NPORT-P
 * reports of about 590 KB raw and up to 11 MB rendered, took up to 4 s to arrive whole.
 */
const COPY_LIMIT_MS = 10_000;

/** The documents last read, by the accession, `cik`, and `document` asked for. */
let cachedDocuments = new LruMap<FilingDocument>(MAX_CACHED_DOCUMENTS);

/**
 * The length of the raw text given for a form whose labeled copy went unread, by accession. It
 * outlives the text: a caller may come back with an offset into it after the copy has been read.
 */
let rawLengths = new LruMap<number>(MAX_RAW_LENGTHS);

/** The looks for a labeled copy under way, by the document each may replace. Calls share them. */
const looks = new WeakMap<FilingDocument, Promise<FilingDocument>>();

/** Forget every document read, so the next read of each goes to SEC. */
export function clearFilingCache(): void {
  cachedDocuments = new LruMap(MAX_CACHED_DOCUMENTS);
  rawLengths = new LruMap(MAX_RAW_LENGTHS);
}

/** A document {@link readFiling} read. */
export interface FilingRead {
  /**
   * The length of the raw text an earlier read gave where this one gives the form's labeled copy.
   * An offset below it may have come from that text, and fits only that text.
   */
  earlierRawLength: number | undefined;
  filing: FilingDocument;
  ok: true;
  submissions: SubmissionsResponse;
}

/**
 * Read one document of a filing: the one `document` means ({@link DocumentSearch}),
 * else the primary. The filer's feed comes with it, since it changes as the filer
 * files and the service keeps it current.
 *
 * A document read before is answered from memory. Its listing and header page stay
 * with it, so reading a 10-K page by page sends the archive nothing after the first
 * page, and a page never fails on a listing the archive answers 404 for, as it does
 * for minutes at a time (#256).
 *
 * The one exception is an XML form read raw because its labeled copy failed: a call
 * from the start (`offset` 0) looks for the copy again ({@link lookAgain}). One with
 * an offset stays on the text it counts in, unless another call has found the copy
 * since, which `earlierRawLength` then tells.
 */
export async function readFiling(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  providedCik: string | undefined,
  document: string | undefined,
  offset: number,
): Promise<FilingRead | ReadMiss> {
  const key = `${accessionNumber}:${providedCik?.padStart(10, '0') ?? ''}:${document ?? ''}`;
  const cached = cachedDocuments.get(key);
  if (cached) {
    const [filing, submissions] = await Promise.all([
      cached.unreadCopy && offset === 0
        ? untilAborted(lookAgain(api, key, accessionNumber, cached), scope.signal)
        : cached,
      api.getSubmissions(cached.cik, scope),
    ]);
    return found(accessionNumber, filing, submissions);
  }
  const search = new DocumentSearch(api, scope, accessionNumber, providedCik, document);
  const served = await search.run((ciks) => searchArchive(search, ciks));
  if (!served.ok) return served;
  const { html, ok: _, submissions, ...rest } = served;
  const filing = keep(key, accessionNumber, { ...rest, ...readFilingText(html) });
  return found(accessionNumber, filing, submissions);
}

function found(
  accessionNumber: string,
  filing: FilingDocument,
  submissions: SubmissionsResponse,
): FilingRead {
  const labeled = !filing.requested && RENDERING_PATH.test(filing.name);
  return {
    ok: true,
    earlierRawLength: labeled ? rawLengths.get(accessionNumber) : undefined,
    filing,
    submissions,
  };
}

/**
 * Keep `filing` for later calls and return it, or return the one kept meanwhile: of two reads made
 * at once, one that missed the labeled copy never takes the place of one that got it.
 */
function keep(key: string, accessionNumber: string, filing: FilingDocument): FilingDocument {
  if (filing.unreadCopy) {
    const kept = cachedDocuments.get(key);
    if (kept && !kept.unreadCopy) return kept;
    rawLengths.set(accessionNumber, filing.text.length, 1);
  }
  cachedDocuments.set(key, filing, 1);
  return filing;
}

/**
 * Look once more for the labeled copy `filing` was read without: the document with the copy's
 * text, or `filing` as it is when the look fails, a rate limit included, since the raw text in
 * memory answers the call. The raw file is not read again. Never rejects.
 *
 * Calls made while a look is under way share it, so it runs under its own limit and no caller's
 * signal: one that leaves ends only its own wait, and the next call finds what the look found.
 */
function lookAgain(
  api: EdgarApiService,
  key: string,
  accessionNumber: string,
  filing: FilingDocument,
): Promise<FilingDocument> {
  const underWay = looks.get(filing);
  if (underWay) return underWay;
  const scope = new CallScope(AbortSignal.timeout(COPY_LIMIT_MS), {
    sideRead: true,
    singleAttempt: true,
  });
  const look = readCopy(api, scope, accessionNumber, filing)
    .then((labeled) => (labeled ? keep(key, accessionNumber, labeled) : filing))
    .catch(() => filing)
    .finally(() => looks.delete(filing));
  looks.set(filing, look);
  return look;
}

/**
 * The document with its labeled copy's text, or `undefined` when the copy could not be read. What
 * the index says on the way stays on `filing`: the copy's path, so that the next look asks for the
 * copy alone, or that SEC lists none, so that nothing looks again.
 */
async function readCopy(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  filing: FilingDocument,
): Promise<FilingDocument | undefined> {
  const { cik } = filing;
  // The full submission can stand in for a raw file SEC did not serve (#158).
  const primary = filing.unservedPrimary ?? filing.primary;
  if (filing.unreadCopy?.kind === 'unknown') {
    filing.unreadCopy = await indexedRendering(api, scope, cik, accessionNumber, primary, false);
    if (!filing.unreadCopy) rawLengths.delete(accessionNumber);
  }
  if (filing.unreadCopy?.kind !== 'named') return;
  const { path } = filing.unreadCopy;
  const html = await readRendering(api, scope, cik, accessionNumber, path, false);
  if (!html) return;
  const { unreadCopy: _, unservedPrimary: __, ...rest } = filing;
  return { ...rest, ...readFilingText(html), name: path, primary };
}

/**
 * The filing's own submission header: from its header page, or, when SEC has none,
 * from the bare `.hdr.sgml` file, which costs one request the first time (#126).
 * `undefined` when SEC has neither.
 */
export async function readSubmissionHeader(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  filing: FilingDocument,
): Promise<SubmissionHeader | undefined> {
  if (filing.headers) return filing.headers.submission;
  if (filing.submissionHeader === undefined) {
    filing.submissionHeader = await api.tryGetSubmissionHeader(filing.cik, accessionNumber, scope);
  }
  return filing.submissionHeader ?? undefined;
}

/**
 * Search the archive directories of `ciks` in order for the filing, recording what
 * each taught in `search`: the filing's outcome once a directory serves its target
 * or holds it as a binary entry, else `undefined`. Each directory reads the target
 * under every name SEC may serve it by before the next is tried: a sequence-numbered
 * name, then its accession-prefixed spelling (#213); for an XML form's primary, SEC's
 * rendering, then the raw file (#216). A binary primary is read from the text
 * extract EDGAR filed beside it (#343). A primary none of these directories serves
 * is then read from the full submission (#158).
 */
async function searchArchive(
  search: DocumentSearch,
  ciks: string[],
): Promise<ServedDocument | BinaryOutcome | undefined> {
  const { accessionNumber, api, scope, submission } = search;
  /** First archive path whose index named a primary the archive answered 404 for. */
  let unserved: OpenDirectory | undefined;

  for (const cik of ciks) {
    const directory = await search.open(cik, 'read');
    if (!directory) continue;
    const { items, primary, records, requested, requestedNames } = directory;
    const targetName = requested ?? primary;
    const headerDocuments = records.headers?.documents ?? null;
    const { headers, submissions } = records;

    /**
     * Reject a binary target BEFORE its body is fetched. The conversion runs
     * `html-to-text` over whatever bytes arrive and never inspects a content
     * type, so a `.jpg` would come back as its own decoded payload with a
     * plausible length and no error (#96). The header page is already in hand,
     * so its type catches a scan the filer named oddly, as the catalog does.
     * A binary primary no one named gives way to the filing's text extract
     * (#343); a document the caller named is refused as it is.
     */
    const documentType = binaryType(targetName, headerDocuments?.get(targetName)?.type);
    if (documentType) {
      const extracts = textExtractNames(items, records.headers);
      const failed = [targetName];
      if (!requested) {
        const read = await readTextExtract(api, scope, cik, accessionNumber, extracts);
        if (read.kind === 'read') {
          const at = extracts.indexOf(read.name);
          return {
            ok: true,
            cik,
            headers,
            html: read.html,
            items,
            name: read.name,
            primary,
            submissions,
            textExtract: {
              ofPrimary: at === 0,
              primary,
              primaryType: documentType,
              unread: extracts.slice(at + 1),
            },
          };
        }
        if (read.kind === 'not_served') {
          search.unserved ??= { name: read.name, role: 'extract' };
          continue;
        }
        failed.push(...extracts);
      }
      const documents = categorizeDocuments(
        items,
        accessionNumber,
        primary,
        headerDocuments,
        false,
      );
      return {
        ok: false,
        kind: 'binary_document',
        cik,
        requestedDocument: targetName,
        documentType,
        documents,
        readable: findReadableDocument(documents, extracts, accessionNumber, failed),
        noTextIn: failed.length > 1 ? 'extract' : undefined,
      };
    }

    const { rendering } = directory;
    const names =
      requestedNames ??
      (rendering?.kind === 'named'
        ? [rendering.path, primary]
        : archiveSpellings(primary, accessionNumber));
    for (const name of names) {
      const read = () => api.tryGetFilingDocument(cik, accessionNumber, name, scope);
      /**
       * A primary read under a name the index does not list — SEC's rendering, or
       * the accession-prefixed spelling — gives way, when SEC cannot serve it, to
       * the raw file or the full submission (#158), the way an unavailable index
       * page leaves the outcome the candidates reached (#203). A document the
       * caller named is never optional.
       */
      const optional = !requested && name !== primary;
      const copy = RENDERING_PATH.test(name);
      const html = copy
        ? await readRendering(api, scope, cik, accessionNumber, name, !!requested)
        : optional
          ? await unlessSecUnavailable(scope, read)
          : await read();
      if (html) {
        const encoded =
          name === submission &&
          encodedSubmissionOutcome(html, cik, accessionNumber, items, headers, requested);
        if (encoded) return encoded;
        const unreadCopy = copy ? undefined : rendering;
        return {
          ok: true,
          cik,
          headers,
          html,
          items,
          name,
          primary,
          requested,
          submissions,
          unreadCopy,
        };
      }
    }
    if (requested) search.requestedNotServed = true;
    else unserved ??= directory;
  }

  /**
   * Many 2000–2001 indexes list sequence-numbered documents (`0001.htm`,
   * `0001.txt`) the archive answers 404 for, and serves under their
   * accession-prefixed spelling (#213); for a filing that serves neither, the full
   * submission `<accession>.txt` is read instead (#158) — after the loop, so a CIK
   * that serves the primary still wins, and only for the primary: a document the
   * caller named fails with a hint pointing at the submission.
   */
  if (!unserved) return;
  search.unserved = { name: unserved.primary, role: 'primary' };
  if (unserved.primary === submission) return;
  const html = await api.tryGetFilingDocument(unserved.cik, accessionNumber, submission, scope);
  if (!html) return;
  const { cik, items, records } = unserved;
  return (
    encodedSubmissionOutcome(html, cik, accessionNumber, items, records.headers, undefined) ?? {
      ok: true,
      cik,
      headers: records.headers,
      html,
      items,
      name: submission,
      primary: submission,
      submissions: records.submissions,
      unreadCopy: unserved.rendering,
      unservedPrimary: unserved.primary,
    }
  );
}

/**
 * Read the first of a filing's text extracts that holds text, in sequence (#343).
 * One the archive answers 404 for ends the read: a later extract may be of another
 * document, and the next candidate directory may serve this one.
 */
async function readTextExtract(
  api: EdgarApiService,
  scope: CallScope,
  cik: string,
  accessionNumber: string,
  extracts: string[],
): Promise<
  | { html: string; kind: 'read'; name: string }
  | { kind: 'not_served'; name: string }
  | { kind: 'no_text' }
> {
  for (const name of extracts) {
    const html = await api.tryGetFilingDocument(cik, accessionNumber, name, scope);
    if (html === null) return { kind: 'not_served', name };
    if (!isBlankDocument(html)) return { html, kind: 'read', name };
  }
  return { kind: 'no_text' };
}

/**
 * The refusal a full submission file earns when every document in it is encoded
 * binary (#343), as a PDF-only letter's is with no header page to type the PDF;
 * `undefined` when it holds text. Content decides it, since a listing drops the
 * documents filed under no name. A default call fails on the first listed document
 * the file holds, as it does where the feed names that document as the primary.
 */
function encodedSubmissionOutcome(
  html: string,
  cik: string,
  accessionNumber: string,
  items: FilingIndexItem[],
  headers: FilingHeaders | null,
  requested: string | undefined,
): BinaryOutcome | undefined {
  const encoded = encodedDocumentNames(html);
  if (!encoded) return;
  const submission = `${accessionNumber}.txt`;
  const primary = encoded.find((name) => items.some((item) => item.name === name)) ?? submission;
  const failed = requested ?? primary;
  const documents = categorizeDocuments(
    items,
    accessionNumber,
    primary,
    headers?.documents ?? null,
    false,
  );
  for (const entry of [...documents.primary, ...documents.auxiliary]) {
    if (entry.name === submission) entry.binary = true;
  }
  return {
    ok: false,
    kind: 'binary_document',
    cik,
    requestedDocument: failed,
    documentType: binaryType(failed, headers?.documents.get(failed)?.type) ?? 'BINARY',
    documents,
    readable: undefined,
    noTextIn: 'submission',
  };
}
