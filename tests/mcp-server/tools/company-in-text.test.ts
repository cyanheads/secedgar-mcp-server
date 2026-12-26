/**
 * @fileoverview The company-scoped search a text query stands for (`companySearchFor`): which
 * words are read as a form, a year, and a company, and which texts name no company. Names and
 * tickers are SEC's ticker file's, matched by a fake that finds the listed names as `resolveCik`
 * does, best tier first.
 * @module tests/mcp-server/tools/company-in-text
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { companySearchFor } from '@/mcp-server/tools/company-in-text.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { NAME_TIERS, nameQuery, nameTier } from '@/services/edgar/company-names.js';

const LISTED = [
  ['NVDA', '0001045810', 'NVIDIA CORP'],
  ['COST', '0000909832', 'COSTCO WHOLESALE CORP /NEW'],
  ['JPM', '0000019617', 'JPMORGAN CHASE & CO'],
  ['BAC', '0000070858', 'BANK OF AMERICA CORP /DE/'],
  ['SNOW', '0001640147', 'Snowflake Inc.'],
  ['TGT', '0000027419', 'TARGET CORP'],
  ['TM', '0001094517', 'TOYOTA MOTOR CORP/'],
  ['TYHOY', '0002018139', 'Toyota Tsusho Corporation/ADR'],
].map(([ticker, cik, name]) => ({ ticker, cik, name }) as const);

const api = {
  resolveCik: vi.fn(async (query: string) => {
    const symbol = LISTED.find(({ ticker }) => ticker === query);
    if (symbol) return symbol;
    const forms = nameQuery(query);
    const best = NAME_TIERS.map((tier) =>
      LISTED.filter(({ name }) => nameTier(name as string, forms) === tier),
    ).find((hits) => hits.length > 0);
    return best ?? [];
  }),
};
const scope = new CallScope(new AbortController().signal);
const NO_FILTERS = { forms: undefined, filed_after: undefined, filed_before: undefined };
const read = (text: string, filters = {}) =>
  companySearchFor(
    text,
    { ...NO_FILTERS, ...filters },
    api as unknown as Parameters<typeof companySearchFor>[2],
    scope,
  );

describe('companySearchFor', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-25T12:00:00Z'), toFake: ['Date'] });
    return () => vi.useRealTimers();
  });

  it.each([
    ['NVIDIA 10-K 2025', { query: 'ticker:NVDA', forms: ['10-K'], filed_after: '2025-01-01' }],
    ['latest 10K for Nvidia', { query: 'ticker:NVDA', forms: ['10-K'] }],
    ["Nvidia's Form 4", { query: 'ticker:NVDA', forms: ['4'] }],
    ['NVDA 10-Q', { query: 'ticker:NVDA', forms: ['10-Q'] }],
    [
      'Costco proxy statement FY2025',
      { query: 'ticker:COST', forms: ['DEF 14A'], filed_after: '2025-01-01' },
    ],
    ['Costco DEF 14A', { query: 'ticker:COST', forms: ['DEF 14A'] }],
    ['"JPMorgan Chase" 10-K risk factors', { query: 'ticker:JPM risk factors', forms: ['10-K'] }],
    ['JPMorgan Chase 8-K "credit losses"', { query: 'ticker:JPM "credit losses"', forms: ['8-K'] }],
    ['Bank of America annual report', { query: 'ticker:BAC', forms: ['10-K', '20-F', '40-F'] }],
    ['Snowflake', { query: 'ticker:SNOW' }],
  ])('reads %s', async (text, call) => {
    expect((await read(text))?.call).toEqual(call);
  });

  it('keeps the filters the caller gave ahead of what the text says', async () => {
    const filters = { forms: ['10-Q'], filed_before: '2024-06-30' };
    expect((await read('Costco 10-K 2025', filters))?.call).toEqual({
      query: 'ticker:COST',
      forms: ['10-Q'],
      filed_before: '2024-06-30',
    });
  });

  it.each([
    ['a topic', 'goodwill impairment 10-K'],
    ['a topic opening with a company’s name', 'target date funds'],
    ['the start of a name with no form beside it', 'Costco'],
    ['a name several companies start with', 'Toyota annual report'],
    ['an alternative', 'NVIDIA OR Snowflake 10-K'],
    ['an exclusion', 'NVIDIA 10-K -gaming'],
    ['a year yet to come, which dates no filing', '2031'],
  ])('reads no company in %s', async (_label, text) => {
    expect(await read(text)).toBeUndefined();
  });

  it('looks no field search up as a name', async () => {
    expect(await read('cusip:67066G104')).toBeUndefined();
    expect(api.resolveCik).not.toHaveBeenCalledWith('cusip:67066G104', expect.anything());
  });
});
