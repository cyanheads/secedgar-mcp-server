/**
 * @fileoverview Rank issuers across the market by how many of their insiders bought or sold in the
 * open market over a period. Reads the mirror's insider layer and sends nothing to SEC, so
 * `definitions/index.ts` registers it disabled where the mirror is off.
 * @module mcp-server/tools/definitions/screen-insider-trades
 */

import { setImmediate as nextTurn } from 'node:timers/promises';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { addDays } from '@/mcp-server/tools/calendar-quarter.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import {
  dateWindowCheck,
  describeWindow,
  filingDateField,
} from '@/mcp-server/tools/filing-dates.js';
import { formatUsd, groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import {
  type CountedTrade,
  type InsiderScreen,
  type ScreenedIssuer,
  screenInsiderTrades,
} from '@/services/edgar/insider-screen.js';
import type { InsiderCoverage, InsiderTradeSource } from '@/services/edgar/insider-trade.js';
import { getEdgarMirror } from '@/services/edgar/mirror/index.js';

/** The SEC transaction code each `transaction_type` reads. */
const CODES = { purchase: 'P', sale: 'S' } as const;
type TransactionType = keyof typeof CODES;

/** Days a call covers when it gives no start. */
const DEFAULT_WINDOW_DAYS = 30;

/** Most days one call covers: a year, leap day included. */
const LONGEST_WINDOW_DAYS = 366;

/** Issuers the inline list holds at most; `limit` clamps here. */
const ISSUER_CAP = 100;

/** `limit`: the inline list holds at most 100 issuers. */
const issuersLimit = limitClamp({
  tool: 'secedgar_screen_insider_trades',
  field: 'limit',
  min: 1,
  cap: ISSUER_CAP,
  bound: 1000,
  shape: (n) => n.default(20),
  description: 'Issuers to return, those with the most insiders first. Default 20.',
});

/** Trade dates, YYYY-MM-DD, all inclusive. */
interface TradeWindow {
  from: string;
  /** `to`, or the last filing date stored when `to` is past it. */
  lastStored: string;
  to: string;
}

/** `3 sales`, `1 sale`. */
const count = (n: number, noun: string) => `${groupedDigits(n)} ${noun}${n === 1 ? '' : 's'}`;

/** The last weekday before a YYYY-MM-DD date. */
function weekdayBefore(date: string): string {
  const day = addDays(date, -1);
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6 ? weekdayBefore(day) : day;
}

/**
 * The window a call means. A missing end is the last filing date stored; a missing start is 30 days
 * back from the end, or the first filing date stored when that is later.
 */
function tradeWindow(
  tradedAfter: string | undefined,
  tradedBefore: string | undefined,
  { filedFrom, filedThrough }: InsiderCoverage,
): TradeWindow {
  const to = tradedBefore ?? filedThrough;
  const lastStored = to > filedThrough ? filedThrough : to;
  const start = addDays(lastStored, 1 - DEFAULT_WINDOW_DAYS);
  return { from: tradedAfter ?? (start > filedFrom ? start : filedFrom), lastStored, to };
}

/** What of the window the stored filings don't hold; each sentence can hold with the others. */
function coverageSentences(window: TradeWindow, coverage: InsiderCoverage): string[] {
  const { filedFrom, filedThrough, unread } = coverage;
  // A filing is due by the end of the second business day after the trade.
  const notDueSince = weekdayBefore(filedThrough);
  const sentences: string[] = [];
  if (window.from < filedFrom) {
    sentences.push(
      `The Form 4s stored were filed from ${filedFrom} on, so most trades before that date are missing.`,
    );
  }
  if (window.to > filedThrough) {
    sentences.push(
      `The window runs past ${filedThrough}, the last filing date stored, so later trades are missing.`,
    );
  }
  if (window.to >= notDueSince) {
    sentences.push(
      `A Form 4 is due two business days after its trade, so many trades since ${notDueSince} were not filed by ${filedThrough}.`,
    );
  }
  if (unread > 0) {
    sentences.push(
      `${count(unread, 'Form 4')} filed by ${filedThrough} could not be read yet, so any trades there are missing.`,
    );
  }
  return sentences;
}

/** The trades and issuers the filings or `min_value_usd` keep out of the ranking. */
function leftOutSentences(
  { unsized, unvalued }: InsiderScreen,
  type: TransactionType,
  minInsiders: number,
): string[] {
  const sentences: string[] = [];
  if (unvalued > 0) {
    sentences.push(
      `min_value_usd left out ${count(unvalued, 'issuer')} with ${minInsiders} or more insiders and no value_usd, since a trade there has no usable price.`,
    );
  }
  if (unsized.length > 0) {
    const trades = unsized.reduce((sum, issuer) => sum + issuer.trades, 0);
    const names = unsized.map(
      (issuer) => `${escapeMarkdownInline(issuer.issuerName)} (${issuer.trades})`,
    );
    sentences.push(
      `No figure includes ${count(trades, type)} filed without a number of shares, which most of those Form 4s give in a footnote: ${names.join('; ')}. Read them with secedgar_get_insider_transactions.`,
    );
  }
  return sentences;
}

/** Why no issuer is listed, and the input that would list some. */
function emptySentence(
  screen: InsiderScreen,
  window: TradeWindow,
  type: TransactionType,
  minInsiders: number,
): string {
  const dates = `between ${window.from} and ${window.to}`;
  if (screen.mostInsiders === 0) {
    return `No open-market ${type} by an officer or director is stored for trade dates ${dates}.`;
  }
  if (screen.mostInsiders < minInsiders) {
    return `No issuer had ${minInsiders} or more insiders with an open-market ${type} ${dates}. The most any had is ${screen.mostInsiders}: pass min_insiders=${screen.mostInsiders} to list ${screen.mostInsiders === 1 ? 'every issuer with one' : 'those'}.`;
  }
  return `No issuer with ${count(minInsiders, 'insider')} or more reached min_value_usd in open-market ${type}s ${dates}. Lower min_value_usd or leave it out.`;
}

/** One staged row, under the column names of `secedgar_get_insider_transactions`. */
function stagedRow({ insiderCik, trade }: CountedTrade, type: TransactionType) {
  const [first, ...others] = trade.owners;
  return {
    issuer_cik: trade.issuerCik,
    issuer_ticker: trade.issuerTicker ?? null,
    issuer_name: trade.issuerName,
    insider_cik: insiderCik,
    reporting_person: first?.name ?? null,
    reporting_person_cik: first?.cik ?? null,
    relationship: first?.relationship ?? null,
    joint_filers:
      others
        .map(({ cik, name, relationship }) => `${name} (CIK ${cik}, ${relationship})`)
        .join('; ') || null,
    security_title: trade.title,
    transaction_date: trade.traded,
    filing_date: trade.filed,
    transaction_code: trade.code,
    transaction_type: type,
    shares_traded: trade.shares,
    price_per_share: trade.price ?? null,
    unpriced: trade.unpriced ?? null,
    shares_owned_after: trade.sharesAfter ?? null,
    ownership_type: trade.indirect ? 'indirect' : 'direct',
    ownership_nature: trade.nature ?? null,
    accession_number: trade.accession,
    form: trade.form,
  };
}

/** Every column of {@link stagedRow} but these holds text. */
const NUMERIC_COLUMNS: ReadonlySet<string> = new Set([
  'price_per_share',
  'shares_owned_after',
  'shares_traded',
]);

/** Issuers' rows built before the event loop gets a turn, counted in trades. */
const TRADES_PER_TURN = 2_000;

/** Every trade counted at the issuers found. A year of sales is 90,000 rows, so it is built in turns. */
async function stagedRows(ranked: readonly ScreenedIssuer[], type: TransactionType) {
  const rows: ReturnType<typeof stagedRow>[] = [];
  let atTurn = 0;
  for (const { counted } of ranked) {
    for (const trade of counted) rows.push(stagedRow(trade, type));
    if (rows.length - atTurn < TRADES_PER_TURN) continue;
    atTurn = rows.length;
    await nextTurn();
  }
  return rows;
}

export const screenInsiderTradesTool = tool('secedgar_screen_insider_trades', {
  title: 'Screen Insider Trades',
  description:
    'Rank companies across the whole market by how many of their insiders (officers and directors) bought, or sold, in the open market over a period. Answers "where are several insiders buying?"; for one company or one insider, use secedgar_get_insider_transactions. Counts code P or S rows of Form 4s by trade date, never derivatives: people on one joint filing are one insider, a trade matched across Form 4s counts once, and filings by 10% owners alone are left out. Reads a stored copy of SEC\'s insider data, current through filed_through. When a canvas is available, the trades counted for every issuer found are materialized as df_<id> — inspect it with secedgar_dataframe_describe, then query it with secedgar_dataframe_query.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  errors: [
    {
      reason: 'insider_data_not_loaded',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "This server's store of insider trades has not been loaded yet",
      recovery:
        'Read one company at a time with secedgar_get_insider_transactions, which asks SEC directly. The server operator loads the store by running mirror:init insiders.',
    },
    {
      reason: 'window_not_covered',
      code: JsonRpcErrorCode.NotFound,
      when: 'The whole window lies before the first or after the last filing date stored',
      recovery:
        'Pass dates inside the filing dates the error names, or leave both out for the last 30 days stored.',
    },
    {
      reason: 'window_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The window spans more than 366 days up to the last filing date stored',
      recovery: 'Pass traded_after and traded_before at most 366 days apart, as the error shows.',
    },
  ],

  input: z
    .object({
      traded_after: filingDateField(
        'Only count trades made on or after this date (YYYY-MM-DD). Alone, reads on to the last date stored. Without either bound, the last 30 days stored. A window spans at most 366 days.',
      ),
      traded_before: filingDateField(
        'Only count trades made on or before this date (YYYY-MM-DD). Alone, reads the 30 days that end with it.',
      ),
      transaction_type: z
        .enum(['purchase', 'sale'])
        .default('purchase')
        .describe('Open-market or private purchases (code P, the default) or sales (code S).'),
      min_insiders: z
        .number()
        .int()
        .min(1)
        .default(3)
        .describe('Fewest insiders an issuer needs. Default 3; 1 lists every issuer with a trade.'),
      min_value_usd: z
        .number()
        .min(0)
        .optional()
        .describe(
          'Least value_usd an issuer needs. Leaves out issuers that have none; the notice counts them.',
        ),
      limit: issuersLimit.schema(true),
    })
    .superRefine(dateWindowCheck('traded_after', 'traded_before')),
  // Other tools' spellings of a date window.
  inputAliases: {
    start_date: 'traded_after',
    date_from: 'traded_after',
    end_date: 'traded_before',
    date_to: 'traded_before',
  },

  output: z.object({
    transaction_type: z.enum(['purchase', 'sale']).describe('Side screened.'),
    traded_after: z.string().describe('First trade date of the window applied (YYYY-MM-DD).'),
    traded_before: z.string().describe('Last trade date of the window applied (YYYY-MM-DD).'),
    filed_through: z.string().describe('Last filing date stored (YYYY-MM-DD).'),
    total_issuers: z.number().describe('Issuers that meet the filters, before limit.'),
    issuers: z
      .array(
        z
          .object({
            issuer_name: z.string().describe('Name on its latest Form 4 in the window.'),
            issuer_cik: z.string().describe('CIK, zero-padded to 10 digits.'),
            issuer_ticker: z
              .string()
              .optional()
              .describe('Ticker as its Form 4s give it. Absent when they give none.'),
            insiders: z
              .number()
              .describe(
                'Distinct officers and directors trading. Owners of one Form 4, or of Form 4s matched as one trade, count as one.',
              ),
            trades: z
              .number()
              .describe('Form 4 rows counted; an order filled at several prices takes several.'),
            shares: z.number().describe('Shares traded, all share classes together.'),
            value_usd: z
              .number()
              .optional()
              .describe(
                'Shares times price over those trades. Absent when one has no usable price: unknown, not zero.',
              ),
            unpriced_trades: z
              .number()
              .optional()
              .describe(
                'Trades with no usable price: missing, zero, foreign currency, per depositary share, too high for one share, or an isolated day below 1/50 of the median and of prices before and after.',
              ),
            unsized_trades: z
              .number()
              .optional()
              .describe(
                'Further trades filed without a number of shares, often given in a footnote. No other figure includes them.',
              ),
            first_trade: z.string().describe('Date of the earliest trade counted (YYYY-MM-DD).'),
            last_trade: z.string().describe('Date of the latest trade counted (YYYY-MM-DD).'),
          })
          .describe('One issuer.'),
      )
      .describe('Most insiders first, then largest value_usd, issuers without one last.'),
    dataset: datasetSchema
      .optional()
      .describe(
        'Dataframe of every trade counted at every issuer found. unpriced says why a row has no usable price; leave such rows out of sums. COUNT(DISTINCT insider_cik) gives insiders. Absent without a canvas or trades.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Why the list is empty, the dataframe pointer, dates the store covers in part or not at all, and trades and issuers left out.',
      ),
    truncated: z.boolean().optional().describe('True when limit cut issuers[].'),
    shown: z.number().optional().describe('Issuers listed.'),
    cap: z.number().optional().describe('The limit applied.'),
  },

  async handler(input, ctx) {
    const source: InsiderTradeSource | undefined = getEdgarMirror();
    const coverage = await source?.insiderCoverage();
    if (!source || !coverage) {
      throw ctx.fail(
        'insider_data_not_loaded',
        'This server has no insider trades stored yet, so it cannot screen the market.',
      );
    }

    const { filedFrom, filedThrough } = coverage;
    const { transaction_type: type, min_insiders: minInsiders } = input;
    const tradedAfter = input.traded_after || undefined;
    const tradedBefore = input.traded_before || undefined;
    const window = tradeWindow(tradedAfter, tradedBefore, coverage);
    if (window.from > filedThrough || window.to < filedFrom) {
      throw ctx.fail(
        'window_not_covered',
        `No trades ${describeWindow(tradedAfter, tradedBefore)} are stored: the Form 4s stored were filed from ${filedFrom} to ${filedThrough}.`,
        { filed_from: filedFrom, filed_through: filedThrough },
      );
    }
    const latestStart = addDays(window.lastStored, 1 - LONGEST_WINDOW_DAYS);
    if (window.from < latestStart) {
      throw ctx.fail(
        'window_too_long',
        `The window from ${window.from} to ${window.lastStored} spans more than ${LONGEST_WINDOW_DAYS} days, the most one call covers. Pass traded_after=${latestStart} to read its last ${LONGEST_WINDOW_DAYS}, or traded_before=${addDays(window.from, LONGEST_WINDOW_DAYS - 1)} with the same traded_after to read its first.`,
      );
    }

    const limit = issuersLimit.apply(input.limit, ctx);
    const screen = await screenInsiderTrades(
      source.insiderTrades({
        code: CODES[type],
        tradedFrom: window.from,
        tradedTo: window.to,
        signal: ctx.signal,
      }),
      { minInsiders, minValueUsd: input.min_value_usd },
    );
    const { ranked } = screen;

    const bridge = getCanvasBridge();
    const rows = bridge ? await stagedRows(ranked, type) : [];
    const registered = await bridge?.registerDataframe(ctx, {
      rows,
      schema: Object.keys(rows[0] ?? {}).map((name) => ({
        name,
        type: NUMERIC_COLUMNS.has(name) ? 'DOUBLE' : 'VARCHAR',
      })),
      sourceTool: 'secedgar_screen_insider_trades',
      queryParams: {
        traded_after: window.from,
        traded_before: window.to,
        transaction_type: type,
        min_insiders: minInsiders,
        min_value_usd: input.min_value_usd,
      },
    });
    const dataset = registered && toDatasetField(registered);

    const shown = ranked.slice(0, limit);
    const closing = [
      ...coverageSentences(window, coverage),
      ...leftOutSentences(screen, type, minInsiders),
    ];
    const pointer = dataset && dataframeGuidance(dataset);
    if (ranked.length > limit) {
      const lever =
        limit < ISSUER_CAP
          ? `Raise limit (at most ${ISSUER_CAP}) or min_insiders, or shorten the window.`
          : 'Raise min_insiders or min_value_usd, or shorten the window, to reach the rest.';
      ctx.enrich.truncated({
        shown: shown.length,
        cap: limit,
        guidance: [pointer ?? lever, ...closing].join(' '),
      });
    } else {
      const lead = ranked.length === 0 ? emptySentence(screen, window, type, minInsiders) : pointer;
      const notice = [lead, ...closing].filter(Boolean).join(' ');
      if (notice) ctx.enrich.notice(notice);
    }

    ctx.log.info('Insider trades screened', {
      ...window,
      transactionType: type,
      minInsiders,
      issuers: ranked.length,
      returned: shown.length,
      datasetName: dataset?.name,
    });

    return {
      transaction_type: type,
      traded_after: window.from,
      traded_before: window.to,
      filed_through: filedThrough,
      total_issuers: ranked.length,
      issuers: shown.map((issuer) => ({
        issuer_name: issuer.issuerName,
        issuer_cik: issuer.issuerCik,
        ...(issuer.issuerTicker && { issuer_ticker: issuer.issuerTicker }),
        insiders: issuer.insiders,
        trades: issuer.counted.length,
        shares: issuer.shares,
        ...(issuer.valueUsd !== undefined && { value_usd: issuer.valueUsd }),
        ...(issuer.unpricedTrades > 0 && { unpriced_trades: issuer.unpricedTrades }),
        ...(issuer.unsizedTrades > 0 && { unsized_trades: issuer.unsizedTrades }),
        first_trade: issuer.firstTrade,
        last_trade: issuer.lastTrade,
      })),
      ...(dataset && { dataset }),
    };
  },

  format: (result) => {
    const type = result.transaction_type;
    const lines = [
      `**Insider ${type}s by issuer** — traded ${result.traded_after} to ${result.traded_before}, from Form 4s filed through ${result.filed_through}`,
      `Transaction type: ${type} | ${count(result.total_issuers, 'issuer')} found, ${result.issuers.length} shown, most insiders first`,
    ];
    for (const [index, issuer] of result.issuers.entries()) {
      const ids = [
        issuer.issuer_ticker && escapeMarkdownInline(issuer.issuer_ticker),
        `CIK ${issuer.issuer_cik}`,
      ].filter(Boolean);
      const value =
        issuer.value_usd === undefined
          ? 'value unknown'
          : `${formatUsd(issuer.value_usd)} (${formatUsd(issuer.value_usd, 'exact')})`;
      const unpriced = issuer.unpriced_trades
        ? ` (${issuer.unpriced_trades} of the ${count(issuer.trades, 'trade')} ${issuer.unpriced_trades === 1 ? 'has' : 'have'} no usable price)`
        : '';
      const unsized = issuer.unsized_trades
        ? ` | ${count(issuer.unsized_trades, `more ${type}`)} filed without a number of shares, not included`
        : '';
      lines.push(
        '',
        `${index + 1}. **${escapeMarkdownInline(issuer.issuer_name)}** (${ids.join(', ')}): ${count(issuer.insiders, 'insider')}, ${count(issuer.trades, 'trade')}, ${count(issuer.shares, 'share')}, ${value}${unpriced} | ${issuer.first_trade} to ${issuer.last_trade}${unsized}`,
      );
    }
    if (result.dataset) {
      lines.push(
        '',
        `Dataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at}) — inspect with secedgar_dataframe_describe, then query with secedgar_dataframe_query.`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_screen_insider_trades` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createScreenInsiderTradesTool(options: LimitClampOptions) {
  return withLimitClamps(screenInsiderTradesTool, [issuersLimit], options);
}
