/**
 * @fileoverview How the three filer tools read a filer's name (`resolveFiler`): the listings and
 * names EDGAR lists today, then EDGAR's entity index, then the name fallback over former listed
 * names (#352), which answers only when the index holds nothing. Driven over a fake service; the
 * fallback's own matching is tabled in `former-listed-names.test.ts`.
 * @module tests/mcp-server/tools/resolve-filer
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveFiler } from '@/mcp-server/tools/resolve-filer.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import {
  disposeEdgarApiService,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  }),
}));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));

const api = {
  resolveCik: vi.fn(),
  resolveEntityByName: vi.fn(),
  resolveNameFallback: vi.fn(),
};
const scope = new CallScope(new AbortController().signal);
const resolve = (name: string) =>
  resolveFiler(api as unknown as ReturnType<typeof getEdgarApiService>, name, scope);

const NONE = { matches: [], total: { value: 0, relation: 'eq' } };
const PZENA = {
  cik: '0001399249',
  name: 'Pzena Investment Management, Inc.',
  listedAs: 'Pzena Investment Management, Inc.',
  reading: "'Pzena' read as Pzena Investment Management, Inc.",
};

describe('resolveFiler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.resolveCik.mockResolvedValue([]);
    api.resolveEntityByName.mockResolvedValue(NONE);
    api.resolveNameFallback.mockResolvedValue([]);
  });

  it.each([
    ['one', { cik: '1', name: 'A' }, [{ cik: '1', name: 'A' }]],
    ['several', [{ cik: '1' }, { cik: '2' }], [{ cik: '1' }, { cik: '2' }]],
  ])('returns %s local match without asking the index', async (_label, local, candidates) => {
    api.resolveCik.mockResolvedValue(local);

    expect(await resolve('Acme')).toEqual({ candidates });
    // The fallback is left out of the local passes, so it cannot answer ahead of the index.
    expect(api.resolveCik).toHaveBeenCalledExactlyOnceWith('Acme', scope, { nameFallback: false });
    expect(api.resolveEntityByName).not.toHaveBeenCalled();
    expect(api.resolveNameFallback).not.toHaveBeenCalled();
  });

  it('returns the index’s one hit as read there, naming the company once listed by the name (#353)', async () => {
    api.resolveEntityByName.mockResolvedValue({
      matches: [{ cik: '0001027796', name: 'PZENA INVESTMENT MANAGEMENT LLC' }],
      total: { value: 1, relation: 'eq' },
    });
    api.resolveNameFallback.mockResolvedValue([PZENA]);

    expect(await resolve('  Pzena ')).toEqual({
      candidates: [
        {
          cik: '0001027796',
          name: 'PZENA INVESTMENT MANAGEMENT LLC',
          reading:
            "'Pzena' matched PZENA INVESTMENT MANAGEMENT LLC (CIK 0001027796) in EDGAR's entity index, with no listed ticker; SEC's ticker file listed Pzena Investment Management, Inc. (CIK 0001399249) under that name",
        },
      ],
    });
    expect(api.resolveEntityByName).toHaveBeenCalledExactlyOnceWith('Pzena', scope);
  });

  it.each([
    [
      { value: 598, relation: 'eq' },
      { count: 598, lowerBound: false },
    ],
    [
      { value: 10_000, relation: 'gte' },
      { count: 10_000, lowerBound: true },
    ],
    [undefined, undefined],
  ])('returns several index hits with SEC’s count %o', async (total, expected) => {
    const matches = [
      { cik: '1', name: 'A' },
      { cik: '2', name: 'B', ticker: 'B' },
    ];
    api.resolveEntityByName.mockResolvedValue({ matches, total });

    expect(await resolve('Pzena')).toEqual({ candidates: matches, total: expected });
    expect(api.resolveNameFallback).not.toHaveBeenCalled();
  });

  it.each([
    ['one', [PZENA]],
    ['several', [PZENA, { ...PZENA, cik: '0000000001' }]],
    ['no', []],
  ])('returns %s former listed name once the index holds none', async (_label, fallback) => {
    api.resolveNameFallback.mockResolvedValue(fallback);

    expect(await resolve('  Pzena ')).toEqual({ candidates: fallback });
    expect(api.resolveNameFallback).toHaveBeenCalledExactlyOnceWith('Pzena', scope);
  });

  it.each(['7203.T', ' 7203.T ', '...', '  '])('asks neither for %o', async (name) => {
    expect(await resolve(name)).toEqual({ candidates: [] });
    expect(api.resolveEntityByName).not.toHaveBeenCalled();
    expect(api.resolveNameFallback).not.toHaveBeenCalled();
  });

  it('fails as the index fails, never answering a former listed name instead', async () => {
    api.resolveEntityByName.mockRejectedValue(new Error('efts down'));
    api.resolveNameFallback.mockResolvedValue([PZENA]);

    await expect(resolve('Pzena')).rejects.toThrow('efts down');
    expect(api.resolveNameFallback).not.toHaveBeenCalled();
  });
});

describe('resolveFiler — real EdgarApiService seam at SUBSTRING_TIER (#353)', () => {
  afterEach(() => {
    disposeEdgarApiService();
    vi.unstubAllGlobals();
  });

  it('consults the entity index for a tier-4 delisted name, keeping the unlisted filer and naming the former listed namesake', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.includes('company_tickers_mf.json')) {
          return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] });
        }
        if (url.includes('company_tickers.json')) {
          return Response.json({
            0: { cik_str: 1736510, ticker: 'NICHX', title: 'Variant Alternative Income Fund' },
          });
        }
        if (url.includes('efts.sec.gov/LATEST/search-index')) {
          return Response.json({
            hits: {
              total: { value: 1, relation: 'eq' },
              hits: [{ _id: '1999777', _source: { entity: 'Varian Investment Advisers LLC' } }],
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    initEdgarApiService();
    const result = await resolveFiler(getEdgarApiService(), 'Varian', scope);

    expect(result).toEqual({
      candidates: [
        {
          cik: '0001999777',
          name: 'Varian Investment Advisers LLC',
          reading:
            "'Varian' matched Varian Investment Advisers LLC (CIK 0001999777) in EDGAR's entity index, with no listed ticker; SEC's ticker file listed VARIAN INC (CIK 0001079028) under that name",
        },
      ],
    });
  });
});
