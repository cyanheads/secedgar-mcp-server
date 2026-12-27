/**
 * @fileoverview Tests for what SEC's renderings of structured forms draw outside their text (#368):
 * the ticked and unticked box and button images, form inputs, and a report SEC puts after its own
 * `</body>`. Snippets are cut from the renderings of the filings named beside them.
 * @module tests/services/edgar/filing-to-text.form-controls
 */

import { describe, expect, it } from 'vitest';
import { detectHeadings } from '@/services/edgar/filing-headings.js';
import { filingToExtract, readFilingText } from '@/services/edgar/filing-to-text.js';
import { expectLinearTime } from '../../support/linear-time.js';

const page = (body: string) => `<html><head><title>Form</title></head><body>${body}</body></html>`;
const text = (body: string) => filingToExtract(page(body));

/** `text` with the marks dropped and whitespace runs as one space, to compare with a conversion that had none. */
const unmarked = (converted: string) =>
  converted
    .replace(/\[[x ]\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Form D, 0002172039-26-000001, item 6. */
const FORM_D = `<table role="presentation"><tbody><tr><td class="style2" width="20"><img src="/Images/box-unchecked.jpg" alt="Checkbox not checked"></td><td class="style2" width="150"><span>Rule 504(b)(1) (not (i), (ii) </span><br><span>or (iii))</span></td><td class="style2" width="20"></td><td class="style2" width="150"><img src="/Images/box-checked.jpg" alt="Checkbox checked"><span>Rule 506(b)</span></td></tr><tr><td class="style2" width="24"><img src="/Images/box-unchecked.jpg" alt="Checkbox not checked"></td><td class="style2" width="150"><span>Rule 504 (b)(1)(i) </span></td><td class="style2" width="24"></td><td class="style2" width="150"><img src="/Images/box-unchecked.jpg" alt="Checkbox not checked"><span>Rule 506(c)</span></td></tr></tbody></table>`;
/** Form MA, 0002158192-26-000007, item 1. */
const FORM_MA = `<div class="tableRow"><div class="tdstyle1"> (2) Sole Proprietor: If the applicant is a sole proprietor, check here: </div><div class="tdstyle2"><img src="/Images/radio-unchecked.jpg" alt="radio button unchecked">
 Yes
 <img src="/Images/radio-checked.jpg" alt="radio button checked">
 No
 </div></div>`;
/** Form TA-2, which mixes both spellings of the alt text. */
const FORM_TA2 = `<table role="presentation"><tr><td>Is this a live filing?</td><td><img src="/Images/radio-checked.jpg" alt="radio button checked">
  LIVE
 <img src="/Images/radio-unchecked.jpg" alt="radio button unchecked">
  TEST
 </td></tr><tr><td class="label"><b>1(d).</b> Would you like a Return Copy?</td><td><img src="/Images/box-checked.jpg" alt="Checkbox checked"></td></tr></table>`;
/** Form NPORT-P, item C.3. */
const NPORT = `<h4>Item C.3. Payoff profile</h4><table><tr><td class="label">
 Payoff profile.
 </td><td><span class="yesNo"><img src="/Images/radio-checked.jpg" alt="Long is checked">
 Long
 <img src="/Images/radio-unchecked.jpg" alt="Short is not checked">
 Short
 <img src="/Images/radio-unchecked.jpg" alt="N/A is not checked">
 N/A
 </span></td></tr></table>`;
/** Form MA-A, 0001984370-26-000021: its disclosure pages write the path with an encoded backslash. */
const FORM_MA_DRP = `<p>Charges pending:<img src="/Images%5Cradio-checked.jpg" alt="radio button checked">Yes<img src="/Images%5Cradio-unchecked.jpg" alt="radio button unchecked"> No</p>`;

describe('a box or button SEC draws as an image prints its state (#368)', () => {
  it('prints Form D’s item 6 as the filer ticked it, a lone box as its cell’s text', () => {
    expect(text(FORM_D)).toBe(
      '[ ]\tRule 504(b)(1) (not (i), (ii) or (iii))\t\t[x] Rule 506(b)\n[ ]\tRule 504 (b)(1)(i)\t\t[ ] Rule 506(c)',
    );
  });

  it.each([
    ['Form MA', FORM_MA, '[ ] Yes [x] No'],
    ['Form TA-2', FORM_TA2, '[x] LIVE [ ] TEST\n1(d). Would you like a Return Copy?\t[x]'],
    ['Form NPORT-P', NPORT, 'Payoff profile.\t[x] Long [ ] Short [ ] N/A'],
    ['Form MA-A’s disclosure pages', FORM_MA_DRP, 'Charges pending: [x] Yes [ ] No'],
  ])(
    'reads the state from the image, whatever the alt text says, on %s',
    (_form, html, printed) => {
      expect(text(html)).toContain(printed);
    },
  );

  it('leaves the rest of the text and the headings as they were', () => {
    for (const html of [FORM_D, FORM_MA, FORM_TA2, NPORT, FORM_MA_DRP]) {
      const without = html.replace(/<img\b[^>]*>/g, ' ');
      expect(unmarked(text(html))).toBe(unmarked(text(without)));
      expect(detectHeadings(text(html)).map((h) => h.heading)).toEqual(
        detectHeadings(text(without)).map((h) => h.heading),
      );
    }
  });

  it.each([
    ['Yes<img src="/Images/radio-unchecked.jpg"> No', 'Yes [ ] No'],
    ['Yes<img src="/Images/radio-checked.jpg">No', 'Yes [x] No'],
    ['<p>Yes</p><img src="/Images/box-checked.jpg"><p>No</p>', 'Yes\n\n[x]\n\nNo'],
    [
      '<h1>Filed <img src="/Images/box-checked.jpg"> electronically</h1>',
      'FILED [x] ELECTRONICALLY',
    ],
    ['<pre>a<img src="/Images/box-unchecked.jpg">b</pre>', 'a [ ] b'],
  ])('stands where the image does, a space either side: %s', (html, printed) => {
    expect(text(html)).toBe(printed);
  });

  it.each([
    'box-checked.jpg',
    'Images/box-checked.jpg',
    '/Archives/edgar/data/1/2/Images/box-checked.jpg',
    '/Images/box-checked.png',
    '/Images/box-checked.jpg.gif',
    '/Images/logo.jpg',
    '',
  ])('prints nothing for an image at %j, whatever its alt says', (src) => {
    expect(text(`Yes <img src="${src}" alt="Checkbox checked"> No`)).toBe('Yes No');
  });

  it('prints nothing for an image with no src', () => {
    expect(text('Yes <img alt="Yes is checked"> No')).toBe('Yes No');
  });

  it('keeps the offset of a document link past a mark', () => {
    const { links, text: converted } = readFilingText(
      page(
        `<p><a href="#item6">Item 6</a></p><p><img src="/Images/box-checked.jpg"> Annual</p><p id="item6"><img src="/Images/box-checked.jpg"> Exemptions</p>`,
      ),
    );
    expect(converted).toBe('Item 6\n\n[x] Annual\n\n[x] Exemptions');
    expect(links).toEqual([{ offset: 0, target: converted.indexOf('Exemptions') }]);
  });
});

describe('a form input prints what it holds (#368)', () => {
  it.each([
    ['<input type="checkbox" checked>', '[x]'],
    ['<input type="checkbox">', '[ ]'],
    ['<input type="checkbox" disabled checked="checked">', '[x]'],
    ['<INPUT TYPE="CHECKBOX" CHECKED>', '[x]'],
    ['<input type="radio" checked>', '[x]'],
    ['<input type="radio">', '[ ]'],
    [
      '<input type="text" readonly value="Agentis Capital Advisors Ltd.">',
      'Agentis Capital Advisors Ltd.',
    ],
    ['<input value="2026-12-21">', '2026-12-21'],
    ['<input type="text" value="0">', '0'],
    ['<input type="text" readonly>', ''],
    ['<input type="hidden" value="secret">', ''],
    ['<input type="submit" value="Send">', ''],
    ['<input type="button" value="Print">', ''],
    ['<input type="password" value="secret">', ''],
  ])('%s', (html, printed) => {
    expect(text(`<p>Answer:${html}</p>`)).toBe(printed ? `Answer: ${printed}` : 'Answer:');
  });

  it('prints Form 25-NSE’s rule boxes, one per line', () => {
    const html = `<table><tr><td class="FormText">
<input type="checkbox" disabled>17 CFR 240.12d2-2(a)(1)</td></tr>
<tr><td class="FormText">
<input type="checkbox" disabled checked>17 CFR 240.12d2-2(a)(2)</td></tr></table>`;
    expect(text(html)).toBe('[ ] 17 CFR 240.12d2-2(a)(1)\n[x] 17 CFR 240.12d2-2(a)(2)');
  });
});

describe('a report SEC puts after its own </body> is read (#368)', () => {
  /** Form N-MFP3, 0001999371-26-022202: the title block, then the closers, then the report. */
  const report =
    '<div id="info"><h1>N-MFP: Filer Information</h1><p>CIK 0001319067</p></div><h4>(Registrant)</h4>';

  it.each([
    ['</body></html>', ''],
    ['</body>', '</html>'],
    ['</BODY >\n</HTML>\n', '</body></html>'],
    ['</body></html></body></html>', ''],
  ])('when %j comes before it and %j after', (closers, end) => {
    const html = `<html><head><title>N-MFP3</title></head><body><p>FORM N-MFP</p>${closers}${report}${end}`;
    expect(filingToExtract(html)).toBe(
      'FORM N-MFP\n\n\nN-MFP: FILER INFORMATION\n\nCIK 0001319067\n\n(REGISTRANT)',
    );
  });

  it('inside a full submission, ending at its own document', () => {
    const doc = (type: string, body: string) =>
      `<DOCUMENT>\n<TYPE>${type}\n<TEXT>\n${body}\n</TEXT>\n</DOCUMENT>\n`;
    const submission = `<SEC-HEADER>HEADER LINE</SEC-HEADER>\n${doc('N-MFP3', `<html><body><p>Title</p></body></html>${report}`)}${doc('EX-99', '<html><body><p>Exhibit</p></body></html>')}`;

    const converted = filingToExtract(submission);

    expect(converted).toMatch(/^Title\n+N-MFP: FILER INFORMATION/);
    expect(converted).toMatch(/\(REGISTRANT\)\n+Exhibit$/);
    expect(converted).not.toContain('HEADER LINE');
  });

  it.each([
    ['nothing', ''],
    ['whitespace', '\n\n  \n'],
    [
      'another document with a title of its own',
      '\n<html><head><title>Second</title></head><body><p>Two</p></body></html>',
    ],
    ['a head with no html tag', '<head><title>Second</title></head><body><p>Two</p></body>'],
  ])('leaves a document alone that has %s after it', (_what, after) => {
    const converted = filingToExtract(`<html><body><p>One</p></body></html>${after}`);
    expect(converted.replace(/\s+/g, ' ')).toBe(after.includes('Two') ? 'One Two' : 'One');
  });

  it.each<[string, (chars: number) => string]>([
    ['closers in a row', (n) => '</body>'.repeat(n / 7)],
    ['closers with text between', (n) => '</body>x'.repeat(n / 8)],
    ['a closer never ended', (n) => `</body${' '.repeat(n)}`],
    ['closers never ended', (n) => '</body '.repeat(n / 7)],
    ['one closer and a long blank tail', (n) => `</body>${' '.repeat(n)}`],
    ['closers and line breaks', (n) => '</html>\r\n'.repeat(n / 9)],
    ['closers and openers', (n) => '</body><body>'.repeat(n / 13)],
  ])(
    'reads %s in linear time',
    (_shape, build) => {
      expectLinearTime(filingToExtract, build, 400);
    },
    0,
  );
});
