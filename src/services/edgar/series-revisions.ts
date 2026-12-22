/**
 * @fileoverview What later filings changed in a series (#337). A series keeps the
 * latest-filed value of each period, so it can mix reporting bases after a spin-off, a
 * stock split, or a restatement. This module looks up every value SEC's XBRL data holds
 * for one period, finds the value first reported for a row, and names the consecutive
 * rows a restatement separates. It reads facts already in hand and sends nothing.
 * @module services/edgar/series-revisions
 */

import {
  formatExactAmount,
  matchesPeriodType,
  type PeriodType,
  type SourcedUnit,
} from './concept-series.js';
import { daysBetween, isProxyForm } from './fact-periods.js';
import { AND } from './fiscal-periods.js';

/** A value as a tool shows it: `period` is the key its row or cell carries. */
export interface SeriesRow extends SourcedUnit {
  period: string;
}

/** A filer's facts grouped by the period each reports, oldest filing first ({@link indexPeriodFacts}). */
export type PeriodFactIndex = ReadonlyMap<string, readonly SourcedUnit[]>;

/**
 * One period of one line. SEC frames a single fact per period, so an earlier value has
 * no `frame` and only the dates match it to the row that replaced it.
 */
function periodKey({ end, start, tag, unit }: SourcedUnit): string {
  return `${tag}|${unit}|${start ?? ''}|${end}`;
}

/**
 * Groups facts by tag, unit, `start`, and `end`, each group oldest filing first. Proxy
 * statements are left out: theirs is never the filer's own report of a period (#123).
 */
export function indexPeriodFacts(facts: Iterable<SourcedUnit>): PeriodFactIndex {
  const index = new Map<string, SourcedUnit[]>();
  for (const fact of facts) {
    if (isProxyForm(fact.form)) continue;
    const key = periodKey(fact);
    const group = index.get(key);
    if (group) group.push(fact);
    else index.set(key, [fact]);
  }
  for (const group of index.values()) {
    group.sort((a, b) => a.filed.localeCompare(b.filed) || a.accn.localeCompare(b.accn));
  }
  return index;
}

/** The unit a filer rounded a value to, millions or thousands; 0 when the value shows neither. */
function roundedTo(value: number): number {
  if (value === 0) return 0;
  return [1_000_000, 1_000].find((unit) => value % unit === 0) ?? 0;
}

/**
 * The earliest fact for a row's period when its value is not the row's, else
 * `undefined`. A difference smaller than the coarser value's own unit is rounding, not a
 * revision: Tesla's 2018 net loss was filed as 976,091,000 and later as 976,000,000.
 */
export function firstReported(row: SourcedUnit, index: PeriodFactIndex): SourcedUnit | undefined {
  const first = index.get(periodKey(row))?.[0];
  if (!first || first.val === row.val) return;
  const rounding = Math.max(roundedTo(first.val), roundedTo(row.val));
  return Math.abs(first.val - row.val) < rounding ? undefined : first;
}

/** A restatement moves a value by at least this share of it to count as a basis change. */
const MIN_BASIS_SHIFT = 0.01;

/**
 * A 10-Q repeats only the year-ago quarter, so one restatement reaches a quarterly
 * series one filing at a time. Across 23 filers, quarters restated up to this many days
 * apart moved alike; the next pairs, a year apart, mostly did not.
 */
const ONE_RESTATEMENT_DAYS = 340;

/** Two consecutive rows a restatement separates. */
interface BasisBreak {
  /** The revised row's value before the restatement. */
  earlier: number;
  /** Whether `earlier` comes from the filing behind `other`. */
  likeForLike: boolean;
  /** The row no filing reports on the new basis. */
  other: SeriesRow;
  /** The first fact to give the revised row's current value. */
  restatement: SourcedUnit;
  revised: SeriesRow;
}

/**
 * The break a restatement of `revised` opens against its neighbor `other`, or
 * `undefined` when `other` was reported by the restating filing or a later one, the
 * value moved by less than {@link MIN_BASIS_SHIFT}, or `repeats` holds and both rows
 * were restated within {@link ONE_RESTATEMENT_DAYS}.
 */
function breakBetween(
  revised: SeriesRow,
  other: SeriesRow,
  index: PeriodFactIndex,
  repeats: boolean,
): BasisBreak | undefined {
  if (!firstReported(revised, index)) return;
  const facts = index.get(periodKey(revised)) ?? [];
  const at = facts.findIndex(({ val }) => val === revised.val);
  const restatement = facts[at];
  const last = facts[at - 1];
  if (!restatement || !last) return;

  const others = index.get(periodKey(other)) ?? [];
  if ((others.at(-1) ?? other).filed >= restatement.filed) return;
  if (repeats && firstReported(other, index)) {
    const restated = others.find(({ val }) => val === other.val) ?? other;
    if (Math.abs(daysBetween(restated.filed, restatement.filed)) <= ONE_RESTATEMENT_DAYS) return;
  }

  const like = facts.find(({ accn }) => accn === other.accn);
  const earlier = (like ?? last).val;
  // The margin keeps a move of exactly 1% on a per-share value from falling to float error.
  if (Math.abs(revised.val / earlier - 1) < MIN_BASIS_SHIFT - 1e-9) return;
  return { earlier, likeForLike: like !== undefined, other, restatement, revised };
}

/** Rows whose changes a reader compares: years, shorter durations, or balances. */
function periodKind(row: SeriesRow): 'annual' | 'instant' | 'interim' {
  if (!row.start) return 'instant';
  return row.frame && matchesPeriodType(row.frame, 'annual') ? 'annual' : 'interim';
}

/**
 * One restated row and the one or two neighbors it breaks from, as `A to B` or
 * `A to B to C`. "On a period's basis" is as that period's own source filing reported the
 * restated one; the last value before the restatement is given where a neighbor's filing
 * has none, unless it repeats one already given.
 */
function describeBreaks(
  revised: SeriesRow,
  restatement: SourcedUnit,
  breaks: readonly BasisBreak[],
): string {
  const chain = [revised, ...breaks.map(({ other }) => other)]
    .sort((a, b) => a.end.localeCompare(b.end))
    .map(({ period }) => period);
  const like = breaks.filter(({ likeForLike }) => likeForLike);
  const last = breaks.find(
    ({ earlier, likeForLike }) => !likeForLike && !like.some((other) => other.earlier === earlier),
  );
  const before = [
    ...[...Map.groupBy(like, ({ earlier }) => earlier)].map(
      ([value, sharing]) =>
        `is ${formatExactAmount(value)} on ${AND.format(sharing.map(({ other }) => `${other.period}'s`))} basis`,
    ),
    ...(last ? [`was last ${formatExactAmount(last.earlier)}`] : []),
  ].join(' and ');
  return `${chain.join(' to ')}: ${revised.period} ${before}, restated to ${formatExactAmount(revised.val)} by the ${restatement.form} filed ${restatement.filed} (${restatement.accn}).`;
}

/**
 * One caveat naming each pair of consecutive rows, under one tag, that may not be on the
 * same basis (#337), oldest pair first, or `undefined` for none. `rows` are the ones the
 * caller shows, newest first, and `index` holds the facts they came from. It says "may":
 * a filing can restate one period of two the event left alike, and only the filer's own
 * comparatives show which. Under `all`, years are compared with years and quarters with
 * quarters.
 */
export function basisBreakCaveat(
  rows: readonly SeriesRow[],
  index: PeriodFactIndex,
  periodType: PeriodType | 'ytd',
): string | undefined {
  const breaks: BasisBreak[] = [];
  for (const [kind, line] of Map.groupBy(rows, periodKind)) {
    /** Annual reports restate every comparative year at once; interim reports do not. */
    const repeats = kind === 'interim' || (kind === 'instant' && periodType !== 'annual');
    for (const [i, newer] of line.entries()) {
      const older = line[i + 1];
      if (!older || older.tag !== newer.tag || older.unit !== newer.unit) continue;
      const found =
        breakBetween(newer, older, index, repeats) ?? breakBetween(older, newer, index, repeats);
      if (found) breaks.push(found);
    }
  }
  if (breaks.length === 0) return;
  const described = [...Map.groupBy(breaks, ({ revised }) => revised)]
    .sort(([a], [b]) => a.end.localeCompare(b.end))
    .flatMap(([revised, around]) =>
      around[0] ? [describeBreaks(revised, around[0].restatement, around)] : [],
    );
  return `These consecutive values (${rows[0]?.unit}) may not be on the same basis, so the change between them may not be growth: a filing restated one, and no financial report since gives the other under this tag. ${described.join(' ')}`;
}
