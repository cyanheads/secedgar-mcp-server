/**
 * @fileoverview The ticker of each position the holdings tools return (#373): what the notice says
 * of the ones without, tabled at `readTickers`, and the wiring in both tools, inline, in the
 * staged rows, and in `content[]`. The service is a stub; its own reads are covered in
 * `edgar-api-service.cusip-tickers.test.ts`.
 * @module tests/mcp-server/tools/position-tickers
 */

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

import { getFundHoldingsTool } from '@/mcp-server/tools/definitions/get-fund-holdings.tool.js';
import { getInstitutionalHoldingsTool } from '@/mcp-server/tools/definitions/get-institutional-holdings.tool.js';
import { readTickers } from '@/mcp-server/tools/position-tickers.js';
import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import type { SecurityIds } from '@/services/edgar/cusip-tickers.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import type { FailsFileState } from '@/services/edgar/fails-to-deliver.js';
import { allText, bag, records } from '../../support/assertions.js';
import { readCommonMark } from '../../support/commonmark.js';
import { tickersFrom } from '../../support/cusip-tickers.js';

const TICKERS: Record<string, string> = { '037833100': 'AAPL', '084670702': 'BRK-B' };
const known = ({ cusip }: SecurityIds) => (cusip === undefined ? undefined : TICKERS[cusip]);

const api = {
  fetchArchivePage: vi.fn(),
  getCusipTickers: vi.fn(),
  getFundSeriesFilings: vi.fn(),
  getSubmissions: vi.fn(),
  listFundSeries: vi.fn(),
  resolveCik: vi.fn(),
  searchFilings: vi.fn(),
  tryGetFilingDocument: vi.fn(),
  tryGetFilingIndex: vi.fn(),
};
const bridge = {
  registerDataframe: vi.fn(async (_ctx: unknown, opts: { rows: Record<string, unknown>[] }) => ({
    columnSchema: [],
    expiresAt: '2026-12-31T00:00:00.000Z',
    rowCount: opts.rows.length,
    tableName: 'df_TEST0_TEST1',
  })),
};
const stagedRows = () => bridge.registerDataframe.mock.calls[0]?.[1].rows ?? [];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEdgarApiService).mockReturnValue(api as never);
  vi.mocked(getCanvasBridge).mockReturnValue(bridge as never);
  api.getCusipTickers.mockResolvedValue(tickersFrom(known));
});

describe('readTickers — the notice', () => {
  const FILES =
    "SEC's fails-to-deliver files for 2024-10 to 2024-12, which pair CUSIPs with symbols";
  const AAPL = { cusip: '037833100' };
  const BOND = { cusip: '912828YK0' };

  const noticeFor = async (rows: SecurityIds[], ...states: FailsFileState[]) => {
    api.getCusipTickers.mockResolvedValue(tickersFrom(known, ...states));
    const read = readTickers(
      api as never,
      '2024-12-31',
      new CallScope(new AbortController().signal),
    );
    return (await read.applyTo(rows, 'positions')).notice;
  };

  it.each<[string, SecurityIds[], FailsFileState[], string | undefined]>([
    ['every row has one', [AAPL, AAPL], [], undefined],
    ['every row has one, though a file failed', [AAPL], ['unread'], undefined],
    ['there are no rows', [], ['unread'], undefined],
    [
      'the files list none for some',
      [AAPL, BOND, {}],
      [],
      `2 of the 3 positions have no ticker: ${FILES}, give none for them.`,
    ],
    [
      'the files list none for one',
      [AAPL, BOND],
      [],
      `1 of the 2 positions has no ticker: ${FILES}, give none for it.`,
    ],
    [
      'the files list none for any',
      [BOND, BOND],
      [],
      `2 of the 2 positions have no ticker: ${FILES}, give none for them.`,
    ],
    [
      'one file failed',
      [AAPL, BOND],
      ['unread', 'read'],
      `1 of the 2 positions has no ticker: ${FILES}, give none for it. More may have one, because the file for the first half of 2024-12 could not be read; repeat the call in a minute to try again.`,
    ],
    [
      'one failed, one was not found, and one is not out',
      [AAPL, BOND],
      ['unread', 'unfound', 'absent'],
      `1 of the 2 positions has no ticker: ${FILES}, give none for it. More may have one, because the files for the second half of 2024-11 and the first half of 2024-12 could not be read; repeat the call in a minute to try again. SEC has not posted the file for the second half of 2024-12 yet, so more may have one later.`,
    ],
    [
      'a month is not out',
      [BOND],
      ['absent', 'absent'],
      `1 of the 1 positions has no ticker: ${FILES}, give none for it. SEC has not posted the files for the first half of 2024-12 and the second half of 2024-12 yet, so more may have one later.`,
    ],
    [
      'no file could be read',
      [AAPL, BOND].map(({ cusip }) => ({ cusip: `${cusip}X` })),
      Array<FailsFileState>(6).fill('unread'),
      `No ticker is given for any of the 2 positions, because ${FILES}, could not be read. Repeat the call in a minute to try again.`,
    ],
  ])('when %s', async (_label, rows, states, notice) => {
    expect(await noticeFor(rows, ...states)).toBe(notice);
  });

  it('says so for a report that states no period, reading nothing', async () => {
    const read = readTickers(api as never, undefined, new CallScope(new AbortController().signal));
    expect(await read.applyTo([AAPL], 'rows')).toEqual({
      notice:
        'No ticker is given for any of the 1 rows, because the report states no period to look them up for.',
      rows: [AAPL],
    });
    expect(api.getCusipTickers).not.toHaveBeenCalled();
  });

  it('rejects with the caller’s cancel, and leaves no rejection unheard when nobody asks', async () => {
    const unheard = vi.fn();
    process.on('unhandledRejection', unheard);
    api.getCusipTickers.mockRejectedValue(new Error('client cancelled'));
    const scope = new CallScope(new AbortController().signal);
    readTickers(api as never, '2024-12-31', scope);
    await new Promise((resolve) => setImmediate(resolve));
    expect(unheard).not.toHaveBeenCalled();
    process.off('unhandledRejection', unheard);
    await expect(
      readTickers(api as never, '2024-12-31', scope).applyTo([AAPL], 'positions'),
    ).rejects.toThrow('client cancelled');
  });
});

describe('secedgar_get_institutional_holdings — ticker', () => {
  const CIK = '0001067983';
  const ACCESSION = { '2024-12-31': '0000000001-25-000004', '2024-09-30': '0000000001-24-000003' };
  const line = (issuer: string, cusip: string, value: number, putCall?: string) =>
    `<infoTable><nameOfIssuer>${issuer}</nameOfIssuer><titleOfClass>COM</titleOfClass><cusip>${cusip}</cusip><value>${value}</value><shrsOrPrnAmt><sshPrnamt>10</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt>${putCall ? `<putCall>${putCall}</putCall>` : ''}</infoTable>`;
  const tables: Record<string, string[]> = {};

  beforeEach(() => {
    tables[ACCESSION['2024-12-31']] = [
      line('APPLE INC', '037833100', 300),
      line('APPLE INC', '037833100', 200, 'Put'),
      line('SPDR S&amp;P 500 ETF TR', '78462F903', 100, 'Call'),
    ];
    tables[ACCESSION['2024-09-30']] = [
      line('APPLE INC', '037833100', 290),
      line('BERKSHIRE HATHAWAY INC DEL', '084670702', 90),
      line('GONE INC', '999999999', 10),
    ];
    api.resolveCik.mockResolvedValue({ cik: CIK, name: 'Manager', ticker: 'BRK-B' });
    const periods = ['2024-12-31', '2024-09-30'] as const;
    api.getSubmissions.mockResolvedValue({
      cik: CIK,
      exchanges: [],
      filings: {
        files: [],
        recent: {
          accessionNumber: periods.map((period) => ACCESSION[period]),
          filingDate: ['2025-02-14', '2024-11-14'],
          form: ['13F-HR', '13F-HR'],
          primaryDocDescription: ['', ''],
          primaryDocument: ['primary_doc.xml', 'primary_doc.xml'],
          reportDate: [...periods],
        },
      },
      name: 'Manager',
      tickers: [],
    });
    api.tryGetFilingIndex.mockResolvedValue({
      directory: { item: [{ name: 'primary_doc.xml' }, { name: 'infotable.xml' }], name: '' },
    });
    api.tryGetFilingDocument.mockImplementation(
      async (_cik: string, accession: string, document: string) =>
        document === 'infotable.xml'
          ? `<informationTable>${tables[accession]?.join('')}</informationTable>`
          : `<edgarSubmission><filingManager><name>Manager</name></filingManager><periodOfReport>${accession === ACCESSION['2024-12-31'] ? '12-31-2024' : '09-30-2024'}</periodOfReport></edgarSubmission>`,
    );
  });

  const call = (args: Record<string, unknown> = {}) =>
    runToolContract(getInstitutionalHoldingsTool, { company: CIK, quarter: '2024-Q4', ...args });

  it('gives each position its ticker inline, staged, and in content[], a put included', async () => {
    const result = await call();
    expect(result.isError).toBeFalsy();
    const out = bag(result.structuredContent);
    expect(records(out.holdings).map((row) => [row.cusip, row.put_call, row.ticker])).toEqual([
      ['037833100', undefined, 'AAPL'],
      ['037833100', 'Put', 'AAPL'],
      ['78462F903', 'Call', undefined],
    ]);
    expect(stagedRows().map(({ ticker }) => ticker)).toEqual(['AAPL', 'AAPL', null]);
    const columns = Object.keys(stagedRows()[0] ?? {});
    expect(columns[columns.indexOf('cusip') + 1]).toBe('ticker');
    const text = readCommonMark(allText(result));
    expect(text).toContain('⟨strong⟩APPLE INC⟨/strong⟩ (COM) CUSIP 037833100 ticker AAPL [Put]');
    expect(text).toContain('(COM) CUSIP 78462F903 [Call]');
    expect(String(out.notice)).toContain('1 of the 3 positions has no ticker:');
    expect(text).toContain('1 of the 3 positions has no ticker:');
    expect(api.getCusipTickers.mock.calls.map(([date]) => date)).toEqual(['2024-12-31']);
  });

  it('names an exited position by the compared quarter’s files', async () => {
    api.getCusipTickers.mockImplementation(async (date: string) =>
      tickersFrom((ids) => known(ids) && `${known(ids)}@${date}`),
    );
    const result = await call({ compare_to: '2024-Q3' });
    const out = bag(result.structuredContent);
    expect(records(out.holdings)[0]?.ticker).toBe('AAPL@2024-12-31');
    expect(records(out.exited_positions).map((row) => row.ticker)).toEqual([
      'BRK-B@2024-09-30',
      undefined,
    ]);
    expect(readCommonMark(allText(result))).toContain('CUSIP 084670702 ticker BRK-B@2024-09-30');
    expect(
      stagedRows()
        .filter(({ status }) => status === 'exited')
        .map(({ ticker }) => ticker),
    ).toEqual(['BRK-B@2024-09-30', null]);
    expect(String(out.notice)).toContain('1 of the 3 positions has no ticker:');
    expect(String(out.notice)).toContain('1 of the 2 exited positions has no ticker:');
  });

  it('asks for no compared quarter’s files when that quarter cannot be read', async () => {
    tables[ACCESSION['2024-09-30']] = [];
    api.tryGetFilingIndex.mockImplementation(async (_cik: string, accession: string) =>
      accession === ACCESSION['2024-09-30']
        ? null
        : { directory: { item: [{ name: 'infotable.xml' }], name: '' } },
    );
    const result = await call({ compare_to: '2024-Q3' });
    expect(result.isError).toBeFalsy();
    expect(api.getCusipTickers).toHaveBeenCalledTimes(1);
  });

  it('counts raw rows as rows with consolidate off', async () => {
    const result = await call({ consolidate: false });
    expect(String(bag(result.structuredContent).notice)).toContain(
      '1 of the 3 rows has no ticker:',
    );
  });

  it('returns the same holdings with no ticker when no file can be read', async () => {
    const tickered = bag((await call()).structuredContent);
    api.getCusipTickers.mockResolvedValue(
      tickersFrom(() => undefined, ...Array<FailsFileState>(6).fill('unread')),
    );
    const result = await call();
    const out = bag(result.structuredContent);
    expect(records(out.holdings)).toEqual(
      records(tickered.holdings).map(({ ticker: _ticker, ...row }) => row),
    );
    expect(String(out.notice)).toContain('No ticker is given for any of the 3 positions, because');
  });

  it('ends with the caller’s cancel while the files are waited for', async () => {
    const controller = new AbortController();
    api.getCusipTickers.mockImplementation(async (_date: string, { signal }: CallScope) => {
      controller.abort(new Error('client cancelled'));
      throw signal.reason;
    });
    const result = await runToolContract(
      getInstitutionalHoldingsTool,
      { company: CIK, quarter: '2024-Q4' },
      { context: { signal: controller.signal } },
    );
    expect(result.isError).toBe(true);
    expect(allText(result)).toContain('client cancelled');
  });
});

describe('secedgar_get_fund_holdings — ticker', () => {
  const holding = (name: string, ids: string, value: number) =>
    `<invstOrSec><name>${name}</name>${ids}<balance>1</balance><units>NS</units><valUSD>${value}</valUSD><pctVal>${value}</pctVal></invstOrSec>`;
  const serve = (reportDate: string, ...holdings: string[]) => {
    api.tryGetFilingDocument.mockResolvedValue(
      `<edgarSubmission><formData><genInfo><seriesId>S000002839</seriesId><seriesName>FUND</seriesName><repPdDate>2024-12-31</repPdDate></genInfo><invstOrSecs>${holdings.join('')}</invstOrSecs></formData></edgarSubmission>`,
    );
    api.getSubmissions.mockResolvedValue({
      filings: {
        recent: {
          accessionNumber: ['0000036405-25-000325'],
          filingDate: ['2025-02-28'],
          form: ['NPORT-P'],
          primaryDocDescription: [''],
          primaryDocument: ['primary_doc.xml'],
          reportDate: [reportDate],
        },
      },
      name: 'TRUST',
    });
  };

  beforeEach(() => {
    api.resolveCik.mockResolvedValue({
      cik: '0000036405',
      seriesId: 'S000002839',
      ticker: 'VOO',
    });
    api.getFundSeriesFilings.mockResolvedValue({
      filings: [
        { accessionNumber: '0000036405-25-000325', filingDate: '2025-02-28', form: 'NPORT-P' },
      ],
      registrantCik: '0000036405',
      registrantName: 'TRUST',
    });
    api.searchFilings.mockResolvedValue({ hits: { hits: [] } });
    api.getCusipTickers.mockResolvedValue(
      tickersFrom((ids) => known(ids) ?? (ids.isin === 'US05965X1090' ? 'BSAC' : undefined)),
    );
  });

  const HOLDINGS = [
    holding('Apple Inc', '<cusip>037833100</cusip>', 3),
    holding(
      'Banco Santander Chile',
      '<cusip>N/A</cusip><identifiers><isin value="US05965X1090"/></identifiers>',
      2,
    ),
    holding('Treasury', '<cusip>912828YK0</cusip>', 1),
  ];

  it('gives each position its ticker inline, staged, and in content[], by its ISIN if need be', async () => {
    serve('2024-12-31', ...HOLDINGS);
    const result = await runToolContract(getFundHoldingsTool, { fund: 'VOO' });
    expect(result.isError).toBeFalsy();
    const out = bag(result.structuredContent);
    expect(records(out.holdings).map(({ ticker }) => ticker)).toEqual(['AAPL', 'BSAC', undefined]);
    expect(stagedRows().map(({ ticker }) => ticker)).toEqual(['AAPL', 'BSAC', null]);
    const columns = Object.keys(stagedRows()[0] ?? {});
    expect(columns[columns.indexOf('cusip') + 1]).toBe('ticker');
    const text = readCommonMark(allText(result));
    expect(text).toContain('⟨strong⟩Apple Inc⟨/strong⟩ — CUSIP 037833100 ticker AAPL');
    expect(text).toContain('Banco Santander Chile⟨/strong⟩ — ticker BSAC ISIN US05965X1090');
    expect(String(out.notice)).toContain('1 of the 3 positions has no ticker:');
    expect(api.getCusipTickers.mock.calls.map(([date]) => date)).toEqual(['2024-12-31']);
  });

  it('keeps the count on a page cut by limit, and on one past the end', async () => {
    serve('2024-12-31', ...HOLDINGS);
    for (const args of [{ limit: 1 }, { offset: 10 }]) {
      const result = await runToolContract(getFundHoldingsTool, { fund: 'VOO', ...args });
      expect(readCommonMark(allText(result))).toContain('1 of the 3 positions has no ticker:');
    }
  });

  it('dates the files by the report itself when nothing else has dated it', async () => {
    serve('', ...HOLDINGS);
    await runToolContract(getFundHoldingsTool, { fund: 'VOO' });
    expect(api.getCusipTickers.mock.calls.map(([date]) => date)).toEqual(['2024-12-31']);
  });

  it('says nothing of tickers for a report with no positions', async () => {
    serve('2024-12-31');
    const result = await runToolContract(getFundHoldingsTool, { fund: 'VOO' });
    expect(result.isError).toBeFalsy();
    expect(allText(result)).not.toContain('ticker');
  });
});
