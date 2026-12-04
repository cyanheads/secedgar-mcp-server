/**
 * @fileoverview Pairs each Form 4/A an insider scan read with the Form 4 it amends, and picks
 * the rows of that Form 4 the amendment restates, so a restated trade is counted once (#267).
 * A 4/A states the EDGAR filing date of the filing it amends (`dateOfOriginalSubmission`); it
 * may restate every row of that filing or only some, and may correct a row's own date or code,
 * so rows are matched one at a time and every case no rule settles is reported, never guessed.
 * @module services/edgar/form4-amendments
 */

import type { InsiderTransaction, ParsedForm4 } from './ownership-parser.js';

/** A Form 4 or 4/A an insider scan read. */
export interface ScannedForm4 {
  accession: string;
  filingDate: string;
  form: '4' | '4/A';
  parsed: ParsedForm4;
}

/** A 4/A paired with the one Form 4 it amends. */
export interface AmendmentPair {
  amendment: string;
  original: string;
  /** Row keys (`rowKey`) the 4/A restates that one row of the original holds alone: those rows are superseded. */
  restated: ReadonlySet<string>;
  /** The 4/A restates a key several rows of the original share, so those rows stay as they are. */
  sharedKey: boolean;
  /** The 4/A holds a row matching no row of the original — a corrected date or code. */
  unmatched: boolean;
}

/**
 * A 4/A no Form 4 the scan read is singled out for. `no_date`: it states no original filing
 * date. `none`: no Form 4 read from the date it states (`amendsDate`) has its issuer and
 * reporting owners. `several`: more than one does, and neither the period of report nor a
 * shared row singles one out.
 */
export type UnpairedAmendment = { amendment: string; filingDate: string } & (
  | { reason: 'no_date' }
  | { reason: 'none' | 'several'; amendsDate: string }
);

/** How the 4/As of one scan relate to its Form 4s. */
export interface Form4Amendments {
  /** Form 4s two or more 4/As amend: no rule orders the corrections, so none of their rows is marked. */
  contested: Array<{ amendments: string[]; original: string }>;
  /** One pair per Form 4 a single 4/A amends, newest 4/A first. */
  pairs: AmendmentPair[];
  unpaired: UnpairedAmendment[];
}

/** What identifies a transaction across a Form 4 and its 4/A: derivative table, security, date, and code. */
export function rowKey(
  tx: Pick<
    InsiderTransaction,
    'is_derivative' | 'security_title' | 'transaction_code' | 'transaction_date'
  >,
): string {
  return JSON.stringify([
    tx.is_derivative,
    tx.security_title,
    tx.transaction_date ?? null,
    tx.transaction_code,
  ]);
}

const bareCik = (cik: string) => cik.replace(/^0+/, '');

/** The issuer and the set of reporting owners — what a 4/A shares with the Form 4 it amends. */
function filerKey(parsed: ParsedForm4): string {
  const owners = [...new Set(parsed.reporting_owners.map((owner) => bareCik(owner.cik)))].sort();
  return JSON.stringify([bareCik(parsed.issuer_cik), owners]);
}

/** Narrows `candidates` by each test in turn, skipping a test that would keep none; the one left, if one is. */
function singleOut<T>(candidates: T[], tests: Array<(candidate: T) => boolean>): T | undefined {
  let left = candidates;
  for (const test of tests) {
    if (left.length === 1) break;
    const kept = left.filter(test);
    if (kept.length > 0) left = kept;
  }
  return left.length === 1 ? left[0] : undefined;
}

/**
 * Pairs every 4/A in `filings` (scan order, newest first) with the Form 4 among them that has
 * its issuer, its set of reporting-owner CIKs, and the filing date it states; among several,
 * the one whose period of report matches, then the one sharing a row. A pair's `restated`
 * names the rows it supersedes: a key the 4/A holds that exactly one row of the original holds.
 */
export function pairAmendments(filings: readonly ScannedForm4[]): Form4Amendments {
  const originals = filings.filter((filing) => filing.form === '4');
  const amended = new Map<string, { original: ScannedForm4; amendments: ScannedForm4[] }>();
  const unpaired: UnpairedAmendment[] = [];

  for (const amendment of filings) {
    if (amendment.form !== '4/A') continue;
    const amendsDate = amendment.parsed.date_of_original_submission;
    const facts = { amendment: amendment.accession, filingDate: amendment.filingDate };
    if (!amendsDate) {
      unpaired.push({ ...facts, reason: 'no_date' });
      continue;
    }
    const filer = filerKey(amendment.parsed);
    const candidates = originals.filter(
      (filing) => filing.filingDate === amendsDate && filerKey(filing.parsed) === filer,
    );
    const keys = new Set(amendment.parsed.transactions.map(rowKey));
    const original = singleOut(candidates, [
      (filing) => filing.parsed.period_of_report === amendment.parsed.period_of_report,
      (filing) => filing.parsed.transactions.some((tx) => keys.has(rowKey(tx))),
    ]);
    if (!original) {
      unpaired.push({ ...facts, amendsDate, reason: candidates.length === 0 ? 'none' : 'several' });
      continue;
    }
    const entry = amended.get(original.accession);
    if (entry) entry.amendments.push(amendment);
    else amended.set(original.accession, { original, amendments: [amendment] });
  }

  const pairs: AmendmentPair[] = [];
  const contested: Form4Amendments['contested'] = [];
  for (const { original, amendments } of amended.values()) {
    const [amendment] = amendments;
    if (!amendment || amendments.length > 1) {
      contested.push({
        original: original.accession,
        amendments: amendments.map((filing) => filing.accession),
      });
      continue;
    }
    const held = new Map<string, number>();
    for (const tx of original.parsed.transactions) {
      const key = rowKey(tx);
      held.set(key, (held.get(key) ?? 0) + 1);
    }
    const restates = [...new Set(amendment.parsed.transactions.map(rowKey))];
    pairs.push({
      amendment: amendment.accession,
      original: original.accession,
      restated: new Set(restates.filter((key) => held.get(key) === 1)),
      sharedKey: restates.some((key) => (held.get(key) ?? 0) > 1),
      unmatched: restates.some((key) => !held.has(key)),
    });
  }

  return { pairs, contested, unpaired };
}
