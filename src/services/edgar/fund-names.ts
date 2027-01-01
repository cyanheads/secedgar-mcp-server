/**
 * @fileoverview SEC's annual series and class file. Class rows identify a series,
 * including series that have never had a ticker.
 * @module services/edgar/fund-names
 */
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { textContent } from 'domutils';
import { parseDocument } from 'htmlparser2';
import type { CallScope } from './call-scope.js';
import { foldNamePunctuation } from './company-names.js';
import type { SecClient } from './sec-client.js';
import { findTags } from './xml-nodes.js';

const PAGE =
  'https://www.sec.gov/data-research/sec-markets-data/investment-company-series-class-information';

/** Each distinct series appears once, however many classes SEC lists. */
export interface NamedFund {
  cik: string;
  name: string;
  seriesId: string;
  tickers: string[];
}

function unreadable() {
  return serviceUnavailable(
    'SEC’s annual fund series and class file could not be read. Retry later or use a fund ticker or series ID.',
    { reason: 'sec_unreachable' },
  );
}

function newestFile(html: string) {
  let newest: string | undefined;
  let year = 0;
  for (const a of findTags(parseDocument(html).children, 'a')) {
    const href = a.attribs.href;
    if (!href || !URL.canParse(href, PAGE)) continue;
    const url = new URL(href, PAGE);
    if (url.origin !== 'https://www.sec.gov' || url.username || url.password) continue;
    const match = url.pathname.match(/(\d{4})\.csv$/i);
    if (match && Number(match[1]) > year) {
      newest = url.href;
      year = Number(match[1]);
    }
  }
  if (!newest) throw unreadable();
  return newest;
}

/** Quoted commas, embedded newlines and doubled quotes occur inside names and addresses. */
function* rows(csv: string) {
  let row: string[] = [];
  let quoted = false;
  let field = '';
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (char === '"') {
      if (quoted && csv[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (char === ',' || char === '\n' || char === '\r')) {
      row.push(field.trim());
      field = '';
      if (char !== ',') {
        if (row.length > 1 || row[0]) yield row;
        row = [];
      }
    } else field += char;
  }
  if (quoted) throw unreadable();
  if (row.length || field) yield [...row, field.trim()];
}

function fold(s: string) {
  return foldNamePunctuation(s.toLowerCase());
}

/** Sorted by source order within each tier, never by ticker or class count. */
export class FundNames {
  private readonly entries: Array<{ fund: NamedFund; full: string; short: string }>;

  private constructor(csv: string) {
    const records = rows(csv);
    const keys = records.next().value;
    if (!keys) throw unreadable();
    const column = (label: string) => {
      const index = keys.indexOf(label);
      if (index === -1) throw unreadable();
      return index;
    };
    const series = column('Series ID'),
      name = column('Series Name'),
      cik = column('CIK Number'),
      ticker = column('Class Ticker');
    const funds = new Map<string, NamedFund>();
    for (const row of records) {
      if (row.length !== keys.length) throw unreadable();
      const id = row[series],
        raw = row[name],
        trust = row[cik],
        symbol = row[ticker];
      if (!id || !/^S\d{9}$/.test(id) || !raw || !trust || !/^\d{1,10}$/.test(trust)) continue;
      let fund = funds.get(id);
      if (!fund) {
        const decoded = raw.includes('&')
          ? textContent(parseDocument(raw.replaceAll('<', '&lt;')))
          : raw;
        fund = { cik: trust.padStart(10, '0'), seriesId: id, name: decoded, tickers: [] };
        funds.set(id, fund);
      }
      if (symbol && !fund.tickers.includes(symbol)) fund.tickers.push(symbol);
    }
    if (!funds.size) throw unreadable();
    this.entries = Array.from(funds.values(), (fund) => ({
      fund,
      full: fold(fund.name),
      short: fold(fund.name.replace(/,\s*Series\s+\d+$/i, '')),
    }));
  }

  /** Discover the download afresh on each cache fill. SEC has changed its directory and filename. */
  static async load(sec: SecClient, scope: CallScope) {
    const page = await sec.tryFetchText(PAGE, scope);
    if (!page) throw unreadable();
    const bytes = await sec.tryFetchBytes(newestFile(page), scope);
    if (!bytes) throw unreadable();
    const utf8 = new TextDecoder().decode(bytes);
    return new FundNames(
      utf8.includes('\ufffd') ? new TextDecoder('windows-1252').decode(bytes) : utf8,
    );
  }

  /** Whole names outrank partial matches. A trust enrichment may only select its own exact series. */
  lookup(input: string, cik?: string) {
    const query = fold(input);
    const exact: NamedFund[] = [],
      partial: NamedFund[] = [];
    if (query) {
      const phrase = ` ${query} `;
      for (const { full, short, fund } of this.entries) {
        if (cik && fund.cik !== cik) continue;
        if (full === query || short === query) exact.push(fund);
        else if (!cik && ` ${full} `.includes(phrase)) partial.push(fund);
      }
    }
    const funds = (exact.length ? exact : partial).map((fund) => ({
      ...fund,
      tickers: [...fund.tickers],
    }));
    return { exact: exact.length > 0, funds };
  }
}
