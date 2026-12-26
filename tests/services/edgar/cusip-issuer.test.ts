/**
 * @fileoverview Whose security a CUSIP read from the fails-to-deliver files is (#354, #356, #357):
 * how much evidence the 13D and 13G filings on it have to give before they name a company, and
 * what SEC's description settles without them. Rows and filings are SEC's own unless a case says
 * it is made up. The tool over the same filings is tested in `find-holders.cusip.test.ts`.
 * @module tests/services/edgar/cusip-issuer
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { findIssuerCusip } from '@/services/edgar/cusip-issuer.js';
import type { ListedCusips, ListedTicker, TickerHolder } from '@/services/edgar/issuer-cusip.js';
import type { EftsHit } from '@/services/edgar/types.js';

type Row = [adsh: string, filed: string, form: string, ciks: string[], names: string[]];

const RECORDED = JSON.parse(
  readFileSync(new URL('../../fixtures/ownership-schedules.json', import.meta.url), 'utf8'),
) as Record<string, Row[]>;

const hitsOf = (rows: readonly Row[]): EftsHit[] =>
  rows.map(([adsh, file_date, form, ciks, display_names]) => ({
    _id: `${adsh}:cover.htm`,
    _source: { adsh, ciks, display_names, file_date, form },
  }));

const recorded = async (cusip: string) => hitsOf(RECORDED[cusip] ?? []);

const holder = (cik: string, month: string, title: string): TickerHolder => ({
  cik,
  month,
  names: [title],
  title,
});

const listed = (
  ticker: string,
  cusip: string,
  description: string,
  settled: string,
  holders: readonly TickerHolder[] = [],
): ListedTicker => ({ holders, security: { cusip, description, settled }, ticker });

/** A typed ticker's row, for the company it resolved to. */
const typed = (company: ListedCusips['company'], row: ListedTicker): ListedCusips => ({
  company,
  earlier: [],
  others: [],
  own: row,
  typed: row,
});

/** The same row, for a name or CIK. */
const own = (company: ListedCusips['company'], row: ListedTicker): ListedCusips => ({
  company,
  earlier: [],
  others: [],
  own: row,
});

const ACTELIS = { cik: '0001141284', names: ['ACTELIS NETWORKS INC'] };
const ASNS = listed('ASNS', '042873109', 'ARSANIS INC COM USA', '2018-12-31');

/** `count` made-up filings about `issuer`, each by its own filer unless `filer` is given. */
const filings = (
  issuer: [cik: string, name: string],
  count: number,
  { filed = '2018-02-14', filer }: { filed?: string; filer?: string } = {},
): Row[] =>
  Array.from({ length: count }, (_, i) => {
    const by = filer ?? `000000090${i}`;
    return [
      `${issuer[0]}-18-${String(i).padStart(6, '0')}`,
      filed,
      'SC 13G',
      [issuer[0], by],
      [`${issuer[1]}  (CIK ${issuer[0]})`, `FILER ${by}  (CIK ${by})`],
    ];
  });

const issuerOf = async (rows: readonly Row[], query = typed(ACTELIS, ASNS)) => {
  const lookup = await findIssuerCusip(query, '2019-03-31', async () => hitsOf(rows));
  return lookup.kind === 'mapped' ? lookup.holder : lookup.miss;
};

describe('findIssuerCusip — how much evidence names another company', () => {
  const ARSANIS: [string, string] = ['0001501697', 'Arsanis, Inc.'];
  const OTHER: [string, string] = ['0000000007', 'Zyx Robotics Inc.'];

  it('takes two filers, whatever SEC’s description says', async () => {
    expect(await issuerOf(filings(OTHER, 2))).toEqual({
      kind: 'filed',
      issuer: { cik: OTHER[0], name: OTHER[1] },
    });
  });

  it('takes one filer’s two filings when SEC’s description names the company too', async () => {
    const filer = '0000000999';
    expect(await issuerOf(filings(ARSANIS, 2, { filer }))).toMatchObject({ kind: 'filed' });
    expect(await issuerOf(filings(OTHER, 2, { filer }))).toMatchObject({ kind: 'unknown' });
  });

  // Grupo Mexico shares a word with SEC's description, and the airport group's EDGAR name does not.
  it('never takes a filer for the issuer because the description opens with its name', async () => {
    const PAC = { cik: '0001347557', names: ['Pacific Airport Group'] };
    const row = listed('PAC', '400506101', 'GRUPO AEROPORTUARIO DEL PACIFI', '2024-06-28');
    const issuer = 'Pacific Airport Group  (PAC, GPAEF)  (CIK 0001347557)';
    const mexico = 'Grupo Mexico, S.A.B. de C.V.  (CIK 0001042701)';
    const ridge = 'BLUE RIDGE CAPITAL HOLDINGS LLC  (CIK 0001056258)';
    const rows: Row[] = [
      ['0000902664-07-002053', '2007-06-20', 'SC 13G/A', [PAC.cik, '0001056258'], [issuer, ridge]],
      ['0000950123-11-069067', '2011-07-28', 'SC 13D/A', [PAC.cik, '0001042701'], [issuer, mexico]],
      ['0001193125-16-445110', '2016-02-01', 'SC 13D/A', [PAC.cik, '0001042701'], [issuer, mexico]],
    ];
    expect(await issuerOf(rows, typed(PAC, row))).toMatchObject({ kind: 'company' });
  });

  it.each([ARSANIS, OTHER])('never takes one filing alone: %s, %s', async (cik, name) => {
    expect(await issuerOf(filings([cik, name], 1))).toEqual({ kind: 'unknown', holders: [] });
  });

  // TRXADE HEALTH's CUSIP has one filing, and SEC's ticker file listed MEDS for it to 2024-06.
  it('takes one filing about a company the ticker was listed for', async () => {
    const TRXADE = '0001382574';
    const row = listed('MEDS', '89846A207', 'TRXADE HEALTH INC COM PAR $0.0', '2024-06-28', [
      holder(TRXADE, '2024-06', 'TRxADE HEALTH, INC'),
    ]);
    const query = typed({ cik: '0000000008', names: ['DataMeds AI, Inc.'] }, row);
    expect(await issuerOf(filings([TRXADE, 'TRxADE HEALTH, INC'], 1), query)).toMatchObject({
      kind: 'filed',
      issuer: { cik: TRXADE },
    });
  });

  it('counts a filing once, however many of its documents match', async () => {
    const [filing] = filings(ARSANIS, 1) as [Row];
    expect(await issuerOf([filing, filing, filing])).toEqual({ kind: 'unknown', holders: [] });
  });

  // Fuller & Thaler's own filings on Investment Technology Group list it alone.
  it('passes over a filing that lists one party, which can be its filer', async () => {
    const alone = filings(['0001082327', 'FULLER & THALER ASSET MANAGEMENT'], 3).map(
      ([adsh, filed, form, ciks, names]): Row => [
        adsh,
        filed,
        form,
        ciks.slice(0, 1),
        names.slice(0, 1),
      ],
    );
    expect(await issuerOf(alone)).toEqual({ kind: 'unknown', holders: [] });
  });

  it('names the company as its newest filing by the end of the window does', async () => {
    const rows = [
      ...filings(['0000000007', 'Zyx Robotics Inc.'], 2, { filed: '2017-02-14' }),
      ...filings(['0000000007', 'Zyx Holdings Inc.'], 1, { filed: '2019-02-14' }),
      ...filings(['0000000007', 'Qrs Inc.'], 1, { filed: '2020-02-14' }),
    ].map((row, i): Row => [String(i), row[1], row[2], row[3], row[4]]);
    expect(await issuerOf(rows)).toMatchObject({ issuer: { name: 'Zyx Holdings Inc.' } });
  });
});

describe('findIssuerCusip — a CUSIP with filings about two companies', () => {
  const DISNEY_NOW = { cik: '0001744489', names: ['Walt Disney Co'] };
  const DISNEY_THEN = { cik: '0001001039', names: ['Walt Disney Co'] };
  const DIS = (settled: string) =>
    listed('DIS', '254687106', 'WALT DISNEY CO-DISNEY COMMON', settled, [
      holder(DISNEY_THEN.cik, '2019-07', 'Walt Disney Co'),
    ]);

  it.each([
    ['the ticker, before the second had filings', typed(DISNEY_NOW, DIS('2018-12-31')), 'filed'],
    ['the second one', own(DISNEY_NOW, DIS('2018-12-31')), 'company'],
    ['the first one', own(DISNEY_THEN, DIS('2018-12-31')), 'company'],
  ])('answers both real issuers: %s', async (_label, query, kind) => {
    const lookup = await findIssuerCusip(query, '2019-03-31', recorded);
    expect(lookup).toMatchObject({ kind: 'mapped', holder: { kind } });
  });

  it('keeps the ticker’s company once filings name it, though most name its predecessor', async () => {
    const query = typed(DISNEY_NOW, DIS('2022-06-30'));
    const lookup = await findIssuerCusip(query, '2022-09-30', recorded);
    expect(lookup).toMatchObject({ holder: { kind: 'company', filedAs: 'Walt Disney Co' } });
  });

  // Three filings on Blueport's 2025 offering give the CUSIP its ticker had under Bullpen.
  it('never keeps a company SEC’s description does not name', async () => {
    const BLUEPORT = { cik: '0002064177', names: ['Blueport Acquisition Ltd'] };
    const BPAC = listed('BPAC', 'G1792A100', 'BULLPEN PARLAY ACQUISITION CO', '2022-06-15');
    const issuer = { cik: '0001856724', name: 'Bullpen Parlay Acquisition Co' };
    expect(await findIssuerCusip(typed(BLUEPORT, BPAC), '2022-09-30', recorded)).toMatchObject({
      holder: { kind: 'filed', issuer },
    });
    expect(await findIssuerCusip(own(BLUEPORT, BPAC), '2022-09-30', recorded)).toMatchObject({
      kind: 'unmapped',
      miss: { reason: 'other_issuer', issuer },
    });
  });
});

describe('findIssuerCusip — no filing on the CUSIP', () => {
  const none = async () => [];
  const BNY = listed('BNY', '09248L106', 'BLACKROCK NEW YORK MUNICIPAL I', '2020-06-22', [
    holder('0001176197', '2020-05', 'BLACKROCK NEW YORK MUNICIPAL INCOME TRUST II'),
    holder('0001137390', '2026-01', 'BLACKROCK NEW YORK MUNICIPAL INCOME TRUST'),
  ]);
  const MELLON = { cik: '0001390777', names: ['Bank of New York Mellon Corp'] };

  it('names the described company listed under the ticker past the month', async () => {
    expect(await findIssuerCusip(typed(MELLON, BNY), '2020-09-30', none)).toMatchObject({
      kind: 'mapped',
      holder: { kind: 'listed', issuer: { cik: '0001137390' } },
      unchecked: false,
    });
    expect(await findIssuerCusip(own(MELLON, BNY), '2020-09-30', none)).toMatchObject({
      kind: 'unmapped',
      miss: { reason: 'other_holder', holder: { cik: '0001137390' }, ticker: 'BNY' },
    });
  });

  it.each([
    ['once had the ticker', [holder('0001618181', '2026-04', 'World Gold Trust')], 'unknown'],
    ['ever had the ticker but the fund', [], 'company'],
  ])(
    'credits a fund, which has no name to check, when no company %s',
    async (_label, held, kind) => {
      const row = listed('GLDW', '77926X494', 'ROUNDHILL ETF TR GOLD WEEKLYPA', '2026-03-31', held);
      const query = typed({ cik: '0001976517', names: [] }, row);
      expect(await findIssuerCusip(query, '2026-06-30', none)).toMatchObject({ holder: { kind } });
    },
  );

  it('is a miss for a name or CIK the description does not give', async () => {
    const lookup = await findIssuerCusip(own(ACTELIS, ASNS), '2019-03-31', none);
    expect(lookup).toEqual({
      kind: 'unmapped',
      miss: { reason: 'other_security', security: ASNS.security, ticker: 'ASNS' },
      others: [],
      unchecked: false,
    });
  });
});

describe('findIssuerCusip — the tickers a company had then (#356)', () => {
  const OVERSTOCK = { cik: '0001130713', names: ['NEIGHBORHOOD INTELLIGENCE, INC.'] };
  const OSTK = listed('OSTK', '690370101', 'OVERSTOCK COM INC DEL', '2022-06-28');
  const BBBY = listed('BBBY', '075896100', 'BED BATH & BEYOND INC', '2022-06-30');
  const NOT_LISTED = { reason: 'not_listed', filesRead: 2, ticker: 'NXH' } as const;
  const query = { company: OVERSTOCK, others: [], own: NOT_LISTED };

  it('takes the one filings name the company on', async () => {
    const read = vi.fn(recorded);
    const lookup = await findIssuerCusip({ ...query, earlier: [BBBY, OSTK] }, '2022-09-30', read);
    expect(lookup).toMatchObject({ kind: 'mapped', earlier: true, ticker: 'OSTK' });
    expect(read.mock.calls).toEqual([['075896100'], ['690370101']]);
  });

  it('memoizes schedule lookups per CUSIP when two earlier tickers share a CUSIP in one month', async () => {
    const OSTK_ALT = listed('OSTKA', '690370101', 'OVERSTOCK COM INC DEL NEW', '2022-06-29');
    const read = vi.fn(recorded);
    const lookup = await findIssuerCusip(
      { ...query, earlier: [OSTK, OSTK_ALT] },
      '2022-09-30',
      read,
    );
    expect(lookup).toMatchObject({
      kind: 'mapped',
      earlier: true,
      security: { cusip: '690370101' },
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls).toEqual([['690370101']]);
  });

  it('takes the one with the most filings of two share classes', async () => {
    const LBRDA = listed('LBRDA', '530307107', 'LIBERTY BROADBAND CORP COM SER', '2022-06-30');
    const LBRDK = listed('LBRDK', '530307305', 'LIBERTY BROADBAND CORP COM SER', '2022-06-30');
    const company = { cik: '0001611983', names: ['Liberty Broadband Corp'] };
    const lookup = await findIssuerCusip(
      { ...query, company, earlier: [LBRDA, LBRDK] },
      '2022-09-30',
      async (cusip) =>
        hitsOf(filings([company.cik, 'Liberty Broadband Corp'], cusip === '530307305' ? 3 : 2)),
    );
    expect(lookup).toMatchObject({ kind: 'mapped', ticker: 'LBRDK' });
  });

  it('is unconfirmed, though the description names the company, when no filing does', async () => {
    const IPAS = listed('IPAS', '46261V306', 'IPASS INC', '2018-12-26');
    const company = { cik: '0001053374', names: ['IPASS INC'] };
    expect(
      await findIssuerCusip({ ...query, company, earlier: [IPAS] }, '2019-03-31', recorded),
    ).toMatchObject({ kind: 'unmapped', miss: { reason: 'unconfirmed', ticker: 'IPAS' } });
  });

  it('preserves own miss when earlier candidate schedules actively identify another issuer (#356)', async () => {
    // BBBY in 2022-Q2 belongs to Bed Bath & Beyond (0000886158), not Overstock (0001130713).
    const lookup = await findIssuerCusip({ ...query, earlier: [BBBY] }, '2022-09-30', recorded);
    expect(lookup).toEqual({
      kind: 'unmapped',
      miss: NOT_LISTED,
      others: [],
      unchecked: false,
    });
  });

  it('preserves own miss when earlier candidate description names another holder without schedules (#356)', async () => {
    const ownRow = listed('NXH', '111111111', 'UNRELATED ETF TR', '2022-06-30');
    const bbbyWithHolder = listed('BBBY', '075896100', 'BED BATH & BEYOND INC', '2022-06-30', [
      holder('0000886158', '2023-05', 'BED BATH & BEYOND INC'),
    ]);
    const lookup = await findIssuerCusip(
      { company: OVERSTOCK, others: [], own: ownRow, earlier: [bbbyWithHolder] },
      '2022-09-30',
      async () => [],
    );
    expect(lookup).toEqual({
      kind: 'unmapped',
      miss: { reason: 'other_security', security: ownRow.security, ticker: 'NXH' },
      others: [],
      unchecked: false,
    });
  });
});

describe('findIssuerCusip — a failed search', () => {
  it('decides by the ticker file and description, and says it was not checked', async () => {
    const failed = async () => undefined;
    const TWITTER = { cik: '0001418091', names: ['TWITTER, INC.'] };
    const TWTR = listed('TWTR', '90184L102', 'TWITTER INC COM STK (DE)', '2022-03-30');
    expect(await findIssuerCusip(typed(TWITTER, TWTR), '2022-06-30', failed)).toMatchObject({
      holder: { kind: 'company' },
      unchecked: true,
    });
    expect(await findIssuerCusip(own(ACTELIS, ASNS), '2019-03-31', failed)).toMatchObject({
      miss: { reason: 'other_security' },
      unchecked: true,
    });
  });

  it('passes the reader’s own rejection on, which is the caller’s cancel', async () => {
    const cancelled = findIssuerCusip(typed(ACTELIS, ASNS), '2019-03-31', async () => {
      throw new DOMException('cancelled', 'AbortError');
    });
    await expect(cancelled).rejects.toThrow('cancelled');
  });
});
