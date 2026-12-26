/**
 * @fileoverview The grammar of `secedgar_search_filings`' free text (#333): what a query is sent as
 * from 2001 on, what a pre-2001 filing's text matches, what neither side can answer, and that the
 * three agree on random queries with evaluators written apart from the parser.
 * @module tests/mcp-server/tools/filing-query
 */

import { describe, expect, it } from 'vitest';
import {
  foldDoubleQuotes,
  parseFilingQuery,
  type QueryReaders,
  queryRefusal,
  queryText,
  textMatcher,
} from '@/mcp-server/tools/filing-query.js';
import { expectLinearTime } from '../../support/linear-time.js';

const FULL_TEXT: QueryReaders = { archive: false, fullText: true };
const ARCHIVE: QueryReaders = { archive: true, fullText: false };
const BOTH: QueryReaders = { archive: true, fullText: true };

const sent = (typed: string) => queryText(parseFilingQuery(foldDoubleQuotes(typed)));
const refusal = (typed: string, readers = FULL_TEXT, entity?: string) =>
  queryRefusal(parseFilingQuery(foldDoubleQuotes(typed)), readers, entity);
const matches = (typed: string, text: string) =>
  textMatcher(parseFilingQuery(foldDoubleQuotes(typed)))(text);

describe('queryText', () => {
  it.each([
    // Grouping parentheses go, whatever touches them.
    ['(a)', 'a'],
    ['((a b)) c', 'a b c'],
    ['(a OR (b OR c)) d', 'a OR b OR c d'],
    ['a (b c)', 'a b c'],
    ['(a OR b), c', 'a OR b c'],
    ['(a OR b)c', 'a OR b c'],
    ['"a b"(c)', '"a b" c'],
    ['(a)OR(b)', 'a OR b'],
    ['revenue(gross OR net)', 'revenue gross OR net'],
    // An unpaired one is dropped.
    ['(a OR b c', 'a OR b c'],
    ['a) b', 'a b'],
    ['( a "b c)', 'a "b c)"'],
    // Exclusions of a group move onto its members.
    ['x NOT(a OR b)', 'x NOT a NOT b'],
    ['x -(a OR "b c" OR (d))', 'x NOT a NOT "b c" NOT d'],
    ['x NOT (NOT a)', 'x a'],
    ['x NOT (a OR -b)', 'x NOT a b'],
    ['x NOT (a) y', 'x NOT a y'],
    ['x NOT -a', 'x NOT a'],
    // A sign or an operator with nothing beside it is dropped.
    ['a AND b', 'a b'],
    ['a AND NOT b', 'a NOT b'],
    ['a + b', 'a b'],
    ['+a +"b c"', 'a "b c"'],
    ['OR a b OR', 'a b'],
    ['a OR OR b', 'a OR b'],
    ['a OR () b', 'a b'],
    ['a NOT', 'a'],
    ['a NOT OR b', 'a OR b'],
    // So is a term with no letter, digit, or * in it, which EDGAR would require and never find.
    ['research & development', 'research development'],
    ['"net sales", "gross margin"', '"net sales" "gross margin"'],
    ['a – b / c', 'a b c'],
    ['a OR & OR b', 'a OR b'],
    ['a NOT & b', 'a NOT b'],
    ['a "&" b', 'a b'],
    ['& , ; a’s ‘b’', 'a’s ‘b’'],
    // Inside a phrase EDGAR reads a leading - and an uppercase NOT as an exclusion.
    ['"NOT  a NOT b"', '"not  a not b"'],
    ['"- a"', '"a"'],
    ['"NOTES CANNOT" (a)', '"NOTES CANNOT" a'],
    ['„a b‟', '"a b"'],
    ['(a NEAR(5) b) c', 'a NEAR(5) b c'],
    ['(a) NEAR() (b)', 'a NEAR() b'],
    // Spaced NEAR (n) / NEAR () variants respell to canonical NEAR(n) / NEAR() (#347).
    ['a NEAR (5) b', 'a NEAR(5) b'],
    ['a NEAR  (5) b', 'a NEAR(5) b'],
    ['a NEAR\t(5) b', 'a NEAR(5) b'],
    ['a NEAR\n(5) b', 'a NEAR(5) b'],
    ['a NEAR( 5 ) b', 'a NEAR(5) b'],
    ['a NEAR ( 5 ) b', 'a NEAR(5) b'],
    ['a NEAR () b', 'a NEAR() b'],
    ['a NEAR( ) b', 'a NEAR() b'],
    ['a NEAR ( ) b', 'a NEAR() b'],
    ['a NEAR (0) b', 'a NEAR(0) b'],
    ['a NEAR (5) b NEAR (3) c', 'a NEAR(5) b NEAR(3) c'],
    ['a NEAR(5) b NEAR (3) c', 'a NEAR(5) b NEAR(3) c'],
    ['"iPod" NEAR (5) nano', '"iPod" NEAR(5) nano'],
    ['iPod NEAR (5) (nano)', 'iPod NEAR(5) nano'],
    ['iPod NEAR (5) nano AND shuffle', 'iPod NEAR(5) nano shuffle'],
    ['(iPod NEAR (5) nano) shuffle', 'iPod NEAR(5) nano shuffle'],
    ['((iPod NEAR (5) nano))', 'iPod NEAR(5) nano'],
    // Inputs on the other side of the rule are NOT proximity operators.
    ['near (5)', 'near 5'],
    ['Near (5)', 'Near 5'],
    ['NEAR (-1)', 'NEAR NOT 1'],
    ['NEAR (abc)', 'NEAR abc'],
    ['NEAR ""', 'NEAR'],
    ['iPod NEAR "" nano', 'iPod NEAR nano'],
    ['NEAR ((5))', 'NEAR 5'],
    ['', ''],
    ['( - ) OR "" NOT', ''],
  ])('sends %s as %j', (typed, expected) => {
    expect(refusal(typed)).toBeUndefined();
    expect(sent(typed)).toBe(expected);
    // What is sent reads back as itself.
    expect(sent(expected)).toBe(expected);
  });

  it.each([
    ['401(k) 13(d)(1) f() NEAR near(5)'],
    ['(re)insurance (non-)GAAP (a)-(b) (a)(b)'],
    ['not a or b and c'],
    ['a  OR b\tc -d NOT "e f" - g'],
    ['"a OR (b)" "a - b" "CANNOT b" "a NOT"'],
    ['a "b c'],
    ['a* b NEAR(12) c NEAR() d'],
    ['"NEAR (5)"'],
    ['NEAR (5)a NEAR (5)(a)'],
    ['a’s ‘b’, S&P AT&T $5 50% and/or'],
  ])('leaves %s as typed', (typed) => {
    expect(refusal(typed)).toBeUndefined();
    expect(sent(typed)).toBe(typed);
  });

  it('sets respelled only when NEAR() whitespace was normalized (#347)', () => {
    expect(parseFilingQuery('a NEAR(5) b').respelled).toBe(false);
    expect(parseFilingQuery('a NEAR() b').respelled).toBe(false);
    for (const spaced of [
      'a NEAR (5) b',
      'a NEAR  (5) b',
      'a NEAR\t(5) b',
      'a NEAR\n(5) b',
      'a NEAR( 5 ) b',
      'a NEAR ( 5 ) b',
      'a NEAR () b',
      'a NEAR( ) b',
      'a NEAR (0) b',
    ]) {
      expect(parseFilingQuery(spaced).respelled, spaced).toBe(true);
    }
  });
});

describe('textMatcher', () => {
  const REPORT = 'Management’s discussion:\nnet   sales of a 401(k) plan (re)insurance unrevenued';

  it.each([
    ["management's", true],
    ['"MANAGEMENT’S Discussion"', true],
    ['"net sales"', true],
    ['"net sal*"', true],
    ['"ne* sales"', true],
    ['"n* s* of"', true],
    ['"ne* of"', false],
    ['"net sal"', false],
    ['revenue', false],
    ['unrev*', true],
    ['401(k)', true],
    ['(re)insurance', true],
    ['NOT revenue', true],
    ['net & sales', true],
    ['net OR revenue', true],
    ['revenue OR NOT plan', false],
    ['NOT (net revenue)', true],
    ['NOT (net plan)', false],
    ['(revenue OR net) (plan OR revenue)', true],
    ['', true],
    ['*', true],
    ['"* sales"', false],
  ])('reads %s over a filing as %s', (typed, expected) => {
    expect(matches(typed, REPORT)).toBe(expected);
  });

  it.each([
    ['a phrase', 'net sales of the company '],
    ['a phrase holding *', 'net sal* of the comp* '],
    ['one word', 'revenue'],
  ])('matches %s 100,000 characters long', (_label, unit) => {
    const term = unit.repeat(Math.ceil(100_000 / unit.length)).trim();
    const text = term.replaceAll('sal*', 'sales').replaceAll('comp*', 'company');
    expect(matches(`"${term}`, `The ${text}.`)).toBe(true);
    // A document that ends partway through it.
    expect(matches(`"${term}`, `The ${text.slice(0, text.length / 2)}.`)).toBe(false);
  });
});

describe('queryRefusal', () => {
  const does = (typed: string, readers = FULL_TEXT) =>
    refusal(typed, readers)?.problem.replace(/^EDGAR full-text search \(2001 onward\) /, '');

  it.each([
    ['(a OR b) (c OR d)', 'takes one OR group per search, not 2: a OR b and c OR d.'],
    ['a OR (b c)', 'cannot join a group of terms with OR: a OR (b c).'],
    ['x NOT (a b)', 'cannot exclude documents by a group of required terms: NOT (a b).'],
    [
      'NOT ((a OR b) c)',
      'cannot exclude documents by a group of required terms: NOT ((a OR b) c).',
    ],
    ['a OR b NOT c OR d', 'cannot join an exclusion with OR: NOT c OR d.'],
    ['a* OR b', 'reads * as text in an OR group: a* OR b.'],
    ['x -a*', 'reads * as text in an exclusion: NOT a*.'],
    ['x "a b*"', 'reads * as text inside a phrase: "a b*".'],
    ['a NEAR(5) b OR c', 'cannot join a NEAR() pair with OR: a NEAR(5) b OR c.'],
    ['x -a NEAR(5) b', 'cannot exclude a NEAR() pair: NOT (a NEAR(5) b).'],
    ['a NEAR(5) "b c"', 'matches NEAR() only between two plain words: a NEAR(5) "b c".'],
    ['a NEAR(5) -b', 'matches NEAR() only between two plain words: a NEAR(5) NOT b.'],
    ['a NEAR(5) non-b', 'matches NEAR() only between two plain words: a NEAR(5) non-b.'],
    ['a NEAR(5)', 'matches NEAR() only between two plain words: a NEAR(5).'],
    ['NEAR(5) a', 'matches NEAR() only between two plain words: NEAR(5) a.'],
    ['a NEAR(5) (b OR c)', 'matches NEAR() only between two plain words: a NEAR(5) (b OR c).'],
    // Spaced NEAR (n) triggers identical full-text refusals (#347).
    [
      'iPod NEAR (5) nano OR Newton',
      'cannot join a NEAR() pair with OR: iPod NEAR(5) nano OR Newton.',
    ],
    ['NOT (iPod NEAR (5) nano)', 'cannot exclude a NEAR() pair: NOT (iPod NEAR(5) nano).'],
    ['x -iPod NEAR (5) nano', 'cannot exclude a NEAR() pair: NOT (iPod NEAR(5) nano).'],
    ['iPod NEAR (5) "a b"', 'matches NEAR() only between two plain words: iPod NEAR(5) "a b".'],
    ['iPod NEAR (5)', 'matches NEAR() only between two plain words: iPod NEAR(5).'],
    ['NEAR (5) nano', 'matches NEAR() only between two plain words: NEAR(5) nano.'],
    [
      'iPod NEAR (5) (nano OR shuffle)',
      'matches NEAR() only between two plain words: iPod NEAR(5) (nano OR shuffle).',
    ],
  ])('names what full-text search does with %s', (typed, expected) => {
    expect(does(typed)).toBe(expected);
    // The same query without NEAR() is one the local scan evaluates.
    if (!typed.includes('NEAR')) expect(refusal(typed, ARCHIVE)).toBeUndefined();
  });

  it.each([
    ['a NEAR(5) b', FULL_TEXT, undefined],
    ['a NEAR(5) b', ARCHIVE, 'alone reads NEAR(): a NEAR(5) b.'],
    ['a NEAR(5) b', BOTH, 'alone reads NEAR(): a NEAR(5) b.'],
    ['a NEAR (5) b', FULL_TEXT, undefined],
    ['a NEAR (5) b', ARCHIVE, 'alone reads NEAR(): a NEAR(5) b.'],
    ['a NEAR (5) b', BOTH, 'alone reads NEAR(): a NEAR(5) b.'],
    ['a NEAR( 5 ) b', ARCHIVE, 'alone reads NEAR(): a NEAR(5) b.'],
    ['a NEAR () b', BOTH, 'alone reads NEAR(): a NEAR() b.'],
    ['c OR (d "a b" NEAR() x*)', ARCHIVE, 'alone reads NEAR(): "a b" NEAR() x*.'],
  ])('reads NEAR() in %s on full-text search alone', (typed, readers, expected) => {
    expect(does(typed, readers)).toBe(expected);
  });

  it.each([
    ['iPod near (5) nano'],
    ['iPod Near (5) nano'],
    ['iPod NEAR (-1) nano'],
    ['iPod NEAR (abc) nano'],
    ['iPod NEAR "" nano'],
    ['iPod NEAR ((5)) nano'],
    ['"NEAR (5)"'],
    ['iPod NEAR (5)a nano'],
    ['iPod NEAR (5)(a) nano'],
  ])('does not treat %s as NEAR() on either side of 2001 (#347)', (typed) => {
    expect(refusal(typed, FULL_TEXT)).toBeUndefined();
    expect(refusal(typed, ARCHIVE)).toBeUndefined();
    expect(refusal(typed, BOTH)).toBeUndefined();
  });

  it('produces identical straddling and pre-2001 refusals for NEAR (5) and NEAR(5) (#347)', () => {
    for (const readers of [ARCHIVE, BOTH]) {
      expect(refusal('iPod NEAR (5) nano', readers, 'cik:320193')).toEqual(
        refusal('iPod NEAR(5) nano', readers, 'cik:320193'),
      );
    }
  });

  it.each([
    ['a NOT (b OR (c d))', FULL_TEXT, ['a NOT b NOT c', 'a NOT b NOT d']],
    ['(a OR b) (c OR d OR e) f', FULL_TEXT, ['a c OR d OR e f', 'b c OR d OR e f']],
    ['a OR (b (c OR (d e)))', FULL_TEXT, ['a', 'b c', 'b d e']],
    ['"a OR b*" OR c', FULL_TEXT, ['a or b*', 'c']],
    ['a NEAR(5) b* c', BOTH, ['a b* c']],
    ['a NEAR(5) "b c*"', ARCHIVE, ['a "b c*"']],
    ['a NEAR(5) "b c*"', FULL_TEXT, ['a b c*']],
    // Nothing equivalent to hand back.
    ['a OR -b*', FULL_TEXT, []],
    ['"a (b*"', FULL_TEXT, []],
    ['NEAR(5)', FULL_TEXT, []],
    ['(a OR b) (c OR d) (e OR f) (g OR h) (i OR j)', FULL_TEXT, []],
  ])('splits %s into searches that need no refusal', (typed, readers, searches) => {
    const refused = refusal(typed, readers, 'cik:1');
    expect(refused?.searches).toEqual(searches.map((search) => `cik:1 ${search}`));
    expect(refused?.hint).not.toBe('');
    for (const search of searches) {
      expect(refused?.hint).toContain(`cik:1 ${search}`);
      expect(refusal(search, readers)).toBeUndefined();
      expect(sent(search)).toBe(search);
    }
  });

  it('says how the searches differ from the query', () => {
    expect(refusal('x -a* "b c*"')?.hint).toBe(
      'An exclusion takes a whole word or phrase, each after its own NOT. Search this instead, without the exclusion, which finds the words anywhere in a document: x b c*',
    );
    expect(refusal('a NEAR(5) b', BOTH)?.hint).toBe(
      'Start the range at 2001-01-01 to keep NEAR(). Search this instead, which finds the words anywhere in a document: a b',
    );
    expect(refusal('a OR (b c)')?.hint).toBe('Run these searches and combine their rows: a ; b c');
  });

  it('reads groups 100 deep and refuses deeper ones on either side', () => {
    const nested = (depth: number) => `${'(a OR '.repeat(depth)}b${')'.repeat(depth)}`;
    expect(refusal(nested(100))).toBeUndefined();
    expect(matches(nested(100), 'b')).toBe(true);
    for (const readers of [FULL_TEXT, ARCHIVE]) {
      expect(refusal(nested(101), readers)?.problem).toBe(
        'The query nests groups more than 100 deep.',
      );
    }
  });
});

/** Seeded so a failure repeats (mulberry32). */
function randomSource(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const PIECES = [...'abcd-+(())', '"a b"', '“c”', 'OR', 'OR', 'NOT', 'AND'];

/**
 * The ruled grammar evaluated over the pieces themselves, never the joined text: an AND of OR
 * groups, evaluated innermost parentheses first.
 */
function ruledValue(pieces: string[], words: ReadonlySet<string>): boolean {
  let row = pieces.map((piece): string | boolean =>
    /[a-d]/.test(piece) ? [...piece.matchAll(/[a-d]/g)].every(([word]) => words.has(word)) : piece,
  );
  /** The value of a run holding no parenthesis, or `undefined` when it holds no term. */
  const flat = (run: Array<string | boolean>): boolean | undefined => {
    const groups: boolean[] = [];
    let excluded = false;
    let joined = false;
    for (const piece of run) {
      if (typeof piece === 'boolean') {
        const holds = piece !== excluded;
        if (joined && groups.length > 0) groups.push(groups.pop() || holds);
        else groups.push(holds);
        excluded = false;
        joined = false;
      } else if (piece === 'OR') {
        excluded = false;
        joined = true;
      } else if (piece === 'NOT' || piece === '-') {
        excluded = true;
      } else if (piece === '()') {
        excluded = false;
        joined = false;
      }
    }
    return groups.length > 0 ? groups.every(Boolean) : undefined;
  };
  for (;;) {
    const close = row.findIndex((piece, i) => piece === ')' && row.lastIndexOf('(', i) >= 0);
    if (close < 0) break;
    const open = row.lastIndexOf('(', close);
    row = [
      ...row.slice(0, open),
      flat(row.slice(open + 1, close)) ?? '()',
      ...row.slice(close + 1),
    ];
  }
  return flat(row) ?? true;
}

/**
 * EDGAR full-text search's reading, as its responses echo it: whitespace and quotes split the text,
 * terms beside an OR pool into one any-of set, a negation there does not count as an exclusion,
 * and a term with no word in it matches nothing.
 */
function edgarValue(text: string, words: ReadonlySet<string>): boolean {
  const terms: Array<'OR' | { excluded: boolean; found: boolean }> = [];
  let excluded = false;
  for (const [piece] of text.matchAll(/-?"[^"]*"?|[^\s"]+/g)) {
    if (piece === 'OR') terms.push('OR');
    else if (piece === 'NOT' || piece === '-') excluded = true;
    else {
      const held = [...piece.matchAll(/[a-z]+/gi)].map(([word]) => word);
      terms.push({
        excluded: excluded || /^"?-/.test(piece),
        found: held.length > 0 && held.every((word) => words.has(word)),
      });
      excluded = false;
    }
  }
  let any: boolean | undefined;
  for (const [i, term] of terms.entries()) {
    if (term === 'OR') continue;
    if (terms[i - 1] === 'OR' || terms[i + 1] === 'OR') any = (any ?? false) || term.found;
    else if (term.found === term.excluded) return false;
  }
  return any ?? true;
}

describe('the readings agree on random queries', () => {
  const DOCUMENTS = Array.from({ length: 16 }, (_, bits) =>
    ['a', 'b', 'c', 'd'].filter((_word, i) => bits & (1 << i)),
  );

  it('answers 3,000 of them as the ruled grammar does, on both sides of 2001', () => {
    const random = randomSource(333);
    const disagreements: string[] = [];
    let sentAsOne = 0;
    let split = 0;
    for (let round = 0; round < 3_000; round++) {
      const pieces = Array.from(
        { length: 1 + Math.floor(random() * 11) },
        () => PIECES[Math.floor(random() * PIECES.length)] ?? '',
      );
      // A group's parentheses touch their terms or stand apart from them.
      const typed = pieces
        .join(' ')
        .replace(/\( /g, (gap) => (random() < 0.5 ? '(' : gap))
        .replace(/ \)/g, (gap) => (random() < 0.5 ? ')' : gap));
      const query = parseFilingQuery(foldDoubleQuotes(typed));
      const matcher = textMatcher(query);
      const refused = queryRefusal(query, FULL_TEXT, undefined);
      const searches = refused ? refused.searches : [queryText(query)];
      if (refused) split++;
      else sentAsOne++;
      for (const words of DOCUMENTS) {
        const held = new Set(words);
        const expected = ruledValue(pieces, held);
        // The one phrase, "a b", is adjacent in every document holding both words.
        if (matcher(words.join(' ')) !== expected) {
          disagreements.push(`${typed} over "${words.join(' ')}"`);
        }
        if (searches.length && searches.some((search) => edgarValue(search, held)) !== expected) {
          disagreements.push(`${typed} sent as ${searches.join(' ; ')} over "${words.join(' ')}"`);
        }
      }
    }
    expect(disagreements).toEqual([]);
    expect(sentAsOne).toBeGreaterThan(750);
    expect(split).toBeGreaterThan(120);
  });
});

describe('reads a query in time linear in its length', () => {
  const fill = (unit: string) => (chars: number) =>
    unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);

  /** Everything a call does with a query before any request, on the readers that do the most. */
  const read = (typed: string) => {
    const query = parseFilingQuery(foldDoubleQuotes(typed));
    queryRefusal(query, FULL_TEXT, 'cik:1');
    queryRefusal(query, BOTH, 'cik:1');
    return queryText(query);
  };

  it.each([
    ['a long digit run', fill('7')],
    ['terms', fill('a ')],
    ['one OR group', fill('a OR ')],
    ['OR groups', fill('a OR b ')],
    ['exclusions', fill('NOT a ')],
    ['signs with no term', fill('-')],
    ['operators with no term', fill('NOT ')],
    ['unpaired openers', fill('(')],
    ['unpaired closers', fill('a)')],
    ['groups side by side', fill('(a)')],
    ['groups with punctuation after them', fill('(a).,')],
    ['groups joined to a word', fill('(a)b')],
    ['a pair inside each word', fill('a(b)')],
    ['nested pairs inside one word', (n: number) => `${'f('.repeat(n / 3)}${')'.repeat(n / 3)}`],
    ['nested groups', (n: number) => `${'( '.repeat(n / 4)}a${' )'.repeat(n / 4)}`],
    ['quotes', fill('"')],
    ['phrases', fill('"NOT a" ')],
    ['one unclosed phrase', (n: number) => `"${fill('- NOT a* ')(n)}`],
    ['one phrase holding *', (n: number) => `"${fill('a* ')(n)}"`],
    ['curly quotes', fill('“a”')],
    ['NEAR() pairs', fill('a NEAR(5) ')],
    ['spaced NEAR (5) pairs', fill('a NEAR (5) ')],
    ['unclosed NEAR ( runs', fill('NEAR ( ')],
    ['nested NEAR ( runs', (n: number) => `${'NEAR ( '.repeat(n / 9)}5${' )'.repeat(n / 9)}`],
    ['NEAR with many spaces before (', (n: number) => `NEAR${' '.repeat(n - 7)}(5)`],
    ['NEAR with spaces inside (', (n: number) => `NEAR(${' '.repeat(n - 7)}5)`],
    ['one long line ending in a break', (n: number) => `${fill('§1 x')(n)}\ny`],
    ['breaks throughout', fill('  \r\n')],
  ])(
    '%s (5k → 320k)',
    (_label, build) => {
      expectLinearTime(read, build, 4_000);
    },
    0,
  );
});
