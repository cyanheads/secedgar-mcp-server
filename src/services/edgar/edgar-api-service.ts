/**
 * @fileoverview Every SEC EDGAR endpoint the tools read, over {@link SecClient}: company and
 * fund resolution, submissions, filings, XBRL, and full-text search, with their caches and
 * the local mirror's point reads.
 * @module services/edgar/edgar-api-service
 */

import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { isRecord, logger, requestContextService, withExtra } from '@cyanheads/mcp-ts-core/utils';
import { parseDocument } from 'htmlparser2';
import { getServerConfig } from '@/config/server-config.js';
import type { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import { getEdgarMirror } from '@/services/edgar/mirror/index.js';
import { untilAborted } from './abort-waits.js';
import { CallScope } from './call-scope.js';
import {
  buildWordOrderIndex,
  isWholeName,
  LAST_EXACT_TIER,
  matchesByCik,
  NAME_TIERS,
  NAME_WORD_CHAR,
  type NameQuery,
  type NameTier,
  nameQuery,
  nameTier,
  SUBSTRING_TIER,
  stripCompanySuffix,
  withoutTrailingTag,
  wordOrderQueryKey,
} from './company-names.js';
import formerNamesData from './data/former-names.json' with { type: 'json' };
import formerTickersData from './data/former-tickers.json' with { type: 'json' };
import {
  EFTS_DEGRADED_REASON,
  eftsBackendError,
  eftsBackendFailure,
  transientEftsError,
} from './efts-errors.js';
import {
  type FailsFileState,
  type FailsMonth,
  type FailsSecurities,
  mergeFailsFiles,
  parseFailsFile,
} from './fails-to-deliver.js';
import {
  type FilingHeaders,
  parseFilingHeaders,
  parseSubmissionHeader,
  type SubmissionHeader,
} from './filing-headers.js';
import {
  buildFormerListedNames,
  formerListingMatches,
  lastListedName,
  listedNameIn,
  reorderedListedNames,
  wholeListedNames,
} from './former-listed-names.js';
import {
  buildFormerTickerIndex,
  type FormerTickerIndex,
  type FormerTickerRow,
  readFormerTicker,
  withEarlierHolderMeta,
  withEarlierHolders,
} from './former-tickers.js';
import { cusipQuery, type ListedCusips, lookUpCusip, readsFails } from './issuer-cusip.js';
import { listedSymbol, readTickerSpelling } from './listing-codes.js';
import { MF_TICKERS_URL, parseTickerFile, TICKERS_URL } from './mirror/types.js';
import type { HeadCutoff } from './response-body.js';
import { unexpectedShape } from './sec-attempt.js';
import { isBudgetEnded, SecClient } from './sec-client.js';
import { trigramScorer } from './trigram-similarity.js';
import type {
  CikMatch,
  CompanyConceptResponse,
  CompanyConceptUnit,
  CompanyFactsResponse,
  EftsEntityAutocompleteResponse,
  EftsEntityHit,
  EftsResponse,
  FilingIndex,
  FilingsRecent,
  FramesResponse,
  FullIndexEntry,
  SubmissionsResponse,
} from './types.js';
import { childText, findTag, findTags } from './xml-nodes.js';

/** The former-ticker asset: what past captures of the ticker file list and today's does not (#237). */
const formerTickerRows: readonly FormerTickerRow[] = formerTickersData as Array<
  [string, string, string, string]
>;

/** A load several calls await: its promise and the scope it runs under. */
interface SharedLoad<T> {
  readonly promise: Promise<T>;
  readonly scope: CallScope;
  /**
   * Each waiting call's one wait on the load. A call that asks again while it waits —
   * `fetch_frames` resolves thousands of tickers at once — joins its own wait, so it
   * holds one abort listener and is charged the load's failure time once.
   */
  readonly waits: Map<CallScope, Promise<T>>;
}

/**
 * How long a failed load of the fund-ticker file stands before one resolution
 * refetches it (#119). A window rather than every resolution: against a
 * persistent 5xx, a per-lookup retry would add three requests and ~3s of backoff
 * to each one. After a rate-limit failure the window stretches to the cool-down.
 */
const FUND_SLICE_RETRY_MS = 60_000;

const DAY_MS = 86_400_000;

/**
 * How long a filer's failed recency read or live point read stands before a point read
 * asks SEC about that filer again, the mirror answering meanwhile (#234): against a
 * persistent 5xx, each filer costs one three-attempt ladder a minute rather than one per read.
 */
const FILER_RETRY_MS = 60_000;

/** Most filers the failure marks hold; past it the mark used longest ago is dropped. */
const FILER_FAILURE_LIMIT = 4_096;

/**
 * How long one call waits for a month's fails-to-deliver files before it goes on with what has
 * come (#329). The wait is outside the call's failure budget, and the two together stay under the
 * MCP SDK client's 60 s default request timeout.
 */
const FAILS_WAIT_MS = 10_000;

/**
 * The longest one load of a month's fails-to-deliver files may run, for the calls that ask after
 * the one that started it. The idle limit alone never ends a body that keeps trickling in.
 */
const FAILS_LOAD_LIMIT_MS = 60_000;

/** How long a month stands with a file unread before a call loads both again (#329). */
const FAILS_RETRY_MS = 60_000;

/** A half-month fails-to-deliver file, as far as it has come. */
interface FailsFile {
  readonly securities: FailsSecurities;
  readonly state: FailsFileState;
}

const UNREAD_FAILS_FILE: FailsFile = { securities: new Map(), state: 'unread' };

/** Months a search for the newest fails-to-deliver files tries, from the last whole one back. */
const NEWEST_FAILS_MONTHS_TRIED = 3;

/**
 * The forms that show a company registered with the SEC: periodic reports of operating companies
 * and funds, registrations of a class of securities, and a successor's notice that it took one over.
 */
const REGISTRANT_FORMS = [
  '10-K',
  '10-KT',
  '10-Q',
  '20-F',
  '40-F',
  '6-K',
  'N-CSR',
  'N-CSRS',
  'N-Q',
  'NPORT-P',
  '8-A12B',
  '8-A12G',
  '10-12B',
  '10-12G',
  '20FR12B',
  '20FR12G',
  '40FR12B',
  '40FR12G',
  '8-K12B',
  '8-K12G3',
];

/** A month's two files as one. */
const failsMonthOf = (files: readonly FailsFile[]): FailsMonth => ({
  files: files.map((file) => file.state),
  securities: mergeFailsFiles(files.map((file) => file.securities)),
});

/** A fails-to-deliver month being loaded. */
interface FailsLoad {
  readonly month: Promise<FailsMonth>;
  readonly sideRead: boolean;
  /** The month as it stands, a file still on its way counting as `unread`. */
  readonly soFar: () => FailsMonth;
}

const MIB = 1_048_576;

/**
 * Most bytes each per-key cache of parsed SEC documents holds, by the estimates below —
 * 480 MiB across the four; past its limit a cache drops the entries used longest ago.
 * Every company-scoped read and every mirror point read (#234) goes through the submissions
 * cache. The full-index share holds the heaviest run of quarters one pre-2001 browse reads
 * (`FULL_INDEX_QUARTER_SCAN_CAP` in `search-filings.tool.ts`, 8: 1999Q1–2000Q4, about
 * 221 MiB by `FULL_INDEX_ROW_BYTES`), so the next page of a browse reads no quarter again:
 * a share smaller than one scan drops each quarter before the repeat reaches it. A month of
 * fails-to-deliver files is about 15,000 symbols, so its share holds seven (#329).
 * Exported for the cache tests.
 */
export const CACHE_BYTE_LIMITS = {
  submissions: 160 * MIB,
  archivePages: 32 * MIB,
  fullIndex: 256 * MIB,
  failsToDeliver: 32 * MIB,
} as const;

/**
 * Estimated heap one value of a parsed filings column set retains (`filings.recent` or an
 * archive page), at least the most measured under Bun or Node. Exported for the cache tests.
 */
export const FILING_VALUE_BYTES = 24;

/**
 * Estimated heap a parsed submissions document retains beyond its `recent` columns (entity
 * metadata, the archive-page manifest), at least the most measured under Bun or Node.
 * Exported for the cache tests.
 */
export const SUBMISSIONS_DOC_BYTES = 4_096;

/**
 * Estimated heap one parsed full-index row retains, at least the most measured under Bun or
 * Node. Exported for the cache tests.
 */
export const FULL_INDEX_ROW_BYTES = 352;

/**
 * Estimated heap one symbol of a parsed fails-to-deliver month retains, at least the most
 * measured under Bun or Node. Exported for the cache tests.
 */
export const FAILS_SECURITY_BYTES = 320;

/** A cached SEC document and when it was read. */
interface Cached<T> {
  at: number;
  data: T;
}

/**
 * A string-keyed map keeping the entries used most recently — a read or a write is a use —
 * whose weights sum to at most `limit`: a write past it drops the entries used longest ago,
 * and an entry heavier than `limit` on its own is not kept. The one eviction mechanism for
 * the per-key document caches (weighed in estimated bytes) and the filer failure marks (one
 * apiece).
 */
class LruMap<V> {
  private readonly entries = new Map<string, { value: V; weight: number }>();
  private readonly limit: number;
  private total = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** The value under `key`, which becomes the entry used most recently. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /**
   * Write `value` as the entry used most recently, then drop the least recently used until
   * the weights fit. A value heavier than the limit is not kept and drops only its own key's
   * earlier entry.
   */
  set(key: string, value: V, weight: number): void {
    this.delete(key);
    if (weight > this.limit) return;
    this.entries.set(key, { value, weight });
    this.total += weight;
    for (const [oldest, entry] of this.entries) {
      if (this.total <= this.limit) break;
      this.entries.delete(oldest);
      this.total -= entry.weight;
    }
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.entries.delete(key);
    this.total -= entry.weight;
  }
}

/** Estimated heap a parsed filings column set retains: each column value at {@link FILING_VALUE_BYTES}. */
function filingColumnsBytes(columns: FilingsRecent): number {
  let values = 0;
  for (const column of Object.values(columns)) {
    if (Array.isArray(column)) values += column.length;
  }
  return values * FILING_VALUE_BYTES;
}

/** Trigram similarity threshold — minimum Dice score to include a candidate suggestion. */
const TRIGRAM_THRESHOLD = 0.3;
/** Maximum number of near-match suggestions to include. */
const TRIGRAM_TOP_N = 3;

/** Raw entry from SEC's company_tickers_mf.json (columnar with a `fields` array). */
interface MfTickerFile {
  data: Array<[number, string, string, string]>;
  fields: string[];
}

/** An operating-company ticker, from company_tickers.json or a mirror row carrying a name. */
interface EquityRow {
  cik: string;
  kind: 'equity';
  name: string;
  ticker: string;
}

/**
 * An ETF or mutual-fund ticker. Its CIK is the registrant trust, which is 1:many
 * with the series it holds, so a fund row never maps the CIK back to one symbol.
 * The live fund file carries series and class; the mirror stores the bare ticker → CIK.
 */
interface FundRow {
  cik: string;
  classId?: string;
  kind: 'fund';
  seriesId?: string;
  ticker: string;
}

type TickerIndexRow = EquityRow | FundRow;

/**
 * The live fund-ticker file's contribution to the index. A failed load holds no
 * rows and a `retryAt` — the earliest instant a resolution refetches the file.
 */
interface FundSlice {
  retryAt: number | undefined;
  rows: FundRow[];
}

/** The fund slice where nothing is read live: strict mirror mode. */
const NO_LIVE_FUNDS: FundSlice = { retryAt: undefined, rows: [] };

/** Indexed ticker data for O(1) lookups. */
interface TickerCache {
  allEntries: CikMatch[];
  /** The rows the index was built from, bar the live fund slice — a fund-slice retry rebuilds on them without refetching. */
  baseRows: TickerIndexRow[];
  byCik: Map<string, CikMatch>;
  /** Fund series ID → registrant. Built from company_tickers_mf.json, so it covers only series with a listed share class. */
  bySeriesId: Map<string, CikMatch>;
  byTicker: Map<string, CikMatch>;
  /** Symbols the ticker file listed in a past monthly capture for a holder it no longer lists them for, from the committed asset (#237). */
  formerTickers: FormerTickerIndex;
  /** Set while the live fund slice is missing after a failed load: when a resolution may refetch it (#119). */
  fundRetryAt: number | undefined;
  /** Zero-padded CIKs currently listed in company_tickers.json or company_tickers_mf.json (#366). */
  listedCiks: ReadonlySet<string>;
  /** When `baseRows` loaded. The index expires a TTL after it; a fund-slice retry leaves it alone. */
  loadedAt: number;
}

/** One ticker index's word-order keys (#236): of every name, and of each tagged one without its tag. */
interface WordOrderIndexes {
  readonly untagged: ReadonlyMap<string, readonly CikMatch[]>;
  readonly written: ReadonlyMap<string, readonly CikMatch[]>;
}

/** A candidate suggestion from the trigram scan on no-result name search. */
export interface CompanySuggestion {
  cik: string;
  name?: string;
  ticker?: string;
}

/** A resolved candidate from EFTS entity-autocomplete (`resolveEntityByName`). */
export interface EntityNameMatch {
  cik: string;
  /** The entity's name, without the ticker list SEC appends to a listed entity's (#236). */
  name: string;
  /** The first ticker SEC lists for the entity; absent when it lists none. */
  ticker?: string;
}

/** What EFTS entity-autocomplete answers for a name: its first page of hits and its count. */
export interface EntityNameResolution {
  /** The hits SEC returned (its first 10), in relevance order, deduped by CIK. */
  matches: EntityNameMatch[];
  /**
   * SEC's `hits.total` for the name, which counts past the hits returned; `relation: 'gte'`
   * makes `value` a floor. Absent when the response carries none, or one with no numeric
   * `value` (#230).
   */
  total: { value: number; relation: string } | undefined;
}

/**
 * An entity-index hit's name and first ticker (#236). SEC writes a listed entity's tickers
 * after its name (`SCHWAB CHARLES CORP (SCHW, SCHW-PJ, SCHW-PD)`) and again in a `tickers`
 * field its schema does not document (`SCHW, SCHW-PJ, SCHW-PD`). That field is the
 * authority: only the parenthetical repeating it is cut, so one SEC lists no tickers for
 * (`DEERFIELD HOLDINGS INC (DE)`) stays in the name and never becomes a ticker.
 */
function splitEntityTickers(
  source: EftsEntityHit['_source'],
): Pick<EntityNameMatch, 'name' | 'ticker'> {
  const tickers = typeof source.tickers === 'string' ? source.tickers : '';
  const ticker = tickers.split(',')[0]?.trim();
  if (!ticker) return { name: source.entity };
  const listed = ` (${tickers})`;
  return {
    name: source.entity.endsWith(listed) ? source.entity.slice(0, -listed.length) : source.entity,
    ticker,
  };
}

/** A filer whose 10-K subsidiaries exhibit (EX-21) holds a name (`findSubsidiaryParents`). */
export interface SubsidiaryParent {
  /** Accession number of the newest such 10-K. */
  accessionNumber: string;
  cik: string;
  /** Filing date of the newest such 10-K (YYYY-MM-DD). */
  filingDate: string;
  /** The filer's name as that 10-K records it; absent when it records none for this CIK. */
  name?: string;
  /** The filer's ticker in SEC's ticker file; absent when the file lists none. */
  ticker?: string;
}

/** A subsidiaries exhibit's type: `EX-21`, `EX-21.1`, never `EX-210`. */
const SUBSIDIARIES_EXHIBIT = /^EX-21(?!\d)/i;

/**
 * The name a full-text hit's `display_names` records for `cik` (`ROPER TECHNOLOGIES INC
 * (ROP)  (CIK 0000882835)` → `ROPER TECHNOLOGIES INC`), or `undefined` when none names it.
 */
function filerNameIn(displayNames: readonly string[] | undefined, cik: string): string | undefined {
  const entry = displayNames?.find((name) => name.includes(`(CIK ${cik})`));
  return entry === undefined ? undefined : cleanDisplayName(entry);
}

/**
 * `name` as the phrase `findSubsidiaryParents` searches for: in double quotes, with any
 * double quote inside it dropped, since one would end the phrase early.
 */
export function subsidiaryPhrase(name: string): string {
  return `"${name.replaceAll('"', '').trim()}"`;
}

/** One fund series of a registrant, as listed in company_tickers_mf.json. */
export interface FundSeriesEntry {
  seriesId: string;
  /** Ticker of the first listed share class of the series. */
  ticker: string | undefined;
}

/** A registrant's filings of one form type, scoped to a single fund series. */
export interface SeriesFilingFeed {
  filings: Array<{ accessionNumber: string; filingDate: string; form: string }>;
  /** Registrant trust the series belongs to. Absent when the series is unknown to EDGAR. */
  registrantCik: string | undefined;
  registrantName: string | undefined;
}

// ---------------------------------------------------------------------------
// Near-match company suggestions
// ---------------------------------------------------------------------------

/**
 * Run a trigram similarity scan over the in-memory entry set. Each entry is scored
 * on its name, on its name without the corporate suffix, which a caller leaves off
 * (`Nvidea` is nearer `nvidia` than `nvidia corp`, and a three-letter ticker than
 * either), and on its ticker, and keeps the highest — one ranked,
 * deduped, TRIGRAM_TOP_N-capped list rather than two disjoint ones, so a strong
 * ticker match can outrank a weak name match and vice versa (#111). An entry
 * missing either field is simply not scored on it: former-name entries carry a
 * name and no ticker. Returns up to TRIGRAM_TOP_N candidates whose Dice score
 * meets TRIGRAM_THRESHOLD, sorted descending.
 */
export function suggestCompanies(query: string, allEntries: CikMatch[]): CompanySuggestion[] {
  const similarity = trigramScorer(query.toLowerCase());
  const scored: Array<{ score: number; entry: CikMatch }> = [];

  for (const entry of allEntries) {
    const name = entry.name?.toLowerCase();
    const bare = name && stripCompanySuffix(name);
    const score = Math.max(
      name ? similarity(name) : 0,
      bare ? similarity(bare) : 0,
      entry.ticker ? similarity(entry.ticker.toLowerCase()) : 0,
    );
    if (score >= TRIGRAM_THRESHOLD) {
      scored.push({ score, entry });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  // Dedup by CIK while walking descending scores, stopping once TRIGRAM_TOP_N distinct
  // CIKs are collected — keeps the highest-scored (first-in-index on tie) entry per CIK (#304).
  const seen = new Set<string>();
  const suggestions: CompanySuggestion[] = [];
  for (const { entry } of scored) {
    if (seen.has(entry.cik)) continue;
    seen.add(entry.cik);
    suggestions.push({
      cik: entry.cik,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      ...(entry.ticker !== undefined ? { ticker: entry.ticker } : {}),
    });
    if (suggestions.length >= TRIGRAM_TOP_N) break;
  }
  return suggestions;
}

class EdgarApiService {
  /** Every request the service makes: one pacer and one rate-limit gate for the process. */
  readonly sec = new SecClient();
  private tickerCache: TickerCache | undefined;
  private tickerCacheLoad: SharedLoad<TickerCache> | undefined;
  /**
   * Per-CIK submissions doc cache, keyed by padded CIK (TTL = EDGAR_TICKER_CACHE_TTL), holding at
   * most `CACHE_BYTE_LIMITS.submissions`. Mirror point reads take each filer's recency from it
   * (#234), so every filer the mirror serves passes through it.
   */
  private readonly submissionsCache = new LruMap<Cached<SubmissionsResponse>>(
    CACHE_BYTE_LIMITS.submissions,
  );
  /** The newest XBRL acceptance each cached submissions document records, worked out once per document (#234). */
  private readonly xbrlRecency = new WeakMap<SubmissionsResponse, number>();
  /**
   * Each ticker index's word-order keys, built on the first query that reaches the tier (#236):
   * of its names as written, and of its tagged names without their tag (#352).
   */
  private readonly wordOrderIndexes = new WeakMap<readonly CikMatch[], WordOrderIndexes>();
  /** The names the ticker file used to list companies under, from the committed asset (#352). */
  private readonly formerListedNames = buildFormerListedNames(formerTickerRows);
  /**
   * Filers whose recency read or live point read SEC just failed, keyed by padded CIK, each
   * mapped to the instant the mirror stops answering for it unasked (#234), at most
   * {@link FILER_FAILURE_LIMIT} of them.
   */
  private readonly filerFailures = new LruMap<number>(FILER_FAILURE_LIMIT);
  /** Each filer's recency read in flight, which the point reads asking meanwhile share (#234). */
  private readonly recencyLoads = new Map<string, SharedLoad<number | undefined>>();
  /**
   * Per-page submissions archive cache, keyed by page name (TTL = EDGAR_TICKER_CACHE_TTL),
   * holding at most `CACHE_BYTE_LIMITS.archivePages`.
   */
  private readonly archivePageCache = new LruMap<Cached<FilingsRecent>>(
    CACHE_BYTE_LIMITS.archivePages,
  );
  /**
   * Per-quarter full-index cache, keyed by `${year}Q${quarter}` (TTL = EDGAR_TICKER_CACHE_TTL),
   * holding at most `CACHE_BYTE_LIMITS.fullIndex`.
   */
  private readonly fullIndexCache = new LruMap<Cached<FullIndexEntry[]>>(
    CACHE_BYTE_LIMITS.fullIndex,
  );
  /**
   * Fails-to-deliver months, keyed by `YYYY-MM`, each standing until `until`: the ticker-cache
   * TTL, or {@link FAILS_RETRY_MS} with a file unread. Holds at most
   * `CACHE_BYTE_LIMITS.failsToDeliver` (#329).
   */
  private readonly failsCache = new LruMap<{ data: FailsMonth; until: number }>(
    CACHE_BYTE_LIMITS.failsToDeliver,
  );
  /** Each fails-to-deliver month being loaded, which the calls asking meanwhile share. */
  private readonly failsLoads = new Map<string, FailsLoad>();

  /** Stop the SEC client's pacer ({@link SecClient.dispose}). */
  dispose(): void {
    this.sec.dispose();
  }

  // --- CIK Resolution ---

  /**
   * Resolve a query (ticker, name, or CIK) to company match(es).
   * - Numeric input → direct CIK lookup
   * - 1-5 letters in any case, or anything typed in uppercase → the ticker lookup (O(1)):
   *   the symbol as listed, else a share class written with a period or a slash in its
   *   hyphenated form (#110, #334), with a `reading` naming any earlier, different holder of
   *   the symbol (#237)
   * - Typed in uppercase, unlisted → the ticker-spelling readings (`readTickerSpelling`,
   *   #235): a US venue code dropped (`UEC.N`), a preferred class run together (`CFGPH`), a
   *   root listed only as classes (`GLOP`), each match carrying `reading`; a non-US listing
   *   (`7203.T`) is no match
   * - No letter or digit (`.`, `'`) → no match
   * - Otherwise → name search (exact as written; exact once both sides are folded
   *   (`foldNamePunctuation`); exact once spaced initials join; prefix of the joined form
   *   ending at a word boundary; substring as written starting at one — resolved within the
   *   best tier a current name reaches). Typed in
   *   uppercase, a former ticker (#237) answers ahead of it unless a current name is the
   *   input exactly, or the former holder is listed no more and the names find one company, by
   *   a current name the input starts (with a `reading` naming that holder) or by a former name
   *   the input is
   * - No name tier matching and two or more words → the word-order tier (#236)
   * - Then, for input not typed in uppercase, the ticker lookup, then a former ticker
   * - Then the name fallback (`resolveNameFallback`, #352), which a caller that asks EDGAR's
   *   entity index leaves out here and runs after it
   * Returns a single match, an array of multiple matches, or an empty array (no match).
   * Multiple matches are every candidate of that tier, deduplicated by CIK, current names
   * first (after a former name the query is exactly, when the current ones only hold it inside
   * them), never cut: a consumer shows the first ten through `ambiguousMatches` and counts
   * the rest, which a cut here would hide (#229).
   * On no-result name search, the returned empty array carries `suggestions` on
   * the thrown error at the handler layer — call `suggestCompanies` there.
   */
  async resolveCik(
    query: string,
    scope: CallScope,
    { nameFallback = true }: { nameFallback?: boolean } = {},
  ): Promise<CikMatch | CikMatch[]> {
    const cache = await this.getTickerCache(scope);
    const trimmed = query.trim();

    // Numeric → CIK
    if (/^\d+$/.test(trimmed)) {
      const padded = trimmed.padStart(10, '0');
      const match = cache.byCik.get(padded);
      if (match) return withEarlierHolderMeta(match, cache);
      // CIK may be valid even if absent from the tickers file (e.g. individual filers) —
      // return a CIK-only match and let the caller resolve identity from submissions.
      return { cik: padded };
    }

    // A listed symbol (ETF/MF tickers from company_tickers_mf.json included) answers first for
    // short alphabetic input in any case, and for any input typed in uppercase, so a reading
    // or the period fold never takes a symbol the file lists; brokers and market-data sites
    // write BRK.B or BRK/B where the file lists BRK-B, and no registrant has two of the forms on
    // file (#110, #334).
    const upper = trimmed.toUpperCase();
    const typedUpper = trimmed === upper;
    // The listing always answers; a symbol an earlier, different company held carries a reading
    // naming it (`XOM` stays ExxonMobil Holdings Corp and names EXXON MOBIL CORP, #237).
    const listed = listedSymbol(upper, cache.byTicker);
    if (listed && (typedUpper || /^[A-Z]{1,5}$/.test(upper))) {
      const holder = withEarlierHolders(listed, cache);
      return typedUpper ? holder : withNamesakes(trimmed, holder, cache.allEntries);
    }

    // Uppercase spellings vendors write for listed symbols, ahead of the name passes, which
    // otherwise read `GS.K` as GSK plc through the period fold (#235).
    const reading = readTickerSpelling(trimmed, cache);
    if (reading !== undefined) return reading;

    // An uppercase symbol the file no longer lists reads as the company that held it last
    // (#237), weighed against the name passes below.
    const formerTicker = typedUpper ? readFormerTicker(trimmed, cache) : undefined;

    // A query with no letter or digit names no company: `.` would fold to an empty string
    // that starts every name (#219).
    if (!NAME_WORD_CHAR.test(trimmed)) return [];

    // Name search, tiered exact as written → exact once folded → exact once initials join →
    // prefix → substring. The three exact tiers also accept a suffix-normalized equality
    // (#107) and the registry name minus its terminal suffix, so `Apple` names `Apple Inc.`
    // exactly (#155); the query's own suffix is never dropped, so `Toro Co` never meets
    // `TORO CORP.`. The folded tier compares both sides folded (`foldNamePunctuation`): spelled
    // in ASCII, commas, periods, and apostrophes deleted, word-internal hyphens and slashes
    // spaced, `and` written `&`, whitespace runs collapsed, and a leading "the " dropped (#210,
    // #219, #326, #334); the joined tier and the prefix tier read that form with each run of
    // one-letter words joined (`j m smucker co` → `jm smucker co`, #219). Each tier ranks above
    // the looser one after it, so
    // `McGraw Hill, Inc.` never ties a former name equal to it only once folded, and
    // `US Gold` (U.S. GOLD CORP.) never ties McEwen's former `u s gold corp`, equal only once
    // joined. No hit starts or ends inside a word of the name (#218): a prefix ends at a
    // word boundary — `helix acquisition corp ii` is not a prefix of
    // `helix acquisition corp iii` — and a substring, matched as written, starts at one, so
    // `SY Bancorp` never names Embassy Bancorp; a query ending mid-word (`Berkshire Hath`)
    // still matches there when the name as written contains it.
    const forms = nameQuery(trimmed);

    // Current names are registry rows, which carry a ticker; former names (the committed
    // asset) carry none. Resolution runs within the best tier a current name reaches —
    // several CIKs there are the ambiguity, and the tiers below are not listed. A former
    // name joins at that tier or better but never outranks a current name, so a company
    // is never silently swapped for a former holder of its name; former names decide
    // alone only when no current name matches (#155).
    const current: Record<NameTier, CikMatch[]> = { 0: [], 1: [], 2: [], 3: [], 4: [] };
    const former: Record<NameTier, CikMatch[]> = { 0: [], 1: [], 2: [], 3: [], 4: [] };
    for (const entry of cache.allEntries) {
      if (!entry.name) continue;
      const tier = nameTier(entry.name, forms);
      if (tier === undefined) continue;
      (entry.ticker === undefined ? former : current)[tier].push(entry);
    }

    const bestCurrent = NAME_TIERS.find((tier) => current[tier].length > 0);
    const exactCurrent = bestCurrent !== undefined && bestCurrent <= LAST_EXACT_TIER;
    const formerIn = (within: (tier: NameTier) => boolean) =>
      NAME_TIERS.filter(within).flatMap((tier) => former[tier]);
    const exactFormer = formerIn((tier) => tier <= LAST_EXACT_TIER);
    // Where the current names only hold the query inside them, a former name the query is exactly
    // is listed first, so the ten a consumer shows of a long ambiguity hold it (`Square`: Block,
    // Inc., once Square, Inc., beside ten names with "Square" in them).
    const candidates =
      bestCurrent === undefined
        ? (NAME_TIERS.map((tier) => former[tier]).find((hits) => hits.length > 0) ?? [])
        : bestCurrent < SUBSTRING_TIER
          ? [...current[bestCurrent], ...formerIn((tier) => tier <= bestCurrent)]
          : [
              ...exactFormer.map(
                (entry) => current[bestCurrent].find(({ cik }) => cik === entry.cik) ?? entry,
              ),
              ...current[bestCurrent],
              ...formerIn((tier) => tier > LAST_EXACT_TIER && tier <= bestCurrent),
            ];

    const named = matchesByCik(candidates);
    // The former ticker answers ahead of the names (`BK` is BNY, not BK Technologies, whose
    // name only starts with it; `STR` starts many names) unless a current name is the input
    // exactly (`CHUBB` is Chubb Ltd, not CommerceHub), or its holder is listed no more and the
    // names find one company (`DINE` stays Dine Brands, not Rewards Network) (#237). A current
    // name that only holds the input inside it is no such find (`FDC` is First Data, not
    // FDCTech), nor a former name that is not exactly the input: `KED` is Kayne Anderson Energy
    // Development, not SurgePays, once Mar Ked Mineral Exploration.
    const findsOne =
      named.length === 1 &&
      ((bestCurrent !== undefined && bestCurrent < SUBSTRING_TIER) || exactFormer.length > 0);
    if (formerTicker && !exactCurrent && (formerTicker.ticker !== undefined || !findsOne)) {
      return formerTicker;
    }
    // Current names that only hold the query inside them lose to a company the ticker file used to
    // list under exactly that name: `Health Net` is HEALTH NET INC, not Mobile-health Network
    // Solutions (#353). A current name that is the query but for its trailing tag keeps it.
    if (
      bestCurrent === SUBSTRING_TIER &&
      !current[SUBSTRING_TIER].some(({ name }) => name && isWholeName(name, forms))
    ) {
      const whole = wholeListedNames(forms, this.formerListedNames);
      const listedBefore = formerListingMatches(trimmed, whole, this.formerListedNames, cache);
      if (listedBefore.length > 0) {
        // When a caller asks EDGAR's entity index on a miss (`nameFallback: false`), defer to it
        // so both `company_search` and `resolveFiler` consult the index alongside the former
        // listed name (#353).
        if (!nameFallback && exactFormer.length === 0) {
          return [];
        }
        // Another company's former name the query is exactly stays beside it, under its current
        // listing when it has one.
        const exactCurrentOrFormer = exactFormer.map(
          (entry) => cache.byCik.get(entry.cik) ?? entry,
        );
        return oneOrAllWithEarlier(matchesByCik([...listedBefore, ...exactCurrentOrFormer]), cache);
      }
    }
    const [firstNamed] = named;
    if (firstNamed) {
      if (named.length === 1) {
        const enriched = withEarlierHolderMeta(firstNamed, cache);
        return formerTicker && !exactCurrent && bestCurrent !== undefined
          ? withFormerHolder(trimmed, enriched, formerTicker)
          : enriched;
      }
      return named;
    }

    // When no tier reaches any name, a query of two or more words may reorder one: SEC writes
    // `SCHWAB CHARLES CORP` for `Charles Schwab` (#236). Current names before former ones (#155).
    const reordered = this.reordered(forms, cache.allEntries, 'written');
    if (reordered.length > 0) return oneOrAllWithEarlier(reordered, cache);

    // A symbol typed in mixed or lower case, outside the short alphabetic shape, keeps the name
    // passes ahead of its ticker lookup (`brk.b`, `Bf.b`), and so does a former ticker (`amrk`,
    // while `bk` keeps the name passes' BK Technologies, #237).
    if (listed) return withEarlierHolders(listed, cache);
    const spelledLower = typedUpper ? undefined : readFormerTicker(trimmed, cache);
    if (spelledLower) return spelledLower;

    if (!nameFallback) return [];
    return oneOrAllWithEarlier(await this.resolveNameFallback(trimmed, scope), cache);
  }

  /**
   * {@link resolveCik}'s last pass (#352): the companies `name` finds once every pass over the
   * names listed today has missed. The first of these to find one decides:
   * - a name listed today, whole but for its trailing tag (`BancFirst Corporation` for
   *   `BANCFIRST CORP /OK/`)
   * - a name SEC's ticker file used to list, whole or whole but for its tag (`Twitter`, `Aetna`
   *   for `AETNA INC /PA/`), each match carrying `reading`
   * - a current or former name with a tag, its words in any order once the tag drops
   *   (`D.R. Horton` for `HORTON D R INC /DE/`)
   * - a name the file used to list, read the same way (`C R Bard` for `BARD C R INC /NJ/`)
   *
   * A caller that asks EDGAR's entity index runs this after it, since the index knows filers the
   * ticker file never listed, such as the adviser that files a delisted parent's 13Fs. Empty for a
   * name that spells a listed ticker in another case: `brk`, the root of BRK-A and BRK-B, is not
   * BRK, Inc.
   */
  async resolveNameFallback(name: string, scope: CallScope): Promise<CikMatch[]> {
    const cache = await this.getTickerCache(scope);
    const trimmed = name.trim();
    if (!NAME_WORD_CHAR.test(trimmed)) return [];
    if (readTickerSpelling(trimmed.toUpperCase(), cache) !== undefined) return [];

    const listed = this.formerListedNames;
    const forms = nameQuery(trimmed);
    const today = matchesByCik(
      cache.allEntries.filter(
        ({ name: title, ticker }) => title && ticker !== undefined && isWholeName(title, forms),
      ),
    );
    if (today.length > 0) return today;
    const whole = wholeListedNames(forms, listed);
    if (whole.length > 0) return formerListingMatches(trimmed, whole, listed, cache);
    const current = this.reordered(forms, cache.allEntries, 'untagged');
    if (current.length > 0) return current;
    return formerListingMatches(trimmed, reorderedListedNames(forms, listed), listed, cache);
  }

  /**
   * The former name SEC's ticker file listed a company under when `month` (`YYYY-MM`) ended
   * (#352): KELLOGG CO in 2022, KELLANOVA in 2024. `undefined` for a month after the last one a
   * former name was listed in, and for a company with none on record.
   */
  formerListedNameIn(cik: string, month: string): string | undefined {
    return listedNameIn(cik, month, this.formerListedNames);
  }

  /** The name SEC's ticker file last listed `cik` by, for one it lists no more (#352). */
  lastListedName(cik: string): string | undefined {
    return lastListedName(cik, this.formerListedNames);
  }

  /**
   * The companies of one ticker index whose name holds the query's words in another order (#236),
   * current names before former ones (#155): the name as written, or without its trailing tag.
   */
  private reordered(
    forms: NameQuery,
    entries: readonly CikMatch[],
    names: keyof WordOrderIndexes,
  ): CikMatch[] {
    const key = wordOrderQueryKey(forms);
    if (key === undefined) return [];
    let indexes = this.wordOrderIndexes.get(entries);
    if (!indexes) {
      indexes = {
        written: buildWordOrderIndex(entries, ({ name }) => name),
        untagged: buildWordOrderIndex(entries, ({ name }) => {
          const untagged = name && withoutTrailingTag(name);
          return untagged === name ? undefined : untagged;
        }),
      };
      this.wordOrderIndexes.set(entries, indexes);
    }
    const hits = indexes[names].get(key) ?? [];
    return matchesByCik([
      ...hits.filter((entry) => entry.ticker !== undefined),
      ...hits.filter((entry) => entry.ticker === undefined),
    ]);
  }

  /**
   * Resolve an entity name to CIK candidates via EFTS entity-autocomplete
   * (`search-index?keysTyped=`). Covers any EDGAR filer — institutional managers,
   * trusts, individuals — that `company_tickers.json` (ticker-backed registrants only)
   * can never contain, so it's the name-resolution fallback for a ticker-cache miss.
   * Returns candidates in SEC relevance order, deduped by CIK, beside SEC's own count of the
   * name's matches, which runs past the 10 hits it returns (#230). Two entities can share
   * a legal name under different CIKs (e.g. "VANGUARD GROUP INC" = a transfer agent and
   * the 13F filer), so callers must disambiguate rather than auto-pick the top hit (#73).
   * Distinct from `searchFilings`: same URL path, different query param (`keysTyped`)
   * and response shape (`_source.entity`, not the filing-document `_source`). A
   * failure of the search backend throws `efts_degraded_response` like a search's,
   * never reads as no match (#206). The name is escaped like a search's `q` (#205). A
   * listed entity's name comes back without the ticker list SEC appends to it, its first
   * ticker beside it (#236).
   *
   * The index requires every typed word and holds names in ASCII, with `&` and mostly without a
   * leading "The". So a name with 0 hits as typed is sent once more folded
   * (`foldNamePunctuation`), when folding changes more than its case, and that answer is
   * returned, or its failure thrown (#327). The typed form goes first because the index does
   * hold names starting "The": `The Key Group` gets 2 hits, `Key Group` 19, past the 10 SEC
   * returns.
   */
  async resolveEntityByName(name: string, scope: CallScope): Promise<EntityNameResolution> {
    const typed = await this.searchEntityIndex(name, scope);
    if (typed.matches.length > 0 || (typed.total?.value ?? 0) > 0) return typed;
    const { folded, lower } = nameQuery(name);
    if (folded === lower || !NAME_WORD_CHAR.test(folded)) return typed;
    return this.searchEntityIndex(folded, scope);
  }

  /** One `keysTyped=` request to EDGAR's entity index, for {@link resolveEntityByName}. */
  private async searchEntityIndex(name: string, scope: CallScope): Promise<EntityNameResolution> {
    const url = new URL('https://efts.sec.gov/LATEST/search-index');
    url.searchParams.set('keysTyped', escapeEftsText(name));
    const response = await this.sec.fetchJson<EftsEntityAutocompleteResponse>(
      url.toString(),
      scope,
      {
        backendFailure: transientEftsError,
      },
    );
    const backendError = eftsBackendError(response);
    if (backendError) throw eftsBackendFailure(url.toString(), backendError);

    const hits = response?.hits?.hits;
    if (!Array.isArray(hits)) return { matches: [], total: undefined };

    const seen = new Set<string>();
    const matches: EntityNameMatch[] = [];
    for (const hit of hits) {
      const cik = hit._id?.padStart(10, '0');
      const source = hit._source;
      if (!cik || !source?.entity || seen.has(cik)) continue;
      seen.add(cik);
      matches.push({ cik, ...splitEntityTickers(source) });
    }
    // A total with no numeric value reads as none, as searchFilings' shape guard reads it (#61):
    // the ambiguity sentence formats `value`, so a malformed one would throw a raw TypeError.
    const total = response.hits.total;
    return { matches, total: typeof total?.value === 'number' ? total : undefined };
  }

  /**
   * The filers whose 10-K subsidiaries exhibit (EX-21) holds `name` as a phrase (#236): one
   * EDGAR full-text search for {@link subsidiaryPhrase} over 10-Ks, its first 100 documents.
   * Only an exhibit whose type is EX-21 names a parent — the other 10-K documents that
   * mention a private company are mostly a lender's schedule of investments or a
   * competitor's or customer's narrative. Each filer of such an exhibit counts, since a
   * combined report lists every co-registrant, and is reported at its newest one. Filers
   * SEC's ticker file lists come first, then the newest exhibit, then search order. Fails
   * as `searchFilings` fails.
   */
  async findSubsidiaryParents(name: string, scope: CallScope): Promise<SubsidiaryParent[]> {
    const response = await this.searchFilings(
      { query: subsidiaryPhrase(name), forms: ['10-K'], size: 100 },
      scope,
    );

    // Insertion order is search order: a newer exhibit updates a filer in place.
    const found = new Map<string, SubsidiaryParent>();
    for (const { _source: source } of response.hits.hits) {
      if (!SUBSIDIARIES_EXHIBIT.test(source.file_type ?? '')) continue;
      for (const filer of source.ciks ?? []) {
        const cik = filer.padStart(10, '0');
        const known = found.get(cik);
        if (known && known.filingDate >= source.file_date) continue;
        const filerName = filerNameIn(source.display_names, cik);
        found.set(cik, {
          cik,
          accessionNumber: source.adsh,
          filingDate: source.file_date,
          ...(filerName !== undefined && { name: filerName }),
        });
      }
    }

    const cache = await this.getTickerCache(scope);
    const parents = [...found.values()].map((parent) => {
      const ticker = cache.byCik.get(parent.cik)?.ticker;
      return ticker === undefined ? parent : { ...parent, ticker };
    });
    // `sort` is stable, so search order settles what the listing and the date leave tied.
    return parents.sort(
      (a, b) =>
        Number(b.ticker !== undefined) - Number(a.ticker !== undefined) ||
        b.filingDate.localeCompare(a.filingDate),
    );
  }

  /** Reverse lookup: CIK → ticker symbol. */
  async cikToTicker(cik: string, scope: CallScope): Promise<string | undefined> {
    const cache = await this.getTickerCache(scope);
    return cache.byCik.get(cik.padStart(10, '0'))?.ticker;
  }

  /**
   * Resolve a fund series ID (`S000002839`) to its registrant trust. Backed by
   * company_tickers_mf.json, which lists a series only once one of its share classes has a
   * ticker — a series with no listed class resolves to `undefined` rather than a wrong trust.
   */
  async resolveFundSeries(seriesId: string, scope: CallScope): Promise<CikMatch | undefined> {
    const cache = await this.getTickerCache(scope);
    return cache.bySeriesId.get(seriesId.toUpperCase());
  }

  /**
   * List a registrant's fund series, from the same company_tickers_mf.json index. A trust
   * files one NPORT-P per series per period, so this is what tells a caller holding only a
   * registrant CIK which series it must name. Covers series with at least one listed share
   * class only — a trust whose series carry no ticker returns an empty list, which is not
   * the same as having no series.
   */
  async listFundSeries(cik: string, scope: CallScope): Promise<FundSeriesEntry[]> {
    const cache = await this.getTickerCache(scope);
    const padded = cik.padStart(10, '0');
    const out: FundSeriesEntry[] = [];
    for (const [seriesId, match] of cache.bySeriesId) {
      if (match.cik === padded) out.push({ seriesId, ticker: match.ticker });
    }
    return out;
  }

  /**
   * List a fund series' own filings of one form type. EDGAR's company browse accepts a
   * series ID (`S000002839`) in place of a CIK and answers with just that series' filings,
   * which is the only SEC surface that maps a series to its accession numbers — the
   * submissions feed and the full-text index both report a fund filing under the registrant
   * trust with no series field, and a trust files one report per series per period. The
   * response also names the registrant, so a bare series ID resolves without a second call.
   * Entries come back newest-filed first and include amendments of the form.
   */
  async getFundSeriesFilings(
    seriesId: string,
    formType: string,
    count: number,
    scope: CallScope,
  ): Promise<SeriesFilingFeed> {
    const url = new URL('https://www.sec.gov/cgi-bin/browse-edgar');
    url.searchParams.set('action', 'getcompany');
    url.searchParams.set('CIK', seriesId);
    url.searchParams.set('type', formType);
    url.searchParams.set('owner', 'include');
    url.searchParams.set('count', String(count));
    url.searchParams.set('output', 'atom');
    return parseSeriesFilingFeed(await this.sec.fetchText(url.toString(), scope));
  }

  /** Return the current in-memory entry list (used by the handler for trigram suggestions). */
  async getAllEntries(scope: CallScope): Promise<CikMatch[]> {
    const cache = await this.getTickerCache(scope);
    return cache.allEntries;
  }

  /**
   * Whether SEC's current ticker files (`company_tickers.json` or `company_tickers_mf.json`)
   * list any ticker for `cik` (#366). Former-name-only rows from `data/former-names.json` are
   * excluded.
   */
  async isListedCik(cik: string, scope: CallScope): Promise<boolean> {
    const cache = await this.getTickerCache(scope);
    return cache.listedCiks.has(cik.padStart(10, '0'));
  }

  // --- SEC API Methods ---

  /**
   * Fetch a filer's submissions document (entity metadata + the `recent` window —
   * the last year or 1,000 filings, whichever holds more — + the `files[]`
   * archive-page manifest). Cached per CIK within
   * the ticker-cache TTL — the doc is large and re-read on every archive-paging
   * scan (#78) and by every mirror point read (#234) — within
   * `CACHE_BYTE_LIMITS.submissions`, the documents used longest ago dropped first. A 404
   * throws (uncached) so a bad CIK still surfaces. A body without
   * the shape the readers index fails as `sec_unreachable` (#186). Like every cache
   * here, written only by a completed read — a cancelled or rejected one caches nothing.
   */
  async getSubmissions(cik: string, scope: CallScope): Promise<SubmissionsResponse> {
    const padded = cik.padStart(10, '0');
    const cached = this.readFresh(this.submissionsCache, padded);
    if (cached !== undefined) return cached;
    const url = `https://data.sec.gov/submissions/CIK${padded}.json`;
    const data = await this.sec.fetchJson<unknown>(url, scope);
    if (!isSubmissionsBody(data)) throw unexpectedShape(url, 'a submissions document');
    const bytes = SUBMISSIONS_DOC_BYTES + filingColumnsBytes(data.filings.recent);
    this.submissionsCache.set(padded, { at: Date.now(), data }, bytes);
    return data;
  }

  /**
   * Fetch a submissions archive page (`filings.files[].name`, e.g.
   * `CIK0000320193-submissions-001.json`) — the older filings that don't fit the
   * `recent` window. Read through `SubmissionsArchiveWalk`. The page body is a flat parallel-array object
   * field-compatible with `FilingsRecent`; one without its six indexed columns fails
   * as `sec_unreachable`, uncached (#186). Cached per page within the ticker-cache
   * TTL (pages are large and effectively immutable once archived) and
   * `CACHE_BYTE_LIMITS.archivePages`, the pages used longest ago dropped first.
   */
  async fetchArchivePage(name: string, scope: CallScope): Promise<FilingsRecent> {
    const cached = this.readFresh(this.archivePageCache, name);
    if (cached !== undefined) return cached;
    const url = `https://data.sec.gov/submissions/${name}`;
    const data = await this.sec.fetchJson<unknown>(url, scope);
    if (!isFilingColumns(data)) throw unexpectedShape(url, 'a submissions archive page');
    this.archivePageCache.set(name, { at: Date.now(), data }, filingColumnsBytes(data));
    return data;
  }

  /**
   * Fetch and parse a quarterly EDGAR full-index (`master.idx`) — the
   * pipe-delimited manifest of every filing accepted that quarter, available
   * back to 1993 QTR1. This is the pre-2001 unscoped browse source: EFTS
   * full-text only reaches 2001, but the quarterly indexes reach 1993. The file
   * is not form-filterable server-side (a whole-quarter download), so callers
   * bound how many quarters they scan and filter client-side (#77). Cached per
   * quarter within the ticker-cache TTL — an archived quarter is immutable — and
   * `CACHE_BYTE_LIMITS.fullIndex`, the quarters used longest ago dropped first.
   */
  async fetchFullIndexQuarter(
    year: number,
    quarter: number,
    scope: CallScope,
  ): Promise<FullIndexEntry[]> {
    const key = `${year}Q${quarter}`;
    const cached = this.readFresh(this.fullIndexCache, key);
    if (cached !== undefined) return cached;
    const text = await this.sec.fetchText(
      `https://www.sec.gov/Archives/edgar/full-index/${year}/QTR${quarter}/master.idx`,
      scope,
    );
    const data = parseMasterIndex(text);
    this.fullIndexCache.set(key, { at: Date.now(), data }, data.length * FULL_INDEX_ROW_BYTES);
    return data;
  }

  /**
   * The CUSIPs SEC's fails-to-deliver files list an issuer's tickers under in `month` (YYYY-MM),
   * or why they give none (#329). `match` is what {@link resolveCik} returned for `input`;
   * `cusipQuery` says which of its tickers are looked up. A file SEC does not deliver is an
   * outcome here, never a failure: only the ticker index's own load and the caller's cancel
   * reject.
   */
  async findCusip(
    input: string,
    match: CikMatch,
    month: string,
    scope: CallScope,
  ): Promise<ListedCusips> {
    const query = cusipQuery(input, match, month, await this.getTickerCache(scope));
    return lookUpCusip(
      query,
      readsFails(query) ? await this.getFailsMonth(month, scope) : failsMonthOf([]),
    );
  }

  /**
   * The newest fails-to-deliver files SEC serves for a month after `month` (YYYY-MM) that
   * `settles` accepts, else the failing month when an unread file ends the walk (#365), else the
   * newest of any, or `null` while none is out (#362). SEC posts a month's first half about when
   * it ends and the second about two weeks later, and a ticker with no fails has no row, so the
   * search starts at the last whole month and steps back over ones that settle nothing.
   */
  async getFailsMonthAfter(
    month: string,
    settles: (fails: FailsMonth) => boolean,
    scope: CallScope,
  ): Promise<FailsMonth | null> {
    const now = new Date();
    let newest: FailsMonth | null = null;
    for (let back = 1; back <= NEWEST_FAILS_MONTHS_TRIED; back++) {
      const candidate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
        .toISOString()
        .slice(0, 7);
      if (candidate <= month) break;
      const fails = await this.getFailsMonth(candidate, scope);
      if (settles(fails)) return fails;
      if (fails.files.includes('unread')) return fails;
      if (fails.files.some((state) => state !== 'absent')) newest ??= fails;
    }
    return newest;
  }

  /**
   * Whether `cik` had registered a security with the SEC, or filed a periodic report, by `date`
   * (YYYY-MM-DD), as EDGAR full-text search has it from 2001 (#362). The registration statement
   * of a merger still to close is neither.
   */
  async hasReportedBy(cik: string, date: string, scope: CallScope): Promise<boolean> {
    const found = await this.searchFilings(
      { query: '', forms: REGISTRANT_FORMS, ciks: [cik], startDate: '2001-01-01', endDate: date },
      scope,
    );
    return found.hits.total.value > 0;
  }

  /**
   * A month's fails-to-deliver files, from the cache or a load every call asking meanwhile
   * shares. The load belongs to no caller, so a call that is cancelled, or waits out
   * {@link FAILS_WAIT_MS} and reads what has come, ends only its own wait. The load's failures
   * are not charged to the callers. A primary read never joins an in-flight side-read load — it
   * starts a primary load and replaces the shared slot, while side reads may still join a primary
   * load (matching `#288`).
   */
  private async getFailsMonth(month: string, waiter: CallScope): Promise<FailsMonth> {
    waiter.signal.throwIfAborted();
    const cached = this.failsCache.get(month);
    if (cached !== undefined && Date.now() < cached.until) return cached.data;

    let load = this.failsLoads.get(month);
    if (load === undefined || (load.sideRead && !waiter.sideRead)) {
      const files = [UNREAD_FAILS_FILE, UNREAD_FAILS_FILE];
      const sideRead = waiter.sideRead;
      const entry: FailsLoad = {
        month: this.loadFailsMonth(month, files, sideRead).finally(() => {
          if (this.failsLoads.get(month) === entry) this.failsLoads.delete(month);
        }),
        sideRead,
        soFar: () => failsMonthOf(files),
      };
      this.failsLoads.set(month, entry);
      load = entry;
    }
    const { month: loaded, soFar } = load;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitedOut = new Promise<FailsMonth>((resolve) => {
      timer = setTimeout(() => resolve(soFar()), FAILS_WAIT_MS);
    });
    try {
      return await untilAborted(Promise.race([loaded, waitedOut]), waiter.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Read both halves of a month into `files` as they come, one attempt each, and cache the
   * month. Never rejects. A side-read load forwards `sideRead` to {@link SecClient} and never
   * caches an `'unread'` outcome, so a {@link SideReadTier} timeout cannot suppress a subsequent
   * primary lookup (matching `#288`).
   */
  private async loadFailsMonth(
    month: string,
    files: FailsFile[],
    sideRead: boolean,
  ): Promise<FailsMonth> {
    const limit = new AbortController();
    const timer = setTimeout(
      () => limit.abort(new DOMException('The load ran out of time.', 'TimeoutError')),
      FAILS_LOAD_LIMIT_MS,
    );
    const scope = new CallScope(limit.signal, { singleAttempt: true, sideRead });
    await Promise.all(
      ['a', 'b'].map(async (half, i) => {
        files[i] = await this.readFailsFile(`${month.replace('-', '')}${half}`, scope);
      }),
    );
    clearTimeout(timer);

    const data = failsMonthOf(files);
    const unread = data.files.includes('unread');
    if (unread && sideRead) return data;
    const now = Date.now();
    const existing = this.failsCache.get(month);
    const hasCleanFresh =
      existing !== undefined && now < existing.until && !existing.data.files.includes('unread');
    if (hasCleanFresh && (unread || sideRead)) return data;
    const standsMs = unread ? FAILS_RETRY_MS : getServerConfig().tickerCacheTtl * 1000;
    this.failsCache.set(
      month,
      { data, until: now + standsMs },
      data.securities.size * FAILS_SECURITY_BYTES,
    );
    return data;
  }

  /** One half-month file (`202609a`). A failure of any kind is the file's `unread` state, logged. */
  private async readFailsFile(half: string, scope: CallScope): Promise<FailsFile> {
    const url = `https://www.sec.gov/files/data/fails-deliver-data/cnsfails${half}.zip`;
    try {
      const zip = await this.sec.tryFetchBytes(url, scope);
      return zip === null
        ? { securities: new Map(), state: 'absent' }
        : { securities: parseFailsFile(zip), state: 'read' };
    } catch (error) {
      // The load is shared and has no request of its own to attach to, so the global logger
      // carries it (#43).
      logger.warning(
        'A fails-to-deliver file failed to load; tickers only it lists have no CUSIP until it is retried.',
        withExtra(requestContextService.createRequestContext({ operation: 'readFailsFile' }), {
          endpoint: `cnsfails${half}`,
          retryInSeconds: FAILS_RETRY_MS / 1000,
          ...failureFields(error),
        }),
      );
      return UNREAD_FAILS_FILE;
    }
  }

  /** The document cached under `key` while within the ticker-cache TTL; an expired entry is dropped. */
  private readFresh<T>(cache: LruMap<Cached<T>>, key: string): T | undefined {
    const cached = cache.get(key);
    if (cached === undefined) return undefined;
    if (this.isFresh(cached.at)) return cached.data;
    cache.delete(key);
    return undefined;
  }

  /** True when a cache entry loaded at `at` is still within the ticker-cache TTL. */
  private isFresh(at: number): boolean {
    return Date.now() - at < getServerConfig().tickerCacheTtl * 1000;
  }

  async searchFilings(
    params: {
      query: string;
      forms?: string[] | undefined;
      ciks?: string[] | undefined;
      startDate?: string | undefined;
      endDate?: string | undefined;
      from?: number | undefined;
      size?: number | undefined;
    },
    scope: CallScope,
  ): Promise<EftsResponse> {
    const url = new URL('https://efts.sec.gov/LATEST/search-index');
    // `q` is optional — EFTS honors `ciks` for pure entity scope with no
    // full-text query, so a bare cik:/ticker: search sends no `q`. Escaped here, at
    // the one place a query is sent, so a caller re-sending a phrase another tool
    // searched (find_holders' `search_key`) runs the same search (#205).
    if (params.query) url.searchParams.set('q', escapeEftsText(params.query));
    if (params.forms?.length) url.searchParams.set('forms', params.forms.join(','));
    // Server-side entity scope by CIK, independent of the document's name text —
    // includes filings made under a former company name sharing the same CIK.
    if (params.ciks?.length) url.searchParams.set('ciks', params.ciks.join(','));
    if (params.startDate && params.endDate) {
      url.searchParams.set('dateRange', 'custom');
      url.searchParams.set('startdt', params.startDate);
      url.searchParams.set('enddt', params.endDate);
    }
    url.searchParams.set('from', String(params.from ?? 0));
    url.searchParams.set('size', String(params.size ?? 20));

    // A transport failure of the search backend retries on the ladder; any other
    // backend error fails on its one request (#206).
    const response = await this.sec.fetchJson<EftsResponse>(url.toString(), scope, {
      backendFailure: transientEftsError,
    });
    const backendError = eftsBackendError(response);
    if (backendError) throw eftsBackendFailure(url.toString(), backendError);

    // Shape guard: EFTS can return a 2xx whose body omits `hits.total` (degraded
    // payload, or a rejected request echoed as `{ error: ... }` with 200). A genuine
    // zero-hit response is still well-formed (`hits.total.value: 0`, empty
    // `hits.hits`) and passes. Without this, `response.hits.total.value` throws a
    // raw TypeError that leaks to the client (#61).
    if (!Array.isArray(response?.hits?.hits) || typeof response.hits.total?.value !== 'number') {
      const upstreamError = (response as { error?: unknown } | null)?.error;
      throw serviceUnavailable(
        'SEC EDGAR full-text search returned an unexpected response without hits — the service may be degraded.',
        {
          reason: EFTS_DEGRADED_REASON,
          ...(typeof upstreamError === 'string' && { upstreamError }),
          recovery: {
            hint: 'Retry the search in a few minutes — EDGAR full-text search returned an incomplete response.',
          },
        },
      );
    }

    return response;
  }

  /**
   * Resolve likely company CIKs for a filing accession number using SEC search metadata.
   * Returns zero or more padded 10-digit CIKs in SEC-provided order.
   */
  async findFilingCiks(accessionNumber: string, scope: CallScope): Promise<string[]> {
    const response = await this.searchFilings({ query: accessionNumber, size: 10 }, scope);
    const normalizedAccession = accessionNumber.replace(/[^0-9]/g, '');
    const ciks = new Set<string>();

    for (const hit of response.hits.hits) {
      const hitAccession = (hit._source.adsh || hit._id.split(':')[0] || hit._id).replace(
        /[^0-9]/g,
        '',
      );
      if (hitAccession !== normalizedAccession) continue;

      for (const cik of hit._source.ciks ?? []) {
        ciks.add(cik.padStart(10, '0'));
      }
    }

    return [...ciks];
  }

  /**
   * Fetch a filing's document index. Returns `null` if the filing does not exist.
   * Entries listed with no filename are dropped: SEC lists each document of a
   * pre-2001 SGML submission that way, with only its size, and such a document
   * exists only inside the full submission `<accession>.txt` (#203).
   */
  async tryGetFilingIndex(
    cik: string,
    accessionNumber: string,
    scope: CallScope,
  ): Promise<FilingIndex | null> {
    const index = await this.sec.tryFetchJson<FilingIndex>(
      filingArchiveUrl(cik, accessionNumber, 'index.json'),
      scope,
    );
    if (index === null) return null;
    const named = index.directory.item.filter((item) => item.name.trim() !== '');
    return { ...index, directory: { ...index.directory, item: named } };
  }

  /**
   * Fetch the SEC submission header page (`<accession>-index-headers.html`) and parse
   * it into the `filename → metadata` map plus the submission's own form, filing date,
   * and period. Returns `null` if the page is absent. The page exposes canonical SEC
   * document TYPE values (e.g. "EX-21.1") that the directory listing JSON does not.
   */
  async tryGetFilingHeaders(
    cik: string,
    accessionNumber: string,
    scope: CallScope,
  ): Promise<FilingHeaders | null> {
    const text = await this.sec.tryFetchText(
      filingArchiveUrl(cik, accessionNumber, `${accessionNumber}-index-headers.html`),
      scope,
    );
    return text ? parseFilingHeaders(text) : null;
  }

  /**
   * Fetch a filing's index page (`<accession>-index.html`) and return the CIKs of the
   * parties it names — filer, subject company, filed-by, reporting owner, issuer — in
   * page order, without repeats (see {@link filingPartyCiks}). Returns `null` if the
   * page is absent. SEC serves the page under the accession number's own prefix CIK
   * for any filing that exists, including a filing agent's prefix whose directory has
   * no `index.json`, so it names the filers of an accession full-text search does not
   * cover (before 2001) (#203).
   */
  async tryGetFilingPartyCiks(
    cik: string,
    accessionNumber: string,
    scope: CallScope,
  ): Promise<string[] | null> {
    const html = await this.sec.tryFetchText(
      filingArchiveUrl(cik, accessionNumber, `${accessionNumber}-index.html`),
      scope,
    );
    return html === null ? null : filingPartyCiks(html);
  }

  /**
   * Fetch the bare SGML submission header (`<accession>.hdr.sgml`, under 1 KB) and read
   * its form, filing date, period, and each party's file number. Returns `null` if the
   * file is absent. The fallback for filings whose index-headers page is missing —
   * common among filings made before 2014; it lists no documents.
   */
  async tryGetSubmissionHeader(
    cik: string,
    accessionNumber: string,
    scope: CallScope,
  ): Promise<SubmissionHeader | null> {
    const text = await this.sec.tryFetchText(
      filingArchiveUrl(cik, accessionNumber, `${accessionNumber}.hdr.sgml`),
      scope,
    );
    return text ? parseSubmissionHeader(text) : null;
  }

  getFilingDocument(
    cik: string,
    accessionNumber: string,
    document: string,
    scope: CallScope,
  ): Promise<string> {
    return this.sec.fetchText(filingArchiveUrl(cik, accessionNumber, document), scope);
  }

  /**
   * Fetch a filing document, returning `null` when the archive path exists but this document does not.
   */
  tryGetFilingDocument(
    cik: string,
    accessionNumber: string,
    document: string,
    scope: CallScope,
  ): Promise<string | null> {
    return this.sec.tryFetchText(filingArchiveUrl(cik, accessionNumber, document), scope);
  }

  /**
   * Fetch the leading bytes of a filing document, stopping as soon as `stopAt` appears in
   * the decoded text or `maxBytes` have arrived. Returns `null` on 404, and the whole
   * document when it is shorter than the cutoff.
   *
   * SEC's archive host ignores `Range` — a ranged request answers 200 with the full body —
   * so there is no server-side partial fetch. The saving here is client-side: the response
   * body is cancelled mid-stream, so a routing scan that inspects a multi-megabyte report's
   * header pays for the leading part of it instead of the whole file. Neither cutoff can cut
   * below one read chunk, because both checks run between reads and the runtime picks the
   * boundary — Bun hands SEC archive documents back in 262,144-byte reads, so a `stopAt` that
   * appears 1.5 KB in still costs 256 KB, and a `maxBytes` below that costs the same. Treat
   * both as "one chunk, not the file" rather than as a byte budget; `maxBytes` binds only on
   * a document long enough to arrive in several chunks, which is what stops a document
   * missing `stopAt` entirely from being read to the end. The head is read inside the
   * retry ladder like any other body, so a read that breaks off before the cutoff is
   * retried; stopping at the cutoff is not a failure (#181).
   */
  tryGetFilingDocumentHead(
    cik: string,
    accessionNumber: string,
    document: string,
    options: HeadCutoff,
    scope: CallScope,
  ): Promise<string | null> {
    return this.sec.tryFetchTextHead(
      filingArchiveUrl(cik, accessionNumber, document),
      scope,
      options,
    );
  }

  /**
   * Fetch every XBRL fact a company has reported. Returns `null` on 404.
   * Backs the whole-company reads (`get_snapshot`, `compare_companies`) and the
   * no-data error path, which surfaces the namespaces and tags a filer uses.
   * Routed through the local mirror by {@link pointRead}; the mirror stores one row
   * per (cik, taxonomy, tag) and reassembles the API shape off a `cik` point lookup.
   * A concept unit that arrives as anything but an array is dropped (#141).
   */
  async tryGetCompanyFacts(cik: string, scope: CallScope): Promise<CompanyFactsResponse | null> {
    const padded = cik.padStart(10, '0');
    const facts = await this.pointRead(
      padded,
      scope,
      (mirror) => mirror.getCompanyFacts(cik),
      () =>
        this.sec.tryFetchJson<CompanyFactsResponse>(
          `https://data.sec.gov/api/xbrl/companyfacts/CIK${padded}.json`,
          scope,
        ),
    );
    for (const namespace of Object.values(facts?.facts ?? {})) {
      for (const concept of Object.values(namespace)) concept.units = arrayUnits(concept.units);
    }
    return facts;
  }

  /**
   * Fetch XBRL data for a concept. Returns `null` if the company does not report this tag.
   * Routed through the local mirror by {@link pointRead}: where the store answers, a tag
   * it lacks for a filer it holds is `null` with no live read, as SEC's 404 for an
   * unreported tag would be (#234). A payload whose every unit arrives malformed comes
   * back with no units — the tag is named but carries nothing (#141).
   */
  async tryGetCompanyConcept(
    cik: string,
    taxonomy: string,
    tag: string,
    scope: CallScope,
  ): Promise<CompanyConceptResponse | null> {
    const padded = cik.padStart(10, '0');
    const concept = await this.pointRead(
      padded,
      scope,
      (mirror) => mirror.getCompanyConcept(cik, taxonomy, tag),
      () =>
        this.sec.tryFetchJson<CompanyConceptResponse>(
          `https://data.sec.gov/api/xbrl/companyconcept/CIK${padded}/${taxonomy}/${tag}.json`,
          scope,
        ),
    );
    if (concept) concept.units = arrayUnits(concept.units);
    return concept;
  }

  /**
   * Fetch cross-company frame data. Returns `null` if no companies report this combination.
   * A frame is a full scan of the company-facts store, so the mirror serves it only once
   * that layer is fully synced (`companyFactsComplete()`): a partial or mid-sync store
   * would yield a silently incomplete frame, so frames read live until it is complete,
   * and strict mode (`mirrorFallbackLive` off) throws instead (#29). On a complete store:
   * - Strict mode → the store's frame, `null` on a miss; nothing is sent.
   * - A period whose filing window was still open at the companyfacts checkpoint
   *   ({@link frameWindowClosesMs}), or a store with no checkpoint → live, since filers
   *   may have reported for it since (#234). On any failure but the caller's cancel the
   *   store's frame answers, or the live failure stands when the store has none.
   * - A closed period → the store's frame, which applies the holder-form rules the live
   *   frames API cannot (#123, #142); live on a miss.
   */
  async tryGetFrames(
    taxonomy: string,
    tag: string,
    unit: string,
    period: string,
    scope: CallScope,
  ): Promise<FramesResponse | null> {
    const live = () =>
      this.sec.tryFetchJson<FramesResponse>(
        `https://data.sec.gov/api/xbrl/frames/${taxonomy}/${tag}/${unit}/${period}.json`,
        scope,
      );
    const mirror = getEdgarMirror();
    if (!mirror) return live();
    const strict = !getServerConfig().mirrorFallbackLive;
    if (!(await mirror.companyFactsComplete())) {
      if (strict) throw companyFactsNotSynced();
      return live();
    }
    const stored = () => mirror.getFrames(taxonomy, tag, unit, period);
    if (strict) return stored();
    // No checkpoint parses to NaN, which compares false: the period counts as open.
    const checkpointMs = Date.parse((await mirror.companyFactsCheckpoint()) ?? '');
    if (!(checkpointMs >= frameWindowClosesMs(period))) {
      try {
        return await live();
      } catch (error) {
        if (scope.signal.aborted) throw error;
        const frame = await stored();
        if (frame === null) throw error;
        return frame;
      }
    }
    return (await stored()) ?? live();
  }

  /**
   * Route a point read of one filer (`tryGetCompanyConcept`, `tryGetCompanyFacts`; `cik`
   * zero-padded) through the local mirror (#234):
   * - No mirror → live.
   * - The company-facts layer has never synced → live; strict mode (`mirrorFallbackLive`
   *   off) throws instead.
   * - Strict mode → the store, `null` on a miss; nothing is sent.
   * - A filer the store does not hold → live, failing as the live read does, since the
   *   store has nothing to answer with.
   * - The call's SEC-failure budget already spent, or no sign the filer has filed XBRL
   *   since the store's facts were compiled ({@link filerMayHaveFiled}) → the store; a tag
   *   it lacks is `null`, as SEC answers for a tag the filer does not report.
   * - Otherwise → live. A 404 answers the store's row where it holds one, since SEC never
   *   drops a fact from a filer's companyfacts once reported, and `null` where it does not.
   *   On any failure but the caller's cancel the store answers, and goes on answering for
   *   that filer without asking SEC for {@link FILER_RETRY_MS}, or the failure's
   *   `retryAfter` when longer — so a rate-limit refusal never turns an answer the store
   *   holds into a failure — unless the call's own spent failure budget ended the read
   *   ({@link markFilerFailed}).
   */
  private async pointRead<T>(
    cik: string,
    scope: CallScope,
    mirrorRead: (mirror: EdgarMirror) => Promise<T | null>,
    live: () => Promise<T | null>,
  ): Promise<T | null> {
    const mirror = getEdgarMirror();
    if (!mirror) return live();
    const strict = !getServerConfig().mirrorFallbackLive;
    if (!(await mirror.companyFactsReady())) {
      if (strict) throw companyFactsNotSynced();
      return live();
    }
    if (strict) return mirrorRead(mirror);
    if (!(await mirror.holdsFiler(cik))) return live();
    if (scope.remainingMs === 0 || !(await this.filerMayHaveFiled(mirror, cik, scope))) {
      return mirrorRead(mirror);
    }
    let answer: T | null;
    try {
      answer = await live();
    } catch (error) {
      if (scope.signal.aborted) throw error;
      this.markFilerFailed(cik, error, scope);
      return mirrorRead(mirror);
    }
    return answer ?? mirrorRead(mirror);
  }

  /**
   * Whether SEC may hold facts for the filer that the store lacks: its newest XBRL filing
   * ({@link filerRecency}) was accepted on or after the day before the companyfacts
   * checkpoint — the bulk archive's `Last-Modified` — a margin for filings accepted while
   * SEC compiled it. A store with no checkpoint answers yes, reading nothing; a failed
   * recency read answers no, so the store answers.
   */
  private async filerMayHaveFiled(
    mirror: EdgarMirror,
    cik: string,
    scope: CallScope,
  ): Promise<boolean> {
    const checkpointMs = Date.parse((await mirror.companyFactsCheckpoint()) ?? '');
    if (Number.isNaN(checkpointMs)) return true;
    const latestXbrlMs = await this.filerRecency(cik, scope);
    return latestXbrlMs !== undefined && latestXbrlMs >= checkpointMs - DAY_MS;
  }

  /**
   * The filer's newest XBRL acceptance in ms ({@link latestXbrlAcceptanceMs}) from its
   * submissions document, read through `getSubmissions` and its cache — so a call that
   * already holds the document sends nothing, and otherwise one read goes out per filer
   * per TTL — or `undefined` while a failure marks the filer ({@link markFilerFailed}).
   * Point reads asking while a read is in flight share it: a read the same call started,
   * or another call's that cannot outspend this call's SEC-failure budget, the waiter
   * charged the failure time it spent waiting; a read that could outlast the waiter's
   * budget is not joined, and the call reads for itself. A primary read never joins a
   * side read's recency load — it starts a primary load and replaces the shared slot so
   * concurrent primaries share one primary request, while side reads may still join a
   * primary load (#288). A shared read is cancelled only by the call that started it,
   * and then each waiter asks again under its own scope. The caller's own cancel rethrows
   * untouched.
   */
  private async filerRecency(cik: string, scope: CallScope): Promise<number | undefined> {
    for (;;) {
      const failedUntil = this.filerFailures.get(cik);
      if (failedUntil !== undefined) {
        if (Date.now() < failedUntil) return undefined;
        this.filerFailures.delete(cik);
      }
      const load = this.recencyLoads.get(cik);
      if (!load || (load.scope.sideRead && !scope.sideRead)) {
        const promise = this.readFilerRecency(cik, scope).finally(() => {
          if (this.recencyLoads.get(cik) === entry) this.recencyLoads.delete(cik);
        });
        const entry: SharedLoad<number | undefined> = { promise, scope, waits: new Map() };
        this.recencyLoads.set(cik, entry);
        return await promise;
      }
      if (load.scope === scope) return await load.promise;
      if (load.scope.remainingMs > scope.remainingMs)
        return await this.readFilerRecency(cik, scope);
      try {
        return await awaitShared(load, scope);
      } catch (error) {
        // A shared read rejects only when the call that started it is cancelled.
        if (scope.signal.aborted || !load.scope.signal.aborted) throw error;
      }
    }
  }

  /** One recency read; any failure but the caller's cancel answers `undefined`, marking the filer ({@link markFilerFailed}). */
  private async readFilerRecency(cik: string, scope: CallScope): Promise<number | undefined> {
    try {
      const submissions = await this.getSubmissions(cik, scope);
      let latest = this.xbrlRecency.get(submissions);
      if (latest === undefined) {
        latest = latestXbrlAcceptanceMs(submissions.filings);
        this.xbrlRecency.set(submissions, latest);
      }
      return latest;
    } catch (error) {
      if (scope.signal.aborted) throw error;
      this.markFilerFailed(cik, error, scope);
      return undefined;
    }
  }

  /**
   * Have the store answer for the filer without asking SEC — no recency read, no live
   * point read — for {@link FILER_RETRY_MS}, or the failure's `retryAfter` when longer.
   * A failure the call's own failure budget ended ({@link isBudgetEnded}) or a
   * best-effort side read's failure (`scope.sideRead`, which can time out unsent in
   * {@link SideReadTier} or fail on a single attempt) marks nothing, so it never
   * suppresses primary reads (#179, #288).
   */
  private markFilerFailed(cik: string, error: unknown, scope: CallScope): void {
    if (scope.sideRead) return;
    if (isBudgetEnded(error)) return;
    const until = Date.now() + Math.max(FILER_RETRY_MS, retryAfterMs(error));
    this.filerFailures.set(cik, until, 1);
  }

  // --- Internals ---

  private getTickerCache(scope: CallScope): Promise<TickerCache> {
    const cache = this.tickerCache;
    if (cache && this.isFresh(cache.loadedAt)) {
      if (cache.fundRetryAt === undefined || Date.now() < cache.fundRetryAt) {
        return Promise.resolve(cache);
      }
      // The live fund slice failed and its retry window has passed: refetch it
      // onto the cached base, which keeps its own load time and TTL (#119).
      return this.loadTickerCacheOnce(scope, (load) => this.reloadFundSlice(cache, load));
    }
    return this.loadTickerCacheOnce(scope, (load) => this.loadTickerCache(load));
  }

  /**
   * Singleflight: concurrent callers (e.g. fetch-frames enriching ~5k reporters
   * in parallel) share one in-flight load instead of each queuing its own SEC
   * fetch through the pacer. The load runs under a scope of its own — its own
   * failure budget, and no caller's signal — so one waiter's cancel ends only its
   * own wait while the load completes and caches for the rest; each waiter is
   * charged the failure time the load spent while it waited (#179). A call already
   * cancelled starts no load.
   */
  private async loadTickerCacheOnce(
    waiter: CallScope,
    load: (scope: CallScope) => Promise<TickerCache>,
  ): Promise<TickerCache> {
    waiter.signal.throwIfAborted();
    if (!this.tickerCacheLoad) {
      const scope = CallScope.unowned();
      const promise = load(scope).finally(() => {
        this.tickerCacheLoad = undefined;
      });
      this.tickerCacheLoad = { promise, scope, waits: new Map() };
    }
    return await awaitShared(this.tickerCacheLoad, waiter);
  }

  /** Load the whole ticker index: its base, then the live fund slice when the base calls for one. */
  private async loadTickerCache(scope: CallScope): Promise<TickerCache> {
    const base = await this.loadTickerBase(scope);
    const funds = base.liveFunds ? await this.loadMfTickers(scope) : NO_LIVE_FUNDS;
    return this.buildTickerCache(base.rows, funds, Date.now());
  }

  /** Refetch a failed live fund slice and rebuild the index on the cached base. */
  private async reloadFundSlice(cache: TickerCache, scope: CallScope): Promise<TickerCache> {
    return this.buildTickerCache(cache.baseRows, await this.loadMfTickers(scope), cache.loadedAt);
  }

  /**
   * Everything the ticker index holds but the live fund slice. `liveFunds` says whether
   * company_tickers_mf.json supplements it — everywhere but strict mirror mode — as the
   * only source of series and class IDs, since the mirror stores a fund symbol as a bare
   * ticker → CIK row (#43).
   * - No mirror, or its ticker layer not synced → company_tickers.json, failing as that
   *   read does; strict mode (`mirrorFallbackLive` off) throws instead.
   * - Strict mode → the mirror's rows, its fund rows its only fund tickers; nothing is sent.
   * - Otherwise → company_tickers.json, read every TTL as with no mirror, plus the mirror's
   *   fund rows, which rank behind the live fund slice and still resolve a symbol it lacks
   *   (#135). When the ticker file fails — a rate-limit refusal included — the index is
   *   built from all the mirror's rows and stands for the TTL, with one warning (#234).
   *   The load runs under the shared ticker load's scope, which no caller can cancel.
   */
  private async loadTickerBase(
    scope: CallScope,
  ): Promise<{ liveFunds: boolean; rows: TickerIndexRow[] }> {
    const mirror = getEdgarMirror();
    const mirrorRows =
      mirror && (await mirror.tickersReady())
        ? (await mirror.getTickerRows()).map(mirrorIndexRow)
        : [];
    if (mirror && !getServerConfig().mirrorFallbackLive) {
      if (mirrorRows.length === 0) {
        throw serviceUnavailable(
          'EDGAR mirror enabled but the ticker layer is not synced; run `bun run mirror:init`',
          { layer: 'tickers' },
        );
      }
      return { liveFunds: false, rows: mirrorRows };
    }
    if (mirrorRows.length === 0)
      return { liveFunds: true, rows: await this.fetchTickerFile(scope) };

    try {
      const equity = await this.fetchTickerFile(scope);
      return {
        liveFunds: true,
        rows: [...equity, ...mirrorRows.filter((row) => row.kind === 'fund')],
      };
    } catch (error) {
      // Background index maintenance with no request of its own to attach to (#43).
      logger.warning(
        "Ticker file (company_tickers.json) failed to load; the ticker index is built from the local mirror's rows until it reloads.",
        withExtra(requestContextService.createRequestContext({ operation: 'loadTickerBase' }), {
          endpoint: 'company_tickers',
          ...failureFields(error),
        }),
      );
      return { liveFunds: true, rows: mirrorRows };
    }
  }

  /** company_tickers.json as equity rows; a 200 holding no ticker entry fails as `sec_unreachable`. */
  private async fetchTickerFile(scope: CallScope): Promise<EquityRow[]> {
    const rows = parseTickerFile(await this.sec.fetchJson<unknown>(TICKERS_URL, scope));
    if (!rows) throw unexpectedShape(TICKERS_URL, 'the ticker file');
    return rows.map((row) => ({ ...row, kind: 'equity' }));
  }

  /**
   * Fetch company_tickers_mf.json (ETFs and mutual funds) as fund rows carrying
   * series and class IDs. Never throws: operating-company resolution must not
   * depend on the fund file. A failed load — any HTTP failure, no HTTP response
   * at all (#173), a body that fails to read or is not JSON (#181), a malformed
   * body, or the block gate's local refusal — returns no rows and a `retryAt`, so
   * the index without funds stands for the retry
   * window rather than the whole TTL (#119). The window is at least the error's
   * `retryAfter`, so a load refused by the rate-limit gate is not retried until
   * the cool-down ends. It runs only inside the shared ticker load, whose scope no
   * caller can cancel, so a failure here is always SEC's — a spent failure budget
   * included (#179).
   */
  private async loadMfTickers(scope: CallScope): Promise<FundSlice> {
    let retryMs = FUND_SLICE_RETRY_MS;
    let cause: Record<string, unknown> = { reason: 'malformed_body' };
    try {
      const rows = parseMfTickerFile(await this.sec.fetchJson<MfTickerFile>(MF_TICKERS_URL, scope));
      if (rows) return { retryAt: undefined, rows };
    } catch (error) {
      retryMs = Math.max(FUND_SLICE_RETRY_MS, retryAfterMs(error));
      cause = failureFields(error);
    }
    // Background index maintenance with no request of its own to attach to, so the
    // global logger carries it (#43).
    logger.warning(
      'Fund-ticker file (company_tickers_mf.json) failed to load; ETF and mutual-fund tickers stay unresolved until it is retried.',
      withExtra(requestContextService.createRequestContext({ operation: 'loadMfTickers' }), {
        endpoint: 'company_tickers_mf',
        retryInSeconds: Math.ceil(retryMs / 1000),
        ...cause,
      }),
    );
    return { retryAt: Date.now() + retryMs, rows: [] };
  }

  /**
   * Build the in-memory index. Equity rows fill `byTicker`, `byCik`, and — when they
   * carry a name — `allEntries` for name search. Fund rows fill `byTicker` only,
   * never `byCik`, because a registrant trust (CIK 36405 = Vanguard Index Funds)
   * holds many series; live fund rows also fill `bySeriesId`. On a shared symbol the
   * first to claim it wins, in the order equity, live fund, mirror fund: a fund
   * symbol never overrides an operating-company ticker on the rare cross-file
   * collision (SPCX), and a live fund entry, carrying series and class, supersedes
   * the mirror's bare row for the same symbol (#135). Former names from the
   * committed asset go into `allEntries` only.
   */
  private buildTickerCache(
    baseRows: TickerIndexRow[],
    funds: FundSlice,
    loadedAt: number,
  ): TickerCache {
    const byTicker = new Map<string, CikMatch>();
    const byCik = new Map<string, CikMatch>();
    const bySeriesId = new Map<string, CikMatch>();
    const listedCiks = new Set<string>();
    const allEntries: CikMatch[] = [];
    const mirrorFunds: FundRow[] = [];

    for (const row of baseRows) {
      if (row.kind === 'fund') {
        mirrorFunds.push(row);
        continue;
      }
      const match: CikMatch = {
        cik: row.cik,
        ticker: row.ticker,
        ...(row.name ? { name: row.name } : {}),
      };
      byTicker.set(row.ticker.toUpperCase(), match);
      listedCiks.add(match.cik);
      const existing = byCik.get(match.cik);
      byCik.set(match.cik, existing ? pickPreferredTicker(existing, match) : match);
      if (match.name) allEntries.push(match);
    }

    for (const row of [...funds.rows, ...mirrorFunds]) {
      const match: CikMatch = {
        cik: row.cik,
        ticker: row.ticker,
        ...(row.seriesId ? { seriesId: row.seriesId } : {}),
        ...(row.classId ? { classId: row.classId } : {}),
      };
      listedCiks.add(match.cik);
      const tickerKey = row.ticker.toUpperCase();
      if (!byTicker.has(tickerKey)) byTicker.set(tickerKey, match);

      // A series has one row per listed share class, so the first class registers the
      // series; later classes of the same series would only re-point it at the same trust.
      const seriesKey = row.seriesId?.toUpperCase();
      if (seriesKey && !bySeriesId.has(seriesKey)) bySeriesId.set(seriesKey, match);
    }

    for (const former of buildFormerNameEntries()) {
      allEntries.push({ cik: former.cik, name: former.name });
    }

    this.tickerCache = {
      allEntries,
      baseRows,
      byCik,
      bySeriesId,
      byTicker,
      formerTickers: buildFormerTickerIndex(formerTickerRows),
      fundRetryAt: funds.retryAt,
      listedCiks,
      loadedAt,
    };
    return this.tickerCache;
  }
}

/**
 * The units of an XBRL concept, keeping only those whose value is an array.
 * SEC's companyconcept endpoint serves some filers' units as an empty object —
 * `"units":{"USD":{}}` for Visa's and Coca-Cola's NetIncomeLoss — and the mirror
 * stores payloads as served, while every reader iterates a unit as a list of
 * facts. Dropped here, at the edge, a malformed unit reads as one the filer
 * reported nothing under (#141).
 */
function arrayUnits(
  units: Record<string, unknown> | undefined,
): Record<string, CompanyConceptUnit[]> {
  const kept: Record<string, CompanyConceptUnit[]> = {};
  for (const [unit, values] of Object.entries(units ?? {})) {
    if (Array.isArray(values)) kept[unit] = values;
  }
  return kept;
}

/**
 * The newest acceptance time, in ms, among the XBRL filings a submissions document lists
 * (#234). The `isXBRL` flag counts on any form: companyfacts takes facts from 8-Ks and
 * 424B2 fee exhibits as well as periodic reports. Archive pages are not read, so each
 * counts as an XBRL filing at the end of its last filing day (`filingTo` plus a day).
 * `+Infinity` — read live — when `recent` lacks either column or a time does not parse;
 * `-Infinity` when the filer lists no XBRL filing.
 */
function latestXbrlAcceptanceMs(filings: SubmissionsResponse['filings']): number {
  const { acceptanceDateTime, isXBRL } = filings.recent;
  if (!Array.isArray(acceptanceDateTime) || !Array.isArray(isXBRL)) {
    return Number.POSITIVE_INFINITY;
  }
  let latest = Number.NEGATIVE_INFINITY;
  for (const [i, flag] of isXBRL.entries()) {
    if (flag !== 1) continue;
    const accepted = Date.parse(acceptanceDateTime[i] ?? '');
    if (Number.isNaN(accepted)) return Number.POSITIVE_INFINITY;
    latest = Math.max(latest, accepted);
  }
  for (const page of filings.files) {
    const filedTo = Date.parse(page.filingTo);
    if (Number.isNaN(filedTo)) return Number.POSITIVE_INFINITY;
    latest = Math.max(latest, filedTo + DAY_MS);
  }
  return latest;
}

/** A frames period: `CY2025`, `CY2026Q3`, or the instant `CY2026Q3I`. */
const FRAME_PERIOD = /^CY(\d{4})(?:Q([1-4])I?)?$/;

/**
 * When filers stop reporting for a frames period, in ms (#234): November 1 of the next
 * year for an annual period, whose frame takes fiscal years ending as late as June 30
 * plus four months to file; the first day of the seventh month after its calendar
 * quarter for a quarterly or instant period. `+Infinity`, never closed, for any other.
 */
export function frameWindowClosesMs(period: string): number {
  const match = FRAME_PERIOD.exec(period);
  if (!match) return Number.POSITIVE_INFINITY;
  const year = Number(match[1]);
  return match[2] === undefined
    ? Date.UTC(year + 1, 10, 1)
    : Date.UTC(year, Number(match[2]) * 3 + 6, 1);
}

/**
 * The wait a failure's `data.retryAfter` asks for, in ms, at most the rate-limit
 * cool-down; 0 when it names none. A rate-limit refusal carries whole seconds; a 5xx
 * carries SEC's `Retry-After` header as sent, read when it gives seconds (an HTTP-date
 * reads as none).
 */
function retryAfterMs(error: unknown): number {
  const retryAfter = error instanceof McpError ? error.data?.retryAfter : undefined;
  const seconds = typeof retryAfter === 'string' ? Number(retryAfter) : retryAfter;
  if (typeof seconds !== 'number' || !(seconds > 0)) return 0;
  return Math.min(seconds, getServerConfig().rateLimitCooldownSeconds) * 1000;
}

/** A failed ticker-file load's log fields: its HTTP status and `data.reason` when it carries them, and its message. */
function failureFields(error: unknown): Record<string, unknown> {
  const data = error instanceof McpError ? error.data : undefined;
  return {
    ...(typeof data?.status === 'number' && { status: data.status }),
    ...(typeof data?.reason === 'string' && { reason: data.reason }),
    error: error instanceof Error ? error.message : String(error),
  };
}

/** Strict mirror mode's failure while the company-facts layer has never completed a sync. */
function companyFactsNotSynced(): McpError {
  return serviceUnavailable(
    'EDGAR mirror enabled but the company-facts layer is not synced; run `bun run mirror:init`',
    { layer: 'companyfacts' },
  );
}

/**
 * Classify a mirror ticker row. The mirror schema has no series or class column:
 * tickers-sync stores a fund symbol from company_tickers_mf.json with an empty
 * name, and every operating-company row with its registrant title, so the empty
 * name is what marks a fund (#135).
 */
function mirrorIndexRow(row: { cik: string; name: string; ticker: string }): TickerIndexRow {
  return row.name
    ? { cik: row.cik, kind: 'equity', name: row.name, ticker: row.ticker }
    : { cik: row.cik, kind: 'fund', ticker: row.ticker };
}

/**
 * Parse company_tickers_mf.json — columnar, with a `fields` header naming each
 * column — into fund rows. Returns `undefined` when the body lacks that shape or
 * the `cik` and `symbol` columns, which the caller treats as a failed load.
 */
function parseMfTickerFile(raw: MfTickerFile | null | undefined): FundRow[] | undefined {
  if (!Array.isArray(raw?.fields) || !Array.isArray(raw?.data)) return;
  const column = {
    cik: raw.fields.indexOf('cik'),
    classId: raw.fields.indexOf('classId'),
    seriesId: raw.fields.indexOf('seriesId'),
    symbol: raw.fields.indexOf('symbol'),
  };
  if (column.cik < 0 || column.symbol < 0) return;

  return raw.data
    .filter((row) => row[column.symbol])
    .map((row) => {
      const seriesId = column.seriesId >= 0 ? String(row[column.seriesId] ?? '') : '';
      const classId = column.classId >= 0 ? String(row[column.classId] ?? '') : '';
      return {
        cik: String(row[column.cik]).padStart(10, '0'),
        kind: 'fund',
        ticker: String(row[column.symbol]),
        ...(seriesId ? { seriesId } : {}),
        ...(classId ? { classId } : {}),
      };
    });
}

/**
 * Build former-name entries from the committed static asset.
 * Each tuple is [lowercasedName, zeroPaddedCIK].
 */
function buildFormerNameEntries(): Array<{ cik: string; name: string }> {
  return (formerNamesData as Array<[string, string]>).map(([name, cik]) => ({ cik, name }));
}

/**
 * EDGAR's EFTS `display_names[0]` embeds the ticker(s) and CIK in trailing
 * parentheticals (e.g. "Apple Inc.  (AAPL)  (CIK 0000320193)"). Strip them so
 * consumers see a clean entity name — ticker and CIK are already surfaced as
 * their own fields.
 */
export function cleanDisplayName(displayName: string): string {
  return displayName
    .replace(/\s*\(CIK\s*\d+\)/gi, '')
    .replace(/\s*\([A-Z0-9,\s.-]+\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse a quarterly EDGAR `master.idx` into filing rows. The file is a short
 * metadata preamble, then a `CIK|Company Name|Form Type|Date Filed|Filename`
 * header, a dashed separator line, then one pipe-delimited row per filing. Data
 * parsing begins after the separator; malformed rows (wrong field count,
 * non-numeric CIK) are skipped. The accession number is the filename basename
 * with the `.txt` suffix removed (`edgar/data/320193/0000320193-97-000010.txt`
 * → `0000320193-97-000010`). Exported for direct unit testing.
 */
export function parseMasterIndex(text: string): FullIndexEntry[] {
  const entries: FullIndexEntry[] = [];
  let inData = false;
  for (const line of text.split(/\r?\n/)) {
    if (!inData) {
      // The dashed separator line marks the boundary between preamble and data.
      if (line.startsWith('----')) inData = true;
      continue;
    }
    const parts = line.split('|');
    if (parts.length !== 5) continue;
    const [cik, companyName, form, filingDate, filename] = parts;
    if (!cik || !/^\d+$/.test(cik) || !filename) continue;
    const base = filename.slice(filename.lastIndexOf('/') + 1).replace(/\.txt$/i, '');
    entries.push({
      cik: cik.padStart(10, '0'),
      companyName: companyName ?? '',
      form: form ?? '',
      filingDate: filingDate ?? '',
      accessionNumber: base,
    });
  }
  return entries;
}

/**
 * Parse EDGAR's company-browse Atom feed into the registrant identity plus one row per
 * filing. A series ID EDGAR does not know answers 200 with its HTML no-match page rather
 * than a feed, which carries neither `company-info` nor entries and so parses to an empty
 * result — the caller's cue that the series is unknown. Exported for direct unit testing.
 */
export function parseSeriesFilingFeed(xml: string): SeriesFilingFeed {
  const doc = parseDocument(xml, { xmlMode: true, decodeEntities: true });
  const info = findTag(doc.children, 'company-info');
  const filings: SeriesFilingFeed['filings'] = [];
  for (const entry of findTags(doc.children, 'entry')) {
    const content = findTag(entry.children, 'content');
    const accessionNumber = childText(content, 'accession-number');
    if (!accessionNumber) continue;
    filings.push({
      accessionNumber,
      filingDate: childText(content, 'filing-date') ?? '',
      form: childText(content, 'filing-type') ?? '',
    });
  }
  return {
    registrantCik: childText(info, 'cik')?.padStart(10, '0'),
    registrantName: childText(info, 'conformed-name'),
    filings,
  };
}

/** The query start of the company-browse links an index page gives each party. */
const BROWSE_EDGAR_QUERY = 'browse-edgar?';
const CIK_PARAM = 'CIK=';
const TEN_DIGITS = /^\d{10}$/;

/** True for a character that ends an `href` value: whitespace or a control character, a quote, `<`, or `>`. */
function endsHref(code: number): boolean {
  return code <= 0x20 || code === 0x22 || code === 0x27 || code === 0x3c || code === 0x3e;
}

/**
 * The 10-digit CIKs a filing index page (`<accession>-index.html`) names, in page
 * order without repeats: every party block links its company as
 * `browse-edgar?CIK=<10 digits>&amp;action=getcompany`, while the page's other
 * `browse-edgar` links (latest filings, file number, SIC code) carry no `CIK`
 * parameter (#203). One forward pass: each link's query ends at the first character
 * that ends an `href`, the next link is searched for from there, and the `CIK`
 * parameter is looked for inside that query alone, so no character is scanned more
 * than twice whatever the markup. Exported for direct unit testing.
 */
export function filingPartyCiks(html: string): string[] {
  const ciks = new Set<string>();
  let link = html.indexOf(BROWSE_EDGAR_QUERY);
  while (link >= 0) {
    const start = link + BROWSE_EDGAR_QUERY.length;
    let end = start;
    while (end < html.length && !endsHref(html.charCodeAt(end))) end++;
    const query = html.slice(start, end);
    for (let at = query.indexOf(CIK_PARAM); at >= 0; at = query.indexOf(CIK_PARAM, at + 1)) {
      const opensParam = at === 0 || query[at - 1] === '&' || query[at - 1] === ';';
      const valueEnd = at + CIK_PARAM.length + 10;
      const value = query.slice(at + CIK_PARAM.length, valueEnd);
      const nextCode = query.charCodeAt(valueEnd);
      if (opensParam && TEN_DIGITS.test(value) && !(nextCode >= 0x30 && nextCode <= 0x39)) {
        ciks.add(value);
        break;
      }
    }
    link = html.indexOf(BROWSE_EDGAR_QUERY, end);
  }
  return [...ciks];
}

/**
 * Name of the raw XML document inside a filing's archive directory. The submissions feed
 * points at the human-readable rendering (`xslSCHEDULE_13D_X02/primary_doc.xml`,
 * `xslFormNPORT-P_X01/primary_doc.xml`); the raw document is the same basename at the root
 * of that directory. Idempotent, and answers the conventional default name for a filing
 * whose primary document the feed does not name.
 */
export function rawDocumentName(primaryDocument: string | undefined): string {
  const base = primaryDocument?.slice(primaryDocument.lastIndexOf('/') + 1);
  return base || 'primary_doc.xml';
}

/**
 * URL of a file in a filing's archive directory. The path carries the CIK with its
 * leading zeros stripped: SEC answers the zero-padded path with a 301 to the
 * unpadded one, which `fetch` follows inside the same pacer slot, so a padded URL
 * costs two requests (#156). Only the `data.sec.gov` APIs take the padded form.
 */
export function filingArchiveUrl(cik: string, accessionNumber: string, file: string): string {
  const unpadded = cik.replace(/^0+(?=\d)/, '');
  const noDashes = accessionNumber.replace(/-/g, '');
  return `https://www.sec.gov/Archives/edgar/data/${unpadded}/${noDashes}/${file}`;
}

/**
 * Enumerate the calendar quarters overlapping the inclusive [startDate, endDate]
 * range (both YYYY-MM-DD), returned NEWEST-first like the archive-page walk's
 * default order — a capped scan then keeps the most recent quarters, consistent with the
 * default filing-date-descending sort. Routes search_filings' pre-2001
 * full-index browse to the `master.idx` files it must fetch (#77).
 */
export function quartersInRange(
  startDate: string,
  endDate: string,
): Array<{ year: number; quarter: number }> {
  const quarterOf = (date: string) => Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1;
  const startYear = Number(startDate.slice(0, 4));
  const endYear = Number(endDate.slice(0, 4));
  const startQuarter = quarterOf(startDate);
  const endQuarter = quarterOf(endDate);
  const quarters: Array<{ year: number; quarter: number }> = [];
  for (let year = endYear; year >= startYear; year--) {
    const hi = year === endYear ? endQuarter : 4;
    const lo = year === startYear ? startQuarter : 1;
    for (let quarter = hi; quarter >= lo; quarter--) quarters.push({ year, quarter });
  }
  return quarters;
}

/** Companies a {@link withNamesakes} reading names before it counts the rest. */
const NAMESAKES_SHOWN = 3;

/**
 * `holder`, which `input` reached as a ticker not typed in uppercase, with a `reading` naming the
 * listed companies `input` also names or starts the name of, when the holder's own name does
 * neither: `Ross` is the ticker of BPGC Acquisition Corp. and the name of Ross Stores, and nothing
 * else in the answer would say that the second was not read.
 */
function withNamesakes(input: string, holder: CikMatch, entries: readonly CikMatch[]): CikMatch {
  const forms = nameQuery(input);
  const named = ({ name }: CikMatch) => {
    const tier = name && nameTier(name, forms);
    return tier !== undefined && tier !== '' && tier < SUBSTRING_TIER;
  };
  if (named(holder)) return holder;
  const namesakes = matchesByCik(
    entries.filter((entry) => entry.ticker && entry.cik !== holder.cik && named(entry)),
  );
  if (namesakes.length === 0) return holder;
  const shown = namesakes
    .slice(0, NAMESAKES_SHOWN)
    .map(({ cik, name, ticker }) => `${name} (${ticker}, CIK ${cik})`);
  const rest = namesakes.length - shown.length;
  const reading = `'${input}' read as the ticker ${holder.ticker}${holder.name ? ` of ${holder.name}` : ''}, not as the name of ${shown.join(' or ')}${rest > 0 ? ` or ${rest} more` : ''}`;
  return { ...holder, reading: holder.reading ? `${reading}; ${holder.reading}` : reading };
}

/**
 * `match`, a listed company whose name `input` starts, with a `reading` naming the company `input`
 * was the ticker of: `DINE` starts Dine Brands' name and was Rewards Network's ticker, and nothing
 * else in the answer would say that the second was not read.
 */
function withFormerHolder(input: string, match: CikMatch, holder: CikMatch): CikMatch {
  if (match.cik === holder.cik) return match;
  const ticker = match.ticker ? `${match.ticker}, ` : '';
  return {
    ...match,
    reading: `${input} read as part of the name ${match.name} (${ticker}CIK ${match.cik}), not as the former ticker of ${holder.name} (CIK ${holder.cik})`,
  };
}

/**
 * {@link EdgarApiService.resolveCik}'s answer: one match alone (with any earlier-holder metadata
 * for its current ticker attached without setting `reading`, #359), or several/none as the list.
 */
function oneOrAllWithEarlier(matches: CikMatch[], cache: TickerCache): CikMatch | CikMatch[] {
  const [only, ...others] = matches;
  return only && others.length === 0 ? withEarlierHolderMeta(only, cache) : matches;
}

/**
 * Pick the better of two ticker entries sharing a CIK. SEC's
 * `company_tickers.json` lists every class, preferred-share, and debt-security
 * ticker against the same CIK (e.g. JPM + JPM-PA/JPM-PB/…, PRU + PFH/PRH/PRS).
 * Rules, in order:
 *
 * 1. **Tickers without a hyphen win over hyphenated.** Common stock has no
 *    class suffix (`JPM`, `BAC`, `C`); preferred shares carry hyphenated
 *    suffixes (`JPM-PA`, `BAC-PS`, `C-PR`).
 * 2. **Otherwise, the incumbent (first-seen) wins.** SEC lists common stock as
 *    the primary entry per CIK, with debt/note securities and additional share
 *    classes appended later (Prudential's PRU precedes PFH/PRH/PRS; Berkshire's
 *    BRK-A precedes BRK-B). The `byCik` build iterates `Object.values()` in
 *    insertion order, so the earliest match — typically the common stock —
 *    stays in the index unless rule 1 displaces it.
 *
 * Missing tickers (defensive — `CikMatch.ticker` is optional in the type but
 * always set by `loadTickerCache`) lose to defined ones.
 */
export function pickPreferredTicker(a: CikMatch, b: CikMatch): CikMatch {
  if (!a.ticker) return b;
  if (!b.ticker) return a;
  const aHyphen = a.ticker.includes('-');
  const bHyphen = b.ticker.includes('-');
  if (aHyphen !== bHyphen) return aHyphen ? b : a;
  return a;
}

/**
 * Wait on a shared load under the waiter's own signal, charging the waiter the
 * failure time the load spent while it waited — no more, so a call that joins a
 * load late is not billed for the failures before it asked (#179). One wait per
 * call: a call already waiting joins that wait.
 */
function awaitShared<T>(shared: SharedLoad<T>, waiter: CallScope): Promise<T> {
  let wait = shared.waits.get(waiter);
  if (!wait) {
    const spentBefore = shared.scope.spentMs;
    wait = untilAborted(shared.promise, waiter.signal).finally(() => {
      waiter.charge(shared.scope.spentMs - spentBefore);
    });
    shared.waits.set(waiter, wait);
  }
  return wait;
}

/** The parallel-array columns every submissions reader indexes, in `filings.recent` and on an archive page. */
const FILING_COLUMNS = [
  'accessionNumber',
  'filingDate',
  'form',
  'primaryDocument',
  'primaryDocDescription',
  'reportDate',
] as const satisfies ReadonlyArray<keyof FilingsRecent>;

/**
 * True when `value` carries the six indexed columns as arrays. Lengths are not
 * compared and elements are not checked: the readers loop over one column and
 * default the rest per row (#186).
 */
function isFilingColumns(value: unknown): value is FilingsRecent {
  return isRecord(value) && FILING_COLUMNS.every((column) => Array.isArray(value[column]));
}

/**
 * True when `value` carries what the submissions readers index without a guard:
 * `filings.recent`'s columns, the `filings.files` archive manifest, `tickers`, and
 * `exchanges` (#186). Empty arrays pass; optional columns are not required.
 */
function isSubmissionsBody(value: unknown): value is SubmissionsResponse {
  if (!isRecord(value) || !Array.isArray(value.tickers) || !Array.isArray(value.exchanges)) {
    return false;
  }
  const { filings } = value;
  return isRecord(filings) && isFilingColumns(filings.recent) && Array.isArray(filings.files);
}

/**
 * Caller text as it is sent to EDGAR full-text search, the one encoding every `q` and
 * `keysTyped` value goes through: each backslash doubled and each control character
 * (Unicode category Cc) written as `\uXXXX`, so a term holding either is searched as
 * typed. Quotes, operators, and wildcards pass unchanged and keep their search syntax
 * (#205).
 */
function escapeEftsText(text: string): string {
  return text.replace(/[\\\p{Cc}]/gu, (char) =>
    char === '\\' ? '\\\\' : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

// Init/accessor pattern
let _service: EdgarApiService | undefined;

export function initEdgarApiService(): void {
  _service = new EdgarApiService();
}

export function getEdgarApiService(): EdgarApiService {
  if (!_service)
    throw new Error('EdgarApiService not initialized — call initEdgarApiService() in setup()');
  return _service;
}

/** Stop the service's request pacer — wired through `createApp({ teardown })`. */
export function disposeEdgarApiService(): void {
  _service?.dispose();
}
