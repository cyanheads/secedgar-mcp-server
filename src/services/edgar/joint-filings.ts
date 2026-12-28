/**
 * @fileoverview Attribute a joint periodic report's consolidated frame row to the registrant
 * it names (#377). The quarterly EDGAR XBRL indexes list every CIK and name on an accession,
 * including reports newer than the Financial Statement Data Sets. Regenerate the bundled
 * index with bun run gen:joint-filings.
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
const byAccession = new Map<string, ReadonlyMap<number, string>>();
for (const { accessions, filers } of filings) {
  const names = new Map(filers.map(({ cik, name }) => [cik, nameKey(name)]));
  for (const accn of accessions) byAccession.set(accn, names);
}

/** Only a name unique within the very filing that includes the supplied CIK can supersede it. */
function reportingCik(row: FrameEntry): number {
  const names = byAccession.get(row.accn);
  if (!names?.has(row.cik)) return row.cik;
  const key = nameKey(row.entityName);
  let match: number | undefined;
  for (const [cik, name] of names) {
    if (key !== name) continue;
    if (match !== undefined) return row.cik;
    match = cik;
  }
  return match ?? row.cik;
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
