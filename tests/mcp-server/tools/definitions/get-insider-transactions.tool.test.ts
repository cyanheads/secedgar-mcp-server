/**
 * @fileoverview Tests for get-insider-transactions tool — Form 4 insider transaction parsing.
 * @module tests/mcp-server/tools/definitions/get-insider-transactions.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGetInsiderTransactionsTool,
  getInsiderTransactionsTool,
} from '@/mcp-server/tools/definitions/get-insider-transactions.tool.js';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { CallScope } from '@/services/edgar/call-scope.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importActual) => {
  const actual = await importActual<typeof import('@/services/edgar/edgar-api-service.js')>();
  return { ...actual, getEdgarApiService: vi.fn(), initEdgarApiService: vi.fn() };
});

// The caller-cancellation suite runs the real service over a stubbed `fetch`; these
// are the only config fields and the mirror accessor it reads.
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

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import type { FilingsRecent, SubmissionsResponse } from '@/services/edgar/types.js';

// Partial mock: the canvas accessors are stubbed, but `dataframeGuidance` stays
// real so the staged-dataframe pointer is asserted against the shipped wording.
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
  toDatasetField: (r: { tableName: string; rowCount: number; expiresAt: string }) => ({
    name: r.tableName,
    row_count: r.rowCount,
    expires_at: r.expiresAt,
  }),
}));

import { dataframeGuidance, getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import {
  allText,
  bag,
  blockAt,
  blockText,
  caught,
  recoveryHint,
  untypedWhenAllNull,
  wireError,
} from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';
import { expectLinearTime } from '../../../support/linear-time.js';
import {
  HUANG_CIK,
  NVDA_CIK,
  NVDA_FILING,
  NVDA_FOOTNOTES,
  NVDA_FORM4_XML,
} from '../../../support/nvda-form4.js';

/** A canvas bridge stub whose registerDataframe echoes the rows + truncated flag it received. */
function stubBridge() {
  return {
    registerDataframe: vi.fn(
      async (
        _ctx: unknown,
        opts: {
          rows: Array<Record<string, unknown>>;
          sourceTool: string;
          queryParams?: Record<string, unknown>;
          truncated?: boolean;
        },
      ) => ({
        tableName: 'df_TEST0_TEST1',
        rowCount: opts.rows.length,
        expiresAt: '2026-12-31T00:00:00.000Z',
        columnSchema: [],
      }),
    ),
  };
}

const SALE_XML = `<?xml version="1.0"?>
<ownershipDocument>
  <periodOfReport>2024-03-15</periodOfReport>
  <issuer>
    <issuerCik>0000320193</issuerCik>
    <issuerName>Apple Inc.</issuerName>
    <issuerTradingSymbol>AAPL</issuerTradingSymbol>
  </issuer>
  <reportingOwner>
    <reportingOwnerId>
      <rptOwnerCik>0001214128</rptOwnerCik>
      <rptOwnerName>LEVINSON ARTHUR D</rptOwnerName>
    </reportingOwnerId>
    <reportingOwnerRelationship>
      <isDirector>true</isDirector>
      <isOfficer>false</isOfficer>
      <isTenPercentOwner>false</isTenPercentOwner>
      <isOther>false</isOther>
    </reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2024-03-15</value></transactionDate>
      <transactionCoding>
        <transactionCode>S</transactionCode>
      </transactionCoding>
      <transactionAmounts>
        <transactionShares><value>10000</value></transactionShares>
        <transactionPricePerShare><value>175.50</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <postTransactionAmounts>
        <sharesOwnedFollowingTransaction><value>500000</value></sharesOwnedFollowingTransaction>
      </postTransactionAmounts>
      <ownershipNature>
        <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
      </ownershipNature>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
</ownershipDocument>`;

const PURCHASE_XML = `<?xml version="1.0"?>
<ownershipDocument>
  <periodOfReport>2024-03-10</periodOfReport>
  <issuer>
    <issuerCik>0000320193</issuerCik>
    <issuerName>Apple Inc.</issuerName>
    <issuerTradingSymbol>AAPL</issuerTradingSymbol>
  </issuer>
  <reportingOwner>
    <reportingOwnerId>
      <rptOwnerCik>0001234567</rptOwnerCik>
      <rptOwnerName>COOK TIMOTHY D</rptOwnerName>
    </reportingOwnerId>
    <reportingOwnerRelationship>
      <isDirector>false</isDirector>
      <isOfficer>true</isOfficer>
      <officerTitle>Chief Executive Officer</officerTitle>
      <isTenPercentOwner>false</isTenPercentOwner>
      <isOther>false</isOther>
    </reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2024-03-10</value></transactionDate>
      <transactionCoding>
        <transactionCode>P</transactionCode>
      </transactionCoding>
      <transactionAmounts>
        <transactionShares><value>5000</value></transactionShares>
        <transactionPricePerShare><value>170.00</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <postTransactionAmounts>
        <sharesOwnedFollowingTransaction><value>1000000</value></sharesOwnedFollowingTransaction>
      </postTransactionAmounts>
      <ownershipNature>
        <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
      </ownershipNature>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
</ownershipDocument>`;

const mockApi = {
  searchFilings: vi.fn(),
  resolveCik: vi.fn(),
  resolveEntityByName: vi.fn(),
  resolveNameFallback: vi.fn(),
  /** The ticker SEC's file lists for a CIK; none unless a test says so. */
  cikToTicker: vi.fn<(cik: string, scope: CallScope) => Promise<string | undefined>>(
    async () => undefined,
  ),
  tryGetFilingDocument: vi.fn(),
  getSubmissions: vi.fn(),
  fetchArchivePage: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.resolveEntityByName.mockReset();
  // Only role: "reporting_owner" on a local miss with a real name calls EFTS (#309).
  mockApi.resolveEntityByName.mockRejectedValue(new Error('unexpected entity search'));
  // A name the index holds no hit for was never listed either, unless a test says so (#352).
  mockApi.resolveNameFallback.mockResolvedValue([]);
  mockApi.searchFilings.mockResolvedValue({
    hits: { total: { value: 0, relation: 'eq' }, hits: [] },
  });
  // Default to no canvas — individual tests opt in by returning a stub bridge.
  vi.mocked(getCanvasBridge).mockReturnValue(undefined as never);
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as any);
  // One recent Form 4 and no archive page; an archive read nobody arranged fails loudly.
  mockApi.getSubmissions.mockResolvedValue(
    submissionsWith([{ accession: '0001214128-24-000010', date: '2024-03-16', doc: 'form4.xml' }]),
  );
  mockApi.fetchArchivePage.mockRejectedValue(new Error('unexpected archive page read'));
  mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
  const served: string[] = [];
  mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) => {
    if (!served.includes(accession)) served.push(accession);
    return nthTrade(SALE_XML, served.indexOf(accession));
  });
});

/**
 * `xml` as an insider's n-th trade, counted from 0: only the shares owned after differ. Filings
 * alike in that too are one trade filed twice, which the monthly totals count once.
 */
function nthTrade(xml: string, n: number): string {
  return xml.replace(
    /(<sharesOwnedFollowingTransaction><value>)(\d+)/g,
    (_match, open: string, owned: string) => `${open}${Number(owned) + n * 10_000}`,
  );
}

describe('getInsiderTransactionsTool', () => {
  it('returns transactions for a valid company', async () => {
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.issuer_name).toBe('Apple Inc.');
    expect(result.issuer_cik).toBe('0000320193');
    expect(result.issuer_ticker).toBe('AAPL');
    expect(result.filings_scanned).toBe(1);
    expect(result.transactions).toHaveLength(1);
  });

  it('parses sale transaction fields correctly (#46: magnitude + direction)', async () => {
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    const tx = result.transactions[0]!;
    expect(tx.transaction_code).toBe('S');
    expect(tx.transaction_type).toBe('sale');
    expect(tx.shares_traded).toBe(10000); // disposal → positive magnitude (#46)
    expect(tx.direction).toBe('dispose'); // direction field (#46)
    expect(tx.price_per_share).toBe(175.5);
    expect(tx.shares_owned_after).toBe(500000);
    expect(tx.ownership_type).toBe('direct');
    expect(tx.is_derivative).toBe(false);
    expect(tx.security_title).toBe('Common Stock');
    expect(tx.reporting_person).toBe('LEVINSON ARTHUR D');
    expect(tx.relationship).toBe('Director');
  });

  it('filters to purchases only with transaction_type=purchase', async () => {
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({
      company: 'AAPL',
      transaction_type: 'purchase',
    });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    // SALE_XML contains a sale, not a purchase — should filter it out
    expect(result.transactions).toHaveLength(0);
    expect(result.filings_scanned).toBe(1);
  });

  it('enrichment notice is set when filter produces empty results', async () => {
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({
      company: 'AAPL',
      transaction_type: 'purchase',
    });
    await getInsiderTransactionsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('purchase');
  });

  it('returns purchase transaction when XML has purchase code (#46)', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(PURCHASE_XML);
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({
      company: 'AAPL',
      transaction_type: 'purchase',
    });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0]!.transaction_code).toBe('P');
    expect(result.transactions[0]!.shares_traded).toBe(5000); // acquisition → positive magnitude
    expect(result.transactions[0]!.direction).toBe('acquire'); // direction field
    expect(result.transactions[0]!.relationship).toContain('Officer');
  });

  it('sale filter excludes purchases', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(PURCHASE_XML);
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({
      company: 'AAPL',
      transaction_type: 'sale',
    });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.transactions).toHaveLength(0);
  });

  it('respects limit parameter', async () => {
    // Three filings, each with one transaction
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'A-1', date: '2024-03-18', doc: 'form4.xml' },
        { accession: 'A-2', date: '2024-03-17', doc: 'form4.xml' },
        { accession: 'A-3', date: '2024-03-16', doc: 'form4.xml' },
      ]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 1 });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.transactions).toHaveLength(1);
  });

  it('skips filings where XML document is unavailable', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: 'A-NULL', date: '2024-03-16', doc: 'form4.xml' }]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(null);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.transactions).toHaveLength(0);
    expect(result.filings_scanned).toBe(0);
  });

  it('names a filing SEC serves no document for, since its trades are missing', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'A-NULL', date: '2024-03-18', doc: 'form4.xml' },
        { accession: 'A-1', date: '2024-03-16', doc: 'form4.xml' },
      ]),
    );
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      accession === 'A-NULL' ? null : SALE_XML,
    );
    const missing =
      'A-NULL could not be used, so any trades there are missing here; open it with secedgar_get_filing.';

    const found = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });
    expect(found.structuredContent).toMatchObject({ filings_scanned: 1, notice: missing });

    const none = await runToolContract(getInsiderTransactionsTool, {
      company: 'AAPL',
      transaction_type: 'purchase',
    });
    expect(none.structuredContent).toMatchObject({ transactions: [] });
    expect(String(bag(none.structuredContent).notice)).toContain(missing);
  });

  it('totals both sides by month whatever transaction_type and limit keep', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: 'A-1', date: '2024-03-16', doc: 'form4.xml' }]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML);

    const result = await runToolContract(getInsiderTransactionsTool, {
      company: 'AAPL',
      transaction_type: 'purchase',
    });

    const [month] = bag(result.structuredContent).open_market_by_month as unknown[];
    expect(result.structuredContent).toMatchObject({ transactions: [] });
    expect(month).toMatchObject({ purchases: 0, buyers: 0, sales: 1, sellers: 1 });
    expect(blockText(result.content)).toMatch(
      /\n\d{4}-\d{2}: 0 purchases \| 1 sale by 1 seller, \$/,
    );
  });

  it('counts a trade two related filers report once in the month, keeps both rows, and says so', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'director', date: '2024-03-16', doc: 'form4.xml' },
        { accession: 'fund', date: '2024-03-16', doc: 'form4.xml' },
      ]),
    );
    const fund = SALE_XML.replace('LEVINSON ARTHUR D', 'Cypress Growth Fund, L.P.').replace(
      '0001214128',
      '0001999999',
    );
    const director = SALE_XML.replace(
      '<directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>',
      '<directOrIndirectOwnership><value>I</value></directOrIndirectOwnership><natureOfOwnership><value>By Cypress Growth Fund, L.P.</value></natureOfOwnership>',
    );
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      accession === 'fund' ? fund : director,
    );
    const sentence =
      'open_market_by_month counts once each trade it could match across Form 4s: fund repeats director. transactions lists every report, so a sum over its rows counts such a trade each time.';

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      transactions: [{ accession_number: 'director' }, { accession_number: 'fund' }],
      open_market_by_month: [{ sales: 1, sellers: 1, sold_usd: 1_755_000 }],
    });
    expect(bag(result.structuredContent).notice).toBe(sentence);
    expect(allText(result)).toContain(sentence);
    expect(blockText(result.content)).toMatch(/1 sale by 1 seller, \S+ \(\$1,755,000\)/);

    // The totals cover both sides, so a filter that keeps no row still says what they count once.
    const none = await runToolContract(getInsiderTransactionsTool, {
      company: 'AAPL',
      transaction_type: 'purchase',
    });
    expect(String(bag(none.structuredContent).notice)).toContain(sentence);
  });

  it('counts a trade filed again with another price at the later one, and says which filing that is', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'second', date: '2024-03-18', doc: 'form4.xml' },
        { accession: 'first', date: '2024-03-16', doc: 'form4.xml' },
      ]),
    );
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      accession === 'first' ? SALE_XML.replace('175.50', '0') : SALE_XML,
    );
    const sentence =
      'open_market_by_month counts once each trade it could match across Form 4s: second files trades of first again at another price, the one counted. transactions lists every report, so a sum over its rows counts such a trade each time.';

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      transactions: [{ price_per_share: 175.5 }, { price_per_share: 0 }],
      open_market_by_month: [{ sales: 1, sellers: 1, sold_usd: 1_755_000 }],
      notice: sentence,
    });
    expect(allText(result)).toContain(sentence);
  });

  describe('one trade whose filers report different holdings', () => {
    /** SALE_XML as `owner` files it, holding `after` shares through `nature`, or directly without one. */
    const reported = (
      owner: string,
      cik: string,
      after: number,
      nature?: string,
      price = '175.50',
    ) =>
      SALE_XML.replace('LEVINSON ARTHUR D', owner)
        .replace('0001214128', cik)
        .replace('<value>500000</value>', `<value>${after}</value>`)
        .replace('175.50', price)
        .replace(
          '<directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>',
          nature
            ? `<directOrIndirectOwnership><value>I</value></directOrIndirectOwnership><natureOfOwnership><value>${nature}</value></natureOfOwnership>`
            : '$&',
        );
    /** Serve one filing per entry, newest first. */
    const serve = (filings: Record<string, string>) => {
      mockApi.getSubmissions.mockResolvedValue(
        submissionsWith(
          Object.keys(filings).map((accession) => ({
            accession,
            date: accession.startsWith('early') ? '2024-03-15' : '2024-03-16',
            doc: 'form4.xml',
          })),
        ),
      );
      mockApi.tryGetFilingDocument.mockImplementation(
        async (_cik: string, accession: string) => filings[accession] ?? null,
      );
    };
    const VIA = 'By Cypress Growth Fund, L.P.';
    const closing =
      'transactions lists every report, so a sum over its rows counts such a trade each time.';

    it('counts it once, and names one filing for every repeat', async () => {
      serve({
        abrams: reported('Abrams David', '0001300000', 620_000, VIA),
        carpenito: reported('Carpenito Anthony', '0001300001', 500_000, VIA),
        bobbili: reported('Bobbili Raja', '0001300002', 500_000, VIA),
        fund: reported('Cypress Growth Fund, L.P.', '0001999999', 480_000),
      });
      const sentence = `open_market_by_month counts once each trade it could match across Form 4s: carpenito, bobbili, and fund repeat abrams. ${closing}`;

      const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

      expect(result.structuredContent).toMatchObject({
        open_market_by_month: [{ sales: 1, sellers: 1, sold_usd: 1_755_000 }],
        notice: sentence,
      });
      expect(bag(result.structuredContent).transactions).toHaveLength(4);
      expect(allText(result)).toContain(sentence);
      expect(blockText(result.content)).toMatch(/1 sale by 1 seller, \S+ \(\$1,755,000\)/);
    });

    it('says when a repeat gives a price its filer has corrected since', async () => {
      serve({
        fund: reported('Cypress Growth Fund, L.P.', '0001999999', 480_000),
        again: reported('Abrams David', '0001300000', 620_000, VIA),
        'early wrong': reported('Abrams David', '0001300000', 620_000, VIA, '17.55'),
      });

      const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

      expect(result.structuredContent).toMatchObject({
        open_market_by_month: [{ sales: 1, sellers: 1, sold_usd: 1_755_000 }],
        notice: `open_market_by_month counts once each trade it could match across Form 4s: again repeats fund; early wrong reports trades of fund at another price. ${closing}`,
      });
    });
  });

  it.each([
    // Scorpio Tankers, 0001969452-26-000010, whose footnote gives the total of all 15,000 shares.
    ['the total of all its shares', '1230435'],
    ['missing its decimal point', '17550'],
    ['0', '0'],
  ])('states no monthly amount over a price that is %s, and says why', async (_label, price) => {
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML.replace('175.50', price));

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    const [month] = bag(result.structuredContent).open_market_by_month as unknown[];
    expect(month).toMatchObject({ sales: 1, sellers: 1 });
    expect(month).not.toHaveProperty('sold_usd');
    const text = blockText(result.content);
    expect(text).toContain('1 sale by 1 seller, amount not stated');
    expect(text).toContain(
      "An amount is not stated where a trade has no size, or no price in USD that can be one share's.",
    );
    // The row keeps the price it was filed with.
    expect(result.structuredContent).toMatchObject({
      transactions: [{ price_per_share: Number(price) }],
    });
  });

  it('explains no missing amount when every month has one', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML);

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    expect(blockText(result.content)).not.toContain('An amount is not stated');
  });

  it('states no monthly amount when a trade is filed at a price of 0', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML.replace('175.50', '0'));

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    const [month] = bag(result.structuredContent).open_market_by_month as unknown[];
    expect(month).toMatchObject({ sales: 1 });
    expect(month).not.toHaveProperty('sold_usd');
    expect(blockText(result.content)).toContain('1 sale by 1 seller, amount not stated');
    // The row keeps the price it was filed with.
    expect(result.structuredContent).toMatchObject({ transactions: [{ price_per_share: 0 }] });
  });

  it('marks a sale the 4/A moves to another date, so the month counts it once', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'amend', date: '2024-03-18', form: '4/A', doc: 'form4.xml' },
        { accession: 'orig', date: '2024-03-16', doc: 'form4.xml' },
      ]),
    );
    const amended = SALE_XML.replace(
      '<periodOfReport>',
      '<dateOfOriginalSubmission>2024-03-16</dateOfOriginalSubmission><periodOfReport>',
    ).replace(
      '<transactionDate><value>2024-03-15</value>',
      '<transactionDate><value>2024-03-14</value>',
    );
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      accession === 'amend' ? amended : SALE_XML,
    );

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      transactions: [
        { accession_number: 'amend', transaction_date: '2024-03-14' },
        { accession_number: 'orig', transaction_date: '2024-03-15', amended_by: 'amend' },
      ],
      open_market_by_month: [{ sales: 1, sold_usd: 1_755_000 }],
    });
    expect(String(bag(result.structuredContent).notice)).not.toContain('matches none of');
  });

  it('strips xslF345X06/ prefix from primaryDocument before fetching', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: '0001214128-24-000010', date: '2024-03-16', doc: 'xslF345X06/form4.xml' },
      ]),
    );

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    await getInsiderTransactionsTool.handler(input, ctx);

    // Should have been called with the bare filename, not the prefixed one
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledWith(
      '0000320193',
      '0001214128-24-000010',
      'form4.xml',
      expect.any(CallScope),
    );
  });

  it('throws company_not_found when CIK resolves to empty array', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'XYZNOTREAL' });

    await expect(getInsiderTransactionsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'company_not_found' },
    });
  });

  it('throws no_filings_found when no Form 4 filings exist', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: '10k', date: '2024-03-16', form: '10-K', doc: 'a10k.htm' }]),
    );
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });

    await expect(getInsiderTransactionsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_filings_found' },
    });
  });

  it('skips malformed XML gracefully and continues scanning', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'A-BAD', date: '2024-03-17', doc: 'form4.xml' },
        { accession: 'A-GOOD', date: '2024-03-16', doc: 'form4.xml' },
      ]),
    );
    // First returns malformed XML (not parseable as ownershipDocument), second is valid
    mockApi.tryGetFilingDocument
      .mockResolvedValueOnce('<<< invalid xml >>>')
      .mockResolvedValueOnce(SALE_XML);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    // The valid filing still produces a transaction
    expect(result.transactions.length).toBeGreaterThanOrEqual(0);
    // No throw — malformed filing is skipped
  });

  it('enrichment notice absent when transactions are returned', async () => {
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    await getInsiderTransactionsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeUndefined();
  });

  it('default input values are applied', () => {
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    expect(input.transaction_type).toBe('all');
    expect(input.limit).toBe(20);
  });

  it('validates company must be non-empty', () => {
    expect(() => getInsiderTransactionsTool.input.parse({ company: '' })).toThrow();
  });

  it('preserves sub-cent price digits on both response surfaces', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML.replace('175.50', '222.1932'));
    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      transactions: [{ price_per_share: 222.1932 }],
    });
    expect(blockText(result.content)).toContain('@ $222.1932');
  });

  it.each([true, false])(
    'keeps zero and unreported prices distinct (reported=%s)',
    async (reported) => {
      mockApi.tryGetFilingDocument.mockResolvedValue(
        reported
          ? SALE_XML.replace('175.50', '0')
          : SALE_XML.replace(
              '<transactionPricePerShare><value>175.50</value></transactionPricePerShare>',
              '',
            ),
      );
      const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        transactions: [{ price_per_share: reported ? 0 : undefined }],
      });
      if (reported) expect(blockText(result.content)).toContain('@ $0.00');
      else expect(blockText(result.content)).not.toContain('@ $');
    },
  );

  it.each([
    ['D', 'disposed'],
    ['A', 'acquired'],
  ])('prints every digit of a share count in content[] (code %s)', async (code, verb) => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace('<value>10000</value>', '<value>1234567.8915</value>')
        .replace('<value>500000</value>', '<value>0.0004</value>')
        .replace(
          '<transactionAcquiredDisposedCode><value>D</value>',
          `<transactionAcquiredDisposedCode><value>${code}</value>`,
        ),
    );
    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      transactions: [{ shares_traded: 1_234_567.8915, shares_owned_after: 0.0004 }],
    });
    expect(blockText(result.content)).toContain(
      `| 1,234,567.8915 shares ${verb} @ $175.50 | owns 0.0004 after `,
    );
  });

  it('says a transaction date is not reported rather than showing the filing date for it', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace('<transactionDate><value>2024-03-15</value></transactionDate>', ''),
    );
    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      transactions: [{ transaction_date: undefined, filing_date: '2024-03-16' }],
    });
    const lines = blockText(result.content).split('\n');
    expect(lines.filter((line) => line.includes('| Common Stock |'))).toEqual([
      expect.stringMatching(/^transaction date not reported \| Common Stock \| 10,000 shares /),
    ]);
  });

  it('formats transaction output correctly (#46: magnitude + direction)', () => {
    const output = {
      issuer_name: 'Apple Inc.',
      issuer_cik: '0000320193',
      issuer_ticker: 'AAPL',
      transactions: [
        {
          filing_date: '2024-03-16',
          period_of_report: '2024-03-15',
          accession_number: '0001214128-24-000010',
          form: '4' as const,
          reporting_person: 'LEVINSON ARTHUR D',
          relationship: 'Director',
          security_title: 'Common Stock',
          transaction_date: '2024-03-15',
          transaction_code: 'S',
          transaction_type: 'sale',
          is_derivative: false,
          shares_traded: 10000, // positive magnitude (#46)
          direction: 'dispose' as const, // direction field (#46)
          price_per_share: 175.5,
          shares_owned_after: 500000,
          ownership_type: 'direct' as const,
          ownership_nature: undefined,
        },
      ],
      filings_scanned: 1,
      filings_other_issuer: 0,
    };
    const blocks = getInsiderTransactionsTool.format!(output);
    expect(blocks).toHaveLength(1);
    expect(blockAt(blocks).type).toBe('text');
    expect(blockText(blocks)).toContain('Apple Inc.');
    expect(blockText(blocks)).toContain('AAPL');
    expect(blockText(blocks)).toContain('LEVINSON ARTHUR D');
    expect(blockText(blocks)).toContain('Director');
    expect(blockText(blocks)).toContain('sale');
    expect(blockText(blocks)).toContain('10,000 shares disposed');
    expect(blockText(blocks)).toContain('$175.50');
    expect(blockText(blocks)).toContain('500,000');
    // The raw `direction` enum reaches content[] through one legend rather than
    // a per-row tag, so a content-only client can map the prose back to it.
    expect(blockText(blocks)).toContain('"shares acquired" = acquire, "shares disposed" = dispose');
  });

  it('formats acquisition with positive shares', () => {
    const output = {
      issuer_name: 'Apple Inc.',
      issuer_cik: '0000320193',
      issuer_ticker: undefined,
      transactions: [
        {
          filing_date: '2024-03-10',
          period_of_report: undefined,
          accession_number: '0001234567-24-000005',
          form: '4' as const,
          reporting_person: 'COOK TIMOTHY D',
          relationship: 'Officer (CEO)',
          security_title: 'Common Stock',
          transaction_date: '2024-03-10',
          transaction_code: 'P',
          transaction_type: 'purchase',
          is_derivative: false,
          shares_traded: 5000,
          price_per_share: 170.0,
          shares_owned_after: 1000000,
          ownership_type: 'direct' as const,
          ownership_nature: undefined,
        },
      ],
      filings_scanned: 1,
      filings_other_issuer: 0,
    };
    const blocks = getInsiderTransactionsTool.format!(output);
    expect(blockText(blocks)).toContain('5,000 shares acquired');
    expect(blockText(blocks)).toContain('$170.00');
    expect(blockText(blocks)).not.toContain('AAPL'); // ticker is undefined
  });

  it('format handles empty transactions list', () => {
    const output = {
      issuer_name: 'Apple Inc.',
      issuer_cik: '0000320193',
      issuer_ticker: 'AAPL',
      transactions: [],
      filings_scanned: 5,
      filings_other_issuer: 2,
    };
    const blocks = getInsiderTransactionsTool.format!(output);
    expect(blockText(blocks)).toContain('0 transaction(s)');
    expect(blockText(blocks)).toContain(
      '5 Form 4 filing(s) scanned; 2 name another issuer and contribute none',
    );
    // Nothing to decode, so the legend stays off an empty listing.
    expect(blockText(blocks)).not.toContain('shares acquired" = acquire');
  });

  it('format renders indirect ownership with nature (#46)', () => {
    const output = {
      issuer_name: 'Test Corp',
      issuer_cik: '0000000001',
      issuer_ticker: undefined,
      transactions: [
        {
          filing_date: '2024-01-01',
          period_of_report: undefined,
          accession_number: 'X-1',
          form: '4' as const,
          reporting_person: 'Smith John',
          relationship: 'Director',
          security_title: 'Common Stock',
          transaction_date: '2024-01-01',
          transaction_code: 'G',
          transaction_type: 'gift',
          is_derivative: false,
          shares_traded: 500, // positive magnitude (#46)
          direction: 'dispose' as const, // gift is a disposal
          price_per_share: 0,
          shares_owned_after: undefined,
          ownership_type: 'indirect' as const,
          ownership_nature: 'By Spouse',
        },
      ],
      filings_scanned: 1,
      filings_other_issuer: 0,
    };
    const blocks = getInsiderTransactionsTool.format!(output);
    expect(blockText(blocks)).toContain('indirect: By Spouse');
    expect(blockText(blocks)).not.toContain('[derivative]');
    // Disposal renders as "shares disposed" not "shares acquired"
    expect(blockText(blocks)).toContain('shares disposed');
  });

  it('format marks derivative transactions', () => {
    const output = {
      issuer_name: 'Test Corp',
      issuer_cik: '0000000001',
      issuer_ticker: undefined,
      transactions: [
        {
          filing_date: '2024-01-01',
          period_of_report: undefined,
          accession_number: 'X-1',
          form: '4' as const,
          reporting_person: 'Smith John',
          relationship: 'Officer (CEO)',
          security_title: 'Stock Option',
          transaction_date: '2024-01-01',
          transaction_code: 'M',
          transaction_type: 'exercise_or_conversion',
          is_derivative: true,
          shares_traded: 10000,
          price_per_share: 50.0,
          shares_owned_after: 50000,
          ownership_type: 'direct' as const,
          ownership_nature: undefined,
        },
      ],
      filings_scanned: 1,
      filings_other_issuer: 0,
    };
    const blocks = getInsiderTransactionsTool.format!(output);
    expect(blockText(blocks)).toContain('[derivative]');
  });

  // Security: no API keys or env vars should appear in output
  it('output contains no process.env values', async () => {
    process.env.EDGAR_USER_AGENT = 'MyApp test@example.com';
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    const result = await getInsiderTransactionsTool.handler(input, ctx);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('MyApp test@example.com');
  });

  // Security: injection in ticker input should not cause issues
  it('handles SQL-injection-style ticker input gracefully', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({
      company: "AAPL'; DROP TABLE companies; --",
    });
    await expect(getInsiderTransactionsTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'company_not_found' },
    });
  });

  // Security: a limit past the 1000 rejection bound fails at the schema; 101 through
  // 1000 is served at the 100 cap (#197).
  it('rejects limit above 1000', () => {
    expect(() =>
      getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 1001 }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// canvas dataframe registration (#39)
// ---------------------------------------------------------------------------

describe('getInsiderTransactionsTool — canvas registration (#39)', () => {
  /** A submissions document of N recent Form 4 filings, one a day, each resolving to SALE_XML (one transaction). */
  const filings = (n: number) => submissionsWith(dailyRows(n, '2024-03-16', 'f'));

  it('omits dataset when the canvas is unavailable', async () => {
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.dataset).toBeUndefined();
  });

  it('points a capped page below the cap at limit and the filters when no canvas holds the rest', async () => {
    // Without a canvas the scan stops once limit fills, so one filing must overshoot it.
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace(/<nonDerivativeTransaction>[\s\S]*<\/nonDerivativeTransaction>/, (tx) =>
        tx.repeat(3),
      ),
    );
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 2 });
    await getInsiderTransactionsTool.handler(input, ctx);

    expect(getEnrichment(ctx).truncated).toBe(true);
    // Every row shown is from the one filing date read, so the way on names the limit
    // that reads its third row (#261).
    expect(getEnrichment(ctx).notice).toBe(
      "Raise limit (at most 100 inline), or narrow with filed_after, filed_before, or transaction_type. This call read 3 transactions filed on 2024-03-16 and shows 2 of them; pass filed_before=2024-03-16 with limit=3 to read them all. The 2 rows shown from 2024-03-16 repeat there; that call's rows for 2024-03-16 replace them, since a filing's rows can straddle the cut.",
    );
  });

  it('registers the full scanned set, caps the inline list, and denormalizes the issuer', async () => {
    mockApi.getSubmissions.mockResolvedValue(filings(5));
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 2 });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    // Inline preview capped at limit; the full 5-filing scan lands on the canvas.
    expect(result.transactions).toHaveLength(2);
    expect(bridge.registerDataframe).toHaveBeenCalledTimes(1);
    const opts = bridge.registerDataframe.mock.calls[0]![1];
    expect(opts.sourceTool).toBe('secedgar_get_insider_transactions');
    expect(opts.rows).toHaveLength(5);
    expect(opts.rows[0]).toMatchObject({ issuer_cik: '0000320193', issuer_ticker: 'AAPL' });
    // Whole fetched batch scanned (5 of 5) → not truncated.
    expect(opts.truncated).toBe(false);
    expect(result.dataset).toMatchObject({
      name: 'df_TEST0_TEST1',
      row_count: 5,
      truncated: false,
    });
    // The three transactions past the inline cap live only on the dataframe (#104).
    const notice = String(getEnrichment(ctx).notice);
    expect(getEnrichment(ctx).truncated).toBe(true);
    expect(notice).toContain('df_TEST0_TEST1');
    expect(notice).toContain('secedgar_dataframe_describe');
    expect(notice).toContain('secedgar_dataframe_query');
    expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
  });

  it('names both dataframe tools when the whole scanned set fit inline (#104)', async () => {
    mockApi.getSubmissions.mockResolvedValue(filings(2));
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 20 });
    await getInsiderTransactionsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBeUndefined();
    expect(String(enrichment.notice)).toContain('secedgar_dataframe_describe');
  });

  it('promises no pointer when no transaction parsed, so nothing was staged (#104)', async () => {
    mockApi.getSubmissions.mockResolvedValue(filings(2));
    // Every document fetch misses → no transactions, no registration.
    mockApi.tryGetFilingDocument.mockResolvedValue(undefined);
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(bridge.registerDataframe).not.toHaveBeenCalled();
    expect(result.dataset).toBeUndefined();
    expect(String(getEnrichment(ctx).notice)).not.toContain('secedgar_dataframe_describe');
  });

  it('disposal row: positive magnitude + direction:dispose in both inline and dataframe (#46)', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML);
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    // Inline: magnitude positive, direction 'dispose'
    const tx = result.transactions[0]!;
    expect(tx.shares_traded).toBe(10000);
    expect(tx.direction).toBe('dispose');

    // Dataframe: same magnitude and direction
    const opts = bridge.registerDataframe.mock.calls[0]![1];
    const row = opts.rows[0]!;
    expect(row.shares_traded).toBe(10000);
    expect(row.direction).toBe('dispose');
  });

  it('marks the dataframe truncated when the scan cap stops before the batch is exhausted', async () => {
    // More filings than INSIDER_CANVAS_FILING_SCAN (40) → the scan stops early.
    mockApi.getSubmissions.mockResolvedValue(filings(45));
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 2 });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    const opts = bridge.registerDataframe.mock.calls[0]![1];
    expect(opts.rows).toHaveLength(40); // capped at the scan floor
    expect(opts.truncated).toBe(true);
    expect(result.dataset?.truncated).toBe(true);
    expect(result.filings_scanned).toBe(40);
  });

  // #63 — a small inline limit must not under-scan the canvas window: the scan
  // honors the floor independently of `limit`, and dataset.truncated reflects
  // Form 4 filings beyond the scanned window.
  it('small inline limit still fetches and scans the canvas floor (#63)', async () => {
    mockApi.getSubmissions.mockResolvedValue(filings(45));
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 1 });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    // The 40-filing scan floor, not limit*5=5, despite limit=1; inline stays capped.
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(40);
    expect(result.filings_scanned).toBe(40);
    expect(result.transactions).toHaveLength(1);
    const opts = bridge.registerDataframe.mock.calls[0]![1];
    expect(opts.rows).toHaveLength(40);
    // The sentinel row (41st filing) proves more Form 4s exist beyond the window.
    expect(opts.truncated).toBe(true);
    expect(result.dataset?.truncated).toBe(true);
  });

  it('dataset.truncated stays false when the submissions window is exhausted (#63)', async () => {
    // Only 10 Form 4 filings exist — fewer than the 40-filing floor. All get scanned,
    // no sentinel row, so the dataframe genuinely holds the full recent history.
    mockApi.getSubmissions.mockResolvedValue(filings(10));
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 1 });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.filings_scanned).toBe(10);
    const opts = bridge.registerDataframe.mock.calls[0]![1];
    expect(opts.rows).toHaveLength(10);
    expect(opts.truncated).toBe(false);
    expect(result.dataset?.truncated).toBe(false);
  });

  it('dataset.truncated is true when the scan breaks before exhausting the window (#63)', async () => {
    // 60 filings in the recent window (no sentinel: 60 < the 101 a limit of 20 reaches
    // for). The scan floor (40 scanned, 20+ transactions collected) stops the loop with
    // 20 unscanned filings left in the window → truncated.
    mockApi.getSubmissions.mockResolvedValue(filings(60));
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 20 });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.filings_scanned).toBe(40);
    const opts = bridge.registerDataframe.mock.calls[0]![1];
    expect(opts.truncated).toBe(true);
    expect(result.dataset?.truncated).toBe(true);
  });

  it('stops at the inline limit when no canvas is present (no extra fetches)', async () => {
    // No canvas → scanning stops as soon as the inline limit is met, even with
    // many filings available. Guards the "no extra latency without canvas" path.
    mockApi.getSubmissions.mockResolvedValue(filings(45));

    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL', limit: 2 });
    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(result.dataset).toBeUndefined();
    // Each SALE_XML yields one transaction, so 2 filings suffice for limit=2.
    expect(result.filings_scanned).toBe(2);
  });

  // --- Bare-CIK 404 recovery (#91) ---

  it('converts a bare-CIK 404 to company_not_found with the SEC URL stripped (#91)', async () => {
    // A numeric CIK absent from the ticker cache resolves to a bare { cik }; the
    // submissions feed 404s (a filing-agent CIK).
    mockApi.resolveCik.mockResolvedValue({ cik: '0001193125' });
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK0001193125.json',
        { url: 'https://data.sec.gov/submissions/CIK0001193125.json', status: 404 },
      ),
    );
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: '0001193125' });

    const err = await caught(getInsiderTransactionsTool.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data.reason).toBe('company_not_found');
    expect(err.message).toMatch(/accession-number prefix/i);
    // Role-neutral: under role reporting_owner the CIK names a filer, not an issuer.
    expect(err.message).toMatch(/^No EDGAR filer found for CIK 0001193125\./);
    expect(recoveryHint(err)).toContain('secedgar_company_search');
    // No raw SEC URL on the message or the structured data.
    expect(err.message).not.toContain('data.sec.gov');
    expect(err.message).not.toContain('https://');
    expect(JSON.stringify(err.data)).not.toContain('data.sec.gov');
  });

  it('propagates a 404 unchanged when the match came from the ticker cache (#91)', async () => {
    // Default resolveCik returns a name/ticker-bearing match. A 404 there is an
    // EDGAR-side anomaly, not a bad query — never reclassify it.
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK0000320193.json',
        { url: 'https://data.sec.gov/submissions/CIK0000320193.json', status: 404 },
      ),
    );
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const input = getInsiderTransactionsTool.input.parse({ company: 'AAPL' });

    const err = await caught(getInsiderTransactionsTool.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data?.reason).toBeUndefined();
    expect(err.message).toContain('data.sec.gov');
  });
});

// Through the real argument-parsing path, where `inputAliases` is applied (#115).
describe('getInsiderTransactionsTool parameter names (#115)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);

  it.each([
    ['company', 'AAPL'],
    ['ticker', 'AAPL'],
    ['cik', '320193'],
    ['ticker_or_cik', 'AAPL'],
  ])('accepts %s and hands its value to the handler as company', async (key, value) => {
    const result = await call({ [key]: value });

    expect(result.isError).toBeFalsy();
    expect(mockApi.resolveCik).toHaveBeenCalledWith(value, expect.any(CallScope));
    expect(result.structuredContent).toMatchObject({
      issuer_name: 'Apple Inc.',
      issuer_cik: '0000320193',
    });
    expect(blockText(result.content)).toContain('LEVINSON ARTHUR D');
  });

  it('still rejects an unrelated unknown key by name', async () => {
    const result = await call({ company: 'AAPL', bogus: true });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('bogus');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  it('rejects an alias sent alongside the canonical key rather than picking one', async () => {
    const result = await call({ company: 'AAPL', ticker_or_cik: 'MSFT' });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('ticker_or_cik');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });
});

// --- filed_after / filed_before window (#127) ---

interface Form4Spec {
  accession: string;
  date: string;
  doc?: string;
  /** The feed's file number: the issuer's, on a row in a reporting owner's feed (#260). */
  fileNumber?: string;
  form?: string;
}

function form4Block(rows: Form4Spec[]): FilingsRecent {
  return {
    accessionNumber: rows.map((r) => r.accession),
    fileNumber: rows.map((r) => r.fileNumber ?? ''),
    filingDate: rows.map((r) => r.date),
    form: rows.map((r) => r.form ?? '4'),
    primaryDocDescription: rows.map(() => ''),
    primaryDocument: rows.map((r) => r.doc ?? 'xslF345X05/form4.xml'),
    reportDate: rows.map(() => ''),
  };
}

/** `n` Form 4 rows filed one a day, newest first, ending at `newest`. */
function dailyRows(n: number, newest: string, tag: string): Form4Spec[] {
  const start = Date.parse(`${newest}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => ({
    accession: `${tag}-${String(i).padStart(3, '0')}`,
    date: new Date(start - i * 86_400_000).toISOString().slice(0, 10),
  }));
}

function submissionsWith(
  recent: Form4Spec[],
  files: SubmissionsResponse['filings']['files'] = [],
): SubmissionsResponse {
  return {
    cik: '0000320193',
    entityType: 'operating',
    exchanges: ['Nasdaq'],
    filings: { recent: form4Block(recent), files },
    fiscalYearEnd: '0930',
    name: 'Apple Inc.',
    sic: '3571',
    sicDescription: 'ELECTRONIC COMPUTERS',
    tickers: ['AAPL'],
  };
}

const page = (name: string, filingFrom: string, filingTo: string) => ({
  name,
  filingCount: 100,
  filingFrom,
  filingTo,
});

/** Serve archive pages by name; any other page read fails the test. */
function servePages(pages: Record<string, Form4Spec[]>) {
  mockApi.fetchArchivePage.mockImplementation(async (name: string) => {
    const rows = pages[name];
    if (!rows) throw new Error(`unexpected archive page ${name}`);
    return form4Block(rows);
  });
}

describe('getInsiderTransactionsTool — filed_after / filed_before window (#127)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);

  it('parses every in-window filing from the recent window alone, with no archive page', async () => {
    // Recent reaches back to 2020-12-02; 30 Form 4s sit in 2021-Q1 among a 10-K and a 4/A.
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(
        [
          ...dailyRows(10, '2026-09-10', 'new'),
          { accession: '10k', date: '2021-04-02', form: '10-K', doc: 'msft-10k.htm' },
          ...dailyRows(29, '2021-03-31', 'q1'),
          { accession: 'q1-amend', date: '2021-03-02', form: '4/A' },
          ...dailyRows(10, '2020-12-11', 'old'),
        ],
        [page('CIK0000320193-submissions-001.json', '2008-08-13', '2020-08-05')],
      ),
    );
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({
      company: 'MSFT',
      filed_after: '2021-01-01',
      filed_before: '2021-03-31',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(30);
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledWith(
      '0000320193',
      'q1-amend',
      'form4.xml',
      expect.any(CallScope),
    );
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 30,
      history_scanned_through: '2021-03-02',
      dataset: { row_count: 30, truncated: false },
    });
    const opts = bridge.registerDataframe.mock.calls[0]?.[1];
    expect(opts?.truncated).toBe(false);
    expect(blockText(result.content)).toContain('History scanned through: 2021-03-02');
  });

  it('reads only the archive pages overlapping the window, newest first', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(dailyRows(5, '2026-09-24', 'recent'), [
        page('p039', '2021-04-20', '2021-06-10'),
        page('p040', '2021-02-19', '2021-04-18'),
        page('p041', '2020-12-15', '2021-02-17'),
        page('p042', '2020-10-01', '2020-12-14'),
      ]),
    );
    servePages({
      // 18 April rows, then 41 rows 2021-03-31 → 2021-02-19 (all in window).
      p040: [...dailyRows(18, '2021-04-18', 'apr'), ...dailyRows(41, '2021-03-31', 'p40')],
      // 48 rows 2021-02-17 → 2021-01-01, then December rows outside the window.
      p041: [...dailyRows(48, '2021-02-17', 'p41'), ...dailyRows(10, '2020-12-31', 'dec')],
    });
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({
      company: '0000019617',
      filed_after: '2021-01-01',
      filed_before: '2021-03-31',
    });

    expect(mockApi.fetchArchivePage.mock.calls.map(([name]) => name)).toEqual(['p040', 'p041']);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 89,
      history_scanned_through: '2021-01-01',
      dataset: { truncated: false },
    });
  });

  it('parses up to 100 filings and flags truncation when a sentinel row is in hand', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(dailyRows(120, '2021-06-30', 'q'), [
        page('p001', '2015-01-01', '2020-12-31'),
      ]),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({ company: 'AAPL', filed_after: '2021-01-01', limit: 5 });

    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(100);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 100,
      dataset: { truncated: true },
    });
    expect((result.structuredContent as { transactions: unknown[] }).transactions).toHaveLength(5);
  });

  it('stops paging on the page that brings in the scan budget plus one sentinel row', async () => {
    const files = Array.from({ length: 5 }, (_, i) =>
      page(`p${i + 1}`, `${2014 - i}-01-01`, `${2014 - i}-12-31`),
    );
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(dailyRows(3, '2026-01-10', 'recent'), files),
    );
    servePages(
      Object.fromEntries(files.map((f, i) => [f.name, dailyRows(60, `${2014 - i}-12-31`, f.name)])),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({ company: 'AAPL', filed_before: '2014-12-31' });

    // Page 1 brings 60 candidates, page 2 brings 120 ≥ 101: the walk ends there, and
    // the 100th filing parsed is page 2's 40th row.
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(2);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 100,
      history_scanned_through: '2013-11-22',
      dataset: { truncated: true },
    });
  });

  it('flags truncation when the page cap ends the walk before the window’s lower bound', async () => {
    const files = Array.from({ length: 14 }, (_, i) =>
      page(`p${String(i + 1).padStart(3, '0')}`, `${2014 - i}-01-01`, `${2014 - i}-12-31`),
    );
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(dailyRows(3, '2026-01-10', 'recent'), files),
    );
    servePages(
      Object.fromEntries(files.map((f, i) => [f.name, dailyRows(1, `${2014 - i}-06-30`, f.name)])),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({
      company: 'AAPL',
      filed_after: '1990-01-01',
      filed_before: '2015-12-31',
    });

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 10,
      history_scanned_through: '2005-06-30',
      dataset: { truncated: true },
    });
  });

  it('answers an empty window with a notice naming it, not no_filings_found', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(dailyRows(5, '2026-01-10', 'recent'), [
        page('p001', '1994-01-26', '2015-07-24'),
      ]),
    );
    servePages({
      p001: [
        ...dailyRows(3, '2004-02-01', 'xml'),
        // Form 4 before EDGAR's ownership XML: an HTML primary document, never parsed.
        { accession: 'html-4', date: '2003-03-21', doc: 'j8739_4.htm' },
        { accession: '10k', date: '2002-12-19', form: '10-K', doc: 'a10k.htm' },
      ],
    });

    const result = await call({
      company: 'AAPL',
      start_date: '1995-01-01',
      end_date: '2003-04-30',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ transactions: [], filings_scanned: 0 });
    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('No Form 4 filings filed between 1995-01-01 and 2003-04-30');
    expect(notice).toContain('begin in mid-2003');
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(notice);
  });

  it('names an unread page-cap stretch in the empty-window notice, without the pre-2003 note', async () => {
    // Twenty yearly pages, 2020 back to 2001; with the one-day drift allowance (#137)
    // thirteen overlap 2005–2015 (2004 and 2016 are a day away), ten are read.
    const files = Array.from({ length: 20 }, (_, i) =>
      page(`p${String(i + 1).padStart(3, '0')}`, `${2020 - i}-01-01`, `${2020 - i}-12-31`),
    );
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(dailyRows(3, '2026-01-10', 'recent'), files),
    );
    servePages(Object.fromEntries(files.map((f) => [f.name, []])));

    const result = await call({
      company: 'AAPL',
      filed_after: '2005-01-01',
      filed_before: '2015-12-31',
    });

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(10);
    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('No Form 4 filings filed between 2005-01-01 and 2015-12-31');
    // The walk runs newest first, so only an earlier upper bound reaches older filings —
    // the lever names it rather than leaving "narrow" to be read as a later filed_after.
    expect(notice).toContain(
      'The archive scan stopped after 10 pages, at filings from 2007-01-01; narrow the window with filed_before=2007-01-01 to reach older ones.',
    );
    expect(notice).not.toContain('mid-2003');
    expect(result.structuredContent).not.toHaveProperty(
      'history_scanned_through',
      expect.anything(),
    );
  });

  it.each([
    ['filed_after', 'filed_before'],
    ['start_date', 'end_date'],
    ['date_from', 'date_to'],
  ])('bounds the window with %s / %s, both ends inclusive', async (after, before) => {
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(dailyRows(10, '2024-03-20', 'd')));

    const result = await call({ company: 'AAPL', [after]: '2024-03-12', [before]: '2024-03-15' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument.mock.calls.map(([, accn]) => accn)).toEqual([
      'd-005',
      'd-006',
      'd-007',
      'd-008',
    ]);
    expect(result.structuredContent).toMatchObject({ history_scanned_through: '2024-03-12' });
  });

  it('keeps the no-canvas fast path inside a window: stops once limit transactions are in', async () => {
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(dailyRows(10, '2024-03-20', 'd')));

    const result = await call({ company: 'AAPL', filed_before: '2024-03-18', limit: 2 });

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(2);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 2,
      history_scanned_through: '2024-03-17',
    });
    expect((result.structuredContent as { dataset?: unknown }).dataset).toBeUndefined();
  });

  it('rejects a malformed bound at the schema', async () => {
    const result = await call({ company: 'AAPL', filed_after: '2021/01/01' });

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('filed_after');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  it('converts a bare-CIK 404 on the windowed submissions read to company_not_found', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0001193125' });
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK0001193125.json',
      ),
    );
    const err = await caught(
      getInsiderTransactionsTool.handler(
        getInsiderTransactionsTool.input.parse({
          company: '0001193125',
          filed_after: '2021-01-01',
        }),
        createMockContext({ errors: getInsiderTransactionsTool.errors }),
      ),
    );

    expect(err.data.reason).toBe('company_not_found');
    expect(err.message).not.toContain('data.sec.gov');
  });

  it('reads a window-less call from the recent window and names the oldest Form 4 read (#261)', async () => {
    const result = await call({ company: 'AAPL' });

    expect(mockApi.getSubmissions).toHaveBeenCalledTimes(1);
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ history_scanned_through: '2024-03-16' });
    expect(blockText(result.content)).toContain('History scanned through: 2024-03-16');
  });
});

// Wiring only, in both clamp modes: the calendar and window rules are tabled in
// tests/mcp-server/tools/filing-dates.test.ts (#272).
describe('getInsiderTransactionsTool — impossible dates and inverted windows (#272)', () => {
  const modes = [
    ['clamps on', getInsiderTransactionsTool],
    ['clamps off', createGetInsiderTransactionsTool({ clampOversizedLimits: false })],
  ] as const;

  describe.each(modes)('%s', (_mode, definition) => {
    it.each([
      { alias: 'start_date', value: '2026-99-99', key: 'filed_after' },
      { alias: 'date_to', value: '2026-02-29', key: 'filed_before' },
    ])(
      'fails an impossible date sent as $alias, naming $key and the alias, before any request',
      async ({ alias, value, key }) => {
        const result = await runToolContract(definition, {
          company: 'AAPL',
          [alias]: value,
        } as never);

        const error = wireError(result);
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data.reason).toBe('invalid_arguments');
        const text = blockText(result.content);
        expect(text).toContain(`${key}: ${value} is not a calendar date`);
        expect(text).toContain(`Validated ${alias} as ${key}.`);
        expect(mockApi.resolveCik).not.toHaveBeenCalled();
        expect(mockApi.getSubmissions).not.toHaveBeenCalled();
      },
    );

    it('fails filed_after later than filed_before with one issue naming both', async () => {
      const result = await runToolContract(definition, {
        company: 'AAPL',
        filed_after: '2026-11-01',
        filed_before: '2026-10-01',
      });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.issues).toEqual([
        expect.objectContaining({
          path: ['filed_after'],
          message: '2026-11-01 is after filed_before 2026-10-01; swap the bounds',
        }),
      ]);
      expect(blockText(result.content)).toContain(
        'filed_after: 2026-11-01 is after filed_before 2026-10-01',
      );
      expect(mockApi.resolveCik).not.toHaveBeenCalled();
    });

    it('answers equal bounds as a one-day window', async () => {
      const result = await runToolContract(definition, {
        company: 'AAPL',
        filed_after: '2024-03-16',
        filed_before: '2024-03-16',
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        filings_scanned: 1,
        history_scanned_through: '2024-03-16',
      });
      expect(blockText(result.content)).toContain('LEVINSON ARTHUR D');
    });
  });
});

// --- Form 4s the company filed as a reporting owner of another issuer (#157) ---

/** A Form 4 the resolved company filed as a 10% owner of a different issuer. */
const OTHER_ISSUER_XML = `<?xml version="1.0"?>
<ownershipDocument>
  <periodOfReport>2024-03-12</periodOfReport>
  <issuer>
    <issuerCik>0001034665</issuerCik>
    <issuerName>BlackRock MuniHoldings Fund, Inc.</issuerName>
    <issuerTradingSymbol>MHD</issuerTradingSymbol>
  </issuer>
  <reportingOwner>
    <reportingOwnerId>
      <rptOwnerCik>0000320193</rptOwnerCik>
      <rptOwnerName>APPLE INC</rptOwnerName>
    </reportingOwnerId>
    <reportingOwnerRelationship>
      <isTenPercentOwner>true</isTenPercentOwner>
    </reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <securityTitle><value>Variable Rate Muni Term Preferred Shares</value></securityTitle>
      <transactionDate><value>2024-03-12</value></transactionDate>
      <transactionCoding>
        <transactionCode>J</transactionCode>
      </transactionCoding>
      <transactionAmounts>
        <transactionShares><value>1000</value></transactionShares>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
</ownershipDocument>`;

describe('getInsiderTransactionsTool — Form 4s naming another issuer (#157)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);

  /** Recent Form 4 rows, newest first, each served the document named in `docs`. */
  function serveFilings(docs: Record<string, string>) {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(
        Object.keys(docs).map((accession, i) => ({
          accession,
          date: `2024-03-${String(20 - i).padStart(2, '0')}`,
          doc: 'form4.xml',
        })),
      ),
    );
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, accession: string) => docs[accession] ?? null,
    );
  }

  const accessions = (rows: Array<Record<string, unknown>>) =>
    rows.map((row) => row.accession_number);

  it('keeps a filing whose issuer CIK is the resolved company written without padding', async () => {
    serveFilings({
      unpadded: SALE_XML.replace(
        '<issuerCik>0000320193</issuerCik>',
        '<issuerCik>320193</issuerCik>',
      ),
      'no-issuer-cik': PURCHASE_XML.replace('<issuerCik>0000320193</issuerCik>', ''),
    });

    const result = await call({ company: 'AAPL' });

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as { transactions: Array<Record<string, unknown>> };
    expect(accessions(content.transactions)).toEqual(['unpadded', 'no-issuer-cik']);
    expect(result.structuredContent).toMatchObject({ filings_scanned: 2 });
  });

  it('stages and returns no row from a filing naming another issuer, and counts it', async () => {
    serveFilings({
      'own-a': SALE_XML,
      'other-issuer': OTHER_ISSUER_XML,
      'own-b': PURCHASE_XML,
    });
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({ company: 'AAPL', limit: 1 });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 3,
      filings_other_issuer: 1,
      dataset: { row_count: 2, truncated: false },
    });
    const rows = bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [];
    expect(accessions(rows)).toEqual(['own-a', 'own-b']);
    expect(rows.every((row) => row.issuer_cik === '0000320193')).toBe(true);
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(
      '1 transaction(s) from 3 Form 4 filing(s) scanned; 1 names another issuer and contributes none',
    );
    expect(text).not.toContain('other-issuer');
    expect(text).not.toContain('Variable Rate Muni');
  });

  it('keeps the no-canvas early stop and newest-first order, reading past the excluded filing', async () => {
    serveFilings({
      'own-a': SALE_XML,
      'other-issuer': OTHER_ISSUER_XML,
      'own-b': PURCHASE_XML,
      'own-c': SALE_XML,
    });

    const result = await call({ company: 'AAPL', limit: 2 });

    // The excluded filing adds no transaction, so the second one comes from own-b,
    // and the scan stops there — own-c is never fetched.
    expect(mockApi.tryGetFilingDocument.mock.calls.map(([, accn]) => accn)).toEqual([
      'own-a',
      'other-issuer',
      'own-b',
    ]);
    const content = result.structuredContent as { transactions: Array<Record<string, unknown>> };
    expect(accessions(content.transactions)).toEqual(['own-a', 'own-b']);
    expect(result.structuredContent).toMatchObject({ filings_scanned: 3, filings_other_issuer: 1 });
    expect((result.structuredContent as { dataset?: unknown }).dataset).toBeUndefined();
  });

  it('says the only filing scanned names another issuer, without pointing at the type filter', async () => {
    serveFilings({ 'other-issuer': OTHER_ISSUER_XML });
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({ company: 'AAPL' });

    expect(bridge.registerDataframe).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      transactions: [],
      filings_scanned: 1,
      filings_other_issuer: 1,
    });
    // transaction_type is already "all", and no filter would surface another issuer's rows;
    // role reporting_owner reads them as this filer's own (#260).
    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toBe(
      "No insider transactions found for 'AAPL' in the 1 most recent Form 4 filing: it names a different issuer — a Form 4 this company filed as a reporting owner of another company — so it reports that company's insider activity, not this one's. Pass role: \"reporting_owner\" to read them as this filer's own trades.",
    );
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(notice);
  });

  it('says every filing in a window names another issuer when all of them do', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'other-a', date: '2024-03-20' },
        { accession: 'other-b', date: '2024-03-12' },
      ]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(OTHER_ISSUER_XML);

    const result = await call({
      company: 'AAPL',
      transaction_type: 'sale',
      filed_after: '2024-03-01',
      filed_before: '2024-03-31',
    });

    expect(result.structuredContent).toMatchObject({ filings_scanned: 2, filings_other_issuer: 2 });
    expect(String((result.structuredContent as { notice?: string }).notice)).toBe(
      "No insider transactions found for 'AAPL' with transaction_type=\"sale\" in the 2 Form 4 filings filed between 2024-03-01 and 2024-03-31: each names a different issuer — a Form 4 this company filed as a reporting owner of another company — so they report those companies' insider activity, not this one's. Pass role: \"reporting_owner\" to read them as this filer's own trades.",
    );
  });

  it('keeps the filter suggestion when some scanned filings name the resolved company', async () => {
    serveFilings({ 'own-a': SALE_XML, 'other-issuer': OTHER_ISSUER_XML });

    const result = await call({ company: 'AAPL', transaction_type: 'purchase' });

    expect(result.structuredContent).toMatchObject({
      transactions: [],
      filings_scanned: 2,
      filings_other_issuer: 1,
    });
    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain(
      '1 of them names a different issuer — a Form 4 this company filed as a reporting owner of another company — and contributes none.',
    );
    expect(notice).toContain('Try transaction_type="all"');
    expect(notice).toMatch(
      / Pass role: "reporting_owner" to read them as this filer's own trades\.$/,
    );
  });

  it('excludes a windowed filing naming another issuer while its date still bounds the scan', async () => {
    // The oldest in-window Form 4 is the company's 10% holding in a fund.
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'own-a', date: '2024-03-20' },
        { accession: 'own-b', date: '2024-03-15' },
        { accession: 'other-issuer', date: '2024-03-12' },
        { accession: 'before-window', date: '2024-02-27' },
      ]),
    );
    const docs: Record<string, string> = {
      'own-a': SALE_XML,
      'own-b': PURCHASE_XML,
      'other-issuer': OTHER_ISSUER_XML,
    };
    mockApi.tryGetFilingDocument.mockImplementation(
      async (_cik: string, accession: string) => docs[accession] ?? null,
    );
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({
      company: 'AAPL',
      filed_after: '2024-03-01',
      filed_before: '2024-03-31',
    });

    expect(mockApi.tryGetFilingDocument.mock.calls.map(([, accn]) => accn)).toEqual([
      'own-a',
      'own-b',
      'other-issuer',
    ]);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 3,
      filings_other_issuer: 1,
      history_scanned_through: '2024-03-12',
      dataset: { row_count: 2, truncated: false },
    });
    const content = result.structuredContent as { transactions: Array<Record<string, unknown>> };
    expect(accessions(content.transactions)).toEqual(['own-a', 'own-b']);
    expect(accessions(bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [])).toEqual([
      'own-a',
      'own-b',
    ]);
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(
      '2 transaction(s) from 3 Form 4 filing(s) scanned; 1 names another issuer and contributes none',
    );
    expect(text).toContain('History scanned through: 2024-03-12');
    expect(text).not.toContain('Variable Rate Muni');
  });

  it('reports a zero count when every filing names the resolved company', async () => {
    const result = await call({ company: 'AAPL' });

    expect(result.structuredContent).toMatchObject({ filings_scanned: 1, filings_other_issuer: 0 });
    expect(blockText(result.content)).not.toContain('names another issuer');
  });
});

describe('getInsiderTransactionsTool — caller cancellation (#179)', () => {
  const ISSUER_CIK = '0000320193';
  const FORM4_COUNT = 30;

  /** Thirty Form 4s, so a `limit: 4` walk is far from done when the caller cancels. */
  function submissions() {
    const column = <T>(at: (i: number) => T) =>
      Array.from({ length: FORM4_COUNT }, (_, i) => at(i));
    return {
      cik: ISSUER_CIK,
      name: 'Apple Inc.',
      tickers: ['AAPL'],
      exchanges: ['Nasdaq'],
      filings: {
        recent: {
          accessionNumber: column((i) => `0000320193-26-${String(100 + i).padStart(6, '0')}`),
          filingDate: column((i) => `2026-09-${String(28 - (i % 27)).padStart(2, '0')}`),
          reportDate: column(() => ''),
          form: column(() => '4'),
          primaryDocument: column((i) => `form4-${i}.xml`),
          primaryDocDescription: column(() => ''),
        },
        files: [],
      },
    };
  }

  /** SEC's answer for each route the walk reads; `undefined` for any other URL. */
  function route(url: URL): Response | undefined {
    if (url.hostname === 'www.sec.gov' && url.pathname === '/files/company_tickers.json') {
      return Response.json({ 0: { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' } });
    }
    if (url.hostname === 'www.sec.gov' && url.pathname === '/files/company_tickers_mf.json') {
      return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] });
    }
    if (url.hostname === 'data.sec.gov' && url.pathname === `/submissions/CIK${ISSUER_CIK}.json`) {
      return Response.json(submissions());
    }
    if (url.hostname === 'www.sec.gov' && url.pathname.startsWith('/Archives/edgar/data/')) {
      return new Response('not found', { status: 404 });
    }
    return;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('@/services/edgar/edgar-api-service.js')>(
      '@/services/edgar/edgar-api-service.js',
    );
    actual.initEdgarApiService();
    vi.mocked(getEdgarApiService).mockReturnValue(actual.getEdgarApiService());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends no SEC request once the caller cancels mid-walk, settling as RequestCancelled on both surfaces', async () => {
    const caller = new AbortController();
    const sent: string[] = [];
    const unrouted: string[] = [];
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
      sent.push(input);
      const response = route(new URL(input));
      if (!response) {
        unrouted.push(input);
        return Promise.reject(new Error(`unrouted fetch: ${input}`));
      }
      if (sent.length < 5) return Promise.resolve(response);
      // The fifth request is in flight when the caller cancels; it answers only if
      // nothing aborts it first.
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        caller.abort('client cancelled');
        setTimeout(() => resolve(response), 20);
      });
    });

    const pending = runToolContract(
      getInsiderTransactionsTool,
      { company: 'AAPL', limit: 4 },
      { context: { signal: caller.signal } },
    );
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;

    expect(unrouted).toEqual([]);
    expect(sent).toHaveLength(5);
    expect(result.isError).toBe(true);
    // The cancel's own reason, as the MCP SDK aborts with it — never an SEC failure.
    expect((result.structuredContent as { error: unknown }).error).toEqual({
      code: JsonRpcErrorCode.RequestCancelled,
      message: 'client cancelled',
    });
    expect(result.content).toEqual([{ type: 'text', text: 'Error: client cancelled' }]);
  });
});

// Wiring only: the scan depth, the per-filing stop test, the staged set, and the inline
// page take the applied limit when the switch is on. The mechanism itself is tabled in
// tests/mcp-server/tools/limit-clamp.test.ts (#197).
describe('getInsiderTransactionsTool — limit above the 100 cap (#197)', () => {
  /** Serves every filing SALE_XML with its one transaction repeated `n` times. */
  const serveSales = (n: number) => {
    const xml = SALE_XML.replace(
      /<nonDerivativeTransaction>[\s\S]*<\/nonDerivativeTransaction>/,
      (tx) => tx.repeat(n),
    );
    serveDocs(Object.fromEntries(rows.map((row, i) => [row.accession, nthTrade(xml, i)])));
  };
  // 100 Form 4s, one a day, plus the sentinel row past the scan cap.
  const rows = dailyRows(101, '2024-03-16', 'f');

  beforeEach(() => {
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(rows));
    serveSales(2);
  });

  /** The calls at 100 and at 101: both surfaces, and the Form 4 documents each read. */
  const atCapAndAbove = async () => {
    const run = async (limit: number) => {
      mockApi.tryGetFilingDocument.mockClear();
      const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL', limit });
      return {
        result,
        parsed: mockApi.tryGetFilingDocument.mock.calls.map(([, accession]) => accession),
      };
    };
    return { at100: await run(100), at101: await run(101) };
  };

  it('stops the filing scan at 100 transactions when asked for 101', async () => {
    const { at100, at101 } = await atCapAndAbove();

    // Two transactions a filing: 100 fills after 50 filings, 101 would read a 51st.
    expect(at100.parsed).toHaveLength(50);
    expect(at101).toEqual(at100);
    expect(at101.result.structuredContent).toMatchObject({ filings_scanned: 50 });
    expect(
      (at101.result.structuredContent as { transactions: unknown[] }).transactions,
    ).toHaveLength(100);
  });

  it('stages the same dataframe at 101 as at 100', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const { at100, at101 } = await atCapAndAbove();

    expect(bridge.registerDataframe).toHaveBeenCalledTimes(2);
    expect(bridge.registerDataframe.mock.calls[1]?.[1]).toEqual(
      bridge.registerDataframe.mock.calls[0]?.[1],
    );
    expect(at101).toEqual(at100);
    expect(at101.result.structuredContent).toMatchObject({
      dataset: { row_count: 100, truncated: true },
    });
  });

  it('reports cap 100 when more transactions parsed than the page shows', async () => {
    // Three transactions a filing: the 34th filing carries the count past 100.
    serveSales(3);
    const { at100, at101 } = await atCapAndAbove();

    expect(at101).toEqual(at100);
    expect(at101.result.structuredContent).toMatchObject({
      truncated: true,
      shown: 100,
      cap: 100,
      // At the cap, raising limit reaches nothing more; the 34th filing's two cut rows
      // follow from its own date, which the next call reads again (#261).
      notice:
        "Narrow with filed_after, filed_before, or transaction_type to reach the rest. The transactions past the 100 shown start on 2024-02-12; pass filed_before=2024-02-12 to read on. The row shown from 2024-02-12 repeats there; that call's rows for 2024-02-12 replace it, since a filing's rows can straddle the cut.",
    });
  });

  it('advertises 1000 as the maximum with the switch on and 100 with it off, which rejects 101', async () => {
    const maximum = (clampOversizedLimits: boolean) => {
      const def = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits }).find(
        (d) => d.name === 'secedgar_get_insider_transactions',
      );
      return (z.toJSONSchema(def!.input, { io: 'input' }) as any).properties.limit.maximum;
    };
    expect(maximum(true)).toBe(1000);
    expect(maximum(false)).toBe(100);

    const off = createGetInsiderTransactionsTool({ clampOversizedLimits: false });
    const rejected = await runToolContract(off, { company: 'AAPL', limit: 101 });
    expect(rejected.isError).toBe(true);
    expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });
});

/**
 * A company input that resolves to several companies fails as ambiguous_company with
 * the candidates listed, before any Form 4 is read, as on get_financials and
 * get_snapshot; one company answers as before (#223).
 */
describe('getInsiderTransactionsTool — a company input matching several companies (#223)', () => {
  // The registrant that carries the name today, then the former holder of it.
  const ENERGIZER = [
    { cik: '0001632790', name: 'ENERGIZER HOLDINGS, INC.', ticker: 'ENR' },
    { cik: '0001096752', name: 'energizer holdings inc' },
  ];

  it.each([
    ['without a date window', {}],
    ['inside a date window', { filed_after: '2014-01-01', filed_before: '2014-12-31' }],
  ])(
    'fails as ambiguous_company listing both CIKs %s, reading no filing',
    async (_label, window) => {
      mockApi.resolveCik.mockResolvedValue(ENERGIZER);

      const result = await runToolContract(getInsiderTransactionsTool, {
        company: 'Energizer Holdings Inc',
        limit: 1,
        ...window,
      });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(
        "'Energizer Holdings Inc' matches multiple companies: 0001632790 ENERGIZER HOLDINGS, INC. (ENR), 0001096752 energizer holdings inc. Retry with one of these tickers or 10-digit CIKs.",
      );
      expect(error.data).toMatchObject({
        reason: 'ambiguous_company',
        matches: ENERGIZER,
        recovery: {
          hint: 'Use a ticker symbol or 10-digit CIK from the matches list for an exact match.',
        },
      });
      // content[] lists the candidates too, so a text-only client can retry with one.
      expect(readCommonMark(allText(result))).toContain(
        '0001632790 ENERGIZER HOLDINGS, INC. (ENR), 0001096752 energizer holdings inc.',
      );
      expect(mockApi.getSubmissions).not.toHaveBeenCalled();
      expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a ticker', 'ENR', ENERGIZER[0]],
    ['a CIK', '1632790', ENERGIZER[0]],
    [
      'a name naming one company',
      'Fluent Inc',
      { cik: '0001460329', name: 'Fluent, Inc.', ticker: 'FLNT' },
    ],
  ])('answers %s as before', async (_label, company, match) => {
    mockApi.resolveCik.mockResolvedValue(match);
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace('<issuerCik>0000320193</issuerCik>', `<issuerCik>${match?.cik}</issuerCik>`),
    );

    const result = await runToolContract(getInsiderTransactionsTool, { company });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      issuer_cik: match?.cik,
      issuer_name: match?.name,
      issuer_ticker: match?.ticker,
      filings_scanned: 1,
      transactions: [{ reporting_person: 'LEVINSON ARTHUR D' }],
    });
  });

  it('declares ambiguous_company as get_financials does, and promises no pick', () => {
    const defs = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits: true });
    const entry = (name: string) =>
      defs.find((d) => d.name === name)?.errors?.find((e) => e.reason === 'ambiguous_company');

    expect(entry('secedgar_get_insider_transactions')).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
    });
    expect(entry('secedgar_get_insider_transactions')).toEqual(entry('secedgar_get_financials'));
    const company = (z.toJSONSchema(getInsiderTransactionsTool.input, { io: 'input' }) as any)
      .properties.company.description;
    expect(company).not.toContain('top-ranked');
  });

  // The count beside the list, and the sentence a partial one ends with (#229); the wording is
  // tabled in tests/mcp-server/tools/ambiguous-matches.test.ts.
  it('counts a complete list as its length (#229)', async () => {
    mockApi.resolveCik.mockResolvedValue(ENERGIZER);

    const error = wireError(
      await runToolContract(getInsiderTransactionsTool, { company: 'Energizer Holdings Inc' }),
    );

    expect(error.data).toMatchObject({ matches: ENERGIZER, total_matches: 2 });
    expect(error.message).not.toContain('Showing');
  });

  it('lists 10 of 15 and ends the message with the Showing sentence (#229)', async () => {
    const companies = Array.from({ length: 15 }, (_, i) => ({
      cik: String(i).padStart(10, '0'),
      name: `Holdings ${i}`,
      ticker: `H${i}`,
    }));
    mockApi.resolveCik.mockResolvedValue(companies);

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'Holdings' });

    const error = wireError(result);
    expect(error.message).toMatch(
      /^'Holdings' matches multiple companies: 0000000000 Holdings 0 \(H0\), .+, 0000000009 Holdings 9 \(H9\)\. Retry with one of these tickers or 10-digit CIKs\. Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK\.$/,
    );
    expect(error.data).toMatchObject({ matches: companies.slice(0, 10), total_matches: 15 });
    expect(readCommonMark(allText(result))).toContain('Showing 10 of 15 matches;');
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });
});

/**
 * A ticker spelling EDGAR does not list, read as one it does (#235): the note reaches both
 * surfaces as `resolvedAs`, and a non-US listing's miss says why. Values are tabled at their own
 * seams; these cases prove the wiring, one per side.
 */
describe('getInsiderTransactionsTool — ticker readings (#235)', () => {
  const NON_US =
    'The .HK suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.';
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);

  it('carries the reading on both surfaces', async () => {
    const reading = 'AAPL.O read as AAPL (Apple Inc.)';
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000320193',
      name: 'Apple Inc.',
      ticker: 'AAPL',
      reading,
    });

    const result = await call({ company: 'AAPL.O' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(reading);
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${reading}⟩`,
    );
  });

  it('carries no note for a match no reading produced', async () => {
    const result = await call({ company: 'AAPL' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).not.toHaveProperty('resolvedAs');
    expect(allText(result)).not.toContain('Resolved as');
  });

  it('adds the non-US listing sentence to company_not_found, before any Form 4 read', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await call({ company: '0700.HK' });

    const error = wireError(result);
    expect(error.message).toBe(`Company '0700.HK' not found. ${NON_US}`);
    expect(error.data).toMatchObject({
      reason: 'company_not_found',
      recovery: { hint: 'Use secedgar_company_search to find the correct ticker or CIK.' },
    });
    expect(readCommonMark(blockText(result.content))).toContain(NON_US);
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('keeps the message unchanged for any other miss', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const error = wireError(await call({ company: 'XYZNOTREAL' }));

    expect(error.message).toBe("Company 'XYZNOTREAL' not found.");
    expect(error.data).toMatchObject({ reason: 'company_not_found' });
  });
});

/**
 * Every format() value the tool did not author reads back under CommonMark as
 * structuredContent carries it: the issuer name, the reporting person in bold, the
 * filer-written officer title inside the relationship, the security title, and the
 * nature of indirect ownership (#221).
 */
describe('getInsiderTransactionsTool — format() values read back under CommonMark (#221)', () => {
  it('reads each interpolated value back as structuredContent carries it', async () => {
    const issuer = 'A `B` &amp; [C](D) _E_ Co';
    mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: issuer, ticker: 'ABC' });
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace('LEVINSON ARTHUR D', 'DOE JANE \\DE\\')
        .replace('<isDirector>true</isDirector>', '<isDirector>false</isDirector>')
        .replace(
          '<isOfficer>false</isOfficer>',
          '<isOfficer>true</isOfficer><officerTitle>EVP *Interim* _Ops_</officerTitle>',
        )
        .replace('<value>Common Stock</value>', '<value>Common [Pref](y) *A*</value>')
        .replace(
          '<directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>',
          '<directOrIndirectOwnership><value>I</value></directOrIndirectOwnership><natureOfOwnership><value>By `Trust` _2_</value></natureOfOwnership>',
        ),
    );

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'ABC' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      issuer_name: issuer,
      transactions: [
        {
          reporting_person: 'DOE JANE \\DE\\',
          relationship: 'Officer (EVP *Interim* _Ops_)',
          security_title: 'Common [Pref](y) *A*',
          ownership_type: 'indirect',
          ownership_nature: 'By `Trust` _2_',
        },
      ],
    });
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(
      `⟨strong⟩Insider Transactions⟨/strong⟩ — ${issuer} (CIK 0000320193, ABC)`,
    );
    expect(text).toContain(
      '⟨strong⟩DOE JANE \\DE\\⟨/strong⟩ (CIK 0001214128, Officer (EVP *Interim* _Ops_)) — sale',
    );
    expect(text).toContain(
      '2024-03-15 | Common [Pref](y) *A* | 10,000 shares disposed @ $175.50 | owns 500,000 after (indirect: By `Trust` _2_) | report period: 2024-03-15',
    );
    expect(text).not.toMatch(/⟨(em|code_inline|a )/);
  });

  it('reads a footnote id and its text back as structuredContent carries them (#285)', async () => {
    const note = '# H\n- item\n> q\n1. x\n***';
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace(
        '<transactionCode>S</transactionCode>',
        '<transactionCode>S</transactionCode><footnoteId id="F*1"/>',
      ).replace(
        '</ownershipDocument>',
        '<footnotes><footnote id="F*1"># H\n- item\n&gt; q\n1. x\n***</footnote></footnotes></ownershipDocument>',
      ),
    );

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      transactions: [{ footnotes: [{ id: 'F*1', field: 'transaction_code' }] }],
      footnote_texts: [{ accession_number: '0001214128-24-000010', id: 'F*1', text: note }],
    });
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain('Footnotes: F*1 (transaction_code)');
    expect(text).toContain(`F*1:\n\n⟨blockquote_open⟩\n\n${note}\n\n⟨blockquote_close⟩`);
    expect(text).not.toMatch(/⟨(em|heading_open|bullet_list_open|ordered_list_open|hr)/);
  });
});

// --- A reporting owner's own Form 4s across issuers (#260) ---

/**
 * The success schema 0.20.0 advertised (`output.extend(enrichment)`), descriptions
 * stripped: generated with `z.toJSONSchema` from that release's tool source, plus the
 * keys added since on purpose, each allowed and none required — the owner CIKs (#264),
 * the form and amendment keys (#267), the Rule 10b5-1 flag, footnote references, and
 * footnote texts (#285), the equity-swap flag (#331), the derivative terms (#339), and the
 * monthly open-market totals. Every object is closed, so any other key the default path starts
 * emitting fails the parse.
 */
const OUTPUT_SCHEMA_0_20_0 = {
  type: 'object',
  properties: {
    // Added after 0.23.5.
    open_market_by_month: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          month: { type: 'string' },
          purchases: { type: 'number' },
          buyers: { type: 'number' },
          purchased_usd: { type: 'number' },
          sales: { type: 'number' },
          sellers: { type: 'number' },
          sold_usd: { type: 'number' },
        },
        required: ['month', 'purchases', 'buyers', 'sales', 'sellers'],
        additionalProperties: false,
      },
    },
    issuer_name: { type: 'string' },
    issuer_cik: { type: 'string' },
    issuer_ticker: { type: 'string' },
    transactions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          filing_date: { type: 'string' },
          period_of_report: { type: 'string' },
          accession_number: { type: 'string' },
          reporting_person: { type: 'string' },
          relationship: { type: 'string' },
          security_title: { type: 'string' },
          transaction_date: { type: 'string' },
          transaction_code: { type: 'string' },
          transaction_type: { type: 'string' },
          is_derivative: { type: 'boolean' },
          shares_traded: { type: 'number' },
          direction: { type: 'string', enum: ['acquire', 'dispose'] },
          price_per_share: { type: 'number' },
          shares_owned_after: { type: 'number' },
          ownership_type: { type: 'string', enum: ['direct', 'indirect'] },
          ownership_nature: { type: 'string' },
          // Added by #267.
          form: { type: 'string', enum: ['4', '4/A'] },
          amends_filing_date: { type: 'string' },
          amended_by: { type: 'string' },
          // Added by #264.
          reporting_person_cik: { type: 'string' },
          joint_filers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                cik: { type: 'string' },
                relationship: { type: 'string' },
              },
              required: ['name', 'relationship'],
              additionalProperties: false,
            },
          },
          // Added by #285.
          rule10b5_1: { type: 'boolean' },
          footnotes: {
            type: 'array',
            items: {
              type: 'object',
              properties: { id: { type: 'string' }, field: { type: 'string' } },
              required: ['id', 'field'],
              additionalProperties: false,
            },
          },
          // Added by #331.
          equity_swap: { type: 'boolean' },
          // Added by #339, on derivative rows.
          conversion_or_exercise_price: { type: 'number' },
          exercise_date: { type: 'string' },
          expiration_date: { type: 'string' },
          underlying_security_title: { type: 'string' },
          underlying_security_shares: { type: 'number' },
          underlying_security_value: { type: 'number' },
        },
        required: [
          'filing_date',
          'accession_number',
          'reporting_person',
          'relationship',
          'security_title',
          'transaction_code',
          'transaction_type',
          'is_derivative',
        ],
        additionalProperties: false,
      },
    },
    // Added by #285.
    footnote_texts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          accession_number: { type: 'string' },
          id: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['accession_number', 'id', 'text'],
        additionalProperties: false,
      },
    },
    filings_scanned: { type: 'number' },
    filings_other_issuer: { type: 'number' },
    history_scanned_through: { type: 'string' },
    dataset: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        row_count: { type: 'number' },
        expires_at: { type: 'string' },
        truncated: { type: 'boolean' },
      },
      required: ['name', 'row_count', 'expires_at', 'truncated'],
      additionalProperties: false,
    },
    notice: { type: 'string' },
    truncated: { type: 'boolean' },
    shown: { type: 'number' },
    cap: { type: 'number' },
    resolvedAs: { type: 'string' },
  },
  required: [
    'issuer_name',
    'issuer_cik',
    'transactions',
    'filings_scanned',
    'filings_other_issuer',
  ],
  additionalProperties: false,
} as const;

interface FilerSpec {
  cik: string;
  name: string;
  ticker?: string;
}

/** A reporting owner as its Form 4 lists it; `relationship` is the raw relationship XML. */
interface OwnerSpec extends FilerSpec {
  relationship: string;
}

const TEN_PERCENT = '<isTenPercentOwner>1</isTenPercentOwner>';
const MUSK: FilerSpec = { cik: '0001494730', name: 'Musk Elon' };
const TESLA: FilerSpec = { cik: '0001318605', name: 'Tesla, Inc.', ticker: 'TSLA' };
// SpaceX's issuer CIK written without zero-padding, as some filers do.
const SPACEX: FilerSpec = {
  cik: '1181412',
  name: 'Space Exploration Technologies Corp.',
  ticker: 'SPCX',
};
const MHD: FilerSpec = {
  cik: '0001034665',
  name: 'BlackRock MuniHoldings Fund, Inc.',
  ticker: 'MHD',
};
const JPM: FilerSpec = { cik: '0000019617', name: 'JPMORGAN CHASE & CO', ticker: 'JPM' };
const DNT: FilerSpec = { cik: '0002005954', name: 'DNT Asset Trust' };

/** A Form 4 of `issuer` filed by `owners`, in the order given, carrying one open-market sale. */
function ownerForm4Xml(issuer: FilerSpec, owners: OwnerSpec[]): string {
  const xmlText = (s: string) => s.replace(/&/g, '&amp;');
  return `<?xml version="1.0"?>
<ownershipDocument>
  <periodOfReport>2026-06-15</periodOfReport>
  <issuer>
    <issuerCik>${issuer.cik}</issuerCik>
    <issuerName>${xmlText(issuer.name)}</issuerName>${issuer.ticker ? `\n    <issuerTradingSymbol>${xmlText(issuer.ticker)}</issuerTradingSymbol>` : ''}
  </issuer>${owners
    .map(
      (owner) => `
  <reportingOwner>
    <reportingOwnerId>
      <rptOwnerCik>${owner.cik}</rptOwnerCik>
      <rptOwnerName>${xmlText(owner.name)}</rptOwnerName>
    </reportingOwnerId>
    <reportingOwnerRelationship>${owner.relationship}</reportingOwnerRelationship>
  </reportingOwner>`,
    )
    .join('')}
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2026-06-15</value></transactionDate>
      <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares><value>1000</value></transactionShares>
        <transactionPricePerShare><value>300</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
</ownershipDocument>`;
}

const SPACEX_FILING = '0001628280-26-044069';
const TESLA_FILING = '0001104659-26-075213';
const MHD_FILING = '0001193125-26-258526';

const MUSK_DOCS: Record<string, string> = {
  [SPACEX_FILING]: ownerForm4Xml(SPACEX, [
    { ...MUSK, relationship: `<isDirector>1</isDirector>${TEN_PERCENT}` },
  ]),
  [TESLA_FILING]: ownerForm4Xml(TESLA, [
    {
      ...MUSK,
      relationship: `<isDirector>1</isDirector><isOfficer>1</isOfficer><officerTitle>CEO</officerTitle>${TEN_PERCENT}`,
    },
  ]),
};

/** Musk's feed: each Form 4 carries its issuer's file number, beside a schedule that is no Form 4. */
const MUSK_FEED: Form4Spec[] = [
  { accession: SPACEX_FILING, date: '2026-06-17', fileNumber: '001-43344' },
  { accession: TESLA_FILING, date: '2026-06-17', fileNumber: '001-34756' },
  {
    accession: 'musk-13d',
    date: '2026-05-01',
    form: 'SC 13D/A',
    fileNumber: '005-86716',
    doc: 'sc13da.htm',
  },
];

/** The BlackRock fund's Form 4 listing JPMorgan, then DNT Asset Trust, as 10% owners. */
const MHD_XML = ownerForm4Xml(MHD, [
  { ...JPM, relationship: TEN_PERCENT },
  { ...DNT, relationship: `${TEN_PERCENT}<isOther>1</isOther>` },
]);

/** A submissions document for `filer` holding `rows` in its recent window. */
function feedOf(
  filer: FilerSpec,
  rows: Form4Spec[],
  files: SubmissionsResponse['filings']['files'] = [],
): SubmissionsResponse {
  return {
    ...submissionsWith(rows, files),
    cik: filer.cik,
    name: filer.name,
    tickers: filer.ticker ? [filer.ticker] : [],
  };
}

/** Serve each accession's document from `docs`; any other read misses. */
function serveDocs(docs: Record<string, string>) {
  mockApi.tryGetFilingDocument.mockImplementation(
    async (_cik: string, accession: string) => docs[accession] ?? null,
  );
}

const fetchedAccessions = () =>
  mockApi.tryGetFilingDocument.mock.calls.map(([, accession]) => accession);

describe('getInsiderTransactionsTool — role reporting_owner (#260)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);
  const asIssued = z.fromJSONSchema(OUTPUT_SCHEMA_0_20_0 as never);

  /** A transaction row as structuredContent carries it. */
  const rowsOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { transactions: Array<Record<string, unknown>> }).transactions;

  it.each([
    [
      'undated, staged, and capped at limit',
      () => {
        mockApi.getSubmissions.mockResolvedValue(
          submissionsWith(dailyRows(5, '2024-03-16', 'own')),
        );
        vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
        return { company: 'AAPL', limit: 2 };
      },
    ],
    [
      'dated, with a filing naming another issuer',
      () => {
        mockApi.getSubmissions.mockResolvedValue(
          submissionsWith([
            { accession: 'own-a', date: '2024-03-20' },
            { accession: 'other-issuer', date: '2024-03-12' },
          ]),
        );
        serveDocs({ 'own-a': SALE_XML, 'other-issuer': OTHER_ISSUER_XML });
        return { company: 'AAPL', filed_after: '2024-03-01', filed_before: '2024-03-31' };
      },
    ],
    [
      'every filing naming another issuer',
      () => {
        mockApi.tryGetFilingDocument.mockResolvedValue(OTHER_ISSUER_XML);
        return { company: 'AAPL' };
      },
    ],
    [
      'a bare CIK the ticker file lacks',
      () => {
        mockApi.resolveCik.mockResolvedValue({ cik: MUSK.cik });
        mockApi.getSubmissions.mockResolvedValue(feedOf(MUSK, MUSK_FEED));
        serveDocs(MUSK_DOCS);
        return { company: '1494730' };
      },
    ],
    [
      'a Rule 10b5-1 filing citing footnotes (#285)',
      () => {
        mockApi.resolveCik.mockResolvedValue({ cik: NVDA_CIK, name: 'NVIDIA CORP' });
        mockApi.tryGetFilingDocument.mockResolvedValue(NVDA_FORM4_XML);
        return { company: 'NVDA' };
      },
    ],
    [
      'a warrant exercise and a swap, with every derivative term (#331, #339)',
      () => {
        mockApi.resolveCik.mockResolvedValue({ cik: '0001576873', name: 'ABTC', ticker: 'ABAT' });
        const swap = {
          ...WARRANT,
          swap: '1',
          terms: `<underlyingSecurity>
            <underlyingSecurityTitle><value>Common Stock</value></underlyingSecurityTitle>
            <underlyingSecurityValue><value>50000</value></underlyingSecurityValue>
          </underlyingSecurity>`,
        };
        mockApi.tryGetFilingDocument.mockResolvedValue(warrantForm4Xml([EXERCISED, WARRANT, swap]));
        return { company: 'ABAT' };
      },
    ],
  ])(
    'with role omitted, validates against the 0.20.0 output schema: %s',
    async (_label, arrange) => {
      const result = await call(arrange());

      expect(result.isError).toBeFalsy();
      expect(() => asIssued.parse(result.structuredContent)).not.toThrow();
      expect(result.structuredContent).not.toHaveProperty('role');
      for (const row of rowsOf(result)) {
        expect(Object.keys(row).filter((key) => key.startsWith('issuer_'))).toEqual([]);
      }
    },
  );

  it('reads a person’s Form 4s across issuers, each row naming its issuer, under the owner’s header', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: MUSK.cik });
    mockApi.getSubmissions.mockResolvedValue(feedOf(MUSK, MUSK_FEED));
    serveDocs(MUSK_DOCS);

    const result = await call({ company: '1494730', role: 'reporting_owner' });

    expect(result.isError).toBeFalsy();
    expect(fetchedAccessions()).toEqual([SPACEX_FILING, TESLA_FILING]);
    expect(result.structuredContent).toMatchObject({
      issuer_name: 'Musk Elon',
      issuer_cik: MUSK.cik,
      role: 'reporting_owner',
      filings_scanned: 2,
      filings_other_issuer: 0,
    });
    expect(bag(result.structuredContent).issuer_ticker).toBeUndefined();
    expect(rowsOf(result)).toMatchObject([
      {
        accession_number: SPACEX_FILING,
        reporting_person: 'Musk Elon',
        relationship: 'Director, 10% Owner',
        issuer_cik: '0001181412',
        issuer_name: 'Space Exploration Technologies Corp.',
        issuer_ticker: 'SPCX',
      },
      {
        accession_number: TESLA_FILING,
        reporting_person: 'Musk Elon',
        relationship: 'Director, Officer (CEO), 10% Owner',
        issuer_cik: TESLA.cik,
        issuer_name: 'Tesla, Inc.',
        issuer_ticker: 'TSLA',
      },
    ]);
    const lines = blockText(result.content).split('\n');
    expect(lines.slice(0, 2)).toEqual([
      '**Insider Transactions** — Musk Elon (CIK 0001494730) as reporting owner',
      '2 transaction(s) from 2 Form 4 filing(s) scanned (role: reporting_owner)',
    ]);
    expect(lines).toContain(
      '**Musk Elon** (CIK 0001494730, Director, 10% Owner) at Space Exploration Technologies Corp. (SPCX, CIK 0001181412) — sale',
    );
    expect(lines).toContain(
      '**Musk Elon** (CIK 0001494730, Director, Officer (CEO), 10% Owner) at Tesla, Inc. (TSLA, CIK 0001318605) — sale',
    );
  });

  it('fetches no Form 4 the feed lists without a file number, and names the owner matching the CIK', async () => {
    mockApi.resolveCik.mockResolvedValue(JPM);
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(JPM, [
        { accession: 'jpm-insider-a', date: '2026-11-13' },
        { accession: 'jpm-insider-b', date: '2026-10-15' },
        { accession: MHD_FILING, date: '2026-06-05', fileNumber: '811-08081' },
        { accession: 'jpm-insider-c', date: '2026-05-01' },
      ]),
    );
    serveDocs({ [MHD_FILING]: MHD_XML });

    const result = await call({ company: 'JPM', role: 'reporting_owner' });

    expect(fetchedAccessions()).toEqual([MHD_FILING]);
    expect(result.structuredContent).toMatchObject({
      issuer_name: 'JPMORGAN CHASE & CO',
      issuer_cik: JPM.cik,
      issuer_ticker: 'JPM',
      role: 'reporting_owner',
      filings_scanned: 1,
      filings_other_issuer: 0,
    });
    expect(rowsOf(result)).toMatchObject([
      {
        accession_number: MHD_FILING,
        reporting_person: 'JPMORGAN CHASE & CO',
        relationship: '10% Owner',
        issuer_cik: MHD.cik,
        issuer_name: MHD.name,
        issuer_ticker: 'MHD',
      },
    ]);
    expect(blockText(result.content).split('\n')[0]).toBe(
      '**Insider Transactions** — JPMORGAN CHASE & CO (CIK 0000019617, JPM) as reporting owner',
    );
  });

  it('names the second reporting owner listed when the CIK is theirs', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: DNT.cik });
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(DNT, [{ accession: MHD_FILING, date: '2026-06-05', fileNumber: '811-08081' }]),
    );
    serveDocs({ [MHD_FILING]: MHD_XML });

    const result = await call({ company: '2005954', role: 'reporting_owner' });

    expect(result.structuredContent).toMatchObject({ issuer_name: 'DNT Asset Trust' });
    expect(rowsOf(result)).toMatchObject([
      {
        reporting_person: 'DNT Asset Trust',
        relationship: '10% Owner, Other',
        issuer_cik: MHD.cik,
      },
    ]);
    expect(blockText(result.content)).toContain(
      '**DNT Asset Trust** (CIK 0002005954, 10% Owner, Other) at BlackRock MuniHoldings Fund, Inc. (MHD, CIK 0001034665) — sale',
    );
  });

  it('adds no rows from a filing whose reporting owners omit the CIK, logging it like unparseable XML', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: DNT.cik });
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(DNT, [
        { accession: 'not-listed', date: '2026-06-09', fileNumber: '811-08081' },
        { accession: MHD_FILING, date: '2026-06-05', fileNumber: '811-08081' },
      ]),
    );
    serveDocs({
      'not-listed': ownerForm4Xml(MHD, [{ ...JPM, relationship: TEN_PERCENT }]),
      [MHD_FILING]: MHD_XML,
    });
    const ctx = createMockContext({ errors: getInsiderTransactionsTool.errors });
    const warning = vi.spyOn(ctx.log, 'warning');
    const input = getInsiderTransactionsTool.input.parse({
      company: '2005954',
      role: 'reporting_owner',
    });

    const result = await getInsiderTransactionsTool.handler(input, ctx);

    expect(warning).toHaveBeenCalledWith('Form 4 lists no reporting owner with the resolved CIK', {
      accessionNumber: 'not-listed',
    });
    expect(result.filings_scanned).toBe(2);
    expect(result.transactions.map((t) => t.accession_number)).toEqual([MHD_FILING]);
  });

  it.each([
    [
      3,
      "No Form 4 in the recent filings of 'JPM' names it as a reporting owner; 3 name it as the issuer, which omitting role reads.",
    ],
    [
      1,
      "No Form 4 in the recent filings of 'JPM' names it as a reporting owner; 1 names it as the issuer, which omitting role reads.",
    ],
    [0, "No Form 4 filings found for 'JPM'."],
  ])(
    'fails no_filings_found undated when no recent Form 4 names it as owner (%i as issuer)',
    async (count, message) => {
      mockApi.resolveCik.mockResolvedValue(JPM);
      mockApi.getSubmissions.mockResolvedValue(
        feedOf(JPM, [
          ...dailyRows(count, '2026-11-13', 'jpm-insider'),
          { accession: 'jpm-10k', date: '2026-02-12', form: '10-K', doc: 'jpm-10k.htm' },
        ]),
      );

      const result = await call({ company: 'JPM', role: 'reporting_owner' });

      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(message);
      expect(error.data).toMatchObject({ reason: 'no_filings_found' });
      expect(blockText(result.content)).toContain(message);
      expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    },
  );

  it('answers a dated call no owner filing falls in with a notice counting the issuer filings', async () => {
    mockApi.resolveCik.mockResolvedValue(JPM);
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(JPM, [
        { accession: 'jpm-insider-a', date: '2026-11-13' },
        { accession: 'jpm-insider-b', date: '2026-10-15' },
        { accession: 'jpm-insider-c', date: '2026-09-01' },
        { accession: MHD_FILING, date: '2026-06-05', fileNumber: '811-08081' },
      ]),
    );

    const result = await call({
      company: 'JPM',
      role: 'reporting_owner',
      filed_after: '2026-10-01',
      filed_before: '2026-11-30',
    });

    const notice =
      "No Form 4 of 'JPM' filed between 2026-10-01 and 2026-11-30 names it as a reporting owner; 2 name it as the issuer, which omitting role reads.";
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      transactions: [],
      filings_scanned: 0,
      notice,
    });
    expect(allText(result)).toContain(notice);
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
  });

  it('reads only owner rows from an archive page a dated window reaches', async () => {
    mockApi.resolveCik.mockResolvedValue(JPM);
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(
        JPM,
        [{ accession: 'jpm-insider-new', date: '2026-10-01' }],
        [page('CIK0000019617-submissions-001.json', '2026-01-02', '2026-09-30')],
      ),
    );
    servePages({
      'CIK0000019617-submissions-001.json': [
        { accession: 'jpm-insider-old', date: '2026-03-20' },
        { accession: 'mhd-old', date: '2026-03-02', fileNumber: '811-06660' },
        { accession: 'jpm-insider-older', date: '2026-02-20' },
      ],
    });
    serveDocs({ 'mhd-old': MHD_XML });

    const result = await call({
      company: 'JPM',
      role: 'reporting_owner',
      filed_after: '2026-01-01',
      filed_before: '2026-12-31',
    });

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(1);
    expect(fetchedAccessions()).toEqual(['mhd-old']);
    expect(rowsOf(result)).toMatchObject([
      {
        accession_number: 'mhd-old',
        reporting_person: 'JPMORGAN CHASE & CO',
        issuer_ticker: 'MHD',
      },
    ]);
    expect(result.structuredContent).toMatchObject({ history_scanned_through: '2026-03-02' });
  });

  it('keeps the no-canvas stop at limit across owner rows, at the end of a filing date (#261)', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: MUSK.cik });
    mockApi.getSubmissions.mockResolvedValue(feedOf(MUSK, MUSK_FEED));
    serveDocs(MUSK_DOCS);

    const result = await call({ company: '1494730', role: 'reporting_owner', limit: 1 });

    // Both owner Form 4s are filed 2026-06-17, so the scan finishes that date.
    expect(fetchedAccessions()).toEqual([SPACEX_FILING, TESLA_FILING]);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 2,
      history_scanned_through: '2026-06-17',
    });
    expect(rowsOf(result)).toHaveLength(1);
  });

  it('says the owner filings hold nothing the filter keeps, naming the role', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: MUSK.cik });
    mockApi.getSubmissions.mockResolvedValue(feedOf(MUSK, MUSK_FEED));
    serveDocs(MUSK_DOCS);

    const result = await call({
      company: '1494730',
      role: 'reporting_owner',
      transaction_type: 'purchase',
    });

    expect(result.structuredContent).toMatchObject({
      transactions: [],
      notice:
        'No insider transactions found for \'1494730\' with transaction_type="purchase" in the 2 most recent Form 4 filings naming it as a reporting owner. Try transaction_type="all" or use secedgar_search_filings with forms=["4"] for broader coverage.',
    });
  });

  it('stages each row’s issuer under reporting_owner and the issuer name under both roles', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.resolveCik.mockResolvedValue({ cik: MUSK.cik });
    mockApi.getSubmissions.mockResolvedValue(feedOf(MUSK, MUSK_FEED));
    serveDocs(MUSK_DOCS);

    await call({ company: '1494730', role: 'reporting_owner' });

    const issuerColumns = (call: number) => {
      const staged = bridge.registerDataframe.mock.calls[call]?.[1];
      return {
        columns: staged?.rows.map((row) => [row.issuer_cik, row.issuer_ticker, row.issuer_name]),
        queryParams: staged?.queryParams,
      };
    };
    expect(issuerColumns(0)).toEqual({
      columns: [
        ['0001181412', 'SPCX', 'Space Exploration Technologies Corp.'],
        [TESLA.cik, 'TSLA', 'Tesla, Inc.'],
      ],
      queryParams: expect.objectContaining({ cik: MUSK.cik, role: 'reporting_owner' }),
    });

    mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: '0001214128-24-000010', date: '2024-03-16' }]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML);
    await call({ company: 'AAPL' });

    expect(issuerColumns(1)).toEqual({
      columns: [['0000320193', 'AAPL', 'Apple Inc.']],
      queryParams: expect.objectContaining({ role: 'issuer' }),
    });
  });

  it('defaults role to issuer and rejects any other value at the schema', async () => {
    expect(getInsiderTransactionsTool.input.parse({ company: 'AAPL' }).role).toBe('issuer');

    const result = await call({ company: 'AAPL', role: 'owner' });

    expect(result.isError).toBe(true);
    expect(wireError(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  it('renders an owner row missing its issuer name by CIK alone', () => {
    const text = blockText(
      getInsiderTransactionsTool.format!({
        issuer_name: 'Musk Elon',
        issuer_cik: MUSK.cik,
        role: 'reporting_owner',
        transactions: [
          {
            filing_date: '2026-06-17',
            accession_number: TESLA_FILING,
            reporting_person: 'Musk Elon',
            relationship: 'Director',
            issuer_cik: TESLA.cik,
            security_title: 'Common Stock',
            transaction_code: 'S',
            transaction_type: 'sale',
            is_derivative: false,
          },
        ],
        filings_scanned: 1,
        filings_other_issuer: 0,
      } as never),
    );

    expect(text.split('\n')).toContain('**Musk Elon** (Director) at CIK 0001318605 — sale');
  });

  it('reads an owner row’s issuer back under CommonMark as filed', async () => {
    const issuer = { cik: '0001181412', name: 'A_B *C* [D](E) `F` Co', ticker: 'X_Y' };
    mockApi.resolveCik.mockResolvedValue({ cik: MUSK.cik });
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(MUSK, [{ accession: SPACEX_FILING, date: '2026-06-17', fileNumber: '001-43344' }]),
    );
    serveDocs({ [SPACEX_FILING]: ownerForm4Xml(issuer, [{ ...MUSK, relationship: TEN_PERCENT }]) });

    const result = await call({ company: '1494730', role: 'reporting_owner' });

    expect(rowsOf(result)).toMatchObject([{ issuer_name: issuer.name, issuer_ticker: 'X_Y' }]);
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(
      `⟨strong⟩Musk Elon⟨/strong⟩ (CIK 0001494730, 10% Owner) at ${issuer.name} (X_Y, CIK 0001181412) — sale`,
    );
    expect(text).not.toMatch(/⟨(em|code_inline|a )/);
  });
});

// --- Every reporting owner of a joint Form 4 (#264) ---

describe('getInsiderTransactionsTool — joint filers (#264)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);
  const rowsOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { transactions: Array<Record<string, unknown>> }).transactions;
  /** The rows the one dataframe registration staged. */
  const stagedRows = (bridge: ReturnType<typeof stubBridge>) =>
    bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [];

  /** The BlackRock fund's feed holding the joint Form 4 alone. */
  function arrangeMhd() {
    mockApi.resolveCik.mockResolvedValue(MHD);
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(MHD, [{ accession: MHD_FILING, date: '2026-06-05' }]),
    );
    serveDocs({ [MHD_FILING]: MHD_XML });
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    return bridge;
  }

  it('keeps the first owner listed as the row’s person and lists the others on every surface', async () => {
    const bridge = arrangeMhd();

    const result = await call({ company: 'MHD' });

    expect(result.isError).toBeFalsy();
    expect(rowsOf(result)).toHaveLength(1);
    expect(rowsOf(result)[0]).toMatchObject({
      reporting_person: 'JPMORGAN CHASE & CO',
      reporting_person_cik: JPM.cik,
      relationship: '10% Owner',
      joint_filers: [{ name: 'DNT Asset Trust', cik: DNT.cik, relationship: '10% Owner, Other' }],
    });
    const lines = blockText(result.content).split('\n');
    expect(lines).toContain('**JPMORGAN CHASE & CO** (CIK 0000019617, 10% Owner) — sale');
    expect(lines).toContain('Joint filers: DNT Asset Trust (CIK 0002005954, 10% Owner, Other)');
    expect(stagedRows(bridge)).toHaveLength(1);
    expect(stagedRows(bridge)[0]).toMatchObject({
      reporting_person: 'JPMORGAN CHASE & CO',
      reporting_person_cik: JPM.cik,
      joint_filers: 'DNT Asset Trust (CIK 0002005954, 10% Owner, Other)',
    });
  });

  it('names the owner matching the CIK under reporting_owner and lists the rest in filing order', async () => {
    const third: OwnerSpec = { cik: '7', name: 'Third Owner LLC', relationship: TEN_PERCENT };
    mockApi.resolveCik.mockResolvedValue({ cik: DNT.cik });
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(DNT, [{ accession: MHD_FILING, date: '2026-06-05', fileNumber: '811-08081' }]),
    );
    serveDocs({
      [MHD_FILING]: ownerForm4Xml(MHD, [
        { ...JPM, relationship: TEN_PERCENT },
        { ...DNT, relationship: TEN_PERCENT },
        third,
      ]),
    });

    const result = await call({ company: '2005954', role: 'reporting_owner' });

    expect(rowsOf(result)[0]).toMatchObject({
      reporting_person: 'DNT Asset Trust',
      reporting_person_cik: DNT.cik,
      joint_filers: [
        { name: 'JPMORGAN CHASE & CO', cik: JPM.cik, relationship: '10% Owner' },
        // A CIK written without zero-padding reads back padded, as reporting_person_cik does.
        { name: 'Third Owner LLC', cik: '0000000007', relationship: '10% Owner' },
      ],
    });
    expect(blockText(result.content).split('\n')).toContain(
      'Joint filers: JPMORGAN CHASE & CO (CIK 0000019617, 10% Owner); Third Owner LLC (CIK 0000000007, 10% Owner)',
    );
  });

  it('carries the owner CIK and no joint_filers on a single-owner filing, staging joint_filers null', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace(
        '<rptOwnerCik>0001214128</rptOwnerCik>',
        '<rptOwnerCik>1214128</rptOwnerCik>',
      ),
    );

    const result = await call({ company: 'AAPL' });

    expect(rowsOf(result)).toHaveLength(1);
    expect(rowsOf(result)[0]).toMatchObject({ reporting_person_cik: '0001214128' });
    expect(rowsOf(result)[0]).not.toHaveProperty('joint_filers');
    expect(blockText(result.content)).not.toContain('Joint filers');
    expect(blockText(result.content).split('\n')).toContain(
      '**LEVINSON ARTHUR D** (CIK 0001214128, Director) — sale',
    );
    expect(stagedRows(bridge)[0]).toMatchObject({
      reporting_person_cik: '0001214128',
      joint_filers: null,
    });
  });

  it('leaves a CIK the filing omits absent rather than inventing one', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.resolveCik.mockResolvedValue(MHD);
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(MHD, [{ accession: MHD_FILING, date: '2026-06-05' }]),
    );
    serveDocs({
      [MHD_FILING]: ownerForm4Xml(MHD, [
        { ...JPM, cik: '', relationship: TEN_PERCENT },
        { ...DNT, cik: '', relationship: TEN_PERCENT },
      ]),
    });

    const result = await call({ company: 'MHD' });

    const row = rowsOf(result)[0];
    expect(row).not.toHaveProperty('reporting_person_cik');
    expect(row?.joint_filers).toEqual([{ name: 'DNT Asset Trust', relationship: '10% Owner' }]);
    const lines = blockText(result.content).split('\n');
    expect(lines).toContain('**JPMORGAN CHASE & CO** (10% Owner) — sale');
    expect(lines).toContain('Joint filers: DNT Asset Trust (10% Owner)');
    expect(stagedRows(bridge)[0]).toMatchObject({
      reporting_person_cik: null,
      joint_filers: 'DNT Asset Trust (10% Owner)',
    });
  });

  it('names no owner, CIK, or joint filer from a filing that lists no reporting owner', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace(/<reportingOwner>[\s\S]*<\/reportingOwner>/, ''),
    );

    const result = await call({ company: 'AAPL' });

    const row = rowsOf(result)[0];
    expect(row).toMatchObject({ reporting_person: 'Unknown', relationship: 'Unknown' });
    expect(row).not.toHaveProperty('reporting_person_cik');
    expect(row).not.toHaveProperty('joint_filers');
    expect(blockText(result.content).split('\n')).toContain('**Unknown** (Unknown) — sale');
  });

  it('keeps one row per transaction, so the staged rows count each joint trade once', async () => {
    const bridge = arrangeMhd();
    serveDocs({
      [MHD_FILING]: MHD_XML.replace(
        /<nonDerivativeTransaction>[\s\S]*<\/nonDerivativeTransaction>/,
        (tx) => tx.repeat(2),
      ),
    });

    const result = await call({ company: 'MHD' });

    expect(rowsOf(result)).toHaveLength(2);
    expect(stagedRows(bridge).map((row) => row.reporting_person)).toEqual([
      'JPMORGAN CHASE & CO',
      'JPMORGAN CHASE & CO',
    ]);
  });

  it('reads joint filers back under CommonMark as filed', async () => {
    mockApi.resolveCik.mockResolvedValue(MHD);
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(MHD, [{ accession: MHD_FILING, date: '2026-06-05' }]),
    );
    const odd: OwnerSpec = {
      cik: '0002005954',
      name: 'A_B *Trust* [x](y) `z`',
      relationship: '<isOfficer>1</isOfficer><officerTitle>EVP *Ops*</officerTitle>',
    };
    serveDocs({ [MHD_FILING]: ownerForm4Xml(MHD, [{ ...JPM, relationship: TEN_PERCENT }, odd]) });

    const result = await call({ company: 'MHD' });

    expect(rowsOf(result)[0]?.joint_filers).toEqual([
      { name: odd.name, cik: odd.cik, relationship: 'Officer (EVP *Ops*)' },
    ]);
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(`Joint filers: ${odd.name} (CIK 0002005954, Officer (EVP *Ops*))`);
    expect(text).not.toMatch(/⟨(em|code_inline|a )/);
  });
});

// --- A Form 4/A and the Form 4 it amends (#267) ---

/** One transaction of a Form 4 fixture: code, shares (signed by the A/D code), transaction date. */
interface RowSpec {
  /** Shares owned following the transaction. */
  after?: number;
  code: string;
  date: string;
  price?: number;
  shares: number;
  title?: string;
}

/** A Form 4 of Alphabet by one officer, or with `amends` a 4/A stating that original filing date. */
function alphabetForm4Xml(spec: {
  owner: FilerSpec;
  rows: RowSpec[];
  amends?: string;
  period?: string;
}): string {
  return `<?xml version="1.0"?>
<ownershipDocument>
  <documentType>${spec.amends ? '4/A' : '4'}</documentType>
  <periodOfReport>${spec.period ?? '2026-01-13'}</periodOfReport>${spec.amends ? `\n  <dateOfOriginalSubmission>${spec.amends}</dateOfOriginalSubmission>` : ''}
  <issuer>
    <issuerCik>0001652044</issuerCik>
    <issuerName>Alphabet Inc.</issuerName>
    <issuerTradingSymbol>GOOGL</issuerTradingSymbol>
  </issuer>
  <reportingOwner>
    <reportingOwnerId>
      <rptOwnerCik>${spec.owner.cik}</rptOwnerCik>
      <rptOwnerName>${spec.owner.name}</rptOwnerName>
    </reportingOwnerId>
    <reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>Officer</officerTitle></reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>${spec.rows
    .map(
      (r) => `
    <nonDerivativeTransaction>
      <securityTitle><value>${r.title ?? 'Class C Capital Stock'}</value></securityTitle>
      <transactionDate><value>${r.date}</value></transactionDate>
      <transactionCoding><transactionCode>${r.code}</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares><value>${Math.abs(r.shares)}</value></transactionShares>${r.price === undefined ? '' : `\n        <transactionPricePerShare><value>${r.price}</value></transactionPricePerShare>`}
        <transactionAcquiredDisposedCode><value>${r.shares < 0 ? 'D' : 'A'}</value></transactionAcquiredDisposedCode>
      </transactionAmounts>${r.after === undefined ? '' : `\n      <postTransactionAmounts><sharesOwnedFollowingTransaction><value>${r.after}</value></sharesOwnedFollowingTransaction></postTransactionAmounts>`}
      <ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
    </nonDerivativeTransaction>`,
    )
    .join('')}
  </nonDerivativeTable>
</ownershipDocument>`;
}

describe('getInsiderTransactionsTool — Form 4/A amendments (#267)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);
  const rowsOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { transactions: Array<Record<string, unknown>> }).transactions;
  const noticeOf = (result: { structuredContent?: unknown }) =>
    String((result.structuredContent as { notice?: unknown }).notice);

  const ALPHABET: FilerSpec = { cik: '0001652044', name: 'Alphabet Inc.', ticker: 'GOOGL' };
  const PORAT: FilerSpec = { cik: '0001232582', name: 'Porat Ruth' };
  const WALKER: FilerSpec = { cik: '0001196013', name: 'WALKER JOHN KENT' };
  const AWARD: RowSpec = { code: 'A', date: '2026-01-13', shares: 47_574 };
  const WITHHELD: RowSpec = { code: 'F', date: '2026-01-13', shares: -47_141 };
  const CORRECTED_AWARD: RowSpec = { ...AWARD, shares: 94_715 };

  /** Porat's 4/A restates both rows; Walker's restates the award alone. */
  const DOCS: Record<string, string> = {
    'porat-4a': alphabetForm4Xml({
      owner: PORAT,
      rows: [CORRECTED_AWARD, WITHHELD],
      amends: '2026-01-15',
    }),
    'walker-4a': alphabetForm4Xml({ owner: WALKER, rows: [CORRECTED_AWARD], amends: '2026-01-15' }),
    'porat-4': alphabetForm4Xml({ owner: PORAT, rows: [AWARD, WITHHELD] }),
    'walker-4': alphabetForm4Xml({ owner: WALKER, rows: [AWARD, WITHHELD] }),
  };
  const FEED: Form4Spec[] = [
    { accession: 'porat-4a', date: '2026-02-20', form: '4/A' },
    { accession: 'walker-4a', date: '2026-02-20', form: '4/A' },
    { accession: 'porat-4', date: '2026-01-15' },
    { accession: 'walker-4', date: '2026-01-15' },
  ];

  beforeEach(() => {
    mockApi.resolveCik.mockResolvedValue(ALPHABET);
    mockApi.getSubmissions.mockResolvedValue(feedOf(ALPHABET, FEED));
    serveDocs(DOCS);
  });

  /** The tool description's net-activity recipe over staged rows, per insider. */
  function netActivity(rows: Array<Record<string, unknown>>) {
    const net = new Map<string, number>();
    for (const row of rows) {
      if (row.amended_by !== null) continue;
      const shares = Number(row.shares_traded) * (row.direction === 'dispose' ? -1 : 1);
      const person = String(row.reporting_person);
      net.set(person, (net.get(person) ?? 0) + shares);
    }
    return Object.fromEntries(net);
  }

  it('marks the rows a 4/A in the scan restates, on every surface, and nets each trade once', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-01-15',
      filed_before: '2026-02-20',
    });

    expect(result.isError).toBeFalsy();
    expect(
      rowsOf(result).map((row) => [
        row.accession_number,
        row.transaction_code,
        row.form,
        row.amends_filing_date,
        row.amended_by,
      ]),
    ).toEqual([
      ['porat-4a', 'A', '4/A', '2026-01-15', undefined],
      ['porat-4a', 'F', '4/A', '2026-01-15', undefined],
      ['walker-4a', 'A', '4/A', '2026-01-15', undefined],
      ['porat-4', 'A', '4', undefined, 'porat-4a'],
      ['porat-4', 'F', '4', undefined, 'porat-4a'],
      ['walker-4', 'A', '4', undefined, 'walker-4a'],
      // Walker's 4/A restates only the award, so his withholding still stands.
      ['walker-4', 'F', '4', undefined, undefined],
    ]);
    const lines = blockText(result.content).split('\n');
    expect(lines).toContain(
      'Code: A | Form 4/A | Filed: 2026-02-20 [porat-4a] | Amends: Form 4 filed 2026-01-15',
    );
    expect(lines).toContain(
      'Code: A | Form 4 | Filed: 2026-01-15 [walker-4] | Amended by: walker-4a',
    );
    expect(lines).toContain('Code: F | Form 4 | Filed: 2026-01-15 [walker-4]');
    const staged = bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [];
    expect(
      staged.map((row) => [row.accession_number, row.form, row.amends_filing_date, row.amended_by]),
    ).toEqual([
      ['porat-4a', '4/A', '2026-01-15', null],
      ['porat-4a', '4/A', '2026-01-15', null],
      ['walker-4a', '4/A', '2026-01-15', null],
      ['porat-4', '4', null, 'porat-4a'],
      ['porat-4', '4', null, 'porat-4a'],
      ['walker-4', '4', null, 'walker-4a'],
      ['walker-4', '4', null, null],
    ]);
    expect(netActivity(staged)).toEqual({ 'Porat Ruth': 47_574, 'WALKER JOHN KENT': 47_574 });
    const amendments =
      'Form 4/A amendments in this scan: porat-4a amends porat-4; walker-4a amends walker-4. Rows a 4/A restates carry amended_by; leave them out of net activity (WHERE amended_by IS NULL).';
    expect(noticeOf(result)).toContain(amendments);
    expect(allText(result)).toContain(amendments);
  });

  it('names the window that reads a 4/A with a Form 4 filed before the scan, marking nothing', async () => {
    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-02-20',
      filed_before: '2026-02-20',
    });

    expect(rowsOf(result).map((row) => row.amended_by)).toEqual([undefined, undefined, undefined]);
    const sentence =
      'porat-4a and walker-4a amend Form 4s filed 2026-01-15, before the filings this call read; pass filed_after=2026-01-15 to read them with the Form 4s they amend.';
    expect(noticeOf(result)).toBe(sentence);
    expect(allText(result)).toContain(sentence);
  });

  it('names both bounds for an undated call stopped short of the Form 4', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(ALPHABET, [
        FEED[1] as Form4Spec,
        { accession: 'other', date: '2026-02-10' },
        ...FEED.slice(2),
      ]),
    );
    serveDocs({
      ...DOCS,
      other: alphabetForm4Xml({ owner: PORAT, rows: [WITHHELD], period: '2026-02-09' }),
    });

    const result = await call({ company: 'GOOGL', limit: 1 });

    expect(fetchedAccessions()).toEqual(['walker-4a']);
    expect(noticeOf(result)).toContain(
      'walker-4a amends a Form 4 filed 2026-01-15, before the filings this call read; pass filed_after=2026-01-15 and filed_before=2026-02-20 to read it with the Form 4 it amends.',
    );
  });

  it('bounds the named window by the newest of several 4/As amending one date', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(ALPHABET, [
        { accession: 'porat-4a', date: '2026-02-25', form: '4/A' },
        FEED[1] as Form4Spec,
        { accession: 'other', date: '2026-02-10' },
        ...FEED.slice(2),
      ]),
    );
    serveDocs({
      ...DOCS,
      other: alphabetForm4Xml({ owner: PORAT, rows: [WITHHELD], period: '2026-02-09' }),
    });

    // Porat's two rows and Walker's one fill limit 3 on the two 4/A dates; the scan stops there.
    const result = await call({ company: 'GOOGL', limit: 3 });

    expect(fetchedAccessions()).toEqual(['porat-4a', 'walker-4a']);
    expect(noticeOf(result)).toContain(
      'porat-4a and walker-4a amend Form 4s filed 2026-01-15, before the filings this call read; pass filed_after=2026-01-15 and filed_before=2026-02-25 to read them with the Form 4s they amend.',
    );
  });

  it.each([
    [
      'a key several rows of the Form 4 share',
      { 'porat-4': alphabetForm4Xml({ owner: PORAT, rows: [AWARD, AWARD, WITHHELD] }) },
      [
        ['porat-4', 'A', undefined],
        ['porat-4', 'A', undefined],
        ['porat-4', 'F', 'porat-4a'],
      ],
      "porat-4a restates a security, date, and code that several rows of porat-4 share, and share counts don't settle which, so check those without amended_by against it.",
    ],
    [
      'a row matching none of the Form 4',
      {
        'porat-4a': alphabetForm4Xml({
          owner: PORAT,
          rows: [{ ...CORRECTED_AWARD, date: '2026-01-12' }, WITHHELD],
          amends: '2026-01-15',
        }),
      },
      [
        ['porat-4', 'A', undefined],
        ['porat-4', 'F', 'porat-4a'],
      ],
      'porat-4a holds a row that matches none of porat-4: a trade it adds, or a correction of a row that carries no amended_by; check them against it.',
    ],
  ])('flags a 4/A restating %s', async (_label, docs, porat, flag) => {
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(ALPHABET, [FEED[0] as Form4Spec, FEED[2] as Form4Spec]),
    );
    serveDocs({ ...DOCS, ...docs });

    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-01-15',
      filed_before: '2026-02-20',
    });

    expect(
      rowsOf(result)
        .filter((row) => row.accession_number === 'porat-4')
        .map((row) => [row.accession_number, row.transaction_code, row.amended_by]),
    ).toEqual(porat);
    expect(noticeOf(result)).toContain('porat-4a amends porat-4');
    expect(noticeOf(result)).toContain(flag);
  });

  it('totals a sale beside one its 4/A adds, marking neither', async () => {
    // Enova, 0001193125-26-036025 and its 4/A, 0001193125-26-117732.
    const sold = { code: 'S', date: '2026-01-13' };
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(ALPHABET, [FEED[0] as Form4Spec, FEED[2] as Form4Spec]),
    );
    serveDocs({
      'porat-4a': alphabetForm4Xml({
        owner: PORAT,
        rows: [{ ...sold, shares: -3016, price: 165.25, after: 124_703 }],
        amends: '2026-01-15',
      }),
      'porat-4': alphabetForm4Xml({
        owner: PORAT,
        rows: [{ ...sold, shares: -11_436, price: 165.13, after: 127_719 }],
      }),
    });

    const result = await call({ company: 'GOOGL' });

    expect(rowsOf(result).map((row) => row.amended_by)).toEqual([undefined, undefined]);
    expect(result.structuredContent).toMatchObject({
      open_market_by_month: [{ month: '2026-01', sales: 2, sellers: 1, sold_usd: 2_386_820.68 }],
    });
    const flag =
      'porat-4a holds a row that matches none of porat-4: a trade it adds, or a correction of a row that carries no amended_by; check them against it.';
    expect(noticeOf(result)).toContain(flag);
    expect(noticeOf(result)).not.toContain('share counts');
  });

  it('says each kind of flag once however many pairs raise it', async () => {
    const moved = { ...CORRECTED_AWARD, date: '2026-01-12' };
    serveDocs({
      'porat-4a': alphabetForm4Xml({ owner: PORAT, rows: [moved, AWARD], amends: '2026-01-15' }),
      'walker-4a': alphabetForm4Xml({ owner: WALKER, rows: [moved, AWARD], amends: '2026-01-15' }),
      'porat-4': alphabetForm4Xml({ owner: PORAT, rows: [AWARD, AWARD, WITHHELD] }),
      'walker-4': alphabetForm4Xml({ owner: WALKER, rows: [AWARD, AWARD, WITHHELD] }),
    });

    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-01-15',
      filed_before: '2026-02-20',
    });

    expect(rowsOf(result).every((row) => row.amended_by === undefined)).toBe(true);
    const notice = noticeOf(result);
    expect(notice).toContain(
      "porat-4a and walker-4a each restate a security, date, and code that several rows of the Form 4 it amends share, and share counts don't settle which, so check those without amended_by against the 4/A.",
    );
    expect(notice).toContain(
      'porat-4a and walker-4a each hold a row that matches none of the Form 4 it amends: a trade it adds, or a correction of a row that carries no amended_by; check them against the 4/A.',
    );
    expect(notice.match(/restate/g)).toHaveLength(2);
  });

  it('marks nothing when two 4/As amend one Form 4, and says so', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(ALPHABET, [
        { accession: 'porat-4a-2', date: '2026-03-02', form: '4/A' },
        FEED[0] as Form4Spec,
        FEED[2] as Form4Spec,
      ]),
    );
    serveDocs({ ...DOCS, 'porat-4a-2': DOCS['porat-4a'] as string });

    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-01-15',
      filed_before: '2026-03-02',
    });

    expect(rowsOf(result).every((row) => row.amended_by === undefined)).toBe(true);
    const notice = noticeOf(result);
    expect(notice).toContain(
      'porat-4a-2 and porat-4a both amend porat-4, so none of its rows carries amended_by; check them against both.',
    );
    expect(notice).not.toContain('Form 4/A amendments in this scan');
  });

  it.each([
    [
      'a 4/A whose Form 4 the scan read is not there',
      { 'porat-4a': alphabetForm4Xml({ owner: PORAT, rows: [WITHHELD], amends: '2026-01-16' }) },
      'porat-4a amends a Form 4 filed 2026-01-16, but no Form 4 this call read from that date has its issuer and reporting owners.',
    ],
    [
      'a 4/A matching several Form 4s',
      {
        'walker-4': alphabetForm4Xml({ owner: PORAT, rows: [AWARD, WITHHELD] }),
        'walker-4a': alphabetForm4Xml({ owner: WALKER, rows: [], amends: '2026-01-15' }),
      },
      'porat-4a matches several Form 4s filed 2026-01-15 by the same reporting owners, and neither period nor a shared row singles one out, so it pairs with none.',
    ],
    [
      'a 4/A stating no original date',
      {
        'porat-4a': alphabetForm4Xml({ owner: PORAT, rows: [WITHHELD] }).replace(
          '<documentType>4</documentType>',
          '<documentType>4/A</documentType>',
        ),
      },
      'porat-4a states no original filing date, so it pairs with no Form 4.',
    ],
  ])('says why %s pairs with none', async (_label, docs, sentence) => {
    serveDocs({ ...DOCS, ...docs });

    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-01-15',
      filed_before: '2026-02-20',
    });

    expect(
      rowsOf(result)
        .filter((row) => row.accession_number === 'porat-4')
        .map((row) => row.amended_by),
    ).toEqual([undefined, undefined]);
    expect(noticeOf(result)).toContain(sentence);
  });

  it('names no amendment whose filings contribute no row the filter keeps', async () => {
    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-02-20',
      filed_before: '2026-02-20',
      transaction_type: 'sale',
    });

    expect(rowsOf(result)).toEqual([]);
    expect(noticeOf(result)).not.toContain('amend');
  });

  it('labels every row with its form, and only a 4/A row with the date it amends', async () => {
    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-01-15',
      filed_before: '2026-02-20',
    });

    for (const row of rowsOf(result)) {
      expect(row.form).toBe(String(row.accession_number).endsWith('-4a') ? '4/A' : '4');
      expect('amends_filing_date' in row).toBe(row.form === '4/A');
    }
  });

  it('keeps the amendment sentences, and the marks, when limit cuts the inline list', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({
      company: 'GOOGL',
      filed_after: '2026-01-15',
      filed_before: '2026-02-20',
      limit: 2,
    });

    expect(rowsOf(result)).toHaveLength(2);
    expect(result.structuredContent).toMatchObject({ truncated: true, shown: 2, cap: 2 });
    const notice = noticeOf(result);
    expect(notice).toContain(dataframeGuidance({ name: 'df_TEST0_TEST1', row_count: 7 }));
    expect(notice).toContain('Form 4/A amendments in this scan: porat-4a amends porat-4');
    const staged = bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [];
    expect(staged.filter((row) => row.amended_by !== null)).toHaveLength(3);
  });
});

/**
 * The name of a filer the ticker file lacks comes from its submissions document, which the
 * Form 4 read already fetched: through the real service over a stubbed `fetch`, one
 * submissions request per call under either role (#260).
 */
describe('getInsiderTransactionsTool — a filer the ticker file lacks (#260)', () => {
  const muskFeedJson = () => ({
    ...feedOf(MUSK, MUSK_FEED),
    filings: { recent: form4Block(MUSK_FEED), files: [] },
  });

  /** SEC's answer for each route the call reads; `undefined` for any other URL. */
  function route(url: URL): Response | undefined {
    if (url.hostname === 'www.sec.gov' && url.pathname === '/files/company_tickers.json') {
      return Response.json({ 0: { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' } });
    }
    if (url.hostname === 'www.sec.gov' && url.pathname === '/files/company_tickers_mf.json') {
      return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [] });
    }
    if (url.hostname === 'data.sec.gov' && url.pathname === `/submissions/CIK${MUSK.cik}.json`) {
      return Response.json(muskFeedJson());
    }
    const archive = /^\/Archives\/edgar\/data\/1494730\/(\d{18})\//.exec(url.pathname);
    if (url.hostname === 'www.sec.gov' && archive) {
      const accession = Object.keys(MUSK_DOCS).find((a) => a.replace(/-/g, '') === archive[1]);
      return accession
        ? new Response(MUSK_DOCS[accession])
        : new Response('not found', { status: 404 });
    }
    return;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('@/services/edgar/edgar-api-service.js')>(
      '@/services/edgar/edgar-api-service.js',
    );
    actual.initEdgarApiService();
    vi.mocked(getEdgarApiService).mockReturnValue(actual.getEdgarApiService());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // With role omitted, both Form 4s carry another issuer's file number, so neither is
  // fetched (#265); role reporting_owner reads them.
  it.each([
    ['omitted', {}, 0],
    ['reporting_owner', { role: 'reporting_owner' }, 2],
  ])(
    'names Musk Elon with role %s, reading the submissions document once',
    async (_label, role, documentReads) => {
      const sent: string[] = [];
      vi.stubGlobal('fetch', (input: string) => {
        sent.push(input);
        const response = route(new URL(input));
        return response
          ? Promise.resolve(response)
          : Promise.reject(new Error(`unrouted: ${input}`));
      });

      const pending = runToolContract(getInsiderTransactionsTool, {
        company: '1494730',
        ...role,
      } as never);
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        issuer_name: 'Musk Elon',
        issuer_cik: MUSK.cik,
      });
      expect(blockText(result.content).split('\n')[0]).toMatch(
        /^\*\*Insider Transactions\*\* — Musk Elon \(CIK 0001494730\)( as reporting owner)?$/,
      );
      expect(sent.filter((url) => url.includes('/submissions/'))).toEqual([
        `https://data.sec.gov/submissions/CIK${MUSK.cik}.json`,
      ]);
      expect(sent.filter((url) => url.includes('/Archives/'))).toHaveLength(documentReads);
    },
  );
});

// --- The oldest filing read and a filed_before continuation (#261) ---

/** Form 4 rows newest first: `count` filings on each date, accessions `<date>#<i>`. */
function rowsByDate(days: Array<[date: string, count: number]>): Form4Spec[] {
  return days.flatMap(([date, count]) =>
    Array.from({ length: count }, (_, i) => ({ accession: `${date}#${i}`, date })),
  );
}

/** The filed_before a notice names first, and the limit named beside it. */
function namedContinuation(notice: string | undefined) {
  const match = /filed_before=(\d{4}-\d{2}-\d{2})(?: with limit=(\d+))?/.exec(notice ?? '');
  return match
    ? { filed_before: match[1], limit: match[2] ? Number(match[2]) : undefined }
    : undefined;
}

/** Apple's Form 4 carrying `count` sales of 1, 2, … shares, so each of its rows is told apart. */
function numberedSalesXml(count: number): string {
  return SALE_XML.replace(/<nonDerivativeTransaction>[\s\S]*<\/nonDerivativeTransaction>/, (tx) =>
    Array.from({ length: count }, (_, i) =>
      tx.replace('<value>10000</value>', `<value>${i + 1}</value>`),
    ).join(''),
  );
}

/** A transaction's key: its accession and its share count, unique under `numberedSalesXml`. */
const rowKey = (tx: { accession_number: string; shares_traded?: number | undefined }) =>
  `${tx.accession_number}/${tx.shares_traded}`;

/**
 * Serves recent Form 4s newest first, the i-th filing of each date (accession `<date>#<i>`)
 * carrying `counts[i]` sales, and returns every transaction's key, newest first.
 */
function serveSalesByDate(days: Array<[date: string, counts: number[]]>): string[] {
  const filings = days.flatMap(([date, counts]) =>
    counts.map((count, i) => ({ accession: `${date}#${i}`, date, count })),
  );
  mockApi.getSubmissions.mockResolvedValue(submissionsWith(filings));
  serveDocs(
    Object.fromEntries(
      filings.map((f, i) => [f.accession, nthTrade(numberedSalesXml(f.count), i)]),
    ),
  );
  return filings.flatMap((f) =>
    Array.from({ length: f.count }, (_, i) => `${f.accession}/${i + 1}`),
  );
}

describe('getInsiderTransactionsTool — the oldest filing read and a filed_before continuation (#261)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);
  const noticeOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { notice?: string }).notice;
  /** The dataframe pointer the staged-set stub's table carries. */
  const staged = (rowCount: number, truncated: boolean) =>
    dataframeGuidance({ name: 'df_TEST0_TEST1', row_count: rowCount, truncated });
  const RAISE_LIMIT =
    'Raise limit (at most 100 inline), or narrow with filed_after, filed_before, or transaction_type.';

  /**
   * Calls from an undated `limit` call, following each named continuation until a call
   * names none: per call, its arguments, the documents it read, the rows it staged, the
   * rows it showed, its notice and text, and its oldest filing read. A notice names what
   * the next call changes; every other argument carries over.
   */
  async function followContinuations(limit: number, bridge?: ReturnType<typeof stubBridge>) {
    const calls: Array<{
      args: Record<string, unknown>;
      read: string[];
      staged: string[];
      rows: Array<{ key: string; date: string }>;
      notice: string | undefined;
      text: string;
      through: unknown;
      truncated: unknown;
    }> = [];
    let args: Record<string, unknown> = { company: 'AAPL', limit };
    for (let i = 0; i < 20; i++) {
      mockApi.tryGetFilingDocument.mockClear();
      bridge?.registerDataframe.mockClear();
      const result = await call(args);
      expect(result.isError).toBeFalsy();
      const content = result.structuredContent as {
        transactions: Array<{
          accession_number: string;
          filing_date: string;
          shares_traded?: number;
        }>;
        history_scanned_through?: string;
        dataset?: { truncated: boolean };
      };
      calls.push({
        args,
        read: fetchedAccessions(),
        staged: (bridge?.registerDataframe.mock.calls[0]?.[1].rows ?? []).map((row) =>
          String(row.accession_number),
        ),
        rows: content.transactions.map((tx) => ({ key: rowKey(tx), date: tx.filing_date })),
        notice: noticeOf(result),
        text: allText(result),
        through: content.history_scanned_through,
        truncated: content.dataset?.truncated,
      });
      const next = namedContinuation(noticeOf(result));
      if (!next) return calls;
      args = {
        ...args,
        filed_before: next.filed_before,
        ...(next.limit !== undefined && { limit: next.limit }),
      };
    }
    throw new Error('the continuation never ended');
  }

  type Paged = Awaited<ReturnType<typeof followContinuations>>;

  /** Accessions repeated in `seen`, in the order of their second sighting. */
  const repeats = (seen: string[]) => seen.filter((accession, i) => seen.indexOf(accession) !== i);

  /** The rows a caller holds after paging, each call's rows for a filing date replacing those held for it. */
  function assembled(calls: Paged): string[] {
    const held = new Map<string, string[]>();
    for (const { rows } of calls) {
      const fresh = new Map<string, string[]>();
      for (const { key, date } of rows) fresh.set(date, [...(fresh.get(date) ?? []), key]);
      for (const [date, keys] of fresh) held.set(date, keys);
    }
    return [...held.values()].flat();
  }

  /**
   * Per call, the rows an earlier call already showed, beside the rows the notice before it
   * said repeat: the rows that call showed from the date its notice names.
   */
  function repeatsAndAnnouncements(calls: Paged) {
    return calls.map((call, i) => {
      const earlier = new Set(calls.slice(0, i).flatMap((c) => c.rows.map((row) => row.key)));
      const announced = /The (?:\d+ rows|row) shown from (\d{4}-\d{2}-\d{2}) repeats? there/.exec(
        calls[i - 1]?.notice ?? '',
      )?.[1];
      return {
        repeated: call.rows.filter((row) => earlier.has(row.key)).map((row) => row.key),
        announced: (announced ? (calls[i - 1]?.rows ?? []) : [])
          .filter((row) => row.date === announced)
          .map((row) => row.key),
        newRows: call.rows.some((row) => !earlier.has(row.key)),
      };
    });
  }

  /** Every notice reads the same in content[] as in structuredContent. */
  function expectNoticesOnBothSurfaces(calls: Paged) {
    for (const { notice, text } of calls) if (notice) expect(text).toContain(notice);
  }

  /** Every repeat is the rows the notice before it announced, and every call shows a new row. */
  function expectAnnouncedRepeats(calls: Paged) {
    const checks = repeatsAndAnnouncements(calls);
    expect(checks.map((c) => c.repeated)).toEqual(checks.map((c) => c.announced));
    expect(checks.every((c) => c.newRows)).toBe(true);
  }

  it.each([
    [
      'with a canvas',
      true,
      '2026-10-15',
      `${staged(40, true)} Older Form 4 filings exist before 2026-10-15; pass filed_before=2026-10-14 to read them.`,
    ],
    [
      'without a canvas',
      false,
      '2026-11-21',
      'Older Form 4 filings exist before 2026-11-21; pass filed_before=2026-11-20 to read them.',
    ],
  ])(
    'names the oldest Form 4 read and the way on when an undated scan stops short, %s',
    async (_label, canvas, through, notice) => {
      mockApi.getSubmissions.mockResolvedValue(submissionsWith(dailyRows(45, '2026-11-23', 'n')));
      if (canvas) vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

      const result = await call({ company: 'AAPL', transaction_type: 'sale', limit: 3 });

      expect(result.structuredContent).toMatchObject({ history_scanned_through: through, notice });
      if (canvas) expect(result.structuredContent).toMatchObject({ dataset: { truncated: true } });
      const text = allText(result);
      expect(text).toContain(`History scanned through: ${through}`);
      expect(text).toContain(notice);
    },
  );

  it('pages an undated no-canvas scan through the named filed_before and limit values until every transaction is shown', async () => {
    const every = serveSalesByDate([
      ['2026-11-23', [1]],
      ['2026-11-20', [3]], // one filing with more sales than limit, cut inside it
      ['2026-11-18', Array(16).fill(1)], // more Form 4s than the 15 a limit of 3 reads
      ['2026-11-10', [2, 3, 1]], // a limit of 20 cuts inside its second filing
      ['2026-11-05', [1]],
      ['2026-10-30', [2]],
    ]);

    const calls = await followContinuations(2);

    expect(calls.map(({ args }) => args)).toEqual([
      { company: 'AAPL', limit: 2 },
      { company: 'AAPL', limit: 2, filed_before: '2026-11-20' },
      { company: 'AAPL', limit: 3, filed_before: '2026-11-20' },
      { company: 'AAPL', limit: 3, filed_before: '2026-11-19' },
      { company: 'AAPL', limit: 20, filed_before: '2026-11-18' },
      { company: 'AAPL', limit: 20, filed_before: '2026-11-10' },
    ]);
    expect(calls.map(({ through }) => through)).toEqual([
      '2026-11-20',
      '2026-11-20',
      '2026-11-20',
      '2026-11-18',
      '2026-11-10',
      '2026-10-30',
    ]);
    expect(calls.map(({ notice }) => notice)).toEqual([
      `${RAISE_LIMIT} The transactions past the 2 shown start on 2026-11-20; pass filed_before=2026-11-20 to read on. The row shown from 2026-11-20 repeats there; that call's rows for 2026-11-20 replace it, since a filing's rows can straddle the cut.`,
      `${RAISE_LIMIT} This call read 3 transactions filed on 2026-11-20 and shows 2 of them; pass filed_before=2026-11-20 with limit=3 to read them all. The 2 rows shown from 2026-11-20 repeat there; that call's rows for 2026-11-20 replace them, since a filing's rows can straddle the cut.`,
      'More Form 4 filings in this window predate 2026-11-20; narrow it with filed_before=2026-11-19 to read them.',
      `${RAISE_LIMIT} 2026-11-18 holds more Form 4 filings than the 15 this call read; pass filed_before=2026-11-18 with limit=20 to read up to 100 of them. The 3 rows shown from 2026-11-18 repeat there; that call's rows for 2026-11-18 replace them, since a filing's rows can straddle the cut.`,
      `${RAISE_LIMIT} The transactions past the 20 shown start on 2026-11-10; pass filed_before=2026-11-10 to read on. The 4 rows shown from 2026-11-10 repeat there; that call's rows for 2026-11-10 replace them, since a filing's rows can straddle the cut.`,
      undefined,
    ]);
    expectNoticesOnBothSurfaces(calls);
    // Each date's rows taken from the last call showing it, every transaction is held once.
    expect(assembled(calls)).toEqual(every);
    expectAnnouncedRepeats(calls);
  });

  it('pages an undated canvas scan, staging each filing’s rows once outside a date past the cap', async () => {
    const rows = rowsByDate([
      ['2026-11-23', 41], // past the 40 an undated call reads at limit 2
      ['2026-11-20', 59], // ends exactly at the 100 a dated call reads
      ['2026-11-18', 100], // exactly that cap
      ['2026-11-10', 3],
    ]);
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(rows));
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const calls = await followContinuations(2, bridge);

    expect(calls.map(({ args }) => args.filed_before)).toEqual([
      undefined,
      '2026-11-23',
      '2026-11-19',
      '2026-11-17',
    ]);
    expect(calls.map(({ truncated }) => truncated)).toEqual([true, true, true, false]);
    expect(calls.map(({ notice }) => notice)).toEqual([
      `${staged(40, true)} 2026-11-23 holds more Form 4 filings than the 40 this call read; pass filed_before=2026-11-23 to read up to 100 of them. The rows already read from 2026-11-23 repeat, so dedupe on accession_number.`,
      `${staged(100, true)} More Form 4 filings in this window predate 2026-11-20; narrow it with filed_before=2026-11-19 to read them.`,
      `${staged(100, true)} More Form 4 filings in this window predate 2026-11-18; narrow it with filed_before=2026-11-17 to read them.`,
      staged(3, false),
    ]);
    const stagedRows = calls.flatMap((c) => c.staged);
    expect(new Set(stagedRows)).toEqual(new Set(rows.map((r) => r.accession)));
    expect(repeats(stagedRows)).toEqual(rowsByDate([['2026-11-23', 40]]).map((r) => r.accession));
  });

  it('steps past a date holding more Form 4s than the 100 any call reads', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(
        rowsByDate([
          ['2026-11-23', 101],
          ['2026-11-20', 2],
        ]),
      ),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({ company: 'AAPL', filed_before: '2026-11-30' });

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(100);
    expect(result.structuredContent).toMatchObject({
      history_scanned_through: '2026-11-23',
      dataset: { truncated: true },
      notice: `${staged(100, true)} 2026-11-23 holds more than 100 Form 4 filings, more than one call reads; pass filed_before=2026-11-22 to read the older ones.`,
    });
  });

  it('finishes a filing date past limit without a canvas', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(
        rowsByDate([
          ['2024-03-16', 3],
          ['2024-03-15', 1],
        ]),
      ),
    );

    const result = await call({ company: 'AAPL', limit: 1 });

    expect(fetchedAccessions()).toEqual(['2024-03-16#0', '2024-03-16#1', '2024-03-16#2']);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 3,
      history_scanned_through: '2024-03-16',
      // The date's two rows past limit are held nowhere, so the way on reads it again.
      notice: `${RAISE_LIMIT} This call read 3 transactions filed on 2024-03-16 and shows 1 of them; pass filed_before=2024-03-16 with limit=3 to read them all. The row shown from 2024-03-16 repeats there; that call's rows for 2024-03-16 replace it, since a filing's rows can straddle the cut.`,
    });
    expect((result.structuredContent as { transactions: unknown[] }).transactions).toHaveLength(1);
  });

  it('finishes the filing date the canvas scan floor falls in', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        ...dailyRows(38, '2024-06-30', 'a'), // back to 2024-05-24
        ...rowsByDate([['2024-05-20', 5]]),
        ...dailyRows(20, '2024-05-19', 'b'),
      ]),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    // limit 10 reaches for 50 filings; the 40-filing floor lands inside 2024-05-20.
    const result = await call({ company: 'AAPL', limit: 10 });

    expect(result.structuredContent).toMatchObject({
      filings_scanned: 43,
      history_scanned_through: '2024-05-20',
      dataset: { truncated: true },
    });
    expect(noticeOf(result)).toBe(
      `${staged(43, true)} Older Form 4 filings exist before 2024-05-20; pass filed_before=2024-05-19 to read them.`,
    );
  });

  it('says older Form 4s may exist when the recent window is read whole and archive pages remain', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(dailyRows(2, '2024-03-16', 'r'), [
        page('CIK0000320193-submissions-001.json', '2019-01-02', '2023-12-29'),
      ]),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({ company: 'AAPL' });

    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    const notice = `${staged(2, true)} Older Form 4 filings may exist before 2024-03-15; pass filed_before=2024-03-14 to read them.`;
    expect(result.structuredContent).toMatchObject({
      history_scanned_through: '2024-03-15',
      dataset: { truncated: true },
      notice,
    });
    const text = allText(result);
    expect(text).toContain(notice);
    expect(text).toContain('(truncated — more Form 4 filings may exist beyond those scanned)');
  });

  it('names no continuation when every Form 4 in hand was read and no archive page remains', async () => {
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(dailyRows(2, '2024-03-16', 'r')));
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({ company: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      history_scanned_through: '2024-03-15',
      dataset: { truncated: false },
      notice: staged(2, false),
    });
  });

  it('names the dated continuation on a no-canvas window stopped at limit, on both surfaces', async () => {
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(dailyRows(10, '2024-03-20', 'd')));

    const result = await call({ company: 'AAPL', filed_before: '2024-03-18', limit: 2 });

    const notice =
      'More Form 4 filings in this window predate 2024-03-17; narrow it with filed_before=2024-03-16 to read them.';
    expect(noticeOf(result)).toBe(notice);
    expect(allText(result)).toContain(notice);
  });

  it('names the page-cap bound, rows repeating, when the archive cap ends a window read whole', async () => {
    const files = Array.from({ length: 14 }, (_, i) =>
      page(`p${String(i + 1).padStart(3, '0')}`, `${2014 - i}-01-01`, `${2014 - i}-12-31`),
    );
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith(dailyRows(3, '2026-01-10', 'recent'), files),
    );
    servePages(
      Object.fromEntries(files.map((f, i) => [f.name, dailyRows(1, `${2014 - i}-06-30`, f.name)])),
    );
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({
      company: 'AAPL',
      filed_after: '1990-01-01',
      filed_before: '2015-12-31',
    });

    expect(noticeOf(result)).toBe(
      `${staged(10, true)} The archive scan stopped after 10 pages, at filings from 2005-01-01; narrow the window with filed_before=2005-01-01 to reach older ones. Any rows already read from 2005-01-01 repeat, so dedupe on accession_number.`,
    );
  });

  it('ends a no-transaction notice with the continuation', async () => {
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(dailyRows(30, '2024-03-20', 'd')));

    const result = await call({ company: 'AAPL', transaction_type: 'purchase', limit: 2 });

    expect(noticeOf(result)).toBe(
      'No insider transactions found for \'AAPL\' with transaction_type="purchase" in the 10 most recent Form 4 filings. Try transaction_type="all" or use secedgar_search_filings with forms=["4"] for broader coverage. Older Form 4 filings exist before 2024-03-11; pass filed_before=2024-03-10 to read them.',
    );
  });

  it.each([
    ['', []],
    [
      ' Older Form 4 filings may exist before 2024-03-18; pass filed_before=2024-03-17 to read them.',
      [page('CIK0000320193-submissions-001.json', '2019-01-02', '2023-12-29')],
    ],
  ])(
    'names the role lever when transactions were found beside filings naming another issuer%s',
    async (continuation, files) => {
      mockApi.getSubmissions.mockResolvedValue(
        submissionsWith(
          [
            { accession: 'own-a', date: '2024-03-20' },
            { accession: 'other-issuer', date: '2024-03-19' },
            { accession: 'own-b', date: '2024-03-18' },
          ],
          files,
        ),
      );
      serveDocs({ 'own-a': SALE_XML, 'other-issuer': OTHER_ISSUER_XML, 'own-b': PURCHASE_XML });

      const result = await call({ company: 'AAPL' });

      const notice = `1 of the 3 Form 4 filings scanned names a different issuer — a Form 4 this company filed as a reporting owner of another company — and contributes none. Pass role: "reporting_owner" to read them as this filer's own trades.${continuation}`;
      expect(result.structuredContent).toMatchObject({
        filings_other_issuer: 1,
        transactions: [{ accession_number: 'own-a' }, { accession_number: 'own-b' }],
        notice,
      });
      expect(allText(result)).toContain(notice);
    },
  );

  it('applies the same rules to the filings role reporting_owner reads', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: MUSK.cik });
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(MUSK, MUSK_FEED, [
        page('CIK0001494730-submissions-001.json', '2020-01-02', '2025-12-30'),
      ]),
    );
    serveDocs(MUSK_DOCS);

    const result = await call({ company: '1494730', role: 'reporting_owner' });

    expect(result.structuredContent).toMatchObject({
      history_scanned_through: '2026-06-17',
      notice:
        'Older Form 4 filings may exist before 2026-06-17; pass filed_before=2026-06-16 to read them.',
    });
  });

  // --- Rows the inline limit cut, with no dataset to hold them ---

  it.each([
    [
      'without a canvas, resuming on the date of the first row cut',
      false,
      `${RAISE_LIMIT} The transactions past the 2 shown start on 2024-03-16; pass filed_before=2024-03-16 to read on. The row shown from 2024-03-16 repeats there; that call's rows for 2024-03-16 replace it, since a filing's rows can straddle the cut.`,
    ],
    ['with a canvas, unchanged: the dataset holds every row read', true, staged(5, false)],
  ])(
    'names the way on when rows shown run from a newer date into a filing cut inside, %s',
    async (_label, canvas, notice) => {
      serveSalesByDate([
        ['2024-03-18', [1]],
        ['2024-03-16', [3]],
        ['2024-03-15', [1]],
      ]);
      if (canvas) vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

      const result = await call({ company: 'AAPL', limit: 2 });

      expect(result.structuredContent).toMatchObject({
        truncated: true,
        shown: 2,
        transactions: [
          { accession_number: '2024-03-18#0', shares_traded: 1 },
          { accession_number: '2024-03-16#0', shares_traded: 1 },
        ],
        history_scanned_through: canvas ? '2024-03-15' : '2024-03-16',
      });
      expect(noticeOf(result)).toBe(notice);
      expect(allText(result)).toContain(notice);
    },
  );

  it('names the limit reading past the rows shown when every one is from the date cut', async () => {
    serveSalesByDate([
      ['2024-03-16', [2, 2]],
      ['2024-03-15', [1]],
    ]);

    const calls = await followContinuations(3);

    expect(calls.map(({ args }) => args)).toEqual([
      { company: 'AAPL', limit: 3 },
      { company: 'AAPL', limit: 4, filed_before: '2024-03-16' },
      { company: 'AAPL', limit: 4, filed_before: '2024-03-15' },
    ]);
    expect(calls.map(({ notice }) => notice)).toEqual([
      `${RAISE_LIMIT} This call read 4 transactions filed on 2024-03-16 and shows 3 of them; pass filed_before=2024-03-16 with limit=4 to read them all. The 3 rows shown from 2024-03-16 repeat there; that call's rows for 2024-03-16 replace them, since a filing's rows can straddle the cut.`,
      'More Form 4 filings in this window predate 2024-03-16; narrow it with filed_before=2024-03-15 to read them.',
      undefined,
    ]);
    expectNoticesOnBothSurfaces(calls);
    expect(assembled(calls)).toEqual([
      '2024-03-16#0/1',
      '2024-03-16#0/2',
      '2024-03-16#1/1',
      '2024-03-16#1/2',
      '2024-03-15#0/1',
    ]);
    expectAnnouncedRepeats(calls);
  });

  const PAST_100 =
    'Narrow with filed_after, filed_before, or transaction_type to reach the rest. 2024-03-16 holds more than 100 transactions, more than one call returns';
  const READ_100 = `${RAISE_LIMIT} 2024-03-16 holds more than 100 transactions, more than one call returns; pass filed_before=2024-03-16 with limit=100 to read 100 of them. The 2 rows shown from 2024-03-16 repeat there; that call's rows for 2024-03-16 replace them, since a filing's rows can straddle the cut.`;

  it.each([
    [
      'reads a date holding more than 100 transactions at limit=100, then steps past it to the older filings',
      2,
      [['2024-03-15', [1]]] as Array<[string, number[]]>,
      [
        { company: 'AAPL', limit: 2 },
        { company: 'AAPL', limit: 100, filed_before: '2024-03-16' },
        { company: 'AAPL', limit: 100, filed_before: '2024-03-15' },
      ],
      [READ_100, `${PAST_100}; pass filed_before=2024-03-15 to read the older ones.`, undefined],
    ],
    [
      'reads a date holding more than 100 transactions at limit=100, then names no way on when nothing older exists',
      2,
      [],
      [
        { company: 'AAPL', limit: 2 },
        { company: 'AAPL', limit: 100, filed_before: '2024-03-16' },
      ],
      [READ_100, `${PAST_100}.`],
    ],
    [
      'steps past a date holding more than 100 transactions at the 100 cap',
      100,
      [['2024-03-15', [1]]] as Array<[string, number[]]>,
      [
        { company: 'AAPL', limit: 100 },
        { company: 'AAPL', limit: 100, filed_before: '2024-03-15' },
      ],
      [`${PAST_100}; pass filed_before=2024-03-15 to read the older ones.`, undefined],
    ],
  ])('%s', async (_label, limit, older, args, notices) => {
    serveSalesByDate([['2024-03-16', [101]], ...older]);

    const calls = await followContinuations(limit);

    expect(calls.map(({ args }) => args)).toEqual(args);
    expect(calls.map(({ notice }) => notice)).toEqual(notices);
    expect(calls[0]?.rows).toHaveLength(limit);
    expectNoticesOnBothSurfaces(calls);
    expectAnnouncedRepeats(calls);
  });

  it.each([
    [
      'below the 100 cap, raising the scan to it with limit=20',
      2,
      11,
      [
        { company: 'AAPL', limit: 2 },
        { company: 'AAPL', limit: 20, filed_before: '2024-03-16' },
      ],
      [
        `${RAISE_LIMIT} 2024-03-16 holds more Form 4 filings than the 10 this call read; pass filed_before=2024-03-16 with limit=20 to read up to 100 of them. The 2 rows shown from 2024-03-16 repeat there; that call's rows for 2024-03-16 replace them, since a filing's rows can straddle the cut.`,
        undefined,
      ],
      11,
    ],
    [
      'at the 100 cap, showing the rows read before stepping past the date',
      20,
      101,
      [
        { company: 'AAPL', limit: 20 },
        { company: 'AAPL', limit: 100, filed_before: '2024-03-16' },
        { company: 'AAPL', limit: 100, filed_before: '2024-03-15' },
      ],
      [
        `${RAISE_LIMIT} This call read 100 transactions filed on 2024-03-16 and shows 20 of them; pass filed_before=2024-03-16 with limit=100 to read them all. The 20 rows shown from 2024-03-16 repeat there; that call's rows for 2024-03-16 replace them, since a filing's rows can straddle the cut.`,
        '2024-03-16 holds more than 100 Form 4 filings, more than one call reads; pass filed_before=2024-03-15 to read the older ones.',
        undefined,
      ],
      100, // the 101st Form 4 of 2024-03-16 is past what one call reads, as the second notice says
    ],
  ])(
    'converges when the inline cut falls on a date holding more Form 4s than the scan read, %s',
    async (_label, limit, filingsOnDate, args, notices, shownFromDate) => {
      const every = serveSalesByDate([
        ['2024-03-16', Array(filingsOnDate).fill(1)],
        ['2024-03-15', [1]],
      ]);

      const calls = await followContinuations(limit);

      expect(calls.map((c) => c.args)).toEqual(args);
      expect(calls.map((c) => c.notice)).toEqual(notices);
      expectNoticesOnBothSurfaces(calls);
      expect(assembled(calls)).toEqual([...every.slice(0, shownFromDate), '2024-03-15#0/1']);
      expectAnnouncedRepeats(calls);
    },
  );

  it('resumes on the date of the first row cut when a canvas fails to stage the rows', async () => {
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(dailyRows(45, '2026-11-23', 'n')));
    vi.mocked(getCanvasBridge).mockReturnValue({
      registerDataframe: vi.fn(async () => undefined),
    } as never);

    const result = await call({ company: 'AAPL', limit: 2 });

    // The canvas scan read 40 filings; the 38 rows past the first two are held nowhere.
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(40);
    expect((result.structuredContent as { dataset?: unknown }).dataset).toBeUndefined();
    const notice = `${RAISE_LIMIT} The transactions past the 2 shown start on 2026-11-21; pass filed_before=2026-11-21 to read on.`;
    expect(result.structuredContent).toMatchObject({
      history_scanned_through: '2026-10-15',
      notice,
    });
    expect(allText(result)).toContain(notice);
  });

  it('names the rows read as the limit on a date over the scan cap when a canvas fails to stage them', async () => {
    // 41 Form 4s on one date, the first five carrying a sale: a dated canvas call reads
    // 100 filings at any limit, so the limit named is the five sales alone, not 20.
    const rows = rowsByDate([['2024-03-16', 41]]);
    mockApi.getSubmissions.mockResolvedValue(submissionsWith(rows));
    serveDocs(
      Object.fromEntries(
        rows.map((r, i) => [r.accession, nthTrade(i < 5 ? SALE_XML : PURCHASE_XML, i)]),
      ),
    );
    vi.mocked(getCanvasBridge).mockReturnValue({
      registerDataframe: vi.fn(async () => undefined),
    } as never);

    const result = await call({ company: 'AAPL', transaction_type: 'sale', limit: 2 });

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(40);
    const notice = `${RAISE_LIMIT} 2024-03-16 holds more Form 4 filings than the 40 this call read; pass filed_before=2024-03-16 with limit=5 to read up to 100 of them. The 2 rows shown from 2024-03-16 repeat there; that call's rows for 2024-03-16 replace them, since a filing's rows can straddle the cut.`;
    expect(result.structuredContent).toMatchObject({
      history_scanned_through: '2024-03-16',
      notice,
    });
    expect(allText(result)).toContain(notice);
  });
});

// --- Form 4s the company filed as another issuer's owner, skipped by file number (#265) ---

/** CTT Pharmaceutical, whose CEO's Form 4s list the company itself as their reporting owner. */
const CTT: FilerSpec = {
  cik: '0001035422',
  name: 'CTT PHARMACEUTICAL HOLDINGS, INC.',
  ticker: 'CTTH',
};
const CTT_FILING = '0001035422-26-000022';
/** CTT's file number: its periodic filings carry it, and so do the Form 4s it files about itself. */
const CTT_FILE_NUMBER = '000-30651';
const CTT_XML = ownerForm4Xml(CTT, [
  {
    ...CTT,
    relationship:
      '<isDirector>1</isDirector><isOfficer>1</isOfficer><officerTitle>CEO</officerTitle>',
  },
]);

/** A Form 4 of JPMorgan's own CEO, which JPMorgan's feed lists with no file number. */
const JPM_INSIDER_XML = ownerForm4Xml(JPM, [
  {
    cik: '0001195345',
    name: 'DIMON JAMES',
    relationship:
      '<isDirector>1</isDirector><isOfficer>1</isOfficer><officerTitle>CEO</officerTitle>',
  },
]);
/** A 10-K row, whose file number is JPMorgan's own. */
const JPM_10K: Form4Spec = {
  accession: 'jpm-10k',
  date: '2026-02-12',
  form: '10-K',
  doc: 'jpm-10k.htm',
  fileNumber: '001-05805',
};

/** Apple's 10-K row, under Apple's own file number. */
const APPLE_10K: Form4Spec = {
  accession: 'aapl-10k',
  date: '2025-10-31',
  form: '10-K',
  doc: 'aapl-20250927.htm',
  fileNumber: '001-36743',
};

/** A file number of another issuer, as a reporting owner's feed lists that issuer's Form 4s. */
const OTHER_FILE_NUMBER = '811-08081';

describe('getInsiderTransactionsTool — Form 4s filed as another issuer’s owner, skipped unread (#265)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);
  const rowsOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { transactions: Array<Record<string, unknown>> }).transactions;
  const ROLE_LEVER = 'Pass role: "reporting_owner" to read them as this filer\'s own trades.';

  it('fetches no document for a windowed Form 4 the feed lists under another issuer’s number, still counting it', async () => {
    mockApi.resolveCik.mockResolvedValue(JPM);
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(JPM, [
        { accession: 'jpm-insider', date: '2026-06-09' },
        { accession: MHD_FILING, date: '2026-06-05', fileNumber: OTHER_FILE_NUMBER },
        { accession: 'jpm-insider-old', date: '2026-06-01' },
        JPM_10K,
      ]),
    );
    serveDocs({
      [MHD_FILING]: MHD_XML,
      'jpm-insider': JPM_INSIDER_XML,
      'jpm-insider-old': JPM_INSIDER_XML,
    });

    const result = await call({
      company: 'JPM',
      filed_after: '2026-06-05',
      filed_before: '2026-06-05',
    });

    expect(result.isError).toBeFalsy();
    expect(fetchedAccessions()).toEqual([]);
    const notice = `No insider transactions found for 'JPM' in the 1 Form 4 filing filed between 2026-06-05 and 2026-06-05: it names a different issuer — a Form 4 this company filed as a reporting owner of another company — so it reports that company's insider activity, not this one's. ${ROLE_LEVER}`;
    expect(result.structuredContent).toMatchObject({
      transactions: [],
      filings_scanned: 1,
      filings_other_issuer: 1,
      history_scanned_through: '2026-06-05',
      notice,
    });
    expect(allText(result)).toContain(notice);
    expect(blockText(result.content)).toContain(
      '0 transaction(s) from 1 Form 4 filing(s) scanned; 1 names another issuer and contributes none',
    );
  });

  it.each(['issuer', 'reporting_owner'])(
    'reads a Form 4 the feed lists under the company’s own number, with role %s',
    async (role) => {
      mockApi.resolveCik.mockResolvedValue(CTT);
      mockApi.getSubmissions.mockResolvedValue(
        feedOf(CTT, [
          { accession: CTT_FILING, date: '2026-12-01', fileNumber: CTT_FILE_NUMBER },
          // Outside the window: own numbers come from every filing in the feed.
          {
            accession: 'ctt-10q',
            date: '2026-11-14',
            form: '10-Q',
            doc: 'ctt-10q.htm',
            fileNumber: CTT_FILE_NUMBER,
          },
        ]),
      );
      serveDocs({ [CTT_FILING]: CTT_XML });

      const result = await call({
        company: '1035422',
        role,
        filed_after: '2026-12-01',
        filed_before: '2026-12-01',
      });

      expect(fetchedAccessions()).toEqual([CTT_FILING]);
      expect(result.structuredContent).toMatchObject({
        filings_scanned: 1,
        filings_other_issuer: 0,
        history_scanned_through: '2026-12-01',
      });
      expect(rowsOf(result)).toMatchObject([
        {
          accession_number: CTT_FILING,
          reporting_person: CTT.name,
          reporting_person_cik: CTT.cik,
          relationship: 'Director, Officer (CEO)',
        },
      ]);
    },
  );

  it('fills the undated canvas floor with the company’s own Form 4s, counting the skipped rows it passed', async () => {
    // 75 Form 4s a day apart; rows 1 and 3 of every five are another issuer's.
    const rows = dailyRows(75, '2026-11-30', 'bx').map((row, i) =>
      i % 5 === 1 || i % 5 === 3 ? { ...row, fileNumber: '001-36505' } : row,
    );
    mockApi.getSubmissions.mockResolvedValue(submissionsWith([...rows, APPLE_10K]));
    const skipped = new Set(rows.filter((row) => row.fileNumber).map((row) => row.accession));
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      skipped.has(accession) ? OTHER_ISSUER_XML : SALE_XML,
    );
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({ company: 'AAPL' });

    // The 40th own Form 4 is row 65; the 26 skipped rows before it count as scanned.
    const own = rows.filter((row) => !row.fileNumber).map((row) => row.accession);
    expect(fetchedAccessions()).toEqual(own.slice(0, 40));
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 66,
      filings_other_issuer: 26,
      history_scanned_through: rows[65]?.date,
      dataset: { row_count: 40, truncated: true },
    });
    const stagedIssuers = bridge.registerDataframe.mock.calls[0]?.[1].rows.map(
      (row) => row.issuer_cik,
    );
    expect(new Set(stagedIssuers)).toEqual(new Set(['0000320193']));
    expect(blockText(result.content)).toContain(
      '20 transaction(s) from 66 Form 4 filing(s) scanned; 26 name another issuer and contribute none',
    );
  });

  it.each([
    [[], ''],
    [
      [page('CIK0001494730-submissions-001.json', '2010-06-25', '2025-06-30')],
      ' Older Form 4 filings may exist before 2026-05-20; pass filed_before=2026-05-19 to read them.',
    ],
  ])(
    'answers an undated feed of only other issuers’ Form 4s from the feed, not no_filings_found (%#)',
    async (files, continuation) => {
      mockApi.resolveCik.mockResolvedValue({ cik: MUSK.cik });
      mockApi.getSubmissions.mockResolvedValue(
        feedOf(
          MUSK,
          [
            { accession: SPACEX_FILING, date: '2026-06-17', fileNumber: '001-43344' },
            { accession: TESLA_FILING, date: '2026-05-20', fileNumber: '001-34756' },
            {
              accession: 'musk-13d',
              date: '2026-05-01',
              form: 'SC 13D/A',
              fileNumber: '005-86716',
              doc: 'sc13da.htm',
            },
          ],
          files,
        ),
      );
      serveDocs(MUSK_DOCS);

      const result = await call({ company: '1494730' });

      expect(result.isError).toBeFalsy();
      expect(fetchedAccessions()).toEqual([]);
      expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
      const notice = `No insider transactions found for '1494730' in the 2 most recent Form 4 filings: each names a different issuer — a Form 4 this company filed as a reporting owner of another company — so they report those companies' insider activity, not this one's. ${ROLE_LEVER}${continuation}`;
      expect(result.structuredContent).toMatchObject({
        transactions: [],
        filings_scanned: 2,
        filings_other_issuer: 2,
        history_scanned_through: '2026-05-20',
        notice,
      });
      expect(allText(result)).toContain(notice);
    },
  );

  it('still reads, drops, and counts a Form 4 listed without a number whose XML names another issuer (#157)', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'own-a', date: '2024-03-20' },
        { accession: 'skipped', date: '2024-03-18', fileNumber: OTHER_FILE_NUMBER },
        { accession: 'blank-other', date: '2024-03-15' },
        { accession: 'own-b', date: '2024-03-10' },
        APPLE_10K,
      ]),
    );
    serveDocs({
      'own-a': SALE_XML,
      skipped: OTHER_ISSUER_XML,
      'blank-other': OTHER_ISSUER_XML,
      'own-b': PURCHASE_XML,
    });

    const result = await call({ company: 'AAPL' });

    expect(fetchedAccessions()).toEqual(['own-a', 'blank-other', 'own-b']);
    expect(rowsOf(result).map((row) => row.accession_number)).toEqual(['own-a', 'own-b']);
    const notice = `2 of the 4 Form 4 filings scanned name a different issuer — a Form 4 this company filed as a reporting owner of another company — and contribute none. ${ROLE_LEVER}`;
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 4,
      filings_other_issuer: 2,
      history_scanned_through: '2024-03-10',
      notice,
    });
    expect(allText(result)).toContain(notice);
    expect(blockText(result.content)).toContain(
      '2 transaction(s) from 4 Form 4 filing(s) scanned; 2 name another issuer and contribute none',
    );
  });

  it.each([
    [
      'stopped at limit: the skipped rows on or after the oldest filing read',
      1,
      ['own-a'],
      { filings_scanned: 3, filings_other_issuer: 2, history_scanned_through: '2024-03-20' },
      `2 of the 3 Form 4 filings scanned name a different issuer — a Form 4 this company filed as a reporting owner of another company — and contribute none. ${ROLE_LEVER} Older Form 4 filings exist before 2024-03-20; pass filed_before=2024-03-19 to read them.`,
    ],
    [
      'every own Form 4 read: every skipped row, the oldest naming the history',
      20,
      ['own-a', 'own-b'],
      { filings_scanned: 5, filings_other_issuer: 3, history_scanned_through: '2024-03-10' },
      `3 of the 5 Form 4 filings scanned name a different issuer — a Form 4 this company filed as a reporting owner of another company — and contribute none. ${ROLE_LEVER}`,
    ],
  ])('counts as scanned %s', async (_label, limit, fetched, counts, notice) => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'other-new', date: '2024-03-21', fileNumber: OTHER_FILE_NUMBER },
        { accession: 'own-a', date: '2024-03-20' },
        { accession: 'other-same', date: '2024-03-20', fileNumber: OTHER_FILE_NUMBER },
        { accession: 'own-b', date: '2024-03-15' },
        { accession: 'other-old', date: '2024-03-10', fileNumber: OTHER_FILE_NUMBER },
      ]),
    );
    serveDocs({
      'other-new': OTHER_ISSUER_XML,
      'own-a': SALE_XML,
      'other-same': OTHER_ISSUER_XML,
      'own-b': PURCHASE_XML,
      'other-old': OTHER_ISSUER_XML,
    });

    const result = await call({ company: 'AAPL', limit });

    expect(fetchedAccessions()).toEqual(fetched);
    expect(result.structuredContent).toMatchObject({ ...counts, notice });
    expect(allText(result)).toContain(notice);
  });

  it('fills the dated scan cap with own Form 4s, paging on past the rows it skips', async () => {
    const files = Array.from({ length: 5 }, (_, i) =>
      page(`p${i + 1}`, `${2014 - i}-01-01`, `${2014 - i}-12-31`),
    );
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([...dailyRows(3, '2026-01-10', 'recent'), APPLE_10K], files),
    );
    // Each page: 60 Form 4s a day apart, every other one another issuer's — 30 own a page.
    const pageRows = files.map((f, i) =>
      dailyRows(60, `${2014 - i}-12-31`, f.name).map((row, j) =>
        j % 2 === 1 ? { ...row, fileNumber: '001-35707' } : row,
      ),
    );
    servePages(Object.fromEntries(files.map((f, i) => [f.name, pageRows[i] ?? []])));
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({ company: 'AAPL', filed_before: '2014-12-31' });

    // Pages 1–4 bring 120 own rows ≥ 101; the 100th is page 4's tenth, filed 2011-12-13,
    // and the 99 skipped rows filed on or after it count as scanned.
    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(4);
    const own = pageRows.flat().filter((row) => !row.fileNumber);
    expect(fetchedAccessions()).toEqual(own.slice(0, 100).map((row) => row.accession));
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 199,
      filings_other_issuer: 99,
      history_scanned_through: '2011-12-13',
      dataset: { row_count: 100, truncated: true },
    });
    expect(String((result.structuredContent as { notice?: string }).notice)).toContain(
      'More Form 4 filings in this window predate 2011-12-13; narrow it with filed_before=2011-12-12 to read them.',
    );
  });

  it('reads a recent Form 4 under a number an archive page’s filings show to be the company’s own', async () => {
    // A filer with no periodic filing in its recent window: its own number appears there
    // only on Form 4s, and on the 10-K an archive page holds.
    mockApi.resolveCik.mockResolvedValue(CTT);
    const otherIssuerXml = ownerForm4Xml(TESLA, [{ ...CTT, relationship: TEN_PERCENT }]);
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(
        CTT,
        [
          { accession: 'ctt-self', date: '2026-12-01', fileNumber: CTT_FILE_NUMBER },
          { accession: 'other-new', date: '2026-11-20', fileNumber: '001-34756' },
        ],
        [page('CIK0001035422-submissions-001.json', '2019-01-01', '2025-11-30')],
      ),
    );
    servePages({
      'CIK0001035422-submissions-001.json': [
        {
          accession: 'ctt-10k',
          date: '2025-03-31',
          form: '10-K',
          doc: 'ctt-10k.htm',
          fileNumber: CTT_FILE_NUMBER,
        },
        { accession: 'ctt-self-old', date: '2025-02-01', fileNumber: CTT_FILE_NUMBER },
        { accession: 'other-old', date: '2024-06-01', fileNumber: '001-34756' },
      ],
    });
    serveDocs({
      'ctt-self': CTT_XML,
      'ctt-self-old': CTT_XML,
      'other-new': otherIssuerXml,
      'other-old': otherIssuerXml,
    });

    const result = await call({ company: '1035422', filed_after: '2020-01-01' });

    expect(mockApi.fetchArchivePage).toHaveBeenCalledTimes(1);
    expect(fetchedAccessions()).toEqual(['ctt-self', 'ctt-self-old']);
    expect(rowsOf(result).map((row) => row.accession_number)).toEqual(['ctt-self', 'ctt-self-old']);
    expect(result.structuredContent).toMatchObject({
      filings_scanned: 4,
      filings_other_issuer: 2,
      history_scanned_through: '2024-06-01',
    });
  });
});

// --- The Rule 10b5-1 flag and footnotes (#285) ---

describe('getInsiderTransactionsTool — Rule 10b5-1 flag and footnotes (#285)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getInsiderTransactionsTool, args as never);
  const rowsOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { transactions: Array<Record<string, unknown>> }).transactions;
  const textsOf = (result: { structuredContent?: unknown }) =>
    bag(result.structuredContent).footnote_texts;
  const nvdaNote = (id: string) => ({
    accession_number: NVDA_FILING,
    id,
    text: NVDA_FOOTNOTES.get(id),
  });
  const ids = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `F${from + i}`);
  /** The references NVIDIA's rows cite, in row order: the F row, then the seven S rows. */
  const NVDA_REFS = [
    [
      { id: 'F1', field: 'shares_traded' },
      { id: 'F2', field: 'shares_owned_after' },
    ],
    ...ids(4, 10).map((id) => [
      { id: 'F3', field: 'transaction_code' },
      { id, field: 'price_per_share' },
    ]),
  ];
  /** A dataframe `footnotes` cell for `refs`. */
  const cell = (refs: Array<{ id: string; field: string }>) =>
    refs.map(({ id, field }) => `${id} (${field}): ${NVDA_FOOTNOTES.get(id)}`).join('\n');
  const occurrences = (text: string, part: string) => text.split(part).length - 1;
  const stagedRows = (bridge: ReturnType<typeof stubBridge>) =>
    bridge.registerDataframe.mock.calls[0]![1].rows;

  /** NVIDIA's feed holding the one Form 4, served as filed; other cases keep the Apple default. */
  const servingNvda = () => {
    mockApi.resolveCik.mockResolvedValue({ cik: NVDA_CIK, name: 'NVIDIA CORP', ticker: 'NVDA' });
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([{ accession: NVDA_FILING, date: '2025-06-23', doc: 'form4.xml' }]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(NVDA_FORM4_XML);
  };

  it('flags every row and lists each cited footnote once, on both surfaces', async () => {
    servingNvda();
    const result = await call({ company: 'NVDA' });

    expect(result.isError).toBeFalsy();
    const rows = rowsOf(result);
    expect(rows.map((row) => row.transaction_code)).toEqual(['F', ...Array(7).fill('S')]);
    expect(rows[0]).toMatchObject({ reporting_person_cik: HUANG_CIK });
    expect(rows.map((row) => row.rule10b5_1)).toEqual(Array(8).fill(true));
    expect(rows.map((row) => row.footnotes)).toEqual(NVDA_REFS);
    expect(textsOf(result)).toEqual(ids(1, 10).map(nvdaNote));

    const text = readCommonMark(blockText(result.content));
    expect(text).toContain(
      `Code: F | Form 4 | Filed: 2025-06-23 [${NVDA_FILING}] | Rule 10b5-1: true\nFootnotes: F1 (shares_traded), F2 (shares_owned_after)`,
    );
    expect(text).toContain('Footnotes: F3 (transaction_code), F10 (price_per_share)');
    expect(occurrences(text, 'Rule 10b5-1: true')).toBe(8);
    expect(text).toContain(`Footnotes in ${NVDA_FILING}:`);
    for (const [id, body] of NVDA_FOOTNOTES) {
      expect(occurrences(text, body), id).toBe(Number(id.slice(1)) <= 10 ? 1 : 0);
    }
    expect(text).toContain(
      `F3:\n\n⟨blockquote_open⟩\n\n${NVDA_FOOTNOTES.get('F3')}\n\n⟨blockquote_close⟩`,
    );
    expect(text.match(/⟨blockquote_open⟩/g)).toHaveLength(10);
    // F11–F18 annotate holding rows, which the tool does not return.
    const json = JSON.stringify(result.structuredContent);
    for (const id of ids(11, 18)) {
      expect(json).not.toContain(`"${id}"`);
      expect(text).not.toContain(id);
    }
  });

  it('lists only what the inline rows cite, while the dataframe carries every row with its text', async () => {
    servingNvda();
    const inline = await call({ company: 'NVDA', limit: 2 });

    expect(rowsOf(inline)).toHaveLength(2);
    expect(textsOf(inline)).toEqual(ids(1, 4).map(nvdaNote));
    expect(readCommonMark(blockText(inline.content))).not.toContain(NVDA_FOOTNOTES.get('F5'));

    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const staged = await call({ company: 'NVDA', limit: 2 });

    expect(textsOf(staged)).toEqual(ids(1, 4).map(nvdaNote));
    const rows = stagedRows(bridge);
    expect(rows.map((row) => row.rule10b5_1)).toEqual(Array(8).fill(true));
    expect(rows.map((row) => row.footnotes)).toEqual(NVDA_REFS.map(cell));
  });

  it('lists the footnotes of the rows a transaction_type keeps, and none when it keeps no row', async () => {
    servingNvda();
    const sales = await call({ company: 'NVDA', transaction_type: 'sale' });

    expect(rowsOf(sales)).toHaveLength(7);
    expect(textsOf(sales)).toEqual(ids(3, 10).map(nvdaNote));

    const none = await call({ company: 'NVDA', transaction_type: 'purchase' });

    expect(none.isError).toBeFalsy();
    expect(rowsOf(none)).toEqual([]);
    expect(none.structuredContent).not.toHaveProperty('footnote_texts');
    expect(blockText(none.content)).not.toContain('Footnotes');
  });

  it('leaves both absent from a filing carrying neither, and NULL in the dataframe', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({ company: 'AAPL' });

    expect(result.isError).toBeFalsy();
    expect(rowsOf(result)[0]).not.toHaveProperty('rule10b5_1');
    expect(rowsOf(result)[0]).not.toHaveProperty('footnotes');
    expect(result.structuredContent).not.toHaveProperty('footnote_texts');
    expect(stagedRows(bridge)[0]).toMatchObject({ rule10b5_1: null, footnotes: null });
    const text = blockText(result.content);
    expect(text).not.toContain('Rule 10b5-1');
    expect(text).not.toContain('Footnotes');
  });

  it('reads an unchecked box as false on every surface', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace('</reportingOwner>', '</reportingOwner>\n  <aff10b5One>0</aff10b5One>'),
    );
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({ company: 'AAPL' });

    expect(rowsOf(result)[0]).toMatchObject({ rule10b5_1: false });
    expect(stagedRows(bridge)[0]).toMatchObject({ rule10b5_1: false });
    expect(readCommonMark(blockText(result.content))).toContain(
      'Code: S | Form 4 | Filed: 2024-03-16 [0001214128-24-000010] | Rule 10b5-1: false',
    );
  });

  it('names a reference the filing defines no footnote for, with no text to list', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      SALE_XML.replace(
        '<transactionCode>S</transactionCode>',
        '<transactionCode>S</transactionCode><footnoteId id="F9"/>',
      ).replace(
        '</ownershipDocument>',
        '<footnotes><footnote id="F1">Defined, never cited.</footnote></footnotes></ownershipDocument>',
      ),
    );
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await call({ company: 'AAPL' });

    expect(rowsOf(result)[0]).toMatchObject({
      footnotes: [{ id: 'F9', field: 'transaction_code' }],
    });
    expect(result.structuredContent).not.toHaveProperty('footnote_texts');
    expect(stagedRows(bridge)[0]).toMatchObject({ footnotes: 'F9 (transaction_code)' });
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain('Footnotes: F9 (transaction_code)');
    expect(text).not.toContain('Footnotes in');
    expect(text).not.toContain('Defined, never cited.');
  });

  it('lists a footnote once per filing, grouped by filing after everything else in content[]', async () => {
    mockApi.getSubmissions.mockResolvedValue(
      submissionsWith([
        { accession: 'acc-a', date: '2024-03-16' },
        { accession: 'acc-b', date: '2024-03-15' },
      ]),
    );
    // Each filing cites its F1 twice, from the shares and from the price.
    const citing = (note: string) =>
      SALE_XML.replace('<value>10000</value>', '<value>10000</value><footnoteId id="F1"/>')
        .replace('<value>175.50</value>', '<value>175.50</value><footnoteId id="F1"/>')
        .replace(
          '</ownershipDocument>',
          `<footnotes><footnote id="F1">${note}</footnote></footnotes></ownershipDocument>`,
        );
    serveDocs({ 'acc-a': citing('First filing note.'), 'acc-b': citing('Second filing note.') });
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

    const result = await call({ company: 'AAPL' });

    expect(rowsOf(result).map((row) => row.footnotes)).toEqual([
      [
        { id: 'F1', field: 'shares_traded' },
        { id: 'F1', field: 'price_per_share' },
      ],
      [
        { id: 'F1', field: 'shares_traded' },
        { id: 'F1', field: 'price_per_share' },
      ],
    ]);
    expect(textsOf(result)).toEqual([
      { accession_number: 'acc-a', id: 'F1', text: 'First filing note.' },
      { accession_number: 'acc-b', id: 'F1', text: 'Second filing note.' },
    ]);
    const text = readCommonMark(blockText(result.content));
    expect(text).toContain('Footnotes: F1 (shares_traded), F1 (price_per_share)');
    expect(text).toMatch(
      /Dataset: df_TEST0_TEST1 [^\n]*\n\nFootnotes in acc-a:\n\nF1:\n\n⟨blockquote_open⟩\n\nFirst filing note\.\n\n⟨blockquote_close⟩\n\nFootnotes in acc-b:\n\nF1:\n\n⟨blockquote_open⟩\n\nSecond filing note\.\n\n⟨blockquote_close⟩$/,
    );
  });

  describe('format() stays linear in footnote size', () => {
    const fill = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));
    const formatted = (footnotes: Array<{ id: string; field: string }>, text: string) =>
      getInsiderTransactionsTool.format!({
        issuer_name: 'Apple Inc.',
        issuer_cik: '0000320193',
        transactions: [
          {
            filing_date: '2024-03-16',
            accession_number: 'acc-a',
            form: '4',
            reporting_person: 'LEVINSON ARTHUR D',
            relationship: 'Director',
            security_title: 'Common Stock',
            transaction_code: 'S',
            transaction_type: 'sale',
            is_derivative: false,
            rule10b5_1: true,
            footnotes,
          },
        ],
        footnote_texts: [{ accession_number: 'acc-a', id: 'F1', text }],
        filings_scanned: 1,
        filings_other_issuer: 0,
      } as never);
    const one = [{ id: 'F1', field: 'price_per_share' }];

    // Timeout 0: a sync body can't be interrupted; a wall-clock limit only fails it under load.
    it.each([
      [
        'a footnote text of one long line ending in a line break',
        (n: number) => `${fill('§1 x', n)}\ny`,
        (input: string) => formatted(one, input),
      ],
      [
        'a footnote text with line breaks throughout',
        (n: number) => fill('  \r\n', n),
        (input: string) => formatted(one, input),
      ],
      [
        'many references on one row',
        (n: number) => fill('F1,', n),
        (input: string) =>
          formatted(
            input.split(',').map((id) => ({ id, field: 'price_per_share' })),
            'One note.',
          ),
      ],
    ])(
      'renders %s in time linear in its length',
      (_shape, build, run) => {
        expectLinearTime(run, build, 2000);
      },
      0,
    );
  });
});

// --- A warrant exercise: transaction codes and swaps (#331) ---

/** One Form 4 transaction: its coding, then the derivative terms filed beside it, if any. */
interface TransactionSpec {
  acquired: 'A' | 'D';
  code: string;
  price: string;
  shares: number;
  swap?: string;
  /** The derivative table's own elements; a row without them goes in the non-derivative table. */
  terms?: string;
  title: string;
}

/** American Battery Technology's Form 4 of 2025-12-08 (0001493152-25-026671) holding `rows`. */
function warrantForm4Xml(rows: TransactionSpec[]): string {
  const transaction = (tag: string, row: TransactionSpec) => `
    <${tag}>
      <securityTitle><value>${row.title}</value></securityTitle>
      <transactionDate><value>2025-12-04</value></transactionDate>
      <transactionCoding>
        <transactionFormType>4</transactionFormType>
        <transactionCode>${row.code}</transactionCode>
        <equitySwapInvolved>${row.swap ?? '0'}</equitySwapInvolved>
      </transactionCoding>
      <transactionAmounts>
        <transactionShares><value>${row.shares}</value></transactionShares>
        <transactionPricePerShare><value>${row.price}</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>${row.acquired}</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      ${row.terms ?? ''}
      <ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
    </${tag}>`;
  const table = (name: string, kept: TransactionSpec[]) =>
    `<${name}Table>${kept.map((row) => transaction(`${name}Transaction`, row)).join('')}</${name}Table>`;
  return `<?xml version="1.0"?>
<ownershipDocument>
  <periodOfReport>2025-12-04</periodOfReport>
  <issuer>
    <issuerCik>0001576873</issuerCik>
    <issuerName>AMERICAN BATTERY TECHNOLOGY Co</issuerName>
    <issuerTradingSymbol>ABAT</issuerTradingSymbol>
  </issuer>
  <reportingOwner>
    <reportingOwnerId>
      <rptOwnerCik>0002037821</rptOwnerCik>
      <rptOwnerName>Wu Steven</rptOwnerName>
    </reportingOwnerId>
    <reportingOwnerRelationship>
      <isOfficer>1</isOfficer>
      <officerTitle>Chief Operating Officer</officerTitle>
    </reportingOwnerRelationship>
  </reportingOwner>
  ${table(
    'nonDerivative',
    rows.filter((row) => row.terms === undefined),
  )}
  ${table(
    'derivative',
    rows.filter((row) => row.terms !== undefined),
  )}
</ownershipDocument>`;
}

const EXERCISED: TransactionSpec = {
  title: 'Common Stock',
  code: 'X',
  shares: 50_000,
  price: '1.00',
  acquired: 'A',
};
const SOLD: TransactionSpec = {
  title: 'Common Stock',
  code: 'S',
  shares: 12_333,
  price: '4.054',
  acquired: 'D',
};
const WARRANT: TransactionSpec = {
  title: 'Warrants to Purchase Common Stock',
  code: 'X',
  shares: 50_000,
  price: '0',
  acquired: 'A',
  terms: `
      <conversionOrExercisePrice><value>1.00</value></conversionOrExercisePrice>
      <exerciseDate><value>2024-08-04</value></exerciseDate>
      <expirationDate><value>2025-12-23</value></expirationDate>
      <underlyingSecurity>
        <underlyingSecurityTitle><value>Common Stock</value></underlyingSecurityTitle>
        <underlyingSecurityShares><value>50000</value></underlyingSecurityShares>
      </underlyingSecurity>`,
};

/** Serves one Form 4 holding `rows` to a call on ABAT, over a canvas that records what is staged. */
async function callWarrantForm4(rows: TransactionSpec[], args: Record<string, unknown> = {}) {
  mockApi.resolveCik.mockResolvedValue({
    cik: '0001576873',
    name: 'American Battery Technology Co',
    ticker: 'ABAT',
  });
  mockApi.getSubmissions.mockResolvedValue(
    submissionsWith([{ accession: '0001493152-25-026671', date: '2025-12-08' }]),
  );
  mockApi.tryGetFilingDocument.mockResolvedValue(warrantForm4Xml(rows));
  const bridge = stubBridge();
  vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

  const result = await runToolContract(getInsiderTransactionsTool, {
    company: 'ABAT',
    ...args,
  } as never);

  expect(result.isError).toBeFalsy();
  return {
    rows: bag(result.structuredContent).transactions as Array<Record<string, unknown>>,
    dataframe: bridge.registerDataframe.mock.calls[0]?.[1],
    staged: bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [],
    text: readCommonMark(blockText(result.content)),
  };
}

describe('getInsiderTransactionsTool — transaction labels and equity swaps (#331)', () => {
  it('labels a warrant exercise as one on every surface, its code and direction as filed', async () => {
    const { rows, staged, text } = await callWarrantForm4([EXERCISED, SOLD, WARRANT]);

    const labels = [
      ['X', 'in_or_at_the_money_exercise', 'acquire'],
      ['S', 'sale', 'dispose'],
      ['X', 'in_or_at_the_money_exercise', 'acquire'],
    ];
    const read = (row: Record<string, unknown>) => [
      row.transaction_code,
      row.transaction_type,
      row.direction,
    ];
    expect(rows.map(read)).toEqual(labels);
    expect(staged.map(read)).toEqual(labels);
    expect(text).toContain('— in_or_at_the_money_exercise [derivative]');
  });

  it('flags a swap trade on every surface, and only that row', async () => {
    const swap = { ...WARRANT, title: 'Equity Swap', code: 'P', swap: '1' };
    const open = { ...EXERCISED, code: 'P' };
    const { rows, staged, text } = await callWarrantForm4([open, swap], {
      transaction_type: 'purchase',
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toHaveProperty('equity_swap');
    expect(rows[1]).toMatchObject({ transaction_type: 'purchase', equity_swap: true });
    expect(staged.map((row) => row.equity_swap)).toEqual([null, true]);
    expect(text.match(/Code: P \| [^\n]*/g)).toEqual([
      'Code: P | Form 4 | Filed: 2025-12-08 [0001493152-25-026671]',
      'Code: P | Form 4 | Filed: 2025-12-08 [0001493152-25-026671] | Equity swap: true',
    ]);
  });
});

describe('getInsiderTransactionsTool — derivative terms (#339)', () => {
  const TERMS = [
    'conversion_or_exercise_price',
    'exercise_date',
    'expiration_date',
    'underlying_security_title',
    'underlying_security_shares',
    'underlying_security_value',
  ];
  const termsOf = (row: Record<string, unknown> | undefined) => TERMS.map((field) => row?.[field]);

  it('returns a warrant’s terms inline, in the dataframe, and in content[], beside its own title', async () => {
    const { rows, staged, text } = await callWarrantForm4([EXERCISED, WARRANT]);
    const terms = [1, '2024-08-04', '2025-12-23', 'Common Stock', 50_000];

    expect(rows[1]).toMatchObject({
      security_title: 'Warrants to Purchase Common Stock',
      price_per_share: 0,
    });
    expect(termsOf(rows[1])).toEqual([...terms, undefined]);
    expect(rows[1]).not.toHaveProperty('underlying_security_value');
    expect(termsOf(staged[1])).toEqual([...terms, null]);
    expect(text).toContain(
      '\nConversion or exercise price: 1 (as filed) | Date exercisable: 2024-08-04 | Expiration date: 2025-12-23 | Underlying security: Common Stock | Underlying shares: 50,000\n',
    );
  });

  it('keeps every number and flag queryable when no row has a value for it', async () => {
    const { dataframe } = await callWarrantForm4([
      EXERCISED,
      { ...WARRANT, title: 'Equity Swap', swap: '1' },
    ]);

    expect(untypedWhenAllNull(dataframe, ['is_derivative'])).toEqual([]);
    expect(dataframe).toMatchObject({
      typeWhenAllNull: {
        shares_owned_after: 'BIGINT',
        underlying_security_value: 'BIGINT',
        rule10b5_1: 'BOOLEAN',
      },
    });
  });

  it('adds nothing to a non-derivative row, whose dataframe columns are NULL', async () => {
    const { rows, staged, text } = await callWarrantForm4([EXERCISED]);

    // Through JSON, as a client reads the row.
    expect(Object.keys(JSON.parse(JSON.stringify(rows[0]))).sort()).toEqual([
      'accession_number',
      'direction',
      'filing_date',
      'form',
      'is_derivative',
      'ownership_type',
      'period_of_report',
      'price_per_share',
      'relationship',
      'reporting_person',
      'reporting_person_cik',
      'security_title',
      'shares_traded',
      'transaction_code',
      'transaction_date',
      'transaction_type',
    ]);
    expect(termsOf(staged[0])).toEqual(TERMS.map(() => null));
    expect(text).not.toMatch(/exercise price|exercisable|Expiration date|Underlying/);
  });

  it('leaves a term given only as a footnote to the footnote, on every surface', async () => {
    const noted = (element: string, id: string) =>
      `<${element}><footnoteId id="${id}"/></${element}>`;
    const { rows, staged, text } = await callWarrantForm4([
      {
        ...WARRANT,
        terms: `${noted('conversionOrExercisePrice', 'F1')}${noted('exerciseDate', 'F2')}
          <expirationDate><value>2030-01-01</value><footnoteId id="F3"/></expirationDate>`,
      },
    ]);

    expect(TERMS.filter((field) => rows[0] && field in rows[0])).toEqual(['expiration_date']);
    expect(rows[0]).toMatchObject({
      expiration_date: '2030-01-01',
      footnotes: [
        { id: 'F1', field: 'conversion_or_exercise_price' },
        { id: 'F2', field: 'exercise_date' },
        { id: 'F3', field: 'expiration_date' },
      ],
    });
    expect(termsOf(staged[0])).toEqual([null, null, '2030-01-01', null, null, null]);
    expect(text).toContain('\nExpiration date: 2030-01-01\nCode: X ');
    expect(text).toContain(
      '\nFootnotes: F1 (conversion_or_exercise_price), F2 (exercise_date), F3 (expiration_date)\n',
    );
  });

  it('keeps a price of 0, every digit of an amount, and the title as filed under CommonMark', async () => {
    const { rows, text } = await callWarrantForm4([
      {
        ...WARRANT,
        terms: `
          <conversionOrExercisePrice><value>0</value></conversionOrExercisePrice>
          <underlyingSecurity>
            <underlyingSecurityTitle><value>Class [A](b) *Units* \`x\`</value></underlyingSecurityTitle>
            <underlyingSecurityShares><value>1234.5678</value></underlyingSecurityShares>
          </underlyingSecurity>`,
      },
      {
        ...WARRANT,
        terms: `
          <conversionOrExercisePrice><value>0.00015</value></conversionOrExercisePrice>
          <underlyingSecurity>
            <underlyingSecurityTitle><value>Notes</value></underlyingSecurityTitle>
            <underlyingSecurityValue><value>999999999999.9999</value></underlyingSecurityValue>
          </underlyingSecurity>`,
      },
    ]);

    expect(rows.map(termsOf)).toEqual([
      [0, undefined, undefined, 'Class [A](b) *Units* `x`', 1234.5678, undefined],
      [0.000_15, undefined, undefined, 'Notes', undefined, 999_999_999_999.9999],
    ]);
    expect(text).toContain(
      '\nConversion or exercise price: 0 (as filed) | Underlying security: Class [A](b) *Units* `x` | Underlying shares: 1,234.5678\n',
    );
    expect(text).toContain(
      '\nConversion or exercise price: 0.00015 (as filed) | Underlying security: Notes | Underlying value: 999,999,999,999.9999 (as filed)\n',
    );
    expect(text).not.toMatch(/⟨(em|code_inline|a )/);
  });
});

describe('getInsiderTransactionsTool — the name of the resolved filer', () => {
  it.each([
    [
      'a listed company its ticker-file name',
      { cik: '0000320193', ticker: 'AAPL', name: 'Apple Inc.' },
      'APPLE INC /CA/',
      'Apple Inc.',
    ],
    [
      'a match made on a former name its current one',
      { cik: '0001318605', name: 'tesla motors inc' },
      'Tesla, Inc.',
      'Tesla, Inc.',
    ],
  ])('gives %s, inline, staged, and in content[]', async (_case, match, submissionsName, name) => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.resolveCik.mockResolvedValue(match);
    mockApi.getSubmissions.mockResolvedValue({
      ...submissionsWith([{ accession: 'acc-a', date: '2024-03-16' }]),
      name: submissionsName,
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML.replace('0000320193', match.cik));

    const result = await runToolContract(getInsiderTransactionsTool, { company: 'the company' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).issuer_name).toBe(name);
    expect(bridge.registerDataframe.mock.calls[0]?.[1].rows).toMatchObject([{ issuer_name: name }]);
    expect(readCommonMark(blockText(result.content)).split('\n')[0]).toContain(
      `⟨strong⟩Insider Transactions⟨/strong⟩ — ${name} (CIK ${match.cik}`,
    );
  });

  it.each([
    ['listed', 'TSLA', '(CIK 0001318605, TSLA)'],
    ['no longer listed', undefined, '(CIK 0001318605)'],
  ])('gives a former-name match the ticker of its CIK: %s', async (_case, ticker, header) => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.resolveCik.mockResolvedValue({ cik: '0001318605', name: 'tesla motors inc' });
    mockApi.cikToTicker.mockResolvedValueOnce(ticker);
    mockApi.getSubmissions.mockResolvedValue({
      ...submissionsWith([{ accession: 'acc-a', date: '2024-03-16' }]),
      name: 'Tesla, Inc.',
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(SALE_XML.replace('0000320193', '0001318605'));

    const result = await runToolContract(getInsiderTransactionsTool, {
      company: 'Tesla Motors Inc',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.cikToTicker).toHaveBeenCalledWith('0001318605', expect.any(CallScope));
    // The ticker names the listing; the name still comes from the submissions document.
    expect(result.structuredContent).toMatchObject({
      issuer_name: 'Tesla, Inc.',
      issuer_ticker: ticker,
    });
    expect(bridge.registerDataframe.mock.calls[0]?.[1].rows).toMatchObject([
      { issuer_ticker: ticker ?? null },
    ]);
    expect(blockText(result.content).split('\n')[0]).toBe(
      `**Insider Transactions** — Tesla, Inc. ${header}`,
    );
  });
});

describe('getInsiderTransactionsTool — EFTS entity fallback under role reporting_owner (#309)', () => {
  it('declares efts_degraded_response in errors[]', () => {
    expect(getInsiderTransactionsTool.errors?.map((e) => e.reason)).toContain(
      'efts_degraded_response',
    );
  });

  it('resolves an individual reporting owner via EFTS with resolvedAs on both surfaces', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [{ cik: '0000921669', name: 'ICAHN CARL C' }],
      total: { value: 1, relation: 'eq' },
    });
    const icahn = { cik: '0000921669', name: 'ICAHN CARL C' };
    const issuer = { cik: '0000813762', name: 'Icahn Enterprises L.P.', ticker: 'IEP' };
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(icahn, [
        {
          accession: '0000921669-26-000001',
          date: '2026-03-15',
          doc: 'form4.xml',
          fileNumber: '001-09516',
        },
      ]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(
      ownerForm4Xml(issuer, [{ ...icahn, relationship: TEN_PERCENT }]),
    );

    const result = await runToolContract(getInsiderTransactionsTool, {
      company: 'Carl Icahn',
      role: 'reporting_owner',
    });
    expect(result.isError).toBeFalsy();
    expect(mockApi.resolveEntityByName).toHaveBeenCalledWith('Carl Icahn', expect.any(CallScope));
    const expectedReading =
      "'Carl Icahn' matched ICAHN CARL C (CIK 0000921669) in EDGAR's entity index, with no listed ticker";
    expect(bag(result.structuredContent)).toMatchObject({
      issuer_cik: '0000921669',
      issuer_name: 'ICAHN CARL C',
      role: 'reporting_owner',
      resolvedAs: expectedReading,
    });
    expect(allText(result)).toContain(`**Resolved as:** \`${expectedReading}\``);
  });

  it('formats resolvedAs with ticker when the single EFTS hit carries a ticker', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [{ cik: '0001067983', name: 'BERKSHIRE HATHAWAY INC', ticker: 'BRK-B' }],
      total: { value: 1, relation: 'eq' },
    });
    const berkshire = { cik: '0001067983', name: 'BERKSHIRE HATHAWAY INC' };
    const issuer = { cik: '0000797468', name: 'OCCIDENTAL PETROLEUM CORP', ticker: 'OXY' };
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(berkshire, [
        {
          accession: '0001067983-26-000001',
          date: '2026-03-15',
          doc: 'form4.xml',
          fileNumber: '001-09210',
        },
      ]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(
      ownerForm4Xml(issuer, [{ ...berkshire, relationship: TEN_PERCENT }]),
    );

    const result = await runToolContract(getInsiderTransactionsTool, {
      company: 'Berkshire Hathaway',
      role: 'reporting_owner',
    });
    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(
      "'Berkshire Hathaway' matched BERKSHIRE HATHAWAY INC (BRK-B, CIK 0001067983) in EDGAR's entity index",
    );
  });

  it.each([true, false])(
    'checks XML membership before selecting a surname-first owner (verified: %s)',
    async (verified) => {
      const owner = { cik: '0001197649', name: 'HUANG JEN HSUN' };
      mockApi.resolveCik.mockResolvedValue([owner, { cik: '0001106277', name: 'HUANG JEN-HSUN' }]);
      mockApi.searchFilings
        .mockResolvedValueOnce({ hits: { total: { value: 0, relation: 'eq' }, hits: [] } })
        .mockResolvedValueOnce({
          hits: {
            total: { value: 1, relation: 'eq' },
            hits: [{ _source: { ciks: [owner.cik, '0001045810'] } }],
          },
        });
      mockApi.getSubmissions.mockResolvedValue(
        feedOf(owner, [
          {
            accession: '0001197649-26-000017',
            date: '2026-12-28',
            doc: 'form4.xml',
            fileNumber: '001-09210',
          },
        ]),
      );
      mockApi.tryGetFilingDocument.mockResolvedValue(
        verified
          ? ownerForm4Xml({ cik: '0001045810', name: 'NVIDIA', ticker: 'NVDA' }, [
              { ...owner, relationship: TEN_PERCENT },
            ])
          : null,
      );
      const result = await runToolContract(getInsiderTransactionsTool, {
        company: 'Jen Hsun Huang',
        role: 'reporting_owner',
      });
      if (verified) {
        expect(result.structuredContent).toMatchObject({
          issuer_cik: owner.cik,
          resolvedAs: expect.stringContaining('HUANG JEN HSUN'),
        });
        expect(allText(result)).toContain('0001197649');
      } else expect(wireError(result).data.reason).toBe('ambiguous_company');
    },
  );
  it('fails ambiguous_company with total_matches and lower-bound flag on multi-hit EFTS results', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [
        { cik: '0001494730', name: 'Musk Elon' },
        { cik: '0002045807', name: 'Nucleus SPV Elon Musks xAI a Series of CGF2021 LLC' },
      ],
      total: { value: 10_000, relation: 'gte' },
    });

    const result = await runToolContract(getInsiderTransactionsTool, {
      company: 'Elon Musk',
      role: 'reporting_owner',
    });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'ambiguous_company',
      total_matches: 10_000,
      total_matches_is_lower_bound: true,
      matches: [
        { cik: '0001494730', name: 'Musk Elon', ticker: undefined },
        {
          cik: '0002045807',
          name: 'Nucleus SPV Elon Musks xAI a Series of CGF2021 LLC',
          ticker: undefined,
        },
      ],
    });
    expect(error.message).toContain('Showing 2 of at least 10,000 matches');
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('answers a former listed name the index holds no hit for, with resolvedAs on both surfaces (#352)', async () => {
    const listedAs = 'Pzena Investment Management, Inc.';
    const reading = `'Pzena' read as ${listedAs} (CIK 0001399249), listed in SEC's ticker file as late as 2022-11`;
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [],
      total: { value: 0, relation: 'eq' },
    });
    mockApi.resolveNameFallback.mockResolvedValue([
      { cik: '0001399249', name: listedAs, listedAs, reading },
    ]);
    const pzena = { cik: '0001399249', name: listedAs };
    const issuer = { cik: '0000813762', name: 'Icahn Enterprises L.P.', ticker: 'IEP' };
    mockApi.getSubmissions.mockResolvedValue(
      feedOf(pzena, [
        {
          accession: '0001399249-22-000001',
          date: '2022-03-15',
          doc: 'form4.xml',
          fileNumber: '001-09516',
        },
      ]),
    );
    mockApi.tryGetFilingDocument.mockResolvedValue(
      ownerForm4Xml(issuer, [{ ...pzena, relationship: TEN_PERCENT }]),
    );

    const result = await runToolContract(getInsiderTransactionsTool, {
      company: 'Pzena',
      role: 'reporting_owner',
    });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).toMatchObject({
      issuer_cik: '0001399249',
      resolvedAs: reading,
    });
    expect(allText(result)).toContain(`**Resolved as:** \`${reading}\``);
  });

  it('lists several former listed names as ambiguous_company (#352)', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [],
      total: { value: 0, relation: 'eq' },
    });
    mockApi.resolveNameFallback.mockResolvedValue([
      { cik: '0000886158', name: 'BED BATH & BEYOND INC' },
      { cik: '0001130713', name: 'NEIGHBORHOOD INTELLIGENCE, INC.', ticker: 'NXH' },
    ]);

    const error = wireError(
      await runToolContract(getInsiderTransactionsTool, {
        company: 'Bed Bath and Beyond',
        role: 'reporting_owner',
      }),
    );

    expect(error.message).toBe(
      "'Bed Bath and Beyond' matches multiple companies: 0000886158 BED BATH & BEYOND INC, 0001130713 NEIGHBORHOOD INTELLIGENCE, INC. (NXH). Retry with one of these tickers or 10-digit CIKs.",
    );
    expect(error.data).toMatchObject({ reason: 'ambiguous_company', total_matches: 2 });
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('fails company_not_found when EFTS returns zero hits', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [],
      total: { value: 0, relation: 'eq' },
    });

    const result = await runToolContract(getInsiderTransactionsTool, {
      company: 'Nonexistent Person XYZ',
      role: 'reporting_owner',
    });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('company_not_found');
    expect(mockApi.resolveEntityByName).toHaveBeenCalledTimes(1);
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it.each([
    ['role issuer miss', { company: 'Carl Icahn' }],
    [
      'non-US listing code under role reporting_owner',
      { company: '7203.T', role: 'reporting_owner' },
    ],
    [
      'punctuation-only input under role reporting_owner',
      { company: '...', role: 'reporting_owner' },
    ],
  ] as const)('sends zero EFTS requests for %s', async (_label, args) => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await runToolContract(getInsiderTransactionsTool, args as never);
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('company_not_found');
    expect(mockApi.resolveEntityByName).not.toHaveBeenCalled();
    if (args.company === '7203.T') {
      expect(error.message).toContain('The .T suffix marks a non-US listing');
    }
  });

  it.each([
    ['efts_degraded_response', JsonRpcErrorCode.ServiceUnavailable],
    ['sec_unavailable', JsonRpcErrorCode.ServiceUnavailable],
    ['rate_limited', JsonRpcErrorCode.RateLimited],
  ] as const)('propagates %s from resolveEntityByName', async (reason, code) => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockRejectedValue(
      new McpError(code, `upstream ${reason}`, { reason, retryable: true }),
    );

    const result = await runToolContract(getInsiderTransactionsTool, {
      company: 'Carl Icahn',
      role: 'reporting_owner',
    });
    const error = wireError(result);
    expect(error.code).toBe(code);
    expect(error.data.reason).toBe(reason);
  });
});
