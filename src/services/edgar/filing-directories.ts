/**
 * @fileoverview Finds the archive directories that hold a filing. SEC keeps a copy under every
 * party to it, so the search runs over CIKs: the filers an accession number leads to, then those
 * the filing's index page names.
 * @module services/edgar/filing-directories
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { CallScope } from './call-scope.js';
import type { getEdgarApiService } from './edgar-api-service.js';
import type { FilingIndexItem } from './filing-documents.js';
import type { SubmissionsResponse } from './types.js';

type EdgarApiService = ReturnType<typeof getEdgarApiService>;

/**
 * What shows EDGAR holds a filing whose directory listing every CIK tried answered
 * 404 for (#256): full-text search listing the accession, or SEC serving the
 * filing's index page, which it does for any accession that exists (#203).
 */
type FilingEvidence = 'full_text_search' | 'index_page';

/** Why no directory gave a listing of the filing. */
export type FilingMiss =
  | {
      ok: false;
      kind: 'filing_not_served';
      /** The CIKs whose directory answered 404 for the filing's listing, in the order tried. */
      ciksTried: string[];
      evidence: FilingEvidence;
      /** True when SEC was unavailable for a lookup of the filing's filers (#215). */
      filerLookupFailed: boolean;
    }
  | {
      ok: false;
      kind: 'filing_not_found';
      providedCik: string | undefined;
      filerLookupFailed: boolean;
    };

/**
 * At most this many filers are tried past the candidate CIKs: the parties the
 * filing's index page names (#203), or, with `cik`, the filers full-text search
 * records (#256). A filing lives under every party's directory, so the first
 * untried one almost always serves it; a group filing can name dozens.
 */
const FALLBACK_FILER_CAP = 3;

/**
 * One call's search for the directories that hold a filing: {@link candidates} first, then
 * {@link others} when none of those served what the call needs, and {@link miss} when no
 * directory listed the filing at all. Every listing is read through {@link list}, which keeps
 * the record the other three answer from.
 */
export class FilingDirectories {
  /** True when SEC was unavailable for a lookup of the filing's filers (#215). */
  filerLookupFailed = false;
  readonly #accessionNumber: string;
  readonly #api: EdgarApiService;
  /** True once a directory has answered with a listing, an empty one included. */
  #answered = false;
  #evidence: FilingEvidence | undefined;
  readonly #providedCik: string | undefined;
  readonly #scope: CallScope;
  /** CIKs whose directory has been asked for the filing's listing, padded to 10 digits. */
  readonly #tried = new Set<string>();

  constructor(
    api: EdgarApiService,
    scope: CallScope,
    accessionNumber: string,
    providedCik: string | undefined,
  ) {
    this.#api = api;
    this.#scope = scope;
    this.#accessionNumber = accessionNumber;
    this.#providedCik = providedCik;
  }

  /**
   * The CIKs whose directories are searched first, in order: the caller's `cik` alone, or the
   * filers EDGAR full-text search records for the accession, then the CIK the accession number
   * opens with — the filer's own, or a filing agent's. When SEC cannot answer the search (#215),
   * the prefix alone is searched and {@link filerLookupFailed} says so; the caller's cancellation
   * and a rate-limit refusal still end the call. A search that finds the accession shows EDGAR
   * holds the filing (#256).
   */
  async candidates(): Promise<string[]> {
    if (this.#providedCik) return [this.#providedCik.padStart(10, '0')];
    const searched = await this.#searchedCiks();
    return [...new Set([...(searched ?? []), accessionPrefixCik(this.#accessionNumber)])];
  }

  /**
   * Up to {@link FALLBACK_FILER_CAP} filers not yet tried, for when no candidate directory
   * served what the call needs: the parties the filing's index page names (#203). A pre-2001
   * accession filed through an agent needs it: full-text search has no record before 2001, and
   * the agent's directory, the only other candidate, holds no copy the archive serves. The page
   * costs one request, so ask only once a listing named the target and the archive did not serve
   * it, or no directory answered at all — a document no listing names is missing from every
   * party's directory alike.
   *
   * With `cik`, which skips the search, one full-text search is sent when neither the
   * directories nor the page answered, and the filers it names are tried in the parties' place.
   */
  async others(): Promise<string[]> {
    const parties = await this.#parties();
    this.filerLookupFailed ||= parties === undefined;
    // The page answering at all shows the filing exists, whatever parties it names.
    if (parties) this.#evidence ??= 'index_page';
    const filers =
      this.#providedCik && !parties && !this.#answered ? await this.#searchedCiks() : parties;
    return (filers ?? []).filter((cik) => !this.#tried.has(cik)).slice(0, FALLBACK_FILER_CAP);
  }

  /** The files `cik`'s directory lists for the filing, or `null` when SEC has no listing there. */
  async list(cik: string): Promise<FilingIndexItem[] | null> {
    this.#tried.add(cik);
    const index = await this.#api.tryGetFilingIndex(cik, this.#accessionNumber, this.#scope);
    if (!index) return null;
    this.#answered = true;
    return index.directory.item;
  }

  /**
   * The outcome when no directory listed a file. SEC's archive answers 404 for an existing
   * filing's listing at times, and caches that answer for minutes, longer than the call's failure
   * budget, so a filing no directory serves is told apart from one that does not exist by what
   * shows EDGAR holds it (#256).
   */
  miss(): FilingMiss {
    const { filerLookupFailed } = this;
    return this.#evidence && !this.#answered
      ? {
          ok: false,
          kind: 'filing_not_served',
          ciksTried: [...this.#tried],
          evidence: this.#evidence,
          filerLookupFailed,
        }
      : { ok: false, kind: 'filing_not_found', providedCik: this.#providedCik, filerLookupFailed };
  }

  /**
   * The filers EDGAR full-text search records for the accession, in SEC's order, or
   * `undefined` when SEC could not answer the search: unavailable as
   * {@link unlessSecUnavailable} reads it, or the search endpoint answering 404, which
   * it never does for a search it ran — one matching nothing answers 200 (#256).
   */
  async #searchedCiks(): Promise<string[] | undefined> {
    const searched = await unlessSecUnavailable(this.#scope, async () => {
      try {
        return await this.#api.findFilingCiks(this.#accessionNumber, this.#scope);
      } catch (error) {
        if (error instanceof McpError && error.code === JsonRpcErrorCode.NotFound) return;
        throw error;
      }
    });
    this.filerLookupFailed ||= searched === undefined;
    if (searched?.length) this.#evidence ??= 'full_text_search';
    return searched;
  }

  /**
   * The parties the filing's index page names, read under the accession number's
   * own prefix CIK: SEC serves the page there for any filing that exists, a filing
   * agent's prefix included, even when that directory holds no `index.json` (#203).
   * `null` when the page is missing; `undefined` when SEC could not serve it.
   */
  #parties(): Promise<string[] | null | undefined> {
    return unlessSecUnavailable(this.#scope, () =>
      this.#api.tryGetFilingPartyCiks(
        accessionPrefixCik(this.#accessionNumber),
        this.#accessionNumber,
        this.#scope,
      ),
    );
  }
}

/** A filing's directory, its listing, and the feed of the filer it belongs to. */
export interface LocatedFiling {
  /** The CIK whose directory listed the filing, padded to 10 digits. */
  cik: string;
  items: FilingIndexItem[];
  ok: true;
  submissions: SubmissionsResponse;
}

/**
 * Find the first directory that lists the filing's files, trying the same CIKs in the same
 * order as a document read. It does not say the archive serves any one of them.
 */
export async function locateFiling(
  api: EdgarApiService,
  scope: CallScope,
  accessionNumber: string,
  providedCik: string | undefined,
): Promise<LocatedFiling | FilingMiss> {
  const directories = new FilingDirectories(api, scope, accessionNumber, providedCik);
  const firstListing = async (ciks: string[]): Promise<LocatedFiling | undefined> => {
    for (const cik of ciks) {
      const items = await directories.list(cik);
      if (items?.length) {
        return { ok: true, cik, items, submissions: await api.getSubmissions(cik, scope) };
      }
    }
    return;
  };
  return (
    (await firstListing(await directories.candidates())) ??
    (await firstListing(await directories.others())) ??
    directories.miss()
  );
}

/** The CIK an accession number opens with, padded to 10 digits: the submitter's, filer or agent. */
function accessionPrefixCik(accessionNumber: string): string {
  return accessionNumber.slice(0, 10);
}

/**
 * Run an optional SEC lookup, answering `undefined` when SEC is unavailable for it:
 * no response or an unreadable body (`sec_unreachable`), a 500, 502, 503, or 504
 * once its retries are spent (`sec_unavailable`, #233), or a full-text search
 * backend failure or refusal (`efts_degraded_response`), all
 * `ServiceUnavailable`, or a 408 or 425, which map to `Timeout`. Everything else is
 * rethrown untouched — the caller's cancellation, a rate-limit refusal (SEC's block
 * covers every request the call would send next), and any other failure that says
 * the request itself is wrong.
 */
export async function unlessSecUnavailable<T>(
  scope: CallScope,
  lookup: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await lookup();
  } catch (error) {
    const unavailable =
      error instanceof McpError &&
      (error.code === JsonRpcErrorCode.ServiceUnavailable ||
        error.code === JsonRpcErrorCode.Timeout);
    if (!unavailable || scope.signal.aborted) throw error;
    return;
  }
}
