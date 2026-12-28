/**
 * @fileoverview The Form 4s of each day, from EDGAR's daily index, for the quarter SEC has no insider
 * data set of yet. EDGAR lists a day's filings about 22:00 New York time, in one file per day it
 * accepted filings on, and sometimes posts a day late or again. So only the listing of a quarter's
 * files says which days there are to read.
 * @module services/edgar/daily-form4s
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { sleep } from './abort-waits.js';
import type { CallScope } from './call-scope.js';
import { unexpectedShape } from './sec-attempt.js';
import type { SecClient } from './sec-client.js';

const ARCHIVES = 'https://www.sec.gov/Archives';
const DAILY_ROOT = `${ARCHIVES}/edgar/daily-index`;

const quarterNumber = (date: string) => Math.ceil(Number(date.slice(5, 7)) / 3);

/** A calendar quarter by its first day, `2026-10-01`. */
const quarterDirectory = (start: string) =>
  `${DAILY_ROOT}/${start.slice(0, 4)}/QTR${quarterNumber(start)}`;

/** One day's index. */
export interface DailyIndex {
  /** YYYY-MM-DD. */
  day: string;
  /** When SEC last posted it, as its listing words it: a different text means another version. */
  posted: string;
}

/** A Form 4 or 4/A a daily index lists. */
export interface ListedForm4 {
  accession: string;
  /** YYYY-MM-DD. */
  filed: string;
  form: '4' | '4/A';
  /** Where the submission is served: one path under each of its filers' directories. */
  paths: string[];
}

/** What reads the daily Form 4s. `quarter` is a quarter's first day. */
export interface DailyForm4Source {
  /** The Form 4s and 4/As filed on `day`, each once. */
  form4s(day: string, scope: CallScope): Promise<ListedForm4[]>;
  /** The days of a quarter SEC has posted an index for, earliest first; `null` before its first. */
  indexes(quarter: string, scope: CallScope, awaitingFirst?: boolean): Promise<DailyIndex[] | null>;
  /** A submission's text up to the end of its ownership document, or `null` when SEC answers 404. */
  submission(path: string, scope: CallScope): Promise<string | null>;
}

/** The days of a directory listing. Throws on one that lists files and none of them a form index. */
export function parseDailyListing(listing: unknown, url: string): DailyIndex[] {
  const directory = isRecord(listing) ? listing.directory : undefined;
  const items = isRecord(directory) ? directory.item : undefined;
  if (!Array.isArray(items)) throw unexpectedShape(url, 'a daily index listing');
  const days = items.flatMap((item: unknown): DailyIndex | [] => {
    if (!isRecord(item) || typeof item.name !== 'string') return [];
    const day = /^form\.(\d{4})(\d{2})(\d{2})\.idx$/.exec(item.name);
    return day ? { day: day.slice(1).join('-'), posted: String(item['last-modified'] ?? '') } : [];
  });
  if (items.length > 0 && days.length === 0) throw unexpectedShape(url, 'a daily index listing');
  return days.sort((a, b) => a.day.localeCompare(b.day));
}

/** The end of an index row: its filing date and path, which no column to their left can hold. */
const ROW_END = /\s(\d{4})(\d{2})(\d{2})\s+(edgar\/data\/\d+\/(\d{10}-\d{2}-\d{6})\.txt)$/;

/**
 * The Form 4s and 4/As of a `form.YYYYMMDD.idx`, which lists a filing once per filer. Throws on a
 * file without the index's header, and on a row it cannot read rather than leave a filing out.
 */
export function parseDailyForm4s(text: string, url: string): ListedForm4[] {
  if (!/^Form Type\s+Company Name/m.test(text)) throw unexpectedShape(url, 'a daily form index');
  const filings = new Map<string, ListedForm4>();
  for (const line of text.split('\n')) {
    const form = line.startsWith('4 ') ? '4' : line.startsWith('4/A ') ? '4/A' : undefined;
    if (!form) continue;
    const row = ROW_END.exec(line.trimEnd());
    if (!row) throw unexpectedShape(url, 'a daily form index');
    const [, year, month, day, path = '', accession = ''] = row;
    const listed = filings.get(accession);
    if (listed) listed.paths.push(path);
    else {
      filings.set(accession, { accession, form, filed: `${year}-${month}-${day}`, paths: [path] });
    }
  }
  return [...filings.values()];
}

/** Closes the ownership document of a submission. Exhibits, some of them scanned pages, follow it. */
export const DOCUMENT_END = '</ownershipDocument>';

/** Far past any ownership document: SEC's limit is 30 rows a table. */
const SUBMISSION_LIMIT_BYTES = 8 * 1024 * 1024;

/** The archive's XML denial for a missing directory. A block page must still fail the run. */
function archiveDenial(err: unknown): boolean {
  if (!(err instanceof McpError && err.data?.status === 403 && err.cause instanceof McpError))
    return false;
  const body = err.cause.data?.body;
  return (
    typeof body === 'string' &&
    /^(?:<\?xml[^>]*>\s*)?<Error><Code>AccessDenied<\/Code><Message>Access Denied<\/Message>(?:<RequestId>[^<]+<\/RequestId><HostId>[^<]+<\/HostId>)?<\/Error>$/.test(
      body.trim(),
    )
  );
}

/** Only trust a parent listing that includes the preceding directory and omits the new one. */
function missingDirectory(listing: unknown, name: string, previous: string): boolean {
  const directory = isRecord(listing) ? listing.directory : undefined;
  const items = isRecord(directory) ? directory.item : undefined;
  if (!Array.isArray(items)) return false;
  let foundPrevious = false;
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.name !== 'string' ||
      item.name === name ||
      (item.type !== 'dir' && item.type !== 'file')
    )
      return false;
    if (item.type === 'dir' && item.name === previous) foundPrevious = true;
  }
  return foundPrevious;
}

/**
 * {@link DailyForm4Source} over one SEC client, at half its request rate at most. A first catch-up
 * late in a quarter is about 30,000 requests in a row. SEC limits everything an IP sends together,
 * and one 429 stops callers' requests too, for ten minutes.
 */
export class DailyForm4s implements DailyForm4Source {
  private readonly gapMs = Math.ceil(2_000 / getServerConfig().rateLimitRps);
  private nextStart = 0;
  private readonly sec: SecClient;

  constructor(sec: SecClient) {
    this.sec = sec;
  }

  /** Wait until the next request may start. */
  private async turn({ signal }: CallScope): Promise<void> {
    const now = Date.now();
    const start = Math.max(now, this.nextStart);
    this.nextStart = start + this.gapMs;
    if (start > now) await sleep(start - now, signal);
  }

  private async listing(directory: string, scope: CallScope): Promise<unknown> {
    await this.turn(scope);
    return this.sec.tryFetchJson<unknown>(`${directory}/index.json`, scope);
  }

  /** EDGAR may not have created the year directory yet when Q1 begins. */
  private async unpublished(quarter: string, scope: CallScope): Promise<boolean> {
    const year = quarter.slice(0, 4);
    const number = quarterNumber(quarter);
    try {
      const listing = await this.listing(`${DAILY_ROOT}/${year}`, scope);
      if (listing !== null)
        return number > 1 && missingDirectory(listing, `QTR${number}`, `QTR${number - 1}`);
    } catch (err) {
      scope.signal.throwIfAborted();
      if (number !== 1 || !archiveDenial(err)) throw err;
    }
    return (
      number === 1 &&
      missingDirectory(await this.listing(DAILY_ROOT, scope), year, String(Number(year) - 1))
    );
  }

  async indexes(
    quarter: string,
    scope: CallScope,
    awaitingFirst = false,
  ): Promise<DailyIndex[] | null> {
    const directory = quarterDirectory(quarter);
    try {
      const listing = await this.listing(directory, scope);
      return listing === null ? null : parseDailyListing(listing, `${directory}/index.json`);
    } catch (err) {
      scope.signal.throwIfAborted();
      if (awaitingFirst && archiveDenial(err) && (await this.unpublished(quarter, scope)))
        return null;
      throw err;
    }
  }

  async form4s(day: string, scope: CallScope): Promise<ListedForm4[]> {
    const url = `${quarterDirectory(day)}/form.${day.replaceAll('-', '')}.idx`;
    await this.turn(scope);
    return parseDailyForm4s(await this.sec.fetchText(url, scope), url);
  }

  async submission(path: string, scope: CallScope): Promise<string | null> {
    await this.turn(scope);
    return this.sec.tryFetchTextHead(`${ARCHIVES}/${path}`, scope, {
      stopAt: DOCUMENT_END,
      maxBytes: SUBMISSION_LIMIT_BYTES,
    });
  }
}
