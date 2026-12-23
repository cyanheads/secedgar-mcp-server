/**
 * @fileoverview The interior holes of an annual series and what fills them (#342). SEC
 * frames one fiscal year per calendar key and a filer can report a year under another
 * tag, so consecutive annual rows are not always consecutive years. A hole is found by
 * dates, never by the number in a `CY` key: a year end near a month's turn moves between
 * keys while no year is missing. It reads facts already in hand and sends nothing.
 * @module services/edgar/series-holes
 */

import {
  type FramedUnit,
  formatExactAmount,
  matchesPeriodType,
  OR,
  type RelatedTagReading,
  type SourcedUnit,
  type TagPrioritizedUnit,
} from './concept-series.js';
import {
  DAY_MS,
  dayOfYear,
  daysBetween,
  FISCAL_YEAR_END_TOLERANCE_DAYS,
  isAnnualReportForm,
  onFiscalYearEnd,
} from './fact-periods.js';
import { AND } from './fiscal-periods.js';
import { firstReported, indexPeriodFacts } from './series-revisions.js';

/** Days between one annual row's end and the next one's start that are no hole. */
const MAX_SEAM_DAYS = 30;
/** A 53-week year runs 371 days; anything past this is a cumulative figure, not a year. */
const MAX_YEAR_DAYS = 380;
/** A period shorter than this, its last day counted, is less than a full fiscal year. */
const MIN_FULL_YEAR_DAYS = 350;

/** A duration, or a date when `start` is absent. */
interface Period {
  end: string;
  start?: string;
}

/** One annual row of a series; `period` is its aligned column key when it differs from `frame`. */
export interface AnnualSeriesRow extends FramedUnit {
  period?: string;
}

/** The dates between two consecutive annual rows that neither covers. */
interface Hole {
  newer: AnnualSeriesRow;
  older: AnnualSeriesRow;
  /** One duration, or each fiscal-year end no balance falls on. */
  open: Period[];
}

/** Surface wording target for {@link annualHoleCaveat}. */
export type AnnualHoleTarget = 'get_financials' | 'compare_companies';

/** What a series' holes are checked against. */
export interface AnnualHoleSources {
  /** Related tags whose definition another caveat on the same line already gives. */
  defined?: readonly string[];
  /** Every fact read under the concept's own tags, framed or not. */
  facts: readonly TagPrioritizedUnit[];
  /**
   * The aligned period key a fact maps to in the caller's matrix when it differs from
   * `fact.frame` (e.g., `compare_companies` mapping fiscal-year-end instants to `CY2023`).
   */
  periodOf?: (fact: SourcedUnit) => string | undefined;
  related: readonly RelatedTagReading[];
  /** Surface wording: `'get_financials'` (default) uses `row`/`as concept`; `'compare_companies'` uses `cell`/`in concepts`. */
  target?: AnnualHoleTarget;
  /** Related tags whose read failed. */
  unread?: readonly string[];
  /** The filer's fiscal-year ends; a series of balances shows no hole without them. */
  yearEnds?: readonly string[];
}

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The runs of dates between `lastEnd` and `nextStart` that no `filled` duration covers. */
function openSpans(lastEnd: string, nextStart: string, filled: readonly Period[] = []): Period[] {
  const spans: Period[] = [];
  let covered = lastEnd;
  const starts = filled
    .flatMap(({ end, start }) =>
      start && start < nextStart && end > lastEnd ? [{ end, start }] : [],
    )
    .sort((a, b) => a.start.localeCompare(b.start));
  for (const { end, start } of [...starts, { end: nextStart, start: nextStart }]) {
    if (daysBetween(covered, start) > MAX_SEAM_DAYS) {
      spans.push({ start: shiftDate(covered, 1), end: shiftDate(start, -1) });
    }
    if (end > covered) covered = end;
  }
  return spans;
}

/** Whether two dates name one fiscal-year end of a 52/53-week filer. */
function sameYearEnd(a: string, b: string): boolean {
  return Math.abs(daysBetween(a, b)) <= FISCAL_YEAR_END_TOLERANCE_DAYS;
}

/** Whether `date` is a fiscal-year end past `earlier` rather than the same one. */
function laterYearEnd(date: string, earlier: string): boolean {
  return date > earlier && !sameYearEnd(date, earlier);
}

/** What `filled` leaves of a hole's open periods. */
function stillOpen(open: readonly Period[], filled: readonly Period[]): Period[] {
  return open.flatMap((period) => {
    if (period.start) {
      return openSpans(shiftDate(period.start, -1), shiftDate(period.end, 1), filled);
    }
    return filled.some(({ end }) => sameYearEnd(end, period.end)) ? [] : [period];
  });
}

/** Every hole in an annual series, oldest first. */
function findHoles(rows: readonly AnnualSeriesRow[], yearEnds: readonly string[]): Hole[] {
  const sorted = [...rows].sort((a, b) => a.end.localeCompare(b.end));
  return sorted.flatMap((newer, i) => {
    const older = sorted[i - 1];
    if (!older) return [];
    if (newer.start) {
      const open = openSpans(older.end, newer.start);
      return open.length > 0 ? [{ newer, older, open }] : [];
    }
    const missing: Period[] = [];
    for (const end of yearEnds) {
      const last = missing.at(-1)?.end ?? older.end;
      if (laterYearEnd(end, last) && laterYearEnd(newer.end, end)) missing.push({ end });
    }
    return missing.length > 0 ? [{ newer, older, open: missing }] : [];
  });
}

/** Whether a fact reports a period that lies in an open one, give or take a week. */
function liesIn(fact: Period, open: Period): boolean {
  if (!open.start || !fact.start) {
    return open.start === fact.start && sameYearEnd(fact.end, open.end);
  }
  const days = daysBetween(fact.start, fact.end);
  return (
    days > MAX_SEAM_DAYS &&
    days <= MAX_YEAR_DAYS &&
    daysBetween(open.start, fact.start) >= -FISCAL_YEAR_END_TOLERANCE_DAYS &&
    daysBetween(fact.end, open.end) >= -FISCAL_YEAR_END_TOLERANCE_DAYS
  );
}

function overlaps(a: Period, b: Period): boolean {
  if (!a.start || !b.start) return sameYearEnd(a.end, b.end);
  const shared = Math.min(
    daysBetween(a.start, a.end),
    daysBetween(a.start, b.end),
    daysBetween(b.start, a.end),
    daysBetween(b.start, b.end),
  );
  return shared > FISCAL_YEAR_END_TOLERANCE_DAYS;
}

/**
 * The facts that fill a hole's open periods without overlapping, oldest first. A period
 * ending on the filer's own year end goes ahead of a trailing year from the same report,
 * and a longer one ahead of its parts; within one period the preferred tag wins, then
 * the latest filing, as in the series itself.
 */
function fillsFor<T extends SourcedUnit & { tagIndex?: number }>(
  { newer, older }: Hole,
  open: readonly Period[],
  facts: readonly T[],
): T[] {
  const nextYearEnd = newer.start ? shiftDate(newer.start, -1) : newer.end;
  const yearEndDays = [older.end, nextYearEnd].map(dayOfYear);
  const ranked = facts
    .filter((fact) => open.some((period) => liesIn(fact, period)))
    .map((fact) => ({
      fact,
      months: fact.start ? Math.round(daysBetween(fact.start, fact.end) / 30) : 0,
      offCycle: yearEndDays.some((day) => onFiscalYearEnd(fact.end, day)) ? 0 : 1,
    }))
    .sort(
      (a, b) =>
        a.offCycle - b.offCycle ||
        b.months - a.months ||
        (a.fact.tagIndex ?? 0) - (b.fact.tagIndex ?? 0) ||
        b.fact.filed.localeCompare(a.fact.filed),
    );
  const fills: T[] = [];
  for (const { fact } of ranked) {
    if (!fills.some((fill) => overlaps(fill, fact))) fills.push(fact);
  }
  return fills.sort((a, b) => a.end.localeCompare(b.end));
}

const dates = ({ end, start }: Period) => (start ? `${start} to ${end}` : end);

/** `214 days, less than a full year` for a duration that is, else `undefined`. */
function partialYear({ end, start }: Period): string | undefined {
  if (!start) return;
  const days = daysBetween(start, end) + 1;
  return days < MIN_FULL_YEAR_DAYS ? `${days} days, less than a full year` : undefined;
}

/** Names items one by one, and three or more at consecutive positions as `first to last`. */
function nameRuns(items: readonly { at?: number | undefined; name: string }[]): string[] {
  const names: string[] = [];
  for (let i = 0; i < items.length; ) {
    const first = items[i];
    let last = i;
    while (first?.at !== undefined && items[last + 1]?.at === first.at + (last + 1 - i)) last++;
    if (last - i >= 2) names.push(`${first?.name} to ${items[last]?.name}`);
    else names.push(...items.slice(i, last + 1).map(({ name }) => name));
    i = last + 1;
  }
  return names;
}

/**
 * Values under the concept's own tags: each tag's, then why none of them is a row or cell.
 * A restated one gives its first value too, as a restated row does (#337): Western Digital's
 * fiscal 2023 is on the post-separation basis and the row before it is not.
 */
function describeOwnFills(
  fills: readonly TagPrioritizedUnit[],
  rows: readonly AnnualSeriesRow[],
  facts: readonly TagPrioritizedUnit[],
  item: 'row' | 'cell',
  periodOf?: (fact: SourcedUnit) => string | undefined,
): string[] {
  if (fills.length === 0) return [];
  const sentences: string[] = [];
  const periodFacts = indexPeriodFacts(facts);
  for (const [tag, values] of Map.groupBy(fills, (fill) => fill.tag)) {
    const each = values.map((fill) => {
      const partial = partialYear(fill);
      const first = firstReported(fill, periodFacts);
      const about = [
        ...(partial ? [partial] : []),
        `${fill.form} filed ${fill.filed}, ${fill.accn}`,
        ...(first ? [`first reported as ${formatExactAmount(first.val)} ${fill.unit}`] : []),
      ];
      return `${formatExactAmount(fill.val)} ${fill.unit} ${fill.start ? 'for' : 'on'} ${dates(fill)} (${about.join('; ')})`;
    });
    sentences.push(`${tag} reports ${each.join('; ')}.`);
  }

  const unframed: TagPrioritizedUnit[] = [];
  const setAside = new Set<string>();
  for (const fill of fills) {
    const framed = facts.find(
      (fact) =>
        fact.frame &&
        fact.tag === fill.tag &&
        fact.unit === fill.unit &&
        fact.start === fill.start &&
        fact.end === fill.end,
    );
    const frame = framed?.frame;
    if (!framed || !frame) {
      unframed.push(fill);
      continue;
    }
    const sameFrame = rows.some((row) => row.frame === frame);
    const key = sameFrame ? frame : periodOf?.(framed);
    if (sameFrame || (Boolean(key) && rows.some((row) => (row.period ?? row.frame) === key))) {
      const subject =
        key && key !== frame
          ? `${dates(fill)} aligns to ${key} (frame ${frame})`
          : `SEC frames ${dates(fill)} as ${frame}`;
      sentences.push(`${subject}, the key another ${item} holds, so no ${item} holds it.`);
    } else if (fill.start && matchesPeriodType(frame, 'quarterly')) {
      sentences.push(
        `SEC frames ${dates(fill)} as ${frame}, a quarter, so no annual ${item} holds it.`,
      );
    } else {
      setAside.add(fill.tag);
    }
  }
  if (unframed.length > 0) {
    const noun = unframed[0]?.start ? 'period' : 'date';
    const named =
      unframed.length < fills.length
        ? AND.format(unframed.map(dates))
        : unframed.length === 1
          ? `that ${noun}`
          : `those ${noun}s`;
    sentences.push(
      `SEC gives ${named} no frame, so no ${item} holds ${unframed.length === 1 ? 'it' : 'them'}.`,
    );
  }
  if (setAside.size > 0) {
    sentences.push(`This series reads one tag and leaves ${AND.format([...setAside])} out.`);
  }
  return sentences;
}

/** The periods a related tag holds, then its definition unless `defined`. */
function describeRelatedFills(
  { note, tag }: RelatedTagReading,
  fills: readonly SourcedUnit[],
  positions: ReadonlyMap<string, number>,
  defined: boolean,
  target: AnnualHoleTarget,
): string[] {
  const held = nameRuns(
    fills.map((fill) => {
      if (!fill.start) return { at: positions.get(fill.end), name: fill.end };
      if (fill.frame) return { at: Number(fill.frame.slice(2)), name: fill.frame };
      const partial = partialYear(fill);
      return { name: `${dates(fill)}${partial ? ` (${partial})` : ''}` };
    }),
  );
  const recipe =
    target === 'compare_companies'
      ? `Pass "${tag}" in concepts to read it.`
      : `Pass "${tag}" as concept to read it.`;
  return [
    `The related tag ${tag} holds ${AND.format(held)}.`,
    ...(defined
      ? []
      : [
          `It has a different definition and is never substituted for this concept: ${note} ${recipe}`,
        ]),
  ];
}

/**
 * One caveat naming each interior hole of a full annual series, oldest first, and what
 * fills it (#342, #344), or `undefined` when consecutive rows are consecutive years. In
 * order: a value under the concept's own tags from an annual report, which has no row
 * because SEC gives it no frame or because another period holds its key; the periods a
 * related tag holds in the same unit; a related tag whose read failed; else that no tag
 * holds one. `rows` are every annual row, not the ones a `limit` or `periods` shows, all
 * in one unit.
 */
export function annualHoleCaveat(
  rows: readonly AnnualSeriesRow[],
  {
    defined = [],
    facts,
    periodOf,
    related,
    target = 'get_financials',
    unread = [],
    yearEnds = [],
  }: AnnualHoleSources,
): string | undefined {
  const holes = findHoles(rows, yearEnds);
  const unit = rows[0]?.unit;
  if (holes.length === 0) return;
  const fromAnnualReport = (fact: SourcedUnit) =>
    fact.unit === unit && isAnnualReportForm(fact.form);

  /** Position of each open year end, with a step between holes, so a run never spans a row. */
  const positions = new Map<string, number>();
  const own: TagPrioritizedUnit[] = [];
  const held = new Map<RelatedTagReading, SourcedUnit[]>();
  const left: Period[] = [];
  for (const [i, hole] of holes.entries()) {
    for (const { end } of hole.open) positions.set(end, positions.size + i);
    const ownFills = fillsFor(hole, hole.open, facts.filter(fromAnnualReport));
    own.push(...ownFills);
    const rest = stillOpen(hole.open, ownFills);
    const relatedFills = related.flatMap((reading) => {
      const framed = fillsFor(
        hole,
        rest,
        reading.series.filter(
          (row) => row.unit === unit && (!row.start || matchesPeriodType(row.frame, 'annual')),
        ),
      );
      const unframed = fillsFor(
        hole,
        stillOpen(rest, framed),
        reading.facts.filter(fromAnnualReport),
      );
      const fills = [...framed, ...unframed].sort((a, b) => a.end.localeCompare(b.end));
      if (fills.length > 0) held.set(reading, [...(held.get(reading) ?? []), ...fills]);
      return fills;
    });
    left.push(...stillOpen(rest, relatedFills));
  }

  const balances = rows[0]?.start === undefined;
  const item = target === 'compare_companies' ? 'cell' : 'row';
  const nameOpen = (periods: readonly Period[]) =>
    nameRuns(periods.map((period) => ({ at: positions.get(period.end), name: dates(period) })));
  const lead = holes.map(({ newer, older, open }) => {
    const named = balances
      ? `the fiscal-year end${open.length > 1 ? 's' : ''} ${AND.format(nameOpen(open))}`
      : AND.format(open.map(dates));
    return `${named}, between ${older.period ?? older.frame} and ${newer.period ?? newer.frame}`;
  });
  const sentences = [
    `No annual ${item} ${balances ? 'falls on' : 'covers'} ${lead.join('; ')}.`,
    ...describeOwnFills(own, rows, facts, item, periodOf),
    ...[...held].flatMap(([reading, fills]) =>
      describeRelatedFills(reading, fills, positions, defined.includes(reading.tag), target),
    ),
  ];
  if (left.length > 0) {
    const noun = balances ? 'date' : 'period';
    const unfilled = own.length === 0 && held.size === 0;
    const open = unfilled
      ? left.length === 1
        ? `that ${noun}`
        : `any of those ${noun}s`
      : OR.format(balances ? nameOpen(left) : left.map(dates));
    sentences.push(
      unread.length > 0
        ? `No tag read reports ${open} in an annual report. Reading the related tag${unread.length > 1 ? 's' : ''} ${AND.format(unread)} failed, so whether ${unread.length > 1 ? 'they hold' : 'it holds'} ${open} is unknown. Retry to check.`
        : `No tag of this concept, or related tag, reports ${open} in an annual report.`,
    );
  }
  return sentences.join(' ');
}
