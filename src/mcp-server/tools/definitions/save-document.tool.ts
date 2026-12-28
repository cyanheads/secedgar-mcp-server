/**
 * @fileoverview Download one document of a filing into the folder `EDGAR_SAVE_DIR` names. Built only
 * for a stdio server with that folder set; `definitions/index.ts` registers it disabled otherwise.
 * @module mcp-server/tools/definitions/save-document
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import {
  accessionNumberField,
  filerCik,
  normalizeAccessionNumber,
} from '@/mcp-server/tools/filing-inputs.js';
import { filingSaveFailure } from '@/mcp-server/tools/filing-read-failure.js';
import { fileNameProblem, isTooLong, saveFileName } from '@/mcp-server/tools/save-file-name.js';
import { SEC_UPSTREAM_ERRORS } from '@/mcp-server/tools/sec-upstream-errors.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { filingArchiveUrl, getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { RENDERING_PATH } from '@/services/edgar/filing-documents.js';
import {
  type DownloadedDocument,
  type DownloadTarget,
  downloadDocument,
} from '@/services/edgar/filing-download.js';
import { checkRendering, RENDERING_HEAD_BYTES } from '@/services/edgar/indexed-rendering.js';
import { PendingFile } from '@/services/edgar/pending-file.js';

/**
 * `cik`, with a blank read as omitted. The framework does that for a refused `""` only on a
 * read-only tool, and it leaves the padding of a preprocessed field alone, so both are done here.
 */
const optionalCik = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() || undefined : value),
  filerCik.optional(),
);

/** `secedgar_save_document`, saving into `saveDir`, an absolute path. */
export function createSaveDocumentTool(saveDir: string) {
  return tool('secedgar_save_document', {
    description:
      "Save one document of a filing as a file in the save folder set on this server: a PDF, an exhibit, or the whole submission, as SEC serves it. Returns the file's path and size, never its text; to read a filing, use secedgar_get_filing. An existing file is never replaced.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },

    enrichment: {
      notice: z
        .string()
        .optional()
        .describe(
          'When the full submission was saved because SEC does not serve the primary document, or a text file came shorter than SEC lists it.',
        ),
    },

    errors: [
      {
        reason: 'invalid_filename',
        code: JsonRpcErrorCode.ValidationError,
        when: 'filename holds a separator, "..", a character Windows bars, or a control or invisible character, starts or ends with a dot, or is a Windows device name; or the name passes 255 bytes with its extension',
        recovery:
          'Pass a plain, shorter file name such as "annual report 2025", or leave filename out for the default name.',
      },
      {
        reason: 'file_exists',
        code: JsonRpcErrorCode.Conflict,
        when: 'Something in the save folder already has the name, whether or not an earlier call put it there',
        recovery:
          'Use the file at that path if it is the document wanted, or pass another filename to save a second copy.',
        thrownBy: 'service',
      },
      {
        reason: 'save_dir_unusable',
        code: JsonRpcErrorCode.ConfigurationError,
        when: 'The save folder is missing, is not a folder, cannot be written to, or is full',
        recovery:
          'Fix the folder the error names, or point EDGAR_SAVE_DIR at another one and restart the server.',
        thrownBy: 'service',
      },
      {
        reason: 'document_not_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'The filing lists no such document, or lists it and the SEC archive does not serve it',
        recovery:
          "Pick a filename from the list in the error message; when the archive does not serve the one requested, pass the filer's CIK as cik.",
        thrownBy: 'service',
      },
      {
        reason: 'no_documents',
        code: JsonRpcErrorCode.NotFound,
        when: 'document was left out, and the SEC archive serves neither the primary document nor the full submission',
        recovery:
          "Pass the filer's CIK as cik (resolve it with secedgar_company_search), or set document to another filename listed in the error message.",
        thrownBy: 'service',
      },
      {
        reason: 'filing_not_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'No EDGAR source lists the accession number, or the lookups that could show it were unavailable',
        recovery: 'Verify the accession number and pass the company CIK explicitly.',
        thrownBy: 'service',
      },
      {
        reason: 'filing_not_served',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'The filing exists, but the SEC archive answered 404 for its listing under every CIK tried, an answer SEC caches for several minutes',
        recovery:
          'Retry the same call in a few minutes — the SEC archive is not serving this existing filing right now, and nothing in the request needs to change.',
        retryable: true,
        thrownBy: 'service',
      },
      ...SEC_UPSTREAM_ERRORS,
    ],

    input: z.object({
      accession_number: accessionNumberField,
      cik: optionalCik.describe(
        'Filer CIK, digits only (from secedgar_company_search). Optional but faster; omitted, the filer is found from the accession number.',
      ),
      document: z
        .string()
        .optional()
        .describe(
          'Filename within the filing ("ex-21.htm"), or its SEC type when one document has it ("EX-99.1"). Omitted: the primary document as filed, a PDF or a Form 4\'s XML included. "<accession>.txt" is the full submission.',
        ),
      filename: z
        .string()
        .optional()
        .describe(
          "Name for the saved file, with no folder. The document's extension is added when missing. Omitted: <accession>_<document>.",
        ),
    }),
    inputAliases: { accession: 'accession_number', file_name: 'filename' },

    output: z.object({
      accession_number: z.string().describe('Filing accession number, in dash format.'),
      document: z.string().describe('The document saved, by its name in the filing.'),
      document_url: z.string().describe('SEC.gov link it was downloaded from.'),
      path: z.string().describe('Absolute path of the file, on the machine running this server.'),
      filename: z.string().describe("The file's name in the save folder."),
      size_bytes: z.number().describe('Size of the file, in bytes.'),
    }),

    async handler(input, ctx) {
      const accn = normalizeAccessionNumber(input.accession_number);
      // A form client sends a field left empty as "", which reads as omitted.
      const document = input.document?.trim() || undefined;
      const requestedName = input.filename?.trim() || undefined;
      const problem = requestedName && fileNameProblem(requestedName);
      // Not quoted: the character refused can be one that prints as nothing or reverses the line.
      if (problem) throw ctx.fail('invalid_filename', `The filename ${problem}.`);

      await using file = await PendingFile.in(saveDir);
      const api = getEdgarApiService();
      const scope = new CallScope(ctx.signal);

      let filename = '';
      const download = async (target: DownloadTarget): Promise<boolean> => {
        filename = saveFileName(accn, target.document, requestedName);
        if (isTooLong(filename)) {
          throw ctx.fail(
            'invalid_filename',
            'The file name takes more than the 255 bytes a file system allows, its extension included. A character outside ASCII takes two to four.',
          );
        }
        // Before the download, so a name already taken costs none.
        await file.requireFree(filename);
        const { cik, name } = target;
        const head = RENDERING_PATH.test(name) ? new Uint8Array(RENDERING_HEAD_BYTES) : undefined;
        const body = await api.tryStreamFilingDocument(cik, accn, name, scope, async () => {
          const write = await file.begin();
          if (!head) return write;
          return (chunk) => {
            if (file.sizeBytes < head.length)
              head.set(chunk.subarray(0, head.length - file.sizeBytes), file.sizeBytes);
            return write(chunk);
          };
        });
        if (head && body)
          checkRendering(new TextDecoder().decode(head.subarray(0, file.sizeBytes)));
        // An empty answer is no document, as in a read.
        return body !== null && file.sizeBytes > 0;
      };
      const saved = await downloadDocument(api, scope, accn, input.cik, document, download);
      if (!saved.ok) throw filingSaveFailure(ctx, accn, saved);

      const path = await file.commit(filename, ctx.signal);
      const notice = saveNotice(saved, file.sizeBytes);
      if (notice) ctx.enrich.notice(notice);
      ctx.log.info('Filing document saved', {
        accessionNumber: accn,
        cik: saved.cik,
        document: saved.name,
        sizeBytes: file.sizeBytes,
        unservedPrimary: saved.unservedPrimary,
      });

      return {
        accession_number: accn,
        document: saved.document,
        document_url: filingArchiveUrl(saved.cik, accn, saved.name),
        path,
        filename,
        size_bytes: file.sizeBytes,
      };
    },

    format: (result) => {
      const link = markdown().link(result.document, result.document_url).build();
      const code = (value: string) => markdown().inlineCode(value).build();
      return [
        {
          type: 'text',
          text: `Saved ${link} from filing ${result.accession_number}.\nPath: ${code(result.path)}\nFilename: ${code(result.filename)}\nSize: ${result.size_bytes} bytes`,
        },
      ];
    },
  });
}

/**
 * The definition for a server without a save folder, which registers it disabled, so its handler
 * never runs. The definition linter reads exported definitions, and checks the tool through this.
 */
export const saveDocumentTool = createSaveDocumentTool('');

/** What the caller should know of the file saved: that it is another one than asked for, or may be cut. */
function saveNotice(saved: DownloadedDocument, sizeBytes: number): string | undefined {
  const { binary, document, listedBytes, unservedPrimary } = saved;
  const name = escapeMarkdownInline(document);
  const notices: string[] = [];
  if (unservedPrimary) {
    notices.push(
      `The filing index names ${escapeMarkdownInline(unservedPrimary)} as the primary document, but the SEC archive does not serve it, so the file saved is the full submission ${name}, which holds every document of the filing.`,
    );
  }
  /**
   * Text cut off on its way can arrive with no error, and the listed size is all that shows it. It
   * is no exact measure: 45 text files of 2001 filings, all whole, came from 217 bytes shorter to
   * 136 longer. SEC lists an image of that time at its larger encoded size, so a binary file, which
   * comes with its length and fails when cut, says nothing.
   */
  if (!binary && listedBytes !== undefined && sizeBytes < listedBytes) {
    notices.push(
      `SEC lists ${name} at ${listedBytes} bytes and sent ${sizeBytes}. Listed sizes can be off by a few hundred bytes, so a gap that small is normal; with a larger one the saved file may be cut short, so compare it with the document at document_url.`,
    );
  }
  return notices.join(' ') || undefined;
}
