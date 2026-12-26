/**
 * @fileoverview Corrects the leading ranks of a live annual net-income frame. SEC gives a
 * frame to the latest-filed fact, and since the pay-versus-performance rule that is often a
 * proxy statement, which repeats five years of net income and can state it in the wrong
 * scale or sign: SEC's CY2024 frame ranks The RealReal first with $134 billion, for a loss of
 * $134 million, and has FedEx at $4,092. The frames endpoint names no form. A row is
 * therefore compared with the filer's operating cash flow for the period, which its annual
 * report states and its proxy does not: the same accession means the annual report holds
 * both. Of 288 rows sampled at the two ends of three years, that cleared no proxy figure and
 * left all 138 to be read from the filer's own facts.
 * @module services/edgar/proxy-held-frames
 */

import { frameHolderFact } from './concept-series.js';
import type { CompanyConceptUnit, FrameEntry, FramesResponse } from './types.js';

/** The tags a proxy statement's pay-versus-performance table repeats net income under. */
export const PROXY_REPEATED_TAGS: ReadonlySet<string> = new Set(['NetIncomeLoss', 'ProfitLoss']);

/** A frame row. `frameVal` is SEC's value where the filer's own report has replaced it. */
export interface CheckedEntry extends FrameEntry {
  frameVal?: number;
}

/** A frame with its leading ranks corrected. */
export interface CheckedFrame {
  /** Every row, in ranking order. A trailing-twelve-month figure found among those read is gone. */
  ranked: CheckedEntry[];
  /** Rows within the ranks checked that could not be read, still at SEC's value. */
  unread: CheckedEntry[];
}

/** What {@link checkProxyHeldRows} reads. Each gives `undefined` when the read failed. */
export interface FrameCheckReads {
  /** The filer's facts under the frame's tag and unit. */
  facts: (cik: string) => Promise<readonly CompanyConceptUnit[] | undefined>;
  /** The operating cash flow frame of the same period. */
  operatingCashFlow: () => Promise<FramesResponse | null | undefined>;
}

/** How far below its filer's operating cash flow a value must be to look wrongly scaled. */
const UNDERSTATED_RATIO = 100;
/** How large that cash flow must be, beside the last rank checked, for the row to belong above it. */
const CONTENDER_SHARE = 0.2;

/**
 * Check ranks 1 to `through` of an annual frame against the filers' own annual reports, and
 * rank it again as values are replaced, until no row in those ranks is left to check. Rows
 * further down are read only where the filer's cash flow says the value may be understated,
 * so a large company filed in thousands is not lost. A failed read leaves SEC's value.
 */
export async function checkProxyHeldRows(
  { ccp, data }: FramesResponse,
  { descending, through }: { descending: boolean; through: number },
  { facts, operatingCashFlow }: FrameCheckReads,
): Promise<CheckedFrame> {
  const cashFlows = new Map((await operatingCashFlow())?.data.map((row) => [row.cik, row]));
  const rank = (rows: readonly CheckedEntry[]) =>
    rows.toSorted((a, b) => (descending ? b.val - a.val : a.val - b.val));

  const read = new Set<number>();
  const failed = new Set<number>();
  let ranked = rank(data);
  for (;;) {
    const cut = Math.abs(ranked.slice(0, through).at(-1)?.val ?? 0);
    const pending = ranked.filter((row, i) => {
      const cashFlow = cashFlows.get(row.cik);
      if (read.has(row.cik) || cashFlow?.accn === row.accn) return false;
      if (i < through) return true;
      const flow = Math.abs(cashFlow?.val ?? 0);
      return flow >= cut * CONTENDER_SHARE && Math.abs(row.val) * UNDERSTATED_RATIO < flow;
    });
    if (pending.length === 0) break;

    const checked = await Promise.all(
      pending.map(async (row): Promise<[number, CheckedEntry | undefined]> => {
        read.add(row.cik);
        const series = await facts(String(row.cik).padStart(10, '0'));
        const holder = series
          ?.filter(({ frame }) => frame === ccp)
          .reduce<CompanyConceptUnit | undefined>(
            (latest, fact) => (latest && latest.filed >= fact.filed ? latest : fact),
            undefined,
          );
        if (!series || !holder) {
          failed.add(row.cik);
          return [row.cik, row];
        }
        const own = frameHolderFact(holder, series);
        if (!own) return [row.cik, undefined];
        if (own.val === row.val) return [row.cik, row];
        return [row.cik, { ...row, accn: own.accn, end: own.end, frameVal: row.val, val: own.val }];
      }),
    );
    const answers = new Map(checked);
    ranked = rank(
      ranked.flatMap((row) => {
        if (!answers.has(row.cik)) return [row];
        const answer = answers.get(row.cik);
        return answer ? [answer] : [];
      }),
    );
  }
  return { ranked, unread: ranked.slice(0, through).filter(({ cik }) => failed.has(cik)) };
}
