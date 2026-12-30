/**
 * @fileoverview Generate the joint periodic filing index from SEC's quarterly XBRL indexes.
 * It also lists the reports a joint party filed alone in the index's newest year, the one year
 * where joint-filings.ts would otherwise take an unlisted accession for a later joint report.
 * Run bun run gen:joint-filings with EDGAR_USER_AGENT set. The open quarter includes filings
 * disseminated so far. A failed download leaves the previous asset in place.
 * @module scripts/gen-joint-filings
 */

import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { PERIODIC_REPORT } from '../src/services/edgar/filer-sic-codes.js';

const userAgent = process.env.EDGAR_USER_AGENT;
if (!userAgent) throw new Error('Set EDGAR_USER_AGENT to an application name and contact email.');

interface Registrant {
  cik: number;
  name: string;
}

const groups = new Map<string, { filers: Registrant[]; accessions: string[] }>();
const parties = new Set<number>();
const filedAlone: { accn: string; filer: Registrant }[] = [];
let newestYear = 0;

function add(filers: Registrant[], accn: string): void {
  const key = JSON.stringify(filers);
  const group = groups.get(key) ?? { filers, accessions: [] };
  group.accessions.push(accn);
  groups.set(key, group);
}

/** The two-digit year in an accession number. */
const filingYear = (accn: string) => Number(accn.slice(11, 13));

const now = new Date();
const last = now.getUTCFullYear() * 4 + Math.floor(now.getUTCMonth() / 3);
for (let q = 2009 * 4; q <= last; q++) {
  const quarter = `${Math.floor(q / 4)}/QTR${(q % 4) + 1}`;
  const url = `https://www.sec.gov/Archives/edgar/full-index/${quarter}/xbrl.idx`;
  const response = await fetch(url, {
    headers: { 'User-Agent': userAgent },
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} reading ${url}`);
  const text = await response.text();
  if (!text.includes('CIK|Company Name|Form Type|Date Filed|Filename')) {
    throw new Error(`Missing XBRL index header in ${url}`);
  }

  const filings = new Map<string, Registrant[]>();
  for (const line of text.split('\n')) {
    const [id, name, form, , file] = line.trimEnd().split('|');
    if (!form || !PERIODIC_REPORT.test(form)) continue;
    const cik = Number(id);
    const accn = file?.match(/\/(\d{10}-\d{2}-\d{6})\.txt$/)?.[1];
    if (!accn || !Number.isSafeInteger(cik) || cik <= 0 || !name) {
      throw new Error(`Invalid filing in ${url}: ${line}`);
    }
    const filers = filings.get(accn) ?? [];
    filers.push({ cik, name });
    filings.set(accn, filers);
  }

  for (const [accn, filers] of filings) {
    const [filer, ...others] = filers;
    if (!filer) continue;
    if (!others.length) {
      filedAlone.push({ accn, filer });
      continue;
    }
    filers.sort((a, b) => a.cik - b.cik);
    add(filers, accn);
    for (const { cik } of filers) parties.add(cik);
    newestYear = Math.max(newestYear, filingYear(accn));
  }
  console.log(quarter, filings.size, 'periodic filings');
  if (q < last) await sleep(550);
}

for (const { accn, filer } of filedAlone) {
  if (parties.has(filer.cik) && filingYear(accn) >= newestYear) add([filer], accn);
}

const output = new URL('../src/services/edgar/data/joint-filings.json', import.meta.url);
await writeFile(output, `${JSON.stringify([...groups.values()])}\n`);
