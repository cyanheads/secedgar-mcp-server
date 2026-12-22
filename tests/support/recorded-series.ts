/**
 * @fileoverview Reads the recorded companyfacts payloads in
 * `tests/fixtures/companyfacts/series/` and resolves one concept's rows from them the
 * way the tools do. Each file is one filer's payload recorded on 2026-12-21 and trimmed
 * to the tags and period lengths the series tests read; every fact is as SEC serves it.
 * @module tests/support/recorded-series
 */

import { readFileSync } from 'node:fs';
import { resolveConceptTarget } from '@/services/edgar/concept-map.js';
import {
  companyFactsUnits,
  type FramedUnit,
  matchesPeriodType,
  type RelatedTagReading,
  relatedTagReadings,
  relatedTagsFor,
  seriesFromCompanyFacts,
  type TagPrioritizedUnit,
} from '@/services/edgar/concept-series.js';
import { filerFiscalYearEndsWithComparatives } from '@/services/edgar/fact-periods.js';
import type { CompanyConceptResponse, CompanyFactsResponse } from '@/services/edgar/types.js';

/** A recorded payload by ticker. */
export function recordedFacts(ticker: string): CompanyFactsResponse {
  return JSON.parse(
    readFileSync(
      new URL(`../fixtures/companyfacts/series/${ticker}.json`, import.meta.url),
      'utf8',
    ),
  );
}

/** What SEC's companyconcept endpoint answers for one tag of a recorded payload; `null` for a tag it lacks. */
export function recordedConcept(
  payload: CompanyFactsResponse,
  taxonomy: string,
  tag: string,
): CompanyConceptResponse | null {
  const concept = payload.facts[taxonomy]?.[tag];
  if (!concept) return null;
  return {
    cik: 1,
    description: concept.description ?? '',
    entityName: payload.entityName ?? '',
    label: concept.label ?? '',
    tag,
    taxonomy,
    units: concept.units,
  };
}

/** One concept of a recorded filer: its rows newest first and the facts they come from. */
export interface RecordedSeries {
  facts: TagPrioritizedUnit[];
  related: RelatedTagReading[];
  rows: (FramedUnit & { period: string })[];
  yearEnds: string[];
}

export function recordedSeries(
  ticker: string,
  concept: string,
  periodType: 'annual' | 'quarterly',
): RecordedSeries {
  const payload = recordedFacts(ticker);
  const { tags } = resolveConceptTarget(concept, 'us-gaap');
  const yearEnds = filerFiscalYearEndsWithComparatives(payload);
  const rows = (seriesFromCompanyFacts(payload, 'us-gaap', tags)?.series ?? [])
    .filter((row) =>
      row.start === undefined && periodType === 'annual'
        ? yearEnds.includes(row.end)
        : matchesPeriodType(row.frame, periodType),
    )
    .map((row) => ({ ...row, period: row.frame }));
  return {
    facts: companyFactsUnits(payload, 'us-gaap', tags),
    related: relatedTagReadings(payload, relatedTagsFor(concept, 'us-gaap')),
    rows,
    yearEnds,
  };
}
