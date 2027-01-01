/**
 * @fileoverview `secedgar_save_document` (#375) through the real service and request client, onto a
 *   real folder: only `globalThis.fetch` is stubbed. Covers which document is saved and under which
 *   name, what the result says of the file on disk on both surfaces, and that a refused, failed, or
 *   cancelled save leaves the folder as it was. The disk's own failures are tabled in
 *   `pending-file.test.ts` and the name rules in `save-file-name.test.ts`.
 * @module tests/mcp-server/tools/definitions/save-document.tool
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    userAgent: 'test test@example.com',
    // One request a millisecond: the pacer's spacing is not what these tests measure.
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  }),
}));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));
vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>();
  return { ...actual, default: actual, open: vi.fn(actual.open) };
});
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

import { createSaveDocumentTool } from '@/mcp-server/tools/definitions/save-document.tool.js';
import { disposeEdgarApiService, initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, bag, wireError } from '../../../support/assertions.js';
import { codeSpansIn, readCommonMark } from '../../../support/commonmark.js';

const ACCN = '0001024478-26-000095';
const CIK = '0001024478';
const ROK = 'rok016157-arsa.pdf';
const PDF = `%PDF-1.7\n${'\0\x01binary '.repeat(500)}`;

/** What the archive answers for one file: its body, a status, or a response built per request. */
type Served = string | number | (() => Response);

interface Filing {
  /** The CIKs whose directory lists the filing. */
  directories?: string[];
  /** Files by name: the size SEC lists, and the type its header page gives. */
  files: Record<string, { size?: number; type?: string }>;
  /** The parties the filing's index page names; a 404 when absent. */
  parties?: string[];
  /** The form and primary document the filer's feed records. */
  recorded?: { document: string; form: string };
  /** What the archive serves, by the path under the filing's directory; anything else is a 404. */
  served: Record<string, Served>;
}

/** Every request sent, as the last part of its path, or `search` and `feed`. */
const sent: string[] = [];

/** Answer SEC's hosts for one filing, `ACCN`. */
function serve({ directories = [CIK], files, parties, recorded, served }: Filing): void {
  const items = Object.entries(files).map(([name, { size }]) => ({
    name,
    size: size === undefined ? '' : String(size),
    type: 'text.gif',
    'last-modified': '',
  }));
  const typed = Object.entries(files).filter(([, { type }]) => type);
  const headers = `<TYPE>${recorded?.form ?? 'ARS'}\n<PRE>${typed
    .map(
      ([name, { type }], i) =>
        `&lt;DOCUMENT&gt;\n&lt;TYPE&gt;${type}\n&lt;SEQUENCE&gt;${i + 1}\n&lt;FILENAME&gt;${name}\n&lt;/DOCUMENT&gt;`,
    )
    .join('\n')}</PRE>`;
  const feed = (cik: string) => ({
    cik,
    name: 'FILER',
    tickers: [],
    exchanges: [],
    filings: {
      recent: {
        accessionNumber: recorded ? [ACCN] : [],
        filingDate: recorded ? ['2026-12-01'] : [],
        form: recorded ? [recorded.form] : [],
        primaryDocDescription: recorded ? [''] : [],
        primaryDocument: recorded ? [recorded.document] : [],
        reportDate: recorded ? [''] : [],
      },
      files: [],
    },
  });
  const answer = (value: Served | undefined): Response => {
    if (typeof value === 'function') return value();
    if (typeof value === 'number') return new Response('SEC error page', { status: value });
    return value === undefined ? new Response('', { status: 404 }) : new Response(value);
  };
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input);
    if (url.hostname === 'efts.sec.gov') {
      sent.push('search');
      const hits = directories.length
        ? [{ _id: `${ACCN}:x`, _source: { adsh: ACCN, ciks: directories } }]
        : [];
      return Response.json({ hits: { hits, total: { value: hits.length, relation: 'eq' } } });
    }
    if (url.hostname === 'data.sec.gov') {
      sent.push('feed');
      return Response.json(feed(url.pathname.replace(/\D/g, '')));
    }
    const [, cik, name] =
      /^\/Archives\/edgar\/data\/(\d+)\/000102447826000095\/(.+)$/.exec(url.pathname) ?? [];
    if (!cik || !name) throw new Error(`unrouted fetch: ${input}`);
    sent.push(name);
    if (name === `${ACCN}-index.html`) {
      return parties
        ? new Response(
            parties
              .map((p) => `<a href="/cgi-bin/browse-edgar?CIK=${p}&amp;action=getcompany">x</a>`)
              .join(''),
          )
        : new Response('', { status: 404 });
    }
    if (!directories.includes(cik.padStart(10, '0'))) return new Response('', { status: 404 });
    if (name === 'index.json') return Response.json({ directory: { name: '', item: items } });
    if (name === `${ACCN}-index-headers.html`) return new Response(headers);
    return answer(served[name]);
  });
}

/** Rockwell's annual report to security holders: a filing of one PDF. */
const ROCKWELL: Filing = {
  files: { [ROK]: { size: PDF.length, type: 'ARS' }, [`${ACCN}.txt`]: {} },
  recorded: { document: ROK, form: 'ARS' },
  served: { [ROK]: PDF, [`${ACCN}.txt`]: 'the full submission' },
};

/** The folder saves go to, and the one around it, where nothing may appear. */
let folder: string;
let around: string;

beforeEach(() => {
  around = mkdtempSync(join(realpathSync(tmpdir()), 'save-document-'));
  folder = join(around, 'My [SEC] `filings`');
  mkdirSync(folder);
  sent.length = 0;
  initEdgarApiService();
});

afterEach(() => {
  disposeEdgarApiService();
  vi.mocked(open).mockReset().mockImplementation(actual.open);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(around, { recursive: true });
});

const listed = () => readdirSync(folder).sort();

type Args = Record<string, unknown>;
type Result = Awaited<ReturnType<typeof runToolContract>>;

/** Call the tool as a client does; an argument given as `undefined` is left out. */
function save(args: Args = {}, signal = new AbortController().signal, into = folder) {
  const given = Object.entries({ accession_number: ACCN, ...args }).filter(
    ([, value]) => value !== undefined,
  );
  return runToolContract(createSaveDocumentTool(into), Object.fromEntries(given) as never, {
    context: { signal },
  });
}

/** What a save answered, having checked every value in it against the file on disk and `content[]`. */
function savedFile(result: Result) {
  expect(result.isError, allText(result)).toBeFalsy();
  const saved = bag(result.structuredContent) as {
    document: string;
    document_url: string;
    filename: string;
    notice?: string;
    path: string;
    size_bytes: number;
  };
  expect(saved.filename).toBe(basename(saved.path));
  expect(readdirSync(folder)).toContain(saved.filename);
  expect(statSync(saved.path).size).toBe(saved.size_bytes);

  const text = allText(result);
  expect(codeSpansIn(text)).toEqual(expect.arrayContaining([saved.path, saved.filename]));
  const read = readCommonMark(text);
  expect(read).toContain(`⟨a href="${saved.document_url}"⟩${saved.document}⟨/a⟩`);
  expect(read).toContain(`Size: ${saved.size_bytes} bytes`);
  if (saved.notice) expect(text).toContain(saved.notice);
  return { ...saved, bytes: readFileSync(saved.path, 'utf8') };
}

/** The failure of a save, having checked that `content[]` says it and that nothing is left behind. */
function failedSave(result: Result, left: string[] = []) {
  const error = wireError(result);
  const read = readCommonMark(allText(result)).replace(/⟨code_inline:([^⟩]*)⟩/g, '$1');
  expect(read).toContain(error.message);
  const { hint } = bag(error.data.recovery);
  expect(read).toContain(`Recovery: ${hint}`);
  expect(listed()).toEqual(left);
  return { ...error, hint: String(hint) };
}

/** Settle a call while a fake clock runs, leaving the disk its real turns. */
async function settle<T>(call: Promise<T>): Promise<T> {
  let done = false;
  const settled = call.finally(() => {
    done = true;
  });
  settled.catch(() => {});
  while (!done) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return settled;
}
const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

/** A 200 that hands out `chunks`, running `between` before each after the first, then ends or breaks. */
function arriving(
  chunks: string[],
  { between, breaks = false }: { between?: () => void; breaks?: boolean } = {},
) {
  let at = 0;
  return () => {
    at = 0;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (at > 0) between?.();
            const chunk = chunks[at++];
            if (chunk !== undefined) controller.enqueue(new TextEncoder().encode(chunk));
            else if (breaks) {
              controller.error(Object.assign(new TypeError('reset'), { code: 'ECONNRESET' }));
            } else controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    );
  };
}

describe('what is saved', () => {
  it('saves the document named, byte for byte, and says where it is', async () => {
    serve(ROCKWELL);
    const result = await save({ document: ROK });

    const saved = savedFile(result);
    expect(result.structuredContent).toEqual({
      accession_number: ACCN,
      document: ROK,
      document_url: `https://www.sec.gov/Archives/edgar/data/1024478/000102447826000095/${ROK}`,
      path: join(folder, `${ACCN}_${ROK}`),
      filename: `${ACCN}_${ROK}`,
      size_bytes: PDF.length,
    });
    expect(saved.bytes).toBe(PDF);
    expect(listed()).toEqual([`${ACCN}_${ROK}`]);
    expect(readCommonMark(allText(result))).toContain(`from filing ${ACCN}.`);
  });

  it.each<[string, Filing, { bytes: string; document: string; filename: string }]>([
    [
      'the PDF of a filing that holds nothing else',
      ROCKWELL,
      { bytes: PDF, document: ROK, filename: `${ACCN}_${ROK}` },
    ],
    [
      'the PDF of an SEC letter, not the text extract filed beside it',
      {
        files: {
          'filename1.pdf': { size: PDF.length, type: 'LETTER' },
          'filename2.txt': { size: 7, type: 'TEXT-EXTRACT' },
        },
        served: { 'filename1.pdf': PDF, 'filename2.txt': 'extract' },
      },
      { bytes: PDF, document: 'filename1.pdf', filename: `${ACCN}_filename1.pdf` },
    ],
    [
      'the raw XML of a Form 4, not SEC’s rendering',
      {
        files: { 'rdgdoc.xml': { size: 7, type: '4' }, [`${ACCN}.txt`]: {} },
        recorded: { document: 'xslF345X06/rdgdoc.xml', form: '4' },
        served: { 'rdgdoc.xml': '<own/>\n', 'xslF345X06/rdgdoc.xml': '<html></html>' },
      },
      { bytes: '<own/>\n', document: 'rdgdoc.xml', filename: `${ACCN}_rdgdoc.xml` },
    ],
    [
      'the full submission where the filing lists nothing else',
      { files: { [`${ACCN}.txt`]: {} }, served: { [`${ACCN}.txt`]: '<SEC-DOCUMENT>' } },
      { bytes: '<SEC-DOCUMENT>', document: `${ACCN}.txt`, filename: `${ACCN}.txt` },
    ],
  ])('without document, saves %s', async (_what, filing, expected) => {
    serve(filing);
    const saved = savedFile(await save({ cik: '1024478' }));

    expect(saved).toMatchObject(expected);
    expect(saved.notice).toBeUndefined();
    expect(sent.filter((name) => name in filing.served)).toEqual([expected.document]);
  });

  it('saves an ATS-N cover as filed by default and its indexed rendering on request', async () => {
    const raw = 'coverpage.xml';
    const path = 'xslATSN_COVER_X01/coverpage.xml';
    const detail = `${ACCN}-index.json`;
    const href = `https://www.sec.gov/Archives/edgar/data/${CIK}/000102447826000095/${path}`;
    serve({
      files: { [raw]: { size: 8, type: 'COVER PAGE' }, [detail]: {} },
      recorded: { document: raw, form: 'ATS-N/MA' },
      served: {
        [raw]: '<form />',
        [detail]: JSON.stringify({
          filingDocs: { 'format-files': { files: [{ 'doc-href': href }] } },
        }),
        [path]: '<html>Cover page</html>',
      },
    });
    expect(savedFile(await save())).toMatchObject({ document: raw, bytes: '<form />' });
    expect(sent).not.toContain(detail);
    expect(savedFile(await save({ document: path }))).toMatchObject({
      document: path,
      filename: `${ACCN}_coverpage.html`,
      bytes: '<html>Cover page</html>',
    });
    expect(sent.filter((n) => n === detail)).toHaveLength(1);
  });

  it('does not publish a block page in place of a requested rendering, even across chunks', async () => {
    const path = 'xslF345X06/form4.xml';
    serve({
      files: { 'form4.xml': { size: 9000, type: '4' } },
      recorded: { document: path, form: '4' },
      served: {
        [path]: () =>
          new Response(
            new ReadableStream({
              start(controller) {
                for (const text of ['<html><body>Requ', 'est blocked</body></html>']) {
                  controller.enqueue(new TextEncoder().encode(text));
                }
                controller.close();
              },
            }),
          ),
      },
    });
    const result = await save({ document: path });
    expect(wireError(result).data).toMatchObject({ reason: 'sec_unreachable', retryable: true });
    expect(sent.filter((name) => name === path)).toHaveLength(1);
    expect(listed()).toEqual([]);
  });

  it('saves SEC’s rendering of an XML form as HTML when its path is asked for', async () => {
    serve({
      files: { 'form4.xml': { size: 9000, type: '4' } },
      recorded: { document: 'xslF345X06/form4.xml', form: '4' },
      served: { 'form4.xml': '<own/>', 'xslF345X06/form4.xml': '<html>Form 4</html>' },
    });
    const saved = savedFile(await save({ document: 'xslF345X06/form4.xml' }));

    expect(saved).toMatchObject({
      bytes: '<html>Form 4</html>',
      document: 'xslF345X06/form4.xml',
      filename: `${ACCN}_form4.html`,
    });
    expect(new URL(saved.document_url).pathname).toMatch(/\/xslF345X06\/form4\.xml$/);
    // The listing gives the raw file's size, which says nothing of the rendering.
    expect(saved.notice).toBeUndefined();
  });

  it.each([
    ['0001.txt', undefined],
    [undefined, undefined],
    ['0001.txt', 'letter'],
  ])(
    'finds a 2001 document under its second spelling (document %s, filename %s)',
    async (document, filename) => {
      serve({
        files: { '0001.txt': { size: 6, type: '10-Q' } },
        served: { [`${ACCN}-0001.txt`]: 'report' },
      });
      const saved = savedFile(await save({ document, filename }));

      expect(saved).toMatchObject({
        bytes: 'report',
        document: '0001.txt',
        filename: filename ? 'letter.txt' : `${ACCN}_0001.txt`,
      });
      expect(basename(saved.document_url)).toBe(`${ACCN}-0001.txt`);
      expect(sent.slice(-2)).toEqual(['0001.txt', `${ACCN}-0001.txt`]);
    },
  );

  it('says so when it saves the full submission for a primary SEC does not serve', async () => {
    serve({
      files: { '0001.txt': { size: 6 }, [`${ACCN}.txt`]: {} },
      served: { [`${ACCN}.txt`]: '<SEC-DOCUMENT>' },
    });
    // Named for the file that came: the extension is the submission's.
    const saved = savedFile(await save({ filename: 'report.pdf' }));

    expect(saved).toMatchObject({
      bytes: '<SEC-DOCUMENT>',
      document: `${ACCN}.txt`,
      filename: 'report.pdf.txt',
    });
    expect(saved.notice).toBe(
      `The filing index names 0001.txt as the primary document, but the SEC archive does not serve it, so the file saved is the full submission ${ACCN}.txt, which holds every document of the filing.`,
    );
  });

  it('looks in the other parties’ directories, and links the one that answered', async () => {
    serve({ ...ROCKWELL, directories: ['0000000777'], parties: ['0000000777'] });
    const saved = savedFile(await save({ cik: '1024478' }));

    expect(new URL(saved.document_url).pathname).toContain('/data/777/');
  });

  it.each<[string, string, Filing['files'][string], string, string | undefined]>([
    [
      'text shorter than SEC lists it',
      'ex99.txt',
      { size: 300_000, type: 'EX-99' },
      'cut off',
      'SEC lists ex99.txt at 300000 bytes and sent 7. Listed sizes can be off by a few hundred bytes, so a gap that small is normal; with a larger one the saved file may be cut short, so compare it with the document at document_url.',
    ],
    [
      'whole text SEC lists a byte too long, as its viewer script is',
      'Show.js',
      { size: 6 },
      'whole',
      'SEC lists Show.js at 6 bytes and sent 5. Listed sizes can be off by a few hundred bytes, so a gap that small is normal; with a larger one the saved file may be cut short, so compare it with the document at document_url.',
    ],
    ['text as long as listed', 'ex99.txt', { size: 5, type: 'EX-99' }, 'whole', undefined],
    [
      'HTML with SEC’s script tag added',
      'ex99.htm',
      { size: 4, type: 'EX-99' },
      '<html><script></script>',
      undefined,
    ],
    ['text listed with no size', 'ex99.txt', { type: 'EX-99' }, 'x', undefined],
    [
      'an image listed at its encoded size',
      'graph.gif',
      { size: 9191, type: 'GRAPHIC' },
      'GIF89a',
      undefined,
    ],
    [
      'an image only the header page tells from text',
      'scan1',
      { size: 9191, type: 'GRAPHIC' },
      'II*',
      undefined,
    ],
  ])('saves %s with the notice it needs', async (_what, name, entry, body, notice) => {
    serve({
      ...ROCKWELL,
      files: { ...ROCKWELL.files, [name]: entry },
      served: { ...ROCKWELL.served, [name]: body },
    });
    const saved = savedFile(await save({ document: name }));

    expect(saved.bytes).toBe(body);
    expect(saved.notice).toBe(notice);
  });
});

describe('the inputs', () => {
  it.each<[string, Args]>([
    ['a padded CIK', { cik: ' 1024478 ' }],
    ['a CIK sent as a number', { cik: 1024478 }],
    ['the accession number without dashes', { accession_number: '000102447826000095' }],
    ['another name for the accession number', { accession: ACCN, accession_number: undefined }],
    ['the SEC type of the document', { document: 'ars' }],
    ['every optional input blank', { cik: '', document: ' ', filename: '  ' }],
    ['null for an input left out', { cik: null, document: null, filename: null }],
  ])('take %s', async (_what, args) => {
    serve(ROCKWELL);
    expect(savedFile(await save(args))).toMatchObject({ bytes: PDF, filename: `${ACCN}_${ROK}` });
  });

  it.each([
    ['Rockwell 2025', 'Rockwell 2025.pdf'],
    [' rockwell.PDF ', 'rockwell.PDF'],
    ['rok.txt', 'rok.txt.pdf'],
    ['Q3 10-Q (draft) & notes', 'Q3 10-Q (draft) & notes.pdf'],
    ['données `été` [1]', 'données `été` [1].pdf'],
  ])('save under the filename %j as %j', async (filename, saved) => {
    serve(ROCKWELL);
    expect(savedFile(await save({ file_name: filename })).filename).toBe(saved);
    expect(listed()).toEqual([saved]);
  });

  it.each(['../rok.pdf', '/tmp/rok', 'a\\b', 'a..b', 'C:rok', 'a\u202Efdp', '.zshrc', 'x.', 'con'])(
    'refuse the filename %j before any request',
    async (filename) => {
      serve(ROCKWELL);
      const error = failedSave(await save({ filename }));

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('invalid_filename');
      expect(error.message).toMatch(/^The filename (?:holds|starts|ends|is) /);
      expect(error.message).not.toContain('\u202E');
      expect(sent).toEqual([]);
    },
  );

  it('refuse a name over 255 bytes with its extension before the download', async () => {
    serve(ROCKWELL);
    const error = failedSave(await save({ filename: 'é'.repeat(126) }));

    expect(error.data.reason).toBe('invalid_filename');
    expect(error.message).toContain('255 bytes');
    expect(sent).not.toContain(ROK);
    // 250 bytes, and 254 with its extension.
    expect(savedFile(await save({ filename: 'é'.repeat(125) })).bytes).toBe(PDF);
  });
});

describe('a name that is taken', () => {
  it.each<[string, (path: string) => void]>([
    ['a file', (path) => writeFileSync(path, 'mine')],
    ['a symlink to nothing', (path) => symlinkSync(join(around, 'outside.pdf'), path)],
    ['a folder', (path) => mkdirSync(path)],
  ])('by %s fails with its path, and downloads nothing', async (_what, take) => {
    serve(ROCKWELL);
    const path = join(folder, 'report.pdf');
    take(path);
    const result = await save({ filename: 'report' });
    const error = failedSave(result, ['report.pdf']);

    expect(error.code).toBe(JsonRpcErrorCode.Conflict);
    expect(error.data).toMatchObject({ reason: 'file_exists', path, filename: 'report.pdf' });
    // The path prints whole, brackets, spaces, and backticks included.
    expect(codeSpansIn(allText(result))).toContain(path);
    expect(sent).not.toContain(ROK);
    expect(existsSync(join(around, 'outside.pdf'))).toBe(false);
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) {
      expect(readFileSync(path, 'utf8')).toBe('mine');
    }
  });

  it('is what a repeated call reports', async () => {
    serve(ROCKWELL);
    const { path } = savedFile(await save());

    expect(failedSave(await save(), [`${ACCN}_${ROK}`]).data.path).toBe(path);
    expect(sent.filter((name) => name === ROK)).toHaveLength(1);
  });

  it('goes to one of eight calls at once', async () => {
    serve(ROCKWELL);
    const results = await Promise.all(Array.from({ length: 8 }, () => save()));

    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    for (const result of results.filter((r) => r.isError)) {
      expect(failedSave(result, [`${ACCN}_${ROK}`]).data.reason).toBe('file_exists');
    }
    expect(readFileSync(join(folder, `${ACCN}_${ROK}`), 'utf8')).toBe(PDF);
  });

  it('by a file that appears during the download keeps that file', async () => {
    const path = join(folder, 'report.pdf');
    serve({
      ...ROCKWELL,
      served: { [ROK]: arriving(['%PDF', '-1.7'], { between: () => writeFileSync(path, 'mine') }) },
    });

    expect(failedSave(await save({ filename: 'report' }), ['report.pdf']).data.path).toBe(path);
    expect(readFileSync(path, 'utf8')).toBe('mine');
  });
});

describe('where a file can go', () => {
  it.each([
    '../../../../etc/passwd',
    `../${ACCN}/${ROK}`,
    '/etc/passwd',
    'xslF345X06/../../x.xml',
    '..',
  ])('saves nothing for the document %j', async (document) => {
    serve({ ...ROCKWELL, served: { ...ROCKWELL.served, [document]: 'stolen' } });
    const error = failedSave(await save({ document }));

    expect(error.data.reason).toBe('document_not_found');
    expect(readdirSync(around)).toEqual([basename(folder)]);
  });

  it('keeps a listed name with separators in it inside the folder', async () => {
    const name = '..\\..\\evil.pdf';
    serve({
      ...ROCKWELL,
      files: { [name]: { size: 4, type: 'ARS' } },
      recorded: { document: name, form: 'ARS' },
    });
    // A URL reads the backslashes as separators, so `serve` can't route this one.
    const routed = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string) =>
      input.endsWith(name) ? new Response(PDF) : routed(input),
    );

    const result = await save({ document: name });
    expect(bag(result.structuredContent)).toMatchObject({
      filename: `${ACCN}_.._.._evil.pdf`,
      path: join(folder, `${ACCN}_.._.._evil.pdf`),
    });
    expect(readdirSync(around)).toEqual([basename(folder)]);
  });

  it('follows a save folder that is a symlink, and gives the path as configured', async () => {
    serve(ROCKWELL);
    const alias = join(around, 'alias');
    symlinkSync(folder, alias);
    const result = await save({}, undefined, alias);

    expect(bag(result.structuredContent).path).toBe(join(alias, `${ACCN}_${ROK}`));
    expect(listed()).toEqual([`${ACCN}_${ROK}`]);
  });

  it('reports a missing folder before any request, and does not make it', async () => {
    serve(ROCKWELL);
    const missing = join(around, 'not mounted');
    const result = await save({}, undefined, missing);
    const error = failedSave(result);

    expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(error.data).toMatchObject({ reason: 'save_dir_unusable', path: missing });
    expect(codeSpansIn(allText(result))).toContain(missing);
    expect(sent).toEqual([]);
    expect(existsSync(missing)).toBe(false);
  });
});

describe('a save that does not finish', () => {
  it('leaves nothing once the call is cancelled mid-download', async () => {
    const call = new AbortController();
    let during: string[] = [];
    serve({
      ...ROCKWELL,
      served: {
        [ROK]: arriving(['%PDF', '-1.7', ' end'], {
          between: () => {
            during = listed();
            call.abort(new DOMException('The client cancelled.', 'AbortError'));
          },
        }),
      },
    });
    const result = await save({}, call.signal);

    expect(result.isError).toBe(true);
    expect(during).toEqual([expect.stringMatching(/^\.secedgar-.+\.part$/)]);
    expect(listed()).toEqual([]);
    expect(sent.filter((name) => name === ROK)).toHaveLength(1);
  });

  it('starts over after a connection that broke, keeping nothing of it', async () => {
    fakeClock();
    const answers = [
      arriving(['a longer first attempt', 'cut'], { breaks: true }),
      () => new Response('busy', { status: 503 }),
      arriving(['whole']),
    ];
    serve({ ...ROCKWELL, served: { [ROK]: () => (answers.shift() as () => Response)() } });

    expect(savedFile(await settle(save()))).toMatchObject({ bytes: 'whole', size_bytes: 5 });
    expect(listed()).toHaveLength(1);
  });

  it.each<[string, Served, string]>([
    ['a connection that breaks each time', arriving(['%PDF'], { breaks: true }), 'sec_unreachable'],
    ['a 503 each time', 503, 'sec_unavailable'],
  ])('fails on %s, and saves no other file', async (_what, answer, reason) => {
    fakeClock();
    serve({ ...ROCKWELL, served: { ...ROCKWELL.served, [ROK]: answer } });
    const error = failedSave(await settle(save()));

    expect(error.data).toMatchObject({ reason, retryable: true });
    expect(sent.filter((name) => name === ROK)).toHaveLength(3);
    expect(sent).not.toContain(`${ACCN}.txt`);
  });

  it('fails when a 2001 document’s second spelling does, and saves no other file', async () => {
    fakeClock();
    serve({
      files: { '0001.txt': { size: 6 }, [`${ACCN}.txt`]: {} },
      served: { [`${ACCN}-0001.txt`]: 503, [`${ACCN}.txt`]: '<SEC-DOCUMENT>' },
    });

    expect(failedSave(await settle(save())).data.reason).toBe('sec_unavailable');
    expect(sent).not.toContain(`${ACCN}.txt`);
  });

  it('waits out a rate limit with every other call, sending nothing', async () => {
    serve({ ...ROCKWELL, served: { [ROK]: 429 } });
    expect(failedSave(await save()).data.reason).toBe('rate_limited');

    const before = sent.length;
    expect(failedSave(await save({ filename: 'again' })).data.reason).toBe('rate_limited');
    expect(sent).toHaveLength(before);
  });

  it('reports a full disk after one attempt, as the folder’s and not SEC’s', async () => {
    serve({ ...ROCKWELL, served: { [ROK]: arriving(['%PDF', '-1.7']) } });
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args);
      handle.write = (async () => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }) as typeof handle.write;
      return handle;
    });
    const error = failedSave(await save());

    expect(error.data).toMatchObject({ reason: 'save_dir_unusable', path: folder });
    expect(error.message).toContain('no space left');
    expect(sent.filter((name) => name === ROK)).toHaveLength(1);
  });

  it('saves no empty file for an empty answer', async () => {
    serve({ ...ROCKWELL, served: { [ROK]: '' } });
    expect(failedSave(await save({ document: ROK })).data.reason).toBe('document_not_found');
  });
});

describe('a document the filing does not give', () => {
  it('lists the filing’s documents, a PDF among them, for a name it does not have', async () => {
    serve({
      files: {
        'a10-k.htm': { size: 9, type: '10-K' },
        'ex21.htm': { size: 9, type: 'EX-21.1' },
        'slides.pdf': { size: 9, type: 'EX-99.1' },
      },
      recorded: { document: 'a10-k.htm', form: '10-K' },
      served: {},
    });
    const error = failedSave(await save({ document: 'ex-22.htm' }));

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'document_not_found',
      requested_document: 'ex-22.htm',
    });
    expect(error.message).toContain("Document 'ex-22.htm' not found in this filing.");
    expect(error.message).toContain('slides.pdf [EX-99.1, binary]');
    expect(error.hint).toBe(
      'Set document to a filename listed above, or leave it out to save the primary document, a10-k.htm. secedgar_get_filing with include_images=true and include_xbrl=true lists every document of the filing.',
    );
  });

  it('sends no caller to a read that would refuse the filing', async () => {
    serve(ROCKWELL);
    const { hint } = failedSave(await save({ document: 'nope.pdf' }));

    expect(hint).toBe(
      `Set document to a filename listed above, or leave it out to save the primary document, ${ROK}.`,
    );
  });

  it('offers the full submission for one SEC lists and does not serve', async () => {
    serve({ ...ROCKWELL, served: {} });
    const error = failedSave(await save({ document: ROK }));

    expect(error.message).toContain(
      `Document '${ROK}' is listed in this filing's index, but the SEC archive does not serve it.`,
    );
    expect(error.hint).toContain("Pass the filer's CIK as cik");
    expect(error.hint).toContain(`or save document="${ACCN}.txt", the full submission file`);
    expect(error.hint).not.toContain('text to return');

    const { hint } = failedSave(await save({ document: `${ACCN}.txt` }));
    expect(hint).not.toContain('or save document');
  });

  it.each<[string, Filing['files'], boolean]>([
    ['nothing else', {}, false],
    ['another document', { 'ex99.pdf': { size: 4, type: 'EX-99' } }, true],
  ])(
    'fails when SEC serves neither the primary nor the submission, beside %s',
    async (_what, more, offers) => {
      serve({ ...ROCKWELL, files: { ...ROCKWELL.files, ...more }, served: {} });
      const error = failedSave(await save());

      expect(error.data.reason).toBe('no_documents');
      expect(error.message).toContain(
        `The SEC archive does not serve the primary document of filing ${ACCN}, ${ROK}, under the CIKs tried.`,
      );
      expect(error.hint.includes('or set document to another filename listed above')).toBe(offers);
      expect(sent).toEqual(expect.arrayContaining([ROK, `${ACCN}.txt`]));
    },
  );

  it.each<[string, Partial<Filing>, string]>([
    ['no source lists the filing', { directories: [] }, 'filing_not_found'],
    ['its index page alone answers', { directories: [], parties: [] }, 'filing_not_served'],
  ])('fails when %s', async (_what, filing, reason) => {
    serve({ ...ROCKWELL, ...filing });
    expect(failedSave(await save()).data.reason).toBe(reason);
  });
});
