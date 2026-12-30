/**
 * @fileoverview The insider layer: what one data set becomes in the store, which trades a query
 * answers with once amendments and prices are settled across files, and what the layer says it covers.
 * @module tests/services/edgar/mirror/insider-layer
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InsiderTrade } from '@/services/edgar/insider-trade.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import { FORM_345_SETS_URL } from '@/services/edgar/mirror/sec-data-sets.js';
import { type FormFiling, insiderSet, insiderTables } from '../../../support/insider-sets.js';
import { type PostedFile, serveDataSets, zipOf } from '../../../support/sec-data-sets.js';

const REPOSTED = 'Tue, 17 Nov 2026 14:00:00 GMT';
const zipName = (quarter: string) => `${quarter}_form345.zip`;

describe('the insider layer', () => {
  let dir: string;
  let mirror: EdgarMirror;
  let files: Map<string, PostedFile>;

  /** Post one data set per quarter, newest first as SEC's page lists them. */
  const post = (sets: Record<string, FormFiling[]>) => {
    files.clear();
    for (const quarter of Object.keys(sets).sort().reverse()) {
      files.set(zipName(quarter), insiderSet(sets[quarter] ?? []));
    }
  };
  const sync = (signal = new AbortController().signal) =>
    mirror.runRefresh({ layers: ['insiders'], signal });
  const trades = async (
    code: 'P' | 'S' = 'P',
    tradedFrom = '2000-01-01',
    tradedTo = '2030-12-31',
  ): Promise<InsiderTrade[]> => {
    const all: InsiderTrade[] = [];
    const query = { code, tradedFrom, tradedTo, signal: new AbortController().signal };
    for await (const ofIssuer of mirror.insiderTrades(query)) all.push(...ofIssuer);
    return all;
  };
  const counts = async () => {
    const db = await mirror.insiders.raw();
    const count = (table: string) =>
      db.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;
    return ['form4_filings', 'trades', 'other_rows'].map(count);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T09:00:00Z') });
    dir = mkdtempSync(join(tmpdir(), 'insider-layer-'));
    files = new Map();
    serveDataSets(FORM_345_SETS_URL, files);
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
  });

  afterEach(async () => {
    await mirror.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('what a data set becomes', () => {
    it('gives a trade every fact of its filing, and what only its footnotes say', async () => {
      post({
        '2026q3': [
          {
            accession: '0001-26-000001',
            filed: '2026-08-12',
            period: '2026-08-10',
            issuer: { cik: '1869198', name: 'Life Time "LTH" Group', ticker: 'LTH' },
            owners: [
              { cik: '1234', name: 'Galashan John K.', roles: 'Director,TenPercentOwner' },
              { cik: '0000005678', name: 'Green LP', roles: 'Officer,Other', title: 'CEO & Chair' },
            ],
            footnotes: {
              F1: 'Held by Green Equity Investors VI, L.P.',
              F2: 'The price is stated in New Taiwan dollars.',
              F9: 'Held by Unrelated Fund, L.P.',
            },
            rows: [
              {
                code: 'S',
                shares: 5119099,
                price: 43.16,
                after: 5908604,
                indirect: true,
                nature: 'See footnote',
                title: 'Common Stock, par value $0.01 ("Common Stock")',
                notes: { NATURE_OF_OWNERSHIP: 'F1', TRANS_PRICEPERSHARE: 'F2' },
              },
            ],
          },
        ],
      });
      await sync();
      expect(await trades('S')).toEqual([
        {
          accession: '0001-26-000001',
          form: '4',
          filed: '2026-08-12',
          issuerCik: '0001869198',
          issuerName: 'Life Time "LTH" Group',
          issuerTicker: 'LTH',
          owners: [
            {
              cik: '0000001234',
              name: 'Galashan John K.',
              relationship: 'Director, 10% Owner',
              officerOrDirector: true,
            },
            {
              cik: '0000005678',
              name: 'Green LP',
              relationship: 'Officer (CEO & Chair), Other',
              officerOrDirector: true,
            },
          ],
          code: 'S',
          traded: '2026-08-10',
          title: 'Common Stock, par value $0.01 ("Common Stock")',
          shares: 5119099,
          price: 43.16,
          sharesAfter: 5908604,
          indirect: true,
          nature: 'See footnote',
          holders: ['green equity investors vi'],
          unpriced: 'other_currency',
        },
      ]);
    });

    it('says when a row leaves its holder to an exhibit, and not when a footnote names one', async () => {
      // CCC Intelligent Solutions, 0001193125-25-277874, beside a row whose footnote says more.
      const row = (nature: string, note: string) => ({
        code: 'S',
        shares: 10,
        price: 7.76,
        indirect: true,
        nature,
        notes: { NATURE_OF_OWNERSHIP: note },
      });
      const footnotes = {
        F2: 'See Exhibit 99.1 for text of footnote (2).',
        F3: 'Held by the reporting person’s family.',
      };
      const filed = '2026-08-12';
      post({
        '2026q3': [
          { accession: 'exhibit', filed, footnotes, rows: [row('See footnotes', 'F2')] },
          { accession: 'footnote', filed, footnotes, rows: [row('See footnotes', 'F3')] },
        ],
      });
      await sync();
      expect((await trades('S')).map((t) => [t.accession, t.holders, t.holderInExhibit])).toEqual([
        ['exhibit', [], true],
        ['footnote', [], undefined],
      ]);
    });

    it('answers with purchases and sales of shares alone, whatever else is filed', async () => {
      const filing = (accession: string, form: string, rows: FormFiling['rows']): FormFiling => ({
        accession,
        form,
        filed: '2026-08-12',
        rows: rows ?? [],
      });
      post({
        '2026q3': [
          filing('bought', '4', [
            { code: 'P', shares: 10, price: 5 },
            { code: 'A', shares: 11, price: 0 },
            { code: 'P', shares: 12, price: 5, derivative: true },
            { code: 'S', shares: 13, price: 5 },
          ]),
          filing('form 3', '3', []),
          filing('form 5', '5', [{ code: 'P', shares: 14, price: 5 }]),
          filing('amended form 5', '5/A', [{ code: 'P', shares: 15, price: 5 }]),
        ],
      });
      await sync();
      expect((await trades('P')).map((t) => t.shares)).toEqual([10]);
      expect((await trades('S')).map((t) => t.shares)).toEqual([13]);
    });

    it('leaves out what a filing does not state, never filling it in', async () => {
      post({
        '2026q3': [
          {
            accession: 'sparse',
            filed: '2026-08-12',
            issuer: { ticker: '' },
            owners: [{ roles: '' }],
            rows: [{ code: 'P' }],
          },
        ],
      });
      await sync();
      const [trade] = await trades();
      expect(trade).toMatchObject({ shares: 0, unpriced: 'no_price', holders: [] });
      expect(trade?.owners).toEqual([
        {
          cik: '0000002000',
          name: 'Doe Jane',
          relationship: 'Unknown',
          officerOrDirector: false,
        },
      ]);
      for (const key of ['price', 'sharesAfter', 'nature', 'issuerTicker']) {
        expect(trade).not.toHaveProperty(key);
      }
    });

    it.each([
      ['NONE', undefined],
      ['none', undefined],
      ['[NONE', undefined],
      ['N/A', undefined],
      ['NA', undefined],
      ['BRK.A', 'BRK.A'],
      ['NYSE: KRC', 'NYSE: KRC'],
      ['NANO', 'NANO'],
    ])('reads the ticker %s as %s', async (ticker, read) => {
      post({
        '2026q3': [
          {
            accession: 'a',
            filed: '2026-08-12',
            issuer: { ticker },
            rows: [{ code: 'P', shares: 1 }],
          },
        ],
      });
      await sync();
      expect((await trades())[0]?.issuerTicker).toBe(read);
    });

    it('keeps the ticker NA of the one company that trades under it', async () => {
      post({
        '2026q3': [
          {
            accession: 'a',
            filed: '2026-08-12',
            issuer: { cik: '0001872302', name: 'Nano Labs Ltd', ticker: 'NA' },
            rows: [{ code: 'P', shares: 1 }],
          },
        ],
      });
      await sync();
      expect((await trades())[0]?.issuerTicker).toBe('NA');
    });

    it.each([
      ['a filing date it cannot read', (t: string) => t.replace('12-AUG-2026', '12-FOO-2026')],
      ['a table without a column it reads', (t: string) => t.replace('DOCUMENT_TYPE', 'DOC_TYPE')],
    ])('publishes nothing of a file with %s', async (_, damage) => {
      const tables = insiderTables([
        { accession: 'a', filed: '2026-08-12', rows: [{ code: 'P', shares: 1 }] },
      ]);
      files.set(zipName('2026q3'), {
        ...insiderSet([]),
        zip: zipOf({ ...tables, 'SUBMISSION.tsv': damage(tables['SUBMISSION.tsv'] ?? '') }),
      });
      await expect(sync()).rejects.toThrow();
      expect(await mirror.insiderCoverage()).toBeUndefined();
      expect(await trades()).toEqual([]);
    });

    it('refuses a figure that is not a number rather than storing none', async () => {
      const tables = insiderTables([
        { accession: 'a', filed: '2026-08-12', rows: [{ code: 'P', shares: 77 }] },
      ]);
      const rows = (tables['NONDERIV_TRANS.tsv'] ?? '').replace('\t77\t', '\tmany\t');
      files.set(zipName('2026q3'), {
        ...insiderSet([]),
        zip: zipOf({ ...tables, 'NONDERIV_TRANS.tsv': rows }),
      });
      await expect(sync()).rejects.toThrow(/unreadable figure, many/);
    });
  });

  describe('trades a Form 4/A restates', () => {
    const original: FormFiling = {
      accession: 'original',
      filed: '2026-06-22',
      period: '2026-06-19',
      rows: [
        { code: 'S', shares: 3053, price: 160, date: '2026-06-19' },
        { code: 'S', shares: 500, price: 161, date: '2026-06-19', title: 'Class B' },
      ],
    };
    const amendment: FormFiling = {
      accession: 'amendment',
      form: '4/A',
      filed: '2026-07-20',
      period: '2026-06-19',
      amends: '2026-06-22',
      rows: [{ code: 'S', shares: 3053, price: 160, date: '2026-06-18' }],
    };
    const left = async () => (await trades('S')).map((t) => `${t.accession} ${t.shares}`);

    it('gives only the corrected row, though the Form 4 is in an older file loaded after it', async () => {
      post({ '2026q3': [amendment], '2026q2': [original] });
      await sync();
      expect(await left()).toEqual(['original 500', 'amendment 3053']);
    });

    it('gives the corrected row alone when both are in one file', async () => {
      post({
        '2026q3': [
          { ...amendment, amends: '2026-07-02' },
          { ...original, filed: '2026-07-02' },
        ],
      });
      await sync();
      expect(await left()).toEqual(['original 500', 'amendment 3053']);
    });

    it('keeps the sale beside one the 4/A adds, and gives a corrected one alone', async () => {
      const sold = (shares: number, price: number, after: number, date: string) => [
        { code: 'S', shares, price, after, date },
      ];
      const amended = (accession: string, period: string, rows: FormFiling['rows']) => ({
        accession,
        form: '4/A',
        filed: '2026-07-20',
        period,
        amends: '2026-07-02',
        ...(rows && { rows }),
      });
      const first = (accession: string, period: string, rows: FormFiling['rows']) => ({
        accession,
        filed: '2026-07-02',
        period,
        ...(rows && { rows }),
      });
      post({
        '2026q3': [
          // Enova, 0001193125-26-036025 and 0001193125-26-117732.
          first('enova', '2026-06-30', sold(11_436, 165.13, 127_719, '2026-06-30')),
          amended('enova/a', '2026-06-30', sold(3016, 165.25, 124_703, '2026-06-30')),
          // Avid Bank, 0001443575-26-000045 and 0001443575-26-000071.
          first('avid', '2026-07-01', sold(5000, 30.16, 162_258, '2026-07-01')),
          amended('avid/a', '2026-07-01', sold(10_000, 29.89, 157_258, '2026-07-01')),
        ],
      });
      await sync();
      expect((await left()).sort()).toEqual(['avid/a 10000', 'enova 11436', 'enova/a 3016']);
    });

    it('drops a purchase the 4/A turned into an award, which leaves no purchase at all', async () => {
      post({
        '2026q3': [
          {
            accession: 'original',
            filed: '2026-07-02',
            rows: [{ code: 'P', shares: 40, price: 9 }],
          },
          {
            accession: 'amendment',
            form: '4/A',
            filed: '2026-07-09',
            period: '2026-07-02',
            amends: '2026-07-02',
            rows: [{ code: 'A', shares: 40, price: 9, date: '2026-07-02' }],
          },
        ],
      });
      await sync();
      expect(await trades('P')).toEqual([]);
    });

    it('reads which of two same-day Form 4s is meant from rows that are no trades', async () => {
      const sameDay = (accession: string, title: string): FormFiling => ({
        accession,
        filed: '2026-07-02',
        rows: [
          { code: 'S', shares: 10, price: 5 },
          { code: 'M', shares: 10, derivative: true, title },
        ],
      });
      post({
        '2026q3': [
          sameDay('options', 'Option'),
          sameDay('units', 'RSU'),
          {
            accession: 'amendment',
            form: '4/A',
            filed: '2026-07-09',
            period: '2026-07-02',
            amends: '2026-07-02',
            rows: [
              { code: 'M', shares: 10, derivative: true, title: 'RSU', date: '2026-07-02' },
              { code: 'S', shares: 10, price: 5, date: '2026-07-01' },
            ],
          },
        ],
      });
      await sync();
      expect((await left()).sort()).toEqual(['amendment 10', 'options 10']);
    });

    it('counts the original again once a reposted file no longer holds the 4/A', async () => {
      post({ '2026q3': [amendment], '2026q2': [original] });
      await sync();
      files.set(zipName('2026q3'), insiderSet([], REPOSTED));
      vi.setSystemTime(new Date('2026-12-02T09:00:00Z'));
      await sync();
      expect(await left()).toEqual(['original 3053', 'original 500']);
    });
  });

  describe('prices far off the issuer’s other trades', () => {
    const sale = (accession: string, traded: string, price: number): FormFiling => ({
      accession,
      filed: traded,
      rows: [{ code: 'S', shares: 100, price }],
    });
    const near = ['2026-08-03', '2026-08-10', '2026-08-17', '2026-08-24'].map((day, i) =>
      sale(`near-${i}`, day, 40 + i),
    );
    const reasons = async (from: string, to: string) =>
      Object.fromEntries((await trades('S', from, to)).map((t) => [t.accession, t.unpriced]));

    it('flags a slipped decimal point, whatever window is asked for', async () => {
      post({ '2026q3': [...near, sale('typo', '2026-08-18', 4015)] });
      await sync();
      expect((await reasons('2026-08-18', '2026-08-18')).typo).toBe('off_median');
      expect((await reasons('2026-01-01', '2026-12-31')).typo).toBe('off_median');
      expect(await reasons('2026-08-01', '2026-08-31')).toMatchObject({
        'near-0': undefined,
        'near-3': undefined,
      });
    });

    it('compares with trades up to 30 days away, in another file or of the other code', async () => {
      post({
        '2026q3': [sale('typo', '2026-07-10', 4015)],
        '2026q2': near.map((filing, i) => ({
          ...filing,
          filed: '2026-06-12',
          rows: [{ code: i % 2 ? 'S' : 'P', shares: 100, price: 40, date: '2026-06-10' }],
        })),
      });
      await sync();
      expect((await reasons('2026-07-10', '2026-07-10')).typo).toBe('off_median');
    });

    it('leaves a price alone with no trade that near, such as one before a reverse split', async () => {
      post({ '2026q3': [...near, sale('before the split', '2026-07-03', 0.4)] });
      await sync();
      expect(await reasons('2026-07-03', '2026-07-03')).toEqual({ 'before the split': undefined });
    });

    it('needs four priced trades of the same security, counting its own', async () => {
      post({
        '2026q3': [
          ...near.slice(0, 2),
          { ...sale('class b', '2026-08-18', 41), rows: [{ code: 'S', price: 41, title: 'B' }] },
          sale('typo', '2026-08-18', 4015),
        ],
      });
      await sync();
      expect((await reasons('2026-08-18', '2026-08-18')).typo).toBeUndefined();
    });

    it('keeps the BNED rights purchase despite later post-split trades and late filing', async () => {
      post({
        '2024q2': [],
        '2024q3': [
          {
            accession: '0001634117-24-000063',
            filed: '2024-07-16',
            form: '4/A',
            rows: [{ code: 'P', date: '2024-06-10', price: 0.05, shares: 208_200 }],
          },
          sale('first', '2024-07-08', 6.74),
          sale('second', '2024-07-09', 7.29),
          sale('third', '2024-07-10', 7.24),
        ],
      });
      await sync();
      const rows = await trades('P', '2024-06-10', '2024-06-10');
      expect(rows).toMatchObject([{ price: 0.05, shares: 208_200 }]);
      expect(rows[0]?.unpriced).toBeUndefined();
    });

    it('calls no price under $100 too high, and still flags one far too low', async () => {
      // Basic Energy Services, December 2016: old stock near 0.42, and new stock at 36.11.
      const old = near.map(
        ({ accession, filed }): FormFiling => ({
          accession: `old ${accession}`,
          filed,
          rows: [{ code: 'S', shares: 100, price: 0.42, title: 'Stock' }],
        }),
      );
      const fresh: FormFiling = {
        accession: 'new stock',
        filed: '2026-08-18',
        rows: [{ code: 'S', shares: 100, price: 36.11, title: 'Stock' }],
      };
      post({ '2026q3': [...near, ...old, fresh, sale('typo', '2026-08-18', 0.4)] });
      await sync();
      expect(await reasons('2026-08-18', '2026-08-18')).toEqual({
        'new stock': undefined,
        typo: 'off_median',
      });
    });

    describe('of $10,000 or more', () => {
      /** Berkshire Hathaway, 0000919574-25-001778, and Scorpio Tankers, 0001969452-26-000010. */
      const classA: FormFiling = {
        accession: 'class a',
        filed: '2026-08-18',
        rows: [{ code: 'S', shares: 2, price: 775_883.3, title: 'Class A Common Stock' }],
      };
      const total: FormFiling = {
        accession: 'total',
        filed: '2026-08-18',
        rows: [{ code: 'S', shares: 15_000, price: 1_230_435 }],
      };

      it('uses one that a few whole shares cost, and refuses a trade’s total', async () => {
        post({ '2026q3': [classA, total] });
        await sync();
        expect(await reasons('2026-08-18', '2026-08-18')).toEqual({
          'class a': undefined,
          total: 'over_10000',
        });
      });

      it('judges a stored reason again, before the median is taken', async () => {
        const units = near.map(
          ({ accession, filed }): FormFiling => ({
            accession,
            filed,
            rows: [{ code: 'S', shares: 10, price: 21_000 }],
          }),
        );
        post({ '2026q3': [...units, total, sale('slip', '2026-08-18', 1_050_100)] });
        await sync();
        // As a store holds them that was loaded when every price of $10,000 or more was refused.
        const db = await mirror.insiders.raw();
        db.exec("UPDATE trades SET unpriced = 'over_10000' WHERE price >= 10000");
        db.exec('UPDATE trades SET shares = 10 WHERE price = 1050100');

        expect(await reasons('2026-08-01', '2026-08-31')).toEqual({
          'near-0': undefined,
          'near-1': undefined,
          'near-2': undefined,
          'near-3': undefined,
          total: 'over_10000',
          // Ten shares can cost this much, but not where the others cost 21,000.
          slip: 'off_median',
        });
      });

      it('leaves every other stored reason as it was read off the footnotes', async () => {
        post({
          '2026q3': [
            {
              ...classA,
              footnotes: { F1: 'New Taiwan Dollars' },
              rows: [
                {
                  code: 'S',
                  shares: 2,
                  price: 12_000,
                  notes: { TRANS_PRICEPERSHARE: 'F1' },
                },
              ],
            },
          ],
        });
        await sync();
        expect(await reasons('2026-08-18', '2026-08-18')).toEqual({ 'class a': 'other_currency' });
      });
    });

    it('judges the corrected price, not the one a 4/A restated', async () => {
      post({
        '2026q3': [
          ...near,
          sale('typo', '2026-08-18', 4015),
          {
            accession: 'corrected',
            form: '4/A',
            filed: '2026-08-20',
            period: '2026-08-18',
            amends: '2026-08-18',
            rows: [{ code: 'S', shares: 100, price: 40.15, date: '2026-08-18' }],
          },
        ],
      });
      await sync();
      expect(await reasons('2026-08-18', '2026-08-18')).toEqual({ corrected: undefined });
    });
  });

  describe('what it covers', () => {
    const one = (accession: string, filed: string): FormFiling => ({
      accession,
      filed,
      rows: [{ code: 'P', shares: 1, price: 1 }],
    });

    it('covers nothing before a first load', async () => {
      expect(await mirror.insiderCoverage()).toBeUndefined();
      expect(await trades()).toEqual([]);
    });

    it('covers the filing dates of every file kept, five of them', async () => {
      post({
        '2026q3': [one('q3', '2026-07-01')],
        '2026q2': [one('q2', '2026-04-01')],
        '2026q1': [one('q1', '2026-01-02')],
        '2025q4': [one('q4', '2025-10-01')],
        '2025q3': [one('old', '2025-07-01')],
        '2025q2': [one('older', '2025-04-01')],
      });
      await sync();
      expect(await mirror.insiderCoverage()).toEqual({
        filedFrom: '2025-07-01',
        filedThrough: '2026-09-30',
        unread: 0,
      });
      expect((await trades()).map((t) => t.accession)).toEqual(['old', 'q4', 'q1', 'q2', 'q3']);
    });

    it('answers from the newest quarters without a gap while one between is missing', async () => {
      post({
        '2026q3': [one('q3', '2026-07-01')],
        '2026q2': [one('q2', '2026-04-01')],
      });
      // SEC's page misses the link of one quarter for a while.
      files.set(zipName('2025q4'), insiderSet([one('q4', '2025-10-01')]));
      await sync();
      expect((await mirror.insiderCoverage())?.filedFrom).toBe('2026-04-01');
      expect((await trades()).map((t) => t.accession)).toEqual(['q2', 'q3']);

      files.set(zipName('2026q1'), insiderSet([one('q1', '2026-01-02')]));
      await sync();
      expect((await mirror.insiderCoverage())?.filedFrom).toBe('2025-10-01');
      expect((await trades()).map((t) => t.accession)).toEqual(['q4', 'q1', 'q2', 'q3']);
    });

    it('leaves no row of a file that was replaced or has expired', async () => {
      const rows: FormFiling['rows'] = [
        { code: 'P', shares: 1, price: 1 },
        { code: 'A', shares: 2 },
      ];
      post({ '2026q3': [{ ...one('q3', '2026-07-01'), rows }] });
      await sync();
      expect(await counts()).toEqual([1, 1, 1]);
      files.set(zipName('2026q3'), insiderSet([{ ...one('again', '2026-07-01'), rows }], REPOSTED));
      vi.setSystemTime(new Date('2026-12-02T09:00:00Z'));
      await sync();
      expect((await trades()).map((t) => t.accession)).toEqual(['again']);
      expect(await counts()).toEqual([1, 1, 1]);
    });
  });

  describe('reading', () => {
    beforeEach(async () => {
      post({
        '2026q3': ['3000', '1000', '2000'].flatMap((cik) =>
          [1, 2].map((i) => ({
            accession: `${cik}-${i}`,
            filed: '2026-08-12',
            issuer: { cik },
            rows: [{ code: 'P', shares: i, price: 1, date: `2026-08-0${i}` }],
          })),
        ),
      });
      await sync();
    });
    const query = { code: 'P', tradedFrom: '2026-08-01', tradedTo: '2026-08-02' } as const;

    it('gives one array per issuer, by trade date, both ends included', async () => {
      const read = async (tradedFrom: string, tradedTo: string) => {
        const arrays: string[][] = [];
        const signal = new AbortController().signal;
        for await (const t of mirror.insiderTrades({ ...query, tradedFrom, tradedTo, signal })) {
          arrays.push(t.map((trade) => trade.accession));
        }
        return arrays;
      };
      expect(await read('2026-08-01', '2026-08-02')).toEqual([
        ['1000-1', '1000-2'],
        ['2000-1', '2000-2'],
        ['3000-1', '3000-2'],
      ]);
      expect(await read('2026-08-02', '2026-08-02')).toEqual([['1000-2'], ['2000-2'], ['3000-2']]);
      expect(await read('2026-08-03', '2026-08-09')).toEqual([]);
    });

    it('lets the event loop run between issuers', async () => {
      let turns = 0;
      let reading = true;
      const count = () => {
        turns++;
        if (reading) setImmediate(count);
      };
      setImmediate(count);
      const seen: number[] = [];
      for await (const _ of mirror.insiderTrades({
        ...query,
        signal: new AbortController().signal,
      })) {
        seen.push(turns);
      }
      reading = false;
      expect(new Set(seen).size).toBe(3);
    });

    it('ends with the caller’s reason once it cancels', async () => {
      const caller = new AbortController();
      const reason = new Error('the caller left');
      const read: string[] = [];
      const reading = (async () => {
        for await (const [trade] of mirror.insiderTrades({ ...query, signal: caller.signal })) {
          read.push(trade?.issuerCik ?? '');
          caller.abort(reason);
        }
      })();
      await expect(reading).rejects.toBe(reason);
      expect(read).toEqual(['0000001000']);
    });
  });
});
