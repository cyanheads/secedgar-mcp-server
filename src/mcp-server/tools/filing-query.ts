/**
 * @fileoverview The grammar of `secedgar_search_filings`' free text, read once for both sides of
 * 2001-01-01 (#333): an AND of OR groups. A pre-2001 filing's text is matched against the parsed
 * query here. From 2001 on EDGAR full-text search evaluates it, and that search has no groups, so
 * the query goes out in a form it reads the same way, or {@link queryRefusal} says why none exists.
 *
 * | Typed | Read as |
 * |:------|:--------|
 * | `a b`, `a AND b`, `+a b` | both required |
 * | `a OR b c` | `a` or `b`, and `c`: OR binds tighter |
 * | `-a`, `NOT a`, `NOT "a b"`, `NOT (a OR b)` | excluded |
 * | `(a OR b)` | a group, when the `(` has a partner; an unpaired one is dropped |
 * | `401(k)`, `(re)insurance`, `(a)(2)` | a word, its parentheses holding no space |
 * | `a & b`, `"a", "b"` | both required, the punctuation between them no term |
 * | `a NEAR(5) b`, `a NEAR (5) b` | within 5 words, on full-text search alone |
 *
 * EDGAR's side of each rule was read from the compiled query its search response echoes.
 *
 * Words beside an OR that look like a phrase left without its quotation marks change nothing in
 * that reading. {@link phraseSearch} gives the query with them quoted, to offer the caller (#376).
 * @module mcp-server/tools/filing-query
 */

import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { OR } from '@/services/edgar/concept-series.js';
import { AND } from '@/services/edgar/fiscal-periods.js';

/** One search term; a phrase's `text` is held without its quotes. */
interface Term {
  kind: 'word' | 'phrase';
  negated: boolean;
  text: string;
}

/** `a NEAR(5) b`: its operands and its operators, a string each, in the order typed. */
interface Near {
  kind: 'near';
  negated: boolean;
  parts: Array<QueryNode | string>;
}

/** Terms joined by AND (`all`) or by OR (`any`), two or more. */
interface Group {
  kind: 'all' | 'any';
  negated: boolean;
  nodes: QueryNode[];
}

type QueryNode = Term | Near | Group;

const isGroup = <N extends QueryNode>(node: N): node is Extract<N, Group> =>
  node.kind === 'all' || node.kind === 'any';

/** Bare words of a query as typed, from `start` to `end`, and the phrase quoting them would make. */
interface LoosePhrase {
  end: number;
  start: number;
  text: string;
}

/** A parsed query. */
export interface FilingQuery {
  /** The {@link loosePhrases} of the text, in order. */
  loose: LoosePhrase[];
  /** The text holds syntax EDGAR full-text search misreads, so it is sent respelled. */
  respelled: boolean;
  /** What to match, or `undefined` when the text holds no term. */
  root: QueryNode | undefined;
  /** Groups nest past {@link MAX_GROUP_DEPTH}, and `root` was left unread. */
  tooDeep: boolean;
  /** The text as parsed. */
  typed: string;
}

/** Why a query cannot be answered over its date range, and what to send instead. */
export interface QueryRefusal {
  /** What to do about it, naming each of {@link searches}. */
  hint: string;
  /** The parts of the query {@link problem} quotes. */
  parts: string[];
  /** The {@link phraseSearch} {@link hint} opens with, apart from {@link searches}, which run together. */
  phrases: string | undefined;
  /** What cannot be evaluated, and why. */
  problem: string;
  /** Complete `query` values that together answer as much of the query as separate searches can. */
  searches: string[];
}

/** Which of a query's two readers its date range uses. */
export interface QueryReaders {
  /** The range reaches before 2001-01-01, where the local scan reads the query. */
  archive: boolean;
  /** The range reaches 2001-01-01, where EDGAR full-text search reads it. */
  fullText: boolean;
}

/** The deepest nesting of groups read, which bounds every recursion over a parsed query. */
const MAX_GROUP_DEPTH = 100;

/** The most replacement searches a refusal lists; past it, the hint describes them. */
const MAX_LISTED_SEARCHES = 8;

/** Curly double quotes made straight: EDGAR full-text search reads a curly one as part of a word. */
export function foldDoubleQuotes(text: string): string {
  return text.replace(/[“”„‟]/g, '"');
}

/** A bare word, and where it stands in the text. */
interface WordToken {
  end: number;
  start: number;
  text: string;
  type: 'word';
}

type Token =
  { type: 'open' | 'close' | 'or' | 'not' } | { type: 'near' | 'phrase'; text: string } | WordToken;

/** The most words read as one phrase left unquoted; more are a sentence, or a list of terms. */
const MAX_LOOSE_WORDS = 5;

const WHITESPACE_RE = /\s/;
/** What makes a run of characters searchable text, `*` included. */
const SEARCHABLE_RE = /[\p{L}\p{N}*]/u;
/** An operator that ends where it stands: before whitespace, a quote, a parenthesis, or the end. */
const OPERATOR_AT_RE = /(?:AND|NOT|OR)(?![^\s"()])/y;
const NEAR_RE = /^NEAR\(\d*\)$/;

/**
 * Digits inside a matched `(...)` pair holding only optional whitespace and ASCII digits, or
 * `undefined` otherwise. Scans forward and stops on the first mismatch so nested `NEAR (` runs
 * stay linear in the text (#347).
 */
function nearDigits(text: string, open: number, close: number): string | undefined {
  let at = open + 1;
  while (at < close && WHITESPACE_RE.test(text[at] ?? '')) at++;
  const digitsStart = at;
  while (at < close) {
    const code = text.charCodeAt(at);
    if (code < 48 || code > 57) break;
    at++;
  }
  const digitsEnd = at;
  while (at < close && WHITESPACE_RE.test(text[at] ?? '')) at++;
  return at === close ? text.slice(digitsStart, digitsEnd) : undefined;
}

/** Each `(`'s closing index and -1 elsewhere, quoted text skipped. */
function parenthesisPartners(text: string): Int32Array {
  const partners = new Int32Array(text.length).fill(-1);
  const open: number[] = [];
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === '"') {
      const close = text.indexOf('"', at + 1);
      if (close < 0) break;
      at = close;
    } else if (char === '(') {
      open.push(at);
    } else if (char === ')') {
      const start = open.pop();
      if (start !== undefined) partners[start] = at;
    }
  }
  return partners;
}

/**
 * Split a query into terms, operators, and the parentheses that group. One forward pass: each
 * character is read a fixed number of times, so linear in the text.
 */
function tokenize(text: string): { depth: number; respelled: boolean; tokens: Token[] } {
  const partners = parenthesisPartners(text);
  const tokens: Token[] = [];
  const groupEnds = new Set<number>();
  let depth = 0;
  let deepest = 0;
  let respelled = false;

  // The run holding the last word start: characters up to whitespace or a quote, and the last
  // searchable one among them.
  let runEnd = 0;
  let lastSearchable = -1;
  const readRun = (at: number) => {
    if (at < runEnd) return;
    lastSearchable = -1;
    for (runEnd = at; runEnd < text.length; runEnd++) {
      const char = text[runEnd] ?? '';
      if (char === '"' || WHITESPACE_RE.test(char)) break;
      if (SEARCHABLE_RE.test(char)) lastSearchable = runEnd;
    }
  };

  // Pairs already seen to touch, directly or through others, one that groups.
  const besideGroup = new Set<number>();

  /**
   * Whether the pair opening a term belongs to a word, as in `(re)insurance` or the section
   * reference `(a)(2)`, rather than grouping. EDGAR matches the reference as adjacent words.
   */
  const opensWord = (open: number, close: number): boolean => {
    readRun(open);
    if (besideGroup.has(open) || close >= runEnd || lastSearchable <= close) return false;
    const touching: number[] = [];
    for (let next = close + 1; text[next] === '('; ) {
      const end = partners[next] ?? -1;
      if (end < 0 || end >= runEnd) {
        for (const pair of touching) besideGroup.add(pair);
        return false;
      }
      touching.push(next);
      next = end + 1;
    }
    OPERATOR_AT_RE.lastIndex = close + 1;
    return !OPERATOR_AT_RE.test(text);
  };

  /** Where the word starting at `start` ends, a pair holding no space passed over whole. */
  const wordEnd = (start: number): number => {
    readRun(start);
    let at = start;
    while (at < runEnd) {
      const char = text[at];
      if (char === ')') break;
      if (char === '(') {
        const close = partners[at] ?? -1;
        if (close < 0 || close >= runEnd) break;
        // `NOT(a)` is an operator and a group.
        if (at > start && at - start <= 3 && /^(?:AND|NOT|OR)$/.test(text.slice(start, at))) break;
        at = close;
      }
      at++;
    }
    return at;
  };

  let at = 0;
  while (at < text.length) {
    const char = text[at] ?? '';
    if (WHITESPACE_RE.test(char)) {
      at++;
    } else if (char === '"') {
      const close = text.indexOf('"', at + 1);
      const end = close < 0 ? text.length : close;
      const typed = text.slice(at + 1, end).trim();
      // EDGAR takes a leading `-`, and an uppercase NOT anywhere, as an exclusion inside a phrase too.
      const phrase = SEARCHABLE_RE.test(typed)
        ? typed.replace(/^-[-\s]*/, '').replace(/\bNOT(?=\s)/g, 'not')
        : '';
      if (phrase !== typed || !phrase) respelled = true;
      if (phrase) tokens.push({ type: 'phrase', text: phrase });
      else tokens.push({ type: 'open' }, { type: 'close' });
      at = end + 1;
    } else if (char === '-') {
      tokens.push({ type: 'not' });
      at++;
    } else if (char === '+') {
      respelled = true;
      at++;
    } else if (char === ')') {
      respelled = true;
      at++;
      if (groupEnds.has(at - 1)) {
        tokens.push({ type: 'close' });
        depth--;
        // Punctuation touching the group's end would stand as a term of its own.
        let tail = at;
        while (tail < text.length && !/[\s"()]/.test(text[tail] ?? '')) {
          if (SEARCHABLE_RE.test(text[tail] ?? '')) {
            tail = at;
            break;
          }
          tail++;
        }
        at = tail;
      }
    } else {
      const close = char === '(' ? (partners[at] ?? -1) : -1;
      if (char === '(' && (close < 0 || !opensWord(at, close))) {
        respelled = true;
        if (close >= 0) {
          tokens.push({ type: 'open' });
          groupEnds.add(close);
          deepest = Math.max(deepest, ++depth);
        }
        at++;
        continue;
      }
      const start = at;
      const end = wordEnd(at);
      const word = text.slice(start, end);
      at = end;
      // EDGAR requires a word its index holds nothing of, such as `&`, and so finds no document.
      if (word === 'AND' || !SEARCHABLE_RE.test(word)) respelled = true;
      else if (word === 'OR') tokens.push({ type: 'or' });
      else if (word === 'NOT') tokens.push({ type: 'not' });
      else if (word === 'NEAR') {
        let open = at;
        while (open < text.length && WHITESPACE_RE.test(text[open] ?? '')) open++;
        const partner = text[open] === '(' ? (partners[open] ?? -1) : -1;
        const digits = partner >= 0 ? nearDigits(text, open, partner) : undefined;
        if (digits !== undefined && !opensWord(open, partner)) {
          respelled = true;
          tokens.push({ type: 'near', text: `NEAR(${digits})` });
          at = partner + 1;
        } else {
          tokens.push({ type: 'word', text: word, start, end });
        }
      } else if (NEAR_RE.test(word)) {
        tokens.push({ type: 'near', text: word });
      } else {
        tokens.push({ type: 'word', text: word, start, end });
      }
    }
  }
  return { tokens, respelled, depth: deepest };
}

/** All that stands between two words side by side: space, or a lone `&`, as in `Johnson & Johnson`. */
const BESIDE_RE = /^\s+(?:&\s+)*$/;

/** Whether `next` carries on from `word`: nothing between them, and no punctuation that parts them. */
const continues = (text: string, word: WordToken, next: WordToken): boolean =>
  BESIDE_RE.test(text.slice(word.end, next.start)) &&
  !/[,;:!?]$/.test(word.text) &&
  !/^['‘]/.test(next.text);

/**
 * A term without the single quotes or end punctuation around it, each run of whitespace one space.
 * EDGAR's index holds none of that: `'net`, `tariffs,`, and `"net sales,"` find what they name.
 */
function bareText(text: string): string {
  let start = 0;
  let end = text.length;
  while (/['‘’]/.test(text[start] ?? '')) start++;
  while (/['’.,;:!?]/.test(text[end - 1] ?? '')) end--;
  return text.slice(start, end).replace(/\s+/g, ' ');
}

/**
 * Each run of two to {@link MAX_LOOSE_WORDS} words side by side whose first or last word an OR
 * joins: a phrase typed without its quotation marks, or words meant one by one, which the text
 * cannot tell apart. `AND`, `+`, `-`, `NOT`, a parenthesis, a quote, and punctuation part words, so
 * this reads the text as typed, before the parse drops them. `joins` holds the tokens beside each
 * OR. Linear in the text.
 *
 * None are given when quoting them would misread the query: an OR joins two words that hold a
 * digit (`10-K OR 10-Q`), like with like; a run is longer; or a run touches a `NEAR()`.
 */
function loosePhrases(
  text: string,
  tokens: readonly Token[],
  joins: ReadonlyArray<readonly [left: number, right: number]>,
): LoosePhrase[] {
  const holdsDigit = (token: Token | undefined) => token?.type === 'word' && /\d/.test(token.text);
  if (joins.some((sides) => sides.every((side) => holdsDigit(tokens[side])))) return [];

  // An OR ends the run before it, so one set serves the last words and the first.
  const joined = new Set(joins.flat());
  const phrases: LoosePhrase[] = [];
  for (let first = 0, last = 0; first < tokens.length; first = last + 1) {
    last = first;
    const lead = tokens[first];
    if (lead?.type !== 'word') continue;
    // A `+`, `-`, or NOT takes the one word after it.
    const signed = tokens[first - 1]?.type === 'not' || text[lead.start - 1] === '+';
    const singleQuoted = /^['‘]/.test(lead.text);
    let word = lead;
    while (!signed && !(singleQuoted && /['’]$/.test(word.text))) {
      const next = tokens[last + 1];
      if (next?.type !== 'word' || !continues(text, word, next)) break;
      word = next;
      last++;
    }
    if (last === first || !(joined.has(first) || joined.has(last))) continue;
    const besideNear = tokens[first - 1]?.type === 'near' || tokens[last + 1]?.type === 'near';
    if (besideNear || last - first >= MAX_LOOSE_WORDS) return [];
    const { start } = lead;
    const { end } = word;
    phrases.push({ start, end, text: bareText(text.slice(start, end)) });
  }
  return phrases;
}

/** Parse a query's free text, its entity token removed and its double quotes straight. */
export function parseFilingQuery(typed: string): FilingQuery {
  const { tokens, respelled: spelled, depth } = tokenize(typed);
  if (depth > MAX_GROUP_DEPTH) {
    return { typed, root: undefined, loose: [], respelled: true, tooDeep: true };
  }
  const joins: Array<[left: number, right: number]> = [];
  let respelled = spelled;
  let at = 0;

  /** The term or group at the cursor, or `undefined` when none starts there or the group is empty. */
  const operand = (): QueryNode | undefined => {
    const token = tokens[at];
    if (token?.type === 'word' || token?.type === 'phrase') {
      at++;
      return { kind: token.type, text: token.text, negated: false };
    }
    if (token?.type !== 'open') return;
    at++;
    const group = sequence();
    at++;
    return group;
  };

  /** Join `left` to what follows it through each NEAR() at the cursor. */
  const nearChain = (left: QueryNode | undefined): QueryNode | undefined => {
    if (tokens[at]?.type !== 'near') return left;
    const near: Near = { kind: 'near', negated: false, parts: left ? [left] : [] };
    for (let token = tokens[at]; token?.type === 'near'; token = tokens[at]) {
      near.parts.push(token.text);
      at++;
      let negated = false;
      while (tokens[at]?.type === 'not') {
        negated = true;
        at++;
      }
      const right = operand();
      if (right) near.parts.push(negated ? { ...right, negated: !right.negated } : right);
    }
    return near;
  };

  /** The clauses up to the end of the group: each is one operand, or the operands OR joins. */
  const sequence = (): QueryNode | undefined => {
    const clauses: QueryNode[][] = [];
    let joined = false;
    let exclusions = 0;
    let lastRead = -1;
    for (let token = tokens[at]; token && token.type !== 'close'; token = tokens[at]) {
      if (token.type === 'not') {
        at++;
        if (++exclusions > 1) respelled = true;
        continue;
      }
      if (token.type === 'or') {
        at++;
        // An operator with no operand beside it is dropped.
        if (exclusions > 0 || joined || clauses.length === 0) respelled = true;
        exclusions = 0;
        joined = clauses.length > 0;
        continue;
      }
      const first = at;
      const node = nearChain(operand());
      if (node) {
        const read = exclusions > 0 ? { ...node, negated: !node.negated } : node;
        if (joined) {
          clauses.at(-1)?.push(read);
          joins.push([lastRead, first]);
        } else {
          clauses.push([read]);
        }
        lastRead = at - 1;
      }
      exclusions = 0;
      joined = false;
    }
    if (joined || exclusions > 0) respelled = true;
    const nodes = clauses.map((clause) => grouped('any', clause));
    return nodes.length > 0 ? grouped('all', nodes) : undefined;
  };

  const root = sequence();
  return { typed, root, loose: loosePhrases(typed, tokens, joins), respelled, tooDeep: false };
}

/**
 * The words and phrases of a query that only requires them, in order, or `undefined` for one that
 * excludes, joins with OR, or holds a `NEAR()`, a wildcard, or nothing.
 */
export function plainTerms({ root }: FilingQuery): string[] | undefined {
  if (!root) return;
  const terms: string[] = [];
  for (const node of root.kind === 'all' && !root.negated ? root.nodes : [root]) {
    if (isGroup(node) || node.kind === 'near' || node.negated || node.text.includes('*')) return;
    terms.push(node.text);
  }
  return terms;
}

/** `nodes` as one node: the single node itself, or a group of them. */
function grouped(kind: Group['kind'], nodes: QueryNode[]): QueryNode {
  const [only] = nodes;
  return only && nodes.length === 1 ? only : { kind, nodes, negated: false };
}

/** A query's node as text this grammar reads back the same way. */
function render(node: QueryNode): string {
  const sign = node.negated ? 'NOT ' : '';
  switch (node.kind) {
    case 'word':
      return `${sign}${node.text}`;
    case 'phrase':
      return `${sign}"${node.text}"`;
    case 'near': {
      const text = node.parts
        .map((part) => (typeof part === 'string' ? part : renderMember(part)))
        .join(' ');
      return node.negated ? `NOT (${text})` : text;
    }
    case 'all':
    case 'any': {
      const text = node.nodes.map(renderMember).join(node.kind === 'any' ? ' OR ' : ' ');
      return node.negated ? `NOT (${text})` : text;
    }
  }
}

/** {@link render}, a group inside another parenthesized. */
function renderMember(node: QueryNode): string {
  return isGroup(node) && !node.negated ? `(${render(node)})` : render(node);
}

/** A group of a {@link Plan}; `from` is the group as typed, for a message to name. */
interface PlanGroup extends Group {
  from: QueryNode;
  negated: false;
  nodes: Plan[];
}

/**
 * A query with every exclusion moved onto its terms and groups of one kind merged, so a group's
 * members are terms and groups of the other kind.
 */
type Plan = Term | Near | PlanGroup;

/** What a group joins its members by once an exclusion of it moves onto them. */
const joinOf = (group: Group, negated: boolean): Group['kind'] =>
  negated === (group.kind === 'all') ? 'any' : 'all';

/** `flip` is whether an exclusion around the node reaches it. */
function planOf(node: QueryNode, flip = false): Plan {
  const negated = node.negated !== flip;
  if (!isGroup(node)) return { ...node, negated };
  const kind = joinOf(node, negated);
  const nodes: Plan[] = [];
  const collect = (group: Group, groupNegated: boolean) => {
    for (const member of group.nodes) {
      const memberNegated = member.negated !== groupNegated;
      if (isGroup(member) && joinOf(member, memberNegated) === kind) collect(member, memberNegated);
      else nodes.push(planOf(member, groupNegated));
    }
  };
  collect(node, negated);
  return { kind, nodes, negated: false, from: { ...node, negated } };
}

/** The parts of a plan that must all hold. */
const clausesOf = (plan: Plan): Plan[] => (plan.kind === 'all' ? plan.nodes : [plan]);

/** Whether EDGAR full-text search can take the term in an OR group. */
const joinable = (plan: Plan): boolean =>
  !isGroup(plan) && plan.kind !== 'near' && !plan.negated && !plan.text.includes('*');

/**
 * A word EDGAR's index holds as one entry, quoted or not. `NEAR()` compares its operands to
 * entries whole, where every other term is split at punctuation as the index was, so any other
 * operand matches nothing.
 */
const INDEX_WORD_RE = /^[\p{L}\p{M}\p{N}_]+(?:[.,:'’][\p{L}\p{M}\p{N}_]+)*$/u;

/** Whether every operator stands between two such words. */
function pairsIndexWords({ parts }: Near): boolean {
  return (
    parts.length % 2 === 1 &&
    parts.every((part, i) =>
      typeof part === 'string'
        ? i % 2 === 1
        : i % 2 === 0 &&
          !isGroup(part) &&
          part.kind !== 'near' &&
          !part.negated &&
          INDEX_WORD_RE.test(part.text),
    )
  );
}

/** What EDGAR full-text search does with a part of the query instead of evaluating it. */
interface Problem {
  does: string;
  parts: string[];
}

/** The first part of the query EDGAR full-text search does not evaluate as typed. */
function fullTextProblem(plan: Plan): Problem | undefined {
  const clauses = clausesOf(plan);
  const groups = clauses.filter((clause): clause is PlanGroup => clause.kind === 'any');
  for (const term of clauses.flatMap((clause) => (isGroup(clause) ? clause.nodes : [clause]))) {
    const parts = [render(term)];
    if (term.kind === 'near') {
      if (!pairsIndexWords(term)) {
        return { does: 'matches NEAR() only between two plain words', parts };
      }
      if (term.negated) return { does: 'cannot exclude a NEAR() pair', parts };
    } else if (!isGroup(term) && term.text.includes('*')) {
      if (term.kind === 'phrase') return { does: 'reads * as text inside a phrase', parts };
      if (term.negated) return { does: 'reads * as text in an exclusion', parts };
    }
  }
  for (const group of groups) {
    if (group.nodes.every(joinable)) continue;
    const parts = [render(group.from)];
    if (group.from.kind === 'all') {
      return { does: 'cannot exclude documents by a group of required terms', parts };
    }
    if (group.nodes.some((node) => node.kind === 'near')) {
      return { does: 'cannot join a NEAR() pair with OR', parts };
    }
    if (group.nodes.some(isGroup)) return { does: 'cannot join a group of terms with OR', parts };
    if (group.nodes.some((node) => node.negated)) {
      return { does: 'cannot join an exclusion with OR', parts };
    }
    return { does: 'reads * as text in an OR group', parts };
  }
  if (groups.length > 1) {
    const parts = groups.map((group) => render(group.from));
    return { does: `takes one OR group per search, not ${groups.length}`, parts };
  }
  return;
}

/** The first `NEAR()` in the plan. */
function firstNear(plan: Plan): Near | undefined {
  if (plan.kind === 'near') return plan;
  if (!isGroup(plan)) return;
  for (const node of plan.nodes) {
    const near = firstNear(node);
    if (near) return near;
  }
  return;
}

/**
 * The plan with each term no split of the query can keep replaced by the nearest one that works:
 * a `NEAR()` pair by its terms, a phrase holding `*` by its words (`loosened`). An exclusion that
 * has none is left out (`dropped`), which only a required part of the query can stand; elsewhere
 * there is no plan.
 */
function searchablePlan(
  plan: Plan,
  readers: QueryReaders,
): { dropped: boolean; loosened: boolean; plan: Plan | undefined } | undefined {
  let dropped = false;
  let loosened = false;
  let lost = false;
  const adapt = (node: Plan, required: boolean): Plan | undefined => {
    if (isGroup(node)) {
      const nodes = node.nodes.flatMap((member) => {
        const adapted = adapt(member, required && node.kind === 'all');
        return adapted ? [adapted] : [];
      });
      return nodes.length > 1 ? { ...node, nodes } : nodes[0];
    }
    if (node.kind === 'near') {
      if (!readers.archive && !node.negated && pairsIndexWords(node)) return node;
    } else if (!readers.fullText || !node.text.includes('*')) {
      return node;
    } else if (node.kind === 'word' && !node.negated) {
      return node;
    }
    if (node.negated) {
      dropped = true;
      if (!required) lost = true;
      return;
    }
    loosened = true;
    if (node.kind === 'near') {
      const nodes = node.parts.filter((part) => typeof part !== 'string');
      return adapt(planOf({ kind: 'all', nodes, negated: false }), required);
    }
    const words = node.text.split(/\s+/);
    // Outside its quotes, a sign or a parenthesis would read as syntax.
    if (!words.every((word) => /^[^-+()][^()]*$/.test(word))) {
      lost = true;
      return;
    }
    const nodes = words.map((word): Term => {
      const text = /^(?:AND|NOT|OR)$/.test(word) ? word.toLowerCase() : word;
      return { kind: 'word', text, negated: false };
    });
    return planOf(grouped('all', nodes));
  };
  const adapted = adapt(plan, true);
  return lost ? undefined : { plan: adapted, dropped, loosened };
}

/** How many alternatives a plan spells out to, each one a set of terms all required or excluded. */
function alternativeCount(plan: Plan): number {
  if (plan.kind === 'any') return plan.nodes.reduce((sum, node) => sum + alternativeCount(node), 0);
  if (plan.kind === 'all') {
    return plan.nodes.reduce((product, node) => product * alternativeCount(node), 1);
  }
  return 1;
}

/** Every combination of one entry from each list, joined in order. */
function combine([first = [], ...rest]: string[][]): string[] {
  return rest.reduce(
    (joined, list) => joined.flatMap((left) => list.map((right) => `${left} ${right}`)),
    first,
  );
}

/** Those alternatives as text. */
function alternatives(plan: Plan): string[] {
  if (plan.kind === 'any') return plan.nodes.flatMap(alternatives);
  if (plan.kind === 'all') return combine(plan.nodes.map(alternatives));
  return [render(plan)];
}

/** A plan's clauses as EDGAR full-text search takes them, no parentheses among them. */
const flatText = (plan: Plan): string => clausesOf(plan).map(render).join(' ');

/**
 * The searches that together answer the plan, each accepted by either reader: one OR group stays,
 * the largest that can, and every other alternative gets a search of its own. `undefined` when
 * they number more than {@link MAX_LISTED_SEARCHES}.
 */
function splitSearches(plan: Plan): string[] | undefined {
  const clauses = clausesOf(plan);
  let kept: Plan | undefined;
  let keptSize = 0;
  for (const clause of clauses) {
    if (clause.kind !== 'any' || clause.nodes.length <= keptSize) continue;
    if (clause.nodes.every(joinable)) {
      kept = clause;
      keptSize = clause.nodes.length;
    }
  }
  const count = clauses.reduce(
    (product, clause) => product * (clause === kept ? 1 : alternativeCount(clause)),
    1,
  );
  if (count > MAX_LISTED_SEARCHES) return;
  return [
    ...new Set(
      combine(clauses.map((clause) => (clause === kept ? [render(clause)] : alternatives(clause)))),
    ),
  ];
}

/** The first part of the query a reader of the range does not evaluate as typed. */
function unreadPart(plan: Plan, readers: QueryReaders): Problem | undefined {
  const near = readers.archive ? firstNear(plan) : undefined;
  if (near) return { does: 'alone reads NEAR()', parts: [render(near)] };
  return readers.fullText ? fullTextProblem(plan) : undefined;
}

/**
 * The query with each of its {@link loosePhrases} quoted and `entity` in front, for a caller who
 * meant phrases, or `undefined` when it has none or the range cannot answer that search either.
 */
export function phraseSearch(
  { loose, typed }: FilingQuery,
  readers: QueryReaders,
  entity: string | undefined,
): string | undefined {
  if (loose.length === 0) return;
  let text = '';
  let at = 0;
  for (const phrase of loose) {
    text += `${typed.slice(at, phrase.start)}"${phrase.text}"`;
    at = phrase.end;
  }
  text = `${text}${typed.slice(at)}`.replace(/\s+/g, ' ').trim();
  const quoted = parseFilingQuery(text);
  if (!quoted.root || unreadPart(planOf(quoted.root), readers)) return;
  // The respelled form drops an AND or a + that kept two words apart, and would read as loose itself.
  const respelled = queryText(quoted);
  const search = parseFilingQuery(respelled).loose.length > 0 ? text : respelled;
  return entity ? `${entity} ${search}` : search;
}

/**
 * What a query that runs says of its {@link loosePhrases}: which terms OR joined and which stayed
 * required, then the {@link phraseSearch}. Authored Markdown; `undefined` when that is.
 */
export function phraseNotice(
  query: FilingQuery,
  readers: QueryReaders,
  entity: string | undefined,
): string | undefined {
  const search = phraseSearch(query, readers, entity);
  if (!query.root || !search) return;
  const shown = (node: Plan): string =>
    escapeMarkdownInline(
      node.kind === 'word' && !node.negated ? bareText(node.text) : renderMember(node),
    );
  const clauses = clausesOf(planOf(query.root));
  const matched = clauses
    .filter((clause): clause is PlanGroup => clause.kind === 'any')
    .map((group) => OR.format(group.nodes.map(shown)));
  const required = clauses.filter((clause) => clause.kind !== 'any' && !clause.negated).map(shown);
  if (required.length > 0) matched.push(`required ${AND.format(required)}`);
  return `OR joins only the word or quoted phrase on each side: this search matched ${matched.join(', and ')}. If you meant phrases, search ${markdown().inlineCode(search).build()}.`;
}

/**
 * Why the readers a date range uses cannot answer the query, or `undefined` when they can.
 * `entity` is the entity token to lead each replacement search with.
 */
export function queryRefusal(
  query: FilingQuery,
  readers: QueryReaders,
  entity: string | undefined,
): QueryRefusal | undefined {
  if (query.tooDeep) {
    return {
      problem: `The query nests groups more than ${MAX_GROUP_DEPTH} deep.`,
      hint: 'Remove the parentheses that only repeat a group.',
      parts: [],
      phrases: undefined,
      searches: [],
    };
  }
  if (!query.root) return;
  const plan = planOf(query.root);
  const refused = unreadPart(plan, readers);
  if (!refused) return;

  const ways: string[] = [];
  if (readers.archive && readers.fullText && firstNear(plan)) {
    ways.push('Start the range at 2001-01-01 to keep NEAR().');
  }
  const searchable = searchablePlan(plan, readers);
  if (searchable?.dropped) {
    ways.push('An exclusion takes a whole word or phrase, each after its own NOT.');
  }
  // How the searches differ from the query, when they do.
  const change = [
    searchable?.dropped && ', without the exclusion',
    searchable?.loosened && ', which finds the words anywhere in a document',
  ]
    .filter(Boolean)
    .join('');
  const split = searchable?.plan ? splitSearches(searchable.plan) : [];
  const searches = (split ?? []).map((text) => (entity ? `${entity} ${text}` : text));
  if (!split) {
    ways.push(
      `Run one search per combination of alternatives (more than ${MAX_LISTED_SEARCHES} here), each with at most one OR group of whole words or phrases, and combine their rows.`,
    );
  } else if (searches.length > 1) {
    ways.push(`Run these searches and combine their rows${change}: ${searches.join(' ; ')}`);
  } else if (searches.length === 1) {
    ways.push(`Search this instead${change}: ${searches[0]}`);
  } else if (!searchable?.dropped) {
    ways.push(
      'Use whole words, one search per alternative, and one word on each side of a NEAR().',
    );
  }
  const phrases = phraseSearch(query, readers, entity);
  const hint = ways.join(' ');
  return {
    problem: `EDGAR full-text search (2001 onward) ${refused.does}: ${refused.parts.join(' and ')}.`,
    hint: phrases
      ? `OR joins only the word or quoted phrase on each side. If you meant phrases, search ${phrases}. Otherwise, ${hint.charAt(0).toLowerCase()}${hint.slice(1)}`
      : hint,
    parts: refused.parts,
    phrases,
    searches,
  };
}

/**
 * The query as it runs: what was typed, unless it holds syntax EDGAR full-text search misreads.
 * Such a query comes back with the same meaning in the flat form that search reads, or with its
 * groups when it has no flat form, which only a range before 2001 answers. Empty with no terms.
 */
export function queryText(query: FilingQuery): string {
  if (!query.root) return '';
  if (!query.respelled) return query.typed;
  const plan = planOf(query.root);
  return fullTextProblem(plan) ? render(query.root) : flatText(plan);
}

/**
 * A term or a filing's converted text as the local scan compares them: in one letter case, its
 * apostrophes straight, since filers use either, and each run of whitespace one space, since line
 * wrapping in the converted text is not the filer's.
 */
const foldForScan = (text: string): string =>
  text.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').toLowerCase();

const isWordChar = (text: string, at: number): boolean => /\w/.test(text[at] ?? '');

/**
 * Compile one term to a matcher over folded filing text. Words and phrases start and end at word
 * boundaries, so `revenue` does not match `unrevenued`; a `*` ending a word matches the rest of it.
 * Matched as text, since a term has no length limit and a regular expression does, but only its
 * {@link bareText}, as full-text search matches it.
 */
function termMatcher({ text }: Term): (document: string) => boolean {
  const term = foldForScan(bareText(text));
  const openEnded = term.endsWith('*');
  // The pieces between words left open by a `*`; a `*` standing alone in a phrase is text.
  const [first = '', ...rest] = (openEnded ? term.slice(0, -1) : term).split(/(?<=[^ ])\*(?= )/);
  const startsWord = isWordChar(term, 0);
  const endsWord = isWordChar(term, term.length - 1);
  const shortestMatch = rest.reduce((length, piece) => length + piece.length, first.length);
  const endsAt = (document: string, start: number): boolean => {
    let end = start + first.length;
    for (const piece of rest) {
      while (isWordChar(document, end)) end++;
      if (!document.startsWith(piece, end)) return false;
      end += piece.length;
    }
    return !(endsWord && isWordChar(document, end));
  };
  return (document) => {
    if (!first) return true;
    let at = document.indexOf(first);
    while (at >= 0 && at + shortestMatch <= document.length) {
      if (!(startsWord && isWordChar(document, at - 1)) && endsAt(document, at)) return true;
      at = document.indexOf(first, at + 1);
    }
    return false;
  };
}

function nodeMatcher(node: QueryNode): (text: string) => boolean {
  if (node.kind === 'near') throw new Error('NEAR() has no reading over a filing’s own text.');
  if (!isGroup(node)) {
    const matches = termMatcher(node);
    return (text) => matches(text) !== node.negated;
  }
  const members = node.nodes.map(nodeMatcher);
  return node.kind === 'all'
    ? (text) => members.every((matches) => matches(text)) !== node.negated
    : (text) => members.some((matches) => matches(text)) !== node.negated;
}

/** Compile a query for the pre-2001 scan: whether a filing's converted text satisfies it. */
export function textMatcher({ root }: FilingQuery): (text: string) => boolean {
  if (!root) return () => true;
  const matches = nodeMatcher(root);
  return (text) => matches(foldForScan(text));
}
