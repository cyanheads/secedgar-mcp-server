/**
 * @fileoverview Frame names and symbols come from one preferred CIK listing (#412).
 * @module tests/services/edgar/edgar-api-service.listed-company
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchFramesTool } from '@/mcp-server/tools/definitions/fetch-frames.tool.js';
import { disposeEdgarApiService, initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { allText } from '../../support/assertions.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    userAgent: 'test test@example.com',
    rateLimitRps: 10,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  }),
}));

afterEach(() => {
  disposeEdgarApiService();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('selects the common listing name and ticker after resolving a joint row without per-filer reads', async () => {
  vi.useFakeTimers();
  const paths: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const path = new URL(input).pathname;
    paths.push(path);
    if (path === '/files/company_tickers.json')
      return Response.json({
        0: { cik_str: 70858, ticker: 'BAC-PS', title: 'Preferred listing' },
        1: { cik_str: 70858, ticker: 'BAC', title: 'BANK OF AMERICA CORP /DE/' },
        2: { cik_str: 75488, ticker: 'PCG-PA', title: 'PACIFIC GAS & ELECTRIC Co' },
        3: { cik_str: 1004980, ticker: 'PCG', title: 'PG&E Corp' },
      });
    if (path === '/files/company_tickers_mf.json')
      return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] });
    if (path === '/api/xbrl/frames/us-gaap/Assets/USD/CY2026Q3I.json')
      return Response.json({
        ccp: 'CY2026Q3I',
        label: 'Assets',
        tag: 'Assets',
        taxonomy: 'us-gaap',
        uom: 'USD',
        pts: 2,
        data: [
          {
            cik: 70858,
            entityName: 'BofA Finance LLC',
            accn: '0000070858-26-000548',
            val: 3427704000000,
            end: '2026-09-30',
            loc: 'US-NC',
          },
          {
            cik: 75488,
            entityName: 'PG&E CORP',
            accn: '0001004980-26-000055',
            val: 147295000000,
            end: '2026-09-30',
            loc: 'US-CA',
          },
        ],
      });
    throw new Error(`Unexpected request for ${path}`);
  });
  initEdgarApiService();
  const pending = runToolContract(fetchFramesTool, { concept: 'assets', period: 'CY2026Q3I' });
  await vi.advanceTimersByTimeAsync(1000);
  const result = await pending;
  expect(paths).toHaveLength(3);
  expect(result.structuredContent).toMatchObject({
    data: [
      {
        rank: 1,
        cik: '0000070858',
        company_name: 'BANK OF AMERICA CORP /DE/',
        ticker: 'BAC',
        value: 3427704000000,
      },
      {
        rank: 2,
        cik: '0001004980',
        company_name: 'PG&E Corp',
        ticker: 'PCG',
        accession_number: '0001004980-26-000055',
      },
    ],
  });
  expect(allText(result)).toContain('BANK OF AMERICA CORP /DE/ (BAC)');
  expect(allText(result)).toContain('PG&E Corp (PCG)');
});
