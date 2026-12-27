/**
 * @fileoverview Builds SEC insider transactions data sets, and the submission text of the same
 * filings, from short descriptions, so a test can load one Form 4 from either source.
 * @module tests/support/insider-sets
 */

import { type PostedFile, tsv, zipOf } from './sec-data-sets.js';

/** One transaction row. Dates are YYYY-MM-DD; figures are written as given. */
export interface FormRow {
  /** 'A' or 'D'; disposed for code S, else acquired. */
  acquired?: 'A' | 'D';
  after?: number;
  code: string;
  date?: string;
  derivative?: boolean;
  indirect?: boolean;
  nature?: string;
  /** Footnote ids by the column that cites them, without its `_FN`. */
  notes?: Partial<
    Record<
      | 'DIRECT_INDIRECT_OWNERSHIP'
      | 'NATURE_OF_OWNERSHIP'
      | 'SECURITY_TITLE'
      | 'SHRS_OWND_FOLWNG_TRANS'
      | 'TRANS_PRICEPERSHARE'
      | 'TRANS_SHARES',
      string
    >
  >;
  price?: number;
  shares?: number;
  title?: string;
}

export interface FormOwner {
  cik?: string;
  name?: string;
  /** As the data set writes it: `Director,Officer,TenPercentOwner,Other`. */
  roles?: string;
  title?: string;
}

/** One Form 3, 4, or 5, or an amendment of one. */
export interface FormFiling {
  accession: string;
  /** Filing date a 4/A states for the Form 4 it amends. */
  amends?: string;
  filed: string;
  footnotes?: Record<string, string>;
  form?: string;
  issuer?: { cik?: string; name?: string; ticker?: string };
  owners?: FormOwner[];
  period?: string;
  rows?: FormRow[];
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** `2026-08-10` → `10-AUG-2026`. */
const setDate = (date: string | undefined) =>
  date ? `${date.slice(8)}-${MONTHS[Number(date.slice(5, 7)) - 1]}-${date.slice(0, 4)}` : '';

/** A cell as SEC writes it, quoted when it holds a quotation mark. */
const cell = (text: string) => (text.includes('"') ? `"${text.replaceAll('"', '""')}"` : text);

const ISSUER = { cik: '0000001000', name: 'Issuer Inc.', ticker: 'ISSR' };
const OWNER = { cik: '0000002000', name: 'Doe Jane', roles: 'Director', title: '' };
const TITLE = 'Common Stock';

const NOTE_COLUMNS = [
  'SECURITY_TITLE',
  'TRANS_SHARES',
  'TRANS_PRICEPERSHARE',
  'SHRS_OWND_FOLWNG_TRANS',
  'DIRECT_INDIRECT_OWNERSHIP',
  'NATURE_OF_OWNERSHIP',
] as const;

/** One filing's rows with their natures of ownership moved up to the first of them, as SEC's file has them. */
function withNaturesMovedUp(rows: readonly FormRow[]): FormRow[] {
  const stated = rows.filter((row) => row.nature || row.notes?.NATURE_OF_OWNERSHIP);
  return rows.map(({ nature: _, notes, ...row }, i) => ({
    ...row,
    nature: stated[i]?.nature ?? '',
    notes: { ...notes, NATURE_OF_OWNERSHIP: stated[i]?.notes?.NATURE_OF_OWNERSHIP ?? '' },
  }));
}

/** The tables of a data set holding `filings`. */
export function insiderTables(filings: readonly FormFiling[]): Record<string, string> {
  let key = 9_000_000;
  const rows = (derivative: boolean) =>
    filings.flatMap((filing) =>
      withNaturesMovedUp(
        (filing.rows ?? []).filter((row) => (row.derivative ?? false) === derivative),
      ).map((row) => [
        filing.accession,
        setDate(row.date ?? filing.period ?? filing.filed),
        row.code,
        String(row.shares ?? ''),
        String(row.price ?? ''),
        row.acquired ?? (row.code === 'S' ? 'D' : 'A'),
        String(row.after ?? ''),
        row.indirect ? 'I' : 'D',
        cell(row.nature ?? ''),
        cell(row.title ?? TITLE),
        ...NOTE_COLUMNS.map((column) => row.notes?.[column] ?? ''),
        String(key++),
      ]),
    );
  // SEC's files keep no order of a filing's rows or owners; only a row's key tells it.
  const scrambled = <T>(listed: T[]) => listed.toReversed();
  const transactions = [
    'ACCESSION_NUMBER',
    'TRANS_DATE',
    'TRANS_CODE',
    'TRANS_SHARES',
    'TRANS_PRICEPERSHARE',
    'TRANS_ACQUIRED_DISP_CD',
    'SHRS_OWND_FOLWNG_TRANS',
    'DIRECT_INDIRECT_OWNERSHIP',
    'NATURE_OF_OWNERSHIP',
    'SECURITY_TITLE',
    ...NOTE_COLUMNS.map((column) => `${column}_FN`),
  ];
  return {
    'SUBMISSION.tsv': tsv(
      [
        'ACCESSION_NUMBER',
        'FILING_DATE',
        'PERIOD_OF_REPORT',
        'DATE_OF_ORIG_SUB',
        'DOCUMENT_TYPE',
        'ISSUERCIK',
        'ISSUERNAME',
        'ISSUERTRADINGSYMBOL',
      ],
      filings.map((filing) => [
        filing.accession,
        setDate(filing.filed),
        setDate(filing.period ?? filing.filed),
        setDate(filing.amends),
        filing.form ?? '4',
        filing.issuer?.cik ?? ISSUER.cik,
        cell(filing.issuer?.name ?? ISSUER.name),
        cell(filing.issuer?.ticker ?? ISSUER.ticker),
      ]),
    ),
    'REPORTINGOWNER.tsv': tsv(
      [
        'ACCESSION_NUMBER',
        'RPTOWNERCIK',
        'RPTOWNERNAME',
        'RPTOWNER_RELATIONSHIP',
        'RPTOWNER_TITLE',
      ],
      filings.flatMap((filing) =>
        scrambled(filing.owners ?? [{}]).map((owner) => [
          filing.accession,
          owner.cik ?? OWNER.cik,
          cell(owner.name ?? OWNER.name),
          owner.roles ?? OWNER.roles,
          cell(owner.title ?? OWNER.title),
        ]),
      ),
    ),
    'NONDERIV_TRANS.tsv': tsv([...transactions, 'NONDERIV_TRANS_SK'], scrambled(rows(false))),
    'DERIV_TRANS.tsv': tsv([...transactions, 'DERIV_TRANS_SK'], scrambled(rows(true))),
    'FOOTNOTES.tsv': tsv(
      ['ACCESSION_NUMBER', 'FOOTNOTE_ID', 'FOOTNOTE_TXT'],
      filings.flatMap((filing) =>
        Object.entries(filing.footnotes ?? {}).map(([id, text]) => [
          filing.accession,
          id,
          cell(text),
        ]),
      ),
    ),
  };
}

/** A posted data set holding `filings`. */
export const insiderSet = (
  filings: readonly FormFiling[],
  lastModified = 'Mon, 05 Oct 2026 14:00:00 GMT',
): PostedFile => ({ lastModified, zip: zipOf(insiderTables(filings)) });

const xmlText = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The element of a transaction each data-set column comes from. */
const ELEMENTS = {
  SECURITY_TITLE: 'securityTitle',
  TRANS_SHARES: 'transactionShares',
  TRANS_PRICEPERSHARE: 'transactionPricePerShare',
  SHRS_OWND_FOLWNG_TRANS: 'sharesOwnedFollowingTransaction',
  DIRECT_INDIRECT_OWNERSHIP: 'directOrIndirectOwnership',
  NATURE_OF_OWNERSHIP: 'natureOfOwnership',
} as const;

/** The full submission text EDGAR serves for a filing, its ownership XML inside. */
export function submissionText(filing: FormFiling): string {
  const { footnotes = {}, form = '4', issuer, owners = [{}], rows = [] } = filing;
  const transaction = (row: FormRow) => {
    const element = (column: keyof typeof ELEMENTS, value: string | number | undefined) => {
      const ids = (row.notes?.[column] ?? '').split(',').filter(Boolean);
      const stated = value === undefined ? '' : `<value>${xmlText(String(value))}</value>`;
      return `<${ELEMENTS[column]}>${stated}${ids.map((id) => `<footnoteId id="${id}"/>`).join('')}</${ELEMENTS[column]}>`;
    };
    const tag = row.derivative ? 'derivativeTransaction' : 'nonDerivativeTransaction';
    return `<${tag}>${element('SECURITY_TITLE', row.title ?? TITLE)}
      <transactionDate><value>${row.date ?? filing.period ?? filing.filed}</value></transactionDate>
      <transactionCoding><transactionCode>${row.code}</transactionCode></transactionCoding>
      <transactionAmounts>${element('TRANS_SHARES', row.shares)}${element('TRANS_PRICEPERSHARE', row.price)}
      <transactionAcquiredDisposedCode><value>${row.acquired ?? (row.code === 'S' ? 'D' : 'A')}</value></transactionAcquiredDisposedCode></transactionAmounts>
      <postTransactionAmounts>${element('SHRS_OWND_FOLWNG_TRANS', row.after)}</postTransactionAmounts>
      <ownershipNature>${element('DIRECT_INDIRECT_OWNERSHIP', row.indirect ? 'I' : 'D')}${element('NATURE_OF_OWNERSHIP', row.nature)}</ownershipNature></${tag}>`;
  };
  const owner = ({
    cik = OWNER.cik,
    name = OWNER.name,
    roles = OWNER.roles,
    title = OWNER.title,
  }: FormOwner) => {
    const is = (role: string) => (roles.split(',').includes(role) ? '1' : '0');
    return `<reportingOwner><reportingOwnerId><rptOwnerCik>${cik}</rptOwnerCik><rptOwnerName>${xmlText(name)}</rptOwnerName></reportingOwnerId>
      <reportingOwnerRelationship><isDirector>${is('Director')}</isDirector><isOfficer>${is('Officer')}</isOfficer>
      <isTenPercentOwner>${is('TenPercentOwner')}</isTenPercentOwner><isOther>${is('Other')}</isOther>
      <officerTitle>${xmlText(title)}</officerTitle></reportingOwnerRelationship></reportingOwner>`;
  };
  return `<SEC-DOCUMENT>${filing.accession}.txt
CONFORMED SUBMISSION TYPE:	${form}
<DOCUMENT><TYPE>${form}<TEXT><XML><?xml version="1.0"?>
<ownershipDocument><documentType>${form}</documentType><periodOfReport>${filing.period ?? filing.filed}</periodOfReport>
${filing.amends ? `<dateOfOriginalSubmission>${filing.amends}</dateOfOriginalSubmission>` : ''}
<issuer><issuerCik>${issuer?.cik ?? ISSUER.cik}</issuerCik><issuerName>${xmlText(issuer?.name ?? ISSUER.name)}</issuerName>
<issuerTradingSymbol>${xmlText(issuer?.ticker ?? ISSUER.ticker)}</issuerTradingSymbol></issuer>
${owners.map(owner).join('')}
<nonDerivativeTable>${rows
    .filter((row) => !row.derivative)
    .map(transaction)
    .join('')}</nonDerivativeTable>
<derivativeTable>${rows
    .filter((row) => row.derivative)
    .map(transaction)
    .join('')}</derivativeTable>
<footnotes>${Object.entries(footnotes)
    .map(([id, text]) => `<footnote id="${id}">${xmlText(text)}</footnote>`)
    .join('')}</footnotes>
</ownershipDocument></XML></TEXT></DOCUMENT></SEC-DOCUMENT>`;
}
