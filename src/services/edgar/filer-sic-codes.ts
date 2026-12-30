/**
 * @fileoverview The industry code of each filer in an XBRL frame (#372), which the frame leaves
 * out. SEC's quarterly Financial Statement Data Sets give the code each XBRL filer had at each
 * filing, in `sub.txt`, the first entry of a zip of up to 122 MB. A read stops once that entry is
 * whole, after 0.5 to 0.9 MB, and each quarter is kept for every caller and every code.
 * @module services/edgar/filer-sic-codes
 */

import { type McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { Unzip, UnzipInflate } from 'fflate';
import { getServerConfig } from '@/config/server-config.js';
import { untilAborted } from './abort-waits.js';
import { CallScope } from './call-scope.js';
import { LruMap } from './lru-map.js';
import type { SecClient } from './sec-client.js';

/** Filer CIK → code as a number, `0` where SEC assigned none, as for business development companies. */
type Codes = ReadonlyMap<number, number>;

/** One quarter's filers, each at its newest filing in the quarter. */
export interface QuarterSicCodes {
  /**
   * Filers named only beside another on its periodic report, under that filer's code. SEC's
   * frames give a parent's consolidated value under a subsidiary's CIK, so the parent's code is
   * the right one. A registration statement names the other side of a merger, whose code would be
   * wrong, so those stay unknown.
   */
  readonly coRegistrants: Codes;
  readonly filers: Codes;
}

/** What the data sets read say of filers. */
export interface FilerSicCodes {
  /** A filer's four-digit code, `null` when SEC assigned it none, `undefined` when no data set read lists it. */
  codeOf(cik: number): string | null | undefined;
  /** The last day (YYYY-MM-DD) of the newest quarter read. */
  readonly through: string;
}

/** Reports that establish a co-registrant relationship for SIC and the joint filing index. */
export const PERIODIC_REPORT = /^(?:10-KT?|10-QT?|20-F|40-F)(?:\/A)?$/;

/**
 * Parse `sub.txt`: one tab-separated row a filing. Throws on a table without the columns read
 * here.
 */
export function parseSubmissionTable(table: string): QuarterSicCodes {
  const [header = '', ...rows] = table.split('\n');
  const columns = header.trimEnd().split('\t');
  const at = (name: string) => {
    const index = columns.indexOf(name);
    if (index === -1) throw new TypeError(`The table has no ${name} column.`);
    return index;
  };
  const [cikAt, sicAt, formAt, filedAt, othersAt] = [
    at('cik'),
    at('sic'),
    at('form'),
    at('filed'),
    at('aciks'),
  ];
  const filers = new Map<number, number>();
  const coRegistrants = new Map<number, number>();
  const filed = { coRegistrants: new Map<number, number>(), filers: new Map<number, number>() };
  for (const row of rows) {
    const cells = row.trimEnd().split('\t');
    const cik = Number(cells[cikAt]);
    const date = Number(cells[filedAt]);
    if (!cik || !date) continue;
    const code = Number(cells[sicAt]);
    if (date >= (filed.filers.get(cik) ?? 0)) {
      filed.filers.set(cik, date);
      filers.set(cik, code);
    }
    const others = cells[othersAt];
    if (!others || !PERIODIC_REPORT.test(cells[formAt] ?? '')) continue;
    for (const other of others.split(' ').map(Number)) {
      if (date < (filed.coRegistrants.get(other) ?? 0)) continue;
      filed.coRegistrants.set(other, date);
      coRegistrants.set(other, code);
    }
  }
  return { coRegistrants, filers };
}

/** Stream just the leading sub.txt for both SIC lookups and joint filing index generation. */
export class SubmissionTableReader {
  #name: string | undefined;
  readonly #parts: Uint8Array[] = [];
  #whole = false;
  readonly #zip = new Unzip((file) => {
    // Only the first entry's header says which file it is; the ones after it are never asked for.
    if (this.#name !== undefined) return;
    this.#name = file.name;
    if (file.name !== 'sub.txt') return;
    file.ondata = (error, data, final) => {
      if (error) throw error;
      this.#parts.push(data);
      this.#whole = final;
    };
    file.start();
  });

  constructor() {
    this.#zip.register(UnzipInflate);
  }

  /** Whether the read can stop: the table is whole, or the zip opens with another file. */
  push(chunk: Uint8Array): boolean {
    this.#zip.push(chunk);
    return this.#whole || (this.#name !== undefined && this.#name !== 'sub.txt');
  }

  /** The table's text. Throws when the bytes taken did not hold it whole. */
  text(): string {
    if (!this.#whole) {
      throw new TypeError(
        this.#name === undefined || this.#name === 'sub.txt'
          ? 'The body ended before its first zip entry did.'
          : `The zip opens with ${this.#name}, not sub.txt.`,
      );
    }
    const decoder = new TextDecoder();
    return (
      this.#parts.map((part) => decoder.decode(part, { stream: true })).join('') + decoder.decode()
    );
  }
}

/** Quarters newest first are counted as one number, so that the one before is one less. */
type Quarter = number;
const quarterIn = (year: number, quarter: 1 | 2 | 3 | 4): Quarter => year * 4 + quarter - 1;
const labelOf = (quarter: Quarter) => `${Math.floor(quarter / 4)}q${(quarter % 4) + 1}`;
const lastDayOf = (quarter: Quarter) =>
  new Date(Date.UTC(Math.floor(quarter / 4), (quarter % 4) * 3 + 3, 0)).toISOString().slice(0, 10);
const quartersBack = (from: Quarter, count: number) =>
  Array.from({ length: count }, (_, back) => from - back);

/** The first data set SEC has. */
const FIRST_QUARTER = quarterIn(2009, 1);
/** The quarters every lookup reads. A filer that still files is in one of them. */
const NEWEST_QUARTERS = 4;
/** Quarters that may have ended with no data set out yet: SEC posts one about a week later. */
const UNPOSTED_QUARTERS = 2;
/** Match the retry hint even when a file that should be out answers 404 (#386). */
const MISSING_QUARTER_MS = 60_000;
/** The most years read for filers the newest quarters do not list, so a lookup reads 20 files at most. */
const EARLIER_YEARS = 4;

/**
 * Estimated heap one filer of a parsed quarter retains, at least the most measured under Bun or
 * Node (136 bytes). Exported for the cache tests.
 */
export const FILER_SIC_BYTES = 144;

/** A quarter's codes, `null` where SEC has posted no data set, standing until `until`. */
interface StandingQuarter {
  readonly codes: QuarterSicCodes | null;
  readonly until: number;
}

/** Reads and keeps SEC's Financial Statement Data Sets, within `limit` bytes. */
export class FinancialDataSets {
  private readonly quarters: LruMap<StandingQuarter>;
  /** Each quarter being read, which the calls asking meanwhile share. */
  private readonly loads = new Map<Quarter, Promise<QuarterSicCodes | null>>();
  private readonly sec: SecClient;

  constructor(sec: SecClient, limit: number) {
    this.sec = sec;
    this.quarters = new LruMap(limit);
  }

  /**
   * The codes of the filers of `rows`, an XBRL frame's: from the newest four quarters, then, for
   * filers those do not list, from the years their rows were filed in, the years with the most of
   * them first. Rejects when SEC does not deliver a data set it has, since codes read from the
   * rest would pass a part of an industry for the whole, and once `within` ms have passed. The
   * files keep loading for the next call.
   */
  async sicCodesOf(
    rows: ReadonlyArray<{ readonly accn: string; readonly cik: number }>,
    { signal, within }: { signal: AbortSignal; within: number },
  ): Promise<FilerSicCodes> {
    signal.throwIfAborted();
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(tooSlow()), within);
    const waiter = AbortSignal.any([signal, limit.signal]);
    try {
      const read = await this.newest(waiter);
      const newest = Math.max(...read.keys());
      let codeOf = codesIn(read);

      const missingByYear = new Map<number, number>();
      for (const { accn, cik } of rows) {
        if (codeOf(cik) !== undefined) continue;
        const year = 2000 + Number(accn.slice(11, 13));
        missingByYear.set(year, (missingByYear.get(year) ?? 0) + 1);
      }
      const unread = (year: number) =>
        ([1, 2, 3, 4] as const)
          .map((quarter) => quarterIn(year, quarter))
          .filter((quarter) => quarter >= FIRST_QUARTER && quarter <= newest && !read.has(quarter));
      const earlier = [...missingByYear]
        .sort(([yearA, a], [yearB, b]) => b - a || yearB - yearA)
        .map(([year]) => unread(year))
        .filter((quarters) => quarters.length > 0)
        .slice(0, EARLIER_YEARS)
        .flat();
      if (earlier.length > 0) {
        for (const [quarter, codes] of await this.readAll(earlier, waiter)) {
          if (codes === null) throw notDelivered(quarter);
          read.set(quarter, codes);
        }
        codeOf = codesIn(read);
      }
      return { codeOf, through: lastDayOf(newest) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The newest {@link NEWEST_QUARTERS} quarters SEC has posted. */
  private async newest(waiter: AbortSignal): Promise<Map<Quarter, QuarterSicCodes>> {
    const now = new Date();
    const lastWhole = quarterIn(now.getUTCFullYear(), 1) + Math.floor(now.getUTCMonth() / 3) - 1;
    const asked = await this.readAll(quartersBack(lastWhole, NEWEST_QUARTERS), waiter);
    let unposted = 0;
    while (unposted < UNPOSTED_QUARTERS && asked[unposted]?.[1] === null) unposted++;
    const oldest = lastWhole - NEWEST_QUARTERS;
    const posted = [
      ...asked.slice(unposted),
      ...(await this.readAll(quartersBack(oldest, unposted), waiter)),
    ];
    return new Map(
      posted.map(([quarter, codes]) => {
        if (codes === null) throw notDelivered(quarter);
        return [quarter, codes];
      }),
    );
  }

  private readAll(
    quarters: readonly Quarter[],
    waiter: AbortSignal,
  ): Promise<Array<[Quarter, QuarterSicCodes | null]>> {
    return Promise.all(
      quarters.map(async (quarter) => [quarter, await untilAborted(this.quarter(quarter), waiter)]),
    );
  }

  /**
   * One quarter's codes, from memory or a read every call asking meanwhile shares, which belongs
   * to none of them: a caller that leaves ends only its own wait. A failed read is not kept.
   */
  private quarter(quarter: Quarter): Promise<QuarterSicCodes | null> {
    const label = labelOf(quarter);
    const known = this.quarters.get(label);
    if (known && Date.now() < known.until) return Promise.resolve(known.codes);
    let load = this.loads.get(quarter);
    if (load === undefined) {
      load = this.read(quarter).finally(() => this.loads.delete(quarter));
      this.loads.set(quarter, load);
    }
    return load;
  }

  private async read(quarter: Quarter): Promise<QuarterSicCodes | null> {
    const url = dataSetUrl(quarter);
    let reader = new SubmissionTableReader();
    let broken: unknown;
    const body = await this.sec.tryStreamBytes(url, CallScope.unowned(), () => {
      reader = new SubmissionTableReader();
      broken = undefined;
      return (chunk) => {
        try {
          return reader.push(chunk);
        } catch (error) {
          broken = error;
          return true;
        }
      };
    });
    let codes: QuarterSicCodes | null = null;
    if (body !== null) {
      try {
        if (broken !== undefined) throw broken;
        codes = parseSubmissionTable(reader.text());
      } catch (cause) {
        throw undelivered(
          quarter,
          `SEC's ${labelOf(quarter)} financial statement data set, which gives filers' SIC codes, did not arrive as a readable file.`,
          cause,
        );
      }
    }
    const ttlMs = codes === null ? MISSING_QUARTER_MS : getServerConfig().tickerCacheTtl * 1000;
    this.quarters.set(
      labelOf(quarter),
      { codes, until: Date.now() + ttlMs },
      codes === null ? 0 : (codes.filers.size + codes.coRegistrants.size) * FILER_SIC_BYTES,
    );
    return codes;
  }
}

const dataSetUrl = (quarter: Quarter) =>
  `https://www.sec.gov/files/dera/data/financial-statement-data-sets/${labelOf(quarter)}.zip`;

/** Looks a filer up at its newest filing: its own in any quarter, else one it is named beside. */
function codesIn(read: ReadonlyMap<Quarter, QuarterSicCodes>): FilerSicCodes['codeOf'] {
  const newestFirst = [...read].sort(([a], [b]) => b - a).map(([, codes]) => codes);
  const first = (of: (codes: QuarterSicCodes) => Codes, cik: number) => {
    for (const codes of newestFirst) {
      const code = of(codes).get(cik);
      if (code !== undefined) return code;
    }
    return;
  };
  return (cik) => {
    const code =
      first(({ filers }) => filers, cik) ?? first(({ coRegistrants }) => coRegistrants, cik);
    if (code === undefined) return;
    return code === 0 ? null : String(code).padStart(4, '0');
  };
}

const RETRY_HINT =
  'Retry the same call in a minute: the data sets read so far are kept, and nothing in the request needs to change. Without sic the call needs none of them.';

/** SEC did not deliver a data set, so no industry can be told whole. */
function undelivered(quarter: Quarter, message: string, cause?: unknown): McpError {
  return serviceUnavailable(
    message,
    {
      reason: 'sec_unreachable',
      recovery: { hint: RETRY_HINT },
      retryable: true,
      url: dataSetUrl(quarter),
    },
    cause === undefined ? undefined : { cause },
  );
}

const notDelivered = (quarter: Quarter) =>
  undelivered(
    quarter,
    `SEC answered HTTP 404 for its ${labelOf(quarter)} financial statement data set, which gives filers' SIC codes, so the companies it lists cannot be told by industry.`,
  );

const tooSlow = () =>
  serviceUnavailable(
    "SEC's financial statement data sets, which give filers' SIC codes, did not all arrive in the time this call has for them.",
    { reason: 'sec_unreachable', recovery: { hint: RETRY_HINT }, retryable: true },
  );
