/**
 * @fileoverview Quarterly evidence for joint filing leads before and after SEC publishes sub.txt.
 * @module tests/scripts/joint-filing-leads
 */
import { describe, expect, it } from 'vitest';
import { confirmedLeads, publishedLeads } from '../../scripts/joint-filing-leads.js';

const parties = [
  { cik: 37634, name: 'FLORIDA POWER & LIGHT CO' },
  { cik: 753308, name: 'NEXTERA ENERGY INC' },
];
const filings = new Map([
  ['old', parties],
  ['later', parties],
]);
const first = 'adsh\tcik\taciks\r\nold\t753308\t37634\r\n';
const next = new Map([['new', parties]]);
const row = { accn: 'new', cik: 37634, entityName: 'NEXTERA ENERGY, INC.' };
const { groups } = publishedLeads(`${first}later\t753308\t37634`, filings);

describe('publishedLeads', () => {
  it('rejects a malformed table and leaves unknown, incomplete and conflicting filings unresolved', () => {
    expect(() => publishedLeads('cik\tadsh', filings)).toThrow('aciks');
    const { leads } = publishedLeads(
      `${first}old\t37634\t753308\nlater\t753308\t5\nother\t753308\t37634`,
      filings,
    );
    expect(leads.get('later')).toBeUndefined();
    expect(leads.get('old')).toBeUndefined();
    expect(leads.has('other')).toBe(false);
  });

  it('uses an accession’s own lead but carries neither lead forward when they differ', () => {
    const prior = publishedLeads(`${first}later\t37634\t753308`, filings);
    expect(prior.leads.get('old')).toBe(753308);
    expect(prior.leads.get('later')).toBe(37634);
    expect(confirmedLeads([row], next, prior.groups).get('new')).toBeUndefined();
  });
});

describe('confirmedLeads', () => {
  it('requires the same parties and a co-registrant naming the previous lead', () => {
    expect(confirmedLeads([row], next, groups).get('new')).toBe(753308);
    expect(confirmedLeads([row], next, new Map()).size).toBe(0);
    expect(confirmedLeads([], next, groups).size).toBe(0);
    const renamed = new Map([['new', [{ cik: 37634, name: 'Another' }, ...parties.slice(1)]]]);
    expect(confirmedLeads([row], renamed, groups).size).toBe(0);
  });

  it.each([{ cik: 753308 }, { cik: 4 }, { accn: 'other' }, { entityName: 'Unrelated' }])(
    'leaves insufficient evidence alone %o',
    (change) => {
      expect(confirmedLeads([{ ...row, ...change }], next, groups).get('new')).toBeUndefined();
    },
  );
});
