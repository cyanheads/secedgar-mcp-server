/**
 * @fileoverview Tesla's `NetCashProvidedByUsedInOperatingActivities` (USD) facts since 2024 as
 * companyfacts serves them, for the tests that read year-to-date and quarterly series: each
 * calendar Q1 framed on the next year's comparative, the six- and nine-month year-to-date
 * facts unframed and (for 2024 and 2025) filed twice, the original 10-Q and the next year's
 * comparative.
 * @module tests/support/tsla-ocf-facts
 */

import type { CompanyConceptUnit } from '@/services/edgar/types.js';

/** A periodic report: the source-filing fields every fact it carries repeats. */
type Report = Pick<CompanyConceptUnit, 'accn' | 'filed' | 'form' | 'fp' | 'fy'>;

const report = (form: string, fy: number, fp: string, filed: string, accn: string): Report => ({
  form,
  fy,
  fp,
  filed,
  accn,
});

/** Tesla's 10-Qs and 10-Ks since 2024, by fiscal year and period. */
export const TSLA = {
  fy24q1: report('10-Q', 2024, 'Q1', '2024-04-24', '0001628280-24-017503'),
  fy24q2: report('10-Q', 2024, 'Q2', '2024-07-24', '0001628280-24-032662'),
  fy24q3: report('10-Q', 2024, 'Q3', '2024-10-24', '0001628280-24-043486'),
  fy24k: report('10-K', 2024, 'FY', '2025-01-30', '0001628280-25-003063'),
  fy25q1: report('10-Q', 2025, 'Q1', '2025-04-23', '0001628280-25-018911'),
  fy25q2: report('10-Q', 2025, 'Q2', '2025-07-24', '0001628280-25-035806'),
  fy25q3: report('10-Q', 2025, 'Q3', '2025-10-23', '0001628280-25-045968'),
  fy25k: report('10-K', 2025, 'FY', '2026-01-29', '0001628280-26-003952'),
  fy26q1: report('10-Q', 2026, 'Q1', '2026-04-23', '0001628280-26-026673'),
  fy26q2: report('10-Q', 2026, 'Q2', '2026-07-23', '0001628280-26-049270'),
  fy26q3: report('10-Q', 2026, 'Q3', '2026-10-22', '0001628280-26-066775'),
};

export type FactRow = readonly [
  start: string,
  end: string,
  val: number,
  report: Report,
  frame?: string,
];

const TSLA_OCF_ROWS: readonly FactRow[] = [
  ['2024-01-01', '2024-03-31', 242e6, TSLA.fy24q1],
  ['2024-01-01', '2024-03-31', 242e6, TSLA.fy25q1, 'CY2024Q1'],
  ['2024-01-01', '2024-06-30', 3_854e6, TSLA.fy24q2],
  ['2024-01-01', '2024-06-30', 3_854e6, TSLA.fy25q2],
  ['2024-01-01', '2024-09-30', 10_109e6, TSLA.fy24q3],
  ['2024-01-01', '2024-09-30', 10_109e6, TSLA.fy25q3],
  ['2024-01-01', '2024-12-31', 14_923e6, TSLA.fy24k],
  ['2024-01-01', '2024-12-31', 14_923e6, TSLA.fy25k, 'CY2024'],
  ['2025-01-01', '2025-03-31', 2_156e6, TSLA.fy25q1],
  ['2025-01-01', '2025-03-31', 2_156e6, TSLA.fy26q1, 'CY2025Q1'],
  ['2025-01-01', '2025-06-30', 4_696e6, TSLA.fy25q2],
  ['2025-01-01', '2025-06-30', 4_696e6, TSLA.fy26q2],
  ['2025-01-01', '2025-09-30', 10_934e6, TSLA.fy25q3],
  ['2025-01-01', '2025-09-30', 10_934e6, TSLA.fy26q3],
  ['2025-01-01', '2025-12-31', 14_747e6, TSLA.fy25k, 'CY2025'],
  ['2026-01-01', '2026-03-31', 3_937e6, TSLA.fy26q1, 'CY2026Q1'],
  ['2026-01-01', '2026-06-30', 8_634e6, TSLA.fy26q2],
  ['2026-01-01', '2026-09-30', 14_897e6, TSLA.fy26q3],
];

/** One companyfacts fact from a {@link FactRow}. */
export const fact = ([start, end, val, filing, frame]: FactRow): CompanyConceptUnit => ({
  start,
  end,
  val,
  ...filing,
  ...(frame ? { frame } : {}),
});

export const TSLA_OCF_FACTS = TSLA_OCF_ROWS.map(fact);
