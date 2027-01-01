/**
 * @fileoverview Words the failure of a filing read: what went wrong, the filenames the caller can
 * pick from, and the next call to make.
 * @module mcp-server/tools/filing-read-failure
 */

import type { HandlerContext } from '@cyanheads/mcp-ts-core';
import type { McpError } from '@cyanheads/mcp-ts-core/errors';
import { imageSummary } from '@/mcp-server/tools/filing-result.js';
import type { DocumentMiss } from '@/services/edgar/document-search.js';
import { filingArchiveUrl } from '@/services/edgar/edgar-api-service.js';
import type { ReadMiss } from '@/services/edgar/filing-archive.js';
import type { FilingMiss } from '@/services/edgar/filing-directories.js';
import {
  type CategorizedDocuments,
  type DocumentEntry,
  linkedName,
  type ReadableDocument,
} from '@/services/edgar/filing-documents.js';
import { type FactsMiss, MAX_INSTANCE_BYTES } from '@/services/edgar/filing-facts.js';

/**
 * Per-category cap on the catalog rendered into an error message. Distinct from
 * {@link MAX_DOCUMENTS_IN_FORMAT}: the success path renders every filename (see
 * {@link formatDocList}), while an error stays a short, actionable sample plus
 * the true per-category total. Ten holds a real filing's error message under
 * ~1 KB against ~15.7 KB for the same filing rendered in full.
 */
const MAX_DOCUMENTS_IN_ERROR = 10;

/** What an archive miss asks the caller to pass, after a verb (#203). */
const FILER_CIK = "the filer's CIK as cik (resolve it with secedgar_company_search)";
/** Leads an archive miss's hint when SEC could not answer a lookup of the filing's filers (#215). */
const FILER_LOOKUP_UNAVAILABLE =
  'The filer lookup for this accession number was unavailable, so some directories that may hold the filing were not searched.';

/** The error a call fails with when {@link ReadMiss} left it no document. */
export function filingReadFailure(
  ctx: Pick<HandlerContext<ReadMiss['kind']>, 'fail' | 'recoveryFor'>,
  accn: string,
  resolved: ReadMiss,
): McpError {
  // Each miss below comes after every directory the filer lookups found was
  // tried, so the filer's own CIK is the way out an archive miss offers (#203) —
  // except a filing EDGAR shows exists, which only a retry reaches (#256).
  const lookupNote =
    resolved.kind !== 'binary_document' && resolved.filerLookupFailed
      ? `${FILER_LOOKUP_UNAVAILABLE} `
      : '';
  if (resolved.kind === 'document_not_found') {
    // Render candidates into the message itself — clients reliably see only
    // message + recovery hint, not error data (#88), so a content-only client
    // otherwise cannot discover any filename but the primary. Same shape
    // section_not_found already uses for its outline, bounded per category.
    const catalogBlock = renderDocumentCatalog(resolved.documents);
    const { readable } = resolved;
    const primary = resolved.documents.primary[0];
    const submission = `${accn}.txt`;
    // A document the index lists but the archive serves under neither its
    // name nor, for a 2000–2001 sequence-numbered one, its accession-prefixed
    // spelling (#213) is readable only through the full submission file
    // (#158) — unless that is the document that just failed, or it holds a
    // binary primary's encoded bytes (#343), when only the filer's CIK is
    // left (#203).
    // Otherwise the call without document is offered only where it answers:
    // on a readable primary or a text extract, never on a binary primary.
    const hint = resolved.notServed
      ? resolved.requestedDocument === submission
        ? `${lookupNote}The SEC archive does not serve the full submission file under the CIKs tried; pass ${FILER_CIK}.`
        : primary?.binary
          ? `${lookupNote}The SEC archive does not serve it under the CIKs tried; pass ${FILER_CIK}.`
          : `${lookupNote}Use document="${submission}", the full submission file, which holds every document of this filing, or pass ${FILER_CIK}.`
      : readable
        ? `${useDocument(readable)}, or pick another filename from the list above.${
            readable.role === 'other'
              ? ''
              : ' Call secedgar_get_filing again with the same accession_number, include_images=true, include_xbrl=true and no document argument for the complete catalog.'
          }`
        : noReadableDocument(primary?.name === submission);
    return documentNotFound(ctx, resolved, catalogBlock, hint);
  }
  if (resolved.kind === 'binary_document') {
    const catalogBlock = renderDocumentCatalog(resolved.documents);
    const { noTextIn, readable } = resolved;
    const hint = readable
      ? `${useDocument(readable)} or another entry not marked binary. Binary entries hold image, PDF, or archive bytes and have no text to return.`
      : noTextIn === 'submission'
        ? 'This filing holds no readable text: every document in its full submission file is encoded image, PDF, or archive data.'
        : noTextIn === 'extract'
          ? "This filing holds no readable text: its primary document is binary, and EDGAR's text extract is blank."
          : noReadableDocument(resolved.documents.primary[0]?.name === `${accn}.txt`);
    const url = filingArchiveUrl(resolved.cik, accn, linkedName(resolved.requestedDocument, accn));
    return ctx.fail(
      'binary_document',
      `Document '${resolved.requestedDocument}' is a ${resolved.documentType} entry and holds no readable text. Open it at ${url}${catalogBlock}`,
      {
        requested_document: resolved.requestedDocument,
        document_type: resolved.documentType,
        document_url: url,
        documents: resolved.documents,
        recovery: { hint },
      },
      { literals: [url] },
    );
  }
  if (resolved.kind === 'no_documents') {
    const catalogBlock = renderDocumentCatalog(resolved.documents);
    const { unserved } = resolved;
    const missing =
      unserved.role === 'extract'
        ? `EDGAR's text extract of the primary document, ${unserved.name},`
        : `the primary document, ${unserved.name},`;
    // No `document` was requested here — that is what this branch means — so
    // omitting it is the call that just failed and is not a route out. Neither
    // is the document that just failed, nor the full submission tried in a
    // primary's place (#158); another listed document may be served.
    const another = resolved.readable ? ' Or set document to another filename listed above.' : '';
    return ctx.fail('no_documents', `No primary document found in filing ${accn}.${catalogBlock}`, {
      accession_number: accn,
      documents: resolved.documents,
      recovery: {
        hint: `${lookupNote}Pass ${FILER_CIK}: the SEC archive does not serve ${missing} under the CIKs tried.${another}`,
      },
    });
  }
  return filingMissFailure(ctx, accn, resolved);
}

/** The `document_not_found` error of a read or a save, which differ in the way out alone. */
function documentNotFound(
  ctx: Pick<HandlerContext<'document_not_found'>, 'fail' | 'recoveryFor'>,
  {
    documents,
    notServed,
    requestedDocument,
  }: Extract<DocumentMiss, { kind: 'document_not_found' }>,
  catalogBlock: string,
  hint: string,
): McpError {
  const problem = notServed
    ? "is listed in this filing's index, but the SEC archive does not serve it."
    : 'not found in this filing.';
  return ctx.fail(
    'document_not_found',
    `Document '${requestedDocument}' ${problem}${catalogBlock}`,
    { requested_document: requestedDocument, documents, recovery: { hint } },
  );
}

/** The error a call fails with when no archive directory gave a listing of the filing. */
function filingMissFailure(
  ctx: Pick<HandlerContext<FilingMiss['kind']>, 'fail' | 'recoveryFor'>,
  accn: string,
  miss: FilingMiss,
): McpError {
  const lookupNote = miss.filerLookupFailed ? `${FILER_LOOKUP_UNAVAILABLE} ` : '';
  if (miss.kind === 'filing_not_served') {
    const source =
      miss.evidence === 'full_text_search'
        ? 'EDGAR full-text search lists it'
        : 'SEC serves its index page';
    const { ciksTried } = miss;
    return ctx.fail(
      'filing_not_served',
      `Filing '${accn}' exists — ${source} — but the SEC archive answered 404 for its directory listing under ${ciksTried.length === 1 ? 'CIK' : 'CIKs'} ${ciksTried.join(', ')}.`,
      {
        accession_number: accn,
        ciks_tried: ciksTried,
        ...(miss.filerLookupFailed && {
          recovery: {
            hint: `${lookupNote}${ctx.recoveryFor('filing_not_served').recovery.hint}`,
          },
        }),
      },
    );
  }
  const cikSuffix = miss.providedCik ? ` (CIK ${miss.providedCik.padStart(10, '0')})` : '';
  // A lookup that could have shown the filing exists was unavailable, so a retry
  // can reach what this call could not (#215, #256).
  const recoveryHint = miss.providedCik
    ? miss.filerLookupFailed
      ? `${lookupNote}Verify the accession number and CIK are correct, or retry in a minute.`
      : 'Verify the accession number and CIK are correct.'
    : miss.filerLookupFailed
      ? `${lookupNote}Pass ${FILER_CIK}, or retry in a minute.`
      : 'Verify the accession number and pass the company CIK explicitly.';
  return ctx.fail('filing_not_found', `Filing '${accn}' not found${cikSuffix}.`, {
    accession_number: accn,
    cik: miss.providedCik,
    recovery: { hint: recoveryHint },
  });
}

/**
 * The error a save fails with when {@link DocumentMiss} left it no document. A save takes a
 * document of any kind, so where a read's hint names something readable, this one offers every
 * name the filing lists.
 */
export function filingSaveFailure(
  ctx: Pick<HandlerContext<DocumentMiss['kind']>, 'fail' | 'recoveryFor'>,
  accn: string,
  miss: DocumentMiss,
): McpError {
  if (miss.kind === 'filing_not_found' || miss.kind === 'filing_not_served') {
    return filingMissFailure(ctx, accn, miss);
  }
  const { documents } = miss;
  const lookupNote = miss.filerLookupFailed ? `${FILER_LOOKUP_UNAVAILABLE} ` : '';
  const catalogBlock = renderDocumentCatalog(documents);
  const submission = `${accn}.txt`;
  if (miss.kind === 'no_documents') {
    const others = [...documents.exhibits, ...documents.auxiliary];
    const another = others.some(({ name }) => name !== submission)
      ? ', or set document to another filename listed above'
      : '';
    return ctx.fail(
      'no_documents',
      `The SEC archive does not serve the primary document of filing ${accn}, ${miss.unserved.name}, under the CIKs tried.${catalogBlock}`,
      {
        accession_number: accn,
        documents,
        recovery: { hint: `${lookupNote}Pass ${FILER_CIK}${another}.` },
      },
    );
  }
  const { notServed, readable, requestedDocument } = miss;
  const primary = documents.primary[0]?.name;
  const whole =
    requestedDocument === submission
      ? ''
      : `, or save document="${submission}", the full submission file, which holds every document of this filing, PDFs and images in encoded form`;
  // The list above is cut and leaves XBRL files out; a read that answers gives all of it.
  const complete =
    readable && readable.role !== 'other'
      ? ' secedgar_get_filing with include_images=true and include_xbrl=true lists every document of the filing.'
      : '';
  const hint = notServed
    ? `${lookupNote}Pass ${FILER_CIK}${whole}.`
    : `Set document to a filename listed above, or leave it out to save the primary document, ${primary}.${complete}`;
  return documentNotFound(ctx, miss, catalogBlock, hint);
}

/** The reasons a read of a filing's XBRL facts fails with, each declared by the tool. */
type FactsFailure = FilingMiss['kind'] | 'document_not_found' | 'instance_too_large' | 'no_xbrl';

/** The error a call fails with when the filing gave no XBRL facts. `document` is the caller's own. */
export function factsReadFailure(
  ctx: Pick<HandlerContext<FactsFailure>, 'fail' | 'recoveryFor'>,
  accn: string,
  miss: FactsMiss,
  document: string | undefined,
): McpError {
  switch (miss.kind) {
    case 'filing_not_found':
    case 'filing_not_served':
      return filingMissFailure(ctx, accn, miss);
    case 'instance_not_served':
      return ctx.fail(
        'filing_not_served',
        `Filing '${accn}' lists ${miss.instance}, but the SEC archive answered 404 for it under CIK ${miss.cik}.`,
        { accession_number: accn, ciks_tried: [miss.cik] },
      );
    case 'no_xbrl':
      return ctx.fail(
        'no_xbrl',
        `Filing '${accn}' holds no XBRL: none of its files is an instance of tagged facts.`,
        { accession_number: accn, cik: miss.cik },
      );
    case 'instance_not_found':
      return ctx.fail(
        'document_not_found',
        `Document '${document}' is not an XBRL instance of this filing. Its instances: ${miss.instances.join(', ')}.`,
        { instances: miss.instances, requested_document: document },
      );
    case 'instance_too_large':
      return ctx.fail(
        'instance_too_large',
        `The XBRL instance ${miss.instance} is listed at ${miss.bytes} bytes, past the ${MAX_INSTANCE_BYTES} this tool reads.`,
        { bytes: miss.bytes, document: miss.instance },
      );
  }
}

/**
 * Render the categorized document catalog as a labeled block for an error message,
 * capped at {@link MAX_DOCUMENTS_IN_ERROR} per category. Shared by the
 * `document_not_found` and `no_documents` paths so the recoverable filenames read
 * identically on both. Each line carries the category's true total and how many
 * entries were withheld, so a sample never reads as the complete catalog; the
 * complete catalog is what the success path renders through
 * {@link formatDocumentSection}, and the recovery hints point there. Empty string
 * when the filing index yielded no entries at all.
 */
function renderDocumentCatalog(documents: CategorizedDocuments): string {
  const sections: string[] = [];
  const addCategory = (label: string, entries: DocumentEntry[]): void => {
    if (entries.length === 0) return;
    /**
     * Readable entries first. A sample this small is otherwise consumed by scan
     * images on filings that carry hundreds of them, leaving the caller with a
     * recovery list of names it cannot actually pass back. Stable sort, so order
     * within each half is the filing index's own.
     */
    const shown = [...entries]
      .sort((a, b) => Number(a.binary ?? false) - Number(b.binary ?? false))
      .slice(0, MAX_DOCUMENTS_IN_ERROR);
    const names = shown.map((d) => `${d.name} [${d.type}${d.binary ? ', binary' : ''}]`).join(', ');
    const omitted = entries.length - shown.length;
    const tail = omitted > 0 ? ` (+${omitted} more)` : '';
    sections.push(`${label} (${entries.length} total): ${names}${tail}`);
  };

  addCategory('Primary', documents.primary);
  addCategory('Exhibits', documents.exhibits);
  addCategory('Auxiliary', documents.auxiliary);
  if (documents.images)
    sections.push(`${imageSummary(documents.images)}. Set include_images=true to list them.`);
  if (documents.xbrl) addCategory('XBRL', documents.xbrl);

  if (sections.length === 0) return '';
  return `\n\nAvailable documents (up to ${MAX_DOCUMENTS_IN_ERROR} shown per category):\n${sections.join('\n')}`;
}

/** Opens a hint naming the document to read instead. */
function useDocument({ name, role }: ReadableDocument): string {
  const label = { extract: " (EDGAR's text extract)", primary: ' (the primary)', other: '' }[role];
  return `Use document="${name}"${label}`;
}

/**
 * The hint for a filing whose listing names nothing readable. A listing shows only
 * named documents, so when the full submission stands in as the primary, the call
 * without document can still find text there (#203).
 */
function noReadableDocument(readsSubmission: boolean): string {
  const route = readsSubmission
    ? ' Leave document out to read any text it holds under no filename of its own.'
    : '';
  return `This filing lists no document with readable text.${route}`;
}
