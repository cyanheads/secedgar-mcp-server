/**
 * @fileoverview Purchases and sales of Form 4 rows by month, so a caller can see whether insiders
 * are buying more or less without adding rows up. Covers codes P and S, the trades an insider
 * chooses to make; grants, exercises, tax withholding, and gifts say nothing about that. Counts a
 * trade that related filers each report once, and states no amount over a price that isn't one.
 * @module services/edgar/open-market-trades
 */

import { citedTexts, HOLDER_FOOTNOTE_FIELDS, PRICE_FOOTNOTE_FIELDS } from './form4-footnotes.js';
import type { InsiderTransaction } from './ownership-parser.js';
import {
  dropRepeatedTrades,
  holderNames,
  joinPeople,
  pointsToExhibit,
  type RepeatedTrade,
  type TradeFacts,
} from './repeated-trades.js';
import { offMedian, unpricedReason } from './trade-price.js';

/** What a month's totals read of a transaction row. */
interface TradeRow
  extends Pick<
    InsiderTransaction,
    | 'footnotes'
    | 'is_derivative'
    | 'ownership_nature'
    | 'ownership_type'
    | 'price_per_share'
    | 'security_title'
    | 'shares_owned_after'
    | 'shares_traded'
    | 'transaction_code'
    | 'transaction_date'
  > {
  accession_number: string;
  amended_by?: string;
  filing_date: string;
  /** The row's own issuer, on a scan of one owner's trades across issuers. */
  issuer_cik?: string;
  issuer_name?: string;
  joint_filers?: ReadonlyArray<{ cik?: string; name: string }>;
  reporting_person: string;
  reporting_person_cik?: string;
}

/** One month's open-market trades. An amount is absent when one of its trades has no usable price or no size. */
export interface OpenMarketMonth {
  /** Distinct reporting persons, a joint filing counting as its first and the filers of one trade as one. */
  buyers: number;
  /** YYYY-MM of the transaction date. */
  month: string;
  purchased_usd?: number;
  purchases: number;
  sales: number;
  sellers: number;
  sold_usd?: number;
}

/** One side of a month, `usd` undefined once a trade without a usable price or a share count joins it. */
interface Side {
  people: Set<string>;
  trades: number;
  usd: number | undefined;
}

const emptySide = (): Side => ({ people: new Set(), trades: 0, usd: 0 });

/** A sum of price × shares to the cent, dropping the binary noise of the addition. */
export const cents = (usd: number) => Math.round(usd * 100) / 100;

/** The reporting owner a row is under: the CIK, or the name when the row has none. */
export const personOf = (row: TradeRow) => row.reporting_person_cik ?? row.reporting_person;

/** A trade as `dropRepeatedTrades` reads it, beside the row it came from. */
interface RowFacts<Row> extends TradeFacts {
  row: Row;
}

/** The filings of a call, for what a row leaves to its footnotes. */
interface TradeFilings {
  /** Footnote text by id, by accession number. */
  footnotes: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** The issuer of rows that name none. */
  issuerName: string;
}

/** What the totals and the price rules read of a row, its shares zero when only a footnote gives them. */
type CountedRow<Row> = Pick<
  RowFacts<Row>,
  'code' | 'issuerCik' | 'price' | 'row' | 'shares' | 'title' | 'traded'
>;

/**
 * The price of each row that states one share's in US dollars. A stated price can still have lost its
 * decimal point, so each is compared with the others of its issuer and security. One far below them
 * stays: most are real, from before a reverse split or on a founder's shares.
 */
function usablePrices<Row extends TradeRow>(
  trades: readonly CountedRow<Row>[],
  footnotes: TradeFilings['footnotes'],
): ReadonlyMap<Row, number> {
  const usable = trades.flatMap((trade) => {
    const { price, row } = trade;
    const texts = footnotes.get(row.accession_number);
    const notes = citedTexts(row.footnotes, texts, PRICE_FOOTNOTE_FIELDS);
    return price === undefined || unpricedReason(trade, notes.join(' ')) ? [] : { ...trade, price };
  });
  const prices = new Map(usable.map(({ price, row }) => [row, price]));
  for (const ofIssuer of Map.groupBy(usable, ({ issuerCik }) => issuerCik).values()) {
    for (const { row } of offMedian(ofIssuer).above) prices.delete(row);
  }
  return prices;
}

/**
 * Totals of the code P and S rows by transaction month, newest first, and each row left out as a
 * trade another filing reports. Leaves out derivative rows, and rows a Form 4/A restates, whose
 * corrected row counts instead. `shares_traded` may carry either sign.
 */
export function openMarketByMonth<Row extends TradeRow>(
  rows: Iterable<Row>,
  { footnotes, issuerName }: TradeFilings,
): { months: OpenMarketMonth[]; repeats: RepeatedTrade<Row>[] } {
  const counted: CountedRow<Row>[] = [];
  const facts: RowFacts<Row>[] = [];
  for (const row of rows) {
    const { transaction_code: code, transaction_date: traded, ownership_nature: nature } = row;
    if ((code !== 'P' && code !== 'S') || !traded || row.is_derivative || row.amended_by) continue;
    const trade: CountedRow<Row> = {
      code,
      issuerCik: row.issuer_cik ?? '',
      price: row.price_per_share,
      row,
      shares: Math.abs(row.shares_traded ?? 0),
      title: row.security_title,
      traded,
    };
    counted.push(trade);
    if (!trade.shares) continue;
    const notes = citedTexts(
      row.footnotes,
      footnotes.get(row.accession_number),
      HOLDER_FOOTNOTE_FIELDS,
    );
    const ownership = [nature ?? '', ...notes];
    facts.push({
      ...trade,
      accession: row.accession_number,
      filed: row.filing_date,
      holderInExhibit: pointsToExhibit(ownership),
      holders: holderNames(ownership, row.issuer_name ?? issuerName),
      indirect: row.ownership_type === 'indirect',
      nature,
      owners: [
        { cik: personOf(row), name: row.reporting_person },
        ...(row.joint_filers ?? []).map(({ cik, name }) => ({ cik: cik ?? name, name })),
      ],
      sharesAfter: row.shares_owned_after,
    });
  }

  const repeats = dropRepeatedTrades(facts).repeats.map(({ counted: kept, repeat }) => ({
    counted: kept.row,
    repeat: repeat.row,
  }));
  const repeated = new Set(repeats.map(({ repeat }) => repeat));
  const person = joinPeople(
    repeats.map(({ counted: kept, repeat }) => [personOf(kept), personOf(repeat)]),
  );

  const prices = usablePrices(counted, footnotes);
  const months = new Map<string, Record<'P' | 'S', Side>>();
  for (const { code, row, shares, traded } of counted) {
    if (repeated.has(row)) continue;
    const month = traded.slice(0, 7);
    let sides = months.get(month);
    if (!sides) {
      sides = { P: emptySide(), S: emptySide() };
      months.set(month, sides);
    }
    const side = sides[code];
    side.trades++;
    side.people.add(person(personOf(row)));
    const price = prices.get(row);
    side.usd =
      side.usd === undefined || !shares || price === undefined
        ? undefined
        : side.usd + shares * price;
  }
  return {
    repeats,
    months: [...months]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([month, { P, S }]) => ({
        month,
        purchases: P.trades,
        buyers: P.people.size,
        ...(P.usd !== undefined && { purchased_usd: cents(P.usd) }),
        sales: S.trades,
        sellers: S.people.size,
        ...(S.usd !== undefined && { sold_usd: cents(S.usd) }),
      })),
  };
}
