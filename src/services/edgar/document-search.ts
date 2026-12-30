/**
 * @fileoverview The search for one document of a filing over the archive directories that may hold
 * it: which document the caller means, the names SEC may serve it by, and what a search that found
 * none has to say. What is done with the document is the caller's.
 * @module services/edgar/document-search
 */

import type { CallScope } from './call-scope.js';
import type { getEdgarApiService } from './edgar-api-service.js';
import { FilingDirectories, type FilingMiss } from './filing-directories.js';
import {
  type CategorizedDocuments,
  canRender,
  categorizeDocuments,
  documentNamed,
  type FilingIndexItem,
  type FilingRecords,
  findPrimaryDocument,
  findReadableDocument,
  RENDERING_PATH,
  type ReadableDocument,
  renderingOf,
  requestedReadNames,
  textExtractNames,
} from './filing-documents.js';
import { indexedRendering, type LabeledCopy } from './indexed-rendering.js';

type EdgarApiService = ReturnType<typeof getEdgarApiService>;

/** A document a directory's listing names and the archive answered 404 for. */
interface UnservedDocument {
  name: string;
  /** Whether it is the primary, or the text extract read in place of a binary one (#343). */
  role: 'extract' | 'primary';
}

/** Why a search ended with no document. */
export type DocumentMiss =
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
  | FilingMiss;

/** A directory that lists the filing and the document looked for. */
export interface OpenDirectory {
  cik: string;
  items: FilingIndexItem[];
  /** The filing's primary document, by the name the listing gives it. */
  primary: string;
  records: FilingRecords;
  /** SEC's rendering of the primary, only for a default text read of a form that may have one. */
  rendering: LabeledCopy | undefined;
  /** The listed name of the document the caller asked for; absent when none was. */
  requested?: string | undefined;
  /** The names SEC may serve `requested` under, in the order to try them. */
  requestedNames?: string[] | undefined;
}

/** One call's search for the document `requestedDocument` means, or for the primary without one. */
export class DocumentSearch {
  readonly accessionNumber: string;
  readonly api: EdgarApiService;
  /** True once a directory listed the requested document and the archive answered 404 for it. */
  requestedNotServed = false;
  readonly scope: CallScope;
  /** The filing's full submission file, which holds every document of it. */
  readonly submission: string;
  /**
   * What the default call reads, once a directory listed it and the archive served
   * neither it nor, for a primary, the full submission.
   */
  unserved: UnservedDocument | undefined;
  readonly #directories: FilingDirectories;
  /** The last archive path whose index exists, with its records, for the error catalog. */
  #lastIndexed: { items: FilingIndexItem[]; records: FilingRecords } | undefined;
  readonly #requestedDocument: string | undefined;

  constructor(
    api: EdgarApiService,
    scope: CallScope,
    accessionNumber: string,
    providedCik: string | undefined,
    requestedDocument: string | undefined,
  ) {
    this.api = api;
    this.scope = scope;
    this.accessionNumber = accessionNumber;
    this.submission = `${accessionNumber}.txt`;
    this.#requestedDocument = requestedDocument;
    this.#directories = new FilingDirectories(api, scope, accessionNumber, providedCik);
  }

  /**
   * What `searchIn` finds in the candidate directories, else in those of the filing's other
   * parties ({@link FilingDirectories.others}), tried once a candidate listed the document and
   * the archive did not serve it, or no directory listed the filing.
   */
  async run<T extends object>(
    searchIn: (ciks: string[]) => Promise<T | undefined>,
  ): Promise<T | DocumentMiss> {
    const found = await searchIn(await this.#directories.candidates());
    if (found) return found;
    if (!this.#lastIndexed?.items.length || this.requestedNotServed || this.unserved) {
      const refound = await searchIn(await this.#directories.others());
      if (refound) return refound;
    }
    return this.#miss();
  }

  /**
   * Read `cik`'s listing of the filing and the records that name its documents, or answer
   * `undefined` when the directory has none, or lists nothing the search is for.
   */
  async open(cik: string, purpose: 'read' | 'save'): Promise<OpenDirectory | undefined> {
    const { accessionNumber } = this;
    const items = await this.#directories.list(cik);
    if (!items) return;

    // Records name the primary every outcome reports, error catalogs included.
    const records = await this.#readRecords(cik);
    this.#lastIndexed = { items, records };
    const requested =
      this.#requestedDocument &&
      documentNamed(this.#requestedDocument, accessionNumber, items, records.headers);
    const primary = findPrimaryDocument(items, accessionNumber, records);
    if (!primary) return;
    const automatic = !requested && purpose === 'read' && canRender(primary, items);
    const file =
      requested && RENDERING_PATH.test(requested)
        ? requested.slice(requested.lastIndexOf('/') + 1)
        : undefined;
    const target = automatic ? primary : file;
    let rendering: LabeledCopy | undefined;
    if (target && items.some(({ name }) => name === target)) {
      const recorded = renderingOf(target, accessionNumber, records);
      if (recorded) rendering = { kind: 'named', path: recorded };
      else if (
        /\.xml$/i.test(target) &&
        items.some(({ name }) => name === `${accessionNumber}-index.json`)
      ) {
        rendering = await indexedRendering(
          this.api,
          this.scope,
          cik,
          accessionNumber,
          target,
          !automatic,
        );
      }
    }
    const requestedNames = requested
      ? requestedReadNames(
          requested,
          accessionNumber,
          items,
          rendering?.kind === 'named' ? rendering.path : undefined,
        )
      : undefined;
    if (requested && !requestedNames) return;

    return {
      cik,
      items,
      primary,
      records,
      rendering: automatic ? rendering : undefined,
      requested,
      requestedNames,
    };
  }

  /**
   * Read a filing's header page and its filer's submissions feed together. A
   * missing header page is `null`; the feed is required for the response metadata,
   * so its failure fails the call as it always has.
   */
  async #readRecords(cik: string): Promise<FilingRecords> {
    const [submissions, headers] = await Promise.all([
      this.api.getSubmissions(cik, this.scope),
      this.api.tryGetFilingHeaders(cik, this.accessionNumber, this.scope),
    ]);
    return { headers, submissions };
  }

  /** What the directories searched say of the document none of them gave. */
  #miss(): DocumentMiss {
    if (!this.#lastIndexed?.items.length) return this.#directories.miss();
    const { accessionNumber } = this;
    const { filerLookupFailed } = this.#directories;
    const { items, records } = this.#lastIndexed;
    // Categorize as the success path does: the same primary, the header page's types.
    const primary = findPrimaryDocument(items, accessionNumber, records) ?? '';
    const documents = categorizeDocuments(
      items,
      accessionNumber,
      primary,
      records.headers?.documents ?? null,
      false,
    );
    const extracts = textExtractNames(items, records.headers);
    const readableExcept = (failed: string) =>
      findReadableDocument(documents, extracts, accessionNumber, [failed]);

    if (this.#requestedDocument) {
      return {
        ok: false,
        kind: 'document_not_found',
        requestedDocument: this.#requestedDocument,
        notServed: this.requestedNotServed,
        documents,
        readable: readableExcept(this.#requestedDocument),
        filerLookupFailed,
      };
    }
    // Any listing yields a primary, so a default call that got here was not served one.
    const unserved = this.unserved ?? { name: primary, role: 'primary' };
    return {
      ok: false,
      kind: 'no_documents',
      documents,
      readable: readableExcept(unserved.name),
      unserved,
      filerLookupFailed,
    };
  }
}
