/**
 * @fileoverview Tests for the SEC.gov links of get_filing (#374): the direct link a refused binary
 * document comes with, and the `documents_url` folder a read gives, both under the CIK whose
 * directory listed the filing. The conversion and paging are real.
 * @module tests/mcp-server/tools/definitions/get-filing.sec-links
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFilingTool } from '@/mcp-server/tools/definitions/get-filing.tool.js';
import type { FilingHeaders } from '@/services/edgar/filing-headers.js';
import type { SubmissionsResponse } from '@/services/edgar/types.js';

// Only the service singleton is mocked; `filingArchiveUrl` stays real.
vi.mock('@/services/edgar/edgar-api-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
}));

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { clearFilingCache } from '@/services/edgar/filing-archive.js';
import { allText, bag, records, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

/** Every request the archive got, as `<kind> <cik> <name>`. */
const sent: string[] = [];

/** One filing: the directories that list it, its files with the type the header page gives each, and the text served. */
interface Filing {
  accn: string;
  /** CIKs whose directory answers; any other is a 404, as a filing agent's is. */
  directories: string[];
  files: Array<[name: string, type?: string]>;
  form: string;
  headers?: boolean;
  /** The CIKs full-text search names for the accession. */
  searched?: string[];
  texts?: Record<string, string>;
}

function serve(filing: Filing): void {
  const { accn, directories, files, form, headers = true, searched = [], texts = {} } = filing;
  const note = <T>(read: string, answer: T): T => {
    sent.push(read);
    return answer;
  };
  const listing = [`${accn}-index.html`, `${accn}.txt`, ...files.map(([name]) => name)].map(
    (name) => ({ name, size: '500', type: 'text.gif', 'last-modified': '' }),
  );
  const page: FilingHeaders = {
    documents: new Map(
      files.map(([name, type], i) => [name, { type: type ?? form, sequence: String(i + 1) }]),
    ),
    submission: { form, filingDate: '2026-01-02' },
  };
  const feed = (cik: string) =>
    ({
      cik,
      name: 'Filer',
      tickers: [],
      exchanges: [],
      filings: {
        recent: {
          accessionNumber: [],
          filingDate: [],
          form: [],
          primaryDocDescription: [],
          primaryDocument: [],
          reportDate: [],
        },
        files: [],
      },
    }) as unknown as SubmissionsResponse;
  vi.mocked(getEdgarApiService).mockReturnValue({
    findFilingCiks: async () => note('search', searched),
    getSubmissions: async (cik: string) => feed(cik),
    tryGetFilingDocument: async (cik: string, _accn: string, name: string) =>
      note(`document ${cik} ${name}`, texts[name] ?? null),
    tryGetFilingHeaders: async () => (headers ? page : null),
    tryGetFilingIndex: async (cik: string) =>
      note(
        `index ${cik}`,
        directories.includes(cik) ? { directory: { name: '', item: listing } } : null,
      ),
    tryGetFilingPartyCiks: async (cik: string) => note(`parties ${cik}`, null),
    tryGetSubmissionHeader: async () => ({ form, filingDate: '2026-01-02' }),
  } as unknown as ReturnType<typeof getEdgarApiService>);
}

const call = (args: Parameters<typeof runToolContract<typeof getFilingTool>>[1]) =>
  runToolContract(getFilingTool, args);

/** The refusal's link in `data`, asserted to stand unescaped in the message on both surfaces. */
function refusedLink(result: Awaited<ReturnType<typeof call>>): unknown {
  const { data, message } = wireError(result);
  expect(data.reason).toBe('binary_document');
  const url = String(data.document_url);
  expect(message).toContain(`Open it at ${url}`);
  expect(allText(result)).toContain(url);
  return data.document_url;
}

const TEXT = '<html><body><p>Annual report</p></body></html>';
/** A document wrapped as a full submission wraps it, holding one encoded PDF. */
const ENCODED = (name: string) =>
  `<DOCUMENT>\n<TYPE>LETTER\n<SEQUENCE>1\n<FILENAME>${name}\n<TEXT>\n<PDF>\nbegin 644 ${name}\nM)5!$1BTQ+C0-\n\`\nend\n</PDF>\n</TEXT>\n</DOCUMENT>\n`;

/** Rockwell Automation's ARS of 2026: a PDF and nothing else. */
const ROCKWELL: Filing = {
  accn: '0001024478-26-000095',
  directories: ['0001024478'],
  files: [['rok016157-arsa.pdf']],
  form: 'ARS',
};
const ROCKWELL_FOLDER = 'https://www.sec.gov/Archives/edgar/data/1024478/000102447826000095/';

beforeEach(() => {
  sent.length = 0;
  clearFilingCache();
});

describe('a refused binary document links the file on SEC.gov', () => {
  it('for a PDF-only filing', async () => {
    serve(ROCKWELL);

    const result = await call({ accession_number: ROCKWELL.accn, cik: '1024478' });

    expect(refusedLink(result)).toBe(`${ROCKWELL_FOLDER}rok016157-arsa.pdf`);
    expect(sent).toEqual(['index 0001024478']);
  });

  it('for an image asked for by name, whose underscores the text leaves alone', async () => {
    serve({
      ...ROCKWELL,
      files: [['rok_10k.htm'], ['_rok__g1.jpg', 'GRAPHIC']],
      texts: { 'rok_10k.htm': TEXT },
    });

    const result = await call({
      accession_number: ROCKWELL.accn,
      cik: '1024478',
      document: '_rok__g1.jpg',
    });

    expect(refusedLink(result)).toBe(`${ROCKWELL_FOLDER}_rok__g1.jpg`);
  });

  it.each([
    ['0003.pdf', '0003.pdf'],
    ['its prefixed name', '0001020242-01-000135-0003.pdf'],
  ])('under the prefixed name SEC serves 0003.pdf by, asked for as %s', async (_as, document) => {
    const accn = '0001020242-01-000135';
    serve({ accn, directories: ['0001133435'], files: [['0001.txt'], ['0003.pdf']], form: '10-Q' });

    const result = await call({ accession_number: accn, cik: '1133435', document });

    expect(refusedLink(result)).toBe(
      `https://www.sec.gov/Archives/edgar/data/1133435/000102024201000135/${accn}-0003.pdf`,
    );
  });

  it.each<[string, Pick<Filing, 'headers' | 'texts'>, string | undefined, string]>([
    [
      'a blank text extract',
      { headers: true, texts: { 'filename2.txt': '<TYPE>TEXT-EXTRACT\n<TEXT>\n\n</TEXT>' } },
      undefined,
      'filename1.pdf',
    ],
    ['a submission of encoded documents', { headers: false }, undefined, 'filename1.pdf'],
    [
      'that submission asked for by name',
      { headers: false },
      '0000000000-07-010551.txt',
      '0000000000-07-010551.txt',
    ],
  ])('for a letter with %s', async (_case, options, document, linked) => {
    const accn = '0000000000-07-010551';
    serve({
      accn,
      directories: ['0000320193'],
      files: options.headers
        ? [
            ['filename1.pdf', 'LETTER'],
            ['filename2.txt', 'TEXT-EXTRACT'],
          ]
        : [['filename1.pdf']],
      form: 'UPLOAD',
      ...options,
      texts: { [`${accn}.txt`]: ENCODED('filename1.pdf'), ...options.texts },
    });

    const result = await call({ accession_number: accn, cik: '320193', document });

    expect(refusedLink(result)).toBe(
      `https://www.sec.gov/Archives/edgar/data/320193/000000000007010551/${linked}`,
    );
  });

  it('under the CIK whose directory listed it, never the agent’s or the caller’s', async () => {
    const filing = {
      ...ROCKWELL,
      accn: '0001193125-26-409402',
      directories: ['0001174540'],
      searched: ['0001174540'],
    };
    const link =
      'https://www.sec.gov/Archives/edgar/data/1174540/000119312526409402/rok016157-arsa.pdf';

    serve(filing);
    expect(refusedLink(await call({ accession_number: filing.accn }))).toBe(link);
    // A CIK with no copy: the filer full-text search names is tried next.
    expect(refusedLink(await call({ accession_number: filing.accn, cik: '1193125' }))).toBe(link);
  });
});

describe('documents_url', () => {
  it('is the folder of the filing read, on both surfaces, and stays so on a page from memory', async () => {
    serve({
      ...ROCKWELL,
      files: [['rok-10k.htm'], ['rok-g1.jpg', 'GRAPHIC']],
      texts: { 'rok-10k.htm': `<p>${'Annual report. '.repeat(200)}</p>` },
    });
    const args = { accession_number: ROCKWELL.accn, cik: '1024478', content_limit: 1000 };

    const first = await call(args);
    const requests = sent.length;
    const second = await call({ ...args, offset: 1000 });

    for (const result of [first, second]) {
      expect(bag(result.structuredContent)).toMatchObject({
        documents_url: ROCKWELL_FOLDER,
        filing_url: `${ROCKWELL_FOLDER}rok-10k.htm`,
      });
      expect(readCommonMark(allText(result))).toContain(`Documents URL: ${ROCKWELL_FOLDER}`);
    }
    expect(sent).toHaveLength(requests);
    expect(sent).toEqual(['index 0001024478', 'document 0001024478 rok-10k.htm']);
  });

  it('leads to the PDF a letter’s text extract was read in place of', async () => {
    const accn = '0000000000-24-005673';
    serve({
      accn,
      directories: ['0000320193'],
      files: [
        ['filename1.pdf', 'LETTER'],
        ['filename2.txt', 'TEXT-EXTRACT'],
      ],
      form: 'UPLOAD',
      texts: { 'filename2.txt': '<TEXT>\nDear Mr. Cook\n</TEXT>' },
    });

    const sc = bag((await call({ accession_number: accn, cik: '320193' })).structuredContent);

    const [pdf] = records(bag(sc.documents).primary);
    expect(`${sc.documents_url}${pdf?.name}`).toBe(
      'https://www.sec.gov/Archives/edgar/data/320193/000000000024005673/filename1.pdf',
    );
    expect(sc.filing_url).toBe(`${sc.documents_url}filename2.txt`);
  });

  it('leads to the one file of a filing listed as its submission alone', async () => {
    const accn = '0000912057-97-011097';
    serve({
      accn,
      directories: ['0000100331'],
      files: [],
      form: '10-K',
      headers: false,
      texts: { [`${accn}.txt`]: 'ITEM 1. BUSINESS' },
    });

    const sc = bag((await call({ accession_number: accn, cik: '100331' })).structuredContent);

    const { auxiliary, exhibits, primary } = bag(sc.documents);
    const names = [primary, exhibits, auxiliary].flatMap(records).map(({ name }) => name);
    expect(names).toEqual([`${accn}.txt`]);
    expect(`${sc.documents_url}${names[0]}`).toBe(sc.filing_url);
  });
});

describe('an error that names no served document gives no link', () => {
  it.each<[string, Filing, string | undefined]>([
    ['document_not_found', ROCKWELL, 'nope.htm'],
    ['document_not_found', { ...ROCKWELL, files: [['rok-10k.htm']] }, 'rok-10k.htm'],
    ['no_documents', { ...ROCKWELL, files: [['rok-10k.htm']] }, undefined],
    ['filing_not_found', { ...ROCKWELL, directories: [] }, undefined],
    ['filing_not_served', { ...ROCKWELL, directories: [], searched: ['0001024478'] }, undefined],
  ])('%s', async (reason, filing, document) => {
    serve(filing);

    const { data, message } = wireError(await call({ accession_number: filing.accn, document }));

    expect(data.reason).toBe(reason);
    expect(data).not.toHaveProperty('document_url');
    expect(message).not.toContain('https://');
  });
});
