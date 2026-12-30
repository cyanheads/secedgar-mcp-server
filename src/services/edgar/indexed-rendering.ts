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
import { ATTEMPT_HEADERS_TIMEOUT_MS } from './sec-attempt.js';

/**
 * SEC's labeled copy of an XML form, for a read that can go on without it: the path SEC gives
 * for it, or `unknown` when the index that would give one could not be read, so there may be none.
 */
export type LabeledCopy = { kind: 'named'; path: string } | { kind: 'unknown' };

/** How long a default read waits for the filing's index, its turn behind other requests included. */
const INDEX_LIMIT_MS = 4_000;

/**
 * What a default read of the copy leaves of the call's failure budget: one full wait for the raw
 * file, which a copy SEC never answers for would otherwise keep from being read.
 */
const RAW_READ_RESERVE_MS = ATTEMPT_HEADERS_TIMEOUT_MS;

const filingDetail = z.object({
  filingDocs: z.object({
    'format-files': z.object({ files: z.array(z.object({ 'doc-href': z.string().optional() })) }),
  }),
});

/** Only the relative rendering path ever goes back to the archive client. */
const RENDERING_LINK =
  /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/(\d+)\/(\d+)\/(xsl[\w.-]+\/([\w.-]+\.xml))$/i;

/**
 * Read the filing's own index once, for the rendering it lists of `rawFile`: `undefined` when it
 * lists none, or two that differ. An index that cannot be read, a 404 for it included, establishes
 * neither: a default text read goes on with the copy `unknown`, and one for a rendering the caller
 * named fails.
 */
export async function indexedRendering(
  api: ReturnType<typeof getEdgarApiService>,
  scope: CallScope,
  cik: string,
  accession: string,
  rawFile: string,
  explicit: boolean,
): Promise<LabeledCopy | undefined> {
  const text = await readIndex(api, scope, cik, accession, explicit);
  let detail: z.infer<typeof filingDetail>;
  try {
    detail = filingDetail.parse(text ? JSON.parse(text) : null);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    if (!explicit) return { kind: 'unknown' };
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
  return rendering === undefined ? undefined : { kind: 'named', path: rendering };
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

/** The filing's index as text: `null` on a 404, `undefined` when a default read goes on without it. */
async function readIndex(
  api: ReturnType<typeof getEdgarApiService>,
  scope: CallScope,
  cik: string,
  accession: string,
  explicit: boolean,
): Promise<string | null | undefined> {
  const read = (within: CallScope) =>
    api.tryGetFilingDocument(cik, accession, `${accession}-index.json`, within);
  if (explicit) return read(scope);
  const deadline = AbortSignal.timeout(INDEX_LIMIT_MS);
  const side = new CallScope(AbortSignal.any([scope.signal, deadline]), {
    sideRead: true,
    singleAttempt: true,
  });
  return await optionalPart(scope, () => read(side), deadline);
}

/**
 * Read a rendering by its path: `null` on a 404, and `undefined` when a default read, which has
 * the raw file to go on with, was failed any other way. One the caller named fails the call.
 */
export async function readRendering(
  api: ReturnType<typeof getEdgarApiService>,
  scope: CallScope,
  cik: string,
  accession: string,
  path: string,
  explicit: boolean,
): Promise<string | null | undefined> {
  const read = async (within: CallScope) => {
    const html = await api.tryGetFilingDocument(cik, accession, path, within);
    if (html) checkRendering(html);
    return html;
  };
  if (explicit) return read(scope);
  const { sideRead, singleAttempt } = scope;
  const share = new CallScope(scope.signal, { sideRead, singleAttempt });
  const heldMs = scope.spentMs + RAW_READ_RESERVE_MS;
  share.charge(heldMs);
  try {
    return await optionalPart(scope, () => read(share));
  } finally {
    scope.charge(share.spentMs - heldMs);
  }
}

/**
 * What `read` gives, or `undefined` once SEC has failed it or `deadline` has passed. The caller's
 * cancel and a rate limit, which covers every request the call would send next, still end the call.
 */
async function optionalPart<T>(
  scope: CallScope,
  read: () => Promise<T>,
  deadline?: AbortSignal,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    scope.signal.throwIfAborted();
    if (deadline?.aborted) return;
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
