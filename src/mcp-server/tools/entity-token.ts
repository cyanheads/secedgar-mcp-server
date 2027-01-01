/**
 * @fileoverview Resolve one filing-search scope from a company field or a ticker:/cik: term.
 * Check for competing scopes before any request.
 * @module mcp-server/tools/entity-token
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { resolveFiler } from '@/mcp-server/tools/resolve-filer.js';
import type { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import type { CikMatch } from '@/services/edgar/types.js';

/** A former-name index hit carries only its historical name and CIK. Unlike an unlisted
 * entity-index hit it has no reading. The listing cache used to find it also knows its
 * current name if it is still listed. */
async function namedScope(match: CikMatch, scope: CallScope) {
  const { cik, name, reading } = match;
  if (name && !match.ticker && !reading) {
    const listed = await getEdgarApiService().listedCompany(cik, scope);
    return {
      entityCik: cik,
      reading: listed?.name ? `${listed.name}, former name ${name}` : `former name ${name}`,
    };
  }
  const identity = name && !reading?.includes(name) ? name : undefined;
  return {
    entityCik: cik,
    reading: identity && reading ? `${identity}, ${reading}` : (identity ?? reading),
  };
}

/** A `ticker:` or `cik:` term in a query (#243). */
export interface EntityToken {
  /** Where {@link EntityToken.text} ends in the query. */
  end: number;
  kind: 'ticker' | 'cik';
  /** Led by `-` or a `NOT` term: an exclusion, which no entity scope can express. */
  negated: boolean;
  /** Where {@link EntityToken.text} starts in the query. */
  start: number;
  /** The term as typed, its `+`, `-`, or `NOT ` included. */
  text: string;
  /** What follows the colon, up to the next whitespace, `)`, or `"`. */
  value: string;
}

/** A word boundary, then `ticker:` or `cik:` and a value stopping before whitespace, `)`, or `"`; never backtracks. */
const ENTITY_TOKEN_RE = /\b(ticker|cik):([^\s)"]+)/gi;

/**
 * Expand `[start, end)` outward across immediately enclosing empty `()` or `""`
 * wrappers, given the number of `"` characters strictly before `start`. Quote
 * parity ensures a token between two quoted phrases (`"Apple" ticker:AAPL "Inc"`)
 * never steals their quotes (#299).
 */
function enclosingWrapperSpan(
  query: string,
  start: number,
  end: number,
  quotesBefore: number,
): { lo: number; hi: number } {
  let lo = start;
  let hi = end;
  let qb = quotesBefore;
  while (lo > 0 && hi < query.length) {
    let left = lo;
    while (left > 0 && /\s/.test(query[left - 1] ?? '')) left--;
    let right = hi;
    while (right < query.length && /\s/.test(query[right] ?? '')) right++;
    const open = query[left - 1];
    const close = query[right];
    if (open === '(' && close === ')') {
      lo = left - 1;
      hi = right + 1;
    } else if (open === '"' && close === '"' && (qb - 1) % 2 === 0) {
      lo = left - 1;
      hi = right + 1;
      qb--;
    } else {
      break;
    }
  }
  return { lo, hi };
}

/** Return the start index of a standalone uppercase `NOT` immediately preceding `pos` (across whitespace), or `-1`. */
function precedingNotIndex(query: string, pos: number): number {
  let gap = pos;
  while (gap > 0 && /\s/.test(query[gap - 1] ?? '')) gap--;
  const notStart = gap - 3;
  if (
    gap < pos &&
    notStart >= 0 &&
    query.slice(notStart, gap) === 'NOT' &&
    (notStart === 0 || /[\s(]/.test(query[notStart - 1] ?? ''))
  ) {
    return notStart;
  }
  return -1;
}

/**
 * Every entity token in the query, in order. A `-` or `+` touching the token is part of it, and
 * so is an uppercase `NOT` term before it (EDGAR full-text search reads `NOT` as exclusion) —
 * including `-` or `NOT` immediately before an enclosing `()` or `""` wrapper that
 * `stripEntityToken` peels (#299). One forward scan over the query, so linear in its length.
 */
function entityTokens(query: string): EntityToken[] {
  const tokens: EntityToken[] = [];
  let quoteScan = 0;
  let quotesBefore = 0;
  for (const match of query.matchAll(ENTITY_TOKEN_RE)) {
    const at = match.index;
    const end = at + match[0].length;
    const kind = match[1]?.toLowerCase() === 'cik' ? 'cik' : 'ticker';
    const value = match[2] ?? '';
    const sign = query[at - 1];
    if (sign === '-') {
      tokens.push({
        kind,
        value,
        negated: true,
        text: query.slice(at - 1, end),
        start: at - 1,
        end,
      });
      continue;
    }
    // A `+` is part of the token; a NOT term before it still negates it.
    const lead = sign === '+' ? at - 1 : at;
    const bareNot = precedingNotIndex(query, lead);
    if (bareNot >= 0) {
      const term = query.slice(lead, end);
      tokens.push({
        kind,
        value,
        negated: true,
        text: `NOT ${term}`,
        start: bareNot,
        end,
      });
      continue;
    }
    while (quoteScan < lead) {
      if (query[quoteScan++] === '"') quotesBefore++;
    }
    const wrap = enclosingWrapperSpan(query, lead, end, quotesBefore);
    if (wrap.lo < lead) {
      if (query[wrap.lo - 1] === '-') {
        tokens.push({
          kind,
          value,
          negated: true,
          text: query.slice(wrap.lo - 1, wrap.hi),
          start: wrap.lo - 1,
          end: wrap.hi,
        });
        continue;
      }
      const wrappedNot = precedingNotIndex(query, wrap.lo);
      if (wrappedNot >= 0) {
        tokens.push({
          kind,
          value,
          negated: true,
          text: `NOT ${query.slice(wrap.lo, wrap.hi)}`,
          start: wrappedNot,
          end: wrap.hi,
        });
        continue;
      }
    }
    tokens.push({
      kind,
      value,
      negated: false,
      text: query.slice(lead, end),
      start: lead,
      end,
    });
  }
  return tokens;
}

/**
 * Remove `[start, end)` from `query`, peeling any immediately enclosing empty
 * `()` or `""` wrappers left behind so EFTS never receives empty parens or quotes
 * (#299). Tracks quote parity in one linear pass so a token between two quoted
 * phrases (`"Apple" ticker:AAPL "Inc"`) never steals their quotes.
 */
function stripEntityToken(query: string, start: number, end: number): string {
  let quotesBefore = 0;
  for (let i = 0; i < start; i++) {
    if (query[i] === '"') quotesBefore++;
  }
  const { lo, hi } = enclosingWrapperSpan(query, start, end, quotesBefore);
  return `${query.slice(0, lo)}${query.slice(hi)}`.replace(/\s+/g, ' ').trim();
}

/**
 * The query's one entity token and its free text without it, checked for shape alone, so a bad
 * token fails before any request.
 *
 * One bare token scopes, a `+` before it removed with it. A token led by `-` or `NOT`, or a
 * second token, fails `unsupported_entity_scope`: EDGAR's `ciks` param only scopes in, full-text
 * search ignores a `-ticker:` term, and a second token sent as text matches nothing (#243). A
 * token inside a quoted phrase scopes like a bare one. A `cik:` that is no number fails
 * `invalid_cik` instead of being stripped into an unscoped search (#61).
 */
export function readEntityToken(
  query: string,
  ctx: Context,
  company: string | undefined,
): { text: string; token: EntityToken | undefined } {
  const tokens = entityTokens(query);
  if (company && tokens.length) {
    throw validationError('Both company and a query token scope this search.', {
      reason: 'unsupported_entity_scope',
      recovery: {
        hint: 'Keep company and remove the ticker: or cik: terms from query, or omit company and use one positive token.',
      },
    });
  }
  const negated = tokens.find((token) => token.negated);
  if (negated) {
    throw validationError(
      `Entity targeting token '${negated.text}' is negated; an entity token scopes a search to a company and cannot exclude one.`,
      {
        reason: 'unsupported_entity_scope',
        recovery: {
          hint: "To leave a company out, drop the token and skip the result rows whose cik is that company's.",
        },
      },
    );
  }
  if (tokens.length > 1) {
    throw validationError(
      `The query holds ${tokens.length} entity targeting tokens (${tokens.map((t) => `'${t.text}'`).join(', ')}); a search is scoped to one company.`,
      {
        reason: 'unsupported_entity_scope',
        recovery: { hint: 'Keep one ticker: or cik: token and run one search per company.' },
      },
    );
  }
  const [token] = tokens;
  if (!token) return { text: query, token };
  if (token.kind === 'cik' && !/^\d{1,10}$/.test(token.value)) {
    throw validationError(
      `Entity targeting token 'cik:${token.value}' is not a valid CIK — expected 1-10 digits.`,
      { reason: 'invalid_cik', ...ctx.recoveryFor('invalid_cik') },
    );
  }
  return { text: stripEntityToken(query, token.start, token.end), token };
}

/**
 * Resolve a company or token to a CIK, which the caller applies to EFTS's server-side `ciks` param,
 * so the scope is independent of the document's name text and filings made under a former company
 * name (same CIK) are matched (#35).
 *
 * An unresolved `ticker:` fails with a typed validation error instead of proceeding unscoped: a
 * silently broadened search misleads (#61). A `ticker:` token naming several companies fails the
 * same way, listing them, rather than scoping to the first (#223).
 *
 * `reading` is how `resolveCik` read a ticker spelling EDGAR does not list (#235), for the
 * caller to name beside the CIK in `effectiveQuery`; every page of a search resolves the token
 * again, so it reads the same each time.
 */
export async function resolveSearchScope(
  token: EntityToken | string,
  ctx: Context,
  scope: CallScope,
): Promise<{ entityCik: string; reading?: string | undefined }> {
  if (typeof token === 'string') {
    // As with cik:, a number already identifies the filer. No ticker file is needed.
    if (/^\d+$/.test(token)) {
      if (token.length > 10) {
        throw validationError('A numeric company CIK must have 1–10 digits.', {
          reason: 'invalid_cik',
          recovery: { hint: 'Pass a CIK such as 320193 in company.' },
        });
      }
      return { entityCik: token.padStart(10, '0') };
    }
    // A multiword filer name can identify a manager or a person missing from the ticker file.
    const { candidates, total } = await resolveFiler(getEdgarApiService(), token, scope);
    if (candidates.length > 1) {
      const { list, showing, data } = ambiguousMatches(candidates, { total });
      throw validationError(
        `The company input '${token}' matches multiple filers: ${list}.${showing}`,
        {
          reason: 'ambiguous_company',
          recovery: { hint: 'Set company to one of the listed CIKs.' },
          ...data,
        },
      );
    }
    const [match] = candidates;
    if (!match) {
      const note = nonUsListingNote(token);
      throw notFound(`No filer matched company '${token}'.${note ? ` ${note}` : ''}`, {
        reason: 'company_not_found',
        ...ctx.recoveryFor('company_not_found'),
      });
    }
    return namedScope(match, scope);
  }
  if (token.kind === 'cik') return { entityCik: token.value.padStart(10, '0') };

  const resolved = await getEdgarApiService().resolveCik(token.value, scope);
  if (Array.isArray(resolved) && resolved.length > 1) {
    // The token stops at whitespace, so a fuller name with spaces cannot be retried through it.
    const { list, showing, data } = ambiguousMatches(resolved, { singleToken: true });
    throw validationError(
      `Entity targeting token 'ticker:${token.value}' matches multiple companies: ${list}. Retry with ticker: or cik: and one of these tickers or 10-digit CIKs.${showing}`,
      {
        reason: 'ambiguous_company',
        ...ctx.recoveryFor('ambiguous_company'),
        ...data,
      },
    );
  }
  const match = Array.isArray(resolved) ? resolved[0] : resolved;
  if (!match?.cik) {
    const note = nonUsListingNote(token.value);
    throw validationError(
      `Entity targeting token 'ticker:${token.value}' does not resolve to a known company.${note ? ` ${note}` : ''}`,
      { reason: 'unresolved_ticker', ...ctx.recoveryFor('unresolved_ticker') },
    );
  }
  return namedScope(match, scope);
}
