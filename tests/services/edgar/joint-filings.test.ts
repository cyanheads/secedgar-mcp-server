/**
 * @fileoverview Which registrant a frame row goes to when several file one periodic report
 * (#377, #394): the parties of the row's own accession, or of the CIK's earlier joint reports
 * when the bundled index has no such accession. Runs against the bundled index, so an accession
 * meant to be missing from it is numbered in 2099.
 * @module tests/services/edgar/joint-filings
 */

import { describe, expect, it } from 'vitest';
import { reconcileJointFilings } from '@/services/edgar/joint-filings.js';
import type { FrameEntry } from '@/services/edgar/types.js';

const row = (cik: number, entityName: string, accn: string, val = 100): FrameEntry => ({
  accn,
  cik,
  end: '2026-09-30',
  entityName,
  loc: '',
  val,
});
/** Each row's CIK and accession after reconciling, in frame order. */
const settled = (...data: FrameEntry[]) => {
  const frame = {
    ccp: 'CY2026Q3I',
    data,
    label: '',
    tag: 'Assets',
    taxonomy: 'us-gaap',
    uom: 'USD',
  };
  const result = reconcileJointFilings({ ...frame, pts: data.length });
  expect(result.pts).toBe(result.data.length);
  return result.data.map(({ accn, cik }) => [cik, accn]);
};

const NEXTERA = row(753308, 'NEXTERA ENERGY INC', '0000753308-26-000031');
/** Florida Power & Light, which SEC names after its parent on their joint reports. */
const FPL = row(37634, 'NEXTERA ENERGY, INC.', '0000753308-99-000001');

describe('reconcileJointFilings — an accession the index lacks (#394)', () => {
  it('drops the copy beside the parent’s own row', () => {
    expect(settled(FPL, NEXTERA)).toEqual([[753308, NEXTERA.accn]]);
  });

  it('moves a lone copy to the parent under its own accession', () => {
    expect(settled(FPL)).toEqual([[753308, FPL.accn]]);
  });

  it('takes the newer of two parents that carried one name', () => {
    const accn = '0000109177-99-000001';
    expect(settled(row(1592706, 'Spectrum Brands Holdings, Inc.', accn))).toEqual([[109177, accn]]);
  });

  it.each([
    ['an accession from a year the index covers', { ...FPL, accn: '0000753308-19-999999' }],
    ['its own name', { ...FPL, entityName: 'FLORIDA POWER & LIGHT CO' }],
    ['a name no joint report carries', { ...FPL, entityName: 'Unrelated' }],
    ['a name two parties share', row(830253, 'UNITED REFINING CO', '0001193125-99-000001')],
    ['a CIK on no joint report', { ...FPL, cik: 7 }],
  ])('leaves %s under SEC’s CIK', (_case, lone) => {
    expect(settled(lone)).toEqual([[lone.cik, lone.accn]]);
  });

  it.each([
    ['another amount', { ...FPL, val: 99 }],
    ['another date', { ...FPL, end: '2026-06-30' }],
  ])('keeps both rows on %s', (_case, copy) => {
    expect(settled(copy, NEXTERA)).toEqual([
      [37634, FPL.accn],
      [753308, NEXTERA.accn],
    ]);
  });
});

/** A mirror gives every row of a CIK its newest name, which can be the parent's. */
describe('reconcileJointFilings — a report one party filed alone', () => {
  it('stays with that party in a year before the index’s newest', () => {
    const westar = row(54507, 'EVERGY, INC.', '0000054507-18-000012');
    expect(settled(westar)).toEqual([[54507, westar.accn]]);
  });

  it('stays with that party in the newest year, beside the parent’s equal amount', () => {
    const partnership = row(1492869, 'SL GREEN REALTY CORP', '0001628280-26-011290');
    const parent = row(1040971, 'SL GREEN REALTY CORP', '0001040971-25-000006');
    expect(settled(partnership, parent)).toEqual([
      [1492869, partnership.accn],
      [1040971, parent.accn],
    ]);
  });
});

describe('reconcileJointFilings — parties that swapped names', () => {
  it('keeps the parent’s row when its present name was once the subsidiary’s', () => {
    const noble = row(1458891, 'Noble Corp', '0001193125-14-076924');
    expect(settled(noble)).toEqual([[1458891, noble.accn]]);
  });
});
