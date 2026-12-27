/**
 * @fileoverview SEC's quarterly data sets: the zip files its pages link, one per window of
 * filing dates, and the download of one. SEC posts a file some two weeks after its window
 * closes and sometimes replaces one it posted earlier, under the same name.
 * @module services/edgar/mirror/sec-data-sets
 */

import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { zipEntries } from './data-set-tables.js';
import { lastModifiedToIso } from './types.js';

/** Form 13F data sets: every 13F filed in a window of three months. */
export const THIRTEEN_F_SETS_URL =
  'https://www.sec.gov/data-research/sec-markets-data/form-13f-data-sets';

/** Insider transactions data sets: every Form 3, 4, and 5 filed in a calendar quarter. */
export const FORM_345_SETS_URL =
  'https://www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets';

/** One zip file linked from a data-set page. `filedFrom` and `filedTo` are inclusive ISO dates. */
export interface SecDataSet {
  filedFrom: string;
  filedTo: string;
  /** The file's own name, which keys it: SEC moves files between directories. */
  name: string;
  url: string;
}

const MONTHS = new Map(
  ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].map(
    (month, i) => [month, String(i + 1).padStart(2, '0')],
  ),
);

/**
 * A data-set date (`30-SEP-2026` in a table, `30sep2026` in a file name) as ISO 8601.
 * `undefined` for anything else, an empty cell included.
 */
export function dataSetDate(text: string): string | undefined {
  const [, day, name = '', year] = /^(\d{2})-?([a-z]{3})-?(\d{4})$/i.exec(text) ?? [];
  const month = MONTHS.get(name.toLowerCase());
  return day && month && year ? `${year}-${month}-${day}` : undefined;
}

/** First and last day of each quarter, as `MM-DD`. */
const QUARTER_DAYS = [
  ['01-01', '03-31'],
  ['04-01', '06-30'],
  ['07-01', '09-30'],
  ['10-01', '12-31'],
] as const;

/** The filing dates a file name states: `2026q3`, or `01sep2026-30nov2026` as 13F sets are named since 2024. */
function filingWindow(label: string): Pick<SecDataSet, 'filedFrom' | 'filedTo'> | undefined {
  const [, year, quarter] = /^(\d{4})q([1-4])$/i.exec(label) ?? [];
  const days = QUARTER_DAYS[Number(quarter) - 1];
  if (days) return { filedFrom: `${year}-${days[0]}`, filedTo: `${year}-${days[1]}` };
  const [from, to, ...rest] = label.split('-').map(dataSetDate);
  return from && to && rest.length === 0 ? { filedFrom: from, filedTo: to } : undefined;
}

/**
 * The files `html` links whose name is a window of filing dates and `suffix`, newest first.
 * Links resolve against `pageUrl` as given, and one to another host is ignored.
 */
function listSets(html: string, pageUrl: string, suffix: string): SecDataSet[] {
  const sets = new Map<string, SecDataSet>();
  for (const [, href = ''] of html.matchAll(/\bhref\s*=\s*["']([^"'<>\s]+)["']/gi)) {
    const name = href.slice(href.lastIndexOf('/') + 1);
    if (!name.toLowerCase().endsWith(suffix)) continue;
    const window = filingWindow(name.slice(0, -suffix.length));
    const url = URL.parse(href, pageUrl);
    if (!window || url?.origin !== new URL(pageUrl).origin) continue;
    sets.set(name, { name, url: url.href, ...window });
  }
  return [...sets.values()].sort((a, b) => b.filedTo.localeCompare(a.filedTo));
}

/** The files SEC's Form 13F data-set page links, newest first. */
export const listThirteenFSets = (html: string, pageUrl = THIRTEEN_F_SETS_URL): SecDataSet[] =>
  listSets(html, pageUrl, '_form13f.zip');

/** The files SEC's insider transactions data-set page links, newest first. */
export const listForm345Sets = (html: string, pageUrl = FORM_345_SETS_URL): SecDataSet[] =>
  listSets(html, pageUrl, '_form345.zip');

/** How long SEC may send nothing before a request is given up. */
const STALL_TIMEOUT_MS = 60_000;

/** What SEC's headers say of a file; a value is absent when SEC omits its header. */
export interface DataSetHeaders {
  bytes?: number;
  lastModified?: string;
}

/** `Content-Length` counts the bytes on the wire, so it says nothing of a body sent encoded. */
function fileHeaders(headers: Headers): DataSetHeaders {
  const bytes = headers.has('content-encoding')
    ? Number.NaN
    : Number(headers.get('content-length'));
  const lastModified = lastModifiedToIso(headers.get('last-modified'));
  return { ...(bytes > 0 && { bytes }), ...(lastModified && { lastModified }) };
}

/** One request for a page or a file, failed on any status but a success. */
async function request(
  url: string,
  what: string,
  init: { method?: 'HEAD'; signal: AbortSignal; userAgent: string },
): Promise<Response> {
  const { userAgent, ...rest } = init;
  const response = await fetch(url, { ...rest, headers: { 'User-Agent': userAgent } });
  if (response.ok) return response;
  await response.body?.cancel();
  throw serviceUnavailable(`SEC ${what} failed (HTTP ${response.status})`, {
    url,
    status: response.status,
  });
}

/** The HTML of a data-set page. */
export async function fetchDataSetPage(
  url: string,
  opts: { signal: AbortSignal; userAgent: string },
): Promise<string> {
  const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(STALL_TIMEOUT_MS)]);
  return await (await request(url, 'data-set page', { ...opts, signal })).text();
}

/** A posted file's size and date, from a HEAD request. */
export async function headDataSet(
  set: SecDataSet,
  opts: { signal: AbortSignal; userAgent: string },
): Promise<DataSetHeaders> {
  const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(STALL_TIMEOUT_MS)]);
  const response = await request(set.url, `${set.name} check`, { ...opts, method: 'HEAD', signal });
  return fileHeaders(response.headers);
}

/**
 * Download one file to `path`, streamed to disk. Rejects, leaving no file, when the body is
 * not the size `Content-Length` gave or has no zip directory at its end. What the tables hold
 * is checked as they are read (`readTables`).
 */
export async function downloadDataSet(
  set: SecDataSet,
  opts: { path: string; signal: AbortSignal; userAgent: string },
): Promise<{ bytes: number; lastModified?: string }> {
  const stall = new AbortController();
  const timer = setTimeout(() => {
    stall.abort(
      serviceUnavailable(`SEC sent nothing of ${set.name} for ${STALL_TIMEOUT_MS / 1000} s`, {
        url: set.url,
      }),
    );
  }, STALL_TIMEOUT_MS);
  const signal = AbortSignal.any([opts.signal, stall.signal]);
  let bytes = 0;
  try {
    const response = await request(set.url, `${set.name} download`, {
      signal,
      userAgent: opts.userAgent,
    });
    if (!response.body) {
      throw serviceUnavailable(`SEC ${set.name} download had no body`, { url: set.url });
    }
    const expected = fileHeaders(response.headers);
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          timer.refresh();
          bytes += chunk.byteLength;
          yield chunk;
        }
      },
      createWriteStream(opts.path),
      { signal },
    );
    if (expected.bytes !== undefined && bytes !== expected.bytes) {
      throw serviceUnavailable(
        `SEC ${set.name} download ended at ${bytes} of ${expected.bytes} bytes, so none of it was stored`,
        { url: set.url },
      );
    }
    await zipEntries(opts.path);
    return { bytes, ...(expected.lastModified && { lastModified: expected.lastModified }) };
  } catch (err) {
    await rm(opts.path, { force: true });
    // A stalled or cancelled stream rejects with the runtime's own abort error; its reason says which.
    signal.throwIfAborted();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
