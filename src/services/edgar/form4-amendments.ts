/**
 * @fileoverview Pairs each Form 4/A an insider scan read with the Form 4 it amends, and picks
 * the rows of that Form 4 the amendment restates, so a restated trade is counted once (#267).
 * A 4/A states the EDGAR filing date of the filing it amends (`dateOfOriginalSubmission`); it
 * may restate every row of that filing or only some, may correct a row's own date, code, or
 * title, and may add a trade the filing left out, so rows are matched one at a time (`matchRows`)
 * and every case no rule settles is reported, never guessed.
 * @module services/edgar/form4-amendments
 */

import type { InsiderTransaction, ParsedForm4 } from './ownership-parser.js';
import { sameShares } from './repeated-trades.js';

/** What pairing reads of a transaction row. */
export type AmendableRow = Pick<
  InsiderTransaction,
  | 'is_derivative'
  | 'price_per_share'
  | 'security_title'
  | 'shares_owned_after'
  | 'shares_traded'
  | 'transaction_code'
  | 'transaction_date'
>;

/** A Form 4 or 4/A an insider scan read, as far as pairing reads it. */
export interface ScannedForm4<Row extends AmendableRow = InsiderTransaction> {
  accession: string;
  filingDate: string;
  form: '4' | '4/A';
  parsed: Pick<ParsedForm4, 'date_of_original_submission' | 'issuer_cik' | 'period_of_report'> & {
    reporting_owners: ReadonlyArray<{ cik: string }>;
    transactions: readonly Row[];
  };
}

/** A 4/A paired with the one Form 4 it amends. */
export interface AmendmentPair<Row extends AmendableRow = InsiderTransaction>
  extends RowMatch<Row> {
  amendment: string;
  original: string;
}

/** What a 4/A does to the rows of the Form 4 it amends. */
interface RowMatch<Row extends AmendableRow> {
  /** The rows of the original the 4/A restates, which it supersedes. */
  restated: ReadonlySet<Row>;
  /** The 4/A restates a key several rows of the original share, and share count and price don't settle all of them. */
  sharedKey: boolean;
  /** The 4/A holds a row no row of the original accounts for: a trade it adds, or one it corrects past recognition. */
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
export interface Form4Amendments<Row extends AmendableRow = InsiderTransaction> {
  /** Form 4s two or more 4/As amend: no rule orders the corrections, so none of their rows is marked. */
  contested: Array<{ amendments: string[]; original: string }>;
  /** One pair per Form 4 a single 4/A amends, newest 4/A first. */
  pairs: AmendmentPair<Row>[];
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

/** A row's share count without its A/D sign, which turns when a 4/A corrects a sale to a purchase. */
const sharesKey = ({ shares_traded: shares }: AmendableRow) =>
  shares ? String(Math.abs(shares)) : undefined;

/** Share count and price; nothing when either is absent or zero, since an award's 0 says nothing of which award it is. */
const tradeKey = (row: AmendableRow) => {
  const shares = sharesKey(row);
  return shares && row.price_per_share ? `${shares}@${row.price_per_share}` : undefined;
};

/**
 * What a row keeps when its 4/A corrects one of its date, title, or code: the other two, its share
 * count, and its price. All of them, because an exercise and the sale of its shares have one date and
 * size, and trades a 4/A adds beside the original often have its price or its date.
 */
const CORRECTIONS = (['transaction_date', 'security_title', 'transaction_code'] as const).map(
  (corrected) => (row: AmendableRow) => {
    const trade = tradeKey(row);
    return trade && JSON.stringify([rowKey({ ...row, [corrected]: '' }), trade]);
  },
);

/**
 * Whether `next` is a further trade from the holding `row` left. A correction starts from the holding
 * `row` started from, or leaves the holding as it was, so it never does. A row without a size says
 * nothing: an original can leave it to a footnote, and a 4/A that cancels a trade gives 0.
 */
function follows(next: AmendableRow, row: AmendableRow): boolean {
  if (!row.shares_traded || !next.shares_traded) return false;
  if (row.shares_owned_after === undefined || next.shares_owned_after === undefined) return false;
  // The mirror keeps share counts without their sign, and the holdings of purchases and sales alone.
  const disposed = next.shares_traded < 0 || next.transaction_code === 'S';
  const change = Math.abs(next.shares_traded) * (disposed ? -1 : 1);
  return sameShares(next.shares_owned_after, row.shares_owned_after + change);
}

/**
 * Matches a 4/A's rows to those of the Form 4 it amends. A row alone under its key is restated by
 * whatever the 4/A holds under it, unless its share count differs and it `follows` that row. In nine
 * quarters of data 30 rows are kept for that, 12 of them beside a trade at the same price; most of
 * their 4/As say they report a trade left out. Rows sharing a key, as a sale filled at several prices
 * does, are told apart by share count, then by count and price. Any row of the 4/A still unspent
 * restates the row it repeats in all but the date, title, or code it corrects (`CORRECTIONS`).
 */
function matchRows<Row extends AmendableRow>(
  original: readonly Row[],
  amendment: readonly Row[],
): RowMatch<Row> {
  const held = Map.groupBy(original, rowKey);
  const filed = Map.groupBy(amendment, rowKey);
  const restated = new Set<Row>();
  /** Rows of the 4/A already matched to a row they restate. */
  const spent = new Set<Row>();
  /** Keys the original has one row under, to which the 4/A adds. */
  const addedTo = new Set<string>();
  /**
   * Marks the rows the 4/A's unspent `candidates` repeat by `trait`. Rows alike in it are marked
   * together or not at all: when the 4/A holds fewer of them, nothing says which it means.
   */
  const match = (
    rows: readonly Row[],
    candidates: readonly Row[],
    trait: (row: Row) => string | undefined,
  ) => {
    const unspent = Map.groupBy(
      candidates.filter((row) => !spent.has(row)),
      trait,
    );
    for (const [value, alike] of Map.groupBy(
      rows.filter((row) => !restated.has(row)),
      trait,
    )) {
      const repeats = value === undefined ? [] : (unspent.get(value) ?? []);
      if (repeats.length < alike.length) continue;
      for (const row of alike) restated.add(row);
      for (const row of repeats.slice(0, alike.length)) spent.add(row);
    }
  };

  for (const [key, rows] of held) {
    const candidates = filed.get(key);
    if (!candidates) continue;
    match(rows, candidates, sharesKey);
    const [only] = rows;
    if (rows.length > 1) {
      match(rows, candidates, tradeKey);
    } else if (only && !restated.has(only)) {
      if (candidates.some((row) => follows(row, only))) {
        addedTo.add(key);
        continue;
      }
      restated.add(only);
      for (const row of candidates) spent.add(row);
    }
  }
  for (const correction of CORRECTIONS) match(original, amendment, correction);

  const unsettled = (key: string) => filed.get(key)?.some((row) => !spent.has(row));
  return {
    restated,
    sharedKey: original.some((row) => {
      const key = rowKey(row);
      return !restated.has(row) && !addedTo.has(key) && unsettled(key);
    }),
    unmatched: [...filed.keys()].some(
      (key) => (!held.has(key) || addedTo.has(key)) && unsettled(key),
    ),
  };
}

/** The issuer and the set of reporting owners — what a 4/A shares with the Form 4 it amends. */
function filerKey(parsed: ScannedForm4<AmendableRow>['parsed']): string {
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
 * the one whose period of report matches, then the one sharing a row.
 */
export function pairAmendments<Row extends AmendableRow = InsiderTransaction>(
  filings: readonly ScannedForm4<Row>[],
): Form4Amendments<Row> {
  const originals = filings.filter((filing) => filing.form === '4');
  const amended = new Map<
    string,
    { original: ScannedForm4<Row>; amendments: ScannedForm4<Row>[] }
  >();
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

  const pairs: AmendmentPair<Row>[] = [];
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
    pairs.push({
      amendment: amendment.accession,
      original: original.accession,
      ...matchRows(original.parsed.transactions, amendment.parsed.transactions),
    });
  }

  return { pairs, contested, unpaired };
}
