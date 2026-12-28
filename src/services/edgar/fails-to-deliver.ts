/**
 * @fileoverview SEC's fails-to-deliver files (#329): each half of a month is a zip of one
 * pipe-delimited text file whose rows name a security by CUSIP and trading symbol on a
 * settlement date. The one file SEC publishes that pairs a ticker with its CUSIP. Parses a
 * file to its symbols' newest rows and its CUSIPs' newest symbols, reads the files' addresses
 * off SEC's page, and spells a ticker as the files do.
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

/** The symbol a CUSIP had on its newest settlement date in the files read (#373). */
export interface FailsSymbol {
  /** Settlement date, YYYY-MM-DD. */
  readonly settled: string;
  readonly symbol: string;
}

/**
 * CUSIP → its symbol. Not {@link FailsSecurities} turned round: a symbol that moves to a new
 * CUSIP within a month leaves the old one with none there, as 69 to 81 CUSIPs a month were.
 */
export type FailsSymbols = ReadonlyMap<string, FailsSymbol>;

/** What one file holds, or several merged. */
export interface FailsRows {
  readonly securities: FailsSecurities;
  readonly symbols: FailsSymbols;
}

/**
 * What one half-month file came to:
 * - `absent`: SEC's page of files links none for it
 * - `unfound`: SEC answered 404, and its page does not say the file is not out: it could not be
 *   read, or it links the address that failed
 * - `unread`: SEC gave no readable file, or none within the time the read had
 */
export type FailsFileState = 'read' | 'absent' | 'unfound' | 'unread';

/** A 404 establishes absence only when the links page also omits the file. */
export function fileReadFailed(state: FailsFileState): boolean {
  return state === 'unread' || state === 'unfound';
}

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
export function parseFailsFile(zip: Uint8Array): FailsRows {
  const [file] = Object.values(unzipSync(zip));
  const lines = new TextDecoder().decode(file).split('\n');
  if (lines[0]?.trimEnd() !== COLUMNS) {
    throw new TypeError('The zip does not hold a fails-to-deliver file.');
  }
  const securities = new Map<string, FailsSecurity>();
  const symbols = new Map<string, FailsSymbol>();
  for (const line of lines) {
    const [date, cusip, symbol, , description] = line.split('|');
    if (!date || !cusip || !symbol || description === undefined || !/^\d{8}$/.test(date)) continue;
    const settled = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
    addNewest(securities, symbol, { cusip, description: description.trim(), settled });
    addSymbol(symbols, cusip, { settled, symbol });
  }
  return ownStrings({ securities, symbols });
}

/** One set of several files' rows: each symbol, and each CUSIP, at its newest settlement date. */
export function mergeFailsFiles(files: readonly FailsRows[]): FailsRows {
  const securities = new Map<string, FailsSecurity>();
  const symbols = new Map<string, FailsSymbol>();
  for (const file of files) {
    for (const [symbol, security] of file.securities) addNewest(securities, symbol, security);
    for (const [cusip, symbol] of file.symbols) addSymbol(symbols, cusip, symbol);
  }
  return { securities, symbols };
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
 * The files write CNS payment codes where a symbol goes (`3126REORGPAY`, `6205REGWAY`), each
 * holding digits of its CUSIP. No ticker holds a digit.
 */
const PAYMENT_CODE = /\d/;

function addSymbol(symbols: Map<string, FailsSymbol>, cusip: string, symbol: FailsSymbol): void {
  if (PAYMENT_CODE.test(symbol.symbol)) return;
  const known = symbols.get(cusip);
  if (!known || outranks(symbol, known)) symbols.set(cusip, symbol);
}

/**
 * A symbol under a placeholder: `XOMZZZZ` on a new CUSIP until its symbol attaches, `XOMXXXX` on
 * the one it retires.
 */
const PLACEHOLDER = /^(.+)(?:XXXX|ZZZZ)$/;

/** Whether `symbol` names its CUSIP better than `known`: a ticker over a placeholder, then the newer. */
export function outranks(symbol: FailsSymbol, known: FailsSymbol): boolean {
  const placeholder = PLACEHOLDER.test(symbol.symbol);
  if (placeholder !== PLACEHOLDER.test(known.symbol)) return !placeholder;
  return symbol.settled >= known.settled;
}

/** The ticker a symbol stands for: itself, or a placeholder without its suffix. */
export function tickerIn(symbol: string): string {
  return PLACEHOLDER.exec(symbol)?.[1] ?? symbol;
}

/**
 * The same rows in strings of their own. Both runtimes keep a slice as a view of the text it came
 * from, so one kept symbol would hold the whole file in memory. Each distinct string is copied
 * once, since the two maps share most of theirs and a file has a dozen dates.
 */
function ownStrings({ securities, symbols }: FailsRows): FailsRows {
  const distinct = new Set<string>();
  for (const [symbol, { cusip, description, settled }] of securities) {
    distinct.add(symbol).add(cusip).add(description).add(settled);
  }
  for (const [cusip, { settled, symbol }] of symbols) distinct.add(cusip).add(settled).add(symbol);
  const kept = [...distinct];
  const copies = JSON.parse(JSON.stringify(kept)) as string[];
  const copyOf = new Map(kept.map((text, i) => [text, copies[i] as string]));
  const own = (text: string) => copyOf.get(text) as string;
  return {
    securities: new Map(
      Array.from(securities, ([symbol, { cusip, description, settled }]) => [
        own(symbol),
        { cusip: own(cusip), description: own(description), settled: own(settled) },
      ]),
    ),
    symbols: new Map(
      Array.from(symbols, ([cusip, { settled, symbol }]) => [
        own(cusip),
        { settled: own(settled), symbol: own(symbol) },
      ]),
    ),
  };
}

/** SEC's page of fails-to-deliver files, which links each one where it is served. */
export const FAILS_PAGE_URL =
  'https://www.sec.gov/data-research/sec-markets-data/fails-deliver-data';

/** Where SEC serves most of the files, and each new one so far. `half` is `202609a`. */
export function usualFailsUrl(half: string): string {
  return `https://www.sec.gov/files/data/fails-deliver-data/cnsfails${half}.zip`;
}

/**
 * The address of each half-month file {@link FAILS_PAGE_URL} links, by half (`202609a`). SEC
 * keeps them in four directories, some under a second name (`cnsfails201910a_0.zip`). Only
 * addresses on www.sec.gov count. Throws on a page linking none, which is not that page.
 */
export function parseFailsLinks(html: string): ReadonlyMap<string, string> {
  const links = new Map<string, string>();
  for (const [, href = ''] of html.matchAll(/href="([^"]*)"/g)) {
    const half = /\/cnsfails(\d{6}[ab])(?:_\d+)?\.zip$/.exec(href)?.[1];
    if (half === undefined || links.has(half)) continue;
    const url = URL.parse(href, FAILS_PAGE_URL);
    if (url?.origin === 'https://www.sec.gov') links.set(half, url.href);
  }
  if (links.size === 0) throw new TypeError('The page links no fails-to-deliver file.');
  return links;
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

/**
 * {@link failsSymbol} turned round over the tickers SEC lists: the listed spelling of each symbol
 * the files write another way (`BRKB` → BRK-B, `BACPRE` → BAC-PE). A symbol is never respelled by
 * its shape, since `EAPR` is a fund and no preferred. One that is itself listed, or that two
 * tickers would be written as, is left out.
 */
export function listedSpellings(listed: ReadonlyMap<string, unknown>): ReadonlyMap<string, string> {
  const spellings = new Map<string, string>();
  const shared = new Set<string>();
  for (const ticker of listed.keys()) {
    const symbol = failsSymbol(ticker);
    if (symbol === undefined || symbol === ticker || listed.has(symbol)) continue;
    if (spellings.has(symbol)) shared.add(symbol);
    spellings.set(symbol, ticker);
  }
  for (const symbol of shared) spellings.delete(symbol);
  return spellings;
}
