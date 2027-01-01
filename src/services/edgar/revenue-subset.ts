/**
 * @fileoverview Compare the displayed ASC 606 line with broader US GAAP revenue
 * measures without substituting one definition for another (#290, #410).
 * @module services/edgar/revenue-subset
 */
import { resolveConcept } from './concept-map.js';
import {
  formatExactAmount,
  resolveFrameSeriesByUnit,
  resolveYtdSeriesByUnit,
  type TagPrioritizedUnit,
} from './concept-series.js';
import { filerFiscalYearEnds } from './fact-periods.js';
import type { CompanyFactsResponse, ConceptTaxonomy } from './types.js';

type RevenuePoint = Pick<TagPrioritizedUnit, 'tag' | 'unit' | 'start' | 'end' | 'val'> & {
  period: string;
};
type Source =
  | { kind: 'facts'; facts: CompanyFactsResponse }
  | {
      kind: 'units';
      units: readonly TagPrioritizedUnit[];
      facts?: CompanyFactsResponse | undefined;
      ytd?: boolean;
    };

const contractTags = new Set([
  'RevenueFromContractWithCustomerExcludingAssessedTax',
  'RevenueFromContractWithCustomerIncludingAssessedTax',
]);
const NONINTEREST = 'NoninterestIncome';
const NET_INTEREST = 'InterestIncomeExpenseNet';

/** A calendar frame alone does not identify the dates a figure covers. */
function amount(point: RevenuePoint, tag: string, source: Source): number | undefined {
  const { unit, period, start, end } = point;
  const raw = source.facts?.facts['us-gaap']?.[tag]?.units?.[unit];
  const rows =
    source.kind === 'units' && tag === 'Revenues'
      ? source.units.filter((row) => row.tag === tag && row.unit === unit)
      : Array.isArray(raw)
        ? raw.map((row) => ({ ...row, tag, tagIndex: 0, unit }))
        : [];
  if (!rows.length) return;
  const facts = source.facts;
  const periods =
    source.kind === 'units' && source.ytd
      ? resolveYtdSeriesByUnit(rows)
      : resolveFrameSeriesByUnit(
          rows,
          'priority',
          facts ? () => filerFiscalYearEnds(facts) : undefined,
        );
  const value = periods.get(unit)?.get(period);
  return value && value.start === start && value.end === end ? value.val : undefined;
}

function candidate(concept: string, taxonomy: ConceptTaxonomy, point: RevenuePoint): boolean {
  return (
    taxonomy === 'us-gaap' &&
    point.start !== undefined &&
    contractTags.has(point.tag) &&
    resolveConcept(concept) === resolveConcept('revenue')
  );
}

function bankCaveat(point: RevenuePoint, fees: number, net: number): string | undefined {
  const sum = fees + net;
  if (sum <= point.val) return;
  return `For ${point.period}, ${point.tag} of ${formatExactAmount(point.val)} ${point.unit} covers ASC 606 contracts. The calculated sum of ${NET_INTEREST} (${formatExactAmount(net)}) and ${NONINTEREST} (${formatExactAmount(fees)}) is ${formatExactAmount(sum)} ${point.unit}. Pass either raw tag to secedgar_get_financials to read that line.`;
}

/** Return one warning, for the first reported point with a larger measure on the same dates. */
export function revenueSubsetCaveat(
  concept: string,
  taxonomy: ConceptTaxonomy,
  points: readonly RevenuePoint[],
  source: Source,
): string | undefined {
  for (const point of points) {
    if (!candidate(concept, taxonomy, point)) continue;
    for (const tag of ['Revenues', 'RevenuesNetOfInterestExpense']) {
      const broader = amount(point, tag, source);
      if (broader !== undefined && broader > point.val) {
        return `For ${point.period}, this filer reports ${tag} of ${formatExactAmount(broader)} ${point.unit} against ${point.tag} of ${formatExactAmount(point.val)} ${point.unit}. ${point.tag} covers only ASC 606 contract revenue, which can be a subset of consolidated revenue. Pass "${tag}" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read the broader line.`;
      }
    }
    const fees = amount(point, NONINTEREST, source);
    if (fees === undefined) continue;
    const net = amount(point, NET_INTEREST, source);
    if (net === undefined) continue;
    const warning = bankCaveat(point, fees, net);
    if (warning) return warning;
  }
  return;
}

/** Companyconcept reads omit the bank components. Check their dates before spending another read. */
export async function financialRevenueCaveat(
  concept: string,
  taxonomy: ConceptTaxonomy,
  point: RevenuePoint,
  source: Extract<Source, { kind: 'units' }>,
  read: ((tag: string) => Promise<CompanyFactsResponse | undefined>) | undefined,
): Promise<string | undefined> {
  if (!candidate(concept, taxonomy, point)) return;
  const direct = revenueSubsetCaveat(concept, taxonomy, [point], source);
  if (direct || !read) return direct;
  const fees = amount(point, NONINTEREST, { ...source, facts: await read(NONINTEREST) });
  if (fees === undefined) return;
  const net = amount(point, NET_INTEREST, { ...source, facts: await read(NET_INTEREST) });
  return net === undefined ? undefined : bankCaveat(point, fees, net);
}
