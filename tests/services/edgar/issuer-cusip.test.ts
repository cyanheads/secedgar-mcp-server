/**
 * @fileoverview Which of an issuer's tickers is looked up for a past month, and whose CUSIP the
 * month's files give (#329). Tickers move between companies, so each case pairs the listings
 * with the former-ticker record: real rows of `company_tickers.json` and of
 * `data/former-tickers.json` unless a case says it is made up.
 * @module tests/services/edgar/issuer-cusip
 */

import { describe, expect, it } from 'vitest';
import type { FailsMonth } from '@/services/edgar/fails-to-deliver.js';
import { buildFormerTickerIndex, type FormerTickerRow } from '@/services/edgar/former-tickers.js';
import { cusipQuery, type IssuerListings, lookUpCusip } from '@/services/edgar/issuer-cusip.js';
import type { CikMatch } from '@/services/edgar/types.js';

const GOLD_COM = { cik: '0001591588', name: 'Gold.com, Inc.', ticker: 'GOLD' };
const BARRICK = { cik: '0000756894', name: 'BARRICK MINING CORP', ticker: 'B' };
const SUPERNUS = { cik: '0001625297', name: 'Supernus, Inc.', ticker: 'SUPN' };
const NAVIENT = { cik: '0002152623', name: 'Navient Holdings, Inc.', ticker: 'NAVI' };
const GOOGL = { cik: '0001652044', name: 'Alphabet Inc.', ticker: 'GOOGL' };
const GOOG = { ...GOOGL, ticker: 'GOOG' };
const CFG = { cik: '0000759944', name: 'CITIZENS FINANCIAL GROUP INC/RI', ticker: 'CFG' };
const CFG_PH = { ...CFG, ticker: 'CFG-PH' };
const AAC_UN = { cik: '0002128115', name: 'Ares Acquisition Corp III', ticker: 'AAC-UN' };
const ARE = { cik: '0001035443', name: 'ALEXANDRIA REAL ESTATE EQUITIES, INC.', ticker: 'ARE' };
const AREC = { cik: '0001590715', name: 'American Resources Corp', ticker: 'AREC' };

const LISTED: Array<Required<Pick<CikMatch, 'cik' | 'name' | 'ticker'>>> = [
  GOLD_COM,
  BARRICK,
  SUPERNUS,
  NAVIENT,
  GOOGL,
  GOOG,
  CFG,
  CFG_PH,
  AAC_UN,
  ARE,
  AREC,
];

const FORMER: FormerTickerRow[] = [
  ['AMRK', '0001591588', '2025-12', 'A-Mark Precious Metals, Inc.'],
  ['GOLD', '0000756894', '2025-04', 'BARRICK GOLD CORP'],
  ['GOLD', '0001175580', '2019-07', 'Randgold Resources Limited'],
  ['SUPN', '0001356576', '2026-11', 'SUPERNUS PHARMACEUTICALS, INC.'],
  ['NAVI', '0001593538', '2026-10', 'NAVIENT CORP'],
  ['TWTR', '0001418091', '2023-02', 'TWITTER, INC.'],
  ['ARE-C', '0001035443', '2020-05', 'ALEXANDRIA REAL ESTATE EQUITIES, INC.'],
  // Made up: only the captures' months matter, which date the record.
  ['ZZA', '0000000001', '2025-08', 'A'],
  ['ZZB', '0000000001', '2026-09', 'B'],
];

const listings: IssuerListings = {
  allEntries: [...LISTED, { cik: GOLD_COM.cik, name: 'a-mark precious metals, inc.' }],
  byCik: new Map(LISTED.toReversed().map((entry) => [entry.cik, entry])),
  byTicker: new Map(LISTED.map((entry) => [entry.ticker, entry])),
  formerTickers: buildFormerTickerIndex(FORMER),
};

const primaryOf = (input: string, match: CikMatch, month: string) =>
  cusipQuery(input, match, month, listings).primary;

describe('cusipQuery — a typed ticker', () => {
  it.each(['GOOG', 'goog', ' GOOG '])('%s is looked up as itself, naming no other', (input) => {
    expect(cusipQuery(input, GOOG, '2026-09', listings)).toEqual({
      others: [],
      primary: { symbol: 'GOOG', ticker: 'GOOG' },
    });
  });

  it('carries the company that held it past the month', () => {
    expect(primaryOf('SUPN', SUPERNUS, '2026-09')).toEqual({
      holder: {
        cik: '0001356576',
        month: '2026-11',
        title: 'SUPERNUS PHARMACEUTICALS, INC.',
      },
      symbol: 'SUPN',
      ticker: 'SUPN',
    });
  });

  it.each([
    // Randgold held GOLD before Barrick did.
    ['2025-03', '0000756894'],
    ['2018-12', '0001175580'],
    // Barrick was last listed under it in 2025-04.
    ['2025-06', undefined],
    ['2026-09', undefined],
  ])('GOLD in %s was held by %s', (month, cik) => {
    const primary = primaryOf('GOLD', GOLD_COM, month);
    expect('holder' in primary ? primary.holder?.cik : undefined).toBe(cik);
  });

  it('names no holder for the month of the last capture listing it, when it may have moved', () => {
    expect(primaryOf('GOLD', GOLD_COM, '2025-04')).toEqual({ symbol: 'GOLD', ticker: 'GOLD' });
  });

  it('looks up a former ticker while the issuer still held it, then the current one', () => {
    const match = { ...GOLD_COM, reading: 'AMRK read as a former ticker of Gold.com, Inc.' };
    expect(primaryOf('AMRK', match, '2025-09')).toEqual({ symbol: 'AMRK', ticker: 'AMRK' });
    expect(primaryOf('AMRK', match, '2026-09')).toEqual({ symbol: 'GOLD', ticker: 'GOLD' });
  });

  it('looks up the former ticker of a company listed no more', () => {
    const match = { cik: '0001418091', name: 'TWITTER, INC.', reading: 'TWTR read as …' };
    expect(primaryOf('TWTR', match, '2022-06')).toEqual({ symbol: 'TWTR', ticker: 'TWTR' });
    expect(primaryOf('TWTR', match, '2026-09')).toEqual({ reason: 'no_ticker' });
  });

  it('looks up the listing a spelling was read as, not the company’s common stock', () => {
    const match = { ...CFG_PH, reading: 'CFGPH read as CFG-PH' };
    expect(cusipQuery('CFGPH', match, '2026-09', listings)).toEqual({
      others: [],
      primary: { symbol: 'CFGPRH', ticker: 'CFG-PH' },
    });
  });

  it.each<[string, string, CikMatch, string]>([
    ['a unit', 'AAC-UN', AAC_UN, '2026-09'],
    // Without its hyphen ARE-C is American Resources' own ticker.
    [
      'a class spelled like another company’s ticker',
      'ARE-C',
      { ...ARE, reading: 'ARE-C read as a former ticker' },
      '2020-03',
    ],
  ])('looks up nothing for %s', (_label, input, match, month) => {
    expect(primaryOf(input, match, month)).toEqual({ reason: 'unknown_spelling', ticker: input });
  });
});

describe('cusipQuery — a name or CIK', () => {
  it('looks up the preferred ticker, whichever class the name matched, with the others beside it', () => {
    for (const match of [GOOGL, GOOG]) {
      expect(cusipQuery('Alphabet', match, '2026-09', listings)).toEqual({
        others: [{ symbol: 'GOOG', ticker: 'GOOG' }],
        primary: { symbol: 'GOOGL', ticker: 'GOOGL' },
      });
    }
  });

  it.each([
    ['moved after the month', SUPERNUS, '2026-09', '0001356576'],
    ['may have moved within the month', GOLD_COM, '2025-04', '0000756894'],
    ['belongs to a successor', NAVIENT, '2026-09', '0001593538'],
  ])('looks up nothing under a ticker that %s', (_label, match, month, cik) => {
    expect(primaryOf(match.name, match, month)).toMatchObject({
      reason: 'other_holder',
      holder: { cik },
      ticker: match.ticker,
    });
  });

  // No capture between 2025-08 and 2025-12: a holder last listed in 2025-08 may have held the
  // symbol that September.
  it('counts a holder last listed in the newest capture before the month', () => {
    const record: FormerTickerRow[] = [...FORMER, ['GOOG', '0000000002', '2025-08', 'MADE UP']];
    const withGap = { ...listings, formerTickers: buildFormerTickerIndex(record) };
    expect(cusipQuery('Alphabet', GOOGL, '2025-09', withGap).others).toEqual([]);
    expect(cusipQuery('Alphabet', GOOGL, '2025-12', withGap).others).toHaveLength(1);
  });

  it('looks up a former name’s company by its current ticker', () => {
    const match = { cik: GOLD_COM.cik, name: 'a-mark precious metals, inc.' };
    expect(primaryOf('A-Mark Precious Metals, Inc.', match, '2026-09')).toEqual({
      symbol: 'GOLD',
      ticker: 'GOLD',
    });
  });

  it('has nothing to look up for a company without a ticker', () => {
    expect(cusipQuery('9999999999', { cik: '9999999999' }, '2026-09', listings)).toEqual({
      others: [],
      primary: { reason: 'no_ticker' },
    });
  });
});

describe('lookUpCusip', () => {
  const PG = { cusip: '742718109', description: 'PROCTER & GAMBLE;COM NPV', settled: '2026-09-28' };
  const month = (files: FailsMonth['files']): FailsMonth => ({
    files,
    securities: new Map([['PG', PG]]),
  });
  const wanted = (symbol: string) => ({ others: [], primary: { symbol, ticker: symbol } });

  it('answers a listed symbol whatever became of the other file', () => {
    for (const other of ['read', 'absent', 'unread'] as const) {
      expect(lookUpCusip(wanted('PG'), month(['read', other]))).toEqual({
        kind: 'mapped',
        others: [],
        security: PG,
        ticker: 'PG',
      });
    }
  });

  it.each<[FailsMonth['files'], object]>([
    [['read', 'read'], { reason: 'not_listed', filesRead: 2, ticker: 'CMI' }],
    [['read', 'absent'], { reason: 'not_listed', filesRead: 1, ticker: 'CMI' }],
    [['absent', 'absent'], { reason: 'no_files' }],
    [['read', 'unread'], { reason: 'unread' }],
    [['absent', 'unread'], { reason: 'unread' }],
    [['unread', 'unread'], { reason: 'unread' }],
  ])('says why an unlisted symbol has none when the files were %j', (files, miss) => {
    expect(lookUpCusip(wanted('CMI'), month(files))).toEqual({
      kind: 'unmapped',
      miss,
      others: [],
    });
  });

  it('names the other securities found, for a miss too', () => {
    const query = {
      others: [
        { symbol: 'PG', ticker: 'PG' },
        { symbol: 'PGX', ticker: 'PGX' },
      ],
      primary: { reason: 'no_ticker' } as const,
    };
    expect(lookUpCusip(query, month(['read', 'read'])).others).toEqual([
      { cusip: '742718109', ticker: 'PG' },
    ]);
  });

  // SEC's ticker file listed defunct companies through its May 2020 capture, so a symbol's
  // holder there may have lost it years before. Descriptions as SEC filed them for 2017-06.
  it.each([
    ['Techteam Global Inc', '2019-07', 'ATLASSIAN CORP PLC CLA (GBR)', false],
    ['Keystone Automotive Industries Inc', '2019-07', 'KEYSIGHT TECHNOLOGIES INC COM', false],
    ['INTERCALLNET INC', '2020-05', 'ISHARES', false],
    ['Randgold Resources Limited', '2019-07', 'RANDGOLD RESOURCES;ADS EACH RE', true],
    ["Angie's List, Inc.", '2019-07', 'ANGIES LIST INC COM STK (DE)', true],
    ['L-3 Communications Holdings Inc.', '2019-07', 'L3 TECHNOLOGIES, INC.', true],
    // Listed past that capture: a renamed company held its symbol under its older name.
    ['MAGNITE, INC.', '2022-01', 'RUBICON PROJECT INC COM STK (D', true],
  ])('credits %s, listed to %s, with "%s": %s', (title, listedTo, description, credited) => {
    const holder = { cik: '0000000009', month: listedTo, title };
    const security = { cusip: 'G06242104', description, settled: '2017-06-27' };
    const lookup = lookUpCusip(
      { others: [], primary: { symbol: 'TEAM', ticker: 'TEAM', holder } },
      { files: ['read', 'read'], securities: new Map([['TEAM', security]]) },
    );
    expect(lookup).toEqual({
      kind: 'mapped',
      others: [],
      security,
      ticker: 'TEAM',
      ...(credited && { holder }),
    });
  });
});
