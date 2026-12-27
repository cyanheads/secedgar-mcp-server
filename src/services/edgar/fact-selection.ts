/**
 * @fileoverview Picks facts out of one filing's XBRL and says how they relate: which ones are
 * company-wide values, which break one down along an axis, and whether a breakdown adds up.
 * @module services/edgar/fact-selection
 */

import { tokenizeTagText } from './company-tags.js';
import { halfUnit, type XbrlContext, type XbrlFact } from './xbrl-instance.js';
import { localName } from './xml-nodes.js';

/**
 * How a fact relates to the company-wide value of its tag:
 * - `total`: it is that value, with no dimensions.
 * - `subtotal`: all segments together, before anything is reconciled.
 * - `breakdown`: one part of it along one axis.
 * - `reconciling`: what stands between the segments and the company, such as eliminations.
 * - `cross_tab`: a part along two or more axes at once, such as one segment's eliminations.
 *
 * A check that finds `adds_up_with_reconciling` added up the `breakdown` and `reconciling` rows,
 * so nothing else may be called either.
 */
export type RowType = 'total' | 'subtotal' | 'breakdown' | 'reconciling' | 'cross_tab';

/** Facts of one period are listed in this order. */
const ROW_TYPES: readonly RowType[] = [
  'total',
  'subtotal',
  'breakdown',
  'reconciling',
  'cross_tab',
];

/**
 * The axes filers use for the three breakdowns callers ask for, by local name: `srt` and
 * `us-gaap` have each owned some of them. Collected from every filing in SEC's bulk notes data
 * for 2010 Q3 and September 2026.
 */
const AXIS_KINDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'segment',
    new Set([
      'StatementBusinessSegmentsAxis',
      'SegmentsAxis',
      'SubsegmentsAxis',
      'StatementOperatingActivitiesSegmentAxis',
      'SegmentReportingInformationBySegmentAxis',
    ]),
  ],
  ['product', new Set(['ProductOrServiceAxis', 'ProductsAndServicesAxis'])],
  [
    'geography',
    new Set([
      'StatementGeographicalAxis',
      'GeographicalAreasAxis',
      'GeographicDistributionAxis',
      'EntityWideDisclosureOnGeographicAreasRevenueFromExternalCustomersAttributedToIndividualForeignCountriesAxis',
      'RegionReportingInformationByRegionAxis',
    ]),
  ],
]);

/** Other words for those three. */
const AXIS_KIND_ALIASES: ReadonlyMap<string, string> = new Map([
  ['segments', 'segment'],
  ['business_segment', 'segment'],
  ['products', 'product'],
  ['service', 'product'],
  ['services', 'product'],
  ['geographic', 'geography'],
  ['geographies', 'geography'],
  ['region', 'geography'],
  ['regions', 'geography'],
  ['country', 'geography'],
  ['countries', 'geography'],
]);

/** Axes that say which side of the consolidation a figure is on, not what it is part of. */
const CONSOLIDATION_AXES = new Set(['ConsolidationItemsAxis', 'SegmentConsolidationItemsAxis']);

/** The members that mark a segment's own figure, before anything is reconciled. */
const SEGMENT_SIDE = new Set(['OperatingSegmentsMember', 'ReportableSegmentsMember']);

/** Whether a dimension is one of {@link CONSOLIDATION_AXES}, under any namespace. */
export function isConsolidation({ axis }: { axis: string }): boolean {
  return CONSOLIDATION_AXES.has(localName(axis));
}

export function rowTypeOf({ dimensions }: XbrlContext): RowType {
  if (dimensions.length === 0) return 'total';
  const parts = dimensions.filter((d) => !isConsolidation(d)).length;
  const segmentSide = dimensions.every(
    (d) => !isConsolidation(d) || SEGMENT_SIDE.has(localName(d.member)),
  );
  if (parts === 0) return segmentSide ? 'subtotal' : 'reconciling';
  return parts === 1 && segmentSide ? 'breakdown' : 'cross_tab';
}

/** The member a fact has on an axis of this kind, `undefined` when it has none. */
export function memberOn(
  { dimensions }: XbrlContext,
  kind: 'geography' | 'product' | 'segment',
): string | undefined {
  const axes = AXIS_KINDS.get(kind);
  return dimensions.find(({ axis }) => axes?.has(localName(axis)))?.member;
}

/** Which tags to keep: a set of names, each in one namespace or, with none, in any. */
export type TagFilter = ReadonlyArray<{ tag: string; taxonomy?: string | undefined }>;

export interface FactFilter {
  /** `segment`, `product`, `geography`, or an axis by its name, prefixed or not. */
  axis?: string | undefined;
  tags?: TagFilter | undefined;
}

/** No filing has two tags, or two namespaces, that only their case tells apart. */
function sameName(a: string, b: string): boolean {
  return a.length === b.length && a.toLowerCase() === b.toLowerCase();
}

function matchesTags(fact: XbrlFact, tags: TagFilter | undefined): boolean {
  return (
    !tags ||
    tags.some(
      ({ tag, taxonomy }) =>
        sameName(fact.tag, tag) && (taxonomy === undefined || sameName(fact.taxonomy, taxonomy)),
    )
  );
}

/**
 * The test an `axis` input stands for. `segment` also takes the figures that only reconcile
 * the segments to the company, since without them a bank's segments can't reach its total.
 */
function axisTest(axis: string): (context: XbrlContext) => boolean {
  const word = axis
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const kind = AXIS_KIND_ALIASES.get(word) ?? word;
  const names = AXIS_KINDS.get(kind);
  const wanted = localName(axis.trim()).toLowerCase();
  const onAxis = names
    ? (name: string) => names.has(name)
    : (name: string) => name.toLowerCase() === wanted || name.toLowerCase() === `${wanted}axis`;
  return (context) =>
    context.dimensions.some((d) => onAxis(localName(d.axis))) ||
    (kind === 'segment' &&
      context.dimensions.length > 0 &&
      context.dimensions.every(isConsolidation));
}

/**
 * The facts a filter keeps: newest period first, a year to date before the quarter that ends
 * with it, then by row type. With no filter, all of them in document order.
 */
export function selectFacts(facts: readonly XbrlFact[], filter: FactFilter): XbrlFact[] {
  const { axis, tags } = filter;
  if (!tags && axis === undefined) return [...facts];
  const onAxis = axis === undefined ? undefined : axisTest(axis);
  return facts
    .filter((fact) => matchesTags(fact, tags) && (!onAxis || onAxis(fact.context)))
    .map((fact) => ({ fact, rank: ROW_TYPES.indexOf(rowTypeOf(fact.context)) }))
    .sort(
      (a, b) =>
        compare(b.fact.context.periodEnd, a.fact.context.periodEnd) ||
        compare(a.fact.context.periodStart, b.fact.context.periodStart) ||
        a.rank - b.rank,
    )
    .map(({ fact }) => fact);
}

function compare(a = '', b = ''): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether the parts of one figure along one axis add up to it. */
export interface Breakdown {
  axis: string;
  /** The company-wide value; absent when the filing gives none for these dates. */
  companyTotal?: number;
  periodEnd: string | undefined;
  periodStart: string | undefined;
  result:
    | 'adds_up'
    | 'adds_up_with_reconciling'
    | 'exceeds_total'
    | 'below_total'
    /** Not known: the filing gives no company-wide value, or two that differ. */
    | 'no_total';
  rowsSum: number;
  tag: string;
  taxonomy: string;
  unit: string;
}

type NumberFact = Extract<XbrlFact, { kind: 'number' }>;

/** The values of one tag, unit, and period, sorted into what a check needs. */
interface Series {
  axes: Map<string, NumberFact[]>;
  reconciling: NumberFact[];
  totals: NumberFact[];
}

/** Rates, ratios, and prices, which no breakdown adds up. */
function isAdditive(fact: XbrlFact): fact is NumberFact {
  return fact.kind === 'number' && fact.unit !== undefined && !/\/|^pure$/.test(fact.unit);
}

function seriesKey({ context, tag, taxonomy, unit }: XbrlFact): string {
  return `${taxonomy}:${tag} ${unit} ${context.periodStart} ${context.periodEnd}`;
}

/**
 * Check every breakdown `page` shows a row of, against all the filing's facts: two or more
 * parts of one amount along one axis. Parts can exceed the whole because filers put a subtotal
 * on the same axis as what it holds, and give a segment with and without its sales to others.
 */
export function checkBreakdowns(
  page: readonly XbrlFact[],
  facts: readonly XbrlFact[],
): Breakdown[] {
  const shown = new Map<string, Set<string>>();
  for (const fact of page) {
    const axis = breakdownAxis(fact);
    if (axis === undefined) continue;
    const key = seriesKey(fact);
    const axes = shown.get(key);
    if (axes) axes.add(axis);
    else shown.set(key, new Set([axis]));
  }
  if (shown.size === 0) return [];

  const series = new Map<string, Series>();
  for (const fact of facts) {
    if (!isAdditive(fact)) continue;
    const key = seriesKey(fact);
    if (!shown.has(key)) continue;
    const sorted: Series = series.get(key) ?? { axes: new Map(), reconciling: [], totals: [] };
    series.set(key, sorted);
    const axis = breakdownAxis(fact);
    if (axis !== undefined) {
      const rows = sorted.axes.get(axis);
      if (rows) rows.push(fact);
      else sorted.axes.set(axis, [fact]);
    } else if (fact.context.dimensions.length === 0) {
      sorted.totals.push(fact);
    } else if (rowTypeOf(fact.context) === 'reconciling') {
      sorted.reconciling.push(fact);
    }
  }

  const checks: Breakdown[] = [];
  for (const [key, axes] of shown) {
    const found = series.get(key);
    for (const axis of axes) {
      const rows = found?.axes.get(axis);
      if (found && rows && rows.length > 1) checks.push(checkOne(axis, rows, found));
    }
  }
  return checks;
}

/** The axis an additive fact is a plain part along, `undefined` for any other fact. */
function breakdownAxis(fact: XbrlFact): string | undefined {
  if (!isAdditive(fact) || rowTypeOf(fact.context) !== 'breakdown') return;
  return fact.context.dimensions.find((d) => !isConsolidation(d))?.axis;
}

function checkOne(axis: string, rows: NumberFact[], series: Series): Breakdown {
  const [first] = rows as [NumberFact];
  const { context, tag, taxonomy, unit = '' } = first;
  const rowsSum = sum(rows);
  const check = {
    axis,
    periodEnd: context.periodEnd,
    periodStart: context.periodStart,
    rowsSum,
    tag,
    taxonomy,
    unit,
  };
  const [total, another] = series.totals;
  if (!total || another) return { ...check, result: 'no_total' };
  const reconciling = AXIS_KINDS.get('segment')?.has(localName(axis)) ? series.reconciling : [];
  return {
    ...check,
    companyTotal: total.value,
    result: reaches(rows, total)
      ? 'adds_up'
      : reconciling.length > 0 && reaches([...rows, ...reconciling], total)
        ? 'adds_up_with_reconciling'
        : exceeds(rowsSum, total.value)
          ? 'exceeds_total'
          : 'below_total',
  };
}

/** Whether a sum goes past a total, away from zero: for a loss, a larger loss. */
function exceeds(rowsSum: number, total: number): boolean {
  return total < 0 ? rowsSum < total : rowsSum > total;
}

/** The sum to 15 digits, past which a double's own error shows (0.1 + 0.2). */
function sum(facts: readonly NumberFact[]): number {
  return Number(facts.reduce((total, { value }) => total + value, 0).toPrecision(15));
}

/** Farthest a sum may be from its total and still be called rounding, as a share of the total. */
const ROUNDING_SHARE = 0.02;

/**
 * Whether facts add up to a total, each being off by at most half of its last place. Over many
 * small amounts that allowance grows past the amounts themselves, so a gap of more than one last
 * place also has to be small beside the total.
 */
function reaches(parts: readonly NumberFact[], total: NumberFact): boolean {
  const halves = [...parts, total].map(halfUnit);
  const rounding = halves.reduce((sum, half) => sum + half, 0);
  const gap = Math.abs(sum(parts) - total.value);
  const size = Math.abs(total.value);
  if (gap > rounding + size * 1e-12) return false;
  return gap <= 2 * Math.max(...halves) * (1 + 1e-9) || gap <= size * ROUNDING_SHARE;
}

/** One axis of a set of facts, and how much of the set is on it. */
export interface AxisSummary {
  axis: string;
  facts: number;
  members: number;
}

/** Every axis the facts have, the most used first. */
export function axesOf(facts: readonly XbrlFact[]): AxisSummary[] {
  const axes = new Map<string, { facts: number; members: Set<string> }>();
  for (const { context } of facts) {
    for (const { axis, member } of context.dimensions) {
      const known = axes.get(axis);
      if (known) {
        known.facts++;
        known.members.add(member);
      } else {
        axes.set(axis, { facts: 1, members: new Set([member]) });
      }
    }
  }
  return [...axes]
    .map(([axis, known]) => ({ axis, facts: known.facts, members: known.members.size }))
    .sort((a, b) => b.facts - a.facts || compare(a.axis, b.axis));
}

/** Most tags {@link nearbyTags} names. */
const NEARBY_LIMIT = 10;

/** Words too common in tag names to make two of them alike. */
const COMMON_WORDS = new Set([
  'and',
  'for',
  'from',
  'of',
  'on',
  'or',
  'other',
  'the',
  'to',
  'with',
]);

/** The words of a name that say what it is about, without a plural's `s`. */
function topicWords(name: string): string[] {
  return tokenizeTagText(name)
    .filter((word) => !COMMON_WORDS.has(word))
    .map((word) => word.replace(/s$/, ''));
}

/** Tags to offer in place of one that answered nothing, by why each is offered. */
export interface NearbyTags {
  /** Share a word with it, those sharing the most first. */
  alike: string[];
  /**
   * Give the same company-wide value for the same dates. A filer can report one line under one
   * tag for the company and another for its segments.
   */
  sameTotal: string[];
}

/** The tags that do answer `axis`, or that the filing has at all, nearest to `concept`. */
export function nearbyTags(
  facts: readonly XbrlFact[],
  { axis, concept, tags }: FactFilter & { concept: string },
): NearbyTags {
  const amounts = new Set<string>();
  for (const fact of facts) {
    const amount = matchesTags(fact, tags) && companyAmount(fact);
    if (amount) amounts.add(amount);
  }
  const words = new Set(topicWords(concept));
  const onAxis = axis === undefined ? undefined : axisTest(axis);
  const sharedWords = new Map<string, number>();
  const sameTotal = new Set<string>();
  for (const fact of facts) {
    if (matchesTags(fact, tags)) continue;
    const name = `${fact.taxonomy}:${fact.tag}`;
    const amount = companyAmount(fact);
    if (amount && amounts.has(amount)) sameTotal.add(name);
    if (!sharedWords.has(name) && (!onAxis || onAxis(fact.context))) {
      sharedWords.set(name, topicWords(fact.tag).filter((word) => words.has(word)).length);
    }
  }
  const same = [...sharedWords.keys()].filter((name) => sameTotal.has(name));
  const alike = [...sharedWords]
    .filter(([name, shared]) => shared > 0 && !sameTotal.has(name))
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);
  return {
    alike: alike.slice(0, Math.max(0, NEARBY_LIMIT - same.length)),
    sameTotal: same.slice(0, NEARBY_LIMIT),
  };
}

/** A company-wide amount with its unit and dates, as one string; `undefined` for any other fact and for zero. */
function companyAmount(fact: XbrlFact): string | undefined {
  if (!isAdditive(fact) || fact.value === 0 || fact.context.dimensions.length > 0) return;
  return `${fact.value} ${fact.unit} ${fact.context.periodStart} ${fact.context.periodEnd}`;
}
