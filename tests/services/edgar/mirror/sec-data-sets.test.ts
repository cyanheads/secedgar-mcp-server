/**
 * @fileoverview Which files SEC's data-set pages link, and what a download of one refuses.
 * The page excerpts are SEC's own markup, both path prefixes included.
 * @module tests/services/edgar/mirror/sec-data-sets
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dataSetDate,
  downloadDataSet,
  headDataSet,
  listForm345Sets,
  listThirteenFSets,
  type SecDataSet,
} from '@/services/edgar/mirror/sec-data-sets.js';
import { type ResponseBody, zipOf } from '../../../support/sec-data-sets.js';

const link = (href: string) =>
  `<td class="views-field"><a href="${href}" hreflang="en">${href}</a></td>`;

describe('the files a data-set page links', () => {
  it('lists 13F sets newest first, by the filing dates in each name, under both naming schemes', () => {
    const html = [
      '/files/structureddata/data/form-13f-data-sets/2023q4_form13f.zip',
      '/files/structureddata/data/form-13f-data-sets/01jan2024-29feb2024_form13f.zip',
      '/files/datastandardsinnovation/data/form-13f-data-sets/01sep2026-30nov2026_form13f.zip',
      '/files/structureddata/data/form-13f-data-sets/01dec2025-28feb2026_form13f.zip',
    ]
      .map(link)
      .join('');
    const base = 'https://www.sec.gov/files';
    expect(listThirteenFSets(html)).toEqual([
      {
        name: '01sep2026-30nov2026_form13f.zip',
        url: `${base}/datastandardsinnovation/data/form-13f-data-sets/01sep2026-30nov2026_form13f.zip`,
        filedFrom: '2026-09-01',
        filedTo: '2026-11-30',
      },
      {
        name: '01dec2025-28feb2026_form13f.zip',
        url: `${base}/structureddata/data/form-13f-data-sets/01dec2025-28feb2026_form13f.zip`,
        filedFrom: '2025-12-01',
        filedTo: '2026-02-28',
      },
      {
        name: '01jan2024-29feb2024_form13f.zip',
        url: `${base}/structureddata/data/form-13f-data-sets/01jan2024-29feb2024_form13f.zip`,
        filedFrom: '2024-01-01',
        filedTo: '2024-02-29',
      },
      {
        name: '2023q4_form13f.zip',
        url: `${base}/structureddata/data/form-13f-data-sets/2023q4_form13f.zip`,
        filedFrom: '2023-10-01',
        filedTo: '2023-12-31',
      },
    ]);
  });

  it('lists insider sets, whichever directory each is in', () => {
    const html =
      link('/files/structureddata/data/insider-transactions-data-sets/2026q1_form345.zip') +
      link('/files/datastandardsinnovation/data/insider-transactions-data-sets/2026q3_form345.zip');
    expect(listForm345Sets(html).map((s) => [s.name, s.filedFrom, s.filedTo])).toEqual([
      ['2026q3_form345.zip', '2026-07-01', '2026-09-30'],
      ['2026q1_form345.zip', '2026-01-01', '2026-03-31'],
    ]);
  });

  it('leaves out other files, other hosts, names that state no window, and repeats', () => {
    const html = [
      '/files/form_13f_readme.pdf',
      '/files/2026q3_form345.zip',
      '/files/form13f.zip',
      '/files/2026q5_form13f.zip',
      '/files/01sep2026_form13f.zip',
      '/files/32foo2026-30nov2026_form13f.zip',
      'https://files.example.com/2026q3_form13f.zip',
      '/files/2023q4_form13f.zip',
      '/files/2023q4_form13f.zip',
    ]
      .map(link)
      .join('');
    expect(listThirteenFSets(html).map((s) => s.name)).toEqual(['2023q4_form13f.zip']);
    expect(listThirteenFSets('<p>Page moved</p>')).toEqual([]);
  });

  it.each([
    ['30-SEP-2026', '2026-09-30'],
    ['01jun2025', '2025-06-01'],
    ['', undefined],
    ['30-XYZ-2026', undefined],
    ['2026-09-30', undefined],
  ])('reads the date %j as %j', (text, iso) => {
    expect(dataSetDate(text)).toBe(iso);
  });
});

describe('downloading a data set', () => {
  const zip = zipOf({ 'ROWS.tsv': 'A\tB\n1\t2\n' });
  const set: SecDataSet = {
    name: '2026q3_form345.zip',
    url: 'https://www.sec.gov/files/2026q3_form345.zip',
    filedFrom: '2026-07-01',
    filedTo: '2026-09-30',
  };
  const headers = { 'last-modified': 'Mon, 05 Oct 2026 14:00:00 GMT' };
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sec-data-sets-'));
    path = join(dir, 'download.partial');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  const answer = (body: ResponseBody, init: ResponseInit = {}) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, init)),
    );
  const download = (signal = new AbortController().signal) =>
    downloadDataSet(set, { path, signal, userAgent: 'test test@example.com' });

  it('stores the file and reports its size and date', async () => {
    answer(zip, { headers: { ...headers, 'content-length': String(zip.byteLength) } });
    expect(await download()).toEqual({
      bytes: zip.byteLength,
      lastModified: '2026-10-05T14:00:00.000Z',
    });
    expect(new Uint8Array(readFileSync(path))).toEqual(new Uint8Array(zip));
  });

  it.each([
    [
      'one byte short of its Content-Length',
      zip.slice(0, -1),
      zip.byteLength,
      /ended at \d+ of \d+ bytes/,
    ],
    ['longer than its Content-Length', zip, zip.byteLength - 1, /ended at \d+ of \d+ bytes/],
    [
      'cut short with no Content-Length',
      zip.slice(0, -30),
      undefined,
      /no zip directory at its end/,
    ],
    [
      'an HTML page in place of a zip',
      '<html>Request Rate Threshold</html>',
      undefined,
      /no zip directory/,
    ],
    ['empty', '', undefined, /no zip directory/],
  ])('refuses a body that is %s, and leaves no file', async (_what, body, length, message) => {
    answer(body, {
      headers: { ...headers, ...(length !== undefined && { 'content-length': String(length) }) },
    });
    await expect(download()).rejects.toThrow(message);
    expect(existsSync(path)).toBe(false);
  });

  it('does not hold an encoded body to the encoded length', async () => {
    answer(zip, { headers: { ...headers, 'content-length': '7', 'content-encoding': 'identity' } });
    expect((await download()).bytes).toBe(zip.byteLength);
  });

  it('names the status when SEC refuses the file', async () => {
    answer('blocked', { status: 429 });
    await expect(download()).rejects.toMatchObject({
      message: 'SEC 2026q3_form345.zip download failed (HTTP 429)',
      data: { status: 429 },
    });
  });

  /** A body that sends `first` and then nothing until it is cancelled. */
  const hanging = (first: Uint8Array) =>
    new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(first) });

  it('stops with the caller’s reason mid-body, leaving no file', async () => {
    answer(hanging(zip.slice(0, 40)));
    const stop = new AbortController();
    const running = download(stop.signal);
    const settled = expect(running).rejects.toThrow('shutting down');
    await vi.waitFor(() => expect(existsSync(path)).toBe(true));
    stop.abort(new Error('shutting down'));
    await settled;
    expect(existsSync(path)).toBe(false);
  });

  it('gives up on a body that stops arriving', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    answer(hanging(zip.slice(0, 40)));
    const settled = expect(download()).rejects.toThrow(
      'SEC sent nothing of 2026q3_form345.zip for 60 s',
    );
    await vi.waitFor(() => expect(existsSync(path)).toBe(true));
    await vi.advanceTimersByTimeAsync(61_000);
    await settled;
    expect(existsSync(path)).toBe(false);
  });

  it('reads size and date from a HEAD, and leaves out what SEC does not say', async () => {
    const opts = { signal: new AbortController().signal, userAgent: 'test test@example.com' };
    answer(null, { headers: { ...headers, 'content-length': '109149889' } });
    expect(await headDataSet(set, opts)).toEqual({
      bytes: 109_149_889,
      lastModified: '2026-10-05T14:00:00.000Z',
    });
    answer(null);
    expect(await headDataSet(set, opts)).toEqual({});
    answer(null, { status: 503 });
    await expect(headDataSet(set, opts)).rejects.toThrow(
      'SEC 2026q3_form345.zip check failed (HTTP 503)',
    );
  });
});
