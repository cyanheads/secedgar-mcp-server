/**
 * @fileoverview Tests for get_filing on a filing whose primary document is binary
 * (#343): the default call reads the text extract EDGAR files beside a PDF letter,
 * inside and outside the submissions feed's recent window and on a repeated call;
 * a filing with no text fails `binary_document`; and both document hints name a
 * file the caller can read. The extraction, windowing, and extract cache are real.
 * @module tests/mcp-server/tools/definitions/get-filing.text-extract
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFilingTool } from '@/mcp-server/tools/definitions/get-filing.tool.js';
import { type FilingHeaders, parseFilingHeaders } from '@/services/edgar/filing-headers.js';
import type { FilingIndex, SubmissionsResponse } from '@/services/edgar/types.js';

// Only the service singleton is mocked; `filingArchiveUrl` stays real.
vi.mock('@/services/edgar/edgar-api-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
}));

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { clearFilingCache } from '@/services/edgar/filing-archive.js';
import { allText, bag, records, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

/** SEC's letter to Apple of 2024-05-16: a PDF, and EDGAR's text extract of it. */
const ACCN = '0000000000-24-005673';
const CIK = '0000320193';
const SUBMISSION = `${ACCN}.txt`;
const ARCHIVE = 'https://www.sec.gov/Archives/edgar/data/320193/000000000024005673';

/** One filed document: its archive name, header `<TYPE>`, and body as SEC serves it (`null` answers 404). */
interface Filed {
  body?: string | null;
  name: string;
  size?: string;
  type: string;
}

/** A document as the archive serves one inside its SGML wrapper. */
const wrapped = (type: string, sequence: number, name: string, text: string) =>
  `<DOCUMENT>\n<TYPE>${type}\n<SEQUENCE>${sequence}\n<FILENAME>${name}\n<TEXT>\n${text}\n</TEXT>\n</DOCUMENT>\n`;

/** The opening of the uuencoded PDF SEC's 2007 letter to Apple holds in its full submission. */
const ENCODED_PDF = [
  '<PDF>',
  'begin 644 filename1.pdf',
  'M)5!$1BTQ+C0-)>+CS],-"C(Q-B`P(&]B:B`\\/"],:6YE87)I>F5D(#$O3"`U',
  '`',
  'end',
  '</PDF>',
].join('\n');

const LETTER = [
  'United States securities and exchange commission logo',
  '',
  '                       May 16, 2024',
  '',
  '       Apple Inc.',
  '       One Apple Park Way',
  '       Cupertino, CA 95014',
  '',
  '                                                        Re: Apple Inc.',
  '                                                            File No. 001-36743',
  '',
  '              We have completed our review of your filing. We remind you that',
  'the company and its',
  '       management are responsible for the accuracy and adequacy of their',
  'disclosures.',
  '',
  '                       Division of Corporation Finance',
].join('\n');

const PDF: Filed = { name: 'filename1.pdf', type: 'LETTER', size: '27492' };
const EXTRACT: Filed = {
  name: 'filename2.txt',
  type: 'TEXT-EXTRACT',
  size: '1178',
  body: wrapped('TEXT-EXTRACT', 2, 'filename2.txt', LETTER),
};

const mockApi = {
  findFilingCiks: vi.fn(),
  tryGetFilingIndex: vi.fn(),
  tryGetFilingDocument: vi.fn(),
  tryGetFilingHeaders: vi.fn(),
  tryGetFilingPartyCiks: vi.fn(),
  tryGetSubmissionHeader: vi.fn(),
  getSubmissions: vi.fn(),
};

/** The archive's listing: SEC's own index pages, submission file, and zip, then the filed documents. */
function indexOf(accn: string, docs: Filed[]): FilingIndex {
  const item = (name: string, size: string) => ({
    name,
    type: 'text.gif',
    size,
    'last-modified': '2024-05-16 15:36:10',
  });
  return {
    directory: {
      name: `/Archives/edgar/data/320193/${accn.replaceAll('-', '')}`,
      item: [
        item(`${accn}-index-headers.html`, ''),
        item(`${accn}-index.html`, ''),
        item(`${accn}.txt`, ''),
        item(`${accn}.zip`, ''),
        item(`${accn}-index.json`, ''),
        ...docs.map((doc) => item(doc.name, doc.size ?? '500')),
      ],
    },
  };
}

/** The filing's `-index-headers.html` page, read through the real parser. */
function headersOf(accn: string, docs: Filed[], form: string): FilingHeaders {
  const blocks = docs.map(
    (doc, i) =>
      `&lt;DOCUMENT&gt;\n&lt;TYPE&gt;${doc.type}\n&lt;SEQUENCE&gt;${i + 1}\n&lt;FILENAME&gt;${doc.name}\n&lt;TEXT&gt;\n&lt;/DOCUMENT&gt;`,
  );
  return parseFilingHeaders(
    `<!--\n<SEC-HEADER>${accn}.hdr.sgml : 20240614\n<TYPE>${form}\n<FILING-DATE>20240516\n</SEC-HEADER>\n-->\n<PRE>${blocks.join('\n')}</PRE>`,
  );
}

function feed(rows: Array<{ accn: string; form: string; primary: string }>): SubmissionsResponse {
  return {
    cik: CIK,
    entityType: 'operating',
    exchanges: ['Nasdaq'],
    filings: {
      recent: {
        accessionNumber: rows.map((row) => row.accn),
        filingDate: rows.map(() => '2024-05-16'),
        form: rows.map((row) => row.form),
        primaryDocDescription: rows.map(() => ''),
        primaryDocument: rows.map((row) => row.primary),
        reportDate: rows.map(() => ''),
      },
      files: [],
    },
    fiscalYearEnd: '0928',
    name: 'Apple Inc.',
    sic: '3571',
    sicDescription: 'ELECTRONIC COMPUTERS',
    tickers: ['AAPL'],
  };
}

/**
 * Serve one filing. `recent` puts it in the submissions feed's recent window, which
 * names its first document as the primary; `headers: false` answers 404 for its
 * header page, as for many letters before 2010.
 */
function serve(
  docs: Filed[],
  options: {
    accn?: string;
    form?: string;
    headers?: boolean;
    recent?: boolean;
    submission?: string | null;
  } = {},
): void {
  const { accn = ACCN, form = 'UPLOAD', headers = true, recent = true } = options;
  mockApi.tryGetFilingIndex.mockResolvedValue(indexOf(accn, docs));
  mockApi.tryGetFilingHeaders.mockResolvedValue(headers ? headersOf(accn, docs, form) : null);
  mockApi.tryGetSubmissionHeader.mockResolvedValue({ form, filingDate: '2024-05-16' });
  mockApi.getSubmissions.mockResolvedValue(
    feed(recent ? [{ accn, form, primary: docs[0]?.name ?? '' }] : []),
  );
  mockApi.tryGetFilingDocument.mockImplementation(
    async (_cik: string, _accn: string, name: string) =>
      name === `${accn}.txt`
        ? (options.submission ?? null)
        : (docs.find((doc) => doc.name === name)?.body ?? null),
  );
}

const call = (args: Record<string, unknown> = {}) =>
  runToolContract(getFilingTool, { accession_number: ACCN, cik: '320193', ...args });
const bodiesRead = () => mockApi.tryGetFilingDocument.mock.calls.map(([, , name]) => name);
const hintOf = (result: Parameters<typeof wireError>[0]) =>
  String(bag(wireError(result).data.recovery).hint);

beforeEach(() => {
  vi.clearAllMocks();
  clearFilingCache();
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  mockApi.findFilingCiks.mockResolvedValue([CIK]);
  mockApi.tryGetFilingPartyCiks.mockResolvedValue(null);
  serve([PDF, EXTRACT]);
});

describe('the default call on a PDF letter with a text extract', () => {
  const NOTICE =
    "The primary document, filename1.pdf, is a PDF entry with no readable text, so this text is EDGAR's extract of it, filename2.txt.";

  it('reads the extract, names it as the document read, and says so on both surfaces', async () => {
    const result = await call();

    expect(result.isError).toBeFalsy();
    const sc = bag(result.structuredContent);
    expect(sc.content).toContain('We have completed our review of your filing.');
    expect(sc.primary_document).toBe('filename2.txt');
    expect(sc.requested_document).toBeUndefined();
    expect(sc.filing_url).toBe(`${ARCHIVE}/filename2.txt`);
    expect(sc.form).toBe('UPLOAD');
    expect(records(bag(sc.documents).primary)).toEqual([
      { name: 'filename1.pdf', type: 'LETTER', size: 27492, binary: true },
    ]);
    expect(records(bag(sc.documents).auxiliary)).toContainEqual({
      name: 'filename2.txt',
      type: 'TEXT-EXTRACT',
      size: 1178,
    });
    expect(sc.notice).toBe(NOTICE);

    const text = readCommonMark(allText(result));
    expect(text).toContain(NOTICE);
    expect(text).toContain('Primary: filename2.txt |');
    expect(text).toContain('Primary (1): filename1.pdf [LETTER, binary, 27492B]');
    expect(bodiesRead()).toEqual(['filename2.txt']);
  });

  it('answers a second call the same, from the cache', async () => {
    const first = await call();
    const second = await call();

    expect(second.structuredContent).toEqual(first.structuredContent);
    expect(bodiesRead()).toEqual(['filename2.txt']);
  });

  it('answers a second call the same when SEC stops serving the header page between them', async () => {
    serve([PDF, EXTRACT], { recent: false });
    const first = await call();
    mockApi.tryGetFilingHeaders.mockResolvedValue(null);
    const second = await call();

    const sc = bag(second.structuredContent);
    expect(sc.primary_document).toBe('filename2.txt');
    expect(sc.notice).toBe(bag(first.structuredContent).notice);
    expect(records(bag(sc.documents).primary).map((d) => d.name)).toEqual(['filename1.pdf']);
  });

  it('answers the same outside the recent window', async () => {
    const inside = await call();
    clearFilingCache();
    serve([PDF, EXTRACT], { recent: false });
    const outside = await call();

    expect(outside.isError).toBeFalsy();
    expect(outside.structuredContent).toEqual(inside.structuredContent);
  });

  it('answers as today when the caller names the extract', async () => {
    const result = await call({ document: 'filename2.txt' });

    const sc = bag(result.structuredContent);
    expect(sc.content).toContain('We have completed our review of your filing.');
    expect(sc.primary_document).toBe('filename1.pdf');
    expect(sc.requested_document).toBe('filename2.txt');
    expect(sc.notice).toBeUndefined();
  });

  it('takes section, find, offset, and content_limit without document', async () => {
    const whole = String(bag((await call()).structuredContent).content);

    const bySection = bag((await call({ section: 'Re: Apple Inc.' })).structuredContent);
    expect(String(bySection.content).trimStart().startsWith('Re: Apple Inc.')).toBe(true);
    expect(String(bySection.notice).startsWith(NOTICE)).toBe(true);

    const byFind = bag((await call({ find: 'Division of Corporation Finance' })).structuredContent);
    expect(byFind.occurrences_total).toBe(1);
    expect(String(byFind.content).trim()).toBe('Division of Corporation Finance');

    const byOffset = bag((await call({ offset: 200 })).structuredContent);
    expect(byOffset.content).toBe(whole.slice(200));
    expect(byOffset.primary_document).toBe('filename2.txt');
  });

  it('keeps the notice beside the paging guidance on a cut page', async () => {
    const long = `${LETTER}\n${'A further comment on the filing. '.repeat(60)}`;
    serve([PDF, { ...EXTRACT, body: wrapped('TEXT-EXTRACT', 2, 'filename2.txt', long) }]);
    const sc = bag((await call({ content_limit: 1000 })).structuredContent);

    expect(sc.content_truncated).toBe(true);
    expect(sc.notice).toContain(NOTICE);
    expect(sc.notice).toContain('Pass next_offset');
  });

  it('reads a readable primary as before when the filing also holds an extract', async () => {
    serve([
      { name: 'letter.htm', type: 'LETTER', body: '<html><body>The letter itself.</body></html>' },
      { name: 'enclosure.pdf', type: 'EX-99', size: '9000' },
      { ...EXTRACT, name: 'filename3.txt' },
    ]);
    const sc = bag((await call()).structuredContent);

    expect(sc.content).toBe('The letter itself.');
    expect(sc.primary_document).toBe('letter.htm');
    expect(sc.notice).toBeUndefined();
  });
});

describe('a filing with several extracts', () => {
  const secondPdf: Filed = { name: 'filename3.pdf', type: 'LETTER', size: '50000' };
  /** Larger than the first, and listed ahead of it by name. */
  const secondExtract: Filed = {
    name: 'filename10.txt',
    type: 'TEXT-EXTRACT',
    size: '9000',
    body: wrapped('TEXT-EXTRACT', 4, 'filename10.txt', 'The second letter.'),
  };
  const docs = [PDF, EXTRACT, secondPdf, secondExtract];

  it.each([
    ['inside', true],
    ['outside', false],
  ])(
    'reads the first by sequence, not the larger, %s the recent window, and names the other',
    async (_label, recent) => {
      serve(docs, { recent });
      // The directory lists by name, so the second extract comes first there.
      const index = indexOf(ACCN, [secondExtract, PDF, EXTRACT, secondPdf]);
      mockApi.tryGetFilingIndex.mockResolvedValue(index);
      const sc = bag((await call()).structuredContent);

      expect(sc.primary_document).toBe('filename2.txt');
      expect(records(bag(sc.documents).primary).map((d) => d.name)).toEqual(['filename1.pdf']);
      expect(sc.notice).toContain("EDGAR's extract of it, filename2.txt.");
      expect(sc.notice).toContain('filename10.txt');
    },
  );

  it('passes over a blank extract, without calling the next one an extract of the primary', async () => {
    serve([
      PDF,
      { ...EXTRACT, body: wrapped('TEXT-EXTRACT', 2, 'filename2.txt', ' \n\n') },
      secondPdf,
      secondExtract,
    ]);
    const first = await call();
    const sc = bag(first.structuredContent);

    expect(sc.content).toContain('The second letter.');
    expect(sc.primary_document).toBe('filename10.txt');
    expect(sc.notice).toContain('filename10.txt');
    expect(sc.notice).not.toContain('extract of it');
    expect(sc.notice).not.toContain('filename2.txt');
    expect((await call()).structuredContent).toEqual(first.structuredContent);
  });

  it('names the first by sequence in the hint for a PDF asked for by name', async () => {
    serve(docs);
    mockApi.tryGetFilingIndex.mockResolvedValue(
      indexOf(ACCN, [secondExtract, PDF, EXTRACT, secondPdf]),
    );
    const result = await call({ document: 'filename3.pdf' });

    expect(wireError(result).data.reason).toBe('binary_document');
    expect(hintOf(result)).toContain('document="filename2.txt"');
  });
});

describe('a filing that holds no readable text', () => {
  /** SEC's letter to Apple of 2007-02-28: one PDF, no extract, no header page. */
  const OLD_ACCN = '0000000000-07-010551';
  const OLD_SUBMISSION = `-----BEGIN PRIVACY-ENHANCED MESSAGE-----\n<SEC-DOCUMENT>${OLD_ACCN}.txt : 20070731\n<SEC-HEADER>${OLD_ACCN}.hdr.sgml : 20070731\nCONFORMED SUBMISSION TYPE:\tUPLOAD\n</SEC-HEADER>\n${wrapped('LETTER', 1, 'filename1.pdf', ENCODED_PDF)}</SEC-DOCUMENT>\n-----END PRIVACY-ENHANCED MESSAGE-----\n`;
  const callOld = (args: Record<string, unknown> = {}) =>
    call({ accession_number: OLD_ACCN, ...args });

  it('fails an old PDF-only letter instead of returning its encoded bytes', async () => {
    serve([PDF], {
      accn: OLD_ACCN,
      headers: false,
      recent: false,
      submission: OLD_SUBMISSION,
    });
    const result = await callOld();

    const error = wireError(result);
    expect(error.data).toMatchObject({
      reason: 'binary_document',
      requested_document: 'filename1.pdf',
      document_type: 'PDF',
    });
    expect(records(bag(error.data.documents).primary).map((d) => d.name)).toEqual([
      'filename1.pdf',
    ]);
    const hint = hintOf(result);
    expect(hint).toContain('This filing holds no readable text');
    expect(hint).not.toContain('document=');
    expect(allText(result)).toContain(hint);
    expect(allText(result)).not.toContain('begin 644');
    // The file it proved to be encoded is not offered as readable either.
    expect(readCommonMark(allText(result))).toContain(`${OLD_ACCN}.txt [FULL-SUBMISSION, binary]`);
  });

  it('fails the full submission by name too when every document in it is encoded', async () => {
    serve([PDF], {
      accn: OLD_ACCN,
      headers: false,
      recent: false,
      submission: OLD_SUBMISSION,
    });
    const result = await callOld({ document: `${OLD_ACCN}.txt` });

    expect(wireError(result).data).toMatchObject({
      reason: 'binary_document',
      requested_document: `${OLD_ACCN}.txt`,
    });
    expect(hintOf(result)).toContain('This filing holds no readable text');
    expect(hintOf(result)).not.toContain('document=');
  });

  it.each([
    ['inside the recent window', { recent: true }],
    ['outside it, header page served', { recent: false }],
  ])('fails a PDF with no extract, %s', async (_label, options) => {
    serve([PDF], { ...options, submission: OLD_SUBMISSION });
    const result = await call();

    expect(wireError(result).data).toMatchObject({
      reason: 'binary_document',
      requested_document: 'filename1.pdf',
    });
    const hint = hintOf(result);
    expect(hint).toMatch(/no (?:document with )?readable text/);
    expect(hint).not.toContain('document=');
  });

  it.each([
    ['a zero-byte extract', ''],
    ['an extract holding only its wrapper', wrapped('TEXT-EXTRACT', 2, 'filename2.txt', '\n')],
    [
      'an extract of page marks alone',
      wrapped('TEXT-EXTRACT', 2, 'filename2.txt', '<PAGE>\n<PAGE>'),
    ],
  ])('counts %s as none', async (_label, body) => {
    serve([PDF, { ...EXTRACT, body }], { submission: OLD_SUBMISSION });
    const result = await call();

    expect(wireError(result).data.reason).toBe('binary_document');
    expect(hintOf(result)).not.toContain('document=');
    expect(hintOf(result)).toContain('blank');
    // The full submission, which holds the encoded PDF, is never read in its place.
    expect(bodiesRead()).toEqual(['filename2.txt']);
  });

  it('counts a blank document beside encoded ones as no text in a full submission', async () => {
    const submission = `<SEC-HEADER></SEC-HEADER>\n${wrapped('LETTER', 1, 'filename1.pdf', ENCODED_PDF)}${wrapped('TEXT-EXTRACT', 2, 'filename2.txt', '')}`;
    serve([PDF], { headers: false, recent: false, submission });

    expect(wireError(await call()).data.reason).toBe('binary_document');
  });
});

describe('a full submission that holds text reads as before', () => {
  const GRAPHIC = wrapped(
    'GRAPHIC',
    2,
    'g1.gif',
    'begin 644 g1.gif\nM1TE&.#EA`0`!`(```````/___R\'Y!`$`````+``````!``$```("1`$`.P``\n`\nend',
  );
  const TEXT_DOC = wrapped('10-K', 1, '', 'ITEM 1. BUSINESS\nThe company makes widgets.');

  it('for a pre-2001 filing that lists only its submission file', async () => {
    serve([], { form: '10-K', headers: false, recent: false, submission: TEXT_DOC });
    const sc = bag((await call()).structuredContent);

    expect(sc.content).toContain('The company makes widgets.');
    expect(sc.primary_document).toBe(SUBMISSION);
    expect(sc.notice ?? '').not.toContain('extract');
  });

  it('for a submission that mixes text and encoded images', async () => {
    serve([{ name: 'g1.gif', type: 'GRAPHIC' }], {
      form: '10-K',
      headers: false,
      recent: false,
      submission: `${TEXT_DOC}${GRAPHIC}`,
    });
    const sc = bag((await call()).structuredContent);

    expect(sc.content).toContain('The company makes widgets.');
    expect(sc.primary_document).toBe(SUBMISSION);
  });

  it('for a submission cut off inside a text document after an encoded one', async () => {
    serve([], {
      form: '10-K',
      headers: false,
      recent: false,
      submission: `${GRAPHIC}<DOCUMENT>\n<TYPE>10-K\n<TEXT>\nThe company makes widgets.`,
    });

    expect(bag((await call()).structuredContent).content).toContain('The company makes widgets.');
  });
});

describe('the document hints', () => {
  it('sends a PDF asked for by name to the extract, reading no body', async () => {
    const result = await call({ document: 'filename1.pdf' });

    expect(wireError(result).data).toMatchObject({
      reason: 'binary_document',
      requested_document: 'filename1.pdf',
      document_type: 'PDF',
    });
    const hint = hintOf(result);
    expect(hint).toContain('Use document="filename2.txt"');
    expect(hint).not.toContain('filename1.pdf');
    expect(allText(result)).toContain(hint);
    expect(bodiesRead()).toEqual([]);
  });

  it.each([
    ['inside', true],
    ['outside', false],
  ])('sends an unlisted name to the extract, %s the recent window', async (_label, recent) => {
    serve([PDF, EXTRACT], { recent });
    const result = await call({ document: 'nope.htm' });

    expect(wireError(result).data.reason).toBe('document_not_found');
    expect(hintOf(result)).toContain('Use document="filename2.txt"');
    expect(hintOf(result)).not.toContain('filename1.pdf');
    // The call without document answers here, so it stays on offer.
    expect(hintOf(result)).toContain('no document argument');
  });

  it('names the text file beside a PDF when no header page types it an extract', async () => {
    serve([PDF, EXTRACT], { headers: false });
    const result = await call();

    expect(wireError(result).data.reason).toBe('binary_document');
    expect(hintOf(result)).toContain('Use document="filename2.txt" or another entry');
  });

  it('names another readable document for a PDF primary with no extract', async () => {
    serve(
      [
        { name: 'ars.pdf', type: 'ARS', size: '900000' },
        // A filer's own name holding "index" is not one of SEC's index pages.
        { name: 'indexfundex991.htm', type: 'EX-99.1' },
      ],
      { form: 'ARS' },
    );
    const byDefault = await call();
    const unlisted = await call({ document: 'nope.htm' });

    expect(wireError(byDefault).data.reason).toBe('binary_document');
    expect(hintOf(byDefault)).toContain('Use document="indexfundex991.htm"');
    expect(hintOf(byDefault)).not.toContain('ars.pdf');
    expect(wireError(unlisted).data.reason).toBe('document_not_found');
    expect(hintOf(unlisted)).toContain('Use document="indexfundex991.htm"');
    // The call without document fails on this filing, so it is not offered.
    expect(hintOf(unlisted)).not.toContain('no document argument');
  });

  it.each([
    ['filename1.pdf', 'binary_document'],
    ['nope.htm', 'document_not_found'],
  ])(
    'names no file for %s on a PDF-only filing outside the recent window',
    async (document, reason) => {
      serve([PDF], { headers: false, recent: false });
      const result = await call({ document });

      expect(wireError(result).data.reason).toBe(reason);
      const hint = hintOf(result);
      expect(hint).toContain('This filing lists no document with readable text.');
      expect(hint).not.toContain('document=');
      expect(hint).not.toContain(SUBMISSION);
    },
  );

  it('offers the call without document for an unlisted name on a filing that lists only its submission', async () => {
    serve([], { form: '10-K', headers: false, recent: false });
    const result = await call({ document: 'nope.htm' });

    expect(wireError(result).data.reason).toBe('document_not_found');
    expect(hintOf(result)).toContain('Leave document out');
    expect(hintOf(result)).not.toContain(SUBMISSION);
  });

  it('keeps the hint for a binary exhibit of a filing with a readable primary', async () => {
    serve([
      { name: 'letter.htm', type: 'UPLOAD' },
      { name: 'ex1.pdf', type: 'EX-1' },
    ]);
    const result = await call({ document: 'ex1.pdf' });

    expect(hintOf(result)).toBe(
      'Use document="letter.htm" (the primary) or another entry not marked binary. Binary entries hold image, PDF, or archive bytes and have no text to return.',
    );
  });
});

describe('an extract the archive does not serve', () => {
  it('reads it from another filer’s directory', async () => {
    mockApi.findFilingCiks.mockResolvedValue(['0000000099', CIK]);
    mockApi.tryGetFilingDocument.mockImplementation(
      async (cik: string, _accn: string, name: string) =>
        cik === CIK && name === 'filename2.txt' ? EXTRACT.body : null,
    );
    const sc = bag((await call({ cik: undefined })).structuredContent);

    expect(sc.cik).toBe(CIK);
    expect(sc.primary_document).toBe('filename2.txt');
  });

  it('fails naming cik, and never reads or offers the submission that holds the encoded PDF', async () => {
    serve([PDF, { ...EXTRACT, body: null }], { submission: 'encoded' });
    const byDefault = await call();
    const named = await call({ document: 'filename2.txt' });

    expect(wireError(byDefault).data.reason).toBe('no_documents');
    expect(hintOf(byDefault)).toContain('filename2.txt');
    expect(hintOf(byDefault)).toContain('secedgar_company_search');
    expect(hintOf(byDefault)).not.toContain('another filename');
    expect(wireError(named).data.reason).toBe('document_not_found');
    expect(hintOf(named)).toContain('secedgar_company_search');
    expect(hintOf(named)).not.toContain(SUBMISSION);
    expect(bodiesRead()).not.toContain(SUBMISSION);
  });
});
