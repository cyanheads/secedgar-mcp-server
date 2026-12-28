/**
 * @fileoverview Finds which file of a filing to download and has it downloaded: the document the
 * caller named, or the primary as the filing lists it. What becomes of the bytes is the caller's.
 * @module services/edgar/filing-download
 */

import type { CallScope } from './call-scope.js';
import { type DocumentMiss, DocumentSearch, type OpenDirectory } from './document-search.js';
import type { getEdgarApiService } from './edgar-api-service.js';
import { archiveSpellings, binaryType, listedBytes } from './filing-documents.js';

type EdgarApiService = ReturnType<typeof getEdgarApiService>;

/** One file to ask the archive for. */
export interface DownloadTarget {
  /** The CIK whose directory lists the filing, padded to 10 digits. */
  cik: string;
  /** The document's name in the filing's listing, or the path of SEC's rendering the caller named. */
  document: string;
  /** The name to request it under, which can be another spelling of `document` (#213). */
  name: string;
}

/** The file that was downloaded. */
export interface DownloadedDocument extends DownloadTarget {
  /** Whether it holds image, PDF, or archive bytes. */
  binary: boolean;
  /** The size the listing gives it, absent when it gives none. */
  listedBytes: number | undefined;
  ok: true;
  /** The primary the listing names, when SEC does not serve it and the full submission came in its place (#158). */
  unservedPrimary?: string;
}

/**
 * Hand `download` one target after another until it answers true, false meaning that SEC has no
 * such file. A read as text swaps a document for a readable one, such as a PDF for its text
 * extract, and a download never does: what comes is the document asked for, else the primary as
 * filed, whatever its kind. Only where SEC serves no primary does the full submission stand in,
 * named in the result. An error from `download` ends the search, so a failure of SEC never becomes
 * a different file.
 */
export function downloadDocument(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  providedCik: string | undefined,
  requestedDocument: string | undefined,
  download: (target: DownloadTarget) => Promise<boolean>,
): Promise<DownloadedDocument | DocumentMiss> {
  const search = new DocumentSearch(api, scope, accessionNumber, providedCik, requestedDocument);
  return search.run((ciks) => downloadFrom(search, ciks, download));
}

/** Search the archive directories of `ciks` in order, recording what each taught in `search`. */
async function downloadFrom(
  search: DocumentSearch,
  ciks: string[],
  download: (target: DownloadTarget) => Promise<boolean>,
): Promise<DownloadedDocument | undefined> {
  const { accessionNumber, submission } = search;
  /** The first directory whose primary the archive answered 404 for. */
  let unserved: OpenDirectory | undefined;

  for (const cik of ciks) {
    const directory = await search.open(cik, 'save');
    if (!directory) continue;
    const { primary, requested, requestedNames } = directory;
    const names = requestedNames ?? archiveSpellings(primary, accessionNumber);
    for (const name of names) {
      const target = { cik, document: requested ?? primary, name };
      if (await download(target)) return describe(directory, target, names);
    }
    if (requested) search.requestedNotServed = true;
    else unserved ??= directory;
  }

  if (!unserved) return;
  const { cik, primary } = unserved;
  search.unserved = { name: primary, role: 'primary' };
  if (primary === submission) return;
  const target = { cik, document: submission, name: submission };
  if (!(await download(target))) return;
  return { ...describe(unserved, target, [submission]), unservedPrimary: primary };
}

/** What the filing's records say of a downloaded file, looked up by any name SEC may serve it under. */
function describe(
  { items, records }: OpenDirectory,
  target: DownloadTarget,
  names: string[],
): DownloadedDocument {
  const listed = items.find(({ name }) => names.includes(name));
  const type = records.headers?.documents.get(listed?.name ?? target.document)?.type;
  return {
    ...target,
    ok: true,
    binary: binaryType(target.name, type) !== undefined,
    listedBytes: listedBytes(listed?.size),
  };
}
