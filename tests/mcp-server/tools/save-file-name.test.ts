/**
 * @fileoverview The name a saved document takes: which of a caller's names are refused and by which
 *   rule, the extension added, and the default built from SEC's own name, which never leaves the
 *   save folder.
 * @module tests/mcp-server/tools/save-file-name
 */

import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fileNameProblem, isTooLong, saveFileName } from '@/mcp-server/tools/save-file-name.js';

const ACCN = '0001024478-26-000095';

describe('fileNameProblem', () => {
  it.each([
    'Rockwell 2025 annual report',
    'rockwell.PDF',
    'v1.2 final',
    'Q3 10-Q (draft) & notes',
    "Moody's [2025] `final`",
    'données été',
    '年报 2025',
    '⭐️ favourites',
    '#1, exhibit 99.1',
    '100% owned',
    '-rf',
    '~',
    '$HOME',
    // Near a device name, and not one.
    'COM10',
    'console',
    'auxiliary',
    'con-2025.pdf',
  ])('takes %j', (name) => {
    expect(fileNameProblem(name)).toBeUndefined();
  });

  it.each([
    ['a slash or backslash', ['a/b', 'a\\b', '../x', '/etc/passwd', 'C:\\x.pdf', '~/x', '/']],
    ['two dots in a row', ['..', 'a..b', 'x..']],
    ['which Windows does not allow', ['C:x', 'a|b', 'a?b', 'a*b', 'a"b', '<x>']],
    [
      'a control or invisible character',
      [
        ...['a\0b', 'a\nb', 'a\tb', 'a\x7Fb', 'a\u0085b'],
        // Right-to-left override, zero width space, byte order mark, line separator, Hangul filler.
        ...['annual\u202Efdp', 'a\u200Bb', 'a\uFEFFb', 'a\u2028b', 'a\u3164b'],
        // Half of a surrogate pair, which no file system stores as sent.
        'a\uD83Db',
      ],
    ],
    ['starts with a dot', ['.', '.hidden', '.pdf']],
    ['ends with a dot', ['x.']],
    [
      'is a device name on Windows',
      ['CON', 'con.pdf', 'NUL.txt', 'aux', 'com1', 'lpt9.pdf', 'COM¹.pdf', 'con .pdf', 'CONIN$'],
    ],
  ])('refuses a name that %s', (rule, names) => {
    for (const name of names) expect(fileNameProblem(name), JSON.stringify(name)).toContain(rule);
  });
});

describe('saveFileName with a name from the caller', () => {
  it.each([
    ['Rockwell 2025', 'rok.pdf', 'Rockwell 2025.pdf'],
    ['rockwell.PDF', 'rok.pdf', 'rockwell.PDF'],
    ['rok.txt', 'rok.pdf', 'rok.txt.pdf'],
    ['v1.2 final', 'a10-k.htm', 'v1.2 final.htm'],
    // Two spellings of one kind of file.
    ['report.html', 'a10-k.htm', 'report.html'],
    ['chart.JPEG', 'g1.jpg', 'chart.JPEG'],
    ['report.htm', 'g1.jpg', 'report.htm.jpg'],
    // SEC's rendering is HTML, whatever its path ends in.
    ['form 4', 'xslF345X06/form4.xml', 'form 4.html'],
    ['form4.xml', 'xslF345X06/form4.xml', 'form4.xml.html'],
    ['form4.xml', 'form4.xml', 'form4.xml'],
    ['submission', `${ACCN}.txt`, 'submission.txt'],
    ['no extension', 'README', 'no extension'],
  ])('names %j for %s %j', (filename, document, saved) => {
    expect(saveFileName(ACCN, document, filename)).toBe(saved);
  });
});

describe('saveFileName without one', () => {
  it.each([
    ['rok016157-arsa.pdf', `${ACCN}_rok016157-arsa.pdf`],
    ['0001.txt', `${ACCN}_0001.txt`],
    [`${ACCN}.txt`, `${ACCN}.txt`],
    [`${ACCN}-0001.txt`, `${ACCN}-0001.txt`],
    ['xslF345X06/form4.xml', `${ACCN}_form4.html`],
    ['form4.xml', `${ACCN}_form4.xml`],
    ['R2.htm', `${ACCN}_R2.htm`],
    ['Financial_Report.xlsx', `${ACCN}_Financial_Report.xlsx`],
  ])('saves %s as %s', (document, saved) => {
    expect(saveFileName(ACCN, document, undefined)).toBe(saved);
  });

  it.each([
    '../../etc/passwd',
    '/etc/passwd',
    '..\\..\\x.pdf',
    'xslF345X06/../../x.xml',
    'xslA/xslB/x.xml',
    '..',
    '.',
    '',
    'a\0b.pdf',
    'a\nb.pdf',
    `${ACCN}/../../x.txt`,
    'a b:c*.pdf',
  ])('keeps the document name %j inside the folder', (document) => {
    for (const name of [
      saveFileName(ACCN, document, undefined),
      saveFileName(ACCN, document, 'mine'),
    ]) {
      expect(basename(name)).toBe(name);
      expect(name).toMatch(/^[\p{L}\p{N}._-]+$/u);
      expect(join('/save', name)).toBe(`/save/${name}`);
    }
  });
});

describe('isTooLong', () => {
  it('counts UTF-8 bytes, with 255 the most', () => {
    expect(isTooLong(`${'n'.repeat(251)}.pdf`)).toBe(false);
    expect(isTooLong(`${'n'.repeat(252)}.pdf`)).toBe(true);
    expect(isTooLong(`${'é'.repeat(125)}x.pdf`)).toBe(false);
    expect(isTooLong(`${'é'.repeat(126)}.pdf`)).toBe(true);
    expect(isTooLong(`${'😀'.repeat(62)}abc.pdf`)).toBe(false);
    expect(isTooLong(`${'😀'.repeat(63)}.pdf`)).toBe(true);
  });
});
