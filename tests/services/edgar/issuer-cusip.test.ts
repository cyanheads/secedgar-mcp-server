/**
 * @fileoverview Which of an issuer's tickers are looked up for a past month, what the month's
 * files list them as (#329), and which companies SEC's description of a security names. Tickers
 * move between companies, so each case pairs the listings with the former-ticker record: real rows
 * of `company_tickers.json` and of `data/former-tickers.json` unless a case says it is made up.
 * Whose security a row is gets decided in `cusip-issuer.ts`, and tested in its own file.
 * @module tests/services/edgar/issuer-cusip
 */

import { describe, expect, it } from 'vitest';
import type { FailsMonth } from '@/services/edgar/fails-to-deliver.js';
import { buildFormerTickerIndex, type FormerTickerRow } from '@/services/edgar/former-tickers.js';
import {
  type CusipQuery,
  cusipQuery,
  type IssuerListings,
  isDescribed,
  isOpenedByAnother,
  lookUpCusip,
  readsFails,
} from '@/services/edgar/issuer-cusip.js';
import type { CikMatch } from '@/services/edgar/types.js';

const GOLD_COM = { cik: '0001591588', name: 'Gold.com, Inc.', ticker: 'GOLD' };
const BARRICK = { cik: '0000756894', name: 'BARRICK MINING CORP', ticker: 'B' };
const SUPERNUS = { cik: '0001625297', name: 'Supernus, Inc.', ticker: 'SUPN' };
const GOOGL = { cik: '0001652044', name: 'Alphabet Inc.', ticker: 'GOOGL' };
const GOOG = { ...GOOGL, ticker: 'GOOG' };
const CFG = { cik: '0000759944', name: 'CITIZENS FINANCIAL GROUP INC/RI', ticker: 'CFG' };
const CFG_PH = { ...CFG, ticker: 'CFG-PH' };
const AAC_UN = { cik: '0002128115', name: 'Ares Acquisition Corp III', ticker: 'AAC-UN' };
const ARE = { cik: '0001035443', name: 'ALEXANDRIA REAL ESTATE EQUITIES, INC.', ticker: 'ARE' };
const AREC = { cik: '0001590715', name: 'American Resources Corp', ticker: 'AREC' };
const NXH = { cik: '0001130713', name: 'NEIGHBORHOOD INTELLIGENCE, INC.', ticker: 'NXH' };
const JACOBS = { cik: '0000052988', name: 'JACOBS SOLUTIONS INC.', ticker: 'J' };
const TERRAVOLT = { cik: '0001174891', name: 'TerraVolt Holdings, Inc.', ticker: 'TVLT' };
const ALT5 = { cik: '0000862861', name: 'ALT5 Sigma Corp', ticker: 'AIFC' };
const TWITTER = { cik: '0001418091', name: 'TWITTER, INC.', reading: 'TWTR read as …' };

const LISTED = [
  GOLD_COM,
  BARRICK,
  SUPERNUS,
  GOOGL,
  GOOG,
  CFG,
  CFG_PH,
  AAC_UN,
  ARE,
  AREC,
  NXH,
  JACOBS,
  TERRAVOLT,
  ALT5,
];

const FORMER: FormerTickerRow[] = [
  ['AMRK', '0001591588', '2025-12', 'A-Mark Precious Metals, Inc.'],
  ['GOLD', '0000756894', '2025-04', 'BARRICK GOLD CORP'],
  ['GOLD', '0001175580', '2019-07', 'Randgold Resources Limited'],
  ['SUPN', '0001356576', '2026-11', 'SUPERNUS PHARMACEUTICALS, INC.'],
  ['TWTR', '0001418091', '2023-02', 'TWITTER, INC.'],
  ['ARE-C', '0001035443', '2020-05', 'ALEXANDRIA REAL ESTATE EQUITIES, INC.'],
  ['BBBY', '0001130713', '2026-09', 'NEIGHBORHOOD INTELLIGENCE, INC.'],
  ['BBBY', '0000886158', '2023-05', 'BED BATH & BEYOND INC'],
  ['BBBYW', '0001130713', '2026-10', 'NEIGHBORHOOD INTELLIGENCE, INC.'],
  ['BYON', '0001130713', '2025-08', 'BEYOND, INC.'],
  ['OSTBP', '0001130713', '2022-03', 'OVERSTOCK.COM, INC'],
  ['OSTK', '0001130713', '2023-11', 'OVERSTOCK.COM, INC'],
  ['OSTKO', '0001130713', '2022-07', 'OVERSTOCK.COM, INC'],
  ['LM', '0000704051', '2021-01', 'LEGG MASON, INC.'],
  ['LMHA', '0000704051', '2022-01', 'LEGG MASON, INC.'],
  ['JEC', '0000052988', '2020-10', 'JACOBS ENGINEERING GROUP INC /DE/'],
  ['LMHB', '0000704051', '2022-01', 'LEGG MASON, INC.'],
  // Made up, beside Jacobs' real JEC: a warrant, a class, and a ticker unlike the one of now.
  ['JAAAW', '0000052988', '2020-10', 'JACOBS ENGINEERING GROUP INC /DE/'],
  ['J-WT', '0000052988', '2020-10', 'JACOBS ENGINEERING GROUP INC /DE/'],
  ['CH', '0000052988', '2020-10', 'JACOBS ENGINEERING GROUP INC /DE/'],
  ['BUUZ', '0001174891', '2024-06', 'CalEthos, Inc.'],
  // Multi-rebrand CIK: earlier 4-letter ticker before later 3-letter ticker, plus a 5-letter warrant.
  ['ARCI', '0000862861', '2019-11', 'APPLIANCE RECYCLING CENTERS OF AMERICA INC'],
  ['JAN', '0000862861', '2024-08', 'JanOne Inc.'],
  ['ALTS', '0000862861', '2026-04', 'ALT5 Sigma Corp'],
  ['ZZZWW', '0000862861', '2019-10', 'APPLIANCE RECYCLING CENTERS OF AMERICA INC'],
  // Made up: only the captures' months matter, which date the record.
  ...['2020-06', '2022-06', '2025-08', '2026-09'].map(
    (month, i): FormerTickerRow => [`ZZ${i}`, '0000000001', month, 'A'],
  ),
];

const listings: IssuerListings = {
  allEntries: [...LISTED, { cik: GOLD_COM.cik, name: 'a-mark precious metals, inc.' }],
  byCik: new Map(LISTED.toReversed().map((entry) => [entry.cik, entry])),
  byTicker: new Map(LISTED.map((entry) => [entry.ticker, entry])),
  formerTickers: buildFormerTickerIndex(FORMER),
};

const queryOf = (input: string, match: CikMatch, month: string) =>
  cusipQuery(input, match, month, listings);
/** A query with each ticker reduced to its symbol, and to the CIKs of its other holders. */
const summaryOf = ({ earlier, others, own, typed }: CusipQuery) => ({
  earlier: earlier.map(({ symbol }) => symbol),
  holders: ('symbol' in own ? own.holders : []).map(({ cik }) => cik),
  others: others.map(({ symbol }) => symbol),
  own: 'symbol' in own ? own.symbol : own.reason,
  typed: typed?.symbol,
});

describe('cusipQuery — a typed ticker', () => {
  it.each(['GOOG', 'goog', ' GOOG '])('%s is looked up as itself, naming no other', (input) => {
    expect(summaryOf(queryOf(input, GOOG, '2026-09'))).toEqual({
      earlier: [],
      holders: [],
      others: [],
      own: 'GOOG',
      typed: 'GOOG',
    });
  });

  it.each([
    ['2025-03', ['0000756894']],
    ['2018-12', ['0001175580', '0000756894']],
    // Barrick was last listed under it in the capture of 2025-04, and may have had it then still.
    ['2025-04', ['0000756894']],
    ['2025-06', ['0000756894']],
    ['2025-08', []],
  ])('GOLD in %s comes with the companies listed under it then or since: %j', (month, ciks) => {
    const { typed } = queryOf('GOLD', GOLD_COM, month);
    expect(typed?.holders.map(({ cik }) => cik)).toEqual(ciks);
  });

  it('looks up a former ticker first, then the company’s own', () => {
    const match = { ...GOLD_COM, reading: 'AMRK read as a former ticker of Gold.com, Inc.' };
    expect(summaryOf(queryOf('AMRK', match, '2025-09'))).toMatchObject({
      own: 'GOLD',
      typed: 'AMRK',
    });
    expect(summaryOf(queryOf('TWTR', TWITTER, '2022-06'))).toMatchObject({
      own: 'no_ticker',
      typed: 'TWTR',
    });
  });

  it('looks up the listing a spelling was read as, not the company’s common stock', () => {
    const match = { ...CFG_PH, reading: 'CFGPH read as CFG-PH' };
    expect(summaryOf(queryOf('CFGPH', match, '2026-09'))).toEqual({
      earlier: [],
      holders: [],
      others: [],
      own: 'CFGPRH',
      typed: undefined,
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
    const query = queryOf(input, match, month);
    expect(query.own).toEqual({ reason: 'unknown_spelling', ticker: input });
    expect(readsFails(query)).toBe(false);
  });
});

describe('cusipQuery — a name or CIK', () => {
  it('looks up the preferred ticker, whichever class the name matched, with the others beside it', () => {
    for (const match of [GOOGL, GOOG]) {
      expect(summaryOf(queryOf('Alphabet', match, '2026-09'))).toMatchObject({
        others: ['GOOG'],
        own: 'GOOGL',
        typed: undefined,
      });
    }
  });

  it('brings the company that had the ticker, for the row to be checked against', () => {
    expect(summaryOf(queryOf(SUPERNUS.name, SUPERNUS, '2026-09'))).toMatchObject({
      holders: ['0001356576'],
      own: 'SUPN',
    });
  });

  it('looks up a former name’s company by its current ticker', () => {
    const match = { cik: GOLD_COM.cik, name: 'a-mark precious metals, inc.' };
    expect(summaryOf(queryOf('A-Mark Precious Metals, Inc.', match, '2026-09')).own).toBe('GOLD');
  });

  it('looks a former listed name up as the company it is, its reading never a ticker’s (#352)', () => {
    const match = { ...GOOGL, listedAs: 'Google Inc.', reading: "'Google' read as Alphabet Inc." };
    expect(summaryOf(queryOf('Google', match, '2026-09'))).toMatchObject({
      others: ['GOOG'],
      own: 'GOOGL',
    });
  });

  it('has nothing to look up for a company that never had a ticker', () => {
    const query = queryOf('9999999999', { cik: '9999999999' }, '2026-09');
    expect(query.own).toEqual({ reason: 'no_ticker' });
    expect(readsFails(query)).toBe(false);
  });
});

describe('cusipQuery — the tickers a company has now (#362)', () => {
  it.each<[string, CikMatch, string, string[]]>([
    ['CFG', CFG, '2026-09', ['CFG', 'CFGPRH']],
    ['0000759944', CFG, '2026-09', ['CFG', 'CFGPRH']],
    // A former ticker typed: the company's own of now, whichever it had then.
    ['AMRK', { ...GOLD_COM, reading: 'AMRK read as …' }, '2025-09', ['GOLD']],
    // The files' spelling of a unit is not known here.
    ['Ares Acquisition Corp III', AAC_UN, '2026-09', []],
    ['TWTR', TWITTER, '2022-06', []],
  ])('%s, as the files spell them: %4$j', (input, match, month, symbols) => {
    expect(queryOf(input, match, month).current).toEqual(symbols);
  });
});

describe('cusipQuery — the tickers a company had then (#356)', () => {
  it.each<[string, CikMatch, string, string[]]>([
    // OSTKO and BBBYW add letters to another ticker; OSTBP was gone by June.
    ['Overstock.com', NXH, '2022-06', ['OSTK', 'BYON', 'BBBY']],
    ['NXH', NXH, '2022-06', ['OSTK', 'BYON', 'BBBY']],
    ['Overstock.com', NXH, '2025-09', ['BYON', 'BBBY']],
    ['Legg Mason', { cik: '0000704051', name: 'LEGG MASON, INC.' }, '2020-06', ['LM']],
    // LMHA and LMHB are notes, never the company's stock, once LM is gone.
    ['Legg Mason', { cik: '0000704051', name: 'LEGG MASON, INC.' }, '2020-12', ['LM']],
    // JEC became J: it adds letters to the ticker of now, so it comes after one that does not.
    ['Jacobs', JACOBS, '2019-06', ['CH', 'JEC']],
    ['Twitter', { cik: '0001418091' }, '2022-06', ['TWTR']],
    ['Twitter', { cik: '0001418091' }, '2026-09', []],
  ])('%s in %3$s: %4$j', (input, match, month, tickers) => {
    expect(summaryOf(queryOf(input, match, month)).earlier).toEqual(tickers);
  });

  it('includes former-tickers.json historical titles in company.names for renamed issuers (#354)', () => {
    const query = queryOf('0001174891', TERRAVOLT, '2023-09');
    expect(query.company.names).toContain('CalEthos, Inc.');
    expect(isDescribed(query.company.names, 'CALETHOS INC')).toBe(true);
  });

  it('orders common-stock earlier tickers chronologically before secondary 5-letter warrants (#356)', () => {
    expect(summaryOf(queryOf('0000862861', ALT5, '2019-06')).earlier).toEqual([
      'ARCI',
      'JAN',
      'ALTS',
      'ZZZWW',
    ]);
  });

  it('are not looked up for another class typed, which asks for that class alone', () => {
    const PREFERRED = { ...NXH, ticker: 'NXH-PA' };
    const withClass = {
      ...listings,
      byTicker: new Map([...listings.byTicker, ['NXH-PA', PREFERRED]]),
    };
    expect(cusipQuery('NXH-PA', PREFERRED, '2022-06', withClass).earlier).toEqual([]);
  });
});

describe('lookUpCusip', () => {
  const row = (cusip: string, description: string) => ({
    cusip,
    description,
    settled: '2026-09-28',
  });
  const PG = row('742718109', 'PROCTER & GAMBLE;COM NPV');
  const monthOf = (
    files: FailsMonth['files'],
    securities: Record<string, ReturnType<typeof row>> = { PG },
  ): FailsMonth => ({ files, securities: new Map(Object.entries(securities)) });
  const wanted = (symbol: string) => ({ holders: [], symbol, ticker: symbol });
  const company = { cik: '0000080424', names: ['PROCTER & GAMBLE Co'] };
  const query = (own: CusipQuery['own'], rest: Partial<CusipQuery> = {}): CusipQuery => ({
    company,
    current: [],
    earlier: [],
    others: [],
    own,
    ...rest,
  });

  it('answers a listed symbol whatever became of the other file', () => {
    for (const other of ['read', 'absent', 'unread', 'unfound'] as const) {
      expect(lookUpCusip(query(wanted('PG')), monthOf(['read', other])).own).toEqual({
        holders: [],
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
    [['unfound', 'read'], { reason: 'unread' }],
    [['absent', 'unfound'], { reason: 'unread' }],
    [['unfound', 'unfound'], { reason: 'unread' }],
  ])('says why an unlisted symbol has none when the files were %j', (files, miss) => {
    expect(lookUpCusip(query(wanted('CMI')), monthOf(files)).own).toEqual(miss);
    // A company listed no more is looked up by the ticker it had.
    const delisted = query({ reason: 'no_ticker' }, { earlier: [wanted('CMI')] });
    expect(lookUpCusip(delisted, monthOf(files)).own).toEqual(miss);
  });

  it('gives the rows of the others the files list, whoever they describe, for a miss too', () => {
    const others = ['PG', 'PGX', 'FND'].map(wanted);
    const FND = row('25459Y116', 'DIREXION SHS ETF TR');
    const month = monthOf(['read', 'read'], { PG, FND });
    expect(lookUpCusip(query({ reason: 'no_ticker' }, { others }), month).others).toEqual([
      { holders: [], security: PG, ticker: 'PG' },
      { holders: [], security: FND, ticker: 'FND' },
    ]);
  });

  it('gives the first two of the company’s tickers of then that the files list', () => {
    const earlier = ['AAA', 'BBB', 'CCC', 'DDD'].map(wanted);
    const month = monthOf(['read', 'read'], { BBB: PG, CCC: PG, DDD: PG });
    const { earlier: rows } = lookUpCusip(query(wanted('PG'), { earlier }), month);
    expect(rows.map(({ ticker }) => ticker)).toEqual(['BBB', 'CCC']);
  });
});

/** Descriptions as SEC's files print them, 2017 to 2026. */
describe('isDescribed', () => {
  it.each([
    ['SPDR S&P 500 ETF TRUST', 'SPDR S&P 500 ETF TR'],
    ['SPDR S&P 500 ETF TRUST', 'STATE STREET SPDR S&P 500 ETF'],
    ['BARCLAYS BANK PLC', 'BARCLAYS BK PLC IPATH SER B BL'],
    ['IPASS INC', 'IPASS INC'],
    ['BANK OF AMERICA CORP /DE/', 'BK OF AMERICA CORP DEP SHS'],
    ['CONNECTICUT LIGHT & POWER CO', 'CONN LT & PWR'],
    ['US BANCORP \\DE\\', 'U.S.BANCORP (NEW)'],
    ['ICU MEDICAL INC/DE', 'I C U MEDICAL INC'],
    ['L-3 Communications Holdings Inc.', 'L3 TECHNOLOGIES, INC.'],
    ["Angie's List, Inc.", 'ANGIES LIST INC COM STK (DE)'],
    ['Sohu.com Ltd', 'SOHU COM LTD SPONSORED ADR (CY'],
    ['SCHWAB CHARLES CORP', 'CHARLES SCHWAB CORP COM'],
    ['H&R BLOCK INC', 'BLOCK H & R INC'],
    ['Randgold Resources Limited', 'RANDGOLD RESOURCES;ADS EACH RE'],
    ['Atlassian Corp', 'ATLASSIAN CORP PLC CLA (GBR)'],
    ['surge holdings, inc.', 'SURGE HLDGS INC'],
    ['NORTHERN TRUST CORP', 'NORTHERN TR CORP COM'],
    ['BANK OF MONTREAL /CAN/', 'BANK MONTREAL QUE MICROSECTORS'],
    ['BANK OF MONTREAL /CAN/', 'BK MONTR QUE MICRO. OIL & GAS '],
    ['FIRST TRUST EXCHANGE-TRADED FUND', 'FIRST TR CBOE VEST GOLD STRATE'],
    ['NORTHERN LIGHTS FUND TRUST II', 'NORTHERN LTS FD TR II GGM MACR'],
    ['GLOBAL X FUNDS', 'GLOBAL X FDS SUPERDIVIDEND ETF'],
    ['AMERICAN BEACON FUNDS', 'AMERICAN BEACON ETF TR SELECT'],
    ['CalEthos, Inc.', 'CALETHOS INC'],
  ])('%s is named by "%s"', (name, description) => {
    expect(isDescribed([name], description)).toBe(true);
  });

  it.each([
    // The word they share is further into the name (#357).
    ['INTERNET GOLD GOLDEN LINES LTD', 'FIRST TR CBOE VEST GOLD STRATE'],
    ['World Gold Trust', 'ROUNDHILL ETF TR GOLD WEEKLYPA'],
    ['Guggenheim Credit Allocation Fund', 'NORTHERN LTS FD TR II GGM MACR'],
    // Generic opening words or fund/ETF/trust markers colliding with unrelated operating companies (#357).
    ['FIRST BANCORP', 'FIRST TR CBOE VEST GOLD STRATE'],
    ['FIRST SOLAR, INC.', 'FIRST TR EPRA/NAREIT DEVEL MKT'],
    ['GLOBAL PAYMENTS INC', 'GLOBAL X FDS SUPERDIVIDEND ETF'],
    ['NORTHERN OIL & GAS, INC.', 'NORTHERN LTS FD TR II GGM MACR'],
    ['NORTHERN TRUST CORP', 'NORTHERN LTS FD TR II GGM MACR'],
    ['AMERICAN AIRLINES GROUP INC.', 'AMERICAN BEACON ETF TR SELECT'],
    ['STATE STREET CORP', 'STATE STREET SPDR S&P 500 ETF'],
    ['WISDOMTREE, INC.', 'WISDOMTREE TR INTL DIVID EX FI'],
    ['BLACKROCK, INC.', 'BLACKROCK NEW YORK MUNICIPAL I'],
    ['AMERICAN MEDICAL ALERT CORP', 'AMR RESOURCES ACQUISITION CORP'],
    // Another company's bank, blank-check company, and note (#354).
    ['REVELATION BIOSCIENCES, INC.', 'REVERE BK LAUREL MD COM'],
    ['ACTELIS NETWORKS INC', 'ARSANIS INC COM USA'],
    ['WeRide Inc.', 'WILDHORSE RESOURCE DEV CORP CO'],
    ['Silver Eagle Acquisition Corp.', 'DOUBLE EAGLE ACQUISITION CORP'],
    // A name shorter than the word that opens the description, and letters that skip a vowel.
    ['Gen Digital Inc.', 'GENESIS HEALTHCARE INC CL A CO'],
    ['Caris Life Sciences, Inc.', 'CAI INTERNATIONAL, INC.'],
    ['Core Natural Resources, Inc.', 'CORNERSTONE BLDG BRANDS INC CO'],
    // Funds under a ticker an operating company has now (#346, #350).
    ['DeFi Development Corp.', 'DIREXION SHS ETF TR DAILY CSI'],
    ['Enact Holdings, Inc.', 'ADVISORSHARES VICE ETF (DE)'],
    ['JOYY Inc.', 'INFUSIVE US TR COMPOUNDING GLO'],
    ['BRP Inc.', 'WISDOMTREE TR INTL DIVID EX FI'],
    ['Ibotta, Inc.', 'ISHARES TR IBONDS DEC 2021 TER'],
    ['BILI Social International, Inc.', 'INVESCO ET SELF IDXD FD TR BUL'],
    ['FF EAI Robotics Ecosystem Inc.', 'FIRST TR EPRA/NAREIT DEVEL MKT'],
    ['PPL Corp', 'PORTFOLIOPLUS S&P 500 ETF'],
    ['Ready Capital Corp', 'INVESCO ETF TR S&P 500 EQUAL W'],
    ['Amylyx Pharmaceuticals, Inc.', 'AMPLIFY ETF TR YIELDSHARES OIL'],
    ['Figma, Inc.', 'SIMPLIFY EXCHANGE TRADED FDS S'],
    ['BROOKFIELD Corp /ON/', 'BLACKROCK NEW JERSEY MUNICIPAL'],
    ['Evotec SE', 'EATON VANCE OHIO MUNI INC TST'],
    ['Haoxi Health Technology Ltd', 'CLAYMORE GUGGENHEIM CHINA SMAL'],
    ['BARCLAYS BANK PLC', 'SPROTT FDS TR ACTIVE GOLD & SI'],
    ['PRESIDIO PRODUCTION Co', 'FIRST TRUST TAIWAN ALPHADEX FD'],
  ])('%s is not named by "%s"', (name, description) => {
    expect(isDescribed([name], description)).toBe(false);
  });

  it('is named by any of the names on record', () => {
    expect(isDescribed(['CENTERSPACE', 'investors real estate trust'], 'INVESTORS RL EST TR')).toBe(
      true,
    );
    expect(isDescribed([], 'IPASS INC')).toBe(false);
  });
});

describe('isOpenedByAnother', () => {
  const security = (description: string) => ({
    cusip: '000000100',
    description,
    settled: '2026-09-30',
  });

  it('returns false immediately when the description already names the company', () => {
    const company = { cik: '0000000001', names: ['ACME CORP'] };
    const other = { cik: '0000000002', name: 'ACME CORP HOLDINGS', ticker: 'ACMH' };
    expect(isOpenedByAnother(company, security('ACME CORP HOLDINGS COM'), [other])).toBe(false);
  });

  it('returns true when the description opens with another listed registrant’s multi-word name', () => {
    const creditSuisse = { cik: '0001053092', names: ['CREDIT SUISSE AG'] };
    const ubs = { cik: '0001114446', name: 'UBS AG', ticker: 'AMUB' };
    expect(isOpenedByAnother(creditSuisse, security('UBS AG ETRACS GOLD SHS CVD CAL'), [ubs])).toBe(
      true,
    );
  });

  it.each<[string, CikMatch]>([
    ['a single-word registrant name', { cik: '0001114446', name: 'UBS', ticker: 'UBS' }],
    ['a longer registrant name', { cik: '0001114446', name: 'UBS AG London', ticker: 'AMUB' }],
    ['the company itself', { cik: '0001053092', name: 'UBS AG', ticker: 'GLDI' }],
    ['a registrant with no name', { cik: '0001114446', ticker: 'AMUB' }],
  ])('returns false for %s', (_label, registrant) => {
    const creditSuisse = { cik: '0001053092', names: ['CREDIT SUISSE AG'] };
    expect(
      isOpenedByAnother(creditSuisse, security('UBS AG ETRACS GOLD SHS CVD CAL'), [registrant]),
    ).toBe(false);
  });
});
