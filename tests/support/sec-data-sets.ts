/**
 * @fileoverview SEC's data-set page and zip files as a stubbed `fetch` serves them: a page
 * linking whatever files are posted, each answering HEAD and GET with its size and date.
 * @module tests/support/sec-data-sets
 */

import { strToU8, zipSync } from 'fflate';
import { vi } from 'vitest';

/** Anything a `Response` takes as its body. */
export type ResponseBody = ConstructorParameters<typeof Response>[0];

/** One posted file. `headers` overrides what SEC says of it, `body` what it sends. */
export interface PostedFile {
  body?: () => ResponseBody;
  headers?: Record<string, string>;
  lastModified: string;
  status?: number;
  zip: Uint8Array<ArrayBuffer>;
}

/** A tab-separated table: a header row, then rows. */
export const tsv = (
  columns: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number>>,
) => `${[columns, ...rows].map((row) => row.join('\t')).join('\n')}\n`;

/** A zip of text files. */
export const zipOf = (files: Record<string, string>, level: 0 | 1 = 1) =>
  zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])), {
    level,
  }) as Uint8Array<ArrayBuffer>;

/** A page linking `names`, as SEC's data-set tables do. */
export const dataSetPage = (names: readonly string[]) =>
  `<table>${names.map((name) => `<tr><td><a href="/files/structureddata/data/sets/${name}">${name}</a></td></tr>`).join('')}</table>`;

/**
 * Stub `fetch` with a page at `pageUrl` linking `files`, newest first as given. Returns the
 * requests seen, `HEAD <name>`, `GET <name>`, or `GET page`; `other` answers any other URL.
 */
export function serveDataSets(
  pageUrl: string,
  files: Map<string, PostedFile>,
  other?: (url: string, init?: RequestInit) => Response,
): string[] {
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      init?.signal?.throwIfAborted();
      if (url === pageUrl) {
        requests.push('GET page');
        return new Response(dataSetPage([...files.keys()]));
      }
      const name = url.slice(url.lastIndexOf('/') + 1);
      const file = files.get(name);
      if (!file) {
        if (other) return other(url, init);
        throw new Error(`unexpected fetch: ${url}`);
      }
      requests.push(`${init?.method ?? 'GET'} ${name}`);
      if (file.status) return new Response('unavailable', { status: file.status });
      const headers = {
        'last-modified': file.lastModified,
        'content-length': String(file.zip.byteLength),
        ...file.headers,
      };
      if (init?.method === 'HEAD') return new Response(null, { headers });
      return new Response(file.body ? file.body() : file.zip, { headers });
    }),
  );
  return requests;
}
