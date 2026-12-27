/**
 * @fileoverview The ranked answer of `secedgar_find_holders` (#369): every manager that reported
 * one CUSIP for a quarter, largest position first, from the 13F data sets the mirror stores.
 * Reads the store, ranks what it gives, and words what the ranking leaves out. Where the store
 * has no answer the tool searches filing text instead, and this module says what that costs.
 * @module mcp-server/tools/ranked-holders
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { latestClosedQuarter, quarterOf } from '@/mcp-server/tools/calendar-quarter.js';
import { formatUsd, groupedDigits } from '@/mcp-server/tools/format-usd.js';
import { AND } from '@/services/edgar/fiscal-periods.js';
import { getEdgarMirror } from '@/services/edgar/mirror/index.js';
import type {
  PositionKind,
  StoredHolders,
  StoredPosition,
} from '@/services/edgar/mirror/thirteen-f-layer.js';

// ---------------------------------------------------------------------------
// Reading the store
// ---------------------------------------------------------------------------

/** What the store says of a CUSIP in a quarter, or why it says nothing. */
type StoredLookup =
  | { readonly kind: 'covered'; readonly stored: StoredHolders }
  /** No store, nothing loaded, another quarter, or no CUSIP to look up. */
  | { readonly kind: 'not_covered'; readonly newestQuarter: string | undefined }
  | { readonly kind: 'unread' };

/**
 * Look `cusip` up in the stored 13F data sets for the quarter ending `periodEnd`. A store that
 * fails is `unread`, since the search can answer without it; the caller's cancel still throws.
 */
export async function lookUpStoredHolders(
  cusip: string | undefined,
  periodEnd: string,
  ctx: Pick<Context, 'log' | 'signal'>,
): Promise<StoredLookup> {
  const mirror = getEdgarMirror();
  if (!mirror) return { kind: 'not_covered', newestQuarter: undefined };
  try {
    const stored = cusip === undefined ? undefined : await mirror.holdersOf(cusip, periodEnd);
    const newest = stored ? undefined : await mirror.newestThirteenFPeriod();
    ctx.signal.throwIfAborted();
    return stored
      ? { kind: 'covered', stored }
      : { kind: 'not_covered', newestQuarter: newest && quarterOf(newest) };
  } catch (error) {
    ctx.signal.throwIfAborted();
    ctx.log.warning('The stored 13F filings could not be read', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: 'unread' };
  }
}

/**
 * What a search's notice says of the store: that a ranking failed, or which quarter has one.
 * `undefined` when the store holds none, and for a failure that cost a name search nothing.
 */
export function unrankedNotice(
  lookup: Exclude<StoredLookup, { kind: 'covered' }>,
  { cusip, quarter }: { cusip: string | undefined; quarter: string },
): string | undefined {
  if (lookup.kind === 'unread') {
    return cusip === undefined
      ? undefined
      : "This server's stored 13F filings could not be read, so this answer is a full-text search, not a ranking by position size. Retry to have the store read again.";
  }
  const { newestQuarter } = lookup;
  if (newestQuarter === undefined) return;
  const inputs = [
    ...(cusip === undefined ? ['cusip'] : []),
    ...(quarter === newestQuarter ? [] : [`quarter "${newestQuarter}"`]),
  ];
  return `This server can rank every holder by position size for ${newestQuarter}, the newest quarter whose 13F filings it has stored: pass ${AND.format(inputs)}.`;
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

/** What a ranking counts: shares, or the principal of a security most managers report that way. */
export type RankedBy = 'shares' | 'principal_amount';

/** One manager's position. */
interface RankedHolder {
  accession_number: string;
  /** Against the quarter before. Absent when what the manager held then is not known. */
  amount_change?: number;
  /** Absent when the position has no value, or too few managers give a price to compare. */
  figures_disagree?: boolean;
  filer_cik: string;
  filer_name: string;
  filing_date: string;
  form: string;
  market_value_usd?: number;
  shares_or_principal_amount: number;
}

interface HolderRanking {
  /** What the ranking covers, leaves out, and can be misread as, as notice sentences. */
  caveats: string[];
  /** Largest first. */
  holders: RankedHolder[];
  ordering: string;
  rankedBy: RankedBy;
}

/** The stored kind each unit ranks, and how prose names an amount of it. */
const UNITS = {
  shares: { kind: 'shares', label: 'shares' },
  principal_amount: { kind: 'principal', label: 'principal amount' },
} as const satisfies Record<RankedBy, { kind: PositionKind; label: string }>;

export const unitLabel = (unit: RankedBy) => UNITS[unit].label;

/** Fewest managers whose prices make a median to judge one position's figures by. */
const MIN_PRICES = 5;
/** How many times over or under that median a position's own price disagrees. */
const PRICE_TOLERANCE = 2;
/** Fewest managers a statement about most of them rests on. */
const MIN_MANAGERS = 10;
/**
 * A median change to these multiples or past them is named, since a stock split looks like one. Of
 * 9,258 CUSIPs that ten managers held in both 2026-Q2 and 2026-Q3, 62 changed so much: CrowdStrike
 * at 4 times, and some funds that took in money.
 */
const SPLIT_GROWTH = { least: 1.5, most: 0.67 };

/** The middle of `values`, which must not be empty. */
function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)] as number;
  return sorted.length % 2 === 1 ? upper : ((sorted[sorted.length / 2 - 1] as number) + upper) / 2;
}

/** The dollars a position gives one share, or one of principal. */
const priceOf = ({ amount, valueUsd }: StoredPosition) =>
  valueUsd === undefined ? undefined : valueUsd / amount;

/** `1 manager reports`, `220 managers report`. */
const managersReport = (n: number) =>
  `${groupedDigits(n)} ${n === 1 ? 'manager reports' : 'managers report'}`;

/** Positions above zero, by what their amount counts. */
const heldByKind = (positions: readonly StoredPosition[]) =>
  Map.groupBy(
    positions.filter(({ amount }) => amount > 0),
    ({ kind }) => kind,
  );

/** The unit more managers report a security in, shares when as many report either. */
function usualUnit(held: ReadonlyMap<PositionKind, StoredPosition[]>): RankedBy | undefined {
  const shares = held.get('shares')?.length ?? 0;
  const principal = held.get('principal')?.length ?? 0;
  if (shares + principal === 0) return;
  return principal > shares ? 'principal_amount' : 'shares';
}

/**
 * Rank a covered CUSIP's holders in the one unit most of them report. The other unit and options
 * are counted in the caveats, never added to a position or compared with one.
 */
export function rankHolders(
  { coverage, prior, priorFilers, rows }: StoredHolders,
  { cusipGiven, shown }: { cusipGiven: boolean; shown: number },
): HolderRanking {
  const quarter = quarterOf(coverage.periodEnd) as string;
  const priorQuarter = latestClosedQuarter(coverage.periodEnd, 1);
  const held = heldByKind(rows);
  const heldBefore = heldByKind(prior);
  const inUnit = (unit: RankedBy) => held.get(UNITS[unit].kind) ?? [];
  // A security nobody reports now, a matured note say, keeps the unit it had.
  const rankedBy = usualUnit(held) ?? usualUnit(heldBefore) ?? 'shares';
  const otherUnit: RankedBy = rankedBy === 'shares' ? 'principal_amount' : 'shares';
  const ranked = inUnit(rankedBy).toSorted(
    (a, b) => b.amount - a.amount || a.cik.localeCompare(b.cik),
  );

  const amountsBefore = (unit: RankedBy) =>
    new Map((heldBefore.get(UNITS[unit].kind) ?? []).map(({ amount, cik }) => [cik, amount]));
  const before = amountsBefore(rankedBy);
  const beforeInOtherUnit = amountsBefore(otherUnit);
  const changeOf = ({ amount, cik }: StoredPosition): number | undefined => {
    const then = before.get(cik);
    if (then !== undefined) return amount - then;
    // Reported in the other unit then, the position is not new, and its change is not known.
    return priorFilers.has(cik) && !beforeInOtherUnit.has(cik) ? amount : undefined;
  };

  const prices = ranked.map(priceOf).filter((price) => price !== undefined);
  const usual = prices.length >= MIN_PRICES ? median(prices) : undefined;
  const disagrees = (position: StoredPosition): boolean | undefined => {
    const price = priceOf(position);
    if (price === undefined || usual === undefined) return;
    return price > usual * PRICE_TOLERANCE || price < usual / PRICE_TOLERANCE;
  };

  const holders = ranked.map((position): RankedHolder => {
    const change = changeOf(position);
    const disagree = disagrees(position);
    return {
      filer_name: position.name,
      filer_cik: position.cik,
      accession_number: position.accession,
      filing_date: position.filed,
      form: position.form,
      shares_or_principal_amount: position.amount,
      ...(position.valueUsd !== undefined && { market_value_usd: position.valueUsd }),
      ...(change !== undefined && { amount_change: change }),
      ...(disagree !== undefined && { figures_disagree: disagree }),
    };
  });

  return {
    caveats: [
      ...(coverage.priorCovered
        ? changeCaveats(holders, before, { cusipGiven, priorQuarter, quarter })
        : [`This server has not stored ${priorQuarter}, so no amount_change is given.`]),
      `Positions come from 13F-HR filings made through ${coverage.filedThrough}; a report or amendment filed since is not counted.`,
      ...unrankedCaveats(held, otherUnit),
      ...figureCaveats(holders.slice(0, shown)),
    ],
    holders,
    ordering: `Managers are ranked by the ${unitLabel(rankedBy)} they reported for ${quarter}, largest first, equal ones by CIK.`,
    rankedBy,
  };
}

/**
 * Where most of the changes come from something other than trading: a CUSIP that is new or gone
 * since the quarter before, or a split. Each gives the counts it was read from, since a fund that
 * took in or lost money can look the same.
 */
function changeCaveats(
  holders: readonly RankedHolder[],
  before: ReadonlyMap<string, number>,
  {
    cusipGiven,
    priorQuarter,
    quarter,
  }: { cusipGiven: boolean; priorQuarter: string; quarter: string },
): string[] {
  const said: string[] = [];
  if (before.size >= MIN_MANAGERS && holders.length * 2 < before.size) {
    const advice =
      cusipGiven && holders.length > 0
        ? ` Omit cusip to have the one the issuer had at the end of ${quarter} looked up.`
        : '';
    said.push(
      `${managersReport(holders.length)} this CUSIP for ${quarter} and ${groupedDigits(before.size)} did for ${priorQuarter}, so it may have been retired or replaced in between.${advice}`,
    );
  }
  const known = holders.filter((h) => h.amount_change !== undefined).length;
  const growth = holders.flatMap((h) => {
    const then = before.get(h.filer_cik);
    return then === undefined ? [] : [h.shares_or_principal_amount / then];
  });
  const added = known - growth.length;
  if (known >= MIN_MANAGERS && added * 2 > known) {
    said.push(
      `${groupedDigits(added)} of the ${groupedDigits(known)} managers with an amount_change did not report this CUSIP for ${priorQuarter}, so theirs is the whole position. A new security reads that way, and so does one whose CUSIP changed.`,
    );
  }
  const ratio = growth.length >= MIN_MANAGERS ? median(growth) : 1;
  if (ratio >= SPLIT_GROWTH.least || ratio <= SPLIT_GROWTH.most) {
    said.push(
      `The median of the ${groupedDigits(growth.length)} managers that held it in both quarters reports ${groupedDigits(Number(ratio.toPrecision(3)))} times its ${priorQuarter} amount. A stock split moves every position that way, and amount_change is not adjusted for one.`,
    );
  }
  return said;
}

const OPTION_KINDS = [
  ['shares_put', 'puts', 'shares'],
  ['shares_call', 'calls', 'shares'],
  ['principal_put', 'puts', 'of principal'],
  ['principal_call', 'calls', 'of principal'],
] as const satisfies ReadonlyArray<readonly [PositionKind, string, string]>;

/** Who holds options on the security, or reports it in `otherUnit`. */
function unrankedCaveats(
  held: ReadonlyMap<PositionKind, StoredPosition[]>,
  otherUnit: RankedBy,
): string[] {
  const options = OPTION_KINDS.flatMap(([kind, side, unit]) => {
    const positions = held.get(kind);
    if (!positions) return [];
    const underlying = positions.reduce((sum, { amount }) => sum + amount, 0);
    return [`${managersReport(positions.length)} ${side} on ${groupedDigits(underlying)} ${unit}`];
  });
  const inOtherUnit = held.get(UNITS[otherUnit].kind)?.length ?? 0;
  return [
    ...(options.length > 0
      ? [`Options under this CUSIP are not ranked: ${AND.format(options)}.`]
      : []),
    ...(inOtherUnit > 0
      ? [
          otherUnit === 'principal_amount'
            ? `${managersReport(inOtherUnit)} a principal amount of it, which is not ranked or added to the shares.`
            : `${managersReport(inOtherUnit)} shares of it, which are not ranked or added to the principal amounts.`,
        ]
      : []),
  ];
}

/** How many of the rows `shown` carry `figures_disagree`, and what it means. */
function figureCaveats(shown: readonly RankedHolder[]): string[] {
  const flagged = shown.filter((h) => h.figures_disagree).length;
  if (flagged === 0) return [];
  return [
    `${flagged} of the ${shown.length} rows shown ${flagged === 1 ? 'is' : 'are'} marked figures_disagree: the value and amount filed give a price over twice or under half the median, so one of the two is likely wrong.`,
  ];
}

/** Says that nobody ranks for `cusip` in a covered quarter, and what its filings list instead. */
export function emptyRankingText(
  { coverage, filings, rows }: StoredHolders,
  cusip: string,
): string {
  const quarter = quarterOf(coverage.periodEnd);
  if (filings === 0) return `No 13F-HR filing for ${quarter} lists CUSIP ${cusip}.`;
  const listing = `${groupedDigits(filings)} 13F-HR ${filings === 1 ? 'filing' : 'filings'} for ${quarter} ${filings === 1 ? 'lists' : 'list'} CUSIP ${cusip}, and none reports holding it outright`;
  // What is above zero and not ranked is an option, which a caveat counts.
  return rows.some(({ amount }) => amount > 0)
    ? `${listing}.`
    : `${listing}: the amount is zero, or a later filing dropped it.`;
}

/** The columns a ranked holder adds to the staged row, and the type of each that can be empty. */
export const RANKED_COLUMN_TYPES = {
  amount_change: 'BIGINT',
  figures_disagree: 'BOOLEAN',
  market_value_usd: 'BIGINT',
} as const;
export const rankedColumns = (holder: RankedHolder, rankedBy: RankedBy) => ({
  shares_or_principal_amount: holder.shares_or_principal_amount,
  shares_or_principal_type: rankedBy === 'shares' ? 'SH' : 'PRN',
  market_value_usd: holder.market_value_usd ?? null,
  amount_change: holder.amount_change ?? null,
  figures_disagree: holder.figures_disagree ?? null,
});

// ---------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------

/** A ranked row as the tool's output schema types it, where a search's row has no figures. */
interface PrintedHolder {
  accession_number: string;
  amount_change?: number | undefined;
  figures_disagree?: boolean | undefined;
  filer_cik: string;
  filer_name: string;
  filing_date: string;
  form?: string | undefined;
  market_value_usd?: number | undefined;
  shares_or_principal_amount?: number | undefined;
}

const orUnknown = (value: number | undefined, print: (value: number) => string) =>
  value === undefined ? 'unknown' : print(value);

/** The ranking as the lines of a Markdown table, whose first row is the largest position. */
export function rankedTable(holders: readonly PrintedHolder[], rankedBy: RankedBy): string[] {
  const amount = rankedBy === 'shares' ? 'Shares' : 'Principal amount';
  return [
    `| # | Manager | CIK | ${amount} | Market value | Change | Form | Filed | Accession |`,
    '| ---: | --- | --- | ---: | ---: | ---: | --- | --- | --- |',
    ...holders.map((h, i) =>
      [
        '',
        i + 1,
        escapeMarkdownInline(h.filer_name),
        h.filer_cik,
        orUnknown(h.shares_or_principal_amount, groupedDigits),
        `${orUnknown(h.market_value_usd, (value) => formatUsd(value, 'exact'))}${h.figures_disagree ? ' (figures disagree)' : ''}`,
        orUnknown(h.amount_change, (change) => `${change > 0 ? '+' : ''}${groupedDigits(change)}`),
        h.form ?? '13F-HR',
        h.filing_date,
        h.accession_number,
        '',
      ]
        .join(' | ')
        .trim(),
    ),
  ];
}
