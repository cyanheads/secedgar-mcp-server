/**
 * @fileoverview Attribute a joint periodic report's consolidated frame row to the registrant
 * it names (#377, #394). The quarterly EDGAR XBRL indexes list every CIK and name on an accession,
 * including reports newer than the Financial Statement Data Sets. A report filed since the bundled
 * index was built goes by its CIK's earlier joint reports. Regenerate the index with
 * bun run gen:joint-filings.
 * @module services/edgar/joint-filings
 */

import {
  foldNamePunctuation,
  normalizeCompanySuffix,
  withoutTrailingTag,
} from './company-names.js';
import filings from './data/joint-filings.json' with { type: 'json' };
import type { FrameEntry, FramesResponse } from './types.js';

const nameKey = (name: string) =>
  normalizeCompanySuffix(foldNamePunctuation(withoutTrailingTag(name.toLowerCase())));
/** One report's registrants: CIK to folded name. */
type Parties = ReadonlyMap<number, string>;

/** The two-digit year in an accession number, which is the year it was filed. */
const filingYear = (accn: string) => Number(accn.slice(11, 13));
const newestYear = (accessions: readonly string[]) => Math.max(...accessions.map(filingYear));

/** The index holds every joint report numbered in an earlier year than this. */
const indexYear = newestYear(filings.flatMap(({ accessions }) => accessions));
const byAccession = new Map<string, Parties>();
/** CIK to the parties of each report it is on, the newest first. */
const byCik = new Map<number, Parties[]>();
// The index lists parties in the order they first filed together, so of two groups last seen in
// one year the later-listed is the newer.
const newestFirst = filings
  .toReversed()
  .sort((a, b) => newestYear(b.accessions) - newestYear(a.accessions));
for (const { accessions, filers } of newestFirst) {
  const parties = new Map(filers.map(({ cik, name }) => [cik, nameKey(name)]));
  for (const accn of accessions) byAccession.set(accn, parties);
  for (const { cik } of filers) byCik.set(cik, [...(byCik.get(cik) ?? []), parties]);
}

/** The one party with this folded name, or `undefined` when none or several have it. */
function partyNamed(parties: Parties, key: string): number | undefined {
  const matches = [...parties].filter(([, name]) => name === key);
  return matches.length === 1 ? matches[0]?.[0] : undefined;
}

/**
 * The registrant a row's name identifies among the filers of its report, else the row's own CIK.
 * An accession the index lacks may be a joint report filed since, so it is read through the CIK's
 * newest joint report that settles the name. One from a year the index covers was filed alone,
 * whatever its name: a mirror gives every row of a CIK its newest name, which can be the parent's.
 */
function reportingCik({ accn, cik, entityName }: FrameEntry): number {
  const known = byCik.get(cik);
  if (!known) return cik;
  const key = nameKey(entityName);
  // Noble's parent now has the name its subsidiary had in 2014, so its own past names come first.
  if (known.some((parties) => parties.get(cik) === key)) return cik;
  const own = byAccession.get(accn);
  if (own) return (own.has(cik) ? partyNamed(own, key) : undefined) ?? cik;
  if (filingYear(accn) < indexYear) return cik;
  for (const parties of known) {
    const match = partyNamed(parties, key);
    if (match !== undefined) return match;
  }
  return cik;
}

function sameFact(a: FrameEntry, b: FrameEntry): boolean {
  return (
    a.val === b.val &&
    a.start === b.start &&
    a.end === b.end &&
    nameKey(a.entityName) === nameKey(b.entityName)
  );
}

/**
 * Resolve before industry filtering or ranking. An issuer's own row wins even when a later
 * joint filing repeats the amount. Leave conflicting facts under their original CIKs.
 */
export function reconcileJointFilings(frame: FramesResponse): FramesResponse {
  const candidates = new Map<number, FrameEntry[]>();
  for (const row of frame.data) {
    const issuer = reportingCik(row);
    if (issuer === row.cik) continue;
    const rows = candidates.get(issuer) ?? [];
    rows.push(row);
    candidates.set(issuer, rows);
  }
  if (!candidates.size) return frame;

  const byCik = new Map(frame.data.map((row) => [row.cik, row]));
  const removed = new Set<FrameEntry>();
  const assigned = new Map<FrameEntry, number>();
  for (const [issuer, rows] of candidates) {
    const own = byCik.get(issuer);
    const representative = own ?? rows[0];
    if (own && reportingCik(own) !== issuer) continue;
    if (!representative || !rows.every((row) => sameFact(row, representative))) continue;
    for (const row of rows) {
      if (row === representative) assigned.set(row, issuer);
      else removed.add(row);
    }
  }

  const data = frame.data
    .filter((row) => !removed.has(row))
    .map((row) => {
      const cik = assigned.get(row);
      return cik === undefined ? row : { ...row, cik };
    });
  return { ...frame, data, pts: frame.pts - removed.size };
}
