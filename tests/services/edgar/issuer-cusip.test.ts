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
    const query = cusipQuery(input, GOOG, '2026-09', listings);
    expect(query.others).toEqual([]);
    expect(query.primary).toEqual({ symbol: 'GOOG', ticker: 'GOOG' });
  });

  it('carries the company that held it past the month', () => {
    expect(primaryOf('SUPN', SUPERNUS, '2026-09')).toEqual({
      holders: [
        {
          cik: '0001356576',
          month: '2026-11',
          title: 'SUPERNUS PHARMACEUTICALS, INC.',
        },
      ],
      symbol: 'SUPN',
      ticker: 'SUPN',
    });
  });

  it.each([
    // Barrick held GOLD through 2025-04.
    ['2025-03', ['0000756894']],
    // In 2018-12, stale Randgold (2019-07) and non-stale Barrick (2025-04) are both candidates.
    ['2018-12', ['0001175580', '0000756894']],
    // Barrick was last listed under it in 2025-04.
    ['2025-06', undefined],
    ['2026-09', undefined],
  ])('GOLD in %s carries former holders %j', (month, ciks) => {
    const primary = primaryOf('GOLD', GOLD_COM, month);
    expect('holders' in primary ? primary.holders?.map((h) => h.cik) : undefined).toEqual(ciks);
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
    const query = cusipQuery('CFGPH', match, '2026-09', listings);
    expect(query.others).toEqual([]);
    expect(query.primary).toEqual({ symbol: 'CFGPRH', ticker: 'CFG-PH' });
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
      const query = cusipQuery('Alphabet', match, '2026-09', listings);
      expect(query.others).toEqual([{ symbol: 'GOOG', ticker: 'GOOG' }]);
      expect(query.primary).toEqual({ symbol: 'GOOGL', ticker: 'GOOGL' });
    }
  });

  it.each([
    ['moved after the month', SUPERNUS, '2026-09', '0001356576'],
    ['may have moved within the month', GOLD_COM, '2025-04', '0000756894'],
    ['belongs to a successor', NAVIENT, '2026-09', '0001593538'],
  ])('looks up nothing under a ticker that %s', (_label, match, month, cik) => {
    const query = cusipQuery(match.name, match, month, listings);
    expect(query.others).toEqual([]);
    expect(query.primary).toMatchObject({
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

  it('looks a former listed name up as the company it is, its reading never a ticker’s (#352)', () => {
    const match = { ...GOOGL, listedAs: 'Google Inc.', reading: "'Google' read as Alphabet Inc." };
    const query = cusipQuery('Google', match, '2026-09', listings);
    expect(query.others).toEqual([{ symbol: 'GOOG', ticker: 'GOOG' }]);
    expect(query.primary).toEqual({ symbol: 'GOOGL', ticker: 'GOOGL' });
  });

  it('has nothing to look up for a company without a ticker', () => {
    const query = cusipQuery('9999999999', { cik: '9999999999' }, '2026-09', listings);
    expect(query.others).toEqual([]);
    expect(query.primary).toEqual({ reason: 'no_ticker' });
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
      { others: [], primary: { symbol: 'TEAM', ticker: 'TEAM', holders: [holder] } },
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

describe('ETF / investment-trust mismatch guard (#346)', () => {
  interface Case {
    readonly cik: string;
    readonly cusip: string;
    readonly description: string;
    readonly formerNames?: readonly string[];
    readonly formerTickers?: readonly FormerTickerRow[];
    /** Names SEC records for a former holder of the ticker. */
    readonly holderNames?: readonly CikMatch[];
    readonly month: string;
    readonly name?: string;
    readonly settled: string;
    readonly symbol?: string;
    readonly ticker: string;
  }

  function runCase(c: Case, inputMode: 'ticker' | 'cik' | 'name') {
    const match: CikMatch = c.name
      ? { cik: c.cik, name: c.name, ticker: c.ticker }
      : { cik: c.cik, ticker: c.ticker };
    const allEntries: CikMatch[] = [
      ...(c.name ? [match] : []),
      ...(c.formerNames ?? []).map((name) => ({ cik: c.cik, name })),
      ...(c.holderNames ?? []),
    ];
    const localListings: IssuerListings = {
      allEntries,
      byCik: new Map(c.name ? [[c.cik, match]] : []),
      byTicker: new Map([[c.ticker.toUpperCase(), match]]),
      formerTickers: buildFormerTickerIndex([
        ...(c.formerTickers ?? []),
        // Anchor capture months so formerHoldersIn sees the real capture boundary.
        ['ZZ_CAP_2019', '0000000001', '2019-07', 'ANCHOR'],
        ['ZZ_CAP_2020', '0000000001', '2020-05', 'ANCHOR'],
      ]),
    };
    const input =
      inputMode === 'ticker' ? c.ticker : inputMode === 'cik' ? c.cik : (c.name ?? c.cik);
    const query = cusipQuery(input, match, c.month, localListings);
    const security = { cusip: c.cusip, description: c.description, settled: c.settled };
    return lookUpCusip(query, {
      files: ['read', 'read'],
      securities: new Map([[c.symbol ?? c.ticker, security]]),
    });
  }

  // Real SEC 2020-06 and 2017-06b FTD rows where an operating company now holds a former ETF ticker.
  const REJECTED: readonly Case[] = [
    {
      ticker: 'CHAD',
      cik: '0001805526',
      name: 'DeFi Development Corp.',
      formerNames: ['janover inc.'],
      formerTickers: [['CHAD', '0000713492', '2020-05', 'CHAD THERAPEUTICS INC']],
      month: '2020-06',
      cusip: '25459Y116',
      description: 'DIREXION SHS ETF TR DAILY CSI',
      settled: '2020-06-25',
    },
    {
      ticker: 'ACT',
      cik: '0001823529',
      name: 'Enact Holdings, Inc.',
      formerNames: ['genworth mortgage holdings, inc.'],
      formerTickers: [['ACT', '0000884629', '2020-05', 'Allergan Finance LLC']],
      month: '2020-06',
      cusip: '00768Y545',
      description: 'ADVISORSHARES VICE ETF (DE)',
      settled: '2020-06-04',
    },
    {
      ticker: 'JOYY',
      cik: '0001530238',
      name: 'JOYY Inc.',
      formerNames: ['yy inc.'],
      month: '2020-06',
      cusip: '45687D106',
      description: 'INFUSIVE US TR COMPOUNDING GLO',
      settled: '2020-06-26',
    },
    {
      ticker: 'DOO',
      cik: '0001748797',
      name: 'BRP Inc.',
      month: '2020-06',
      cusip: '97717W786',
      description: 'WISDOMTREE TR INTL DIVID EX FI',
      settled: '2020-06-30',
    },
    {
      ticker: 'IBTA',
      cik: '0001538379',
      name: 'Ibotta, Inc.',
      formerNames: ['zing enterprises, inc.'],
      month: '2020-06',
      cusip: '46436E700',
      description: 'ISHARES TR IBONDS DEC 2021 TER',
      settled: '2020-06-15',
    },
    {
      ticker: 'BSCL',
      cik: '0001109262',
      name: 'BILI Social International, Inc.',
      month: '2020-06',
      cusip: '46138J700',
      description: 'INVESCO ET SELF IDXD FD TR BUL',
      settled: '2020-06-30',
    },
    {
      ticker: 'FFR',
      cik: '0001460702',
      name: 'FF EAI Robotics Ecosystem Inc.',
      month: '2020-06',
      cusip: '33736N101',
      description: 'FIRST TR EPRA/NAREIT DEVEL MKT',
      settled: '2020-06-09',
    },
    {
      ticker: 'TAAG',
      cik: '0001386044',
      name: 'Awareness Group, Inc.',
      formerNames: ['freedom financial holdings inc'],
      month: '2020-06',
      cusip: '19423L771',
      description: 'COLLABORATIVE INVT SER TR TREN',
      settled: '2020-06-30',
    },
    {
      ticker: 'PPLC',
      cik: '0000922224',
      name: 'PPL Corp',
      formerNames: ['pp&l resources inc'],
      month: '2020-06',
      cusip: '25490K109',
      description: 'PORTFOLIOPLUS S&P 500 ETF',
      settled: '2020-06-19',
    },
    {
      ticker: 'RCD',
      cik: '0001527590',
      name: 'Ready Capital Corp',
      formerNames: ['zais financial corp.'],
      month: '2020-06',
      cusip: '46137V381',
      description: 'INVESCO ETF TR S&P 500 EQUAL W',
      settled: '2020-06-26',
    },
    {
      ticker: 'AMLX',
      cik: '0001658551',
      name: 'Amylyx Pharmaceuticals, Inc.',
      month: '2017-06',
      cusip: '032108508',
      description: 'AMPLIFY ETF TR YIELDSHARES OIL',
      settled: '2017-06-30',
    },
    {
      ticker: 'XE',
      cik: '0002088896',
      name: 'X-Energy, Inc.',
      month: '2017-06',
      cusip: '287711808',
      description: 'ELKHORN ETF TR S&P MIDCAP ENER',
      settled: '2017-06-30',
    },
    {
      ticker: 'ZBIO',
      cik: '0001953926',
      name: 'Zenas BioPharma, Inc.',
      month: '2017-06',
      cusip: '74347B623',
      description: 'PROSHARES TR ULTRAPRO SHORT NA',
      settled: '2017-06-30',
    },
    {
      ticker: 'FWDI',
      cik: '0000038264',
      name: 'Forward Industries, Inc.',
      month: '2017-06',
      cusip: '00768Y842',
      description: 'MADRONA INTERNATIONAL ETF',
      settled: '2017-06-30',
    },
    {
      ticker: 'GMM',
      cik: '0001913749',
      name: 'Global Mofy AI Ltd',
      month: '2017-06',
      cusip: '78463X509',
      description: 'SPDR SER TR FDS SPDR S&P EMERG',
      settled: '2017-06-30',
    },
    {
      ticker: 'DULL',
      cik: '0000927971',
      name: 'BANK OF MONTREAL /CAN/',
      month: '2017-06',
      cusip: '25460E208',
      description: 'DIREXION SHS ETF TR DAILY SILV',
      settled: '2017-06-29',
    },
    // Rows that name the vehicle another way, or only the fund's family (#350).
    {
      ticker: 'FIG',
      cik: '0001579878',
      name: 'Figma, Inc.',
      formerTickers: [['FIG', '0001380393', '2020-05', 'Fortress Investment Group LLC']],
      month: '2025-03',
      cusip: '82889N715',
      description: 'SIMPLIFY EXCHANGE TRADED FDS S',
      settled: '2025-03-31',
    },
    {
      ticker: 'IPW',
      cik: '0001830072',
      name: 'iPower Inc.',
      month: '2017-06',
      cusip: '78463X715',
      description: 'SPDR S&P INTERNATIONAL ENERGY',
      settled: '2017-06-27',
    },
    {
      ticker: 'BNJ',
      cik: '0001001085',
      name: 'BROOKFIELD Corp /ON/',
      month: '2017-06',
      cusip: '09248J101',
      description: 'BLACKROCK NEW JERSEY MUNICIPAL',
      settled: '2017-06-30',
    },
    {
      ticker: 'EVO',
      cik: '0001412558',
      name: 'Evotec SE',
      month: '2018-12',
      cusip: '27826G109',
      description: 'EATON VANCE OHIO MUNI INC TST',
      settled: '2018-12-31',
    },
    {
      ticker: 'HAO',
      cik: '0001954594',
      name: 'Haoxi Health Technology Ltd',
      month: '2017-09',
      cusip: '18383Q853',
      description: 'CLAYMORE GUGGENHEIM CHINA SMAL',
      settled: '2017-09-28',
    },
    {
      ticker: 'BSCL',
      cik: '0001109262',
      name: 'BILI Social International, Inc.',
      month: '2017-09',
      cusip: '18383M266',
      description: 'GUGGENHEIM BULLETSHARES 2021 C',
      settled: '2017-09-29',
    },
    {
      ticker: 'RCD',
      cik: '0001527590',
      name: 'Ready Capital Corp',
      month: '2017-09',
      cusip: '78355W882',
      description: 'GUGGENHEIM S&P 500 EQU WEIGHT',
      settled: '2017-09-29',
    },
    // A bank may issue what a trust's row describes, but not another family's fund.
    {
      ticker: 'GBUG',
      cik: '0000312070',
      name: 'BARCLAYS BANK PLC',
      month: '2026-06',
      cusip: '85208P865',
      description: 'SPROTT FDS TR ACTIVE GOLD & SI',
      settled: '2026-06-24',
    },
    {
      ticker: 'TAPR',
      cik: '0000312070',
      name: 'BARCLAYS BANK PLC',
      month: '2026-10',
      cusip: '45784N734',
      description: 'INNOVATOR ETFS TR EQTY DEFINED',
      settled: '2026-10-30',
    },
    {
      ticker: 'OILD',
      cik: '0000927971',
      name: 'BANK OF MONTREAL /CAN/',
      month: '2017-09',
      cusip: '74347W213',
      description: 'PROSHARES TR II ULTRAPRO 3X SH',
      settled: '2017-09-29',
    },
  ];

  it.each(REJECTED)(
    'rejects ETF/trust row for $ticker ($month) on ticker, CIK, and name calls',
    (c) => {
      for (const mode of ['ticker', 'cik', 'name'] as const) {
        expect(runCase(c, mode)).toEqual({
          kind: 'unmapped',
          miss: {
            reason: 'other_security',
            security: { cusip: c.cusip, description: c.description, settled: c.settled },
            ticker: c.ticker,
          },
          others: [],
        });
      }
    },
  );

  // Also catches an ETF row even when a post-month non-stale former holder exists (FTW 2017-06).
  it('rejects an unrelated ETF row attributed to a non-stale former operating company', () => {
    const result = runCase(
      {
        ticker: 'FTW',
        cik: '0002021043',
        name: 'PRESIDIO PRODUCTION Co',
        formerTickers: [['FTW', '0002021042', '2026-01', 'EQV Ventures Acquisition Corp.']],
        month: '2017-06',
        cusip: '33737J257',
        description: 'FIRST TRUST TAIWAN ALPHADEX FD',
        settled: '2017-06-30',
      },
      'ticker',
    );
    expect(result).toEqual({
      kind: 'unmapped',
      miss: {
        reason: 'other_security',
        security: {
          cusip: '33737J257',
          description: 'FIRST TRUST TAIWAN ALPHADEX FD',
          settled: '2017-06-30',
        },
        ticker: 'FTW',
      },
      others: [],
    });
  });

  // Real SEC rows that MUST stay in cusip mode: equity ETFs, MF funds, bank ETNs/trust-preferreds,
  // ordinary renames, and non-ETF corporate reuse absent from former-tickers.json.
  const PRESERVED: readonly Case[] = [
    {
      ticker: 'SPY',
      cik: '0000884394',
      name: 'SPDR S&P 500 ETF TRUST',
      month: '2020-06',
      cusip: '78462F103',
      description: 'SPDR S&P 500 ETF TR',
      settled: '2020-06-30',
    },
    {
      ticker: 'AAAU',
      cik: '0001708646',
      name: 'Goldman Sachs Physical Gold ETF',
      formerNames: ['perth mint physical gold etf'],
      month: '2020-06',
      cusip: '715426102',
      description: 'PERTH MINT PHYSICAL GOLD ETF',
      settled: '2020-06-30',
    },
    {
      ticker: 'MDY',
      cik: '0000936958',
      name: 'SPDR S&P MIDCAP 400 ETF TRUST',
      month: '2020-06',
      cusip: '78467Y107',
      description: 'SPDR S&P MIDCAP 400 ETF TR UTS',
      settled: '2020-06-29',
    },
    {
      ticker: 'PPLT',
      cik: '0001460235',
      name: 'abrdn Platinum ETF Trust',
      formerNames: ['aberdeen standard platinum etf trust'],
      month: '2020-06',
      cusip: '003260106',
      description: 'ABERDEEN STD PLATINUM ETF TR P',
      settled: '2020-06-30',
    },
    {
      ticker: 'BDRY',
      cik: '0001610940',
      name: 'Amplify Commodity Trust',
      formerNames: ['etf managers group commodity trust i'],
      month: '2020-06',
      cusip: '26923H200',
      description: 'ETF MANAGERS GROUP COMM TR I B',
      settled: '2020-06-30',
    },
    {
      ticker: 'VOO',
      cik: '0000036405',
      month: '2020-06',
      cusip: '922908363',
      description: 'VANGUARD INDEX FDS S&P 500 ETF',
      settled: '2020-06-30',
    },
    {
      ticker: 'ATMP',
      cik: '0000312070',
      name: 'BARCLAYS BANK PLC',
      month: '2020-06',
      cusip: '06742C723',
      description: 'IPATH SELECT MLP ETN',
      settled: '2020-06-25',
    },
    {
      ticker: 'FNGD',
      cik: '0000927971',
      name: 'BANK OF MONTREAL /CAN/',
      month: '2020-06',
      cusip: '063679864',
      description: 'MICROSECTORS FANG+ INDEX -3X I',
      settled: '2020-06-30',
    },
    {
      ticker: 'SCE-PG',
      symbol: 'SCEPRG',
      cik: '0000092103',
      name: 'SOUTHERN CALIFORNIA EDISON Co',
      month: '2020-06',
      cusip: '78407R204',
      description: 'SCE TRUST II 5.10% TR PFD SEC',
      settled: '2020-06-29',
    },
    {
      ticker: 'BANFP',
      cik: '0000760498',
      name: 'BANCFIRST CORP /OK/',
      month: '2020-06',
      cusip: '05539S206',
      description: 'BFC CAP TR II CUMULATIVE TR PF',
      settled: '2020-06-29',
    },
    {
      ticker: 'WFRD',
      cik: '0001603923',
      name: 'Weatherford International Corp',
      formerNames: ['weatherford international ltd'],
      month: '2026-09',
      cusip: 'G48833118',
      description: 'WEATHERFORD INTL PLC ORD SHS N',
      settled: '2026-09-22',
    },
    {
      ticker: 'CWT',
      cik: '0001035201',
      name: 'Watermark Utilities',
      month: '2020-06',
      cusip: '130788102',
      description: 'CALIFORNIA WTR SVC GRP(HLDG CO',
      settled: '2020-06-17',
    },
    {
      ticker: 'TGB',
      cik: '0000878518',
      name: 'Trekor Metals Ltd',
      month: '2020-06',
      cusip: '876511106',
      description: 'TASEKO MINES LTD',
      settled: '2020-06-29',
    },
    {
      ticker: 'NXTC',
      cik: '0001661059',
      name: 'Avere Therapeutics, Inc.',
      month: '2020-06',
      cusip: '65343E108',
      description: 'NEXTCURE INC COM (DE)',
      settled: '2020-06-30',
    },
    {
      ticker: 'FIGR',
      cik: '0002064124',
      name: 'Figure Technology Solutions, Inc.',
      month: '2020-06',
      cusip: '327891107',
      description: 'FIRST NATL BANK GROTON(NY)',
      settled: '2020-06-25',
    },
    {
      ticker: 'MCBS',
      cik: '0001747068',
      name: 'MetroCity Bankshares, Inc.',
      month: '2020-06',
      cusip: '59165J105',
      description: 'SEFTON RESOURCES INC ORDINARY',
      settled: '2020-06-30',
    },
  ];

  it.each(PRESERVED)('preserves $ticker ($month) in cusip mode', (c) => {
    const result = runCase(c, 'ticker');
    expect(result).toEqual({
      kind: 'mapped',
      others: [],
      security: { cusip: c.cusip, description: c.description, settled: c.settled },
      ticker: c.ticker,
    });
  });

  // Descriptions as the files print them, June 2017 to October 2026, under a made-up company.
  const rowOf = (description: string): Case => ({
    ticker: 'ZYXR',
    cik: '0000000009',
    name: 'Zyx Robotics Inc.',
    month: '2024-06',
    cusip: '000000000',
    description,
    settled: '2024-06-28',
  });

  it.each([
    'AB ACTIVE ETFS INC ULTRA SHORT',
    'INVESCO EXCHANGE-TRADED SELF-I',
    'JOHN HANCOCK EXCHANGE TRADED F',
    'POWERSHARES INDIA EXCHANGE TRA',
    'JOHN HANCOCK EXCHANGE TRADE FD',
    'INVESCO ACTVLY MNGD EXCH TRAD',
    'INVESCO ACT MANAGD EXCH TRADED',
    'INVESCO ACTIVELY MANG EXC TRD',
    'SIMPLIFY EXC TR DEVELOPED MKTS',
    'EXCHG TRADED CONCEPTS REX VOLM',
    'FIRST TR EXCH-TRDD FD VIII FT',
    'EXCHANGE TRADED CONCEPTS TR NT',
    'GLOBAL X FDS GLOBAL X CANNABIS',
    'GLOBAL X FUNDS GLOBAL X CHINA',
    'GLOBAL X MSCI NEXT EMERGING &',
    'ISHARES MSCI FRONTIER AND SELE',
    'ISHARE MORNINGSTAR MID CAP GRO',
    'ISHARES TR FLTG RATE NT ETF',
    'PROSHARES SHORT QQQ',
    'POWERSHARES NASDAQ INTERNET PO',
    'FLEXSHARES US QUALITY LOW VOLA',
    'INVESCO BULLETSHARES 2029 MUNI',
    'ADVISORSHARES GARTMAN GOLD/YEN',
    'INVESCO CURRENCYSHARES BRITISH',
    'KRANESHARES ASIA PACIFIC HIGH',
    'TRUESHARES ESG ACTIVE OPPORTUN',
    'VICTORYSHARES US MULTIFACTOR M',
    'BIOSHARES BIOTECHNOLOGY',
    'QUANTSHARES US MKT NEUTRAL VAL',
    'XTRACKERS MSCI EMERGING MARKET',
    'DEUTSCHE X-TRACKERS MSCI EMERG',
    'DIREXION DAILY TECHNOLOGY BULL',
    'VANECK MORNINGSTAR GLOBAL WIDE',
    'WISDOMTREE NEW ECONOMY REAL ES',
    'FT CBOE VEST S&P 500 DIVIDEND',
    'FT VEST GOLD STRATEGY TARGET I',
    'CLAYMORE EXCHANGE/GUGGENHEIM B',
    'GABELLI MLTIMEDIA TST INC',
    'GUGGENHEIM STRATEGIC OPPT FND',
    'BLACKROCK HEALTH SCIENCES TRUS',
    'NUVEEN OHIO QUALITY MUN INCOME',
    'PIONEER MUNICIPAL HIGH INCOME',
    'FEDERATED HERMES PREMIER MUNIC',
    'BLACKROCK MUNIYIELD CALIFORNIA',
  ])('reads "%s" as a fund (#350)', (description) => {
    expect(runCase(rowOf(description), 'ticker')).toMatchObject({
      kind: 'unmapped',
      miss: { reason: 'other_security', security: { description } },
    });
  });

  it.each([
    // Notes a bank issues, whatever they track and however the row words it.
    'VELOCITYSHARES EXCHANGE TRADED',
    'GS FIN CORP MTN CLAYMORE CEF I',
    'IPATH SELECT MLP ETN',
    'ETRACS 2X LEVERAGED US MIN VOL',
    // Trust preferreds.
    'BGE CAPITAL TST II 6.20% TRST',
    'DILLARDS CAP TST I 7.50%CP SEC',
    // Companies whose names look like a fund family's.
    'GORES GUGGENHEIM INC CL A COM',
    'COINSHARES PLC WT EXP 03/31/31',
    'TEAMSHARES INC COM',
    'FIRST FINL BANKSHARES INC',
    'HUNTINGTON BANCSHARES INC',
    'NEW MTN FIN CORP COM (DE)',
    'PRUDENTIAL PLC 6.50 EXCHG PERP',
  ])('keeps "%s" in cusip mode (#350)', (description) => {
    expect(runCase(rowOf(description), 'ticker')).toMatchObject({
      kind: 'mapped',
      security: { description },
    });
  });

  // A fund listed today under a ticker SEC's file once gave an operating company (#350).
  describe('a fund’s own ticker, once an operating company’s', () => {
    it.each<[string, string, FormerTickerRow, string, string, string, string, string?]>([
      [
        'HARD',
        '0001810747',
        ['HARD', '0001873723', '2024-03', 'Harden Technologies Inc.'],
        '2023-09',
        '82889N566',
        'SIMPLIFY EXCHANGE TRADED FDS C',
        '2023-09-29',
      ],
      [
        'AIQ',
        '0001432353',
        ['AIQ', '0000817135', '2020-07', 'Alliance HealthCare Services, Inc'],
        '2019-09',
        '37954Y632',
        'GLOBAL X FDS FUTURE ANALYTICS',
        '2019-09-27',
      ],
      [
        'WTRE',
        '0001350487',
        ['WTRE', '0001601669', '2022-12', 'Watford Holdings Ltd.'],
        '2022-06',
        '97717W331',
        'WISDOMTREE NEW ECONOMY REAL ES',
        '2022-06-29',
      ],
      // The company was a trust once, under a name this fund's row does not give.
      [
        'IRET',
        '0001924868',
        ['IRET', '0000798359', '2025-04', 'CENTERSPACE'],
        '2024-03',
        '88636J584',
        'TIDAL TR II IREIT - MARKETVECT',
        '2024-03-28',
        'investors real estate trust',
      ],
    ])(
      'searches %s by its CUSIP and names no issuer, since the record gives the month to a company',
      (ticker, cik, former, month, cusip, description, settled, formerName) => {
        const c = {
          ticker,
          cik,
          formerTickers: [former],
          month,
          cusip,
          description,
          settled,
          ...(formerName && { holderNames: [{ cik: former[1], name: formerName }] }),
        };
        expect(runCase(c, 'ticker')).toEqual({
          holder: 'unknown',
          kind: 'mapped',
          others: [],
          security: { cusip, description, settled },
          ticker,
        });
      },
    );

    it.each<[string, string, FormerTickerRow, string, string, string, string?]>([
      [
        'WTRE',
        '0001350487',
        ['WTRE', '0001601669', '2022-12', 'Watford Holdings Ltd.'],
        '2020-06',
        'G94787101',
        'WATFORD HLDGS LTD SHS (BMU)',
      ],
      [
        'USLV',
        '0001424958',
        ['USLV', '0001053092', '2022-01', 'CREDIT SUISSE AG'],
        '2020-06',
        '22542D290',
        'VELOCITYSHARES EXCHANGE TRADED',
      ],
      // The row gives the name Centerspace had until 2020, a trust's.
      [
        'IRET',
        '0001924868',
        ['IRET', '0000798359', '2025-04', 'CENTERSPACE'],
        '2020-06',
        '461730509',
        'INVESTORS REAL ESTATE TR COM N',
        'investors real estate trust',
      ],
    ])(
      'credits %s to the company the row names, by any name it had, or whose note it is',
      (ticker, cik, former, month, cusip, description, formerName) => {
        const [, holderCik, , title] = former;
        const c = {
          ticker,
          cik,
          formerTickers: [former],
          month,
          cusip,
          description,
          settled: `${month}-26`,
          ...(formerName && { holderNames: [{ cik: holderCik, name: formerName }] }),
        };
        expect(runCase(c, 'ticker')).toMatchObject({
          kind: 'mapped',
          holder: { cik: holderCik, title },
          security: { cusip },
        });
      },
    );
  });
});

describe('stale-only (<= 2020-05) other_holder verification on CIK/name and others (#346)', () => {
  const TEAM = { cik: '0001650372', name: 'Atlassian Corp', ticker: 'TEAM' };
  const SNOW = { cik: '0001640147', name: 'Snowflake Inc.', ticker: 'SNOW' };
  const DIS = { cik: '0001744489', name: 'Walt Disney Co', ticker: 'DIS' };
  const CHAD = { cik: '0001805526', name: 'DeFi Development Corp.', ticker: 'CHAD' };
  const AEF = {
    cik: '0000846676',
    name: 'abrdn Emerging Markets ex-China Fund, Inc.',
    ticker: 'AEF',
  };
  const BMO = { cik: '0000927971', name: 'BANK OF MONTREAL /CAN/', ticker: 'BMO' };
  const BMO_DULL = { ...BMO, ticker: 'DULL' };
  const BMO_FNGD = { ...BMO, ticker: 'FNGD' };
  const LOCAL_LISTED = [TEAM, SNOW, DIS, CHAD, AEF, GOOGL, GOOG, BMO, BMO_DULL, BMO_FNGD];
  const LOCAL_FORMER: FormerTickerRow[] = [
    ['TEAM', '0000805054', '2019-07', 'Techteam Global Inc'],
    ['SNOW', '0001587755', '2020-05', 'Intrawest Resorts Holdings, Inc.'],
    ['DIS', '0001001039', '2019-07', 'Walt Disney Co'],
    ['CHAD', '0000713492', '2020-05', 'CHAD THERAPEUTICS INC'],
    ['AEF', '0000769218', '2020-05', 'AEGON NV'],
    ['GOOGL', '0001288776', '2019-07', 'Google Inc.'],
    ['GOOG', '0001288776', '2019-07', 'Google Inc.'],
    ['LIFE', '0001339970', '2024-06', 'aTYR PHARMA INC'],
    ['LIFE', '0001073431', '2020-05', 'Life Technologies Corp'],
  ];
  const localListings: IssuerListings = {
    allEntries: [
      ...LOCAL_LISTED,
      { cik: AEF.cik, name: 'aberdeen emerging markets equity income fund, inc.' },
      { cik: CHAD.cik, name: 'janover inc.' },
    ],
    byCik: new Map(LOCAL_LISTED.toReversed().map((entry) => [entry.cik, entry])),
    byTicker: new Map(LOCAL_LISTED.map((entry) => [entry.ticker, entry])),
    formerTickers: buildFormerTickerIndex(LOCAL_FORMER),
  };

  it.each(['0001650372', 'Atlassian Corp'])(
    'unlocks verified CUSIP for %s in 2017-06 when stale holder does not match',
    (input) => {
      const query = cusipQuery(input, TEAM, '2017-06', localListings);
      expect('reason' in query.primary).toBe(false);
      const security = {
        cusip: 'G06242104',
        description: 'ATLASSIAN CORP PLC CLA (GBR)',
        settled: '2017-06-27',
      };
      expect(
        lookUpCusip(query, { files: ['read'], securities: new Map([['TEAM', security]]) }),
      ).toEqual({ kind: 'mapped', others: [], security, ticker: 'TEAM' });
    },
  );

  it('unlocks when a former name of the current CIK matches the FTD description', () => {
    const query = cusipQuery(AEF.cik, AEF, '2020-06', localListings);
    const security = {
      cusip: '00301W105',
      description: 'ABERDEEN EMERGING MARKETS EQUI',
      settled: '2020-06-29',
    };
    expect(
      lookUpCusip(query, { files: ['read', 'read'], securities: new Map([['AEF', security]]) }),
    ).toEqual({ kind: 'mapped', others: [], security, ticker: 'AEF' });
  });

  it('keeps other_holder when a stale former holder matches the FTD row (SNOW, DIS)', () => {
    const snowQuery = cusipQuery(SNOW.cik, SNOW, '2017-06', localListings);
    expect(
      lookUpCusip(snowQuery, {
        files: ['read'],
        securities: new Map([
          [
            'SNOW',
            {
              cusip: '46090K109',
              description: 'INTRAWEST RESORTS HOLDINGS INC',
              settled: '2017-06-30',
            },
          ],
        ]),
      }),
    ).toEqual({
      kind: 'unmapped',
      miss: {
        reason: 'other_holder',
        holder: { cik: '0001587755', month: '2020-05', title: 'Intrawest Resorts Holdings, Inc.' },
        ticker: 'SNOW',
      },
      others: [],
    });

    const disQuery = cusipQuery(DIS.cik, DIS, '2017-06', localListings);
    expect(
      lookUpCusip(disQuery, {
        files: ['read'],
        securities: new Map([
          [
            'DIS',
            {
              cusip: '254687106',
              description: 'WALT DISNEY CO-DISNEY COMMON',
              settled: '2017-06-28',
            },
          ],
        ]),
      }),
    ).toEqual({
      kind: 'unmapped',
      miss: {
        reason: 'other_holder',
        holder: { cik: '0001001039', month: '2019-07', title: 'Walt Disney Co' },
        ticker: 'DIS',
      },
      others: [],
    });
  });

  it('returns other_security for a stale-holder CIK call whose FTD row is an unrelated ETF (CHAD)', () => {
    const query = cusipQuery(CHAD.cik, CHAD, '2020-06', localListings);
    const security = {
      cusip: '25459Y116',
      description: 'DIREXION SHS ETF TR DAILY CSI',
      settled: '2020-06-25',
    };
    expect(
      lookUpCusip(query, { files: ['read', 'read'], securities: new Map([['CHAD', security]]) }),
    ).toEqual({
      kind: 'unmapped',
      miss: { reason: 'other_security', security, ticker: 'CHAD' },
      others: [],
    });
  });

  it('keeps other_holder when description matches neither stale holder nor issuer, or is absent', () => {
    const query = cusipQuery(TEAM.cik, TEAM, '2017-06', localListings);
    expect(
      lookUpCusip(query, {
        files: ['read'],
        securities: new Map([
          [
            'TEAM',
            { cusip: '000000001', description: 'UNRELATED CORP COM', settled: '2017-06-27' },
          ],
        ]),
      }),
    ).toMatchObject({
      kind: 'unmapped',
      miss: { reason: 'other_holder', holder: { cik: '0000805054' }, ticker: 'TEAM' },
    });
    expect(lookUpCusip(query, { files: ['read'], securities: new Map() })).toMatchObject({
      kind: 'unmapped',
      miss: { reason: 'other_holder', holder: { cik: '0000805054' }, ticker: 'TEAM' },
    });
  });

  it('short-circuits in cusipQuery when any former holder is non-stale alongside a stale one', () => {
    const LIFE = { cik: '0001788451', name: 'Ethos Technologies Inc.', ticker: 'LIFE' };
    const withLife: IssuerListings = {
      ...localListings,
      allEntries: [...localListings.allEntries, LIFE],
      byCik: new Map([...localListings.byCik, [LIFE.cik, LIFE]]),
      byTicker: new Map([...localListings.byTicker, ['LIFE', LIFE]]),
    };
    const query = cusipQuery(LIFE.cik, LIFE, '2017-06', withLife);
    expect(query.others).toEqual([]);
    expect(query.primary).toEqual({
      reason: 'other_holder',
      holder: { cik: '0001339970', month: '2024-06', title: 'aTYR PHARMA INC' },
      ticker: 'LIFE',
    });
  });

  it('applies stale-holder verification and ETF mismatch guard to secondary tickers in others', () => {
    // Alphabet 2017-06: both GOOGL and secondary GOOG have stale Google Inc. (2019-07); both unlock.
    const alphaQuery = cusipQuery('Alphabet', GOOGL, '2017-06', localListings);
    const alphaLookup = lookUpCusip(alphaQuery, {
      files: ['read'],
      securities: new Map([
        [
          'GOOGL',
          { cusip: '02079K305', description: 'ALPHABET INC CAP STK CL A', settled: '2017-06-28' },
        ],
        [
          'GOOG',
          { cusip: '02079K107', description: 'ALPHABET INC CAP STK CL C', settled: '2017-06-29' },
        ],
      ]),
    });
    expect(alphaLookup).toEqual({
      kind: 'mapped',
      others: [{ cusip: '02079K107', ticker: 'GOOG' }],
      security: {
        cusip: '02079K305',
        description: 'ALPHABET INC CAP STK CL A',
        settled: '2017-06-28',
      },
      ticker: 'GOOGL',
    });

    // If secondary GOOG instead matched Google Inc., it stays excluded from others.
    const alphaMixed = lookUpCusip(alphaQuery, {
      files: ['read'],
      securities: new Map([
        [
          'GOOGL',
          { cusip: '02079K305', description: 'ALPHABET INC CAP STK CL A', settled: '2017-06-28' },
        ],
        ['GOOG', { cusip: '38259P706', description: 'GOOGLE INC CL C', settled: '2017-06-29' }],
      ]),
    });
    expect(alphaMixed.others).toEqual([]);

    // BMO 2017-06: secondary DULL is Direxion ETF (excluded), while FNGD ETN is preserved.
    const bmoQuery = cusipQuery(BMO.cik, BMO, '2017-06', localListings);
    const bmoLookup = lookUpCusip(bmoQuery, {
      files: ['read'],
      securities: new Map([
        ['BMO', { cusip: '063671101', description: 'BANK OF MONTREAL COM', settled: '2017-06-29' }],
        [
          'DULL',
          {
            cusip: '25460E208',
            description: 'DIREXION SHS ETF TR DAILY SILV',
            settled: '2017-06-29',
          },
        ],
        [
          'FNGD',
          {
            cusip: '063679864',
            description: 'MICROSECTORS FANG+ INDEX -3X I',
            settled: '2017-06-29',
          },
        ],
      ]),
    });
    expect(bmoLookup.others).toEqual([{ cusip: '063679864', ticker: 'FNGD' }]);
  });
});

describe('multi-former-holder attribution on typed tickers', () => {
  const LIFE = { cik: '0001788451', name: 'Ethos Technologies Inc.', ticker: 'LIFE' };
  const RNA = { cik: '0002093101', name: 'Atrium Therapeutics, Inc.', ticker: 'RNA' };
  const BNY = { cik: '0001390777', name: 'Bank of New York Mellon Corp', ticker: 'BNY' };
  const BIPH = {
    cik: '0001406234',
    name: 'Brookfield Infrastructure Partners L.P.',
    ticker: 'BIPH',
  };
  const FIT = { cik: '0002065232', name: 'Fitness Fanatics Ltd', ticker: 'FIT' };
  const JSM = { cik: '0002152623', name: 'Navient Holdings, Inc.', ticker: 'JSM' };
  const MULTI_LISTED = [LIFE, RNA, BNY, BIPH, FIT, JSM, GOLD_COM];
  const MULTI_FORMER: FormerTickerRow[] = [
    ['LIFE', '0001339970', '2024-06', 'aTYR PHARMA INC'],
    ['LIFE', '0001073431', '2020-05', 'Life Technologies Corp'],
    ['RNA', '0001599901', '2026-01', 'Avidity Biosciences, Inc.'],
    ['RNA', '0001574111', '2020-05', 'Prosensa Holding N.V. in liquidatie'],
    ['BNY', '0001137390', '2026-01', 'BLACKROCK NEW YORK MUNICIPAL INCOME TRUST'],
    ['BNY', '0001176197', '2020-05', 'BLACKROCK NEW YORK MUNICIPAL INCOME TRUST II'],
    ['BIPH', '0001788348', '2024-03', 'Brookfield Infrastructure Corp'],
    ['BIPH', '0001084000', '2020-05', 'BIOPHAN TECHNOLOGIES INC'],
    ['FIT', '0001447599', '2022-01', 'FITBIT, INC.'],
    ['FIT', '0000886432', '2019-07', 'Health Fitness Corp'],
    ['JSM', '0001593538', '2026-10', 'NAVIENT CORP'],
    ['JSM', '0001032033', '2020-05', 'SLM Corp'],
    ['GOLD', '0000756894', '2025-04', 'BARRICK GOLD CORP'],
    ['GOLD', '0001175580', '2019-07', 'Randgold Resources Limited'],
  ];
  const multiListings: IssuerListings = {
    allEntries: MULTI_LISTED,
    byCik: new Map(MULTI_LISTED.map((e) => [e.cik, e])),
    byTicker: new Map(MULTI_LISTED.map((e) => [e.ticker, e])),
    formerTickers: buildFormerTickerIndex(MULTI_FORMER),
  };

  it.each([
    [LIFE, '2020-06', '002120202', 'ATYR PHARMA INC COM NEW', '2020-06-30', '0001339970'],
    [LIFE, '2017-06', '002120103', 'ATYR PHARMA INC COM', '2017-06-30', '0001339970'],
    [RNA, '2020-06', '05370A108', 'AVIDITY BIOSCIENCES INC COM', '2020-06-25', '0001599901'],
    [BNY, '2020-06', '09248L106', 'BLACKROCK NEW YORK MUNICIPAL I', '2020-06-22', '0001137390'],
    [BIPH, '2020-06', '09064V105', 'BIOPHAN TECHNOLOGIES INC.', '2020-06-26', '0001084000'],
    [BIPH, '2017-06', '09064V105', 'BIOPHAN TECHNOLOGIES INC.', '2017-06-28', '0001084000'],
    [FIT, '2017-06', '33812L102', 'FITBIT INC CL A (DE)', '2017-06-30', '0001447599'],
    [JSM, '2020-06', '63938C405', 'NAVIENT CORP', '2020-06-29', '0001593538'],
    [JSM, '2017-06', '63938C405', 'NAVIENT CORP', '2017-06-21', '0001593538'],
    [
      GOLD_COM,
      '2018-12',
      '752344309',
      'RANDGOLD RESOURCES;ADS EACH RE',
      '2018-12-28',
      '0001175580',
    ],
    [GOLD_COM, '2019-03', '067901108', 'BARRICK GOLD CORP', '2019-03-29', '0000756894'],
  ])(
    'credits $0.ticker in $1 ("$3") to CIK $5',
    (match, month, cusip, description, settled, expectedCik) => {
      const query = cusipQuery(match.ticker, match, month, multiListings);
      const security = { cusip, description, settled };
      const result = lookUpCusip(query, {
        files: ['read', 'read'],
        securities: new Map([[match.ticker, security]]),
      });
      expect(result).toMatchObject({
        kind: 'mapped',
        holder: { cik: expectedCik },
        security,
        ticker: match.ticker,
      });
    },
  );

  it('falls back to the sole non-stale post-month holder when a renamed company matches neither title', () => {
    const query = cusipQuery('LIFE', LIFE, '2020-06', multiListings);
    const security = {
      cusip: '002120202',
      description: 'RENAMED BIOTECH CORP COM',
      settled: '2020-06-30',
    };
    const result = lookUpCusip(query, {
      files: ['read', 'read'],
      securities: new Map([['LIFE', security]]),
    });
    expect(result).toMatchObject({
      kind: 'mapped',
      holder: { cik: '0001339970' },
      security,
      ticker: 'LIFE',
    });
  });
});
