/**
 * @fileoverview Fiscal-period caveats for SEC XBRL frame data. SEC reports a
 * filer's fiscal Q4 as the 10-K residual rather than as a discrete quarterly
 * fact, so the calendar quarter that contains a filer's fiscal year end carries
 * no frame-tagged quarterly value at all. The same hazard is visible from two
 * directions: `fetch_frames` sees it from the period side (which filers are
 * missing from a `CY####Q#` frame), the per-company tools see it from the series
 * side (which calendar quarter is missing from one filer's series). Both read
 * from this module so the explanation stays identical. A filer whose interim
 * reports give the later quarters only year to date keeps one framed quarter a
 * year, and its caveat points `get_financials` at `period_type: "ytd"` (#284). A
 * caveat says how to derive the absent quarters only for a concept whose quarters
 * sum to its year (#332).
 * @module services/edgar/fiscal-periods
 */

import { daysBetween } from './fact-periods.js';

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
 * A year needs at least this many reported quarters before its gaps carry
 * signal. Two, not three: a filer can lose more than one calendar quarter to
 * frame tagging — Costco's fiscal Q2 and fiscal Q4 durations both fall outside
 * the quarters SEC frames, leaving a steady two per year — and a three-of-four
 * quorum reads that as a sparse year and suppresses the caveat entirely. Two is
 * also the floor at which a year still carries signal: it bounds the absent set
 * at two quarters, so a year reporting a single quarter (a stub, a first year of
 * filings) cannot drag three quarters into the caveat.
 */
const MIN_QUARTERS_PER_YEAR = 2;

/** At least this many qualifying years must agree before a gap is called systematic. */
const MIN_YEARS = 2;

/**
 * How many recent calendar years the gap is read from. SEC's frame tagging is
 * not uniform across history — series that reach back far enough carry all four
 * calendar quarters in their older years and drop the fiscal-Q4 quarter only in
 * recent ones. Reading the whole history would let those older years mask a gap
 * that is real for every period a caller is likely to use, so detection is
 * scoped to the current tagging behavior. The window is the newest years that
 * carry ANY quarterly frame; the per-year quorum is applied inside it, never
 * before, so a filer whose recent years fall below the quorum stays silent
 * rather than describing a tagging regime it has already left.
 */
const RECENT_YEARS = 4;

/**
 * Caveat for a cross-company frame query: any filer whose fiscal Q4 spans the
 * queried calendar quarter is silently absent from a `CY####Q[1-4]` frame. The
 * omission is invisible without domain knowledge — flag it so the caller knows
 * to cross-reference `secedgar_get_financials` with `period_type='annual'` for
 * those filers. Annual (`CY####`) and instant (`CY####Q#I`) periods are
 * unaffected.
 */
export function fiscalQ4Caveats(period: string): string[] {
  const match = period.match(/^CY\d{4}Q([1-4])$/);
  if (!match) return [];
  const q = match[1] as keyof typeof FISCAL_Q4_EXAMPLES;
  return [
    `Filers whose fiscal Q4 spans calendar Q${q} are absent from this frame — SEC XBRL reports their fiscal Q4 as the 10-K residual rather than a discrete quarterly fact (e.g. ${FISCAL_Q4_EXAMPLES[q]}). Use secedgar_get_financials with period_type='annual' for those filers.`,
  ];
}

/** One concept's line, as a quarter caveat names it and judges whether its quarters add up. */
export interface ConceptLine {
  /** The concept as the caller knows it: a friendly name or a raw tag. */
  concept: string;
  /** The XBRL tag behind the line. */
  tag: string;
  unit: string;
}

/**
 * Whether a concept's four quarters sum to its year: `always` (a flow), `never` (a per-share
 * value, an average, an extreme), or `unknown`. Only `always` earns a subtraction recipe.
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

/** What a caveat says in place of a recipe for concepts whose quarters are not known to sum. */
function noRecipe(
  concepts: readonly string[],
  sum: Exclude<QuarterSum, 'always'>,
  quarters: 'missing quarter' | 'missing quarters' | 'other quarters',
): string {
  const names = AND.format(concepts);
  const [verb, their] = concepts.length === 1 ? ['is', 'its'] : ['are', 'their'];
  const [them, release] =
    quarters === 'missing quarter' ? ['it', 'earnings release'] : ['them', 'earnings releases'];
  const source = `in the ${release} (8-K item 2.02, or a 6-K for a foreign private issuer)`;
  return sum === 'never'
    ? `The ${quarters} of ${names} cannot be derived by subtraction, because ${their} quarterly values do not sum to the annual one. Read ${them} ${source}.`
    : `${names} ${verb} not known to add up across quarters, so read ${their} ${quarters} ${source} instead of deriving ${them} by subtraction.`;
}

/** A {@link ConceptLine} with the frames its values carry. */
export interface QuarterlyLine extends ConceptLine {
  frames: Iterable<string>;
}

/** One missing-quarter caveat and the concepts it holds for, in input order. */
export interface MissingQuarterCaveat {
  caveat: string;
  concepts: string[];
}

/**
 * Caveats for one filer's frame-tagged quarterly lines, each read on its own: one
 * line's quarters never mask or extend another's gap (#332). Lines with the same
 * absent quarters and the same answer to {@link quarterSum} share a caveat. Its text
 * names the concepts only where it withholds the recipe, so the caller says which
 * lines it covers.
 */
export function missingQuarterCaveats(lines: Iterable<QuarterlyLine>): MissingQuarterCaveat[] {
  const groups = new Map<string, { concepts: string[]; missing: string[]; sum: QuarterSum }>();
  for (const { concept, frames, tag, unit } of lines) {
    const missing = absentQuarters(frames);
    if (missing.length === 0) continue;
    const sum = quarterSum(tag, unit);
    const key = `${missing.join()} ${sum}`;
    const group = groups.get(key);
    if (group) group.concepts.push(concept);
    else groups.set(key, { concepts: [concept], missing, sum });
  }
  return [...groups.values()].map(({ concepts, missing, sum }) => ({
    caveat: missingQuarterCaveat(missing, concepts, sum),
    concepts,
  }));
}

/** The caveat for the one or two calendar quarters in `missing`. */
function missingQuarterCaveat(
  missing: readonly string[],
  concepts: readonly string[],
  sum: QuarterSum,
): string {
  const one = missing.length === 1;
  const subject = one
    ? `Calendar Q${missing[0]} carries`
    : `Calendar ${missing.map((q) => `Q${q}`).join(' and ')} carry`;
  const cause = one
    ? 'SEC XBRL reports fiscal Q4 as the 10-K residual rather than a discrete quarterly fact, so the calendar quarter that fiscal Q4 spans drops out of the quarterly series — the period was reported, the frame tagging does not expose it.'
    : "SEC XBRL reports fiscal Q4 as the 10-K residual rather than a discrete quarterly fact, and this filer's remaining fiscal quarters span durations that no standard calendar quarter matches, so both drop out of the quarterly series — the periods were reported, the frame tagging does not expose them.";
  const annual = "Use period_type='annual' for the full-year figure";
  let recovery: string;
  if (sum !== 'always') {
    recovery = `${annual}. ${noRecipe(concepts, sum, one ? 'missing quarter' : 'missing quarters')}`;
  } else if (one) {
    recovery = `${annual}, or derive the missing quarter as the annual total minus the three reported quarters.`;
  } else {
    recovery = `${annual}; the absent quarters can only be derived together, as the annual total minus the reported quarters, never one at a time.`;
  }
  return `${subject} no frame-tagged value in any of this filer's recent qualifying years. ${cause} ${recovery}`;
}

/**
 * The calendar quarters one line never carries, ascending, so a caller can tell
 * "the company did not report" apart from "the frame tagging does not expose it".
 *
 * Detection reads only the frames themselves — no maintained filer list. The
 * newest {@link RECENT_YEARS} years carrying any quarterly frame are the window;
 * inside it a year counts only when it reports at least
 * {@link MIN_QUARTERS_PER_YEAR} of the four calendar quarters (partial first/last
 * years carry no signal), and a gap is named only when at least
 * {@link MIN_YEARS} of the counting years agree on a non-empty set of absent
 * quarters. A year inside the window that reports all four quarters, years that
 * disagree so no quarter is absent from all of them, or a window too sparse to
 * reach the quorum all leave it empty.
 *
 * One or two quarters can be absent — the per-year quorum bounds it there. A
 * single absent quarter is the fiscal-Q4 residual; a second one means the
 * filer's fiscal quarters do not line up with calendar quarters at all, so
 * further durations match no `CY####Q#` frame.
 */
function absentQuarters(frames: Iterable<string>): string[] {
  const reportedYears = recentQuarterYears(frames).filter(
    (quarters) => quarters.size >= MIN_QUARTERS_PER_YEAR,
  );
  if (reportedYears.length < MIN_YEARS) return [];

  const absent = new Set(['1', '2', '3', '4']);
  for (const quarters of reportedYears) {
    for (const quarter of quarters) absent.delete(quarter);
  }
  return [...absent];
}

/**
 * The calendar quarters each of the newest {@link RECENT_YEARS} years carrying a
 * duration quarterly frame reports, newest year first — the window both quarterly
 * caveats read.
 */
function recentQuarterYears(frames: Iterable<string>): Set<string>[] {
  const quartersByYear = new Map<string, Set<string>>();
  for (const frame of frames) {
    const match = DURATION_QUARTER_FRAME.exec(frame);
    if (!match?.[1] || !match[2]) continue;
    let quarters = quartersByYear.get(match[1]);
    if (!quarters) {
      quarters = new Set();
      quartersByYear.set(match[1], quarters);
    }
    quarters.add(match[2]);
  }
  return [...quartersByYear.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, RECENT_YEARS)
    .map(([, quarters]) => quarters);
}

/** One framed fact carrying its frame and date bounds (satisfied by `FramedUnit`). */
export interface FramedPeriod {
  end: string;
  frame: string;
  start?: string | undefined;
}

/** One year-to-date interval carrying its date bounds (satisfied by `YtdUnit`). */
export interface YtdInterval {
  end: string;
  start: string;
}

/** Controls how {@link singleQuarterCaveats} points callers to `period_type: "ytd"`. */
export interface SingleQuarterCaveatOptions {
  /**
   * - `'self'` (default, `secedgar_get_financials`): `Pass period_type: "ytd" for them`
   * - `'get_financials'` (`secedgar_compare_companies`, which has no `"ytd"` mode):
   *   `Use secedgar_get_financials with period_type: "ytd" for them`
   */
  target?: 'self' | 'get_financials';
}

/** Quarter-length tolerance (in days) for the gap between H1 start and Q2 start. */
const MIN_PRIOR_QUARTER_DAYS = 60;
const MAX_PRIOR_QUARTER_DAYS = 121;

/**
 * Classify how a filer's recent single-quarter frames align with its YTD
 * intervals (#289), strictly by date alignment (never calendar quarter number,
 * since an off-calendar fiscal Q1 can fall in calendar Q2 or Q4):
 * - `'q1-two-ytd'`: framed Q1 shares `start` with 2 YTD spans/year (6M + 9M,
 *   e.g. TSLA, AAPL, March-FYE filers).
 * - `'half-year-q2'`: framed Q2 shares `end` with a single ~6M H1 YTD/year
 *   starting one quarter earlier (e.g. NVS, off-calendar half-year IFRS filers).
 * - `'unmatched'`: neither pattern holds — omit any subtraction recipe.
 */
function classifySingleQuarterAlignment(
  recentQuarters: readonly FramedPeriod[],
  ytds: readonly YtdInterval[],
): 'q1-two-ytd' | 'half-year-q2' | 'unmatched' {
  let sawTwoStartMatches = false;
  let startOverflow = false;
  let sawAnyStartMatch = false;

  let sawCleanHalfYear = false;
  let sawUncleanEndMatch = false;
  let sawAnyEndMatch = false;

  for (const quarter of recentQuarters) {
    const qStart = quarter.start;
    if (!qStart) continue;
    const startMatches = ytds.filter((y) => y.start === qStart && y.end > quarter.end);
    if (startMatches.length > 0) {
      sawAnyStartMatch = true;
      if (startMatches.length === 2) sawTwoStartMatches = true;
      else if (startMatches.length > 2) startOverflow = true;
    }

    const endMatches = ytds.filter((y) => y.end === quarter.end && y.start < qStart);
    if (endMatches.length > 0) {
      sawAnyEndMatch = true;
      const [only] = endMatches;
      if (only && endMatches.length === 1) {
        const priorDays = daysBetween(only.start, qStart);
        const sameFyCount = ytds.filter((y) => y.start === only.start).length;
        if (
          priorDays >= MIN_PRIOR_QUARTER_DAYS &&
          priorDays <= MAX_PRIOR_QUARTER_DAYS &&
          sameFyCount === 1
        ) {
          sawCleanHalfYear = true;
        } else {
          sawUncleanEndMatch = true;
        }
      } else {
        sawUncleanEndMatch = true;
      }
    }
  }

  if (sawTwoStartMatches && !startOverflow && !sawAnyEndMatch) return 'q1-two-ytd';
  if (sawCleanHalfYear && !sawUncleanEndMatch && !sawAnyStartMatch) return 'half-year-q2';
  return 'unmatched';
}

/** What each alignment's interim reports hold, and the subtraction that recovers the rest. */
const SINGLE_QUARTER_WORDING: Record<
  ReturnType<typeof classifySingleQuarterAlignment>,
  { interim: string; recipe: string }
> = {
  'q1-two-ytd': {
    interim:
      'give the later quarters only cumulatively, as year-to-date durations SEC does not frame',
    recipe:
      ', then derive each fiscal quarter by subtraction — Q2 as the first year-to-date value minus Q1, Q3 as the second minus the first, Q4 as the annual value minus the second',
  },
  'half-year-q2': {
    interim:
      'pair that discrete quarter with a cumulative half-year (H1) duration SEC does not frame',
    recipe: ', then derive the rest by subtraction — Q1 = H1 − Q2, H2 = FY − H1',
  },
  unmatched: {
    interim: 'also include cumulative year-to-date durations SEC does not frame',
    recipe: '',
  },
};

/**
 * Caveat for a quarterly series that frame-tags one quarter a year while the
 * concept has year-to-date values (#284, #289, #302): fires when every year in
 * the {@link RECENT_YEARS} window — at least {@link MIN_YEARS} of them — carries
 * a single duration quarter, and `ytdIntervals` is non-empty. A year with two or
 * more quarters is {@link missingQuarterCaveats}' shape, so the two never fire
 * together. Subtraction recipes are selected strictly from framed-quarter vs YTD
 * date alignment, and only for a line whose quarters sum ({@link quarterSum}).
 */
export function singleQuarterCaveats(
  line: ConceptLine,
  framedPeriods: Iterable<FramedPeriod>,
  ytdIntervals: Iterable<YtdInterval>,
  options?: SingleQuarterCaveatOptions,
): string[] {
  const ytds = [...ytdIntervals];
  if (ytds.length === 0) return [];

  const byYear = new Map<string, { quarters: Set<string>; periods: FramedPeriod[] }>();
  for (const period of framedPeriods) {
    const match = DURATION_QUARTER_FRAME.exec(period.frame);
    if (!match?.[1] || !match[2]) continue;
    let entry = byYear.get(match[1]);
    if (!entry) {
      entry = { quarters: new Set(), periods: [] };
      byYear.set(match[1], entry);
    }
    entry.quarters.add(match[2]);
    entry.periods.push(period);
  }
  const recentYears = [...byYear.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, RECENT_YEARS)
    .map(([, entry]) => entry);
  if (recentYears.length < MIN_YEARS || recentYears.some((y) => y.quarters.size > 1)) return [];

  const recentQuarters = recentYears.flatMap((y) => y.periods);
  const alignment = classifySingleQuarterAlignment(recentQuarters, ytds);
  const targetClause =
    options?.target === 'get_financials'
      ? 'Use secedgar_get_financials with period_type: "ytd" for them'
      : 'Pass period_type: "ytd" for them';
  const { interim, recipe } = SINGLE_QUARTER_WORDING[alignment];
  const sum = quarterSum(line.tag, line.unit);
  const advice =
    sum === 'always'
      ? `${targetClause}${recipe}.`
      : `${targetClause}. ${noRecipe([line.concept], sum, 'other quarters')}`;
  return [
    `Only one quarter a year carries a frame-tagged value in this filer’s recent years: its interim reports ${interim}. ${advice}`,
  ];
}
