/**
 * @fileoverview Builds a Form 13F data-set zip from filings written as objects, with the tables
 * and columns SEC's own have, for tests of the mirror's 13F layer.
 * @module tests/support/thirteen-f-set
 */

import { type PostedFile, tsv, zipOf } from './sec-data-sets.js';

/** One information table row. `value` is as filed. */
export interface SetRow {
  amount: number | string;
  cusip: string;
  putCall?: 'Put' | 'Call';
  title?: string;
  type?: 'SH' | 'PRN';
  value: number | string;
}

/** One 13F-HR or 13F-HR/A. `type` is an amendment's; dates are ISO. */
export interface SetFiling {
  accession: string;
  cik: string;
  filed: string;
  form?: string;
  name?: string;
  period: string;
  rows: SetRow[];
  type?: 'RESTATEMENT' | 'NEW HOLDINGS' | '';
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** `2026-11-16` as SEC's tables write it, `16-NOV-2026`. */
const setDate = (iso: string) =>
  `${iso.slice(8)}-${MONTHS[Number(iso.slice(5, 7)) - 1]}-${iso.slice(0, 4)}`;

/** The three tables the mirror reads, in SEC's column order, beside one it ignores. */
export function thirteenFTables(filings: readonly SetFiling[]): Record<string, string> {
  const formOf = (f: SetFiling) => f.form ?? (f.type === undefined ? '13F-HR' : '13F-HR/A');
  return {
    'INFOTABLE.tsv': tsv(
      [
        'ACCESSION_NUMBER',
        'INFOTABLE_SK',
        'NAMEOFISSUER',
        'TITLEOFCLASS',
        'CUSIP',
        'FIGI',
        'VALUE',
        'SSHPRNAMT',
        'SSHPRNAMTTYPE',
        'PUTCALL',
      ],
      filings.flatMap((f) =>
        f.rows.map((r, i) => [
          f.accession,
          i,
          `ISSUER ${r.cusip}`,
          r.title ?? 'COM',
          r.cusip,
          '',
          r.value,
          r.amount,
          r.type ?? 'SH',
          r.putCall ?? '',
        ]),
      ),
    ),
    'SUMMARYPAGE.tsv': tsv(['ACCESSION_NUMBER'], []),
    'SUBMISSION.tsv': tsv(
      ['ACCESSION_NUMBER', 'FILING_DATE', 'SUBMISSIONTYPE', 'CIK', 'PERIODOFREPORT'],
      filings.map((f) => [f.accession, setDate(f.filed), formOf(f), f.cik, setDate(f.period)]),
    ),
    'COVERPAGE.tsv': tsv(
      ['ACCESSION_NUMBER', 'AMENDMENTTYPE', 'FILINGMANAGER_NAME'],
      filings.map((f) => [f.accession, f.type ?? '', f.name ?? `MANAGER ${f.cik}`]),
    ),
  };
}

/** A posted 13F data set holding `filings`. */
export const thirteenFSet = (
  filings: readonly SetFiling[],
  lastModified = 'Mon, 14 Dec 2026 18:37:12 GMT',
): PostedFile => ({ lastModified, zip: zipOf(thirteenFTables(filings)) });

/** The names SEC gives the files, by the quarter end each one's deadline covers. */
export const SET_NAMES = {
  '2025-03-31': '01mar2025-31may2025_form13f.zip',
  '2025-06-30': '01jun2025-31aug2025_form13f.zip',
  '2025-09-30': '01sep2025-30nov2025_form13f.zip',
  '2025-12-31': '01dec2025-28feb2026_form13f.zip',
  '2026-03-31': '01mar2026-31may2026_form13f.zip',
  '2026-06-30': '01jun2026-31aug2026_form13f.zip',
  '2026-09-30': '01sep2026-30nov2026_form13f.zip',
} as const;
