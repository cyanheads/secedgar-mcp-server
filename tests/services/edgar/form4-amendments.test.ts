/**
 * @fileoverview Tests for form4-amendments — pairing each Form 4/A an insider scan read with
 * the Form 4 it amends, and the rows of that Form 4 it restates (#267). The cases follow
 * sampled EDGAR pairs: full and partial restatements, a corrected date, rows sharing a key,
 * and one owner's two same-day Form 4s.
 * @module tests/services/edgar/form4-amendments
 */

import { describe, expect, it } from 'vitest';
import { pairAmendments, rowKey, type ScannedForm4 } from '@/services/edgar/form4-amendments.js';
import {
  type InsiderTransaction,
  type ParsedForm4,
  parseForm4Xml,
} from '@/services/edgar/ownership-parser.js';

const ISSUER = '0001652044';
const PORAT = '0001232582';
const WALKER = '0001196013';

/** A transaction row identified by the four fields a 4/A restates it under. */
function row(
  code: string,
  date: string | undefined,
  title = 'Class C Capital Stock',
  derivative = false,
): InsiderTransaction {
  return {
    is_derivative: derivative,
    security_title: title,
    transaction_date: date,
    transaction_code: code,
    transaction_type: 'other',
    shares_traded: 1,
    price_per_share: undefined,
    shares_owned_after: undefined,
    ownership_type: 'direct',
    ownership_nature: undefined,
  };
}

/** A scanned Form 4 (or, with `amends`, a 4/A stating that original filing date). */
function filing(
  accession: string,
  filingDate: string,
  transactions: InsiderTransaction[],
  opts: {
    amends?: string;
    owners?: string[];
    issuer?: string;
    period?: string;
    form?: '4' | '4/A';
  } = {},
): ScannedForm4 {
  const parsed: ParsedForm4 = {
    date_of_original_submission: opts.amends,
    issuer_cik: opts.issuer ?? ISSUER,
    issuer_name: 'Alphabet Inc.',
    issuer_ticker: 'GOOGL',
    period_of_report: opts.period ?? '2026-01-13',
    reporting_owners: (opts.owners ?? [PORAT]).map((cik) => ({
      cik,
      name: `Owner ${cik}`,
      is_director: false,
      is_officer: true,
      is_other: false,
      is_ten_percent_owner: false,
      officer_title: undefined,
    })),
    transactions,
  };
  return {
    accession,
    filingDate,
    form: opts.form ?? (opts.amends !== undefined ? '4/A' : '4'),
    parsed,
  };
}

const AWARD = row('A', '2026-01-13');
const WITHHOLDING = row('F', '2026-01-13');

describe('pairAmendments', () => {
  it('pairs a 4/A restating every row and marks each of them', () => {
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD, WITHHOLDING], { amends: '2026-01-15' }),
      filing('orig', '2026-01-15', [AWARD, WITHHOLDING]),
    ]);

    expect(result.pairs).toEqual([
      {
        amendment: 'amend',
        original: 'orig',
        restated: new Set([rowKey(AWARD), rowKey(WITHHOLDING)]),
        sharedKey: false,
        unmatched: false,
      },
    ]);
    expect(result.contested).toEqual([]);
    expect(result.unpaired).toEqual([]);
  });

  it('marks only the rows a partial 4/A restates', () => {
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD], { amends: '2026-01-15', owners: [WALKER] }),
      filing('orig', '2026-01-15', [AWARD, WITHHOLDING], { owners: [WALKER] }),
    ]);

    expect(result.pairs).toHaveLength(1);
    expect([...(result.pairs[0]?.restated ?? [])]).toEqual([rowKey(AWARD)]);
  });

  it('marks one original row a 4/A restates as several rows under its key', () => {
    const result = pairAmendments([
      filing('amend', '2016-03-03', [AWARD, AWARD, AWARD], { amends: '2016-03-01' }),
      filing('orig', '2016-03-01', [AWARD, WITHHOLDING]),
    ]);

    expect(result.pairs[0]).toMatchObject({ sharedKey: false, unmatched: false });
    expect([...(result.pairs[0]?.restated ?? [])]).toEqual([rowKey(AWARD)]);
  });

  it('leaves rows sharing the restated key unmarked and flags the pair, still marking a unique one', () => {
    const grant = row('A', '2026-02-18', 'Class A Common Stock');
    const withholding = row('F', '2026-02-18', 'Class A Common Stock');
    const option = row('A', '2026-02-18', 'Stock Option (Right to Buy)', true);
    const result = pairAmendments([
      filing('amend', '2026-03-03', [grant, withholding], {
        amends: '2026-02-20',
        period: '2026-02-18',
      }),
      filing('orig', '2026-02-20', [grant, grant, withholding, option], { period: '2026-02-18' }),
    ]);

    expect(result.pairs).toEqual([
      {
        amendment: 'amend',
        original: 'orig',
        restated: new Set([rowKey(withholding)]),
        sharedKey: true,
        unmatched: false,
      },
    ]);
  });

  it('flags a 4/A row matching no original row, marking the rows that do match', () => {
    const exercise = row('M', '2026-02-26', 'Common Stock');
    const result = pairAmendments([
      filing('amend', '2026-03-04', [exercise, WITHHOLDING], { amends: '2026-03-02' }),
      // The original dated its exercise 2002-02-26, the year the 4/A corrects.
      filing('orig', '2026-03-02', [row('M', '2002-02-26', 'Common Stock'), WITHHOLDING]),
    ]);

    expect(result.pairs).toEqual([
      expect.objectContaining({
        restated: new Set([rowKey(WITHHOLDING)]),
        sharedKey: false,
        unmatched: true,
      }),
    ]);
  });

  it('singles out the same-day Form 4 whose period matches the 4/A’s', () => {
    const sale = row('F', '2026-02-28', 'Common Stock');
    const result = pairAmendments([
      filing('amend', '2026-03-03', [sale], { amends: '2026-03-03', period: '2026-02-28' }),
      filing('second', '2026-03-03', [sale], { period: '2026-02-28' }),
      filing('first', '2026-03-03', [row('A', '2026-02-27', 'Common Stock'), sale], {
        period: '2026-02-27',
      }),
    ]);

    expect(result.pairs.map((pair) => pair.original)).toEqual(['second']);
  });

  it('falls back to a shared row when the periods do not single one out', () => {
    const result = pairAmendments([
      filing('amend', '2026-03-05', [WITHHOLDING], { amends: '2026-03-03', period: '2026-03-01' }),
      filing('award', '2026-03-03', [AWARD]),
      filing('withholding', '2026-03-03', [WITHHOLDING]),
    ]);

    expect(result.pairs.map((pair) => pair.original)).toEqual(['withholding']);
  });

  it('leaves a 4/A unpaired when several Form 4s still qualify', () => {
    const result = pairAmendments([
      filing('amend', '2026-03-05', [WITHHOLDING], { amends: '2026-03-03' }),
      filing('one', '2026-03-03', [WITHHOLDING]),
      filing('two', '2026-03-03', [WITHHOLDING]),
    ]);

    expect(result.pairs).toEqual([]);
    expect(result.unpaired).toEqual([
      { amendment: 'amend', filingDate: '2026-03-05', amendsDate: '2026-03-03', reason: 'several' },
    ]);
  });

  it.each([
    ['another owner set', { owners: [PORAT, WALKER] }],
    ['another issuer', { issuer: '0000320193' }],
    ['another filing date', { date: '2026-01-14' }],
    ['a 4/A on the stated date', { form: '4/A' as const }],
  ])('pairs nothing with a Form 4 of %s', (_label, differ) => {
    const { date, ...opts } = { date: '2026-01-15', ...differ };
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD], { amends: '2026-01-15' }),
      filing('orig', date, [AWARD], opts),
    ]);

    expect(result.pairs).toEqual([]);
    expect(result.unpaired[0]).toEqual({
      amendment: 'amend',
      filingDate: '2026-02-20',
      amendsDate: '2026-01-15',
      reason: 'none',
    });
  });

  it('matches a joint filing’s owners in any order and padding', () => {
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD], {
        amends: '2026-01-15',
        owners: ['19617', '2005954'],
      }),
      filing('orig', '2026-01-15', [AWARD], {
        owners: ['0002005954', '0000019617'],
        issuer: '1652044',
      }),
    ]);

    expect(result.pairs.map((pair) => pair.original)).toEqual(['orig']);
  });

  it('marks nothing when two 4/As amend one Form 4, naming them as contested', () => {
    const result = pairAmendments([
      filing('later', '2026-03-01', [AWARD], { amends: '2026-01-15' }),
      filing('earlier', '2026-02-20', [WITHHOLDING], { amends: '2026-01-15' }),
      filing('orig', '2026-01-15', [AWARD, WITHHOLDING]),
    ]);

    expect(result.pairs).toEqual([]);
    expect(result.contested).toEqual([{ original: 'orig', amendments: ['later', 'earlier'] }]);
  });

  it('leaves a 4/A stating no original date unpaired', () => {
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD], { form: '4/A' }),
      filing('orig', '2026-01-15', [AWARD]),
    ]);

    expect(result.unpaired).toEqual([
      { amendment: 'amend', filingDate: '2026-02-20', reason: 'no_date' },
    ]);
    expect(result.unpaired[0]).not.toHaveProperty('amendsDate');
  });

  it('pairs each of several 4/As with its own Form 4, newest 4/A first', () => {
    const result = pairAmendments([
      filing('amend-walker', '2026-02-20', [AWARD], { amends: '2026-01-15', owners: [WALKER] }),
      filing('amend-porat', '2026-02-19', [AWARD], { amends: '2026-01-15' }),
      filing('orig-porat', '2026-01-15', [AWARD]),
      filing('orig-walker', '2026-01-15', [AWARD], { owners: [WALKER] }),
    ]);

    expect(result.pairs.map(({ amendment, original }) => [amendment, original])).toEqual([
      ['amend-walker', 'orig-walker'],
      ['amend-porat', 'orig-porat'],
    ]);
  });

  it('pairs a 4/A filed under a namespace prefix with its unprefixed Form 4 (#295)', () => {
    const prefixed = parseForm4Xml(`<n1:ownershipDocument>
      <n1:dateOfOriginalSubmission>2026-01-15</n1:dateOfOriginalSubmission>
      <n1:issuer><n1:issuerCik>${ISSUER}</n1:issuerCik></n1:issuer>
      <n1:reportingOwner>
        <n1:reportingOwnerId><n1:rptOwnerCik>${PORAT}</n1:rptOwnerCik></n1:reportingOwnerId>
      </n1:reportingOwner>
      <n1:nonDerivativeTable><n1:nonDerivativeTransaction>
        <n1:securityTitle><n1:value>Class C Capital Stock</n1:value></n1:securityTitle>
        <n1:transactionDate><n1:value>2026-01-13</n1:value></n1:transactionDate>
        <n1:transactionCoding><n1:transactionCode>A</n1:transactionCode></n1:transactionCoding>
      </n1:nonDerivativeTransaction></n1:nonDerivativeTable>
    </n1:ownershipDocument>`);
    const result = pairAmendments([
      { accession: 'amend', filingDate: '2026-02-20', form: '4/A', parsed: prefixed },
      filing('orig', '2026-01-15', [AWARD, WITHHOLDING]),
    ]);

    expect(result.unpaired).toEqual([]);
    expect(result.pairs).toEqual([
      expect.objectContaining({
        amendment: 'amend',
        original: 'orig',
        restated: new Set([rowKey(AWARD)]),
      }),
    ]);
  });

  it('tells rows apart by derivative table, security, date, and code', () => {
    const keys = [
      rowKey(AWARD),
      rowKey(row('A', '2026-01-13', 'Class C Capital Stock', true)),
      rowKey(row('A', '2026-01-13', 'Class A Common Stock')),
      rowKey(row('A', '2026-01-14')),
      rowKey(row('A', undefined)),
      rowKey(row('F', '2026-01-13')),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    const resized: InsiderTransaction = { ...AWARD, shares_traded: 99 };
    expect(rowKey(resized)).toBe(rowKey(AWARD));
  });
});
