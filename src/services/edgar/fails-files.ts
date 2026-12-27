/**
 * @fileoverview Loads SEC's fails-to-deliver files a month at a time (#329) and keeps them for
 * every caller. A call waits ten seconds at most and then goes on with what has come. Where a
 * file is served comes from SEC's page of links (#373).
 * @module services/edgar/fails-files
 */

import { logger, requestContextService, withExtra } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { untilAborted } from './abort-waits.js';
import { CallScope } from './call-scope.js';
import {
  FAILS_PAGE_URL,
  type FailsFileState,
  type FailsMonth,
  type FailsRows,
  mergeFailsFiles,
  parseFailsFile,
  parseFailsLinks,
  usualFailsUrl,
} from './fails-to-deliver.js';
import { failureFields } from './load-failure.js';
import { LruMap } from './lru-map.js';
import type { SecClient } from './sec-client.js';

/**
 * How long one call waits for a month's files before it goes on with what has come (#329). The
 * wait is outside the call's failure budget, and the two together stay under the MCP SDK
 * client's 60 s default request timeout.
 */
const WAIT_MS = 10_000;

/**
 * The longest one load of a month's files may run, for the calls that ask after the one that
 * started it. The idle limit alone never ends a body that keeps trickling in.
 */
const LOAD_LIMIT_MS = 60_000;

/**
 * The longest SEC's page of links is waited for. Files are then read at the usual address, inside
 * the same {@link WAIT_MS}.
 */
const PAGE_LIMIT_MS = 4_000;

/** How long a month stands with a file unread, and the page of links unread, before a call asks again (#329). */
const RETRY_MS = 60_000;

/** Months a search for the newest files tries, from the last whole one back. */
const NEWEST_MONTHS_TRIED = 3;

/**
 * Estimated heap one symbol of a parsed month retains, its CUSIP's entry included, at least the
 * most measured under Bun or Node (213 bytes). Exported for the cache tests.
 */
export const FAILS_SECURITY_BYTES = 240;

/** A half-month file, as far as it has come. */
interface FailsFile extends FailsRows {
  readonly state: FailsFileState;
}

/** A month's two files as one. */
export interface LoadedFailsMonth extends FailsMonth, FailsRows {}

/** A month being loaded. */
interface MonthLoad {
  readonly month: Promise<LoadedFailsMonth>;
  readonly sideRead: boolean;
  /** The month as it stands, a file still on its way counting as `unread`. */
  readonly soFar: () => LoadedFailsMonth;
}

/** A loaded month, standing until `until`. */
interface StandingMonth {
  /** Every file was read, or is not out. */
  readonly complete: boolean;
  readonly data: LoadedFailsMonth;
  /**
   * A side read left a file unread, which can be for want of a pacer slot alone. It answers a
   * {@link FailsFiles.monthAsListed} call, and never a CUSIP lookup (#288).
   */
  readonly provisional: boolean;
  readonly until: number;
}

type FailsLinks = ReadonlyMap<string, string>;

/** SEC's page of links, `undefined` when it could not be read, standing until `until`. */
interface StandingLinks {
  readonly links: FailsLinks | undefined;
  /** A side read's failure, which stands for no primary read. */
  readonly provisional: boolean;
  readonly until: number;
}

const NO_ROWS: FailsRows = { securities: new Map(), symbols: new Map() };
const withoutRows = (state: FailsFileState): FailsFile => ({ ...NO_ROWS, state });

const monthOf = (files: readonly FailsFile[]): LoadedFailsMonth => ({
  ...mergeFailsFiles(files),
  files: files.map((file) => file.state),
});

/** The month of a query that asks the files for nothing. */
export const NO_FAILS_MONTH: LoadedFailsMonth = monthOf([]);

/** The files of each month asked for, held within `limit` bytes. */
export class FailsFiles {
  private readonly months: LruMap<StandingMonth>;
  /** Each month being loaded, which the calls asking meanwhile share. */
  private readonly loads = new Map<string, MonthLoad>();
  private links: StandingLinks | undefined;
  private linksLoad:
    | { readonly links: Promise<FailsLinks | undefined>; readonly sideRead: boolean }
    | undefined;
  private readonly sec: SecClient;

  constructor(sec: SecClient, limit: number) {
    this.sec = sec;
    this.months = new LruMap(limit);
  }

  /**
   * A month's files (YYYY-MM) for a CUSIP lookup, from the cache or a load every call asking
   * meanwhile shares. Each is asked for at the usual address, and SEC's page only when that
   * address has answered 404, so a lookup the address serves never waits on the page.
   */
  month(month: string, waiter: CallScope): Promise<LoadedFailsMonth> {
    return this.share(month, waiter, false);
  }

  /**
   * A month's files for an answer that is whole without them (#373): SEC's page is read first, a
   * file it does not link is not asked for, and a month found incomplete within the last minute
   * is taken as it is, so paging through a portfolio does not wait for a failing file each time.
   */
  monthAsListed(month: string, waiter: CallScope): Promise<LoadedFailsMonth> {
    return this.share(month, waiter, true);
  }

  /**
   * The load belongs to no caller, so a call that is cancelled, or waits out {@link WAIT_MS} and
   * reads what has come, ends only its own wait. The load's failures are not charged to the
   * callers. A primary read never joins an in-flight side-read load — it starts a primary load
   * and replaces the shared slot, while side reads may still join a primary load (matching
   * `#288`).
   */
  private async share(
    month: string,
    waiter: CallScope,
    asListed: boolean,
  ): Promise<LoadedFailsMonth> {
    waiter.signal.throwIfAborted();
    const known = this.months.get(month);
    if (known && Date.now() < known.until && (asListed || !known.provisional)) return known.data;

    let load = this.loads.get(month);
    if (load === undefined || (load.sideRead && !waiter.sideRead)) {
      const files = [withoutRows('unread'), withoutRows('unread')];
      const sideRead = waiter.sideRead;
      const entry: MonthLoad = {
        month: this.load(month, files, sideRead, asListed).finally(() => {
          if (this.loads.get(month) === entry) this.loads.delete(month);
        }),
        sideRead,
        soFar: () => monthOf(files),
      };
      this.loads.set(month, entry);
      load = entry;
    }
    const { month: loaded, soFar } = load;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitedOut = new Promise<LoadedFailsMonth>((resolve) => {
      timer = setTimeout(() => resolve(soFar()), WAIT_MS);
    });
    try {
      return await untilAborted(Promise.race([loaded, waitedOut]), waiter.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The newest files SEC serves for a month after `month` (YYYY-MM) that `settles` accepts, else
   * the failing month when an unread file ends the walk (#365), else the newest of any, or `null`
   * while none is out (#362). SEC posts a month's first half about when it ends and the second
   * about two weeks later, and a ticker with no fails has no row, so the search starts at the
   * last whole month and steps back over ones that settle nothing.
   */
  async monthAfter(
    month: string,
    settles: (fails: FailsMonth) => boolean,
    scope: CallScope,
  ): Promise<FailsMonth | null> {
    const now = new Date();
    let newest: FailsMonth | null = null;
    for (let back = 1; back <= NEWEST_MONTHS_TRIED; back++) {
      const candidate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
        .toISOString()
        .slice(0, 7);
      if (candidate <= month) break;
      const fails = await this.month(candidate, scope);
      if (settles(fails)) return fails;
      if (fails.files.includes('unread')) return fails;
      if (fails.files.includes('read')) newest ??= fails;
    }
    return newest;
  }

  /**
   * Read both halves of a month into `files` as they come, one attempt each, and keep the month:
   * for the ticker-cache TTL when complete, else for {@link RETRY_MS}. Never rejects. One with a
   * file side reads left unread is provisional, so a pacer slot they timed out waiting for cannot
   * suppress a later CUSIP lookup (matching `#288`).
   */
  private async load(
    month: string,
    files: FailsFile[],
    sideRead: boolean,
    asListed: boolean,
  ): Promise<LoadedFailsMonth> {
    const limit = new AbortController();
    const timer = setTimeout(
      () => limit.abort(new DOMException('The load ran out of time.', 'TimeoutError')),
      LOAD_LIMIT_MS,
    );
    const scope = new CallScope(limit.signal, { singleAttempt: true, sideRead });
    await Promise.all(
      ['a', 'b'].map(async (half, i) => {
        files[i] = await this.readFile(`${month.replaceAll('-', '')}${half}`, scope, asListed);
      }),
    );
    clearTimeout(timer);

    const data = monthOf(files);
    const complete = data.files.every((state) => state === 'read' || state === 'absent');
    const now = Date.now();
    const known = this.months.get(month);
    // A load that started earlier, or that knows less, does not replace what lookups rely on.
    if (
      known &&
      now < known.until &&
      !known.provisional &&
      (known.complete ? sideRead || !complete : sideRead && !complete)
    ) {
      return data;
    }
    this.months.set(
      month,
      {
        complete,
        data,
        provisional: sideRead && data.files.includes('unread'),
        until: now + (complete ? getServerConfig().tickerCacheTtl * 1000 : RETRY_MS),
      },
      Math.max(data.securities.size, data.symbols.size) * FAILS_SECURITY_BYTES,
    );
    return data;
  }

  /** One half-month file (`202609a`), looked for as its load asks. */
  private async readFile(half: string, scope: CallScope, asListed: boolean): Promise<FailsFile> {
    const links = asListed ? await this.getLinks(scope.sideRead) : this.linksInHand();
    if (asListed && links && !links.has(half)) return withoutRows('absent');
    const url = links?.get(half) ?? usualFailsUrl(half);
    const file = await this.readAt(url, half, scope);
    if (file.state !== 'unfound') return file;

    const page = links ?? (await this.getLinks(scope.sideRead));
    if (!page) return file;
    const linked = page.get(half);
    if (linked === undefined) return withoutRows('absent');
    return linked === url ? file : await this.readAt(linked, half, scope);
  }

  /** The file at `url`. A failure of any kind but a 404 is the file's `unread` state, logged. */
  private async readAt(url: string, half: string, scope: CallScope): Promise<FailsFile> {
    try {
      const zip = await this.sec.tryFetchBytes(url, scope);
      return zip === null ? withoutRows('unfound') : { ...parseFailsFile(zip), state: 'read' };
    } catch (error) {
      logUnread(
        'A fails-to-deliver file failed to load; what only it lists stays unknown until it is retried.',
        `cnsfails${half}`,
        error,
      );
      return withoutRows('unread');
    }
  }

  private linksInHand(): FailsLinks | undefined {
    return this.links && Date.now() < this.links.until ? this.links.links : undefined;
  }

  /**
   * SEC's page of links, from memory or one load the files asking meanwhile share, or `undefined`
   * when it cannot be read. Side reads and primary reads share it as they share a month.
   */
  private getLinks(sideRead: boolean): Promise<FailsLinks | undefined> {
    const known = this.links;
    if (known && Date.now() < known.until && (sideRead || !known.provisional)) {
      return Promise.resolve(known.links);
    }
    if (this.linksLoad === undefined || (this.linksLoad.sideRead && !sideRead)) {
      const entry = {
        links: this.loadLinks(sideRead).finally(() => {
          if (this.linksLoad === entry) this.linksLoad = undefined;
        }),
        sideRead,
      };
      this.linksLoad = entry;
    }
    return this.linksLoad.links;
  }

  /** Read the page, one attempt within {@link PAGE_LIMIT_MS}. Never rejects. */
  private async loadLinks(sideRead: boolean): Promise<FailsLinks | undefined> {
    const limit = new AbortController();
    const timer = setTimeout(
      () => limit.abort(new DOMException('The page took too long.', 'TimeoutError')),
      PAGE_LIMIT_MS,
    );
    let links: FailsLinks | undefined;
    try {
      const scope = new CallScope(limit.signal, { singleAttempt: true, sideRead });
      links = parseFailsLinks(await this.sec.fetchText(FAILS_PAGE_URL, scope));
    } catch (error) {
      logUnread(
        'SEC’s page of fails-to-deliver files failed to load; files are read at the usual address until it is retried.',
        FAILS_PAGE_URL,
        error,
      );
    } finally {
      clearTimeout(timer);
    }
    const now = Date.now();
    const known = this.links;
    // As for a month: a failure never replaces a page in hand.
    if (!links && known?.links && now < known.until) return known.links;
    this.links = {
      links,
      provisional: sideRead && !links,
      until: now + (links ? getServerConfig().tickerCacheTtl * 1000 : RETRY_MS),
    };
    return links;
  }
}

/** The loads are shared and have no request of their own to attach to, so the global logger carries them (#43). */
function logUnread(message: string, endpoint: string, error: unknown): void {
  logger.warning(
    message,
    withExtra(requestContextService.createRequestContext({ operation: 'loadFailsFiles' }), {
      endpoint,
      retryInSeconds: RETRY_MS / 1000,
      ...failureFields(error),
    }),
  );
}
