/**
 * @fileoverview NVIDIA's Form 4 0001045810-25-000143 (Jen-Hsun Huang, filed 2025-06-23) as its
 *   ownership XML lays it out: a tax-withholding row citing F1 and F2, seven Rule 10b5-1 sales
 *   each citing F3 from its transaction coding and one of F4–F10 from its price, and eight
 *   holding rows citing F11–F18 from their nature of ownership. Values and footnote text are the
 *   filing's own, for the tests that read Rule 10b5-1 flags and footnotes (#285).
 * @module tests/support/nvda-form4
 */

export const NVDA_FILING = '0001045810-25-000143';
export const NVDA_CIK = '0001045810';
export const HUANG_CIK = '0001197649';

/** The sale price ranges F4–F10 state, in sale order. */
const SALE_RANGES = [
  ['142.720', '143.710'],
  ['143.715', '144.680'],
  ['144.710', '145.700'],
  ['145.705', '146.090'],
  ['142.120', '143.110'],
  ['143.130', '144.120'],
  ['144.130', '144.670'],
] as const;

/** Each sale: transaction date, shares, weighted average price, shares owned after. */
const SALES = [
  ['2025-06-20', '10232', '143.4568', '75762993'],
  ['2025-06-20', '27563', '144.0127', '75735430'],
  ['2025-06-20', '8691', '145.3591', '75726739'],
  ['2025-06-20', '3514', '145.864', '75723225'],
  ['2025-06-23', '4937', '142.8047', '75718288'],
  ['2025-06-23', '33194', '143.7742', '75685094'],
  ['2025-06-23', '11869', '144.3225', '75673225'],
] as const;

/** The holdings F11–F18 describe. */
const HOLDINGS = [
  ['582503470', 'By Trust'],
  ['49489560', 'By Partnership'],
  ['22280000', 'By Irrevocable Trust'],
  ['50078000', 'By Irrevocable Remainder Trust'],
  ['29512185', 'By Grantor Retained Annuity Trust 1'],
  ['29512185', 'By Grantor Retained Annuity Trust 2'],
  ['10000000', 'By Limited Liability Company 1'],
  ['10000000', 'By Limited Liability Company 2'],
] as const;

/** Footnote text by id, decoded as the parser reads it. */
export const NVDA_FOOTNOTES: ReadonlyMap<string, string> = new Map([
  [
    'F1',
    'Represents shares withheld by the Issuer to satisfy taxes due by the Reporting Person in connection with the vesting of restricted stock units previously reported on a Form 4.',
  ],
  [
    'F2',
    'Includes 40,842 shares issued upon the vesting of restricted stock units previously reported on a Form 4.',
  ],
  [
    'F3',
    'The reported transaction was effected pursuant to a Rule 10b5-1 trading plan adopted by the Reporting Person on March 20, 2025.',
  ],
  ...SALE_RANGES.map(([low, high], i): [string, string] => [
    `F${i + 4}`,
    `Represents weighted average sales price. The shares were sold at prices ranging from $${low} to $${high}. The Reporting Person will provide upon request, to the ${i === 0 ? 'Securities and Exchange Commission (the "SEC")' : 'SEC'}, the Issuer or security holder of the Issuer, full information regarding the number of shares sold at each separate price.`,
  ]),
  [
    'F11',
    'The shares are held by Jen-Hsun Huang and Lori Huang, as co-trustees of the Jen-Hsun & Lori Huang Living Trust, u/a/d May 1, 1995 (the "Trust").',
  ],
  [
    'F12',
    'The shares are held by J. and L. Huang Investments, L.P., of which the Trust is the general partner.',
  ],
  [
    'F13',
    'The shares are held by The Huang 2012 Irrevocable Trust, of which the Reporting Person is a trustee.',
  ],
  [
    'F14',
    'The shares are held by The Huang Irrevocable Remainder Trust u/a/d February 19, 2016, of which the Reporting Person is a trustee.',
  ],
  ['F15', 'The shares are held by The Lori Lynn Huang 2016 Annuity Trust II Agreement.'],
  ['F16', 'The shares are held by The Jen-Hsun Huang 2016 Annuity Trust II Agreement.'],
  ['F17', 'The shares are held by TARG S LLC, of which the Trust is the sole member.'],
  ['F18', 'The shares are held by TARG M LLC, of which the Trust is the sole member.'],
]);

const xmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

function sale([date, shares, price, after]: (typeof SALES)[number], i: number): string {
  return `
        <nonDerivativeTransaction>
            <securityTitle>
                <value>Common Stock</value>
            </securityTitle>
            <transactionDate>
                <value>${date}</value>
            </transactionDate>
            <transactionCoding>
                <transactionFormType>4</transactionFormType>
                <transactionCode>S</transactionCode>
                <equitySwapInvolved>0</equitySwapInvolved>
                <footnoteId id="F3"/>
            </transactionCoding>
            <transactionAmounts>
                <transactionShares>
                    <value>${shares}</value>
                </transactionShares>
                <transactionPricePerShare>
                    <value>${price}</value>
                    <footnoteId id="F${i + 4}"/>
                </transactionPricePerShare>
                <transactionAcquiredDisposedCode>
                    <value>D</value>
                </transactionAcquiredDisposedCode>
            </transactionAmounts>
            <postTransactionAmounts>
                <sharesOwnedFollowingTransaction>
                    <value>${after}</value>
                </sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
                <directOrIndirectOwnership>
                    <value>D</value>
                </directOrIndirectOwnership>
            </ownershipNature>
        </nonDerivativeTransaction>`;
}

function holding([shares, nature]: (typeof HOLDINGS)[number], i: number): string {
  return `
        <nonDerivativeHolding>
            <securityTitle>
                <value>Common Stock</value>
            </securityTitle>
            <postTransactionAmounts>
                <sharesOwnedFollowingTransaction>
                    <value>${shares}</value>
                </sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
                <directOrIndirectOwnership>
                    <value>I</value>
                </directOrIndirectOwnership>
                <natureOfOwnership>
                    <value>${nature}</value>
                    <footnoteId id="F${i + 11}"/>
                </natureOfOwnership>
            </ownershipNature>
        </nonDerivativeHolding>`;
}

/** The filing's ownership XML. */
export const NVDA_FORM4_XML = `<?xml version="1.0"?>
<ownershipDocument>

    <schemaVersion>X0508</schemaVersion>

    <documentType>4</documentType>

    <periodOfReport>2025-06-18</periodOfReport>

    <notSubjectToSection16>0</notSubjectToSection16>

    <issuer>
        <issuerCik>${NVDA_CIK}</issuerCik>
        <issuerName>NVIDIA CORP</issuerName>
        <issuerTradingSymbol>NVDA</issuerTradingSymbol>
    </issuer>

    <reportingOwner>
        <reportingOwnerId>
            <rptOwnerCik>${HUANG_CIK}</rptOwnerCik>
            <rptOwnerName>HUANG JEN HSUN</rptOwnerName>
        </reportingOwnerId>
        <reportingOwnerRelationship>
            <isDirector>1</isDirector>
            <isOfficer>1</isOfficer>
            <isTenPercentOwner>0</isTenPercentOwner>
            <isOther>0</isOther>
            <officerTitle>President and CEO</officerTitle>
            <otherText></otherText>
        </reportingOwnerRelationship>
    </reportingOwner>

    <aff10b5One>1</aff10b5One>

    <nonDerivativeTable>
        <nonDerivativeTransaction>
            <securityTitle>
                <value>Common Stock</value>
            </securityTitle>
            <transactionDate>
                <value>2025-06-18</value>
            </transactionDate>
            <transactionCoding>
                <transactionFormType>4</transactionFormType>
                <transactionCode>F</transactionCode>
                <equitySwapInvolved>0</equitySwapInvolved>
            </transactionCoding>
            <transactionAmounts>
                <transactionShares>
                    <value>40163</value>
                    <footnoteId id="F1"/>
                </transactionShares>
                <transactionPricePerShare>
                    <value>144.12</value>
                </transactionPricePerShare>
                <transactionAcquiredDisposedCode>
                    <value>D</value>
                </transactionAcquiredDisposedCode>
            </transactionAmounts>
            <postTransactionAmounts>
                <sharesOwnedFollowingTransaction>
                    <value>75773225</value>
                    <footnoteId id="F2"/>
                </sharesOwnedFollowingTransaction>
            </postTransactionAmounts>
            <ownershipNature>
                <directOrIndirectOwnership>
                    <value>D</value>
                </directOrIndirectOwnership>
            </ownershipNature>
        </nonDerivativeTransaction>${SALES.map(sale).join('')}${HOLDINGS.map(holding).join('')}
    </nonDerivativeTable>

    <derivativeTable></derivativeTable>

    <footnotes>${[...NVDA_FOOTNOTES]
      .map(([id, text]) => `\n        <footnote id="${id}">${xmlText(text)}</footnote>`)
      .join('')}
    </footnotes>

    <remarks></remarks>

    <ownerSignature>
        <signatureName>/s/ Rebecca Peters, Attorney-in-Fact for Jen-Hsun Huang</signatureName>
        <signatureDate>2025-06-23</signatureDate>
    </ownerSignature>
</ownershipDocument>`;
