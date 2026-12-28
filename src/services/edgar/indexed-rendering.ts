/**
 * @fileoverview SEC's accession index names XML renderings absent from the submissions feed,
 * including ATS-N forms and standalone cover pages (#378).
 * @module services/edgar/indexed-rendering
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { CallScope } from './call-scope.js';
import type { getEdgarApiService } from './edgar-api-service.js';
import { sameCik } from './same-cik.js';

const filingDetail = z.object({
  filingDocs: z.object({
    'format-files': z.object({ files: z.array(z.object({ 'doc-href': z.string().optional() })) }),
  }),
});

/** Only the relative rendering path ever goes back to the archive client. */
const RENDERING_LINK =
  /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/(\d+)\/(\d+)\/(xsl[\w.-]+\/([\w.-]+\.xml))$/i;

/**
 * Read the filing's own index once. A default text read can fall back to the raw file.
 * When the caller asks for a rendering, an unreadable index cannot establish a miss.
 */
export async function indexedRendering(
  api: ReturnType<typeof getEdgarApiService>,
  scope: CallScope,
  cik: string,
  accession: string,
  rawFile: string,
  explicit: boolean,
): Promise<string | undefined> {
  const text = await readRenderingPart(
    api,
    scope,
    cik,
    accession,
    `${accession}-index.json`,
    explicit,
  );
  if (!text && !explicit) return;

  let detail: z.infer<typeof filingDetail>;
  try {
    detail = filingDetail.parse(text ? JSON.parse(text) : null);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    if (!explicit) return;
    throw serviceUnavailable(
      'The SEC filing index could not be read to confirm the rendering.',
      {
        reason: 'sec_unreachable',
        retryable: true,
        recovery: { hint: 'Retry the same call in a minute, or request the raw XML document.' },
      },
      { cause: error },
    );
  }

  const directory = accession.replaceAll('-', '');
  let rendering: string | undefined;
  for (const file of detail.filingDocs['format-files'].files) {
    const match = RENDERING_LINK.exec(file['doc-href'] ?? '');
    if (!match) continue;
    const [, filer, number, path, name] = match;
    if (!filer || !path || number !== directory || name !== rawFile || !sameCik(cik, filer))
      continue;
    if (rendering !== undefined && rendering !== path) return;
    rendering = path;
  }
  return rendering;
}

/** SEC block pages identify the refusal in the title or at the start of the body. */
export const RENDERING_HEAD_BYTES = 4096;
const BLOCK_HEADING =
  /<(?:title|h1|body|html)\b[^<>]*>\s*(?:SEC\.gov\s*\|\s*)?(?:Request blocked|Access denied|Request Rate Threshold Exceeded|Your Request Originates from an Undeclared Automated Tool)\b/i;

/** Check the same opening markup on both the text and the streamed download paths. */
export function checkRendering(head: string): void {
  if (BLOCK_HEADING.test(head.slice(0, RENDERING_HEAD_BYTES))) {
    throw serviceUnavailable('SEC returned an access notice instead of the rendered filing.', {
      reason: 'sec_unreachable',
      retryable: true,
      recovery: { hint: 'Retry in a minute, or request the raw XML document.' },
    });
  }
}

/** Both the detail listing and its rendering are optional on a default text read. */
export async function readRenderingPart(
  api: ReturnType<typeof getEdgarApiService>,
  scope: CallScope,
  cik: string,
  accession: string,
  name: string,
  explicit: boolean,
): Promise<string | null | undefined> {
  const index = name === `${accession}-index.json`;
  const deadline = index && !explicit ? AbortSignal.timeout(4_000) : undefined;
  const readScope = deadline
    ? new CallScope(AbortSignal.any([scope.signal, deadline]), {
        sideRead: true,
        singleAttempt: true,
      })
    : scope;
  try {
    const text = await api.tryGetFilingDocument(cik, accession, name, readScope);
    if (!index && text) checkRendering(text);
    return text;
  } catch (error) {
    scope.signal.throwIfAborted();
    if (explicit) throw error;
    if (deadline?.aborted && error === deadline.reason) return;
    if (!(error instanceof McpError) || error.code === JsonRpcErrorCode.RateLimited) throw error;
    if (
      error.data?.status !== undefined ||
      error.code === JsonRpcErrorCode.ServiceUnavailable ||
      error.code === JsonRpcErrorCode.Timeout
    )
      return;
    throw error;
  }
}
