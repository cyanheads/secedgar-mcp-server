/**
 * @fileoverview The facts read from an XBRL instance: values, dates, dimensions, repeats, and
 * how the parse shares the thread. Fixtures are elements copied out of real instances.
 * @module tests/services/edgar/xbrl-instance
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type XbrlFact, XbrlInstanceParser } from '@/services/edgar/xbrl-instance.js';
import { UnreadableXmlError, XML_SLICE_CHARS } from '@/services/edgar/xml-slices.js';
import { expectLinearTimeAsync } from '../../support/async-linear-time.js';

const never = new AbortController().signal;
async function parseXbrlInstance(xml: string, signal: AbortSignal): Promise<XbrlFact[]> {
  const parser = new XbrlInstanceParser(signal);
  await parser.write(xml);
  return parser.finish();
}
const fixture = (path: string) =>
  readFileSync(new URL(`../../fixtures/xbrl/${path}`, import.meta.url), 'utf8');
const APPLE = fixture('0000320193-26-000026/aapl-20260926_htm.xml');

const CONTEXTS = `
  <context id="fy"><entity><identifier scheme="http://www.sec.gov/CIK">0000000001</identifier></entity>
    <period><startDate>2025-01-01</startDate><endDate>2025-12-31</endDate></period></context>
  <context id="end"><entity><identifier scheme="http://www.sec.gov/CIK">0000000001</identifier></entity>
    <period><instant>2025-12-31</instant></period></context>
  <unit id="usd"><measure>iso4217:USD</measure></unit>`;
const instance = (body: string) =>
  `<?xml version="1.0"?><xbrl xmlns:us-gaap="http://fasb.org/us-gaap/2025">${CONTEXTS}${body}</xbrl>`;
const parse = (body: string) => parseXbrlInstance(instance(body), never);
/** What a fact says, without where it stands. */
const reading = (fact: XbrlFact) => {
  if (fact.kind === 'number') return fact.value;
  if (fact.kind === 'text') return fact.text;
  return fact.kind === 'html' ? { html: fact.textLength } : null;
};
const values = (facts: XbrlFact[]) => facts.map(reading);
const cash = (value: string, decimals: string, context = 'end') =>
  `<us-gaap:Cash contextRef="${context}" unitRef="usd" decimals="${decimals}">${value}</us-gaap:Cash>`;

describe('XbrlInstanceParser', () => {
  it('reads a fact with its dates, unit, and dimensions, sorted by axis', async () => {
    const facts = await parseXbrlInstance(APPLE, never);
    const iphone = facts.filter(({ context }) =>
      context.dimensions.some(({ member }) => member === 'aapl:IPhoneMember'),
    );
    expect(iphone[0]).toEqual({
      kind: 'number',
      taxonomy: 'us-gaap',
      tag: 'RevenueFromContractWithCustomerExcludingAssessedTax',
      value: 254_098_000_000,
      decimals: -6,
      unit: 'USD',
      context: {
        dimensions: [{ axis: 'srt:ProductOrServiceAxis', member: 'aapl:IPhoneMember' }],
        periodStart: '2025-09-28',
        periodEnd: '2026-09-26',
      },
    });
    const china = facts.find(
      ({ context, kind }) =>
        kind === 'number' &&
        context.dimensions.some(({ member }) => member === 'aapl:GreaterChinaSegmentMember'),
    );
    expect(china?.context.dimensions).toEqual([
      { axis: 'srt:ConsolidationItemsAxis', member: 'us-gaap:OperatingSegmentsMember' },
      { axis: 'us-gaap:StatementBusinessSegmentsAxis', member: 'aapl:GreaterChinaSegmentMember' },
    ]);
  });

  it('reads units, exact and empty values, typed members, and HTML by length', async () => {
    const facts = await parseXbrlInstance(APPLE, never);
    const named = (tag: string) => facts.filter((fact) => fact.tag === tag);
    expect(named('EarningsPerShareDiluted')[0]).toMatchObject({ unit: 'USD/shares', decimals: 2 });
    expect(named('NumberOfSignificantVendors')[0]).toMatchObject({
      taxonomy: 'aapl',
      unit: 'aapl:Vendor',
      value: 2,
      decimals: undefined,
    });
    expect(named('CommitmentsAndContingencies').map(({ kind }) => kind)).toEqual(['nil', 'nil']);
    const [html] = named('CybersecurityRiskRoleOfManagementTextBlock');
    expect(html?.kind).toBe('html');
    expect(html).not.toHaveProperty('text');
    expect(named('RevenueRemainingPerformanceObligationPercentage')[0]?.context.dimensions).toEqual(
      [
        {
          axis: 'us-gaap:RevenueRemainingPerformanceObligationExpectedTimingOfSatisfactionStartDateAxis',
          member: '2026-09-27',
        },
      ],
    );
  });

  it('reads an instance from before inline XBRL, whatever prefix its own elements have', async () => {
    const adm = await parseXbrlInstance(fixture('0000007084-10-000043/adm-20100630.xml'), never);
    expect(adm.find(({ tag }) => tag === 'Revenues')).toMatchObject({
      taxonomy: 'us-gaap',
      unit: 'USD',
    });
    expect(adm.find(({ tag }) => tag === 'EntityRegistrantName')).toMatchObject({
      kind: 'text',
      unit: undefined,
    });
  });

  it('resolves contexts and units defined after the facts that use them', async () => {
    const facts = await parseXbrlInstance(
      `<xbrl>${cash('5', '0')}<us-gaap:Name contextRef="fy"> A &amp; B </us-gaap:Name>${CONTEXTS}</xbrl>`,
      never,
    );
    expect(facts).toMatchObject([
      { value: 5, unit: 'USD', context: { periodStart: undefined, periodEnd: '2025-12-31' } },
      { text: 'A & B', context: { periodStart: '2025-01-01', periodEnd: '2025-12-31' } },
    ]);
  });

  it('keeps the values that are not plain numbers apart', async () => {
    const facts = await parse(
      `${cash('-1.50', 'INF')}
       <us-gaap:Cash contextRef="fy" unitRef="usd" xsi:nil="1"/>
       <us-gaap:Blank contextRef="fy"></us-gaap:Blank>
       <us-gaap:Less contextRef="fy">a &lt; b</us-gaap:Less>
       <us-gaap:Block contextRef="fy">Heading &lt;p class="x"&gt;text&lt;/p&gt;</us-gaap:Block>
       <us-gaap:Data contextRef="fy"><![CDATA[<b>x</b>]]></us-gaap:Data>`,
    );
    expect(values(facts)).toEqual([-1.5, null, '', 'a < b', { html: 29 }, { html: 8 }]);
    expect(facts[0]).toMatchObject({ decimals: undefined });
    expect(facts[1]).toMatchObject({ unit: 'USD' });
  });

  it('reads a document in pieces cut anywhere as it reads it whole', async () => {
    const parser = new XbrlInstanceParser(never);
    for (let at = 0; at < APPLE.length; at += 997) await parser.write(APPLE.slice(at, at + 997));
    expect(parser.finish()).toEqual(await parseXbrlInstance(APPLE, never));
  });

  it('names a unit by its measures', async () => {
    const facts = await parse(
      `<unit id="rate"><divide><unitNumerator><measure>iso4217:USD</measure></unitNumerator>
         <unitDenominator><measure>utr:bbl</measure></unitDenominator></divide></unit>
       <unit id="area"><measure>x:ft</measure><measure>x:ft</measure></unit>
       <us-gaap:Price contextRef="end" unitRef="rate" decimals="2">70.10</us-gaap:Price>
       <us-gaap:Area contextRef="end" unitRef="area" decimals="0">9</us-gaap:Area>
       ${cash('1', '0')}`,
    );
    expect(facts.map(({ unit }) => unit)).toEqual(['USD/utr:bbl', 'x:ft*x:ft', 'USD']);
  });
});

describe('repeats of a fact', () => {
  it('merges a figure and its rounded form, keeping the precise one where the first stood', async () => {
    const facts = await parseXbrlInstance(APPLE, never);
    const unrecognized = facts.filter(({ tag }) => tag === 'UnrecognizedTaxBenefits');
    expect(unrecognized.filter(({ context }) => context.periodEnd === '2025-09-27')).toMatchObject([
      { value: 23_242_000_000, decimals: -6 },
    ]);

    const placed = await parse(
      `${cash('6000000', '-6')}<us-gaap:Other contextRef="end">x</us-gaap:Other>${cash('6200000', '-5')}`,
    );
    expect(values(placed)).toEqual([6_200_000, 'x']);
  });

  it('keeps two loans filed under one identifier', async () => {
    const facts = await parseXbrlInstance(
      fixture('0001803498-26-000014/bcred-20251231_htm.xml'),
      never,
    );
    const jayhawk = facts.filter(
      ({ context, tag }) =>
        tag === 'InvestmentOwnedAtFairValue' &&
        context.dimensions[0]?.member === 'Jayhawk Buyer, LLC | Non-Affiliated Issuer',
    );
    expect(values(jayhawk)).toEqual([218_185_000, 6_161_000]);
  });

  it.each([
    ['equal values', [cash('5', '0'), cash('5', '0')], [5]],
    ['equal values, one said to be exact', [cash('5', '0'), cash('5.0', 'INF')], [5]],
    ['the edge of what rounding allows', [cash('2.5', 'INF'), cash('3', '0')], [2.5]],
    ['past that edge', [cash('2.4', 'INF'), cash('3', '0')], [2.4, 3]],
    ['neighbors at one precision', [cash('3', '0'), cash('4', '0')], [3, 4]],
    [
      'two figures one rounded form fits',
      [cash('5.8', '1'), cash('6', '0'), cash('6.2', '1')],
      [5.8, 6.2],
    ],
    ['other dates', [cash('5', '0'), cash('5', '0', 'fy')], [5, 5]],
    [
      'no value and a value',
      ['<us-gaap:Cash contextRef="end" unitRef="usd" xsi:nil="true"/>', cash('0', '0')],
      [null, 0],
    ],
    [
      'text but for its spacing',
      ['<a:T contextRef="fy">x  y</a:T>', '<a:T contextRef="fy">x\ny</a:T>'],
      ['x  y'],
    ],
    [
      'different text',
      ['<a:T contextRef="fy">x</a:T>', '<a:T contextRef="fy">X</a:T>'],
      ['x', 'X'],
    ],
    [
      'one name in two namespaces',
      ['<a:T contextRef="fy">x</a:T>', '<b:T contextRef="fy">x</b:T>'],
      ['x', 'x'],
    ],
  ])('settles %s', async (_, body, expected) => {
    expect(values(await parse(body.join('')))).toEqual(expected);
    // The order the document prints them in changes nothing but the order they come back in.
    const reversed = values(await parse([...body].reverse().join('')));
    expect(reversed).toHaveLength(expected.length);
  });

  it('reads two contexts with one content as one', async () => {
    const twin = CONTEXTS.replaceAll('id="end"', 'id="end2"').replaceAll('id="fy"', 'id="fy2"');
    const facts = await parse(`${twin}${cash('5', '0')}${cash('5', '0', 'end2')}`);
    expect(values(facts)).toEqual([5]);
  });
});

describe('a document that is not a whole instance', () => {
  it.each([
    ['another kind of XML', '<html><body/></html>'],
    ['no markup', 'Service unavailable'],
    ['nothing', ''],
    ['an instance of no facts', instance('')],
    ['a cut-off end', instance(cash('5', '0')).slice(0, -20)],
    ['a missing closing tag', instance(cash('5', '0')).replace('</xbrl>', '')],
    ['a context it lacks', instance(cash('5', '0', 'gone'))],
    ['a unit it lacks', instance(cash('5', '0').replace('usd', 'gone'))],
    ['nesting past any real one', instance('<a>'.repeat(600) + '</a>'.repeat(600))],
  ])('is refused: %s', async (_, xml) => {
    await expect(parseXbrlInstance(xml, never)).rejects.toBeInstanceOf(UnreadableXmlError);
  });
});

describe('sharing the thread', () => {
  const large = instance(cash('5', '0').repeat(Math.ceil((8 * XML_SLICE_CHARS) / 80)));

  it('gives the event loop a turn after each slice', async () => {
    let turns = 0;
    let parsing = true;
    const count = () => {
      turns++;
      if (parsing) setImmediate(count);
    };
    setImmediate(count);
    await parseXbrlInstance(large, never);
    parsing = false;
    expect(turns).toBeGreaterThanOrEqual(Math.floor(large.length / XML_SLICE_CHARS));
  });

  it("stops at the caller's cancel, with its reason", async () => {
    const caller = new AbortController();
    const reason = new Error('gone');
    let turns = 0;
    let parsing = true;
    const count = () => {
      if (++turns === 2) caller.abort(reason);
      if (parsing) setImmediate(count);
    };
    setImmediate(count);
    await expect(parseXbrlInstance(large, caller.signal)).rejects.toBe(reason);
    parsing = false;
    expect(turns).toBeLessThan(6);
  });

  it('starts nothing for a call already cancelled', async () => {
    await expect(parseXbrlInstance(large, AbortSignal.abort('gone'))).rejects.toBe('gone');
  });
});

describe('linear time', () => {
  const quietly = (xml: string) => parseXbrlInstance(xml, never).catch(() => undefined);
  const text = (body: string) => instance(`<a:T contextRef="fy">${body}</a:T>`);
  it.each<[string, (chars: number) => string]>([
    ['unclosed elements', (n) => instance('<a>'.repeat(n / 3))],
    ['closing tags under deep nesting', (n) => instance('<a>'.repeat(500) + '</b>'.repeat(n / 4))],
    ['open brackets', (n) => `<xbrl>${'<'.repeat(n)}`],
    ['entities in text', (n) => text('&lt;a'.repeat(n / 5))],
    ['one tag that never closes', (n) => text(`&lt;a${'x'.repeat(n)}`)],
    ['one line that breaks at its end', (n) => text(`${'x &lt;a '.repeat(n / 8)}\ny`)],
    ['blank lines', (n) => text(`x${'  \r\n'.repeat(n / 4)}y`)],
    [
      'values that disagree',
      (n) => instance(Array.from({ length: n / 80 }, (_, i) => cash(String(i * 3), '0')).join('')),
    ],
    [
      'contexts of their own',
      (n) => instance(CONTEXTS.replaceAll(/id="\w+"/g, 'id="z"').repeat(n / CONTEXTS.length)),
    ],
    [
      'one element of many attributes',
      (n) =>
        instance(
          `<a:T contextRef="fy" ${Array.from({ length: n / 10 }, (_, i) => `a${i}="1"`).join(' ')}/>`,
        ),
    ],
  ])(
    'holds for %s',
    async (_, build) => {
      await expectLinearTimeAsync(quietly, build, 2_000);
    },
    0,
  );
});
