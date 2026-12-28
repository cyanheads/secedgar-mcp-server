/**
 * @fileoverview The ticker of each position the holdings tools return (#373), and the notice for
 * the positions without one. The files are a side read begun beside the filing's own, so a tool
 * waits only for what is left of it, and answers in full when none can be read.
 * @module mcp-server/tools/position-tickers
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { CallScope } from '@/services/edgar/call-scope.js';
import type { CusipTickers, SecurityIds } from '@/services/edgar/cusip-tickers.js';
import type { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { type FailsFileState, fileReadFailed } from '@/services/edgar/fails-to-deliver.js';
import { AND } from '@/services/edgar/fiscal-periods.js';

/** The output field, beside a position's `cusip`. */
export const tickerField = z
  .string()
  .optional()
  .describe(
    "Ticker the CUSIP had in SEC's fails-to-deliver files up to the report date; absent if they give none. An old one may be another company's today. secedgar_fetch_frames lists one ticker per company (GOOGL, not GOOG).",
  );

/** A read of a period's tickers under way. */
export interface TickerRead {
  /**
   * `rows` with each one's `ticker`, and the notice for those left without, `undefined` when every
   * one has a ticker. `noun` is what the notice calls a row. Rejects with the caller's cancel.
   */
  applyTo<T extends SecurityIds>(
    rows: readonly T[],
    noun: string,
  ): Promise<{ notice: string | undefined; rows: Array<T & { ticker?: string }> }>;
}

/**
 * Begin reading the tickers CUSIPs had at `date` (YYYY-MM-DD), a report's period end. A report
 * that states none has no files to be read from.
 */
export function readTickers(
  api: ReturnType<typeof getEdgarApiService>,
  date: string | undefined,
  scope: CallScope,
): TickerRead {
  if (date === undefined) {
    return {
      applyTo: async (rows, noun) => ({
        notice:
          rows.length > 0
            ? `No ticker is given for any of the ${rows.length} ${noun}, because the report states no period to look them up for.`
            : undefined,
        rows: [...rows],
      }),
    };
  }
  // Settled either way, so a call that fails before it asks leaves no rejection unheard.
  const read = Promise.allSettled([api.getCusipTickers(date, scope)]);
  return {
    async applyTo(rows, noun) {
      if (rows.length === 0) return { notice: undefined, rows: [] };
      const [outcome] = await read;
      if (outcome.status === 'rejected') throw outcome.reason;
      const tickers = outcome.value;
      const named = rows.map((row) => {
        const ticker = tickers.tickerOf(row);
        return ticker === undefined ? row : { ...row, ticker };
      });
      const without = named.filter((row) => !('ticker' in row)).length;
      return { notice: tickerNotice(tickers, without, rows.length, noun), rows: named };
    },
  };
}

const HALVES = ['first', 'second'];

/** Names each matching file by half and month, e.g. `the second half of 2026-12`. */
function halvesIn({ months }: CusipTickers, matches: (state: FailsFileState) => boolean): string[] {
  return months.flatMap(({ files, month }) =>
    files.flatMap((state, i) => (matches(state) ? [`the ${HALVES[i]} half of ${month}`] : [])),
  );
}

/** What a holdings answer says of the `without` of its `total` rows that have no ticker. */
function tickerNotice(
  tickers: CusipTickers,
  without: number,
  total: number,
  noun: string,
): string | undefined {
  if (without === 0) return;
  const { months } = tickers;
  const files = `SEC's fails-to-deliver files for ${months[0]?.month} to ${months.at(-1)?.month}, which pair CUSIPs with symbols`;
  const failed = halvesIn(tickers, fileReadFailed);
  const pending = halvesIn(tickers, (state) => state === 'absent');
  const read = halvesIn(tickers, (state) => state === 'read');
  if (read.length === 0 && failed.length > 0) {
    return `No ticker is given for any of the ${total} ${noun}, because ${files}, could not be read. Repeat the call in a minute to try again.`;
  }
  return [
    `${without} of the ${total} ${noun} ${without === 1 ? 'has' : 'have'} no ticker: ${files}, give none for ${without === 1 ? 'it' : 'them'}.`,
    failed.length > 0 &&
      `More may have one, because the ${failed.length === 1 ? 'file' : 'files'} for ${AND.format(failed)} could not be read; repeat the call in a minute to try again.`,
    pending.length > 0 &&
      `SEC has not posted the ${pending.length === 1 ? 'file' : 'files'} for ${AND.format(pending)} yet, so more may have one later.`,
  ]
    .filter(Boolean)
    .join(' ');
}
