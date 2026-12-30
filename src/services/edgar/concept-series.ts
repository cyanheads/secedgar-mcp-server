/**
 * @fileoverview Frame-aligned XBRL series resolution, shared by every tool that
 * reads company facts. One value per standard calendar period: entries without a
 * `frame` are dropped, a frame held by a proxy statement is answered with the
 * filer's reporting-form fact for the same period, same-frame collisions resolve
 * by tag priority (index 0 = the preferred total), and ties within one tag
 * resolve to the latest `filed` date so a restatement replaces the original.
 * Frames compete only within one unit key, and a series is read in one unit.
 * Every resolved value names the tag and unit key it was read under. Extracted
 * from `get_financials` so the snapshot and comparison tools produce numbers
 * identical to it rather than re-implementing the rules. Year-to-date values —
 * interim-report durations SEC frames as neither a quarter nor a year — resolve
 * to a series of their own, one per interval under the same tag rule.
 * @module services/edgar/concept-series
 */

import { listConcepts, resolveConcept, resolveConceptTarget } from './concept-map.js';
import {
  dayOfYear,
  daysBetween,
  filerFiscalYearEnds,
  filerFiscalYearEndsWithComparatives,
  isProxyForm,
  isQuarterlyForm,
  isYearLong,
  isYearToDate,
  onFiscalYearEnd,
} from './fact-periods.js';
import { AND, DURATION_QUARTER_FRAME } from './fiscal-periods.js';
import type {
  CompanyConceptUnit,
  CompanyFactsConcept,
  CompanyFactsResponse,
  ConceptTaxonomy,
  FilingsRecent,
  RelatedTag,
  TagSelection,
} from './types.js';

/** A reported value carrying where it was read from. */
export interface SourcedUnit extends CompanyConceptUnit {
  /** XBRL tag the value was reported under. */
  tag: string;
  /** Unit-of-measure key the value sat under in the payload (`USD`, `EUR`, `shares`). */
  unit: string;
}

/** A reported value carrying the priority index of the tag that produced it. */
export interface TagPrioritizedUnit extends SourcedUnit {
  /** Position of the source tag in the concept's tag array. Lower wins a collision. */
  tagIndex: number;
}

/** A reported value guaranteed to carry a standard calendar-period frame. */
export interface FramedUnit extends SourcedUnit {
  frame: string;
}

/**
 * A year-to-date value ({@link isYearToDate}). SEC frames no such duration, so its
 * period key is the ISO 8601 interval of its own dates.
 */
export interface YtdUnit extends SourcedUnit {
  /** `start/end` — e.g. `2025-01-01/2025-06-30`. */
  period: string;
  start: string;
}

/** The period a caveat names a value by: its frame, or a year-to-date value's interval (#284). */
function periodName(unit: FramedUnit | YtdUnit): string {
  return 'period' in unit ? unit.period : unit.frame;
}

/**
 * Period filter applied to a frame series. Year-to-date values carry no frame and
 * are a series of their own ({@link resolveYtdSeriesByUnit}), never filtered here.
 */
export type PeriodType = 'annual' | 'quarterly' | 'all';

/**
 * SEC stamps a retired element's retirement date into the taxonomy label it
 * serves with every companyconcept and companyfacts payload — e.g.
 * `"Sales Revenue, Goods, Net (Deprecated 2018-01-31)"`. Matching it is the whole
 * staleness signal; no extra upstream call is involved.
 */
const DEPRECATED_LABEL = /\(Deprecated\s+(\d{4}-\d{2}-\d{2})\)/i;

/** Annual duration frame — `CY2023`. */
const ANNUAL_FRAME = /^CY\d{4}$/;

/** Quarterly frame — `CY2023Q3` (duration) or `CY2023Q3I` (instant). */
const QUARTERLY_FRAME = /^CY\d{4}Q\d/;

/** Instant frame — `CY2023Q3I`. */
const INSTANT_FRAME = /^CY\d{4}Q\dI$/;

/**
 * Whether a value is dated rather than accumulated. SEC frames a duration of a few weeks, such
 * as a new company's first, as an instant too (`CY2025Q3I` for 2025-09-18 to 2025-09-30), and
 * that one has a start.
 */
export function isSnapshot({ frame, start }: FramedUnit): boolean {
  return INSTANT_FRAME.test(frame) && !start;
}

/** A duration SEC assigned an instant frame, readable by frame but never comparable as a full period. */
export function isShortDuration({ frame, start }: FramedUnit): boolean {
  return Boolean(start) && INSTANT_FRAME.test(frame);
}

/**
 * The latest-filed fact reporting the same period (`start` and `end`) as a
 * frame holder, from a form that is neither a proxy statement nor — when the
 * holder is a quarterly report — another quarterly report. `sameSeries` must
 * already be scoped to the holder's tag and unit key — a
 * multi-currency filer frames one period under two units.
 */
function reportingFormTwin<T extends CompanyConceptUnit>(
  holder: T,
  sameSeries: readonly T[],
): T | undefined {
  const quarterlyHolder = isQuarterlyForm(holder.form);
  let twin: T | undefined;
  for (const candidate of sameSeries) {
    if (isProxyForm(candidate.form)) continue;
    if (quarterlyHolder && isQuarterlyForm(candidate.form)) continue;
    if (candidate.end !== holder.end || candidate.start !== holder.start) continue;
    if (!twin || candidate.filed > twin.filed) twin = candidate;
  }
  return twin;
}

/**
 * Supplies the filer's fiscal-year ends ({@link fiscalYearEnds}) for a
 * 10-Q-held annual frame whose own tag and unit hold nothing to test it
 * against. Called only for such a frame, so a caller can defer the read until
 * one turns up; `undefined` (the ends are not at hand) keeps the frame untested.
 */
export type FiscalYearEndsSource = () => readonly string[] | undefined;

/**
 * Whether a quarterly report's year-long fact covers a closed fiscal year. It
 * must have ended before the report was filed, and its end must fall within a
 * week of a fiscal-year end — a trailing-twelve-month figure ends on a fiscal
 * quarter end instead.
 *
 * The fiscal-year ends come from the same series first: the end of every
 * year-long fact from a form that is neither a quarterly report nor a proxy.
 * When the series holds none (Amazon reports one exchange-rate tag only in a
 * single 10-Q), they come from the filer's annual reports ({@link
 * fiscalYearEnds}). `undefined` when nothing can test it: the filer has none, or the
 * caller does not hold them (#148).
 */
function closesFiscalYear(
  holder: CompanyConceptUnit,
  sameSeries: readonly CompanyConceptUnit[],
  filerYearEnds?: FiscalYearEndsSource,
): boolean | undefined {
  if (holder.end >= holder.filed) return false;
  const holderDay = dayOfYear(holder.end);
  let sawFiscalYear = false;
  for (const candidate of sameSeries) {
    if (isQuarterlyForm(candidate.form) || isProxyForm(candidate.form) || !isYearLong(candidate)) {
      continue;
    }
    sawFiscalYear = true;
    if (onFiscalYearEnd(candidate.end, holderDay)) return true;
  }
  if (sawFiscalYear) return false;
  const ends = filerYearEnds?.();
  if (!ends?.length) return;
  return ends.some((end) => onFiscalYearEnd(end, holderDay));
}

/**
 * The fact a frame should resolve to, or `undefined` when the frame holds no
 * value for that period. Two holder forms are corrected; every other form keeps
 * its frame — an 8-K recast carries a restatement no later periodic report
 * repeats (Bank of America's CY2013 is 10,539M from its 2016 8-K against
 * 11,431M in the 10-K before it).
 *
 * - A proxy statement (#123): the latest reporting-form fact for the same
 *   period, else the proxy value, which is still the filer's reported figure.
 * - A quarterly report holding an annual `CY####` frame (#142): the latest
 *   same-period fact from a form that is neither a quarterly report nor a proxy
 *   statement (the 10-K, in practice), else the holder when it covers a
 *   closed fiscal year a later 10-Q happens to disclose ({@link closesFiscalYear}),
 *   or when nothing can test it, else nothing — a trailing-twelve-month or
 *   unfinished-year figure is not an annual value. Quarterly and instant frames from
 *   10-Qs are untouched.
 *
 * `sameSeries` is the holder's tag under its unit key. `filerYearEnds` is asked
 * only when that series holds nothing to test a 10-Q-held year against (#148).
 */
export function frameHolderFact<T extends CompanyConceptUnit>(
  holder: T,
  sameSeries: readonly T[],
  filerYearEnds?: FiscalYearEndsSource,
): T | undefined {
  if (isProxyForm(holder.form)) return reportingFormTwin(holder, sameSeries) ?? holder;
  if (isQuarterlyForm(holder.form) && holder.frame && ANNUAL_FRAME.test(holder.frame)) {
    return (
      reportingFormTwin(holder, sameSeries) ??
      (closesFiscalYear(holder, sameSeries, filerYearEnds) === false ? undefined : holder)
    );
  }
  return holder;
}

/**
 * Tag positions ordered by how many standard calendar periods each covers for
 * this filer, widest first, with the declared order breaking a tie. A tag that
 * reported only non-standard periods counts as zero and sorts last rather than
 * dropping out, so it can still supply a label when it is all the filer has.
 */
function coverageOrder(units: readonly TagPrioritizedUnit[]): number[] {
  const framesByTag = new Map<number, Set<string>>();
  for (const unit of units) {
    const frames = framesByTag.get(unit.tagIndex) ?? new Set<string>();
    if (unit.frame) frames.add(unit.frame);
    framesByTag.set(unit.tagIndex, frames);
  }
  return [...framesByTag.keys()].sort(
    (a, b) => (framesByTag.get(b)?.size ?? 0) - (framesByTag.get(a)?.size ?? 0) || a - b,
  );
}

/**
 * Original index of the tag that answers the concept for this filer, or
 * `undefined` when no tag reported anything. This is the tag whose label,
 * description, and unit describe the resolved series.
 */
export function preferredTagIndex(
  units: readonly TagPrioritizedUnit[],
  selection: TagSelection = 'priority',
): number | undefined {
  if (units.length === 0) return;
  if (selection === 'coverage') return coverageOrder(units)[0];
  return units.reduce((lowest, unit) => Math.min(lowest, unit.tagIndex), Number.POSITIVE_INFINITY);
}

/**
 * Collapse a company's reported values to one per standard calendar period,
 * separately for every unit key the values sit under — a map from unit key
 * (`USD`, `ZAR`, `USD/EUR`) to that unit's frames. Frames compete only within
 * one unit: a 20-F filer frames the same year in its reporting currency and in
 * a USD convenience translation, and letting the two compete swaps the unit
 * partway through the history whenever the other unit's fact was filed later
 * (#146). Every unit key the considered tags report is present, with an empty
 * map when none of its values carried a frame.
 *
 * Values with no `frame` are non-standard periods and are dropped. What happens
 * to the rest depends on the selection, because the two selections describe
 * different relationships between the tags.
 *
 * Under the default `priority` the tags are a ladder, so the whole array
 * contributes: a same-frame collision goes to the lower array index (index 0 is
 * the preferred total, e.g. IFRS `Revenue` over the
 * `RevenueFromContractsWithCustomers` sub-line) and a lower tag fills the frames
 * the leader does not report.
 *
 * Under `coverage` the tags are alternates the filer chooses between, so only
 * the tag it maintains — ranked by its standard periods across every unit —
 * contributes, and the others drop out entirely with all their units. Letting a
 * loser fill the winner's gaps would splice two definitions into one series: the
 * filers that report both tags disagree on the years they overlap — Ferrari
 * tags CY2022 at EUR 16.2M under the employee element and EUR 20.9M under the
 * IFRS 2.51(a) total — so a gap-filled series prints a step that is a tag
 * switch, not a business fact. A series that then ends years back is what
 * {@link seriesStalenessCaveats} exists to report (#101, #102).
 *
 * Within one tag, the later `filed` date wins so an amended filing replaces the
 * original. A frame held by a proxy statement, or an annual frame held by a
 * quarterly report, is first corrected within its own tag and unit key
 * ({@link frameHolderFact}), keeping the frame. That runs before the cross-tag
 * collision, so a proxy-held frame in the leading tag takes its twin from that
 * tag and is never handed to a lower one (#123); a trailing-twelve-month frame
 * the leader holds drops out, and a lower tag may then fill it with a real
 * annual value (#142). `filerYearEnds` tests a 10-Q-held year its own tag and
 * unit cannot (#148).
 */
export function resolveFrameSeriesByUnit(
  units: readonly TagPrioritizedUnit[],
  selection: TagSelection = 'priority',
  filerYearEnds?: FiscalYearEndsSource,
): Map<string, Map<string, FramedUnit>> {
  return new Map(
    [...unitsByKey(units, selection)].map(([unitKey, series]) => [
      unitKey,
      resolveUnitFrames(series, filerYearEnds),
    ]),
  );
}

/**
 * The values a selection lets contribute, grouped by unit key: every tag under
 * `priority`, only the winner under `coverage` ({@link resolveFrameSeriesByUnit}).
 */
export function unitsByKey(
  units: readonly TagPrioritizedUnit[],
  selection: TagSelection,
): Map<string, TagPrioritizedUnit[]> {
  const winner = selection === 'coverage' ? preferredTagIndex(units, selection) : undefined;
  const considered =
    winner === undefined ? units : units.filter((unit) => unit.tagIndex === winner);
  return Map.groupBy(considered, (unit) => unit.unit);
}

/**
 * A company's year-to-date values ({@link isYearToDate}), one per `start`/`end`
 * interval, separately for every unit key the considered tags report (an empty map
 * when it holds none), keyed by the interval (#284). The tag rule is the frame
 * series' ({@link resolveFrameSeriesByUnit}): under `priority` a shared interval goes
 * to the lower tag index and a lower tag fills the intervals the leader lacks, under
 * `coverage` only the tag the frame series reads contributes — so a year-to-date
 * value and the discrete period it is subtracted from share a tag. Within one tag
 * the latest `filed` wins, usually the next year's comparative. The holder-form
 * rules are frame rules and never apply: no year-to-date value holds a frame.
 */
export function resolveYtdSeriesByUnit(
  units: readonly TagPrioritizedUnit[],
  selection: TagSelection = 'priority',
): Map<string, Map<string, YtdUnit>> {
  return new Map(
    [...unitsByKey(units, selection)].map(([unitKey, series]) => {
      const byPeriod = new Map<string, TagPrioritizedUnit & YtdUnit>();
      for (const unit of series) {
        if (!isYearToDate(unit)) continue;
        const period = `${unit.start}/${unit.end}`;
        const existing = byPeriod.get(period);
        if (
          !existing ||
          unit.tagIndex < existing.tagIndex ||
          (unit.tagIndex === existing.tagIndex && unit.filed > existing.filed)
        ) {
          byPeriod.set(period, { ...unit, period });
        }
      }
      const resolved = new Map<string, YtdUnit>();
      for (const [period, { tagIndex: _tagIndex, ...value }] of byPeriod) {
        resolved.set(period, value);
      }
      return [unitKey, resolved];
    }),
  );
}

/**
 * One unit key's values collapsed to one per frame: the holder rules, then tag
 * priority, then the latest `filed` within a tag. `series` holds a single unit
 * key, so scoping it to the holder's tag hands {@link frameHolderFact} the
 * holder's tag under its unit key.
 */
function resolveUnitFrames(
  series: readonly TagPrioritizedUnit[],
  filerYearEnds?: FiscalYearEndsSource,
): Map<string, FramedUnit> {
  const byFrame = new Map<string, TagPrioritizedUnit & FramedUnit>();
  for (const unit of series) {
    const { frame } = unit;
    if (!frame) continue;
    // Only the two corrected holder shapes pay for scoping the series.
    const reported =
      isProxyForm(unit.form) || (ANNUAL_FRAME.test(frame) && isQuarterlyForm(unit.form))
        ? frameHolderFact(
            unit,
            series.filter((u) => u.tagIndex === unit.tagIndex),
            filerYearEnds,
          )
        : unit;
    if (!reported) continue;
    const existing = byFrame.get(frame);
    if (
      !existing ||
      reported.tagIndex < existing.tagIndex ||
      (reported.tagIndex === existing.tagIndex && reported.filed > existing.filed)
    ) {
      byFrame.set(frame, { ...reported, frame });
    }
  }

  const resolved = new Map<string, FramedUnit>();
  for (const [frame, { tagIndex: _tagIndex, ...unit }] of byFrame) {
    resolved.set(frame, unit);
  }
  return resolved;
}

/** End date of the newest value in one unit's periods; empty when it has none. */
function newestEnd(periods: ReadonlyMap<string, SourcedUnit>): string {
  let newest = '';
  for (const unit of periods.values()) if (unit.end > newest) newest = unit.end;
  return newest;
}

/**
 * The unit keys that carried a frame, best first: the unit of the newest value,
 * then the unit with more framed periods, then the alphabetically first key.
 * The first entry is the unit a series is read in by default. A year-to-date
 * series ({@link resolveYtdSeriesByUnit}) is ranked by the same rule.
 *
 * Newest first follows a presentation-currency change (Prudential plc's GBP
 * runs to 2018, its USD from 2017) instead of answering in the abandoned
 * currency, and the period count settles the usual 20-F tie, where the
 * reporting currency and a USD convenience translation share their newest year
 * but the translation covers fewer of them. The catalog mapping's `unit` is
 * never consulted: it reads `USD` for nearly every concept, under `ifrs-full`
 * too, and would hand a 20-F filer's series to its translation (#146).
 */
export function rankSeriesUnits(
  byUnit: ReadonlyMap<string, ReadonlyMap<string, SourcedUnit>>,
): string[] {
  return [...byUnit]
    .filter(([, frames]) => frames.size > 0)
    .map(([unitKey, frames]) => ({ unitKey, periods: frames.size, newest: newestEnd(frames) }))
    .sort(
      (a, b) =>
        b.newest.localeCompare(a.newest) ||
        b.periods - a.periods ||
        (a.unitKey < b.unitKey ? -1 : a.unitKey > b.unitKey ? 1 : 0),
    )
    .map(({ unitKey }) => unitKey);
}

/**
 * One value per standard calendar period, all in one unit — the default unit
 * {@link rankSeriesUnits} picks from {@link resolveFrameSeriesByUnit}. Returns an
 * empty map when nothing carried a frame — the caller distinguishes that from
 * "the concept is not reported at all".
 */
export function resolveFrameSeries(
  units: readonly TagPrioritizedUnit[],
  selection: TagSelection = 'priority',
  filerYearEnds?: FiscalYearEndsSource,
): Map<string, FramedUnit> {
  const byUnit = resolveFrameSeriesByUnit(units, selection, filerYearEnds);
  const [unitKey] = rankSeriesUnits(byUnit);
  return (unitKey === undefined ? undefined : byUnit.get(unitKey)) ?? new Map();
}

/**
 * Two full fiscal years closed with no newer value.
 *
 * One year is the floor a current filer can reach on its own: an annual-only
 * concept sits a whole fiscal year behind until the next report lands, and a
 * 20-F is due four months after fiscal year end (Form 12b-25 adds fifteen days,
 * and SEC assigns the frame weeks after that), so a foreign private issuer with
 * nothing wrong can show a newest annual period around 500 days old. Two years
 * clears that by a wide margin and is the first gap that cannot be a filing
 * artifact — the filer has closed and reported two annual periods since this
 * line last carried a value.
 */
const STALE_AFTER_DAYS = 730;

/** What a series' newest period is being measured against. */
export interface StalenessReference {
  /** The date itself (YYYY-MM-DD). */
  date: string;
  /**
   * `reported-period` — the newest period end this filer reports across every
   * concept read from the same companyfacts payload. The strongest reference:
   * it isolates a line that lags the filer's own reporting, and stays silent for
   * a filer that stopped filing altogether, whose whole profile is equally old
   * and would otherwise repeat one warning per concept.
   *
   * `current-date` — today. What a single-concept read has, since one
   * companyconcept payload carries no filer-wide period to compare against and
   * fetching one would cost an extra upstream call.
   */
  kind: 'current-date' | 'reported-period';
}

/**
 * Newest standard calendar period this filer reports anywhere in the supported
 * concept catalog, as a `reported-period` reference for
 * {@link seriesStalenessCaveats}. Empty string when the filer reports none of
 * them under this taxonomy.
 *
 * Reads the whole catalog rather than only the concepts a caller asked about,
 * because the reference has to be independent of the request: a comparison of
 * one concept would otherwise measure that concept against itself and could
 * never report it as lagging. Scans candidate tags directly instead of
 * resolving series — only the newest framed period is needed, and the payload
 * is already in hand, so this adds no upstream call.
 *
 * The `dei` namespace is excluded. Cover-page facts track the *filing*, not the
 * financial statements, so a registrant that stopped reporting under this
 * taxonomy keeps a current `dei` period anyway — Toyota migrated its XBRL from
 * us-gaap to IFRS after fiscal 2020, and a reference that counted `dei` put its
 * us-gaap profile six years behind a cover-page date and flagged all 28 of its
 * lines at once. Excluding it is what keeps the reference a statement of what
 * the filer reports and preserves the silence for a filer whose whole profile is
 * equally old. It applies symmetrically under both `us-gaap` and `ifrs-full`,
 * since `shares_outstanding` resolves to `dei` under either (#301).
 */
export function newestReportedPeriod(
  facts: CompanyFactsResponse,
  taxonomy: ConceptTaxonomy,
): string {
  let newest = '';
  for (const entry of listConcepts()) {
    const target = resolveConceptTarget(entry.name, taxonomy);
    if (target.taxonomy === 'dei') continue;
    const namespace = facts.facts[target.taxonomy];
    if (!namespace) continue;
    for (const tag of target.tags) {
      for (const values of Object.values(namespace[tag]?.units ?? {})) {
        for (const value of values) {
          if (value.frame && value.end > newest) newest = value.end;
        }
      }
    }
  }
  return newest;
}

/** Whether a companyfacts concept carries any frame-aligned value (#141: non-array units skipped). */
export function hasFramedValue(concept: CompanyFactsConcept | undefined): boolean {
  return Object.values(concept?.units ?? {}).some(
    (values) => Array.isArray(values) && values.some((value) => value.frame),
  );
}

/** Where a concept the requested taxonomy cannot answer resolves instead (#164, #271). */
export interface TaxonomyRetry<Input extends ConceptTaxonomy = ConceptTaxonomy> {
  /** The value to pass as the tool's `taxonomy` input. */
  input: Input;
  /** The tag carrying framed values there. */
  tag: string;
  /** The namespace the concept resolves to under that input — e.g. `dei` for a `dei`-mapped concept. */
  taxonomy: ConceptTaxonomy;
}

/**
 * The retry that answers a concept with no framed value under the requested
 * taxonomy, read from the filer's companyfacts namespaces (#164): the first
 * other input in `accepted` — the tool's own `taxonomy` values, in order — under
 * which a friendly name resolves to a namespace other than the one tried and a
 * tag there carries framed values, or where a raw tag itself does. `undefined`
 * when the requested taxonomy already holds a framed value (the concept is
 * there, so another taxonomy is the wrong fix) or when no input answers.
 */
export function taxonomyRetry<Input extends ConceptTaxonomy>(
  concept: string,
  requested: ConceptTaxonomy,
  namespaces: CompanyFactsResponse['facts'],
  accepted: readonly Input[],
): TaxonomyRetry<Input> | undefined {
  const name = concept.trim();
  const tried = resolveConceptTarget(name, requested);
  if (tried.tags.some((tag) => hasFramedValue(namespaces[tried.taxonomy]?.[tag]))) return;
  if (!resolveConcept(name)) {
    const input = accepted.find(
      (taxonomy) => taxonomy !== tried.taxonomy && hasFramedValue(namespaces[taxonomy]?.[name]),
    );
    return input && { input, taxonomy: input, tag: name };
  }
  for (const input of accepted) {
    const target = resolveConceptTarget(name, input);
    if (target.taxonomy === tried.taxonomy) continue;
    const tag = target.tags.find((t) => hasFramedValue(namespaces[target.taxonomy]?.[t]));
    if (tag) return { input, taxonomy: target.taxonomy, tag };
  }
  return;
}

/** Another taxonomy a filer reports under through a later period than the one requested (#271). */
export interface NewerTaxonomy<Input extends ConceptTaxonomy = ConceptTaxonomy> {
  /** The value to pass as the tool's `taxonomy` input. */
  input: Input;
  /** The newest period end under it ({@link newestReportedPeriod}). */
  newest: string;
  /** The newest period end under the requested taxonomy; empty when it holds none. */
  requestedNewest: string;
}

/**
 * The other input in `accepted` whose newest reported period
 * ({@link newestReportedPeriod}) is later than the requested taxonomy's, the
 * latest such when several are. It catches what a per-gap retry cannot: Toyota
 * read under `us-gaap` resolves 32 of 36 concepts from fiscal 2020, and none of
 * its gaps resolves under `ifrs-full`, where its statements run five years
 * further. `dei` is never compared, so a filer's cover-page facts never point an
 * IFRS profile at `us-gaap` (#271).
 */
export function newerTaxonomy<Input extends ConceptTaxonomy>(
  facts: CompanyFactsResponse,
  requested: ConceptTaxonomy,
  accepted: readonly Input[],
): NewerTaxonomy<Input> | undefined {
  const requestedNewest = newestReportedPeriod(facts, requested);
  let newer: NewerTaxonomy<Input> | undefined;
  for (const input of accepted) {
    if (input === requested) continue;
    const newest = newestReportedPeriod(facts, input);
    if (newest > requestedNewest && (!newer || newest > newer.newest)) {
      newer = { input, newest, requestedNewest };
    }
  }
  return newer;
}

/**
 * Original annual reports — the forms a filer's statements for a fiscal year are
 * filed on. Amendments stay out: an `isXBRL` `/A` often tags only its cover page
 * (NVS's 2022 and DRDGOLD's 2023 20-F/As carry one `dei` fact each), so its absence
 * from SEC's XBRL data says nothing (#269).
 */
const ORIGINAL_ANNUAL_REPORT_FORM = /^(10-KT?|20-F|40-F)$/;

/** An annual report as a filer's submissions feed lists it. */
export interface AnnualReport {
  accessionNumber: string;
  /** YYYY-MM-DD. */
  filingDate: string;
  form: string;
  /** Period end, YYYY-MM-DD. */
  reportDate: string;
}

/**
 * The newest original annual report (10-K, 10-KT, 20-F, 40-F) a submissions
 * feed's `recent` window lists with `isXBRL` 1 and a period, by filing date, or
 * `undefined`. A 6-K is never one: its flag does not show it tags statements
 * (#269).
 */
export function newestXbrlAnnualReport(recent: FilingsRecent): AnnualReport | undefined {
  let newest: AnnualReport | undefined;
  for (const [index, form] of recent.form.entries()) {
    if (!ORIGINAL_ANNUAL_REPORT_FORM.test(form) || recent.isXBRL?.[index] !== 1) continue;
    const accessionNumber = recent.accessionNumber[index];
    const filingDate = recent.filingDate[index];
    const reportDate = recent.reportDate[index];
    if (!accessionNumber || !filingDate || !reportDate) continue;
    if (!newest || filingDate > newest.filingDate) {
      newest = { accessionNumber, filingDate, form, reportDate };
    }
  }
  return newest;
}

/** Whether any fact in one namespace carries an accession. */
function namespaceCarries(
  namespace: Readonly<Record<string, CompanyFactsConcept>> | undefined,
  accession: string,
): boolean {
  for (const concept of Object.values(namespace ?? {})) {
    for (const values of Object.values(concept.units)) {
      if (Array.isArray(values) && values.some((value) => value.accn === accession)) return true;
    }
  }
  return false;
}

/**
 * The caveat for an annual report SEC's XBRL data holds none of the statement facts
 * of (#269), or `undefined`: the report's period ends after `reference`, the newest
 * period the payload holds ({@link newestReportedPeriod}), and no `ifrs-full` or
 * `us-gaap` fact carries its accession. A filer that dropped a line from its latest
 * report still has the report's other facts, so this is a statement about the
 * filing, never a line; checking both namespaces keeps a filer that moved from IFRS
 * to us-gaap from tripping it under an `ifrs-full` reference, and `dei` is left out
 * because SEC keeps a report's cover facts when it drops its statements (TSMC's 2026
 * 20-F). SEC's companyfacts and companyconcept stopped carrying IFRS filings'
 * `ifrs-full` facts from late March 2026, though the filings are flagged `isXBRL`,
 * and the year that goes missing sits under the staleness floor, so nothing else
 * names it.
 */
export function annualReportGapCaveat(
  facts: CompanyFactsResponse,
  report: AnnualReport,
  reference: string,
): string | undefined {
  if (!(report.reportDate > reference)) return;
  if (
    namespaceCarries(facts.facts['ifrs-full'], report.accessionNumber) ||
    namespaceCarries(facts.facts['us-gaap'], report.accessionNumber)
  ) {
    return;
  }
  const { accessionNumber, filingDate, form, reportDate } = report;
  return `SEC's XBRL data holds none of the statement facts of this filer's newest annual report, the ${form} for the period ending ${reportDate}, filed ${filingDate} (accession ${accessionNumber}), so the newest values here come from earlier filings. Read that ${form}'s statements with secedgar_get_filing.`;
}

/**
 * Caveat for a resolved series whose newest value is far enough behind the
 * reference that the caller should not read it as current.
 *
 * Two causes, one symptom. A friendly name is an ordered list of tags walked
 * until one returns data, so a tag SEC retired can win when every current tag
 * comes back empty for a filer, producing a series that looks complete but stops
 * around the tag's retirement (#98) — SEC ships that tell in the taxonomy label
 * it serves with the payload. A *current* tag produces the same shape with no
 * tell at all when the filer migrates to another element or stops disclosing the
 * line, so the fallback signal is the gap itself (#102).
 *
 * At most one caveat: the retirement stamp names the concrete cause and already
 * says the series can end years short, so restating that as an elapsed-time
 * measurement would be the same warning twice in different words.
 *
 * Returns an empty array for a current tag reporting through the reference,
 * which is the common case.
 */
export function seriesStalenessCaveats(
  tag: string,
  label: string,
  newest: FramedUnit | YtdUnit | undefined,
  reference: StalenessReference,
): string[] {
  const retired = DEPRECATED_LABEL.exec(label);
  if (retired?.[1]) {
    return [
      `XBRL tag ${tag} was retired from the taxonomy on ${retired[1]} — SEC labels it "${label}". It matched only because every current tag ahead of it in this concept's priority list reports nothing for this filer, so the series can end years before the filer's latest report. Check secedgar_search_concepts for the concept's full tag list, or pass the tag this filer reports today.`,
    ];
  }
  if (!newest) return [];

  const gapDays = daysBetween(newest.end, reference.date);
  if (!(gapDays >= STALE_AFTER_DAYS)) return [];

  /**
   * A `reported-period` reference means the caller already holds the filer's
   * whole profile and can see which lines are current, so pointing it back at
   * the snapshot would be pointing it at itself.
   */
  const fromReportedPeriod = reference.kind === 'reported-period';
  const behind = fromReportedPeriod
    ? `the newest period this filer reports (ending ${reference.date})`
    : `today (${reference.date})`;
  const next = fromReportedPeriod
    ? 'Check secedgar_search_concepts for this concept’s other tags and pass the one this filer reports today.'
    : 'Check secedgar_search_concepts for this concept’s other tags, or secedgar_get_snapshot for what this filer reports today.';
  return [
    `This series ends at ${periodName(newest)}, period ending ${newest.end} — ${(gapDays / 365.25).toFixed(1)} years before ${behind}. ${tag} is a current tag, so nothing in the payload marks the gap: a filer that migrates to a different XBRL element, or stops disclosing the line, leaves a series that looks complete and simply stops. ${next}`,
  ];
}

/**
 * The related tags (#36) a concept may point to under the taxonomy it resolves to:
 * the catalog's `relatedTags` when that is us-gaap, else none. They are us-gaap
 * elements, so an ifrs-full or dei read never reads or names one, and a raw tag has
 * none (#258).
 */
export function relatedTagsFor(concept: string, taxonomy: ConceptTaxonomy): readonly RelatedTag[] {
  if (resolveConceptTarget(concept, taxonomy).taxonomy !== 'us-gaap') return [];
  return resolveConcept(concept)?.relatedTags ?? [];
}

/**
 * The related tags that are together the two parts of a concept's total (#319) — current
 * and noncurrent notes for `notes_payable` — where the catalog marks them
 * (`relatedTagsAreParts`), under the taxonomies {@link relatedTagsFor} answers; empty for
 * any other concept.
 */
export function totalPartsFor(concept: string, taxonomy: ConceptTaxonomy): readonly string[] {
  if (!resolveConcept(concept)?.relatedTagsAreParts) return [];
  return relatedTagsFor(concept, taxonomy).map(({ tag }) => tag);
}

/** A related tag with what this filer reports under it. */
export interface RelatedTagReading extends RelatedTag {
  /** Every value under the tag as filed, framed or not, in every unit. */
  facts: readonly TagPrioritizedUnit[];
  /** The newest standard-period value, in the tag's default unit ({@link rankSeriesUnits}). */
  newest: FramedUnit;
  /** Every standard-period value in every unit, newest first. */
  series: readonly FramedUnit[];
}

/**
 * What a filer reports under each related tag in a payload already in hand — a
 * companyfacts read, or companyconcept reads gathered under `facts['us-gaap']` —
 * resolved by the rules every series follows ({@link resolveFrameSeriesByUnit}), so a
 * proxy-held or trailing-twelve-month frame never stands in for the filer's own
 * period. A tag the filer does not report, or reports with no framed value, is left
 * out.
 */
export function relatedTagReadings(
  facts: CompanyFactsResponse,
  related: readonly RelatedTag[],
): RelatedTagReading[] {
  return related.flatMap((relatedTag) => {
    const reported = companyFactsUnits(facts, 'us-gaap', [relatedTag.tag]);
    const byUnit = resolveFrameSeriesByUnit(reported, 'priority', () => filerFiscalYearEnds(facts));
    const [unitKey] = rankSeriesUnits(byUnit);
    const series = [...byUnit.values()]
      .flatMap((frames) => [...frames.values()])
      .sort((a, b) => b.end.localeCompare(a.end));
    const newest = series.find(({ unit }) => unit === unitKey);
    return newest ? [{ ...relatedTag, facts: reported, newest, series }] : [];
  });
}

/**
 * The related tags a filer reports past a concept's own series (#258), in the order
 * given, which is the catalog's: every one when the concept's own tags hold no
 * standard-period value (`newest` undefined), else those whose newest period ends after
 * the concept's own — a filer that moved its figure to a related tag (Broadcom's and
 * Ford's net income to `ProfitLoss`), tags only it (Illinois Tool Works), or tags the
 * parts of a total without the total (Oracle's notes payable, #319).
 */
export function relatedTagsAhead(
  newest: FramedUnit | YtdUnit | undefined,
  related: readonly RelatedTagReading[],
): RelatedTagReading[] {
  return related.filter((reading) => !newest || reading.newest.end > newest.end);
}

/**
 * What each of several related tags covers, then, when every part of the concept's total
 * is among them (`parts`, from {@link totalPartsFor}), that the combined amount is their
 * sum (#319). Conditional on a shared period end, since a filer's parts can end on
 * different ones (Oracle's current notes are a quarter past its noncurrent), and on two
 * different values, since some filers tag one balance under both parts: 9 of the 186
 * CY2024Q4I filers framing both and no total (First Interstate's intangibles, Harrow's
 * notes), where the sum is twice the balance sheet's figure.
 */
export function relatedTagDefinitions(
  named: readonly RelatedTag[],
  parts: readonly string[],
): string {
  const whole = parts.length > 0 && parts.every((part) => named.some(({ tag }) => tag === part));
  return [
    ...named.map(({ tag, note }) => `${tag}: ${note}`),
    ...(whole
      ? [
          'The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both.',
        ]
      : []),
  ].join(' ');
}

export const OR = new Intl.ListFormat('en', { type: 'disjunction' });

/** What the call {@link definitionsAndCall} names takes besides the tag, and what it returns. */
interface NamedCall {
  /** Whether `secedgar_compare_companies` returns it too. Default true. */
  comparable?: boolean;
  /** Tags already defined for a different period on the same line. */
  defined?: readonly RelatedTag[];
  /** Its other inputs, written ` with period_type: "annual"`. */
  inputs?: string;
  /** What another input would reach, in parentheses after the verb. */
  reach?: string;
}

/** What each named related tag covers, that none stands in for the concept, and the call that reads them. */
function definitionsAndCall(
  named: readonly RelatedTag[],
  parts: readonly string[],
  { comparable = true, inputs = '', reach = '', defined = [] }: NamedCall = {},
): string {
  const fresh = named.filter(({ tag }) => !defined.some((prior) => prior.tag === tag));
  const [first] = fresh;
  const definition = !first
    ? ''
    : fresh.length === 1
      ? `${first.tag} has a different definition and is never substituted for this concept: ${first.note} `
      : `Each has a different definition, and none is substituted for this concept. ${relatedTagDefinitions(fresh, parts)} `;
  const count = named.length === 1 ? '' : named.length === 2 ? 'both ' : 'all ';
  const compare = comparable ? `, or ${count}in concepts to secedgar_compare_companies,` : '';
  return `${definition}Pass ${OR.format(named.map(({ tag }) => `"${tag}"`))} as concept to secedgar_get_financials${compare}${inputs} to read ${named.length === 1 ? 'it' : 'them'}${reach}.`;
}

/**
 * Pointer to the related tags {@link relatedTagsAhead} picks, or `undefined` for none. It
 * names each tag, its note, its newest period, and the call that reads it. That call's
 * `period_type` defaults to annual whatever the concept's own series ends on, so a
 * newest period that is a duration quarter is named with the period type that reaches
 * it (Ford's `NetIncomeLoss` ends at a quarter too).
 */
function relatedTagCaveat(
  newest: FramedUnit | YtdUnit | undefined,
  related: readonly RelatedTagReading[],
  parts: readonly string[],
): string | undefined {
  const ahead = relatedTagsAhead(newest, related);
  if (ahead.length === 0) return;

  const reach = AND.format(
    ahead.map(
      ({ tag, newest: last }) => `${tag} through ${last.frame} (period ending ${last.end})`,
    ),
  );
  const lead = newest
    ? `This series ends at ${periodName(newest)} (period ending ${newest.end}), but this filer reports ${reach}.`
    : `None of this concept’s tags carries a standard-period value for this filer, but it reports ${reach}.`;
  if (ahead.some((reading) => isShortDuration(reading.newest))) {
    return `${lead} ${definitionsAndCall(ahead, parts, { comparable: false, inputs: ' with period_type: "all"' })}`;
  }
  const quarters = ahead.filter((reading) => DURATION_QUARTER_FRAME.test(reading.newest.frame));
  const quarterly =
    quarters.length > 0
      ? ` (period_type "quarterly" reaches ${AND.format(quarters.map(({ tag, newest: last }) => (ahead.length > 1 ? `${last.frame} for ${tag}` : last.frame)))})`
      : '';
  return `${lead} ${definitionsAndCall(ahead, parts, { reach: quarterly })}`;
}

/**
 * The caveat a concept line keeps about where its series stands (#258): the
 * related-tag pointer ({@link relatedTagCaveat}) when it fires, in place of the
 * `staleness` caveats the caller computed ({@link seriesStalenessCaveats}) — both
 * explain a series that stops short, and the pointer names where the filer's figure
 * is — else those caveats unchanged. `newest` is the concept's own newest value,
 * undefined when its tags hold none; `related` comes from {@link relatedTagReadings}
 * and `parts` from {@link totalPartsFor}. A filer whose own tags reach every related
 * tag's newest period reads exactly as without it.
 */
export function conceptLineCaveats(
  newest: FramedUnit | YtdUnit | undefined,
  related: readonly RelatedTagReading[],
  staleness: readonly string[] = [],
  parts: readonly string[] = [],
): string[] {
  const pointer = relatedTagCaveat(newest, related, parts);
  return pointer ? [pointer] : [...staleness];
}

/**
 * One kind of period a line can have no value of. `get_financials`' `all` and a snapshot's
 * `both` ask for the first two.
 */
export type MissingPeriodType = 'annual' | 'quarterly' | 'ytd';

/** A related tag with its newest value of a period type the concept's own tags lack (#395). */
export interface RelatedTagPeriod extends RelatedTag {
  /** Whether a call that names no unit reads it: its unit is the tag's default. */
  defaultUnit: boolean;
  end: string;
  /** A frame, or `start/end` for a value SEC gives none. */
  period: string;
  unit: string;
}

/**
 * Reads the quarters of one unit's framed series and the facts behind it, those SEC gives no
 * frame included, by the rules of the call that would return them.
 */
export type QuarterReader = (
  framed: Iterable<FramedUnit>,
  facts: readonly TagPrioritizedUnit[],
) => readonly (SourcedUnit & { period: string })[];

/**
 * The values of one period type among `reported`, by unit key and period, and the unit a
 * call that names none reads. An instant is annual when dated on one of the filer's
 * fiscal-year ends; SEC frames a duration of a few weeks as an instant too, and that one is
 * neither. A year held by a 10-Q that nothing in `facts` shows to be a fiscal year is left
 * out, since it may be a trailing twelve months ({@link closesFiscalYear}).
 */
function valuesOfPeriodType(
  reported: readonly TagPrioritizedUnit[],
  periodType: MissingPeriodType,
  facts: CompanyFactsResponse,
  quarters: QuarterReader,
): { byUnit: Map<string, ReadonlyMap<string, SourcedUnit>>; defaultUnit: string | undefined } {
  if (periodType === 'ytd') {
    const byUnit = resolveYtdSeriesByUnit(reported);
    return { byUnit, defaultUnit: rankSeriesUnits(byUnit)[0] };
  }
  const yearEnds = () => filerFiscalYearEnds(facts);
  const framed = resolveFrameSeriesByUnit(reported, 'priority', yearEnds);
  const balanceDates = new Set(
    periodType === 'annual' ? filerFiscalYearEndsWithComparatives(facts) : [],
  );
  const byUnit = new Map<string, ReadonlyMap<string, SourcedUnit>>();
  for (const [unit, series] of framed) {
    const unitFacts = reported.filter((fact) => fact.unit === unit);
    if (periodType === 'quarterly') {
      const rows = quarters(series.values(), unitFacts);
      byUnit.set(unit, new Map(rows.map((row) => [row.period, row])));
      continue;
    }
    const isAnnual = (value: FramedUnit) => {
      if (isSnapshot(value)) return balanceDates.has(value.end);
      if (!ANNUAL_FRAME.test(value.frame)) return false;
      return !isQuarterlyForm(value.form) || closesFiscalYear(value, unitFacts, yearEnds) === true;
    };
    byUnit.set(unit, new Map([...series].filter(([, value]) => isAnnual(value))));
  }
  return { byUnit, defaultUnit: rankSeriesUnits(framed)[0] ?? rankSeriesUnits(byUnit)[0] };
}

/**
 * The related tags with a value of the period type a concept's own tags have none of
 * (#395), in the order given, each with its newest. It is asked for that period type alone
 * and says nothing about how current the tag is, unlike {@link relatedTagsAhead}: PNC
 * reports net income as `NetIncomeLoss` in every quarter and as `ProfitLoss` for the year.
 * Empty when `own`, the values behind the concept's line, hold the period type in any unit,
 * the line's or another.
 *
 * A related value counts only when a call that names the tag returns it, so each tag is read
 * in its default unit, or in `unit`, the caller's, where any of them holds the period type in
 * it. `facts` supplies the related tags and the filer's fiscal-year ends.
 */
export function relatedTagPeriods(
  own: readonly TagPrioritizedUnit[],
  facts: CompanyFactsResponse,
  related: readonly RelatedTag[],
  missing: MissingPeriodType,
  quarters: QuarterReader,
  unit?: string,
): RelatedTagPeriod[] {
  if (related.length === 0) return [];
  const held = valuesOfPeriodType(own, missing, facts, quarters);
  if (rankSeriesUnits(held.byUnit).length > 0) return [];

  const read = related.map(({ note, tag }) => {
    const reported = companyFactsUnits(facts, 'us-gaap', [tag]);
    const { byUnit, defaultUnit } = valuesOfPeriodType(reported, missing, facts, quarters);
    const newestIn = (key: string | undefined): RelatedTagPeriod[] => {
      if (key === undefined) return [];
      const [newest] = [...(byUnit.get(key) ?? [])].sort(
        ([, a], [, b]) =>
          b.end.localeCompare(a.end) || (b.start ?? '').localeCompare(a.start ?? ''),
      );
      if (!newest) return [];
      const [period, { end }] = newest;
      return [{ tag, note, defaultUnit: key === defaultUnit, end, period, unit: key }];
    };
    return { asked: newestIn(unit), byDefault: newestIn(defaultUnit) };
  });
  const inAskedUnit = read.flatMap(({ asked }) => asked);
  return inAskedUnit.length > 0 ? inAskedUnit : read.flatMap(({ byDefault }) => byDefault);
}

/** How each period type is worded: of a value, and of the tag that has it. */
const PERIOD_TYPE_WORDS = {
  annual: { a: 'an annual', of: 'annual' },
  quarterly: { a: 'a quarterly', of: 'quarterly' },
  ytd: { a: 'a year-to-date', of: 'year-to-date' },
} as const satisfies Record<MissingPeriodType, { a: string; of: string }>;

/** What {@link relatedTagPeriodCaveats} leaves to other text on the line, or adds to it. */
export interface RelatedTagPeriodContext {
  /** Tags defined in the preceding period's pointer. Their calls still differ. */
  defined?: readonly RelatedTagPeriod[];
  /** The parts of the concept's total ({@link totalPartsFor}). */
  parts?: readonly string[];
  /** The tags the line's newer-tag pointer already names ({@link relatedTagsAhead}). */
  pointed?: readonly RelatedTagReading[];
  /** The unit key the caller asked for. */
  unit?: string;
  /** Related tags whose read failed. */
  unread?: readonly string[];
}

/**
 * What a line with no value of one period type says of its related tags (#395): one caveat
 * naming those that have one ({@link relatedTagPeriods}), each with its newest period of
 * that type, its note, and the call that reads it; then one for each tag whose read failed.
 * Empty when there is neither.
 *
 * A newer-tag pointer already defines the tag. It answers this request only if its
 * default-unit frame also names this value. Other periods may require a different call.
 */
export function relatedTagPeriodCaveats(
  missing: MissingPeriodType,
  periods: readonly RelatedTagPeriod[],
  { defined = [], parts = [], pointed = [], unit, unread = [] }: RelatedTagPeriodContext = {},
): string[] {
  const { a, of } = PERIOD_TYPE_WORDS[missing];
  const failed = unread.map((tag) =>
    periods.length > 0
      ? `Reading ${tag}, another related tag of this concept, failed, so whether it has ${of} values too is unknown. Retry to check.`
      : `Reading ${tag}, a related tag of this concept, failed, so whether it has ${of} values is unknown. Retry to check.`,
  );
  const named = periods.filter(
    ({ defaultUnit, end, period, tag }) =>
      !defaultUnit ||
      !pointed.some(
        (reading) =>
          reading.tag === tag && reading.newest.frame === period && reading.newest.end === end,
      ),
  );
  if (named.length === 0) return failed;

  const reach = named.map(({ end, period, tag, unit: key }) => {
    const elsewhere = unit !== undefined && key !== unit ? ` in ${key}` : '';
    return `${of} ${tag} through ${period} (period ending ${end})${elsewhere}`;
  });
  const balances = named.some(({ period }) => INSTANT_FRAME.test(period));
  const lead = `None of this concept’s tags carries ${a} value${balances ? ' (one dated on a fiscal-year end)' : ''} for this filer, but it reports ${AND.format(reach)}.`;

  // The unqualified call in a newer-tag pointer already reads the default annual series.
  const needsCall = named.filter(
    ({ tag, defaultUnit }) =>
      !defaultUnit || missing !== 'annual' || !pointed.some((reading) => reading.tag === tag),
  );
  const calls = [];
  for (const [key, group] of Map.groupBy(needsCall, (reading) => reading.unit)) {
    const explicit = group.some(({ defaultUnit }) => !defaultUnit);
    calls.push(
      definitionsAndCall(group, parts, {
        defined: [...defined, ...pointed],
        comparable: missing !== 'ytd' && !explicit,
        inputs: ` with period_type: "${missing}"${explicit ? ` and unit: "${key}"` : ''}`,
      }),
    );
  }
  return [[lead, ...calls].join(' '), ...failed];
}

const ASC606_REVENUE_TAG = 'RevenueFromContractWithCustomerExcludingAssessedTax';
const BROAD_REVENUE_TAG = 'Revenues';

/** One resolved revenue point checked against the broader `Revenues` tag (#290). */
export interface RevenuePoint {
  /** Calendar frame (`CY2025`, `CY2025Q3`) or year-to-date interval (`start/end`). */
  period: string;
  /** XBRL tag that produced this value. */
  tag: string;
  /** Unit key (`USD`, etc.). */
  unit: string;
  /** Reported value. */
  val: number;
}

/** Source of already-fetched `Revenues` facts for {@link revenueSubsetCaveat}. */
export type RevenueComparisonSource =
  | {
      kind: 'units';
      units: readonly TagPrioritizedUnit[];
      ytd?: boolean;
      filerYearEnds?: FiscalYearEndsSource;
    }
  | { kind: 'facts'; facts: CompanyFactsResponse };

/** Exact grouped number string with all fractional digits preserved. */
export function formatExactAmount(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 20 });
}

/**
 * Caveat when `us-gaap` `revenue` resolves a shown period to
 * `RevenueFromContractWithCustomerExcludingAssessedTax` and `Revenues` carries a
 * strictly larger value in the same unit for that same period after holder-form
 * rules (#290). Checks `points` in order and returns at most one caveat, for the
 * first point where `Revenues` exceeds the ASC 606 value.
 *
 * Reads only facts already in hand (`allUnits` from `get_financials`' concurrent
 * tag reads, or `companyfacts` from `get_snapshot` / `compare_companies`), so it
 * adds zero upstream requests and keeps `revenue`'s tag priority and empty
 * `relatedTags` untouched.
 */
export function revenueSubsetCaveat(
  concept: string,
  taxonomy: ConceptTaxonomy,
  points: readonly RevenuePoint[],
  source: RevenueComparisonSource,
): string | undefined {
  if (taxonomy !== 'us-gaap' || resolveConcept(concept) !== resolveConcept('revenue')) return;
  const candidates = points.filter((p) => p.tag === ASC606_REVENUE_TAG);
  if (candidates.length === 0) return;

  const byUnit = new Map<string, ReadonlyMap<string, SourcedUnit>>();
  const revenuesForUnit = (unit: string): ReadonlyMap<string, SourcedUnit> => {
    let resolved = byUnit.get(unit);
    if (resolved) return resolved;
    if (source.kind === 'units') {
      const revUnits = source.units.filter((u) => u.tag === BROAD_REVENUE_TAG && u.unit === unit);
      resolved = source.ytd
        ? (resolveYtdSeriesByUnit(revUnits, 'priority').get(unit) ?? new Map())
        : resolveUnitFrames(revUnits, source.filerYearEnds);
    } else {
      const raw = source.facts.facts['us-gaap']?.[BROAD_REVENUE_TAG]?.units?.[unit];
      if (!Array.isArray(raw)) {
        resolved = new Map();
      } else {
        const revUnits: TagPrioritizedUnit[] = raw.map((v) => ({
          ...v,
          tag: BROAD_REVENUE_TAG,
          tagIndex: 0,
          unit,
        }));
        resolved = resolveUnitFrames(revUnits, () => filerFiscalYearEnds(source.facts));
      }
    }
    byUnit.set(unit, resolved);
    return resolved;
  };

  for (const point of candidates) {
    const broader = revenuesForUnit(point.unit).get(point.period);
    if (broader && broader.val > point.val) {
      return `For ${point.period}, this filer reports ${BROAD_REVENUE_TAG} of ${formatExactAmount(broader.val)} ${point.unit} against ${ASC606_REVENUE_TAG} of ${formatExactAmount(point.val)} ${point.unit}. ${ASC606_REVENUE_TAG} covers only ASC 606 contract revenue, which can be a subset of consolidated revenue for insurers, conglomerates, and multi-segment filers. Pass "${BROAD_REVENUE_TAG}" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read the broader line.`;
    }
  }
  return;
}

/**
 * Whether a frame belongs to the requested period type. `fp` reflects the source
 * filing rather than the data point, so the frame label is the only reliable
 * period key.
 */
export function matchesPeriodType(frame: string, periodType: PeriodType): boolean {
  if (periodType === 'annual') return ANNUAL_FRAME.test(frame);
  if (periodType === 'quarterly') return QUARTERLY_FRAME.test(frame);
  return true;
}

/** One concept resolved out of a companyfacts payload. */
export interface ConceptSeries {
  /** XBRL taxonomy description of `tag`. Absent for company-extension and older tags. */
  description?: string;
  /** Human-readable taxonomy label of `tag`. */
  label: string;
  /**
   * Frame-aligned values, newest first, each naming its own source tag and unit
   * key. Empty when the tag reports no framed periods.
   */
  series: FramedUnit[];
  /** The tag behind the newest value — the one describing the line. */
  tag: string;
  /** Every tag attempted, in priority order. */
  tagsTried: string[];
  /** Taxonomy the values were read from. */
  taxonomy: string;
  /**
   * Unit of measure key of every value (e.g. `USD`, `USD/shares`, `shares`) —
   * the default unit {@link rankSeriesUnits} picks when the tags report several.
   */
  unit: string;
}

/**
 * The tag a resolved series is described by: the one behind its newest value.
 * A successor appended behind an older leader (#125) answers the recent frames
 * while the leader answers the old ones, so the leader — or whichever tag
 * `preferredTagIndex` picks — would describe the series by a tag that produced
 * none of its current values. Under `coverage` only the winner contributes, so
 * the two agree. Falls back to `preferredTagIndex` when the series is empty. A
 * year-to-date series is described the same way.
 */
export function describingTag(
  series: readonly SourcedUnit[],
  units: readonly TagPrioritizedUnit[],
  selection: TagSelection,
): string | undefined {
  const newest = series.reduce<SourcedUnit | undefined>(
    (latest, unit) => (!latest || unit.end > latest.end ? unit : latest),
    undefined,
  );
  if (newest) return newest.tag;
  const winner = preferredTagIndex(units, selection);
  return units.find((unit) => unit.tagIndex === winner)?.tag;
}

/**
 * Every value a companyfacts payload holds under `tags` in one taxonomy, framed or
 * not, each naming its tag, that tag's position, and its unit key.
 */
export function companyFactsUnits(
  facts: CompanyFactsResponse,
  taxonomy: string,
  tags: readonly string[],
): TagPrioritizedUnit[] {
  const namespace = facts.facts[taxonomy];
  const units: TagPrioritizedUnit[] = [];
  for (const [tagIndex, tag] of tags.entries()) {
    for (const [unit, values] of Object.entries(namespace?.[tag]?.units ?? {})) {
      for (const value of values) units.push({ ...value, tag, tagIndex, unit });
    }
  }
  return units;
}

/**
 * Resolve one concept from a companyfacts payload, applying the same tag
 * selection, frame dedup, and default unit as {@link resolveFrameSeries}; other
 * units the tags report are not part of the result. Returns `undefined`
 * when the filer reports none of the candidate tags under this taxonomy, which
 * the caller surfaces as a gap alongside the tags it tried.
 *
 * The reported `tag`, `label`, `description`, and `unit` describe the tag behind
 * the newest value ({@link describingTag}), not the first one present. A
 * 10-Q-held year its own tag and unit cannot test is tested against the
 * fiscal-year ends this same payload shows ({@link filerFiscalYearEnds}), read
 * only when such a year turns up (#148).
 */
export function seriesFromCompanyFacts(
  facts: CompanyFactsResponse,
  taxonomy: string,
  tags: readonly string[],
  selection: TagSelection = 'priority',
): ConceptSeries | undefined {
  const namespace = facts.facts[taxonomy];
  if (!namespace) return;

  const units = companyFactsUnits(facts, taxonomy, tags);
  /**
   * Taxonomy metadata of every tag the filer reports, plus its first unit key.
   * SEC serves some tags with no label (`InterestExpenseNonoperating`); the label
   * is then empty so a caller falls back to the concept's own label rather than
   * printing the raw tag as one.
   */
  const reported = new Map<string, { description?: string; label: string; unit: string }>();

  for (const tag of tags) {
    const concept = namespace[tag];
    const [unit] = Object.keys(concept?.units ?? {});
    if (!concept || unit === undefined) continue;
    reported.set(tag, {
      label: concept.label ?? '',
      unit,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
    });
  }

  const series = [
    ...resolveFrameSeries(units, selection, () => filerFiscalYearEnds(facts)).values(),
  ].sort((a, b) => b.end.localeCompare(a.end));
  /** Falls back to the first reporting tag when nothing carried a value to rank. */
  const tag = describingTag(series, units, selection) ?? [...reported.keys()][0];
  const described = tag !== undefined ? reported.get(tag) : undefined;
  if (tag === undefined || !described) return;

  return {
    ...described,
    unit: series[0]?.unit ?? described.unit,
    tag,
    series,
    tagsTried: [...tags],
    taxonomy,
  };
}
