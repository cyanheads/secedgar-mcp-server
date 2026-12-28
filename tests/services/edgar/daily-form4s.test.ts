/**
 * @fileoverview Reading EDGAR's daily index through the server's own SEC client: what the listing and
 * the index say, how much of a submission is read, and that the mirror's catch-up over it gives way
 * to callers and to SEC's rate limit. `fetch` is stubbed, so nothing reaches sec.gov.
 * @module tests/services/edgar/daily-form4s
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 100,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  },
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

import { CallScope } from '@/services/edgar/call-scope.js';
import { DailyForm4s, parseDailyForm4s, parseDailyListing } from '@/services/edgar/daily-form4s.js';
import {
  disposeEdgarApiService,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import { FORM_345_SETS_URL } from '@/services/edgar/mirror/sec-data-sets.js';
import type { SecClient } from '@/services/edgar/sec-client.js';
import { insiderSet, submissionText } from '../../support/insider-sets.js';
import { serveDataSets } from '../../support/sec-data-sets.js';

const URL_OF = 'https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4';
const scope = () => new CallScope(new AbortController().signal);

/** The head of a real index, its header wrapped as SEC wraps it. */
const HEADER = `Description:           Daily Index of EDGAR Dissemination Feed by Form Type
Last Data Received:    Dec 23, 2026
Comments:              webmaster@sec.gov
Anonymous FTP:         ftp://ftp.sec.gov/edgar/

Form Type   Company Name                                                  CIK
      Date Filed  File Name
---------------------------------------------------------------------------------------------
`;
const row = (form: string, name: string, cik: number, accession: string, date = '20261223') =>
  `${form.padEnd(17)}${name.padEnd(62)}${String(cik).padEnd(12)}${date}    edgar/data/${cik}/${accession}.txt${' '.repeat(48)}`;

describe('a daily index', () => {
  it('lists each Form 4 and 4/A once, with a path for each of its filers', () => {
    const text = `${HEADER}${[
      row('3', 'Smith John', 1, '0000000001-26-000001'),
      row('4', '325 CAPITAL LLC', 1873893, '0000921895-26-003389'),
      row('4', '325 Capital GP, LLC', 1972758, '0000921895-26-003389'),
      row('4', '4 20261223  edgar/data/9/x.txt HOLDINGS', 77, '0000000077-26-000004'),
      row('4/A', 'Wollney Scott D', 1544008, '0001829126-26-013755'),
      row('40-F', 'Not A Form Four', 5, '0000000005-26-000001'),
      row('424B2', 'A BANK', 6, '0000000006-26-000001'),
      row('144', 'Seller Sam', 7, '0000000007-26-000001'),
    ].join('\n')}\n`;
    expect(parseDailyForm4s(text, 'url')).toEqual([
      {
        accession: '0000921895-26-003389',
        form: '4',
        filed: '2026-12-23',
        paths: [
          'edgar/data/1873893/0000921895-26-003389.txt',
          'edgar/data/1972758/0000921895-26-003389.txt',
        ],
      },
      {
        accession: '0000000077-26-000004',
        form: '4',
        filed: '2026-12-23',
        paths: ['edgar/data/77/0000000077-26-000004.txt'],
      },
      {
        accession: '0001829126-26-013755',
        form: '4/A',
        filed: '2026-12-23',
        paths: ['edgar/data/1544008/0001829126-26-013755.txt'],
      },
    ]);
  });

  it('is empty for a day without a Form 4', () => {
    const text = `${HEADER}${row('8-K', 'A CO', 1, '0000000001-26-000001')}`;
    expect(parseDailyForm4s(text, 'url')).toEqual([]);
  });

  it.each([
    ['a page that is no index', '<html>Request Rate Threshold Exceeded</html>'],
    ['a Form 4 row without a path', `${HEADER}4      325 CAPITAL LLC      1873893     20261223`],
  ])('is refused as %s', (_, text) => {
    expect(() => parseDailyForm4s(text, 'https://www.sec.gov/x')).toThrow(/sec\.gov/);
  });
});

describe('a quarter’s listing', () => {
  const listing = (...names: string[]) => ({
    directory: {
      item: names.map((name) => ({ name, 'last-modified': `posted ${name}`, type: 'file' })),
    },
  });

  it('gives the days that have a form index, in order, each with when it was posted', () => {
    const days = parseDailyListing(
      listing(
        'company.20261002.idx',
        'form.20261002.idx',
        'form.20261001.idx',
        'form.gz',
        'master.20261001.idx',
        'sitemap.quarterlyindex1.xml',
      ),
      'url',
    );
    expect(days).toEqual([
      { day: '2026-10-01', posted: 'posted form.20261001.idx' },
      { day: '2026-10-02', posted: 'posted form.20261002.idx' },
    ]);
  });

  it('is empty when the directory is', () => {
    expect(parseDailyListing(listing(), 'url')).toEqual([]);
  });

  it.each([
    ['no form index among its files', listing('forms.20261001.idx', 'master.20261001.idx')],
    ['no directory', { error: 'none' }],
    ['no list', { directory: { item: 'none' } }],
  ])('is refused with %s, never read as a quarter without filings', (_, body) => {
    expect(() => parseDailyListing(body, 'https://www.sec.gov/x')).toThrow(/sec\.gov/);
  });
});

describe('its share of the request rate', () => {
  beforeEach(() => {
    config.rateLimitRps = 10;
    vi.useFakeTimers({ now: 0 });
  });

  afterEach(() => {
    config.rateLimitRps = 100;
    vi.useRealTimers();
  });

  /** A reader whose requests are answered at once, and when each was sent. */
  function reader() {
    const starts: number[] = [];
    const sent = async () => {
      starts.push(Date.now());
      return null;
    };
    const client = { tryFetchJson: sent, tryFetchTextHead: sent } as unknown as SecClient;
    return { daily: new DailyForm4s(client), starts };
  }

  it('is half at most, whichever of its requests they are', async () => {
    const { daily, starts } = reader();
    const reads = (async () => {
      await daily.indexes('2026-10-01', scope());
      for (let i = 0; i < 4; i++) await daily.submission('edgar/data/1/a.txt', scope());
    })();
    await vi.runAllTimersAsync();
    await reads;
    expect(starts).toEqual([0, 200, 400, 600, 800]);
  });

  it('sends nothing for a read cancelled while it waits', async () => {
    const { daily, starts } = reader();
    const stop = new AbortController();
    await daily.submission('edgar/data/1/a.txt', scope());
    const waiting = daily.submission('edgar/data/1/b.txt', new CallScope(stop.signal));
    stop.abort(new Error('shutdown'));
    await expect(waiting).rejects.toThrow('shutdown');
    await vi.runAllTimersAsync();
    expect(starts).toEqual([0]);
  });
});

describe('through the SEC client', () => {
  let dir: string;
  let mirror: EdgarMirror;
  /** URLs under the archive, in the order they were requested. */
  let requests: string[];
  let answer: (url: string) => Response | undefined;
  const filings = Array.from({ length: 12 }, (_, i) => ({
    accession: `0000000009-26-${String(i).padStart(6, '0')}`,
    filed: '2026-10-01',
    rows: [{ code: 'P', shares: i + 1, price: 5 }],
  }));

  beforeEach(() => {
    // The SEC client's pacer needs a clock that moves.
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2026-10-02T14:17:00Z'),
      shouldAdvanceTime: true,
    });
    dir = mkdtempSync(join(tmpdir(), 'daily-form4s-'));
    requests = [];
    answer = () => undefined;
    serveDataSets(FORM_345_SETS_URL, new Map([['2026q3_form345.zip', insiderSet([])]]), (url) => {
      requests.push(url);
      const special = answer(url);
      if (special) return special;
      if (url === `${URL_OF}/index.json`) {
        return Response.json({
          directory: { item: [{ name: 'form.20261001.idx', 'last-modified': '22:01' }] },
        });
      }
      if (url === `${URL_OF}/form.20261001.idx`) {
        const rows = filings.map((f) => row('4', 'DOE JANE', 2000, f.accession, '20261001'));
        return new Response(`${HEADER}${rows.join('\n')}\n`);
      }
      const filing = filings.find((f) => url.endsWith(`/edgar/data/2000/${f.accession}.txt`));
      if (filing) return new Response(submissionText(filing));
      if (url.endsWith('/caller.htm')) return new Response('for the caller');
      throw new Error(`unexpected request ${url}`);
    });
    initEdgarApiService();
    mirror = new EdgarMirror({
      dir,
      userAgent: 'test test@example.com',
      dailyForm4s: getEdgarApiService().dailyForm4s,
    });
  });

  afterEach(async () => {
    await mirror.close();
    disposeEdgarApiService();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  const refresh = () =>
    mirror.runRefresh({ layers: ['insiders'], signal: new AbortController().signal });

  it('reads the listing, the day, and one submission per filing', async () => {
    await refresh();
    expect(requests).toEqual([
      `${URL_OF}/index.json`,
      `${URL_OF}/form.20261001.idx`,
      ...filings.map((f) => `https://www.sec.gov/Archives/edgar/data/2000/${f.accession}.txt`),
    ]);
    expect(await mirror.insiderCoverage()).toMatchObject({ filedThrough: '2026-10-01', unread: 0 });
  });

  describe('an unpublished quarter', () => {
    const root = 'https://www.sec.gov/Archives/edgar/daily-index';
    const denied = () =>
      new Response(
        '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>AccessDenied</Code><Message>Access Denied</Message><RequestId>ID</RequestId><HostId>host</HostId></Error>',
        { status: 403 },
      );
    const directory = (...names: string[]) =>
      Response.json({
        directory: { item: names.map((name) => ({ type: 'dir', name })) },
      });

    it('defers only until the first index is published and then resumes', async () => {
      answer = (url) =>
        url === `${root}/2026/index.json` ? directory('QTR1', 'QTR2', 'QTR3') : denied();
      await refresh();
      expect(requests).toEqual([`${URL_OF}/index.json`, `${root}/2026/index.json`]);
      expect(await mirror.insiderCoverage()).toMatchObject({ filedThrough: '2026-09-30' });
      const absent = answer;
      answer = () => undefined;
      await refresh();
      expect(await mirror.insiderCoverage()).toMatchObject({ filedThrough: '2026-10-01' });
      requests.length = 0;
      answer = absent;
      await expect(refresh()).rejects.toMatchObject({ data: { status: 403 } });
      expect(requests).toEqual([`${URL_OF}/index.json`]);
    });

    it('confirms a missing new year from the root listing', async () => {
      vi.setSystemTime(new Date('2027-01-01T16:00:00Z'));
      answer = (url) => {
        if (url === `${URL_OF}/index.json`)
          return Response.json({ directory: { item: [{ name: 'form.20261231.idx' }] } });
        if (url.endsWith('.idx')) return new Response(HEADER);
        if (url === `${root}/index.json`) return directory('2025', '2026');
        return denied();
      };
      await refresh();
      expect(requests.slice(-3)).toEqual([
        `${root}/2027/QTR1/index.json`,
        `${root}/2027/index.json`,
        `${root}/index.json`,
      ]);
      expect(await mirror.insiderCoverage()).toMatchObject({ filedThrough: '2026-12-31' });
    });

    it('does not reinterpret a denial for a past quarter', async () => {
      vi.setSystemTime(new Date('2027-01-01T16:00:00Z'));
      answer = () => denied();
      await expect(refresh()).rejects.toMatchObject({ data: { status: 403 } });
      expect(requests).toEqual([`${URL_OF}/index.json`]);
    });

    it('does not probe a parent on a block page', async () => {
      answer = () => new Response('<html>Access denied</html>', { status: 403 });
      await expect(refresh()).rejects.toMatchObject({ data: { status: 403 } });
      expect(requests).toEqual([`${URL_OF}/index.json`]);
    });

    it.each([
      ['a listed quarter', () => directory('QTR3', 'QTR4')],
      ['an empty listing', () => directory()],
      [
        'a malformed listing',
        () => Response.json({ directory: { item: [{ type: 'dir', name: 'QTR3' }, {}] } }),
      ],
      ['a blocked parent', () => new Response('blocked', { status: 403 })],
    ] as const)('fails on %s', async (_, parent) => {
      answer = (url) => (url === `${URL_OF}/index.json` ? denied() : parent());
      await expect(refresh()).rejects.toThrow();
      expect(requests).toHaveLength(2);
    });

    it('propagates a parent rate limit', async () => {
      answer = (url) =>
        url === `${URL_OF}/index.json` ? denied() : new Response('blocked', { status: 429 });
      await expect(refresh()).rejects.toMatchObject({ data: { reason: 'rate_limited' } });
      expect(requests).toHaveLength(2);
    });

    it('propagates cancellation during a parent check', async () => {
      const stop = new AbortController();
      answer = (url) => {
        if (url === `${URL_OF}/index.json`) return denied();
        stop.abort(new Error('stopped'));
        return directory('QTR3');
      };
      await expect(
        mirror.runRefresh({ layers: ['insiders'], signal: stop.signal }),
      ).rejects.toThrow('stopped');
      expect(requests).toHaveLength(2);
    });
  });

  it('stops reading a submission where its ownership document ends', async () => {
    const [filing] = filings;
    const text = submissionText(filing as (typeof filings)[number]);
    let sent = 0;
    answer = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            sent++;
            controller.enqueue(new TextEncoder().encode(sent === 1 ? text : 'M'.repeat(65_536)));
          },
        }),
      );
    const read = await getEdgarApiService().dailyForm4s.submission('edgar/data/1/a.txt', scope());
    expect(read).toContain('</ownershipDocument>');
    expect(sent).toBeLessThan(4);
  });

  it('answers null for a submission or a listing SEC does not have', async () => {
    answer = () => new Response('', { status: 404 });
    const { dailyForm4s } = getEdgarApiService();
    expect(await dailyForm4s.submission('edgar/data/1/a.txt', scope())).toBeNull();
    expect(await dailyForm4s.indexes('2027-01-01', scope())).toBeNull();
    expect(requests.at(-1)).toBe(
      'https://www.sec.gov/Archives/edgar/daily-index/2027/QTR1/index.json',
    );
  });

  it('lets a caller’s request start behind at most one of its own', async () => {
    const waits: number[] = [];
    let asked = 0;
    const callers: Promise<unknown>[] = [];
    const caller = 'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/caller.htm';
    answer = (url) => {
      if (url === caller) waits.push(requests.length - 1 - asked);
      if (requests.length === 4 || requests.length === 9) {
        asked = requests.length;
        const api = getEdgarApiService();
        callers.push(api.getFilingDocument('1', '0000000001-26-000001', 'caller.htm', scope()));
      }
      return;
    };
    await refresh();
    expect(await Promise.all(callers)).toEqual(['for the caller', 'for the caller']);
    expect(waits).toHaveLength(2);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1);
  });

  it('sends nothing more after a 429, and goes on once SEC’s block has passed', async () => {
    answer = () => (requests.length === 6 ? new Response('blocked', { status: 429 }) : undefined);
    await expect(refresh()).rejects.toMatchObject({ data: { reason: 'rate_limited' } });
    expect(requests).toHaveLength(6);
    await expect(refresh()).rejects.toMatchObject({ data: { reason: 'rate_limited' } });
    expect(requests).toHaveLength(6);
    expect(await mirror.insiderCoverage()).toMatchObject({ filedThrough: '2026-09-30', unread: 0 });

    vi.setSystemTime(new Date('2026-10-02T14:28:00Z'));
    answer = () => undefined;
    await refresh();
    const reads = requests.filter((url) => url.includes('/edgar/data/2000/'));
    // The one SEC refused is the only one asked for again.
    expect(reads).toHaveLength(filings.length + 1);
    expect(await mirror.insiderCoverage()).toMatchObject({ filedThrough: '2026-10-01', unread: 0 });
  });
});
