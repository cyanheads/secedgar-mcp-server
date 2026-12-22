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
import {
  childText,
  findTag,
  findTags,
  isTag,
  localName,
  parseNumber,
  xsDate,
} from './xml-nodes.js';

/**
 * Name of each `transactionCode` SEC's ownership XML schema admits, after SEC's code table
 * (https://www.sec.gov/edgar/searchedgar/ownershipformcodes.html). That table also lists V and
 * K, which EDGAR adds to the code it displays, from `transactionFormType` and
 * `equitySwapInvolved`; neither is ever filed as a `transactionCode`.
 */
const TRANSACTION_CODE_MAP: ReadonlyMap<string, string> = new Map([
  ['P', 'purchase'],
  ['S', 'sale'],
  ['A', 'grant_or_award'],
  ['D', 'return_to_issuer'],
  ['F', 'exercise_price_or_tax_payment'],
  ['I', 'discretionary'],
  ['M', 'exercise_or_conversion'],
  ['C', 'conversion'],
  ['E', 'expiration_short'],
  ['H', 'expiration_or_cancellation_long'],
  ['O', 'out_of_money_exercise'],
  ['X', 'in_or_at_the_money_exercise'],
  ['G', 'gift'],
  ['L', 'small_acquisition'],
  ['W', 'will_or_inheritance'],
  ['Z', 'voting_trust_deposit_or_withdrawal'],
  ['J', 'other'],
  ['U', 'tender'],
]);

/**
 * One footnote a transaction row cites (#285). `field` is the output field the citing element
 * feeds (`transactionCoding` → `transaction_code`), else that element's name in snake_case
 * (`deemedExecutionDate` → `deemed_execution_date`).
 */
export interface FootnoteRef {
  field: string;
  id: string;
}

/**
 * What a derivative row states of its instrument (#339), each key absent when its element holds
 * no value. A filer often gives a term as a footnote alone, which the row's `footnotes` cites
 * under the same field name.
 */
export interface DerivativeTerms {
  /** As filed: the XML names no currency. */
  conversion_or_exercise_price?: number;
  /** The date the derivative becomes exercisable, YYYY-MM-DD — not the date it was exercised. */
  exercise_date?: string;
  /** YYYY-MM-DD. */
  expiration_date?: string;
  underlying_security_shares?: number;
  underlying_security_title?: string;
  /** Filed in place of `underlying_security_shares`, never beside it; no currency named. */
  underlying_security_value?: number;
}

/** Parsed insider transaction from Form 4 nonDerivativeTransaction or derivativeTransaction. */
export interface InsiderTransaction extends DerivativeTerms {
  /** `equitySwapInvolved`: the trade was made through an equity swap. Present only when true. */
  equity_swap?: true;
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
  /** YYYY-MM-DD. */
  transaction_date: string | undefined;
  /** Name of the code, e.g. "sale", "purchase"; "unknown" for no code or one SEC does not define. */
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
  /** YYYY-MM-DD. */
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

/** A manager whose own 13F reports holdings the filing that names it leaves out. */
export interface OtherReportingManager {
  /** Zero-padded to 10 digits. Absent when the filer names the manager another way. */
  cik?: string;
  /** Form 13F file number, `028-NNNNN`. */
  file_number?: string;
  name: string;
}

/** Identity and completeness fields from a 13F's `primary_doc.xml`: its cover and summary pages. */
export interface ThirteenFCoverPage {
  /** Cover-page amendment classification, when the filer supplies a recognized value. */
  amendmentType?: 'RESTATEMENT' | 'NEW HOLDINGS';
  /** Whether positions were withheld from the public table. Absent when the page does not say. */
  confidentialOmitted?: boolean;
  /** `coverPage/filingManager/name`, entities decoded. */
  filerName: string | undefined;
  /** The managers under `otherManagersInfo`, in filing order. Absent when it lists none. */
  otherManagersReporting?: OtherReportingManager[];
  /** Period of report as YYYY-MM-DD. */
  reportingPeriod: string | undefined;
  /** `13F HOLDINGS REPORT`, `13F COMBINATION REPORT`, or `13F NOTICE`, as filed. */
  reportType?: string;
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

/** The spellings xs:boolean allows; anything else, an absent element included, is unknown. */
const XS_BOOLEANS = new Map([
  ['1', true],
  ['true', true],
  ['0', false],
  ['false', false],
]);

/**
 * Elements whose footnotes annotate a value every transaction row carries, by lowercased name,
 * and that row field. Every other citing element is named by `snakeCase`, which is also the name
 * of the `DerivativeTerms` field it feeds, if it feeds one.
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

/** The terms a `derivativeTransaction` states, one key per element that holds a value. */
function derivativeTerms(el: Element): DerivativeTerms {
  const price = parseNumber(valueChild(el, 'conversionOrExercisePrice'));
  const exerciseDate = xsDate(valueChild(el, 'exerciseDate'));
  const expirationDate = xsDate(valueChild(el, 'expirationDate'));
  const title = valueChild(el, 'underlyingSecurityTitle');
  const shares = parseNumber(valueChild(el, 'underlyingSecurityShares'));
  const value = parseNumber(valueChild(el, 'underlyingSecurityValue'));
  return {
    ...(price !== undefined && { conversion_or_exercise_price: price }),
    ...(exerciseDate && { exercise_date: exerciseDate }),
    ...(expirationDate && { expiration_date: expirationDate }),
    ...(title && { underlying_security_title: title }),
    ...(shares !== undefined && { underlying_security_shares: shares }),
    ...(value !== undefined && { underlying_security_value: value }),
  };
}

function parseTransaction(el: Element, isDerivative: boolean): InsiderTransaction {
  const code = valueChild(el, 'transactionCode') ?? valueChild(el, 'transactionCoding') ?? '';
  // transactionCode may be nested: <transactionCoding><transactionCode><value>S</value>...
  // The valueChild call on 'transactionCoding' finds the text of the whole sub-tree if no <value>
  // directly under it — we need just the transactionCode value inside transactionCoding.
  const codingEl = findTag(el.children, 'transactionCoding');
  const rawCode = codingEl ? (valueChild(codingEl, 'transactionCode') ?? '') : code;
  const transactionCode = rawCode.toUpperCase();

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
    transaction_date: xsDate(valueChild(el, 'transactionDate')),
    transaction_code: transactionCode,
    transaction_type: TRANSACTION_CODE_MAP.get(transactionCode) ?? 'unknown',
    ...(parseBool(valueChild(el, 'equitySwapInvolved')) && { equity_swap: true as const }),
    is_derivative: isDerivative,
    shares_traded: shares,
    price_per_share: parseNumber(valueChild(el, 'transactionPricePerShare')),
    shares_owned_after: parseNumber(valueChild(el, 'sharesOwnedFollowingTransaction')),
    ownership_type: ownershipType,
    ownership_nature: ownershipNature,
    ...(isDerivative && derivativeTerms(el)),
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

  // Tri-state, unlike parseBool: a filing without the element has no answer, not a "no".
  const aff10b5One = childText(rootEl, 'aff10b5One');
  const rule10b5_1 = aff10b5One === undefined ? undefined : XS_BOOLEANS.get(aff10b5One);
  const footnotes = rootEl ? footnoteTexts(rootEl) : undefined;

  return {
    date_of_original_submission: xsDate(childText(rootEl, 'dateOfOriginalSubmission')),
    ...(footnotes && footnotes.size > 0 && { footnotes }),
    ...(rule10b5_1 !== undefined && { rule10b5_1 }),
    issuer_cik: childText(issuerEl, 'issuerCik') ?? '',
    issuer_name: childText(issuerEl, 'issuerName') ?? '',
    issuer_ticker: childText(issuerEl, 'issuerTradingSymbol'),
    period_of_report: xsDate(childText(rootEl, 'periodOfReport')),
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

/** One `otherManager`. Only `name` is required by the schema, and a CIK may be filed unpadded. */
function parseOtherManager(el: Element): OtherReportingManager {
  const cik = childText(el, 'cik');
  const fileNumber = childText(el, 'form13FFileNumber');
  return {
    name: childText(el, 'name') ?? '',
    ...(cik && { cik: cik.padStart(10, '0') }),
    ...(fileNumber && { file_number: fileNumber }),
  };
}

/**
 * Parse a 13F cover page (`primary_doc.xml`): filer name, period of report, amendment type, and
 * what the information table leaves out (#336).
 * Read through the XML parser rather than a pattern over the raw text, so the name
 * arrives with its entities decoded (`JPMORGAN CHASE &amp; CO` → `JPMORGAN CHASE & CO`) —
 * the five predefined entities and numeric references, with an unknown entity left as
 * written. Tag lookups ignore a namespace prefix. The period prefers `periodOfReport`
 * over the cover page's `reportCalendarOrQuarter`; both are MM-DD-YYYY.
 *
 * `otherManager` also appears under the summary page's `otherManagers2Info`, where it names a
 * manager whose holdings the table includes, so only `otherManagersInfo`'s own children count.
 */
export function parseThirteenFCoverPage(xml: string): ThirteenFCoverPage {
  const nodes = parseDocument(xml, { xmlMode: true, decodeEntities: true }).children;
  const text = (tagName: string) => textContent(findTag(nodes, tagName) ?? []).trim();
  const period = [text('periodOfReport'), text('reportCalendarOrQuarter')].find((date) =>
    /^\d{2}-\d{2}-\d{4}$/.test(date),
  );
  const amendmentType = childText(findTag(nodes, 'amendmentInfo'), 'amendmentType');
  const reportType = text('reportType');
  // A page without the element gives no answer.
  const confidentialOmitted = XS_BOOLEANS.get(text('isConfidentialOmitted'));
  const managers = (findTag(nodes, 'otherManagersInfo')?.children ?? [])
    .filter(isTag('otherManager'))
    .map(parseOtherManager);
  return {
    ...(amendmentType === 'RESTATEMENT' || amendmentType === 'NEW HOLDINGS'
      ? { amendmentType }
      : {}),
    ...(confidentialOmitted !== undefined && { confidentialOmitted }),
    ...(managers.length > 0 && { otherManagersReporting: managers }),
    ...(reportType && { reportType }),
    filerName: childText(findTag(nodes, 'filingManager'), 'name'),
    reportingPeriod: period && `${period.slice(6)}-${period.slice(0, 2)}-${period.slice(3, 5)}`,
  };
}
