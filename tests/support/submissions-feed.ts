/**
 * @fileoverview A SEC submissions response fixture shared by the tests that read a filer's
 * filing feed: rows of form, filing date, period, accession, and `isXBRL`, in the columnar
 * shape SEC serves.
 * @module tests/support/submissions-feed
 */

import type { SubmissionsResponse } from '@/services/edgar/types.js';

/** A submissions feed whose `recent` window holds rows of form, filing date, period, accession, and `isXBRL`. */
export function feed(
  rows: ReadonlyArray<
    readonly [form: string, filed: string, period: string, accn: string, xbrl: 0 | 1]
  >,
): SubmissionsResponse {
  return {
    cik: '0000000001',
    entityType: 'operating',
    exchanges: [],
    filings: {
      recent: {
        accessionNumber: rows.map((r) => r[3]),
        filingDate: rows.map((r) => r[1]),
        form: rows.map((r) => r[0]),
        isXBRL: rows.map((r) => r[4]),
        primaryDocDescription: rows.map(() => ''),
        primaryDocument: rows.map(() => ''),
        reportDate: rows.map((r) => r[2]),
      },
      files: [],
    },
    fiscalYearEnd: '1231',
    name: 'FILER',
    sic: '',
    sicDescription: '',
    tickers: [],
  };
}
