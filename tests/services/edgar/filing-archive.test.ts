/**
 * @fileoverview Reading an XML form whose labeled copy fails: what the read gives instead, when a
 * later call looks for the copy again and what that sends, and what calls made at once share. SEC
 * is a stubbed `fetch`, so the pacer, the retry ladder, and the failure budget all run.
 * @module tests/services/edgar/filing-archive
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
  }),
}));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));

import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService, initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import {
  clearFilingCache,
  type FilingDocument,
  readFiling,
} from '@/services/edgar/filing-archive.js';
import { feed } from '../../support/submissions-feed.js';
import { listing } from '../../support/xbrl-filings.js';

const ACCN = '0001957871-26-000030';
const CIK = '1957871';
const RAW = 'primary_doc.xml';
const COPY = 'xslATS-N_X01/primary_doc.xml';
const DETAIL = `${ACCN}-index.json`;
const SUBMISSION = `${ACCN}.txt`;
const FEED = 'feed';
const HEADERS = `${ACCN}-index-headers.html`;

const RAW_XML = '<edgarSubmission><a>false</a><b>Admiral Securities LLC</b></edgarSubmission>';
const RAW_TEXT = 'falseAdmiral Securities LLC';
const COPY_HTML =
  '<html><body><p>Is the NMS Stock ATS a new one?</p><p>No</p><p>Name: Admiral Securities LLC</p></body></html>';
const BLOCK_PAGE = '<html><head><title>SEC.gov | Request blocked</title></head></html>';

/** What a file answers: a body, a bare status, or whatever the request's signal decides. */
type Answer = string | number | ((signal: AbortSignal | undefined) => Response | Promise<Response>);

let answers: Map<string, Answer>;
/** The file each request named, by its path under the filing's directory, in order. */
const sent: string[] = [];

/** SEC's index of the filing, listing its documents at these paths. */
const detail = (...paths: string[]) =>
  JSON.stringify({
    filingDocs: {
      'format-files': {
        files: paths.map((path) => ({
          'doc-href': `https://www.sec.gov/Archives/edgar/data/000${CIK}/${ACCN.replaceAll('-', '')}/${path}`,
        })),
      },
    },
  });

/** The filer's feed, naming the filing's primary as `primaryDocument`. */
function feedNaming(primaryDocument: string): string {
  const filed = feed([['ATS-N/UA', '2026-10-29', '', ACCN, 0]]);
  filed.filings.recent.primaryDocument = [primaryDocument];
  return JSON.stringify({ ...filed, name: 'ADMIRAL SECURITIES LLC' });
}

/** A request that gets no answer until it is aborted. */
const hangs = (signal: AbortSignal | undefined) =>
  new Promise<Response>((_, reject) =>
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
  );

/** An answer held until `release`, and whether the request for it has gone out. */
function held(body: string) {
  const gate = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const answer: Answer = async (signal) => {
    asked.resolve();
    await Promise.race([gate.promise, hangs(signal)]);
    return new Response(body);
  };
  return { answer, asked: asked.promise, release: gate.resolve };
}

const connectionReset = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' }));

const scope = (signal = new AbortController().signal) => new CallScope(signal);

function read({
  cik = CIK,
  document,
  offset = 0,
  signal,
}: {
  cik?: string;
  document?: string;
  offset?: number;
  signal?: AbortSignal;
} = {}) {
  return readFiling(getEdgarApiService(), scope(signal), ACCN, cik, document, offset);
}

/**
 * The outcome of a read, with the clock moved on whenever only a timer is left to wait for, and
 * how long it took by that clock.
 */
async function timed<T>(pending: Promise<T>): Promise<{ ms: number; value: T }> {
  const from = Date.now();
  let settled = false;
  const watched = pending.finally(() => {
    settled = true;
  });
  watched.catch(() => {});
  while (!settled) {
    for (let turn = 0; turn < 20 && !settled; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!settled) await vi.advanceTimersByTimeAsync(250);
  }
  return { ms: Date.now() - from, value: await watched };
}

const outcome = async (pending: ReturnType<typeof read>) => (await timed(pending)).value;

async function filing(pending: ReturnType<typeof read>): Promise<FilingDocument> {
  const value = await outcome(pending);
  if (!value.ok) throw new Error(`No document: ${value.kind}`);
  return value.filing;
}

/** Fail `file` for one read, and leave what it sent out of `sent`. */
async function readFailing(file: string, failure: Answer): Promise<FilingDocument> {
  const healthy = answers.get(file);
  answers.set(file, failure);
  const first = await filing(read());
  if (healthy === undefined) answers.delete(file);
  else answers.set(file, healthy);
  sent.length = 0;
  return first;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  // The runtime's own timeout signal runs on the real clock.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return limit.signal;
  });
  initEdgarApiService();
  clearFilingCache();
  sent.length = 0;
  answers = new Map<string, Answer>([
    ['index.json', listing({ [RAW]: 41_337, [DETAIL]: '', [SUBMISSION]: '' })],
    [FEED, feedNaming(RAW)],
    [DETAIL, detail(COPY, RAW)],
    [COPY, COPY_HTML],
    [RAW, RAW_XML],
  ]);
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const { hostname, pathname } = new URL(String(input));
    const file = hostname === 'data.sec.gov' ? FEED : pathname.split('/').slice(6).join('/');
    sent.push(file);
    const answer = answers.get(file) ?? 404;
    if (typeof answer === 'function') return await answer(init?.signal ?? undefined);
    return typeof answer === 'number'
      ? new Response(`status ${answer}`, { status: answer })
      : new Response(answer);
  });
});

afterEach(() => {
  getEdgarApiService().dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Every way SEC fails to give a file, the index or a copy alike. */
const FAILURES: Array<[how: string, failure: Answer]> = [
  ['404', 404],
  ['403', 403],
  ['410', 410],
  ['503', 503],
  ['no connection', connectionReset],
  ['no answer', hangs],
  ['an access page', BLOCK_PAGE],
  ['an empty body', ''],
];

describe('a labeled copy that could not be read', () => {
  it('reads a healthy filing through the index, and sends nothing for it again', async () => {
    const labeled = await filing(read());

    expect(labeled).toMatchObject({ name: COPY, primary: RAW });
    expect(labeled.text).toContain('Is the NMS Stock ATS a new one?');
    expect(labeled.unreadCopy).toBeUndefined();
    expect(sent.toSorted()).toEqual([COPY, DETAIL, HEADERS, FEED, 'index.json'].toSorted());
    expect(sent.slice(-2)).toEqual([DETAIL, COPY]);

    expect(await filing(read())).toBe(labeled);
    expect(sent).toHaveLength(5);
  });

  describe.each(FAILURES)('for %s', (_how, failure) => {
    it('on the index: gives the raw text, then the copy on the next read from the start', async () => {
      const first = await readFailing(DETAIL, failure);
      expect(first).toMatchObject({ name: RAW, text: RAW_TEXT, unreadCopy: { kind: 'unknown' } });

      const second = await filing(read());
      expect(second.name).toBe(COPY);
      expect(second.unreadCopy).toBeUndefined();
      expect(sent).toEqual([DETAIL, COPY]);

      expect(await filing(read())).toBe(second);
      expect(sent).toHaveLength(2);
    });

    it('on the copy the index names: gives the raw text, then the copy alone', async () => {
      const first = await readFailing(COPY, failure);
      expect(first).toMatchObject({
        name: RAW,
        text: RAW_TEXT,
        unreadCopy: { kind: 'named', path: COPY },
      });

      expect((await filing(read())).name).toBe(COPY);
      expect(sent).toEqual([COPY]);
    });

    it('on the copy the feed names: gives the raw text, then the copy alone', async () => {
      answers.set(FEED, feedNaming(COPY));
      const first = await readFailing(COPY, failure);
      expect(first).toMatchObject({ name: RAW, text: RAW_TEXT });

      expect((await filing(read())).name).toBe(COPY);
      expect(sent).toEqual([COPY]);
    });

    it('on a later look: gives the raw text it has, once more each time', async () => {
      const first = await readFailing(DETAIL, 503);
      answers.set(DETAIL, failure);

      expect(await filing(read())).toMatchObject({ name: RAW, text: first.text });
      expect(sent).toEqual([DETAIL]);

      answers.set(DETAIL, detail(COPY, RAW));
      answers.set(COPY, failure);
      sent.length = 0;
      expect(await filing(read())).toMatchObject({ name: RAW, text: first.text });
      // The index is not asked again for a name it has given.
      expect(await filing(read())).toMatchObject({ name: RAW, text: first.text });
      expect(sent).toEqual([DETAIL, COPY, COPY]);
    });
  });

  it('takes an index of another shape for one it could not read', async () => {
    const first = await readFailing(DETAIL, '{"filingDocs":{}}');
    expect(first).toMatchObject({ name: RAW, unreadCopy: { kind: 'unknown' } });

    expect((await filing(read())).name).toBe(COPY);
  });

  it('gives a later read what a healthy first one gives', async () => {
    const healthy = await filing(read());
    clearFilingCache();
    await readFailing(DETAIL, 503);

    expect(await filing(read())).toEqual(healthy);
  });

  it('answers from memory while SEC rate-limits, and sends nothing until that ends', async () => {
    await readFailing(DETAIL, 503);
    answers.set(DETAIL, 429);

    expect(await filing(read())).toMatchObject({ name: RAW, unreadCopy: { kind: 'unknown' } });
    expect(await filing(read())).toMatchObject({ name: RAW, unreadCopy: { kind: 'unknown' } });
    expect(sent).toEqual([DETAIL]);
  });

  it('still ends a first read on a rate limit', async () => {
    answers.set(DETAIL, 429);

    await expect(timed(read())).rejects.toMatchObject({ data: { reason: 'rate_limited' } });
  });

  it('sends the archive nothing for a later page', async () => {
    await readFailing(DETAIL, 503);

    expect(await filing(read({ offset: 1 }))).toMatchObject({ name: RAW, text: RAW_TEXT });
    expect(sent).toEqual([]);
  });

  it('stops looking once the index is read and names no copy', async () => {
    const first = await readFailing(DETAIL, 503);
    answers.set(DETAIL, detail(RAW));

    const second = await filing(read());
    expect(second).toMatchObject({ name: RAW, text: first.text });
    expect(second.unreadCopy).toBeUndefined();
    await filing(read());
    expect(sent).toEqual([DETAIL]);
  });

  it.each([
    ['lists no copy', () => answers.set(DETAIL, detail(RAW)), {}],
    [
      'lists two copies that differ',
      () => answers.set(DETAIL, detail(COPY, `xslATS-N_X02/${RAW}`)),
      {},
    ],
    [
      'is not consulted for a form over the size limit',
      () => answers.set('index.json', listing({ [RAW]: 600_001, [DETAIL]: '' })),
      {},
    ],
    [
      'is not consulted for the raw file by name',
      () => answers.set(DETAIL, 503),
      { document: RAW },
    ],
  ])('is no failure when the index %s', async (_why, arrange, args) => {
    arrange();

    const first = await filing(read(args));
    expect(first).toMatchObject({ name: RAW, text: RAW_TEXT });
    expect(first.unreadCopy).toBeUndefined();
    sent.length = 0;
    expect(await filing(read(args))).toBe(first);
    expect(sent).toEqual([]);
  });

  it('puts the copy in place of the full submission, read when the raw file was missing too', async () => {
    const healthy = await filing(read());
    clearFilingCache();
    answers.set(RAW, 404);
    answers.set(SUBMISSION, `<SEC-DOCUMENT>${RAW_XML}</SEC-DOCUMENT>`);
    const first = await readFailing(DETAIL, 503);
    expect(first).toMatchObject({
      name: SUBMISSION,
      unservedPrimary: RAW,
      unreadCopy: { kind: 'unknown' },
    });

    expect(await filing(read())).toEqual(healthy);
    expect(sent).toEqual([DETAIL, COPY]);
  });
});

describe('what looking for the copy again costs', () => {
  it('waits four seconds on an index that never answers', async () => {
    await readFailing(DETAIL, 503);
    answers.set(DETAIL, hangs);

    const { ms, value } = await timed(read());
    expect(value).toMatchObject({ ok: true, filing: { name: RAW } });
    expect(ms).toBeGreaterThanOrEqual(4_000);
    expect(ms).toBeLessThan(4_500);
  });

  it.each([
    ['named already', COPY],
    ['the index just named', DETAIL],
  ])('waits ten seconds in all on a copy %s that never answers', async (_which, failedFirst) => {
    await readFailing(failedFirst, 503);
    answers.set(COPY, hangs);

    const { ms, value } = await timed(read());
    expect(value).toMatchObject({ ok: true, filing: { name: RAW } });
    expect(ms).toBeGreaterThanOrEqual(10_000);
    expect(ms).toBeLessThan(10_500);
  });

  it('leaves the call its whole failure budget for the feed', async () => {
    await readFailing(COPY, 503);
    answers.set(COPY, hangs);
    // The feed kept in memory has expired, and SEC fails it until its last attempt.
    vi.setSystemTime(Date.now() + 3_601_000);
    let attempts = 0;
    answers.set(FEED, (signal) => (++attempts < 3 ? hangs(signal) : new Response(feedNaming(RAW))));
    const call = scope();
    const { value } = await timed(readFiling(getEdgarApiService(), call, ACCN, CIK, undefined, 0));

    expect(value).toMatchObject({ ok: true, filing: { name: RAW } });
    // Two attempts of 15 s and their backoffs, all of them the feed's.
    expect(call.spentMs).toBe(33_000);
  });

  it('leaves a first read enough of its budget for the raw file when the copy never answers', async () => {
    answers.set(COPY, hangs);
    const call = scope();
    const { ms, value } = await timed(
      readFiling(getEdgarApiService(), call, ACCN, CIK, undefined, 0),
    );

    expect(value).toMatchObject({ ok: true, filing: { name: RAW, text: RAW_TEXT } });
    expect(call.remainingMs).toBeGreaterThanOrEqual(15_000);
    expect(ms).toBeLessThan(26_000);
  });
});

describe('calls that look for the copy at once', () => {
  it('share one look', async () => {
    await readFailing(DETAIL, 503);

    const [one, two] = await Promise.all([filing(read()), filing(read())]);
    expect(one.name).toBe(COPY);
    expect(two).toBe(one);
    expect(sent).toEqual([DETAIL, COPY]);
  });

  it('go on when one of them is cancelled, whichever started it', async () => {
    await readFailing(DETAIL, 503);
    const slow = held(detail(COPY, RAW));
    answers.set(DETAIL, slow.answer);
    const caller = new AbortController();
    const reason = new Error('the first caller left');
    const cancelled = read({ signal: caller.signal });
    const waiting = filing(read());
    await slow.asked;

    caller.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    slow.release();
    expect((await waiting).name).toBe(COPY);
    expect(sent).toEqual([DETAIL, COPY]);
  });

  it('leave a page of the text already served alone', async () => {
    await readFailing(DETAIL, 503);
    const slow = held(detail(COPY, RAW));
    answers.set(DETAIL, slow.answer);
    const looking = filing(read());
    await slow.asked;

    expect(await read({ offset: 1 })).toMatchObject({ ok: true, filing: { name: RAW } });
    slow.release();
    expect((await looking).name).toBe(COPY);
  });

  it('end on their own signal’s reason, a deadline’s as itself', async () => {
    await readFailing(DETAIL, 503);
    const slow = held(detail(COPY, RAW));
    answers.set(DETAIL, slow.answer);
    const deadline = new AbortController();
    const late = read({ signal: deadline.signal });
    await slow.asked;

    const reason = new DOMException('The call ran out of time.', 'TimeoutError');
    deadline.abort(reason);
    await expect(late).rejects.toBe(reason);
    slow.release();
    // The look outlives the call, so the next one finds the copy read.
    expect((await filing(read())).name).toBe(COPY);
    expect(sent).toEqual([DETAIL, COPY]);
  });

  it('never put a raw text over a copy another first read got', async () => {
    const slow = held('unreadable');
    answers.set(DETAIL, slow.answer);
    const late = filing(read());
    await slow.asked;
    answers.set(DETAIL, detail(COPY, RAW));
    const labeled = await filing(read());
    slow.release();

    expect(await late).toBe(labeled);
    expect(await filing(read({ offset: 1 }))).toBe(labeled);
  });
});

describe('an offset that may count in the raw text read before', () => {
  const rawLength = async (args: Parameters<typeof read>[0] = {}) => {
    const value = await outcome(read(args));
    if (!value.ok) throw new Error(`No document: ${value.kind}`);
    return value.earlierRawLength;
  };

  it('is told by the length of that text, once the copy has taken its place', async () => {
    await readFailing(DETAIL, 503);
    expect(await rawLength({ offset: 1 })).toBeUndefined();

    expect(await rawLength()).toBe(RAW_TEXT.length);
    expect(await rawLength({ offset: 1 })).toBe(RAW_TEXT.length);
  });

  it('is told after the raw text has left memory', async () => {
    await readFailing(DETAIL, 503);
    // Eight documents are kept; each of these is one, by the name it is asked for under.
    for (let n = 0; n < 8; n++) await filing(read({ document: RAW, cik: `${n}` }));

    expect(await filing(read({ offset: 1 }))).toMatchObject({ name: COPY });
    expect(await rawLength({ offset: 1 })).toBe(RAW_TEXT.length);
  });

  it('is not told of a filing whose copy never failed, nor of a document the caller names', async () => {
    expect(await rawLength()).toBeUndefined();
    clearFilingCache();
    await readFailing(DETAIL, 503);
    await rawLength();

    expect(await rawLength({ document: COPY })).toBeUndefined();
    expect(await rawLength({ document: RAW })).toBeUndefined();
  });

  it('is not told once the index names no copy, since the raw text is then the filing’s', async () => {
    await readFailing(DETAIL, 503);
    answers.set(DETAIL, detail(RAW));

    expect(await rawLength()).toBeUndefined();
    expect(await rawLength({ offset: 1 })).toBeUndefined();
  });
});
