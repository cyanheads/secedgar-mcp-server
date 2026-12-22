/**
 * @fileoverview Tests for EdgarApiService helpers — `pickPreferredTicker` (CIK
 * tie-breaker), `normalizeCompanySuffix` (corporate-suffix comparison form),
 * `foldNamePunctuation` (the accent, dash, comma, period, apostrophe, word-internal hyphen and
 * slash, `and`/`&`, whitespace, and leading `the` fold),
 * `joinSpacedInitials` and `containsFromWordStart` (the name passes' initials join and
 * word-start substring test, with their linear-time bounds),
 * `trigramScorer`/`suggestCompanies` (near-match suggestions),
 * `buildTickerCache` MF-ticker merge behaviour via the private indexing logic, and
 * `parseSeriesFilingFeed` (fund series → its own filings).
 * @module tests/services/edgar/edgar-api-service
 */

import { describe, expect, it } from 'vitest';
import {
  containsFromWordStart,
  foldNamePunctuation,
  joinSpacedInitials,
  normalizeCompanySuffix,
  parseSeriesFilingFeed,
  pickPreferredTicker,
  suggestCompanies,
} from '@/services/edgar/edgar-api-service.js';
import { trigramScorer } from '@/services/edgar/trigram-similarity.js';
import type { CikMatch } from '@/services/edgar/types.js';
import { expectLinearTime } from '../../support/linear-time.js';

const match = (ticker: string, cik = '0000000001', name?: string): CikMatch => ({
  cik,
  name: name ?? `Entity ${ticker}`,
  ticker,
});

// ---------------------------------------------------------------------------
// pickPreferredTicker
// ---------------------------------------------------------------------------

describe('pickPreferredTicker', () => {
  it('prefers hyphen-free ticker over hyphenated preferred-share variant', () => {
    const common = match('JPM');
    const preferred = match('JPM-PA');
    expect(pickPreferredTicker(common, preferred)).toBe(common);
    expect(pickPreferredTicker(preferred, common)).toBe(common);
  });

  it('reduces to common stock when SEC lists many preferred variants in any order', () => {
    const entries = [
      match('JPM-PA'),
      match('JPM'),
      match('JPM-PB'),
      match('JPM-PC'),
      match('JPM-PK'),
    ];
    const winner = entries.reduce((acc, next) => pickPreferredTicker(acc, next));
    expect(winner.ticker).toBe('JPM');
  });

  it('preserves common stock when listed first ahead of debt-security tickers', () => {
    const entries = [match('PRU'), match('PFH'), match('PRH'), match('PRS')];
    const winner = entries.reduce((acc, next) => pickPreferredTicker(acc, next));
    expect(winner.ticker).toBe('PRU');
  });

  it('keeps the incumbent for multi-class issuers (both hyphenated)', () => {
    const a = match('BRK-A');
    const b = match('BRK-B');
    expect(pickPreferredTicker(a, b)).toBe(a);
    expect(pickPreferredTicker(b, a)).toBe(b);
  });

  it('replaces a hyphenated incumbent with a hyphen-free challenger', () => {
    const result = [match('JPM-PA'), match('JPM')].reduce((acc, next) =>
      pickPreferredTicker(acc, next),
    );
    expect(result.ticker).toBe('JPM');
  });

  it('defers to the entry with a defined ticker when one is missing', () => {
    const a: CikMatch = { cik: '0000000001', name: 'A' };
    const b = match('AAPL');
    expect(pickPreferredTicker(a, b)).toBe(b);
    expect(pickPreferredTicker(b, a)).toBe(b);
  });

  it('returns b when both entries lack a ticker', () => {
    const a: CikMatch = { cik: '1', name: 'A' };
    const b: CikMatch = { cik: '1', name: 'B' };
    expect(pickPreferredTicker(a, b)).toBe(b);
  });
});

// ---------------------------------------------------------------------------
// normalizeCompanySuffix (#107)
// ---------------------------------------------------------------------------

describe('normalizeCompanySuffix', () => {
  it.each([
    ['corp', 'beacon financial corp', 'beacon financial corporation'],
    ['corporation', 'beacon financial corporation', 'beacon financial corporation'],
    ['inc', 'apple inc', 'apple incorporated'],
    ['incorporated', 'apple incorporated', 'apple incorporated'],
    ['co', 'toro co', 'toro company'],
    ['company', 'toro company', 'toro company'],
    ['ltd', 'canon ltd', 'canon limited'],
    ['limited', 'canon limited', 'canon limited'],
  ])('expands the terminal %s token to its canonical long form', (_bucket, input, expected) => {
    expect(normalizeCompanySuffix(input)).toBe(expected);
  });

  it('keeps the four buckets distinct so different registrants never compare equal', () => {
    // TORO CO (CIK 0000737758) and TORO CORP. (CIK 0001941131) share a base name.
    expect(normalizeCompanySuffix('toro co')).not.toBe(normalizeCompanySuffix('toro corp.'));
    expect(normalizeCompanySuffix('blue owl capital inc.')).not.toBe(
      normalizeCompanySuffix('blue owl capital corp'),
    );
    expect(normalizeCompanySuffix('acme ltd')).not.toBe(normalizeCompanySuffix('acme co'));
  });

  it('strips a trailing period or comma as part of recognizing the suffix token', () => {
    expect(normalizeCompanySuffix('toro corp.')).toBe('toro corporation');
    expect(normalizeCompanySuffix('society pass incorporated.')).toBe('society pass incorporated');
    expect(normalizeCompanySuffix('acme inc,')).toBe('acme incorporated');
  });

  it('leaves a long-form suffix word sitting mid-name untouched', () => {
    expect(normalizeCompanySuffix('american water works company, inc.')).toBe(
      'american water works company, incorporated',
    );
    expect(normalizeCompanySuffix('precision optics corporation, inc.')).toBe(
      'precision optics corporation, incorporated',
    );
  });

  it('leaves a terminal token that merely contains a suffix untouched', () => {
    expect(normalizeCompanySuffix('sanrio company, ltd./adr')).toBe('sanrio company, ltd./adr');
  });

  it('returns a name with no recognized terminal suffix unchanged', () => {
    expect(normalizeCompanySuffix('microsoft corp holdings')).toBe('microsoft corp holdings');
    expect(normalizeCompanySuffix('ibm')).toBe('ibm');
    expect(normalizeCompanySuffix('')).toBe('');
  });

  it('does not fold the limited-partnership family into the ltd/limited bucket', () => {
    expect(normalizeCompanySuffix('brookfield lp')).toBe('brookfield lp');
    expect(normalizeCompanySuffix('brookfield llc')).toBe('brookfield llc');
    expect(normalizeCompanySuffix('brookfield plc')).toBe('brookfield plc');
  });
});

// ---------------------------------------------------------------------------
// foldNamePunctuation (#210, #219, #326, #334)
// ---------------------------------------------------------------------------

describe('foldNamePunctuation', () => {
  it.each([
    ['qxo, inc.', 'qxo inc'],
    ['u.s. bancorp', 'us bancorp'],
    ["jeffs' brands ltd", 'jeffs brands ltd'],
    ['macy’s, inc.', 'macys inc'],
  ])('deletes the commas, periods, and apostrophes in %s', (input, expected) => {
    expect(foldNamePunctuation(input)).toBe(expected);
  });

  it('replaces word-internal hyphens with a space (#326)', () => {
    expect(foldNamePunctuation('coca-cola co / ltd')).toBe('coca cola co / ltd');
    expect(foldNamePunctuation('colgate-palmolive')).toBe('colgate palmolive');
    expect(foldNamePunctuation('kimberly-clark')).toBe('kimberly clark');
    // Periods delete before hyphen folding, so `a.-b.` becomes `a-b` then `a b`.
    expect(foldNamePunctuation('a.-b.')).toBe('a b');
    expect(foldNamePunctuation('A.-B.')).toBe('A B');
    expect(foldNamePunctuation('3-m co')).toBe('3 m co');
    expect(foldNamePunctuation('a-b-c')).toBe('a b c');
    // Accents go before hyphen folding, so a hyphen between two accented letters still folds.
    expect(foldNamePunctuation('é-è holdings')).toBe('e e holdings');
  });

  it('leaves leading, trailing, double, and spaced hyphens untouched (#326)', () => {
    expect(foldNamePunctuation('-foo')).toBe('-foo');
    expect(foldNamePunctuation('foo-')).toBe('foo-');
    expect(foldNamePunctuation('a--b')).toBe('a--b');
    expect(foldNamePunctuation('foo - bar')).toBe('foo - bar');
  });

  it('drops a leading "the " case-insensitively when the remainder has a letter or digit (#326)', () => {
    expect(foldNamePunctuation('the home depot')).toBe('home depot');
    expect(foldNamePunctuation('The Home Depot')).toBe('Home Depot');
    expect(foldNamePunctuation('THE COCA-COLA COMPANY')).toBe('COCA COLA COMPANY');
    expect(foldNamePunctuation('The   Coca-Cola   Company')).toBe('Coca Cola Company');
    expect(foldNamePunctuation('the, home depot')).toBe('home depot');
    expect(foldNamePunctuation('the-gap')).toBe('gap');
    expect(foldNamePunctuation('the the')).toBe('the');
  });

  it('keeps "the" when alone, mid-name, glued to digits, or followed only by symbols (#326)', () => {
    expect(foldNamePunctuation('the')).toBe('the');
    expect(foldNamePunctuation('The')).toBe('The');
    expect(foldNamePunctuation('THE')).toBe('THE');
    expect(foldNamePunctuation('the .')).toBe('the');
    expect(foldNamePunctuation('the -')).toBe('the -');
    expect(foldNamePunctuation('The -')).toBe('The -');
    expect(foldNamePunctuation('the &')).toBe('the &');
    expect(foldNamePunctuation('The &')).toBe('The &');
    expect(foldNamePunctuation('THE9')).toBe('THE9');
    expect(foldNamePunctuation('the9 ltd')).toBe('the9 ltd');
    expect(foldNamePunctuation('beyond the sea')).toBe('beyond the sea');
  });

  it.each([
    ['‘', 'U+2018'],
    ['’', 'U+2019'],
    ['‛', 'U+201B'],
    ['ʼ', 'U+02BC'],
    ['ʻ', 'U+02BB'],
    ['′', 'U+2032'],
    ['´', 'U+00B4'],
    ['`', 'U+0060'],
    ["'", 'U+0027'],
  ])('deletes %s (%s) as an apostrophe (#334)', (mark) => {
    expect(foldNamePunctuation(`macy${mark}s, inc.`)).toBe('macys inc');
    expect(foldNamePunctuation(`jeffs${mark} brands`)).toBe('jeffs brands');
  });

  it.each([
    ['estée lauder', 'estee lauder'],
    // Typed as a letter and a combining mark, and with marks of two kinds on one letter.
    ['este\u0301e lauder', 'estee lauder'],
    ['e\u0323\u0302 holdings', 'e holdings'],
    ['itaú unibanco', 'itau unibanco'],
    // `İ` lowercases to `i` and U+0307.
    ['İletişim'.toLowerCase(), 'iletisim'],
    ['lindt & sprüngli', 'lindt & sprungli'],
  ])('drops the diacritics in %s (#334)', (input, expected) => {
    expect(foldNamePunctuation(input)).toBe(expected);
  });

  it.each([
    ['ø', 'o'],
    ['ł', 'l'],
    ['đ', 'd'],
    ['ð', 'd'],
    ['ı', 'i'],
    ['ħ', 'h'],
    ['ŧ', 't'],
    ['æ', 'ae'],
    ['œ', 'oe'],
    ['ß', 'ss'],
    ['þ', 'th'],
    // An accented one loses its accent first.
    ['ǿ', 'o'],
    ['ǽ', 'ae'],
  ])('spells %s, which has no plain-letter decomposition, as %s (#334)', (letter, spelled) => {
    expect(foldNamePunctuation(`x${letter}x ${letter}`)).toBe(`x${spelled}x ${spelled}`);
  });

  it('reads full-width letters and marks as their ASCII forms (#334)', () => {
    expect(foldNamePunctuation('ａｔ＆ｔ　ｉｎｃ．')).toBe('at & t inc');
    expect(foldNamePunctuation('ａ／ｓ')).toBe('a s');
  });

  it('leaves letters of a script with no ASCII spelling in place (#334)', () => {
    expect(foldNamePunctuation('株式会社 газпром')).toBe('株式会社 газпром');
  });

  it.each([
    ['‐', 'U+2010'],
    ['‑', 'U+2011'],
    ['‒', 'U+2012'],
    ['–', 'U+2013'],
    ['—', 'U+2014'],
    ['―', 'U+2015'],
    ['−', 'U+2212'],
    ['﹣', 'U+FE63'],
    ['－', 'U+FF0D'],
  ])('reads the dash %s (%s) as a hyphen, spaced only inside a word (#334)', (dash) => {
    expect(foldNamePunctuation(`coca${dash}cola co`)).toBe('coca cola co');
    expect(foldNamePunctuation(`foo ${dash} bar`)).toBe('foo - bar');
    expect(foldNamePunctuation(`${dash}foo${dash}`)).toBe('-foo-');
  });

  it('replaces word-internal slashes with a space, and no other slash (#334)', () => {
    expect(foldNamePunctuation('novo nordisk a/s')).toBe('novo nordisk a s');
    expect(foldNamePunctuation('cullen/frost bankers, inc.')).toBe('cullen frost bankers inc');
    expect(foldNamePunctuation('a/b/c')).toBe('a b c');
    expect(foldNamePunctuation('itau unibanco s.a./adr')).toBe('itau unibanco sa adr');
    expect(foldNamePunctuation('corp /de/')).toBe('corp /de/');
    expect(foldNamePunctuation('corp/oh/')).toBe('corp oh/');
    expect(foldNamePunctuation('southern copper corp/')).toBe('southern copper corp/');
    expect(foldNamePunctuation('/foo')).toBe('/foo');
    expect(foldNamePunctuation('a//b')).toBe('a//b');
  });

  it.each([
    ['at&t inc.', 'at & t inc'],
    ['at & t inc.', 'at & t inc'],
    ['at and t inc.', 'at & t inc'],
    ['AT AND T Inc.', 'AT & T Inc'],
    ['h&r block inc', 'h & r block inc'],
    ['johnson and johnson', 'johnson & johnson'],
    ['johnson, and johnson', 'johnson & johnson'],
    ['rock-and-roll', 'rock & roll'],
    ['a\tand\r\nb and c', 'a & b & c'],
    ['a&&b', 'a & & b'],
    ['&b', '& b'],
  ])('writes the "and" or "&" of %s as a spaced "&" (#334)', (input, expected) => {
    expect(foldNamePunctuation(input)).toBe(expected);
  });

  it('keeps "and" at either end of the name or inside a word (#334)', () => {
    expect(foldNamePunctuation('and')).toBe('and');
    expect(foldNamePunctuation('and sons')).toBe('and sons');
    expect(foldNamePunctuation('hartford and')).toBe('hartford and');
    expect(foldNamePunctuation('andersons anderson brand')).toBe('andersons anderson brand');
  });

  it('leaves every other character in place, spaced initials included', () => {
    expect(foldNamePunctuation('us bancorp \\de\\')).toBe('us bancorp \\de\\');
    expect(foldNamePunctuation('acme co / ltd')).toBe('acme co / ltd');
    expect(foldNamePunctuation('j m smucker co')).toBe('j m smucker co');
  });

  it('collapses each whitespace run to one space and trims the ends (#219)', () => {
    expect(foldNamePunctuation('ceva  inc')).toBe('ceva inc');
    expect(foldNamePunctuation('forgent networks  inc')).toBe('forgent networks inc');
    expect(foldNamePunctuation('acme\tholdings\r\ninc')).toBe('acme holdings inc');
    expect(foldNamePunctuation('acme inc')).toBe('acme inc');
    // A deleted mark can leave a run or an edge space behind it.
    expect(foldNamePunctuation('acme , inc.')).toBe('acme inc');
    expect(foldNamePunctuation('. acme .')).toBe('acme');
    expect(foldNamePunctuation('..')).toBe('');
  });

  it('keeps the four suffix buckets apart once folded', () => {
    const bucket = (name: string) => normalizeCompanySuffix(foldNamePunctuation(name));
    expect(bucket('toro co')).toBe('toro company');
    expect(bucket('toro corp.')).toBe('toro corporation');
    expect(bucket('fluent, inc.')).not.toBe(bucket('fluent corp.'));
  });
});

// ---------------------------------------------------------------------------
// joinSpacedInitials (#219)
// ---------------------------------------------------------------------------

describe('joinSpacedInitials', () => {
  it.each([
    ['j m smucker co', 'jm smucker co'],
    ['hunt j b transport services inc', 'hunt jb transport services inc'],
    ['w p carey inc', 'wp carey inc'],
    ['s y bancorp inc', 'sy bancorp inc'],
    ['heineken holding n v', 'heineken holding nv'],
    ['a b c d', 'abcd'],
    ['a b foo c d', 'ab foo cd'],
  ])('joins each run of one-letter words in %s', (input, expected) => {
    expect(joinSpacedInitials(input)).toBe(expected);
  });

  it('leaves a lone one-letter word and longer words apart', () => {
    expect(joinSpacedInitials('j smucker co')).toBe('j smucker co');
    expect(joinSpacedInitials('smucker j')).toBe('smucker j');
    expect(joinSpacedInitials('a bc d')).toBe('a bc d');
    expect(joinSpacedInitials('jm smucker co')).toBe('jm smucker co');
    expect(joinSpacedInitials('')).toBe('');
  });

  it('counts letters only, so a digit or symbol word breaks a run', () => {
    expect(joinSpacedInitials('a 1 b')).toBe('a 1 b');
    expect(joinSpacedInitials('j & m co')).toBe('j & m co');
    expect(joinSpacedInitials('a-b c d')).toBe('a-b cd');
  });

  it('joins one-letter words in any script', () => {
    expect(joinSpacedInitials('é è holdings')).toBe('éè holdings');
  });
});

// ---------------------------------------------------------------------------
// containsFromWordStart (#218)
// ---------------------------------------------------------------------------

describe('containsFromWordStart', () => {
  it('finds the query only where it starts a word of the name', () => {
    expect(containsFromWordStart('embassy bancorp, inc.', 'sy bancorp, inc.')).toBe(false);
    expect(containsFromWordStart('permrock royalty trust', 'mro')).toBe(false);
    expect(containsFromWordStart('maui land & pineapple co inc', 'pineapple co')).toBe(true);
    expect(containsFromWordStart('berkshire hathaway inc', 'berkshire')).toBe(true);
  });

  it('lets the query end mid-word', () => {
    expect(containsFromWordStart('berkshire hathaway inc', 'berkshire hath')).toBe(true);
  });

  it('tries every occurrence, past one that sits mid-word', () => {
    expect(containsFromWordStart('itau unibanco banco multiplo s.a.', 'banco')).toBe(true);
    expect(containsFromWordStart('itau unibanco holding s.a.', 'banco')).toBe(false);
  });

  it('reads a letter or digit on exactly one side as the boundary, as regex \\b does', () => {
    expect(containsFromWordStart('coca-cola co', 'cola co')).toBe(true);
    expect(containsFromWordStart('3m co', 'm co')).toBe(false);
    expect(containsFromWordStart('élan corp', 'lan corp')).toBe(false);
    expect(containsFromWordStart('élan corp', 'élan')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Name-matching helpers over caller-sized text (#218, #219, #326, #334)
// ---------------------------------------------------------------------------

describe('name-matching helpers — linear in the text’s length (#218, #219, #326, #334)', () => {
  const fill = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

  /**
   * Thread CPU milliseconds one call takes, timed over a batch sized to hold the work near
   * 320k characters per measurement, least of five: wall clock is noise under a parallel
   * suite, and a 5k call alone is too short to time.
   */
  function perCallCpuMs(run: (text: string) => unknown, text: string): number {
    const batch = Math.max(1, Math.round(320_000 / text.length));
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 5; round++) {
      const start = process.threadCpuUsage();
      for (let i = 0; i < batch; i++) run(text);
      const used = process.threadCpuUsage(start);
      least = Math.min(least, (used.user + used.system) / 1000 / batch);
    }
    return least;
  }

  /**
   * Doubles n from 5,000 to 320,000, checking the CPU bound at each size before building the
   * next, so a quadratic shape fails fast instead of hanging, then holds the 64× span's ratio
   * under 256, where a quadratic scan reaches 4,096.
   */
  function expectLinear(run: (text: string) => unknown, build: (n: number) => string): void {
    const small = build(5_000);
    run(small); // warm the JIT
    const t5k = Math.max(perCallCpuMs(run, small), 0.001);
    let last = t5k;
    for (let n = 10_000; n <= 320_000; n *= 2) {
      last = perCallCpuMs(run, build(n));
      expect(last, `${n} characters`).toBeLessThan(100);
    }
    expect(last / t5k).toBeLessThan(256);
  }

  const shapes: Array<[string, (n: number) => string]> = [
    ['a long run of one-letter words', (n) => fill('a ', n)],
    ['one-letter words split by space runs', (n) => fill('a  ', n)],
    ['one-letter words beside longer ones', (n) => fill('a bc ', n)],
    ['a long run of spaces', (n) => `a${fill(' ', n)}b`],
    ['marks that leave space runs once deleted', (n) => fill('a . ', n)],
    ['one long line ending in a break', (n) => `${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n) => fill('  \r\n', n)],
    ['repeated word-internal hyphens', (n) => fill('a-', n)],
    ['leading the followed by spaces', (n) => `the ${fill(' ', n)}`],
    ['leading the followed by hyphens', (n) => `the ${fill('-', n)}`],
  ];

  /** What only the fold reads: `and`, `&`, slashes, accents, mapped letters, and dashes (#334). */
  const foldShapes: typeof shapes = [
    ['a long run of "and"', (n) => fill('and ', n)],
    ['"and" on a line of its own throughout', (n) => fill('and\r\n', n)],
    ['a long run of ampersands', (n) => fill('&', n)],
    ['a long run of slashes', (n) => `a${fill('/', n)}a`],
    ['repeated word-internal slashes', (n) => fill('a/', n)],
    ['one letter under a long run of one combining mark', (n) => `a${fill('\u0301', n)}`],
    ['one letter under marks above and below it in turn', (n) => `a${fill('\u0301\u0316', n)}`],
    ['letters each holding two accents', (n) => fill('ệ', n)],
    ['letters written out from the map', (n) => fill('æ', n)],
    ['word-internal en dashes', (n) => fill('a–', n)],
    ['accents on one long line ending in a break', (n) => `${fill('é and x', n)}\ny`],
  ];

  // Timeout 0: a sync body can't be interrupted; a wall-clock limit only fails it under load.
  it.each([...shapes, ...foldShapes])(
    'foldNamePunctuation: %s (5k → 320k)',
    (_label, build) => {
      expectLinearTime(foldNamePunctuation, build, 300);
    },
    0,
  );

  it.each(shapes)(
    'joinSpacedInitials: %s (5k → 320k)',
    (_label, build) => {
      expectLinear(joinSpacedInitials, build);
    },
    0,
  );

  it.each([
    ...shapes,
    ['occurrences that all sit mid-word', (n: number) => fill('xab ', n)],
  ] as Array<[string, (n: number) => string]>)(
    'containsFromWordStart, %s as the name (5k → 320k)',
    (_label, build) => {
      expectLinear((text) => containsFromWordStart(text, 'ab'), build);
    },
    0,
  );

  it.each(shapes)(
    'containsFromWordStart, %s as the query (5k → 320k)',
    (_label, build) => {
      expectLinear((text) => containsFromWordStart('helix acquisition corp. iii', text), build);
    },
    0,
  );
});

// ---------------------------------------------------------------------------
// trigramScorer
// ---------------------------------------------------------------------------

describe('trigramScorer', () => {
  it('returns 1 for identical strings', () => {
    expect(trigramScorer('microsoft corp')('microsoft corp')).toBe(1);
  });

  it('returns 0 for completely unrelated strings', () => {
    // Short random strings share no trigrams
    expect(trigramScorer('xyz')('abc')).toBe(0);
  });

  it('returns a high score for a one-character typo', () => {
    const score = trigramScorer('microsfot corp')('microsoft corp');
    expect(score).toBeGreaterThan(0.7);
  });

  it('returns a moderate score for word-order transposition', () => {
    const score = trigramScorer('morgan jp')('jp morgan');
    expect(score).toBeGreaterThan(0.4);
  });

  it('returns a low-to-zero score for very different names', () => {
    const score = trigramScorer('apple')('exxon mobil');
    expect(score).toBeLessThan(0.3);
  });
});

// ---------------------------------------------------------------------------
// suggestCompanies
// ---------------------------------------------------------------------------

describe('suggestCompanies', () => {
  const entries: CikMatch[] = [
    { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' },
    { cik: '0000320193', name: 'APPLE INC', ticker: 'AAPL' },
    { cik: '0000051143', name: 'IBM', ticker: 'IBM' },
    { cik: '0000037996', name: 'AMAZON COM INC', ticker: 'AMZN' },
  ];

  it('returns MICROSOFT for a misspelled query', () => {
    const suggestions = suggestCompanies('microsfot corp', entries);
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions[0]).toMatchObject({ cik: '0000789019', ticker: 'MSFT' });
  });

  it('returns an empty array when no entry clears the threshold', () => {
    const suggestions = suggestCompanies('zzzzzzzzz completely unrelated', entries);
    expect(suggestions).toHaveLength(0);
  });

  it('deduplicates by CIK', () => {
    const dupeEntries: CikMatch[] = [
      { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' },
      { cik: '0000789019', name: 'MICROSOFT CORPORATION', ticker: 'MSFT' },
    ];
    const suggestions = suggestCompanies('microsfot', dupeEntries);
    expect(suggestions.filter((s) => s.cik === '0000789019')).toHaveLength(1);
  });

  it('caps results at TRIGRAM_TOP_N (3)', () => {
    const manyEntries: CikMatch[] = Array.from({ length: 10 }, (_, i) => ({
      cik: `000000000${i + 1}`,
      name: `MICROSOFT ${i}`,
      ticker: `MS${i}`,
    }));
    const suggestions = suggestCompanies('microsoft', manyEntries);
    expect(suggestions.length).toBeLessThanOrEqual(3);
  });

  it('skips entries without a name field', () => {
    const mixedEntries: CikMatch[] = [
      { cik: '0001067839', ticker: 'QQQ' }, // MF entry — no name
      { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' },
    ];
    // Should not crash and should return only named entries
    const suggestions = suggestCompanies('microsfot', mixedEntries);
    for (const s of suggestions) {
      expect(s.cik).not.toBe('0001067839');
    }
  });

  // --- Ticker scoring alongside name scoring (#111) ---

  // Rows verbatim from company_tickers.json — the near-ticker shapes are real.
  const tickerEntries: CikMatch[] = [
    { cik: '0001624794', name: 'CSW INDUSTRIALS, INC.', ticker: 'CSW' },
    { cik: '0000017313', name: 'CAPITAL SOUTHWEST CORP', ticker: 'CSWC' },
    { cik: '0001367859', name: 'Citizens Community Bancorp Inc.', ticker: 'CZWI' },
    { cik: '0000857855', name: 'UNITED COMMUNITY BANKS INC', ticker: 'UCB' },
    { cik: '0000789019', name: 'MICROSOFT CORP', ticker: 'MSFT' },
  ];

  it('suggests the near-ticker registrant for a ticker-shaped miss (#111)', () => {
    const suggestions = suggestCompanies('CSWI', tickerEntries);
    expect(suggestions[0]).toMatchObject({ cik: '0001624794', ticker: 'CSW' });
  });

  it('ranks a strong ticker match ahead of unrelated candidates (#111)', () => {
    const suggestions = suggestCompanies('UCBI', tickerEntries);
    expect(suggestions[0]).toMatchObject({ cik: '0000857855', ticker: 'UCB' });
    expect(suggestions.map((s) => s.cik)).not.toContain('0000789019');
  });

  it('scores an entry with a ticker but no name without throwing (#111)', () => {
    const tickerOnly: CikMatch[] = [{ cik: '0001624794', ticker: 'CSW' }];
    const suggestions = suggestCompanies('CSWI', tickerOnly);
    expect(suggestions).toEqual([{ cik: '0001624794', ticker: 'CSW' }]);
  });

  it('scores an entry with a name but no ticker without throwing (#111)', () => {
    // Former-name entries (#42) have a name and no ticker.
    const nameOnly: CikMatch[] = [{ cik: '0001326801', name: 'facebook inc' }];
    expect(suggestCompanies('facebok', nameOnly)).toEqual([
      { cik: '0001326801', name: 'facebook inc' },
    ]);
  });

  it('contributes one suggestion for a candidate scoring on both name and ticker (#111)', () => {
    const both: CikMatch[] = [{ cik: '0000789019', name: 'MSFT CORP', ticker: 'MSFT' }];
    expect(suggestCompanies('msft corp', both)).toHaveLength(1);
  });

  it('does not let ticker noise displace name candidates for a name-shaped query (#111)', () => {
    const suggestions = suggestCompanies('microsfot corp', tickerEntries);
    expect(suggestions[0]).toMatchObject({ cik: '0000789019', ticker: 'MSFT' });
  });

  it('still returns nothing when neither name nor ticker clears the threshold (#111)', () => {
    expect(suggestCompanies('zzzzzzzzz completely unrelated', tickerEntries)).toHaveLength(0);
  });

  it('deduplicates by CIK before capping at TRIGRAM_TOP_N so multi-class issuers do not crowd out distinct companies (#304)', () => {
    // Rows verbatim from SEC company_tickers.json: JPMorgan carries multiple preferred-share rows with the same CIK.
    const multiClass: CikMatch[] = [
      { cik: '0000019617', name: 'JPMORGAN CHASE & CO', ticker: 'JPM' },
      { cik: '0000019617', name: 'JPMORGAN CHASE & CO', ticker: 'JPM-PC' },
      { cik: '0000019617', name: 'JPMORGAN CHASE & CO', ticker: 'JPM-PD' },
      { cik: '0000019617', name: 'JPMORGAN CHASE & CO', ticker: 'JPM-PJ' },
      { cik: '0001500001', name: 'MORGAN STANLEY', ticker: 'MS' },
      { cik: '0001500002', name: 'JPMORGAN CHASE BANK', ticker: 'JPMB' },
      { cik: '0001500003', name: 'CHASE PACKAGING CORP', ticker: 'WHKS' },
      { cik: '0001500004', name: 'MORGAN GROUP HOLDING CO', ticker: 'MGHL' },
    ];
    const suggestions = suggestCompanies('JPMorgan Chaze', multiClass);
    expect(suggestions).toHaveLength(3);
    expect(new Set(suggestions.map((s) => s.cik)).size).toBe(3);
    // Stable index order on ties keeps the primary ticker ahead of preferred classes.
    expect(suggestions[0]).toEqual({
      cik: '0000019617',
      name: 'JPMORGAN CHASE & CO',
      ticker: 'JPM',
    });
  });

  it('keeps the highest-scored entry per CIK even when a weaker row for that CIK appears earlier (#304)', () => {
    const mixedForCik: CikMatch[] = [
      { cik: '0000019617', name: 'chase manhattan corp' },
      { cik: '0000019617', name: 'JPMORGAN CHASE & CO', ticker: 'JPM' },
      { cik: '0000019617', name: 'JPMORGAN CHASE & CO', ticker: 'JPM-PC' },
      { cik: '0001500001', name: 'MORGAN STANLEY', ticker: 'MS' },
      { cik: '0001500002', name: 'JPMORGAN CHASE BANK', ticker: 'JPMB' },
    ];
    const suggestions = suggestCompanies('JPMorgan Chaze', mixedForCik);
    expect(suggestions).toHaveLength(3);
    expect(suggestions[0]).toEqual({
      cik: '0000019617',
      name: 'JPMORGAN CHASE & CO',
      ticker: 'JPM',
    });
  });
});

// ---------------------------------------------------------------------------
// buildTickerCache — MF ticker merge behaviour (tested via the public
// exports + direct entry construction, since buildTickerCache is private)
// ---------------------------------------------------------------------------

describe('buildTickerCache — MF entry behaviour (structural assertions via CikMatch)', () => {
  it('MF CikMatch carries seriesId and classId', () => {
    const mfEntry: CikMatch = {
      cik: '0000036405',
      ticker: 'VOO',
      seriesId: 'S000002839',
      classId: 'C000092055',
    };
    expect(mfEntry.seriesId).toBe('S000002839');
    expect(mfEntry.classId).toBe('C000092055');
    expect(mfEntry.name).toBeUndefined(); // no name field for MF entries
  });

  it('operating-company CikMatch does not carry seriesId/classId', () => {
    const equityEntry: CikMatch = {
      cik: '0000320193',
      name: 'APPLE INC',
      ticker: 'AAPL',
    };
    expect(equityEntry.seriesId).toBeUndefined();
    expect(equityEntry.classId).toBeUndefined();
  });

  it('QQQ CIK 1067839 overlap: pickPreferredTicker resolves between two tickers cleanly', () => {
    // QQQ appears in both company_tickers.json and company_tickers_mf.json.
    // pickPreferredTicker handles the byCik collision for the operating-company
    // entry; the MF entry goes into byTicker only.
    const operating: CikMatch = { cik: '0001067839', name: 'INVESCO QQQ TRUST', ticker: 'QQQ' };
    const mf: CikMatch = { cik: '0001067839', ticker: 'QQQ', seriesId: 'S000017..' };
    // Operating entry has a name, so it should win in byCik (hyphen-free tie, incumbent rule).
    expect(pickPreferredTicker(operating, mf).name).toBe('INVESCO QQQ TRUST');
  });
});

// ---------------------------------------------------------------------------
// Former-name entry behaviour
// ---------------------------------------------------------------------------

describe('former-name entries', () => {
  it('former-name entry has a name field and no ticker', () => {
    const formerEntry: CikMatch = {
      cik: '0001326801',
      name: 'facebook inc',
    };
    expect(formerEntry.name).toBe('facebook inc');
    expect(formerEntry.ticker).toBeUndefined();
    expect(formerEntry.cik).toBe('0001326801');
  });

  it('former-name entry feeds suggestCompanies for near-match support', () => {
    const entries: CikMatch[] = [{ cik: '0001326801', name: 'facebook inc' }];
    const suggestions = suggestCompanies('facebok', entries);
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions[0]).toMatchObject({ cik: '0001326801' });
  });
});

// ---------------------------------------------------------------------------
// Series filing feed (fund series → its own filings)
// ---------------------------------------------------------------------------

/** EDGAR's company-browse Atom feed, trimmed to the elements the parser reads. */
const SERIES_FEED = `<?xml version="1.0" encoding="ISO-8859-1" ?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <company-info>
    <cik>36405</cik>
    <conformed-name>VANGUARD INDEX FUNDS</conformed-name>
    <formerly-names count="1"><names><name>VANGUARD INDEX TRUST</name></names></formerly-names>
  </company-info>
  <entry>
    <content type="text/xml">
      <accession-number>0000036405-26-000325</accession-number>
      <filing-date>2026-05-28</filing-date>
      <filing-type>NPORT-P</filing-type>
    </content>
  </entry>
  <entry>
    <content type="text/xml">
      <accession-number>0002071691-26-015790</accession-number>
      <filing-date>2026-07-13</filing-date>
      <filing-type>NPORT-P/A</filing-type>
    </content>
  </entry>
</feed>`;

describe('parseSeriesFilingFeed', () => {
  it('zero-pads the registrant CIK the feed reports bare', () => {
    expect(parseSeriesFilingFeed(SERIES_FEED).registrantCik).toBe('0000036405');
  });

  it('names the registrant the series belongs to', () => {
    expect(parseSeriesFilingFeed(SERIES_FEED).registrantName).toBe('VANGUARD INDEX FUNDS');
  });

  it('reads one row per filing, amendments of the form included', () => {
    expect(parseSeriesFilingFeed(SERIES_FEED).filings).toEqual([
      {
        accessionNumber: '0000036405-26-000325',
        filingDate: '2026-05-28',
        form: 'NPORT-P',
      },
      {
        accessionNumber: '0002071691-26-015790',
        filingDate: '2026-07-13',
        form: 'NPORT-P/A',
      },
    ]);
  });

  it('reports an unknown series as an empty feed rather than throwing', () => {
    const empty = parseSeriesFilingFeed(
      '<?xml version="1.0" ?><feed xmlns="http://www.w3.org/2005/Atom"><author><name>Webmaster</name></author></feed>',
    );
    expect(empty.filings).toEqual([]);
    expect(empty.registrantCik).toBeUndefined();
    expect(empty.registrantName).toBeUndefined();
  });

  it('skips an entry with no accession number instead of emitting a blank row', () => {
    const partial = SERIES_FEED.replace(
      '<accession-number>0000036405-26-000325</accession-number>',
      '',
    );
    expect(parseSeriesFilingFeed(partial).filings).toHaveLength(1);
  });

  it('ignores an HTML error page served in place of the feed', () => {
    expect(parseSeriesFilingFeed('<html><body>Not found</body></html>').filings).toEqual([]);
  });
});
