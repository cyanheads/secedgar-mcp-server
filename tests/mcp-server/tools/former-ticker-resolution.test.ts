/**
 * @fileoverview A listed symbol's earlier holder as a caller sees it (#237): `XOM` now names
 * ExxonMobil Holdings Corp, which has filed no 10-K, while EXXON MOBIL CORP (0000034088) holds
 * every one. `company_search` for its 10-Ks answers the current holder with no filings, and the
 * `resolvedAs` note naming the earlier holder arrives on both surfaces beside the empty-filings
 * notice. Driven through `runToolContract` over the real `EdgarApiService`, with the config and
 * mirror modules mocked, the former-ticker asset replaced by its XOM row, and
 * `globalThis.fetch` stubbed.
 * @module tests/mcp-server/tools/former-ticker-resolution
 */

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
// The committed asset's XOM row.
vi.mock('@/services/edgar/data/former-tickers.json', () => ({
  default: [['XOM', '0000034088', '2026-04', 'EXXON MOBIL CORP']],
}));

import { companySearchTool } from '@/mcp-server/tools/definitions/company-search.tool.js';
import { getFinancialsTool } from '@/mcp-server/tools/definitions/get-financials.tool.js';
import { initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText, bag, wireError } from '../../support/assertions.js';
import { readCommonMark } from '../../support/commonmark.js';

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

const READING =
  "XOM was earlier the ticker of EXXON MOBIL CORP (CIK 0000034088) as late as 2026-04 in SEC's ticker file";

/** ExxonMobil Holdings Corp's submissions: an 8-K, and no 10-K anywhere in its history. */
const SUBMISSIONS = {
  cik: '2115436',
  name: 'ExxonMobil Holdings Corp',
  tickers: ['XOM'],
  exchanges: ['NYSE'],
  sic: '2911',
  sicDescription: 'Petroleum Refining',
  stateOfIncorporation: 'TX',
  fiscalYearEnd: '1231',
  filings: {
    recent: {
      accessionNumber: ['0002115436-26-000002'],
      form: ['8-K'],
      filingDate: ['2026-07-01'],
      reportDate: ['2026-07-01'],
      primaryDocument: ['xom-8k.htm'],
      primaryDocDescription: ['8-K'],
    },
    files: [],
  },
};

/** Its Revenues: the third quarter of 2026 from its first 10-Q, and no year. */
const REVENUES = {
  cik: 2115436,
  taxonomy: 'us-gaap',
  tag: 'Revenues',
  label: 'Revenues',
  description: null,
  entityName: 'ExxonMobil Holdings Corp',
  units: {
    USD: [
      {
        start: '2026-07-01',
        end: '2026-09-30',
        val: 113_164_000_000,
        accn: '0002115436-26-000020',
        fy: 2026,
        fp: 'Q3',
        form: '10-Q',
        filed: '2026-11-02',
        frame: 'CY2026Q3',
      },
    ],
  },
};

describe('a listed symbol with an earlier holder (#237)', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/company_tickers_mf.json')) {
          return json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] });
        }
        if (url.endsWith('/company_tickers.json')) {
          return json({
            '0': { cik_str: 2115436, ticker: 'XOM', title: 'ExxonMobil Holdings Corp' },
          });
        }
        if (url.endsWith('/submissions/CIK0002115436.json')) return json(SUBMISSIONS);
        if (url.endsWith('/companyconcept/CIK0002115436/us-gaap/Revenues.json')) {
          return json(REVENUES);
        }
        return new Response('not found', { status: 404 });
      }),
    );
    initEdgarApiService();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('company_search names the earlier holder beside its empty-filings notice, on both surfaces', async () => {
    const result = await runToolContract(companySearchTool, { query: 'XOM', forms: ['10-K'] });

    expect(result.isError).toBeFalsy();
    const structured = bag(result.structuredContent);
    expect(structured).toMatchObject({ cik: '0002115436', resolvedAs: READING });
    expect(structured.notice).toContain('No filings matched form types [10-K]');
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${READING}⟩`,
    );
  });

  it.each([
    ['no_period_data', 'Revenues'],
    ['no_concept_data', 'net_income'],
  ])(
    'get_financials sends a %s caller to the CIK holding the earlier periods',
    async (reason, concept) => {
      const result = await runToolContract(getFinancialsTool, { company: 'XOM', concept });

      const { data } = wireError(result);
      expect(data.reason).toBe(reason);
      const { hint } = bag(data.recovery);
      expect(hint).toContain(READING);
      expect(hint).toContain('retry with company: "0000034088"');
      expect(allText(result)).toContain('0000034088');
    },
  );
});
