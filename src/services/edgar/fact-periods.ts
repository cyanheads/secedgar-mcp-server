/**
 * @fileoverview What one XBRL fact's form and dates say about it: which filings are
 * proxy statements, quarterly reports, or annual reports, how long a period runs, and
 * which fiscal years a filer closes. Every rule here reads a fact, or a filer's facts,
 * as filed; choosing one value per period from them is `concept-series`.
 * @module services/edgar/fact-periods
 */

import type { CompanyConceptUnit, CompanyFactsResponse } from './types.js';

export const DAY_MS = 86_400_000;

/** Days from one YYYY-MM-DD date to another; negative when `to` is the earlier. */
export function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS;
}

/** The date `days` after a YYYY-MM-DD date; before it when negative. */
export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** A duration, or a date when `start` is absent. */
export interface Period {
  end: string;
  start?: string;
}

/** A period with a start. */
export type Duration = Required<Period>;

/** Days between one row's end and the next one's start that are no hole. */
export const MAX_SEAM_DAYS = 30;

/** The runs of dates between `lastEnd` and `nextStart` that no `filled` duration covers. */
export function openSpans(
  lastEnd: string,
  nextStart: string,
  filled: readonly Period[] = [],
): Duration[] {
  const spans: Duration[] = [];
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

/**
 * Schedule 14A and 14C forms — proxy and information statements in every
 * variant EDGAR names (`DEF 14A`, `PRE 14A`, `DEFA14A`, `DEFM14A`, `PRER14A`,
 * `DEF 14C`, …).
 */
const PROXY_FORM = /^[A-Z]{3,4} ?14[AC]$/;

/**
 * Whether a fact comes from a proxy or information statement. Since the
 * pay-versus-performance rule a DEF 14A re-tags five fiscal years of
 * `NetIncomeLoss`, and SEC frames the latest-filed fact for a period, so the
 * proxy's figure — often rounded, sometimes mis-scaled or sign-flipped — holds
 * the annual frame over the 10-K's (#123).
 */
export function isProxyForm(form: string): boolean {
  return PROXY_FORM.test(form);
}

/** Quarterly reports — `10-Q` and the transition-period `10-QT`, with amendments. */
const QUARTERLY_FORM = /^10-QT?(\/A)?$/;

/**
 * Whether a fact comes from a quarterly report. SEC frames any roughly
 * year-long duration as `CY####`, including the trailing-twelve-month figure a
 * 10-Q discloses, so a 10-Q fact filed after the 10-K can hold an annual frame
 * for a year the filer has not closed (#142).
 */
export function isQuarterlyForm(form: string): boolean {
  return QUARTERLY_FORM.test(form);
}

/**
 * Interim reports — `10-Q`, `10-QT`, and a foreign private issuer's `6-K`, with
 * amendments: the forms whose cumulative durations are year to date.
 */
const INTERIM_FORM = /^(10-QT?|6-K)(\/A)?$/;

/** Whether a fact comes from an interim report. */
export function isInterimForm(form: string): boolean {
  return INTERIM_FORM.test(form);
}

/**
 * SEC frames a duration of 91 ± 30 days as a quarter and 365 ± 30 days as a year
 * (its EDGAR API documentation), so a year-to-date duration is one longer than the
 * first and shorter than the second.
 */
const MAX_QUARTER_DAYS = 121;
const MIN_YEAR_DAYS = 335;

/**
 * Whether a fact is a year-to-date value: a duration from an interim report longer
 * than any quarter and shorter than any year SEC frames. Its length follows the
 * filer's fiscal calendar — Costco's 24 and 36 weeks run 167 and 251 days, a 53-week
 * year's halves 188 and 279 — so no six- and nine-month band is used. The band also
 * keeps out every unframed copy of a quarter- or year-long fact (#284).
 */
export function isYearToDate<T extends CompanyConceptUnit>(fact: T): fact is T & { start: string } {
  if (!fact.start || !isInterimForm(fact.form)) return false;
  const days = daysBetween(fact.start, fact.end);
  return days > MAX_QUARTER_DAYS && days < MIN_YEAR_DAYS;
}

/** A 52/53-week filer's year end drifts by up to a week around its nominal date. */
export const FISCAL_YEAR_END_TOLERANCE_DAYS = 7;

/** Day of year (1–366) of a YYYY-MM-DD date, compared circularly below. */
export function dayOfYear(date: string): number {
  return Math.floor(daysBetween(`${date.slice(0, 4)}-01-01`, date)) + 1;
}

/** Whether a date falls within a week of a day of year, across the turn of the year. */
export function onFiscalYearEnd(end: string, holderDay: number): boolean {
  const apart = Math.abs(dayOfYear(end) - holderDay);
  return Math.min(apart, 366 - apart) <= FISCAL_YEAR_END_TOLERANCE_DAYS;
}

/** Whether a duration spans a fiscal year — 350 to 380 days, so a 53-week year counts. */
export function isYearLong(fact: CompanyConceptUnit): boolean {
  if (!fact.start) return false;
  const days = daysBetween(fact.start, fact.end);
  return days >= 350 && days <= 380;
}

/** Annual reports — `10-K`, the transition-period `10-KT`, `20-F`, and `40-F`, with amendments. */
const ANNUAL_REPORT_FORM = /^(10-KT?|20-F|40-F)(\/A)?$/;

/** Whether a fact comes from an annual report, amended or a transition period's included. */
export function isAnnualReportForm(form: string): boolean {
  return ANNUAL_REPORT_FORM.test(form);
}

/** Whether any fact of a companyfacts payload comes from an annual report. */
export function hasAnnualReport({ facts }: CompanyFactsResponse): boolean {
  return Object.values(facts).some((namespace) =>
    Object.values(namespace).some(({ units }) =>
      Object.values(units).some(
        (values) => Array.isArray(values) && values.some(({ form }) => isAnnualReportForm(form)),
      ),
    ),
  );
}

/**
 * For every annual report accession, the ends of its year-long facts that ended
 * before it was filed, across every tag and unit. The before-filing guard drops a
 * forward-looking year-long figure (Walmart and P&G each carry one). Units served
 * as anything but an array are skipped (#141).
 */
function annualReportYearEnds(
  unitMaps: Iterable<Readonly<Record<string, unknown>>>,
): Map<string, Set<string>> {
  const endsByAccession = new Map<string, Set<string>>();
  for (const units of unitMaps) {
    for (const facts of Object.values(units)) {
      if (!Array.isArray(facts)) continue;
      for (const fact of facts as CompanyConceptUnit[]) {
        if (!isAnnualReportForm(fact.form) || fact.end >= fact.filed || !isYearLong(fact)) continue;
        const ends = endsByAccession.get(fact.accn) ?? new Set<string>();
        ends.add(fact.end);
        endsByAccession.set(fact.accn, ends);
      }
    }
  }
  return endsByAccession;
}

/** The latest of a report's year-long ends — its own fiscal year. */
function ownYearEnd(ends: ReadonlySet<string>): string {
  return [...ends].reduce((latest, end) => {
    if (end > latest) return end;
    return latest;
  });
}

/** Each report's own year end, sorted and each listed once. */
function ownYearEnds(endsByAccession: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  return [...new Set([...endsByAccession.values()].map(ownYearEnd))].sort();
}

/**
 * A filer's fiscal-year ends, sorted and each listed once: for every annual
 * report accession, the latest end among its year-long facts that ended before
 * it was filed ({@link annualReportYearEnds}). That is the report's own fiscal
 * year — the comparatives end earlier. Taking every year-long fact from an
 * annual report instead would admit off-cycle ends that sit on quarter ends
 * (Merck's and P&G's 09-30, Toyota's 06-30) and keep a trailing-twelve-month
 * figure ending there (#148).
 */
export function fiscalYearEnds(unitMaps: Iterable<Readonly<Record<string, unknown>>>): string[] {
  return ownYearEnds(annualReportYearEnds(unitMaps));
}

/** {@link annualReportYearEnds} per companyfacts payload, so one payload is scanned at most once. */
const reportYearEndsByPayload = new WeakMap<CompanyFactsResponse, Map<string, Set<string>>>();

function payloadReportYearEnds(facts: CompanyFactsResponse): Map<string, Set<string>> {
  let ends = reportYearEndsByPayload.get(facts);
  if (!ends) {
    ends = annualReportYearEnds(
      Object.values(facts.facts).flatMap((namespace) =>
        Object.values(namespace).map((concept) => concept.units),
      ),
    );
    reportYearEndsByPayload.set(facts, ends);
  }
  return ends;
}

/**
 * The fiscal-year ends a companyfacts payload shows ({@link fiscalYearEnds}),
 * scanned once per payload — `get_snapshot` resolves every catalog concept from
 * the same one.
 */
export function filerFiscalYearEnds(facts: CompanyFactsResponse): string[] {
  return ownYearEnds(payloadReportYearEnds(facts));
}

/**
 * Whether `end` falls a whole number of years before `yearEnd`, give or take a
 * week — zero years included, so a 52/53-week year end a few days before the
 * report's own counts as a year end in its own right.
 */
function onEarlierYearEnd(end: string, yearEnd: string): boolean {
  const days = daysBetween(end, yearEnd);
  const drift = days - Math.round(days / 365.25) * 365.25;
  return days > 0 && Math.abs(drift) <= FISCAL_YEAR_END_TOLERANCE_DAYS;
}

/**
 * Every fiscal year a companyfacts payload closes, by its end date, sorted and
 * each listed once: each annual report's own year ({@link filerFiscalYearEnds})
 * plus the comparative years it restates — its year-long facts ending a whole
 * number of years before its own end, within a week — so the prior years of a
 * filer's first XBRL report count too (Microsoft's fiscal 2010 10-K closes 2009
 * and 2008 as well). A year-long figure ending anywhere else in the report's
 * year (a trailing twelve months to 09-30 in a December filer's 10-K) is no
 * fiscal-year end and stays out. This is the set a balance-sheet value is
 * selected on for an annual view (#167, #171). The 10-Q test of #148 keeps
 * {@link filerFiscalYearEnds}: it matches day of year only, where a comparative
 * year adds nothing but a wider tolerance.
 */
export function filerFiscalYearEndsWithComparatives(facts: CompanyFactsResponse): string[] {
  const ends = new Set<string>();
  for (const reported of payloadReportYearEnds(facts).values()) {
    const own = ownYearEnd(reported);
    for (const end of reported) if (end === own || onEarlierYearEnd(end, own)) ends.add(end);
  }
  return [...ends].sort();
}
