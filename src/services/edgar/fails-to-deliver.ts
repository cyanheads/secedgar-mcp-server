/**
 * @fileoverview SEC's fails-to-deliver files (#329): each half of a month is a zip of one
 * pipe-delimited text file whose rows name a security by CUSIP and trading symbol on a
 * settlement date. The one file SEC publishes that pairs a ticker with its CUSIP. Parses a
 * file to its symbols' newest rows, and spells a ticker as the files do.
 * @module services/edgar/fails-to-deliver
 */

import { unzipSync } from 'fflate';

/** The security a symbol named on its newest settlement date in the files read. */
export interface FailsSecurity {
  readonly cusip: string;
  /** SEC's description, which it cuts at 30 characters (`PROCTER & GAMBLE;COM NPV`). */
  readonly description: string;
  /** Settlement date, YYYY-MM-DD. */
  readonly settled: string;
}

/** Symbol, as the files spell it → its security. */
export type FailsSecurities = ReadonlyMap<string, FailsSecurity>;

/**
 * What one half-month file came to: `absent` when SEC answered 404, `unread` when it gave no
 * readable file, or none within the time the read had.
 */
export type FailsFileState = 'read' | 'absent' | 'unread';

/** One month's two files, merged. */
export interface FailsMonth {
  readonly files: readonly FailsFileState[];
  readonly securities: FailsSecurities;
}

const COLUMNS = 'SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE';

/**
 * Parse one zipped half-month file. Rows split on `|` alone, since a description can hold a
 * lone `"`; the `Trailer` lines and a row without a symbol are passed over. Throws on bytes that
 * are not a whole zip (an HTML page, a download cut short) and on a file whose columns are not
 * the ones read here.
 */
export function parseFailsFile(zip: Uint8Array): FailsSecurities {
  const [file] = Object.values(unzipSync(zip));
  const lines = new TextDecoder().decode(file).split('\n');
  if (lines[0]?.trimEnd() !== COLUMNS) {
    throw new TypeError('The zip does not hold a fails-to-deliver file.');
  }
  const newest = new Map<string, FailsSecurity>();
  for (const line of lines) {
    const [date, cusip, symbol, , description] = line.split('|');
    if (!date || !cusip || !symbol || description === undefined || !/^\d{8}$/.test(date)) continue;
    const settled = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
    addNewest(newest, symbol, { cusip, description: description.trim(), settled });
  }
  // Both runtimes keep a slice as a view of the text it came from, so one kept symbol would hold
  // the whole file in memory. The round trip leaves strings of their own.
  return new Map(JSON.parse(JSON.stringify([...newest])) as [string, FailsSecurity][]);
}

/** One map of several files' securities, each symbol at its newest settlement date. */
export function mergeFailsFiles(files: readonly FailsSecurities[]): FailsSecurities {
  const merged = new Map<string, FailsSecurity>();
  for (const file of files) {
    for (const [symbol, security] of file) addNewest(merged, symbol, security);
  }
  return merged;
}

function addNewest(
  securities: Map<string, FailsSecurity>,
  symbol: string,
  security: FailsSecurity,
): void {
  const known = securities.get(symbol);
  if (!known || security.settled >= known.settled) securities.set(symbol, security);
}

/**
 * How the files spell a ticker SEC's ticker file lists: a class without its hyphen (`BRK-B` →
 * BRKB), a preferred with `PR` (`BAC-PE` → BACPRE, `DCOM-P` → DCOMPR), a warrant with `WS`
 * (`NPWR-WT` → NPWRWS). `undefined` for any other hyphenated form, units (`-UN`) and rights
 * (`-RI`) among them: dropping the hyphen alone can spell another company's symbol.
 */
export function failsSymbol(ticker: string): string | undefined {
  const [, base, suffix] = /^([^-]+)-(.+)$/.exec(ticker) ?? [];
  if (base === undefined || suffix === undefined) return ticker;
  if (suffix === 'WT') return `${base}WS`;
  if (/^P[A-Z]?$/.test(suffix)) return `${base}PR${suffix.slice(1)}`;
  return /^[A-Z]$/.test(suffix) ? base + suffix : undefined;
}
