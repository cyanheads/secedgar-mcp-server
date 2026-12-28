/**
 * @fileoverview `secedgar_get_filing_facts` from its arguments to both surfaces of its result,
 * its errors, and the table it stages, over real filings cut to size. SEC is a stubbed `fetch`;
 * the staged tables are real DuckDB ones.
 * @module tests/mcp-server/tools/definitions/get-filing-facts
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { CanvasRegistry, DataCanvas, DuckdbProvider } from '@cyanheads/mcp-ts-core/canvas';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    datasetTtlSeconds: 3600,
    userAgent: 'test test@example.com',
    rateLimitRps: 1000,
    rateLimitCooldownSeconds: 600,
    tickerCacheTtl: 3600,
  }),
}));
vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: () => undefined }));

import {
  createGetFilingFactsTool,
  getFilingFactsTool,
} from '@/mcp-server/tools/definitions/get-filing-facts.tool.js';
import type { FilingFactsResult } from '@/mcp-server/tools/filing-facts-result.js';
import { getCanvasBridge, initCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { initEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { clearFactsCache, MAX_INSTANCE_BYTES } from '@/services/edgar/filing-facts.js';
import { allText } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';
import {
  ADM,
  APPLE,
  APPLE_FILING,
  APPLE_PROXY,
  archiveUrl,
  BLACKSTONE,
  CITI,
  feedOf,
  feedUrl,
  fixtureText,
  listing,
  stubFilings,
} from '../../../support/xbrl-filings.js';

const REVENUE_TAG = 'RevenueFromContractWithCustomerExcludingAssessedTax';
const FILINGS = [
  APPLE_FILING,
  { filing: APPLE_PROXY, form: 'DEF 14A', filed: '2026-01-08', name: 'Apple Inc.' },
  { filing: ADM, form: '10-K', filed: '2010-08-26', name: 'Archer-Daniels-Midland Co' },
  { filing: CITI, form: '10-K', filed: '2026-02-20', name: 'CITIGROUP INC' },
  { filing: BLACKSTONE, form: '10-K', filed: '2026-03-13', name: 'Blackstone Private Credit Fund' },
];

type Args = Record<string, unknown>;
type Result = FilingFactsResult & {
  cap?: number;
  notice?: string;
  shown?: number;
  truncated?: boolean;
};

async function call(filing: { accession: string; cik: string }, args: Args = {}) {
  const result = await runToolContract(getFilingFactsTool, {
    accession_number: filing.accession,
    cik: filing.cik,
    ...args,
  });
  return { result, text: allText(result) };
}
async function answer(filing: { accession: string; cik: string }, args: Args = {}) {
  const { result, text } = await call(filing, args);
  if (result.isError) throw new Error(text);
  return { out: result.structuredContent as unknown as Result, text };
}
async function refusal(filing: { accession: string; cik: string }, args: Args = {}) {
  const { result, text } = await call(filing, args);
  expect(result.isError).toBe(true);
  const { error } = result.structuredContent as unknown as {
    error: { code: number; data: { reason: string; recovery: { hint: string } }; message: string };
  };
  // Clients that read only content[] still see what went wrong and what to do.
  expect(readCommonMark(text)).toContain(error.data.recovery.hint.slice(0, 60));
  return { ...error, reason: error.data.reason, hint: error.data.recovery.hint };
}

/** One instance of these elements, served for a filing of its own. */
const OWN = { accession: '0000000009-26-000001', cik: '9' };
const xbrl = (body: string) =>
  `<xbrl><context id="y"><period><startDate>2025-01-01</startDate><endDate>2025-12-31</endDate></period></context>
   ${['A', 'B'].map((m) => `<context id="${m}"><entity><segment><explicitMember dimension="us-gaap:StatementBusinessSegmentsAxis">x:${m}Member</explicitMember></segment></entity><period><startDate>2025-01-01</startDate><endDate>2025-12-31</endDate></period></context>`).join('')}
   <unit id="usd"><measure>iso4217:USD</measure></unit>${body}</xbrl>`;
const usd = (tag: string, context: string, value: number) =>
  `<${tag} contextRef="${context}" unitRef="usd" decimals="0">${value}</${tag}>`;
const stubOwn = (body: string, answers: Parameters<typeof stubFilings>[1] = {}) =>
  stubFilings([], {
    [feedUrl(OWN)]: feedOf(OWN, '10-K', '2026-02-01', 'Own & Co'),
    [archiveUrl(OWN, 'index.json')]: listing({ 'own_htm.xml': 500 }),
    [archiveUrl(OWN, 'own_htm.xml')]: xbrl(body),
    ...answers,
  });

beforeEach(() => {
  initEdgarApiService();
  clearFactsCache();
  initCanvasBridge(undefined, { mcpTransportType: 'stdio', mcpAuthMode: 'none' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const segmentAxis = 'us-gaap:StatementBusinessSegmentsAxis';
const marker =
  '<explicitMember dimension="srt:ConsolidationItemsAxis">us-gaap:OperatingSegmentsMember</explicitMember>';
function contextXml(id: string, axis: string, member: string, extra = '') {
  return `<context id="${id}"><entity><segment><explicitMember dimension="${axis}">${member}</explicitMember>${extra}</segment></entity><period><startDate>2025-01-01</startDate><endDate>2025-12-31</endDate></period></context>`;
}
const repeatedSegment =
  contextXml('copy', segmentAxis, 'x:AMember', marker) +
  usd('x:Sales', 'copy', 60) +
  usd('x:Sales', 'B', 30) +
  usd('x:Sales', 'A', 60) +
  usd('x:Sales', 'y', 90);

function stubSharedLabel() {
  const label = (standard: string) => ({
    lang: { en: { role: { label: standard, terseLabel: 'U.S.' } } },
  });
  stubOwn(
    contextXml('us', 'srt:StatementGeographicalAxis', 'country:US') +
      contextXml('plan', 'x:PlanAxis', 'country:US') +
      contextXml('equities', 'x:PlanAxis', 'x:Equities') +
      usd('x:Sales', 'us', 5) +
      usd('x:Sales', 'plan', 6) +
      usd('x:Sales', 'equities', 7),
    {
      [archiveUrl(OWN, 'index.json')]: listing({ 'own_htm.xml': 500, 'MetaLinks.json': 100 }),
      [archiveUrl(OWN, 'MetaLinks.json')]: JSON.stringify({
        instance: {
          'own.htm': {
            tag: {
              country_US: label('UNITED STATES'),
              x_Equities: label('US equities'),
            },
          },
        },
      }),
    },
  );
}

describe('how filing-wide checks appear on each page', () => {
  it('warns when rounding would conceal a whole row', async () => {
    stubOwn(
      ['y', 'A', 'B']
        .map((id) => usd('x:Sales', id, 1_000_000))
        .join('')
        .replaceAll('decimals="0"', 'decimals="-6"'),
    );
    const { out, text } = await answer(OWN);
    expect(out.breakdowns).toMatchObject([{ rows_sum: 2_000_000, result: 'exceeds_total' }]);
    expect(out.notice).toContain('No breakdown');
    expect(readCommonMark(text)).toContain('exceeds_total');
  });

  it('checks the subsegments with or without a segment filter', async () => {
    const axis = 'us-gaap:SubsegmentsConsolidationItemsAxis';
    const member = 'us-gaap:ReportableSubsegmentsMember';
    const side = `<explicitMember dimension="${axis}">${member}</explicitMember>`;
    stubOwn(
      contextXml('all', axis, member) +
        contextXml('a', segmentAxis, 'x:Tanker', side) +
        contextXml('b', segmentAxis, 'x:DryBulk', side) +
        usd('x:Sales', 'all', 22_110_000) +
        usd('x:Sales', 'a', 12_008_000) +
        usd('x:Sales', 'b', 10_102_000) +
        usd('x:Sales', 'y', 22_110_000),
    );
    for (const args of [{}, { axis: 'segment' }]) {
      const { out, text } = await answer(OWN, args);
      expect(out.facts.slice(0, 3).map((r) => r.row_type)).toEqual([
        'subtotal',
        'breakdown',
        'breakdown',
      ]);
      expect(out.breakdowns).toMatchObject([
        { axis: segmentAxis, rows_sum: 22_110_000, result: 'adds_up' },
      ]);
      expect(readCommonMark(text)).toContain('subtotal');
    }
  });

  it('retains the marked copy in document order but sums each segment once', async () => {
    stubOwn(repeatedSegment);
    const { out, text } = await answer(OWN, { limit: 1 });
    expect(out.facts_total).toBe(4);
    expect(out.facts[0]).toMatchObject({ row_type: 'duplicate', value: 60 });
    expect(out.notice).toContain('duplicate');
    expect(readCommonMark(text)).toContain('duplicate');
    expect(out.breakdowns).toMatchObject([{ rows_sum: 90, result: 'adds_up' }]);
    const sorted = await answer(OWN, { axis: 'segment', limit: 1, offset: 2 });
    expect(sorted.out.facts[0]?.row_type).toBe('duplicate');
    expect(sorted.out.facts[0]?.dimensions).toHaveLength(2);
  });

  it('only changes member labels where the axis has a collision', async () => {
    stubSharedLabel();
    const { out, text } = await answer(OWN);
    expect(out.facts.map((row) => row.dimensions[0]?.label)).toEqual([
      'U.S.',
      'UNITED STATES',
      'US equities',
    ]);
    expect(readCommonMark(text)).toContain('U.S.');
  });

  it('combines unreadable labels, missing header and page guidance', async () => {
    stubFilings(FILINGS, {
      [feedUrl(APPLE)]: feedOf(ADM, '8-K', '2010-08-26', 'Apple'),
      [archiveUrl(APPLE, `${APPLE.accession}.hdr.sgml`)]: 503,
      [archiveUrl(APPLE, 'MetaLinks.json')]: '{',
    });
    const { out, text } = await answer(APPLE, { limit: 1 });
    expect(out.form).toBeUndefined();
    expect(out.filing_date).toBeUndefined();
    for (const surface of [out.notice, readCommonMark(text)]) {
      expect(surface).toContain('labels could not be read');
      expect(surface).toContain('filing date');
      expect(surface).toContain('offset 1');
    }
  });
});

describe('figures by segment, product, and region', () => {
  beforeEach(() => stubFilings(FILINGS));

  it("gives Apple's revenue by product, and says it double counts", async () => {
    const { out } = await answer(APPLE, { concept: 'revenue', axis: 'product' });
    expect(out).toMatchObject({
      accession_number: APPLE.accession,
      cik: '0000320193',
      company_name: 'Apple Inc.',
      document: 'aapl-20260926_htm.xml',
      facts_total: 18,
      filing_date: '2026-10-30',
      form: '10-K',
    });
    expect(out.next_offset).toBeUndefined();
    const iphone = out.facts.find(
      ({ dimensions }) => dimensions[0]?.member === 'aapl:IPhoneMember',
    );
    expect(iphone).toEqual({
      taxonomy: 'us-gaap',
      tag: REVENUE_TAG,
      label: 'Net sales',
      value: 254_098_000_000,
      unit: 'USD',
      period_start: '2025-09-28',
      period_end: '2026-09-26',
      row_type: 'breakdown',
      dimensions: [
        { axis: 'srt:ProductOrServiceAxis', member: 'aapl:IPhoneMember', label: 'iPhone' },
      ],
    });
    expect(out.breakdowns[0]).toMatchObject({
      period_end: '2026-09-26',
      rows_sum: 834_367_000_000,
      company_total: 478_834_000_000,
      result: 'exceeds_total',
    });
    expect(out.notice).toContain('No breakdown here adds up to the company-wide value');
  });

  it("gives Apple's revenue by segment, the segment before its side of the consolidation", async () => {
    const { out } = await answer(APPLE, { concept: 'revenue', axis: 'segment' });
    const china = out.facts.find(({ value }) => value === 82_378_000_000);
    expect(china).toMatchObject({ row_type: 'breakdown', period_end: '2026-09-26' });
    expect(china?.dimensions.map(({ label }) => label)).toEqual([
      'Greater China',
      'Operating segments',
    ]);
    expect(out.breakdowns.map(({ result }) => result)).toEqual(['adds_up', 'adds_up', 'adds_up']);
    expect(out.notice).toBeUndefined();
  });

  it("gives Citigroup's segments with what reconciles them to the company", async () => {
    const { out } = await answer(CITI, { concept: 'revenue', axis: 'segment' });
    expect(out.breakdowns[0]?.result).toBe('adds_up_with_reconciling');
    expect(out.facts.filter(({ row_type }) => row_type === 'reconciling').length).toBeGreaterThan(
      0,
    );
  });

  it("gives ADM's segments of 2010, labeled from its linkbase", async () => {
    const { out } = await answer(ADM, { concept: 'revenue', axis: 'segment' });
    expect(out.facts_total).toBe(15);
    expect(out.facts.slice(0, 5).map(({ dimensions }) => dimensions[0]?.label)).toEqual([
      'Oilseeds Processing',
      'Corn Processing',
      'Agricultural Services',
      'Other',
      'Intersegment elimination and Corporate',
    ]);
  });

  it("gives a proxy statement's pay figures, newest first", async () => {
    const { out } = await answer(APPLE_PROXY, { concept: 'PeoTotalCompAmt' });
    expect(out.facts.map(({ value }) => value)).toEqual([
      74_294_811, 74_609_802, 63_209_845, 99_420_097, 98_734_394,
    ]);
    expect(out.facts[0]?.taxonomy).toBe('ecd');
  });

  it('gives a repeated figure once and two loans under one name twice', async () => {
    const tax = await answer(APPLE, { concept: 'UnrecognizedTaxBenefits' });
    expect(tax.out.facts.filter(({ period_end }) => period_end === '2025-09-27')).toMatchObject([
      { value: 23_242_000_000 },
    ]);
    const loans = await answer(BLACKSTONE, { concept: 'InvestmentOwnedAtFairValue' });
    const jayhawk = loans.out.facts.filter(({ dimensions }) =>
      dimensions[0]?.member.startsWith('Jayhawk Buyer, LLC'),
    );
    expect(jayhawk.map(({ value }) => value)).toEqual([218_185_000, 6_161_000]);
  });

  it('lists the filing in document order, with its axes, when nothing is asked for', async () => {
    const { out } = await answer(APPLE, { limit: 5 });
    expect(out).toMatchObject({ next_offset: 5, truncated: true, shown: 5, cap: 5 });
    expect(out.axes).toContainEqual({
      axis: 'srt:ProductOrServiceAxis',
      label: 'Product and Service',
      facts: 18,
      members: 6,
    });
    const second = await answer(APPLE, { limit: 5, offset: 5 });
    expect(second.out.axes).toBeUndefined();
    expect(second.out.facts[0]).not.toEqual(out.facts[0]);
  });
});

describe('what a concept can be', () => {
  it.each([
    ['revenue', [REVENUE_TAG]],
    ['Net Sales', undefined],
    [REVENUE_TAG, [REVENUE_TAG]],
    [`us-gaap:${REVENUE_TAG}`, [REVENUE_TAG]],
    [`us-gaap_${REVENUE_TAG}`, [REVENUE_TAG]],
    [`US-GAAP: ${REVENUE_TAG.toLowerCase()}`, [REVENUE_TAG]],
    ['aapl:NumberOfSignificantVendors', ['NumberOfSignificantVendors']],
    [' EarningsPerShareDiluted ', ['EarningsPerShareDiluted']],
    ['eps_diluted', ['EarningsPerShareDiluted']],
  ])('reads "%s"', async (concept, tags) => {
    stubFilings(FILINGS);
    if (!tags) {
      expect((await refusal(APPLE, { concept })).reason).toBe('unknown_concept');
      return;
    }
    const { out } = await answer(APPLE, { concept });
    expect([...new Set(out.facts.map(({ tag }) => tag))]).toEqual(tags);
  });

  it("reads an IFRS filer's revenue with no taxonomy given, the bare word included", async () => {
    stubOwn(usd('ifrs-full:Revenue', 'y', 90) + usd('ifrs-full:Revenue', 'A', 60));
    for (const concept of ['revenue', 'Revenue']) {
      const { out } = await answer(OWN, { concept });
      expect(out.facts.map(({ value }) => value)).toEqual([90, 60]);
      expect(out.notice ?? '').not.toContain('was read as');
    }
  });

  it('says so when a bare word is no tag of the filing and is read as a name', async () => {
    stubFilings(FILINGS);
    const { out } = await answer(APPLE, { concept: 'Revenue', axis: 'product' });
    expect(out.facts_total).toBe(18);
    expect(out.notice).toContain(
      'No fact of this filing is tagged Revenue, so concept was read as revenue.',
    );
  });

  it('warns when a name matches several tags', async () => {
    stubOwn(usd('us-gaap:Revenues', 'y', 90) + usd(`us-gaap:${REVENUE_TAG}`, 'y', 40));
    const { out } = await answer(OWN, { concept: 'revenue' });
    expect(out.notice).toContain(`2 tags (us-gaap:Revenues, us-gaap:${REVENUE_TAG})`);
    expect((await answer(OWN, { concept: 'Revenues' })).out.notice).toBeUndefined();
  });

  it('refuses a name that is no concept before asking SEC for anything', async () => {
    const { requested } = stubFilings(FILINGS);
    const { hint, message, reason } = await refusal(APPLE, { concept: 'segment revenue mix' });
    expect(reason).toBe('unknown_concept');
    expect(message).toContain("'segment revenue mix'");
    expect(hint).toContain('secedgar_search_concepts');
    expect(requested).toEqual([]);
  });
});

describe('a filter that matches nothing', () => {
  it('names the tag that carries the same total on the axis', async () => {
    stubOwn(
      usd('us-gaap:Revenues', 'y', 90) +
        usd('us-gaap:RevenuesNetOfInterestExpense', 'y', 90) +
        usd('us-gaap:RevenuesNetOfInterestExpense', 'A', 60) +
        usd('x:RevenueFees', 'B', 5),
    );
    const { hint, message, reason } = await refusal(OWN, { concept: 'revenue', axis: 'segment' });
    expect(reason).toBe('no_matching_facts');
    expect(message).toBe(
      `Filing ${OWN.accession} reports 'revenue', but not on axis 'segment'. Tags with the same company-wide value that are on it: us-gaap:RevenuesNetOfInterestExpense. Similar tags on it: x:RevenueFees. It gives 'revenue' for the company alone.`,
    );
    expect(hint).toContain('with the same axis');
  });

  it.each<[string, Args, string, string]>([
    [
      'a tag the filing lacks',
      { concept: 'RevenueTotals' },
      "reports nothing tagged 'RevenueTotals'. Similar tags it has: us-gaap:Revenues.",
      'as concept',
    ],
    [
      'a tag like none it has',
      { concept: 'Goodwill' },
      "reports nothing tagged 'Goodwill'.",
      'Leave concept out',
    ],
    [
      'an axis it lacks',
      { axis: 'product' },
      "is on axis 'product'. Its axes: us-gaap:StatementBusinessSegmentsAxis.",
      'one of the axes',
    ],
    [
      'an axis its concept is not on',
      { concept: 'revenue', axis: 'geography' },
      "'revenue' is on: us-gaap:StatementBusinessSegmentsAxis.",
      'Leave axis out',
    ],
  ])('says what there is for %s', async (_, args, message, hint) => {
    stubOwn(usd('us-gaap:Revenues', 'y', 90) + usd('us-gaap:Revenues', 'A', 90));
    const refused = await refusal(OWN, args);
    expect(refused.reason).toBe('no_matching_facts');
    expect(refused.message).toContain(message);
    expect(refused.hint).toContain(hint);
  });

  it('says a filing without dimensions breaks nothing down', async () => {
    stubOwn(usd('us-gaap:Revenues', 'y', 90));
    expect((await refusal(OWN, { axis: 'segment' })).message).toContain('It breaks nothing down.');
  });
});

describe('a filing with no facts to read', () => {
  const lists = (files: Record<string, number>) =>
    stubFilings([], {
      [feedUrl(OWN)]: feedOf(OWN, '4', '2026-02-01', 'Owner'),
      [archiveUrl(OWN, 'index.json')]: listing(files),
    });

  it('sends a Form 4 to the text reader', async () => {
    lists({ 'form4.xml': 5000 });
    expect(await refusal(OWN)).toMatchObject({
      reason: 'no_xbrl',
      hint: 'Read the filing as text with secedgar_get_filing.',
    });
  });

  it('refuses an instance past the size limit', async () => {
    lists({ 'own_htm.xml': MAX_INSTANCE_BYTES + 1 });
    const { message, reason } = await refusal(OWN);
    expect(reason).toBe('instance_too_large');
    expect(message).toContain('own_htm.xml is listed at 100000001 bytes');
  });

  it('calls an instance the archive does not serve a retry', async () => {
    lists({ 'own_htm.xml': 500 });
    const { data, message, reason } = await refusal(OWN);
    expect({ reason, retryable: (data as Args).retryable }).toEqual({
      reason: 'filing_not_served',
      retryable: true,
    });
    expect(message).toContain('lists own_htm.xml');
  });

  it('passes on an accession number EDGAR does not know', async () => {
    stubFilings([]);
    expect((await refusal(OWN)).reason).toBe('filing_not_found');
  });

  it('lists the instances when document names none of them, and reads the one it names', async () => {
    stubOwn(usd('us-gaap:Revenues', 'y', 90), {
      [archiveUrl(OWN, 'index.json')]: listing({ 'own_htm.xml': 500, 'fee_htm.xml': 10 }),
      [archiveUrl(OWN, 'fee_htm.xml')]: xbrl(usd('ffd:FeeAmt', 'y', 7)),
    });
    const { message, reason } = await refusal(OWN, { document: 'ex99.htm' });
    expect(reason).toBe('document_not_found');
    expect(message).toContain('Its instances: own_htm.xml, fee_htm.xml.');
    const { out, text } = await answer(OWN, { document: ' ' });
    expect(out).toMatchObject({ document: 'own_htm.xml', other_documents: ['fee_htm.xml'] });
    expect(text).toContain('fee_htm.xml');
    expect((await answer(OWN, { document: 'fee_htm.xml' })).out.facts[0]?.tag).toBe('FeeAmt');
  });
});

describe('pages', () => {
  beforeEach(() => stubFilings(FILINGS));

  it('cover every match once', async () => {
    const seen: unknown[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const { out }: { out: Result } = await answer(APPLE, {
        concept: 'revenue',
        limit: 20,
        offset,
      });
      seen.push(...out.facts);
      offset = out.next_offset;
    }
    const { out: whole } = await answer(APPLE, { concept: 'revenue', limit: 200 });
    expect(seen).toEqual(whole.facts);
    expect(seen).toHaveLength(whole.facts_total);
  });

  it('end at the last match, and one past it is an error', async () => {
    const { out } = await answer(APPLE, {
      concept: 'revenue',
      axis: 'product',
      limit: 2,
      offset: 16,
    });
    expect(out.facts).toHaveLength(2);
    expect(out.next_offset).toBeUndefined();
    const { message, reason } = await refusal(APPLE, {
      concept: 'revenue',
      axis: 'product',
      offset: 18,
    });
    expect(reason).toBe('offset_out_of_range');
    expect(message).toContain('18 matching facts');
  });

  it('hold at most 200, however many are asked for', async () => {
    const over = await answer(APPLE, { limit: 2000 });
    const cap = await answer(APPLE, { limit: 200 });
    expect(over.out.facts).toEqual(cap.out.facts);
    const bounded = createGetFilingFactsTool({ clampOversizedLimits: false });
    expect(bounded.input.safeParse({ accession_number: APPLE.accession, limit: 201 }).success).toBe(
      false,
    );
  });
});

describe('what content[] says', () => {
  /** Every string and number of the result, bar the ones the text gives another form. */
  const leaves = (value: unknown, key = ''): string[] => {
    if (Array.isArray(value)) return value.flatMap((item) => leaves(item, key));
    if (typeof value === 'object' && value !== null) {
      return Object.entries(value).flatMap(([name, inner]) => leaves(inner, name));
    }
    if (value === undefined || typeof value === 'boolean') return [];
    return [
      typeof value === 'number' && /value|sum|total$/.test(key)
        ? value.toLocaleString('en-US', { maximumFractionDigits: 20 })
        : String(value),
    ];
  };

  it.each([
    ['a breakdown', CITI, { concept: 'revenue', axis: 'segment' }],
    ['a whole filing', APPLE, { limit: 200 }],
    ['a filing of loans', BLACKSTONE, { limit: 200 }],
    ['a proxy statement', APPLE_PROXY, { limit: 200 }],
  ])('holds everything structuredContent does for %s', async (_, filing, args) => {
    stubFilings(FILINGS);
    const { out, text } = await answer(filing, args);
    const read = readCommonMark(text);
    const missing = leaves(out).filter((leaf) => !read.includes(leaf));
    expect(missing).toEqual([]);
    if (out.facts.some(({ nil }) => nil)) expect(read).toContain('reported as empty (nil)');
  });

  it('carries filer text as text, never as markup', async () => {
    const hostile = '# *Big* [win](http://x.test) <5 &amp;copy; `code`\n- | ~~x~~';
    stubOwn(
      `<x:_Note_ contextRef="y">${hostile.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</x:_Note_>
       <context id="t"><entity><segment><typedMember dimension="x:_Loan_Axis"><x:n>_A_ | *B* [c](d)</x:n></typedMember></segment></entity><period><instant>2025-12-31</instant></period></context>
       ${usd('us-gaap:Cash', 't', 5)}`,
    );
    const { out, text } = await answer(OWN);
    const read = readCommonMark(text);
    const [note, loan] = out.facts;
    expect(note?.text).toContain('*Big* [win](http://x.test)');
    expect(read).toContain(`"${note?.text}"`);
    expect(read).toContain('x:_Note_');
    expect(loan?.dimensions).toEqual([{ axis: 'x:_Loan_Axis', member: '_A_ | *B* [c](d)' }]);
    expect(read).toContain('x:_Loan_Axis = _A_ | *B* [c](d)');
    expect(read).toContain('Own & Co');
    expect(read).not.toMatch(/⟨(?:a |em|s⟩|html|code_inline)/);
  });
});

describe('labels SEC does not serve', () => {
  it('distinguishes a pending read from one that reached its deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { routes } = stubFilings(FILINGS);
    const url = archiveUrl(APPLE, 'aapl-20260926_htm.xml');
    routes.set(
      url,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await new Promise((resolve) => setTimeout(resolve, 5_000));
              controller.enqueue(new Uint8Array([32]));
            },
          }),
        ),
    );
    const advance = async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        await vi.advanceTimersByTimeAsync(1000);
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const first = call(APPLE);
    await advance(150);
    expect((await first).text).toContain('read goes on');
    const later = call(APPLE);
    await advance(31);
    const { result, text } = await later;
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'sec_unreachable',
          retryable: true,
          recovery: { hint: expect.stringContaining('fresh read') },
        },
      },
    });
    expect(text).toContain('fresh read');
    routes.set(url, fixtureText(APPLE, 'aapl-20260926_htm.xml'));
    const retry = answer(APPLE);
    await advance(2);
    expect((await retry).out.facts_total).toBeGreaterThan(50);
  });

  it('describes malformed labels without claiming SEC did not serve them', async () => {
    stubFilings(FILINGS, { [archiveUrl(APPLE, 'MetaLinks.json')]: '{' });
    const { out, text } = await answer(APPLE, { limit: 1 });
    expect(out.notice).toContain('labels could not be read');
    expect(text).toContain('labels could not be read');
  });

  it('are left out, and the notice says so until a call gets them', async () => {
    const { routes } = stubFilings(FILINGS);
    const labels = archiveUrl(APPLE, 'MetaLinks.json');
    const body = fixtureText(APPLE, 'MetaLinks.json');
    routes.set(labels, 500);
    const first = await answer(APPLE, { concept: 'revenue', axis: 'product' });
    expect(first.out.facts[0]?.label).toBeUndefined();
    expect(first.out.notice).toContain('The labels could not be read');
    routes.set(labels, body);
    const second = await answer(APPLE, { concept: 'revenue', axis: 'product' });
    expect(second.out.facts[0]?.label).toBe('Net sales');
    expect(second.out.notice).not.toContain('labels');
  });
});

describe('the table a filing is staged as', () => {
  let root: string;
  let canvas: DataCanvas;
  let shared: Context;
  let requests = 0;
  const context = (): Context =>
    Object.assign(
      createMockContext({
        errors: getFilingFactsTool.errors,
        requestId: `r${++requests}`,
        tenantId: 'default',
      }),
      { state: shared.state },
    );
  /** The call under a context of its own over the tenant's one store, as the server runs it. */
  const staged = async (
    filing: { accession: string; cik: string },
    args: Args = {},
    ctx = context(),
  ) => {
    const input = getFilingFactsTool.input.parse({
      accession_number: filing.accession,
      cik: filing.cik,
      ...args,
    });
    const out = await getFilingFactsTool.handler(input, ctx as never);
    return { ...out, notice: getEnrichment(ctx).notice as string | undefined };
  };
  const query = async (table: string, sql: string) =>
    (await getCanvasBridge()!.query(context(), sql.replaceAll('$T', table))).result.rows;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'secedgar-facts-'));
    const provider = new DuckdbProvider({
      memoryLimitMb: 256,
      exportRootPath: root,
      defaultRowLimit: 1000,
      schemaSniffRows: 100,
    });
    canvas = new DataCanvas(
      provider,
      new CanvasRegistry(provider, {
        ttlMs: 60_000,
        absoluteCapMs: 600_000,
        maxCanvasesPerTenant: 100,
        sweeperIntervalMs: 0,
      }),
    );
    shared = createMockContext({ tenantId: 'default' });
    initCanvasBridge(canvas, { mcpTransportType: 'stdio', mcpAuthMode: 'none' });
    stubFilings(FILINGS);
  });
  afterEach(async () => {
    await canvas.shutdown(shared);
    rmSync(root, { force: true, recursive: true });
  });

  it('has a row for every fact of the filing, whatever was asked for', async () => {
    const out = await staged(APPLE, { concept: 'revenue', axis: 'product' });
    const table = out.dataset?.name ?? '';
    const whole = await staged(APPLE, { limit: 1 });
    expect(out.dataset?.row_count).toBe(whole.facts_total);
    expect(out.notice).toContain(`staged as ${table}`);
    expect(
      await query(
        table,
        "SELECT value, segment, dimensions->>'srt:ProductOrServiceAxis' AS member, entity_name, filed FROM $T WHERE product = 'iPhone' AND period_end = '2026-09-26'",
      ),
    ).toEqual([
      {
        value: 254_098_000_000,
        segment: null,
        member: 'aapl:IPhoneMember',
        entity_name: 'Apple Inc.',
        filed: '2026-10-30',
      },
    ]);
  });

  it('keeps both contexts in SQL while the breakdown sum counts one', async () => {
    stubOwn(repeatedSegment);
    const { dataset } = await staged(OWN, { limit: 1 });
    expect(dataset?.row_count).toBe(4);
    const [row] = await query(
      dataset?.name ?? '',
      "SELECT SUM(value) FILTER (row_type = 'breakdown') AS counted, SUM(value) FILTER (row_type = 'duplicate') AS repeated FROM $T",
    );
    expect([Number(row?.counted), Number(row?.repeated)]).toEqual([90, 60]);
  });

  it('stages recovered header values after a partial result', async () => {
    const header = archiveUrl(APPLE, `${APPLE.accession}.hdr.sgml`);
    const { routes } = stubFilings(FILINGS, {
      [feedUrl(APPLE)]: feedOf(ADM, '8-K', '2010-08-26', 'Apple'),
      [header]: 503,
    });
    const partial = await staged(APPLE, { limit: 1 });
    const sql = 'SELECT DISTINCT form, filed FROM $T';
    expect(await query(partial.dataset?.name ?? '', sql)).toEqual([{ form: null, filed: null }]);
    routes.set(header, '<SEC-HEADER>\n<TYPE>10-K\n<FILING-DATE>20261030\n</SEC-HEADER>');
    const complete = await staged(APPLE, { limit: 1 });
    expect(await query(complete.dataset?.name ?? '', sql)).toEqual([
      { form: '10-K', filed: '2026-10-30' },
    ]);
  });

  it('uses the geographic label for a member also on another axis', async () => {
    stubSharedLabel();
    const { dataset } = await staged(OWN);
    expect(await query(dataset?.name ?? '', 'SELECT geography FROM $T WHERE value=5')).toEqual([
      { geography: 'U.S.' },
    ]);
  });

  it('keeps numbers, text, HTML, and empty values apart, so numbers add up', async () => {
    const out = await staged(APPLE, { limit: 1 });
    const table = out.dataset?.name ?? '';
    const [row] = await query(
      table,
      `SELECT COUNT(*) FILTER (nil) AS empty, COUNT(text) AS texts, COUNT(text_length) AS html, COUNT(value) AS numbers, COUNT(*) AS n FROM $T`,
    );
    const counts = Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, Number(v)]));
    expect(counts.empty).toBe(2);
    expect(
      (counts.empty ?? 0) + (counts.texts ?? 0) + (counts.html ?? 0) + (counts.numbers ?? 0),
    ).toBe(counts.n);
    const [sum] = await query(
      table,
      `SELECT SUM(value) AS s FROM $T WHERE tag = '${REVENUE_TAG}' AND row_type = 'breakdown' AND segment IS NOT NULL AND period_end = '2026-09-26'`,
    );
    expect(Number(sum?.s)).toBe(478_834_000_000);
  });

  it('types its columns even where no row has a value', async () => {
    stubOwn('<x:Name contextRef="y">Own</x:Name>');
    const out = await staged(OWN);
    const [row] = await query(
      out.dataset?.name ?? '',
      'SELECT SUM(value) + 1 AS v, SUM(text_length) + 1 AS t, SUM(decimals) + 1 AS d FROM $T',
    );
    expect(row).toEqual({ v: null, t: null, d: null });
  });

  it('is staged once for the calls that page through a filing', async () => {
    const pages = await Promise.all([0, 5].map((offset) => staged(APPLE, { limit: 5, offset })));
    const later = await staged(APPLE, { concept: 'revenue' });
    const names = new Set([...pages, later].map(({ dataset }) => dataset?.name));
    expect(names.size).toBe(1);
  });

  it('leaves the facts whole when the table staged before cannot be looked up', async () => {
    await staged(APPLE, { limit: 1 });
    vi.spyOn(getCanvasBridge()!, 'describe').mockRejectedValueOnce(new Error('canvas closed'));
    const again = await staged(APPLE, { concept: 'revenue', axis: 'product' });
    expect(again.facts).toHaveLength(18);
    expect(again.dataset?.row_count).toBeGreaterThan(18);
  });

  it('is staged again once dropped, once near its end, and for another tenant', async () => {
    const first = (await staged(APPLE, { limit: 1 })).dataset?.name ?? '';
    await getCanvasBridge()!.drop(context(), first);
    const second = (await staged(APPLE, { limit: 1 })).dataset?.name ?? '';
    expect(second).not.toBe(first);

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 });
    const third = (await staged(APPLE, { limit: 1 })).dataset?.name ?? '';
    vi.useRealTimers();
    expect(third).not.toBe(second);

    const other = createMockContext({
      errors: getFilingFactsTool.errors as never,
      tenantId: 'other',
    });
    const fourth = (await staged(APPLE, { limit: 1 }, other)).dataset?.name ?? '';
    expect(fourth).not.toBe(third);
  });
});
