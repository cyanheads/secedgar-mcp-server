/**
 * @fileoverview `secedgar_fetch_frames` cut to one industry (#372): what the `sic` input takes,
 * which companies are ranked and counted, what the answer says it leaves out, and that a call
 * without it is as before. The service is a stub; how it finds a filer's code is covered in
 * `filer-sic-codes.test.ts`.
 * @module tests/mcp-server/tools/definitions/fetch-frames.sic
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/edgar/edgar-api-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
}));
vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { fetchFramesTool } from '@/mcp-server/tools/definitions/fetch-frames.tool.js';
import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { SIC_CODES, similarSicCodes } from '@/services/edgar/sic-codes.js';
import { allText, bag, records, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

/** The frame's filers: `null` for one SEC gave no code, `undefined` for one no data set lists. */
const CODES: Record<number, string | null | undefined> = {
  1: '3674',
  2: '2834',
  3: '3674',
  4: null,
  5: undefined,
  6: '3674',
  7: null,
  8: '0100',
};
const entry = (cik: number, val: number) => ({
  accn: `000000000${cik}-25-000001`,
  cik,
  end: cik === 6 ? '2025-01-26' : '2024-12-31',
  entityName: `Company ${cik}`,
  loc: 'US-CA',
  start: '2024-01-01',
  val,
});
const frame = (tag = 'RevenueFromContractWithCustomerExcludingAssessedTax') => ({
  ccp: 'CY2024',
  data: [
    entry(1, 10),
    entry(2, 900),
    entry(3, 30),
    entry(4, 800),
    entry(5, 700),
    entry(6, 20),
    entry(7, 5),
    entry(8, 1),
  ],
  label: 'Label',
  pts: 8,
  tag,
  taxonomy: 'us-gaap',
  uom: 'USD',
});

const api = {
  listedCompany: vi.fn(
    async (cik: string): Promise<{ cik: string; ticker?: string; name?: string } | undefined> => ({
      cik,
      ticker: `T${Number(cik)}`,
    }),
  ),
  getFilerSicCodes: vi.fn(),
  tryGetCompanyConcept: vi.fn(),
  tryGetFrames: vi.fn(),
};
const bridge = {
  registerDataframe: vi.fn(
    async (_ctx: unknown, opts: { queryParams: unknown; rows: Record<string, unknown>[] }) => ({
      columnSchema: [],
      expiresAt: '2026-12-31T00:00:00.000Z',
      rowCount: opts.rows.length,
      tableName: 'df_TEST0_TEST1',
    }),
  ),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(api as never);
  vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
  api.tryGetFrames.mockImplementation(async (_taxonomy: string, tag: string) => frame(tag));
  api.getFilerSicCodes.mockResolvedValue({
    codeOf: (cik: number) => CODES[cik],
    through: '2026-09-30',
  });
});

const call = (args: Record<string, unknown> = {}) =>
  runToolContract(fetchFramesTool, { concept: 'revenue', period: 'CY2024', ...args } as never);

describe('secedgar_fetch_frames — sic', () => {
  it.each([true, false])(
    'labels the reconciled CIK on both surfaces and beyond the first page (stored %s, #412)',
    async (stored) => {
      const data = [
        { ...entry(70858, 300), entityName: 'BofA Finance LLC' },
        { ...entry(75488, 200), entityName: 'PG&E CORP', accn: '0001004980-26-000055' },
        entry(3, 100),
        entry(4, 50),
        entry(5, 20),
      ];
      api.tryGetFrames.mockResolvedValue({
        ...frame('Assets'),
        holderFormsResolved: stored,
        data,
        pts: data.length,
      });
      api.listedCompany
        .mockResolvedValueOnce({
          cik: '0000070858',
          ticker: 'BAC',
          name: 'BANK OF AMERICA CORP /DE/',
        })
        .mockResolvedValueOnce({ cik: '0001004980', ticker: 'PCG', name: 'PG&E Corp' })
        .mockResolvedValueOnce({ cik: '0000000003', ticker: 'THREE' })
        .mockResolvedValueOnce({ cik: '0000000004', name: 'Unlisted' })
        .mockResolvedValueOnce(undefined);
      const result = await call({ concept: 'assets', period: 'CY2026Q3I', limit: 1 });
      expect(bag(result.structuredContent).data).toMatchObject([
        {
          rank: 1,
          cik: '0000070858',
          value: 300,
          ticker: 'BAC',
          company_name: 'BANK OF AMERICA CORP /DE/',
        },
      ]);
      expect(allText(result)).toContain('BANK OF AMERICA CORP /DE/');
      expect(bridge.registerDataframe.mock.calls[0]?.[1].rows).toMatchObject([
        { company_name: 'BANK OF AMERICA CORP /DE/' },
        { cik: '0001004980', company_name: 'PG&E Corp', ticker: 'PCG' },
        { company_name: 'Company 3', ticker: 'THREE' },
        { company_name: 'Company 4', ticker: null },
        { company_name: 'Company 5', ticker: null },
      ]);
    },
  );
  it('ranks and counts that industry alone, inline, staged, and in content[]', async () => {
    const result = await call({ sic: '3674' });
    expect(result.isError).toBeFalsy();
    const out = bag(result.structuredContent);
    expect(records(out.data).map(({ rank, cik, value }) => [rank, cik, value])).toEqual([
      [1, '0000000003', 30],
      [2, '0000000006', 20],
      [3, '0000000001', 10],
    ]);
    expect(out).toMatchObject({
      sic: '3674',
      sic_description: 'SEMICONDUCTORS & RELATED DEVICES',
      total_companies: 3,
      value_distribution: { max: 30, median: 20 },
      period_end_range: { max: '2025-01-26', min: '2024-12-31' },
      dataset: { row_count: 3 },
    });
    const staged = bridge.registerDataframe.mock.calls[0]?.[1];
    expect(staged?.rows.map(({ cik }) => cik)).toEqual(['0000000003', '0000000006', '0000000001']);
    expect(staged?.queryParams).toMatchObject({ sic: '3674' });
    const text = readCommonMark(allText(result));
    expect(text).toContain('Industry: SIC 3674, SEMICONDUCTORS & RELATED DEVICES');
    expect(text).toContain('(USD, 3 companies)');
    expect(text).not.toContain('Company 2');
  });

  it('counts the filers it cannot place, each kind apart, and names the tags left unread', async () => {
    const result = await call({ sic: '3674' });
    const [caveat] = bag(result.structuredContent).caveats as string[];
    expect(caveat).toBe(
      "Only SIC 3674 (SEMICONDUCTORS & RELATED DEVICES) is ranked: 3 companies of the 8 in the frame. A company's code is the one SEC had for it at its newest XBRL filing through 2026-09-30, and close competitors can be under another code. Left out because they cannot be placed: 2 companies SEC has given no code and 1 company whose code is unknown here (Company 5). Companies in this industry that report under another of the concept's tags are missing too: call again with each of Revenues, RevenueFromContractWithCustomerIncludingAssessedTax, SalesRevenueNet, SalesRevenueGoodsNet as concept and the same sic.",
    );
    expect(readCommonMark(allText(result))).toContain(caveat);
  });

  it('says nothing of other tags for a raw tag', async () => {
    const result = await call({ concept: 'Revenues', sic: '3674' });
    const [caveat] = bag(result.structuredContent).caveats as string[];
    expect(caveat).toMatch(/1 company whose code is unknown here \(Company 5\)\.$/);
  });

  it('names the largest of many filers whose code is unknown, whatever the sort', async () => {
    api.getFilerSicCodes.mockResolvedValue({
      codeOf: (cik: number) => (cik === 1 ? '3674' : undefined),
      through: '2026-09-30',
    });
    const result = await call({ sic: '3674', sort: 'asc' });
    expect((bag(result.structuredContent).caveats as string[])[0]).toContain(
      '7 companies whose code is unknown here, the largest being Company 2; Company 4; Company 5; Company 3; Company 6.',
    );
  });

  it('pages within the industry', async () => {
    const page = bag((await call({ sic: '3674', limit: 2, offset: 1 })).structuredContent);
    expect(records(page.data).map(({ rank, cik }) => [rank, cik])).toEqual([
      [2, '0000000006'],
      [3, '0000000001'],
    ]);
    expect(page.next_offset).toBeUndefined();
    const past = bag((await call({ sic: '3674', offset: 3 })).structuredContent);
    expect(String(past.notice)).toContain('at or past the 3 companies in SIC 3674 reporting');
  });

  // The framework turns an integer into its digits and trims a padded string.
  it.each([['3674'], [3674], [' 3674 ']])('takes %j', async (sic) => {
    expect(bag((await call({ sic })).structuredContent).sic).toBe('3674');
  });

  it.each([['100'], [100], ['0100']])('reads %j with its leading zero', async (sic) => {
    const out = bag((await call({ sic })).structuredContent);
    expect(out).toMatchObject({ sic: '0100', total_companies: 1 });
  });

  it.each([
    ['36'],
    ['36745'],
    ['3674,2834'],
    ['SIC 3674'],
    ['semiconductors'],
    [['3674', '2834']],
    [-3674],
    [36.74],
  ])('refuses %j before any request', async (sic) => {
    const result = await call({ sic });
    expect(result.isError).toBe(true);
    expect(api.tryGetFrames).not.toHaveBeenCalled();
  });

  it.each<[string | number, RegExp]>([
    [
      '367',
      /^Listed codes beginning with 367: 3670 \(ELECTRONIC COMPONENTS & ACCESSORIES\), 3672 .*3674 \(SEMICONDUCTORS & RELATED DEVICES\)/,
    ],
    ['3675', /beginning with 367: .*3674/],
    [283, /beginning with 283: 2833 .*2834 \(PHARMACEUTICAL PREPARATIONS\), 2835 .*2836/],
    ['3899', /beginning with 38: 3812 .*, and \d+ more\. secedgar_company_search/],
    ['0367', /^No listed code begins with 03\. secedgar_company_search/],
  ])('fails %j as unknown_sic before any request, naming codes like it', async (sic, hint) => {
    const result = await call({ sic });
    const error = wireError(result);
    expect(error.data?.reason).toBe('unknown_sic');
    expect(String(bag(error.data.recovery).hint)).toMatch(hint);
    expect(allText(result)).toContain(`SIC code ${sic} is not one SEC lists.`);
    expect(api.tryGetFrames).not.toHaveBeenCalled();
  });

  it('fails a listed code nobody in the frame has as no_data, with what could not be placed', async () => {
    const error = wireError(await call({ sic: '6798' }));
    expect(error.data?.reason).toBe('no_data');
    expect(error.message).toContain(
      'None of the 8 companies in the RevenueFromContractWithCustomerExcludingAssessedTax/USD/CY2024 frame has SIC code 6798 (REAL ESTATE INVESTMENT TRUSTS). The code of 1 of them is unknown here, and 2 have none at SEC. These other tags',
    );
    expect(bridge.registerDataframe).not.toHaveBeenCalled();
  });

  it('keeps the frame’s own no_data when there is no frame, reading no codes', async () => {
    api.tryGetFrames.mockResolvedValue(null);
    const error = wireError(await call({ sic: '3674' }));
    expect(error.message).toContain('No data for RevenueFromContract');
    expect(api.getFilerSicCodes).not.toHaveBeenCalled();
  });

  it('fails with SEC’s reason when the codes cannot be read, never as a part of the industry', async () => {
    api.getFilerSicCodes.mockRejectedValue(
      serviceUnavailable('SEC EDGAR answered HTTP 503.', { reason: 'sec_unavailable' }),
    );
    const error = wireError(await call({ sic: '3674' }));
    expect(error.data?.reason).toBe('sec_unavailable');
  });

  it('checks the industry’s own top ranks of annual net income against annual reports', async () => {
    api.tryGetFrames.mockImplementation(async (_taxonomy: string, tag: string) =>
      tag === 'NetIncomeLoss' ? frame(tag) : { ...frame(tag), data: [] },
    );
    const result = await call({ concept: 'net_income', sic: '3674', limit: 2 });
    expect(result.isError).toBeFalsy();
    expect(new Set(api.tryGetCompanyConcept.mock.calls.map(([cik]) => cik))).toEqual(
      new Set(['0000000003', '0000000006']),
    );
  });

  it('leaves the reads of net income under 60 s after a frame that took its time', async () => {
    vi.useFakeTimers();
    api.tryGetFrames.mockImplementation(async (_taxonomy: string, tag: string) => {
      vi.setSystemTime(Date.now() + 30_000);
      return frame(tag);
    });
    await call({ sic: '3674' });
    vi.useRealTimers();
    expect(api.getFilerSicCodes.mock.calls[0]?.[1]).toMatchObject({ within: 15_000 });
  });
});

describe('secedgar_fetch_frames — without sic', () => {
  it.each([[{}], [{ sic: '' }]])(
    'reads no codes and says nothing of industries (%j)',
    async (args) => {
      const result = await call(args);
      const out = bag(result.structuredContent);
      expect(api.getFilerSicCodes).not.toHaveBeenCalled();
      expect(out.total_companies).toBe(8);
      expect(out).not.toHaveProperty('sic');
      expect(out).not.toHaveProperty('sic_description');
      expect(out.caveats).toEqual([]);
      expect(allText(result)).not.toMatch(/SIC|Industry/);
      expect(bridge.registerDataframe.mock.calls[0]?.[1].queryParams).not.toHaveProperty('sic');
    },
  );
});

describe('secedgar_fetch_frames — joint periodic filings (#377)', () => {
  const child = {
    accn: '0000753308-26-000081',
    cik: 37634,
    end: '2025-12-31',
    entityName: 'NEXTERA ENERGY, INC.',
    loc: '',
    val: 212721000000,
  };
  const parent = {
    ...child,
    cik: 753308,
    entityName: 'NEXTERA ENERGY INC',
    accn: '0000753308-26-000031',
  };
  const assets = { concept: 'assets', period: 'CY2025' };

  it('matches a registry state tag and collapses multiple copies without an issuer row', async () => {
    const entergy = {
      ...child,
      accn: '0000065984-26-000325',
      cik: 7323,
      entityName: 'ENTERGY CORPORATION',
      val: 71890730000,
    };
    const data = [entergy, { ...entergy, cik: 66901 }];
    api.tryGetFrames.mockResolvedValue({ ...frame('Assets'), data, pts: 2 });
    const result = await call(assets);
    expect(result.structuredContent).toMatchObject({
      data: [{ cik: '0000065984', accession_number: entergy.accn }],
      total_companies: 1,
    });
  });

  it('uses the reporting CIK on both sides of an annual proxy check', async () => {
    const data = [{ ...parent, start: '2025-01-01' }];
    api.tryGetFrames.mockImplementation(async (_taxonomy: string, tag: string) => ({
      ...frame(tag),
      data: tag === 'NetIncomeLoss' ? data : [{ ...child, accn: parent.accn }],
      pts: 1,
    }));
    const result = await call({ concept: 'net_income', period: 'CY2025' });
    expect(records(bag(result.structuredContent).data)[0]?.cik).toBe('0000753308');
    expect(api.tryGetCompanyConcept).not.toHaveBeenCalled();
  });

  it('preserves distinct facts, different entities and unconfirmed filings', async () => {
    for (const other of [
      { ...child, val: 10 },
      { ...child, end: '2025-12-30' },
      { ...child, entityName: 'FLORIDA POWER & LIGHT CO' },
      { ...child, entityName: 'Unrelated' },
      { ...child, accn: '0000753308-19-999999' },
      { ...child, cik: 7 },
      { ...child, accn: '0001493152-26-032942', cik: 2096204 },
    ]) {
      api.tryGetFrames.mockResolvedValue({ ...frame('Assets'), data: [other, parent], pts: 2 });
      const result = await call(assets);
      expect(
        records(bag(result.structuredContent).data)
          .map(({ cik }) => cik)
          .sort(),
      ).toEqual([String(other.cik).padStart(10, '0'), '0000753308'].sort());
    }
  });

  it.each([
    [true, child.accn, 'FLORIDA POWER & LIGHT CO'],
    [true, child.accn, child.entityName],
    [false, child.accn, child.entityName],
    [false, '0000753308-99-000001', child.entityName],
  ])(
    'ranks one copy and keeps its own accession (stored %s, copy from %s named %s)',
    async (stored, accn, entityName) => {
      const data = [{ ...child, accn, entityName }, parent, entry(1, 2), entry(2, 1)];
      api.tryGetFrames.mockResolvedValue({
        ...frame('Assets'),
        holderFormsResolved: stored,
        data,
        pts: 4,
      });
      const result = await call({ ...assets, limit: 1 });
      expect(result.structuredContent).toMatchObject({
        data: [{ cik: '0000753308', ticker: 'T753308', accession_number: parent.accn, rank: 1 }],
        total_companies: 3,
        next_offset: 1,
        value_distribution: { median: 2 },
        dataset: { row_count: 3 },
      });
      expect(readCommonMark(allText(result))).toContain('NEXTERA ENERGY INC (T753308)');
      expect(allText(result)).not.toContain('0000037634');
      expect(bridge.registerDataframe.mock.calls[0]?.[1].rows.map(({ cik }) => cik)).toEqual([
        '0000753308',
        '0000000001',
        '0000000002',
      ]);
      const past = await call({ ...assets, offset: 3 });
      expect(bag(past.structuredContent).data).toEqual([]);
      expect(api.getFilerSicCodes).not.toHaveBeenCalled();
      expect(data).toHaveLength(4);
    },
  );

  it('assigns a sole consolidated row before the SIC lookup, keeping its accession', async () => {
    const data = [
      { ...child, end: '2026-09-30', val: 245052000000 },
      {
        ...child,
        cik: 17797,
        accn: '0001326160-26-000051',
        entityName: 'DUKE ENERGY CORPORATION',
        end: '2026-09-30',
        val: 203863000000,
      },
    ];
    api.tryGetFrames.mockResolvedValue({ ...frame('Assets'), data, pts: 2 });
    api.getFilerSicCodes.mockResolvedValue({
      codeOf: (cik: number) => ([753308, 1326160].includes(cik) ? '4911' : undefined),
      through: '2026-09-30',
    });
    const result = await call({ ...assets, sic: 4911, period: 'CY2026Q3I', sort: 'asc' });
    expect(result.structuredContent).toMatchObject({
      data: [
        { cik: '0001326160', ticker: 'T1326160', accession_number: '0001326160-26-000051' },
        { cik: '0000753308', ticker: 'T753308', accession_number: child.accn },
      ],
      total_companies: 2,
    });
    expect(allText(result)).toContain('CIK 0001326160');
    expect(allText(result)).toContain('CIK 0000753308');
  });
});

describe('SIC_CODES', () => {
  it('holds SEC’s 444 codes, each four digits with a title', () => {
    expect(SIC_CODES.size).toBe(444);
    for (const [code, title] of SIC_CODES) {
      expect(code).toMatch(/^\d{4}$/);
      expect(title).toMatch(/^[A-Z].{2,}$/);
    }
    expect(SIC_CODES.get('0100')).toBe('AGRICULTURAL PRODUCTION-CROPS');
    expect(SIC_CODES.get('9995')).toBe('NON-OPERATING ESTABLISHMENTS');
  });

  it('offers no code that shares fewer than two digits', () => {
    expect(similarSicCodes('0367')).toBeUndefined();
    expect(similarSicCodes('0150')?.prefix).toBe('01');
  });
});
