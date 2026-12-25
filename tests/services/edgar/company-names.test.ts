/**
 * @fileoverview Tests for the company-name matching helpers: `normalizeCompanySuffix`
 * (corporate-suffix comparison form), `foldNamePunctuation` (the accent, dash, comma, period,
 * apostrophe, word-internal hyphen and slash, `and`/`&`, whitespace, and leading `the` fold),
 * `joinSpacedInitials` and `containsFromWordStart` (the name passes' initials join and word-start
 * substring test), with their linear-time bounds, `withoutTrailingTag`, and `buildWordOrderIndex`.
 * @module tests/services/edgar/company-names
 */

import { describe, expect, it } from 'vitest';
import {
  buildWordOrderIndex,
  containsFromWordStart,
  foldNamePunctuation,
  joinSpacedInitials,
  nameQuery,
  normalizeCompanySuffix,
  withoutTrailingTag,
  wordOrderQueryKey,
} from '@/services/edgar/company-names.js';
import { expectLinearTime } from '../../support/linear-time.js';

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

// ---------------------------------------------------------------------------
// withoutTrailingTag and buildWordOrderIndex (#236, #352)
// ---------------------------------------------------------------------------

/** Every name is one SEC's ticker file lists, or listed. */
describe('withoutTrailingTag', () => {
  it.each([
    ['AETNA INC /PA/', 'AETNA INC'],
    ['PROGRESSIVE CORP/OH/', 'PROGRESSIVE CORP'],
    ['US BANCORP \\DE\\', 'US BANCORP'],
    ['California BanCorp \\ CA', 'California BanCorp'],
    ['VERTEX PHARMACEUTICALS INC / MA', 'VERTEX PHARMACEUTICALS INC'],
    ['OCA, INC. / DE /', 'OCA, INC.'],
    ['Edenred/ADR', 'Edenred'],
    ['Alight, Inc. / Delaware', 'Alight, Inc.'],
    ['Imperial Petroleum Inc./Marshall Islands', 'Imperial Petroleum Inc.'],
    ['Troops, Inc. /Cayman Islands/', 'Troops, Inc.'],
    ['TOYOTA MOTOR CORP/', 'TOYOTA MOTOR CORP'],
    // The last slash alone starts the tag: the `/S` before it is the company form's.
    ['Pandora A/S / ADR', 'Pandora A/S'],
  ])('drops the tag of %s', (name, expected) => {
    expect(withoutTrailingTag(name)).toBe(expected);
  });

  it.each([
    'Apple Inc.',
    'DATA I/O CORP',
    'CULLEN/FROST BANKERS, INC.',
    'IAC/INTERACTIVECORP',
    'UNIVERSAL DISPLAY CORP PA',
    'M/I HOMES, INC.',
  ])('keeps %s whole', (name) => {
    expect(withoutTrailingTag(name)).toBe(name);
  });
});

describe('buildWordOrderIndex', () => {
  const bard = { cik: '1', name: 'BARD C R INC' };
  const same = { cik: '2', name: 'C R Bard, Inc.' };
  const other = { cik: '3', name: 'HEINZ H J CO' };
  const unnamed = { cik: '4', name: undefined };
  const index = buildWordOrderIndex([bard, same, other, unnamed], ({ name }) => name);
  const named = (query: string) => {
    const key = wordOrderQueryKey(nameQuery(query));
    return key === undefined ? undefined : index.get(key);
  };

  it('finds the entries holding a query’s words in any order, in their own order', () => {
    expect(named('C R Bard')).toEqual([bard, same]);
    expect(named('H.J. Heinz')).toEqual([other]);
  });

  it('finds none for words no name holds, or for one word, which has no order', () => {
    expect(named('Bard Heinz')).toBeUndefined();
    expect(named('Bard')).toBeUndefined();
  });

  it('indexes the name it is given, not the entry’s own', () => {
    const untagged = buildWordOrderIndex([{ name: 'AETNA LIFE INC /PA/' }], ({ name }) =>
      withoutTrailingTag(name),
    );
    expect(untagged.get(wordOrderQueryKey(nameQuery('Life Aetna')) ?? '')).toHaveLength(1);
  });
});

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
