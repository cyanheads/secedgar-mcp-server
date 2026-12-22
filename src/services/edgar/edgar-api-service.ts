/**
 * @fileoverview Rate-limited HTTP client for all SEC EDGAR API interactions.
 * Handles User-Agent compliance, request pacing, SEC's rate-limit block, retry
 * with backoff, CIK resolution, and ticker/entity caching.
 * @module services/edgar/edgar-api-service
 */

import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  httpErrorFromResponse,
  httpStatusToErrorCode,
  isRecord,
  logger,
  type Pacer,
  requestContextService,
  withExtra,
} from '@cyanheads/mcp-ts-core/utils';
import { parseDocument } from 'htmlparser2';
import { getServerConfig } from '@/config/server-config.js';
import { type EdgarMirror, getEdgarMirror } from '@/services/edgar/mirror/index.js';
import { type BodyCharset, BodyTextDecoder } from './body-text-decoder.js';
import { CALL_FAILURE_BUDGET_MS, CallScope } from './call-scope.js';
import formerNamesData from './data/former-names.json' with { type: 'json' };
import formerTickersData from './data/former-tickers.json' with { type: 'json' };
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
  buildFormerTickerIndex,
  type FormerTickerIndex,
  readFormerTicker,
  withEarlierHolders,
} from './former-tickers.js';
import { type CusipLookup, cusipQuery, lookUpCusip } from './issuer-cusip.js';
import { listedSymbol, readTickerSpelling } from './listing-codes.js';
import { MF_TICKERS_URL, parseTickerFile, TICKERS_URL } from './mirror/types.js';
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

const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 1000;
/**
 * Statuses worth a retry. 429 is deliberately absent: SEC holds a rate-limit block
 * until the request rate has stayed under the threshold for ten minutes, so the
 * ~3s retry budget cannot outlast it and every retry restarts the clock the caller
 * is waiting on (#112). An attempt that gets no HTTP response at all (#173), and
 * one whose body fails to read after its headers (#181), retry on the same ladder.
 */
const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);

/**
 * How long one attempt may wait for response headers, counted from dispatch, before
 * it is aborted and retried as a no-response failure (#173). Bun applies no connect
 * timeout of its own — an unanswered connect waits out the OS TCP timeout, 75 s on
 * macOS — and neither runtime bounds a server that accepts and never answers, so one
 * attempt could outlast the MCP client's 60 s request timeout alone. Each wait is
 * also clamped to what is left of the call's {@link CALL_FAILURE_BUDGET_MS}, which
 * bounds a whole tool call's failure time (#179). The clock starts once the
 * pacer dispatches the request, so queue time never counts, and stops at headers;
 * the body is bounded only by {@link BODY_IDLE_TIMEOUT_MS}, so a multi-megabyte body
 * that keeps arriving is never cut off. SEC's slowest reads sampled send headers in
 * under 2 s.
 */
const ATTEMPT_HEADERS_TIMEOUT_MS = 15_000;

/**
 * How long a response body may go without a byte before the read is abandoned and
 * the attempt retried as a body-read failure (#181). Measured between reads, never
 * across the whole body, so a body still arriving, however slowly, is never cut.
 * Without it a stalled body holds the call until undici's 300 s body timeout on
 * Node, and indefinitely on Bun.
 */
const BODY_IDLE_TIMEOUT_MS = 15_000;

/**
 * `data.reason` once SEC gave no complete, readable answer: the last attempt got no
 * HTTP response (#173) or its body failed to read, or a 200 body was not JSON
 * (#181) or lacked the shape its readers index (#186). Declared retryable on every
 * tool that reaches SEC; set on `data.retryable` here for the same reason as
 * `rate_limited` (#122).
 */
const SEC_UNREACHABLE_REASON = 'sec_unreachable';

/**
 * `data.reason` once SEC answered the last attempt with a 500, 502, 503, or 504,
 * whatever the earlier attempts got (#233). Declared and set retryable beside
 * `sec_unreachable`, under one code for all four: a 504 is SEC's gateway failing,
 * as this service's own header timeout is (#173), not this request timing out.
 */
const SEC_UNAVAILABLE_REASON = 'sec_unavailable';

/**
 * One attempt's outcome: SEC's HTTP answer, whatever its status, or none at all — a
 * runtime `fetch` rejection (connection refused or reset, DNS failure, a connect
 * timeout) or no response headers within `capMs`, the lesser of
 * {@link ATTEMPT_HEADERS_TIMEOUT_MS} and the call's failure budget left (#179).
 * `waitedMs` runs from dispatch to headers or to the rejection — for a call that
 * counted a probe's attempt as its own, the time it waited on that probe.
 */
type Attempt =
  | { readonly kind: 'answered'; readonly response: Response; readonly waitedMs: number }
  | {
      readonly kind: 'unanswered';
      readonly capMs: number;
      readonly rejection: unknown;
      readonly timedOut: boolean;
      readonly waitedMs: number;
    };

type UnansweredAttempt = Extract<Attempt, { kind: 'unanswered' }>;

/** An attempt never sent because the call's failure budget was already spent (#179). */
interface BudgetSpent {
  readonly kind: 'budget_spent';
}

const BUDGET_SPENT: BudgetSpent = { kind: 'budget_spent' };

/**
 * An attempt SEC answered whose body then failed to read (#181): the read rejected —
 * the connection broke off, the chunk framing or the compression was invalid — or no
 * bytes arrived for `capMs` (`stalled`), the lesser of {@link BODY_IDLE_TIMEOUT_MS}
 * and the budget left. `waitedMs` is the failing read's own wait, never the time
 * earlier bytes took to arrive.
 */
interface BodyFailedAttempt {
  readonly capMs: number;
  readonly kind: 'body_failed';
  readonly rejection: unknown;
  readonly stalled: boolean;
  readonly waitedMs: number;
}

/**
 * One attempt's body read: its text, or why it failed and the text read before it
 * did — which only the error-body capture keeps (#202).
 */
type BodyRead =
  | { readonly kind: 'read'; readonly text: string }
  | (BodyFailedAttempt & { readonly text: string });

/** Where a head read stops: once `stopAt`, when given, appears in the text so far, or `maxBytes` have arrived. */
interface HeadCutoff {
  readonly maxBytes: number;
  readonly stopAt?: string;
}

/**
 * A failure EDGAR full-text search relays in a 200 body in place of its payload (#206):
 * `errorType` is the class of the error its OpenSearch client threw, `errorMessage`
 * that error's message, when the body carries one as a string.
 */
interface EftsBackendError {
  readonly errorMessage: string | undefined;
  readonly errorType: string;
}

/**
 * An attempt whose 200 body read whole but relays a transient failure of the search
 * backend behind it (#206). `waitedMs` is the body read's own time, charged with the
 * wait for the attempt's headers.
 */
interface BackendFailedAttempt {
  readonly error: EftsBackendError;
  readonly kind: 'backend_failed';
  readonly waitedMs: number;
}

/** An attempt the ladder may retry, or the last one, whose failure decides the error. */
type FailedAttempt = Attempt | BodyFailedAttempt | BackendFailedAttempt;

/** A 2xx body as a request's reader returns it: what it read, or the failure that fails the attempt. */
type BodyOutcome<T> =
  { readonly kind: 'read'; readonly value: T } | BodyFailedAttempt | BackendFailedAttempt;

/** How one request reads its answer. */
interface ReadOptions {
  /**
   * The transient backend failure a whole 2xx body relays, which fails the attempt
   * like a 5xx — or `undefined` for a body to return. Opt-in per request: only EDGAR
   * full-text search answers its backend's failures this way (#206).
   */
  readonly backendFailure?: (text: string, url: string) => EftsBackendError | undefined;
  /** Read only the body's head (`tryGetFilingDocumentHead`). */
  readonly cutoff?: HeadCutoff;
}

/**
 * Every way SEC gives no complete, readable answer — each ends as `sec_unreachable`,
 * including a request the call's spent failure budget kept from being sent (#179),
 * and a 200 body that is not the JSON the request reads: not JSON at all (#181), or
 * JSON without the shape its readers index (#186).
 */
type Unreadable =
  | UnansweredAttempt
  | BodyFailedAttempt
  | BudgetSpent
  | { readonly kind: 'unexpected_body'; readonly rejection: unknown };

/**
 * How a request's retry ladder ended: on which attempt of how many its scope allows,
 * and whether the call's failure budget ended it — retries it stopped, or a last
 * wait it cut short (#179).
 */
interface LadderEnd {
  readonly attempt: number;
  /** `MAX_RETRIES`, or 1 under a single-attempt scope (#258). */
  readonly attempts: number;
  readonly budgetStopped: boolean;
}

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
 * `data.reason` on every SEC rate-limit failure — the upstream 429 and a call
 * refused locally while the cool-down after one runs — so a caller branches the
 * same way on either (#116). Both also set `data.retryable: true` (#122): the
 * tools declare the reason retryable, and the framework copies that onto a
 * service throw only at the tool boundary, so the error carries it itself to hold
 * wherever it surfaces.
 */
const RATE_LIMITED_REASON = 'rate_limited';

/**
 * This server's view of SEC's rate-limit block (#116). SEC stops serving an IP
 * until its request rate has stayed under the limit for ten minutes, and every
 * request sent meanwhile restarts that clock, so after a 429 nothing may go out:
 * - `open` — send normally.
 * - `closed` — refuse every call locally until `reopensAt`; the first call after
 *   that instant becomes the probe.
 * - `probing` — the probe is in flight; every other call waits on `settled`, then
 *   re-reads the gate. `settled` carries the probe's attempt when it got no HTTP
 *   response, which every waiter counts as one of its own (#173). A probe whose own
 *   call is cancelled settles with nothing, so a waiter probes in its place (#179).
 */
type BlockGate =
  | { readonly state: 'open' }
  | { readonly state: 'closed'; readonly reopensAt: number }
  | { readonly state: 'probing'; readonly settled: Promise<UnansweredAttempt | undefined> };

const OPEN_GATE: BlockGate = { state: 'open' };

/** A call cleared to send: the gate it was admitted under, and — for the probe — how to settle it. */
interface Admission {
  gate: BlockGate;
  /**
   * Present on the probe only: the probe's attempt, or `undefined` when none was
   * made — it threw first, or its call was cancelled.
   */
  releaseProbe?: (outcome: Attempt | BudgetSpent | undefined) => void;
}

/**
 * Recovery hint for both the upstream 429 and the local refusal. The message
 * carries the seconds remaining too, so a client reading only `content[]` sees
 * the wait as well as one reading `data.retryAfter`.
 */
function rateLimitHint(retryAfterSeconds: number): string {
  return `SEC is rate-limiting this server's IP. It resumes serving an IP only after its request rate has stayed below 10 requests/second for 10 minutes, and any request sent meanwhile restarts that clock, so this server sends nothing to SEC until the cool-down ends — retry in ${retryAfterSeconds} seconds. A shared outbound IP can trigger the block even while this server stays under the limit.`;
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

/** A month's two files as one. */
const failsMonthOf = (files: readonly FailsFile[]): FailsMonth => ({
  files: files.map((file) => file.state),
  securities: mergeFailsFiles(files.map((file) => file.securities)),
});

/** A fails-to-deliver month being loaded. */
interface FailsLoad {
  readonly month: Promise<FailsMonth>;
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
  /** When `baseRows` loaded. The index expires a TTL after it; a fund-slice retry leaves it alone. */
  loadedAt: number;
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
// Corporate-suffix normalization
// ---------------------------------------------------------------------------

/**
 * Terminal corporate-suffix token → the canonical long form it compares as. Four
 * separate buckets, never merged: the registry carries real distinct registrants
 * that differ only in which suffix they use (`TORO CO` CIK 0000737758 vs
 * `TORO CORP.` CIK 0001941131), so one shared "has a suffix" marker would compare
 * two different companies equal.
 */
const SUFFIX_CANONICAL = new Map([
  ['corp', 'corporation'],
  ['corporation', 'corporation'],
  ['inc', 'incorporated'],
  ['incorporated', 'incorporated'],
  ['co', 'company'],
  ['company', 'company'],
  ['ltd', 'limited'],
  ['limited', 'limited'],
]);

/**
 * Expand a lowercased company name's trailing corporate-suffix token to its
 * canonical long form, so a query spelling the suffix out matches a registry title
 * abbreviating it (`beacon financial corporation` ↔ `beacon financial corp`) (#107).
 *
 * Only the terminal whitespace-delimited token is considered, and a trailing `.`
 * or `,` is stripped from it as part of recognizing it (`toro corp.`,
 * `society pass incorporated.`). Everything else is left byte-for-byte alone: the
 * long-form words also occur mid-name in titles ending in a different suffix
 * (`american water works company, inc.`), and a terminal token that only contains
 * a suffix (`ltd./adr`) is not one. Names with no recognized terminal suffix come
 * back unchanged, so the result is safe to compare against a raw lowercased name.
 */
export function normalizeCompanySuffix(name: string): string {
  const cut = name.lastIndexOf(' ');
  if (cut < 0) return name;
  const canonical = SUFFIX_CANONICAL.get(name.slice(cut + 1).replace(/[.,]$/, ''));
  return canonical ? `${name.slice(0, cut)} ${canonical}` : name;
}

/**
 * Every terminal token `stripCompanySuffix` drops: the four `SUFFIX_CANONICAL`
 * buckets plus the entity forms that have no bucket — `plc`, `llc`, the `lp` family,
 * `nv`, `sa`, `ag`, `se` — written with or without periods. Dropping only, never
 * normalizing: these forms stay out of `SUFFIX_CANONICAL`, so `lp` never folds into
 * `ltd` (#107). With them, `Rio Tinto` ties RIO TINTO LTD and RIO TINTO PLC instead
 * of silently picking the one whose suffix happens to sit in a bucket (#155).
 */
const DROPPABLE_SUFFIXES = new Set([
  ...SUFFIX_CANONICAL.keys(),
  'plc',
  'llc',
  'l.l.c',
  'lp',
  'l.p',
  'nv',
  'n.v',
  'sa',
  's.a',
  'ag',
  'se',
]);

/**
 * Drop a lowercased company name's terminal entity-suffix token, and a comma before
 * it (`itron, inc.` → `itron`), or return `undefined` when it has none. Applied to
 * registry names only — never to the query, whose own suffix must still match, so
 * `Toro Co` never meets `TORO CORP.` and `Rio Tinto plc` never meets RIO TINTO LTD (#155).
 */
function stripCompanySuffix(name: string): string | undefined {
  const cut = name.lastIndexOf(' ');
  if (cut < 0 || !DROPPABLE_SUFFIXES.has(name.slice(cut + 1).replace(/[.,]$/, ''))) return;
  return name.slice(0, cut).replace(/,$/, '').trimEnd();
}

/**
 * The end of a lowercased name SEC tags with a state whose code reads as a suffix once its slash
 * folds to a space: Nevada and Colorado. Such a tag is never dropped as one, so `Acme Corp`
 * names ACME CORP/NV no more exactly than ACME CORP/DE (#334).
 */
const SUFFIX_LIKE_STATE_TAG = /\/(?:nv|co)$/;

/**
 * A letter or digit: the characters a name's word boundary falls between (#218), and the
 * word-char guard for leading-`the` stripping (#326). A query with none names no company.
 */
export const NAME_WORD_CHAR = /[\p{L}\p{N}]/u;

/** Lowercase letters no accent comes off, each with the ASCII spelling SEC writes it in (#334). */
const UNDECOMPOSED_LETTERS: ReadonlyMap<string, string> = new Map([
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
]);

/**
 * Spell a lowercased name the way SEC's ASCII ticker file does (#334): accents drop,
 * full-width forms narrow, {@link UNDECOMPOSED_LETTERS} are written out, and every dash and the
 * minus sign become `-`. A character with no ASCII form stays.
 */
function spellInAscii(name: string): string {
  return (
    name
      // Marks go before NFKD as well as after it: it reorders each run of them, which would cost
      // more than linear time. `´` goes too, since NFKD leaves a space in its place.
      .replace(/[\p{M}´]/gu, '')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[\p{Pd}\u2212]/gu, '-')
      .replace(/\P{ASCII}/gu, (letter) => UNDECOMPOSED_LETTERS.get(letter) ?? letter)
  );
}

/**
 * Normalize a lowercased company name for the name passes' folded comparison tiers and the
 * entity index's second request (#327): spell it in ASCII (`spellInAscii`, #334); delete every
 * comma, period, and apostrophe, typographic ones and the backtick included (#210, #334);
 * replace each word-internal hyphen or slash (a letter or digit on both sides) with a space
 * (#326, #334); write `and` between two spaces as `&`, and every `&` with a space on each side
 * (#334); collapse each whitespace run to one space and trim the ends (#219); and drop a
 * leading `the ` when the remainder contains a letter or digit (#326). That lets `QXO Inc` meet
 * `QXO, Inc.`, `U.S. Bancorp` meet `US BANCORP`, `Macys` meet `Macy's, Inc.`, `Estée Lauder`
 * meet `ESTEE LAUDER COMPANIES INC`, `Coca-Cola` meet `COCA COLA CO`, `Novo Nordisk A/S` meet
 * `NOVO NORDISK A S`, `AT and T` meet `AT&T INC.`, and `The Home Depot` meet `HOME DEPOT,
 * INC.`. A period is deleted, never turned into a space, so a dotted initialism meets its
 * undotted spelling. SEC's file holds no word `and`, so writing it as `&` merges no two names.
 * Everything else stays — `\`, a hyphen or slash at a word's edge or doubled, and spaced
 * initials (`joinSpacedInitials` is a separate step) — and a returned name is never folded.
 */
export function foldNamePunctuation(name: string): string {
  // Every name SEC's file holds is ASCII, so the Unicode steps run on a caller's text only.
  const folded = (/\P{ASCII}/u.test(name) ? spellInAscii(name) : name)
    .replace(/[,.'`‘’‛ʼʻ′]/g, '')
    .replace(/(?<=[\p{L}\p{N}])[-/](?=[\p{L}\p{N}])/gu, ' ')
    .replace(/&|(?<=\s)and(?=\s)/gi, ' & ')
    .replace(/\s{2,}|[^\S ]/g, ' ')
    .trim();
  if (folded.length > 4 && folded.slice(0, 4).toLowerCase() === 'the ') {
    const rest = folded.slice(4);
    if (NAME_WORD_CHAR.test(rest)) return rest;
  }
  return folded;
}

/**
 * Join each run of two or more one-letter words into one word (`j m smucker co` →
 * `jm smucker co`), so `JM Smucker` meets the conformed name `J M SMUCKER Co` and
 * `WP Carey` meets `W. P. Carey Inc.` once folded (#219). Reads a folded name: words are
 * split on single spaces, and a word is one letter in any script — a digit or a symbol
 * ends the run. A space joins when a one-letter word sits on each side of it; the
 * lookarounds are fixed-width, so the scan stays linear in the name's length.
 */
export function joinSpacedInitials(name: string): string {
  return name.replace(/(?<=(?:^| )\p{L}) (?=\p{L}(?: |$))/gu, '');
}

/**
 * Whether index `at` of `text` is a word boundary — a letter or digit on exactly one side,
 * regex `\b` read over every script (#218). Either end of the string counts as a side
 * with neither.
 */
function isWordBoundary(text: string, at: number): boolean {
  return NAME_WORD_CHAR.test(text.charAt(at - 1)) !== NAME_WORD_CHAR.test(text.charAt(at));
}

/**
 * Whether `name` contains `query` starting at a word boundary, so a substring hit never
 * begins inside a word: `embassy bancorp, inc.` does not contain `sy bancorp, inc.` (#218).
 * The query may end mid-word (`berkshire hath`). Every occurrence is tried, since the first
 * can sit mid-word and a later one at a word start.
 */
export function containsFromWordStart(name: string, query: string): boolean {
  for (let at = name.indexOf(query); at >= 0; at = name.indexOf(query, at + 1)) {
    if (isWordBoundary(name, at)) return true;
  }
  return false;
}

/**
 * Name-search tiers, strongest first: exact as written (`normalizeCompanySuffix` and
 * `stripCompanySuffix` included), exact once folded (`foldNamePunctuation` on both sides,
 * then the same two), exact once spaced initials join (`joinSpacedInitials` on the folded
 * forms, then the same two), prefix of the joined form ending at a word boundary of the
 * name, substring as written starting at a word boundary of the name (#210, #218, #219, #326,
 * #334). The as-written tiers compare the original strings, so an accented query reaches a name
 * only through the folded ones.
 */
export type NameTier = 0 | 1 | 2 | 3 | 4;
const NAME_TIERS: readonly NameTier[] = [0, 1, 2, 3, 4];
/** The loosest exact tier: 0–2 are exact, 3 is prefix, 4 is substring. */
export const LAST_EXACT_TIER: NameTier = 2;

/** A name query's comparison forms, computed once per search for {@link nameTier}. */
export interface NameQuery {
  readonly folded: string;
  readonly foldedNormalized: string;
  readonly joined: string;
  readonly joinedNormalized: string;
  readonly lower: string;
  readonly lowerNormalized: string;
}

/** The comparison forms of `query` (trimmed) that {@link nameTier} reads. */
export function nameQuery(query: string): NameQuery {
  const lower = query.trim().toLowerCase();
  const folded = foldNamePunctuation(lower);
  const joined = joinSpacedInitials(folded);
  return {
    lower,
    lowerNormalized: normalizeCompanySuffix(lower),
    folded,
    foldedNormalized: normalizeCompanySuffix(folded),
    joined,
    joinedNormalized: normalizeCompanySuffix(joined),
  };
}

/**
 * The {@link NameTier} at which `name` (any case) matches `query`, or `undefined` when no
 * tier reaches it. The three exact tiers also accept a suffix-normalized equality (#107)
 * and the name minus its terminal suffix, so `Apple` names `Apple Inc.` exactly (#155), a
 * state tag aside ({@link SUFFIX_LIKE_STATE_TAG}); the query's own suffix is never dropped, so
 * `Toro Co` never meets `TORO CORP.`.
 */
export function nameTier(name: string, query: NameQuery): NameTier | undefined {
  const lowerName = name.toLowerCase();
  // A suffix-dropped name is a prefix of the full one, so the strip runs on prefix hits only.
  const isExact = (candidate: string, form: string, formNormalized: string): boolean =>
    candidate === form ||
    normalizeCompanySuffix(candidate) === formNormalized ||
    (candidate.startsWith(form) &&
      stripCompanySuffix(candidate) === form &&
      !SUFFIX_LIKE_STATE_TAG.test(lowerName));
  if (isExact(lowerName, query.lower, query.lowerNormalized)) return 0;
  const foldedName = foldNamePunctuation(lowerName);
  if (isExact(foldedName, query.folded, query.foldedNormalized)) return 1;
  const joinedName = joinSpacedInitials(foldedName);
  // With no initials joined on either side, this repeats the folded tier's comparison.
  if (
    (joinedName !== foldedName || query.joined !== query.folded) &&
    isExact(joinedName, query.joined, query.joinedNormalized)
  ) {
    return 2;
  }
  // A query of apostrophes alone (`ʼ` is a letter to Unicode) folds to nothing, which would
  // start every name.
  if (
    query.joined !== '' &&
    joinedName.startsWith(query.joined) &&
    isWordBoundary(joinedName, query.joined.length)
  ) {
    return 3;
  }
  return containsFromWordStart(lowerName, query.lower) ? 4 : undefined;
}

/**
 * A joined form's words, sorted: the word-order tier's comparison key (#236). One-letter words
 * around an `&` count as one word, in order, as joined initials do: `M&F Bank` is not F&M BANK
 * CORP (#334).
 */
function sortedWords(joined: string): string {
  return joined
    .replace(/(?<=(?:^| )\p{L}) & (?=\p{L}(?: |$))/gu, '&')
    .split(' ')
    .sort()
    .join(' ');
}

/**
 * The word-order tier's key for a query: its joined form with the terminal suffix normalized,
 * words sorted — the query's own suffix is never dropped (#155). `undefined` for one word,
 * which the exact tiers already compare.
 */
function wordOrderQueryKey(query: NameQuery): string | undefined {
  return query.joined.includes(' ') ? sortedWords(query.joinedNormalized) : undefined;
}

/**
 * The keys a registry or former name meets the word-order tier under (#236): its words once
 * folded and its initials joined, sorted, with the terminal suffix normalized
 * (`normalizeCompanySuffix`) and, when it has one that is no state tag, dropped
 * (`stripCompanySuffix`) — the exact tiers' rules — so `SCHWAB CHARLES CORP` meets `Charles
 * Schwab Corp` and `Charles Schwab`. A key of one word is left out, since a query of one word
 * never reaches the tier.
 */
function wordOrderKeys(name: string): string[] {
  const lowerName = name.toLowerCase();
  const joined = joinSpacedInitials(foldNamePunctuation(lowerName));
  const stripped = SUFFIX_LIKE_STATE_TAG.test(lowerName) ? undefined : stripCompanySuffix(joined);
  return [normalizeCompanySuffix(joined), ...(stripped === undefined ? [] : [stripped])]
    .filter((form) => form.includes(' '))
    .map(sortedWords);
}

/** `entries` with each CIK's first entry only, in order: a company's current and former names can both match. */
function matchesByCik(entries: readonly CikMatch[]): CikMatch[] {
  const seen = new Set<string>();
  return entries.filter((entry) => !seen.has(entry.cik) && seen.add(entry.cik));
}

/** Word-order key → the entries meeting it, in `entries` order (#236). */
function buildWordOrderIndex(entries: readonly CikMatch[]): Map<string, CikMatch[]> {
  const index = new Map<string, CikMatch[]>();
  for (const entry of entries) {
    if (!entry.name) continue;
    for (const key of wordOrderKeys(entry.name)) {
      const hits = index.get(key);
      if (hits) hits.push(entry);
      else index.set(key, [entry]);
    }
  }
  return index;
}

// ---------------------------------------------------------------------------
// Near-match company suggestions
// ---------------------------------------------------------------------------

/**
 * Run a trigram similarity scan over the in-memory entry set. Each entry is scored
 * on its name and on its ticker, and keeps the higher of the two — one ranked,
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
    const score = Math.max(
      entry.name ? similarity(entry.name.toLowerCase()) : 0,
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

// ---------------------------------------------------------------------------
// Side reads (#283)
// ---------------------------------------------------------------------------

/** The pacer's name, which its `RequestCancelled` message on disposal carries. */
const PACER_NAME = 'sec-edgar';

/**
 * How many pacer start gaps a side read may wait for its turn before it leaves unsent
 * (#283). Every waiter settles by it whatever its own signal, so sustained primary load
 * cannot pile side reads up, and it scales with `EDGAR_RATE_LIMIT_RPS`.
 */
const SIDE_READ_MAX_WAIT_GAPS = 100;

/** A side read waiting for its turn. */
interface SideReadWaiter {
  readonly onAbort: () => void;
  readonly reject: (reason: unknown) => void;
  readonly resolve: (release: () => void) => void;
  readonly signal: AbortSignal;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * The tier in front of the FIFO pacer that lets best-effort side reads yield to primary
 * reads (#283). A side read is handed to the pacer only while no primary read is queued
 * there, and one at a time, so a primary read arriving behind waiting side reads starts
 * ahead of all of them, behind at most the one already handed over. A side read that leaves
 * while it waits — its signal fires, a 429 closes the block gate, the service is disposed,
 * or {@link SIDE_READ_MAX_WAIT_GAPS} gaps pass — sends nothing and costs no slot.
 */
class SideReadTier {
  /** Primary reads handed to the pacer and not yet dispatched or withdrawn. */
  #primariesQueued = 0;
  /** Set while a side read holds the turn: handed to the pacer, not yet dispatched or withdrawn. */
  #turnTaken = false;
  readonly #waiting: SideReadWaiter[] = [];
  readonly #maxWaitMs: number;

  constructor(maxWaitMs: number) {
    this.#maxWaitMs = maxWaitMs;
  }

  /** Counts a primary read as queued in the pacer until the returned release, idempotent, runs. */
  queuePrimary(): () => void {
    this.#primariesQueued++;
    return this.#release(() => {
      this.#primariesQueued--;
    });
  }

  /**
   * The turn's release when the turn is free and no primary read is queued, else
   * `undefined`. Synchronous, as a primary read joins the pacer, so a side read asking
   * while the pacer holds no primary read is never overtaken by one asking just after it.
   */
  tryTurn(): (() => void) | undefined {
    return this.#open() ? this.#take() : undefined;
  }

  /**
   * Waits, in arrival order, for the turn. Rejects with `signal`'s reason when it fires,
   * and with a `Timeout` once {@link SIDE_READ_MAX_WAIT_GAPS} gaps pass, never having sent.
   */
  waitTurn(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers<() => void>();
    const onAbort = () => this.#drop(waiter, signal.reason);
    const timer = setTimeout(
      () =>
        this.#drop(
          waiter,
          timeout(
            `SEC EDGAR request not sent: this best-effort read waited ${seconds(this.#maxWaitMs)} s for a pacer slot while other requests held it.`,
          ),
        ),
      this.#maxWaitMs,
    );
    timer.unref?.();
    const waiter: SideReadWaiter = { resolve, reject, signal, onAbort, timer };
    signal.addEventListener('abort', onAbort, { once: true });
    this.#waiting.push(waiter);
    return promise;
  }

  /** Rejects every waiting side read with `error()` — none of them sent. */
  refuseWaiting(error: () => unknown): void {
    for (const waiter of this.#waiting.splice(0)) {
      this.#detach(waiter);
      waiter.reject(error());
    }
  }

  #open(): boolean {
    return !this.#turnTaken && this.#primariesQueued === 0;
  }

  #take(): () => void {
    this.#turnTaken = true;
    return this.#release(() => {
      this.#turnTaken = false;
    });
  }

  /** A once-only release: `undo`, then the turn to the next waiter if that opened it. */
  #release(undo: () => void): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      undo();
      this.#pass();
    };
  }

  /** Hands the turn to the longest waiter once it is open. */
  #pass(): void {
    if (!this.#open()) return;
    const next = this.#waiting.shift();
    if (!next) return;
    this.#detach(next);
    next.resolve(this.#take());
  }

  #drop(waiter: SideReadWaiter, reason: unknown): void {
    const index = this.#waiting.indexOf(waiter);
    if (index === -1) return;
    this.#waiting.splice(index, 1);
    this.#detach(waiter);
    waiter.reject(reason);
  }

  #detach(waiter: SideReadWaiter): void {
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener('abort', waiter.onAbort);
  }
}

class EdgarApiService {
  /**
   * One queue for every SEC request in the process, spacing starts at the configured rate.
   * Side reads reach it through {@link sideReads}.
   */
  private readonly pacer: Pacer;
  /** Holds best-effort side reads back while primary reads are queued in the pacer (#283). */
  private readonly sideReads: SideReadTier;
  private readonly cooldownMs: number;
  private gate: BlockGate = OPEN_GATE;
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
  /** Each ticker index's word-order keys, built on the first query that reaches the tier (#236). */
  private readonly wordOrderIndexes = new WeakMap<readonly CikMatch[], Map<string, CikMatch[]>>();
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

  constructor() {
    const config = getServerConfig();
    this.cooldownMs = config.rateLimitCooldownSeconds * 1000;
    /**
     * Start spacing only. No concurrency cap, so a slow response never holds the
     * next start back; no wait budget, so an ordinary burst drains at the
     * configured rate instead of being shed; and no pacer cooldown — the pacer's
     * gate would hold queued calls until it reopened and then release them all,
     * where SEC's block needs local refusals and a single probe (the block gate).
     */
    const minStartGapMs = Math.ceil(1000 / config.rateLimitRps);
    this.pacer = createPacer({ name: PACER_NAME, minStartGapMs });
    this.sideReads = new SideReadTier(SIDE_READ_MAX_WAIT_GAPS * minStartGapMs);
  }

  /**
   * Stop the pacer: queued requests and waiting side reads reject with
   * `RequestCancelled`, and so does any request made afterwards. Requests already
   * sent are left to finish.
   */
  dispose(): void {
    this.pacer.dispose();
    this.sideReads.refuseWaiting(() =>
      requestCancelled(`The ${PACER_NAME} pacer has been disposed.`),
    );
  }

  /**
   * Fetch and parse JSON, throwing on non-OK responses and on a body that is not JSON.
   * `backendFailure` names the 200 bodies that fail an attempt (#206).
   */
  async fetchJson<T>(
    url: string,
    scope: CallScope,
    options?: Pick<ReadOptions, 'backendFailure'>,
  ): Promise<T> {
    const text = await this.rawFetch(url, true, scope, options);
    if (text === null) {
      throw notFound(`SEC EDGAR API returned 404 for ${url}`, { url, status: 404 });
    }
    return parseJson<T>(url, text);
  }

  /** Fetch JSON, returning `null` on 404 and throwing on other non-OK responses. */
  async tryFetchJson<T>(url: string, scope: CallScope): Promise<T | null> {
    const text = await this.rawFetch(url, true, scope);
    return text === null ? null : parseJson<T>(url, text);
  }

  /** Fetch raw text content (HTML filing documents). */
  async fetchText(url: string, scope: CallScope): Promise<string> {
    const text = await this.rawFetch(url, false, scope);
    if (text === null) {
      throw notFound(`SEC EDGAR returned 404 for ${url}`, { url, status: 404 });
    }
    return text;
  }

  /** Fetch raw text content, returning `null` on 404 and throwing on other failures. */
  tryFetchText(url: string, scope: CallScope): Promise<string | null> {
    return this.rawFetch(url, false, scope);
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
   *   input exactly, or the former holder is listed no more and the names find one company
   * - No name tier matching and two or more words → the word-order tier (#236)
   * - Then, for input not typed in uppercase, the ticker lookup, then a former ticker
   * Returns a single match, an array of multiple matches, or an empty array (no match).
   * Multiple matches are every candidate of that tier, deduplicated by CIK, current names
   * first, never cut: a consumer shows the first ten through `ambiguousMatches` and counts
   * the rest, which a cut here would hide (#229).
   * On no-result name search, the returned empty array carries `suggestions` on
   * the thrown error at the handler layer — call `suggestCompanies` there.
   */
  async resolveCik(query: string, scope: CallScope): Promise<CikMatch | CikMatch[]> {
    const cache = await this.getTickerCache(scope);
    const trimmed = query.trim();

    // Numeric → CIK
    if (/^\d+$/.test(trimmed)) {
      const padded = trimmed.padStart(10, '0');
      const match = cache.byCik.get(padded);
      if (match) return match;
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
      return withEarlierHolders(listed, cache);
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
    const candidates =
      bestCurrent === undefined
        ? (NAME_TIERS.map((tier) => former[tier]).find((hits) => hits.length > 0) ?? [])
        : [
            ...current[bestCurrent],
            ...NAME_TIERS.filter((tier) => tier <= bestCurrent).flatMap((tier) => former[tier]),
          ];

    const named = matchesByCik(candidates);
    // The former ticker answers ahead of the names (`BK` is BNY, not BK Technologies, whose
    // name only starts with it; `STR` starts many names) unless a current name is the input
    // exactly (`CHUBB` is Chubb Ltd, not CommerceHub), or its holder is listed no more and the
    // names find one company (`DINE` stays Dine Brands, not Rewards Network) (#237).
    const exactCurrent = bestCurrent !== undefined && bestCurrent <= LAST_EXACT_TIER;
    if (
      formerTicker &&
      !exactCurrent &&
      (formerTicker.ticker !== undefined || named.length !== 1)
    ) {
      return formerTicker;
    }
    if (named.length > 0) return named.length === 1 ? (named[0] as CikMatch) : named;

    // When no tier reaches any name, a query of two or more words may reorder one: SEC writes
    // `SCHWAB CHARLES CORP` for `Charles Schwab` (#236). Current names before former ones (#155).
    const key = wordOrderQueryKey(forms);
    if (key !== undefined) {
      const hits = this.wordOrderIndex(cache.allEntries).get(key) ?? [];
      const reordered = matchesByCik([
        ...hits.filter((entry) => entry.ticker !== undefined),
        ...hits.filter((entry) => entry.ticker === undefined),
      ]);
      if (reordered.length > 0) {
        return reordered.length === 1 ? (reordered[0] as CikMatch) : reordered;
      }
    }

    // A symbol typed in mixed or lower case, outside the short alphabetic shape, keeps the name
    // passes ahead of its ticker lookup (`brk.b`, `Bf.b`), and so does a former ticker (`amrk`,
    // while `bk` keeps the name passes' BK Technologies, #237).
    if (listed) return withEarlierHolders(listed, cache);
    return (typedUpper ? undefined : readFormerTicker(trimmed, cache)) ?? [];
  }

  /** The word-order keys of one ticker index's entries, built once per index (#236). */
  private wordOrderIndex(entries: readonly CikMatch[]): Map<string, CikMatch[]> {
    let index = this.wordOrderIndexes.get(entries);
    if (!index) {
      index = buildWordOrderIndex(entries);
      this.wordOrderIndexes.set(entries, index);
    }
    return index;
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
    const response = await this.fetchJson<EftsEntityAutocompleteResponse>(url.toString(), scope, {
      backendFailure: transientEftsError,
    });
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
    return parseSeriesFilingFeed(await this.fetchText(url.toString(), scope));
  }

  /** Return the current in-memory entry list (used by the handler for trigram suggestions). */
  async getAllEntries(scope: CallScope): Promise<CikMatch[]> {
    const cache = await this.getTickerCache(scope);
    return cache.allEntries;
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
    const data = await this.fetchJson<unknown>(url, scope);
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
    const data = await this.fetchJson<unknown>(url, scope);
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
    const text = await this.fetchText(
      `https://www.sec.gov/Archives/edgar/full-index/${year}/QTR${quarter}/master.idx`,
      scope,
    );
    const data = parseMasterIndex(text);
    this.fullIndexCache.set(key, { at: Date.now(), data }, data.length * FULL_INDEX_ROW_BYTES);
    return data;
  }

  /**
   * The CUSIP SEC's fails-to-deliver files list an issuer under in `month` (YYYY-MM), or why
   * they give none (#329). `match` is what {@link resolveCik} returned for `input`; `cusipQuery`
   * says which of its tickers is looked up. A file SEC does not deliver is an outcome here,
   * never a failure: only the ticker index's own load and the caller's cancel reject.
   */
  async findCusip(
    input: string,
    match: CikMatch,
    month: string,
    scope: CallScope,
  ): Promise<CusipLookup> {
    const query = cusipQuery(input, match, month, await this.getTickerCache(scope));
    const asksNothing = 'reason' in query.primary && query.others.length === 0;
    return lookUpCusip(
      query,
      asksNothing ? failsMonthOf([]) : await this.getFailsMonth(month, scope),
    );
  }

  /**
   * A month's fails-to-deliver files, from the cache or a load every call asking meanwhile
   * shares. The load belongs to no caller, so a call that is cancelled, or waits out
   * {@link FAILS_WAIT_MS} and reads what has come, ends only its own wait. The load's failures
   * are not charged to the callers.
   */
  private async getFailsMonth(month: string, waiter: CallScope): Promise<FailsMonth> {
    waiter.signal.throwIfAborted();
    const cached = this.failsCache.get(month);
    if (cached !== undefined && Date.now() < cached.until) return cached.data;

    let load = this.failsLoads.get(month);
    if (load === undefined) {
      const files = [UNREAD_FAILS_FILE, UNREAD_FAILS_FILE];
      load = {
        month: this.loadFailsMonth(month, files).finally(() => this.failsLoads.delete(month)),
        soFar: () => failsMonthOf(files),
      };
      this.failsLoads.set(month, load);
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
   * month. Never rejects.
   */
  private async loadFailsMonth(month: string, files: FailsFile[]): Promise<FailsMonth> {
    const limit = new AbortController();
    const timer = setTimeout(
      () => limit.abort(new DOMException('The load ran out of time.', 'TimeoutError')),
      FAILS_LOAD_LIMIT_MS,
    );
    const scope = new CallScope(limit.signal, { singleAttempt: true });
    await Promise.all(
      ['a', 'b'].map(async (half, i) => {
        files[i] = await this.readFailsFile(`${month.replace('-', '')}${half}`, scope);
      }),
    );
    clearTimeout(timer);

    const data = failsMonthOf(files);
    const standsMs = data.files.includes('unread')
      ? FAILS_RETRY_MS
      : getServerConfig().tickerCacheTtl * 1000;
    this.failsCache.set(
      month,
      { data, until: Date.now() + standsMs },
      data.securities.size * FAILS_SECURITY_BYTES,
    );
    return data;
  }

  /** One half-month file (`202609a`). A failure of any kind is the file's `unread` state, logged. */
  private async readFailsFile(half: string, scope: CallScope): Promise<FailsFile> {
    const url = `https://www.sec.gov/files/data/fails-deliver-data/cnsfails${half}.zip`;
    try {
      const zip = await this.tryFetchBytes(url, scope);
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
    const response = await this.fetchJson<EftsResponse>(url.toString(), scope, {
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
    const index = await this.tryFetchJson<FilingIndex>(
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
    const text = await this.tryFetchText(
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
    const html = await this.tryFetchText(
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
    const text = await this.tryFetchText(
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
    return this.fetchText(filingArchiveUrl(cik, accessionNumber, document), scope);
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
    return this.tryFetchText(filingArchiveUrl(cik, accessionNumber, document), scope);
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
    return this.rawFetch(filingArchiveUrl(cik, accessionNumber, document), false, scope, {
      cutoff: options,
    });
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
        this.tryFetchJson<CompanyFactsResponse>(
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
        this.tryFetchJson<CompanyConceptResponse>(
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
      this.tryFetchJson<FramesResponse>(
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
   * A failure the call's own failure budget ended ({@link budgetEndedFailures}) or a
   * best-effort side read's failure (`scope.sideRead`, which can time out unsent in
   * {@link SideReadTier} or fail on a single attempt) marks nothing, so it never
   * suppresses primary reads (#179, #288).
   */
  private markFilerFailed(cik: string, error: unknown, scope: CallScope): void {
    if (scope.sideRead) return;
    if (error instanceof McpError && budgetEndedFailures.has(error)) return;
    const until = Date.now() + Math.max(FILER_RETRY_MS, retryAfterMs(error));
    this.filerFailures.set(cik, until, 1);
  }

  // --- Internals ---

  /** {@link fetchBody} for a body read as text, only its head when `cutoff` is given. */
  private rawFetch(
    url: string,
    acceptJson: boolean,
    scope: CallScope,
    options: ReadOptions = {},
  ): Promise<string | null> {
    return this.fetchBody(url, acceptJson, scope, async (response) => {
      const readFrom = Date.now();
      const charset = acceptJson ? 'utf-8' : 'declared';
      const body = await readBody(response, scope, charset, options.cutoff);
      if (body.kind === 'body_failed') return body;
      const error = options.backendFailure?.(body.text, url);
      return error === undefined
        ? { kind: 'read', value: body.text }
        : { kind: 'backend_failed', error, waitedMs: Date.now() - readFrom };
    });
  }

  /** {@link fetchBody} for a body kept as the bytes SEC sent: `null` on 404. */
  private tryFetchBytes(url: string, scope: CallScope): Promise<Uint8Array | null> {
    return this.fetchBody(url, false, scope, (response) => readBytes(response, scope));
  }

  /**
   * Paced fetch with retry/backoff. Returns what `read` makes of the body on 2xx and
   * `null` on 404. A body the ladder has no use for — a
   * 404's, a retried 5xx's, a 429's, one that lands as the caller cancels — is
   * cancelled unread (#188); an error the last attempt earns carries a bounded head
   * of its body on its `cause`, for the log only, read like any other (#202, #244).
   * The body is read inside the ladder (#181): a 5xx, an attempt that got no HTTP
   * response, a 2xx whose body failed to read, and a 2xx whose whole body `read` says
   * relays a transient failure of the search backend (#206) all retry up to
   * `MAX_RETRIES` attempts (one under a
   * single-attempt scope, #258), and then
   * the last attempt decides — a 5xx throws `sec_unavailable` (#233), a backend
   * failure `efts_degraded_response`, the other two `sec_unreachable`. Other
   * non-OK statuses throw at once, as does the local refusal while SEC's
   * rate-limit block is active, the pacer's `RequestCancelled`, and a side read's
   * refusal while it waits for its turn (#283) — those are `McpError`s from
   * `send()`, never retried.
   *
   * Every failed attempt and every backoff is charged to the call's failure budget,
   * and the ladder ends early once the budget cannot cover another backoff and
   * attempt (#179). Once the caller's signal has fired, whatever rejects is rethrown
   * untouched — a queued request leaves the pacer unsent, and an attempt in flight,
   * a body read, or a backoff sleep ends at once — never retried or classified.
   */
  private async fetchBody<T>(
    url: string,
    acceptJson: boolean,
    scope: CallScope,
    read: (response: Response) => Promise<BodyOutcome<T>>,
  ): Promise<T | null> {
    scope.signal.throwIfAborted();
    const headers: Record<string, string> = { 'User-Agent': getServerConfig().userAgent };
    if (acceptJson) headers.Accept = 'application/json';

    /** The previous attempt's failure, which a request the budget stops before its next attempt ends with. */
    let failed: FailedAttempt | undefined;
    const attempts = scope.singleAttempt ? 1 : MAX_RETRIES;
    for (let attempt = 1; ; attempt++) {
      const outcome = scope.remainingMs > 0 ? await this.send(url, headers, scope) : BUDGET_SPENT;
      if (scope.signal.aborted) {
        // An answer that lands as the caller cancels is not read.
        if (outcome.kind === 'answered') await discardBody(outcome.response);
        scope.signal.throwIfAborted();
      }
      if (outcome.kind === 'budget_spent') {
        // Spent before this attempt could go out — by an earlier request, or by a
        // concurrent one while this retry waited for its slot. A 5xx it ends with had
        // its body released before the backoff, so the error is built without one.
        if (failed === undefined) throw endedByBudget(secUnreachable(url, outcome));
        throw await this.ladderFailure(
          url,
          failed,
          { attempt: attempt - 1, attempts, budgetStopped: true },
          null,
        );
      }

      let last: FailedAttempt = outcome;
      if (outcome.kind === 'answered') {
        const { response } = outcome;
        if (response.status === 404) {
          await discardBody(response);
          return null;
        }
        if (response.ok) {
          const body = await read(response);
          if (body.kind === 'read') return body.value;
          last = body;
        }
      }

      const transient = last.kind !== 'answered' || RETRYABLE_STATUSES.has(last.response.status);
      if (!transient) {
        throw await this.ladderFailure(
          url,
          last,
          { attempt, attempts, budgetStopped: false },
          scope,
        );
      }

      // A failed body read adds its own wait to the wait for the headers.
      const readWaitMs =
        last.kind === 'body_failed' || last.kind === 'backend_failed' ? last.waitedMs : 0;
      scope.charge(outcome.waitedMs + readWaitMs);
      const backoffMs = BASE_BACKOFF_MS * 2 ** (attempt - 1);
      if (attempt < attempts && scope.remainingMs > backoffMs) {
        if (last.kind === 'answered') await discardBody(last.response);
        scope.charge(backoffMs);
        await sleep(backoffMs, scope.signal);
        failed = last;
        continue;
      }
      const cut = cutByBudget(last);
      const error = await this.ladderFailure(
        url,
        last,
        { attempt, attempts, budgetStopped: attempt < attempts || cut },
        scope,
      );
      // A wait this call's budget cut spends what is left of it, so no attempt follows one:
      // a first attempt cut short means SEC failed none of this request's attempts.
      throw attempt === 1 && cut ? endedByBudget(error) : error;
    }
  }

  /**
   * The error a request's last attempt earned: `sec_unreachable` for no response or
   * an unreadable body; `efts_degraded_response` for a body relaying a failure of the
   * search backend (#206); `sec_unavailable` for a 500, 502, 503, or 504, its message
   * naming the attempt the ladder ended on and, when the failure budget stopped it,
   * the budget (#179, #233); for any other HTTP answer, its status-classified
   * `McpError`, with the 403 and 429 hints. Every HTTP answer keeps the status
   * mapping's `data`: `url`, `status`, and SEC's `Retry-After` when it sends one.
   *
   * An HTTP answer's body is read under `scope` for the error's diagnostic
   * (`errorBodyHead`, #202), which rides the error's `cause` to the log and never its
   * `data` (#244) — except a 429's, and the one `scope` is `null` for: a retried 5xx
   * whose body was released before its backoff. Either is built without a body, the
   * 429's cancelled unread (#188).
   */
  private async ladderFailure(
    url: string,
    last: FailedAttempt,
    end: LadderEnd,
    scope: CallScope | null,
  ): Promise<McpError> {
    if (last.kind === 'backend_failed') return eftsBackendFailure(url, last.error, end);
    if (last.kind !== 'answered') return secUnreachable(url, last, end);

    const { response } = last;
    const { status } = response;
    const host = new URL(url).hostname;
    const data: Record<string, unknown> = { url };
    if (status === 403) {
      data.recovery = {
        hint: `${host} may be blocking requests. Check EDGAR_USER_AGENT format ("AppName contact@email.com") or retry later.`,
      };
    } else if (status === 429) {
      // send() closed the gate on this response, so the wait is the full cool-down.
      const retryAfter = this.cooldownSecondsRemaining();
      data.reason = RATE_LIMITED_REASON;
      data.retryable = true;
      data.retryAfter = retryAfter;
      data.recovery = { hint: rateLimitHint(retryAfter) };
    } else if (RETRYABLE_STATUSES.has(status)) {
      data.reason = SEC_UNAVAILABLE_REASON;
      data.retryable = true;
      data.recovery = {
        hint: `SEC EDGAR (${host}) answered the last attempt with HTTP ${status} — a failure on SEC's side, not a problem with the request. Retry the same call in a minute.`,
      };
    }
    // A 429's body is SEC's full HTML block page; the hint above carries everything
    // actionable, so the markup is not read (#112).
    let body: string | undefined;
    if (scope === null || status === 429) {
      await discardBody(response);
    } else {
      body = await errorBodyHead(response, scope);
    }
    const error = await httpErrorFromResponse(response, {
      service: 'SEC EDGAR',
      data,
      captureBody: false,
      ...(body !== undefined && { cause: errorBodyCause(status, body) }),
    });
    if (!RETRYABLE_STATUSES.has(status)) return error;
    const { close, onAttempt } = ladderEndText(end);
    return serviceUnavailable(
      `SEC EDGAR (${host}) answered HTTP ${status} on ${onAttempt}${close}`,
      error.data,
      { cause: error },
    );
  }

  /**
   * One attempt through the block gate, the side-read tier, and the pacer, under the
   * caller's signal. A primary read joins the pacer at once; a side read (#283) waits
   * in the tier for its turn, leaving unsent when its signal fires, a 429 closes the
   * gate, the service is disposed, or the tier's wait bound passes. A 429 closes the
   * gate before the response is handed back, so no call admitted after it sends. A
   * `fetch` rejection comes back as an unanswered attempt, and so does a probe this
   * call waited on that got no HTTP response; an attempt the spent failure budget kept
   * from going out comes back as `budget_spent`. The gate's refusal, the pacer's
   * `RequestCancelled`, and the tier's refusals throw, and so does the caller's cancel,
   * with its own reason — then a probe settles as having got no answer.
   */
  private async send(
    url: string,
    headers: Record<string, string>,
    scope: CallScope,
  ): Promise<Attempt | BudgetSpent> {
    const admission = await this.admit(scope);
    if ('kind' in admission) return admission;
    let outcome: Attempt | BudgetSpent | undefined;
    try {
      // Released at dispatch, or on leaving the pacer unsent.
      const release = scope.sideRead
        ? (this.sideReads.tryTurn() ?? (await this.sideReads.waitTurn(scope.signal)))
        : this.sideReads.queuePrimary();
      try {
        // A 429 may have closed the gate while this side read waited for its turn, after
        // the refusal of the side reads still waiting had passed it by.
        if (scope.sideRead && this.gate !== admission.gate) throw this.cooldownRefusal();
        outcome = await this.pacer.run(
          () => {
            release();
            // Re-read at dispatch: a 429 may have landed while this call waited for its
            // slot, and a call queued before the block must not go out inside it.
            if (this.gate !== admission.gate) throw this.cooldownRefusal();
            return fetchUntilHeaders(url, headers, scope);
          },
          { signal: scope.signal },
        );
      } finally {
        release();
      }
      if (outcome.kind === 'answered' && outcome.response.status === 429) this.closeGate();
      return outcome;
    } finally {
      admission.releaseProbe?.(outcome);
    }
  }

  /**
   * Wait until this call may send, or throw the local refusal while the
   * cool-down runs. The first call after the cool-down becomes the probe; every
   * call behind it waits for the probe to resolve and then reads the gate again —
   * unless the probe got no HTTP response, which each waiter takes as its own
   * unanswered attempt, its wait on the probe charged to its own budget. Otherwise
   * calls queued behind a silent SEC would probe one at a time, 15 s each, and the
   * last of N would wait about 45·N s (#173). A waiter whose call is cancelled
   * leaves with the caller's reason and leaves the gate as it found it (#179).
   */
  private async admit(scope: CallScope): Promise<Admission | UnansweredAttempt> {
    for (;;) {
      const gate = this.gate;
      if (gate.state === 'open') return { gate };
      if (gate.state === 'probing') {
        const waitedFrom = Date.now();
        const unanswered = await untilAborted(gate.settled, scope.signal);
        if (unanswered) return { ...unanswered, waitedMs: Date.now() - waitedFrom };
        continue;
      }
      if (gate.reopensAt > Date.now()) throw this.cooldownRefusal();

      const { promise: settled, resolve: settle } = Promise.withResolvers<
        UnansweredAttempt | undefined
      >();
      const probe: BlockGate = { state: 'probing', settled };
      this.gate = probe;
      return {
        gate: probe,
        releaseProbe: (outcome) => {
          /**
           * A probe 429 has already closed the gate for a full cool-down. Any other
           * reply means SEC is serving again, even when its body then fails to read —
           * the probe settles at headers, and only its own call retries the body
           * (#181). No reply at all (a network error, or no headers within the
           * per-attempt cap) proves nothing about the block, so the gate stays shut
           * for the next call to probe in its place. Nor does a probe whose own call
           * was cancelled, or never sent for a spent budget: it settles with nothing,
           * so no waiter counts it as one of its own attempts (#179).
           */
          if (this.gate === probe) {
            this.gate =
              outcome?.kind === 'answered' ? OPEN_GATE : { state: 'closed', reopensAt: Date.now() };
          }
          settle(outcome?.kind === 'unanswered' ? outcome : undefined);
        },
      };
    }
  }

  /**
   * Close the gate for the full cool-down on SEC's 429, refusing at once every side
   * read still waiting for its turn (#283); a call already queued in the pacer is
   * refused at its slot.
   */
  private closeGate(): void {
    this.gate = { state: 'closed', reopensAt: Date.now() + this.cooldownMs };
    this.sideReads.refuseWaiting(() => this.cooldownRefusal());
  }

  /** The error for a call made while the cool-down runs — nothing was sent. */
  private cooldownRefusal(): McpError {
    const retryAfter = this.cooldownSecondsRemaining();
    return rateLimited(
      `SEC EDGAR request not sent: SEC is rate-limiting this server's IP, and requests are held for another ${retryAfter}s so the block can clear.`,
      {
        reason: RATE_LIMITED_REASON,
        retryable: true,
        retryAfter,
        recovery: { hint: rateLimitHint(retryAfter) },
      },
    );
  }

  /** Whole seconds until the gate reopens — never below 1, since a caller told to wait 0s is refused again. */
  private cooldownSecondsRemaining(): number {
    const gate = this.gate;
    const remainingMs = gate.state === 'closed' ? gate.reopensAt - Date.now() : 0;
    return Math.max(1, Math.ceil(remainingMs / 1000));
  }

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
    const rows = parseTickerFile(await this.fetchJson<unknown>(TICKERS_URL, scope));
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
      const rows = parseMfTickerFile(await this.fetchJson<MfTickerFile>(MF_TICKERS_URL, scope));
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
      formerTickers: buildFormerTickerIndex(
        formerTickersData as Array<[string, string, string, string]>,
      ),
      fundRetryAt: funds.retryAt,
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

/** Sleep `ms`, or until `signal` fires — then reject with its reason. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/**
 * `promise`, or the rejection `signal` fires with, whichever comes first. A wait on
 * work this call does not own — the block-gate probe, the shared ticker load —
 * leaves that work running when the caller cancels.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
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

/**
 * One `fetch` under the caller's signal, aborted when no response headers arrive
 * within the lesser of {@link ATTEMPT_HEADERS_TIMEOUT_MS} and the call's failure
 * budget left (#179) — or, with no budget left, not sent at all. The timer is
 * cleared once `fetch` settles, so the body read is never bounded by it. `fetch`
 * rejects with whatever reason the signal carries, so the timeout is recognized by
 * the reason's identity; once the caller's signal has fired, the rejection is
 * rethrown as it came. A controller and `setTimeout` rather than
 * `AbortSignal.timeout()` or `AbortSignal.any()`, as the framework's
 * `fetchWithTimeout` does: those can fail on a realm mismatch under Bun.
 */
async function fetchUntilHeaders(
  url: string,
  headers: Record<string, string>,
  scope: CallScope,
): Promise<Attempt | BudgetSpent> {
  scope.signal.throwIfAborted();
  const capMs = Math.min(ATTEMPT_HEADERS_TIMEOUT_MS, scope.remainingMs);
  if (capMs <= 0) return BUDGET_SPENT;
  const controller = new AbortController();
  const deadline = new DOMException(`No response headers within ${capMs}ms.`, 'TimeoutError');
  const timer = setTimeout(() => controller.abort(deadline), capMs);
  const cancel = () => controller.abort(scope.signal.reason);
  scope.signal.addEventListener('abort', cancel, { once: true });
  const dispatchedAt = Date.now();
  try {
    const response = await globalThis.fetch(url, { headers, signal: controller.signal });
    return { kind: 'answered', response, waitedMs: Date.now() - dispatchedAt };
  } catch (rejection) {
    if (scope.signal.aborted) throw rejection;
    return {
      kind: 'unanswered',
      capMs,
      rejection,
      timedOut: controller.signal.reason === deadline,
      waitedMs: Date.now() - dispatchedAt,
    };
  } finally {
    clearTimeout(timer);
    scope.signal.removeEventListener('abort', cancel);
  }
}

/**
 * Read one attempt's body as text, whole or up to `cutoff`, through {@link readChunks}.
 * Both cutoff checks run between reads, so neither can cut below one read chunk. A
 * failed read carries the text that arrived before it failed. `charset` picks the
 * decoding ({@link BodyTextDecoder}): UTF-8, or the charset the response declares in its
 * `Content-Type` or a `<meta>` (#273); a head read settles the declared charset on its
 * first chunk, so it stops where it always did.
 */
async function readBody(
  response: Response,
  scope: CallScope,
  charset: BodyCharset,
  cutoff?: HeadCutoff,
): Promise<BodyRead> {
  const decoder = new BodyTextDecoder(
    charset,
    response.headers.get('content-type'),
    cutoff !== undefined,
  );
  let text = '';
  let bytes = 0;
  const end = await readChunks(response, scope, (chunk) => {
    bytes += chunk.byteLength;
    text += decoder.push(chunk);
    if (cutoff === undefined) return false;
    return (
      bytes >= cutoff.maxBytes || (cutoff.stopAt !== undefined && text.includes(cutoff.stopAt))
    );
  });
  if (end.kind === 'body_failed') return { ...end, text: text + decoder.settle() };
  return { kind: 'read', text: end.whole ? text + decoder.end() : text };
}

/** Read one attempt's whole body as the bytes SEC sent (#329), through {@link readChunks}. */
async function readBytes(response: Response, scope: CallScope): Promise<BodyOutcome<Uint8Array>> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const end = await readChunks(response, scope, (chunk) => {
    chunks.push(chunk);
    length += chunk.byteLength;
    return false;
  });
  if (end.kind === 'body_failed') return end;
  const value = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    value.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: 'read', value };
}

/**
 * Hand one attempt's body to `take` chunk by chunk, until it ends (`whole`) or `take`
 * returns true, failing the read once no bytes arrive for the lesser of
 * {@link BODY_IDLE_TIMEOUT_MS} and the call's failure budget left (#179). The one place
 * an attempt's body is read (#181). The body is cancelled once the read stops, so an
 * early stop, a stall, and the caller's cancel all release the connection without
 * reading the rest; a cancel that fails is not a body failure, since the body is being
 * discarded either way. Once the caller's signal has fired, the read's rejection is
 * rethrown as it came, never a body failure.
 */
async function readChunks(
  response: Response,
  scope: CallScope,
  take: (chunk: Uint8Array) => boolean,
): Promise<{ readonly kind: 'read'; readonly whole: boolean } | BodyFailedAttempt> {
  if (!response.body) return { kind: 'read', whole: true };
  const stalled = new DOMException("No body bytes within the read's idle limit.", 'TimeoutError');
  const reader = response.body.getReader();
  let capMs = 0;
  let readFrom = 0;
  try {
    for (;;) {
      capMs = Math.min(BODY_IDLE_TIMEOUT_MS, scope.remainingMs);
      readFrom = Date.now();
      const { done, value } = await nextChunk(reader, stalled, capMs, scope.signal);
      if (done) return { kind: 'read', whole: true };
      if (take(value)) return { kind: 'read', whole: false };
    }
  } catch (rejection) {
    if (scope.signal.aborted) throw rejection;
    // A stall is this read's own idle marker, recognized by identity.
    return {
      kind: 'body_failed',
      capMs,
      rejection,
      stalled: rejection === stalled,
      waitedMs: Date.now() - readFrom,
    };
  } finally {
    await reader.cancel().catch(() => {
      /* the body is being discarded; a cancel racing its end has nothing to report */
    });
  }
}

/** Body bytes an error keeps as its diagnostic: the bound `httpErrorFromResponse` applies to the bodies it captures. */
const ERROR_BODY_LIMIT_BYTES = 500;

const utf8 = new TextEncoder();

/**
 * The diagnostic head of an error response's body: the whole body up to
 * {@link ERROR_BODY_LIMIT_BYTES}, or that many bytes — never a partial code point —
 * and `…` for a body cut short. Read through {@link readBody}, so a body that stalls
 * after its headers ends at the idle limit or the call's budget left, keeping what
 * arrived, with that wait charged to the budget, and the caller's cancel rethrows at
 * once (#202) — the framework's own capture awaits each read with no bound or
 * signal. `undefined` when a failed read left nothing.
 */
async function errorBodyHead(response: Response, scope: CallScope): Promise<string | undefined> {
  // Up to 3 bytes of a split code point stay in the decoder, so a read stopped at
  // this cutoff still holds more than the limit as text: a body cut short is never
  // mistaken for a whole one.
  const read = await readBody(response, scope, 'utf-8', { maxBytes: ERROR_BODY_LIMIT_BYTES + 4 });
  if (read.kind === 'body_failed') scope.charge(read.waitedMs);
  const cut = cutToErrorLimit(read.text);
  if (cut !== undefined) return cut;
  if (read.kind === 'read') return read.text;
  return read.text === '' ? undefined : `${read.text}…`;
}

/**
 * An error response's diagnostic body ({@link errorBodyHead}) as the `cause` of the
 * error built from that response (#244). The call's failure log record writes every
 * cause's `data` under the call's `requestId`, and no client envelope carries a cause.
 * On the error's own `data` the body would reach the caller as given: the framework
 * keeps off the wire only a body its own capture read, and that capture has no stall
 * bound or signal (#202).
 */
function errorBodyCause(status: number, body: string): McpError {
  return new McpError(
    httpStatusToErrorCode(status) ?? JsonRpcErrorCode.InternalError,
    `SEC EDGAR's HTTP ${status} response body.`,
    { body },
  );
}

/**
 * `text`'s first {@link ERROR_BODY_LIMIT_BYTES} bytes — never a partial code point —
 * and `…`, or `undefined` when the whole of it fits: the bound on every upstream
 * text an error carries (#202, #206).
 */
function cutToErrorLimit(text: string): string | undefined {
  const bytes = utf8.encode(text);
  if (bytes.byteLength <= ERROR_BODY_LIMIT_BYTES) return;
  // A streaming decode holds back the code point the cut splits instead of emitting U+FFFD.
  const head = new TextDecoder().decode(bytes.subarray(0, ERROR_BODY_LIMIT_BYTES), {
    stream: true,
  });
  return `${head}…`;
}

/**
 * Release a body the ladder will not read (#188), so no runtime holds its
 * connection for it. A cancel that fails changes nothing: the body is discarded
 * either way.
 */
async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {
    /* nothing to report for a body being discarded */
  });
}

/**
 * The body's next read, rejecting with `stalled` once `capMs` pass with no bytes,
 * and with the signal's reason once it fires.
 */
async function nextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stalled: DOMException,
  capMs: number,
  signal: AbortSignal,
) {
  // Checked before the read: a chunk already buffered would otherwise win the race.
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const idle = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(stalled), capMs);
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * True when the failure budget cut the attempt's last wait short of its own cap —
 * headers or body bytes that might still have come (#179).
 */
function cutByBudget(last: FailedAttempt): boolean {
  switch (last.kind) {
    case 'answered':
    case 'backend_failed':
      return false;
    case 'unanswered':
      return last.timedOut && last.capMs < ATTEMPT_HEADERS_TIMEOUT_MS;
    case 'body_failed':
      return last.stalled && last.capMs < BODY_IDLE_TIMEOUT_MS;
    default: {
      const unhandled: never = last;
      return unhandled;
    }
  }
}

/**
 * The failures the call's own failure budget caused, SEC failing none of the request's
 * attempts (#179): a request the spent budget kept from being sent, and one whose only
 * attempt the budget cut short of its own 15 s wait. A filer is never marked failed for one
 * (`markFilerFailed`, #234). Tracked here rather than on `data`, which reaches the caller.
 */
const budgetEndedFailures = new WeakSet<McpError>();

/** `error`, recorded as one the call's own failure budget caused ({@link budgetEndedFailures}). */
function endedByBudget(error: McpError): McpError {
  budgetEndedFailures.add(error);
  return error;
}

/** How a failure the call's failure budget ended says so, in its message (#179). */
const BUDGET_STOP_TEXT = `retries stopped at this call's ${CALL_FAILURE_BUDGET_MS / 1000} s budget for SEC failures`;

/** A wait in seconds, to one decimal where it is not whole: `15`, `9.1`. */
function seconds(ms: number): string {
  return String(Math.round(ms / 100) / 10);
}

/**
 * Parse a 200's body as JSON. Every SEC route read as JSON serves JSON, so a body
 * that does not parse — an HTML error page served as a 200 — fails as
 * `sec_unreachable`, unretried since the body arrived whole; the parser's text,
 * which quotes the body, rides `cause` only (#181). The parse is not a shape check:
 * the submissions readers check theirs (#186).
 */
function parseJson<T>(url: string, text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (rejection) {
    throw secUnreachable(url, { kind: 'unexpected_body', rejection });
  }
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
 * A 200 whose JSON lacks the shape its readers index, failed before any cache write
 * like a body that is not JSON (#186). `what` names the document expected, for the
 * log's `cause`; the caller sees the message and hint of any unexpected body.
 */
function unexpectedShape(url: string, what: string): McpError {
  const rejection = new TypeError(`The JSON body does not have the shape of ${what}.`);
  return secUnreachable(url, { kind: 'unexpected_body', rejection });
}

/**
 * The failure once SEC gave no complete, readable answer. For the two ladder cases
 * — no HTTP response (#173), a body that failed to read (#181) — the earlier
 * attempts may have drawn a 5xx or failed the other way, so the message claims only
 * the last. Message and `data` are composed here from the host, the attempt count,
 * and the last attempt's transport code or timeout: the runtime's own text is
 * developer-facing (Bun's advice to pass `verbose: true`, its "Is the computer able
 * to access the url?"), and Bun carries the full request URL on `path` and, for
 * some body failures, in its message. The rejection rides `cause`, which the log
 * records and the caller never sees. A ladder the call's failure budget ended
 * names the attempt it ended on and the budget (#179). A 200 body that is not the
 * JSON its request reads — unparseable (#181), or without the shape its readers
 * index (#186) — gets one message and hint for both.
 */
function secUnreachable(url: string, last: Unreadable, end?: LadderEnd): McpError {
  const host = new URL(url).hostname;
  const { message, hint } = unreadableText(host, last, end);
  return serviceUnavailable(
    message,
    { reason: SEC_UNREACHABLE_REASON, retryable: true, url, recovery: { hint } },
    last.kind === 'budget_spent' ? undefined : { cause: last.rejection },
  );
}

/** The message and recovery hint for each way SEC's answer was unreadable. */
function unreadableText(
  host: string,
  last: Unreadable,
  end: LadderEnd | undefined,
): { hint: string; message: string } {
  const transportEnding = (rejection: unknown) =>
    `ended with ${transportCode(rejection) ?? 'a network error that carried no code'}`;
  const { close, onAttempt } = ladderEndText(end);
  switch (last.kind) {
    case 'unanswered':
      return {
        message: `No HTTP response from SEC EDGAR (${host}) on ${onAttempt}, which ${last.timedOut ? `got no response headers within ${seconds(last.capMs)} s` : transportEnding(last.rejection)}${close}`,
        hint: `SEC EDGAR (${host}) sent no HTTP response to the last attempt — a network failure between this server and SEC, not a problem with the request. Retry the same call in a minute.`,
      };
    case 'body_failed':
      return {
        message: `The response body from SEC EDGAR (${host}) failed to read on ${onAttempt}, which ${last.stalled ? `got no body bytes for ${seconds(last.capMs)} s` : transportEnding(last.rejection)}${close}`,
        hint: `SEC EDGAR (${host}) answered the last attempt, but its response body broke off or stalled before it finished — a network failure between this server and SEC, not a problem with the request. Retry the same call in a minute.`,
      };
    case 'budget_spent':
      return {
        message: `No request sent to SEC EDGAR (${host}): ${BUDGET_STOP_TEXT}, which its earlier requests spent.`,
        hint: `SEC EDGAR (${host}) failed this call's earlier requests until its budget for SEC failures ran out — a network failure between this server and SEC, not a problem with the request. Retry the same call in a minute.`,
      };
    case 'unexpected_body':
      return {
        message: `SEC EDGAR (${host}) answered, but its response body is not the JSON this request expects.`,
        hint: `SEC EDGAR (${host}) answered with something other than the JSON it serves for this request, such as a temporary error page — not a problem with the request. Retry the same call in a minute.`,
      };
    default: {
      const unhandled: never = last;
      return unhandled;
    }
  }
}

/**
 * Where a ladder's failure says it ended: on the last of its attempts, or — when the
 * call's failure budget ended it — on the attempt it reached, naming the budget (#179).
 * A single-attempt scope's request ends on its only attempt either way (#258).
 */
function ladderEndText(end: LadderEnd | undefined): { close: string; onAttempt: string } {
  const attempts = end?.attempts ?? MAX_RETRIES;
  const close = end?.budgetStopped ? `; ${BUDGET_STOP_TEXT}.` : '.';
  if (attempts === 1) return { onAttempt: 'its only attempt', close };
  return end?.budgetStopped
    ? { onAttempt: `attempt ${end.attempt} of ${attempts}`, close }
    : { onAttempt: `the last of ${attempts} attempts`, close };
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

/** `data.reason` when EDGAR full-text search answers a 200 without its results (#61, #206). */
const EFTS_DEGRADED_REASON = 'efts_degraded_response';

/**
 * The `errorType` values naming a failure to reach EDGAR full-text search's OpenSearch
 * cluster at all — its client's transport errors, which a resend can get past, so a
 * body naming one fails its attempt on the ladder. Every other class fails on its one
 * request: a `ResponseError` is the cluster answering with an error, such as the
 * result window that a `from` past 9,900 overruns (#206).
 */
const TRANSIENT_EFTS_ERRORS = new Set([
  'ConnectionError',
  'TimeoutError',
  'NoLivingConnectionsError',
]);

/** The backend error a parsed EDGAR full-text search body relays in place of its results, if it relays one (#206). */
function eftsBackendError(body: unknown): EftsBackendError | undefined {
  if (!isRecord(body) || typeof body.errorType !== 'string') return;
  return {
    errorType: body.errorType,
    errorMessage: typeof body.errorMessage === 'string' ? body.errorMessage : undefined,
  };
}

/**
 * The ladder's check on an EDGAR full-text search body read whole: the transient
 * backend error it relays, else `undefined` (#206). Only a body holding the key is
 * parsed here, so a page of hits is not parsed twice; one that does not parse fails
 * on its one request, as the caller's own parse would fail it (#181).
 */
function transientEftsError(text: string, url: string): EftsBackendError | undefined {
  if (!text.includes('"errorType"')) return;
  const error = eftsBackendError(parseJson<unknown>(url, text));
  return error && TRANSIENT_EFTS_ERRORS.has(error.errorType) ? error : undefined;
}

/**
 * The failure for a 200 relaying a backend error in place of EDGAR full-text search's
 * results (#206). With `end`, a transient one the ladder retried until it ended:
 * `retryable: true`, the message naming the attempt it ended on. Without, any other
 * error, failed on its one request: `retryable: false`, since resending the request
 * unchanged draws the same error. The error's class and message ride typed fields,
 * bounded like an error body and kept out of the message; the body's `trace` (the
 * backend's stack frames) and `requestId` go nowhere — the framework writes its own
 * `data.requestId`.
 */
function eftsBackendFailure(url: string, error: EftsBackendError, end?: LadderEnd): McpError {
  const host = new URL(url).hostname;
  const upstream = {
    upstreamErrorType: cutToErrorLimit(error.errorType) ?? error.errorType,
    ...(error.errorMessage !== undefined && {
      upstreamErrorMessage: cutToErrorLimit(error.errorMessage) ?? error.errorMessage,
    }),
  };
  if (end === undefined) {
    return serviceUnavailable(
      `EDGAR full-text search (${host}) answered with an error from its search backend instead of results.`,
      {
        reason: EFTS_DEGRADED_REASON,
        retryable: false,
        ...upstream,
        recovery: {
          hint: `EDGAR full-text search (${host}) refused to run this search, and resending it unchanged fails the same way — upstreamErrorMessage gives the reason to change.`,
        },
      },
    );
  }
  const { close, onAttempt } = ladderEndText(end);
  return serviceUnavailable(
    `EDGAR full-text search (${host}) answered ${onAttempt} with a failure of its search backend instead of results${close}`,
    {
      reason: EFTS_DEGRADED_REASON,
      retryable: true,
      ...upstream,
      recovery: {
        hint: `EDGAR full-text search (${host}) answered, but its search backend could not run the search — a temporary failure on SEC's side, not a problem with the request. Retry the same call in a minute.`,
      },
    },
  );
}

/** An identifier-shaped transport code: `ECONNRESET`, `EAI_AGAIN`, `UND_ERR_CONNECT_TIMEOUT`. */
const TRANSPORT_CODE = /^[A-Za-z][A-Za-z0-9_]*$/;

/**
 * The transport code on a `fetch` or body-read rejection. Bun sets it on the
 * rejection itself (`code: 'ECONNRESET'`, `'InvalidHTTPResponse'`, `'ZlibError'`,
 * no `cause`); Node's undici rejects with `TypeError('fetch failed')` or, mid-body,
 * `TypeError('terminated')` and sets it on `cause` — when it has one: its
 * chunk-framing `HTTPParserError` carries none. Read from the field, never the
 * message, whose wording differs by runtime and version.
 */
function transportCode(rejection: unknown): string | undefined {
  const codeOf = (value: unknown) => {
    const code = typeof value === 'object' && value !== null && 'code' in value && value.code;
    return typeof code === 'string' && TRANSPORT_CODE.test(code) ? code : undefined;
  };
  return codeOf(rejection) ?? (rejection instanceof Error ? codeOf(rejection.cause) : undefined);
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
