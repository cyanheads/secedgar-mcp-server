/**
 * @fileoverview `EdgarApiService`'s per-filing archive reads, driven with
 * `globalThis.fetch` stubbed: `tryGetFilingHeaders` (the index-headers page, parsed
 * into documents and the submission fields) and `tryGetSubmissionHeader` (the bare
 * `.hdr.sgml`, the fallback when that page is missing) — which URL each requests and
 * that a 404 answers `null` (#126) — plus `tryGetFilingIndex`, which drops the entries
 * SEC lists with no filename, and `tryGetFilingPartyCiks`, which reads the filers an
 * index page names (#203). Then the header parsers over real SEC headers: each party
 * block's file number by CIK (#282) and the per-document types, and the scans behind
 * the index page and both header parsers held linear in their input's length.
 * @module tests/services/edgar/edgar-api-service.filing-headers
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  },
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));

import { CallScope } from '@/services/edgar/call-scope.js';
import {
  filingPartyCiks,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';
import { parseFilingHeaders, parseSubmissionHeader } from '@/services/edgar/filing-headers.js';
import { expectLinearTime } from '../../support/linear-time.js';

const scope = () => new CallScope(new AbortController().signal);

// Archive paths carry the unpadded CIK; SEC 301s the zero-padded form (#156).
const BASE = 'https://www.sec.gov/Archives/edgar/data/320193/000110465905058421';
const HDR_SGML = `<SEC-HEADER>0001104659-05-058421.hdr.sgml : 20051201
<ACCEPTANCE-DATETIME>20051130212248
<TYPE>10-K
<PERIOD>20050924
<FILING-DATE>20051201
</SEC-HEADER>
`;
const INDEX_HEADERS = `<HTML><!--
${HDR_SGML}-->
<PRE>&lt;DOCUMENT&gt;
&lt;TYPE&gt;10-K
&lt;SEQUENCE&gt;1
&lt;FILENAME&gt;d10k.htm
&lt;/DOCUMENT&gt;</PRE></HTML>`;

/** Serve fixed bodies by URL; a URL not listed answers SEC's archive 404. */
function serve(bodies: Record<string, string>) {
  const fetchMock = vi.fn(async (url: string) =>
    url in bodies
      ? new Response(bodies[url])
      : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('EdgarApiService — SEC header reads (#126)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unmocked fetch')));
    initEdgarApiService();
  });

  afterEach(() => {
    getEdgarApiService().dispose();
    vi.unstubAllGlobals();
  });

  it('parses the index-headers page into documents and the submission fields', async () => {
    const fetchMock = serve({ [`${BASE}/0001104659-05-058421-index-headers.html`]: INDEX_HEADERS });

    const headers = await getEdgarApiService().tryGetFilingHeaders(
      '320193',
      '0001104659-05-058421',
      scope(),
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(headers?.documents.get('d10k.htm')?.type).toBe('10-K');
    expect(headers?.submission).toEqual({
      form: '10-K',
      filingDate: '2005-12-01',
      periodOfReport: '2005-09-24',
    });
  });

  it('answers null when the index-headers page 404s', async () => {
    serve({});
    await expect(
      getEdgarApiService().tryGetFilingHeaders('320193', '0001104659-05-058421', scope()),
    ).resolves.toBeNull();
  });

  it('reads the bare .hdr.sgml header from the filing directory', async () => {
    const fetchMock = serve({ [`${BASE}/0001104659-05-058421.hdr.sgml`]: HDR_SGML });

    const header = await getEdgarApiService().tryGetSubmissionHeader(
      '320193',
      '0001104659-05-058421',
      scope(),
    );

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `${BASE}/0001104659-05-058421.hdr.sgml`,
      expect.anything(),
    );
    expect(header).toEqual({
      form: '10-K',
      filingDate: '2005-12-01',
      periodOfReport: '2005-09-24',
    });
  });

  it('answers null when the .hdr.sgml header 404s', async () => {
    serve({});
    await expect(
      getEdgarApiService().tryGetSubmissionHeader('320193', '0001104659-05-058421', scope()),
    ).resolves.toBeNull();
  });
});

/**
 * JPMorgan's S-3 `.hdr.sgml` (0000950103-18-000801), as SEC serves it under either
 * filer's directory: JPMorgan Chase & Co. and its co-registrant JPMorgan Chase
 * Financial Co., each under its own `333-` number.
 */
const JPM_S3_HDR = `<SEC-HEADER>0000950103-18-000801.hdr.sgml : 20180124
<ACCEPTANCE-DATETIME>20180124163854
<ACCESSION-NUMBER>0000950103-18-000801
<TYPE>S-3
<PUBLIC-DOCUMENT-COUNT>22
<FILING-DATE>20180124
<DATE-OF-FILING-DATE-CHANGE>20180124
<FILER>
<COMPANY-DATA>
<CONFORMED-NAME>JPMORGAN CHASE & CO
<CIK>0000019617
<ASSIGNED-SIC>6021
<IRS-NUMBER>132624428
<STATE-OF-INCORPORATION>DE
<FISCAL-YEAR-END>1231
</COMPANY-DATA>
<FILING-VALUES>
<FORM-TYPE>S-3
<ACT>33
<FILE-NUMBER>333-222672
<FILM-NUMBER>18545609
</FILING-VALUES>
<BUSINESS-ADDRESS>
<STREET1>270 PARK AVE
<STREET2>38TH FL
<CITY>NEW YORK
<STATE>NY
<ZIP>10017
<PHONE>2122706000
</BUSINESS-ADDRESS>
<MAIL-ADDRESS>
<STREET1>270 PARK AVENUE
<CITY>NEW YORK
<STATE>NY
<ZIP>10017
</MAIL-ADDRESS>
<FORMER-COMPANY>
<FORMER-CONFORMED-NAME>J P MORGAN CHASE & CO
<DATE-CHANGED>20010102
</FORMER-COMPANY>
<FORMER-COMPANY>
<FORMER-CONFORMED-NAME>CHASE MANHATTAN CORP /DE/
<DATE-CHANGED>19960402
</FORMER-COMPANY>
<FORMER-COMPANY>
<FORMER-CONFORMED-NAME>CHEMICAL BANKING CORP
<DATE-CHANGED>19920703
</FORMER-COMPANY>
</FILER>
<FILER>
<COMPANY-DATA>
<CONFORMED-NAME>JPMorgan Chase Financial Co. LLC
<CIK>0001665650
<IRS-NUMBER>475462128
<STATE-OF-INCORPORATION>DE
<FISCAL-YEAR-END>1231
</COMPANY-DATA>
<FILING-VALUES>
<FORM-TYPE>S-3
<ACT>33
<FILE-NUMBER>333-222672-01
<FILM-NUMBER>18545610
</FILING-VALUES>
<BUSINESS-ADDRESS>
<STREET1>383 MADISON AVENUE
<STREET2>FLOOR 21
<CITY>NEW YORK
<STATE>NY
<ZIP>10179
<PHONE>(212) 270-6000
</BUSINESS-ADDRESS>
<MAIL-ADDRESS>
<STREET1>383 MADISON AVENUE
<STREET2>FLOOR 21
<CITY>NEW YORK
<STATE>NY
<ZIP>10179
</MAIL-ADDRESS>
</FILER>
</SEC-HEADER>
`;

/**
 * The same filing's `index-headers.html`, trimmed to its first document: the raw
 * header in the comment, then the HTML-encoded copy, whose `FILER:` text lists the
 * same numbers in a form the parser never reads.
 */
const JPM_S3_INDEX_HEADERS = `<HTML><HEAD><TITLE>SEC EDGAR Submission 0000950103-18-000801</TITLE>
<!--
${JPM_S3_HDR}-->
</HEAD><BODY>
<PRE>&lt;SEC-DOCUMENT&gt;0000950103-18-000801-index.html : 20180124
&lt;SEC-HEADER&gt;0000950103-18-000801.hdr.sgml : 20180124
&lt;ACCEPTANCE-DATETIME&gt;20180124163854
ACCESSION NUMBER:\t\t0000950103-18-000801
CONFORMED SUBMISSION TYPE:\tS-3
PUBLIC DOCUMENT COUNT:\t\t22
FILED AS OF DATE:\t\t20180124
DATE AS OF CHANGE:\t\t20180124

FILER:

\tCOMPANY DATA:\t
\t\tCOMPANY CONFORMED NAME:\t\t\tJPMORGAN CHASE &amp; CO
\t\tCENTRAL INDEX KEY:\t\t\t0000019617

\tFILING VALUES:
\t\tFORM TYPE:\t\tS-3
\t\tSEC ACT:\t\t1933 Act
\t\tSEC FILE NUMBER:\t333-222672
\t\tFILM NUMBER:\t\t18545609
&lt;/SEC-HEADER&gt;
&lt;DOCUMENT&gt;
&lt;TYPE&gt;S-3
&lt;SEQUENCE&gt;1
&lt;FILENAME&gt;dp85401_s3.htm
&lt;DESCRIPTION&gt;FORM S-3
&lt;TEXT&gt;
<a href="dp85401_s3.htm">Document 1 - file: dp85401_s3.htm</a><br>
&lt;/DOCUMENT&gt;
&lt;/SEC-DOCUMENT&gt;</PRE></BODY></HTML>`;

/**
 * World Monitor Trust III's S-1/A `.hdr.sgml` (0000905148-05-002093), trimmed of
 * address fields: four filers, the trust (`333-119612`) second and its three
 * trading vehicles under suffixed numbers in no order. SEC serves this 2005
 * header with a blank line after every line, which the replace restores.
 */
const WMT_S1A_HDR = `<SEC-HEADER>0000905148-05-002093.hdr.sgml : 20060929
<ACCEPTANCE-DATETIME>20050329172328
<PRIVATE-TO-PUBLIC>
<ACCESSION-NUMBER>0000905148-05-002093
<TYPE>S-1/A
<PUBLIC-DOCUMENT-COUNT>6
<FILING-DATE>20050329
<DATE-OF-FILING-DATE-CHANGE>20050331
<FILER>
<COMPANY-DATA>
<CONFORMED-NAME>WMT III Series G/J Trading Vehicle LLC
<CIK>0001320591
<IRS-NUMBER>202469369
<STATE-OF-INCORPORATION>DE
</COMPANY-DATA>
<FILING-VALUES>
<FORM-TYPE>S-1/A
<ACT>33
<FILE-NUMBER>333-119612-03
<FILM-NUMBER>05710633
</FILING-VALUES>
<BUSINESS-ADDRESS>
</BUSINESS-ADDRESS>
<MAIL-ADDRESS>
</MAIL-ADDRESS>
</FILER>
<FILER>
<COMPANY-DATA>
<CONFORMED-NAME>World Monitor Trust III
<CIK>0001305201
<ASSIGNED-SIC>6221
<IRS-NUMBER>000000000
<STATE-OF-INCORPORATION>DE
<FISCAL-YEAR-END>1231
</COMPANY-DATA>
<FILING-VALUES>
<FORM-TYPE>S-1/A
<ACT>33
<FILE-NUMBER>333-119612
<FILM-NUMBER>05710634
</FILING-VALUES>
<BUSINESS-ADDRESS>
</BUSINESS-ADDRESS>
<MAIL-ADDRESS>
</MAIL-ADDRESS>
</FILER>
<FILER>
<COMPANY-DATA>
<CONFORMED-NAME>WMT III Series H/J Trading Vehicle LLC
<CIK>0001320478
<IRS-NUMBER>202469281
<STATE-OF-INCORPORATION>DE
</COMPANY-DATA>
<FILING-VALUES>
<FORM-TYPE>S-1/A
<ACT>33
<FILE-NUMBER>333-119612-02
<FILM-NUMBER>05710632
</FILING-VALUES>
<BUSINESS-ADDRESS>
</BUSINESS-ADDRESS>
<MAIL-ADDRESS>
</MAIL-ADDRESS>
</FILER>
<FILER>
<COMPANY-DATA>
<CONFORMED-NAME>WMT III Series I/J Trading Vehicle LLC
<CIK>0001320480
<IRS-NUMBER>202469479
<STATE-OF-INCORPORATION>DE
</COMPANY-DATA>
<FILING-VALUES>
<FORM-TYPE>S-1/A
<ACT>33
<FILE-NUMBER>333-119612-01
<FILM-NUMBER>05710631
</FILING-VALUES>
<BUSINESS-ADDRESS>
</BUSINESS-ADDRESS>
<MAIL-ADDRESS>
</MAIL-ADDRESS>
</FILER>
</SEC-HEADER>
`.replace(/\n/g, '\n\n');

/**
 * AUMOVIO SE's F-6 `.hdr.sgml` (0000950127-25-000108): no `<FILER>` block. The
 * issuer is the `<SUBJECT-COMPANY>`, holding the `333-` number; the depositary is
 * `<FILED-BY>`, whose filing values carry no file number.
 */
const AUMOVIO_F6_HDR = `<SEC-HEADER>0000950127-25-000108.hdr.sgml : 20250909
<ACCEPTANCE-DATETIME>20250909111918
<ACCESSION-NUMBER>0000950127-25-000108
<TYPE>F-6
<PUBLIC-DOCUMENT-COUNT>3
<FILING-DATE>20250909
<SUBJECT-COMPANY>
<COMPANY-DATA>
<CONFORMED-NAME>AUMOVIO SE
<CIK>0002085236
<ORGANIZATION-NAME>
<IRS-NUMBER>000000000
<STATE-OF-INCORPORATION>2M
<FISCAL-YEAR-END>1231
</COMPANY-DATA>
<FILING-VALUES>
<FORM-TYPE>F-6
<ACT>33
<FILE-NUMBER>333-290124
<FILM-NUMBER>251302240
</FILING-VALUES>
<BUSINESS-ADDRESS>
<ADDRESS-IS-A-NON-US-LOCATION>YES
<STREET1>GUERICKESTRASSE 7
<CITY>FRANKFURT AM MAIN
<PROVINCE-COUNTRY>2M
<ZIP>60488
<PHONE>49 69 76034390
</BUSINESS-ADDRESS>
<MAIL-ADDRESS>
<ADDRESS-IS-A-NON-US-LOCATION>YES
<STREET1>GUERICKESTRASSE 7
<CITY>FRANKFURT AM MAIN
<PROVINCE-COUNTRY>2M
<ZIP>60488
</MAIL-ADDRESS>
</SUBJECT-COMPANY>
<FILED-BY>
<COMPANY-DATA>
<CONFORMED-NAME>Deutsche Bank Trust Co Americas/ ADR Group
<CIK>0001471515
<ORGANIZATION-NAME>
<IRS-NUMBER>000000000
<STATE-OF-INCORPORATION>NY
<FISCAL-YEAR-END>1231
</COMPANY-DATA>
<FILING-VALUES>
<FORM-TYPE>F-6
</FILING-VALUES>
<BUSINESS-ADDRESS>
<STREET1>ONE COLUMBUS CIRCLE
<CITY>NEW YORK
<STATE>NY
<ZIP>10019
<PHONE>212-250-2500
</BUSINESS-ADDRESS>
<MAIL-ADDRESS>
<STREET1>ONE COLUMBUS CIRCLE
<CITY>NEW YORK
<STATE>NY
<ZIP>10019
</MAIL-ADDRESS>
</FILED-BY>
</SEC-HEADER>
`;

describe('EdgarApiService — party file numbers from either header source (#282)', () => {
  const JPM_DIR = 'https://www.sec.gov/Archives/edgar/data/1665650/000095010318000801';
  const JPM_NUMBERS = new Map([
    ['0000019617', '333-222672'],
    ['0001665650', '333-222672-01'],
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unmocked fetch')));
    initEdgarApiService();
  });

  afterEach(() => {
    getEdgarApiService().dispose();
    vi.unstubAllGlobals();
  });

  it('reads them from the index-headers page in its one request', async () => {
    const fetchMock = serve({
      [`${JPM_DIR}/0000950103-18-000801-index-headers.html`]: JPM_S3_INDEX_HEADERS,
    });

    const headers = await getEdgarApiService().tryGetFilingHeaders(
      '0001665650',
      '0000950103-18-000801',
      scope(),
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(headers?.submission.fileNumbers).toEqual(JPM_NUMBERS);
    expect(headers?.documents.get('dp85401_s3.htm')?.type).toBe('S-3');
  });

  it('reads them from the .hdr.sgml in its one request', async () => {
    const fetchMock = serve({ [`${JPM_DIR}/0000950103-18-000801.hdr.sgml`]: JPM_S3_HDR });

    const header = await getEdgarApiService().tryGetSubmissionHeader(
      '0001665650',
      '0000950103-18-000801',
      scope(),
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(header).toEqual({ form: 'S-3', filingDate: '2018-01-24', fileNumbers: JPM_NUMBERS });
  });
});

describe('parseSubmissionHeader — each party block’s file number, by CIK (#282)', () => {
  it('pairs each filer’s CIK with its own number, a co-registrant’s suffix kept', () => {
    expect(parseSubmissionHeader(JPM_S3_HDR)).toEqual({
      form: 'S-3',
      filingDate: '2018-01-24',
      fileNumbers: new Map([
        ['0000019617', '333-222672'],
        ['0001665650', '333-222672-01'],
      ]),
    });
  });

  it('reads the raw header of an index-headers page, never its HTML-encoded copy', () => {
    expect(parseFilingHeaders(JPM_S3_INDEX_HEADERS).submission).toEqual(
      parseSubmissionHeader(JPM_S3_HDR),
    );
  });

  it('keys every filer by CIK whatever the block order, across blank lines', () => {
    const { fileNumbers } = parseSubmissionHeader(WMT_S1A_HDR);
    expect(fileNumbers).toEqual(
      new Map([
        ['0001320591', '333-119612-03'],
        ['0001305201', '333-119612'],
        ['0001320478', '333-119612-02'],
        ['0001320480', '333-119612-01'],
      ]),
    );
    expect(fileNumbers?.get('0001320480')).toBe('333-119612-01');
  });

  it('reads the subject company’s number from a header with no filer block', () => {
    const header = parseSubmissionHeader(AUMOVIO_F6_HDR);
    expect(header).toEqual({
      form: 'F-6',
      filingDate: '2025-09-09',
      fileNumbers: new Map([['0002085236', '333-290124']]),
    });
    expect(header.fileNumbers?.has('0001471515')).toBe(false);
  });

  /** One party block, closed: `<tag>`, its CIK, then its filing values. */
  const block = (tag: string, cik: string, values: string) =>
    `<${tag}>\n<COMPANY-DATA>\n<CIK>${cik}\n</COMPANY-DATA>\n<FILING-VALUES>\n${values}</FILING-VALUES>\n</${tag}>\n`;
  const header = (...blocks: string[]) =>
    `<SEC-HEADER>x\n<TYPE>S-1\n${blocks.join('')}</SEC-HEADER>\n`;

  it.each([
    ['a block with no file number', header(block('FILER', '0000000001', '<FORM-TYPE>S-1\n'))],
    ['a block with an empty file number', header(block('FILER', '0000000001', '<FILE-NUMBER>\n'))],
    [
      'a file number outside the filing values',
      header(
        '<FILER>\n<COMPANY-DATA>\n<CIK>0000000001\n<FILE-NUMBER>333-1\n</COMPANY-DATA>\n</FILER>\n',
      ),
    ],
    [
      'a CIK outside the company data',
      header(
        '<FILER>\n<CIK>0000000001\n<FILING-VALUES>\n<FILE-NUMBER>333-1\n</FILING-VALUES>\n</FILER>\n',
      ),
    ],
    [
      'a block the header ends inside',
      '<SEC-HEADER>x\n<TYPE>S-1\n<FILER>\n<COMPANY-DATA>\n<CIK>0000000001\n</COMPANY-DATA>\n<FILING-VALUES>\n<FILE-NUMBER>333-1\n</FILING-VALUES>\n</SEC-HEADER>\n',
    ],
    ['a filed-by block', header(block('FILED-BY', '0000000001', '<FILE-NUMBER>333-1\n'))],
    [
      'a block past the end of the submission header',
      `${header()}${block('FILER', '0000000001', '<FILE-NUMBER>333-1\n')}`,
    ],
  ])('reads no file number from %s', (_label, text) => {
    expect(parseSubmissionHeader(text)).toEqual({ form: 'S-1' });
  });

  it('drops a block whose closer never comes before the next one opens', () => {
    const unclosed =
      '<FILER>\n<COMPANY-DATA>\n<CIK>0000000001\n</COMPANY-DATA>\n<FILING-VALUES>\n<FILE-NUMBER>333-1\n</FILING-VALUES>\n';
    const text = header(unclosed, block('FILER', '0000000002', '<FILE-NUMBER>333-2\n'));
    expect(parseSubmissionHeader(text).fileNumbers).toEqual(new Map([['0000000002', '333-2']]));
  });

  it('leaves out a CIK whose blocks carry different numbers, and keeps one repeated alike', () => {
    const text = header(
      block('FILER', '0000000001', '<FILE-NUMBER>333-1\n'),
      block('SUBJECT-COMPANY', '0000000001', '<FILE-NUMBER>333-9\n'),
      block('FILER', '0000000002', '<FILE-NUMBER>333-2\n'),
      block('SUBJECT-COMPANY', '0000000002', '<FILE-NUMBER>333-2\n'),
      block('FILER', '0000000003', '<FILE-NUMBER>333-3\n<FILE-NUMBER>333-4\n'),
    );
    expect(parseSubmissionHeader(text).fileNumbers).toEqual(new Map([['0000000002', '333-2']]));
  });

  it('trims the carriage return of a header with CRLF line breaks', () => {
    const text = header(block('FILER', '0000000001', '<FILE-NUMBER>333-1\n')).replace(
      /\n/g,
      '\r\n',
    );
    expect(parseSubmissionHeader(text)).toEqual({
      form: 'S-1',
      fileNumbers: new Map([['0000000001', '333-1']]),
    });
  });
});

describe('parseFilingHeaders — the documents of complete blocks', () => {
  const doc = (type: string, filename: string) =>
    `&lt;DOCUMENT&gt;\n&lt;TYPE&gt;${type}\n&lt;FILENAME&gt;${filename}\n&lt;/DOCUMENT&gt;\n`;

  it('maps each complete block’s file to its type, in page order', () => {
    const { documents } = parseFilingHeaders(
      `<PRE>${doc('S-3', 'a.htm')}${doc('EX-5.1', 'b.htm')}</PRE>`,
    );
    expect([...documents]).toEqual([
      ['a.htm', { type: 'S-3', sequence: undefined, description: undefined }],
      ['b.htm', { type: 'EX-5.1', sequence: undefined, description: undefined }],
    ]);
  });

  it('keeps the documents of complete blocks only', () => {
    const { documents } = parseFilingHeaders(
      `${doc('S-3', 'a.htm')}&lt;DOCUMENT&gt;\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;c.htm\n`,
    );
    expect([...documents.keys()]).toEqual(['a.htm']);
  });

  it('reads a block from its opener to the first closer after it', () => {
    const { documents } = parseFilingHeaders(
      `&lt;DOCUMENT&gt;\n&lt;TYPE&gt;S-3\n&lt;FILENAME&gt;a.htm\n${doc('EX-1', 'b.htm')}${doc('EX-2', 'c.htm')}`,
    );
    expect([...documents]).toEqual([
      ['a.htm', { type: 'S-3', sequence: undefined, description: undefined }],
      ['c.htm', { type: 'EX-2', sequence: undefined, description: undefined }],
    ]);
  });

  it('skips a closer with no opener before it', () => {
    const { documents } = parseFilingHeaders(`&lt;/DOCUMENT&gt;\n${doc('S-3', 'a.htm')}`);
    expect([...documents.keys()]).toEqual(['a.htm']);
  });
});

// IBM's 1998 10-K, filed through a filing agent (CIK 1047469, the accession prefix).
const IBM_ACCESSION = '0001047469-99-011848';
const AGENT_DIR = 'https://www.sec.gov/Archives/edgar/data/1047469/000104746999011848';
const NAMED_ITEMS = [
  `${IBM_ACCESSION}-index-headers.html`,
  `${IBM_ACCESSION}-index.html`,
  `${IBM_ACCESSION}.txt`,
];
/** The agent directory's `index.json` as SEC serves it: four documents with no filename. */
const AGENT_INDEX_JSON = JSON.stringify({
  directory: {
    item: [
      ...NAMED_ITEMS.map((name) => ({
        'last-modified': '1999-03-29 00:00:00',
        name,
        type: 'text.gif',
        size: '',
      })),
      ...['73605', '231374', '23557', '2280'].map((size) => ({
        'last-modified': '1999-03-29 00:00:00',
        name: '',
        type: '',
        size,
      })),
    ],
    name: '/Archives/edgar/data/1047469/000104746999011848',
    'parent-dir': '/Archives/edgar/data/1047469',
  },
});

/** The agent path's index page, trimmed to its links: navigation, documents, and the filer. */
const IBM_INDEX_PAGE = `<html><body>
<a href="/cgi-bin/browse-edgar?action=getcurrent" class="nav__link">Latest Filings</a>
<table class="tableFile" summary="Document Format Files">
<tr><td scope="row">1</td><td scope="row">10-K</td><td scope="row"><a href="/Archives/edgar/data/51143/"></a></td></tr>
<tr><td scope="row">&nbsp;</td><td scope="row">Complete submission text file</td><td scope="row"><a href="/Archives/edgar/data/51143/0001047469-99-011848.txt">0001047469-99-011848.txt</a></td></tr>
</table>
<div class="companyInfo">
  <span class="companyName">INTERNATIONAL BUSINESS MACHINES CORP (Filer)
 <acronym title="Central Index Key">CIK</acronym>: <a href="/cgi-bin/browse-edgar?CIK=0000051143&amp;action=getcompany">0000051143 (see all company filings)</a></span>
<p class="identInfo">Type: <strong>10-K</strong> | Act: <strong>34</strong> | File No.: <a href="/cgi-bin/browse-edgar?filenum=001-02360&amp;action=getcompany"><strong>001-02360</strong></a> | Film No.: <strong>99575375</strong><br /><acronym title="Standard Industrial Code">SIC</acronym>: <b><a href="/cgi-bin/browse-edgar?action=getcompany&amp;SIC=3570&amp;owner=include">3570</a></b> Computer &amp; office Equipment</p>
</div>
</body></html>`;

/** A 1999 SC 13D's index page under the filing agent's path: the subject, then the filer. */
const SC13D_INDEX_PAGE = `<html><body>
<a href="/cgi-bin/browse-edgar?action=getcurrent" class="nav__link">Latest Filings</a>
<div class="companyInfo">
  <span class="companyName">ACTV INC /DE/ (Subject)
 <acronym title="Central Index Key">CIK</acronym>: <a href="/cgi-bin/browse-edgar?CIK=0000854152&amp;action=getcompany">0000854152 (see all company filings)</a></span>
<p class="identInfo">Type: <strong>SC 13D</strong> | File No.: <a href="/cgi-bin/browse-edgar?filenum=005-41394&amp;action=getcompany"><strong>005-41394</strong></a></p>
</div>
<div class="companyInfo">
  <span class="companyName">LIBERTY MEDIA CORP /DE/ (Filed by)
 <acronym title="Central Index Key">CIK</acronym>: <a href="/cgi-bin/browse-edgar?CIK=0001082114&amp;action=getcompany">0001082114 (see all company filings)</a></span>
</div>
</body></html>`;

describe('EdgarApiService — the filing index and index page (#203)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unmocked fetch')));
    initEdgarApiService();
  });

  afterEach(() => {
    getEdgarApiService().dispose();
    vi.unstubAllGlobals();
  });

  it('drops the entries index.json lists with no filename, keeping the named ones in order', async () => {
    const fetchMock = serve({ [`${AGENT_DIR}/index.json`]: AGENT_INDEX_JSON });

    const index = await getEdgarApiService().tryGetFilingIndex('1047469', IBM_ACCESSION, scope());

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(index?.directory.item.map((item) => item.name)).toEqual(NAMED_ITEMS);
  });

  it('keeps an index whose entries all carry a filename as SEC serves it', async () => {
    const listing = {
      directory: {
        item: [{ 'last-modified': '2026-04-03', name: 'form4.xml', type: 'text.gif', size: '15' }],
        name: '/Archives/edgar/data/1047469/000104746999011848',
      },
    };
    serve({ [`${AGENT_DIR}/index.json`]: JSON.stringify(listing) });

    await expect(
      getEdgarApiService().tryGetFilingIndex('1047469', IBM_ACCESSION, scope()),
    ).resolves.toEqual(listing);
  });

  it('answers null when index.json 404s', async () => {
    serve({});
    await expect(
      getEdgarApiService().tryGetFilingIndex('1047469', IBM_ACCESSION, scope()),
    ).resolves.toBeNull();
  });

  it('reads the filer the index page names under the filing agent’s path', async () => {
    const fetchMock = serve({ [`${AGENT_DIR}/${IBM_ACCESSION}-index.html`]: IBM_INDEX_PAGE });

    const ciks = await getEdgarApiService().tryGetFilingPartyCiks(
      '0001047469',
      IBM_ACCESSION,
      scope(),
    );

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `${AGENT_DIR}/${IBM_ACCESSION}-index.html`,
      expect.anything(),
    );
    // The navigation, file-number, and SIC links carry no CIK parameter.
    expect(ciks).toEqual(['0000051143']);
  });

  it('reads every party in page order: the subject company, then the filer', async () => {
    const accession = '0000950130-99-001766';
    const page = `https://www.sec.gov/Archives/edgar/data/950130/000095013099001766/${accession}-index.html`;
    serve({ [page]: SC13D_INDEX_PAGE });

    await expect(
      getEdgarApiService().tryGetFilingPartyCiks('950130', accession, scope()),
    ).resolves.toEqual(['0000854152', '0001082114']);
  });

  it('answers null when the index page 404s', async () => {
    serve({});
    await expect(
      getEdgarApiService().tryGetFilingPartyCiks('1047469', IBM_ACCESSION, scope()),
    ).resolves.toBeNull();
  });
});

describe('filingPartyCiks — the CIK parameter of each company-browse link (#203)', () => {
  const link = (query: string) => `<a href="/cgi-bin/browse-edgar?${query}">x</a>`;

  it.each([
    ['the first parameter', 'CIK=0000051143&amp;action=getcompany', ['0000051143']],
    [
      'a later parameter after an escaped ampersand',
      'action=getcompany&amp;CIK=0000051143',
      ['0000051143'],
    ],
    [
      'a later parameter after a bare ampersand',
      'action=getcompany&CIK=0000051143',
      ['0000051143'],
    ],
    ['the only parameter', 'CIK=0000051143', ['0000051143']],
    ['a value of nine digits', 'CIK=000005114&amp;action=getcompany', []],
    ['a value of eleven digits', 'CIK=00000511430&amp;action=getcompany', []],
    ['a parameter whose name only ends in CIK', 'XCIK=0000051143', []],
    ['a link with no CIK parameter', 'action=getcompany&amp;SIC=3570&amp;owner=include', []],
  ])('%s', (_label, query, expected) => {
    expect(filingPartyCiks(link(query))).toEqual(expected);
  });

  it('reads a CIK parameter only inside a company-browse link', () => {
    const html = `<a href="/cgi-bin/own-disp?action=getissuer&amp;CIK=0000320193">x</a> CIK=0000789019`;
    expect(filingPartyCiks(html)).toEqual([]);
  });

  it('ends a link’s query at its closing quote, so a later link keeps its own CIK', () => {
    const html = `${link('action=getcurrent')}&amp;CIK=0000000001 ${link('CIK=0000789019')}`;
    expect(filingPartyCiks(html)).toEqual(['0000789019']);
  });

  it('names a party linked twice once, in the order first linked', () => {
    const html = [
      link('CIK=0001082114&amp;action=getcompany'),
      link('CIK=0000854152&amp;action=getcompany'),
      link('CIK=0001082114&amp;action=getcompany'),
    ].join('\n');
    expect(filingPartyCiks(html)).toEqual(['0001082114', '0000854152']);
  });

  it('answers an empty list for a page with no company-browse link', () => {
    expect(filingPartyCiks('<html><body>No filing.</body></html>')).toEqual([]);
  });
});

const fill = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

/** Per-call CPU bound for the linear-time cases below: 100 ms at 320k characters. */
const SCAN_NS_PER_CHAR = 312.5;

const expectLinear = (scan: (text: string) => unknown, build: (n: number) => string) =>
  expectLinearTime(scan, build, SCAN_NS_PER_CHAR);

describe('filingPartyCiks — linear in the page’s length (#203)', () => {
  // Timeout 0: a sync body can't be interrupted; a wall-clock limit only fails it under load.
  it.each([
    ['link openers with no closer', (n: number) => fill('browse-edgar?', n)],
    ['one query with no closer', (n: number) => `browse-edgar?${fill('&amp;x=1', n)}`],
    [
      'CIK near-misses inside one query',
      (n: number) => `browse-edgar?${fill('&CIK=000000000x', n)}`,
    ],
    ['overlapping opener prefixes', (n: number) => fill('browse-edgabrowse-edgar', n)],
    ['links each closed at once', (n: number) => fill('browse-edgar?"CIK="', n)],
    [
      'links closed at once, with no CIK parameter anywhere',
      (n: number) => fill('browse-edgar?" ', n),
    ],
    ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n: number) => fill('  \r\n', n)],
    [
      'a query of one long line ending in a break',
      (n: number) => `browse-edgar?${fill('§1 x', n)}\ny`,
    ],
  ])(
    '%s (5k → 320k)',
    (_label, build) => {
      expectLinear(filingPartyCiks, build);
    },
    0,
  );
});

describe('parseSubmissionHeader — linear in the header’s length (#282)', () => {
  const party =
    '<FILER>\n<COMPANY-DATA>\n<CIK>0000000001\n</COMPANY-DATA>\n<FILING-VALUES>\n<FILE-NUMBER>333-1\n</FILING-VALUES>\n</FILER>\n';

  it.each([
    ['party block openers with no closer', (n: number) => fill('<FILER>\n', n)],
    [
      'section openers inside one open block',
      (n: number) => `<FILER>\n${fill('<COMPANY-DATA>\n', n)}`,
    ],
    ['tag openers with no closing bracket', (n: number) => fill('<FILER\n', n)],
    ['one tag opener running on with no closing bracket', (n: number) => `<${fill('FILER', n)}`],
    ['blocks each closed at once', (n: number) => fill('<FILER>\n</FILER>\n', n)],
    ['complete blocks, one CIK under one number', (n: number) => fill(party, n)],
    [
      'complete blocks, one CIK under clashing numbers',
      (n: number) => fill(`${party}${party.replace('333-1', '333-2')}`, n),
    ],
    [
      'file numbers inside one open block',
      (n: number) => `<FILER>\n<FILING-VALUES>\n${fill('<FILE-NUMBER>333-1\n', n)}`,
    ],
    ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n: number) => fill('  \r\n', n)],
  ])(
    '%s (5k → 320k)',
    (_label, build) => {
      expectLinear(parseSubmissionHeader, build);
    },
    0,
  );
});

describe('parseFilingHeaders — linear in the page’s length', () => {
  const open = '&lt;DOCUMENT&gt;';
  const close = '&lt;/DOCUMENT&gt;';

  it.each([
    [1, (n: number) => fill(`${open}x`, n)],
    [2, (n: number) => `${open}${fill('x', n)}`],
    [3, (n: number) => fill(`${open}${close}`, n)],
    [4, (n: number) => fill(`${open}\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;a.htm\n${close}\n`, n)],
    [5, (n: number) => fill('&lt;DOCUMEN', n)],
    [6, (n: number) => fill(close, n)],
    [7, (n: number) => `${open}&lt;TYPE&gt;${fill('\r\n', n)}${close}`],
    [8, (n: number) => `${open}${fill('&lt;TYPE&gt;\r\n', n)}${close}`],
    [9, (n: number) => `${fill('§1 x', n)}\ny`],
    [10, (n: number) => fill('  \r\n', n)],
    [11, (n: number) => `${open}${fill('§1 x', n)}\ny${close}`],
    [12, (n: number) => `${open}${fill('  \r\n', n)}${close}`],
    [
      13,
      (n: number) =>
        `${open}\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;a.htm\n&lt;DESCRIPTION&gt;${fill('&', n)}\n${close}`,
    ],
    [
      14,
      (n: number) =>
        `${open}\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;a.htm\n&lt;DESCRIPTION&gt;${fill('&amp', n)}\n${close}`,
    ],
    [
      15,
      (n: number) =>
        `${open}\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;a.htm\n&lt;DESCRIPTION&gt;${fill('&#x', n)}\n${close}`,
    ],
    [
      16,
      (n: number) =>
        `${open}\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;a.htm\n&lt;DESCRIPTION&gt;&amp;${fill('a', n)}\n${close}`,
    ],
    [
      17,
      (n: number) =>
        `${open}\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;a.htm\n&lt;DESCRIPTION&gt;&#${fill('0', n)};\n${close}`,
    ],
    [
      18,
      (n: number) =>
        `${open}\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;a.htm\n&lt;DESCRIPTION&gt;${fill('&amp;', n)}\n${close}`,
    ],
    [
      19,
      (n: number) =>
        `${open}\n&lt;TYPE&gt;EX-1\n&lt;FILENAME&gt;a.htm\n&lt;DESCRIPTION&gt;${fill('&#x26;', n)}\n${close}`,
    ],
  ])(
    'case %i (5k → 320k)',
    (_case, build) => {
      expectLinear(parseFilingHeaders, build);
    },
    0,
  );
});
