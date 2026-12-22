/**
 * @fileoverview The fails-to-deliver parser and symbol spelling (#329), over rows cut from SEC's
 * September 2026 files. Each file is zipped here as SEC serves it.
 * @module tests/services/edgar/fails-to-deliver
 */

import { readFileSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { failsSymbol, mergeFailsFiles, parseFailsFile } from '@/services/edgar/fails-to-deliver.js';

const zipped = (text: string) => zipSync({ 'cnsfails.txt': strToU8(text) });
const half = (name: string) =>
  parseFailsFile(
    zipped(
      readFileSync(
        new URL(`../../fixtures/fails-to-deliver/cnsfails${name}.txt`, import.meta.url),
        'utf8',
      ),
    ),
  );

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
    expect(parseFailsFile(zipped([HEADER, ...rows].join('\n'))).get('GOSS')?.cusip).toBe(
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
    expect(parseFailsFile(zipped(`${HEADER}\r\n${row}\r\n`)).get('PG')?.settled).toBe('2026-09-28');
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

describe('mergeFailsFiles', () => {
  it('takes the newest row whichever file holds it', () => {
    const halves = [half('202609a'), half('202609b')];
    for (const files of [halves, halves.toReversed()]) {
      const merged = mergeFailsFiles(files);
      expect(merged.get('PG')?.settled).toBe('2026-09-28');
      expect(merged.get('GOSS')?.cusip).toBe('38341P201');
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
