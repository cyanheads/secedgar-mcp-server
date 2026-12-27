/**
 * @fileoverview One Form 4 as the insider layer stores it. SEC's quarterly data set and the filing's
 * own XML state the same trade differently (rounding, padding, how a role is written), and a quarter's
 * file replaces the rows read from XML before it, so both sources are brought to one form here.
 * @module services/edgar/mirror/insider-filing
 */

import { DOCUMENT_END } from '../daily-form4s.js';
import { citedTexts, HOLDER_FOOTNOTE_FIELDS, PRICE_FOOTNOTE_FIELDS } from '../form4-footnotes.js';
import type { TradeOwner } from '../insider-trade.js';
import { type OwnerRoles, ownerRelationship } from '../owner-relationship.js';
import { parseForm4Xml } from '../ownership-parser.js';
import { holderNames, pointsToExhibit } from '../repeated-trades.js';
import { type UnpricedReason, unpricedReason } from '../trade-price.js';

/** What a Form 4 or 4/A says of itself. Dates are YYYY-MM-DD. */
export interface InsiderFiling {
  accession: string;
  /** On a 4/A, the filing date it states for the Form 4 it amends. */
  amends?: string | undefined;
  filed: string;
  form: '4' | '4/A';
  /** Ten digits. */
  issuerCik: string;
  issuerName: string;
  issuerTicker?: string | undefined;
  owners: readonly TradeOwner[];
  period?: string | undefined;
}

/** One transaction row, derivative or not. Figures are rounded by {@link hundredths}. */
export interface FiledRow {
  code: string;
  derivative: boolean;
  indirect: boolean;
  nature?: string | undefined;
  price?: number | undefined;
  /** Always positive. */
  shares?: number | undefined;
  sharesAfter?: number | undefined;
  title: string;
  traded?: string | undefined;
}

/** A purchase or sale the layer answers with. Every other row only helps to pair amendments. */
export type OpenMarketRow = FiledRow & { code: 'P' | 'S'; traded: string };

/** An open-market row with what only its footnotes say, read off them once. */
export interface OpenMarketTrade extends OpenMarketRow {
  holderInExhibit: boolean;
  holders: string[];
  /** Never `off_median`, which depends on the issuer's other trades. */
  unpriced?: UnpricedReason | undefined;
}

/** A filing read whole. */
export interface Form4Contents {
  filing: InsiderFiling;
  rows: Array<FiledRow | OpenMarketTrade>;
}

/** `x` to 0.01, half away from zero on its decimal digits, as SEC's data sets round every figure. */
export const hundredths = (x: number) => Math.round(Number((x * 100).toPrecision(15))) / 100;

/** Nano Labs Ltd, whose real ticker is what other filers write for having none. */
const TRADES_AS_NA = '0001872302';

/** The ticker as filed, or nothing for one of the spellings of "none" filers use (`NONE`, `N/A`, `[none]`). */
export function filedTicker(ticker: string | undefined, issuerCik: string): string | undefined {
  const bare = ticker?.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!bare || bare === 'NONE') return;
  return bare === 'NA' && issuerCik !== TRADES_AS_NA ? undefined : ticker;
}

/** A reporting owner as a trade carries it. */
export const tradeOwner = (owner: OwnerRoles & { cik: string; name: string }): TradeOwner => ({
  cik: owner.cik.padStart(10, '0'),
  name: owner.name,
  relationship: ownerRelationship(owner),
  officerOrDirector: owner.is_director || owner.is_officer,
});

/** Officers and directors first, then by CIK: the data set doesn't keep the order a filing lists its owners in. */
export const inOwnerOrder = (owners: readonly TradeOwner[]): TradeOwner[] =>
  owners.toSorted(
    (a, b) =>
      Number(b.officerOrDirector) - Number(a.officerOrDirector) || a.cik.localeCompare(b.cik),
  );

export const isOpenMarket = (row: FiledRow): row is OpenMarketRow =>
  !row.derivative && (row.code === 'P' || row.code === 'S') && row.traded !== undefined;

/** Whether a row of {@link Form4Contents} is one of its trades. */
export const isOpenMarketTrade = (row: FiledRow | OpenMarketTrade): row is OpenMarketTrade =>
  'holders' in row;

/** Reads an open-market row's footnotes: `holderNotes` on who holds the shares, `priceNotes` on its price. */
export function openMarketTrade(
  row: OpenMarketRow,
  issuerName: string,
  holderNotes: readonly string[],
  priceNotes: readonly string[],
): OpenMarketTrade {
  const ownership = [row.nature ?? '', ...holderNotes];
  return {
    ...row,
    holderInExhibit: pointsToExhibit(ownership),
    holders: holderNames(ownership, issuerName),
    unpriced: unpricedReason(row, priceNotes.join(' ')),
  };
}

const rounded = (x: number | undefined) => (x === undefined ? undefined : hundredths(x));

const DOCUMENT_START = '<ownershipDocument';

/**
 * The Form 4 inside a full submission text, or `undefined` when it holds none that names its issuer
 * and an owner. `listed` is what EDGAR's index says of the filing.
 */
export function readForm4Submission(
  text: string,
  listed: Pick<InsiderFiling, 'accession' | 'filed' | 'form'>,
): Form4Contents | undefined {
  const start = text.indexOf(DOCUMENT_START);
  const end = text.indexOf(DOCUMENT_END, start);
  if (start === -1 || end === -1) return;
  const parsed = parseForm4Xml(text.slice(start, end + DOCUMENT_END.length));
  if (!parsed.issuer_cik || parsed.reporting_owners.length === 0) return;
  const issuerCik = parsed.issuer_cik.padStart(10, '0');
  return {
    filing: {
      accession: listed.accession,
      form: listed.form,
      filed: listed.filed,
      amends: parsed.date_of_original_submission,
      issuerCik,
      issuerName: parsed.issuer_name,
      issuerTicker: filedTicker(parsed.issuer_ticker, issuerCik),
      owners: inOwnerOrder(parsed.reporting_owners.map(tradeOwner)),
      period: parsed.period_of_report,
    },
    rows: parsed.transactions.map((tx) => {
      const row: FiledRow = {
        code: tx.transaction_code,
        derivative: tx.is_derivative,
        indirect: tx.ownership_type === 'indirect',
        nature: tx.ownership_nature,
        price: rounded(tx.price_per_share),
        // The parser signs a disposal.
        shares: rounded(tx.shares_traded && Math.abs(tx.shares_traded)),
        sharesAfter: rounded(tx.shares_owned_after),
        title: tx.security_title,
        traded: tx.transaction_date,
      };
      const notes = (fields: ReadonlySet<string>) =>
        citedTexts(tx.footnotes, parsed.footnotes, fields);
      return isOpenMarket(row)
        ? openMarketTrade(
            row,
            parsed.issuer_name,
            notes(HOLDER_FOOTNOTE_FIELDS),
            notes(PRICE_FOOTNOTE_FIELDS),
          )
        : row;
    }),
  };
}
