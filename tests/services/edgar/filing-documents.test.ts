/**
 * @fileoverview Tests for the document catalog of a filing: which archive files it leaves out, and
 * which listed file a caller's `document` means.
 * @module tests/services/edgar/filing-documents
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  categorizeDocuments,
  documentNamed,
  findPrimaryDocument,
  xbrlInstances,
} from '@/services/edgar/filing-documents.js';

/** Amazon's 8-K of 2026-12-04, as SEC's index.json and header page list it, images left out. */
const ACCN = '0001104659-26-134848';
const PRIMARY = 'tm2631152d1_8k.htm';
const item = (name: string, size = '') => ({
  name,
  size,
  type: 'text.gif',
  'last-modified': '2026-12-04 16:05:11',
});
const ITEMS = [
  item(`${ACCN}-index-headers.html`),
  item(`${ACCN}-index.html`),
  item(`${ACCN}.txt`),
  item(`${ACCN}.zip`),
  item(`${ACCN}-index.json`),
  item(PRIMARY, '66546'),
  item('tm2631152d1_ex4-1.htm', '727095'),
  item('tm2631152d1_ex99-1.htm', '14563'),
  item('tm2631152d1_ex99-2.htm', '17924'),
];
const DOCUMENTS = new Map([
  [PRIMARY, { type: '8-K', sequence: '1' }],
  ['tm2631152d1_ex4-1.htm', { type: 'EX-4.1', sequence: '2' }],
  ['tm2631152d1_ex99-1.htm', { type: 'EX-99.1', sequence: '3' }],
  ['tm2631152d1_ex99-2.htm', { type: 'EX-99.2', sequence: '4' }],
]);
const HEADERS = { documents: DOCUMENTS, submission: {} };

describe('categorizeDocuments — the files SEC adds to every filing', () => {
  it('keeps a graphic primary, an explicitly typed exhibit and a PDF in their roles', () => {
    const entries = [item('cover.gif'), item('ex99.jpg'), item('ex12.pdf')];
    const headers = new Map([
      ['cover.gif', { type: 'GRAPHIC' }],
      ['ex99.jpg', { type: 'EX-99.1' }],
    ]);
    const docs = categorizeDocuments(entries, ACCN, 'cover.gif', headers, false);
    expect(docs.primary).toMatchObject([{ name: 'cover.gif', binary: true }]);
    expect(docs.exhibits).toMatchObject([
      { name: 'ex99.jpg', type: 'EX-99.1', binary: true },
      { name: 'ex12.pdf', type: 'exhibit', binary: true },
    ]);
  });

  it('leaves out the index pages and the zip, and keeps the full submission, labeled', () => {
    const { primary, exhibits, auxiliary } = categorizeDocuments(
      ITEMS,
      ACCN,
      PRIMARY,
      DOCUMENTS,
      false,
    );
    expect(primary.map((d) => d.name)).toEqual([PRIMARY]);
    expect(exhibits.map((d) => d.type)).toEqual(['EX-4.1', 'EX-99.1', 'EX-99.2']);
    expect(auxiliary.map(({ name, type }) => [name, type])).toEqual([
      [`${ACCN}.txt`, 'FULL-SUBMISSION'],
    ]);
  });

  it("keeps a filer's own document named for an index", () => {
    const { auxiliary } = categorizeDocuments(
      [item(PRIMARY), item('sp500-index-fund.htm')],
      ACCN,
      PRIMARY,
      null,
      false,
    );
    expect(auxiliary.map((d) => d.name)).toEqual(['sp500-index-fund.htm']);
  });
});

describe('documentNamed — the file a document value means', () => {
  const named = (requested: string) => documentNamed(requested, ACCN, ITEMS, HEADERS);
  const url = 'https://www.sec.gov/Archives/edgar/data/1018724/000110465926134848';

  it.each([
    ['a listed filename', 'tm2631152d1_ex99-1.htm', 'tm2631152d1_ex99-1.htm'],
    ['a filename in another case', 'TM2631152D1_EX99-1.HTM', 'tm2631152d1_ex99-1.htm'],
    ['the SEC type of one document', 'EX-99.1', 'tm2631152d1_ex99-1.htm'],
    ['a type in lowercase', 'ex-99.2', 'tm2631152d1_ex99-2.htm'],
    ['a type that opens one document type', 'EX-4', 'tm2631152d1_ex4-1.htm'],
    ['the URL of a document', `${url}/tm2631152d1_ex99-2.htm`, 'tm2631152d1_ex99-2.htm'],
    ['a URL to a rendering', `${url}/xslF345X06/form4.xml`, 'xslF345X06/form4.xml'],
  ])('reads %s', (_label, requested, expected) => {
    expect(named(requested)).toBe(expected);
  });

  it.each([
    ['a type two documents open with', 'EX-99'],
    ['a type no document has', 'EX-21'],
    [
      'a URL into another filing',
      'https://www.sec.gov/Archives/edgar/data/1018724/000110465926107526/tm2631152d1_8k.htm',
    ],
  ])('leaves %s as given, so the call fails with the list', (_label, requested) => {
    expect(named(requested)).toBe(requested);
  });
});

/** A real filing's listing, less its images and all but one viewer page. */
const listing = (accession: string) =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/xbrl/${accession}/index.json`, import.meta.url), 'utf8'),
  ).directory.item as Array<ReturnType<typeof item>>;

describe('xbrlInstances', () => {
  it('finds the instance of an inline filing and of an older one, with its labels', () => {
    expect(xbrlInstances(listing('0000320193-26-000026'))).toEqual([
      { name: 'aapl-20260926_htm.xml', bytes: 1_629_539, labels: 'MetaLinks.json' },
    ]);
    expect(xbrlInstances(listing('0000007084-10-000043'))).toEqual([
      { name: 'adm-20100630.xml', bytes: 3_889_598, labels: 'adm-20100630_lab.xml' },
    ]);
  });

  it('puts the largest first, one with no listed size last', () => {
    const files = [
      item('fee_htm.xml', '7215'),
      item('blank_htm.xml'),
      item('s1_htm.xml', '4679204'),
    ];
    expect(xbrlInstances(files)).toEqual([
      { name: 's1_htm.xml', bytes: 4_679_204, labels: undefined },
      { name: 'fee_htm.xml', bytes: 7_215, labels: undefined },
      { name: 'blank_htm.xml', bytes: undefined, labels: undefined },
    ]);
  });

  it('finds none where no .xml has a schema of its own name', () => {
    expect(xbrlInstances([item('form4.xml', '3000'), item('primary_doc.xml')])).toEqual([]);
    expect(xbrlInstances([item('a_lab.xml'), item('a.xsd'), item('defnref.xml')])).toEqual([]);
  });
});

describe('categorizeDocuments — the XBRL files of an older filing', () => {
  const adm = '0000007084-10-000043';
  const files = [...listing(adm), item('Financial_Report.xls', '50'), item('R2.xml', '9')];

  it('leaves them out unless asked, though no header page types them', () => {
    const { auxiliary, exhibits } = categorizeDocuments(files, adm, 'form10k.htm', null, false);
    const names = [...auxiliary, ...exhibits].map(({ name }) => name);
    expect(names).toContain(`${adm}.txt`);
    expect(names.filter((name) => /\.(?:xml|xls|xsd)$/.test(name))).toEqual([]);
  });

  it('lists and types them when asked', () => {
    const { xbrl = [] } = categorizeDocuments(files, adm, 'form10k.htm', null, true);
    expect(Object.fromEntries(xbrl.map(({ name, type }) => [name, type]))).toMatchObject({
      'adm-20100630.xml': 'XBRL-INSTANCE',
      'R2.xml': 'XBRL-VIEWER',
      'defnref.xml': 'XBRL-VIEWER-ASSET',
      'Financial_Report.xls': 'FINANCIAL-REPORT',
    });
  });

  it("keeps a filer's own XML document", () => {
    const own = [item(PRIMARY), item('exh102.xml', '900'), item('R2D2.xml', '9'), item('x.xsd')];
    const { auxiliary } = categorizeDocuments(own, ACCN, PRIMARY, null, false);
    expect(auxiliary.map(({ name }) => name)).toEqual(['exh102.xml', 'R2D2.xml']);
  });

  it('never takes one for the primary document of a filing in plain text', () => {
    const records = {
      headers: null,
      submissions: { filings: { recent: { accessionNumber: [], primaryDocument: [] } } },
    } as unknown as Parameters<typeof findPrimaryDocument>[2];
    const plain = [
      item('x-1.xml', '900000'),
      item('x-1.xsd'),
      item('R2.xml', '9'),
      item('10k.txt', '5'),
    ];
    expect(findPrimaryDocument(plain, ACCN, records)).toBe('10k.txt');
  });
});
