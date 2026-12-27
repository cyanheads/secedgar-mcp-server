/**
 * @fileoverview A Form 4 comes out the same whichever source it is read from: SEC's quarterly data
 * set, with its rounding, quoting, row order, and misplaced natures of ownership, or its own XML.
 * @module tests/services/edgar/mirror/insider-filing
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InsiderTrade } from '@/services/edgar/insider-trade.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import {
  type Form4Contents,
  hundredths,
  readForm4Submission,
} from '@/services/edgar/mirror/insider-filing.js';
import { FORM_345_SETS_URL } from '@/services/edgar/mirror/sec-data-sets.js';
import { type FormFiling, insiderSet, submissionText } from '../../../support/insider-sets.js';
import { serveDataSets } from '../../../support/sec-data-sets.js';

describe('rounding a figure as SEC does', () => {
  it.each([
    [43.16, 43.16],
    [1.005, 1.01],
    [2.675, 2.68],
    [1.115, 1.12],
    [0.004, 0],
    [0.005, 0.01],
    [187000.5532, 187000.55],
    [5119099, 5119099],
    [0, 0],
  ])('%d becomes %d', (filed, stored) => {
    expect(hundredths(filed)).toBe(stored);
  });
});

/** The trades of a filing read from XML, in the shape a query answers with. */
function tradesOf({ filing, rows }: Form4Contents): InsiderTrade[] {
  const { accession, filed, form, issuerCik, issuerName, issuerTicker, owners } = filing;
  return rows.flatMap((row) =>
    'holders' in row
      ? {
          accession,
          filed,
          form,
          issuerCik,
          issuerName,
          issuerTicker,
          owners,
          code: row.code,
          holders: row.holders,
          indirect: row.indirect,
          nature: row.nature,
          price: row.price,
          shares: row.shares ?? 0,
          sharesAfter: row.sharesAfter,
          title: row.title,
          traded: row.traded,
          unpriced: row.unpriced,
        }
      : [],
  );
}

describe('one filing, two sources', () => {
  let dir: string;
  let mirror: EdgarMirror;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'insider-filing-'));
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
  });

  afterEach(async () => {
    await mirror.close();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  async function fromDataSet(filing: FormFiling): Promise<InsiderTrade[]> {
    // The set rounds each figure; the XML keeps it as filed.
    const cut = (x: number | undefined) => x && Math.round(x * 100 + 1e-7) / 100;
    const rows = filing.rows?.map((row) => ({
      ...row,
      ...(row.shares !== undefined && { shares: cut(row.shares) as number }),
      ...(row.price !== undefined && { price: cut(row.price) as number }),
      ...(row.after !== undefined && { after: cut(row.after) as number }),
    }));
    const posted = insiderSet([{ ...filing, rows: rows ?? [] }]);
    serveDataSets(FORM_345_SETS_URL, new Map([['2026q3_form345.zip', posted]]));
    await mirror.runRefresh({ layers: ['insiders'], signal: new AbortController().signal });
    const trades: InsiderTrade[] = [];
    for (const code of ['P', 'S'] as const) {
      const query = { code, tradedFrom: '2026-01-01', tradedTo: '2026-12-31' };
      const { signal } = new AbortController();
      for await (const ofIssuer of mirror.insiderTrades({ ...query, signal })) {
        trades.push(...ofIssuer);
      }
    }
    return trades;
  }
  const fromXml = (filing: FormFiling, text = submissionText(filing)) =>
    readForm4Submission(text, { accession: filing.accession, filed: filing.filed, form: '4' });

  const base: FormFiling = {
    accession: '0001214659-26-011957',
    filed: '2026-09-23',
    period: '2026-09-21',
    rows: [{ code: 'P', shares: 100, price: 5.07, after: 10400 }],
  };

  it.each<[string, FormFiling]>([
    ['a plain purchase', base],
    [
      'direct rows ahead of indirect ones, whose natures SEC’s file moves up',
      {
        ...base,
        footnotes: { F1: 'Held by Ault Lending, LLC.', F2: 'Held by Hyperscale Data, Inc.' },
        rows: [
          { code: 'P', shares: 100, price: 5.07, after: 10400 },
          { code: 'M', shares: 5, after: 10405 },
          {
            code: 'P',
            shares: 12034,
            price: 5.11,
            after: 1148096,
            indirect: true,
            nature: 'By Ault Lending, LLC',
            notes: { NATURE_OF_OWNERSHIP: 'F1' },
          },
          {
            code: 'P',
            shares: 20,
            price: 5.12,
            indirect: true,
            nature: 'See footnote',
            notes: { NATURE_OF_OWNERSHIP: 'F2' },
          },
        ],
      },
    ],
    [
      'an indirect row whose nature is a footnote alone',
      {
        ...base,
        footnotes: { F1: 'Held by Broadwood Partners, L.P.' },
        rows: [
          { code: 'P', shares: 1, price: 5 },
          { code: 'P', shares: 2, price: 5, indirect: true, notes: { NATURE_OF_OWNERSHIP: 'F1' } },
        ],
      },
    ],
    [
      'figures finer than a cent',
      { ...base, rows: [{ code: 'P', shares: 12.3456, price: 5.4321, after: 99.999 }] },
    ],
    [
      'quoted titles, marks, and names in another alphabet’s letters',
      {
        ...base,
        issuer: { cik: '77', name: 'Société "A" & Fils <SA>', ticker: 'NYSE: ABC' },
        owners: [{ cik: '9', name: "O'Brien Zoë", roles: 'Officer', title: 'SVP & "Acting" CFO' }],
        rows: [{ code: 'P', shares: 1, price: 2, title: 'Common Stock ("Class A")' }],
      },
    ],
    [
      'several owners, in whatever order each source lists them',
      {
        ...base,
        owners: [
          { cik: '300', name: 'Fund GP, LLC', roles: 'TenPercentOwner' },
          { cik: '200', name: 'Partner Pat', roles: 'Director,TenPercentOwner' },
          { cik: '100', name: 'Fund, L.P.', roles: 'TenPercentOwner,Other' },
          { cik: '250', name: 'Nobody', roles: '' },
        ],
      },
    ],
    [
      'notes on the holder and on the price',
      {
        ...base,
        footnotes: {
          F1: 'Held by Green Equity Investors VI, L.P.',
          F2: 'The price is in Canadian dollars.',
          F3: 'Sold under a plan.',
        },
        rows: [
          {
            code: 'S',
            shares: 7,
            price: 3,
            notes: { TRANS_SHARES: 'F3,F1', TRANS_PRICEPERSHARE: 'F2' },
          },
        ],
      },
    ],
    [
      'neither price nor size',
      { ...base, issuer: { ticker: 'N/A' }, rows: [{ code: 'P' }, { code: 'S', price: 0 }] },
    ],
  ])('%s', async (_, filing) => {
    const read = fromXml(filing);
    expect(read).toBeDefined();
    const trades = tradesOf(read as Form4Contents);
    expect(trades.length).toBeGreaterThan(0);
    // Codes come out of the store one after the other.
    trades.sort((a, b) => a.code.localeCompare(b.code));
    expect(await fromDataSet(filing)).toEqual(trades);
  });

  it('gives the direct row no nature, and each indirect row its own', () => {
    const read = fromXml({
      ...base,
      rows: [
        { code: 'P', shares: 1, price: 5 },
        { code: 'P', shares: 2, price: 5, indirect: true, nature: 'By Trust' },
      ],
    });
    expect(read?.rows.map((row) => row.nature)).toEqual([undefined, 'By Trust']);
  });

  it.each([
    ['no ownership document', 'A paper filing.'],
    ['one cut off before its end', submissionText(base).slice(0, 900)],
    ['one that names no issuer', submissionText(base).replace(/<issuerCik>.*?<\/issuerCik>/, '')],
    [
      'one that names no owner',
      submissionText(base).replace(/<reportingOwner>[\s\S]*<\/reportingOwner>/, ''),
    ],
  ])('reads nothing from a submission with %s', (_, text) => {
    expect(fromXml(base, text)).toBeUndefined();
  });
});
