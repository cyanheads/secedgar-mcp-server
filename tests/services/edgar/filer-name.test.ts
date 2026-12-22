/**
 * @fileoverview Which source names a matched filer (#340): the ticker file, the filer's own SEC
 * payload, or the match itself. Tool suites prove only their wiring.
 * @module tests/services/edgar/filer-name
 */
import { describe, expect, it } from 'vitest';
import { filerName } from '@/services/edgar/filer-name.js';

const cik = '0000719739';

describe('filerName', () => {
  it.each([
    [
      'a listed company',
      { cik, ticker: 'INTC', name: 'INTEL CORP' },
      'Intel Corporation',
      'INTEL CORP',
    ],
    ['a bare CIK', { cik }, 'SVB Financial Group', 'SVB Financial Group'],
    ['a former name', { cik, name: 'tesla motors inc' }, 'Tesla, Inc.', 'Tesla, Inc.'],
    [
      'a ticker with no name',
      { cik, ticker: 'VFINX' },
      'VANGUARD INDEX FUNDS',
      'VANGUARD INDEX FUNDS',
    ],
    ['a former name, no payload', { cik, name: 'tesla motors inc' }, undefined, 'tesla motors inc'],
    [
      'a former name, an empty payload name',
      { cik, name: 'tesla motors inc' },
      '',
      'tesla motors inc',
    ],
    ['a bare CIK, an empty payload name', { cik }, '', undefined],
    ['a bare CIK, no payload', { cik }, undefined, undefined],
  ])('names %s', (_case, match, payloadName, expected) => {
    expect(filerName(match, payloadName)).toBe(expected);
  });
});
