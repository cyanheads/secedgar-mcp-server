/**
 * @fileoverview Reading one filing's XBRL facts: which files are asked for, what is kept, what
 * calls share, and what each way of failing leaves. SEC is a stubbed `fetch` over real filings
 * cut to size.
 * @module tests/services/edgar/filing-facts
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
  clearFactsCache,
  FACTS_CACHE_BYTES,
  FACTS_WAIT_MS,
  type FactsMiss,
  type FilingFacts,
  MAX_INSTANCE_BYTES,
  readFilingFacts,
} from '@/services/edgar/filing-facts.js';
import {
  ADM,
  APPLE,
  APPLE_FILING,
  archiveUrl,
  feedOf,
  feedUrl,
  fixtureText,
  listing,
  stubFilings,
} from '../../support/xbrl-filings.js';

const INSTANCE = 'aapl-20260926_htm.xml';
const EFTS = 'https://efts.sec.gov/LATEST/search-index';
const scope = (signal = new AbortController().signal) => new CallScope(signal);

function read(
  filing: { accession: string; cik: string },
  {
    cik = filing.cik,
    document,
    signal,
  }: {
    cik?: string | null;
    document?: string;
    signal?: AbortSignal;
  } = {},
) {
  return readFilingFacts(
    getEdgarApiService(),
    scope(signal),
    filing.accession,
    cik ?? undefined,
    document,
  );
}

function facts(outcome: { ok: true; read: FilingFacts } | FactsMiss): FilingFacts {
  if (!outcome.ok) throw new Error(`No facts: ${outcome.kind}`);
  return outcome.read;
}

beforeEach(() => {
  initEdgarApiService();
  clearFactsCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('what a read asks SEC for', () => {
  it('reads the listing, the feed, the instance, and the labels', async () => {
    const { requested } = stubFilings([APPLE_FILING]);
    const apple = facts(await read(APPLE));
    expect(requested.slice(0, 2)).toEqual(['index.json', 'CIK0000320193.json']);
    expect(requested.slice(2).sort()).toEqual(['MetaLinks.json', INSTANCE]);
    expect(apple).toMatchObject({
      cik: '0000320193',
      companyName: 'Apple Inc.',
      filingDate: '2026-10-30',
      form: '10-K',
      instance: INSTANCE,
      others: [],
    });
    expect(apple.labels?.get('aapl:IPhoneMember')).toBe('iPhone');
    expect(apple.facts.length).toBeGreaterThan(50);
  });

  it('finds the filer first when no CIK is given', async () => {
    const hits = {
      hits: {
        hits: [
          {
            _id: `${APPLE.accession}:x.htm`,
            _source: { adsh: APPLE.accession, ciks: ['0000320193'] },
          },
        ],
        total: { value: 1, relation: 'eq' },
      },
    };
    const { requested } = stubFilings([APPLE_FILING], { [EFTS]: JSON.stringify(hits) });
    expect(facts(await read(APPLE, { cik: null })).cik).toBe('0000320193');
    expect(requested).toHaveLength(5);
    expect(requested[0]).toBe('search-index');
  });

  it('takes form and date from the header of a filing past the feed, and older labels', async () => {
    const other = { accession: '0000007084-26-000001', cik: ADM.cik };
    const { requested } = stubFilings(
      [{ filing: ADM, form: '10-K', filed: '2010-08-26', name: 'ADM' }],
      {
        [feedUrl(ADM)]: feedOf(other, '8-K', '2026-01-05', 'Archer-Daniels-Midland Co'),
        [archiveUrl(ADM, `${ADM.accession}.hdr.sgml`)]:
          '<SEC-HEADER>\n<TYPE>10-K\n<FILING-DATE>20100826\n</SEC-HEADER>',
      },
    );
    const adm = facts(await read(ADM));
    expect(adm).toMatchObject({ filingDate: '2010-08-26', form: '10-K' });
    expect(adm.labels?.get('adm:OilseedsProcessingMember')).toBe('Oilseeds Processing');
    expect(requested).toContain('adm-20100630_lab.xml');
  });

  it('answers a filing read before from memory', async () => {
    const { requested } = stubFilings([APPLE_FILING]);
    const first = facts(await read(APPLE));
    const sent = requested.length;
    expect(facts(await read(APPLE, { cik: '0000320193' })).facts).toBe(first.facts);
    expect(requested).toHaveLength(sent);
  });

  it('keeps an absent header distinct from a failed read', async () => {
    const { requested } = stubFilings([APPLE_FILING], {
      [feedUrl(APPLE)]: feedOf(ADM, '8-K', '2010-08-26', 'Apple'),
    });
    const first = facts(await read(APPLE));
    expect(first.form).toBeUndefined();
    expect(first.filingDate).toBeUndefined();
    await read(APPLE);
    expect(requested.filter((name) => name.endsWith('.hdr.sgml'))).toHaveLength(1);
  });

  it('retries a transient header failure alone and caches the recovered metadata', async () => {
    const header = archiveUrl(APPLE, `${APPLE.accession}.hdr.sgml`);
    const { requested, routes } = stubFilings([APPLE_FILING], {
      [feedUrl(APPLE)]: feedOf(ADM, '8-K', '2010-08-26', 'Apple'),
      [header]: 503,
    });
    const first = facts(await read(APPLE));
    expect(first.form).toBeUndefined();
    expect(requested.filter((name) => name.endsWith('.hdr.sgml'))).toHaveLength(1);
    routes.set(header, '<SEC-HEADER>\n<TYPE>10-K\n<FILING-DATE>20261030\n</SEC-HEADER>');
    const sent = requested.length;
    const recovered = facts(await read(APPLE));
    expect(recovered).toMatchObject({ form: '10-K', filingDate: '2026-10-30' });
    expect(recovered.facts).toBe(first.facts);
    await read(APPLE);
    expect(requested.slice(sent)).toEqual([`${APPLE.accession}.hdr.sgml`]);
  });

  it('keeps filings by the memory they take, dropping the one used longest ago', async () => {
    const half = Math.ceil(FACTS_CACHE_BYTES / 4) + 1;
    const xml = `<xbrl><context id="c"/><a:T contextRef="c">${'x'.repeat(half)}</a:T></xbrl>`;
    const filings = ['01', '02'].map((n) => ({ accession: `0000000001-26-0000${n}`, cik: '1' }));
    const [one, two] = filings as [(typeof filings)[0], (typeof filings)[0]];
    const { requested } = stubFilings(
      [],
      Object.fromEntries([
        [feedUrl(one), feedOf(one, '10-K', '2026-01-05', 'A')],
        ...filings.flatMap((filing) => [
          [archiveUrl(filing, 'index.json'), listing({ 'a_htm.xml': 1 })],
          [archiveUrl(filing, 'a_htm.xml'), xml],
        ]),
      ]),
    );
    const instances = () => requested.filter((file) => file === 'a_htm.xml').length;
    facts(await read(one));
    facts(await read(one));
    expect(instances()).toBe(1);
    facts(await read(two));
    facts(await read(one));
    expect(instances()).toBe(3);
  });
});

describe('a filing with several instances', () => {
  const S1 = { accession: '0001213900-26-099866', cik: '1' };
  const small = (tag: string) =>
    `<xbrl><context id="c"/><a:${tag} contextRef="c">x</a:${tag}></xbrl>`;
  const stub = () =>
    stubFilings([], {
      [feedUrl(S1)]: feedOf(S1, 'S-1', '2026-09-15', 'Creatd'),
      [archiveUrl(S1, 'index.json')]: listing({
        'fee_htm.xml': 7215,
        's1_creatd_htm.xml': 4679204,
        'fee.htm': 1,
      }),
      [archiveUrl(S1, 'fee_htm.xml')]: small('Fee'),
      [archiveUrl(S1, 's1_creatd_htm.xml')]: small('Statement'),
    });

  it('reads the largest and names the others', async () => {
    stub();
    const { facts: found, instance, others } = facts(await read(S1));
    expect({ instance, others, tag: found[0]?.tag }).toEqual({
      instance: 's1_creatd_htm.xml',
      others: ['fee_htm.xml'],
      tag: 'Statement',
    });
  });

  it.each([
    ['its name', 'fee_htm.xml'],
    ['its name in another case', 'FEE_HTM.XML'],
    ['its URL', archiveUrl(S1, 'fee_htm.xml')],
    ['the document it was made from', 'fee.htm'],
    ['that document, not as listed', 's1_creatd.HTM'],
  ])('reads another by %s', async (_, document) => {
    stub();
    const wanted = document.startsWith('s1') ? 's1_creatd_htm.xml' : 'fee_htm.xml';
    expect(facts(await read(S1, { document })).instance).toBe(wanted);
  });

  it('lists the instances when none is meant', async () => {
    const { requested } = stub();
    expect(await read(S1, { document: 'ex-21.htm' })).toEqual({
      ok: false,
      kind: 'instance_not_found',
      instances: ['s1_creatd_htm.xml', 'fee_htm.xml'],
    });
    expect(requested).toEqual(['index.json', 'CIK0000000001.json']);
  });
});

describe('a filing with no facts to give', () => {
  const filing = { accession: '0001140361-26-049485', cik: '1' };
  const stub = (files: Record<string, number | ''>) =>
    stubFilings([], {
      [feedUrl(filing)]: feedOf(filing, '4', '2026-12-18', 'Owner'),
      [archiveUrl(filing, 'index.json')]: listing(files),
    });

  it('says a Form 4 has no XBRL', async () => {
    stub({ 'form4.xml': 5000 });
    expect(await read(filing)).toEqual({ ok: false, kind: 'no_xbrl', cik: '0000000001' });
  });

  it('refuses an instance past the size limit before asking for it', async () => {
    const { requested } = stub({ 'a_htm.xml': MAX_INSTANCE_BYTES + 1 });
    expect(await read(filing)).toMatchObject({
      kind: 'instance_too_large',
      bytes: MAX_INSTANCE_BYTES + 1,
    });
    expect(requested).not.toContain('a_htm.xml');
    stub({ 'a_htm.xml': MAX_INSTANCE_BYTES });
    expect(await read(filing)).toMatchObject({
      kind: 'instance_not_served',
      instance: 'a_htm.xml',
    });
  });

  it('passes on a filing no directory lists', async () => {
    stubFilings([]);
    expect(await read(filing)).toMatchObject({ ok: false, kind: 'filing_not_found' });
  });

  it.each([
    ['cut short', fixtureText(APPLE, INSTANCE).slice(0, -500)],
    ['an error page', '<html><body>Try later</body></html>'],
  ])('fails for a retry when the instance is %s, and keeps nothing', async (_, body) => {
    const { requested, routes } = stubFilings([APPLE_FILING]);
    routes.set(archiveUrl(APPLE, INSTANCE), body);
    await expect(read(APPLE)).rejects.toMatchObject({
      data: { reason: 'sec_unreachable', retryable: true },
    });
    expect(requested.filter((file) => file === INSTANCE)).toHaveLength(1);
    routes.set(archiveUrl(APPLE, INSTANCE), fixtureText(APPLE, INSTANCE));
    expect(facts(await read(APPLE)).facts.length).toBeGreaterThan(50);
  });
});

describe('labels two members share', () => {
  it('gives each its standard label, so that a table grouped by label keeps them apart', async () => {
    const filing = { accession: '0001193125-26-051453', cik: '1045609' };
    const label = (terseLabel: string, standard: string) => ({
      lang: { 'en-us': { role: { label: `${standard} [Member]`, terseLabel } } },
    });
    const context = (id: string, member: string) =>
      `<context id="${id}"><entity><segment><xbrldi:explicitMember dimension="srt:StatementGeographicalAxis">${member}</xbrldi:explicitMember></segment></entity><period><instant>2025-12-31</instant></period></context><us-gaap:Assets contextRef="${id}" unitRef="usd" decimals="0">1</us-gaap:Assets>`;
    const { requested } = stubFilings(
      [{ filing, form: '10-K', filed: '2026-02-13', name: 'Prologis' }],
      {
        [archiveUrl(filing, 'index.json')]: listing({
          'pld-20251231_htm.xml': 100,
          'MetaLinks.json': 100,
        }),
        [archiveUrl(filing, 'pld-20251231_htm.xml')]:
          `<xbrl xmlns="http://www.xbrl.org/2003/instance"><unit id="usd"><measure>iso4217:USD</measure></unit>${context('a', 'pld:OtherAmericasMember')}${context('b', 'srt:EuropeMember')}${context('c', 'srt:AsiaMember')}</xbrl>`,
        [archiveUrl(filing, 'MetaLinks.json')]: JSON.stringify({
          instance: {
            'pld-20251231.htm': {
              tag: {
                pld_OtherAmericasMember: label('Europe [Member]', 'Other Americas'),
                srt_AsiaMember: label('Asia-Pacific', 'Asia'),
                srt_EuropeMember: label('Europe', 'Europe'),
              },
            },
          },
        }),
      },
    );
    const { labels } = facts(await read(filing));
    expect(requested).toContain('MetaLinks.json');
    expect(Object.fromEntries(labels ?? [])).toEqual({
      'pld:OtherAmericasMember': 'Other Americas',
      'srt:AsiaMember': 'Asia-Pacific',
      'srt:EuropeMember': 'Europe',
    });
  });
});

describe('labels SEC fails to serve', () => {
  it('bounds both side reads and retries only the one still missing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const header = archiveUrl(APPLE, `${APPLE.accession}.hdr.sgml`);
    const labels = archiveUrl(APPLE, 'MetaLinks.json');
    const { requested, routes } = stubFilings([APPLE_FILING], {
      [feedUrl(APPLE)]: feedOf(ADM, '8-K', '2010-08-26', 'Apple'),
      [header]: hangs,
      [labels]: hangs,
    });
    const initial = read(APPLE);
    await vi.advanceTimersByTimeAsync(10_500);
    await turns();
    const first = facts(await initial);
    expect(first.headerUnread).toBe(true);
    expect(first.labels).toBeUndefined();
    routes.set(header, 404);
    routes.set(labels, 500);
    const retry = read(APPLE);
    await vi.advanceTimersByTimeAsync(100);
    const second = facts(await retry);
    expect(second.headerUnread).toBe(false);
    expect(second.labels).toBeUndefined();
    const sent = requested.length;
    routes.set(labels, fixtureText(APPLE, 'MetaLinks.json'));
    const final = read(APPLE);
    await vi.advanceTimersByTimeAsync(100);
    const last = facts(await final);
    expect(last.labels?.get('aapl:IPhoneMember')).toBe('iPhone');
    expect(last.facts).toBe(first.facts);
    expect(requested.slice(sent)).toEqual(['MetaLinks.json']);
  });

  it('does not degrade cancellation while waiting on the header', async () => {
    const caller = new AbortController();
    const waiting = Promise.withResolvers<void>();
    stubFilings([APPLE_FILING], {
      [feedUrl(APPLE)]: feedOf(ADM, '8-K', '2010-08-26', 'Apple'),
      [archiveUrl(APPLE, `${APPLE.accession}.hdr.sgml`)]: (signal) => {
        waiting.resolve();
        return hangs(signal);
      },
    });
    const pending = read(APPLE, { signal: caller.signal });
    await waiting.promise;
    caller.abort(new Error('header cancelled'));
    await expect(pending).rejects.toThrow('header cancelled');
  });

  it.each([500, 404, 429])(
    'leaves them out after a %s, and asks for them alone next time',
    async (status) => {
      const { requested, routes } = stubFilings([APPLE_FILING]);
      const labels = archiveUrl(APPLE, 'MetaLinks.json');
      const body = fixtureText(APPLE, 'MetaLinks.json');
      routes.set(labels, status);
      const first = facts(await read(APPLE));
      expect(first.labels).toBeUndefined();
      expect(first.facts.length).toBeGreaterThan(50);
      expect(requested.filter((file) => file === 'MetaLinks.json')).toHaveLength(1);
      if (status === 429) return; // the block that follows refuses every request

      routes.set(labels, body);
      const sent = requested.length;
      const second = facts(await read(APPLE));
      expect(second.labels?.get('aapl:IPhoneMember')).toBe('iPhone');
      expect(second.facts).toBe(first.facts);
      expect(requested.slice(sent)).toEqual(['MetaLinks.json']);

      await read(APPLE);
      expect(requested).toHaveLength(sent + 1);
    },
  );

  it('answers without a labels file that is not what it should be', async () => {
    const { routes } = stubFilings([APPLE_FILING]);
    routes.set(archiveUrl(APPLE, 'MetaLinks.json'), '<html></html>');
    expect(facts(await read(APPLE)).labels).toBeUndefined();
  });

  it('waits for them ten seconds at most', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { routes } = stubFilings([APPLE_FILING]);
    routes.set(archiveUrl(APPLE, 'MetaLinks.json'), hangs);
    const started = Date.now();
    const call = read(APPLE);
    await vi.advanceTimersByTimeAsync(1_000);
    let settled = false;
    void call.then(() => (settled = true));
    await turns();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(9_500);
    expect(facts(await call).labels).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(11_000);
  });
});

/** A request that gets no answer until it is aborted. */
const hangs = (signal: AbortSignal | undefined) =>
  new Promise<Response>((_, reject) =>
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
  );

/** Enough turns of the event loop for whatever can settle without a timer to settle. */
async function turns() {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** An instance whose body arrives only as far as `release` lets it. */
function heldInstance() {
  const bytes = new TextEncoder().encode(fixtureText(APPLE, INSTANCE));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const state = { cancelled: false };
  const answer = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          controller.enqueue(bytes.subarray(0, 1000));
          await held;
          controller.enqueue(bytes.subarray(1000));
          controller.close();
        },
        cancel() {
          state.cancelled = true;
        },
      }),
    );
  return { answer, release: () => release(), state };
}

describe('calls that ask for one filing at once', () => {
  const stubHeld = () => {
    const held = heldInstance();
    const { requested, routes } = stubFilings([APPLE_FILING]);
    routes.set(archiveUrl(APPLE, INSTANCE), held.answer);
    return {
      ...held,
      instances: () => requested.filter((file) => file === INSTANCE).length,
      routes,
    };
  };
  const reached = async (instances: () => number) => {
    while (instances() === 0) await turns();
    await turns();
  };

  it('share one read, and one leaving does not end it for the other', async () => {
    const { instances, release, state } = stubHeld();
    const caller = new AbortController();
    const leaving = read(APPLE, { signal: caller.signal });
    const staying = read(APPLE);
    await reached(instances);
    caller.abort(new Error('client left'));
    await expect(leaving).rejects.toThrow('client left');
    expect(state.cancelled).toBe(false);
    release();
    expect(facts(await staying).facts.length).toBeGreaterThan(50);
    expect(instances()).toBe(1);
  });

  it('stop the read when the last of them leaves, and the next call starts its own', async () => {
    const { instances, routes, state } = stubHeld();
    const callers = [new AbortController(), new AbortController()];
    const calls = callers.map(({ signal }) => read(APPLE, { signal }));
    await reached(instances);
    for (const caller of callers) caller.abort(new Error('client left'));
    for (const call of calls) await expect(call).rejects.toThrow('client left');
    routes.set(archiveUrl(APPLE, INSTANCE), fixtureText(APPLE, INSTANCE));
    expect(facts(await read(APPLE)).facts.length).toBeGreaterThan(50);
    expect(state.cancelled).toBe(true);
    expect(instances()).toBe(2);
  });

  it('sends nothing for a call already cancelled', async () => {
    const { instances } = stubHeld();
    await expect(read(APPLE, { signal: AbortSignal.abort(new Error('gone')) })).rejects.toThrow(
      'gone',
    );
    expect(instances()).toBe(0);
  });
});

describe('a filing SEC is slow to send', () => {
  it("fails for a retry inside a client's limit, and the retry finds it read", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bytes = new TextEncoder().encode(fixtureText(APPLE, INSTANCE));
    const step = Math.ceil(bytes.length / 7);
    const { requested, routes } = stubFilings([APPLE_FILING]);
    // Seven pieces, ten seconds apart: never a stall, and seventy seconds in all.
    routes.set(archiveUrl(APPLE, INSTANCE), () => {
      let at = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 10_000));
            controller.enqueue(bytes.subarray(at, at + step));
            at += step;
            if (at >= bytes.length) controller.close();
          },
        }),
      );
    });
    const elapse = async (ms: number) => {
      for (let at = 0; at < ms; at += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        await turns();
      }
    };
    const started = Date.now();
    const call = read(APPLE).then(
      () => 'answered',
      (error) => ({ at: Date.now() - started, data: error.data }),
    );
    await elapse(FACTS_WAIT_MS + 1_000);
    const failed = await call;
    expect(failed).toMatchObject({ data: { reason: 'sec_unreachable', retryable: true } });
    expect((failed as { at: number }).at).toBeLessThan(50_000);

    const retry = read(APPLE);
    await elapse(35_000);
    expect(facts(await retry).facts.length).toBeGreaterThan(50);
    expect(requested.filter((file) => file === INSTANCE)).toHaveLength(1);
  });
});
