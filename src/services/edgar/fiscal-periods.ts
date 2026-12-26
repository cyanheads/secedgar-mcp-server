/**
 * @fileoverview Fiscal quarters SEC's XBRL data gives no value of their own. A 10-K states
 * the year and not its fourth quarter, so the calendar quarter a filer's fiscal Q4 spans has
 * no framed value. `fetch_frames` sees it from the period side, as filers missing from a
 * `CY####Q#` frame; the per-company tools see it from the series side, as quarters missing
 * from one filer. `unframed-quarters` fills what subtraction can, and the caveats here name
 * what is left, each by its dates and its reason.
 * @module services/edgar/fiscal-periods
 */

import { type Duration, openSpans, shiftDate } from './fact-periods.js';

/**
 * Filers absent from each calendar quarter, keyed by quarter number. Membership
 * follows the span of the filer's fiscal Q4, not the date its fiscal year ends —
 * a January year-end closes a fiscal Q4 running Nov–Jan, which SEC frames as
 * calendar Q4, so Jan-end retailers drop out of Q4 rather than Q1.
 */
const FISCAL_Q4_EXAMPLES: Record<string, string> = {
  '1': 'SJM Apr-end, and other Feb-to-Apr year ends',
  '2': 'MSFT Jun-end, NKE May-end, CSCO Jul-end',
  '3': 'AAPL Sep-end, MU Aug-end, DE Oct-end',
  '4': 'most US filers (calendar fiscal year), plus WMT/TGT Jan-end',
};

/** Duration quarterly frame (`CY2024Q2`). Instant frames (`CY2024Q2I`) are excluded. */
export const DURATION_QUARTER_FRAME = /^CY(\d{4})Q([1-4])$/;

/**
 * Caveat for a cross-company frame query: any filer whose fiscal Q4 spans the
 * queried calendar quarter is silently absent from a `CY####Q[1-4]` frame. The
 * omission is invisible without domain knowledge — flag it so the caller knows
 * to read those filers through `secedgar_get_financials`, which derives the quarter
 * where the concept's quarters add up. Annual (`CY####`) and instant (`CY####Q#I`) periods are
 * unaffected.
 */
export function fiscalQ4Caveats(period: string): string[] {
  const match = period.match(/^CY\d{4}Q([1-4])$/);
  if (!match) return [];
  const q = match[1] as keyof typeof FISCAL_Q4_EXAMPLES;
  return [
    `Filers whose fiscal Q4 spans calendar Q${q} are absent from this frame — SEC XBRL reports their fiscal Q4 as the 10-K residual rather than a discrete quarterly fact (e.g. ${FISCAL_Q4_EXAMPLES[q]}). For those filers, secedgar_get_financials with period_type: "quarterly" derives the quarter from reported totals where the concept adds up across quarters.`,
  ];
}

/**
 * Whether a concept's four quarters sum to its year: `always` (a flow), `never` (a per-share
 * value, an average, an extreme), or `unknown`. Only `always` lets a quarter be derived.
 */
export type QuarterSum = 'always' | 'never' | 'unknown';

/**
 * Whether the quarters of `tag` in `unit` sum to the year (#332). The first matching row
 * decides, the tag before the unit, because filers have tagged dividends and EPS under `pure`.
 * A per-share name in unit `shares` counts securities left out of the per-share computation
 * (`AntidilutiveSecuritiesExcludedFromComputationOfEarningsPerShareAmount`), not a per-share
 * value.
 */
export function quarterSum(tag: string, unit: string): QuarterSum {
  if (/Dividends\w*PerShare/.test(tag)) return 'always';
  if (/Average|Maximum|Minimum/.test(tag)) return 'never';
  if (unit !== 'shares' && /Per(?:Basic|Diluted|BasicAndDiluted)?Share/.test(tag)) return 'never';
  if (/^[A-Z]{3}$/.test(unit)) return 'always';
  if (unit === 'shares' && /DuringPeriod|InPeriod|SharesAcquired|SharesPaid/.test(tag)) {
    return 'always';
  }
  return 'unknown';
}

/** `a, b, and c` — the list a caveat writes into a sentence. */
export const AND = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * Why a series has no value for a quarter: its quarters do not add up (`never`), or are not
 * known to (`unknown`); two reported durations bound it, but not provably on one reporting
 * basis (`restated`); or none do (`unbounded`).
 */
type GapReason = Exclude<QuarterSum, 'always'> | 'restated' | 'unbounded';

/** Dates a quarterly series has no value for, and why. */
export interface QuarterGap extends Duration {
  reason: GapReason;
}

/** What {@link quarterGaps} reads a series' gaps from. */
export interface QuarterGapSources {
  /** The last date the filer reports the concept through, whatever the period's length. */
  closedThrough: string;
  /** Gaps that end before this date are left out. */
  since: string;
  sum: QuarterSum;
  /** The quarters `unframedQuarters` found bounded and did not derive. */
  withheld: readonly Duration[];
}

/**
 * The dates no quarter of a series covers, from its first quarter through the last period
 * the filer reports, oldest first. Found by dates, so a 12-week quarter that lost its
 * calendar key to another is no gap. Empty for a series with no quarter at all.
 */
export function quarterGaps(
  quarters: readonly Duration[],
  { closedThrough, since, sum, withheld }: QuarterGapSources,
): QuarterGap[] {
  const [first] = quarters.toSorted((a, b) => a.end.localeCompare(b.end));
  if (!first) return [];
  return openSpans(first.end, shiftDate(closedThrough, 1), quarters)
    .filter(({ end }) => end >= since)
    .map((span) => {
      if (sum !== 'always') return { ...span, reason: sum };
      const bounded = withheld.some(({ end, start }) => start <= span.end && end >= span.start);
      return { ...span, reason: bounded ? 'restated' : 'unbounded' };
    });
}

/** One caveat and the concepts it holds for, in input order. */
export interface QuarterGapCaveat {
  caveat: string;
  concepts: string[];
}

/** Why a gap is not derived, for one gap or several, naming the concepts where it is about them. */
function gapCause(reason: GapReason, concepts: readonly string[], one: boolean): string {
  const it = one ? 'it is' : 'they are';
  switch (reason) {
    case 'never':
      return `The quarters of ${AND.format(concepts)} do not add up to the year, so ${it} not derived from longer periods.`;
    case 'unknown':
      return `The quarters of ${AND.format(concepts)} are not known to add up to the year, so ${it} not derived from longer periods.`;
    case 'restated':
      return `Reported periods bound ${one ? 'it' : 'each of them'}, but their filings do not show one reporting basis (a value was restated between them, or no period is in both), so ${it} not derived.`;
    case 'unbounded':
      return `No two reported periods bound ${one ? 'it' : 'any of them'}, so ${it} not derived.`;
  }
}

/**
 * One caveat for each set of lines with the same gaps for the same reason. The text names a
 * concept only where the reason is about it, so the caller says which lines it covers.
 */
export function quarterGapCaveats(
  lines: Iterable<{ concept: string; gaps: readonly QuarterGap[] }>,
): QuarterGapCaveat[] {
  const groups = new Map<string, { concepts: string[]; gaps: QuarterGap[]; reason: GapReason }>();
  for (const { concept, gaps } of lines) {
    for (const [reason, alike] of Map.groupBy(gaps, (gap) => gap.reason)) {
      const key = `${reason} ${alike.map(({ end, start }) => `${start}/${end}`).join()}`;
      const group = groups.get(key);
      if (group) group.concepts.push(concept);
      else groups.set(key, { concepts: [concept], gaps: alike, reason });
    }
  }
  return [...groups.values()].map(({ concepts, gaps, reason }) => {
    const one = gaps.length === 1;
    const dates = AND.format(gaps.map(({ end, start }) => `${start} to ${end}`));
    return {
      caveat: `SEC's XBRL data holds no quarterly value for ${dates}. ${gapCause(reason, concepts, one)} Look for ${one ? 'it' : 'them'} in the earnings release${one ? '' : 's'} (8-K item 2.02, listed by secedgar_get_material_events, or a foreign private issuer's 6-K).`,
      concepts,
    };
  });
}
