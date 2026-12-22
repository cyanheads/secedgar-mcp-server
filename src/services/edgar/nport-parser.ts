/**
 * @fileoverview Parser for the NPORT-P `primary_doc.xml` a registered fund files each
 * quarter — the public portfolio report. One filing covers exactly one series (and every
 * share class of it), so the header carries the series identity a caller routes on and the
 * body carries the holdings. {@link parseNportHeader} reads only the identity block, which
 * lets a caller stop reading a wrong-series document after a few kilobytes instead of
 * pulling a multi-megabyte holdings list it will discard.
 * @module services/edgar/nport-parser
 */

import type { AnyNode, Element } from 'domhandler';
import { parseDocument } from 'htmlparser2';
import {
  childText,
  childTexts,
  directAttr,
  directTag,
  directText,
  findTag,
  findTags,
  firstElement,
  isTag,
  localName,
  parseNumber,
  xsDate,
} from './xml-nodes.js';

/** The series identity block, readable from the first few kilobytes of the document. */
export interface NportHeader {
  /** Share classes of this series covered by the filing (e.g. "C000092055"). */
  class_ids: string[];
  registrant_cik: string | undefined;
  registrant_name: string | undefined;
  /** Last day of the reporting period this report covers (YYYY-MM-DD). */
  report_period_date: string | undefined;
  /** Last day of the fiscal year the reporting period falls in (YYYY-MM-DD). */
  report_period_end: string | undefined;
  /** SEC fund series identifier (e.g. "S000002839"). Absent on a registrant that files as a single fund. */
  series_id: string | undefined;
  /** Fund name as the filer states it. Absent when the filing carries no series. */
  series_name: string | undefined;
}

/**
 * Terms of a debt security, from the row's `debtSec` (#338). A key is undefined where the
 * filer states "N/A" or nothing, so an empty object is a debt row whose terms are unstated.
 */
export interface DebtTerms {
  /** Percent a year, as filed; a zero-coupon row can state one beside the kind "None". */
  annualized_rate: number | undefined;
  /** Fixed, Floating, Variable, or None. */
  coupon_kind: string | undefined;
  in_arrears: boolean | undefined;
  in_default: boolean | undefined;
  /** YYYY-MM-DD; filers write 9999-12-31 for a perpetual. */
  maturity_date: string | undefined;
  paid_in_kind: boolean | undefined;
}

/** The kinds a report's tool output names, in the schema's order. */
export const DERIVATIVE_KINDS = [
  'forward',
  'future',
  'swap',
  'option',
  'swaption',
  'warrant',
  'other',
] as const;
export type DerivativeKind = (typeof DERIVATIVE_KINDS)[number];

/**
 * Terms of a derivative, from the one element the row's `derivativeInfo` holds (#338). Which
 * terms a kind states differs: a swap or future a notional, a currency forward or swap its two
 * legs, an option its strike. A key is undefined where the filer states "N/A" or nothing.
 */
export interface DerivativeTerms {
  amount_bought: number | undefined;
  amount_sold: number | undefined;
  /** Every counterparty named; undefined when none is. */
  counterparties: string[] | undefined;
  /** Of the notional, or of an option's underlying principal. */
  currency: string | undefined;
  currency_bought: string | undefined;
  currency_sold: string | undefined;
  /** Expiration, termination, or settlement date, YYYY-MM-DD. */
  expires: string | undefined;
  kind: DerivativeKind;
  /**
   * Under kind "other": the filer's label, or the element's name when the report files one
   * whose kind the schema does not define.
   */
  kind_description: string | undefined;
  /** As filed, negative on a short swap; the only sign of a swap's direction. */
  notional: number | undefined;
  /** Long or Short: the direction of a future or non-currency forward. */
  payoff_profile: string | undefined;
  /** Put or Call. */
  put_call: string | undefined;
  /** What it is written on: a nested instrument's title, an index, or a security. */
  reference: string | undefined;
  strike: number | undefined;
  strike_currency: string | undefined;
  underlying_principal: number | undefined;
  /** The filed `shareNo`, not a position size: a 670-contract Treasury option files 1,000. */
  underlying_shares: number | undefined;
  unrealized_appreciation: number | undefined;
  /** Written or Purchased. */
  written_or_purchased: string | undefined;
}

/** One portfolio position from `invstOrSecs/invstOrSec`. */
export interface NportHolding {
  /** SEC asset-type code — EC equity-common, DBT debt, RA repo, STIV short-term investment vehicle, … */
  asset_category: string | undefined;
  /** Units held, in the unit named by `units`. */
  balance: number | undefined;
  /** ISO 3166 country of investment. */
  country: string | undefined;
  /** ISO 4217 code the position is denominated in. */
  currency: string | undefined;
  cusip: string | undefined;
  /** Present exactly when the row files a `debtSec`. */
  debt?: DebtTerms;
  /** Present exactly when the row files a `derivativeInfo`. */
  derivative?: DerivativeTerms;
  /** Fair value hierarchy level; undefined when the filer states "N/A". */
  fair_value_level: 1 | 2 | 3 | undefined;
  isin: string | undefined;
  /** SEC issuer-type code — CORP, MUN, USGSE, … — or the filer's own label when it reports "Other". */
  issuer_category: string | undefined;
  lei: string | undefined;
  /** Issuer name as filed. Derivative positions routinely carry the literal "N/A" here, with the instrument named in {@link NportHolding.title}. */
  name: string;
  /** "Long", "Short", or "N/A" for instruments with no direction. */
  payoff_profile: string | undefined;
  /** Percentage of the fund's net assets, already expressed as a percent (not a fraction). */
  percent_of_net_assets: number | undefined;
  /** Whether the filer marks it a restricted security. */
  restricted: boolean | undefined;
  /** Issuer's own title for the security, often an abbreviated trading name. */
  title: string | undefined;
  /** Unit the balance is counted in — NS number of shares, PA principal amount, NC contracts, OU other. */
  units: string | undefined;
  /** A derivative's is its mark, near its unrealized gain, not its exposure (#338). */
  value_usd: number | undefined;
}

/** A parsed NPORT-P report. */
export interface ParsedNportReport extends NportHeader {
  holdings: NportHolding[];
  /** True when the fund reports this as its final filing on the series. */
  is_final_filing: boolean | undefined;
  net_assets_usd: number | undefined;
  total_assets_usd: number | undefined;
  total_liabilities_usd: number | undefined;
}

/**
 * Drop the literal "N/A" a filer writes into an identifier or classification element it has
 * nothing to put in. These are required elements, so a derivative position fills them rather
 * than omitting them — 598 of the 1,946 positions in one broad small-cap index fund's report
 * carry it for `lei` alone. Carried through, it reads as a value: a CUSIP of "N/A" joins
 * nothing, and an ISO country of "N/A" is not a country. "XXXX" is what SEC publishes in
 * place of a value it withholds, as on every option's `delta`.
 */
function realValue(value: string | undefined): string | undefined {
  return value === undefined || /^(?:N\/A|XXXX)$/i.test(value) ? undefined : value;
}

/** Text of a row's or an instrument's own element, placeholders dropped ({@link realValue}). */
function realText(parent: Element | undefined, tagName: string): string | undefined {
  return realValue(directText(parent, tagName));
}

/** A filed Y or N; undefined for anything else, which is unknown and never false. */
function yesNo(value: string | undefined): boolean | undefined {
  const flag = value?.toUpperCase();
  return flag === 'Y' ? true : flag === 'N' ? false : undefined;
}

/**
 * The portfolio date as YYYY-MM-DD. Unlike the report's other dates, the schema types it by a
 * pattern that admits one-digit months and days (`2026-6-30`), so those are padded first.
 */
function portfolioDate(text: string | undefined): string | undefined {
  return xsDate(text?.replace(/-(\d)(?=-|$)/g, '-0$1'));
}

/**
 * Drop "N/A" and all-zero placeholders (`000000000`) NPORT-P filers write into `<cusip>`
 * for foreign, private, or unlisted securities without a CUSIP (#294), while preserving
 * real CUSIPs with leading or internal zeros (`037833100`).
 */
function realCusip(value: string | undefined): string | undefined {
  const real = realValue(value);
  return real === undefined || /^0+$/.test(real) ? undefined : real;
}

function readHeader(root: AnyNode[]): NportHeader {
  const seriesClass = findTag(root, 'seriesClassInfo');
  const genInfo = findTag(root, 'genInfo');
  return {
    // The identity appears twice — headerData/filerInfo/seriesClassInfo carries the class
    // list, genInfo the human-readable names. Prefer genInfo for the ids too: a truncated
    // read that reached genInfo has both, and genInfo is the block the filer fills in.
    series_id: childText(genInfo, 'seriesId') ?? childText(seriesClass, 'seriesId'),
    // A registrant organized as one fund rather than a series trust still has to fill the
    // element in, and writes "N/A" — a literal that would otherwise be carried downstream
    // as the fund's name.
    series_name: realValue(childText(genInfo, 'seriesName')),
    class_ids: childTexts(seriesClass, 'classId'),
    registrant_name: childText(genInfo, 'regName'),
    registrant_cik: childText(genInfo, 'regCik'),
    report_period_date: portfolioDate(childText(genInfo, 'repPdDate')),
    report_period_end: xsDate(childText(genInfo, 'repPdEnd')),
  };
}

/**
 * Read only the series identity from an NPORT-P document. Tolerates a truncated document,
 * so a caller streaming the response can stop once `</genInfo>` has arrived.
 */
export function parseNportHeader(xml: string): NportHeader {
  return readHeader(parseDocument(xml, { xmlMode: true, decodeEntities: true }).children);
}

/**
 * Read a category the schema expresses two ways: a plain code element (`assetCat`), or —
 * when the filer picks "Other" — a `*Conditional` element carrying the code as an attribute
 * alongside its own free-text label. Prefer the label there; the bare code is "OTHER",
 * which says nothing the caller did not already know from the element being absent.
 */
function category(el: Element, codeTag: string, conditionalTag: string): string | undefined {
  return (
    directText(el, codeTag) ??
    realValue(directAttr(el, conditionalTag, 'desc')) ??
    realValue(directAttr(el, conditionalTag, codeTag))
  );
}

function parseDebt(debtSec: Element): DebtTerms {
  return {
    maturity_date: xsDate(directText(debtSec, 'maturityDt')),
    coupon_kind: realText(debtSec, 'couponKind'),
    annualized_rate: parseNumber(directText(debtSec, 'annualizedRt')),
    in_default: yesNo(directText(debtSec, 'isDefault')),
    in_arrears: yesNo(directText(debtSec, 'areIntrstPmntsInArrs')),
    paid_in_kind: yesNo(directText(debtSec, 'isPaidKind')),
  };
}

/** The kind each `derivativeInfo` element names, by lowercased name. */
const KIND_BY_ELEMENT: ReadonlyMap<string, DerivativeKind> = new Map([
  ['fwdderiv', 'forward'],
  ['futrderiv', 'future'],
  ['swapderiv', 'swap'],
  ['othderiv', 'other'],
]);

/** The kind of an `optionSwaptionWarrantDeriv`, which three share, by its `derivCat`. */
const KIND_BY_CATEGORY: ReadonlyMap<string, DerivativeKind> = new Map([
  ['OPT', 'option'],
  ['SWO', 'swaption'],
  ['WAR', 'warrant'],
]);

/**
 * The kind of a `derivativeInfo`, and the label an "other" one carries. A row that files an
 * element of no kind the schema defines is still a derivative, so it reads as "other" under
 * that element's name rather than as a plain holding.
 */
function derivativeKind(
  terms: Element | undefined,
): Pick<DerivativeTerms, 'kind' | 'kind_description'> {
  if (!terms) return { kind: 'other', kind_description: undefined };
  const element = localName(terms.name);
  const kind =
    KIND_BY_ELEMENT.get(element.toLowerCase()) ??
    KIND_BY_CATEGORY.get(terms.attribs.derivCat?.trim().toUpperCase() ?? '');
  if (kind === undefined) return { kind: 'other', kind_description: element };
  return {
    kind,
    kind_description:
      kind === 'other' ? realValue(terms.attribs.othDesc?.trim() || undefined) : undefined,
  };
}

/**
 * What a derivative is written on: the index's name, the security's title or issuer, or the
 * title of a nested instrument. A nested instrument with no title of its own gives way to what
 * it is itself written on.
 */
function referenceName(terms: Element | undefined): string | undefined {
  for (let instrument = terms; instrument; ) {
    const described = directTag(instrument, 'descRefInstrmnt');
    const nested = firstElement(directTag(described, 'nestedDerivInfo'));
    const security = directTag(described, 'otherRefInst');
    const name =
      realText(directTag(nested, 'derivAddlInfo'), 'title') ??
      realText(directTag(described, 'indexBasketInfo'), 'indexName') ??
      realText(security, 'issueTitle') ??
      realText(security, 'issuerName');
    if (name) return name;
    instrument = nested;
  }
  return;
}

function parseDerivative(derivativeInfo: Element): DerivativeTerms {
  const terms = firstElement(derivativeInfo);
  const amount = (tagName: string) => parseNumber(directText(terms, tagName));
  const counterparties = (terms?.children ?? [])
    .filter(isTag('counterparties'))
    .map((party) => realText(party, 'counterpartyName'))
    .filter((name) => name !== undefined);
  const expires = ['expDate', 'expDt', 'terminationDt', 'settlementDt']
    .map((tagName) => xsDate(directText(terms, tagName)))
    .find((date) => date !== undefined);
  return {
    ...derivativeKind(terms),
    counterparties: counterparties.length > 0 ? counterparties : undefined,
    reference: referenceName(terms),
    payoff_profile: realText(terms, 'payOffProf'),
    notional: amount('notionalAmt'),
    currency: realText(terms, 'curCd'),
    expires,
    unrealized_appreciation: amount('unrealizedAppr'),
    currency_sold: realText(terms, 'curSold'),
    amount_sold: amount('amtCurSold'),
    currency_bought: realText(terms, 'curPur'),
    amount_bought: amount('amtCurPur'),
    put_call: realText(terms, 'putOrCall'),
    written_or_purchased: realText(terms, 'writtenOrPur'),
    strike: amount('exercisePrice'),
    strike_currency: realText(terms, 'exercisePriceCurCd'),
    underlying_shares: amount('shareNo'),
    underlying_principal: amount('principalAmt'),
  };
}

function fairValueLevel(value: string | undefined): 1 | 2 | 3 | undefined {
  return ([1, 2, 3] as const).find((level) => String(level) === value);
}

/**
 * Read one position. Every field comes from the row's direct children: a derivative nests the
 * instrument it is written on, with a name, identifiers, and currency of its own, and a
 * descendant search answered with those — five euro swaptions in PIMCO's 0001410368-26-090151
 * read a nested swap's "N/A" as their currency (#338).
 */
function parseHolding(el: Element): NportHolding {
  const debtSec = directTag(el, 'debtSec');
  const derivativeInfo = directTag(el, 'derivativeInfo');
  return {
    name: directText(el, 'name') ?? '',
    title: directText(el, 'title'),
    cusip: realCusip(directText(el, 'cusip')),
    isin: realValue(directAttr(directTag(el, 'identifiers'), 'isin', 'value')),
    lei: realText(el, 'lei'),
    balance: parseNumber(directText(el, 'balance')),
    units: directText(el, 'units'),
    currency: realText(el, 'curCd') ?? realValue(directAttr(el, 'currencyConditional', 'curCd')),
    value_usd: parseNumber(directText(el, 'valUSD')),
    percent_of_net_assets: parseNumber(directText(el, 'pctVal')),
    payoff_profile: directText(el, 'payoffProfile'),
    asset_category: category(el, 'assetCat', 'assetConditional'),
    issuer_category: category(el, 'issuerCat', 'issuerConditional'),
    country: realText(el, 'invCountry'),
    fair_value_level: fairValueLevel(directText(el, 'fairValLevel')),
    restricted: yesNo(directText(el, 'isRestrictedSec')),
    ...(debtSec && { debt: parseDebt(debtSec) }),
    ...(derivativeInfo && { derivative: parseDerivative(derivativeInfo) }),
  };
}

/** Parse a complete NPORT-P `primary_doc.xml` into fund-level totals plus every position. */
export function parseNportXml(xml: string): ParsedNportReport {
  const doc = parseDocument(xml, { xmlMode: true, decodeEntities: true });
  const genInfo = findTag(doc.children, 'genInfo');
  const fundInfo = findTag(doc.children, 'fundInfo');
  const investments = findTag(doc.children, 'invstOrSecs');

  const isFinal = childText(genInfo, 'isFinalFiling');
  return {
    ...readHeader(doc.children),
    total_assets_usd: parseNumber(childText(fundInfo, 'totAssets')),
    total_liabilities_usd: parseNumber(childText(fundInfo, 'totLiabs')),
    net_assets_usd: parseNumber(childText(fundInfo, 'netAssets')),
    is_final_filing: isFinal === undefined ? undefined : isFinal.toUpperCase() === 'Y',
    // Scope the position scan to invstOrSecs. Several fundInfo sub-blocks (borrowers,
    // securities-lending counterparties) carry a `name` element too, and an unscoped
    // descendant walk would sweep them in as holdings.
    holdings: findTags(investments?.children, 'invstOrSec').map(parseHolding),
  };
}
