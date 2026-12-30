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
const settledFrame = (holderFormsResolved: boolean, ...data: FrameEntry[]) => {
  const frame = {
    ccp: 'CY2026Q3I',
    data,
    label: '',
    tag: 'Assets',
    taxonomy: 'us-gaap',
    uom: 'USD',
  };
  const result = reconcileJointFilings({ ...frame, holderFormsResolved, pts: data.length });
  expect(result.pts).toBe(result.data.length);
  return result.data.map(({ accn, cik }) => [cik, accn]);
};
const settled = (...data: FrameEntry[]) => settledFrame(false, ...data);
const stored = (...data: FrameEntry[]) => settledFrame(true, ...data);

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
describe('reconcileJointFilings — stored company names (#399)', () => {
  const ownName = { ...FPL, accn: '0000753308-26-000081', entityName: 'FLORIDA POWER & LIGHT CO' };

  it('keeps the lead’s own row for equal amounts on indexed reports', () => {
    expect(stored(ownName, NEXTERA)).toEqual([[753308, NEXTERA.accn]]);
    const dow = row(1751788, 'Dow Inc.', '0001751788-26-000160', 58538000000);
    const chemical = row(29915, 'DOW CHEMICAL CO /DE/', '0001751788-26-000147', 58538000000);
    expect(stored(dow, chemical)).toEqual([[1751788, dow.accn]]);
  });

  it('uses each accession’s lead when the same parties took turns, leaving conflicting leads alone', () => {
    const first = '0001144326-12-000017';
    const second = '0001144326-12-000020';
    const paper = row(1144326, 'APPLETON PAPERS INC/WI', first);
    const holding = row(1166365, 'PAPERWEIGHT DEVELOPMENT CORP', second);
    expect(stored(paper, { ...holding, accn: first })).toEqual([[1144326, first]]);
    expect(stored({ ...paper, accn: second }, holding)).toEqual([[1166365, second]]);
    expect(stored({ ...paper, accn: second }, { ...holding, accn: first })).toEqual([
      [1144326, second],
      [1166365, first],
    ]);
  });

  it('keeps a lone subsidiary and an unindexed own-name row beside the parent', () => {
    expect(stored(ownName)).toEqual([[37634, ownName.accn]]);
    const unknown = { ...ownName, accn: FPL.accn };
    expect(stored(unknown, NEXTERA)).toEqual([
      [37634, FPL.accn],
      [753308, NEXTERA.accn],
    ]);
  });

  it('uses the same evidence for zero as for any other amount', () => {
    const zero = { ...NEXTERA, val: 0 };
    expect(stored({ ...ownName, val: 0 }, zero)).toEqual([[753308, zero.accn]]);
    expect(stored({ ...ownName, val: 0, accn: FPL.accn }, zero)).toHaveLength(2);
  });

  it.each([{ val: 99 }, { start: '2026-01-01' }, { end: '2026-06-30' }, { cik: 7 }])(
    'keeps distinct or unrelated facts %o',
    (change) => {
      const other = { ...ownName, ...change };
      expect(stored(other, NEXTERA)).toEqual([
        [other.cik, other.accn],
        [753308, NEXTERA.accn],
      ]);
    },
  );
});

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
    expect(stored(partnership, parent)).toEqual([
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
