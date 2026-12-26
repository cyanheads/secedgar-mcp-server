/**
 * @fileoverview Reads one document of a filing from SEC's archive: which filer's directory serves
 * it, under which name, and what stands in when SEC does not serve the primary.
 * @module services/edgar/filing-archive
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { CallScope } from './call-scope.js';
import type { getEdgarApiService } from './edgar-api-service.js';
import {
  archiveSpellings,
  binaryType,
  type CategorizedDocuments,
  categorizeDocuments,
  documentNamed,
  type FilingIndexItem,
  type FilingRecords,
  findPrimaryDocument,
  findReadableDocument,
  type ReadableDocument,
  renderingToRead,
  requestedReadNames,
  textExtractNames,
} from './filing-documents.js';
import type { FilingHeaders, SubmissionHeader } from './filing-headers.js';
import { type FilingText, readFilingText } from './filing-to-text.js';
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
export type ReadMiss =
  | {
      ok: false;
      kind: 'document_not_found';
      requestedDocument: string;
      /** True when the index lists the document but the archive answered 404 for it. */
      notServed: boolean;
      /** Filing documents grouped by category, typed as on the success path. */
      documents: CategorizedDocuments;
      readable: ReadableDocument | undefined;
      /** True when SEC was unavailable for a lookup of the filing's filers (#215). */
      filerLookupFailed: boolean;
    }
  | {
      ok: false;
      kind: 'no_documents';
      /** Filing documents grouped by category, typed as on the success path. */
      documents: CategorizedDocuments;
      readable: ReadableDocument | undefined;
      /** The document the default call tried and the archive did not serve. */
      unserved: UnservedDocument;
      filerLookupFailed: boolean;
    }
  | BinaryOutcome
  | {
      ok: false;
      kind: 'filing_not_served';
      /** The CIKs whose directory answered 404 for the filing's listing, in the order tried. */
      ciksTried: string[];
      evidence: FilingEvidence;
      filerLookupFailed: boolean;
    }
  | {
      ok: false;
      kind: 'filing_not_found';
      providedCik: string | undefined;
      filerLookupFailed: boolean;
    };

interface BinaryOutcome {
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

/** A document a directory's listing names and the archive answered 404 for. */
interface UnservedDocument {
  name: string;
  /** Whether it is the primary, or the text extract read in place of a binary one (#343). */
  role: 'extract' | 'primary';
}

/**
 * What shows EDGAR holds a filing whose directory listing every CIK tried answered
 * 404 for (#256): full-text search listing the accession, or SEC serving the
 * filing's index page, which it does for any accession that exists (#203).
 */
type FilingEvidence = 'full_text_search' | 'index_page';

/**
 * At most this many filers are tried past the candidate CIKs: the parties the
 * filing's index page names (#203), or, with `cik`, the filers full-text search
 * records (#256). A filing lives under every party's directory, so the first
 * untried one almost always serves it; a group filing can name dozens.
 */
const FALLBACK_FILER_CAP = 3;

/** What an archive search has learned so far, across the candidate CIKs and the index page's parties. */
interface ArchiveSearch {
  /** The last archive path whose index exists, with its records, for the error catalog. */
  lastIndexed?: { items: FilingIndexItem[]; records: FilingRecords } | undefined;
  /** True once a directory listed the requested document and the archive answered 404 for it. */
  requestedNotServed: boolean;
  /** CIKs whose directory has been asked for the filing's index, padded to 10 digits. */
  tried: Set<string>;
  /**
   * What the default call reads, once a directory listed it and the archive served
   * neither it nor, for a primary, the full submission.
   */
  unserved?: UnservedDocument | undefined;
}

/** Filings kept as read. A text runs to millions of characters, so the bound is tight. */
const MAX_CACHED_DOCUMENTS = 8;

/** The documents last read, by the accession, `cik`, and `document` asked for, the least recent first. */
const cachedDocuments = new Map<string, FilingDocument>();

/** Forget every document read, so the next read of each goes to SEC. */
export function clearFilingCache(): void {
  cachedDocuments.clear();
}

/**
 * Read one document of a filing: the one `document` means ({@link documentNamed}),
 * else the primary. The filer's feed comes with it, since it changes as the filer
 * files and the service keeps it current.
 *
 * A document read before is answered from memory. Its listing and header page stay
 * with it, so reading a 10-K page by page sends the archive nothing after the first
 * page, and a page never fails on a listing the archive answers 404 for, as it does
 * for minutes at a time (#256).
 */
export async function readFiling(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  providedCik: string | undefined,
  document: string | undefined,
): Promise<{ filing: FilingDocument; ok: true; submissions: SubmissionsResponse } | ReadMiss> {
  const key = `${accessionNumber}:${providedCik?.padStart(10, '0') ?? ''}:${document ?? ''}`;
  const cached = cachedDocuments.get(key);
  if (cached) {
    cachedDocuments.delete(key);
    cachedDocuments.set(key, cached);
    return { ok: true, filing: cached, submissions: await api.getSubmissions(cached.cik, scope) };
  }
  const served = await findServedDocument(api, scope, accessionNumber, providedCik, document);
  if (!served.ok) return served;
  const { html, ok: _, submissions, ...rest } = served;
  const filing: FilingDocument = { ...rest, ...readFilingText(html) };
  if (cachedDocuments.size >= MAX_CACHED_DOCUMENTS) {
    const [oldest] = cachedDocuments.keys();
    if (oldest !== undefined) cachedDocuments.delete(oldest);
  }
  cachedDocuments.set(key, filing);
  return { ok: true, filing, submissions };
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
 * Find the archive directory that serves the document, and its markup.
 *
 * When no candidate directory serves the filing, the filing's index page names its
 * parties, and up to {@link FALLBACK_FILER_CAP} of them not yet tried are
 * searched the same way (#203). A pre-2001 accession filed through an agent needs
 * it: full-text search has no record before 2001, and the agent's directory, the
 * only other candidate, holds no copy the archive serves. The page costs one
 * request, sent only after every candidate failed, and only when a directory's
 * listing named the target but the archive did not serve it, or no directory
 * answered at all — a document no listing names is missing from every party's
 * directory alike.
 *
 * SEC's archive also answers 404 for an existing filing's listing at times, and
 * caches that answer for minutes, longer than the call's failure budget, so a
 * filing no directory serves is told apart from one that does not exist by what
 * shows EDGAR holds it (#256): the full-text search hit already in hand, or the
 * index page answering.
 * With `cik`, which skips the search, one full-text search is sent when neither the
 * directories nor the page answered, and the filers it names are tried like the
 * page's parties. A filing shown to exist fails `filing_not_served`; the success
 * path sends no request for any of this.
 */
async function findServedDocument(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  providedCik: string | undefined,
  requestedDocument: string | undefined,
): Promise<ServedDocument | ReadMiss> {
  const candidates = await resolveCandidateCiks(api, scope, accessionNumber, providedCik);
  let filerLookupFailed = candidates.filerLookupFailed;
  let evidence: FilingEvidence | undefined = candidates.listed ? 'full_text_search' : undefined;
  const search: ArchiveSearch = { tried: new Set(), requestedNotServed: false };

  const found = await searchArchive(
    api,
    scope,
    accessionNumber,
    candidates.ciks,
    requestedDocument,
    search,
  );
  if (found) return found;

  if (!search.lastIndexed?.items.length || search.requestedNotServed || search.unserved) {
    const parties = await readFilingParties(api, scope, accessionNumber);
    filerLookupFailed ||= parties === undefined;
    // The page answering at all shows the filing exists, whatever parties it names.
    if (parties) evidence ??= 'index_page';
    let others = parties ?? [];
    if (providedCik && !parties && !search.lastIndexed) {
      const listed = await lookUpFilingCiks(api, scope, accessionNumber);
      filerLookupFailed ||= listed === undefined;
      if (listed?.length) evidence ??= 'full_text_search';
      others = listed ?? [];
    }
    const untried = others.filter((cik) => !search.tried.has(cik)).slice(0, FALLBACK_FILER_CAP);
    if (untried.length > 0) {
      const refound = await searchArchive(
        api,
        scope,
        accessionNumber,
        untried,
        requestedDocument,
        search,
      );
      if (refound) return refound;
    }
  }

  const { lastIndexed } = search;
  if (!lastIndexed?.items.length) {
    // Every directory tried answered 404 for the listing, while a source shows the filing.
    if (evidence && !lastIndexed) {
      return {
        ok: false,
        kind: 'filing_not_served',
        ciksTried: [...search.tried],
        evidence,
        filerLookupFailed,
      };
    }
    return { ok: false, kind: 'filing_not_found', providedCik, filerLookupFailed };
  }

  // Categorize as the success path does: the same primary, the header page's types.
  const errorPrimaryName =
    findPrimaryDocument(lastIndexed.items, accessionNumber, lastIndexed.records) ?? '';
  const documents = categorizeDocuments(
    lastIndexed.items,
    accessionNumber,
    errorPrimaryName,
    lastIndexed.records.headers?.documents ?? null,
    false,
  );
  const extracts = textExtractNames(lastIndexed.items, lastIndexed.records.headers);
  const readableExcept = (failed: string) =>
    findReadableDocument(documents, extracts, accessionNumber, [failed]);

  if (requestedDocument) {
    return {
      ok: false,
      kind: 'document_not_found',
      requestedDocument,
      notServed: search.requestedNotServed,
      documents,
      readable: readableExcept(requestedDocument),
      filerLookupFailed,
    };
  }
  // Any listing yields a primary, so a default call that got here was not served one.
  const unserved = search.unserved ?? { name: errorPrimaryName, role: 'primary' };
  return {
    ok: false,
    kind: 'no_documents',
    documents,
    readable: readableExcept(unserved.name),
    unserved,
    filerLookupFailed,
  };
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
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  ciks: string[],
  requestedDocument: string | undefined,
  search: ArchiveSearch,
): Promise<ServedDocument | ReadMiss | undefined> {
  /** First archive path whose index named a primary the archive answered 404 for. */
  let unserved:
    | { cik: string; items: FilingIndexItem[]; primary: string; records: FilingRecords }
    | undefined;
  const submission = `${accessionNumber}.txt`;

  for (const cik of ciks) {
    search.tried.add(cik);
    const index = await api.tryGetFilingIndex(cik, accessionNumber, scope);
    if (!index) continue;

    // Records name the primary every outcome below reports, error catalogs included.
    const items = index.directory.item;
    const records = await readFilingRecords(api, scope, cik, accessionNumber);
    search.lastIndexed = { items, records };
    const requested =
      requestedDocument &&
      documentNamed(requestedDocument, accessionNumber, items, records.headers);
    const requestedNames = requested
      ? requestedReadNames(requested, accessionNumber, items, records)
      : undefined;
    if (requested && !requestedNames) continue;

    const primary = findPrimaryDocument(items, accessionNumber, records);
    if (!primary) continue;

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
        requestedDocument: targetName,
        documentType,
        documents,
        readable: findReadableDocument(documents, extracts, accessionNumber, failed),
        noTextIn: failed.length > 1 ? 'extract' : undefined,
      };
    }

    const rendering = requested
      ? undefined
      : renderingToRead(primary, accessionNumber, items, records);
    const names =
      requestedNames ??
      (rendering ? [rendering, primary] : archiveSpellings(primary, accessionNumber));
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
      const html = optional ? await unlessSecUnavailable(scope, read) : await read();
      if (html) {
        const encoded =
          name === submission &&
          encodedSubmissionOutcome(html, accessionNumber, items, headers, requested);
        return (
          encoded || { ok: true, cik, headers, html, items, name, primary, requested, submissions }
        );
      }
    }
    if (requested) search.requestedNotServed = true;
    else unserved ??= { cik, items, primary: targetName, records };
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
    encodedSubmissionOutcome(html, accessionNumber, items, records.headers, undefined) ?? {
      ok: true,
      cik,
      headers: records.headers,
      html,
      items,
      name: submission,
      primary: submission,
      submissions: records.submissions,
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
    requestedDocument: failed,
    documentType: binaryType(failed, headers?.documents.get(failed)?.type) ?? 'BINARY',
    documents,
    readable: undefined,
    noTextIn: 'submission',
  };
}

/**
 * Read a filing's header page and its filer's submissions feed together. A
 * missing header page is `null`; the feed is required for the response metadata,
 * so its failure fails the call as it always has.
 */
async function readFilingRecords(
  api: EdgarApiService,
  scope: CallScope,
  cik: string,
  accessionNumber: string,
): Promise<FilingRecords> {
  const [submissions, headers] = await Promise.all([
    api.getSubmissions(cik, scope),
    api.tryGetFilingHeaders(cik, accessionNumber, scope),
  ]);
  return { headers, submissions };
}

/**
 * The CIKs whose archive directories are searched first, in order: the caller's
 * `cik` alone, or the filers EDGAR full-text search records for the accession, then
 * the CIK the accession number opens with — the filer's own, or a filing agent's.
 * When SEC cannot answer the search (#215), the prefix alone is searched and
 * `filerLookupFailed` says so; the caller's cancellation and a rate-limit refusal
 * still end the call. `listed` says the search found the accession, which shows
 * EDGAR holds the filing (#256).
 */
async function resolveCandidateCiks(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  providedCik: string | undefined,
): Promise<{ ciks: string[]; filerLookupFailed: boolean; listed: boolean }> {
  if (providedCik) {
    return { ciks: [providedCik.padStart(10, '0')], filerLookupFailed: false, listed: false };
  }

  const searched = await lookUpFilingCiks(api, scope, accessionNumber);
  return {
    ciks: [...new Set([...(searched ?? []), accessionPrefixCik(accessionNumber)])],
    filerLookupFailed: searched === undefined,
    listed: Boolean(searched?.length),
  };
}

/**
 * The filers EDGAR full-text search records for the accession, in SEC's order, or
 * `undefined` when SEC could not answer the search: unavailable as
 * {@link unlessSecUnavailable} reads it, or the search endpoint answering 404, which
 * it never does for a search it ran — one matching nothing answers 200 (#256).
 */
function lookUpFilingCiks(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
): Promise<string[] | undefined> {
  return unlessSecUnavailable(scope, async () => {
    try {
      return await api.findFilingCiks(accessionNumber, scope);
    } catch (error) {
      if (error instanceof McpError && error.code === JsonRpcErrorCode.NotFound) return;
      throw error;
    }
  });
}

/**
 * The parties the filing's index page names, read under the accession number's
 * own prefix CIK: SEC serves the page there for any filing that exists, a filing
 * agent's prefix included, even when that directory holds no `index.json` (#203).
 * `null` when the page is missing; `undefined` when SEC could not serve it.
 */
function readFilingParties(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
): Promise<string[] | null | undefined> {
  return unlessSecUnavailable(scope, () =>
    api.tryGetFilingPartyCiks(accessionPrefixCik(accessionNumber), accessionNumber, scope),
  );
}

/** The CIK an accession number opens with, padded to 10 digits: the submitter's, filer or agent. */
function accessionPrefixCik(accessionNumber: string): string {
  return accessionNumber.slice(0, 10);
}

/**
 * Run an optional SEC lookup, answering `undefined` when SEC is unavailable for it:
 * no response or an unreadable body (`sec_unreachable`), a 500, 502, 503, or 504
 * once its retries are spent (`sec_unavailable`, #233), or a full-text search
 * backend failure or refusal (`efts_degraded_response`), all
 * `ServiceUnavailable`, or a 408 or 425, which map to `Timeout`. Everything else is
 * rethrown untouched — the caller's cancellation, a rate-limit refusal (SEC's block
 * covers every request the call would send next), and any other failure that says
 * the request itself is wrong.
 */
async function unlessSecUnavailable<T>(
  scope: CallScope,
  lookup: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await lookup();
  } catch (error) {
    const unavailable =
      error instanceof McpError &&
      (error.code === JsonRpcErrorCode.ServiceUnavailable ||
        error.code === JsonRpcErrorCode.Timeout);
    if (!unavailable || scope.signal.aborted) throw error;
    return;
  }
}
