/**
 * @fileoverview Which Form 4 rows report a trade another filing also reports. The cases follow
 *   filings of January to September 2026, on both sides of the rule: funds and the directors they
 *   appointed, spouses, and the look-alikes that are separate trades.
 * @module tests/services/edgar/repeated-trades
 */

import { describe, expect, it } from 'vitest';
import {
  dropRepeatedTrades,
  holderNames,
  joinPeople,
  pointsToExhibit,
  type TradeFacts,
} from '@/services/edgar/repeated-trades.js';
import { expectLinearTime } from '../../support/linear-time.js';

const SALE: TradeFacts = {
  accession: 'a',
  code: 'S',
  filed: '2026-08-12',
  holders: [],
  indirect: false,
  issuerCik: '0001652044',
  owners: [{ cik: '1', name: 'Owner One' }],
  price: 43.16,
  shares: 1000,
  sharesAfter: 9000,
  title: 'Common Stock',
  traded: '2026-08-10',
};

type Change = Partial<TradeFacts>;
const owner = (name: string) => [{ cik: name, name }];

/** The accession of each row kept of `a` and `b`, which start as one trade by two owners. */
function kept(a: Change, b: Change): string[] {
  const rows = [
    { ...SALE, accession: 'a', owners: owner('Owner One'), ...a },
    { ...SALE, accession: 'b', owners: owner('Holder Two'), ...b },
  ];
  return dropRepeatedTrades(rows).kept.map((row) => row.accession);
}

describe('dropRepeatedTrades', () => {
  it.each<[string, Change, Change]>([
    [
      'a fund and the director whose row names it',
      { owners: owner('Alclear Investments, LLC') },
      { indirect: true, nature: 'See footnote', holders: ['alclear investments'] },
    ],
    [
      'two founders selling through one company',
      { indirect: true, holders: ['mmmk development'] },
      { indirect: true, holders: ['mmmk development'] },
    ],
    [
      'an executive and a spouse',
      { owners: owner('Liang Charles') },
      { indirect: true, nature: 'By Spouse', owners: owner('Ou June') },
    ],
    [
      'two of one family on its trust',
      { indirect: true, nature: 'By Trust', owners: owner('Marriott David S') },
      { indirect: true, nature: 'By Trust', owners: owner('Harrison Deborah Marriott') },
    ],
    [
      'an insider whose trust another names',
      { indirect: true, nature: 'By Jacob DeWitte GRAT', owners: owner('Cochran Caroline') },
      { owners: owner('DeWitte Jacob') },
    ],
    [
      'a group split over two Form 4s with an owner in common',
      { owners: [...owner('WARBURG PINCUS LLC'), ...owner('WP CLIPPER FS II L.P.')] },
      { owners: [...owner('WARBURG PINCUS LLC'), ...owner('Warburg Pincus & Co.')] },
    ],
    ['one owner filing a Form 4 twice', { owners: owner('Same') }, { owners: owner('Same') }],
    [
      // CCC Intelligent Solutions, 0001193125-25-277875 and -277874: "See Exhibit 99.1" on both.
      'a fund and its director who both leave the holder to an exhibit',
      { indirect: true, holderInExhibit: true, owners: owner('ADVENT INTERNATIONAL, L.P.') },
      { indirect: true, holderInExhibit: true, owners: owner('Wei Eric') },
    ],
    [
      'a sponsor named like the issuer and the director whose row names it',
      { owners: owner('Mountain Lake Acquisition Sponsor LLC') },
      { indirect: true, holders: ['mountain lake acquisition sponsor'] },
    ],
  ])('counts a trade once for %s', (_label, a, b) => {
    expect(kept(a, b)).toEqual(['a']);
  });

  it.each<[string, Change, Change]>([
    ['two directors who each hold directly', {}, {}],
    [
      // Atlassian's founders: trusts of their own, selling the same lots on the same days.
      'two founders with twin plans',
      { indirect: true, nature: 'See Footnote', holders: ['cannon-brookes head'] },
      { indirect: true, nature: 'See Footnote', holders: ['farquhar investment'] },
    ],
    [
      'a director and another’s retirement account of the same allotment',
      { indirect: true, nature: 'See Footnote' },
      { indirect: false },
    ],
    [
      // Snowflake: a Form 4 holds 30 rows, so four trusts’ alike sales took two filings.
      'one owner’s trusts split over two Form 4s',
      { owners: owner('Speiser'), indirect: true, nature: 'By Trust (LES-21)' },
      { owners: owner('Speiser'), indirect: true, nature: 'By Trust (WWS-21)' },
    ],
    [
      'one owner’s own shares and a trust’s',
      { owners: owner('McBee') },
      { owners: owner('McBee'), indirect: true, nature: 'Canis Major 2025 GRAT' },
    ],
    [
      'a row that leaves the holder to an exhibit and one that names it',
      { indirect: true, holderInExhibit: true },
      { indirect: true, holders: ['x'] },
    ],
    [
      'a row that leaves the holder to an exhibit and one held directly',
      { indirect: true, holderInExhibit: true },
      { holderInExhibit: true },
    ],
    [
      'rows that leave the holder to an exhibit, with other holdings',
      { indirect: true, holderInExhibit: true },
      { indirect: true, holderInExhibit: true, sharesAfter: 8999 },
    ],
    [
      'rows stating no holding',
      { indirect: true, holders: ['x'], sharesAfter: undefined },
      { indirect: true, holders: ['x'], sharesAfter: undefined },
    ],
    ...(
      [
        ['date', { traded: '2026-08-11' }],
        ['price', { price: 43.17 }],
        ['share count', { shares: 1001 }],
        ['holding', { sharesAfter: 8999 }],
        ['side', { code: 'P' }],
        ['issuer', { issuerCik: '0000320193' }],
      ] satisfies [string, Change][]
    ).map(([what, change]): [string, Change, Change] => [
      `related rows of another ${what}`,
      { indirect: true, holders: ['x'] },
      { indirect: true, holders: ['x'], ...change },
    ]),
  ])('keeps %s apart', (_label, a, b) => {
    expect(kept(a, b)).toEqual(['a', 'b']);
  });

  it('matches one row of the total with a filing listing each fund, and keeps the detail', () => {
    const fund = { accession: 'funds', owners: owner('Green Equity Investors VI, L.P.') };
    const rows: TradeFacts[] = [
      {
        ...SALE,
        accession: 'director',
        indirect: true,
        owners: owner('DANHAKL JOHN G'),
        holders: ['green equity investors vi'],
        shares: 300,
        sharesAfter: 3000,
      },
      { ...SALE, ...fund, shares: 200, sharesAfter: 2000 },
      { ...SALE, ...fund, shares: 100, sharesAfter: 1000 },
    ];

    const { kept: left, repeats } = dropRepeatedTrades(rows);

    expect(left).toEqual(rows.slice(1));
    expect(repeats).toEqual([{ counted: rows[1], repeat: rows[0] }]);
    // One share off is another trade.
    const off = rows.map((row, i) => (i === 0 ? { ...row, shares: 301 } : row));
    expect(dropRepeatedTrades(off).repeats).toEqual([]);
  });

  describe('people without an owner in common who trade as many shares', () => {
    /** The filing and share count of each row kept, where every trade is a first purchase at one price. */
    const keptOf = (rows: Change[]) =>
      dropRepeatedTrades(
        rows.map((row) => ({ ...SALE, code: 'P' as const, sharesAfter: row.shares, ...row })),
      ).kept.map(({ accession, shares }) => [accession, shares]);

    it('keeps two directors whose allotments equal a third one’s with a spouse', () => {
      // Central Bancompany's offering: $1 million each.
      const cook = { accession: 'cook', owners: owner('Cook Sam Bryan') };
      expect(
        keptOf([
          { ...cook, shares: 38_619 },
          { ...cook, shares: 9_000, indirect: true, nature: 'By Spouse' },
          { accession: 'hermann', owners: owner('Hermann Robert Ringen Jr.'), shares: 47_619 },
        ]),
      ).toEqual([
        ['cook', 38_619],
        ['cook', 9_000],
        ['hermann', 47_619],
      ]);
    });

    it('keeps a director’s allotment that equals another one’s spouse’s', () => {
      const massad = { accession: 'massad', owners: owner('Massad Mark I.') };
      expect(
        keptOf([
          { ...massad, shares: 3_500 },
          { ...massad, shares: 2_500, indirect: true, nature: 'By spouse' },
          { accession: 'nazarali', owners: owner('Nazarali Jamil'), shares: 2_500 },
        ]),
      ).toHaveLength(3);
    });

    it('counts once what two spouses each report of the other', () => {
      const alam = { accession: 'alam', owners: owner('ALAM JOHN J') };
      const gregoire = { accession: 'gregoire', owners: owner('Gregoire Sylvie') };
      const ira = { indirect: true, nature: "Spouse's IRA", sharesAfter: 12_500 };
      expect(
        keptOf([
          { ...alam, shares: 10_807, sharesAfter: 1_484_078 },
          { ...alam, shares: 10_793, ...ira },
          { ...gregoire, shares: 10_793, sharesAfter: 1_484_078 },
          { ...gregoire, shares: 10_807, ...ira },
        ]),
      ).toEqual([
        ['alam', 10_807],
        ['alam', 10_793],
      ]);
    });

    it('keeps the shares two brothers each sell of their own beside a company’s', () => {
      const brother = (name: string) => {
        const filing = { accession: name, owners: owner(`Vanderhook ${name}`), sharesAfter: 0 };
        const company = {
          indirect: true,
          nature: 'By Four Brothers 2 LLC',
          holders: ['four brothers 2'],
        };
        return [
          { ...filing, shares: 250_625 },
          { ...filing, shares: 303_411, ...company },
        ];
      };
      expect(keptOf([...brother('Timothy'), ...brother('Christopher')])).toEqual([
        ['Timothy', 250_625],
        ['Timothy', 303_411],
        ['Christopher', 250_625],
      ]);
    });
  });

  it('lets each row of a filing repeat one row at most, so equal lots keep their number', () => {
    const lot = { ...SALE, indirect: true, holders: ['x'] };
    const first = { ...lot, accession: 'a', owners: owner('Owner One') };
    const second = { ...lot, accession: 'b', owners: owner('Holder Two') };

    expect(dropRepeatedTrades([first, { ...second }, { ...second }]).kept).toHaveLength(2);
    expect(dropRepeatedTrades([first, { ...first }, second]).kept).toHaveLength(2);
  });

  describe('a Form 4 filed again with another price', () => {
    /** Mesoblast: ADS prices on 2026-04-10, the same rows at a tenth of them on 2026-04-13. */
    const FIRST: TradeFacts = {
      ...SALE,
      accession: '0001999371-26-008124',
      code: 'P',
      filed: '2026-04-10',
      indirect: true,
      nature: 'As above.',
      owners: owner('George Gregory'),
      price: 14.39,
      shares: 500_000,
      sharesAfter: 13_491_890,
      title: 'Ordinary Shares',
      traded: '2026-04-09',
    };
    const AGAIN = {
      ...FIRST,
      accession: '0001999371-26-008132',
      filed: '2026-04-13',
      price: 1.44,
    };

    it('counts the later filing’s row, whichever comes first', () => {
      for (const rows of [
        [FIRST, AGAIN],
        [AGAIN, FIRST],
      ]) {
        expect(dropRepeatedTrades(rows)).toEqual({
          kept: [AGAIN],
          repeats: [{ counted: AGAIN, repeat: FIRST }],
        });
      }
    });

    it('counts the later of two filed on one day by accession number', () => {
      // Jack in the Box, 2026-05-28: filed at 0, then at 11.51.
      const zero = { ...FIRST, accession: '0001947807-26-000004', price: 0 };
      const priced = { ...FIRST, accession: '0001947807-26-000006', price: 11.51 };

      expect(dropRepeatedTrades([priced, zero]).kept).toEqual([priced]);
    });

    it('replaces a row the first filing lists twice', () => {
      const twice = [FIRST, { ...FIRST }];

      expect(dropRepeatedTrades([...twice, AGAIN]).kept).toEqual([AGAIN]);
    });

    it('counts the last of three filings, and a related filing of it once', () => {
      const second = { ...FIRST, accession: 'b', filed: '2026-04-11', price: 14.4 };
      const spouse = {
        ...AGAIN,
        accession: 'spouse',
        nature: 'By Spouse',
        owners: owner('George Anna'),
      };

      expect(dropRepeatedTrades([FIRST, second, AGAIN, spouse]).kept).toEqual([AGAIN]);
    });

    it.each<[string, Change]>([
      ['different shares owned after', { sharesAfter: 12_991_890 }],
      ['another share count', { shares: 500_001 }],
      ['another date', { traded: '2026-04-10' }],
      ['another security', { title: 'American Depositary Shares' }],
      ['another holding', { nature: 'Held by James George' }],
      ['another holder in its footnote', { holders: ['george family'] }],
      ['another owner', { owners: owner('George James') }],
      ['one owner more', { owners: [...FIRST.owners, ...owner('George James')] }],
    ])('keeps two prices with %s as two trades', (_label, change) => {
      const rows = [FIRST, { ...AGAIN, ...change }];

      expect(dropRepeatedTrades(rows).kept).toEqual(rows);
    });

    it('keeps two prices with no shares owned after as two trades', () => {
      const rows = [FIRST, AGAIN].map((row) => ({ ...row, sharesAfter: undefined }));

      expect(dropRepeatedTrades(rows).kept).toEqual(rows);
    });

    it('keeps equal lots apart where a filing gives its final holding on every row', () => {
      // Shares owned after can't tell such a filer's trades apart, and 30 rows fill a Form 4.
      const rows = [FIRST, { ...FIRST, price: 14.4 }, { ...AGAIN, price: 14.41 }];

      expect(dropRepeatedTrades(rows).kept).toEqual(rows);
    });

    it('keeps equal lots apart where that filing’s other lots have other sizes', () => {
      const other = { ...FIRST, price: 14.4, shares: 250_000 };
      for (const rows of [
        [FIRST, other, AGAIN],
        [FIRST, AGAIN, { ...other, accession: AGAIN.accession }],
      ]) {
        expect(dropRepeatedTrades(rows).kept).toEqual(rows);
      }
    });

    it('replaces each row of a filing whose holding moves with every lot', () => {
      const next = { shares: 250_000, sharesAfter: 13_741_890 };
      const rows = [FIRST, { ...FIRST, ...next, price: 14.4 }];
      const again = [AGAIN, { ...AGAIN, ...next }];

      expect(dropRepeatedTrades([...rows, ...again]).kept).toEqual(again);
    });
  });

  describe('one trade whose filers report different holdings', () => {
    /** A filing of `name`'s, holding a balance no other here has unless `change` gives one. */
    const filing = (accession: string, names: string | string[], change: Change = {}) => ({
      ...SALE,
      accession,
      owners: [names].flat().flatMap(owner),
      indirect: true,
      sharesAfter: 1000 + accession.charCodeAt(0) * 10 + accession.length,
      ...change,
    });
    /** For each trade counted, its accession and those of its repeats, in the order given. */
    const counted = (rows: TradeFacts[], reports?: TradeFacts[]) => {
      const { kept: left, repeats } = dropRepeatedTrades(rows, reports);
      const repeatOf = new Map(repeats.map((pair) => [pair.repeat, pair.counted]));
      return left.map((row) => [
        row.accession,
        ...rows.filter((other) => repeatOf.get(other) === row).map(({ accession }) => accession),
      ]);
    };
    const fund = filing('fund', 'Abrams Capital Partners II, L.P.');
    const names = { holders: ['abrams capital partners ii', 'riva capital partners iv'] };

    it.each<[string, TradeFacts, TradeFacts]>([
      [
        'a fund’s own filing and a director who names it',
        fund,
        filing('director', 'Doe Jo', names),
      ],
      [
        // J M Smucker, 0001104659-15-067397 and -067391: the seller's own shares, and its parents'.
        'a fund that holds directly and its parents',
        filing('fund', ['Blue Holdings GP, LLC', 'Blue Holdings I, L.P.'], { indirect: false }),
        filing('parents', ['KRAVIS HENRY R', 'KKR & Co. L.P.'], {
          holders: ['blue holdings gp', 'blue holdings i', 'kkr 2006'],
          nature: 'Held through Blue Holdings I, L.P.',
          sharesAfter: 0,
        }),
      ],
      [
        'two funds that each name the one that files',
        filing('fund', 'Fund One, L.P.', { holders: ['fund two'] }),
        filing('second', 'Fund Two, L.P.'),
      ],
    ])('counts once %s', (_label, a, b) => {
      expect(counted([a, b])).toEqual([[a.accession, b.accession]]);
      expect(counted([b, a])).toEqual([[b.accession, a.accession]]);
    });

    it.each<[string, TradeFacts, TradeFacts]>([
      [
        // Horizon Lines, 0001181431-06-052504 and -052524: each director's own shares in one voting trust.
        'two directors who name one voting trust that files nothing',
        filing('jungers', 'Jungers Francis', { holders: ['restated voting', 'voting'] }),
        filing('colussy', 'COLUSSY DAN A', { holders: ['restated voting', 'voting'] }),
      ],
      [
        // TPG Specialty Lending, 0000903423-18-000141 and -000142: each officer's part of a partnership's shares.
        'two officers who name one partnership that files nothing',
        filing('waxman', 'Waxman Alan', { holders: ['tsl advisers', 'tsl equity'] }),
        filing('stanley', 'Stanley Robert J.', { holders: ['tsl advisers', 'tsl equity'] }),
      ],
      ['a fund and a director who doesn’t name it', fund, filing('director', 'Doe Jo')],
      [
        'a fund and a director who each hold directly',
        { ...fund, indirect: false },
        filing('director', 'Doe Jo', { ...names, indirect: false }),
      ],
      [
        'two filings of one fund, whose holding moved between them',
        fund,
        filing('again', ['Abrams Capital Partners II, L.P.', 'Doe Jo'], names),
      ],
      [
        'a director’s row that states no holding',
        fund,
        filing('director', 'Doe Jo', { ...names, sharesAfter: undefined }),
      ],
      ...(
        [
          ['date', { traded: '2026-08-11' }],
          ['price', { price: 43.17 }],
          ['share count', { shares: 1001 }],
          ['side', { code: 'P' }],
          ['issuer', { issuerCik: '0000320193' }],
          ['security', { title: 'Class B' }],
        ] satisfies [string, Change][]
      ).map(([what, change]): [string, TradeFacts, TradeFacts] => [
        `related rows of another ${what}`,
        fund,
        filing('director', 'Doe Jo', { ...names, ...change }),
      ]),
    ])('keeps %s apart', (_label, a, b) => {
      expect(counted([a, b])).toEqual([[a.accession], [b.accession]]);
    });

    it('names one filing for all the repeats of a trade that five report', () => {
      // Loar Holdings, 2026-11-17: three directors hold 31.4 million shares after it, and two filers 32.0 million.
      const rows = [
        filing('0001193125-26-467246', 'Abrams David', { ...names, sharesAfter: 32_013_454 }),
        filing(
          '0001193125-26-467247',
          ['Abrams Capital, LLC', 'Abrams Capital Partners II, L.P.'],
          {
            ...names,
            sharesAfter: 32_013_454,
          },
        ),
        ...['Carpenito', 'Bomberg', 'Bobbili'].map((name) =>
          filing(name, name, { ...names, sharesAfter: 31_401_634 }),
        ),
      ];
      const [first, ...others] = rows.map((row) => row.accession);

      expect(counted(rows)).toEqual([[first, ...others]]);
    });

    it('joins two reports that only a third ties together, whichever comes first', () => {
      const [a, b] = [filing('first', 'Fund One, L.P.'), filing('second', 'Fund Two, L.P.')];
      const both = filing('third', 'Doe Jo', { holders: ['fund one', 'fund two'] });
      for (const rows of [
        [a, b, both],
        [a, both, b],
        [both, a, b],
      ]) {
        const [first, ...others] = rows.map((row) => row.accession);
        expect(counted(rows)).toEqual([[first, ...others]]);
      }
    });

    it('joins them through a report that repeats one of them too', () => {
      // Only the repeat of the first names the fund, and only its holding matches the first.
      const first = filing('first', 'Doe Jo', { holders: ['riva'], sharesAfter: 500 });
      const repeat = filing('repeat', 'Roe Al', {
        holders: ['riva', 'fund one'],
        sharesAfter: 500,
      });
      const own = filing('own', 'Fund One, L.P.');

      expect(counted([first, repeat, own])).toEqual([['first', 'repeat', 'own']]);
      expect(counted([own, first, repeat])).toEqual([['own', 'first', 'repeat']]);
    });

    it('does not join two trades of one owner that a third filing is tied to', () => {
      // The fund sold two equal lots and the director reports one of them.
      const lots = [900, 800].map((sharesAfter, i) =>
        filing(`lot ${i + 1}`, 'Fund One, L.P.', { sharesAfter }),
      );
      const director = filing('director', 'Doe Jo', { holders: ['fund one'] });

      expect(counted([...lots, director])).toEqual([['lot 1', 'director'], ['lot 2']]);
      expect(counted([director, ...lots])).toEqual([['director', 'lot 1'], ['lot 2']]);
    });

    it('joins what one owner filed twice with one holding, once another filing ties both', () => {
      // Elite Pharmaceuticals, 0001345568-12-000021, -22, and -25: a company, directly and through its
      // affiliate, and a director who adds shares of his own.
      const epic = { sharesAfter: 61_593_669 };
      const direct = filing('direct', 'EPIC PHARMA LLC', { ...epic, indirect: false });
      const through = filing('through', 'EPIC PHARMA LLC', {
        ...epic,
        nature: 'see footnote',
        holders: ['epic investments', 'epic pharma'],
      });
      const potti = filing('potti', 'POTTI RAM', { holders: ['epic investments', 'epic pharma'] });

      expect(counted([direct, through])).toHaveLength(2);
      for (const rows of [
        [direct, through, potti],
        [direct, potti, through],
        [potti, through, direct],
      ]) {
        expect(counted(rows)).toEqual([rows.map((row) => row.accession)]);
      }
    });

    it('never joins two rows of one filing, though each gives its final holding', () => {
      const lot = filing('fund', 'Fund One, L.P.');
      const director = filing('director', 'Doe Jo', { holders: ['fund one'] });

      expect(counted([lot, { ...lot }, director])).toEqual([['fund', 'director'], ['fund']]);
    });

    it('pairs equal lots one to one', () => {
      const lots = (accession: string, name: string, change: Change = {}) =>
        [900, 800].map((sharesAfter, i) =>
          filing(accession, name, { ...change, sharesAfter: sharesAfter + accession.length + i }),
        );
      const rows = [
        ...lots('fund', 'Fund One, L.P.'),
        ...lots('director', 'Doe Jo', { holders: ['fund one'] }),
      ];

      expect(counted(rows)).toEqual([
        ['fund', 'director'],
        ['fund', 'director'],
      ]);
    });

    describe('one giving as a total what the fund’s filing lists in parts', () => {
      /** Donnelley Financial Solutions, 0000921895-22-001598 and 0001209191-22-028399, 2022-05-09. */
      const parts = [
        filing('simcoe', 'Simcoe Capital Management, LLC', {
          shares: 71_439,
          sharesAfter: 3_038_634,
        }),
        filing('simcoe', 'Simcoe Capital Management, LLC', { shares: 3768, sharesAfter: 173_166 }),
      ];
      const total = (change: Change = {}) =>
        filing('jacobowitz', 'Jacobowitz Jeffrey', {
          holders: ['simcoe', 'simcoe capital management'],
          shares: 75_207,
          sharesAfter: 3_375_207,
          ...change,
        });

      it('counts the parts', () => {
        for (const rows of [
          [...parts, total()],
          [total(), ...parts],
        ]) {
          expect(dropRepeatedTrades(rows).kept).toEqual(parts);
          expect(dropRepeatedTrades(rows).repeats).toEqual([
            { counted: parts[0], repeat: rows.find((row) => row.shares === 75_207) },
          ]);
        }
      });

      it('keeps direct purchases separate even when the total names the fund', () => {
        const rows = [...parts, total()].map((row) => ({ ...row, indirect: false }));
        expect(dropRepeatedTrades(rows).kept).toEqual(rows);
      });

      it('counts them for another filing that repeats the total too', () => {
        const again = { ...total(), accession: 'partner', owners: owner('Roe Al') };

        expect(dropRepeatedTrades([again, total(), ...parts]).kept).toEqual(parts);
      });

      it('matches at most one of two separate totals, including through a repeating filing', () => {
        const first = total();
        const second = total({ sharesAfter: 3_450_414 });
        const copy = { ...first, accession: 'copy', owners: owner('Roe Al') };
        for (const rows of [
          [...parts, first, second, copy],
          [copy, first, second, ...parts],
          [second, first, ...parts, copy],
        ]) {
          const result = dropRepeatedTrades(rows);
          expect(result.kept).toHaveLength(3);
          expect(result.kept).toEqual(expect.arrayContaining(parts));
          for (const { counted } of result.repeats) expect(result.kept).toContain(counted);
        }
      });

      it('keeps the fund as evidence when the partner reports the parts first', () => {
        const partner = parts.map((row) => ({
          ...row,
          accession: 'partner',
          owners: owner('Summit GP LLC'),
          holders: ['simcoe capital management'],
        }));
        for (const [first, next] of [
          [parts, partner],
          [partner, parts],
        ] as const) {
          for (const rows of [
            [...first, ...next, total()],
            [total(), ...first, ...next],
          ]) {
            const result = dropRepeatedTrades(rows);
            expect(result.kept).toEqual(first);
            for (const { counted } of result.repeats) expect(first).toContain(counted);
          }
        }
      });

      it.each<[string, Change]>([
        ['of one share more', { shares: 75_208 }],
        ['whose row doesn’t name the fund', { holders: ['simcoe partners'] }],
        ['held directly without naming a holder', { indirect: false, holders: [] }],
        ['that states no holding', { sharesAfter: undefined }],
        ['at another price', { price: 43.17 }],
        ['with an owner in common', { owners: owner('Simcoe Capital Management, LLC') }],
      ])('keeps a total %s apart', (_label, change) => {
        expect(dropRepeatedTrades([...parts, total(change)]).kept).toHaveLength(3);
      });

      it.each([
        ['Common Stock', 'Series B Preferred'],
        ['Class A Common Stock', 'Class B Common Stock'],
        ['Series A Preferred', 'Series B Preferred'],
        ['Class A-1 Common Stock', 'COMMON STOCK (Class A-3)'],
        ['Class "B1" Preferred Shares', 'Class B2 Preferred Shares'],
        ['Series II - Class E Shares', 'Series II - Class F Shares'],
        ['Class B Reset Rate Cum Red Pref Stock, Series 2 (CHSCN)', 'Class B Pref Stock, Series 3'],
      ])('keeps %s parts apart from a %s total', (title, other) => {
        for (const sharesAfter of [3_211_800, 3_375_207]) {
          const rows = [
            ...parts.map((row) => ({ ...row, title })),
            total({ title: other, sharesAfter }),
          ];
          expect(dropRepeatedTrades(rows).kept).toEqual(rows);
        }
      });

      it('keeps two direct sides apart despite an indirect copy of the parts', () => {
        const fund = parts.map((row) => ({ ...row, indirect: false }));
        const partner = parts.map((row) => ({
          ...row,
          accession: 'gp',
          owners: owner('Summit GP LLC'),
          holders: ['simcoe capital management'],
        }));
        for (const sharesAfter of [3_211_800, 3_375_207]) {
          const director = total({ indirect: false, sharesAfter });
          for (const order of [
            [...fund, ...partner],
            [...partner, ...fund],
          ]) {
            for (const reports of [
              [...order, director],
              [director, ...order],
            ]) {
              const { kept } = dropRepeatedTrades(reports);
              expect(kept).toContain(director);
              expect(kept).toHaveLength(3);
              expect(dropRepeatedTrades([...fund, director], reports).kept).toEqual([
                ...fund,
                director,
              ]);
            }
          }
        }
      });

      it.each([
        ['Class A Common Stock', 'Class A Common Stockvv'],
        ['COMMON STOCK (Class A-3)', 'COMMMON STOCK (Class A-3)'],
        ['Class "B1" Preferred Shares', 'Preferred shares, class B1'],
        ['Institutional Class Shares', 'Institutional Class Share'],
      ])('does not infer a class conflict from %s and %s', (title, other) => {
        const rows = parts.map((row) => ({ ...row, title }));
        expect(dropRepeatedTrades([...rows, total({ title: other })]).kept).toEqual(rows);
      });
    });

    it('keeps the filing with more rows, as it does for equal holdings', () => {
      const director = filing('director', 'Doe Jo', { holders: ['fund one'] });
      const rows = [
        director,
        filing('fund', 'Fund One, L.P.'),
        filing('fund', 'Fund One, L.P.', { shares: 7, sharesAfter: 3 }),
      ];

      expect(counted(rows)).toEqual([['fund', 'director'], ['fund']]);
    });

    it('takes the fund’s filing from the reports when the rows leave it out', () => {
      const directors = ['Doe Jo', 'Roe Al'].map((name) => filing(name, name, names));

      expect(counted(directors)).toHaveLength(2);
      expect(counted(directors, [...directors, fund])).toEqual([['Doe Jo', 'Roe Al']]);
      // Its filing on another trade says nothing of this one.
      for (const change of [{ shares: 1001 }, { price: 43.17 }, { title: 'Class B' }]) {
        expect(counted(directors, [...directors, { ...fund, ...change }])).toHaveLength(2);
      }
    });

    it('names the row counted for one that a later price replaced', () => {
      // Filed again at another price, and then the same trade as the fund's.
      const wrong = filing('wrong', 'Doe Jo', { ...names, filed: '2026-08-11', price: 431.6 });
      const again = { ...wrong, accession: 'again', filed: '2026-08-12', price: 43.16 };

      expect(counted([fund, again, wrong])).toEqual([['fund', 'again', 'wrong']]);
    });

    it('settles 500 filings alike but for their holdings, tied or not', () => {
      const filers = (count: number, change: (i: number) => Change) =>
        Array.from({ length: count }, (_, i) =>
          filing(`f${i}`, `Fund ${i}, L.P.`, { sharesAfter: i, ...change(i) }),
        );

      expect(dropRepeatedTrades(filers(500, () => ({ holders: ['fund 0'] }))).kept).toHaveLength(1);
      expect(dropRepeatedTrades(filers(500, () => ({}))).kept).toHaveLength(500);
    });
  });

  it('never leaves out a row for one it also leaves out', () => {
    // A total, its detail, and one fund’s own filing: every rule applies at once.
    const linked = { ...SALE, indirect: true, holders: ['x'] };
    const rows = [
      { ...linked, accession: 'fund', owners: owner('F'), shares: 200, sharesAfter: 2000 },
      { ...linked, accession: 'total', owners: owner('T'), shares: 300, sharesAfter: 3000 },
      { ...linked, accession: 'detail', owners: owner('D'), shares: 200, sharesAfter: 2000 },
      { ...linked, accession: 'detail', owners: owner('D'), shares: 100, sharesAfter: 1000 },
    ];
    for (const order of [rows, rows.toReversed()]) {
      const { kept: left } = dropRepeatedTrades(order);
      expect(left.reduce((sum, row) => sum + row.shares, 0)).toBe(300);
    }
  });
});

describe('holderNames', () => {
  it.each([
    ['By Berniece Patterson Legacy Trust', ['berniece patterson legacy']],
    ['Held through Silver Lake Partners IV, L.P.', ['silver lake partners iv']],
    ['By Perestroika (Cyprus) Ltd.', ['perestroika cyprus']],
    ['By CANTOR FITZGERALD, L. P.', ['cantor fitzgerald']],
    [
      'held of record by OrbiMed Private Investments VIII, LP ("OPI VIII"). OrbiMed Capital GP VIII LLC is its general partner',
      ['orbimed capital gp viii', 'orbimed private investments viii'],
    ],
    // A trustee for many people says nothing of who the shares belong to.
    [
      'Shares held by Jordan Park Trust Company, LLC, Trustee of The Biswas Trust I u/a/d 11/11/2021',
      ['biswas'],
    ],
    ['Held in an employee benefit trust by IBI Trust Management', []],
    ['By Trust (LES-21)', []],
    ['By LLC jointly owned with spouse', []],
    ['Purchased from Example Lending Solutions, LLC (the "Company")', []],
    ['', []],
  ])('reads %j', (text, names) => {
    expect(holderNames([text], 'Example Lending Solutions, LLC')).toEqual(names);
  });

  it.each([
    [
      'LandBridge Co LLC',
      'by LandBridge Holdings LLC ("LandBridge Holdings")',
      ['landbridge holdings'],
    ],
    ['LandBridge Co LLC', 'interests in LandBridge Company LLC (the "Issuer")', []],
    ['LandBridge Holdings LLC', 'Held by LandBridge Holdings, Inc.', []],
    ['LandBridge Holdings LLC', 'Held by LandBridge LLC', []],
    ['LandBridge Holdings LLC', 'Held by LandBridge Partners LP', ['landbridge partners']],
    [
      'Mountain Lake Acquisition Corp.',
      'By Mountain Lake Acquisition Sponsor LLC',
      ['mountain lake acquisition sponsor'],
    ],
    ['Big Cypress Acquisition Corp.', 'Via Big Cypress Holdings LLC', ['big cypress']],
  ])('at %s, reads %j', (issuer, text, names) => {
    expect(holderNames([text], issuer)).toEqual(names);
  });

  it.each([
    // LL&E Royalty Trust, 0001105838-09-000019: another group's funds, which hold units of their own.
    'with Spruce House Partners LP ("SHP"), Spruce House Capital LLC, general partner of SHP, due to a Joint Filing Agreement dated as of September 2, 2009 among such persons.',
    'The parties to the Joint Filing and Solicitation Agreement are Spruce House Partners LP and others.',
    'Spruce House Partners LP is a party to that joint filing\nagreement.',
  ])('reads no holder in a footnote about a joint filing agreement: %s', (note) => {
    expect(holderNames([note], 'LL&E ROYALTY TRUST')).toEqual([]);
    expect(holderNames(['By Ravenswood Investments III, L.P.', note], 'LL&E')).toEqual([
      'ravenswood investments iii',
    ]);
  });

  it.each([
    // The filers of one joint form, which do hold its shares.
    [
      'This Form 4 is filed jointly by Olesen Value Fund GP LLC and Christian Olesen.',
      ['olesen value fund gp'],
    ],
    [
      'Each is held by FHM V, LLC, a joint filer. Under the partnership agreement it may vote them.',
      ['fhm v'],
    ],
  ])('still reads the holders in %s', (note, names) => {
    expect(holderNames([note], 'Issuer')).toEqual(names);
  });

  it.each([
    'Aa ',
    'Aa, ',
    '(Aa) ',
    '((',
    'LLC ',
    'Trust, ',
    'The ',
    'Aa\n',
    'joint filing ',
    'joint filing agreemen ',
  ])(
    'reads a text of repeated %j in linear time',
    (part) => {
      expectLinearTime(
        (text) => holderNames([text], 'Issuer'),
        (chars) => part.repeat(Math.ceil(chars / part.length)),
        500,
      );
    },
    0,
  );
});

describe('pointsToExhibit', () => {
  it.each<[string[], boolean]>([
    [['See footnotes', 'See Exhibit 99.1 for text of footnote (4).'], true],
    [['See Notes', '', 'Notes are included on Exhibit 99.1 hereto.'], true],
    [['See Footenote', 'See Ex. 99.1'], true],
    [['See Remarks'], false],
    [['See footnote'], false],
    [['See Exhibit 99.1', 'By Trust'], false],
    [['See footnote', 'Held by the Smith family trust.'], false],
    [['See footnote', 'The securities are held directly by the Sponsor.'], false],
    [['By Trust'], false],
    [['See John Smith Trust'], false],
    [['', ''], false],
    [[], false],
  ])('%j → %s', (texts, points) => {
    expect(pointsToExhibit(texts)).toBe(points);
  });

  it.each(['foo', 'note', 'See ', 'See footnote'])(
    'reads a text of repeated %j in linear time',
    (part) => {
      expectLinearTime(
        (text) => pointsToExhibit([`See ${text}`]),
        (chars) => part.repeat(Math.ceil(chars / part.length)),
        500,
      );
    },
    0,
  );
});

describe('joinPeople', () => {
  it('gives everyone in a chain of groups one id, and leaves others alone', () => {
    const person = joinPeople([['a', 'b'], ['c', 'd'], ['b', 'c'], [], ['e']]);

    expect(new Set(['a', 'b', 'c', 'd'].map(person)).size).toBe(1);
    expect(person('e')).toBe('e');
    expect(person('z')).toBe('z');
  });
});
