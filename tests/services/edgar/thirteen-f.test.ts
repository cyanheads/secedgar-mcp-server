/**
 * @fileoverview The rules a 13F's figures are read by: which filings give their values in
 * thousands of dollars, and which NEW HOLDINGS amendments repeat the holdings they amend. The
 * rows are SEC's, from the 13F data sets, except where a case needs one side of a threshold.
 * @module tests/services/edgar/thirteen-f
 */

import { describe, expect, it } from 'vitest';
import type { HoldingRow } from '@/services/edgar/ownership-parser.js';
import {
  type CompositionStep,
  composeHoldings,
  type FiledTable,
  filedInThousands,
  filedSharePrice,
  repeatsTable,
  toHoldingRows,
  totalValue,
} from '@/services/edgar/thirteen-f.js';

/** One information table row: CUSIP, value as filed, shares, and anything out of the ordinary. */
const row = (
  cusip: string,
  value: number | undefined,
  shares: number | undefined,
  rest: Partial<HoldingRow> = {},
): HoldingRow => ({
  cusip,
  investment_discretion: 'SOLE',
  issuer_name: `ISSUER ${cusip}`,
  put_call: undefined,
  shares_or_principal_amount: shares,
  shares_or_principal_type: 'SH',
  title_of_class: 'COM',
  value_reported: value,
  ...rest,
});

/** T. Rowe Price, 2026-Q3 (0000080255-26-000736): the first rows of a $993.7 billion portfolio. */
const T_ROWE = [
  row('156431108', 29, 800),
  row('156431108', 3067, 85_239),
  row('156492100', 82, 77_933),
  row('156504300', 2139, 35_487),
  row('156727109', 1211, 154_585),
  row('156944100', 213_044, 3_005_268),
  row('157085101', 394, 165_533),
  row('67066G104', 76_183_696, 333_583_045),
  row('67066G104', 8_187_080, 35_848_498),
];

/** BIOS Capital Management, 2026-Q3 (0001813845-26-000009), whole: penny stocks filed in dollars. */
const BIOS_CAPITAL = [
  row('005083100', 1_135_567, 1_455_855),
  row('005083100', 6_703_430, 8_594_141),
  row('00887A204', 984_096, 1_224_000),
  row('00887A204', 1_413_734, 1_758_375),
  row('19243B102', 5_279_909, 5_499_905),
  row('19243B102', 480_091, 500_095),
  row('45674E208', 107_673, 80_957),
  row('51654W101', 238_254, 235_895),
  row('67577R102', 17_827_796, 3_683_429),
];

/** Clear Street Derivatives, 2025-Q2 (0001708828-25-000029), cut to nine rows: warrants filed in dollars. */
const CLEAR_STREET = [
  row('02369M110', 473, 21_500, { title_of_class: '*W EXP 05/28/202' }),
  row('06682J118', 457, 18_353, { title_of_class: '*W EXP 12/14/202' }),
  row('092915115', 206_699, 537_998, { title_of_class: '*W EXP 01/13/203' }),
  row('171756117', 11_815, 149_555, { title_of_class: '*W EXP 12/31/202' }),
  row('20460L112', 117_836, 362_014, { title_of_class: '*W EXP 07/31/202' }),
  row('23248B117', 74_275, 999_669, { title_of_class: '*W EXP 99/99/999' }),
  row('243733409', 3415, 597, { title_of_class: 'COM CL A' }),
  row('55445L100', 7_444_614, 515_555, { title_of_class: 'COM UNIT LTD PAR' }),
  row('G07041109', 32_929, 43_905, { title_of_class: 'SHS' }),
];

/** AIG, 2015-Q4 (0000950123-16-014138): the first rows of a $24.3 billion portfolio, in whole dollars. */
const AIG = [
  row('004006508', 130_000, 5850),
  row('00404A109', 80_000, 1284),
  row('004225108', 1_664_000, 46_681),
  row('004225108', 13_000, 357),
  row('004239109', 1_643_000, 49_561),
  row('00430H102', 271_000, 12_600),
];

/** Immersion Capital, 2015-Q4 (0001636441-16-000003), whole: Berkshire's class A among five rows in thousands. */
const IMMERSION = [
  row('023135106', 159_683, 236_256),
  row('084670108', 3956, 20, { title_of_class: 'CL A' }),
  row('084670702', 6840, 51_800, { title_of_class: 'CL B NEW' }),
  row('400110102', 46_795, 1_933_664),
  row('92343E102', 25_083, 287_118),
];

/**
 * Optiver US, 2019-Q1 (0001716559-19-000002), cut to seven rows in thousands. It counts options in
 * contracts and leaves the put/call column empty.
 */
const OPTIVER = [
  row('78463V907', 652_635, 53_487, { title_of_class: 'CALL' }),
  row('78463V957', 638_810, 52_354, { title_of_class: 'PUT' }),
  row('464287905', 223_719, 14_609, { title_of_class: 'CALL' }),
  row('46428Q109', 18_720, 1_320_264, { title_of_class: 'ISHARES' }),
  row('46428Q909', 12_139, 8561, { title_of_class: 'CALL' }),
  row('78462F103', 153_175, 541_657, { title_of_class: 'TR UNIT' }),
  row('78462F953', 14_857_521, 525_390, { title_of_class: 'PUT' }),
];

const unitOf = (rows: HoldingRow[], filed = '2026-11-16') => toHoldingRows(rows, 'acc', filed);

describe('what unit a filing’s values are in', () => {
  it('reads a filing priced in cents as thousands, and says at what median price', () => {
    const { rows, thousandsPrice } = unitOf(T_ROWE);
    expect(rows.at(-1)?.market_value_usd).toBe(8_187_080_000);
    expect(totalValue(rows.filter((r) => r.cusip === '67066G104'))).toBe(84_370_776_000);
    // Century Aluminum, 3,067 for 85,239 shares, is the fifth of the nine prices.
    expect(thousandsPrice).toBeCloseTo(0.036, 3);
  });

  it.each([
    ['a penny-stock portfolio', BIOS_CAPITAL],
    ['a book of warrants', CLEAR_STREET],
    ['no rows', []],
  ])('leaves %s filed in dollars as it is', (_what, filed) => {
    const { rows, thousandsPrice } = unitOf(filed);
    expect(rows.map((r) => r.market_value_usd)).toEqual(filed.map((r) => r.value_reported));
    expect(thousandsPrice).toBeUndefined();
  });

  it('scales every filing before 2023-01-03 without a price to go by, and says nothing of it', () => {
    expect(unitOf(BIOS_CAPITAL, '2023-01-02')).toMatchObject({
      rows: [{ market_value_usd: 1_135_567_000 }, ...Array(8).fill({})],
    });
    expect(unitOf(BIOS_CAPITAL, '2023-01-02').thousandsPrice).toBeUndefined();
    expect(unitOf(BIOS_CAPITAL, '2023-01-03').rows[0]?.market_value_usd).toBe(1_135_567);
    expect(filedInThousands([], '2022-11-14')).toBe(true);
  });

  it('leaves a filing from before 2023 that prices its shares in dollars as it is, and says at what median', () => {
    const { rows, thousandsPrice, dollarsPrice } = unitOf(AIG, '2016-02-11');
    expect(totalValue(rows)).toBe(3_801_000);
    expect(thousandsPrice).toBeUndefined();
    // Acadia Realty, 1,643,000 for 49,561 shares, is the third of the six prices.
    expect(dollarsPrice).toBeCloseTo(33.15, 2);
    // The same rows since 2023 are only what the form asks for.
    expect(unitOf(AIG)).toMatchObject({ rows: { length: 6 } });
    expect(unitOf(AIG).dollarsPrice).toBeUndefined();
  });

  it.each([
    ['one of whose shares costs $197,800', IMMERSION, 242_357_000],
    ['whose options look like shares at $1,200 to $28,300', OPTIVER, 16_556_719_000],
  ])('scales a filing from before 2023 %s', (_what, filed, total) => {
    const { rows, dollarsPrice } = unitOf(filed, '2019-05-13');
    expect(totalValue(rows)).toBe(total);
    expect(dollarsPrice).toBeUndefined();
  });

  it.each([
    ['five prices with a median at the limit', [0.4, 0.9, 3, 21, 40], false],
    ['a median under it', [0.4, 0.9, 2.99, 21, 40], true],
    ['four prices, too few to tell', [20, 30, 40, 50], true],
    ['two of five shares at over $3,000', [0.1, 0.1, 0.1, 5.2, 306], true],
  ])('before 2023, %s: %j → %s', (_what, prices, thousands) => {
    expect(filedInThousands(prices, '2022-11-14')).toBe(thousands);
    expect(filedInThousands([...prices].reverse(), '2022-11-14')).toBe(thousands);
  });

  it.each([
    ['five prices under both limits', [0.1, 0.2, 0.74, 1, 1.49], true],
    ['four prices, too few to tell', [0.1, 0.1, 0.1, 0.1], false],
    ['a median at the limit', [0.1, 0.2, 0.75, 1, 1.49], false],
    ['a 90th percentile at the limit', [0.1, 0.2, 0.3, 1, 1.5], false],
    ['one dear share in ten', [...Array(9).fill(0.2), 700], true],
    ['two dear shares in ten', [...Array(8).fill(0.2), 700, 700], false],
  ])('%s: %j → %s', (_what, prices, thousands) => {
    expect(filedInThousands(prices, '2026-11-16')).toBe(thousands);
    expect(filedInThousands([...prices].reverse(), '2026-11-16')).toBe(thousands);
  });

  it.each<[string, number[], string, boolean, boolean]>([
    ['cents, amending thousands', [0.0145], '2026-09-29', true, true],
    // Troy Asset Management's two later amendments of its 2024-Q2 table: Alcon and CN Rail in dollars.
    ['dollars, amending thousands', [89.25], '2025-09-10', true, false],
    ['a penny stock, amending dollars', [0.0145], '2026-09-29', false, false],
    ['no price, amending thousands', [], '2026-09-29', true, false],
    ['five prices in dollars, amending thousands', [20, 30, 40, 50, 60], '2026-09-29', true, false],
    ['dollars before 2023, amending dollars', [203], '2019-02-19', false, false],
    ['cents before 2023, amending dollars', [0.203], '2019-02-19', false, true],
    ['no price before 2023, amending dollars', [], '2019-02-19', false, true],
    ['dollars before 2023, amending thousands', [203], '2019-02-19', true, true],
  ])('reads %s: %j filed %s', (_what, prices, filed, amendsThousands, thousands) => {
    expect(filedInThousands(prices, filed, amendsThousands)).toBe(thousands);
  });

  it.each<[string, Partial<HoldingRow>, number | undefined]>([
    ['a share', {}, 0.5],
    ['a put', { put_call: 'Put' }, undefined],
    ['principal', { shares_or_principal_type: 'PRN' }, undefined],
    ['no value', { value_reported: undefined }, undefined],
    ['a zero value', { value_reported: 0 }, undefined],
    ['no shares', { shares_or_principal_amount: 0 }, undefined],
    ['a listed warrant', { title_of_class: '*W EXP 07/31/202' }, undefined],
    ['a warrant in words', { title_of_class: 'Warrants' }, undefined],
    ['a right', { title_of_class: 'RIGHT 99/99/9999' }, undefined],
    ['an option named only by its class', { title_of_class: 'CALL' }, undefined],
    ['options named only by their class', { title_of_class: 'Puts' }, undefined],
    ['a fund that sells calls', { title_of_class: 'COVERED CALL ETF' }, 0.5],
    ['a class that only starts like one', { title_of_class: 'WORLD ETF' }, 0.5],
    ['no class', { title_of_class: undefined }, 0.5],
  ])('prices %s', (_what, rest, price) => {
    expect(filedSharePrice({ ...row('A', 50, 100), ...rest })).toBe(price);
  });
});

describe('repeatsTable', () => {
  it.each([
    [{ composedPositions: 178, sharedPositions: 178, sameTotalValue: false }, true],
    [{ composedPositions: 4, sharedPositions: 2, sameTotalValue: false }, true],
    [{ composedPositions: 5, sharedPositions: 2, sameTotalValue: false }, false],
    [{ composedPositions: 159, sharedPositions: 62, sameTotalValue: true }, true],
    [{ composedPositions: 159, sharedPositions: 62, sameTotalValue: false }, false],
    [{ composedPositions: 0, sharedPositions: 0, sameTotalValue: true }, false],
  ])('%j → %s', (table, repeats) => {
    expect(repeatsTable(table)).toBe(repeats);
  });
});

describe('composeHoldings', () => {
  /** Compose an original and its amendments, each a type and its rows, all filed in 2026. */
  async function compose(original: HoldingRow[], ...amendments: Array<[string, HoldingRow[]]>) {
    const tables = new Map([
      ['orig', original],
      ...amendments.map(([, r], i) => [`a${i + 1}`, r] as const),
    ]);
    const steps = [...tables.keys()].map(
      (accession, i): CompositionStep => ({
        accession,
        kind: i === 0 ? 'original' : (amendments[i - 1]?.[0] as CompositionStep['kind']),
        row: {
          acceptanceDateTime: '',
          accessionNumber: accession,
          filingDate: '2026-11-16',
          form: i === 0 ? '13F-HR' : '13F-HR/A',
          reportDate: '2026-09-30',
        },
        status: 'superseded',
      }),
    );
    const read = (accession: string, amends?: FiledTable) =>
      toHoldingRows(tables.get(accession) ?? [], accession, '2026-11-16', amends);
    const composed = await composeHoldings(steps, read('orig'), async (s, amends) =>
      read(s.accession, amends),
    );
    return {
      ...composed,
      total: totalValue(composed.rows),
      rows: composed.rows.map((r) => [
        r.cusip,
        r.shares_or_principal_amount,
        r.source_accession_numbers[0],
      ]),
      statuses: steps.slice(1).map((s) => s.status),
    };
  }
  const A = row('A', 1000, 10);
  const B = row('B', 2000, 20);
  const C = row('C', 3000, 30);
  const D = row('D', 4000, 40);
  const E = row('E', 5000, 50);

  it('replaces the holdings with a NEW HOLDINGS table that repeats half of them, whatever its amounts', async () => {
    const result = await compose(
      [A, B, C, D],
      ['NEW HOLDINGS', [{ ...A, shares_or_principal_amount: 99 }, B, E]],
    );
    expect(result.rows).toEqual([
      ['A', 99, 'a1'],
      ['B', 20, 'a1'],
      ['E', 50, 'a1'],
    ]);
    expect(result).toMatchObject({ accessions: ['a1'], statuses: ['restatement'] });
  });

  it('adds one that repeats fewer, leaving out positions it lists unchanged', async () => {
    // Check Capital, 2026-Q2: 17 of 53 positions again at the same amounts (0001032814-26-000007).
    const result = await compose(
      [A, B, C, D, row('F', 1, 1)],
      ['NEW HOLDINGS', [A, { ...B, shares_or_principal_amount: 5 }, E]],
    );
    expect(result.rows.slice(5)).toEqual([
      ['B', 5, 'a1'],
      ['E', 50, 'a1'],
    ]);
    expect(result).toMatchObject({ accessions: ['orig', 'a1'], statuses: ['new_holdings'] });
  });

  it('compares a position’s amount across the rows it is split over', async () => {
    const half = { ...A, shares_or_principal_amount: 5, value_reported: 500 };
    const result = await compose([half, half, B, C], ['NEW HOLDINGS', [A, D]]);
    expect(result.rows.slice(4)).toEqual([['D', 40, 'a1']]);
  });

  it('keeps shares, principal, puts, and calls on one security apart', async () => {
    const put = { ...A, put_call: 'Put' as const };
    const principal = { ...A, shares_or_principal_type: 'PRN' as const };
    const result = await compose([A], ['NEW HOLDINGS', [put, principal]]);
    expect(result).toMatchObject({ accessions: ['orig', 'a1'], statuses: ['new_holdings'] });
    expect(result.rows).toHaveLength(3);
  });

  it('replaces the holdings with a table of the same total, however few positions match', async () => {
    // GFS Advisors, 2026-Q1: 0001427263-26-000004 puts the original's values beside other CUSIPs.
    const moved = [row('X', 1000, 10), row('Y', 2000, 20), row('Z', 7000, 70)];
    const result = await compose([A, B, C, D], ['NEW HOLDINGS', moved]);
    expect(result).toMatchObject({ accessions: ['a1'], statuses: ['restatement'] });
  });

  it('measures a later amendment against everything composed before it', async () => {
    const result = await compose(
      [A, B],
      ['NEW HOLDINGS', [C, D, E]],
      ['NEW HOLDINGS', [A, B]],
      ['NEW HOLDINGS', [A, B, C]],
    );
    // The second lists 2 of 5 again and adds nothing; the third lists 3 of 5, so it replaces all.
    expect(result.statuses).toEqual(['superseded', 'superseded', 'restatement']);
    expect(result.rows.map(([cusip]) => cusip)).toEqual(['A', 'B', 'C']);
  });

  describe('an amendment too short to show its unit', () => {
    /** Greenwich Wealth Management, 2026-Q2: rows of 0001439805-26-000004, a table in thousands. */
    const GREENWICH = [
      row('57636Q104', 218, 424),
      row('580135101', 764, 2827),
      row('58733R102', 9336, 5500),
      row('30303M102', 20_666, 36_688),
      row('57060D108', 3057, 26_934),
      row('88579Y101', 384, 2372),
      row('553368101', 8407, 150_091),
      ...['A', 'B', 'C', 'D'].map((cusip) => row(cusip, 100, 1000)),
    ];
    /** Its whole NEW HOLDINGS amendment, 0001439805-26-000006. */
    const ENERGY_FUELS = row('292671708', 4353, 300_000);

    it('is read in the unit of the table it amends, and named beside it', async () => {
      const result = await compose(GREENWICH, ['NEW HOLDINGS', [ENERGY_FUELS]]);
      expect(result.total).toBe(43_232_000 + 4_353_000);
      expect(result.inThousands).toEqual([
        { accession: 'orig', price: expect.closeTo(0.1135, 4) },
        { accession: 'a1', price: expect.closeTo(0.0145, 4) },
      ]);
    });

    it('stays in dollars where its own price rules thousands out', async () => {
      const alcon = row('H01301128', 38_121_280, 427_118);
      const result = await compose(GREENWICH, ['NEW HOLDINGS', [alcon]]);
      expect(result.total).toBe(43_232_000 + 38_121_280);
      expect(result.inThousands.map((f) => f.accession)).toEqual(['orig']);
    });

    it('has its total compared in that unit, and passes the unit on when it replaces the table', async () => {
      const moved = [row('X', 43_000, 100_000), row('Y', 232, 1000)];
      const result = await compose(
        GREENWICH,
        ['NEW HOLDINGS', moved],
        ['NEW HOLDINGS', [ENERGY_FUELS]],
      );
      expect(result).toMatchObject({
        accessions: ['a1', 'a2'],
        statuses: ['restatement', 'new_holdings'],
        total: 43_232_000 + 4_353_000,
      });
      expect(result.inThousands.map((f) => f.accession)).toEqual(['a1', 'a2']);
    });

    it('is left in dollars beside a table in dollars', async () => {
      const result = await compose(BIOS_CAPITAL, ['NEW HOLDINGS', [ENERGY_FUELS]]);
      expect(result.total).toBe(34_170_550 + 4353);
      expect(result.inThousands).toEqual([]);
    });
  });

  it('names each filing from before 2023 that was read as whole dollars', async () => {
    const step = (accession: string, kind: CompositionStep['kind'], filingDate: string) => ({
      accession,
      kind,
      row: {
        acceptanceDateTime: '',
        accessionNumber: accession,
        filingDate,
        form: '',
        reportDate: '',
      },
      status: 'superseded' as const,
    });
    const steps = [
      step('orig', 'original', '2016-02-11'),
      step('a1', 'NEW HOLDINGS', '2016-03-01'),
      // Whole dollars are what the form asks for by now, so nothing is said of this one.
      step('a2', 'NEW HOLDINGS', '2024-06-26'),
    ];
    const added = new Map([
      ['a1', row('78467Y107', 254_040, 1000)],
      ['a2', row('78462F103', 203_870, 1000)],
    ]);
    const { rows, inDollars, inThousands } = await composeHoldings(
      steps,
      toHoldingRows(AIG, 'orig', '2016-02-11'),
      async (s, amends) =>
        toHoldingRows(
          [added.get(s.accession) as HoldingRow],
          s.accession,
          s.row.filingDate,
          amends,
        ),
    );
    expect(totalValue(rows)).toBe(3_801_000 + 254_040 + 203_870);
    expect(inThousands).toEqual([]);
    expect(inDollars).toEqual([
      { accession: 'orig', price: expect.closeTo(33.15, 2) },
      { accession: 'a1', price: 254.04 },
    ]);
  });

  it('names each composed filing read as thousands, and none it replaced', async () => {
    const added = ['A', 'B', 'C', 'D', 'E'].map((cusip) => row(cusip, 7126, 100));
    expect((await compose(T_ROWE, ['NEW HOLDINGS', added])).inThousands).toEqual([
      { accession: 'orig', price: expect.closeTo(0.036, 3) },
    ]);
    expect((await compose(T_ROWE, ['RESTATEMENT', BIOS_CAPITAL])).inThousands).toEqual([]);
    expect((await compose(BIOS_CAPITAL, ['RESTATEMENT', T_ROWE])).inThousands).toEqual([
      { accession: 'a1', price: expect.closeTo(0.036, 3) },
    ]);
  });
});
