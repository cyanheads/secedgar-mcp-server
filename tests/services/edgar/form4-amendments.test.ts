/**
 * @fileoverview Tests for form4-amendments — pairing each Form 4/A an insider scan read with
 * the Form 4 it amends, and the rows of that Form 4 it restates (#267). The cases follow
 * sampled EDGAR pairs: full and partial restatements, a corrected date, rows sharing a key,
 * and one owner's two same-day Form 4s.
 * @module tests/services/edgar/form4-amendments
 */

import { describe, expect, it } from 'vitest';
import { pairAmendments, rowKey, type ScannedForm4 } from '@/services/edgar/form4-amendments.js';
import {
  type InsiderTransaction,
  type ParsedForm4,
  parseForm4Xml,
} from '@/services/edgar/ownership-parser.js';

const ISSUER = '0001652044';
const PORAT = '0001232582';
const WALKER = '0001196013';

/** A transaction row identified by the four fields a 4/A restates it under. */
function row(
  code: string,
  date: string | undefined,
  title = 'Class C Capital Stock',
  derivative = false,
): InsiderTransaction {
  return {
    is_derivative: derivative,
    security_title: title,
    transaction_date: date,
    transaction_code: code,
    transaction_type: 'other',
    shares_traded: 1,
    price_per_share: undefined,
    shares_owned_after: undefined,
    ownership_type: 'direct',
    ownership_nature: undefined,
  };
}

/** A row with the share count (signed by its A/D code) and price that tell one trade from another. */
const trade = (
  code: string,
  date: string,
  shares: number,
  price: number | undefined,
  title = 'Common Stock',
): InsiderTransaction => ({
  ...row(code, date, title),
  shares_traded: shares,
  price_per_share: price,
});

/** A scanned Form 4 (or, with `amends`, a 4/A stating that original filing date). */
function filing(
  accession: string,
  filingDate: string,
  transactions: InsiderTransaction[],
  opts: {
    amends?: string;
    owners?: string[];
    issuer?: string;
    period?: string;
    form?: '4' | '4/A';
  } = {},
): ScannedForm4 {
  const parsed: ParsedForm4 = {
    date_of_original_submission: opts.amends,
    issuer_cik: opts.issuer ?? ISSUER,
    issuer_name: 'Alphabet Inc.',
    issuer_ticker: 'GOOGL',
    period_of_report: opts.period ?? '2026-01-13',
    reporting_owners: (opts.owners ?? [PORAT]).map((cik) => ({
      cik,
      name: `Owner ${cik}`,
      is_director: false,
      is_officer: true,
      is_other: false,
      is_ten_percent_owner: false,
      officer_title: undefined,
    })),
    transactions,
  };
  return {
    accession,
    filingDate,
    form: opts.form ?? (opts.amends !== undefined ? '4/A' : '4'),
    parsed,
  };
}

const AWARD = row('A', '2026-01-13');
const WITHHOLDING = row('F', '2026-01-13');

describe('pairAmendments', () => {
  it('pairs a 4/A restating every row and marks each of them', () => {
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD, WITHHOLDING], { amends: '2026-01-15' }),
      filing('orig', '2026-01-15', [AWARD, WITHHOLDING]),
    ]);

    expect(result.pairs).toEqual([
      {
        amendment: 'amend',
        original: 'orig',
        restated: new Set([AWARD, WITHHOLDING]),
        sharedKey: false,
        unmatched: false,
      },
    ]);
    expect(result.contested).toEqual([]);
    expect(result.unpaired).toEqual([]);
  });

  it('marks only the rows a partial 4/A restates', () => {
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD], { amends: '2026-01-15', owners: [WALKER] }),
      filing('orig', '2026-01-15', [AWARD, WITHHOLDING], { owners: [WALKER] }),
    ]);

    expect(result.pairs).toHaveLength(1);
    expect([...(result.pairs[0]?.restated ?? [])]).toEqual([AWARD]);
  });

  it('marks one original row a 4/A restates as several rows under its key', () => {
    const result = pairAmendments([
      filing('amend', '2016-03-03', [AWARD, AWARD, AWARD], { amends: '2016-03-01' }),
      filing('orig', '2016-03-01', [AWARD, WITHHOLDING]),
    ]);

    expect(result.pairs[0]).toMatchObject({ sharedKey: false, unmatched: false });
    expect([...(result.pairs[0]?.restated ?? [])]).toEqual([AWARD]);
  });

  it('leaves rows sharing the restated key unmarked and flags the pair, still marking a unique one', () => {
    const grant = row('A', '2026-02-18', 'Class A Common Stock');
    const withholding = row('F', '2026-02-18', 'Class A Common Stock');
    const option = row('A', '2026-02-18', 'Stock Option (Right to Buy)', true);
    const result = pairAmendments([
      filing('amend', '2026-03-03', [grant, withholding], {
        amends: '2026-02-20',
        period: '2026-02-18',
      }),
      filing('orig', '2026-02-20', [grant, grant, withholding, option], { period: '2026-02-18' }),
    ]);

    expect(result.pairs).toEqual([
      {
        amendment: 'amend',
        original: 'orig',
        restated: new Set([withholding]),
        sharedKey: true,
        unmatched: false,
      },
    ]);
  });

  it('flags a 4/A row matching no original row, marking the rows that do match', () => {
    const exercise = row('M', '2026-02-26', 'Common Stock');
    const result = pairAmendments([
      filing('amend', '2026-03-04', [exercise, WITHHOLDING], { amends: '2026-03-02' }),
      // The original dated its exercise 2002-02-26, the year the 4/A corrects.
      filing('orig', '2026-03-02', [row('M', '2002-02-26', 'Common Stock'), WITHHOLDING]),
    ]);

    expect(result.pairs).toEqual([
      expect.objectContaining({
        restated: new Set([WITHHOLDING]),
        sharedKey: false,
        unmatched: true,
      }),
    ]);
  });

  it('singles out the same-day Form 4 whose period matches the 4/A’s', () => {
    const sale = row('F', '2026-02-28', 'Common Stock');
    const result = pairAmendments([
      filing('amend', '2026-03-03', [sale], { amends: '2026-03-03', period: '2026-02-28' }),
      filing('second', '2026-03-03', [sale], { period: '2026-02-28' }),
      filing('first', '2026-03-03', [row('A', '2026-02-27', 'Common Stock'), sale], {
        period: '2026-02-27',
      }),
    ]);

    expect(result.pairs.map((pair) => pair.original)).toEqual(['second']);
  });

  it('falls back to a shared row when the periods do not single one out', () => {
    const result = pairAmendments([
      filing('amend', '2026-03-05', [WITHHOLDING], { amends: '2026-03-03', period: '2026-03-01' }),
      filing('award', '2026-03-03', [AWARD]),
      filing('withholding', '2026-03-03', [WITHHOLDING]),
    ]);

    expect(result.pairs.map((pair) => pair.original)).toEqual(['withholding']);
  });

  it('leaves a 4/A unpaired when several Form 4s still qualify', () => {
    const result = pairAmendments([
      filing('amend', '2026-03-05', [WITHHOLDING], { amends: '2026-03-03' }),
      filing('one', '2026-03-03', [WITHHOLDING]),
      filing('two', '2026-03-03', [WITHHOLDING]),
    ]);

    expect(result.pairs).toEqual([]);
    expect(result.unpaired).toEqual([
      { amendment: 'amend', filingDate: '2026-03-05', amendsDate: '2026-03-03', reason: 'several' },
    ]);
  });

  it.each([
    ['another owner set', { owners: [PORAT, WALKER] }],
    ['another issuer', { issuer: '0000320193' }],
    ['another filing date', { date: '2026-01-14' }],
    ['a 4/A on the stated date', { form: '4/A' as const }],
  ])('pairs nothing with a Form 4 of %s', (_label, differ) => {
    const { date, ...opts } = { date: '2026-01-15', ...differ };
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD], { amends: '2026-01-15' }),
      filing('orig', date, [AWARD], opts),
    ]);

    expect(result.pairs).toEqual([]);
    expect(result.unpaired[0]).toEqual({
      amendment: 'amend',
      filingDate: '2026-02-20',
      amendsDate: '2026-01-15',
      reason: 'none',
    });
  });

  it('matches a joint filing’s owners in any order and padding', () => {
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD], {
        amends: '2026-01-15',
        owners: ['19617', '2005954'],
      }),
      filing('orig', '2026-01-15', [AWARD], {
        owners: ['0002005954', '0000019617'],
        issuer: '1652044',
      }),
    ]);

    expect(result.pairs.map((pair) => pair.original)).toEqual(['orig']);
  });

  it('marks nothing when two 4/As amend one Form 4, naming them as contested', () => {
    const result = pairAmendments([
      filing('later', '2026-03-01', [AWARD], { amends: '2026-01-15' }),
      filing('earlier', '2026-02-20', [WITHHOLDING], { amends: '2026-01-15' }),
      filing('orig', '2026-01-15', [AWARD, WITHHOLDING]),
    ]);

    expect(result.pairs).toEqual([]);
    expect(result.contested).toEqual([{ original: 'orig', amendments: ['later', 'earlier'] }]);
  });

  it('leaves a 4/A stating no original date unpaired', () => {
    const result = pairAmendments([
      filing('amend', '2026-02-20', [AWARD], { form: '4/A' }),
      filing('orig', '2026-01-15', [AWARD]),
    ]);

    expect(result.unpaired).toEqual([
      { amendment: 'amend', filingDate: '2026-02-20', reason: 'no_date' },
    ]);
    expect(result.unpaired[0]).not.toHaveProperty('amendsDate');
  });

  it('pairs each of several 4/As with its own Form 4, newest 4/A first', () => {
    const result = pairAmendments([
      filing('amend-walker', '2026-02-20', [AWARD], { amends: '2026-01-15', owners: [WALKER] }),
      filing('amend-porat', '2026-02-19', [AWARD], { amends: '2026-01-15' }),
      filing('orig-porat', '2026-01-15', [AWARD]),
      filing('orig-walker', '2026-01-15', [AWARD], { owners: [WALKER] }),
    ]);

    expect(result.pairs.map(({ amendment, original }) => [amendment, original])).toEqual([
      ['amend-walker', 'orig-walker'],
      ['amend-porat', 'orig-porat'],
    ]);
  });

  it('pairs a 4/A filed under a namespace prefix with its unprefixed Form 4 (#295)', () => {
    const prefixed = parseForm4Xml(`<n1:ownershipDocument>
      <n1:dateOfOriginalSubmission>2026-01-15</n1:dateOfOriginalSubmission>
      <n1:issuer><n1:issuerCik>${ISSUER}</n1:issuerCik></n1:issuer>
      <n1:reportingOwner>
        <n1:reportingOwnerId><n1:rptOwnerCik>${PORAT}</n1:rptOwnerCik></n1:reportingOwnerId>
      </n1:reportingOwner>
      <n1:nonDerivativeTable><n1:nonDerivativeTransaction>
        <n1:securityTitle><n1:value>Class C Capital Stock</n1:value></n1:securityTitle>
        <n1:transactionDate><n1:value>2026-01-13</n1:value></n1:transactionDate>
        <n1:transactionCoding><n1:transactionCode>A</n1:transactionCode></n1:transactionCoding>
      </n1:nonDerivativeTransaction></n1:nonDerivativeTable>
    </n1:ownershipDocument>`);
    const result = pairAmendments([
      { accession: 'amend', filingDate: '2026-02-20', form: '4/A', parsed: prefixed },
      filing('orig', '2026-01-15', [AWARD, WITHHOLDING]),
    ]);

    expect(result.unpaired).toEqual([]);
    expect(result.pairs).toEqual([
      expect.objectContaining({
        amendment: 'amend',
        original: 'orig',
        restated: new Set([AWARD]),
      }),
    ]);
  });

  describe('a row the 4/A corrects in its own date, code, or title', () => {
    /** Whether the one pair of a 4/A of `after` and a Form 4 of `before` marks each row of `before`. */
    function amend(before: InsiderTransaction[], after: InsiderTransaction[]) {
      const { pairs } = pairAmendments([
        filing('amend', '2026-08-24', after, { amends: '2026-08-21' }),
        filing('orig', '2026-08-21', before),
      ]);
      const [pair] = pairs;
      return {
        marked: before.map((tx) => pair?.restated.has(tx)),
        sharedKey: pair?.sharedKey,
        unmatched: pair?.unmatched,
      };
    }
    const settled = { sharedKey: false, unmatched: false };

    it.each([
      [
        // Procter & Gamble, 0001181431-26 series: the sale of 2026-08-19 was made on 2026-08-20.
        'date',
        trade('S', '2026-08-19', 3053, 143.79),
        trade('S', '2026-08-20', 3053, 143.79),
      ],
      [
        // Orthofix: purchases first coded as sales, so the A/D sign turns with the code.
        'code',
        trade('S', '2026-09-18', -120_000, 8.74),
        trade('P', '2026-09-18', 120_000, 8.74),
      ],
      [
        'title',
        trade('P', '2026-09-17', 12_000, 6.78, 'Common Stock'),
        trade('P', '2026-09-17', 12_000, 6.78, 'Common Stock, par value $0.01'),
      ],
    ])('marks a trade corrected in %s, which repeats its shares and price', (_field, was, is) => {
      expect(amend([was], [is])).toEqual({ marked: [true], ...settled });
    });

    it('marks a trade corrected to a code other rows of its day already have', () => {
      // Microchip refiled a sale of withheld shares as tax withholding, beside the withholding it had.
      const withheld = trade('F', '2026-08-17', -954, 80.26);
      const sale = trade('S', '2026-08-17', -837, 80.26);
      expect(amend([withheld, sale], [{ ...sale, transaction_code: 'F' }, withheld])).toEqual({
        marked: [true, true],
        ...settled,
      });

      // United Therapeutics refiled one purchase as a sale, beside five sales it left as they were.
      const [first, second] = [
        trade('S', '2026-05-26', -642, 569.69),
        trade('S', '2026-05-26', -683, 570.84),
      ];
      const purchase = trade('P', '2026-05-26', 1500, 575.96);
      expect(amend([first, second, purchase], [trade('S', '2026-05-26', -1500, 575.96)])).toEqual({
        marked: [false, false, true],
        ...settled,
      });
    });

    it('marks every trade of a day moved to another date, pairing each by shares and price', () => {
      const [first, second] = [
        trade('S', '2026-08-19', 500, 157.5),
        trade('S', '2026-08-19', 14_400, 158.27),
      ];
      const moved = [second, first].map((tx) => ({ ...tx, transaction_date: '2026-08-20' }));

      expect(amend([first, second], moved)).toEqual({ marked: [true, true], ...settled });
    });

    it.each([
      [
        'a trade of another size',
        trade('P', '2026-08-12', 25_000, 11.99),
        trade('P', '2026-08-13', 17_000, 12.42),
      ],
      [
        'a trade of the same size at another date and price',
        trade('P', '2026-08-07', 20_000, 5.86),
        trade('P', '2026-08-06', 20_000, 6.3),
      ],
      [
        // An exercise and the sale of its shares have one date and size, and are two transactions.
        'the exercise behind a same-day sale',
        trade('S', '2026-08-21', 17_793, 98.07),
        trade('M', '2026-08-21', 17_793, 37.5),
      ],
      [
        'an award of the same size, both stated at no price',
        trade('A', '2026-08-20', 1000, 0),
        trade('A', '2026-08-21', 1000, 0),
      ],
      [
        'a derivative row of the same size and price',
        trade('S', '2026-08-20', 1000, 10),
        { ...trade('S', '2026-08-21', 1000, 10), is_derivative: true },
      ],
    ])('leaves a trade beside %s the 4/A adds, and says so', (_label, was, added) => {
      expect(amend([was], [added])).toEqual({ marked: [false], sharedKey: false, unmatched: true });
    });

    it('leaves two equal trades when the 4/A moves one, since either may be the one moved', () => {
      const sale = trade('S', '2026-08-19', 100, 13.5);

      expect(amend([sale, sale], [{ ...sale, transaction_date: '2026-08-20' }])).toEqual({
        marked: [false, false],
        sharedKey: false,
        unmatched: true,
      });
    });
  });

  describe('a trade the 4/A adds beside one of the same security, date, and code', () => {
    const DAY = '2026-01-30';
    /** A trade and the holding it leaves. Shares are signed as the parser signs them. */
    const held = (
      code: string,
      shares: number,
      price: number | undefined,
      after: number | undefined,
    ) => ({
      ...trade(code, DAY, shares, price),
      shares_owned_after: after,
    });
    function amend(before: InsiderTransaction[], after: InsiderTransaction[]) {
      const [pair] = pairAmendments([
        filing('amend', '2026-02-20', after, { amends: '2026-02-03' }),
        filing('orig', '2026-02-03', before),
      ]).pairs;
      return {
        marked: before.map((tx) => pair?.restated.has(tx)),
        sharedKey: pair?.sharedKey,
        unmatched: pair?.unmatched,
      };
    }
    /** Enova, 0001193125-26-036025. Its 4/A, 0001193125-26-117732, reports one omitted sale. */
    const ENOVA = held('S', -11_436, 165.13, 127_719);

    it.each<[string, InsiderTransaction, InsiderTransaction]>([
      ['sale', ENOVA, held('S', -3016, 165.25, 124_703)],
      [
        'sale stored without its sign',
        { ...ENOVA, shares_traded: 11_436 },
        held('S', 3016, 165.25, 124_703),
      ],
      // Invitae, 0000899243-21-012766: a price in common says nothing against the holding.
      [
        'sale at the same price',
        held('S', -12_443, 42.9, 215_545),
        held('S', -5781, 42.9, 209_764),
      ],
      ['purchase', held('P', 7000, 12.45, 63_588), held('P', 10_000, 12.42, 73_588)],
      // Blackbaud, 0001365837-26-000014: shares earned the same day, left out of the Form 4.
      ['award', held('A', 5690, 0, 458_338), held('A', 16_291, 0, 474_629)],
      [
        'trade whose count the data sets round',
        held('P', 10.01, 5, 100.01),
        held('P', 0.33, 6, 100.35),
      ],
    ])(
      'keeps the original beside an added %s, and says a row matches none',
      (_what, was, added) => {
        expect(amend([was], [added])).toEqual({
          marked: [false],
          sharedKey: false,
          unmatched: true,
        });
      },
    );

    it.each<[string, InsiderTransaction, InsiderTransaction[]]>([
      // Avid Bank, 0001443575-26-000071: 5,000 shares sold were 10,000, from the same holding.
      ['a corrected count', held('S', -5000, 30.16, 162_258), [held('S', -10_000, 29.89, 157_258)]],
      // PubMatic, 0001415889-24-024828, corrects the count and leaves the holding.
      [
        'a corrected count under the same holding',
        held('S', -12_831, 14.31, 22_506),
        [held('S', -16_831, 14.32, 22_506)],
      ],
      // Everspin, 0001209191-23-050165: the Form 4 gave the holding before the sale.
      [
        'a corrected holding',
        held('S', -10_000, 9.63, 102_775),
        [held('S', -10_000, 9.63, 92_775)],
      ],
      // Innospec, 0001193125-26-097180: one weighted price taken apart.
      [
        'the two lots it was',
        held('S', -594, 76.56, 10_530),
        [held('S', -307, 76.79, 10_530), held('S', -287, 76.3, 10_837)],
      ],
      // PowerSchool, 0001835681-23-000118: the sale did not take place.
      ['nothing at all', held('S', -15_000, 19.01, 284_120), [held('S', 0, 0, 284_120)]],
      // A private fund states no size until its price is set.
      ['the size the Form 4 left out', held('P', 0, 0, 1000), [held('P', 1803.83, 9.42, 2803.83)]],
      [
        'a trade whose holding it leaves out',
        held('S', -100, 5, 900),
        [held('S', -40, 6, undefined)],
      ],
    ])('restates it as %s', (_what, was, now) => {
      expect(amend([was], now)).toEqual({ marked: [true], sharedKey: false, unmatched: false });
    });

    it('restates another row the added trade was filed as under a wrong code', () => {
      // Invitae again: the Form 4 had the 5,781 shares as withheld for tax, and the 4/A as sold.
      const sold = held('S', -12_443, 42.9, 215_545);
      const withheld = held('F', -5781, 42.9, 209_764);
      expect(amend([sold, withheld], [{ ...withheld, transaction_code: 'S' }])).toEqual({
        marked: [false, true],
        sharedKey: false,
        unmatched: false,
      });
    });
  });

  describe('several rows of one security, date, and code', () => {
    const DAY = '2026-08-05';
    const [large, small] = [trade('S', DAY, 116_162, 13.49), trade('S', DAY, 11_784, 15.28)];

    /** The share count of every row of `before` a 4/A of `after` marks, and the pair's flags. */
    function amend(before: InsiderTransaction[], after: InsiderTransaction[]) {
      const [pair] = pairAmendments([
        filing('amend', '2026-08-10', after, { amends: '2026-08-06' }),
        filing('orig', '2026-08-06', before),
      ]).pairs;
      return {
        marked: before.filter((tx) => pair?.restated.has(tx)).map((tx) => tx.shares_traded),
        sharedKey: pair?.sharedKey,
        unmatched: pair?.unmatched,
      };
    }

    it('marks each row whose share count the 4/A repeats, in any order', () => {
      expect(amend([small, large], [large, small])).toEqual({
        marked: [11_784, 116_162],
        sharedKey: false,
        unmatched: false,
      });
    });

    it('marks a row the 4/A repeats at a corrected price', () => {
      expect(amend([small, large], [small, { ...large, price_per_share: 13.5 }])).toMatchObject({
        marked: [11_784, 116_162],
        sharedKey: false,
      });
    });

    it('leaves a row whose share count the 4/A changes, and flags the pair', () => {
      expect(amend([small, large], [large, { ...small, shares_traded: 11_884 }])).toEqual({
        marked: [116_162],
        sharedKey: true,
        unmatched: false,
      });
    });

    it('tells two rows of one size apart by price when the 4/A repeats only one', () => {
      const cheaper = trade('S', DAY, 116_162, 13.4);

      expect(amend([large, cheaper], [cheaper])).toEqual({
        marked: [116_162],
        sharedKey: false,
        unmatched: false,
      });
      expect(amend([large, large], [large])).toEqual({
        marked: [],
        sharedKey: true,
        unmatched: false,
      });
    });

    it('marks a row left on its day and one moved to the next in the same 4/A', () => {
      expect(amend([small, large], [small, { ...large, transaction_date: '2026-08-06' }])).toEqual({
        marked: [11_784, 116_162],
        sharedKey: false,
        unmatched: false,
      });
    });
  });

  it('tells rows apart by derivative table, security, date, and code', () => {
    const keys = [
      rowKey(AWARD),
      rowKey(row('A', '2026-01-13', 'Class C Capital Stock', true)),
      rowKey(row('A', '2026-01-13', 'Class A Common Stock')),
      rowKey(row('A', '2026-01-14')),
      rowKey(row('A', undefined)),
      rowKey(row('F', '2026-01-13')),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    const resized: InsiderTransaction = { ...AWARD, shares_traded: 99 };
    expect(rowKey(resized)).toBe(rowKey(AWARD));
  });
});
