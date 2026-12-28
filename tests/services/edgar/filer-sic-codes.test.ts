/**
 * @fileoverview Filers' SIC codes from SEC's Financial Statement Data Sets (#372): the table's
 * parser, over rows cut from SEC's files, and `EdgarApiService.getFilerSicCodes`, which picks the
 * quarters, reads each up to its first zip entry, and shares and keeps them. The config and mirror
 * modules are mocked, `globalThis.fetch` is stubbed and the clock is faked; the observables are the
 * requests sent and what each call is answered.
 * @module tests/services/edgar/filer-sic-codes
 */

import { strToU8, Zip, ZipDeflate } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { config } = vi.hoisted(() => ({
  config: {
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  },
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));

import {
  CACHE_BYTE_LIMITS,
  disposeEdgarApiService,
  getEdgarApiService,
  initEdgarApiService,
} from '@/services/edgar/edgar-api-service.js';
import {
  FILER_SIC_BYTES,
  type FilerSicCodes,
  parseSubmissionTable,
} from '@/services/edgar/filer-sic-codes.js';

const COLUMNS =
  'adsh\tcik\tname\tsic\tcountryba\tstprba\tcityba\tzipba\tbas1\tbas2\tbaph\tcountryma\tstprma\tcityma\tzipma\tmas1\tmas2\tcountryinc\tstprinc\tein\tformer\tchanged\tafs\twksi\tfye\tform\tperiod\tfy\tfp\tfiled\taccepted\tprevrpt\tdetail\tinstance\tnciks\taciks'.split(
    '\t',
  );

interface Filing {
  aciks?: string;
  cik: number;
  filed: string;
  form?: string;
  sic: string;
}
/** `sub.txt` as SEC writes it, every column present. */
const table = (...filings: Filing[]) =>
  [
    COLUMNS.join('\t'),
    ...filings.map((filing) => {
      const row: Record<string, string> = {
        form: '10-Q',
        aciks: '',
        name: 'X',
        ...filing,
        cik: String(filing.cik),
      };
      return COLUMNS.map((column) => row[column] ?? '').join('\t');
    }),
    '',
  ].join('\n');

describe('parseSubmissionTable', () => {
  it('takes each filer’s code at its newest filing, whichever order the rows are in', () => {
    // SUNation Energy, 1700 until its reclassification.
    const rows = [
      { cik: 22701, sic: '1700', filed: '20260515' },
      { cik: 22701, sic: '3674', filed: '20260814' },
      { cik: 1045810, sic: '3674', filed: '20260826' },
    ];
    for (const order of [rows, rows.toReversed()]) {
      expect([...parseSubmissionTable(table(...order)).filers].sort()).toEqual([
        [1045810, 3674],
        [22701, 3674],
      ]);
    }
  });

  it('keeps a filer SEC gave no code, at its newest filing too', () => {
    const { filers } = parseSubmissionTable(
      table({ cik: 1, sic: '', filed: '20260801' }, { cik: 1, sic: '6726', filed: '20260501' }),
    );
    expect(filers.get(1)).toBe(0);
  });

  it('gives a co-registrant of a periodic report the main filer’s code', () => {
    const { coRegistrants, filers } = parseSubmissionTable(
      table({ cik: 65984, sic: '4911', filed: '20260731', aciks: '66901 71508 7323' }),
    );
    expect([...coRegistrants]).toEqual([
      [66901, 4911],
      [71508, 4911],
      [7323, 4911],
    ]);
    expect(filers.has(7323)).toBe(false);
  });

  it.each(['10-K', '10-K/A', '10-KT', '10-Q', '10-QT/A', '20-F', '40-F/A'])(
    'reads the co-registrants of a %s',
    (form) => {
      const rows = table({ cik: 1, sic: '4911', filed: '20260731', form, aciks: '2' });
      expect(parseSubmissionTable(rows).coRegistrants.get(2)).toBe(4911);
    },
  );

  // A SPAC beside its target, which has another business.
  it.each(['S-4', 'S-4/A', 'F-4', '8-K', '6-K', '424B3', 'S-1'])(
    'passes over the co-registrants of a %s',
    (form) => {
      const rows = table({ cik: 1, sic: '3690', filed: '20260731', form, aciks: '2' });
      expect(parseSubmissionTable(rows).coRegistrants.size).toBe(0);
      expect(parseSubmissionTable(rows).filers.get(1)).toBe(3690);
    },
  );

  it('reads the columns by name, wherever they are', () => {
    const { filers } = parseSubmissionTable(
      'filed\tform\taciks\tsic\tcik\r\n20260731\t10-K\t\t0100\t7\r\n',
    );
    expect(filers.get(7)).toBe(100);
  });

  it.each(['', 'cik\tname\tform\tfiled\taciks\n1\tX\t10-K\t20260731\t\n'])(
    'throws on a table without the columns it reads (%#)',
    (text) => {
      expect(() => parseSubmissionTable(text)).toThrow(/has no (cik|sic) column/);
    },
  );
});

/**
 * A data set as SEC serves it: a streamed zip, whose local headers leave the sizes blank, of
 * `sub.txt` and then far larger tables.
 */
function dataSet(text: string, first = 'sub.txt'): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    parts.push(chunk);
  });
  const add = (name: string, body: Uint8Array) => {
    const file = new ZipDeflate(name);
    zip.add(file);
    file.push(body, true);
  };
  add(first, strToU8(text));
  add('num.txt', crypto.getRandomValues(new Uint8Array(60_000)));
  zip.end();
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    whole.set(part, offset);
    offset += part.length;
  }
  return whole;
}

type Answer = (signal: AbortSignal) => Response | Promise<Response>;

/** Bytes of each body handed out, by quarter. */
let sentBytes: Record<string, number>;
/** `bytes` a kilobyte at a time. */
const streamed =
  (quarter: string, bytes: Uint8Array<ArrayBuffer>): Answer =>
  () => {
    let at = 0;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (at >= bytes.length) return controller.close();
          controller.enqueue(bytes.slice(at, at + 1_024));
          at += 1_024;
          sentBytes[quarter] = Math.min(at, bytes.length);
        },
      }),
    );
  };
const status =
  (code: number): Answer =>
  () =>
    new Response(`status ${code}`, { status: code });
/** Headers that never come. */
const silent: Answer = (signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

let answers: Record<string, Answer>;
let requested: string[];
const serve = (quarter: string, ...filings: Filing[]) => {
  answers[quarter] = streamed(quarter, dataSet(table(...filings)));
};
const NEWEST = ['2026q3', '2026q2', '2026q1', '2025q4'];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  requested = [];
  sentBytes = {};
  answers = {};
  for (const quarter of NEWEST) serve(quarter, { cik: 1045810, sic: '3674', filed: '20260101' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const quarter =
        /^https:\/\/www\.sec\.gov\/files\/dera\/data\/financial-statement-data-sets\/(\d{4}q[1-4])\.zip$/.exec(
          url,
        )?.[1];
      if (quarter === undefined) throw new Error(`unrouted fetch: ${url}`);
      requested.push(quarter);
      return (answers[quarter] ?? status(404))(init.signal as AbortSignal);
    }),
  );
  initEdgarApiService();
});

afterEach(() => {
  disposeEdgarApiService();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A frame row filed in 20`year` by `cik`. */
const row = (cik: number, year: number) => ({
  accn: `0000000001-${String(year % 100).padStart(2, '0')}-000001`,
  cik,
});

/** One lookup, and how it settled once it has. */
function lookUp(
  rows = [row(1045810, 2026)],
  signal = new AbortController().signal,
  within = 45_000,
) {
  const state: { codes?: FilerSicCodes; rejection?: unknown } = {};
  void getEdgarApiService()
    .getFilerSicCodes(rows, { signal, within })
    .then(
      (codes) => {
        state.codes = codes;
      },
      (rejection: unknown) => {
        state.rejection = rejection;
      },
    );
  return state;
}
async function settled(rows?: Array<{ accn: string; cik: number }>, ms = 200) {
  const state = lookUp(rows);
  await vi.advanceTimersByTimeAsync(ms);
  return state;
}

describe('getFilerSicCodes — the quarters read', () => {
  it('reads the newest four alone for filers they list, each no further than its first entry', async () => {
    const { codes } = await settled();
    expect(codes?.codeOf(1045810)).toBe('3674');
    expect(codes?.through).toBe('2026-09-30');
    expect(requested).toEqual(NEWEST);
    // The rest of each zip is 60 KB more.
    for (const quarter of NEWEST) expect(sentBytes[quarter]).toBeLessThan(8_192);
  });

  it('takes the newest quarter’s code, and a filer’s own before one it is named beside', async () => {
    serve(
      '2026q3',
      { cik: 22701, sic: '3674', filed: '20260814' },
      { cik: 1, sic: '4911', filed: '20260731', aciks: '2 3' },
    );
    serve(
      '2026q1',
      { cik: 22701, sic: '1700', filed: '20260215' },
      { cik: 2, sic: '4931', filed: '20260215' },
    );
    const { codes } = await settled();
    expect(codes?.codeOf(22701)).toBe('3674');
    expect(codes?.codeOf(2)).toBe('4931');
    expect(codes?.codeOf(3)).toBe('4911');
  });

  it('gives a code its leading zero, and tells none from unknown', async () => {
    serve(
      '2026q3',
      { cik: 1, sic: '0100', filed: '20260731' },
      { cik: 2, sic: '', filed: '20260731' },
    );
    const { codes } = await settled([row(1, 2026)]);
    expect(codes?.codeOf(1)).toBe('0100');
    expect(codes?.codeOf(2)).toBeNull();
    expect(codes?.codeOf(3)).toBeUndefined();
  });

  it('reads the years the other filers’ rows were filed in, and no quarter twice', async () => {
    for (const quarter of ['2025q1', '2025q2', '2025q3']) serve(quarter);
    serve('2025q2', { cik: 5, sic: '2834', filed: '20250502' });
    const { codes } = await settled([row(1045810, 2025), row(5, 2025)]);
    expect(codes?.codeOf(5)).toBe('2834');
    expect(requested.slice(4).sort()).toEqual(['2025q1', '2025q2', '2025q3']);
  });

  it('reads four years at most, those with the most missing filers, 20 files in all', async () => {
    const years = [2012, 2013, 2014, 2015, 2016, 2018];
    for (const year of years) for (const q of [1, 2, 3, 4]) serve(`${year}q${q}`);
    // One missing filer in 2012, two in 2018, three in each of the others, and nine filed since
    // the newest quarter, whose year has nothing more to read.
    const rows = [
      ...years.flatMap((year) =>
        Array.from({ length: { 2012: 1, 2018: 2 }[year] ?? 3 }, (_, i) => row(year * 10 + i, year)),
      ),
      ...Array.from({ length: 9 }, (_, i) => row(99_990 + i, 2026)),
    ];
    const { codes } = await settled(rows);
    expect(codes).toBeDefined();
    expect(requested).toHaveLength(20);
    expect(new Set(requested.slice(4).map((quarter) => quarter.slice(0, 4)))).toEqual(
      new Set(['2013', '2014', '2015', '2016']),
    );
  });

  it('asks for no quarter before SEC’s first', async () => {
    for (const q of [1, 2, 3, 4]) serve(`2009q${q}`);
    await settled([row(7, 2009), row(8, 2007)]);
    expect(requested.slice(4).sort()).toEqual(['2009q1', '2009q2', '2009q3', '2009q4']);
  });

  it.each([
    ['one quarter behind', '2027-01-03', ['2026q4'], ['2026q4', ...NEWEST.slice(0, 3), '2025q4']],
    [
      'two quarters behind',
      '2027-04-02',
      ['2027q1', '2026q4'],
      ['2027q1', '2026q4', '2026q3', '2026q2', '2026q1', '2025q4'],
    ],
  ])('steps back while SEC is %s', async (_label, today, unposted, asked) => {
    vi.setSystemTime(new Date(`${today}T12:00:00.000Z`));
    const { codes } = await settled();
    expect(codes?.codeOf(1045810)).toBe('3674');
    expect(codes?.through).toBe('2026-09-30');
    expect(requested.sort()).toEqual([...asked].sort());
    expect(unposted.every((quarter) => requested.includes(quarter))).toBe(true);
  });
});

describe('getFilerSicCodes — a file SEC does not deliver', () => {
  const EARLIER = ['2025q1', '2025q2', '2025q3'];
  beforeEach(() => {
    for (const quarter of EARLIER) serve(quarter);
  });
  /** A filer the newest four do not list, whose year is read too. */
  const rows = [row(5, 2025)];

  it.each(['2026q3', '2026q2', '2025q1'])(
    'shares the retry for a %s 404 at one minute, keeping the successful files (#386)',
    async (quarter) => {
      let failedAt = 0;
      answers[quarter] = (signal) => {
        failedAt = Date.now();
        return status(404)(signal);
      };
      serve('2025q3');
      const first = await settled(rows);
      if (quarter === '2026q3') expect(first.codes?.through).toBe('2026-06-30');
      else expect(first.rejection).toMatchObject({ data: { reason: 'sec_unreachable' } });
      serve(quarter, { cik: 5, sic: '3674', filed: '20250301' });
      requested = [];
      vi.setSystemTime(failedAt + 59_999);
      const cached = await settled(rows, 0);
      if (quarter === '2026q3') expect(cached.codes?.through).toBe('2026-06-30');
      else expect(cached.rejection).toMatchObject({ data: { reason: 'sec_unreachable' } });
      expect(requested).toEqual([]);
      vi.setSystemTime(failedAt + 60_000);
      const calls = [lookUp(rows), lookUp(rows)];
      await vi.advanceTimersByTimeAsync(100);
      expect(requested).toEqual([quarter]);
      expect(calls.map((state) => state.codes?.codeOf(5))).toEqual(['3674', '3674']);
    },
  );

  it.each([...NEWEST, ...EARLIER])(
    'fails the call when %s answers 503, naming the reason',
    async (quarter) => {
      answers[quarter] = status(503);
      const state = await settled(rows, 10_000);
      expect(state.codes).toBeUndefined();
      expect(state.rejection).toMatchObject({
        data: { reason: 'sec_unavailable', retryable: true },
      });
    },
  );

  it.each([...NEWEST.slice(1), ...EARLIER])(
    'fails the call when %s answers 404',
    async (quarter) => {
      answers[quarter] = status(404);
      const state = await settled(rows, 10_000);
      expect(state.rejection).toMatchObject({
        data: { reason: 'sec_unreachable', retryable: true },
        message: expect.stringContaining(
          `HTTP 404 for its ${quarter} financial statement data set`,
        ),
      });
    },
  );

  it.each<[string, (quarter: string) => Answer]>([
    [
      'an HTML page',
      (q) => streamed(q, strToU8('<html>Unavailable</html>') as Uint8Array<ArrayBuffer>),
    ],
    ['an empty body', (q) => streamed(q, new Uint8Array(0))],
    [
      'a zip cut short',
      (q) =>
        streamed(
          q,
          dataSet(
            table(
              ...Array.from({ length: 400 }, (_, cik) => ({
                cik: cik + 1,
                sic: String(1000 + cik * 7),
                filed: '20260731',
              })),
            ),
          ).slice(0, 700),
        ),
    ],
    ['a zip that opens with another table', (q) => streamed(q, dataSet(table(), 'num.txt'))],
    ['a table of other columns', (q) => streamed(q, dataSet('a\tb\n1\t2\n'))],
  ])('fails the call on %s', async (_label, answer) => {
    answers['2026q2'] = answer('2026q2');
    const state = await settled(rows, 10_000);
    expect(state.rejection).toMatchObject({
      data: { reason: 'sec_unreachable', retryable: true },
      message: expect.stringContaining('2026q2 financial statement data set'),
    });
  });

  it('fails once its time is up when a file never answers, and keeps the ones that did', async () => {
    answers['2026q2'] = silent;
    const state = lookUp(rows, undefined, 20_000);
    await vi.advanceTimersByTimeAsync(19_900);
    expect(state).toEqual({});
    await vi.advanceTimersByTimeAsync(200);
    expect(state.rejection).toMatchObject({ data: { reason: 'sec_unreachable', retryable: true } });

    serve('2026q2', { cik: 9, sic: '2834', filed: '20260502' });
    await vi.advanceTimersByTimeAsync(60_000);
    requested = [];
    expect((await settled(rows)).codes).toBeDefined();
    expect(requested.filter((quarter) => NEWEST.includes(quarter) && quarter !== '2026q2')).toEqual(
      [],
    );
  });

  it('retries a file that broke off, starting its table over', async () => {
    const whole = streamed('2026q3', dataSet(table({ cik: 9, sic: '2834', filed: '20260731' })));
    let calls = 0;
    answers['2026q3'] = (signal) => {
      if (++calls > 1) return whole(signal);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              dataSet(table({ cik: 9, sic: '3674', filed: '20260731' })).slice(0, 60),
            );
            controller.error(new Error('reset'));
          },
        }),
      );
    };
    const state = await settled([row(9, 2026)], 5_000);
    expect(state.codes?.codeOf(9)).toBe('2834');
    expect(calls).toBe(2);
  });

  it('does not keep a failure', async () => {
    answers['2026q1'] = status(503);
    await settled(rows, 10_000);
    serve('2026q1');
    expect((await settled(rows)).codes).toBeDefined();
  });
});

describe('getFilerSicCodes — sharing and keeping the files', () => {
  it('sends nothing for a second lookup within the ticker TTL, and reads again after it', async () => {
    await settled();
    await vi.advanceTimersByTimeAsync(3_500_000);
    await settled();
    expect(requested).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(100_000);
    await settled();
    expect(requested).toHaveLength(8);
  });

  it('loads each file once for calls made together, and leaves one to finish when the other cancels', async () => {
    const slow = answers['2026q1'] as Answer;
    answers['2026q1'] = async (signal) => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return slow(signal);
    };
    const controller = new AbortController();
    const cancelled = lookUp(undefined, controller.signal);
    const other = lookUp();
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort('client cancelled');
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled).toEqual({ rejection: 'client cancelled' });
    expect(other).toEqual({});
    await vi.advanceTimersByTimeAsync(1_500);
    expect(other.codes?.codeOf(1045810)).toBe('3674');
    expect(requested).toEqual(NEWEST);
  });

  it('starts nothing for a call already cancelled', async () => {
    const controller = new AbortController();
    controller.abort('client cancelled');
    const state = lookUp(undefined, controller.signal);
    await vi.advanceTimersByTimeAsync(100);
    expect(state).toEqual({ rejection: 'client cancelled' });
    expect(requested).toEqual([]);
  });

  it('holds the 20 quarters one lookup reads, each the size of SEC’s largest', () => {
    // 2015q2: 6,900 filers and 600 co-registrants.
    expect(20 * 7_500 * FILER_SIC_BYTES).toBeLessThan(CACHE_BYTE_LIMITS.filerSicCodes);
  });
});
