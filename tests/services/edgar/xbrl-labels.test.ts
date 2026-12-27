/**
 * @fileoverview The labels read for an instance's tags, axes, and members, from SEC's
 * MetaLinks.json and from a label linkbase.
 * @module tests/services/edgar/xbrl-labels
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { linkbaseLabels, metaLinksLabels } from '@/services/edgar/xbrl-labels.js';
import { UnreadableXmlError } from '@/services/edgar/xml-slices.js';
import { expectLinearTimeAsync } from '../../support/async-linear-time.js';

const never = new AbortController().signal;
const fixture = (path: string) =>
  readFileSync(new URL(`../../fixtures/xbrl/${path}`, import.meta.url), 'utf8');

/** A MetaLinks.json describing one element, under these languages and roles. */
const metaLinks = (lang: Record<string, Record<string, string>>, documents = 'x-1.htm') =>
  JSON.stringify({
    version: '2.2',
    instance: {
      [documents]: {
        nsprefix: 'x',
        tag: {
          x_OneMember: {
            localname: 'OneMember',
            lang: Object.fromEntries(Object.entries(lang).map(([code, role]) => [code, { role }])),
          },
        },
      },
    },
  });

describe('metaLinksLabels', () => {
  it('gives the short label of members, axes, and tags', () => {
    const label = metaLinksLabels(
      fixture('0000320193-26-000026/MetaLinks.json'),
      'aapl-20260926_htm.xml',
    );
    expect(label('aapl:IPhoneMember')).toBe('iPhone');
    expect(label('aapl:GreaterChinaSegmentMember')).toBe('Greater China');
    expect(label('srt:ProductOrServiceAxis')).toBe('Product and Service');
    expect(label('us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax')).toBe('Net sales');
    expect(label('aapl:NoSuchMember')).toBeUndefined();
  });

  it('finds an instance among several documents of one key, and tells instances apart', () => {
    const citi = fixture('0000831001-26-000011/MetaLinks.json');
    expect(metaLinksLabels(citi, 'c-20251231_htm.xml')('c:BankingSegmentMember')).toBe('Banking');
    const two = metaLinks({ 'en-us': { label: 'One [Member]' } }, 'y-1.htm x-1.htm');
    expect(metaLinksLabels(two, 'x-1_htm.xml')('x:OneMember')).toBe('One');
    expect(metaLinksLabels(two, 'z-1_htm.xml')('x:OneMember')).toBeUndefined();
  });

  it.each([
    [
      'escaped text',
      { 'en-us': { terseLabel: 'Consumer &amp; Retail &lt;1' } },
      'Consumer & Retail <1',
    ],
    ['the 2019 language key', { 'en-US': { terseLabel: 'One' } }, 'One'],
    [
      'English over another language',
      { fr: { terseLabel: 'Un' }, 'en-us': { label: 'One' } },
      'One',
    ],
    ['another language alone', { fr: { terseLabel: 'Un' } }, 'Un'],
    ['a standard label, less its kind', { 'en-us': { label: 'One [Member]' } }, 'One'],
    ['a kind inside a label', { 'en-us': { label: '[Member] list' } }, '[Member] list'],
    ['a label that is only a kind', { 'en-us': { label: '[Domain]' } }, undefined],
    ['no label', { 'en-us': { documentation: 'About one' } }, undefined],
  ])('reads %s', (_, lang, expected) => {
    expect(metaLinksLabels(metaLinks(lang), 'x-1_htm.xml')('x:OneMember')).toBe(expected);
  });

  it.each([
    ['no JSON', '<html></html>'],
    ['JSON of another shape', '{"instance":[]}'],
  ])('throws for %s', (_, json) => {
    expect(() => metaLinksLabels(json, 'x-1_htm.xml')).toThrow();
  });
});

const linkbase = (...links: string[]) =>
  `<link:linkbase>${links.map((link) => `<link:labelLink>${link}</link:labelLink>`).join('')}</link:linkbase>`;
const loc = (id: string, key = id) => `<link:loc xlink:href="x.xsd#${id}" xlink:label="${key}"/>`;
const arc = (from: string, to: string) => `<link:labelArc xlink:from="${from}" xlink:to="${to}"/>`;
const label = (key: string, text: string, role = 'label', lang = 'en-US') =>
  `<link:label xlink:label="${key}" xlink:role="http://www.xbrl.org/2003/role/${role}" xml:lang="${lang}">${text}</link:label>`;

describe('linkbaseLabels', () => {
  it('gives the labels of a filing from before inline XBRL', async () => {
    const lookup = await linkbaseLabels(
      fixture('0000007084-10-000043/adm-20100630_lab.xml'),
      never,
    );
    expect(lookup('adm:OilseedsProcessingMember')).toBe('Oilseeds Processing');
    expect(lookup('adm:ReconcilingItemsMember')).toBe('Intersegment elimination and Corporate');
    expect(lookup('country:DE')).toBe('Germany');
  });

  it.each([
    [
      'the short label over the standard one',
      [label('l', 'One [Member]'), label('l', 'Uno', 'terseLabel')],
      'Uno',
    ],
    [
      'no other role',
      [label('l', 'About', 'documentation'), label('l', 'Total', 'totalLabel')],
      undefined,
    ],
    ['English, in either order', [label('l', 'Un', 'label', 'fr'), label('l', 'One')], 'One'],
    ['text escaped once', [label('l', 'A &amp; B')], 'A & B'],
  ])('reads %s', async (_, labels, expected) => {
    for (const ordered of [labels, [...labels].reverse()]) {
      const xml = linkbase(arc('e', 'l') + ordered.join('') + loc('x_OneMember', 'e'));
      expect((await linkbaseLabels(xml, never))('x:OneMember')).toBe(expected);
    }
  });

  it('joins names only inside the link that gives them', async () => {
    const xml = linkbase(
      loc('x_One', 'e') + label('l', 'One') + arc('e', 'l'),
      loc('x_Two', 'e') + label('l', 'Two') + arc('e', 'l'),
    );
    const lookup = await linkbaseLabels(xml, never);
    expect([lookup('x:One'), lookup('x:Two')]).toEqual(['One', 'Two']);
  });

  it('prefers English across the labels an element is joined to', async () => {
    const xml = linkbase(
      loc('x_One', 'e') +
        label('a', 'Un', 'label', 'fr') +
        label('b', 'One') +
        arc('e', 'a') +
        arc('e', 'b'),
    );
    expect((await linkbaseLabels(xml, never))('x:One')).toBe('One');
  });

  it('refuses a document cut short, or of another kind, and stops for a cancel', async () => {
    const xml = linkbase(loc('x_One'));
    await expect(linkbaseLabels(xml.slice(0, -9), never)).rejects.toBeInstanceOf(
      UnreadableXmlError,
    );
    await expect(linkbaseLabels('<xsd:schema/>', never)).rejects.toBeInstanceOf(UnreadableXmlError);
    await expect(linkbaseLabels(xml, AbortSignal.abort('gone'))).rejects.toBe('gone');
  });

  it('takes time linear in the document', async () => {
    const each = loc('x_One', 'e') + label('l', 'One') + arc('e', 'l');
    await expectLinearTimeAsync(
      (xml) => linkbaseLabels(xml, never),
      (n) => linkbase(each.repeat(n / each.length)),
      2_000,
    );
    await expectLinearTimeAsync(
      (xml) => linkbaseLabels(xml, never),
      (n) => linkbase(loc('x_One', 'e') + label('l', `x${' '.repeat(n)}y`) + arc('e', 'l')),
      2_000,
    );
  }, 0);
});
