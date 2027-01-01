/**
 * @fileoverview Tests for get-beneficial-owners — filing selection off the issuer's own
 * submissions feed, the form_kind and amendment filters, the December 2024 coverage
 * boundary the legacy form names sit behind, per-person canvas rows, the filer text kept with
 * its line breaks, bounded and flagged per field, and quoted as data in `content[]` (#200), and
 * the company-identifier aliases on `issuer` (#152).
 * @module tests/mcp-server/tools/definitions/get-beneficial-owners.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGetBeneficialOwnersTool,
  getBeneficialOwnersTool,
} from '@/mcp-server/tools/definitions/get-beneficial-owners.tool.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import type { FilingsRecent } from '@/services/edgar/types.js';
import {
  allText,
  at,
  bag,
  blockText,
  records,
  untypedWhenAllNull,
  wireError,
} from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importActual) => {
  const actual = await importActual<typeof import('@/services/edgar/edgar-api-service.js')>();
  return { ...actual, getEdgarApiService: vi.fn(), initEdgarApiService: vi.fn() };
});

import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';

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

import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';

interface FilingRow {
  /**
   * EDGAR's acceptance timestamp. Defaults to one that keeps the listed order within a filing
   * date (a later row accepted a second earlier), the order the feed lists rows in.
   */
  acceptanceDateTime?: string;
  accessionNumber: string;
  /**
   * EDGAR's file number on this feed's row: a schedule's `005-` number sits on its subject
   * company's row, and the filer's row carries none (`''`). Defaults to the subject side.
   */
  fileNumber?: string;
  filingDate: string;
  form: string;
  primaryDocument?: string;
}

/** The subject company's `005-` file number every fixture row carries by default. */
const SUBJECT_FILE_NUMBER = '005-12345';

/** A time of day `seconds` after midnight, as EDGAR writes an acceptance timestamp's time. */
function timeOfDay(seconds: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

function recent(rows: FilingRow[]): FilingsRecent {
  return {
    form: rows.map((r) => r.form),
    accessionNumber: rows.map((r) => r.accessionNumber),
    acceptanceDateTime: rows.map(
      (r, i) => r.acceptanceDateTime ?? `${r.filingDate}T${timeOfDay(86_399 - i)}.000Z`,
    ),
    fileNumber: rows.map((r) => r.fileNumber ?? SUBJECT_FILE_NUMBER),
    filingDate: rows.map((r) => r.filingDate),
    reportDate: rows.map(() => ''),
    primaryDocument: rows.map((r) => r.primaryDocument ?? 'xslSCHEDULE_13G_X01/primary_doc.xml'),
    primaryDocDescription: rows.map(() => ''),
  };
}

function thirteenG(name: string, percent: number, opts: { comment?: string } = {}): string {
  return `<?xml version="1.0"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/schedule13g">
  <headerData><submissionType>SCHEDULE 13G</submissionType></headerData>
  <formData>
    <coverPageHeader>
      <issuerInfo><issuerCik>0000320193</issuerCik><issuerName>Apple Inc.</issuerName></issuerInfo>
      <issuerCusip>037833100</issuerCusip>
      <securitiesClassTitle>Common Stock</securitiesClassTitle>
      <eventDateRequiresFilingThisStatement>03/31/2026</eventDateRequiresFilingThisStatement>
    </coverPageHeader>
    <coverPageHeaderReportingPersonDetails>
      <reportingPersonName>${name}</reportingPersonName>
      <citizenshipOrOrganization>PA</citizenshipOrOrganization>
      <reportingPersonBeneficiallyOwnedNumberOfShares>
        <soleVotingPower>1</soleVotingPower><sharedVotingPower>2</sharedVotingPower>
        <soleDispositivePower>3</soleDispositivePower><sharedDispositivePower>4</sharedDispositivePower>
      </reportingPersonBeneficiallyOwnedNumberOfShares>
      <reportingPersonBeneficiallyOwnedAggregateNumberOfShares>10</reportingPersonBeneficiallyOwnedAggregateNumberOfShares>
      <classPercent>${percent}</classPercent>
      <typeOfReportingPerson>IA</typeOfReportingPerson>
      ${opts.comment ? `<comments>${opts.comment}</comments>` : ''}
    </coverPageHeaderReportingPersonDetails>
  </formData>
</edgarSubmission>`;
}

/** `text` as XML character data, a carriage return written as the `&#13;` reference filers use. */
function xmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;');
}

interface ThirteenDOptions {
  /** Cover-page footnote of the first reporting person (Activist LP); the second has none. */
  comment?: string;
  /** Name of the first reporting person, in place of Activist LP. */
  name?: string;
  securityClass?: string;
}

function thirteenD(purpose: string, opts: ThirteenDOptions = {}): string {
  return `<?xml version="1.0"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/schedule13D">
  <headerData><submissionType>SCHEDULE 13D</submissionType></headerData>
  <formData>
    <coverPageHeader>
      <issuerInfo><issuerCIK>0000320193</issuerCIK><issuerName>Apple Inc.</issuerName></issuerInfo>
      <issuerCusips><issuerCusipNumber>037833100</issuerCusipNumber></issuerCusips>
      ${opts.securityClass ? `<securitiesClassTitle>${xmlText(opts.securityClass)}</securitiesClassTitle>` : ''}
      <dateOfEvent>03/13/2026</dateOfEvent>
    </coverPageHeader>
    <reportingPersons>
      <reportingPersonInfo>
        <reportingPersonCIK>0001111111</reportingPersonCIK>
        <reportingPersonName>${xmlText(opts.name ?? 'Activist LP')}</reportingPersonName>
        <percentOfClass>6.2</percentOfClass>
        <typeOfReportingPerson>PN</typeOfReportingPerson>
        ${opts.comment === undefined ? '' : `<commentContent>${xmlText(opts.comment)}</commentContent>`}
      </reportingPersonInfo>
      <reportingPersonInfo>
        <reportingPersonCIK>0002222222</reportingPersonCIK>
        <reportingPersonName>Activist GP</reportingPersonName>
        <percentOfClass>6.2</percentOfClass>
        <typeOfReportingPerson>OO</typeOfReportingPerson>
      </reportingPersonInfo>
    </reportingPersons>
    <items1To7><item4><transactionPurpose>${xmlText(purpose)}</transactionPurpose></item4></items1To7>
  </formData>
</edgarSubmission>`;
}

function stubBridge() {
  return {
    registerDataframe: vi.fn(
      async (
        _ctx: unknown,
        opts: { rows: Array<Record<string, unknown>>; queryParams?: Record<string, unknown> },
      ) => ({
        tableName: 'df_TEST0_TEST1',
        rowCount: opts.rows.length,
        expiresAt: '2026-12-31T00:00:00.000Z',
        columnSchema: [],
      }),
    ),
  };
}

const mockApi = {
  searchFilings: vi.fn(),
  resolveCik: vi.fn(),
  resolveEntityByName: vi.fn(),
  resolveNameFallback: vi.fn(),
  getSubmissions: vi.fn(),
  tryGetFilingDocument: vi.fn(),
  fetchArchivePage: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.tryGetFilingDocument.mockReset();
  mockApi.fetchArchivePage.mockReset();
  mockApi.resolveEntityByName.mockReset();
  // A call with no date window reads the recent block alone (#279).
  mockApi.fetchArchivePage.mockRejectedValue(new Error('unexpected archive page read'));
  // Only role: "filer" on a local miss with a real name calls EFTS (#309).
  mockApi.resolveEntityByName.mockRejectedValue(new Error('unexpected entity search'));
  // A name the index holds no hit for was never listed either, unless a test says so (#352).
  mockApi.resolveNameFallback.mockResolvedValue([]);
  mockApi.searchFilings.mockResolvedValue({
    hits: { total: { value: 0, relation: 'eq' }, hits: [] },
  });
  vi.mocked(getCanvasBridge).mockReturnValue(undefined as never);
  vi.mocked(getEdgarApiService).mockReturnValue(mockApi as never);
  mockApi.resolveCik.mockResolvedValue({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' });
  mockApi.getSubmissions.mockResolvedValue({
    name: 'Apple Inc.',
    filings: {
      recent: recent([
        { form: 'SCHEDULE 13G', accessionNumber: '0000000001-26-000001', filingDate: '2026-04-29' },
        {
          form: 'SCHEDULE 13G/A',
          accessionNumber: '0000000002-26-000002',
          filingDate: '2026-03-26',
        },
        { form: 'SC 13G/A', accessionNumber: '0000000003-24-000003', filingDate: '2024-02-13' },
        { form: '10-K', accessionNumber: '0000000004-26-000004', filingDate: '2026-01-30' },
      ]),
      // EDGAR always lists the archive-page manifest, empty for a filer with none.
      files: [],
    },
  });
  mockApi.tryGetFilingDocument.mockResolvedValue(thirteenG('The Vanguard Group', 7.48));
});

describe('getBeneficialOwnersTool', () => {
  it('prints every digit of an amount owned in content[]', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      thirteenG('The Vanguard Group', 7.4821).replace('>10<', '>1234567.8915<'),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', limit: 1 });

    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          reporting_persons: [{ aggregate_amount_owned: 1_234_567.8915, percent_of_class: 7.4821 }],
        },
      ],
    });
    expect(blockText(result.content)).toContain('\n  1,234,567.8915 shares | 7.4821% of class\n');
  });

  it('backfills beyond another issuer and failed documents until limit matching successes', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent(
          ['other', 'missing', 'bad', 'own', 'older'].map((accessionNumber) => ({
            accessionNumber,
            form: 'SCHEDULE 13G',
            filingDate: '2026-04-29',
          })),
        ),
      },
    });
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.tryGetFilingDocument
      .mockResolvedValueOnce(thirteenG('Wrong Owner', 8).replace('0000320193', '0000920760'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('<not-a-schedule/>')
      .mockResolvedValueOnce(thirteenG('Correct Owner', 7).replace('0000320193', '320193'));
    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', limit: 1 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 5,
      filings_examined: 4,
      filings_not_examined: 1,
      filings_parsed: 1,
      filings_excluded_other_issuer: 1,
      partial: true,
      truncated: true,
      filings_failed: [
        { accession_number: 'missing', reason: 'document_not_found' },
        { accession_number: 'bad', reason: 'unparseable' },
      ],
      filings: [{ accession_number: 'own' }],
      dataset: { truncated: true, row_count: 1 },
    });
    expect(mockApi.tryGetFilingDocument.mock.calls.map((call) => call[1])).toEqual([
      'other',
      'missing',
      'bad',
      'own',
    ]);
    expect(bridge.registerDataframe.mock.calls[0]?.[1].rows).toEqual([
      expect.objectContaining({ issuer_cik: '0000320193', reporting_person: 'Correct Owner' }),
    ]);
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).not.toContain('Wrong Owner');
    for (const value of [
      'missing',
      'document_not_found',
      'bad',
      'unparseable',
      '4 examined',
      '1 excluded',
      '1 not examined',
      'partial',
      'Raise limit',
      'secedgar_get_filing',
      'df_TEST0_TEST1',
    ]) {
      expect(text).toContain(value);
    }
  });

  it.each([
    ['document_not_found', null],
    ['unparseable', '<not-a-schedule/>'],
    [
      'unparseable',
      thirteenG('Unknown Issuer', 7).replace('<issuerCik>0000320193</issuerCik>', ''),
    ],
  ])('discloses all failed documents as %s without false limit recovery', async (reason, xml) => {
    mockApi.tryGetFilingDocument.mockResolvedValue(xml);
    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      filings_parsed: 0,
      filings_examined: 2,
      filings_not_examined: 0,
      filings_excluded_other_issuer: 0,
      partial: true,
      filings_failed: [
        { accession_number: '0000000001-26-000001', reason },
        { accession_number: '0000000002-26-000002', reason },
      ],
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain(String(reason));
    expect(text).toContain('secedgar_get_filing');
    expect(text).not.toContain('Raise limit');
    expect(bag(result.structuredContent).truncated).not.toBe(true);
  });

  it('returns an accurately empty result when every schedule names another issuer', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(
      thirteenG('Wrong Owner', 7).replace('0000320193', '920760'),
    );
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });
    expect(result.structuredContent).toMatchObject({
      filings_parsed: 0,
      filings_examined: 2,
      filings_excluded_other_issuer: 2,
      filings_not_examined: 0,
      filings_failed: [],
      partial: false,
      filings: [],
    });
    expect(bridge.registerDataframe).not.toHaveBeenCalled();
    expect(
      result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
    ).toContain('2 examined filings name another issuer');
    expect(blockText(result.content)).not.toContain('none of');
  });

  it.each([50, 51])('examines at most 50 of %i indexed schedules', async (total) => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent(
          Array.from({ length: total }, (_, i) => ({
            accessionNumber: `other-${i}`,
            form: 'SCHEDULE 13G',
            filingDate: '2026-04-29',
          })),
        ),
      },
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(
      thirteenG('Other', 7).replace('0000320193', '920760'),
    );
    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', limit: 1 });
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: total,
      filings_examined: 50,
      filings_not_examined: total - 50,
      filings_excluded_other_issuer: 50,
      filings_parsed: 0,
      partial: false,
      filings_failed: [],
    });
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(50);
    expect(bag(result.structuredContent).truncated === true).toBe(total === 51);
    if (total === 51) {
      const text = result.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      expect(text).toContain('50-document scan ceiling');
      expect(text).not.toContain('Raise limit');
    }
  });

  it('names the scan ceiling when the fiftieth document also fills the result limit', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent(
          Array.from({ length: 51 }, (_, i) => ({
            accessionNumber: `filing-${i}`,
            form: 'SCHEDULE 13G',
            filingDate: '2026-04-29',
          })),
        ),
      },
    });
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik, accession) =>
      thirteenG('Owner', 7).replace('0000320193', accession === 'filing-49' ? '320193' : '920760'),
    );
    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', limit: 1 });
    expect(result.structuredContent).toMatchObject({
      filings_examined: 50,
      filings_parsed: 1,
      filings_excluded_other_issuer: 49,
      filings_not_examined: 1,
      truncated: true,
      cap: 50,
      filings: [{ accession_number: 'filing-49' }],
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('50-document scan ceiling');
    expect(text).not.toContain('Raise limit');
  });

  it('does not recommend raising an already maximal result limit', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent(
          Array.from({ length: 21 }, (_, i) => ({
            accessionNumber: `filing-${i}`,
            form: 'SCHEDULE 13G',
            filingDate: '2026-04-29',
          })),
        ),
      },
    });
    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', limit: 20 });
    expect(result.structuredContent).toMatchObject({
      filings_parsed: 20,
      filings_examined: 20,
      filings_not_examined: 1,
      truncated: true,
      cap: 20,
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('form_kind');
    expect(text).not.toContain('Raise limit');
  });

  it('preserves a document service failure instead of returning an incomplete success', async () => {
    const failure = new Error('SEC document service unavailable');
    mockApi.tryGetFilingDocument.mockRejectedValueOnce(failure);
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    await expect(
      getBeneficialOwnersTool.handler(getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' }), ctx),
    ).rejects.toBe(failure);
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(1);
  });

  it('stops between documents with the caller cancellation reason intact', async () => {
    const controller = new AbortController();
    const reason = new Error('Caller stopped ownership scan');
    mockApi.tryGetFilingDocument.mockImplementationOnce(async () => {
      controller.abort(reason);
      return thirteenG('Other', 7).replace('0000320193', '920760');
    });
    const ctx = createMockContext({
      errors: getBeneficialOwnersTool.errors,
      signal: controller.signal,
    });
    await expect(
      getBeneficialOwnersTool.handler(getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' }), ctx),
    ).rejects.toBe(reason);
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(1);
  });

  it('keeps a matching filing despite one missing document, without truncating the dataset', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
    mockApi.tryGetFilingDocument.mockResolvedValueOnce(null);
    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', limit: 2 });
    expect(result.structuredContent).toMatchObject({
      filings_examined: 2,
      filings_parsed: 1,
      filings_not_examined: 0,
      filings_excluded_other_issuer: 0,
      partial: true,
      filings_failed: [{ accession_number: '0000000001-26-000001', reason: 'document_not_found' }],
      dataset: { truncated: false, row_count: 1 },
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('document_not_found');
    expect(text).toContain('df_TEST0_TEST1');
    expect(text).not.toContain('Raise limit');
    expect(bag(result.structuredContent).truncated).not.toBe(true);
  });

  it('selects the structured schedules out of the issuer submissions feed', async () => {
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.total_structured_filings).toBe(2);
    expect(result.filings_parsed).toBe(2);
    expect(result.filings.map((f) => f.accession_number)).toEqual([
      '0000000001-26-000001',
      '0000000002-26-000002',
    ]);
  });

  it('counts the pre-2024 legacy filings it cannot parse instead of hiding them', async () => {
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.legacy_filings_before_coverage).toBe(1);
    expect(result.structured_coverage_from).toBe('2024-12-18');
  });

  it('fetches the raw XML, not the human-readable rendering the feed points at', async () => {
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', limit: 1 });
    await getBeneficialOwnersTool.handler(input, ctx);

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledWith(
      '0000320193',
      '0000000001-26-000001',
      'primary_doc.xml',
      expect.any(CallScope),
    );
    // The scope carries the caller's own signal, so a cancel reaches SEC (#179).
    expect(mockApi.tryGetFilingDocument.mock.calls[0]?.[3].signal).toBe(ctx.signal);
    // A newest matching schedule still costs exactly one document request.
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(1);
  });

  it('excludes amendments when asked, and marks the ones it keeps', async () => {
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({
      issuer: 'AAPL',
      include_amendments: false,
    });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.total_structured_filings).toBe(1);
    expect(result.filings[0]?.is_amendment).toBe(false);
  });

  it('filters to one schedule kind when form_kind names it', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent([
          {
            form: 'SCHEDULE 13D',
            accessionNumber: '0000000005-26-000005',
            filingDate: '2026-05-01',
          },
          {
            form: 'SCHEDULE 13G',
            accessionNumber: '0000000001-26-000001',
            filingDate: '2026-04-29',
          },
        ]),
      },
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(thirteenD('Board representation.'));

    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', form_kind: '13D' });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.total_structured_filings).toBe(1);
    expect(result.filings[0]?.schedule).toBe('13D');
    expect(result.filings[0]?.purpose_of_transaction).toBe('Board representation.');
  });

  it('lists every reporting person of a joint filing separately', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent([
          {
            form: 'SCHEDULE 13D',
            accessionNumber: '0000000005-26-000005',
            filingDate: '2026-05-01',
          },
        ]),
      },
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(thirteenD('Board representation.'));

    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    const persons = result.filings[0]?.reporting_persons ?? [];
    expect(persons.map((p) => p.name)).toEqual(['Activist LP', 'Activist GP']);
    // Both report the same underlying block, so the percentages repeat rather than sum.
    expect(persons.map((p) => p.percent_of_class)).toEqual([6.2, 6.2]);
  });

  it('drops a filing whose document does not parse rather than failing the call', async () => {
    mockApi.tryGetFilingDocument
      .mockResolvedValueOnce('<ownershipDocument/>')
      .mockResolvedValueOnce(thirteenG('The Vanguard Group', 7.48));

    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.total_structured_filings).toBe(2);
    expect(result.filings_parsed).toBe(1);
  });

  it('registers one canvas row per reporting person, keyed on the issuer', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent([
          {
            form: 'SCHEDULE 13D',
            accessionNumber: '0000000005-26-000005',
            filingDate: '2026-05-01',
          },
        ]),
      },
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(thirteenD('Board representation.'));

    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.dataset?.row_count).toBe(2);
    const rows = bridge.registerDataframe.mock.calls[0]?.[1].rows;
    expect(rows?.[0]).toMatchObject({
      issuer_cik: '0000320193',
      schedule: '13D',
      reporting_person: 'Activist LP',
      person_types: 'PN',
      has_stated_purpose: true,
    });
    expect(
      untypedWhenAllNull(bridge.registerDataframe.mock.calls[0]?.[1], [
        'has_stated_purpose',
        'is_amendment',
      ]),
    ).toEqual([]);
  });

  it('reports the dataframe as truncated when filings remain beyond limit', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', limit: 1 });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.dataset?.truncated).toBe(true);
    expect(getEnrichment(ctx).truncated).toBe(true);
    expect(getEnrichment(ctx).cap).toBe(1);

    // Both halves of the guidance survive in ONE notice — the limit boundary and
    // the describe-then-query pointer. `notice` is last-wins across notice and
    // truncated, so a second enrich call here would clobber the first (#104).
    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('Raise limit to reach further back');
    expect(notice).toContain('df_TEST0_TEST1');
    expect(notice).toContain('secedgar_dataframe_describe');
    expect(notice).toContain('secedgar_dataframe_query');
    expect(notice.match(/secedgar_dataframe_describe/g)).toHaveLength(1);
    expect(notice.match(/df_TEST0_TEST1/g)).toHaveLength(1);
  });

  it('names both dataframe tools when every structured filing was parsed (#104)', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', limit: 20 });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.dataset?.truncated).toBe(false);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBeUndefined();
    expect(String(enrichment.notice)).toContain('secedgar_dataframe_describe');
  });

  it('promises no pointer when the canvas is unavailable (#104)', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined as never);
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', limit: 1 });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.dataset).toBeUndefined();
    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('Raise limit to reach further back');
    expect(notice).not.toContain('secedgar_dataframe_describe');
  });

  it('routes a zero-hit issuer to the legacy filings it does have', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Coca-Cola Co',
      filings: {
        recent: recent([
          { form: 'SC 13G/A', accessionNumber: '0000000003-24-000003', filingDate: '2024-02-13' },
          { form: 'SC 13D', accessionNumber: '0000000006-20-000006', filingDate: '2020-02-13' },
        ]),
      },
    });
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'KO' });

    await expect(getBeneficialOwnersTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_filings_found', legacy_filings_before_coverage: 2 },
    });
  });

  it('notices when every fetched filing failed to parse', async () => {
    mockApi.tryGetFilingDocument.mockResolvedValue(null);
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' });
    const result = await getBeneficialOwnersTool.handler(input, ctx);

    expect(result.filings_parsed).toBe(0);
    expect(getEnrichment(ctx).notice).toContain('2 documents failed; this is a partial result');
  });

  it('fails on an ambiguous issuer name rather than picking one', async () => {
    mockApi.resolveCik.mockResolvedValue([
      { cik: '0001560385', name: 'Liberty Media Corp', ticker: 'FWONA' },
      { cik: '0001611983', name: 'Liberty Broadband Corp', ticker: 'LBRDA' },
    ]);
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'Liberty' });

    await expect(getBeneficialOwnersTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'ambiguous_issuer' },
    });
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('fails when the issuer resolves to nothing', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({ issuer: 'Nope Industries' });

    await expect(getBeneficialOwnersTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'issuer_not_found' },
    });
  });

  it('rejects a blank issuer and an out-of-range limit at the schema', () => {
    expect(() => getBeneficialOwnersTool.input.parse({ issuer: '   ' })).toThrow();
    expect(() => getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', limit: 1001 })).toThrow();
    expect(() => getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', limit: 0 })).toThrow();
    expect(() =>
      getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', form_kind: 'SC 13D' }),
    ).toThrow();
  });

  it('says a purpose is not stated on a 13D alone, since a 13G has no such item', () => {
    const filing = {
      is_amendment: true,
      filing_date: '2026-04-29',
      cusips: ['037833100'],
      purpose_truncated: false,
    };
    const text = getBeneficialOwnersTool.format?.({
      issuer: 'AAPL',
      issuer_cik: '0000320193',
      issuer_name: 'Apple Inc.',
      form_kind: 'all',
      total_structured_filings: 2,
      filings_parsed: 2,
      filings_examined: 2,
      filings_excluded_other_issuer: 0,
      filings_not_examined: 0,
      filings_failed: [],
      partial: false,
      structured_coverage_from: '2024-12-18',
      legacy_filings_before_coverage: 23,
      filings: [
        {
          ...filing,
          form: 'SCHEDULE 13D/A',
          schedule: '13D',
          accession_number: '0000000002-26-000002',
          reporting_persons: [
            {
              name: 'Elliott',
              person_types: ['IA'],
              percent_of_class: 5.1,
              notes_truncated: false,
            },
          ],
        },
        {
          ...filing,
          form: 'SCHEDULE 13G/A',
          schedule: '13G',
          accession_number: '0000000001-26-000001',
          reporting_persons: [
            {
              name: 'The Vanguard Group',
              person_types: ['IA'],
              percent_of_class: 7.48,
              notes_truncated: false,
            },
          ],
        },
      ],
    })?.[0];

    const rendered = text?.type === 'text' ? text.text : '';
    const [head = '', thirteenDText = '', thirteenGText = ''] = rendered.split('\n## ');
    expect(head).toContain('23 legacy SC 13D/SC 13G filings');
    expect(thirteenDText).toMatch(
      /\n\n\*\*Purpose of transaction:\*\* not stated in this filing\.\n$/,
    );
    expect(thirteenGText).toContain('7.48% of class');
    expect(thirteenGText).not.toContain('urpose');
  });
});

/**
 * An ambiguous_issuer error keeps its own item wording and counts every candidate beside the
 * 10 it lists, and a partial list says so (#229). The wording is tabled in
 * tests/mcp-server/tools/ambiguous-matches.test.ts.
 */
describe('getBeneficialOwnersTool — ambiguous_issuer total_matches (#229)', () => {
  const companies = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      cik: String(i).padStart(10, '0'),
      name: `Company ${i}`,
      ticker: `C${i}`,
    }));

  it('counts a complete list as its length, with no sentence', async () => {
    const liberty = [
      { cik: '0001560385', name: 'Liberty Media Corp', ticker: 'FWONA' },
      { cik: '0001611983', name: 'Liberty Broadband Corp', ticker: 'LBRDA' },
    ];
    mockApi.resolveCik.mockResolvedValue(liberty);

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'Liberty' });

    const error = wireError(result);
    expect(error.message).toBe(
      "'Liberty' matches multiple EDGAR companies: FWONA (Liberty Media Corp), LBRDA (Liberty Broadband Corp).",
    );
    expect(error.data).toMatchObject({
      reason: 'ambiguous_issuer',
      matches: liberty,
      total_matches: 2,
    });
    expect(readCommonMark(blockText(result.content))).toContain(
      'FWONA (Liberty Media Corp), LBRDA (Liberty Broadband Corp).',
    );
  });

  it('lists 10 of 15 and ends the message with the Showing sentence', async () => {
    mockApi.resolveCik.mockResolvedValue(companies(15));

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'Company' });

    const error = wireError(result);
    const listed = companies(10)
      .map((c) => `${c.ticker} (${c.name})`)
      .join(', ');
    expect(error.message).toBe(
      `'Company' matches multiple EDGAR companies: ${listed}. Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.`,
    );
    expect(error.data).toMatchObject({
      reason: 'ambiguous_issuer',
      matches: companies(10),
      total_matches: 15,
    });
    expect(readCommonMark(blockText(result.content))).toContain(
      'Showing 10 of 15 matches; for one not listed, retry with a fuller name, its ticker, or its CIK.',
    );
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });
});

/**
 * A ticker spelling EDGAR does not list, read as one it does (#235): the note reaches both
 * surfaces as `resolvedAs`, and a non-US listing's miss says why. Values are tabled at their own
 * seams; these cases prove the wiring, one per side.
 */
describe('getBeneficialOwnersTool — ticker readings (#235)', () => {
  const NON_US =
    'The .T suffix marks a non-US listing; EDGAR indexes SEC registrants by US ticker, name, or CIK.';
  const call = (args: Record<string, unknown>) =>
    runToolContract(getBeneficialOwnersTool, args as never);

  it('carries the reading on both surfaces', async () => {
    const reading = 'AAPL.O read as AAPL (Apple Inc.)';
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000320193',
      name: 'Apple Inc.',
      ticker: 'AAPL',
      reading,
    });

    const result = await call({ issuer: 'AAPL.O' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(reading);
    expect(readCommonMark(allText(result))).toContain(
      `⟨strong⟩Resolved as:⟨/strong⟩ ⟨code_inline:${reading}⟩`,
    );
  });

  it('carries no note for a match no reading produced', async () => {
    const result = await call({ issuer: 'AAPL' });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).not.toHaveProperty('resolvedAs');
    expect(allText(result)).not.toContain('Resolved as');
  });

  it('adds the non-US listing sentence to issuer_not_found, before any submissions read', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await call({ issuer: 'RIO.T' });

    const error = wireError(result);
    expect(error.message).toBe(`Issuer 'RIO.T' not found in EDGAR. ${NON_US}`);
    expect(error.data).toMatchObject({
      reason: 'issuer_not_found',
      recovery: { hint: 'Use secedgar_company_search to find the issuer ticker or 10-digit CIK.' },
    });
    expect(readCommonMark(blockText(result.content))).toContain(NON_US);
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('keeps the message unchanged for any other miss', async () => {
    mockApi.resolveCik.mockResolvedValue([]);

    const error = wireError(await call({ issuer: 'XYZNOTREAL' }));

    expect(error.message).toBe("Issuer 'XYZNOTREAL' not found in EDGAR.");
    expect(error.data).toMatchObject({ reason: 'issuer_not_found' });
  });
});

/**
 * Filer-written Item 4 and cover-page footnote text: kept with its line breaks, bounded and
 * flagged per field on both surfaces, quoted as data in `content[]`, and staged uncut in the
 * dataframe (#200).
 */
describe('getBeneficialOwnersTool — filer text (#200)', () => {
  const D_ACCESSION = '0000000005-26-000005';
  const G_ACCESSION = '0000000001-26-000001';
  const PURPOSE_MARKER = '(Item 4 cut after its first 5,000 characters.)';
  const NOTE_MARKER = '(Note cut after its first 2,000 characters.)';

  /** A SCHEDULE 13D (newest) and a SCHEDULE 13G in the issuer's feed, serving these documents. */
  function serve(
    thirteenDXml: string,
    opts: { issuerName?: string; thirteenGXml?: string } = {},
  ): void {
    mockApi.getSubmissions.mockResolvedValue({
      name: opts.issuerName ?? 'Apple Inc.',
      filings: {
        recent: recent([
          { form: 'SCHEDULE 13D', accessionNumber: D_ACCESSION, filingDate: '2026-05-01' },
          { form: 'SCHEDULE 13G', accessionNumber: G_ACCESSION, filingDate: '2026-04-29' },
        ]),
      },
    });
    const thirteenGXml = opts.thirteenGXml ?? thirteenG('The Vanguard Group', 7.48);
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      accession === D_ACCESSION ? thirteenDXml : thirteenGXml,
    );
  }

  /** What a CommonMark parse reads from the `format()` block of `content[]`. */
  const rendered = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    readCommonMark(blockText(result.content));

  /** A blockquote holding exactly `value` as one paragraph. */
  const quoted = (value: string) => `⟨blockquote_open⟩\n\n${value}\n\n⟨blockquote_close⟩`;

  it('keeps filer line breaks as filed and quotes them so content[] reads back the same text', async () => {
    const purpose = `${[
      'The Reporting Persons acquired the Shares for investment.',
      '> a line that opens like a quote',
      '>> and a deeper one',
      '```',
      'inside a backtick fence',
      '```',
      '~~~',
      'inside a tilde fence',
      '~~~',
      '# not a heading',
      '- not a list',
      '1. not ordered',
      'Emphasis *x* _y_ <b>html</b> [link](https://example.com) &amp; AT&T',
      '',
      '',
      '    indented four spaces',
    ].join('\n')}\r\nAfter a CRLF.\rAfter a bare CR.`;
    const note = '(1) Held by *Fund A*.\r\n(2) Held by `Fund B`.\r> not a quote\n- not a list';
    serve(thirteenD(purpose, { comment: note }));

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          purpose_of_transaction: purpose,
          purpose_truncated: false,
          reporting_persons: [
            { notes: note, notes_truncated: false },
            { name: 'Activist GP', notes_truncated: false },
          ],
        },
        {
          schedule: '13G',
          purpose_truncated: false,
          reporting_persons: [{ notes_truncated: false }],
        },
      ],
    });
    const text = rendered(result);
    expect(text).toContain(quoted(purpose));
    expect(text).toContain(quoted(note));
    // The filer's text opens no structure of its own: the two quotes are the tool's, and no fence or ordered list.
    expect(text.match(/⟨blockquote_open⟩/g)).toHaveLength(2);
    expect(text).not.toMatch(/⟨(fence|code_block|ordered_list_open)/);
    expect(text).not.toContain(PURPOSE_MARKER);
    expect(text).not.toContain(NOTE_MARKER);
  });

  it.each([
    ['at its bound', 5000, 2000, false],
    ['one character over it', 5001, 2001, true],
  ] as const)(
    'bounds purpose at 5,000 and notes at 2,000 characters — %s',
    async (_label, purposeLength, noteLength, cut) => {
      // Line breaks count toward the bound; a cut keeps the first characters and appends nothing.
      const purpose = `${'ab\r\n'.repeat(2000).slice(0, purposeLength - 2)}YZ`;
      const note = `${'n\n'.repeat(1500).slice(0, noteLength - 2)}YZ`;
      const keptPurpose = cut ? `${purpose.slice(0, 4999)}Y` : purpose;
      const keptNote = cut ? `${note.slice(0, 1999)}Y` : note;
      serve(thirteenD(purpose, { comment: note }));

      const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

      expect(result.isError).toBeFalsy();
      expect(keptPurpose).toHaveLength(5000);
      expect(keptNote).toHaveLength(2000);
      expect(result.structuredContent).toMatchObject({
        filings: [
          {
            purpose_of_transaction: keptPurpose,
            purpose_truncated: cut,
            reporting_persons: [
              { notes: keptNote, notes_truncated: cut },
              { name: 'Activist GP', notes_truncated: false },
            ],
          },
          {
            schedule: '13G',
            purpose_truncated: false,
            reporting_persons: [{ notes_truncated: false }],
          },
        ],
      });
      // content[] quotes the same kept text and carries each flag as a marker after its quote.
      const text = rendered(result);
      expect(text).toContain(quoted(keptPurpose));
      expect(text).toContain(quoted(keptNote));
      expect(text.includes(`${quoted(keptPurpose)}\n\n${PURPOSE_MARKER}`)).toBe(cut);
      expect(text.includes(`${quoted(keptNote)}\n\n${NOTE_MARKER}`)).toBe(cut);
      // Canvas off and nothing else to report: a notice exists only to disclose the cuts.
      expect(bag(result.structuredContent).notice === undefined).toBe(!cut);
    },
  );

  it('reads a cut landing between CR and LF back as a final CR', async () => {
    serve(thirteenD(`${'x'.repeat(4999)}\r\nSecond line.`));

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    const kept = `${'x'.repeat(4999)}\r`;
    expect(result.structuredContent).toMatchObject({
      filings: [{ purpose_of_transaction: kept, purpose_truncated: true }, { schedule: '13G' }],
    });
    expect(rendered(result)).toContain(`${quoted(kept)}\n\n${PURPOSE_MARKER}`);
  });

  it('renders names, security_class, and issuer_name holding Markdown punctuation as literal text', async () => {
    const name = 'Activist *LP* [site](https://example.com) <i>x</i> _y_ `z`';
    const securityClass = 'Class *A* | <u>Common</u> ~~old~~';
    const issuerName = 'Apple *Inc* <b>x</b> [l](u)';
    serve(thirteenD('Board representation.', { name, securityClass }), { issuerName });

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      issuer_name: issuerName,
      filings: [
        {
          security_class: securityClass,
          reporting_persons: [{ name }, { name: 'Activist GP' }],
        },
        { schedule: '13G' },
      ],
    });
    const text = rendered(result);
    expect(text).toContain(`⟨strong⟩5%+ beneficial owners of ${issuerName}⟨/strong⟩`);
    expect(text).toContain(`Schedule 13D | event 2026-03-13 | ${securityClass} | CUSIP 037833100`);
    expect(text).toContain(`⟨strong⟩${name}⟨/strong⟩ (CIK 0001111111, PN)`);
  });

  it('reads back the issuer input echo as typed, a trailing backslash ahead of its closing quote included (#221)', async () => {
    const issuer = 'US BANCORP *x* _y_ `z` [a](b) &amp; \\DE\\';
    serve(thirteenD('Board representation.'));

    const result = await runToolContract(getBeneficialOwnersTool, { issuer });

    expect(result.structuredContent).toMatchObject({ issuer, issuer_name: 'Apple Inc.' });
    expect(rendered(result)).toContain(
      `⟨strong⟩5%+ beneficial owners of Apple Inc.⟨/strong⟩ (CIK 0000320193) — input "${issuer}"\n`,
    );
  });

  it('stages purpose_of_transaction and notes uncut in every dataframe row', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    const purpose = `${'Item 4 prose.\r\n'.repeat(500)}End.`;
    const note = `${'(1) Footnote.\n'.repeat(200)}End.`;
    serve(thirteenD(purpose, { comment: note }), {
      thirteenGXml: thirteenG('The Vanguard Group', 7.48, { comment: 'Passive note.' }),
    });

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          purpose_truncated: true,
          reporting_persons: [{ notes_truncated: true }, { notes_truncated: false }],
        },
        { purpose_truncated: false, reporting_persons: [{ notes_truncated: false }] },
      ],
    });
    expect(bridge.registerDataframe.mock.calls[0]?.[1].rows).toEqual([
      expect.objectContaining({
        reporting_person: 'Activist LP',
        purpose_of_transaction: purpose,
        notes: note,
      }),
      expect.objectContaining({
        reporting_person: 'Activist GP',
        purpose_of_transaction: purpose,
        notes: null,
      }),
      expect.objectContaining({
        reporting_person: 'The Vanguard Group',
        purpose_of_transaction: null,
        notes: 'Passive note.',
      }),
    ]);
  });

  it.each([
    ['staged', true],
    ['unavailable', false],
  ])(
    'counts the cuts and points at the whole text in the one notice — canvas %s',
    async (_label, canvas) => {
      if (canvas) vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
      serve(thirteenD('p'.repeat(5001), { comment: 'n'.repeat(2001) }));

      const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

      const notice = String(bag(result.structuredContent).notice);
      expect(bag(result.structuredContent).truncated).toBeUndefined();
      expect(notice).toContain(
        'purpose_of_transaction in 1 filing (first 5,000 characters, purpose_truncated) and notes of 1 reporting person (first 2,000 characters, notes_truncated)',
      );
      expect(notice).toContain('secedgar_get_filing on its accession_number');
      expect(notice.includes("the dataframe's purpose_of_transaction and notes columns")).toBe(
        canvas,
      );
      expect(notice.includes('secedgar_dataframe_describe')).toBe(canvas);
      // One pointer to the staged table, not two.
      expect(notice.match(/df_TEST0_TEST1/g)?.length ?? 0).toBe(canvas ? 1 : 0);
      // The enrichment trailer carries the same notice into content[].
      expect(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).toContain('first 2,000 characters, notes_truncated');
    },
  );

  it('composes the cuts into the truncation guidance when filings also remain unexamined', async () => {
    serve(thirteenD('p'.repeat(5001), { comment: 'n'.repeat(2001) }));

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', limit: 1 });

    expect(result.structuredContent).toMatchObject({ truncated: true, cap: 1, filings_parsed: 1 });
    const notice = String(bag(result.structuredContent).notice);
    expect(notice).toContain('Raise limit to reach further back');
    expect(notice).toContain('purpose_of_transaction in 1 filing (first 5,000 characters');
    expect(notice).toContain('notes of 1 reporting person (first 2,000 characters');
  });

  it('closes a note quote inside its person, before the purpose line that follows', async () => {
    const note = 'Held by Fund A.\nShares per Item 5.';
    serve(
      thirteenD('Board representation.').replace(
        '<typeOfReportingPerson>OO</typeOfReportingPerson>',
        `$&<commentContent>${note}</commentContent>`,
      ),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    // The 13D's last person ends with its note: the quote sits in that person's list item,
    // and the purpose line below is its own paragraph, never a continuation of the quote.
    expect(rendered(result)).toContain(
      `Note:\n\n${quoted(note)}\n\n⟨list_item_close⟩\n\n⟨bullet_list_close⟩\n\n⟨strong⟩Purpose of transaction:⟨/strong⟩\n\n${quoted('Board representation.')}`,
    );
    // Read as plain text, every line of the filer's note carries the quote marker.
    const raw = blockText(result.content).split('\n');
    const start = raw.indexOf('  Note:');
    const quoteLines = raw.slice(start + 1, raw.indexOf('', start));
    expect(quoteLines).toHaveLength(2);
    for (const line of quoteLines) expect(line).toMatch(/^ {2}> /);
  });

  it.each([
    [
      'a purpose alone, canvas staged',
      true,
      'p'.repeat(5001),
      'Short note.',
      "Filer text cut to its bound: purpose_of_transaction in 1 filing (first 5,000 characters, purpose_truncated). The whole text is in the dataframe's purpose_of_transaction column, and in each filing through secedgar_get_filing on its accession_number.",
    ],
    [
      'a note alone, canvas unavailable',
      false,
      'Short purpose.',
      'n'.repeat(2001),
      'Filer text cut to its bound: notes of 1 reporting person (first 2,000 characters, notes_truncated). The whole text is in each filing through secedgar_get_filing on its accession_number.',
    ],
  ])('discloses %s', async (_label, canvas, purpose, note, sentence) => {
    if (canvas) vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);
    serve(thirteenD(purpose, { comment: note }));

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(String(bag(result.structuredContent).notice)).toContain(sentence);
  });

  it('counts every cut value across filings and reporting persons', async () => {
    const accessions = ['0000000007-26-000007', '0000000006-26-000006', '0000000005-26-000005'];
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent(
          accessions.map((accessionNumber, i) => ({
            form: 'SCHEDULE 13D',
            accessionNumber,
            filingDate: `2026-05-0${3 - i}`,
          })),
        ),
      },
    });
    const long = thirteenD('p'.repeat(5001), { comment: 'n'.repeat(2001) });
    const short = thirteenD('Short purpose.', { comment: 'Short note.' });
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      accession === accessions[2] ? short : long,
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(String(bag(result.structuredContent).notice)).toContain(
      'Filer text cut to its bound: purpose_of_transaction in 2 filings (first 5,000 characters, purpose_truncated) and notes of 2 reporting persons (first 2,000 characters, notes_truncated).',
    );
  });
});

// Through the real argument-parsing path, where `inputAliases` is applied (#152).
describe('getBeneficialOwnersTool parameter names (#152)', () => {
  const call = (args: Record<string, unknown>) =>
    runToolContract(getBeneficialOwnersTool, args as never);

  it.each(['issuer', 'company', 'ticker', 'cik', 'ticker_or_cik'])(
    'resolves the issuer from %s',
    async (key) => {
      const result = await call({ [key]: 'AAPL' });

      expect(result.isError).toBeFalsy();
      expect(mockApi.resolveCik).toHaveBeenCalledWith('AAPL', expect.any(CallScope));
      expect(result.structuredContent).toMatchObject({
        issuer: 'AAPL',
        issuer_cik: '0000320193',
        issuer_name: 'Apple Inc.',
      });
      expect(blockText(result.content)).toContain(
        '**5%+ beneficial owners of Apple Inc.** (CIK 0000320193) — input "AAPL"',
      );
    },
  );

  it('rejects an alias sent beside issuer by name rather than picking one', async () => {
    const result = await call({ issuer: 'AAPL', company: 'MSFT' });

    expect(wireError(result).data.reason).toBe('invalid_arguments');
    expect(blockText(result.content)).toContain('"company"');
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
  });

  // company_search's name for its filing count (#212).
  it('accepts filing_limit as an alias of limit', async () => {
    const viaLimit = await call({ issuer: 'AAPL', limit: 1 });
    const viaAlias = await call({ issuer: 'AAPL', filing_limit: 1 });

    expect(viaAlias.isError).toBeFalsy();
    expect(viaAlias).toEqual(viaLimit);
    expect(viaAlias.structuredContent).toMatchObject({ filings_parsed: 1, cap: 1 });
  });
});

// A limit above the 20-filing result cap is served at 20 while EDGAR_CLAMP_OVERSIZED_LIMITS
// is on; the mechanism itself is tabled in tests/mcp-server/tools/limit-clamp.test.ts (#197).
describe('getBeneficialOwnersTool — limit above the 20 cap (#197)', () => {
  beforeEach(() => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent(
          Array.from({ length: 25 }, (_, i) => ({
            accessionNumber: `filing-${i}`,
            form: 'SCHEDULE 13G',
            filingDate: '2026-04-29',
          })),
        ),
      },
    });
  });

  const args = { issuer: 'AAPL' };

  it('answers limit 21 exactly as limit 20, the applied cap included', async () => {
    const at20 = await runToolContract(getBeneficialOwnersTool, { ...args, limit: 20 });
    const at21 = await runToolContract(getBeneficialOwnersTool, { ...args, limit: 21 });

    expect(at21).toEqual(at20);
    expect(at21.structuredContent).toMatchObject({
      filings_parsed: 20,
      filings_examined: 20,
      filings_not_examined: 5,
      cap: 20,
      shown: 20,
    });
    const text = at21.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    expect(readCommonMark(text)).toContain(
      '5 indexed schedules remain unexamined after the 20-filing result limit',
    );
    // 20 documents read per call: the 21st filing is never fetched.
    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(40);
  });

  it('answers limit 21 exactly as limit 20 when the owners are staged as a dataframe', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const at20 = await runToolContract(getBeneficialOwnersTool, { ...args, limit: 20 });
    const at21 = await runToolContract(getBeneficialOwnersTool, { ...args, limit: 21 });

    expect(bridge.registerDataframe).toHaveBeenCalledTimes(2);
    expect(bridge.registerDataframe.mock.calls[1]?.[1]).toEqual(
      bridge.registerDataframe.mock.calls[0]?.[1],
    );
    expect(bridge.registerDataframe.mock.calls[1]?.[1]).toMatchObject({
      queryParams: { limit: 20 },
    });
    expect(at21).toEqual(at20);
  });

  it('accepts up to 1000 with the switch on; off, advertises 20 and rejects 21', async () => {
    const maximum = (clampOversizedLimits: boolean) =>
      (
        z.toJSONSchema(createGetBeneficialOwnersTool({ clampOversizedLimits }).input, {
          io: 'input',
        }) as any
      ).properties.limit.maximum;
    expect(maximum(true)).toBe(1000);
    expect(maximum(false)).toBe(20);
    expect(getBeneficialOwnersTool.input.safeParse({ ...args, limit: 1000 }).success).toBe(true);

    const off = createGetBeneficialOwnersTool({ clampOversizedLimits: false });
    const rejected = await runToolContract(off, { ...args, limit: 21 });
    expect(rejected.isError).toBe(true);
    expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
  });
});

/**
 * Which side of a schedule a call reads (#276). EDGAR lists a structured schedule under two
 * CIKs: its subject company, whose feed row carries the schedule's `005-` file number, and
 * its one filer, whose row carries none. Each role selects its side from the feed before any
 * document read, and counts the other side for its notice.
 */
describe('getBeneficialOwnersTool — role (#276)', () => {
  it('keeps the issuer-role result as it was when role is omitted', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(result.isError).toBeFalsy();
    const structured = bag(result.structuredContent);
    expect(structured).not.toHaveProperty('role');
    expect(records(structured.filings)).toHaveLength(2);
    for (const filing of records(structured.filings)) {
      expect(filing).not.toHaveProperty('issuer_cik');
      expect(filing).not.toHaveProperty('issuer_name');
    }
    expect(structured).toMatchObject({
      total_structured_filings: 2,
      filings_examined: 2,
      filings_parsed: 2,
      filings_excluded_other_issuer: 0,
      legacy_filings_before_coverage: 1,
    });
    // Every dataframe row names the resolved issuer, whatever the schedule's own cover says.
    for (const row of bridge.registerDataframe.mock.calls[0]?.[1].rows ?? []) {
      expect(row).toMatchObject({ issuer_cik: '0000320193', issuer_name: 'Apple Inc.' });
    }
    expect(blockText(result.content)).not.toContain('role');
    expect(blockText(result.content)).toContain(
      '**5%+ beneficial owners of Apple Inc.** (CIK 0000320193) — input "AAPL"',
    );
  });

  it('reads every schedule of a feed without file numbers on the issuer role, the other-issuer check deciding', async () => {
    const { fileNumber: _absent, ...noColumn } = recent([
      { form: 'SCHEDULE 13G', accessionNumber: 'about', filingDate: '2026-04-29' },
      { form: 'SCHEDULE 13G', accessionNumber: 'own', filingDate: '2026-04-28' },
    ]);
    mockApi.getSubmissions.mockResolvedValue({ name: 'Apple Inc.', filings: { recent: noColumn } });
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      accession === 'own'
        ? about(thirteenG('Holder Co', 6), '0001506293', 'Pinterest, Inc.')
        : thirteenG('The Vanguard Group', 7.48),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(mockApi.tryGetFilingDocument.mock.calls.map((call) => call[1])).toEqual([
      'about',
      'own',
    ]);
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 2,
      filings_examined: 2,
      filings_parsed: 1,
      filings_excluded_other_issuer: 1,
      filings: [{ accession_number: 'about' }],
    });
  });

  const ELLIOTT_CIK = '0001791786';
  const ELLIOTT = 'Elliott Investment Management L.P.';

  /** A filer with no ticker, resolved by CIK. */
  function asElliott(): void {
    mockApi.resolveCik.mockResolvedValue({ cik: ELLIOTT_CIK, name: ELLIOTT });
  }

  /** The company's feed holds `rows`; `doc` serves each accession's document, null when absent. */
  function serve(
    name: string,
    rows: FilingRow[],
    doc: (accession: string) => string | null = () => null,
  ): void {
    mockApi.getSubmissions.mockResolvedValue({ name, filings: { recent: recent(rows) } });
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) =>
      doc(accession),
    );
  }

  /** A fixture schedule's subject rewritten from Apple to `cik` and `name`, as its cover files it. */
  function about(xml: string, cik: string, name: string): string {
    return xml.replace('0000320193', cik).replace('Apple Inc.', name);
  }

  /** `n` structured schedules the company filed itself: no file number on its own feed. */
  const ownRows = (n: number): FilingRow[] =>
    Array.from({ length: n }, (_, i) => ({
      accessionNumber: `own-${i}`,
      form: 'SCHEDULE 13G',
      filingDate: '2026-04-29',
      fileNumber: '',
    }));

  /** `n` structured schedules filed about the company: its `005-` number on its own feed. */
  const aboutRows = (n: number): FilingRow[] =>
    Array.from({ length: n }, (_, i) => ({
      accessionNumber: `about-${i}`,
      form: 'SCHEDULE 13G',
      filingDate: '2026-04-29',
    }));

  /** A joint SCHEDULE 13G/A, one cover page per reporting person, none carrying a CIK. */
  function jointThirteenG(
    issuerCik: string,
    issuerName: string,
    persons: Array<[string, number]>,
  ): string {
    const covers = persons
      .map(
        ([name, percent]) =>
          `<coverPageHeaderReportingPersonDetails><reportingPersonName>${xmlText(name)}</reportingPersonName><classPercent>${percent}</classPercent><typeOfReportingPerson>HC</typeOfReportingPerson></coverPageHeaderReportingPersonDetails>`,
      )
      .join('');
    return `<?xml version="1.0"?><edgarSubmission xmlns="http://www.sec.gov/edgar/schedule13g"><headerData><submissionType>SCHEDULE 13G/A</submissionType></headerData><formData><coverPageHeader><issuerInfo><issuerCik>${issuerCik}</issuerCik><issuerName>${xmlText(issuerName)}</issuerName></issuerInfo><issuerCusip>531914109</issuerCusip></coverPageHeader>${covers}</formData></edgarSubmission>`;
  }

  it('takes role issuer by default and rejects any other value', () => {
    expect(getBeneficialOwnersTool.input.parse({ issuer: 'AAPL' })).toMatchObject({
      role: 'issuer',
    });
    expect(getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', role: 'filer' })).toMatchObject({
      role: 'filer',
    });
    expect(() =>
      getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', role: 'reporting_person' }),
    ).toThrow();
  });

  it('reads none of the schedules a company filed itself on the issuer role, and names role filer', async () => {
    asElliott();
    serve(
      ELLIOTT,
      [
        ...ownRows(3),
        { form: 'SC 13D/A', accessionNumber: 'legacy', filingDate: '2024-03-01', fileNumber: '' },
      ],
      () => about(thirteenG(ELLIOTT, 6), '0001506293', 'Pinterest, Inc.'),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: '1791786' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 0,
      filings_examined: 0,
      filings_parsed: 0,
      filings_excluded_other_issuer: 0,
      filings_not_examined: 0,
      legacy_filings_before_coverage: 0,
      filings: [],
    });
    const notice =
      'No structured SCHEDULE 13D/13G filing in its recent submissions names this company as the subject. 3 schedules in its recent submissions were filed by this company itself and were not read. Pass role: "filer" to read them as this company\'s own stakes.';
    expect(bag(result.structuredContent).notice).toBe(notice);
    expect(readCommonMark(allText(result))).toContain(notice);
  });

  it('reads only the schedules filed about a company when its own sit beside them', async () => {
    serve(
      'Apple Inc.',
      [
        {
          form: 'SCHEDULE 13D/A',
          accessionNumber: 'own-a',
          filingDate: '2026-05-02',
          fileNumber: '',
        },
        { form: 'SCHEDULE 13G', accessionNumber: 'about-a', filingDate: '2026-05-01' },
        {
          form: 'SCHEDULE 13G',
          accessionNumber: 'own-b',
          filingDate: '2026-04-30',
          fileNumber: '',
        },
        { form: 'SCHEDULE 13G/A', accessionNumber: 'about-b', filingDate: '2026-04-29' },
      ],
      (accession) =>
        accession.startsWith('own')
          ? about(thirteenG('Apple Inc. as holder', 6), '0001506293', 'Pinterest, Inc.')
          : thirteenG('The Vanguard Group', 7.48),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(mockApi.tryGetFilingDocument.mock.calls.map((call) => call[1])).toEqual([
      'about-a',
      'about-b',
    ]);
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 2,
      filings_examined: 2,
      filings_parsed: 2,
      filings_excluded_other_issuer: 0,
      filings_not_examined: 0,
    });
    expect(String(bag(result.structuredContent).notice)).toContain(
      '2 schedules in its recent submissions were filed by this company itself and were not read. Pass role: "filer" to read them as this company\'s own stakes.',
    );
  });

  it('reads none of 51 schedules a company filed itself, so no scan ceiling or filter lever', async () => {
    serve('CITADEL ADVISORS LLC', ownRows(51), () =>
      about(thirteenG('Citadel Advisors LLC', 0), '0000814586', 'Lifeway Foods, Inc.'),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: '1423053' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 0,
      filings_examined: 0,
      filings_not_examined: 0,
    });
    expect(bag(result.structuredContent).truncated).toBeUndefined();
    const text = readCommonMark(allText(result));
    expect(text).toContain(
      '51 schedules in its recent submissions were filed by this company itself',
    );
    expect(text).not.toContain('form_kind');
    expect(text).not.toContain('include_amendments');
    expect(text).not.toContain('scan ceiling');
  });

  it.each([
    ['issuer', 2],
    ['filer', 3],
  ] as const)('counts the legacy filings on the %s side only', async (role, legacy) => {
    serve(
      'BERKSHIRE HATHAWAY INC',
      [
        { form: 'SCHEDULE 13G', accessionNumber: 'about', filingDate: '2026-04-29' },
        {
          form: 'SCHEDULE 13D/A',
          accessionNumber: 'own',
          filingDate: '2026-04-28',
          fileNumber: '',
        },
        ...['SC 13D', 'SC 13G/A'].map((form, i) => ({
          form,
          accessionNumber: `legacy-about-${i}`,
          filingDate: '2023-01-03',
        })),
        ...['SC 13D', 'SC 13D/A', 'SC 13G'].map((form, i) => ({
          form,
          accessionNumber: `legacy-own-${i}`,
          filingDate: '2022-01-03',
          fileNumber: '',
        })),
      ],
      (accession) =>
        accession === 'own'
          ? about(thirteenD('Investment.'), '0000920760', 'Lennar Corp')
          : thirteenG('The Vanguard Group', 7.48),
    );

    // The issuer role is the default, so its case omits role as a 0.20.1 caller does.
    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'BRK.B',
      ...(role === 'filer' && { role }),
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      legacy_filings_before_coverage: legacy,
      total_structured_filings: 1,
      filings_parsed: 1,
    });
    expect(blockText(result.content)).toContain(`${legacy} legacy SC 13D/SC 13G filings`);
  });

  it.each([
    ['issuer', 1],
    ['filer', 2],
  ] as const)(
    'fails no_filings_found on the %s role only when neither side holds a structured schedule',
    async (role, legacy) => {
      serve('Apple Inc.', [
        { form: 'SC 13G/A', accessionNumber: 'legacy-about', filingDate: '2024-02-13' },
        {
          form: 'SC 13D',
          accessionNumber: 'legacy-own-1',
          filingDate: '2023-02-13',
          fileNumber: '',
        },
        {
          form: 'SC 13D/A',
          accessionNumber: 'legacy-own-2',
          filingDate: '2023-03-13',
          fileNumber: '',
        },
        {
          form: '10-K',
          accessionNumber: 'annual',
          filingDate: '2026-01-30',
          fileNumber: '001-36743',
        },
      ]);

      const result = await runToolContract(getBeneficialOwnersTool, {
        issuer: 'AAPL',
        ...(role === 'filer' && { role }),
      });

      const error = wireError(result);
      expect(error.data).toMatchObject({
        reason: 'no_filings_found',
        legacy_filings_before_coverage: legacy,
      });
      expect(error.message).toContain(`${legacy} legacy SC 13D/SC 13G filings`);
      expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    },
  );

  it('reads the schedules a company filed, each naming its subject on both surfaces and in the dataframe', async () => {
    asElliott();
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    serve(
      ELLIOTT,
      [
        {
          form: 'SCHEDULE 13D/A',
          accessionNumber: '0000919574-26-007484',
          filingDate: '2026-11-20',
          fileNumber: '',
        },
        {
          form: 'SCHEDULE 13G',
          accessionNumber: '0000919574-26-005513',
          filingDate: '2026-08-14',
          fileNumber: '',
        },
        { form: 'SCHEDULE 13G', accessionNumber: 'about-elliott', filingDate: '2026-02-01' },
      ],
      (accession) =>
        accession === '0000919574-26-007484'
          ? about(
              thirteenD('Board representation.'),
              '0001829726',
              'Triple Flag Precious Metals Corp.',
            )
          : about(thirteenG(ELLIOTT, 5.8), '1506293', 'Pinterest, Inc.'),
    );

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: '1791786',
      role: 'filer',
      limit: 20,
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      [ELLIOTT_CIK, '0000919574-26-007484'],
      [ELLIOTT_CIK, '0000919574-26-005513'],
    ]);
    expect(result.structuredContent).toMatchObject({
      role: 'filer',
      issuer: '1791786',
      issuer_cik: ELLIOTT_CIK,
      issuer_name: ELLIOTT,
      total_structured_filings: 2,
      filings_examined: 2,
      filings_parsed: 2,
      filings_excluded_other_issuer: 0,
      filings_not_examined: 0,
      filings: [
        {
          accession_number: '0000919574-26-007484',
          schedule: '13D',
          issuer_cik: '0001829726',
          issuer_name: 'Triple Flag Precious Metals Corp.',
          cusips: ['037833100'],
        },
        {
          accession_number: '0000919574-26-005513',
          schedule: '13G',
          issuer_cik: '0001506293',
          issuer_name: 'Pinterest, Inc.',
        },
      ],
    });
    // A joint 13D keeps every reporting person as filed, each with the CIK its cover page gives.
    const persons = records(at(records(bag(result.structuredContent).filings)).reporting_persons);
    expect(persons.map((p) => [p.name, p.cik])).toEqual([
      ['Activist LP', '0001111111'],
      ['Activist GP', '0002222222'],
    ]);
    const staged = bridge.registerDataframe.mock.calls[0]?.[1];
    expect(
      staged?.rows.map((row) => [row.issuer_cik, row.issuer_name, row.reporting_person]),
    ).toEqual([
      ['0001829726', 'Triple Flag Precious Metals Corp.', 'Activist LP'],
      ['0001829726', 'Triple Flag Precious Metals Corp.', 'Activist GP'],
      ['0001506293', 'Pinterest, Inc.', ELLIOTT],
    ]);
    expect(staged).toMatchObject({ queryParams: { role: 'filer', issuer_cik: ELLIOTT_CIK } });
    const text = readCommonMark(allText(result));
    expect(text).toContain('(role: filer)');
    expect(text).toContain('subject Triple Flag Precious Metals Corp. (CIK 0001829726)');
    expect(text).toContain('subject Pinterest, Inc. (CIK 0001506293)');
    expect(String(bag(result.structuredContent).notice)).toContain(
      '1 schedule in its recent submissions names this company as the subject, which omitting role reads.',
    );
  });

  // Full-text search does not index every schedule a filer made: Elliott's
  // `cik:` search lists 16 of its 19, missing 0000919574-26-005513. The notice
  // claims only what that search finds, and names the limit that reads them all
  // when one call can (#276), then the call continuing this one (#279).
  it.each([
    [
      'names the limit that reads them all, then the search',
      3,
      1,
      '2 indexed schedules remain unexamined after the 1-filing result limit. Pass limit: 3 to read all 3 in one call.',
      1,
    ],
    [
      'keeps the limit and filter levers past what one call reads',
      25,
      10,
      '15 indexed schedules remain unexamined after the 10-filing result limit. Raise limit to reach further back, or narrow with form_kind or include_amendments=false.',
      10,
    ],
  ] as const)(
    'on role filer with schedules unread, %s, claiming only what full-text search lists',
    async (_label, own, limit, lead, nextOffset) => {
      asElliott();
      serve(ELLIOTT, ownRows(own), () =>
        about(thirteenG(ELLIOTT, 5.8), '0001506293', 'Pinterest, Inc.'),
      );

      const result = await runToolContract(getBeneficialOwnersTool, {
        issuer: '1791786',
        role: 'filer',
        limit,
      });

      const notice = `${lead} secedgar_search_filings with query "cik:${ELLIOTT_CIK}" and forms ["SCHEDULE 13D","SCHEDULE 13D/A","SCHEDULE 13G","SCHEDULE 13G/A"] lists the ones full-text search has indexed, along with those filed about this company. To continue, repeat the call with filed_before=2026-04-29 and offset=${nextOffset}, its other arguments unchanged.`;
      expect(bag(result.structuredContent).notice).toBe(notice);
      expect(readCommonMark(allText(result))).toContain(notice);
    },
  );

  it('keeps every reporting person of a joint 13G a filer submitted, none carrying a CIK', async () => {
    serve(
      'CITADEL ADVISORS LLC',
      [
        {
          form: 'SCHEDULE 13G/A',
          accessionNumber: '0001104659-26-128231',
          filingDate: '2026-11-14',
          fileNumber: '',
        },
      ],
      () =>
        jointThirteenG('0000814586', 'Lifeway Foods, Inc.', [
          ['Citadel Advisors LLC', 0],
          ['Citadel Advisors Holdings LP', 0],
          ['Kenneth Griffin', 1.1],
        ]),
    );

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: '1423053',
      role: 'filer',
    });

    const filing = at(records(bag(result.structuredContent).filings));
    expect(filing).toMatchObject({ issuer_cik: '0000814586', issuer_name: 'Lifeway Foods, Inc.' });
    expect(
      records(filing.reporting_persons).map((p) => [p.name, p.percent_of_class, p.cik]),
    ).toEqual([
      ['Citadel Advisors LLC', 0, undefined],
      ['Citadel Advisors Holdings LP', 0, undefined],
      ['Kenneth Griffin', 1.1, undefined],
    ]);
  });

  it('answers a filer with no schedules of its own with zero filings, counting those about it', async () => {
    serve('SOUTHWEST AIRLINES CO', aboutRows(3));

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'LUV', role: 'filer' });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      role: 'filer',
      total_structured_filings: 0,
      filings_parsed: 0,
      filings: [],
    });
    const notice =
      'No structured SCHEDULE 13D/13G filing in its recent submissions was filed by this company. 3 schedules in its recent submissions name this company as the subject, which omitting role reads.';
    expect(bag(result.structuredContent).notice).toBe(notice);
    expect(readCommonMark(allText(result))).toContain(notice);
  });

  it('selects nothing on the filer role from a feed without file numbers', async () => {
    const { fileNumber: _absent, ...noColumn } = recent(ownRows(2));
    mockApi.getSubmissions.mockResolvedValue({ name: 'Apple Inc.', filings: { recent: noColumn } });

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'AAPL',
      role: 'filer',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ total_structured_filings: 0, filings: [] });
  });

  it('names the full-text browse for the schedules a filer call leaves unexamined', async () => {
    asElliott();
    serve(ELLIOTT, ownRows(21), () =>
      about(thirteenG(ELLIOTT, 5), '0001506293', 'Pinterest, Inc.'),
    );

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: '1791786',
      role: 'filer',
      limit: 20,
    });

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(20);
    expect(result.structuredContent).toMatchObject({
      filings_parsed: 20,
      filings_examined: 20,
      filings_not_examined: 1,
      truncated: true,
      cap: 20,
    });
    expect(String(bag(result.structuredContent).notice)).toContain(
      'secedgar_search_filings with query "cik:0001791786" and forms ["SCHEDULE 13D","SCHEDULE 13D/A","SCHEDULE 13G","SCHEDULE 13G/A"]',
    );
  });

  it('examines at most 50 documents on the filer role, failures included', async () => {
    serve('Apple Inc.', ownRows(51));

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'AAPL',
      role: 'filer',
      limit: 1,
    });

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(50);
    expect(result.structuredContent).toMatchObject({
      filings_examined: 50,
      filings_parsed: 0,
      filings_not_examined: 1,
      partial: true,
      truncated: true,
      cap: 50,
    });
    expect(records(bag(result.structuredContent).filings_failed)).toHaveLength(50);
    expect(String(bag(result.structuredContent).notice)).toContain('50-document scan ceiling');
  });
});

/**
 * The date window and the offset continuation (#279): a window reads the archive pages under
 * either role, and a truncated result names `filed_before` plus `offset`, the position inside
 * that date, so following the continuations examines every matching schedule once, however
 * many share a filing date.
 */
describe('getBeneficialOwnersTool — date window and offset continuation (#279)', () => {
  type Side = 'issuer' | 'filer';

  /** One archive page: its manifest entry and its rows, newest first. */
  interface PageFixture {
    filingFrom: string;
    filingTo: string;
    name: string;
    rows: FilingRow[];
  }

  const FORMS = ['SCHEDULE 13G', 'SCHEDULE 13G/A', 'SCHEDULE 13D', 'SCHEDULE 13D/A'];

  /**
   * `count` structured schedules filed on `date` on one side of the company's feed, newest
   * first: acceptance times and accession numbers descend, as the feed lists them. `from`
   * continues a day another block already started. Forms rotate through 13G, 13G/A, 13D, 13D/A.
   */
  function day(date: string, count: number, side: Side, from = 0): FilingRow[] {
    return Array.from({ length: count }, (_, k) => {
      const i = from + k;
      return {
        accessionNumber: `${side}-${date}-${String(9999 - i).padStart(4, '0')}`,
        acceptanceDateTime: `${date}T${timeOfDay(80_000 - i)}.000Z`,
        filingDate: date,
        form: FORMS[i % FORMS.length] ?? 'SCHEDULE 13G',
        fileNumber: side === 'issuer' ? SUBJECT_FILE_NUMBER : '',
      };
    });
  }

  const other = (side: Side): Side => (side === 'issuer' ? 'filer' : 'issuer');

  /** The feed: `recent` plus archive pages listed in `filings.files`, each served by name. */
  function serveFeed(name: string, recentRows: FilingRow[], pages: PageFixture[] = []): void {
    mockApi.getSubmissions.mockResolvedValue({
      name,
      filings: {
        recent: recent(recentRows),
        files: pages.map(({ rows, ...entry }) => ({ ...entry, filingCount: rows.length })),
      },
    });
    mockApi.fetchArchivePage.mockImplementation(async (pageName: string) => {
      const page = pages.find((p) => p.name === pageName);
      if (!page) throw new Error(`no archive page ${pageName}`);
      return recent(page.rows);
    });
  }

  /** A feed of `recent` alone, each schedule's document served by `doc`. */
  function serveRecent(name: string, rows: FilingRow[], doc: () => string): void {
    serveFeed(name, rows);
    mockApi.tryGetFilingDocument.mockImplementation(async () => doc());
  }

  /** The archive pages read so far, by name. */
  const pagesRead = () => mockApi.fetchArchivePage.mock.calls.map(([pageName]) => pageName);

  const CONTINUATION =
    /To continue, repeat the call with filed_before=(\d{4}-\d{2}-\d{2}) and offset=(\d+), its other arguments unchanged\.$/;

  interface Step {
    args: Record<string, unknown>;
    examined: string[];
    next?: { filed_before: string; offset: number };
    structured: Record<string, unknown>;
  }

  /**
   * Calls the tool with `start`, then with each continuation its notice names, the other
   * arguments unchanged, until a call names none. Checks every call's counters and flags on
   * the way: the #195 identities over the schedules from offset on, and `truncated` (inline and
   * on the dataset) exactly when a continuation is named.
   */
  async function follow(start: Record<string, unknown>): Promise<Step[]> {
    const steps: Step[] = [];
    let args = start;
    for (let call = 0; call < 80; call++) {
      mockApi.tryGetFilingDocument.mockClear();
      const result = await runToolContract(getBeneficialOwnersTool, args as never);
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      const structured = bag(result.structuredContent);
      const examined = mockApi.tryGetFilingDocument.mock.calls.map(([, accession]) =>
        String(accession),
      );
      const notice = structured.notice === undefined ? '' : String(structured.notice);
      const match = notice.match(CONTINUATION);
      const next = match && { filed_before: String(match[1]), offset: Number(match[2]) };
      expect(structured.filings_examined).toBe(examined.length);
      expect(structured.total_structured_filings).toBe(
        Number(structured.filings_examined) + Number(structured.filings_not_examined),
      );
      expect(structured.filings_examined).toBe(
        Number(structured.filings_parsed) +
          Number(structured.filings_excluded_other_issuer) +
          records(structured.filings_failed).length,
      );
      expect(structured.truncated === true).toBe(Boolean(next));
      const dataset = structured.dataset as { truncated?: boolean } | undefined;
      if (dataset) expect(dataset.truncated).toBe(Boolean(next));
      if (next) {
        expect(readCommonMark(allText(result))).toContain(String(match?.[0]).slice(0, 40));
      }
      steps.push({ args, examined, structured, ...(next && { next }) });
      if (!next) return steps;
      args = { ...args, ...next };
    }
    throw new Error('the continuation walk did not end');
  }

  /**
   * A heavy filer's feed on each side: `recent` holds a day of 60 schedules (more than the
   * 50-document ceiling) back to 2026-03-27; page 001 is listed a day short of its newest rows
   * (2026-03-26) and holds 70 more, page 002 the earlier part of a day page 001 starts,
   * 2025-01-31's 55, and legacy text filings; page 003 holds only legacy filings.
   */
  function heavyFeed(role: Side): { recentRows: FilingRow[]; pages: PageFixture[] } {
    const legacy = (accession: string, date: string, side: Side): FilingRow => ({
      accessionNumber: accession,
      filingDate: date,
      form: 'SC 13G/A',
      fileNumber: side === 'issuer' ? SUBJECT_FILE_NUMBER : '',
    });
    return {
      recentRows: [
        { accessionNumber: 'annual', filingDate: '2026-04-30', form: '10-K' },
        ...day('2026-04-29', 60, role),
        ...day('2026-04-28', 4, other(role)),
        ...day('2026-03-27', 5, role),
      ],
      pages: [
        {
          name: 'p001',
          filingFrom: '2025-07-01',
          filingTo: '2026-03-25',
          rows: [
            ...day('2026-03-26', 70, role),
            ...day('2025-09-08', 3, other(role)),
            ...day('2025-07-29', 30, role),
          ],
        },
        {
          name: 'p002',
          filingFrom: '2024-11-04',
          filingTo: '2025-07-28',
          rows: [
            ...day('2025-07-29', 25, role, 30),
            ...day('2025-01-31', 55, role),
            ...day('2024-12-20', 3, role),
            legacy('legacy-1', '2024-11-10', role),
            legacy('legacy-2', '2024-11-09', role),
            legacy('legacy-other', '2024-11-08', other(role)),
          ],
        },
        {
          name: 'p003',
          filingFrom: '2024-02-13',
          filingTo: '2024-11-02',
          rows: [legacy('legacy-3', '2024-06-03', role)],
        },
      ],
    };
  }

  /**
   * Serves each schedule's document. Under the issuer role every ninth names another issuer
   * and every eleventh is missing, so the walk proves offset counts feed rows, not parses.
   */
  function serveDocuments(role: Side): void {
    mockApi.tryGetFilingDocument.mockImplementation(async (_cik: string, accession: string) => {
      const n = Number(accession.slice(-4));
      if (n % 11 === 0) return null;
      if (role === 'issuer' && n % 9 === 0) {
        return thirteenG('Holder', 6).replace('0000320193', '0000920760');
      }
      return thirteenG('Holder', 6);
    });
  }

  /** The role's matching schedules, independently: the fixture lists them newest first. */
  function expectedOrder(
    feed: { recentRows: FilingRow[]; pages: PageFixture[] },
    role: Side,
    filter: { after?: string; before?: string; formKind?: string; amendments?: boolean },
  ): string[] {
    const sideNumber = role === 'issuer' ? SUBJECT_FILE_NUMBER : '';
    return [...feed.recentRows, ...feed.pages.flatMap((page) => page.rows)]
      .filter(
        (row) =>
          FORMS.includes(row.form) &&
          (row.fileNumber ?? SUBJECT_FILE_NUMBER) === sideNumber &&
          (!filter.after || row.filingDate >= filter.after) &&
          (!filter.before || row.filingDate <= filter.before) &&
          (!filter.formKind || row.form.startsWith(`SCHEDULE ${filter.formKind}`)) &&
          (filter.amendments !== false || !row.form.endsWith('/A')),
      )
      .map((row) => row.accessionNumber);
  }

  const STARTS = [
    ['no window', {}, {}],
    ['a window from 2024-12-18', { filed_after: '2024-12-18' }, { after: '2024-12-18' }],
    [
      'a window inside the history',
      { filed_after: '2025-02-01', filed_before: '2026-03-26' },
      { after: '2025-02-01', before: '2026-03-26' },
    ],
  ] as const;

  const FILTERS = [
    ['limit 20', { limit: 20 }, {}],
    ['limit 7', { limit: 7 }, {}],
    ['form_kind 13D', { limit: 20, form_kind: '13D' }, { formKind: '13D' }],
    ['originals only', { limit: 20, include_amendments: false }, { amendments: false }],
  ] as const;

  describe.each(['issuer', 'filer'] as const)('on the %s role', (role) => {
    it.each(STARTS.flatMap((start) => FILTERS.map((filter) => [start, filter] as const)))(
      'examines every matching schedule exactly once, in order, from %j',
      async ([, startArgs, startFilter], [, filterArgs, filterFilter]) => {
        const feed = heavyFeed(role);
        serveFeed('HEAVY FILER', feed.recentRows, feed.pages);
        serveDocuments(role);
        vi.mocked(getCanvasBridge).mockReturnValue(stubBridge() as never);

        const steps = await follow({
          issuer: '0000320193',
          ...(role === 'filer' && { role }),
          ...startArgs,
          ...filterArgs,
        });

        expect(steps.flatMap((step) => step.examined)).toEqual(
          expectedOrder(feed, role, { ...startFilter, ...filterFilter }),
        );
        expect(steps.at(-1)?.next).toBeUndefined();
        expect(steps.length).toBeGreaterThan(2);
        // The walk stops at 2024-12-18: the page holding only legacy filings is never read.
        expect(pagesRead()).not.toContain('p003');
      },
    );

    it('reads the archive pages a window older than recent covers, counting the other side', async () => {
      const feed = heavyFeed(role);
      serveFeed('HEAVY FILER', feed.recentRows, feed.pages);
      serveDocuments(role);

      const result = await runToolContract(getBeneficialOwnersTool, {
        issuer: '0000320193',
        ...(role === 'filer' && { role }),
        filed_after: '2025-09-01',
        filed_before: '2025-12-31',
        limit: 20,
      });

      expect(pagesRead()).toEqual(['p001']);
      expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        total_structured_filings: 0,
        filings_examined: 0,
        filings: [],
      });
      const notice = String(bag(result.structuredContent).notice);
      expect(notice).toContain(
        role === 'issuer'
          ? 'No structured SCHEDULE 13D/13G filing dated between 2025-09-01 and 2025-12-31 names this company as the subject. 3 schedules dated between 2025-09-01 and 2025-12-31 were filed by this company itself and were not read.'
          : 'No structured SCHEDULE 13D/13G filing dated between 2025-09-01 and 2025-12-31 was filed by this company. 3 schedules dated between 2025-09-01 and 2025-12-31 name this company as the subject, which omitting role reads.',
      );
      expect(bag(result.structuredContent).truncated).toBeUndefined();
    });

    it('counts the window’s role-side legacy filings on the pages it reads', async () => {
      const feed = heavyFeed(role);
      serveFeed('HEAVY FILER', feed.recentRows, feed.pages);
      serveDocuments(role);

      const result = await runToolContract(getBeneficialOwnersTool, {
        issuer: '0000320193',
        ...(role === 'filer' && { role }),
        filed_before: '2025-01-31',
        offset: 50,
      });

      expect(pagesRead()).toEqual(['p002']);
      expect(result.structuredContent).toMatchObject({
        legacy_filings_before_coverage: 2,
        total_structured_filings: 8,
        filings_examined: 8,
        filings_not_examined: 0,
      });
      expect(mockApi.tryGetFilingDocument.mock.calls.at(0)?.[1]).toBe(
        `${role}-2025-01-31-${String(9999 - 50).padStart(4, '0')}`,
      );
    });
  });

  it('continues Vanguard’s 200 schedules of 2025-10-30 from archive page 001, 20 at a time', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '0000102909', name: 'VANGUARD GROUP INC' });
    const filed = Array.from({ length: 200 }, (_, i) => ({
      accessionNumber: `0000102909-25-${String(228 - i).padStart(6, '0')}`,
      acceptanceDateTime: `2025-10-30T${timeOfDay(71_483 - i)}.000Z`,
      filingDate: '2025-10-30',
      form: i % 3 === 0 ? 'SCHEDULE 13G' : 'SCHEDULE 13G/A',
      fileNumber: '',
    }));
    serveFeed(
      'VANGUARD GROUP INC',
      [
        ...day('2025-11-14', 3, 'filer'),
        { accessionNumber: 'n-port', filingDate: '2025-10-31', form: 'NPORT-P' },
      ],
      [
        // Listed to 2025-10-29 while it holds 2025-10-30's rows (#137).
        {
          name: 'CIK0000102909-submissions-001.json',
          filingFrom: '2024-11-04',
          filingTo: '2025-10-29',
          rows: [...filed, ...day('2025-10-06', 16, 'filer')],
        },
        {
          name: 'CIK0000102909-submissions-002.json',
          filingFrom: '2024-02-13',
          filingTo: '2024-11-02',
          rows: [],
        },
      ],
    );
    mockApi.tryGetFilingDocument.mockImplementation(async () =>
      thirteenG('The Vanguard Group', 6.1).replace('0000320193', '0000001750'),
    );
    const start = {
      issuer: '0000102909',
      role: 'filer',
      filed_after: '2025-10-30',
      filed_before: '2025-10-30',
      limit: 20,
    };

    const steps = await follow(start);

    const first = at(steps);
    expect(first.examined.at(0)).toBe('0000102909-25-000228');
    expect(first.examined.at(-1)).toBe('0000102909-25-000209');
    expect(first.next).toEqual({ filed_before: '2025-10-30', offset: 20 });
    expect(at(steps, 1).examined.at(0)).toBe('0000102909-25-000208');
    expect(at(steps, 1).args).toEqual({ ...start, offset: 20 });
    expect(steps).toHaveLength(10);
    expect(steps.flatMap((step) => step.examined)).toEqual(filed.map((row) => row.accessionNumber));
    expect(steps.at(-1)?.next).toBeUndefined();
    expect(pagesRead().every((name) => name === 'CIK0000102909-submissions-001.json')).toBe(true);
    expect(first.structured).toMatchObject({
      total_structured_filings: 200,
      filings_examined: 20,
      filings_not_examined: 180,
    });
  });

  describe('the 10-page archive cap', () => {
    /** Twelve pages two weeks apart, each holding two schedules filed on one day. */
    function twelvePages(): PageFixture[] {
      return Array.from({ length: 12 }, (_, p) => {
        const date = new Date(Date.UTC(2026, 0, 1 - 14 * (p + 1))).toISOString().slice(0, 10);
        return {
          name: `p${String(p + 1).padStart(3, '0')}`,
          filingFrom: date,
          filingTo: date,
          rows: day(date, 2, 'issuer'),
        };
      });
    }

    beforeEach(() => {
      serveFeed('Apple Inc.', day('2026-01-02', 1, 'filer'), twelvePages());
      mockApi.tryGetFilingDocument.mockImplementation(async () => thirteenG('Holder', 6));
    });

    it('names how far it reached and continues past it, examining each schedule once', async () => {
      const steps = await follow({ issuer: 'AAPL', filed_before: '2025-12-31', limit: 20 });

      const first = at(steps);
      expect(first.examined).toHaveLength(20);
      expect(first.structured).toMatchObject({ filings_not_examined: 0, truncated: true, cap: 10 });
      expect(String(first.structured.notice)).toContain(
        'The archive scan stopped after 10 pages, at filings from 2025-08-14; older schedules in the window were not read. To continue,',
      );
      expect(first.next).toEqual({ filed_before: '2025-08-14', offset: 2 });
      expect(steps.flatMap((step) => step.examined)).toEqual(
        twelvePages().flatMap((page) => page.rows.map((row) => row.accessionNumber)),
      );
      expect(steps).toHaveLength(2);
    });

    it('continues past the pages it read when it examined every schedule they held', async () => {
      // Two schedules on page 1, none of the issuer side on pages 2–10, two each on 11 and 12.
      const pages = twelvePages().map((page, p) =>
        p === 0 || p >= 10
          ? page
          : { ...page, rows: page.rows.map((row) => ({ ...row, fileNumber: '' })) },
      );
      serveFeed('Apple Inc.', day('2026-01-02', 1, 'filer'), pages);

      const steps = await follow({ issuer: 'AAPL', filed_before: '2025-12-31', limit: 20 });

      expect(at(steps).examined).toHaveLength(2);
      expect(at(steps).next).toEqual({ filed_before: '2025-08-14', offset: 0 });
      expect(steps.flatMap((step) => step.examined)).toEqual(
        [0, 10, 11].flatMap((p) => pages[p]?.rows.map((row) => row.accessionNumber) ?? []),
      );
      expect(steps).toHaveLength(2);
    });

    it('continues from an offset past every schedule the capped scan reached', async () => {
      const steps = await follow({
        issuer: 'AAPL',
        filed_before: '2025-12-31',
        offset: 21,
        limit: 20,
      });

      expect(at(steps).examined).toEqual([]);
      expect(at(steps).structured).toMatchObject({ total_structured_filings: 0, truncated: true });
      expect(at(steps).next).toEqual({ filed_before: '2025-08-14', offset: 3 });
      expect(steps.flatMap((step) => step.examined)).toEqual(
        twelvePages()
          .flatMap((page) => page.rows.map((row) => row.accessionNumber))
          .slice(21),
      );
    });

    it('claims no role-side schedule only as far back as a capped scan reached', async () => {
      // The issuer role reads none of the filer-side schedules on twelve pages.
      serveFeed(
        'Apple Inc.',
        [],
        twelvePages().map((page) => ({
          ...page,
          rows: page.rows.map((row) => ({ ...row, fileNumber: '' })),
        })),
      );

      const result = await runToolContract(getBeneficialOwnersTool, {
        issuer: 'AAPL',
        filed_before: '2025-12-31',
      });

      expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        total_structured_filings: 0,
        filings: [],
        truncated: true,
        cap: 10,
      });
      expect(bag(result.structuredContent).notice).toBe(
        'No structured SCHEDULE 13D/13G filing dated on or before 2025-12-31 names this company as the subject as far back as the scan reached. 20 schedules dated on or before 2025-12-31 were filed by this company itself and were not read. Pass role: "filer" to read them as this company\'s own stakes. The archive scan stopped after 10 pages, at filings from 2025-08-14; older schedules in the window were not read. To continue, repeat the call with filed_before=2025-08-14 and offset=0, its other arguments unchanged.',
      );
    });

    it('offers a filer no limit that reads them all, since unread pages may hold more', async () => {
      const filerPages = twelvePages().map((page) => ({
        ...page,
        rows: page.rows.map((row) => ({ ...row, fileNumber: '' })),
      }));
      serveFeed('Apple Inc.', [], filerPages);
      mockApi.tryGetFilingDocument.mockImplementation(async () =>
        thirteenG('Holder', 6).replace('0000320193', '0000001750'),
      );

      const result = await runToolContract(getBeneficialOwnersTool, {
        issuer: 'AAPL',
        role: 'filer',
        filed_before: '2025-12-31',
        limit: 5,
      });

      expect(result.structuredContent).toMatchObject({
        total_structured_filings: 20,
        filings_examined: 5,
        filings_not_examined: 15,
        truncated: true,
        cap: 5,
      });
      const notice = String(bag(result.structuredContent).notice);
      expect(notice).toContain(
        '15 indexed schedules remain unexamined after the 5-filing result limit. Raise limit to reach further back, or narrow with form_kind or include_amendments=false.',
      );
      expect(notice).not.toContain('Pass limit');
      expect(notice).toContain(
        'The archive scan stopped after 10 pages, at filings from 2025-08-14; older schedules in the window were not read. To continue, repeat the call with filed_before=2025-11-20 and offset=1, its other arguments unchanged.',
      );
    });
  });

  it.each(['issuer', 'filer'] as const)(
    'answers a window with no %s-side schedule with zero filings and a notice',
    async (role) => {
      serveFeed('Apple Inc.', day('2026-04-29', 2, role));

      const result = await runToolContract(getBeneficialOwnersTool, {
        issuer: 'AAPL',
        ...(role === 'filer' && { role }),
        filed_after: '2026-05-01',
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({ total_structured_filings: 0, filings: [] });
      const notice =
        role === 'issuer'
          ? 'No structured SCHEDULE 13D/13G filing dated on or after 2026-05-01 names this company as the subject.'
          : 'No structured SCHEDULE 13D/13G filing dated on or after 2026-05-01 was filed by this company.';
      expect(bag(result.structuredContent).notice).toBe(notice);
      expect(readCommonMark(allText(result))).toContain(notice);
    },
  );

  it('says structured coverage starts 2024-12-18 for a window ending before it, reading no page', async () => {
    serveFeed(
      'Apple Inc.',
      [
        ...day('2026-04-29', 2, 'issuer'),
        { accessionNumber: 'legacy', filingDate: '2024-02-13', form: 'SC 13G/A' },
      ],
      [{ name: 'p001', filingFrom: '2023-01-01', filingTo: '2024-02-12', rows: [] }],
    );

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'AAPL',
      filed_before: '2024-06-30',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 0,
      legacy_filings_before_coverage: 1,
      filings: [],
    });
    expect(String(bag(result.structuredContent).notice)).toBe(
      'No structured SCHEDULE 13D/13G filing dated on or before 2024-06-30 names this company as the subject. Structured coverage starts 2024-12-18, so a window ending before it holds none; secedgar_search_filings with forms ["SC 13D","SC 13G"] reaches the legacy text filings.',
    );
  });

  it('reads no archive page for a window the recent block already covers', async () => {
    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'AAPL',
      filed_after: '2026-04-01',
    });

    expect(result.isError).toBeFalsy();
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 1,
      filings: [{ accession_number: '0000000001-26-000001' }],
    });
  });

  it.each([
    ['filed_after', 'filed_before'],
    ['start_date', 'end_date'],
    ['date_from', 'date_to'],
  ])('fails an inverted window sent as %s / %s before any request', async (after, before) => {
    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'AAPL',
      [after]: '2026-02-01',
      [before]: '2026-01-01',
    } as never);

    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    expect(blockText(result.content)).toContain(
      'filed_after: 2026-02-01 is after filed_before 2026-01-01; swap the bounds',
    );
    expect(mockApi.resolveCik).not.toHaveBeenCalled();
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('rejects a date no calendar has and a negative offset at the schema', () => {
    expect(() =>
      getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', filed_before: '2026-02-30' }),
    ).toThrow(/not a calendar date/);
    expect(() => getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', offset: -1 })).toThrow();
    expect(() => getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', offset: 1.5 })).toThrow();
    expect(getBeneficialOwnersTool.input.parse({ issuer: 'AAPL', filed_after: '' })).toMatchObject({
      offset: 0,
    });
  });

  it('applies the window from aliases, a one-day window included', async () => {
    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'AAPL',
      start_date: '2026-03-26',
      end_date: '2026-03-26',
    } as never);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 1,
      filings: [{ accession_number: '0000000002-26-000002' }],
    });
  });

  it('pages the recent block with an offset and no window, reading no archive page', async () => {
    serveRecent(
      'ELLIOTT INVESTMENT MANAGEMENT L.P.',
      day('2026-04-29', 30, 'filer'),
      // Every schedule names its own subject; a filer call keeps them all.
      () => thirteenG('Elliott', 6).replace('0000320193', '0001506293'),
    );

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: '1791786',
      role: 'filer',
      offset: 20,
      limit: 20,
    });

    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(mockApi.tryGetFilingDocument.mock.calls.map(([, accession]) => accession)).toEqual(
      day('2026-04-29', 30, 'filer')
        .slice(20)
        .map((row) => row.accessionNumber),
    );
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 10,
      filings_examined: 10,
      filings_not_examined: 0,
    });
    expect(bag(result.structuredContent).truncated).toBeUndefined();
  });

  it('answers an offset at or past every matching schedule with zero filings and a notice', async () => {
    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', offset: 5 });

    expect(result.isError).toBeFalsy();
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 0,
      filings_examined: 0,
      filings_not_examined: 0,
      filings: [],
    });
    expect(bag(result.structuredContent).notice).toBe(
      'Offset 5 is at or past the 2 matching schedules in its recent submissions; lower it to read them.',
    );
    expect(bag(result.structuredContent).truncated).toBeUndefined();
  });

  it('names a single schedule an offset passes in the singular, with the window', async () => {
    serveRecent('Apple Inc.', day('2026-04-29', 1, 'issuer'), () => thirteenG('Holder', 6));

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'AAPL',
      filed_after: '2026-04-01',
      offset: 1,
    });

    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();
    expect(bag(result.structuredContent).notice).toBe(
      'Offset 1 is at or past the 1 matching schedule dated on or after 2026-04-01; lower it to read it.',
    );
  });

  it('orders schedules by filing date, then acceptance time, then accession number', async () => {
    serveFeed('Apple Inc.', [
      {
        accessionNumber: '0000000001-26-000005',
        acceptanceDateTime: '2026-04-29T10:00:00.000Z',
        filingDate: '2026-04-29',
        form: 'SCHEDULE 13G',
      },
      {
        accessionNumber: '0000000001-26-000003',
        acceptanceDateTime: '2026-04-29T12:00:00.000Z',
        filingDate: '2026-04-29',
        form: 'SCHEDULE 13G',
      },
      {
        accessionNumber: '0000000001-26-000004',
        acceptanceDateTime: '2026-04-29T12:00:00.000Z',
        filingDate: '2026-04-29',
        form: 'SCHEDULE 13G',
      },
      {
        accessionNumber: '0000000001-26-000009',
        acceptanceDateTime: '2026-04-28T23:00:00.000Z',
        filingDate: '2026-04-28',
        form: 'SCHEDULE 13G',
      },
    ]);
    mockApi.tryGetFilingDocument.mockResolvedValue(thirteenG('Holder', 6));

    await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });

    expect(mockApi.tryGetFilingDocument.mock.calls.map(([, accession]) => accession)).toEqual([
      '0000000001-26-000004',
      '0000000001-26-000003',
      '0000000001-26-000005',
      '0000000001-26-000009',
    ]);
  });

  it('ends a truncated call’s notice with the continuation, the rest of it and its counts as before', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    serveRecent('Apple Inc.', day('2026-04-29', 3, 'issuer'), () => thirteenG('Holder', 6));

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL', limit: 1 });

    expect(mockApi.tryGetFilingDocument).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      total_structured_filings: 3,
      filings_examined: 1,
      filings_not_examined: 2,
      truncated: true,
      dataset: { truncated: true, row_count: 1 },
    });
    const notice = String(bag(result.structuredContent).notice);
    expect(
      notice.startsWith(
        '2 indexed schedules remain unexamined after the 1-filing result limit. Raise limit to reach further back, or narrow with form_kind or include_amendments=false.',
      ),
    ).toBe(true);
    expect(
      notice.endsWith(
        'To continue, repeat the call with filed_before=2026-04-29 and offset=1, its other arguments unchanged.',
      ),
    ).toBe(true);
    expect(readCommonMark(allText(result))).toContain('filed_before=2026-04-29 and offset=1');
    // An undated call records no window or offset with its dataframe.
    expect(bridge.registerDataframe.mock.calls[0]?.[1]).toMatchObject({
      queryParams: {
        issuer: 'AAPL',
        issuer_cik: '0000320193',
        role: 'issuer',
        form_kind: 'all',
        include_amendments: true,
        limit: 1,
      },
    });
    expect(
      Object.keys(bridge.registerDataframe.mock.calls[0]?.[1].queryParams ?? {}).sort(),
    ).toEqual(['form_kind', 'include_amendments', 'issuer', 'issuer_cik', 'limit', 'role']);
  });

  it('records the window and offset with the dataframe', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);

    await runToolContract(getBeneficialOwnersTool, {
      issuer: 'AAPL',
      filed_after: '2026-01-01',
      filed_before: '2026-12-31',
      offset: 1,
    });

    expect(bridge.registerDataframe.mock.calls[0]?.[1].queryParams).toMatchObject({
      filed_after: '2026-01-01',
      filed_before: '2026-12-31',
      offset: 1,
    });
  });

  it('fails the call when an archive page read fails, and on the caller’s cancel', async () => {
    const feed = heavyFeed('issuer');
    serveFeed('HEAVY FILER', feed.recentRows, feed.pages);
    const failure = new Error('SEC archive page unavailable');
    mockApi.fetchArchivePage.mockRejectedValueOnce(failure);

    const ctx = createMockContext({ errors: getBeneficialOwnersTool.errors });
    const input = getBeneficialOwnersTool.input.parse({
      issuer: 'AAPL',
      filed_before: '2026-03-26',
    });
    await expect(getBeneficialOwnersTool.handler(input, ctx)).rejects.toBe(failure);
    expect(mockApi.tryGetFilingDocument).not.toHaveBeenCalled();

    const controller = new AbortController();
    const reason = new Error('Caller stopped the archive walk');
    mockApi.fetchArchivePage.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw reason;
    });
    const cancelled = createMockContext({
      errors: getBeneficialOwnersTool.errors,
      signal: controller.signal,
    });
    await expect(getBeneficialOwnersTool.handler(input, cancelled)).rejects.toBe(reason);
  });
});

describe('getBeneficialOwnersTool — undated archive notice & bare-CIK 404 (#296)', () => {
  it('emits a filed_after/filed_before notice and marks dataset truncated when undated call leaves post-coverage archive pages unread', async () => {
    const bridge = stubBridge();
    vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
    mockApi.getSubmissions.mockResolvedValue({
      name: 'JPMORGAN CHASE & CO',
      filings: {
        recent: recent([
          {
            form: 'SCHEDULE 13G/A',
            accessionNumber: '0000019617-26-000001',
            filingDate: '2026-02-10',
          },
          { form: '10-K', accessionNumber: '0000019617-25-000002', filingDate: '2025-12-05' },
        ]),
        files: [
          {
            name: 'CIK0000019617-submissions-001.json',
            filingCount: 1000,
            filingFrom: '2024-11-01',
            filingTo: '2025-12-05',
          },
        ],
      },
    });
    mockApi.resolveCik.mockResolvedValue({
      cik: '0000019617',
      name: 'JPMORGAN CHASE & CO',
      ticker: 'JPM',
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(
      thirteenG('BlackRock, Inc.', 6.5).replace('0000320193', '0000019617'),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'JPM' });
    expect(result.isError).toBeFalsy();
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    const structured = bag(result.structuredContent);
    expect(structured.truncated).toBeUndefined();
    expect(structured.dataset).toMatchObject({ truncated: true });
    expect(bridge.registerDataframe.mock.calls[0]?.[1]).toMatchObject({ truncated: true });
    const notice = String(structured.notice);
    expect(notice).toContain('2025-12-05');
    expect(notice).toContain('2024-12-18');
    expect(notice).toContain('filed_after');
    expect(notice).toContain('filed_before');
    expect(readCommonMark(allText(result))).toContain('filed_after');
    expect(readCommonMark(allText(result))).toContain('filed_before');
  });

  it('inherits #137 one-day manifest slack (filingTo 2024-12-17) without fetching archive pages', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Apple Inc.',
      filings: {
        recent: recent([
          {
            form: 'SCHEDULE 13G',
            accessionNumber: '0000000001-26-000001',
            filingDate: '2025-06-01',
          },
        ]),
        files: [
          {
            name: 'CIK0000320193-submissions-001.json',
            filingCount: 100,
            filingFrom: '2024-01-01',
            filingTo: '2024-12-17',
          },
        ],
      },
    });

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });
    expect(result.isError).toBeFalsy();
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
    expect(String(bag(result.structuredContent).notice)).toContain('filed_after');
  });

  it.each([
    [
      'recent already covers 2024-12-18',
      '2024-12-18',
      [{ name: 'p001.json', filingCount: 500, filingFrom: '2023-01-01', filingTo: '2024-12-18' }],
    ],
    [
      'archive pages end before structured coverage even with slack',
      '2025-06-01',
      [{ name: 'p001.json', filingCount: 500, filingFrom: '2023-01-01', filingTo: '2024-12-16' }],
    ],
  ] as const)(
    'omits the archive notice and leaves dataset.truncated false when %s',
    async (_label, oldestRecent, files) => {
      const bridge = stubBridge();
      vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
      mockApi.getSubmissions.mockResolvedValue({
        name: 'Apple Inc.',
        filings: {
          recent: recent([
            {
              form: 'SCHEDULE 13G',
              accessionNumber: '0000000001-26-000001',
              filingDate: '2026-04-29',
            },
            { form: '10-K', accessionNumber: '0000000002-24-000002', filingDate: oldestRecent },
          ]),
          files: [...files],
        },
      });

      const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });
      expect(result.isError).toBeFalsy();
      expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
      expect(bag(result.structuredContent).dataset).toMatchObject({ truncated: false });
      expect(String(bag(result.structuredContent).notice ?? '')).not.toContain('filed_after');
    },
  );

  it('mentions filed_after / filed_before on undated no_filings_found when post-coverage archive pages exist', async () => {
    mockApi.getSubmissions.mockResolvedValue({
      name: 'HEAVY FILER',
      filings: {
        recent: recent([
          { form: '10-K', accessionNumber: '0000000001-25-000001', filingDate: '2025-11-01' },
        ]),
        files: [
          {
            name: 'CIK0000320193-submissions-001.json',
            filingCount: 1000,
            filingFrom: '2024-12-01',
            filingTo: '2025-10-31',
          },
        ],
      },
    });

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('no_filings_found');
    expect(error.message).toContain('filed_after');
    expect(error.message).toContain('filed_before');
    expect(error.message).toContain('2025-11-01');
    expect(mockApi.fetchArchivePage).not.toHaveBeenCalled();
  });

  it('maps a bare-CIK getSubmissions 404 to issuer_not_found without leaking the SEC URL', async () => {
    mockApi.resolveCik.mockResolvedValue({ cik: '9999999999' });
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK9999999999.json',
        {
          url: 'https://data.sec.gov/submissions/CIK9999999999.json',
          status: 404,
        },
      ),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: '9999999999' });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('issuer_not_found');
    expect(error.message).toContain('9999999999');
    expect(error.message).not.toContain('data.sec.gov');
    expect(error.message).not.toContain('https://');
    expect(JSON.stringify(error.data)).not.toContain('data.sec.gov');
  });

  it('propagates a getSubmissions 404 unchanged for a ticker-cache match', async () => {
    mockApi.getSubmissions.mockRejectedValue(
      notFound(
        'SEC EDGAR API returned 404 for https://data.sec.gov/submissions/CIK0000320193.json',
        {
          url: 'https://data.sec.gov/submissions/CIK0000320193.json',
          status: 404,
        },
      ),
    );

    const result = await runToolContract(getBeneficialOwnersTool, { issuer: 'AAPL' });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBeUndefined();
    expect(error.message).toContain('data.sec.gov');
  });
});

describe('getBeneficialOwnersTool — EFTS entity fallback under role filer (#309)', () => {
  it('declares efts_degraded_response in errors[]', () => {
    expect(getBeneficialOwnersTool.errors?.map((e) => e.reason)).toContain(
      'efts_degraded_response',
    );
  });

  it('resolves an unlisted filer via EFTS with resolvedAs on both surfaces', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [{ cik: '0001791786', name: 'Elliott Investment Management L.P.' }],
      total: { value: 1, relation: 'eq' },
    });
    mockApi.getSubmissions.mockResolvedValue({
      name: 'Elliott Investment Management L.P.',
      filings: {
        recent: recent([
          {
            form: 'SCHEDULE 13D',
            accessionNumber: '0001791786-26-000001',
            filingDate: '2026-03-10',
            fileNumber: '',
          },
        ]),
        files: [],
      },
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(
      thirteenD('Active engagement').replace('0000320193', '0000789019'),
    );

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'Elliott Investment Management',
      role: 'filer',
    });
    expect(result.isError).toBeFalsy();
    expect(mockApi.resolveEntityByName).toHaveBeenCalledWith(
      'Elliott Investment Management',
      expect.any(CallScope),
    );
    const expectedReading =
      "'Elliott Investment Management' matched Elliott Investment Management L.P. (CIK 0001791786) in EDGAR's entity index, with no listed ticker";
    expect(bag(result.structuredContent)).toMatchObject({
      issuer_cik: '0001791786',
      issuer_name: 'Elliott Investment Management L.P.',
      role: 'filer',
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
    mockApi.getSubmissions.mockResolvedValue({
      name: 'BERKSHIRE HATHAWAY INC',
      filings: {
        recent: recent([
          {
            form: 'SCHEDULE 13G',
            accessionNumber: '0001067983-26-000001',
            filingDate: '2026-03-10',
            fileNumber: '',
          },
        ]),
        files: [],
      },
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(thirteenG('Berkshire Hathaway Inc.', 9.1));

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'Berkshire Hathaway',
      role: 'filer',
    });
    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent).resolvedAs).toBe(
      "'Berkshire Hathaway' matched BERKSHIRE HATHAWAY INC (BRK-B, CIK 0001067983) in EDGAR's entity index",
    );
  });

  it('verifies the Schedule side and drops the subject even when both names match', async () => {
    mockApi.resolveCik.mockResolvedValue([{ cik: '0000000001' }, { cik: '0000000002' }]);
    mockApi.searchFilings.mockResolvedValueOnce({
      hits: {
        total: { relation: 'eq', value: 1 },
        hits: [
          {
            _source: {
              ciks: ['0000000001', '0000000002'],
              display_names: [
                'Third Point Trust (CIK 0000000001)',
                'Third Point LLC (CIK 0000000002)',
              ],
            },
          },
        ],
      },
    });
    mockApi.getSubmissions.mockImplementation(async (cik: string) => ({
      name: 'Third Point LLC',
      filings: {
        files: [],
        recent: recent([
          {
            form: 'SCHEDULE 13G/A',
            accessionNumber: '0001067983-26-000001',
            filingDate: '2026-03-10',
            fileNumber: cik === '0000000001' ? '005-12345' : '',
          },
        ]),
      },
    }));
    mockApi.tryGetFilingDocument.mockResolvedValue(thirteenG('Third Point LLC', 9.1));
    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'Third Point',
      role: 'filer',
    });
    expect(result.structuredContent).toMatchObject({
      issuer_cik: '0000000002',
      resolvedAs: expect.stringContaining('Third Point LLC'),
    });
    expect(allText(result)).toContain('Third Point LLC');
  });
  it('fails ambiguous_issuer with total_matches and lower-bound flag on multi-hit EFTS results', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [
        { cik: '0001494730', name: 'Musk Elon' },
        { cik: '0002045807', name: 'Nucleus SPV Elon Musks xAI' },
      ],
      total: { value: 10_000, relation: 'gte' },
    });

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'Elon Musk',
      role: 'filer',
    });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'ambiguous_issuer',
      total_matches: 10_000,
      total_matches_is_lower_bound: true,
      matches: [
        { cik: '0001494730', name: 'Musk Elon', ticker: undefined },
        { cik: '0002045807', name: 'Nucleus SPV Elon Musks xAI', ticker: undefined },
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
    mockApi.getSubmissions.mockResolvedValue({
      name: listedAs,
      filings: {
        recent: recent([
          {
            form: 'SCHEDULE 13G',
            accessionNumber: '0001399249-26-000001',
            filingDate: '2026-03-10',
            fileNumber: '',
          },
        ]),
        files: [],
      },
    });
    mockApi.tryGetFilingDocument.mockResolvedValue(thirteenG(listedAs, 9.1));

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'Pzena',
      role: 'filer',
    });

    expect(result.isError).toBeFalsy();
    expect(bag(result.structuredContent)).toMatchObject({
      issuer_cik: '0001399249',
      resolvedAs: reading,
    });
    expect(allText(result)).toContain(`**Resolved as:** \`${reading}\``);
  });

  it('lists several former listed names as ambiguous_issuer (#352)', async () => {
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
      await runToolContract(getBeneficialOwnersTool, {
        issuer: 'Bed Bath and Beyond',
        role: 'filer',
      }),
    );

    expect(error.message).toBe(
      "'Bed Bath and Beyond' matches multiple EDGAR companies: 0000886158 (BED BATH & BEYOND INC), NXH (NEIGHBORHOOD INTELLIGENCE, INC.).",
    );
    expect(error.data).toMatchObject({ reason: 'ambiguous_issuer', total_matches: 2 });
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it('fails issuer_not_found when EFTS returns zero hits', async () => {
    mockApi.resolveCik.mockResolvedValue([]);
    mockApi.resolveEntityByName.mockResolvedValue({
      matches: [],
      total: { value: 0, relation: 'eq' },
    });

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'Nonexistent Activist Fund XYZ',
      role: 'filer',
    });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('issuer_not_found');
    expect(mockApi.resolveEntityByName).toHaveBeenCalledTimes(1);
    expect(mockApi.getSubmissions).not.toHaveBeenCalled();
  });

  it.each([
    ['role issuer miss', { issuer: 'Elliott Investment Management' }],
    ['non-US listing code under role filer', { issuer: '7203.T', role: 'filer' }],
    ['punctuation-only input under role filer', { issuer: '...', role: 'filer' }],
  ] as const)('sends zero EFTS requests for %s', async (_label, args) => {
    mockApi.resolveCik.mockResolvedValue([]);

    const result = await runToolContract(getBeneficialOwnersTool, args as never);
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('issuer_not_found');
    expect(mockApi.resolveEntityByName).not.toHaveBeenCalled();
    if (args.issuer === '7203.T') {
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

    const result = await runToolContract(getBeneficialOwnersTool, {
      issuer: 'Elliott Investment Management',
      role: 'filer',
    });
    const error = wireError(result);
    expect(error.code).toBe(code);
    expect(error.data.reason).toBe(reason);
  });
});
