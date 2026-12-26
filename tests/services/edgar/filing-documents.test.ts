/**
 * @fileoverview Tests for the document catalog of a filing: which archive files it leaves out, and
 * which listed file a caller's `document` means.
 * @module tests/services/edgar/filing-documents
 */

import { describe, expect, it } from 'vitest';
import { categorizeDocuments, documentNamed } from '@/services/edgar/filing-documents.js';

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
