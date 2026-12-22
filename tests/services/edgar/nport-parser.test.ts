/**
 * @fileoverview Tests for the NPORT-P parser — the cheap header read a series scan depends
 * on, the full report parse, and the two shapes that make a naive parse wrong: a registrant
 * that files as one fund with no series, and fund-level blocks that reuse the `name` element
 * the holdings scan looks for.
 * @module tests/services/edgar/nport-parser
 */

import { describe, expect, it } from 'vitest';
import { parseNportHeader, parseNportXml } from '@/services/edgar/nport-parser.js';

/** Header of a series-trust report, as far as the identity block a routing scan reads. */
const HEADER = `<?xml version="1.0" encoding="UTF-8"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/nport">
  <headerData>
    <submissionType>NPORT-P</submissionType>
    <filerInfo>
      <seriesClassInfo>
        <seriesId>S000002839</seriesId>
        <classId>C000007774</classId>
        <classId>C000092055</classId>
      </seriesClassInfo>
    </filerInfo>
  </headerData>
  <formData>
    <genInfo>
      <regName>Vanguard Index Funds</regName>
      <regCik>0000036405</regCik>
      <seriesName>VANGUARD 500 INDEX FUND</seriesName>
      <seriesId>S000002839</seriesId>
      <repPdEnd>2026-12-31</repPdEnd>
      <repPdDate>2026-03-31</repPdDate>
      <isFinalFiling>N</isFinalFiling>
    </genInfo>`;

const FULL = `${HEADER}
    <fundInfo>
      <totAssets>1423980320891.15</totAssets>
      <totLiabs>2717009488.26</totLiabs>
      <netAssets>1421263311402.89</netAssets>
      <securitiesLending>
        <name>COUNTERPARTY BANK NA</name>
        <lei>NOTAHOLDING00000000</lei>
      </securitiesLending>
    </fundInfo>
    <invstOrSecs>
      <invstOrSec>
        <name>NVIDIA Corp</name>
        <lei>549300S4KLFTLO7GSQ80</lei>
        <title>NVIDIA CORP</title>
        <cusip>67066G104</cusip>
        <identifiers><isin value="US67066G1040"/></identifiers>
        <balance>617520783</balance>
        <units>NS</units>
        <curCd>USD</curCd>
        <valUSD>107695624555.20</valUSD>
        <pctVal>7.577500000000</pctVal>
        <payoffProfile>Long</payoffProfile>
        <assetCat>EC</assetCat>
        <issuerCat>CORP</issuerCat>
        <invCountry>US</invCountry>
      </invstOrSec>
      <invstOrSec>
        <name>Cash Collateral Pool</name>
        <balance>1,000,000</balance>
        <units>PA</units>
        <curCd>EUR</curCd>
        <valUSD>1100000</valUSD>
        <pctVal>0.0001</pctVal>
        <assetCat>STIV</assetCat>
      </invstOrSec>
    </invstOrSecs>
  </formData>
</edgarSubmission>`;

/** A registrant organized as a single fund writes "N/A" into the series name element. */
const SERIESLESS = `<?xml version="1.0" encoding="UTF-8"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/nport">
  <headerData><submissionType>NPORT-P</submissionType><filerInfo/></headerData>
  <formData>
    <genInfo>
      <regName>State Street(R) SPDR(R) S&amp;P 500(R) ETF Trust</regName>
      <regCik>0000884394</regCik>
      <seriesName>N/A</seriesName>
      <repPdEnd>2026-09-30</repPdEnd>
      <repPdDate>2026-03-31</repPdDate>
      <isFinalFiling>N</isFinalFiling>
    </genInfo>
    <invstOrSecs/>
  </formData>
</edgarSubmission>`;

/**
 * A commodity-strategy swap and an equity right — the two shapes a naive read gets wrong.
 * The swap fills every identifier element it has nothing for with the literal "N/A" and
 * classifies its issuer through `issuerConditional` with a "N/A" description, so only the
 * bare code survives; the right classifies its asset through `assetConditional`, where the
 * filer's own description is the whole content and the code is just "OTHER".
 */
const CONDITIONAL = `<?xml version="1.0" encoding="UTF-8"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/nport">
  <headerData><submissionType>NPORT-P</submissionType><filerInfo/></headerData>
  <formData>
    <genInfo><regName>Invesco</regName><regCik>0001595386</regCik><repPdDate>2026-03-31</repPdDate></genInfo>
    <invstOrSecs>
      <invstOrSec>
        <name>N/A</name>
        <lei>N/A</lei>
        <title>BOFA MERRILL LYNCH COMMODITY MLBXIVMB EXCESS RETURN STRATEGY</title>
        <cusip>N/A</cusip>
        <identifiers><isin value="N/A"/></identifiers>
        <balance>1.00000000</balance>
        <units>NC</units>
        <curCd>USD</curCd>
        <valUSD>38053753.49</valUSD>
        <pctVal>0.600311428818</pctVal>
        <payoffProfile>N/A</payoffProfile>
        <assetCat>DCO</assetCat>
        <issuerConditional desc="N/A" issuerCat="OTHER"/>
        <invCountry>N/A</invCountry>
      </invstOrSec>
      <invstOrSec>
        <name>Sandisk Corp</name>
        <title>Sandisk Corp Right</title>
        <cusip>80004C204</cusip>
        <identifiers><isin value="US80004C2044"/></identifiers>
        <balance>1200</balance>
        <units>NS</units>
        <curCd>USD</curCd>
        <valUSD>4200</valUSD>
        <pctVal>0.000006</pctVal>
        <payoffProfile>Long</payoffProfile>
        <assetConditional assetCat="OTHER" desc="Right"/>
        <issuerCat>CORP</issuerCat>
        <invCountry>US</invCountry>
      </invstOrSec>
    </invstOrSecs>
  </formData>
</edgarSubmission>`;

describe('parseNportHeader', () => {
  it('reads the series identity from a document cut off after the identity block', () => {
    const header = parseNportHeader(HEADER);
    expect(header.series_id).toBe('S000002839');
    expect(header.series_name).toBe('VANGUARD 500 INDEX FUND');
    expect(header.registrant_cik).toBe('0000036405');
    expect(header.registrant_name).toBe('Vanguard Index Funds');
  });

  it('separates the portfolio date from the fiscal year end', () => {
    const header = parseNportHeader(HEADER);
    expect(header.report_period_date).toBe('2026-03-31');
    expect(header.report_period_end).toBe('2026-12-31');
  });

  it('lists every share class of the series the filing covers', () => {
    expect(parseNportHeader(HEADER).class_ids).toEqual(['C000007774', 'C000092055']);
  });

  it('reports a single-fund registrant as having no series rather than naming it "N/A"', () => {
    const header = parseNportHeader(SERIESLESS);
    expect(header.series_id).toBeUndefined();
    expect(header.series_name).toBeUndefined();
    expect(header.registrant_cik).toBe('0000884394');
  });

  it('prefers the genInfo series id, which a truncated read reaches together with the names', () => {
    const disagreeing = HEADER.replace(
      '<seriesId>S000002839</seriesId>\n        <classId>',
      '<seriesId>S000000001</seriesId>\n        <classId>',
    );
    expect(parseNportHeader(disagreeing).series_id).toBe('S000002839');
  });

  it('falls back to the header block when genInfo has not arrived yet', () => {
    const headerOnly = HEADER.slice(0, HEADER.indexOf('<formData>'));
    expect(parseNportHeader(headerOnly).series_id).toBe('S000002839');
    expect(parseNportHeader(headerOnly).series_name).toBeUndefined();
  });
});

describe('parseNportXml', () => {
  it.each(['', 'n:'])('reads conditional currency with namespace prefix %j', (prefix) => {
    const xml = FULL.replace(
      '<curCd>USD</curCd>',
      `<${prefix}currencyConditional curCd=" TWD " exchangeRt="0.03094200"/>`,
    );
    const [holding] = parseNportXml(xml).holdings;
    expect(holding?.currency).toBe('TWD');
    expect(holding?.value_usd).toBe(107695624555.2);
  });

  it('preserves plain currency precedence and leaves missing currency absent', () => {
    const xml = FULL.replace(
      '<curCd>USD</curCd>',
      '<curCd>USD</curCd><currencyConditional curCd="TWD"/>',
    ).replace('<curCd>EUR</curCd>', '');
    const [plain, missing] = parseNportXml(xml).holdings;
    expect(plain?.currency).toBe('USD');
    expect(missing?.currency).toBeUndefined();
    expect(plain?.value_usd).toBe(107695624555.2);
  });

  it('carries the fund-level totals', () => {
    const report = parseNportXml(FULL);
    expect(report.net_assets_usd).toBe(1421263311402.89);
    expect(report.total_assets_usd).toBe(1423980320891.15);
    expect(report.total_liabilities_usd).toBe(2717009488.26);
    expect(report.is_final_filing).toBe(false);
  });

  it('scopes positions to invstOrSecs, leaving fund-level counterparty names out', () => {
    const report = parseNportXml(FULL);
    expect(report.holdings).toHaveLength(2);
    expect(report.holdings.map((h) => h.name)).toEqual(['NVIDIA Corp', 'Cash Collateral Pool']);
  });

  it('reads every reported field of a position, ISIN off its value attribute', () => {
    const [nvidia] = parseNportXml(FULL).holdings;
    expect(nvidia).toMatchObject({
      name: 'NVIDIA Corp',
      title: 'NVIDIA CORP',
      cusip: '67066G104',
      isin: 'US67066G1040',
      lei: '549300S4KLFTLO7GSQ80',
      balance: 617520783,
      units: 'NS',
      currency: 'USD',
      value_usd: 107695624555.2,
      percent_of_net_assets: 7.5775,
      payoff_profile: 'Long',
      asset_category: 'EC',
      issuer_category: 'CORP',
      country: 'US',
    });
  });

  it('leaves unreported position fields absent instead of defaulting them', () => {
    const [, cash] = parseNportXml(FULL).holdings;
    expect(cash?.cusip).toBeUndefined();
    expect(cash?.isin).toBeUndefined();
    expect(cash?.lei).toBeUndefined();
    expect(cash?.issuer_category).toBeUndefined();
    expect(cash?.balance).toBe(1000000);
    expect(cash?.currency).toBe('EUR');
  });

  it('reports an empty portfolio as no holdings, with the identity still readable', () => {
    const report = parseNportXml(SERIESLESS);
    expect(report.holdings).toEqual([]);
    expect(report.report_period_date).toBe('2026-03-31');
    expect(report.registrant_name).toBe('State Street(R) SPDR(R) S&P 500(R) ETF Trust');
  });

  it('marks a liquidating fund final when the filer says so', () => {
    const final = FULL.replace('<isFinalFiling>N<', '<isFinalFiling>Y<');
    expect(parseNportXml(final).is_final_filing).toBe(true);
  });

  it('drops the "N/A" a derivative fills its required identifier elements with', () => {
    const [swap] = parseNportXml(CONDITIONAL).holdings;
    expect(swap?.cusip).toBeUndefined();
    expect(swap?.isin).toBeUndefined();
    expect(swap?.lei).toBeUndefined();
    expect(swap?.country).toBeUndefined();
    // The two the filer means literally: "N/A" is a documented payoff profile, and the
    // instrument is named in the title because the issuer element has nothing to hold.
    expect(swap?.payoff_profile).toBe('N/A');
    expect(swap?.name).toBe('N/A');
    expect(swap?.value_usd).toBe(38053753.49);
  });

  it('reads a category the filer reports through the conditional element', () => {
    const [swap, right] = parseNportXml(CONDITIONAL).holdings;
    // The description is the content when there is one; "OTHER" is the fallback.
    expect(right?.asset_category).toBe('Right');
    expect(right?.issuer_category).toBe('CORP');
    expect(swap?.asset_category).toBe('DCO');
    expect(swap?.issuer_category).toBe('OTHER');
  });

  it('drops all-zero placeholder CUSIPs while preserving real CUSIPs with leading or internal zeros (#294)', () => {
    const xml = `${HEADER}
    <invstOrSecs>
      <invstOrSec><name>Spotify Technology SA</name><cusip>000000000</cusip><valUSD>100</valUSD></invstOrSec>
      <invstOrSec><name>Short Zero Placeholder</name><cusip>0</cusip><valUSD>50</valUSD></invstOrSec>
      <invstOrSec><name>Apple Inc</name><cusip>037833100</cusip><valUSD>200</valUSD></invstOrSec>
      <invstOrSec><name>AT&amp;T Inc</name><cusip>00206R102</cusip><valUSD>150</valUSD></invstOrSec>
    </invstOrSecs>
  </formData>
</edgarSubmission>`;
    const { holdings } = parseNportXml(xml);
    expect(holdings.map((h) => ({ name: h.name, cusip: h.cusip }))).toEqual([
      { name: 'Spotify Technology SA', cusip: undefined },
      { name: 'Short Zero Placeholder', cusip: undefined },
      { name: 'Apple Inc', cusip: '037833100' },
      { name: 'AT&T Inc', cusip: '00206R102' },
    ]);
  });
});

/** One `invstOrSec` in a report, its own fields as TQQQ's swaps file them unless replaced. */
const reportOf = (...rows: string[]) =>
  `${HEADER}<invstOrSecs>${rows.join('')}</invstOrSecs></formData></edgarSubmission>`;
const row = (
  tail: string,
  own = '<curCd>USD</curCd>',
) => `<invstOrSec><name>N/A</name><lei>N/A</lei><title>Total Return Swap</title><cusip>N/A</cusip>
  <identifiers><other otherDesc="Inhouse Asset ID" value="TQQQ_NDX_BOA"/></identifiers>
  <balance>357212.00000000</balance><units>NC</units>${own}
  <valUSD>827542074.16000068</valUSD><pctVal>2.291456060178</pctVal><payoffProfile>N/A</payoffProfile>
  <assetCat>DE</assetCat><issuerConditional desc="Total Return Swap" issuerCat="OTHER"/><invCountry>US</invCountry>
  ${tail}</invstOrSec>`;
const counterparty = (name: string) =>
  `<counterparties><counterpartyName>${name}</counterpartyName><counterpartyLei>N/A</counterpartyLei></counterparties>`;
const index = (name: string) =>
  `<descRefInstrmnt><indexBasketInfo><indexName>${name}</indexName><indexIdentifier>NDX</indexIdentifier></indexBasketInfo></descRefInstrmnt>`;
const first = (xml: string) => {
  const [holding] = parseNportXml(xml).holdings;
  if (!holding) throw new Error('fixture has no holding');
  return holding;
};
const derivativeOf = (body: string) =>
  first(reportOf(row(`<derivativeInfo>${body}</derivativeInfo>`))).derivative;

/** TQQQ 0002071691-26-025355: the swap with Bank of America. */
const SWAP = `<swapDeriv derivCat="SWP">${counterparty('Bank of America NA')}${index('NASDAQ-100 Index')}
  <swapFlag>Y</swapFlag><floatingPmntDesc curCd="GBP" fixedOrFloating="Floating"/>
  <terminationDt>2027-11-04</terminationDt><upfrontPmnt>0.00000000</upfrontPmnt><pmntCurCd>USD</pmntCurCd>
  <notionalAmt>10572460016.63999557</notionalAmt><curCd>USD</curCd><unrealizedAppr>827542074.16000068</unrealizedAppr></swapDeriv>`;
/** The future an option of PIMCO's 0001410368-26-090151 is written on, with its own title, expiry, and notional. */
const NESTED_FUTURE = `<descRefInstrmnt><nestedDerivInfo><futrDeriv derivCat="FUT">${counterparty('Chicago Board of Trade')}
  <derivAddlInfo><name>Chicago Board of Trade</name><title>CBOT 10 Year US Treasury Note Future</title><balance>670</balance><curCd>N/A</curCd></derivAddlInfo>
  <payOffProf>Long</payOffProf>${index('CBOT 10 Year US Treasury Note')}<expDate>2026-06-18</expDate>
  <notionalAmt>670.00000000</notionalAmt><curCd>EUR</curCd></futrDeriv></nestedDerivInfo></descRefInstrmnt>`;
const optionOn = (derivCat: string, reference: string) =>
  `<optionSwaptionWarrantDeriv derivCat="${derivCat}">${counterparty('Chicago Board of Trade')}
  <putOrCall>Call</putOrCall><writtenOrPur>Written</writtenOrPur>${reference}<shareNo>1000.00000000</shareNo>
  <exercisePrice>111.00000000</exercisePrice><exercisePriceCurCd>USD</exercisePriceCurCd><expDt>2026-06-26</expDt>
  <delta>XXXX</delta><unrealizedAppr>187639.53000000</unrealizedAppr></optionSwaptionWarrantDeriv>`;

describe('derivative terms (#338)', () => {
  it('reads a total return swap, whose value is its unrealized gain and not its notional', () => {
    const holding = first(reportOf(row(`<derivativeInfo>${SWAP}</derivativeInfo>`)));
    expect(holding.derivative).toEqual({
      kind: 'swap',
      counterparties: ['Bank of America NA'],
      reference: 'NASDAQ-100 Index',
      notional: 10572460016.639996,
      currency: 'USD',
      expires: '2027-11-04',
      unrealized_appreciation: 827542074.1600007,
    });
    expect(holding).toMatchObject({
      name: 'N/A',
      value_usd: 827542074.1600007,
      payoff_profile: 'N/A',
    });
  });

  it.each([
    ['Long', '4569792920.00000000', 4569792920],
    ['Short', '-4569792920.00000000', -4569792920],
  ])(
    'tells a %s future by its own payoff profile, the notional signed as filed',
    (side, amount, notional) => {
      expect(
        derivativeOf(
          `<futrDeriv derivCat="FUT">${counterparty('CME Clearing House')}<payOffProf>${side}</payOffProf>${index('Nasdaq 100 E-Mini Index')}<expDate>2026-09-18</expDate><notionalAmt>${amount}</notionalAmt><curCd>USD</curCd><unrealizedAppr>41871849.67</unrealizedAppr></futrDeriv>`,
        ),
      ).toMatchObject({ kind: 'future', payoff_profile: side, notional, expires: '2026-09-18' });
    },
  );

  it.each([
    ['fwdDeriv', 'FWD', 'forward'],
    ['swapDeriv', 'SWP', 'swap'],
  ])('reads both legs of a currency %s, which states no notional', (tag, derivCat, kind) => {
    expect(
      derivativeOf(
        `<${tag} derivCat="${derivCat}">${counterparty('BNP Paribas SA')}<amtCurSold>4498459.20000000</amtCurSold><curSold>KWD</curSold><amtCurPur>15465000.00000000</amtCurPur><curPur>USD</curPur><settlementDt>2029-05-03</settlementDt><unrealizedAppr>-793878.74000000</unrealizedAppr></${tag}>`,
      ),
    ).toEqual({
      kind,
      counterparties: ['BNP Paribas SA'],
      expires: '2029-05-03',
      unrealized_appreciation: -793878.74,
      currency_sold: 'KWD',
      amount_sold: 4498459.2,
      currency_bought: 'USD',
      amount_bought: 15465000,
    });
  });

  it('reads a non-currency forward with its notional', () => {
    expect(
      derivativeOf(
        `<fwdDeriv derivCat="FWD">${counterparty('Citibank NA')}<payOffProf>Short</payOffProf><expDate>N/A</expDate><notionalAmt>500</notionalAmt><curCd>JPY</curCd><unrealizedAppr>0</unrealizedAppr></fwdDeriv>`,
      ),
    ).toEqual({
      kind: 'forward',
      counterparties: ['Citibank NA'],
      payoff_profile: 'Short',
      notional: 500,
      currency: 'JPY',
      unrealized_appreciation: 0,
    });
  });

  it.each([
    ['OPT', 'option'],
    ['SWO', 'swaption'],
    ['WAR', 'warrant'],
  ])(
    'reads an %s on a future by its own terms, the future giving only its title',
    (derivCat, kind) => {
      expect(derivativeOf(optionOn(derivCat, NESTED_FUTURE))).toEqual({
        kind,
        counterparties: ['Chicago Board of Trade'],
        reference: 'CBOT 10 Year US Treasury Note Future',
        expires: '2026-06-26',
        unrealized_appreciation: 187639.53,
        put_call: 'Call',
        written_or_purchased: 'Written',
        strike: 111,
        strike_currency: 'USD',
        underlying_shares: 1000,
      });
    },
  );

  it('takes no term from a nested instrument the option itself leaves out', () => {
    const bare = optionOn('OPT', NESTED_FUTURE)
      .replace(/<expDt>.*?<\/expDt>/, '<expDt>N/A</expDt>')
      .replace(/^(<option[^>]*>)<counterparties>.*?<\/counterparties>/, '$1');
    const derivative = derivativeOf(bare);
    expect(derivative?.expires).toBeUndefined();
    expect(derivative?.counterparties).toBeUndefined();
    expect(derivative?.payoff_profile).toBeUndefined();
    expect(derivative?.notional).toBeUndefined();
    expect(derivative?.currency).toBeUndefined();
  });

  it('reads the principal and its currency of an option sized in principal', () => {
    const derivative = derivativeOf(
      optionOn('OPT', index('A bond')).replace(
        '<shareNo>1000.00000000</shareNo>',
        '<principalAmt>250000</principalAmt><curCd>EUR</curCd>',
      ),
    );
    expect(derivative).toMatchObject({ underlying_principal: 250000, currency: 'EUR' });
    expect(derivative?.underlying_shares).toBeUndefined();
  });

  it('labels an other derivative as the filer does, its notional list left out', () => {
    expect(
      derivativeOf(
        `<othDeriv derivCat="OTH" othDesc="Contract for difference">${counterparty('A &amp; B')}${counterparty('N/A')}${counterparty('C')}<terminationDt>2027-01-31-05:00</terminationDt><notionalAmts><notionalAmt amt="5" curCd="USD"/></notionalAmts><delta>N/A</delta><unrealizedAppr>N/A</unrealizedAppr></othDeriv>`,
      ),
    ).toEqual({
      kind: 'other',
      kind_description: 'Contract for difference',
      counterparties: ['A & B', 'C'],
      expires: '2027-01-31',
    });
  });

  it.each([
    ['an element the schema does not define', '<collarDeriv derivCat="COL"/>', 'collarDeriv'],
    [
      'an option element of no stated category',
      '<optionSwaptionWarrantDeriv/>',
      'optionSwaptionWarrantDeriv',
    ],
    ['no element at all', '', undefined],
  ])('still says the row is a derivative for %s', (_label, body, description) => {
    expect(derivativeOf(body)).toEqual({
      kind: 'other',
      ...(description && { kind_description: description }),
    });
  });

  it.each([
    ['the nested title', NESTED_FUTURE, 'CBOT 10 Year US Treasury Note Future'],
    [
      'what an untitled nested instrument refers to',
      NESTED_FUTURE.replace(/<derivAddlInfo>.*?<\/derivAddlInfo>/s, ''),
      'CBOT 10 Year US Treasury Note',
    ],
    ['the index name', index('NASDAQ-100 Index'), 'NASDAQ-100 Index'],
    [
      'the issue title before the issuer',
      '<descRefInstrmnt><otherRefInst><issuerName>BT Group</issuerName><issueTitle>BT 5.75% 2028</issueTitle></otherRefInst></descRefInstrmnt>',
      'BT 5.75% 2028',
    ],
    [
      'the issuer when the issue has no title',
      '<descRefInstrmnt><otherRefInst><issuerName>BT Group</issuerName><issueTitle>N/A</issueTitle></otherRefInst></descRefInstrmnt>',
      'BT Group',
    ],
    [
      'nothing when every name is a placeholder',
      '<descRefInstrmnt><otherRefInst><issuerName>N/A</issuerName><issueTitle>XXXX</issueTitle></otherRefInst></descRefInstrmnt>',
      undefined,
    ],
    ['nothing when the row refers to nothing', '', undefined],
  ])('refers to %s', (_label, reference, expected) => {
    expect(derivativeOf(optionOn('OPT', reference))?.reference).toBe(expected);
  });

  it.each(['N/A', 'XXXX', ' ', ''])('reads %j as absent in every term, never as 0', (blank) => {
    const tags = ['expDate', 'notionalAmt', 'curCd', 'unrealizedAppr', 'payOffProf'];
    expect(
      derivativeOf(
        `<futrDeriv derivCat="FUT">${counterparty(blank)}${tags.map((tag) => `<${tag}>${blank}</${tag}>`).join('')}</futrDeriv>`,
      ),
    ).toEqual({ kind: 'future' });
  });

  it('reads the terms under a namespace prefix', () => {
    const prefixed = SWAP.replace(/<(\/?)(\w)/g, '<$1n:$2');
    expect(
      first(reportOf(row(`<n:derivativeInfo>${prefixed}</n:derivativeInfo>`))).derivative,
    ).toEqual(derivativeOf(SWAP));
  });
});

describe('a row reads its own fields, never a nested instrument’s (#338)', () => {
  /** PIMCO's euro swaptions: the row's currency is conditional, the nested swap's `curCd` is "N/A". */
  const EUR = '<currencyConditional curCd="EUR" exchangeRt="0.87519700"/>';

  it('takes a swaption’s currency from the row, not the nested swap', () => {
    const xml = reportOf(
      row(`<derivativeInfo>${optionOn('SWO', NESTED_FUTURE)}</derivativeInfo>`, EUR),
    );
    expect(first(xml).currency).toBe('EUR');
  });

  it('leaves absent every field only the nested instrument states', () => {
    const nested = `<invstOrSec><derivativeInfo><optionSwaptionWarrantDeriv derivCat="OPT"><descRefInstrmnt><nestedDerivInfo><futrDeriv derivCat="FUT"><derivAddlInfo>
      <name>Nested name</name><lei>549300EX04Q2QBFQTQ27</lei><title>Nested title</title><cusip>037833100</cusip>
      <identifiers><isin value="US0378331005"/></identifiers><balance>670</balance><units>NC</units>
      <currencyConditional curCd="JPY"/><valUSD>5</valUSD><pctVal>1</pctVal><payoffProfile>Long</payoffProfile>
      <assetCat>DIR</assetCat><issuerConditional desc="derivative" issuerCat="OTHER"/><invCountry>US</invCountry>
      <fairValLevel>1</fairValLevel><isRestrictedSec>Y</isRestrictedSec></derivAddlInfo></futrDeriv></nestedDerivInfo></descRefInstrmnt></optionSwaptionWarrantDeriv></derivativeInfo></invstOrSec>`;
    expect(JSON.parse(JSON.stringify(first(reportOf(nested))))).toEqual({
      name: '',
      derivative: { kind: 'option', reference: 'Nested title' },
    });
  });

  it('reads the currency placeholder a conditional currency stands beside as absent', () => {
    expect(first(reportOf(row('', `<curCd>N/A</curCd>${EUR}`))).currency).toBe('EUR');
    expect(first(reportOf(row('', '<curCd>N/A</curCd>'))).currency).toBeUndefined();
  });
});

describe('debt terms, fair value level, and restriction (#338)', () => {
  const debt = (body: string) => first(reportOf(row(`<debtSec>${body}</debtSec>`))).debt;

  it('reads the terms that tell one issuer’s bonds apart', () => {
    expect(
      debt(
        '<maturityDt>2029-03-15</maturityDt><couponKind>Fixed</couponKind><annualizedRt>6.62500000</annualizedRt><isDefault>Y</isDefault><areIntrstPmntsInArrs>N</areIntrstPmntsInArrs><isPaidKind>N</isPaidKind>',
      ),
    ).toEqual({
      maturity_date: '2029-03-15',
      coupon_kind: 'Fixed',
      annualized_rate: 6.625,
      in_default: true,
      in_arrears: false,
      paid_in_kind: false,
    });
  });

  it('keeps a zero coupon and its rate, and a perpetual maturity with a zone suffix', () => {
    expect(
      debt(
        '<maturityDt>9999-12-31Z</maturityDt><couponKind>None</couponKind><annualizedRt>0.00</annualizedRt>',
      ),
    ).toEqual({ maturity_date: '9999-12-31', coupon_kind: 'None', annualized_rate: 0 });
  });

  it.each(['N/A', 'XXXX', ' ', ''])('reads %j as absent, keeping that the row is debt', (blank) => {
    const tags = [
      'maturityDt',
      'couponKind',
      'annualizedRt',
      'isDefault',
      'areIntrstPmntsInArrs',
      'isPaidKind',
    ];
    expect(debt(tags.map((tag) => `<${tag}>${blank}</${tag}>`).join(''))).toEqual({});
  });

  it('takes nothing from the instrument a convertible converts into', () => {
    expect(
      first(
        reportOf(
          row(
            '<debtSec><maturityDt>2030-01-01</maturityDt><dbtSecRefInstruments><dbtSecRefInstrument><name>Common</name><title>Common</title><curCd>JPY</curCd><identifiers><isin value="US0378331005"/></identifiers></dbtSecRefInstrument></dbtSecRefInstruments></debtSec>',
            '',
          ),
        ),
      ),
    ).toMatchObject({
      currency: undefined,
      isin: undefined,
      debt: { maturity_date: '2030-01-01' },
    });
  });

  it.each([
    ['1', 'Y', 1, true],
    ['3', 'N', 3, false],
    ['N/A', 'N/A', undefined, undefined],
    ['4', 'maybe', undefined, undefined],
  ])('reads fair value level %s and restriction %s', (level, flag, fairValue, restricted) => {
    const holding = first(
      reportOf(
        row(`<isRestrictedSec>${flag}</isRestrictedSec><fairValLevel>${level}</fairValLevel>`),
      ),
    );
    expect(holding.fair_value_level).toBe(fairValue);
    expect(holding.restricted).toBe(restricted);
  });

  it('gives a plain holding neither object', () => {
    for (const holding of parseNportXml(FULL).holdings) {
      expect(holding).not.toHaveProperty('debt');
      expect(holding).not.toHaveProperty('derivative');
    }
  });
});

describe('report dates read as days', () => {
  const dated = (date: string, end: string) =>
    parseNportHeader(
      HEADER.replace('<repPdDate>2026-03-31<', `<repPdDate>${date}<`).replace(
        '<repPdEnd>2026-12-31<',
        `<repPdEnd>${end}<`,
      ),
    );

  it('drops the zone an xs:date may carry', () => {
    expect(dated('2026-03-31Z', '2026-12-31-05:00')).toMatchObject({
      report_period_date: '2026-03-31',
      report_period_end: '2026-12-31',
    });
  });

  it('pads the one-digit months and days the schema admits in the portfolio date', () => {
    expect(dated('2026-6-30', '2026-12-31').report_period_date).toBe('2026-06-30');
    expect(dated('2026-12-1', '2026-12-31').report_period_date).toBe('2026-12-01');
  });

  it('leaves text that is no date absent', () => {
    expect(dated('N/A', 'December 31')).toMatchObject({
      report_period_date: undefined,
      report_period_end: undefined,
    });
  });
});
