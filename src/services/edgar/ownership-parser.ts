/**
 * @fileoverview Pure parsers for SEC ownership form XML — Form 3/4/5 (ownershipDocument)
 * and 13F-HR information tables (informationTable). Elements are matched by local name through
 * `xml-nodes`, so a document parses the same under any namespace prefix or none. Uses
 * htmlparser2 + domutils (direct dependencies). External entity expansion and DTD processing
 * are disabled by default in htmlparser2's xmlMode, preventing XXE.
 * @module services/edgar/ownership-parser
 */

import type { Element } from 'domhandler';
import { textContent } from 'domutils';
import { parseDocument } from 'htmlparser2';
import { childText, findTag, findTags, isTag, localName, parseNumber } from './xml-nodes.js';

/** Transaction type codes used in Form 4 nonDerivativeTransaction/derivativeTransaction. */
const TRANSACTION_CODE_MAP: Record<string, string> = {
  P: 'purchase',
  S: 'sale',
  V: 'voluntary_conversion',
  A: 'grant_or_award',
  D: 'return_to_issuer',
  F: 'tax_withholding',
  G: 'gift',
  M: 'conversion_of_derivative',
  X: 'expiration',
  C: 'conversion',
  E: 'expiration_short',
  H: 'expiration_long',
  I: 'discretionary',
  O: 'out_of_money_exercise',
  U: 'tender',
  W: 'acquired_by_will',
  Z: 'deposit_into_voting_trust',
  J: 'other',
};

/**
 * One footnote a transaction row cites (#285). `field` is the output field the citing element
 * feeds (`transactionCoding` → `transaction_code`), else that element's name in snake_case
 * (`exerciseDate` → `exercise_date`).
 */
export interface FootnoteRef {
  field: string;
  id: string;
}

/** Parsed insider transaction from Form 4 nonDerivativeTransaction or derivativeTransaction. */
export interface InsiderTransaction {
  /** Every footnote the row cites, in document order; absent when it cites none. */
  footnotes?: FootnoteRef[];
  /** True for derivative (options, RSUs, etc.), false for nonDerivative. */
  is_derivative: boolean;
  /** Nature of indirect ownership (e.g. "By Trust", "By Spouse"). */
  ownership_nature: string | undefined;
  /** D = direct ownership, I = indirect. */
  ownership_type: 'direct' | 'indirect' | undefined;
  /** Price per share. 0 for gifts and RSU awards. */
  price_per_share: number | undefined;
  security_title: string;
  shares_owned_after: number | undefined;
  /** Negative = disposal (D), positive = acquisition (A). */
  shares_traded: number | undefined;
  /** Raw 1-letter SEC code, e.g. "S", "P", "M". */
  transaction_code: string;
  transaction_date: string | undefined;
  /** Human-readable description of the code, e.g. "sale", "purchase". */
  transaction_type: string;
}

/** Reporting person info parsed from reportingOwner. */
export interface ReportingOwner {
  cik: string;
  is_director: boolean;
  is_officer: boolean;
  is_other: boolean;
  is_ten_percent_owner: boolean;
  name: string;
  officer_title: string | undefined;
}

/** Parsed result from a Form 3/4/5 ownershipDocument XML. */
export interface ParsedForm4 {
  /**
   * `dateOfOriginalSubmission` (YYYY-MM-DD) — on an amendment, the EDGAR filing date of the
   * filing it amends. Absent on an original, or when the value is not a date.
   */
  date_of_original_submission: string | undefined;
  /** Footnote text by id, as filed with its ends trimmed; absent when the filing defines none. */
  footnotes?: ReadonlyMap<string, string>;
  issuer_cik: string;
  issuer_name: string;
  issuer_ticker: string | undefined;
  period_of_report: string | undefined;
  reporting_owners: ReportingOwner[];
  /**
   * The filing's Rule 10b5-1 checkbox (`aff10b5One`), one value for every row. Absent when the
   * filing carries no such element (schemas before X0407, April 2023) or any value but
   * `1`/`true`/`0`/`false` — unknown, never false.
   */
  rule10b5_1?: boolean;
  transactions: InsiderTransaction[];
}

/** One row from a 13F-HR informationTable/infoTable. */
export interface HoldingRow {
  cusip: string | undefined;
  investment_discretion: 'SOLE' | 'DFND' | 'OTR' | undefined;
  issuer_name: string;
  /** Present only for options positions. */
  put_call: 'Put' | 'Call' | undefined;
  shares_or_principal_amount: number | undefined;
  /** SH = shares, PRN = principal (bonds). */
  shares_or_principal_type: 'SH' | 'PRN' | undefined;
  title_of_class: string | undefined;
  /**
   * Raw `<value>` from the information table. Unit is thousands of USD for filings before
   * the 2023 Form 13F amendments (effective 2023-01-03) and whole USD since; callers
   * normalize to whole USD using the filing date.
   */
  value_reported: number | undefined;
}

/** Parsed result from a 13F information table XML. */
export interface ParsedInfoTable {
  holdings: HoldingRow[];
}

/** Identity fields from a 13F cover page (`primary_doc.xml`). */
export interface ThirteenFCoverPage {
  /** Cover-page amendment classification, when the filer supplies a recognized value. */
  amendmentType?: 'RESTATEMENT' | 'NEW HOLDINGS';
  /** `coverPage/filingManager/name`, entities decoded. */
  filerName: string | undefined;
  /** Period of report as YYYY-MM-DD. */
  reportingPeriod: string | undefined;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Trimmed `<value>` text of the first descendant with this tag name, or undefined. Some older
 * filings omit the `<value>` wrapper, so a tag without one gives its own text.
 */
function valueChild(parent: Element, tagName: string): string | undefined {
  const wrapper = findTag(parent.children, tagName);
  if (!wrapper) return;
  return textContent(findTag(wrapper.children, 'value') ?? wrapper).trim() || undefined;
}

function parseBool(s: string | undefined): boolean {
  return s === 'true' || s === '1';
}

/** The `aff10b5One` spellings xs:boolean allows; anything else, an absent element included, is unknown. */
const RULE_10B5_1_VALUES = new Map([
  ['1', true],
  ['true', true],
  ['0', false],
  ['false', false],
]);

/**
 * Elements whose footnotes annotate a value a transaction row carries, by lowercased name, and
 * that row field. Every other citing element is named by `snakeCase`.
 */
const FOOTNOTE_FIELDS = new Map([
  ['securitytitle', 'security_title'],
  ['transactiondate', 'transaction_date'],
  ['transactioncoding', 'transaction_code'],
  ['transactionshares', 'shares_traded'],
  ['transactionacquireddisposedcode', 'direction'],
  ['transactionpricepershare', 'price_per_share'],
  ['sharesownedfollowingtransaction', 'shares_owned_after'],
  ['directorindirectownership', 'ownership_type'],
  ['natureofownership', 'ownership_nature'],
]);

/** `exerciseDate` → `exercise_date`: an underscore before each capital past the first character, all lowercased. */
function snakeCase(name: string): string {
  let out = '';
  for (const ch of name) {
    const lower = ch.toLowerCase();
    out += lower !== ch && out ? `_${lower}` : lower;
  }
  return out;
}

/**
 * Every `footnoteId` under a transaction element, in document order, named for the element
 * citing it — its parent, whether or not that element also carries a `<value>`.
 */
function footnoteRefs(el: Element): FootnoteRef[] {
  const refs: FootnoteRef[] = [];
  for (const cite of findTags(el.children, 'footnoteId')) {
    const id = cite.attribs.id?.trim();
    if (!id) continue;
    const citing = localName((cite.parent as Element).name);
    refs.push({ id, field: FOOTNOTE_FIELDS.get(citing.toLowerCase()) ?? snakeCase(citing) });
  }
  return refs;
}

/**
 * Each `<footnotes><footnote id>` text, ends trimmed, the first definition of an id kept. Only
 * the `<footnote>` children of the document's own `<footnotes>` block are read, where the schema
 * puts them, so no footnote's text is read inside another's and the read stays linear.
 */
function footnoteTexts(root: Element): Map<string, string> {
  const texts = new Map<string, string>();
  for (const block of root.children.filter(isTag('footnotes'))) {
    for (const note of block.children.filter(isTag('footnote'))) {
      const id = note.attribs.id?.trim();
      if (id && !texts.has(id)) texts.set(id, textContent(note).trim());
    }
  }
  return texts;
}

// ---------------------------------------------------------------------------
// Form 4 parser
// ---------------------------------------------------------------------------

function parseTransaction(el: Element, isDerivative: boolean): InsiderTransaction {
  const code = valueChild(el, 'transactionCode') ?? valueChild(el, 'transactionCoding') ?? '';
  // transactionCode may be nested: <transactionCoding><transactionCode><value>S</value>...
  // The valueChild call on 'transactionCoding' finds the text of the whole sub-tree if no <value>
  // directly under it — we need just the transactionCode value inside transactionCoding.
  const codingEl = findTag(el.children, 'transactionCoding');
  const rawCode = codingEl ? (valueChild(codingEl, 'transactionCode') ?? '') : code;

  const acqDispCode = valueChild(el, 'transactionAcquiredDisposedCode') ?? 'A';
  const sharesRaw = parseNumber(valueChild(el, 'transactionShares'));
  const shares =
    sharesRaw !== undefined
      ? acqDispCode.toUpperCase() === 'D'
        ? -sharesRaw
        : sharesRaw
      : undefined;

  const directOrIndirect = valueChild(el, 'directOrIndirectOwnership')?.toUpperCase();
  const ownershipType: 'direct' | 'indirect' | undefined =
    directOrIndirect === 'D' ? 'direct' : directOrIndirect === 'I' ? 'indirect' : undefined;
  const ownershipNature = valueChild(el, 'natureOfOwnership');
  const footnotes = footnoteRefs(el);

  return {
    ...(footnotes.length > 0 && { footnotes }),
    security_title: valueChild(el, 'securityTitle') ?? '',
    transaction_date: valueChild(el, 'transactionDate'),
    transaction_code: rawCode.toUpperCase(),
    transaction_type: TRANSACTION_CODE_MAP[rawCode.toUpperCase()] ?? 'other',
    is_derivative: isDerivative,
    shares_traded: shares,
    price_per_share: parseNumber(valueChild(el, 'transactionPricePerShare')),
    shares_owned_after: parseNumber(valueChild(el, 'sharesOwnedFollowingTransaction')),
    ownership_type: ownershipType,
    ownership_nature: ownershipNature,
  };
}

function parseReportingOwner(el: Element): ReportingOwner {
  const idEl = findTag(el.children, 'reportingOwnerId');
  const relEl = findTag(el.children, 'reportingOwnerRelationship');

  return {
    cik: childText(idEl, 'rptOwnerCik') ?? '',
    name: childText(idEl, 'rptOwnerName') ?? '',
    is_director: parseBool(childText(relEl, 'isDirector')),
    is_officer: parseBool(childText(relEl, 'isOfficer')),
    is_ten_percent_owner: parseBool(childText(relEl, 'isTenPercentOwner')),
    is_other: parseBool(childText(relEl, 'isOther')),
    officer_title: childText(relEl, 'officerTitle'),
  };
}

/**
 * Parse a Form 3/4/5 ownershipDocument XML string.
 * Disables external entity loading via htmlparser2's xmlMode (no DTD/entity expansion).
 */
export function parseForm4Xml(xml: string): ParsedForm4 {
  const doc = parseDocument(xml, { xmlMode: true, decodeEntities: true });

  const rootEl = findTag(doc.children, 'ownershipDocument');
  const issuerEl = findTag(rootEl?.children, 'issuer', false);

  const transactions: InsiderTransaction[] = [
    ...findTags(rootEl?.children, 'nonDerivativeTransaction').map((el) =>
      parseTransaction(el, false),
    ),
    ...findTags(rootEl?.children, 'derivativeTransaction').map((el) => parseTransaction(el, true)),
  ];

  // An xs:date, which may carry a timezone suffix (`2026-05-29-05:00`); the day is the first ten characters.
  const originalSubmission = childText(rootEl, 'dateOfOriginalSubmission');
  // Tri-state, unlike parseBool: a filing without the element has no answer, not a "no".
  const aff10b5One = childText(rootEl, 'aff10b5One');
  const rule10b5_1 = aff10b5One === undefined ? undefined : RULE_10B5_1_VALUES.get(aff10b5One);
  const footnotes = rootEl ? footnoteTexts(rootEl) : undefined;

  return {
    date_of_original_submission: originalSubmission?.match(/^\d{4}-\d{2}-\d{2}/)?.[0],
    ...(footnotes && footnotes.size > 0 && { footnotes }),
    ...(rule10b5_1 !== undefined && { rule10b5_1 }),
    issuer_cik: childText(issuerEl, 'issuerCik') ?? '',
    issuer_name: childText(issuerEl, 'issuerName') ?? '',
    issuer_ticker: childText(issuerEl, 'issuerTradingSymbol'),
    period_of_report: childText(rootEl, 'periodOfReport'),
    reporting_owners: findTags(rootEl?.children, 'reportingOwner').map(parseReportingOwner),
    transactions,
  };
}

// ---------------------------------------------------------------------------
// 13F information table parser
// ---------------------------------------------------------------------------

/**
 * Parse a 13F-HR information table XML string. Filers write the table in the default namespace
 * or under a prefix of their own (`ns1:`, `n1:`), and every spelling gives the same rows.
 */
export function parseInfoTableXml(xml: string): ParsedInfoTable {
  const doc = parseDocument(xml, { xmlMode: true, decodeEntities: true });

  const holdings: HoldingRow[] = findTags(doc.children, 'infoTable').map((el) => {
    const putCallStr = childText(el, 'putCall');
    const investDisc = childText(el, 'investmentDiscretion');
    const amtEl = findTag(el.children, 'shrsOrPrnAmt');
    const sshPrnamtType = childText(amtEl, 'sshPrnamtType');

    const putCallNorm = putCallStr === 'Put' ? 'Put' : putCallStr === 'Call' ? 'Call' : undefined;
    const typeNorm: 'SH' | 'PRN' | undefined =
      sshPrnamtType?.toUpperCase() === 'SH'
        ? 'SH'
        : sshPrnamtType?.toUpperCase() === 'PRN'
          ? 'PRN'
          : undefined;

    const investDiscNorm =
      investDisc === 'SOLE'
        ? 'SOLE'
        : investDisc === 'DFND'
          ? 'DFND'
          : investDisc === 'OTR'
            ? 'OTR'
            : undefined;

    return {
      issuer_name: childText(el, 'nameOfIssuer') ?? '',
      title_of_class: childText(el, 'titleOfClass'),
      cusip: childText(el, 'cusip'),
      value_reported: parseNumber(childText(el, 'value')),
      shares_or_principal_amount: parseNumber(childText(amtEl, 'sshPrnamt')),
      shares_or_principal_type: typeNorm,
      put_call: putCallNorm,
      investment_discretion: investDiscNorm,
    };
  });

  return { holdings };
}

/**
 * Parse the filer name and period of report from a 13F cover page (`primary_doc.xml`).
 * Read through the XML parser rather than a pattern over the raw text, so the name
 * arrives with its entities decoded (`JPMORGAN CHASE &amp; CO` → `JPMORGAN CHASE & CO`) —
 * the five predefined entities and numeric references, with an unknown entity left as
 * written. Tag lookups ignore a namespace prefix. The period prefers `periodOfReport`
 * over the cover page's `reportCalendarOrQuarter`; both are MM-DD-YYYY.
 */
export function parseThirteenFCoverPage(xml: string): ThirteenFCoverPage {
  const nodes = parseDocument(xml, { xmlMode: true, decodeEntities: true }).children;
  const period = [findTag(nodes, 'periodOfReport'), findTag(nodes, 'reportCalendarOrQuarter')]
    .map((el) => (el ? textContent(el).trim() : ''))
    .find((text) => /^\d{2}-\d{2}-\d{4}$/.test(text));
  const amendmentType = childText(findTag(nodes, 'amendmentInfo'), 'amendmentType');
  return {
    ...(amendmentType === 'RESTATEMENT' || amendmentType === 'NEW HOLDINGS'
      ? { amendmentType }
      : {}),
    filerName: childText(findTag(nodes, 'filingManager'), 'name'),
    reportingPeriod: period && `${period.slice(6)}-${period.slice(0, 2)}-${period.slice(3, 5)}`,
  };
}
