/**
 * @fileoverview The three role tools that fall back to EDGAR's entity index, given a name the
 * index holds only in SEC's spelling (#327): `The Vanguard Group` gets 0 hits as typed and lists
 * the folded request's candidates instead of failing as not found, and SEC failing that second
 * request fails the call with SEC's own reason. The fold and the retry are tabled at their own
 * seams (`edgar-api-service.test.ts`, `edgar-api-service.efts.test.ts`); this proves each tool
 * is wired to them. Driven through `runToolContract` over the real `EdgarApiService`, with the
 * config and mirror modules mocked and `globalThis.fetch` stubbed.
 * @module tests/mcp-server/tools/entity-index-names
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
    datasetTtlSeconds: 60,
  },
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: () => undefined,
}));

import { getBeneficialOwnersTool } from '@/mcp-server/tools/definitions/get-beneficial-owners.tool.js';
import { getInsiderTransactionsTool } from '@/mcp-server/tools/definitions/get-insider-transactions.tool.js';
import { getInstitutionalHoldingsTool } from '@/mcp-server/tools/definitions/get-institutional-holdings.tool.js';
import { initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { blockText, records, wireError } from '../../support/assertions.js';

/** EDGAR's entity-index answer to `keysTyped=Vanguard Group`, captured live 2026-12-21. */
const VANGUARD_HITS = {
  hits: {
    total: { value: 4, relation: 'eq' },
    hits: [
      { _id: '735286', _source: { entity: 'VANGUARD GROUP INC' } },
      { _id: '102909', _source: { entity: 'VANGUARD GROUP INC' } },
      { _id: '1321511', _source: { entity: 'VANGUARD ENERGY GROUP, INC.' } },
      { _id: '1370828', _source: { entity: 'VANGUARD CAR RENTAL GROUP INC.' } },
    ],
  },
};

const NO_HITS = { hits: { total: { value: 0, relation: 'eq' }, hits: [] } };

/** A ticker file without Vanguard, and an entity index that answers only `vanguard group`, with `folded`. */
function stubSec(folded: object) {
  const typed: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input);
    if (url.pathname === '/files/company_tickers.json') {
      return Response.json({ 0: { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' } });
    }
    if (url.pathname === '/files/company_tickers_mf.json') {
      return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] });
    }
    const name = url.searchParams.get('keysTyped');
    // Neither the quoted name nor the candidates' CIKs establish a filing
    // role here, so the entity-index ambiguity must survive both checks.
    if (url.pathname === '/LATEST/search-index' && url.searchParams.has('forms')) {
      return Response.json(NO_HITS);
    }
    if (name === null) throw new Error(`unexpected fetch: ${input}`);
    typed.push(name);
    return Response.json(name === 'vanguard group' ? folded : NO_HITS);
  });
  initEdgarApiService();
  return typed;
}

const run = {
  secedgar_get_institutional_holdings: () =>
    runToolContract(getInstitutionalHoldingsTool, { company: 'The Vanguard Group' }),
  secedgar_get_insider_transactions: () =>
    runToolContract(getInsiderTransactionsTool, {
      company: 'The Vanguard Group',
      role: 'reporting_owner',
    }),
  secedgar_get_beneficial_owners: () =>
    runToolContract(getBeneficialOwnersTool, { issuer: 'The Vanguard Group', role: 'filer' }),
};

describe('a leading "The" reaching the entity index (#327)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['secedgar_get_institutional_holdings', 'ambiguous_entity'],
    ['secedgar_get_insider_transactions', 'ambiguous_company'],
    ['secedgar_get_beneficial_owners', 'ambiguous_issuer'],
  ] as const)(
    '%s lists the four filers Vanguard Group finds, as %s on both surfaces',
    async (tool, reason) => {
      const typed = stubSec(VANGUARD_HITS);

      const result = await run[tool]();

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe(reason);
      expect(records(error.data.matches).map((match) => match.cik)).toEqual([
        '0000735286',
        '0000102909',
        '0001321511',
        '0001370828',
      ]);
      const text = blockText(result.content);
      expect(text).toContain('The Vanguard Group');
      expect(text).toContain('0000102909');
      expect(typed).toEqual(['The Vanguard Group', 'vanguard group']);
    },
  );

  it.each([
    'secedgar_get_institutional_holdings',
    'secedgar_get_insider_transactions',
    'secedgar_get_beneficial_owners',
  ] as const)(
    '%s fails with SEC’s own reason, never not found, when the folded request fails',
    async (tool) => {
      const typed = stubSec({
        errorType: 'ResponseError',
        errorMessage: 'search_phase_execution_exception',
        trace: [],
      });

      const error = wireError(await run[tool]());

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data.reason).toBe('efts_degraded_response');
      expect(typed).toEqual(['The Vanguard Group', 'vanguard group']);
    },
  );
});
