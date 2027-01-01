/**
 * @fileoverview How `secedgar_get_financials` reads a concept's tags: every tag's
 * companyconcept request goes out before any answer is awaited, the series is built in
 * tag order whatever order SEC answers in, and a failed read fails the call with the
 * first failure in tag order once every read has settled. A concept's related tags
 * (#258) are read beside its own, one best-effort attempt each, as side reads that
 * yield their pacer slots to primary reads (#283). Driven through
 * `runToolContract` over the real `EdgarApiService`, with fake timers and
 * `globalThis.fetch` stubbed.
 * @module tests/mcp-server/tools/definitions/get-financials.concept-reads
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    userAgent: 'test test@example.com',
    rateLimitRps: 10,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
    mirrorFallbackLive: true,
  }),
}));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: () => undefined,
}));

import { ANNUAL_REPORT_GRACE_MS } from '@/mcp-server/tools/annual-report-reads.js';
import { getFinancialsTool } from '@/mcp-server/tools/definitions/get-financials.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService, initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import type {
  CompanyConceptResponse,
  CompanyConceptUnit,
  CompanyFactsResponse,
  SubmissionsResponse,
} from '@/services/edgar/types.js';
import { bag, blockText, wireError } from '../../../support/assertions.js';
import { feed } from '../../../support/submissions-feed.js';

/** The `revenue` concept's us-gaap tags, in the catalog's priority order. */
const TAGS = [
  'RevenueFromContractWithCustomerExcludingAssessedTax',
  'Revenues',
  'RevenueFromContractWithCustomerIncludingAssessedTax',
  'SalesRevenueNet',
  'SalesRevenueGoodsNet',
] as const;
type Tag = (typeof TAGS)[number];

const CIK = '0000000001';
const conceptPath = (tag: Tag) => `/api/xbrl/companyconcept/CIK${CIK}/us-gaap/${tag}.json`;
const conceptUrl = (tag: Tag) => `https://data.sec.gov${conceptPath(tag)}`;

/** One annual fact per fiscal year the tag reports, its value naming the tag. */
function concept(tag: Tag, years: number[]): CompanyConceptResponse {
  return {
    cik: 1,
    entityName: 'AAA INC',
    label: tag,
    tag,
    taxonomy: 'us-gaap',
    units: {
      USD: years.map((fy) => ({
        accn: `${CIK}-${fy + 1}-000001`,
        end: `${fy}-12-31`,
        filed: `${fy + 1}-02-01`,
        form: '10-K',
        fp: 'FY',
        fy,
        frame: `CY${fy}`,
        val: (TAGS.indexOf(tag) + 1) * 1_000_000 + fy,
      })),
    },
  };
}

/** How SEC answers one tag's companyconcept read: its facts for `years`, or an HTTP status. */
type ConceptAnswer = { delayMs: number; years?: number[]; status?: number };

/**
 * Stub SEC: the ticker files answer at once, and each tag's companyconcept read answers
 * per `answers` (a 404 for a tag without an entry, as SEC answers an unreported tag).
 * Records primary revenue requests as `sent <tag>` and their answers as `answered <tag>`.
 */
function stubSec(answers: Partial<Record<Tag, ConceptAnswer>>) {
  const events: string[] = [];
  let pending = 0;
  const byPath = new Map(TAGS.map((tag) => [conceptPath(tag), tag]));
  vi.stubGlobal('fetch', (input: string) => {
    const url = new URL(input);
    if (url.pathname === '/files/company_tickers.json') {
      return Promise.resolve(Response.json({ 0: { cik_str: 1, ticker: 'AAA', title: 'AAA INC' } }));
    }
    if (url.pathname === '/files/company_tickers_mf.json') {
      return Promise.resolve(
        Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] }),
      );
    }
    if (url.pathname.endsWith('/RevenuesNetOfInterestExpense.json'))
      return Promise.resolve(new Response('', { status: 404 }));
    const tag = byPath.get(url.pathname);
    if (!tag) return Promise.reject(new Error(`unrouted fetch: ${input}`));
    const answer = answers[tag] ?? { delayMs: 0, status: 404 };
    events.push(`sent ${tag}`);
    pending++;
    return new Promise<Response>((resolve) => {
      setTimeout(() => {
        pending--;
        events.push(`answered ${tag}`);
        resolve(
          answer.status === undefined
            ? Response.json(concept(tag, answer.years ?? []))
            : new Response(`status ${answer.status}`, { status: answer.status }),
        );
      }, answer.delayMs);
    });
  });
  return { events, pending: () => pending };
}

/** Run the tool to completion, the clock advanced far enough for every stubbed answer. */
async function getRevenue() {
  const call = runToolContract(getFinancialsTool, { company: 'AAA', concept: 'revenue' });
  await vi.advanceTimersByTimeAsync(30_000);
  return call;
}

describe('getFinancialsTool — companyconcept reads', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    initEdgarApiService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends every tag’s companyconcept request before the first one answers', async () => {
    const sec = stubSec(
      Object.fromEntries(TAGS.map((tag) => [tag, { delayMs: 2_000, years: [2024] }])),
    );

    const result = await getRevenue();

    expect(result.isError).toBeFalsy();
    expect(sec.events.slice(0, TAGS.length)).toEqual(TAGS.map((tag) => `sent ${tag}`));
    expect(sec.events.slice(TAGS.length)).toEqual(TAGS.map((tag) => `answered ${tag}`));
  });

  it('builds the same series whichever order SEC answers in', async () => {
    // The preferred tag holds 2023-2024, `Revenues` 2021-2024, a deprecated tag 2019-2020.
    const run = (delays: [number, number, number]) => {
      stubSec({
        RevenueFromContractWithCustomerExcludingAssessedTax: {
          delayMs: delays[0],
          years: [2023, 2024],
        },
        Revenues: { delayMs: delays[1], years: [2021, 2022, 2023, 2024] },
        SalesRevenueNet: { delayMs: delays[2], years: [2019, 2020] },
      });
      return getRevenue();
    };

    const inTagOrder = await run([100, 900, 1_700]);
    const reversed = await run([1_700, 900, 100]);

    const structured = inTagOrder.structuredContent as {
      data: Array<{ period: string; value: number; tag: string }>;
    };
    expect(structured.data.map((v) => `${v.period} ${v.value} ${v.tag}`)).toEqual([
      'CY2024 1002024 RevenueFromContractWithCustomerExcludingAssessedTax',
      'CY2023 1002023 RevenueFromContractWithCustomerExcludingAssessedTax',
      'CY2022 2002022 Revenues',
      'CY2021 2002021 Revenues',
      'CY2020 4002020 SalesRevenueNet',
      'CY2019 4002019 SalesRevenueNet',
    ]);
    expect(reversed.structuredContent).toEqual(inTagOrder.structuredContent);
    expect(reversed.content).toEqual(inTagOrder.content);
  });

  it('fails with the first failed read in tag order, once every read has settled', async () => {
    // SalesRevenueNet fails first; Revenues, earlier in tag order, fails later; the two
    // tags without an entry answer 404 last.
    const sec = stubSec({
      RevenueFromContractWithCustomerExcludingAssessedTax: { delayMs: 3_000, years: [2024] },
      Revenues: { delayMs: 2_000, status: 403 },
      RevenueFromContractWithCustomerIncludingAssessedTax: { delayMs: 4_000, status: 404 },
      SalesRevenueNet: { delayMs: 1_000, status: 403 },
      SalesRevenueGoodsNet: { delayMs: 4_000, status: 404 },
    });
    const call = runToolContract(getFinancialsTool, { company: 'AAA', concept: 'revenue' }).then(
      (result) => {
        sec.events.push('call settled');
        return result;
      },
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await call;

    expect(wireError(result)).toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
      data: { status: 403, url: conceptUrl('Revenues') },
    });
    expect(sec.events).toEqual([
      ...TAGS.map((tag) => `sent ${tag}`),
      'answered SalesRevenueNet',
      'answered Revenues',
      'answered RevenueFromContractWithCustomerExcludingAssessedTax',
      'answered RevenueFromContractWithCustomerIncludingAssessedTax',
      'answered SalesRevenueGoodsNet',
      'call settled',
    ]);
    expect(sec.pending()).toBe(0);
  });
});

/** One fact: its frame (empty for none), start (absent for an instant), end, value, and form. */
type Fact = [frame: string, start: string | undefined, end: string, val: number, form: string];

function served([frame, start, end, val, form]: Fact): CompanyConceptUnit {
  return {
    accn: `${CIK}-${frame || end}`,
    ...(start ? { start } : {}),
    end,
    filed: end,
    form,
    fp: form === '10-K' ? 'FY' : 'Q3',
    fy: Number(end.slice(0, 4)),
    ...(frame ? { frame } : {}),
    val,
  };
}

/** How SEC answers one read: facts, an HTTP status, or never — until the request is aborted. */
type Answer = Fact[] | number | 'stall';

/** A request that never answers until it is aborted, then rejects with the abort reason. */
function stall(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });
}

/**
 * Stub SEC for one filer: each `taxonomy/tag` companyconcept read answers per
 * `concepts` (404 when absent), companyfacts with `facts` (404 when absent), and the
 * submissions feed with `submissions` (one listing no filing by default). Records every
 * companyconcept, companyfacts, and submissions request in `sent`, in order.
 */
function stubFiler(
  concepts: Record<string, Answer>,
  facts?: CompanyFactsResponse | 'stall',
  submissions: SubmissionsResponse = feed([]),
) {
  const sent: string[] = [];
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === '/files/company_tickers.json') {
      return Promise.resolve(Response.json({ 0: { cik_str: 1, ticker: 'AAA', title: 'AAA INC' } }));
    }
    if (url.pathname === '/files/company_tickers_mf.json') {
      return Promise.resolve(
        Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] }),
      );
    }
    if (url.pathname === `/submissions/CIK${CIK}.json`) {
      sent.push('submissions');
      return Promise.resolve(Response.json(submissions));
    }
    if (url.pathname === `/api/xbrl/companyfacts/CIK${CIK}.json`) {
      sent.push('companyfacts');
      if (facts === 'stall') return stall(init);
      return Promise.resolve(facts ? Response.json(facts) : new Response('', { status: 404 }));
    }
    const read = /^\/api\/xbrl\/companyconcept\/CIK\d+\/([\w-]+)\/(\w+)\.json$/.exec(url.pathname);
    if (!read) return Promise.reject(new Error(`unrouted fetch: ${input}`));
    const [, taxonomy, tag] = read as unknown as [string, string, string];
    const key = `${taxonomy}/${tag}`;
    sent.push(key);
    const answer = concepts[key] ?? 404;
    if (answer === 'stall') return stall(init);
    if (typeof answer === 'number') {
      return Promise.resolve(new Response(`status ${answer}`, { status: answer }));
    }
    return Promise.resolve(
      Response.json({
        cik: 1,
        entityName: 'AAA INC',
        label: tag,
        tag,
        taxonomy,
        units: { USD: answer.map(served) },
      } satisfies CompanyConceptResponse),
    );
  });
  return { sent };
}

describe('getFinancialsTool — related-tag reads (#258)', () => {
  /** The pointer's close, naming the period type that reaches the quarter it names. */
  const profitLossTail = (quarter: string) =>
    `ProfitLoss has a different definition and is never substituted for this concept: Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total. Pass "ProfitLoss" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it (period_type "quarterly" reaches ${quarter}).`;

  /** Broadcom's shape: net income under NetIncomeLoss through FY2024, under ProfitLoss since. */
  const AVGO_NET_INCOME: Fact[] = [
    ['CY2024', '2023-10-30', '2024-11-03', 5_895, '10-K'],
    ['CY2023', '2022-10-31', '2023-10-29', 14_082, '10-K'],
  ];
  const AVGO_PROFIT_LOSS: Fact[] = [
    ['CY2026Q2', '2026-02-02', '2026-05-03', 4_965, '10-Q'],
    ['CY2025', '2024-11-04', '2025-11-02', 23_126, '10-K'],
    ...AVGO_NET_INCOME,
  ];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    initEdgarApiService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Run one call to completion, the clock advanced past every stubbed answer and deadline. */
  async function run(
    concept: string,
    taxonomy?: 'us-gaap' | 'ifrs-full' | 'dei',
    period_type?: 'quarterly',
  ) {
    const call = runToolContract(getFinancialsTool, {
      company: 'AAA',
      concept,
      ...(taxonomy ? { taxonomy } : {}),
      ...(period_type ? { period_type } : {}),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    return call;
  }

  /** The same filer read through the raw tag, which has no related tag: the answer before #258. */
  async function baseline(concept: string, concepts: Record<string, Answer>) {
    const { sent } = stubFiler(concepts);
    const result = await run(concept);
    expect(sent).toEqual([`us-gaap/${concept}`]);
    return result;
  }

  it('names ProfitLoss in place of the staleness caveat when net income stops before it', async () => {
    const before = await baseline('NetIncomeLoss', { 'us-gaap/NetIncomeLoss': AVGO_NET_INCOME });
    const beforeCaveats = (before.structuredContent as { caveats: string[] }).caveats;
    expect(beforeCaveats).toHaveLength(1);
    expect(beforeCaveats[0]).toContain('secedgar_search_concepts');

    const { sent } = stubFiler({
      'us-gaap/NetIncomeLoss': AVGO_NET_INCOME,
      'us-gaap/ProfitLoss': AVGO_PROFIT_LOSS,
    });
    const result = await run('net_income');

    const pointer = `This series ends at CY2024 (period ending 2024-11-03), but this filer reports ProfitLoss through CY2026Q2 (period ending 2026-05-03). ${profitLossTail('CY2026Q2')}`;
    expect(sent).toEqual(['us-gaap/NetIncomeLoss', 'us-gaap/ProfitLoss']);
    expect(result.structuredContent).toEqual({
      ...(before.structuredContent as object),
      caveats: [pointer],
    });
    expect(blockText(result.content)).toBe(
      blockText(before.content).replace(
        `\nCaveat: ${escapeMarkdownInline(beforeCaveats[0] ?? '')}`,
        `\nCaveat: ${escapeMarkdownInline(pointer)}`,
      ),
    );
  });

  it.each([
    ['never answers', 'stall'],
    ['answers 404', 404],
    ['answers 503', 503],
  ] as const)(
    'leaves the answer as before when the ProfitLoss read %s, sending it once',
    async (_, answer) => {
      const before = await baseline('NetIncomeLoss', { 'us-gaap/NetIncomeLoss': AVGO_NET_INCOME });

      const { sent } = stubFiler({
        'us-gaap/NetIncomeLoss': AVGO_NET_INCOME,
        'us-gaap/ProfitLoss': answer,
      });
      const result = await run('net_income');

      expect(sent).toEqual(['us-gaap/NetIncomeLoss', 'us-gaap/ProfitLoss']);
      expect(result.structuredContent).toEqual(before.structuredContent);
      expect(result.content).toEqual(before.content);
    },
  );

  it('sends the ProfitLoss read as a side read: another call’s read asked after it starts first (#283)', async () => {
    const { sent } = stubFiler({
      'us-gaap/NetIncomeLoss': AVGO_NET_INCOME,
      'us-gaap/ProfitLoss': AVGO_PROFIT_LOSS,
    });
    const call = runToolContract(getFinancialsTool, { company: 'AAA', concept: 'net_income' });
    // The two ticker files took the 0 and 100 ms slots; both concept reads have been asked,
    // and NetIncomeLoss waits in the pacer for 200.
    await vi.advanceTimersByTimeAsync(150);
    expect(sent).toEqual([]);
    const other = getEdgarApiService().tryGetCompanyConcept(
      CIK,
      'us-gaap',
      'Assets',
      new CallScope(new AbortController().signal),
    );
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sent).toEqual(['us-gaap/NetIncomeLoss', 'us-gaap/Assets', 'us-gaap/ProfitLoss']);
    expect(await other).toBeNull();
    expect((await call).structuredContent).toMatchObject({
      caveats: [
        `This series ends at CY2024 (period ending 2024-11-03), but this filer reports ProfitLoss through CY2026Q2 (period ending 2026-05-03). ${profitLossTail('CY2026Q2')}`,
      ],
    });
  });

  it('stops waiting on a ProfitLoss read that never answers at its 3 s deadline, not the 15 s header timeout', async () => {
    const before = await baseline('NetIncomeLoss', { 'us-gaap/NetIncomeLoss': AVGO_NET_INCOME });
    stubFiler({ 'us-gaap/NetIncomeLoss': AVGO_NET_INCOME, 'us-gaap/ProfitLoss': 'stall' });

    let settled = false;
    const call = runToolContract(getFinancialsTool, { company: 'AAA', concept: 'net_income' });
    void call.finally(() => {
      settled = true;
    });
    // The deadline starts with the read, so nothing settles before 3 s of clock.
    await vi.advanceTimersByTimeAsync(2_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(settled).toBe(true);
    expect((await call).structuredContent).toEqual(before.structuredContent);
  });

  it('rejects with the caller’s cancel when it lands while the ProfitLoss read is still out', async () => {
    // The handler itself, not runToolContract, which settles any call on a fired signal
    // as RequestCancelled whether the handler rejects or returns.
    const { sent } = stubFiler({
      'us-gaap/NetIncomeLoss': AVGO_NET_INCOME,
      'us-gaap/ProfitLoss': 'stall',
    });
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal, errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAA', concept: 'net_income' });
    const settled = Promise.resolve(getFinancialsTool.handler(input, ctx)).then(
      () => 'returned',
      (reason: unknown) => reason,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual(['us-gaap/NetIncomeLoss', 'us-gaap/ProfitLoss']);
    controller.abort('client cancelled');
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await settled).toBe('client cancelled');
  });

  it('reads a filer whose own tag reaches ProfitLoss’s newest period exactly as before', async () => {
    // Conagra's shape: both tags through the same quarter.
    const current: Fact[] = [
      ['CY2026Q3', '2026-06-01', '2026-08-31', 160, '10-Q'],
      ['CY2025', '2024-05-27', '2025-05-25', 1_150, '10-K'],
    ];
    const before = await baseline('NetIncomeLoss', { 'us-gaap/NetIncomeLoss': current });

    stubFiler({ 'us-gaap/NetIncomeLoss': current, 'us-gaap/ProfitLoss': current });
    const result = await run('net_income');

    expect(result.structuredContent).toEqual(before.structuredContent);
    expect(result.content).toEqual(before.content);
  });

  it('names the NCI-inclusive equity tag beside a StockholdersEquity series that stopped', async () => {
    // Illinois Tool Works' shape: StockholdersEquity last tagged in 2009.
    const parentOnly: Fact[] = [['CY2009Q3I', undefined, '2009-09-30', 8_240, '10-Q']];
    const withNci: Fact[] = [['CY2026Q3I', undefined, '2026-09-30', 3_200, '10-Q'], ...parentOnly];
    const tag = 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest';
    const before = await baseline('StockholdersEquity', {
      'us-gaap/StockholdersEquity': parentOnly,
    });

    stubFiler({ 'us-gaap/StockholdersEquity': parentOnly, [`us-gaap/${tag}`]: withNci });
    const result = await run('equity');

    const structured = result.structuredContent as { caveats: string[]; data: unknown };
    expect(structured.data).toEqual((before.structuredContent as { data: unknown }).data);
    expect(structured.caveats).toEqual([
      `This series ends at CY2009Q3I (period ending 2009-09-30), but this filer reports ${tag} through CY2026Q3I (period ending 2026-09-30). ${tag} has a different definition and is never substituted for this concept: Total equity including noncontrolling interests; the primary line for filers with material minority interests. Pass "${tag}" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it.`,
    ]);
  });

  describe('no_concept_data (Illinois Tool Works’ shape: ProfitLoss only)', () => {
    const ITW_PROFIT_LOSS: Fact[] = [
      ['CY2026Q3', '2026-07-01', '2026-09-30', 905, '10-Q'],
      ['CY2024', '2024-01-01', '2024-12-31', 3_488, '10-K'],
    ];
    const factsWith = (
      namespaces: Record<string, Record<string, Fact[]>>,
    ): CompanyFactsResponse => ({
      facts: Object.fromEntries(
        Object.entries(namespaces).map(([ns, tags]) => [
          ns,
          Object.fromEntries(
            Object.entries(tags).map(([tag, facts]) => [
              tag,
              { label: tag, units: { USD: facts.map(served) } },
            ]),
          ),
        ]),
      ),
    });
    const POINTER = `None of this concept’s tags carries a standard-period value for this filer, but it reports ProfitLoss through CY2026Q3 (period ending 2026-09-30). ${profitLossTail('CY2026Q3')}`;

    const hintOf = (result: Awaited<ReturnType<typeof run>>) => {
      const error = wireError(result);
      expect(error.data.reason).toBe('no_concept_data');
      return String(bag(error.data.recovery).hint);
    };

    it('names ProfitLoss and its newest period in the hint, on both surfaces', async () => {
      stubFiler(
        { 'us-gaap/ProfitLoss': ITW_PROFIT_LOSS },
        factsWith({ 'us-gaap': { ProfitLoss: ITW_PROFIT_LOSS } }),
      );
      const result = await run('net_income');

      const hint = hintOf(result);
      expect(hint).toBe(
        `${POINTER} This filer reports under: us-gaap (1 tags). Try a raw XBRL tag from one of these namespaces, or switch taxonomy to match.`,
      );
      expect(blockText(result.content)).toContain(escapeMarkdownInline(POINTER));
    });

    it('words the pointer from companyfacts when the ProfitLoss read failed', async () => {
      stubFiler(
        { 'us-gaap/ProfitLoss': 503 },
        factsWith({ 'us-gaap': { ProfitLoss: ITW_PROFIT_LOSS } }),
      );

      expect(hintOf(await run('net_income')).startsWith(POINTER)).toBe(true);
    });

    it('leads with a taxonomy retry, then the pointer', async () => {
      stubFiler(
        { 'us-gaap/ProfitLoss': ITW_PROFIT_LOSS },
        factsWith({
          'us-gaap': { ProfitLoss: ITW_PROFIT_LOSS },
          'ifrs-full': { ProfitLoss: ITW_PROFIT_LOSS },
        }),
      );

      expect(hintOf(await run('net_income'))).toBe(
        `Retry with taxonomy: "ifrs-full" — net_income resolves there to ProfitLoss. ${POINTER} This filer reports under: us-gaap (1 tags); ifrs-full (1 tags). Try a raw XBRL tag from one of these namespaces, or switch taxonomy to match.`,
      );
    });

    it.each(['ifrs-full', 'dei'] as const)(
      'under %s reads and names no related tag',
      async (taxonomy) => {
        const { sent } = stubFiler({}, factsWith({ 'us-gaap': { ProfitLoss: ITW_PROFIT_LOSS } }));

        const hint = hintOf(await run('net_income', taxonomy));

        expect(sent).not.toContain('us-gaap/ProfitLoss');
        expect(hint).toBe(
          'This filer reports under: us-gaap (1 tags). Try a raw XBRL tag from one of these namespaces, or switch taxonomy to match.',
        );
      },
    );
  });

  it('names ProfitLoss as the no_frame_data recovery when net income carries no framed value', async () => {
    stubFiler({
      'us-gaap/NetIncomeLoss': [['', '2023-10-30', '2024-11-03', 5_895, '10-K']],
      'us-gaap/ProfitLoss': AVGO_PROFIT_LOSS,
    });

    const error = wireError(await run('net_income'));

    expect(error.data.reason).toBe('no_frame_data');
    expect(bag(error.data.recovery).hint).toBe(
      `None of this concept’s tags carries a standard-period value for this filer, but it reports ProfitLoss through CY2026Q2 (period ending 2026-05-03). ${profitLossTail('CY2026Q2')}`,
    );
  });

  describe('a notes_payable total that stops while its parts continue (#319)', () => {
    const TOTAL: Fact[] = [
      ['CY2022Q4I', undefined, '2022-12-31', 900, '10-K'],
      ['CY2022Q3I', undefined, '2022-09-30', 880, '10-Q'],
    ];
    const LONG_TERM: Fact[] = [['CY2026Q2I', undefined, '2026-06-30', 700, '10-Q'], ...TOTAL];
    const CURRENT: Fact[] = [['CY2026Q3I', undefined, '2026-09-30', 150, '10-Q'], ...TOTAL];
    const READS = [
      'us-gaap/NotesPayable',
      'us-gaap/LongTermNotesPayable',
      'us-gaap/NotesPayableCurrent',
    ];

    it('names both parts and their sum from the reads beside its own, on both surfaces', async () => {
      const { sent } = stubFiler({
        'us-gaap/NotesPayable': TOTAL,
        'us-gaap/LongTermNotesPayable': LONG_TERM,
        'us-gaap/NotesPayableCurrent': CURRENT,
      });
      const result = await run('notes_payable', undefined, 'quarterly');

      const pointer =
        'This series ends at CY2022Q4I (period ending 2022-12-31), but this filer reports LongTermNotesPayable through CY2026Q2I (period ending 2026-06-30) and NotesPayableCurrent through CY2026Q3I (period ending 2026-09-30). Each has a different definition, and none is substituted for this concept. LongTermNotesPayable: Noncurrent notes payable only — excludes current maturities. NotesPayableCurrent: Current notes payable only — excludes noncurrent maturities. The combined amount is their sum at a period end both report, unless both carry the same value there: some filers tag one balance under both. Pass "LongTermNotesPayable" or "NotesPayableCurrent" as concept to secedgar_get_financials, or both in concepts to secedgar_compare_companies, to read them.';
      expect(sent).toEqual(READS);
      const structured = result.structuredContent as { caveats: string[]; data: unknown[] };
      expect(structured.caveats).toEqual([pointer]);
      expect(structured.data).toHaveLength(2);
      expect(blockText(result.content)).toContain(`\nCaveat: ${escapeMarkdownInline(pointer)}`);
    });

    it('says the other part is unknown when its read failed, never that the one named is all there is', async () => {
      const { sent } = stubFiler({
        'us-gaap/NotesPayable': TOTAL,
        'us-gaap/LongTermNotesPayable': 503,
        'us-gaap/NotesPayableCurrent': CURRENT,
      });
      const result = await run('notes_payable', undefined, 'quarterly');

      expect(sent).toEqual(READS);
      expect((result.structuredContent as { caveats: string[] }).caveats).toEqual([
        'This series ends at CY2022Q4I (period ending 2022-12-31), but this filer reports NotesPayableCurrent through CY2026Q3I (period ending 2026-09-30). NotesPayableCurrent has a different definition and is never substituted for this concept: Current notes payable only — excludes noncurrent maturities. Pass "NotesPayableCurrent" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it.',
        'Reading LongTermNotesPayable, another related tag of this concept, failed, so whether this filer reports it too is unknown. Retry to check.',
      ]);
    });

    it('says so in the error hint too, when neither the total nor companyfacts answers', async () => {
      stubFiler({ 'us-gaap/LongTermNotesPayable': 503, 'us-gaap/NotesPayableCurrent': CURRENT });
      const error = wireError(await run('notes_payable'));

      expect(error.data.reason).toBe('no_concept_data');
      expect(bag(error.data.recovery).hint).toBe(
        'None of this concept’s tags carries a standard-period value for this filer, but it reports NotesPayableCurrent through CY2026Q3I (period ending 2026-09-30). NotesPayableCurrent has a different definition and is never substituted for this concept: Current notes payable only — excludes noncurrent maturities. Pass "NotesPayableCurrent" as concept to secedgar_get_financials, or in concepts to secedgar_compare_companies, to read it. Reading LongTermNotesPayable, another related tag of this concept, failed, so whether this filer reports it too is unknown. Retry to check. This company may use a different tag or taxonomy. Try \'ifrs-full\' for foreign filers.',
      );
    });

    it('names one part, with no sum and no doubt, when the filer does not report the other (404)', async () => {
      stubFiler({ 'us-gaap/NotesPayable': TOTAL, 'us-gaap/NotesPayableCurrent': CURRENT });
      const result = await run('notes_payable', undefined, 'quarterly');

      const { caveats } = result.structuredContent as { caveats: string[] };
      expect(caveats).toHaveLength(1);
      expect(caveats[0]).toContain('reports NotesPayableCurrent through CY2026Q3I');
      expect(caveats[0]).not.toContain('LongTermNotesPayable');
      expect(caveats[0]).not.toContain('sum');
    });
  });
});

describe('getFinancialsTool — annual report missing from SEC’s XBRL data (#269)', () => {
  const REPORT = '0000000001-26-000010';
  /** TSMC's shape: ifrs-full Revenue through CY2024, its 20-F for 2025 absent from SEC's data. */
  const REVENUE: Fact[] = [
    ['CY2024', '2024-01-01', '2024-12-31', 2_894, '20-F'],
    ['CY2023', '2023-01-01', '2023-12-31', 2_161, '20-F'],
  ];
  const FACTS: CompanyFactsResponse = {
    facts: { 'ifrs-full': { Revenue: { label: 'Revenue', units: { USD: REVENUE.map(served) } } } },
  };
  const FEED = feed([
    ['20-F', '2026-04-16', '2025-12-31', REPORT, 1],
    ['20-F', '2025-04-17', '2024-12-31', `${CIK}-CY2024`, 1],
  ]);
  const REPORT_CAVEAT = `SEC's XBRL data holds none of the statement facts of this filer's newest annual report, the 20-F for the period ending 2025-12-31, filed 2026-04-16 (accession ${REPORT}), so the newest values here come from earlier filings. Read that 20-F's statements with secedgar_get_filing.`;
  const IFRS_TAGS = ['ifrs-full/Revenue', 'ifrs-full/RevenueFromContractsWithCustomers'];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    initEdgarApiService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const call = () =>
    runToolContract(getFinancialsTool, {
      company: 'AAA',
      concept: 'revenue',
      taxonomy: 'ifrs-full',
    });

  /**
   * The answer before #269: the same filer with a feed listing no annual report. A fresh
   * service follows, so the feed it cached is not what the next call reads.
   */
  async function baseline() {
    stubFiler({ 'ifrs-full/Revenue': REVENUE }, FACTS);
    const result = call();
    await vi.advanceTimersByTimeAsync(30_000);
    initEdgarApiService();
    return result;
  }

  it('reads the concept’s tags, then the feed, then companyfacts, and names the report', async () => {
    const before = await baseline();

    const { sent } = stubFiler({ 'ifrs-full/Revenue': REVENUE }, FACTS, FEED);
    const pending = call();
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;

    expect(sent).toEqual([...IFRS_TAGS, 'submissions', 'companyfacts']);
    expect(result.structuredContent).toEqual({
      ...(before.structuredContent as object),
      caveats: [REPORT_CAVEAT],
    });
    expect(
      blockText(result.content).replace(`\n\nCaveat: ${escapeMarkdownInline(REPORT_CAVEAT)}`, ''),
    ).toBe(blockText(before.content));
  });

  it('stops waiting on a companyfacts read that never answers at the reads’ deadline, not the 15 s header timeout', async () => {
    const before = await baseline();
    const { sent } = stubFiler({ 'ifrs-full/Revenue': REVENUE }, 'stall', FEED);

    let settled = false;
    const pending = call();
    void pending.finally(() => {
      settled = true;
    });
    // The deadline is armed once the concept reads settle, a few pacer gaps in: 3 s of grace
    // plus a gap for the feed read and one for companyfacts.
    await vi.advanceTimersByTimeAsync(ANNUAL_REPORT_GRACE_MS);
    expect(sent).toEqual([...IFRS_TAGS, 'submissions', 'companyfacts']);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(true);
    expect((await pending).structuredContent).toEqual(before.structuredContent);
  });
});

describe('getFinancialsTool — revenue comparisons and no submissions side-read for #301', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    initEdgarApiService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(['Excluding', 'Including'])(
    'checks both bank components when %s is the only ASC 606 tag (#410)',
    async (variant) => {
      const year = (v: number): Fact[] => [['CY2025', '2025-01-01', '2025-12-31', v, '10-K']];
      const { sent } = stubFiler({
        [`us-gaap/RevenueFromContractWithCustomer${variant}AssessedTax`]: year(1657),
        'us-gaap/NoninterestIncome': year(2742),
        'us-gaap/InterestIncomeExpenseNet': year(6948),
      });
      const result = await getRevenue();
      const out = getFinancialsTool.output.parse(result.structuredContent);
      expect(out.data[0]?.value).toBe(1657);
      expect(out.caveats).toEqual([expect.stringContaining('9,690 USD')]);
      expect(blockText(result.content)).toContain('InterestIncomeExpenseNet');
      expect(blockText(result.content)).toContain('NoninterestIncome');
      expect(sent).toEqual([
        ...TAGS.map((tag) => `us-gaap/${tag}`),
        'us-gaap/RevenuesNetOfInterestExpense',
        'us-gaap/NoninterestIncome',
        'us-gaap/InterestIncomeExpenseNet',
      ]);
    },
  );

  it.each([
    { answer: 404 },
    { answer: 503 },
    { answer: 'stall' },
    { answer: [['CY2025', '2025-02-01', '2025-12-31', 40, '10-K']] },
  ] satisfies { answer: Answer }[])(
    'avoids net interest on absent, failed or mismatched noninterest data ($answer, #410)',
    async ({ answer }) => {
      const { sent } = stubFiler({
        'us-gaap/RevenueFromContractWithCustomerExcludingAssessedTax': [
          ['CY2025', '2025-01-01', '2025-12-31', 100, '10-K'],
        ],
        'us-gaap/NoninterestIncome': answer,
      });
      const result = await getRevenue();
      expect(getFinancialsTool.output.parse(result.structuredContent).caveats).toBeUndefined();
      expect(sent.at(-1)).toBe('us-gaap/NoninterestIncome');
      expect(sent).toHaveLength(7);
    },
  );

  it.each([
    { tag: 'RevenueFromContractWithCustomerExcludingAssessedTax' },
    { cik: 2 },
    { taxonomy: 'ifrs-full' },
  ])('omits a mismatched comparison fact (%j)', async (identity) => {
    const year: Fact[] = [['CY2025', '2025-01-01', '2025-12-31', 100, '10-K']];
    const { sent } = stubFiler({
      'us-gaap/RevenueFromContractWithCustomerExcludingAssessedTax': year,
      'us-gaap/NoninterestIncome': year,
      'us-gaap/InterestIncomeExpenseNet': year,
    });
    const serve = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const response = await serve(url, init);
      if (!url.endsWith('/NoninterestIncome.json')) return response;
      return Response.json({ ...bag(await response.json()), ...identity });
    });
    const result = await getRevenue();
    const out = getFinancialsTool.output.parse(result.structuredContent);
    expect(out.data[0]?.value).toBe(100);
    expect(out.caveats).toBeUndefined();
    expect(blockText(result.content)).not.toContain('calculated sum');
    expect(sent.at(-1)).toBe('us-gaap/NoninterestIncome');
  });

  it('does not absorb cancellation during the second component read (#410)', async () => {
    const { sent } = stubFiler({
      'us-gaap/RevenueFromContractWithCustomerIncludingAssessedTax': [
        ['CY2025', '2025-01-01', '2025-12-31', 100, '10-K'],
      ],
      'us-gaap/NoninterestIncome': [['CY2025', '2025-01-01', '2025-12-31', 0, '10-K']],
      'us-gaap/InterestIncomeExpenseNet': 'stall',
    });
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal, errors: getFinancialsTool.errors });
    const input = getFinancialsTool.input.parse({ company: 'AAA', concept: 'revenue' });
    const settled = Promise.resolve(getFinancialsTool.handler(input, ctx)).then(
      () => 'returned',
      (reason: unknown) => reason,
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect(sent.at(-1)).toBe('us-gaap/InterestIncomeExpenseNet');
    controller.abort('cancelled comparison');
    await vi.advanceTimersByTimeAsync(30000);
    expect(await settled).toBe('cancelled comparison');
  });

  it('compares YTD income on exact intervals after a raw Revenue miss (#410)', async () => {
    const ytd = (val: number): Fact[] => [['', '2026-01-01', '2026-09-30', val, '10-Q']];
    const { sent } = stubFiler({
      'us-gaap/RevenueFromContractWithCustomerExcludingAssessedTax': ytd(1298),
      'us-gaap/NoninterestIncome': ytd(2172),
      'us-gaap/InterestIncomeExpenseNet': ytd(5337),
    });
    const pending = runToolContract(getFinancialsTool, {
      company: 'AAA',
      concept: 'Revenue',
      period_type: 'ytd',
    });
    await vi.advanceTimersByTimeAsync(30000);
    const r = await pending;
    const out = getFinancialsTool.output.parse(r.structuredContent);
    expect(out.caveats).toContainEqual(expect.stringContaining('7,509 USD'));
    expect(blockText(r.content)).toContain('2026-01-01/2026-09-30');
    expect(sent).toHaveLength(9);
  });

  it('points a missing revenue series at the bank tag in recovery and text (#410)', async () => {
    const netRevenue: Fact[] = [['CY2025', '2025-01-01', '2025-12-31', 58283, '10-K']];
    stubFiler(
      { 'us-gaap/RevenuesNetOfInterestExpense': netRevenue },
      {
        facts: {
          'us-gaap': { RevenuesNetOfInterestExpense: { units: { USD: netRevenue.map(served) } } },
        },
      },
    );
    const result = await getRevenue();
    expect(wireError(result)).toMatchObject({
      data: {
        reason: 'no_concept_data',
        recovery: { hint: expect.stringContaining('RevenuesNetOfInterestExpense') },
      },
    });
    expect(blockText(result.content)).toContain('RevenuesNetOfInterestExpense');
  });

  it('uses the net revenue alternative without requesting components (#410)', async () => {
    const { sent } = stubFiler({
      'us-gaap/RevenueFromContractWithCustomerExcludingAssessedTax': [
        ['CY2025', '2025-01-01', '2025-12-31', 41304, '10-K'],
      ],
      'us-gaap/RevenuesNetOfInterestExpense': [
        ['CY2025', '2025-01-01', '2025-12-31', 72229, '10-K'],
      ],
    });
    const r = await getRevenue();
    expect(sent).toHaveLength(6);
    expect(getFinancialsTool.output.parse(r.structuredContent).caveats).toContainEqual(
      expect.stringContaining('72,229 USD'),
    );
    expect(blockText(r.content)).toContain('RevenuesNetOfInterestExpense');
  });

  it('uses no bank component reads after a Revenues warning (#290, #410)', async () => {
    const { sent } = stubFiler({
      'us-gaap/RevenueFromContractWithCustomerExcludingAssessedTax': [
        ['CY2025', '2025-01-01', '2025-12-31', 2_436_000_000, '10-K'],
      ],
      'us-gaap/Revenues': [['CY2025', '2025-01-01', '2025-12-31', 77_084_000_000, '10-K']],
    });

    const pending = runToolContract(getFinancialsTool, { company: 'AAA', concept: 'revenue' });
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(sent).toEqual([
      ...TAGS.map((tag) => `us-gaap/${tag}`),
      'us-gaap/RevenuesNetOfInterestExpense',
    ]);
    expect(output.data[0]?.value).toBe(2_436_000_000);
    expect(output.caveats).toHaveLength(1);
    expect(output.caveats?.[0]).toContain('77,084,000,000 USD');
    expect(output.caveats?.[0]).toContain('2,436,000,000 USD');
    expect(output.caveats?.[0]).toContain('"Revenues"');
  });

  it('resolves shares_outstanding under ifrs-full directly to dei without a submissions side-read (#301)', async () => {
    const { sent } = stubFiler(
      {
        'dei/EntityCommonStockSharesOutstanding': [
          ['CY2026Q1I', undefined, '2026-02-20', 1_166_000_000, '20-F'],
        ],
      },
      undefined,
      feed([['20-F', '2026-02-25', '2025-12-31', `${CIK}-26-000010`, 1]]),
    );

    const pending = runToolContract(getFinancialsTool, {
      company: 'AAA',
      concept: 'shares_outstanding',
      taxonomy: 'ifrs-full',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;
    const output = getFinancialsTool.output.parse(result.structuredContent);

    expect(sent).toEqual(['dei/EntityCommonStockSharesOutstanding']);
    expect(output.concept).toBe('EntityCommonStockSharesOutstanding');
    expect(output.data[0]?.value).toBe(1_166_000_000);
    expect(output.caveats).toBeUndefined();
  });

  it('reads single-word TitleCase Equity raw first (1 request), falls back on miss, and skips duplicate 404 for Assets (#293)', async () => {
    const { sent: rawSent } = stubFiler({
      'ifrs-full/Equity': [['CY2025Q2I', undefined, '2025-06-30', 52_218_000_000, '20-F']],
      'ifrs-full/EquityAttributableToOwnersOfParent': [
        ['CY2025Q2I', undefined, '2025-06-30', 47_665_000_000, '20-F'],
      ],
    });
    const rawPending = runToolContract(getFinancialsTool, {
      company: 'AAA',
      concept: 'Equity',
      taxonomy: 'ifrs-full',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const rawOut = getFinancialsTool.output.parse((await rawPending).structuredContent);
    expect(rawSent.filter((s) => s.startsWith('ifrs-full/'))).toEqual(['ifrs-full/Equity']);
    expect(rawOut.concept).toBe('Equity');
    expect(rawOut.data[0]?.value).toBe(52_218_000_000);

    // Assets 404: 1 concept read + companyfacts no_concept_data probe, never a duplicate Assets read.
    const { sent: assetsSent } = stubFiler({});
    const assetsPending = runToolContract(getFinancialsTool, {
      company: 'AAA',
      concept: 'Assets',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const assetsRes = await assetsPending;
    expect(assetsRes.isError).toBe(true);
    expect(assetsSent.filter((s) => s.startsWith('us-gaap/'))).toEqual(['us-gaap/Assets']);
  });
});
