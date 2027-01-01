/**
 * @fileoverview Fetch a specific filing's metadata and document content by accession number.
 * @module mcp-server/tools/definitions/get-filing
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  accessionNumberField,
  filerCik,
  normalizeAccessionNumber,
} from '@/mcp-server/tools/filing-inputs.js';
import { filingReadFailure } from '@/mcp-server/tools/filing-read-failure.js';
import { filingResultSchema, formatFilingResult } from '@/mcp-server/tools/filing-result.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import { SEC_UPSTREAM_ERRORS } from '@/mcp-server/tools/sec-upstream-errors.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { filingArchiveUrl, getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import {
  readFiling,
  readSubmissionHeader,
  type TextExtractRead,
} from '@/services/edgar/filing-archive.js';
import { categorizeDocuments, summarizeImages } from '@/services/edgar/filing-documents.js';
import { detectHeadings, foldForHeadingMatch } from '@/services/edgar/filing-headings.js';
import { outlineCutNote, renderOutline, selectOutline } from '@/services/edgar/filing-outline.js';
import { findPhrase } from '@/services/edgar/find-phrase.js';
import { checkLaterFilings, laterFilingsNotice } from '@/services/edgar/later-filings.js';
import { resolveSection, type SectionLanding } from '@/services/edgar/section-landing.js';
import { findPageStart, occurrenceContext, windowText } from '@/services/edgar/text-page.js';

/** Longest `find` phrase, in characters (#238). */
const MAX_FIND_CHARS = 200;
/** Most occurrences of a `find` phrase one response lists; `occurrences_total` counts them all. */
const MAX_LISTED_OCCURRENCES = 20;

/** A proxy or information statement form: DEF 14A, DEFA14A, DEFM14A, PRE 14A, PREM14C, … */
const PROXY_FORM_RE = /^(?:DEF|PRE)[ACMNR]? ?14[AC]\b/;

/**
 * Said on every page of a form read raw because its labeled copy, or the index that names one,
 * could not be read. Not that this form has a copy: a few, such as Form C-W, have none (#393).
 */
const UNREAD_COPY_NOTICE =
  "SEC's labeled copy of this form, which most XML forms have, could not be read, so this text is the raw XML, its values unlabeled. The same call without offset tries again.";

/** Said to a call whose offset may count in the raw text an earlier read gave (#393). */
const MOVED_TEXT_NOTICE =
  'An earlier read of this filing gave its raw XML in place of this labeled copy. An offset from that text does not fit this one: if yours came from it, start again without offset.';

/** `content_limit`: a page holds at most 200,000 characters (#197). */
const contentLimit = limitClamp({
  tool: 'secedgar_get_filing',
  field: 'content_limit',
  min: 1000,
  cap: 200_000,
  bound: 1_000_000,
  shape: (n) => n.default(50000),
  description:
    'Characters of document text per page. Default 50,000 (about 12,000 words); 200,000 fits full financial statements, and a 10-K can pass 500,000. Page on with offset; section and find open a page at a heading or a phrase.',
});

export const getFilingTool = tool('secedgar_get_filing', {
  description:
    "Fetch a specific filing's metadata and document content by accession number. Returns the primary document as readable text. Use offset/next_offset for multi-page access to large filings (10-K, S-1 can exceed 1M chars): pass the next_offset from a truncated response as offset, without section or find, to read the next page. Use section to jump directly to a heading (e.g. 'risk factors', 'item 7') or a financial statement ('income statement') without needing an offset, or find to open the page at a phrase in the text (e.g. 'net revenue retention') and list where it occurs.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  // Agent-facing disclosure of the content window. `content_truncated` types the
  // fact on the wire; this carries how much of the document the page actually
  // held and the cap that produced it, which the output schema does not.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Later filings amending this one; how to read the next page or list more find occurrences; which file was read when the primary is binary or not served; an XML form read without its labels; text missing from a very large document; a section landing on a line; the heading count of a cut outline.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when the document is longer than `content_limit` allowed through.'),
    shown: z.number().optional().describe('Characters of document text returned on this page.'),
    cap: z.number().optional().describe('The `content_limit` that was applied.'),
  },

  errors: [
    {
      reason: 'document_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'A specific document was requested but not present in the filing archive',
      recovery:
        "Pick a filename from the categorized document list in the error message; when the archive does not serve the one requested, pass the filer's CIK as cik.",
      thrownBy: 'service',
    },
    {
      reason: 'no_documents',
      code: JsonRpcErrorCode.NotFound,
      when: 'Filing index lists items but no fetchable primary document was found',
      recovery:
        "Pass the filer's CIK as cik (resolve it with secedgar_company_search), or set document to another filename listed in the error message.",
      thrownBy: 'service',
    },
    {
      reason: 'binary_document',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested document is a binary entry (scanned image, PDF, archive), or no document was requested and the filing holds a binary primary with no text extract',
      recovery:
        'Pick a text document (.htm, .txt, .xml) from the list in the error message, when it lists one.',
      thrownBy: 'service',
    },
    {
      reason: 'filing_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No EDGAR source lists the accession number — no directory tried holds it, full-text search has no record of it, and SEC serves no index page for it — or the lookups that could show it were unavailable',
      recovery: 'Verify the accession number and pass the company CIK explicitly.',
      thrownBy: 'service',
    },
    {
      reason: 'filing_not_served',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'EDGAR shows the filing exists — full-text search lists it, or SEC serves its index page — but the SEC archive answered 404 for its directory listing under every CIK tried, an answer SEC caches for several minutes',
      recovery:
        'Retry the same call in a few minutes — the SEC archive is not serving this existing filing right now, and nothing in the request needs to change.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The provided offset is at or beyond the end of the document',
      recovery: 'Use an offset less than the total document length shown in the error message.',
    },
    {
      reason: 'section_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The section string matched no detected heading and no line of the document',
      recovery:
        'Pick a heading from the outline in the error message or pass a subheading exactly as the document prints it; pass a phrase that is not a heading as find, or page with offset.',
    },
    {
      reason: 'phrase_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No occurrence of the find phrase starts at or after offset: the document does not contain it, or holds it only before offset',
      recovery:
        'Check the phrase against the document text, or pass a smaller offset to search from earlier in the document.',
    },
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z.object({
    accession_number: accessionNumberField,
    cik: filerCik
      .optional()
      .describe(
        "Filer CIK, digits only (from secedgar_company_search). Optional but faster. Omitted, the filer is found from the accession number through full-text search (2001 on) and its prefix, often a filing agent's CIK, then through the filers its index page names.",
      ),
    content_limit: contentLimit.schema(true),
    document: z
      .string()
      .optional()
      .describe(
        'Filename within the filing ("ex-21.htm"), or its SEC type when one document has it ("EX-99.1"). Omitted or blank: the primary document, or EDGAR\'s text extract of a PDF one. The response lists both under documents; entries marked binary hold no text and are rejected.',
      ),
    include_images: z
      .boolean()
      .default(false)
      .describe(
        'List graphics under documents.auxiliary instead of summarizing them in documents.images. A primary image or an image filed as an exhibit stays listed. Independent of include_xbrl.',
      ),
    include_xbrl: z
      .boolean()
      .default(false)
      .describe(
        'List XBRL viewer artifacts and taxonomy files (R*.htm, linkbase and instance .xml, .xsd, MetaLinks.json, FilingSummary.xml, Show.js, report.css, *-xbrl.zip, Financial_Report.xlsx, EX-101.* exhibits) under documents.xbrl. Off by default: about 100 entries on a typical 10-K, rarely needed to read it.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Character offset into the extracted document text. Pass next_offset from a truncated response to continue reading the next page, and leave section and find out: section takes precedence over offset, and with find, offset is where the search starts. Default 0 reads from the beginning.',
      ),
    section: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Open at a heading or line, ignoring case, whitespace runs, quote and dash style: 'risk factors', 'item 7', 'Part II, Item 1A', 'MD&A', or a statement by its usual name ('income statement'). For other phrases use find. Outranks find and offset, so omit when paging with next_offset.",
      ),
    find: z
      .string()
      .max(MAX_FIND_CHARS)
      .optional()
      .describe(
        "Open at a phrase (e.g. 'net revenue retention') and list up to 20 occurrences from there. Substring match ignoring case, whitespace runs, quote and dash style. No patterns. Starts at offset, so omit find when paging with next_offset. Section outranks it. Blank is omitted.",
      ),
  }),
  inputAliases: {
    accession: 'accession_number',
    max_chars: 'content_limit',
  },

  output: filingResultSchema,

  async handler(input, ctx) {
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);
    const pageLimit = contentLimit.apply(input.content_limit, ctx);

    const accn = normalizeAccessionNumber(input.accession_number);
    // A blank `document` reads as omitted (#203): no archive file has a blank name,
    // and requesting one fetches SEC's directory listing page instead. A blank `find`
    // does too (#238), the way a form client sends an unset field.
    const document = input.document?.trim() ? input.document : undefined;
    const find = input.find?.trim() ? input.find : undefined;

    const read = await readFiling(api, scope, accn, input.cik, document, input.offset);
    if (!read.ok) {
      const miss =
        !input.include_images && 'documents' in read
          ? { ...read, documents: summarizeImages(read.documents) }
          : read;
      throw filingReadFailure(ctx, accn, miss);
    }
    const { earlierRawLength = 0, filing, submissions } = read;
    const { headers, links, name, primary, text: fullText, textExtract, unservedPrimary } = filing;

    // Form, filing date, period, and file number come from the submissions feed's recent
    // window when the accession sits in it. An older filing takes them from its own SEC
    // header (#126). The header's file number is the party block's for the CIK whose feed
    // is read: a co-registrant's own suffixed number, the one its feed rows carry (#282).
    // Read before `section` resolves, which ranks a proxy statement's headings apart.
    const recent = submissions.filings.recent;
    const idx = recent.accessionNumber.indexOf(accn);
    const header = idx >= 0 ? undefined : await readSubmissionHeader(api, scope, accn, filing);

    const form = idx >= 0 ? recent.form[idx] : header?.form;
    const filingDate = idx >= 0 ? recent.filingDate[idx] : header?.filingDate;
    const periodEnding = idx >= 0 ? recent.reportDate[idx] : header?.periodOfReport;
    const fileNumber = idx >= 0 ? recent.fileNumber?.[idx] : header?.fileNumbers?.get(filing.cik);
    // The same feed names the filings that amend or withdraw this one; no request.
    // A filing the feed omits is placed among its rows by its own filing date (#268).
    const laterCheck = checkLaterFilings(recent, idx, {
      form,
      period: periodEnding,
      filingDate,
      fileNumber,
    });
    const laterNotice = laterCheck && laterFilingsNotice(laterCheck);
    const laterFilings =
      laterCheck?.kind === 'checked' && laterCheck.filings.length ? laterCheck.filings : undefined;

    // The offset that starts a page or a search counts in one text; section uses none.
    const copyNotice = filing.unreadCopy
      ? UNREAD_COPY_NOTICE
      : !input.section && input.offset > 0 && input.offset < earlierRawLength
        ? MOVED_TEXT_NOTICE
        : undefined;
    // Clients reliably see only an error's message and hint, so a miss says it there.
    const inThisText = (problem: string) => [problem, copyNotice].filter(Boolean).join(' ');

    // Where the page starts: section, else find, else offset. Under find, offset
    // is where the search starts (#238).
    let effectiveOffset = input.offset;
    let sectionNotice: string | undefined;
    let phrase:
      | { occurrences: Array<{ context: string; offset: number }>; total: number }
      | undefined;
    let findNotice: string | undefined;

    if (input.section) {
      // Every detected heading is a candidate; the 50-entry cap is the
      // rendered outline's alone (#169).
      const headings = detectHeadings(fullText);
      // A value of whitespace alone folds to an empty needle, which every
      // heading contains and every line starts with, so it fails before
      // resolution rather than landing unasked on whatever comes first.
      const blank = foldForHeadingMatch(input.section) === '';
      const landing = blank
        ? undefined
        : resolveSection(
            { headings, links, text: fullText },
            input.section,
            PROXY_FORM_RE.test(form ?? ''),
          );
      if (landing === undefined) {
        // Render the outline into the message itself — clients reliably see only
        // message + recovery hint, not error data (#70).
        const outline = selectOutline(headings);
        const outlineLabel =
          outline.length < headings.length
            ? `Outline (${outline.length} of ${headings.length} detected headings):`
            : 'Outline:';
        const outlineBlock =
          outline.length > 0 ? `\n\n${outlineLabel}\n${renderOutline(outline)}` : '';
        const hint =
          headings.length > 0
            ? 'Pick a heading from the outline above and pass it as section; a subheading the outline omits matches when passed exactly as the document prints it. For a phrase that is not a heading, pass it as find instead.'
            : 'No headings were detected in this document — pass a phrase as find to locate it in the text, or use offset paging.';
        const problem = blank
          ? `Section is blank: ${describeBlankSection(input.section)}, leaving nothing to match.`
          : `Section '${input.section}' not found in this document.`;
        throw ctx.fail('section_not_found', `${inThisText(problem)}${outlineBlock}`, {
          section: input.section,
          outline,
          recovery: { hint },
        });
      }
      effectiveOffset = landing.offset;
      sectionNotice = landingNotice(landing, input.section);
    } else if (find) {
      const matches = findPhrase(fullText, find, input.offset, MAX_LISTED_OCCURRENCES);
      const first = matches.listed[0];
      if (first === undefined) {
        // Each rule's hint names only that rule: absent from the document, or present only before offset.
        const [problem, hint] =
          matches.total === 0
            ? [
                `Phrase '${find}' does not occur in this document.`,
                'Check the spelling or pass a shorter phrase. The search ignores case, whitespace runs, quote and dash style. Keep hyphens where the document has them.',
              ]
            : [
                `Phrase '${find}' does not occur at or after offset ${input.offset}; ${matches.before === 1 ? 'its one occurrence comes' : `all ${matches.before} occurrences come`} before it.`,
                'Pass a smaller offset, or leave offset out, to search from the start of the document.',
              ];
        throw ctx.fail('phrase_not_found', inThisText(problem), {
          find,
          offset: input.offset,
          occurrences_before: matches.before,
          recovery: { hint },
        });
      }
      effectiveOffset = findPageStart(fullText, first.offset);
      phrase = {
        occurrences: matches.listed.map((o) => ({
          offset: o.offset,
          context: occurrenceContext(fullText, o),
        })),
        total: matches.total,
      };
      const atOrAfter = matches.total - matches.before;
      const last = matches.listed[matches.listed.length - 1] ?? first;
      if (atOrAfter > matches.listed.length) {
        findNotice = `${matches.listed.length} of the ${atOrAfter} occurrences at or after offset ${input.offset} are listed; to list the next ones, pass the same find with offset ${last.end}.`;
      }
    }

    if (effectiveOffset >= fullText.length && fullText.length > 0) {
      throw ctx.fail(
        'offset_out_of_range',
        inThisText(
          `Offset ${effectiveOffset} is beyond the end of this document (total length: ${fullText.length}).`,
        ),
        {
          offset: effectiveOffset,
          content_total_length: fullText.length,
        },
      );
    }

    const { text, truncated, totalLength, nextOffset } = windowText(
      fullText,
      effectiveOffset,
      pageLimit,
    );

    // Emit outline on first-page truncated responses (not on subsequent pages, section jumps, or find pages)
    const shouldEmitOutline = truncated && effectiveOffset === 0 && !input.section && !find;
    const detected = shouldEmitOutline ? detectHeadings(fullText) : undefined;
    const outline = detected && selectOutline(detected);

    // `notice` is last-wins across notice/truncated, so every disclosure rides inside
    // one string. The outline is emitted only on a truncated page, so the cut always
    // has paging guidance to join.
    const fallbackNotice = unservedPrimary
      ? `The filing index names ${escapeMarkdownInline(unservedPrimary)} as the primary document, but the SEC archive does not serve it, so this text is the full submission file ${escapeMarkdownInline(name)}.`
      : textExtract && textExtractNotice(name, textExtract);
    const unreadNotice = filing.unread
      ? `This document is too large to convert whole: the text of its last ${filing.unread} characters of markup is missing, and find and section cannot reach it.`
      : undefined;
    const catalog = categorizeDocuments(
      filing.items,
      accn,
      primary,
      headers?.documents ?? null,
      input.include_xbrl,
    );
    const documents = input.include_images ? catalog : summarizeImages(catalog);
    const disclosures = [
      documents.images && 'Set include_images=true to list the omitted images.',
      laterNotice,
      fallbackNotice,
      copyNotice,
      unreadNotice,
      sectionNotice,
      findNotice,
    ];
    if (truncated) {
      // section outranks offset, so a caller who keeps it reads this page again;
      // one who keeps find searches on from next_offset instead of reading it.
      const nextPage = input.section
        ? 'as offset without section to read the next page — section takes precedence over offset.'
        : find
          ? 'as offset without find to read the next page — with find, offset is where the search starts.'
          : 'as offset to read the next page, or jump with section.';
      const paging = `Showing ${text.length} of ${totalLength} characters. Pass next_offset (${nextOffset ?? '?'}) ${nextPage}`;
      const outlineCut = detected && outline && outlineCutNote(outline, detected);
      ctx.enrich.truncated({
        shown: text.length,
        cap: pageLimit,
        guidance: [...disclosures, paging, outlineCut].filter(Boolean).join(' '),
      });
    } else if (disclosures.some(Boolean)) {
      ctx.enrich.notice(disclosures.filter(Boolean).join(' '));
    }

    ctx.log.info('Filing retrieved', {
      accessionNumber: accn,
      cik: filing.cik,
      contentLength: totalLength,
      offset: effectiveOffset,
      inRecentWindow: idx >= 0,
      headersResolved: headers !== null,
      unservedPrimary,
      unreadCopy: filing.unreadCopy?.kind,
      extractOf: textExtract?.primary,
    });

    return {
      accession_number: accn,
      form: form || undefined,
      filing_date: filingDate || undefined,
      company_name: submissions.name || undefined,
      cik: filing.cik,
      period_ending: periodEnding || undefined,
      later_filings: laterFilings,
      // A primary read as another file — its text extract (#343), its accession-prefixed
      // spelling (#213), or SEC's rendering (#216) — is reported by that name, as
      // filing_url is; documents keeps the index's names.
      primary_document: filing.requested ? primary : name,
      requested_document: filing.requested === primary ? undefined : filing.requested,
      documents,
      content: text,
      content_truncated: truncated,
      content_total_length: totalLength,
      next_offset: nextOffset,
      outline,
      occurrences: phrase?.occurrences,
      occurrences_total: phrase?.total,
      filing_url: filingArchiveUrl(filing.cik, accn, name),
      documents_url: filingArchiveUrl(filing.cik, accn, ''),
    };
  },

  format: (result) => [{ type: 'text', text: formatFilingResult(result) }],
});

/** `secedgar_get_filing` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createGetFilingTool(options: LimitClampOptions) {
  return withLimitClamps(getFilingTool, [contentLimit], options);
}

/**
 * Says where a page opened by `section` starts, when that is not a heading printing the
 * value. The notice is authored Markdown, so the filing's and the caller's text is escaped.
 */
function landingNotice(
  { readAs, source, title }: SectionLanding,
  section: string,
): string | undefined {
  const value = `section '${escapeMarkdownInline(section)}'`;
  if (readAs) return `No heading or line matches ${value}, so it was read as ${readAs}.`;
  switch (source) {
    case 'heading':
      return;
    case 'statement':
      return (
        title &&
        `This page starts at the statement ${value} names, titled '${escapeMarkdownInline(title)}' here.`
      );
    case 'line':
      return `No detected heading matches ${value}, so this page starts at the first document line that does.`;
    case 'line-over-heading':
      return `No detected heading equals ${value}, so this page starts at the first document line that does, ahead of headings that only contain it.`;
    case 'line-over-toc':
      return `No detected heading outside the table of contents matches ${value}, so this page starts at the first document line that does.`;
  }
}

/**
 * A blank `section` described by its length and the code points it holds, each
 * named once in order of first appearance ("its 2 characters are all whitespace
 * (U+0009, U+000A)"), since the value itself prints as nothing. Every character
 * a fold strips is in the BMP, so a code unit is its code point.
 */
function describeBlankSection(section: string): string {
  const codes = new Set(
    Array.from(section, (c) => `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`),
  );
  const count =
    section.length === 1 ? 'its 1 character is' : `its ${section.length} characters are all`;
  return `${count} whitespace (${[...codes].join(', ')})`;
}

/** Says that the text is an extract EDGAR filed, what it stands in for, and which extracts are left. */
function textExtractNotice(
  name: string,
  { ofPrimary, primary, primaryType, unread }: TextExtractRead,
): string {
  const source = ofPrimary
    ? `EDGAR's extract of it, ${escapeMarkdownInline(name)}`
    : `${escapeMarkdownInline(name)}, the first of the filing's EDGAR text extracts that is not blank`;
  const others = unread.length
    ? ` To read the filing's other text extracts, pass as document: ${unread.map((other) => escapeMarkdownInline(other)).join(', ')}.`
    : '';
  return `The primary document, ${escapeMarkdownInline(primary)}, is a ${primaryType} entry with no readable text, so this text is ${source}.${others}`;
}
