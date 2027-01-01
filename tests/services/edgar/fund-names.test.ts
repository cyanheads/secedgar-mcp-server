/** @fileoverview Annual SEC fund index, through the SEC client. @module tests/services/edgar/fund-names */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_FAILURE_BUDGET_MS, CallScope } from '@/services/edgar/call-scope.js';
import {
  disposeEdgarApiService,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    userAgent: 'Test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  }),
}));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));

const headers = 'CIK Number,Series ID,Series Name,Class Ticker';
const csv = [
  headers,
  '0000000001,S000000001,"Invesco QQQ Trust, Series 1",QQQ',
  '0000000002,S000000002,"BlackRock&reg; ""A"" Equity Fund",',
  '0000000003,S000000003,Alpha Growth Fund,A',
  '0000000003,S000000003,Alpha Growth Fund,B',
  '0000000004,S000000004,Alpha Growth Fund,C',
  '0000000005,S000000005,Alpha Growth Fund Plus,D',
  'No filters applied,,,',
].join('\r\n');
const page =
  '<a href="/old/2024.csv">old</a><a href="https://elsewhere.invalid/2030.csv">external</a><a href="/new/path_2026.csv">latest</a>';
const scope = () => new CallScope(new AbortController().signal);
describe('Annual fund names', () => {
  beforeEach(() => {
    initEdgarApiService();
  });
  afterEach(() => {
    disposeEdgarApiService();
    vi.unstubAllGlobals();
  });
  it('shares a download, selects the latest SEC link, groups classes and preserves ties and quoted names', async () => {
    const fetch = vi.fn(
      async (url: string) => new Response(String(url).endsWith('.csv') ? csv : page),
    );
    vi.stubGlobal('fetch', fetch);
    const api = getEdgarApiService();
    const [qqq, exact] = await Promise.all([
      api.findFundNames('Invesco QQQ Trust', scope()),
      api.findFundNames('alpha growth fund', scope()),
    ]);
    expect(qqq).toMatchObject({
      exact: true,
      funds: [{ seriesId: 'S000000001', tickers: ['QQQ'] }],
    });
    expect(exact).toMatchObject({
      exact: true,
      funds: [
        { seriesId: 'S000000003', tickers: ['A', 'B'] },
        { seriesId: 'S000000004', tickers: ['C'] },
      ],
    });
    expect(await api.findFundNames('Growth', scope())).toMatchObject({
      exact: false,
      funds: [{ seriesId: 'S000000003' }, { seriesId: 'S000000004' }, { seriesId: 'S000000005' }],
    });
    expect(await api.findFundNames('Grow', scope())).toEqual({ exact: false, funds: [] });
    expect(await api.findFundNames('Alpha Growth Fund', scope(), '0000000004')).toMatchObject({
      exact: true,
      funds: [{ seriesId: 'S000000004' }],
    });
    expect(await api.findFundNames('BlackRock® "A" Equity Fund', scope())).toMatchObject({
      exact: true,
      funds: [{ seriesId: 'S000000002', tickers: [] }],
    });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      'https://www.sec.gov/data-research/sec-markets-data/investment-company-series-class-information',
      'https://www.sec.gov/new/path_2026.csv',
    ]);
  });
  it.each([
    '',
    headers,
    'invalid',
    `${headers}\n1,S000001111,"unterminated,`,
    'not,a,real,header\nx,y,z,q',
  ])('a broken file fails as unavailable and does not poison the cache: %s', async (broken) => {
    let body = broken;
    vi.stubGlobal(
      'fetch',
      async (url: string) => new Response(String(url).endsWith('.csv') ? body : page),
    );
    const api = getEdgarApiService();
    await expect(api.findFundNames('QQQ', scope())).rejects.toMatchObject({
      data: { reason: 'sec_unreachable' },
    });
    body = csv;
    expect((await api.findFundNames('QQQ', scope())).funds).toHaveLength(1);
  });
  it('a cancelled primary and a timed-out trust leave the other primary waiter running', async () => {
    vi.useFakeTimers();
    try {
      const file = Promise.withResolvers<Response>();
      const fetch = vi.fn(async (url: string) =>
        String(url).endsWith('.csv') ? file.promise : new Response(page),
      );
      vi.stubGlobal('fetch', fetch);
      const api = getEdgarApiService();
      const first = new AbortController();
      const cancelled = api.findFundNames('Alpha', new CallScope(first.signal));
      const remaining = api.findFundNames('Alpha', scope());
      const trust = scope();
      const optional = api.findFundNames('Alpha Growth Fund', trust, '0000000003');
      first.abort();
      await expect(cancelled).rejects.toBe(first.signal.reason);
      const timedOut = expect(optional).rejects.toThrow('Annual fund lookup timed out');
      await vi.advanceTimersByTimeAsync(5_000);
      await timedOut;
      expect(trust.spentMs).toBe(0);
      file.resolve(new Response(csv));
      expect((await remaining).funds).toHaveLength(3);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps caller edits to a series and its tickers out of the cache', async () => {
    vi.stubGlobal(
      'fetch',
      async (url: string) => new Response(String(url).endsWith('.csv') ? csv : page),
    );
    const api = getEdgarApiService();
    const { funds } = await api.findFundNames('Alpha', scope());
    const first = funds[0]!;
    first.name = 'Edited';
    first.tickers.push('OTHER');
    expect((await api.findFundNames('Alpha Growth Fund', scope(), '0000000003')).funds).toEqual([
      { cik: '0000000003', seriesId: 'S000000003', name: 'Alpha Growth Fund', tickers: ['A', 'B'] },
    ]);
  });
  it.each([true, false])(
    'respects the remaining failure budget with an existing download (%s)',
    async (primaryFirst) => {
      vi.useFakeTimers();
      try {
        vi.stubGlobal('fetch', async (url: string, { signal }: RequestInit) => {
          if (!String(url).endsWith('.csv')) return new Response(page);
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => resolve(new Response(csv)), 1_000);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(signal.reason);
              },
              { once: true },
            );
          });
        });
        const api = getEdgarApiService();
        const late = scope();
        late.charge(CALL_FAILURE_BUDGET_MS - 200);
        const primary = primaryFirst ? api.findFundNames('Alpha', scope()) : undefined;
        await vi.advanceTimersByTimeAsync(10);
        const failed = expect(api.findFundNames('Alpha', late)).rejects.toMatchObject({
          data: { reason: 'sec_unreachable' },
        });
        const healthy = primary ?? api.findFundNames('Alpha', scope());
        await Promise.all([failed, vi.advanceTimersByTimeAsync(1_100)]);
        expect(late.remainingMs).toBe(0);
        expect((await healthy).funds).toHaveLength(3);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('refuses a page without an SEC file', async () => {
    const fetch = vi.fn(
      async () => new Response('<a href="https://other.invalid/2030.csv">not SEC</a>'),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(getEdgarApiService().findFundNames('Alpha', scope())).rejects.toMatchObject({
      data: { reason: 'sec_unreachable' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
