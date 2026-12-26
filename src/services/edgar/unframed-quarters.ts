/**
 * @fileoverview The fiscal quarters SEC gives no frame, read or derived from the durations a
 * filer does report (#358). A 10-K gives only the year, so the fiscal fourth quarter has no
 * value of its own, and most cash-flow lines are reported year to date: both are the
 * difference of two reported durations. A 12-week quarter can also lose its calendar key to
 * the next one, though the 10-Q reports it. This module adds those rows to a framed series
 * and names each quarter that two durations bound but a restatement keeps apart. It reads
 * facts already in hand and sends nothing.
 * @module services/edgar/unframed-quarters
 */

import { type ConceptTarget, resolveConceptTarget } from './concept-map.js';
import {
  type ConceptSeries,
  companyFactsUnits,
  type FramedUnit,
  type SourcedUnit,
  type TagPrioritizedUnit,
  unitsByKey,
} from './concept-series.js';
import {
  type Duration,
  daysBetween,
  isInterimForm,
  isProxyForm,
  shiftDate,
} from './fact-periods.js';
import {
  DURATION_QUARTER_FRAME,
  type QuarterGap,
  quarterGaps,
  quarterSum,
} from './fiscal-periods.js';
import { isRounding, roundedTo, type SeriesRow } from './series-revisions.js';
import type { CompanyFactsResponse, ConceptTaxonomy } from './types.js';

/** The two reported durations whose difference is a derived quarter. */
export interface DerivedFrom {
  longer: DurationFact;
  shorter: DurationFact;
}

/** A reported value over a period with a start. */
export type DurationFact = SourcedUnit & { start: string };

/**
 * One quarter of a series: framed, reported with no frame, or, with `derivedFrom`, computed.
 * A derived row carries the `form`, `filed`, `accn`, `fy`, and `fp` of its longer duration's
 * filing, which is the one that closed the quarter.
 */
export interface QuarterRow extends SeriesRow {
  derivedFrom?: DerivedFrom;
  start: string;
}

type UnnamedRow = Omit<QuarterRow, 'period'>;

/** Every quarter of one concept line, in one unit. */
export interface QuarterlySeries {
  /** The dates no row covers, among those ending on or after `since` ({@link quarterGaps}). */
  gapsSince(since: string): QuarterGap[];
  /** Newest first. */
  rows: QuarterRow[];
}

/** SEC frames 91 ± 30 days as a quarter. The same bounds hold a 12-week and a 17-week one. */
const MIN_QUARTER_DAYS = 61;
const MAX_QUARTER_DAYS = 121;
/** The longest fiscal year, 53 weeks, with a week to spare. */
const MAX_YEAR_DAYS = 380;
/** Sums of rounded values may miss a reported one by this share of a quarter. */
const MAX_DRIFT = 0.005;
/** Two periods sharing no more than this are neighbors, not one period dated two ways. */
const MAX_OVERLAP_DAYS = 7;

/** A period and every value filed for it under one tag, oldest filing first. */
interface ReportedPeriod extends Duration {
  versions: DurationFact[];
}

const isQuarterLong = ({ end, start }: Duration) => {
  const days = daysBetween(start, end);
  return days >= MIN_QUARTER_DAYS && days <= MAX_QUARTER_DAYS;
};

/** One tag's reported durations. A proxy statement's figure is never the filer's own report. */
function reportedPeriods(facts: readonly SourcedUnit[]): ReportedPeriod[] {
  const durations = new Map<string, ReportedPeriod>();
  for (const fact of facts) {
    const { end, start } = fact;
    if (!start || isProxyForm(fact.form)) continue;
    const days = daysBetween(start, end);
    if (days < MIN_QUARTER_DAYS || days > MAX_YEAR_DAYS) continue;
    const key = `${start}/${end}`;
    const duration = durations.get(key) ?? { end, start, versions: [] };
    duration.versions.push({ ...fact, start });
    durations.set(key, duration);
  }
  for (const { versions } of durations.values()) {
    versions.sort((a, b) => a.filed.localeCompare(b.filed) || a.accn.localeCompare(b.accn));
  }
  return [...durations.values()];
}

/** Dates on which a filing gave a period of the tag a value other than the one before it. */
function restatementDates(durations: readonly ReportedPeriod[]): string[] {
  return durations.flatMap(({ versions }) =>
    versions.flatMap((fact, i) => {
      const before = versions[i - 1];
      return before && fact.val !== before.val && !isRounding(fact.val, before.val, fact.unit)
        ? [fact.filed]
        : [];
    }),
  );
}

/** How far sums of rounded values may miss `value` with no change of basis behind it. */
function slackFor(quarter: number, value: DurationFact): number {
  return Math.max(Math.abs(quarter) * MAX_DRIFT, roundedTo(value.val, value.unit) * 3);
}

/**
 * Dates on which a report recast an earlier quarter of its own year: its cumulative net
 * income less its latest quarter's is not what the filer had reported for the time before.
 * An accounting change can do this and leave the prior year, and so every comparative, as
 * it was: Johnson & Johnson, Kroger, and NVIDIA each did in 2016 on adopting one rule for
 * stock compensation. A cash-flow line gives no single quarter to see it by, so the dates
 * found in `netIncome` hold for every line of the filer.
 */
export function recastDates(netIncome: readonly SourcedUnit[]): string[] {
  return [...Map.groupBy(netIncome, ({ tag, unit }) => `${tag} ${unit}`).values()].flatMap(
    (facts) => {
      const periods = reportedPeriods(facts);
      const byEnd = Map.groupBy(periods, ({ end }) => end);
      return periods.flatMap((cumulative) => {
        if (isQuarterLong(cumulative)) return [];
        return (byEnd.get(cumulative.end) ?? []).filter(isQuarterLong).flatMap((quarter) => {
          const end = shiftDate(quarter.start, -1);
          const before = periods.find((p) => p.start === cumulative.start && p.end === end);
          return cumulative.versions.flatMap((total) => {
            const last = quarter.versions.find(({ accn }) => accn === total.accn);
            const prior = before?.versions.findLast(({ filed }) => filed < total.filed);
            if (!last || !prior) return [];
            const recast = Math.abs(total.val - last.val - prior.val) > slackFor(last.val, prior);
            return recast ? [total.filed] : [];
          });
        });
      });
    },
  );
}

/**
 * Whether two values of a tag are on the same basis, as far as the filings show. One filing
 * agrees with itself. Between two, the later must repeat a period filed by the time of the
 * earlier, and none may change after the earlier: a 10-K that recasts the prior year moved
 * the current year's basis too, though it gives the current year for the first time.
 *
 * A filer that recast in its first quarter fails all year, because each longer period
 * changes at its own first filing. Letting those through is unsafe: Honeywell recast for two
 * separations in a row, and its nine months on the second basis less six on the first gave
 * the third quarter of 2026 a cost of sales of -2.7 billion.
 */
function onOneBasis(
  a: DurationFact,
  b: DurationFact,
  durations: readonly ReportedPeriod[],
  changes: readonly string[],
): boolean {
  if (a.accn === b.accn) return true;
  const [earlier, later] = a.filed <= b.filed ? [a, b] : [b, a];
  return (
    !changes.some((filed) => filed > earlier.filed && filed <= later.filed) &&
    durations.some(
      ({ versions }) =>
        versions.some(({ accn }) => accn === later.accn) &&
        versions.some(({ filed }) => filed <= earlier.filed),
    )
  );
}

/** The difference of two values at the precision they are reported in (`0.94 - 0.71`). */
function difference(longer: number, shorter: number): number {
  const decimals = Math.max(...[longer, shorter].map((v) => String(v).split('.')[1]?.length ?? 0));
  return Number((longer - shorter).toFixed(Math.min(decimals, 20)));
}

/** Days two quarter-long periods share; zero or less when they are apart. */
function sharedDays(a: Duration, b: Duration): number {
  return Math.min(daysBetween(a.start, b.end), daysBetween(b.start, a.end)) + 1;
}

/** The last day of each calendar quarter, by its number. */
const quarterCloses: Readonly<Record<number, string>> = {
  1: '03-31',
  2: '06-30',
  3: '09-30',
  4: '12-31',
};

/**
 * The frame SEC's own rule gives a quarter, and how many days off it ends: the calendar
 * quarter whose last day is nearest its own. It holds for 100,385 of 100,388 framed quarters
 * across 34 filers, 12-week and 16-week ones included, and the other three are ties. SEC
 * frames one quarter under each, the nearest.
 */
function calendarQuarterOf(end: string): { daysOff: number; key: string } {
  const year = Number(end.slice(0, 4));
  const quarter = Math.ceil(Number(end.slice(5, 7)) / 3);
  const closing = quarterCloses[quarter];
  const daysToClose = daysBetween(end, `${year}-${closing}`);
  const daysSinceLast = daysBetween(
    quarter === 1 ? `${year - 1}-12-31` : `${year}-${quarterCloses[quarter - 1]}`,
    end,
  );
  if (daysToClose <= daysSinceLast) return { daysOff: daysToClose, key: `CY${year}Q${quarter}` };
  const key = quarter === 1 ? `CY${year - 1}Q4` : `CY${year}Q${quarter - 1}`;
  return { daysOff: daysSinceLast, key };
}

/**
 * Names rows by the calendar quarter each falls in. One that another quarter holds, by its
 * frame or by ending nearer, is named by its own dates, as SEC leaves it without a frame.
 */
function namePeriods(rows: readonly UnnamedRow[], held: ReadonlySet<string>): QuarterRow[] {
  const placed = rows
    .map((row) => ({ row, ...calendarQuarterOf(row.end) }))
    .sort((a, b) => a.daysOff - b.daysOff);
  const taken = new Set(held);
  return placed.map(({ key, row }) => {
    const period = taken.has(key) ? `${row.start}/${row.end}` : key;
    taken.add(key);
    return { ...row, period };
  });
}

/** A quarter two durations bound, with the durations that bound it. */
interface Candidate extends Duration {
  longer: ReportedPeriod;
  shorter: ReportedPeriod;
}

/**
 * Every quarter left when one duration is taken from another that shares its start (the
 * year less nine months) or its end (a half year less its second quarter).
 */
function candidatesIn(durations: readonly ReportedPeriod[]): Candidate[] {
  const found: Candidate[] = [];
  const pair = (
    group: readonly ReportedPeriod[],
    rest: (longer: ReportedPeriod, shorter: ReportedPeriod) => Duration,
  ) => {
    for (const longer of group) {
      for (const shorter of group) {
        if (daysBetween(longer.start, longer.end) <= daysBetween(shorter.start, shorter.end))
          continue;
        const quarter = rest(longer, shorter);
        if (isQuarterLong(quarter)) found.push({ ...quarter, longer, shorter });
      }
    }
  };
  for (const group of Map.groupBy(durations, ({ start }) => start).values()) {
    pair(group, (longer, shorter) => ({ start: shiftDate(shorter.end, 1), end: longer.end }));
  }
  for (const group of Map.groupBy(durations, ({ end }) => end).values()) {
    pair(group, (longer, shorter) => ({ start: longer.start, end: shiftDate(shorter.start, -1) }));
  }
  return found;
}

/**
 * Whether `shorter` equals the sum of the quarters already in the series, when they cover
 * all of it under its tag. Where they don't add up, the rows come from a restatement that
 * `shorter` predates (or the reverse), and a quarter derived from it would sit among them on
 * another basis: 3M's 2023 quarters were recast for its health-care spin-off, and its
 * original year less its original nine months was not. True when they don't cover it.
 */
function agreesWithRows(
  shorter: DurationFact,
  rows: readonly UnnamedRow[],
  slack: number,
): boolean {
  const parts = rows
    .filter(
      ({ end, start, tag }) => tag === shorter.tag && start >= shorter.start && end <= shorter.end,
    )
    .sort((a, b) => a.start.localeCompare(b.start));
  let next = shorter.start;
  for (const { end, start } of parts) {
    if (start !== next) return true;
    next = shiftDate(end, 1);
  }
  if (next !== shiftDate(shorter.end, 1)) return true;
  const sum = parts.reduce((total, { val }) => total + val, 0);
  return Math.abs(sum - shorter.val) <= slack;
}

/** The value a candidate resolves to: the latest filed pair of its durations that agree. */
function deriveQuarter(
  { end, longer, shorter, start }: Candidate,
  rows: readonly UnnamedRow[],
  durations: readonly ReportedPeriod[],
  changes: readonly string[],
): UnnamedRow | undefined {
  const pairs = longer.versions
    .flatMap((l) => shorter.versions.map((s) => ({ longer: l, shorter: s })))
    .sort(
      (a, b) =>
        b.longer.filed.localeCompare(a.longer.filed) ||
        b.shorter.filed.localeCompare(a.shorter.filed),
    );
  for (const pair of pairs) {
    if (!onOneBasis(pair.longer, pair.shorter, durations, changes)) continue;
    const val = difference(pair.longer.val, pair.shorter.val);
    if (!agreesWithRows(pair.shorter, rows, slackFor(val, pair.shorter))) continue;
    const { frame: _frame, ...filing } = pair.longer;
    return { ...filing, derivedFrom: pair, end, start, val };
  }
  return;
}

/**
 * A concept's quarters: the framed ones, then those the same facts hold with no frame. A
 * quarter the filer reported comes first, then one two reported durations bound, when the
 * tag's quarters add up ({@link quarterSum}). `facts` are the values behind the series, in
 * one unit; `recasts` come from {@link recastDates}. A derived row never replaces or stands
 * beside a reported one for the same dates, whatever the tag. A row without a frame takes
 * the calendar key SEC's rule would give it ({@link calendarQuarterOf}), or its own
 * `start/end` when another row holds that key.
 */
export function quarterlySeries(
  framed: Iterable<FramedUnit>,
  facts: readonly TagPrioritizedUnit[],
  recasts: readonly string[],
): QuarterlySeries {
  const reported: QuarterRow[] = [];
  for (const unit of framed) {
    if (!DURATION_QUARTER_FRAME.test(unit.frame) || !unit.start) continue;
    reported.push({ ...unit, period: unit.frame, start: unit.start });
  }
  const found: UnnamedRow[] = [...reported];
  const covered = (period: Duration) =>
    found.some((row) => sharedDays(row, period) > MAX_OVERLAP_DAYS);

  const lines = [...Map.groupBy(facts, ({ tagIndex }) => tagIndex)]
    .sort(([a], [b]) => a - b)
    .map(([, values]) => reportedPeriods(values));
  for (const period of lines.flat()) {
    if (!isQuarterLong(period) || covered(period)) continue;
    const latest = period.versions.findLast(({ form }) => isInterimForm(form));
    if (latest) found.push(latest);
  }

  const withheld: Duration[] = [];
  for (const periods of lines) {
    const line = periods[0]?.versions[0];
    if (!line || quarterSum(line.tag, line.unit) !== 'always') continue;
    const changes = [...restatementDates(periods), ...recasts];
    for (const candidate of candidatesIn(periods).sort((a, b) => a.end.localeCompare(b.end))) {
      if (covered(candidate)) continue;
      const row = deriveQuarter(candidate, found, periods, changes);
      if (row) found.push(row);
      else withheld.push(candidate);
    }
  }

  const held = new Set(reported.map(({ period }) => period));
  const rows = [...reported, ...namePeriods(found.slice(reported.length), held)].sort((a, b) =>
    b.end.localeCompare(a.end),
  );
  const [newest] = rows;
  const closedThrough = [...rows, ...lines.flat()].reduce(
    (latest, { end }) => (end > latest ? end : latest),
    '',
  );
  return {
    rows,
    gapsSince: (since) =>
      newest
        ? quarterGaps(rows, {
            closedThrough,
            since,
            sum: quarterSum(newest.tag, newest.unit),
            withheld: withheld.filter((period) => !covered(period)),
          })
        : [],
  };
}

/** A line's newest value: the first framed row, or the first quarter when it ends later. */
export function newestValue(
  framed: FramedUnit | undefined,
  quarter: QuarterRow | undefined,
): FramedUnit | QuarterRow | undefined {
  return quarter && quarter.end > (framed?.end ?? '') ? quarter : framed;
}

/** {@link quarterlySeries} of one concept read from a companyfacts payload. */
export function companyQuarterlySeries(
  facts: CompanyFactsResponse,
  { tagSelection, tags, taxonomy }: ConceptTarget,
  { series, unit }: ConceptSeries,
  recasts: readonly string[],
): QuarterlySeries {
  const units = unitsByKey(companyFactsUnits(facts, taxonomy, tags), tagSelection);
  return quarterlySeries(series, units.get(unit) ?? [], recasts);
}

/** The filer's {@link recastDates}, from its net income in a companyfacts payload. */
export function companyRecastDates(
  facts: CompanyFactsResponse,
  taxonomy: ConceptTaxonomy,
): string[] {
  const target = resolveConceptTarget('net_income', taxonomy);
  return recastDates(companyFactsUnits(facts, target.taxonomy, target.tags));
}
