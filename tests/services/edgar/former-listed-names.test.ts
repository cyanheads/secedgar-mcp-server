/**
 * @fileoverview The names SEC's ticker file used to list companies under (#352): which ones a
 * query is, the match each makes with its `resolvedAs` reading, and the name a company went by in
 * a month. The rows are real ones of `data/former-tickers.json` unless a case says otherwise;
 * `resolveCik`'s order of passes is tabled in `edgar-api-service.resolve-cik.test.ts`.
 * @module tests/services/edgar/former-listed-names
 */

import { describe, expect, it } from 'vitest';
import { nameQuery } from '@/services/edgar/company-names.js';
import {
  buildFormerListedNames,
  formerListingMatches,
  listedNameIn,
  reorderedListedNames,
  wholeListedNames,
} from '@/services/edgar/former-listed-names.js';
import type { FormerTickerRow } from '@/services/edgar/former-tickers.js';
import type { CikMatch } from '@/services/edgar/types.js';

const ROWS: FormerTickerRow[] = [
  ['AET', '0001122304', '2021-11', 'AETNA INC /PA/'],
  ['BBBY', '0000886158', '2023-05', 'BED BATH & BEYOND INC'],
  ['BBBYQ', '0000886158', '2023-10', 'BED BATH & BEYOND INC'],
  ['BBBY-WT', '0001130713', '2026-08', 'BED BATH & BEYOND, INC.'],
  ['BCR', '0000009892', '2020-05', 'BARD C R INC /NJ/'],
  ['K', '0000055067', '2025-12', 'KELLANOVA'],
  ['K-WI', '0000055067', '2023-10', 'KELLOGG CO'],
  ['LC', '0001409970', '2026-04', 'LendingClub Corp'],
  ['TWTR', '0001418091', '2023-02', 'TWITTER, INC.'],
  // Two companies of one name, one of them listed with a tag (#352).
  ['TESO', '0001022705', '2020-07', 'TESCO CORP'],
  ['TSCDY', '0000885834', '2023-02', 'TESCO PLC /FI'],
  // A company listed again later by a new registrant with a longer name.
  ['EOPN', '0001540400', '2020-05', 'E2open Inc'],
  ['ETWO', '0001800347', '2025-07', 'E2open Parent Holdings, Inc.'],
  // Made up: a company that kept its name through two symbols, both another company's now.
  ['OLDA', '0000000009', '2021-03', 'Nine Lives Corp'],
  ['OLDB', '0000000009', '2022-03', 'Nine Lives Corp'],
];
const listed = buildFormerListedNames(ROWS);

const LISTINGS: Array<Required<Pick<CikMatch, 'cik' | 'name' | 'ticker'>>> = [
  { cik: '0001409970', name: 'Happen, Inc.', ticker: 'HAPN' },
  { cik: '0001130713', name: 'NEIGHBORHOOD INTELLIGENCE, INC.', ticker: 'NXH' },
  { cik: '0000000010', name: 'Tenth Corp', ticker: 'OLDA' },
  { cik: '0000000011', name: 'Eleventh Corp', ticker: 'OLDB' },
];
const listings = {
  byCik: new Map(LISTINGS.map((entry) => [entry.cik, entry])),
  byTicker: new Map(LISTINGS.map((entry) => [entry.ticker, entry])),
};

const whole = (query: string) =>
  wholeListedNames(nameQuery(query), listed).map(({ cik, name }) => `${cik} ${name}`);
const reordered = (query: string) =>
  reorderedListedNames(nameQuery(query), listed).map(({ name }) => name);
const matches = (query: string) =>
  formerListingMatches(query, wholeListedNames(nameQuery(query), listed), listed, listings);

describe('wholeListedNames', () => {
  it.each(['TWITTER, INC.', 'Twitter', 'twitter inc', 'The Twitter Inc'])(
    'reads %s as TWITTER, INC.',
    (query) => {
      expect(whole(query)).toEqual(['0001418091 TWITTER, INC.']);
    },
  );

  it('ties names apart only by punctuation, the most recently listed first', () => {
    const both = ['0001130713 BED BATH & BEYOND, INC.', '0000886158 BED BATH & BEYOND INC'];
    for (const query of ['Bed Bath and Beyond', 'Bed Bath & Beyond Inc', 'BED BATH & BEYOND, INC.'])
      expect(whole(query)).toEqual(both);
  });

  it.each(['Aetna', 'Aetna Inc', 'AETNA INC /PA/'])('reads %s with or without its tag', (query) => {
    expect(whole(query)).toEqual(['0001122304 AETNA INC /PA/']);
  });

  it('ties a name listed as typed with another company’s, whole but for its tag', () => {
    expect(whole('Tesco')).toEqual(['0000885834 TESCO PLC /FI', '0001022705 TESCO CORP']);
    // The query's own suffix still tells them apart.
    expect(whole('Tesco Corp')).toEqual(['0001022705 TESCO CORP']);
    expect(whole('Tesco plc')).toEqual(['0000885834 TESCO PLC /FI']);
  });

  it.each(['Twit', 'Twitter Holdings', 'Bath & Beyond', 'Aetna Corp', 'C R Bard'])(
    'finds no whole name in %s',
    (query) => {
      expect(whole(query)).toEqual([]);
    },
  );
});

describe('reorderedListedNames', () => {
  it('reads a name SEC inverts, without its tag', () => {
    expect(reordered('C R Bard')).toEqual(['BARD C R INC /NJ/']);
    expect(reordered('C.R. Bard, Inc.')).toEqual(['BARD C R INC /NJ/']);
  });

  it.each(['Bard', 'C R Bard NJ', 'Kellogg'])('finds none for %s', (query) => {
    expect(reordered(query)).toEqual([]);
  });
});

describe('formerListingMatches', () => {
  it('matches a company listed no more under its name, with no ticker', () => {
    expect(matches('Twitter')).toEqual([
      {
        cik: '0001418091',
        name: 'TWITTER, INC.',
        listedAs: 'TWITTER, INC.',
        reading:
          "'Twitter' read as TWITTER, INC. (CIK 0001418091), listed in SEC's ticker file as late as 2023-02",
      },
    ]);
  });

  it('matches a company listed under another name now as its current listing', () => {
    expect(matches('LendingClub')).toEqual([
      {
        cik: '0001409970',
        name: 'Happen, Inc.',
        ticker: 'HAPN',
        listedAs: 'LendingClub Corp',
        reading:
          "'LendingClub' read as Happen, Inc. (HAPN, CIK 0001409970), listed as LendingClub Corp in SEC's ticker file as late as 2026-04",
      },
    ]);
  });

  it('matches a company renamed before it was delisted under its last name', () => {
    expect(matches('Kellogg')).toMatchObject([
      {
        cik: '0000055067',
        name: 'KELLANOVA',
        listedAs: 'KELLOGG CO',
        reading:
          "'Kellogg' read as KELLANOVA (CIK 0000055067), listed as KELLOGG CO in SEC's ticker file as late as 2023-10",
      },
    ]);
  });

  it('dates a name by the last symbol SEC listed it under', () => {
    expect(matches('Bed Bath and Beyond').map(({ reading }) => reading)).toEqual([
      "'Bed Bath and Beyond' read as NEIGHBORHOOD INTELLIGENCE, INC. (NXH, CIK 0001130713), listed as BED BATH & BEYOND, INC. in SEC's ticker file as late as 2026-08",
      "'Bed Bath and Beyond' read as BED BATH & BEYOND INC (CIK 0000886158), listed in SEC's ticker file as late as 2023-10",
    ]);
  });

  it('names the company its most recent symbol belongs to now, and only that one', () => {
    expect(matches('Nine Lives')[0]?.reading).toBe(
      "'Nine Lives' read as Nine Lives Corp (CIK 0000000009), listed in SEC's ticker file as late as 2022-03; OLDB is now the ticker of Eleventh Corp (CIK 0000000011)",
    );
  });

  it('names the other companies whose listed name starts with the input, and says what a 2020-05 month is worth', () => {
    expect(matches('E2open')).toMatchObject([
      {
        cik: '0001540400',
        reading:
          "'E2open' read as E2open Inc (CIK 0001540400), listed in SEC's ticker file as late as 2020-05 (the file kept long-delisted companies until 2020-05); longer names the file also listed: E2open Parent Holdings, Inc. (CIK 0001800347)",
      },
    ]);
    // A whole name of the later registrant, which nothing longer starts with.
    expect(matches('E2open Parent Holdings')[0]?.reading).toBe(
      "'E2open Parent Holdings' read as E2open Parent Holdings, Inc. (CIK 0001800347), listed in SEC's ticker file as late as 2025-07",
    );
  });

  it('makes no match of no name', () => {
    expect(matches('Nobody')).toEqual([]);
  });
});

describe('listedNameIn', () => {
  it.each([
    ['2022-03', 'KELLOGG CO'],
    ['2023-10', 'KELLOGG CO'],
    ['2023-12', 'KELLANOVA'],
    ['2025-12', 'KELLANOVA'],
    // Listed no more: the caller has its last name.
    ['2026-03', undefined],
  ])('0000055067 went by, in %s, %s', (month, name) => {
    expect(listedNameIn('0000055067', month, listed)).toBe(name);
  });

  it('knows no name of a company never listed', () => {
    expect(listedNameIn('0000000001', '2022-03', listed)).toBeUndefined();
  });
});
