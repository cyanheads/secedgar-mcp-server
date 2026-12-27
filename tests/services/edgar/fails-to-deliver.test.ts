/**
 * @fileoverview The fails-to-deliver parser and symbol spelling (#329), over rows cut from SEC's
 * September 2026 files. Each file is zipped here as SEC serves it.
 * @module tests/services/edgar/fails-to-deliver
 */

import { readFileSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  failsSymbol,
  listedSpellings,
  mergeFailsFiles,
  parseFailsFile,
  parseFailsLinks,
  tickerIn,
} from '@/services/edgar/fails-to-deliver.js';

const zipped = (text: string) => zipSync({ 'cnsfails.txt': strToU8(text) });
const rowsIn = (name: string) =>
  parseFailsFile(
    zipped(
      readFileSync(
        new URL(`../../fixtures/fails-to-deliver/cnsfails${name}.txt`, import.meta.url),
        'utf8',
      ),
    ),
  );
const half = (name: string) => rowsIn(name).securities;

const HEADER = 'SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE';

describe('parseFailsFile', () => {
  it('keeps each symbol’s newest row', () => {
    expect(half('202609a').get('PG')).toEqual({
      cusip: '742718109',
      description: 'PROCTER & GAMBLE;COM NPV',
      settled: '2026-09-14',
    });
  });

  // Gossamer Bio's reverse split: 38341P102 on 2026-09-01, 38341P201 by 2026-09-14.
  it('takes the newer CUSIP of a symbol that changed its own', () => {
    expect(half('202609a').get('GOSS')?.cusip).toBe('38341P201');
  });

  it('does not depend on the order of the rows', () => {
    const rows = [
      '20260914|38341P201|GOSS|6311|GOSSAMER BIO INC COM NEW|10.73',
      '20260901|38341P102|GOSS|25701|GOSSAMER BIO INC COM (DE)|0.17',
    ];
    expect(parseFailsFile(zipped([HEADER, ...rows].join('\n'))).securities.get('GOSS')?.cusip).toBe(
      '38341P201',
    );
  });

  it('reads a description holding a lone quote, and the rows after it', () => {
    const securities = half('202609a');
    expect(securities.get('WPC')).toMatchObject({
      cusip: '92936U109',
      description: 'W.P. CAREY INC " REIT" COM',
    });
    expect(securities.get('GOLD')?.cusip).toBe('00181T107');
  });

  it('passes over the header, the trailers, and a row without a symbol', () => {
    const securities = half('202609b');
    expect(securities.has('')).toBe(false);
    expect(securities.has('SYMBOL')).toBe(false);
    expect([...securities.values()].every(({ cusip }) => /^[0-9A-Z]{9}$/.test(cusip))).toBe(true);
  });

  it('keeps the changeover-day spelling apart from the ticker', () => {
    expect(half('202609b').get('JAGXZZZZ')?.cusip).toBe('47010C854');
    expect(half('202609b').has('JAGX')).toBe(false);
  });

  it('reads CRLF line ends', () => {
    const row = '20260928|742718109|PG|28|PROCTER & GAMBLE;COM NPV|146.23';
    expect(parseFailsFile(zipped(`${HEADER}\r\n${row}\r\n`)).securities.get('PG')?.settled).toBe(
      '2026-09-28',
    );
  });

  const whole = zipped(`${HEADER}\n20260928|742718109|PG|28|PROCTER & GAMBLE;COM NPV|146.23\n`);
  it.each<[string, Uint8Array]>([
    ['an HTML page', strToU8('<!DOCTYPE html><html><body>Page unavailable</body></html>')],
    ['no bytes', new Uint8Array(0)],
    ['a zip cut short', whole.slice(0, whole.length - 10)],
    ['a zip of no files', zipSync({})],
    ['a zip of another file', zipped('CIK|Company Name|Form Type\n')],
    [
      'columns in another order',
      zipped('SETTLEMENT DATE|SYMBOL|CUSIP|QUANTITY (FAILS)|DESCRIPTION|PRICE\n'),
    ],
  ])('throws on %s', (_label, bytes) => {
    expect(() => parseFailsFile(bytes)).toThrow();
  });
});

describe('parseFailsFile — the symbol of each CUSIP (#373)', () => {
  const symbolsOf = (...rows: string[]) =>
    parseFailsFile(zipped([HEADER, ...rows.map((row) => `${row}|1|X|1`)].join('\n'))).symbols;

  // Gossamer Bio's reverse split again: the symbol map has GOSS on the new CUSIP alone.
  it('keeps the symbol of a CUSIP it has since moved from', () => {
    expect(rowsIn('202609a').symbols.get('38341P102')?.symbol).toBe('GOSS');
    expect(rowsIn('202609a').symbols.get('38341P201')?.symbol).toBe('GOSS');
  });

  it.each<[string, string[], string]>([
    // Honeywell's reverse split, June 2026: a payment code, a placeholder, then the ticker.
    [
      'the newest ticker',
      ['20260616|438516205|6205REGWAY', '20260617|438516205|HONXXXX', '20260630|438516205|HON'],
      'HON',
    ],
    ['a rename', ['20260810|42330P107|HLX', '20260914|42330P107|HOS'], 'HOS'],
    // ExxonMobil's change of CUSIP, July 2026: the retired one is a placeholder on the later day.
    [
      'a ticker over a later placeholder',
      ['20260702|30231G102|XOM', '20260714|30231G102|XOMXXXX'],
      'XOM',
    ],
    [
      'a ticker over an earlier placeholder',
      ['20260702|30233Q108|XOMZZZZ', '20260706|30233Q108|XOM'],
      'XOM',
    ],
    [
      'the newer of two placeholders',
      ['20260702|30233Q108|XOMXXXX', '20260706|30233Q108|XOMZZZZ'],
      'XOMZZZZ',
    ],
  ])('takes %s, in either order of rows', (_label, rows, symbol) => {
    const [, cusip = ''] = (rows[0] as string).split('|');
    expect(symbolsOf(...rows).get(cusip)?.symbol).toBe(symbol);
    expect(symbolsOf(...rows.toReversed()).get(cusip)?.symbol).toBe(symbol);
  });

  // Every form SEC's files for 2019-12, 2020-03, and 2026-06 to 2026-11 hold.
  it.each([
    'T015RTSPYMNT',
    '3118REORGPAY',
    'C101REORGPYMT',
    'E113PS',
    'T020RGTPMT',
    'Y129CNSPAYMENT',
    'C847PAIROFF',
    '5101SPINOFF',
    'W103DIVDPYMNT',
  ])('takes no payment code (%s) for a ticker', (code) => {
    expect(symbolsOf(`20260717|G59RGT020|${code}`).size).toBe(0);
  });
});

describe('tickerIn', () => {
  it.each([
    ['XOMZZZZ', 'XOM'],
    ['XOMXXXX', 'XOM'],
    // Jianzhi Education (JZ), and a ticker that itself ends in X.
    ['JZZZZZ', 'JZ'],
    ['PAYXXXXX', 'PAYX'],
    // Listed funds whose symbols only look like one.
    ['XXX', 'XXX'],
    ['XXXX', 'XXXX'],
    ['PAYX', 'PAYX'],
    ['ANYYY', 'ANYYY'],
  ])('%s → %s', (symbol, ticker) => {
    expect(tickerIn(symbol)).toBe(ticker);
  });
});

describe('listedSpellings', () => {
  const listed = (...tickers: string[]) => new Map(tickers.map((ticker) => [ticker, null]));

  it('gives the listed spelling of each symbol the files write another way', () => {
    expect([
      ...listedSpellings(listed('AAPL', 'BRK-B', 'BAC-PE', 'DCOM-P', 'NPWR-WT', 'AAC-UN')),
    ]).toEqual([
      ['BRKB', 'BRK-B'],
      ['BACPRE', 'BAC-PE'],
      ['DCOMPR', 'DCOM-P'],
      ['NPWRWS', 'NPWR-WT'],
    ]);
  });

  it('leaves a symbol that is itself listed, and one two tickers are written as', () => {
    // ARE-C is a preferred of Alexandria, AREC another company.
    expect(listedSpellings(listed('ARE-C', 'AREC')).size).toBe(0);
    // A class of XPR and a preferred of X, if both were listed.
    expect(listedSpellings(listed('XPR-A', 'X-PA', 'BRK-B'))).toEqual(new Map([['BRKB', 'BRK-B']]));
  });
});

describe('parseFailsLinks', () => {
  /** Links as SEC's page writes them. */
  const link = (href: string) =>
    `<td>  <a href="${href}" download>May 2026, second half</a></td>\n`;

  it('reads each half-month’s address from the four directories, second names included', () => {
    const links = parseFailsLinks(
      [
        '/files/data/fails-deliver-data/cnsfails202611b.zip',
        '/files/data/other/fails-deliver-data/cnsfails202605b.zip',
        '/files/data/other/fails-deliver-data/cnsfails202308b_0.zip',
        '/files/node/add/data_distribution/cnsfails202003b.zip',
        '/files/data/frequently-requested-foia-document-fails-deliver-data/cnsfails201703b.zip',
        'https://www.sec.gov/files/data/fails-deliver-data/cnsfails201910a_0.zip',
      ]
        .map(link)
        .join(''),
    );
    expect(Object.fromEntries(links)).toEqual({
      '202611b': 'https://www.sec.gov/files/data/fails-deliver-data/cnsfails202611b.zip',
      '202605b': 'https://www.sec.gov/files/data/other/fails-deliver-data/cnsfails202605b.zip',
      '202308b': 'https://www.sec.gov/files/data/other/fails-deliver-data/cnsfails202308b_0.zip',
      '202003b': 'https://www.sec.gov/files/node/add/data_distribution/cnsfails202003b.zip',
      '201703b':
        'https://www.sec.gov/files/data/frequently-requested-foia-document-fails-deliver-data/cnsfails201703b.zip',
      '201910a': 'https://www.sec.gov/files/data/fails-deliver-data/cnsfails201910a_0.zip',
    });
  });

  it('passes over the quarterly files before July 2009, other links, and other hosts', () => {
    const links = parseFailsLinks(
      [
        '/files/data/fails-deliver-data/cnsfails202611b.zip',
        '/files/data/fails-deliver-data/cnsp_sec_fails_2004q1.zip',
        '/data-research/sec-markets-data/fails-deliver-data',
        'https://example.com/files/data/fails-deliver-data/cnsfails202611a.zip',
        '//example.com/cnsfails202610b.zip',
      ]
        .map(link)
        .join(''),
    );
    expect([...links.keys()]).toEqual(['202611b']);
  });

  it.each(['', '<html><body>Page unavailable</body></html>', link('/files/cnsfails2026.zip')])(
    'throws on a page linking none (%#)',
    (html) => {
      expect(() => parseFailsLinks(html)).toThrow('links no fails-to-deliver file');
    },
  );
});

describe('mergeFailsFiles', () => {
  it('takes the newest row whichever file holds it', () => {
    const halves = [rowsIn('202609a'), rowsIn('202609b')];
    for (const files of [halves, halves.toReversed()]) {
      const merged = mergeFailsFiles(files);
      expect(merged.securities.get('PG')?.settled).toBe('2026-09-28');
      expect(merged.securities.get('GOSS')?.cusip).toBe('38341P201');
      expect(merged.symbols.get('38341P102')).toEqual({ settled: '2026-09-01', symbol: 'GOSS' });
    }
  });
});

describe('failsSymbol', () => {
  it.each([
    ['PG', 'PG'],
    ['BCPC', 'BCPC'],
    // A class.
    ['BRK-B', 'BRKB'],
    ['CIG-C', 'CIGC'],
    ['MKC-V', 'MKCV'],
    // A preferred, with a series letter or none.
    ['BAC-PE', 'BACPRE'],
    ['T-PC', 'TPRC'],
    ['BC-PC', 'BCPRC'],
    ['DCOM-P', 'DCOMPR'],
    // A warrant.
    ['NPWR-WT', 'NPWRWS'],
    // A unit, a right, and a second warrant series: no spelling known to be right.
    ['AAC-UN', undefined],
    ['CELG-RI', undefined],
    ['NE-WTA', undefined],
  ])('%s → %s', (ticker, symbol) => {
    expect(failsSymbol(ticker)).toBe(symbol);
  });
});
