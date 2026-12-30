/**
 * @fileoverview Generate the joint periodic filing index from SEC's quarterly XBRL indexes.
 * It also lists the reports a joint party filed alone in the index's newest year, the one year
 * where joint-filings.ts would otherwise take an unlisted accession for a later joint report.
 * SEC's quarterly sub.txt supplies the lead. Until publication a frame must corroborate it.
 * Run bun run gen:joint-filings with EDGAR_USER_AGENT set. The open quarter includes filings
 * disseminated so far. A failed download leaves the previous asset in place.
 * @module scripts/gen-joint-filings
 */

import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

import { PERIODIC_REPORT, SubmissionTableReader } from '../src/services/edgar/filer-sic-codes.js';
import { confirmedLeads, publishedLeads, type Registrant } from './joint-filing-leads.js';

const userAgent = process.env.EDGAR_USER_AGENT;
if (!userAgent) throw new Error('Set EDGAR_USER_AGENT to an application name and contact email.');

const quarterlyFile = (url: string, accept: string) =>
  fetch(url, {
    headers: { 'User-Agent': userAgent, Accept: accept, 'Accept-Encoding': 'gzip, deflate' },
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });

interface Group {
  accessions: string[];
  filers: Registrant[];
  leads: (number | null)[];
}

const groups = new Map<string, Group>();
const parties = new Set<number>();
const filedAlone: { accn: string; filer: Registrant }[] = [];
let newestYear = 0;

function add(filers: Registrant[], accn: string, lead?: number): void {
  const key = JSON.stringify(filers);
  const group: Group = groups.get(key) ?? { filers, accessions: [], leads: [] };
  group.accessions.push(accn);
  group.leads.push(lead ?? null);
  groups.set(key, group);
}

/** Filings made during q generally report balances at the preceding quarter's close. */
async function assetRows(q: number) {
  const period = `CY${Math.floor((q - 1) / 4)}Q${((q - 1) % 4) + 1}I`;
  const url = `https://data.sec.gov/api/xbrl/frames/us-gaap/Assets/USD/${period}.json`;
  await sleep(550);
  const response = await quarterlyFile(url, 'application/json');
  if (response.status === 404) {
    await response.body?.cancel();
    return [];
  }
  if (!response.ok) throw new Error(`HTTP ${response.status} reading ${url}`);
  const row = z.object({ accn: z.string(), cik: z.number(), entityName: z.string() });
  return z.object({ ccp: z.literal(period), data: z.array(row) }).parse(await response.json()).data;
}

/** Only the latest closed quarter can still be waiting for SEC's quarterly publication. */
async function submissions(q: number): Promise<string | undefined> {
  const label = `${Math.floor(q / 4)}q${(q % 4) + 1}`;
  const url = `https://www.sec.gov/files/dera/data/financial-statement-data-sets/${label}.zip`;
  await sleep(550);
  const response = await quarterlyFile(url, 'application/zip');
  if (response.status === 404 && q === last - 1) {
    await response.body?.cancel();
    return;
  }
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} reading ${url}`);
  const reader = new SubmissionTableReader();
  for await (const chunk of response.body) {
    if (reader.push(chunk)) break;
  }
  return reader.text();
}

/** The two-digit year in an accession number. */
const filingYear = (accn: string) => Number(accn.slice(11, 13));

const now = new Date();
const last = now.getUTCFullYear() * 4 + Math.floor(now.getUTCMonth() / 3);
let latest = new Map<string, number | undefined>();
for (let q = 2009 * 4; q <= last; q++) {
  const quarter = `${Math.floor(q / 4)}/QTR${(q % 4) + 1}`;
  const url = `https://www.sec.gov/Archives/edgar/full-index/${quarter}/xbrl.idx`;
  const response = await quarterlyFile(url, 'text/plain');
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

  for (const filers of filings.values()) filers.sort((a, b) => a.cik - b.cik);
  const table = q === last ? undefined : await submissions(q);
  const published = table === undefined ? undefined : publishedLeads(table, filings);
  if (published) latest = published.groups;
  const leads = published?.leads ?? confirmedLeads(await assetRows(q), filings, latest);
  for (const [accn, filers] of filings) {
    const [filer, ...others] = filers;
    if (!filer) continue;
    if (!others.length) {
      filedAlone.push({ accn, filer });
      continue;
    }
    add(filers, accn, leads.get(accn));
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
// Store a shared lead once. Where it varied, or some reports have none, keep the exact evidence.
const index = [...groups.values()].map(({ filers, accessions, leads }) => {
  const lead = new Set(leads).size === 1 ? (leads[0] ?? undefined) : leads;
  return { filers, accessions, lead };
});
await writeFile(output, `${JSON.stringify(index)}\n`);
