/**
 * @fileoverview Tests for the check of a live annual net-income frame, over SEC's own CY2024
 * rows and the filers' facts for that year (`tests/fixtures/frames/net-income-cy2024.json`).
 * @module tests/services/edgar/proxy-held-frames.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { checkProxyHeldRows } from '@/services/edgar/proxy-held-frames.js';
import type { CompanyConceptUnit, FramesResponse } from '@/services/edgar/types.js';

const { facts, frame, operatingCashFlow } = JSON.parse(
  readFileSync(new URL('../../fixtures/frames/net-income-cy2024.json', import.meta.url), 'utf8'),
) as {
  facts: Record<string, CompanyConceptUnit[]>;
  frame: FramesResponse;
  operatingCashFlow: FramesResponse;
};

/** Reads that answer from the fixture, with the CIKs whose facts were asked for. */
function fixtureReads() {
  const readFacts = vi.fn(async (cik: string) => facts[cik]);
  return {
    asked: () => readFacts.mock.calls.map(([cik]) => cik),
    reads: { facts: readFacts, operatingCashFlow: async () => operatingCashFlow },
  };
}

const leading = (rows: readonly { entityName: string; val: number }[], n: number) =>
  rows.slice(0, n).map(({ entityName, val }) => [entityName, val]);

describe('checkProxyHeldRows', () => {
  it('ranks CY2024 by what the companies reported, not by what their proxies repeat', async () => {
    const { reads } = fixtureReads();
    const { ranked, unread } = await checkProxyHeldRows(
      frame,
      { descending: true, through: 8 },
      reads,
    );

    // SEC's frame has The RealReal first with 134,202,000,000 and HighPeak third with 95,069,000,000.
    expect(leading(ranked, 8)).toEqual([
      ['Alphabet Inc.', 100_118_000_000],
      ['Apple Inc.', 93_736_000_000],
      ['BERKSHIRE HATHAWAY INC', 88_995_000_000],
      ['Microsoft Corporation', 88_136_000_000],
      ['NVIDIA CORPORATION', 72_880_000_000],
      ['JPMORGAN CHASE & CO', 58_471_000_000],
      ['EXXON MOBIL CORPORATION', 33_680_000_000],
      ['SCHWAB CHARLES CORP', 5_942_000_000],
    ]);
    expect(unread).toEqual([]);
    expect(ranked).toHaveLength(frame.data.length);
  });

  it('keeps SEC’s value beside a replaced one, and cites the annual report', async () => {
    const { reads } = fixtureReads();
    const { ranked } = await checkProxyHeldRows(frame, { descending: true, through: 8 }, reads);

    const realReal = ranked.find(({ cik }) => cik === 1_573_221);
    expect(realReal).toMatchObject({ frameVal: 134_202_000_000, val: -134_202_000 });
    expect(facts['0001573221']?.find(({ accn }) => accn === realReal?.accn)?.form).toBe('10-K');
    expect(ranked.find(({ entityName }) => entityName === 'Apple Inc.')).not.toHaveProperty(
      'frameVal',
    );
  });

  it('finds a large company whose figure was filed in thousands or millions', async () => {
    const { reads } = fixtureReads();
    const { ranked } = await checkProxyHeldRows(frame, { descending: true, through: 9 }, reads);

    expect(leading(ranked, 9).slice(-2)).toEqual([
      ['SCHWAB CHARLES CORP', 5_942_000_000],
      ['FedEx Corporation', 4_092_000_000],
    ]);
  });

  it('corrects the largest losses when the ranking starts from the bottom', async () => {
    const { reads } = fixtureReads();
    const { ranked } = await checkProxyHeldRows(frame, { descending: false, through: 2 }, reads);

    // SEC's frame has Xcel Brands first with a loss of 22,395,000,000,000.
    expect(leading(ranked, 1)).toEqual([['INTEL CORPORATION', -18_756_000_000]]);
  });

  it('reads no filer whose cash flow comes from the same filing, and each other one once', async () => {
    const { asked, reads } = fixtureReads();
    await checkProxyHeldRows(frame, { descending: true, through: 8 }, reads);

    const flows = new Map(operatingCashFlow.data.map(({ accn, cik }) => [cik, accn]));
    const sameFiling = frame.data.filter(({ accn, cik }) => flows.get(cik) === accn);
    expect(sameFiling.length).toBeGreaterThan(0);
    for (const { cik } of sameFiling) expect(asked()).not.toContain(String(cik).padStart(10, '0'));
    expect(new Set(asked()).size).toBe(asked().length);
  });

  it('leaves SEC’s value where a filer’s facts cannot be read, and says which', async () => {
    const { reads } = fixtureReads();
    const { ranked, unread } = await checkProxyHeldRows(
      frame,
      { descending: true, through: 8 },
      {
        ...reads,
        facts: async (cik) => (cik === '0001573221' ? undefined : facts[cik]),
      },
    );

    expect(leading(ranked, 1)).toEqual([['TheRealReal, Inc.', 134_202_000_000]]);
    expect(leading(unread, 8)).toEqual([['TheRealReal, Inc.', 134_202_000_000]]);
  });

  it('reads every rank asked for when the cash flow frame is missing', async () => {
    const { reads } = fixtureReads();
    const { ranked } = await checkProxyHeldRows(
      frame,
      { descending: true, through: 3 },
      { ...reads, operatingCashFlow: async () => undefined },
    );

    expect(leading(ranked, 3)).toEqual([
      ['Alphabet Inc.', 100_118_000_000],
      ['Apple Inc.', 93_736_000_000],
      ['BERKSHIRE HATHAWAY INC', 88_995_000_000],
    ]);
  });

  it('drops a trailing-twelve-month figure a quarterly report holds the year with', async () => {
    const [apple] = facts['0000320193'] as [CompanyConceptUnit, ...CompanyConceptUnit[]];
    const year = {
      ...apple,
      end: '2023-09-30',
      filed: '2023-11-03',
      form: '10-K',
      frame: 'CY2023',
    };
    const trailing: CompanyConceptUnit = {
      ...apple,
      accn: '0000320193-25-000008',
      end: '2024-12-28',
      filed: '2025-01-31',
      form: '10-Q',
      frame: 'CY2024',
      start: '2023-12-31',
      val: 96_150_000_000,
    };
    const row = frame.data.find(({ cik }) => cik === 320_193);
    const { ranked } = await checkProxyHeldRows(
      { ...frame, data: [{ ...row, accn: trailing.accn, val: trailing.val } as never] },
      { descending: true, through: 1 },
      {
        facts: async () => [{ ...year, start: '2022-09-25' }, trailing],
        operatingCashFlow: async () => operatingCashFlow,
      },
    );
    expect(ranked).toEqual([]);
  });
});
