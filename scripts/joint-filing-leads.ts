/**
 * @fileoverview Match each quarterly XBRL index to SEC's evidence for the reporting CIK.
 * @module scripts/joint-filing-leads
 */
import { jointFilingName } from '../src/services/edgar/joint-filing-name.js';

/** The generator orders each group by CIK before matching it across quarters. */
export interface Registrant {
  cik: number;
  name: string;
}

type Filings = ReadonlyMap<string, Registrant[]>;

/** Match sub.txt by accession and complete party set. Only unanimous groups can carry forward. */
export function publishedLeads(table: string, filings: Filings) {
  const [header = '', ...rows] = table.split('\n');
  const columns = header.trimEnd().split('\t');
  const accession = columns.indexOf('adsh');
  const cik = columns.indexOf('cik');
  const others = columns.indexOf('aciks');
  if (Math.min(accession, cik, others) < 0) {
    throw new Error('Missing adsh, cik or aciks in sub.txt.');
  }
  const leads = new Map<string, number | undefined>();
  for (const row of rows) {
    const cells = row.trimEnd().split('\t');
    const accn = cells[accession];
    const additional = cells[others];
    if (!accn || !additional) continue;
    const parties = filings.get(accn);
    if (!parties || parties.length < 2) continue;
    const lead = Number(cells[cik]);
    const ids = new Set([lead, ...additional.split(/\s+/).map(Number)]);
    if (ids.size === parties.length && parties.every((p) => ids.has(p.cik))) {
      leads.set(accn, leads.has(accn) ? undefined : lead);
    }
  }
  const groups = new Map<string, number | undefined>();
  for (const [accn, parties] of filings) {
    if (parties.length < 2) continue;
    const key = JSON.stringify(parties);
    const lead = leads.get(accn);
    groups.set(key, groups.has(key) && groups.get(key) !== lead ? undefined : lead);
  }
  return { groups, leads };
}

/** Until sub.txt arrives, require a co-registrant's row on this accession to name the same
 * lead the identical parties had in the latest published quarter. */
export function confirmedLeads(
  rows: readonly { accn: string; cik: number; entityName: string }[],
  filings: Filings,
  groups: ReadonlyMap<string, number | undefined>,
) {
  const leads = new Map<string, number | undefined>();
  for (const { accn, cik, entityName } of rows) {
    const parties = filings.get(accn);
    if (!parties || parties.length < 2 || !parties.some((p) => p.cik === cik)) continue;
    const lead = groups.get(JSON.stringify(parties));
    if (lead === undefined || cik === lead) continue;
    const name = jointFilingName(entityName);
    const matches = parties.filter((p) => jointFilingName(p.name) === name);
    if (matches.length !== 1 || matches[0]?.cik !== lead) {
      leads.set(accn, undefined);
    } else if (!leads.has(accn)) {
      leads.set(accn, lead);
    }
  }
  return leads;
}
