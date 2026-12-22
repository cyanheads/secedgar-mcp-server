/**
 * @fileoverview Tests for ownership-parser — Form 4 and 13F XML parsing.
 * @module tests/services/edgar/ownership-parser
 */

import { describe, expect, it } from 'vitest';
import {
  parseForm4Xml,
  parseInfoTableXml,
  parseThirteenFCoverPage,
} from '@/services/edgar/ownership-parser.js';
import { expectLinearTime } from '../../support/linear-time.js';
import { NVDA_FOOTNOTES, NVDA_FORM4_XML } from '../../support/nvda-form4.js';

/** `xml` with every element written under the namespace prefix `prefix`. */
const underPrefix = (xml: string, prefix: string) =>
  xml.replace(/<(\/?)(?=[A-Za-z])/g, `<$1${prefix}:`);

// ---------------------------------------------------------------------------
// Form 4 parsing
// ---------------------------------------------------------------------------

const FORM4_SIMPLE = `<?xml version="1.0"?>
<ownershipDocument>
  <schemaVersion>X0609</schemaVersion>
  <documentType>4</documentType>
  <periodOfReport>2026-05-27</periodOfReport>
  <issuer>
    <issuerCik>0000320193</issuerCik>
    <issuerName>Apple Inc.</issuerName>
    <issuerTradingSymbol>AAPL</issuerTradingSymbol>
  </issuer>
  <reportingOwner>
    <reportingOwnerId>
      <rptOwnerCik>0001214128</rptOwnerCik>
      <rptOwnerName>LEVINSON ARTHUR D</rptOwnerName>
    </reportingOwnerId>
    <reportingOwnerRelationship>
      <isDirector>true</isDirector>
      <isOfficer>false</isOfficer>
      <isTenPercentOwner>false</isTenPercentOwner>
      <isOther>false</isOther>
    </reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <securityTitle>
        <value>Common Stock</value>
      </securityTitle>
      <transactionDate>
        <value>2026-05-27</value>
      </transactionDate>
      <transactionCoding>
        <transactionFormType>4</transactionFormType>
        <transactionCode>S</transactionCode>
        <equitySwapInvolved>0</equitySwapInvolved>
      </transactionCoding>
      <transactionAmounts>
        <transactionShares>
          <value>50000</value>
        </transactionShares>
        <transactionPricePerShare>
          <value>311.02</value>
        </transactionPricePerShare>
        <transactionAcquiredDisposedCode>
          <value>D</value>
        </transactionAcquiredDisposedCode>
      </transactionAmounts>
      <postTransactionAmounts>
        <sharesOwnedFollowingTransaction>
          <value>3764576</value>
        </sharesOwnedFollowingTransaction>
      </postTransactionAmounts>
      <ownershipNature>
        <directOrIndirectOwnership>
          <value>D</value>
        </directOrIndirectOwnership>
      </ownershipNature>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
</ownershipDocument>`;

const FORM4_GIFT = `<?xml version="1.0"?>
<ownershipDocument>
  <periodOfReport>2026-05-27</periodOfReport>
  <issuer>
    <issuerCik>0000320193</issuerCik>
    <issuerName>Apple Inc.</issuerName>
    <issuerTradingSymbol>AAPL</issuerTradingSymbol>
  </issuer>
  <reportingOwner>
    <reportingOwnerId>
      <rptOwnerCik>0001214128</rptOwnerCik>
      <rptOwnerName>LEVINSON ARTHUR D</rptOwnerName>
    </reportingOwnerId>
    <reportingOwnerRelationship>
      <isDirector>true</isDirector>
      <isOfficer>false</isOfficer>
      <isTenPercentOwner>false</isTenPercentOwner>
      <isOther>false</isOther>
    </reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2026-05-27</value></transactionDate>
      <transactionCoding>
        <transactionCode>G</transactionCode>
      </transactionCoding>
      <transactionAmounts>
        <transactionShares><value>65000</value></transactionShares>
        <transactionPricePerShare><value>0</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <postTransactionAmounts>
        <sharesOwnedFollowingTransaction><value>3699576</value></sharesOwnedFollowingTransaction>
      </postTransactionAmounts>
      <ownershipNature>
        <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
      </ownershipNature>
    </nonDerivativeTransaction>
    <nonDerivativeHolding>
      <securityTitle><value>Common Stock</value></securityTitle>
      <postTransactionAmounts>
        <sharesOwnedFollowingTransaction><value>56000</value></sharesOwnedFollowingTransaction>
      </postTransactionAmounts>
      <ownershipNature>
        <directOrIndirectOwnership><value>I</value></directOrIndirectOwnership>
        <natureOfOwnership><value>By Spouse</value></natureOfOwnership>
      </ownershipNature>
    </nonDerivativeHolding>
  </nonDerivativeTable>
</ownershipDocument>`;

describe('parseForm4Xml', () => {
  it('parses issuer metadata', () => {
    const result = parseForm4Xml(FORM4_SIMPLE);
    expect(result.issuer_cik).toBe('0000320193');
    expect(result.issuer_name).toBe('Apple Inc.');
    expect(result.issuer_ticker).toBe('AAPL');
    expect(result.period_of_report).toBe('2026-05-27');
  });

  it('parses reporting owner', () => {
    const result = parseForm4Xml(FORM4_SIMPLE);
    expect(result.reporting_owners).toHaveLength(1);
    const owner = result.reporting_owners[0];
    expect(owner?.cik).toBe('0001214128');
    expect(owner?.name).toBe('LEVINSON ARTHUR D');
    expect(owner?.is_director).toBe(true);
    expect(owner?.is_officer).toBe(false);
    expect(owner?.is_ten_percent_owner).toBe(false);
  });

  it('parses a sale transaction with negative shares', () => {
    const result = parseForm4Xml(FORM4_SIMPLE);
    expect(result.transactions).toHaveLength(1);
    const tx = result.transactions[0]!;
    expect(tx.transaction_code).toBe('S');
    expect(tx.transaction_type).toBe('sale');
    expect(tx.shares_traded).toBe(-50000); // disposal → negative
    expect(tx.price_per_share).toBe(311.02);
    expect(tx.shares_owned_after).toBe(3764576);
    expect(tx.is_derivative).toBe(false);
    expect(tx.ownership_type).toBe('direct');
    expect(tx.security_title).toBe('Common Stock');
    expect(tx.transaction_date).toBe('2026-05-27');
  });

  it('parses a gift transaction (code G)', () => {
    const result = parseForm4Xml(FORM4_GIFT);
    // Only transactions, not holdings
    expect(result.transactions).toHaveLength(1);
    const tx = result.transactions[0]!;
    expect(tx.transaction_code).toBe('G');
    expect(tx.transaction_type).toBe('gift');
    expect(tx.shares_traded).toBe(-65000); // disposal → negative
    expect(tx.price_per_share).toBe(0);
  });

  it('returns empty transactions for filings with only holdings', () => {
    // A filing with only nonDerivativeHolding (no transactions) produces no transactions
    const holdingOnlyXml = `<?xml version="1.0"?><ownershipDocument>
      <issuer><issuerCik>123</issuerCik><issuerName>Test</issuerName></issuer>
      <reportingOwner><reportingOwnerId><rptOwnerCik>456</rptOwnerCik><rptOwnerName>Test Person</rptOwnerName></reportingOwnerId>
        <reportingOwnerRelationship><isDirector>false</isDirector><isOfficer>false</isOfficer><isTenPercentOwner>false</isTenPercentOwner><isOther>false</isOther></reportingOwnerRelationship>
      </reportingOwner>
      <nonDerivativeTable>
        <nonDerivativeHolding>
          <securityTitle><value>Common Stock</value></securityTitle>
          <postTransactionAmounts><sharesOwnedFollowingTransaction><value>1000</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
          <ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
        </nonDerivativeHolding>
      </nonDerivativeTable>
    </ownershipDocument>`;
    const result = parseForm4Xml(holdingOnlyXml);
    expect(result.transactions).toHaveLength(0);
  });

  it('handles malformed/empty XML gracefully', () => {
    const result = parseForm4Xml('<ownershipDocument></ownershipDocument>');
    expect(result.issuer_cik).toBe('');
    expect(result.transactions).toHaveLength(0);
    expect(result.reporting_owners).toHaveLength(0);
  });

  it('reads the date of original submission a 4/A states (#267)', () => {
    const amendment = FORM4_SIMPLE.replace(
      '<documentType>4</documentType>',
      '<documentType>4/A</documentType>\n  <dateOfOriginalSubmission>2026-05-29</dateOfOriginalSubmission>',
    );
    expect(parseForm4Xml(amendment).date_of_original_submission).toBe('2026-05-29');
    expect(parseForm4Xml(FORM4_SIMPLE).date_of_original_submission).toBeUndefined();
  });

  it.each([
    ['2026-05-29-05:00', '2026-05-29'],
    ['05/29/2026', undefined],
    ['', undefined],
  ])('reads the original submission date %j as %j', (written, read) => {
    const amendment = FORM4_SIMPLE.replace(
      '<documentType>4</documentType>',
      `<documentType>4/A</documentType><dateOfOriginalSubmission>${written}</dateOfOriginalSubmission>`,
    );
    expect(parseForm4Xml(amendment).date_of_original_submission).toBe(read);
  });

  it.each([
    ['2026-05-27', '2026-05-27'],
    ['2026-05-27-05:00', '2026-05-27'],
    ['2026-05-27+09:00', '2026-05-27'],
    ['2026-05-27Z', '2026-05-27'],
    ['05/27/2026', undefined],
    ['', undefined],
  ])('reads the transaction date and period of report %j as %j', (written, read) => {
    const parsed = parseForm4Xml(FORM4_SIMPLE.replaceAll('2026-05-27', written));
    expect(parsed.period_of_report).toBe(read);
    expect(parsed.transactions[0]?.transaction_date).toBe(read);
  });
});

// ---------------------------------------------------------------------------
// Transaction codes and equity swaps (#331)
// ---------------------------------------------------------------------------

/** FORM4_SIMPLE's sale with `coding` in place of its transactionCoding element. */
const withCoding = (coding: string) =>
  FORM4_SIMPLE.replace(/<transactionCoding>[\s\S]*<\/transactionCoding>/, coding);

describe('parseForm4Xml — transaction codes (#331)', () => {
  // The 18 codes SEC's ownership XML schema admits (TRANS_CODE_PICKLIST).
  it.each([
    ['A', 'grant_or_award'],
    ['C', 'conversion'],
    ['D', 'return_to_issuer'],
    ['E', 'expiration_short'],
    ['F', 'exercise_price_or_tax_payment'],
    ['G', 'gift'],
    ['H', 'expiration_or_cancellation_long'],
    ['I', 'discretionary'],
    ['J', 'other'],
    ['L', 'small_acquisition'],
    ['M', 'exercise_or_conversion'],
    ['O', 'out_of_money_exercise'],
    ['P', 'purchase'],
    ['S', 'sale'],
    ['U', 'tender'],
    ['W', 'will_or_inheritance'],
    ['X', 'in_or_at_the_money_exercise'],
    ['Z', 'voting_trust_deposit_or_withdrawal'],
  ])('names code %s %s', (code, type) => {
    const coding = `<transactionCoding><transactionCode>${code}</transactionCode></transactionCoding>`;
    expect(parseForm4Xml(withCoding(coding)).transactions).toMatchObject([
      { transaction_code: code, transaction_type: type },
    ]);
  });

  it.each([
    ['no transactionCoding', '', ''],
    ['no transactionCode', '<transactionCoding></transactionCoding>', ''],
    [
      'a blank code',
      '<transactionCoding><transactionCode> </transactionCode></transactionCoding>',
      '',
    ],
    // EDGAR adds V and K to the code it displays; the schema admits neither here.
    [
      'V, which EDGAR only displays',
      '<transactionCoding><transactionCode>V</transactionCode></transactionCoding>',
      'V',
    ],
    [
      'K, which EDGAR only displays',
      '<transactionCoding><transactionCode>K</transactionCode></transactionCoding>',
      'K',
    ],
  ])('reads %s as unknown', (_case, coding, code) => {
    expect(parseForm4Xml(withCoding(coding)).transactions).toMatchObject([
      { transaction_code: code, transaction_type: 'unknown' },
    ]);
  });
});

describe('parseForm4Xml — equity swaps (#331)', () => {
  const swapXml = (element: string) =>
    withCoding(
      `<transactionCoding><transactionCode>P</transactionCode>${element}</transactionCoding>`,
    );

  it.each(['1', 'true', ' 1 '])('flags a row whose equitySwapInvolved is %j', (written) => {
    const xml = swapXml(`<equitySwapInvolved>${written}</equitySwapInvolved>`);
    const derivative = xml.replaceAll('nonDerivative', 'derivative');

    for (const [document, isDerivative] of [
      [xml, false],
      [derivative, true],
    ] as const) {
      expect(parseForm4Xml(document).transactions).toMatchObject([
        { is_derivative: isDerivative, transaction_type: 'purchase', equity_swap: true },
      ]);
    }
  });

  it.each([
    ['0', '<equitySwapInvolved>0</equitySwapInvolved>'],
    ['false', '<equitySwapInvolved>false</equitySwapInvolved>'],
    ['blank', '<equitySwapInvolved></equitySwapInvolved>'],
    ['absent', ''],
  ])('leaves the flag off a row whose equitySwapInvolved is %s', (_case, element) => {
    const [row] = parseForm4Xml(swapXml(element)).transactions;
    expect(row).toMatchObject({ transaction_code: 'P' });
    expect(row).not.toHaveProperty('equity_swap');
  });
});

// ---------------------------------------------------------------------------
// Rule 10b5-1 checkbox and footnotes (#285)
// ---------------------------------------------------------------------------

/** FORM4_SIMPLE with `extra` placed after the reporting owner, where aff10b5One sits. */
const withRootElement = (extra: string) =>
  FORM4_SIMPLE.replace('</reportingOwner>', `</reportingOwner>\n  ${extra}`);

/** FORM4_SIMPLE's transaction with `inner` in place of its whole body, and a footnotes block. */
function transactionXml(inner: string, footnotes = ''): string {
  return FORM4_SIMPLE.replace(
    /<nonDerivativeTransaction>[\s\S]*<\/nonDerivativeTransaction>/,
    `<nonDerivativeTransaction>${inner}</nonDerivativeTransaction>`,
  ).replace('</ownershipDocument>', `${footnotes}</ownershipDocument>`);
}

/** FORM4_SIMPLE with an option exercise beside its sale, a footnote on each element past its coding. */
const FORM4_OPTION = FORM4_SIMPLE.replace(
  '</nonDerivativeTable>',
  `</nonDerivativeTable>
  <derivativeTable>
    <derivativeTransaction>
      <securityTitle><value>Stock Option</value></securityTitle>
      <conversionOrExercisePrice><value>12.5</value><footnoteId id="F1"/></conversionOrExercisePrice>
      <transactionDate><value>2026-05-27</value></transactionDate>
      <deemedExecutionDate><footnoteId id="F2"/></deemedExecutionDate>
      <transactionCoding><transactionCode>M</transactionCode></transactionCoding>
      <transactionTimeliness><value>L</value><footnoteId id="F3"/></transactionTimeliness>
      <transactionAmounts>
        <transactionShares><value>100</value></transactionShares>
        <transactionTotalValue><footnoteId id="F4"/></transactionTotalValue>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <exerciseDate><footnoteId id="F5"/></exerciseDate>
      <expirationDate><value>2030-01-01</value><footnoteId id="F5"/></expirationDate>
      <underlyingSecurity>
        <underlyingSecurityTitle><value>Common Stock</value><footnoteId id="F6"/></underlyingSecurityTitle>
        <underlyingSecurityShares><value>100</value><footnoteId id="F7"/></underlyingSecurityShares>
        <underlyingSecurityValue><footnoteId id="F8"/></underlyingSecurityValue>
      </underlyingSecurity>
      <postTransactionAmounts>
        <valueOwnedFollowingTransaction><footnoteId id="F9"/></valueOwnedFollowingTransaction>
      </postTransactionAmounts>
    </derivativeTransaction>
  </derivativeTable>`,
);

describe('parseForm4Xml — the Rule 10b5-1 checkbox (#285)', () => {
  it.each([
    ['1', true],
    ['true', true],
    [' 1 ', true],
    ['0', false],
    ['false', false],
  ])('reads aff10b5One %j as %j', (written, read) => {
    expect(parseForm4Xml(withRootElement(`<aff10b5One>${written}</aff10b5One>`)).rule10b5_1).toBe(
      read,
    );
  });

  it.each([
    ['another value', '<aff10b5One>yes</aff10b5One>'],
    ['an uppercase value xs:boolean does not allow', '<aff10b5One>TRUE</aff10b5One>'],
    ['an empty element', '<aff10b5One></aff10b5One>'],
    ['a self-closing element', '<aff10b5One/>'],
  ])('leaves the flag absent for %s', (_case, element) => {
    expect(parseForm4Xml(withRootElement(element))).not.toHaveProperty('rule10b5_1');
  });

  it('leaves the flag absent on a filing without the element, rather than reading it as false', () => {
    // Schema X0306 and earlier carry no aff10b5One; parseBool would read the absence as "no".
    expect(parseForm4Xml(FORM4_SIMPLE)).not.toHaveProperty('rule10b5_1');
  });
});

describe('parseForm4Xml — footnotes (#285)', () => {
  it('reads every footnote of the NVIDIA filing, entities decoded', () => {
    const parsed = parseForm4Xml(NVDA_FORM4_XML);
    expect(parsed.rule10b5_1).toBe(true);
    expect([...(parsed.footnotes ?? [])]).toEqual([...NVDA_FOOTNOTES]);
    expect(parsed.footnotes?.get('F4')).toContain('(the "SEC")');
    expect(parsed.footnotes?.get('F11')).toContain('Jen-Hsun & Lori Huang Living Trust');
  });

  it('cites each NVIDIA footnote from the element that carries it, holdings left out', () => {
    const parsed = parseForm4Xml(NVDA_FORM4_XML);
    const [withheld, ...sales] = parsed.transactions;

    expect(parsed.transactions).toHaveLength(8);
    expect(withheld).toMatchObject({ transaction_code: 'F' });
    expect(withheld?.footnotes).toEqual([
      { id: 'F1', field: 'shares_traded' },
      { id: 'F2', field: 'shares_owned_after' },
    ]);
    expect(sales.map((tx) => [tx.transaction_code, tx.footnotes])).toEqual(
      [4, 5, 6, 7, 8, 9, 10].map((n) => [
        'S',
        [
          { id: 'F3', field: 'transaction_code' },
          { id: `F${n}`, field: 'price_per_share' },
        ],
      ]),
    );
    // F11–F18 annotate holding rows only, which the parser does not return.
    const cited = parsed.transactions.flatMap((tx) => tx.footnotes ?? []).map((ref) => ref.id);
    expect(cited.filter((id) => Number(id.slice(1)) >= 11)).toEqual([]);
  });

  it('names each row field a footnoted element feeds, in document order', () => {
    const cite = (id: string) => `<footnoteId id="${id}"/>`;
    const parsed = parseForm4Xml(
      transactionXml(`
        <securityTitle><value>Common Stock</value>${cite('F1')}</securityTitle>
        <transactionDate><value>2026-05-27</value>${cite('F2')}</transactionDate>
        <transactionCoding><transactionCode>S</transactionCode>${cite('F3')}</transactionCoding>
        <transactionAmounts>
          <transactionShares><value>100</value>${cite('F4')}</transactionShares>
          <transactionPricePerShare><value>10</value>${cite('F5')}</transactionPricePerShare>
          <transactionAcquiredDisposedCode><value>D</value>${cite('F6')}</transactionAcquiredDisposedCode>
        </transactionAmounts>
        <postTransactionAmounts>
          <sharesOwnedFollowingTransaction><value>5</value>${cite('F7')}</sharesOwnedFollowingTransaction>
        </postTransactionAmounts>
        <ownershipNature>
          <directOrIndirectOwnership><value>I</value>${cite('F8')}</directOrIndirectOwnership>
          <natureOfOwnership><value>By Trust</value>${cite('F9')}</natureOfOwnership>
        </ownershipNature>`),
    );
    const tx = parsed.transactions[0];

    expect(tx?.footnotes).toEqual([
      { id: 'F1', field: 'security_title' },
      { id: 'F2', field: 'transaction_date' },
      { id: 'F3', field: 'transaction_code' },
      { id: 'F4', field: 'shares_traded' },
      { id: 'F5', field: 'price_per_share' },
      { id: 'F6', field: 'direction' },
      { id: 'F7', field: 'shares_owned_after' },
      { id: 'F8', field: 'ownership_type' },
      { id: 'F9', field: 'ownership_nature' },
    ]);
    // The references sit beside the values, which read as before.
    expect(tx).toMatchObject({
      security_title: 'Common Stock',
      transaction_date: '2026-05-27',
      transaction_code: 'S',
      shares_traded: -100,
      price_per_share: 10,
      shares_owned_after: 5,
      ownership_type: 'indirect',
      ownership_nature: 'By Trust',
    });
  });

  it('names an element with no row field by its name in snake_case, through nested wrappers', () => {
    const option = parseForm4Xml(FORM4_OPTION).transactions.find((tx) => tx.is_derivative);

    expect(option?.footnotes).toEqual([
      { id: 'F1', field: 'conversion_or_exercise_price' },
      { id: 'F2', field: 'deemed_execution_date' },
      { id: 'F3', field: 'transaction_timeliness' },
      { id: 'F4', field: 'transaction_total_value' },
      { id: 'F5', field: 'exercise_date' },
      { id: 'F5', field: 'expiration_date' },
      { id: 'F6', field: 'underlying_security_title' },
      { id: 'F7', field: 'underlying_security_shares' },
      { id: 'F8', field: 'underlying_security_value' },
      { id: 'F9', field: 'value_owned_following_transaction' },
    ]);
  });

  it('yields one reference per id an element lists, and one from an element with no value', () => {
    const parsed = parseForm4Xml(
      transactionXml(`
        <securityTitle><value>Common Stock</value></securityTitle>
        <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
        <transactionAmounts>
          <transactionShares><value>100</value></transactionShares>
          <transactionPricePerShare><footnoteId id="F2"/><footnoteId id="F1"/><footnoteId id="F3"/></transactionPricePerShare>
        </transactionAmounts>`),
    );
    const tx = parsed.transactions[0];

    expect(tx?.footnotes).toEqual([
      { id: 'F2', field: 'price_per_share' },
      { id: 'F1', field: 'price_per_share' },
      { id: 'F3', field: 'price_per_share' },
    ]);
    // The element carries no value, so the price stays unreported.
    expect(tx?.price_per_share).toBeUndefined();
  });

  it('skips a citation with no id, and gives a row citing nothing no footnotes key', () => {
    const parsed = parseForm4Xml(
      transactionXml(
        `<securityTitle><value>Common Stock</value><footnoteId id=" "/><footnoteId/></securityTitle>
         <transactionCoding><transactionCode>S</transactionCode></transactionCoding>`,
      ),
    );
    expect(parsed.transactions[0]).not.toHaveProperty('footnotes');
    expect(parseForm4Xml(FORM4_SIMPLE).transactions[0]).not.toHaveProperty('footnotes');
  });

  it('keeps footnote text as filed, line breaks inside, ends trimmed, the first definition of an id', () => {
    const parsed = parseForm4Xml(
      transactionXml(
        '<securityTitle><value>Common Stock</value><footnoteId id="F1"/></securityTitle>',
        `<footnotes>
          <footnote id="F1">
            First line &amp; more,
            second line.
          </footnote>
          <footnote id="F1">A second definition of F1.</footnote>
          <footnote id="">No id.</footnote>
          <footnote id="F2"></footnote>
        </footnotes>`,
      ),
    );
    expect([...(parsed.footnotes ?? [])]).toEqual([
      ['F1', 'First line & more,\n            second line.'],
      ['F2', ''],
    ]);
  });

  it('leaves footnotes absent on a filing defining none', () => {
    expect(parseForm4Xml(FORM4_SIMPLE)).not.toHaveProperty('footnotes');
    expect(parseForm4Xml(transactionXml('', '<footnotes></footnotes>'))).not.toHaveProperty(
      'footnotes',
    );
  });
});

// ---------------------------------------------------------------------------
// Derivative terms (#339)
// ---------------------------------------------------------------------------

describe('parseForm4Xml — derivative terms (#339)', () => {
  /** The terms of a row, by the field names they return under. */
  const termsOf = (row: object | undefined) =>
    Object.fromEntries(
      Object.entries(row ?? {}).filter(([key]) =>
        /^(conversion_or_exercise_price|exercise_date|expiration_date|underlying_security_)/.test(
          key,
        ),
      ),
    );
  /** FORM4_OPTION's exercise with `terms` in place of its own, and its footnotes left out. */
  const optionTerms = (terms: string) => {
    const xml = FORM4_OPTION.replace(
      /<conversionOrExercisePrice>.*<\/conversionOrExercisePrice>/,
      '',
    )
      .replace(/<exerciseDate>[\s\S]*<\/underlyingSecurity>/, terms)
      .replace(/<footnoteId [^>]*\/>/g, '');
    return termsOf(parseForm4Xml(xml).transactions.find((tx) => tx.is_derivative));
  };

  it('returns each term with a value, a footnote beside it or not, and omits a footnote-only one', () => {
    const option = parseForm4Xml(FORM4_OPTION).transactions.find((tx) => tx.is_derivative);

    // exerciseDate and underlyingSecurityValue hold a footnote alone.
    expect(termsOf(option)).toEqual({
      conversion_or_exercise_price: 12.5,
      expiration_date: '2030-01-01',
      underlying_security_title: 'Common Stock',
      underlying_security_shares: 100,
    });
    expect(option?.security_title).toBe('Stock Option');
    expect(option?.footnotes?.map((ref) => ref.field)).toEqual(
      expect.arrayContaining(['exercise_date', 'underlying_security_value']),
    );
  });

  it('reads both dates without a zone suffix, a price of 0, and a value filed instead of shares', () => {
    expect(
      optionTerms(`
        <conversionOrExercisePrice><value>0</value></conversionOrExercisePrice>
        <exerciseDate><value>2026-05-29-05:00</value></exerciseDate>
        <expirationDate><value>2036-05-29Z</value></expirationDate>
        <underlyingSecurity>
          <underlyingSecurityTitle><value>Class A Units</value></underlyingSecurityTitle>
          <underlyingSecurityValue><value>250000.1234</value></underlyingSecurityValue>
        </underlyingSecurity>`),
    ).toEqual({
      conversion_or_exercise_price: 0,
      exercise_date: '2026-05-29',
      expiration_date: '2036-05-29',
      underlying_security_title: 'Class A Units',
      underlying_security_value: 250_000.1234,
    });
  });

  it.each([
    ['blank', '<value> </value>'],
    ['empty', ''],
  ])('omits every term whose element is %s', (_case, inner) => {
    expect(
      optionTerms(`
        <conversionOrExercisePrice>${inner}</conversionOrExercisePrice>
        <exerciseDate>${inner}</exerciseDate>
        <expirationDate>${inner}</expirationDate>
        <underlyingSecurity>
          <underlyingSecurityTitle>${inner}</underlyingSecurityTitle>
          <underlyingSecurityShares>${inner}</underlyingSecurityShares>
          <underlyingSecurityValue>${inner}</underlyingSecurityValue>
        </underlyingSecurity>`),
    ).toEqual({});
    expect(optionTerms('')).toEqual({});
  });

  it('reads the terms of derivative rows only', () => {
    const [sale] = parseForm4Xml(FORM4_OPTION).transactions;
    expect(sale).toMatchObject({ is_derivative: false });
    expect(termsOf(sale)).toEqual({});

    const asNonDerivative = FORM4_OPTION.replaceAll(
      'derivativeTransaction',
      'nonDerivativeTransaction',
    );
    const [, option] = parseForm4Xml(asNonDerivative).transactions;
    expect(option).toMatchObject({ is_derivative: false, security_title: 'Stock Option' });
    expect(termsOf(option)).toEqual({});
  });
});

describe('parseForm4Xml — a document under a namespace prefix (#295)', () => {
  /** The 4/A spelling of FORM4_OPTION, with the checkbox off and footnotes defined. */
  const amendment = FORM4_OPTION.replace(
    '<documentType>4</documentType>',
    '<documentType>4/A</documentType><dateOfOriginalSubmission>2026-05-29</dateOfOriginalSubmission>',
  )
    .replace('</reportingOwner>', '</reportingOwner><aff10b5One>0</aff10b5One>')
    .replace(
      '</ownershipDocument>',
      '<footnotes><footnote id="F5">Vests &amp; expires.</footnote></footnotes></ownershipDocument>',
    );

  it.each([
    ['the NVIDIA filing', NVDA_FORM4_XML],
    ['a filing with a holding row', FORM4_GIFT],
    ['a 4/A with an option exercise', amendment],
  ])('reads %s as it reads the unprefixed document', (_label, xml) => {
    const unprefixed = parseForm4Xml(xml);
    expect(parseForm4Xml(underPrefix(xml, 'n1'))).toStrictEqual(unprefixed);
    expect(parseForm4Xml(underPrefix(xml, 'edgar-own.1'))).toStrictEqual(unprefixed);
  });

  it('reads the issuer, owner, amendment date, checkbox, and footnote text', () => {
    const parsed = parseForm4Xml(underPrefix(amendment, 'n1'));
    expect(parsed).toMatchObject({
      issuer_cik: '0000320193',
      issuer_name: 'Apple Inc.',
      issuer_ticker: 'AAPL',
      period_of_report: '2026-05-27',
      date_of_original_submission: '2026-05-29',
      rule10b5_1: false,
    });
    expect(parsed.reporting_owners).toEqual([
      expect.objectContaining({ cik: '0001214128', name: 'LEVINSON ARTHUR D', is_director: true }),
    ]);
    expect([...(parsed.footnotes ?? [])]).toEqual([['F5', 'Vests & expires.']]);
  });

  it('reads the rows, and names a footnoted element without its prefix', () => {
    const [sale, option] = parseForm4Xml(underPrefix(amendment, 'n1')).transactions;
    expect(sale).toMatchObject({
      is_derivative: false,
      security_title: 'Common Stock',
      transaction_date: '2026-05-27',
      transaction_code: 'S',
      shares_traded: -50000,
      price_per_share: 311.02,
      shares_owned_after: 3764576,
      ownership_type: 'direct',
    });
    expect(option).toMatchObject({ is_derivative: true, transaction_code: 'M' });
    expect(option?.footnotes?.map((ref) => ref.field)).toEqual([
      'conversion_or_exercise_price',
      'deemed_execution_date',
      'transaction_timeliness',
      'transaction_total_value',
      'exercise_date',
      'expiration_date',
      'underlying_security_title',
      'underlying_security_shares',
      'underlying_security_value',
      'value_owned_following_transaction',
    ]);
  });

  it('reads only the document’s own footnotes block, not one nested below it', () => {
    const nested = underPrefix(
      transactionXml(
        '',
        '<wrap><footnotes><footnote id="F1">Nested.</footnote></footnotes></wrap>',
      ),
      'n1',
    );
    expect(parseForm4Xml(nested).issuer_cik).toBe('0000320193');
    expect(parseForm4Xml(nested)).not.toHaveProperty('footnotes');
  });
});

describe('parseForm4Xml — footnote reading stays linear in the input (#285)', () => {
  /** A one-transaction Form 4 whose transaction holds `inner` and whose footnotes block holds `footnotes`. */
  const doc = (inner: string, footnotes = '') =>
    transactionXml(
      `<securityTitle><value>Common Stock</value></securityTitle>${inner}`,
      `<footnotes>${footnotes}</footnotes>`,
    );
  const fill = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));
  /** About `chars` characters of `<footnote id="Fi">x` openers, each id new, each closed by `closer` at the end. */
  const nestedFootnotes = (chars: number, closer: string) => {
    const count = Math.ceil(chars / (20 + closer.length));
    const openers = Array.from({ length: count }, (_, i) => `<footnote id="F${i}">x`).join('');
    return openers + closer.repeat(count);
  };

  // Timeout 0: a sync body can't be interrupted; a wall-clock limit only fails it under load.
  it.each([
    [
      'a footnote text of one long line ending in a line break',
      (n: number) => doc('', `<footnote id="F1">${fill('§1 x', n)}\ny</footnote>`),
    ],
    [
      'a footnote text with line breaks throughout',
      (n: number) => doc('', `<footnote id="F1">${fill('  \r\n', n)}</footnote>`),
    ],
    [
      'a long camelCase element name citing a footnote',
      (n: number) => {
        const name = `x${fill('Ab', n)}`;
        return doc(`<${name}><footnoteId id="F1"/></${name}>`);
      },
    ],
    [
      'many citations on one element',
      (n: number) =>
        doc(
          `<transactionPricePerShare>${fill('<footnoteId id="F1"/>', n)}</transactionPricePerShare>`,
        ),
    ],
    [
      'footnote openers with distinct ids and no closer',
      (n: number) => doc('', nestedFootnotes(n, '')),
    ],
    [
      'footnotes nested in footnotes, distinct ids',
      (n: number) => doc('', nestedFootnotes(n, '</footnote>')),
    ],
  ])(
    'reads %s in time linear in its length',
    (_shape, build) => {
      expectLinearTime((xml) => parseForm4Xml(xml), build, 2000);
    },
    0,
  );
});

// ---------------------------------------------------------------------------
// 13F info table parsing
// ---------------------------------------------------------------------------

const INFO_TABLE_XML = `<?xml version="1.0" ?>
<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
  <infoTable>
    <nameOfIssuer>1 800 FLOWERS COM INC</nameOfIssuer>
    <titleOfClass>CL A</titleOfClass>
    <cusip>68243Q106</cusip>
    <value>412257</value>
    <shrsOrPrnAmt>
      <sshPrnamt>104900</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
    <putCall>Call</putCall>
    <investmentDiscretion>DFND</investmentDiscretion>
    <votingAuthority>
      <Sole>104900</Sole>
      <Shared>0</Shared>
      <None>0</None>
    </votingAuthority>
  </infoTable>
  <infoTable>
    <nameOfIssuer>APPLE INC</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>037833100</cusip>
    <value>5000000</value>
    <shrsOrPrnAmt>
      <sshPrnamt>26000</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
    <investmentDiscretion>SOLE</investmentDiscretion>
    <votingAuthority>
      <Sole>26000</Sole>
      <Shared>0</Shared>
      <None>0</None>
    </votingAuthority>
  </infoTable>
</informationTable>`;

const INFO_TABLE_NS1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<ns1:informationTable xmlns:ns1="http://www.sec.gov/edgar/document/thirteenf/informationtable">
  <ns1:infoTable>
    <ns1:nameOfIssuer>Vanguard Index S&amp;P 500 (voo)</ns1:nameOfIssuer>
    <ns1:titleOfClass>ETF</ns1:titleOfClass>
    <ns1:cusip>922908363</ns1:cusip>
    <ns1:value>1347848</ns1:value>
    <ns1:shrsOrPrnAmt>
      <ns1:sshPrnamt>2201</ns1:sshPrnamt>
      <ns1:sshPrnamtType>SH</ns1:sshPrnamtType>
    </ns1:shrsOrPrnAmt>
    <ns1:investmentDiscretion>SOLE</ns1:investmentDiscretion>
    <ns1:votingAuthority>
      <ns1:Sole>2201</ns1:Sole>
      <ns1:Shared>0</ns1:Shared>
      <ns1:None>0</ns1:None>
    </ns1:votingAuthority>
  </ns1:infoTable>
</ns1:informationTable>`;

describe('parseInfoTableXml', () => {
  it('parses multiple holdings rows', () => {
    const result = parseInfoTableXml(INFO_TABLE_XML);
    expect(result.holdings).toHaveLength(2);
  });

  it('parses a Call option row', () => {
    const result = parseInfoTableXml(INFO_TABLE_XML);
    const h = result.holdings[0]!;
    expect(h.issuer_name).toBe('1 800 FLOWERS COM INC');
    expect(h.title_of_class).toBe('CL A');
    expect(h.cusip).toBe('68243Q106');
    expect(h.value_reported).toBe(412257);
    expect(h.shares_or_principal_amount).toBe(104900);
    expect(h.shares_or_principal_type).toBe('SH');
    expect(h.put_call).toBe('Call');
    expect(h.investment_discretion).toBe('DFND');
  });

  it('parses a regular equity row without put/call', () => {
    const result = parseInfoTableXml(INFO_TABLE_XML);
    const h = result.holdings[1]!;
    expect(h.issuer_name).toBe('APPLE INC');
    expect(h.put_call).toBeUndefined();
    expect(h.investment_discretion).toBe('SOLE');
    expect(h.value_reported).toBe(5000000);
  });

  it('handles ns1: namespace prefix variant', () => {
    const result = parseInfoTableXml(INFO_TABLE_NS1);
    expect(result.holdings).toHaveLength(1);
    const h = result.holdings[0]!;
    expect(h.issuer_name).toBe('Vanguard Index S&P 500 (voo)');
    expect(h.cusip).toBe('922908363');
    expect(h.shares_or_principal_amount).toBe(2201);
    expect(h.investment_discretion).toBe('SOLE');
  });

  it.each(['n1', 'ns2', 'ns1', 'thirteen-f.1'])(
    'reads every row of a table under the prefix %s (#295)',
    (prefix) => {
      expect(parseInfoTableXml(underPrefix(INFO_TABLE_XML, prefix)).holdings).toEqual([
        {
          issuer_name: '1 800 FLOWERS COM INC',
          title_of_class: 'CL A',
          cusip: '68243Q106',
          value_reported: 412257,
          shares_or_principal_amount: 104900,
          shares_or_principal_type: 'SH',
          put_call: 'Call',
          investment_discretion: 'DFND',
        },
        {
          issuer_name: 'APPLE INC',
          title_of_class: 'COM',
          cusip: '037833100',
          value_reported: 5000000,
          shares_or_principal_amount: 26000,
          shares_or_principal_type: 'SH',
          put_call: undefined,
          investment_discretion: 'SOLE',
        },
      ]);
    },
  );

  it('matches the whole local name, never a prefix or part of one (#295)', () => {
    const xml = `<n1:informationTable>
      <infoTable:row><n1:cusip>000000000</n1:cusip></infoTable:row>
      <n1:infoTableNote><n1:cusip>111111111</n1:cusip></n1:infoTableNote>
      <n1:infoTable><n1:cusipNote>222222222</n1:cusipNote><n1:cusip>037833100</n1:cusip></n1:infoTable>
    </n1:informationTable>`;
    expect(parseInfoTableXml(xml).holdings.map((row) => row.cusip)).toEqual(['037833100']);
  });

  it('returns empty holdings for empty table', () => {
    const result = parseInfoTableXml(
      '<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable"></informationTable>',
    );
    expect(result.holdings).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 13F cover page (#132)
// ---------------------------------------------------------------------------

describe('parseThirteenFCoverPage', () => {
  it.each(['RESTATEMENT', 'NEW HOLDINGS'])(
    'reads a nested namespace-prefixed amendment type %s',
    (type) => {
      expect(
        parseThirteenFCoverPage(
          `<f:edgarSubmission><f:formData><f:coverPage><f:amendmentInfo><f:amendmentType>${type}</f:amendmentType></f:amendmentInfo></f:coverPage></f:formData></f:edgarSubmission>`,
        ),
      ).toMatchObject({ amendmentType: type });
    },
  );
  it('falls back to reportCalendarOrQuarter when periodOfReport is absent', () => {
    const xml = `<edgarSubmission><formData><coverPage>
      <reportCalendarOrQuarter>09-30-2020</reportCalendarOrQuarter>
      <filingManager><name>A &amp; B CAPITAL</name></filingManager>
    </coverPage></formData></edgarSubmission>`;
    expect(parseThirteenFCoverPage(xml)).toEqual({
      filerName: 'A & B CAPITAL',
      reportingPeriod: '2020-09-30',
    });
  });

  it('takes the filing manager name, not another name element on the page', () => {
    const xml = `<edgarSubmission><formData>
      <signatureBlock><name>Jane Signer</name></signatureBlock>
      <coverPage><filingManager><name>REAL MANAGER LLC</name></filingManager></coverPage>
    </formData></edgarSubmission>`;
    expect(parseThirteenFCoverPage(xml).filerName).toBe('REAL MANAGER LLC');
  });

  it('leaves both fields absent on a page carrying neither, and ignores a malformed date', () => {
    expect(parseThirteenFCoverPage('<edgarSubmission/>')).toEqual({
      filerName: undefined,
      reportingPeriod: undefined,
    });
    expect(
      parseThirteenFCoverPage('<x><periodOfReport>2020-09-30</periodOfReport></x>').reportingPeriod,
    ).toBeUndefined();
  });

  /**
   * What the page says the information table leaves out (#336). Managers under
   * `otherManagersInfo` report holdings this filing does not carry; those under
   * `otherManagers2Info` are included in it.
   */
  describe('holdings reported elsewhere or withheld (#336)', () => {
    const page = (cover: string, summary = '', prefix = '') =>
      `<edgarSubmission><formData><coverPage>${cover}</coverPage><summaryPage>${summary}</summaryPage></formData></edgarSubmission>`.replaceAll(
        /<\/?/g,
        (open) => open + prefix,
      );

    /** Royce & Associates 2026-Q3 (0000906304-26-000218), its manager's CIK cut to seven digits. */
    const ROYCE = `<reportType>13F COMBINATION REPORT</reportType><form13FFileNumber>028-03780</form13FFileNumber>
      <otherManagersInfo><otherManager><cik>0038777</cik><form13FFileNumber>028-00734</form13FFileNumber><name>FRANKLIN TEMPLETON INC</name></otherManager></otherManagersInfo>`;

    it.each(['', 'ns1:'])('reads the report type and its managers under prefix "%s"', (prefix) => {
      expect(parseThirteenFCoverPage(page(ROYCE, '', prefix))).toEqual({
        reportType: '13F COMBINATION REPORT',
        otherManagersReporting: [
          { name: 'FRANKLIN TEMPLETON INC', cik: '0000038777', file_number: '028-00734' },
        ],
      });
    });

    it('keeps a manager listed without a CIK or a 13F file number', () => {
      // Balyasny 2026-Q3 (0001193125-26-463223) names one by CRD number alone.
      const xml = page(
        '<otherManagersInfo><otherManager><crdNumber>000334726</crdNumber><name>Longaeva Partners L.P.</name></otherManager><otherManager><form13FFileNumber>028-14064</form13FFileNumber><name>Sumitomo Mitsui DS &amp; Co</name></otherManager></otherManagersInfo>',
      );
      expect(parseThirteenFCoverPage(xml).otherManagersReporting).toEqual([
        { name: 'Longaeva Partners L.P.' },
        { name: 'Sumitomo Mitsui DS & Co', file_number: '028-14064' },
      ]);
    });

    it('never reads an included manager as one reporting elsewhere', () => {
      const included =
        '<otherManagers2Info><otherManager2><sequenceNumber>1</sequenceNumber><otherManager><cik>42</cik><name>Included LLC</name></otherManager></otherManager2></otherManagers2Info>';

      expect(
        parseThirteenFCoverPage(page('<reportType>13F HOLDINGS REPORT</reportType>', included)),
      ).toEqual({ reportType: '13F HOLDINGS REPORT' });
      expect(
        parseThirteenFCoverPage(page(ROYCE, included)).otherManagersReporting?.map((m) => m.name),
      ).toEqual(['FRANKLIN TEMPLETON INC']);
    });

    it.each([
      ['<isConfidentialOmitted>true</isConfidentialOmitted>', true],
      ['<isConfidentialOmitted> false </isConfidentialOmitted>', false],
      ['<isConfidentialOmitted/>', undefined],
      ['<isConfidentialOmitted>N/A</isConfidentialOmitted>', undefined],
      ['', undefined],
    ])('reads %j as an omission answer of %s', (summary, answer) => {
      expect(parseThirteenFCoverPage(page('', summary)).confidentialOmitted).toBe(answer);
    });

    it.each(['', 'not xml', '<html><body>Request limit</body></html>', '<edgarSubmission/>'])(
      'leaves all three absent on an unreadable page: %j',
      (xml) => {
        const cover = parseThirteenFCoverPage(xml);
        expect(cover.reportType).toBeUndefined();
        expect(cover.otherManagersReporting).toBeUndefined();
        expect(cover.confidentialOmitted).toBeUndefined();
      },
    );
  });
});
