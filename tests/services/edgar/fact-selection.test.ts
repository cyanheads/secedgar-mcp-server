/**
 * @fileoverview Which facts a filter keeps and in what order, how rows are classified, and what
 * a breakdown check says, over real filings cut to size.
 * @module tests/services/edgar/fact-selection
 */

import { describe, expect, it } from 'vitest';
import {
  axesOf,
  checkBreakdowns,
  factRole,
  markRepeatedSegments,
  memberOn,
  nearbyTags,
  rowTypeOf,
  selectFacts,
} from '@/services/edgar/fact-selection.js';
import type { XbrlDimension, XbrlFact } from '@/services/edgar/xbrl-instance.js';
import { XbrlInstanceParser } from '@/services/edgar/xbrl-instance.js';
import { ADM, APPLE, CITI, fixtureText } from '../../support/xbrl-filings.js';

async function factsOf(filing: { accession: string; cik: string }, file: string) {
  const parser = new XbrlInstanceParser(new AbortController().signal);
  await parser.write(fixtureText(filing, file));
  return parser.finish();
}
const apple = await factsOf(APPLE, 'aapl-20260926_htm.xml');
const citi = await factsOf(CITI, 'c-20251231_htm.xml');
const adm = await factsOf(ADM, 'adm-20100630.xml');

const REVENUE = [
  { tag: 'RevenueFromContractWithCustomerExcludingAssessedTax', taxonomy: 'us-gaap' },
  { tag: 'Revenues', taxonomy: 'us-gaap' },
];

/** `a=B c=D` as dimensions. */
const dims = (text: string): XbrlDimension[] =>
  text
    .split(' ')
    .filter(Boolean)
    .map((pair) => {
      const [axis = '', member = ''] = pair.split('=');
      return { axis, member };
    });
const fact = (
  value: number,
  dimensions = '',
  {
    decimals = 0,
    end = '2025-12-31',
    start = '2025-01-01',
    tag = 'us-gaap:Revenues',
    unit = 'USD',
  }: {
    decimals?: number | undefined;
    end?: string;
    start?: string | undefined;
    tag?: string;
    unit?: string;
  } = {},
): XbrlFact => {
  const [taxonomy = '', name = ''] = tag.split(':');
  return {
    kind: 'number',
    value,
    decimals,
    unit,
    tag: name,
    taxonomy,
    context: { dimensions: dims(dimensions), periodEnd: end, periodStart: start },
  };
};
const SEGMENT = 'us-gaap:StatementBusinessSegmentsAxis';
const CONSOLIDATION = 'srt:ConsolidationItemsAxis';

describe('rowTypeOf', () => {
  it.each([
    ['', 'total'],
    ['srt:ProductOrServiceAxis=a:Phone', 'breakdown'],
    ['us-gaap:DebtInstrumentAxis=a:Notes', 'breakdown'],
    [`${CONSOLIDATION}=us-gaap:OperatingSegmentsMember ${SEGMENT}=a:China`, 'breakdown'],
    [
      `ifrs-full:SegmentConsolidationItemsAxis=ifrs-full:ReportableSegmentsMember ifrs-full:SegmentsAxis=a:X`,
      'breakdown',
    ],
    [`${CONSOLIDATION}=us-gaap:IntersegmentEliminationMember ${SEGMENT}=a:China`, 'cross_tab'],
    [`${CONSOLIDATION}=us-gaap:CorporateNonSegmentMember`, 'reconciling'],
    [`${CONSOLIDATION}=us-gaap:OperatingSegmentsMember`, 'subtotal'],
    ['us-gaap:SubsegmentsConsolidationItemsAxis=us-gaap:ReportableSubsegmentsMember', 'subtotal'],
    [`${CONSOLIDATION}=srt:ReportableGeographicalComponentsMember`, 'subtotal'],
    [
      `${CONSOLIDATION}=srt:ReportableGeographicalComponentsMember srt:StatementGeographicalAxis=country:US`,
      'breakdown',
    ],
    [
      `${CONSOLIDATION}=srt:ReportableGeographicalComponentsMember srt:StatementGeographicalAxis=country:US ${SEGMENT}=a:Retail`,
      'cross_tab',
    ],
    [`srt:ProductOrServiceAxis=a:Phone ${SEGMENT}=a:China`, 'cross_tab'],
    [
      `${CONSOLIDATION}=us-gaap:OperatingSegmentsMember srt:ProductOrServiceAxis=a:Phone ${SEGMENT}=a:China`,
      'cross_tab',
    ],
  ])('reads "%s" as %s', (dimensions, expected) => {
    expect(
      rowTypeOf({ dimensions: dims(dimensions), periodEnd: undefined, periodStart: undefined }),
    ).toBe(expected);
  });
});

describe('repeated segments', () => {
  const side = `${CONSOLIDATION}=us-gaap:OperatingSegmentsMember`;
  const segment = `${SEGMENT}=a:A`;
  const marked = `${segment} ${side}`;
  it('requires the same figure, period, unit and segment, with only a marker added', () => {
    const facts = markRepeatedSegments([
      fact(10, marked),
      fact(10, segment),
      fact(11, marked),
      fact(10, marked, { end: '2024-12-31' }),
      fact(10, marked, { start: '2025-10-01' }),
      fact(10, marked, { unit: 'EUR' }),
      fact(10, marked, { tag: 'x:Revenues' }),
      fact(10, marked, { tag: 'us-gaap:Assets' }),
      fact(10, `${SEGMENT}=a:B ${side}`),
      fact(10, `srt:SegmentsAxis=a:A ${side}`),
      fact(10, `${marked} srt:ProductOrServiceAxis=a:Phone`),
      fact(10, `${segment} ${CONSOLIDATION}=us-gaap:IntersegmentEliminationMember`),
    ]);
    expect(facts.map(factRole)).toEqual([
      'duplicate',
      ...Array(9).fill('breakdown'),
      'cross_tab',
      'cross_tab',
    ]);
  });

  it.each([
    [
      'ifrs-full:SegmentsAxis',
      'ifrs-full:SegmentConsolidationItemsAxis',
      'ifrs-full:ReportableSegmentsMember',
    ],
    [
      'us-gaap:SubsegmentsAxis',
      'us-gaap:SubsegmentsConsolidationItemsAxis',
      'us-gaap:ReportableSubsegmentsMember',
    ],
  ])('keeps both contexts on %s', (axis, marker, member) => {
    const facts = markRepeatedSegments([
      fact(0, `${axis}=a:A`),
      fact(0, `${marker}=${member} ${axis}=a:A`),
    ]);
    expect(facts.map(factRole)).toEqual(['breakdown', 'duplicate']);
    expect(checkBreakdowns(facts, facts)).toEqual([]);
  });
});

describe('selectFacts', () => {
  it('returns every fact in document order with no filter', () => {
    expect(selectFacts(apple, {})).toEqual(apple);
  });

  it.each([
    ['Apple by product', apple, 'product', 18],
    ['Apple by segment', apple, 'segment', 18],
    ['Apple by region', apple, 'geography', 9],
    ['Citigroup by segment, with what reconciles', citi, 'segment', 21],
    ['Citigroup by region', citi, 'geography', 12],
    ['ADM by segment', adm, 'segment', 15],
    ['ADM by region', adm, 'geography', 9],
  ])('keeps %s', (_, facts, axis, rows) => {
    expect(selectFacts(facts, { axis, tags: REVENUE })).toHaveLength(rows);
  });

  it.each([
    'Product',
    ' products ',
    'services',
    'srt:ProductOrServiceAxis',
    'ProductOrServiceAxis',
    'productorservice',
    'us-gaap:ProductOrServiceAxis',
  ])('reads the axis "%s" as the product one', (axis) => {
    expect(selectFacts(apple, { axis, tags: REVENUE })).toHaveLength(18);
  });

  it.each(['regions', 'country', 'Geographic'])('reads the axis "%s" as geography', (axis) => {
    expect(selectFacts(apple, { axis, tags: REVENUE })).toHaveLength(9);
  });

  it('finds nothing on an axis the filing lacks', () => {
    for (const axis of ['DebtInstrumentAxis', 'constructor', '', 'Axis']) {
      expect(selectFacts(apple, { axis, tags: REVENUE })).toEqual([]);
    }
  });

  it('matches a tag in one namespace, or in any', () => {
    const facts = [fact(1, '', { tag: 'ifrs-full:Revenue' }), fact(2, '', { tag: 'x:Revenue' })];
    expect(selectFacts(facts, { tags: [{ tag: 'Revenue' }] })).toHaveLength(2);
    expect(selectFacts(facts, { tags: [{ tag: 'Revenue', taxonomy: 'x' }] })).toEqual([facts[1]]);
    expect(selectFacts(facts, { tags: [{ tag: 'revenue', taxonomy: 'IFRS-full' }] })).toEqual([
      facts[0],
    ]);
  });

  it('lists the newest period first, the longer one of two that end together, then by row type', () => {
    const quarter = { start: '2025-10-01' };
    const facts = [
      fact(1, `a:X=a:1 b:Y=b:1`),
      fact(2, 'a:X=a:1'),
      fact(3, '', quarter),
      fact(4, '', { end: '2024-12-31', start: '2024-01-01' }),
      fact(5, `${CONSOLIDATION}=us-gaap:CorporateNonSegmentMember`),
      fact(6),
      fact(7, 'a:X=a:0'),
    ];
    const listed = selectFacts(facts, { tags: [{ tag: 'Revenues' }] });
    expect(listed.map((f) => f.kind === 'number' && f.value)).toEqual([6, 2, 7, 5, 1, 3, 4]);
  });
});

describe('checkBreakdowns', () => {
  const check = (facts: XbrlFact[], axis: string) =>
    checkBreakdowns(selectFacts(facts, { axis, tags: REVENUE }), facts).map(
      ({ companyTotal, periodEnd, result, rowsSum }) => [periodEnd, rowsSum, companyTotal, result],
    );

  it('says where a subtotal sits beside its parts, and where the parts add up', () => {
    expect(check(apple, 'product')).toEqual([
      ['2026-09-26', 834_367_000_000, 478_834_000_000, 'exceeds_total'],
      ['2025-09-27', 723_164_000_000, 416_161_000_000, 'exceeds_total'],
      ['2024-09-28', 685_901_000_000, 391_035_000_000, 'exceeds_total'],
    ]);
    expect(check(apple, 'segment')[0]).toEqual([
      '2026-09-26',
      478_834_000_000,
      478_834_000_000,
      'adds_up',
    ]);
  });

  it("reaches a bank's total with the figures that reconcile its segments", () => {
    expect(check(citi, 'segment')[0]).toEqual([
      '2025-12-31',
      80_971_000_000,
      85_225_000_000,
      'adds_up_with_reconciling',
    ]);
    // Those figures belong to segments alone.
    expect(check(citi, 'geography')[0]?.[3]).toBe('exceeds_total');
  });

  const parts = [fact(60, `${SEGMENT}=a:A`), fact(30, `${SEGMENT}=a:B`)];
  it('keeps geographic subtotals out of segment reconciliation', () => {
    const all = [
      ...parts,
      fact(10, `${CONSOLIDATION}=srt:ReportableGeographicalComponentsMember`),
      fact(100),
    ];
    expect(check(all, 'segment')[0]?.[3]).toBe('below_total');
  });

  it.each([
    [1, 1, 1, 'exceeds_total'],
    [-1, -1, -1, 'exceeds_total'],
    [0, 0, 1, 'below_total'],
    [0, 0, 0, 'adds_up'],
    [2, 1, 4, 'adds_up'],
  ] as const)('checks %i and %i against %i at unit precision', (a, b, total, result) => {
    const all = [fact(a, `${SEGMENT}=a:A`), fact(b, `${SEGMENT}=a:B`), fact(total)];
    expect(check(all, 'segment')[0]?.[3]).toBe(result);
  });

  it('rejects a whole-row gap even after reconciliation', () => {
    const all = [
      fact(1, `${SEGMENT}=a:A`),
      fact(1, `${SEGMENT}=a:B`),
      fact(1, `${CONSOLIDATION}=us-gaap:CorporateNonSegmentMember`),
      fact(4),
    ];
    expect(check(all, 'segment')[0]?.[3]).toBe('below_total');
  });
  it.each<[string, XbrlFact[], string]>([
    ['a sum short of the total', [...parts, fact(100)], 'below_total'],
    [
      'a total rounded further than its parts',
      [...parts, fact(94, '', { decimals: -1 })],
      'adds_up',
    ],
    ['a total just past that', [...parts, fact(97, '', { decimals: -1 })], 'below_total'],
    [
      'small parts whose rounding could hide a whole one of them',
      [2, 1, 1, 0].map((n) => fact(n, `${SEGMENT}=a:P${n}`, { decimals: 0 })).concat(fact(2)),
      'exceeds_total',
    ],
    [
      'small parts one last place off',
      [2, 1, 1].map((n) => fact(n, `${SEGMENT}=a:P${n}`)).concat(fact(5)),
      'adds_up',
    ],
    [
      'many parts a little off a large total',
      Array.from({ length: 40 }, (_, n) => fact(100, `${SEGMENT}=a:P${n}`)).concat(fact(4010)),
      'adds_up',
    ],
    ['no total', parts, 'no_total'],
    ['a total for other dates', [...parts, fact(90, '', { start: '2025-10-01' })], 'no_total'],
    ['a total in another unit', [...parts, fact(90, '', { unit: 'EUR' })], 'no_total'],
    ['two totals that differ', [...parts, fact(90), fact(95)], 'no_total'],
    ['a loss', [fact(-60, `${SEGMENT}=a:A`), fact(-30, `${SEGMENT}=a:B`), fact(-90)], 'adds_up'],
    [
      'a loss counted twice',
      [fact(-90, `${SEGMENT}=a:All`), fact(-60, `${SEGMENT}=a:A`), fact(-90)],
      'exceeds_total',
    ],
    [
      'part of a loss',
      [fact(-20, `${SEGMENT}=a:A`), fact(-30, `${SEGMENT}=a:B`), fact(-90)],
      'below_total',
    ],
    [
      "the segments' own sum beside them",
      [
        ...parts,
        fact(90, `${CONSOLIDATION}=us-gaap:OperatingSegmentsMember`),
        fact(10, `${CONSOLIDATION}=us-gaap:CorporateNonSegmentMember`),
        fact(100),
      ],
      'adds_up_with_reconciling',
    ],
  ])('settles %s', (_, facts, result) => {
    expect(checkBreakdowns(facts, facts).map((c) => c.result)).toEqual([result]);
  });

  it('adds up exactly the rows called breakdown and reconciling', () => {
    const all = [
      ...parts,
      fact(90, `${CONSOLIDATION}=us-gaap:OperatingSegmentsMember`),
      fact(10, `${CONSOLIDATION}=us-gaap:CorporateNonSegmentMember`),
      fact(-5, `${CONSOLIDATION}=us-gaap:IntersegmentEliminationMember`),
      fact(-5, `${CONSOLIDATION}=us-gaap:IntersegmentEliminationMember ${SEGMENT}=a:A`),
      fact(95),
    ];
    expect(checkBreakdowns(all, all)[0]?.result).toBe('adds_up_with_reconciling');
    const added = all.filter(({ context }) =>
      ['breakdown', 'reconciling'].includes(rowTypeOf(context)),
    );
    expect(added.reduce((sum, f) => sum + (f.kind === 'number' ? f.value : 0), 0)).toBe(95);
  });

  it('leaves the company total out when it is not known', () => {
    expect(checkBreakdowns(parts, parts)[0]).not.toHaveProperty('companyTotal');
  });

  it('checks a breakdown over the whole filing, not the page alone', () => {
    const all = [...parts, fact(90)];
    expect(checkBreakdowns(all.slice(0, 1), all)).toMatchObject([
      { rowsSum: 90, result: 'adds_up' },
    ]);
    expect(checkBreakdowns([fact(90)], all)).toEqual([]);
  });

  it('checks no single part, rate, price, or cross-tab', () => {
    for (const facts of [
      [fact(60, `${SEGMENT}=a:A`), fact(100)],
      [1, 2].map((n) => fact(n, `${SEGMENT}=a:${n}`, { unit: 'pure' })),
      [1, 2].map((n) => fact(n, `${SEGMENT}=a:${n}`, { unit: 'USD/shares' })),
      [1, 2].map((n) => fact(n, `${SEGMENT}=a:${n} b:Y=b:1`)),
    ]) {
      expect(checkBreakdowns(facts, facts)).toEqual([]);
    }
  });

  it('sums decimals without showing the error of a double', () => {
    const cents = [
      fact(0.1, `${SEGMENT}=a:A`, { decimals: 1 }),
      fact(0.2, `${SEGMENT}=a:B`, { decimals: 1 }),
    ];
    expect(checkBreakdowns(cents, cents)[0]?.rowsSum).toBe(0.3);
  });
});

describe('what an error can offer', () => {
  it('lists axes by how many facts use them', () => {
    const axes = axesOf(selectFacts(apple, { tags: REVENUE }));
    expect(axes).toContainEqual({ axis: 'srt:ProductOrServiceAxis', facts: 18, members: 6 });
    expect(axes.map(({ facts }) => facts)).toEqual(
      axes.map(({ facts }) => facts).sort((a, b) => b - a),
    );
    expect(axes.map(({ axis }) => axis)).toContain(SEGMENT);
  });

  it('names a tag with the same company-wide value first, then those sharing a word', () => {
    const net = 'x:NetTake';
    const facts = [
      fact(100),
      fact(100, '', { tag: net }),
      fact(60, `${SEGMENT}=a:A`, { tag: net }),
      fact(5, `${SEGMENT}=a:A`, { tag: 'x:RevenuesFromOthers' }),
      fact(5, `${SEGMENT}=a:A`, { tag: 'x:Assets' }),
      fact(5, '', { tag: 'x:RevenuesElsewhere' }),
    ];
    const asked = { concept: 'revenue', tags: [{ tag: 'Revenues' }] };
    expect(nearbyTags(facts, { ...asked, axis: 'segment' })).toEqual({
      sameTotal: [net],
      alike: ['x:RevenuesFromOthers'],
    });
    expect(nearbyTags(facts, asked)).toEqual({
      sameTotal: [net],
      alike: ['x:RevenuesFromOthers', 'x:RevenuesElsewhere'],
    });
    expect(nearbyTags(facts, { ...asked, axis: 'product' })).toEqual({ sameTotal: [], alike: [] });
  });

  it('gives the member on an axis of each kind', () => {
    const context = {
      dimensions: dims(`${SEGMENT}=a:China srt:ProductOrServiceAxis=a:Phone`),
      periodEnd: undefined,
      periodStart: undefined,
    };
    expect([
      memberOn(context, 'segment'),
      memberOn(context, 'product'),
      memberOn(context, 'geography'),
    ]).toEqual(['a:China', 'a:Phone', undefined]);
  });
});
