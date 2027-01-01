/**
 * @fileoverview Tests for concepts resource — XBRL concept reference listing.
 * @module tests/mcp-server/resources/definitions/concepts.resource
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { conceptsResource } from '@/mcp-server/resources/definitions/concepts.resource.js';
import { listResources } from '../../../support/assertions.js';

describe('conceptsResource', () => {
  it('returns markdown content with concept tables', () => {
    const ctx = createMockContext();
    const result = conceptsResource.handler({}, ctx);
    expect(typeof result).toBe('string');
    const text = result as string;
    expect(text).toContain('# XBRL Financial Concepts');
    expect(text).toContain('Friendly Name');
    expect(text).toContain('XBRL Tags');
  });

  it('includes all expected statement groups', () => {
    const ctx = createMockContext();
    const text = conceptsResource.handler({}, ctx) as string;
    expect(text).toContain('## Income Statement');
    expect(text).toContain('## Balance Sheet');
    expect(text).toContain('## Banking');
    expect(text).toContain('InterestIncomeExpenseNet');
    expect(text).toContain('DepositsFromCustomers');
    expect(text).toContain('excluding accrued interest');
    expect(text).toContain('## Cash Flow');
    expect(text).toContain('## Per Share');
    expect(text).toContain('## Entity Info');
  });

  it('includes known concepts in the output', () => {
    const ctx = createMockContext();
    const text = conceptsResource.handler({}, ctx) as string;
    expect(text).toContain('`revenue`');
    expect(text).toContain('`net_income`');
    expect(text).toContain('`assets`');
    expect(text).toContain('`eps_diluted`');
    expect(text).toContain('`shares_outstanding`');
  });

  it('surfaces alternate-definition tags for concepts that have them (#36)', () => {
    const ctx = createMockContext();
    const text = conceptsResource.handler({}, ctx) as string;
    expect(text).toContain('CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents');
    expect(text).toContain('alt (different definition');
  });

  it('lists ppe_net, pretax_income, and shares_diluted with their tags (#130)', () => {
    const ctx = createMockContext();
    const text = conceptsResource.handler({}, ctx) as string;
    for (const needle of [
      '`ppe_net`',
      '`pretax_income`',
      '`shares_diluted`',
      'PropertyPlantAndEquipmentNet',
      'ProfitLossBeforeTax',
      'WeightedAverageNumberOfDilutedSharesOutstanding',
      'PropertyPlantAndEquipmentAndFinanceLeaseRightOfUseAssetAfterAccumulatedDepreciationAndAmortization',
    ]) {
      expect(text).toContain(needle);
    }
  });

  it('lists debt on the noncurrent tag with LongTermDebt as its alternate (#270)', () => {
    const text = conceptsResource.handler({}, createMockContext()) as string;
    const row = text.split('\n').find((line) => line.startsWith('| `debt` |'));
    expect(row).toBe(
      '| `debt` | Long-Term Debt (Excluding Current Maturities) | `LongTermDebtNoncurrent`<br>_ifrs-full:_ `LongtermBorrowings`<br>_alt (different definition, query separately):_ `LongTermDebt` (Long-term debt including current maturities; the primary line for filers with an unclassified balance sheet (banks) and others that tag only the total.) | us-gaap | USD |',
    );
  });

  it('lists intangible_assets on IntangibleAssetsNetExcludingGoodwill with finite/indefinite alternates (#291)', () => {
    const text = conceptsResource.handler({}, createMockContext()) as string;
    const row = text.split('\n').find((line) => line.startsWith('| `intangible_assets` |'));
    expect(row).toContain('`IntangibleAssetsNetExcludingGoodwill`');
    expect(row).toContain('_ifrs-full:_ `IntangibleAssetsOtherThanGoodwill`');
    expect(row).toContain(
      '_alt (different definition, query separately):_ `FiniteLivedIntangibleAssetsNet`',
    );
    expect(row).toContain('`IndefiniteLivedIntangibleAssetsExcludingGoodwill`');
  });

  it('lists notes_payable on NotesPayable with LongTermNotesPayable and NotesPayableCurrent alternates (#292, #313)', () => {
    const text = conceptsResource.handler({}, createMockContext()) as string;
    const row = text.split('\n').find((line) => line.startsWith('| `notes_payable` |'));
    expect(row).toBeDefined();
    expect(row).toContain('| `notes_payable` | Notes Payable | `NotesPayable`<br>');
    expect(row).toContain('_alt (different definition, query separately):_ `LongTermNotesPayable`');
    expect(row).toContain('`NotesPayableCurrent`');
    expect(row).not.toContain('_ifrs-full:_');
    expect(row).not.toContain('LongTermDebt');
  });

  it('notes what each part of a total leaves out, as the tools do (#319)', () => {
    const text = conceptsResource.handler({}, createMockContext()) as string;
    expect(text.split('\n').find((line) => line.startsWith('| `notes_payable` |'))).toBe(
      '| `notes_payable` | Notes Payable | `NotesPayable`<br>_alt (different definition, query separately):_ `LongTermNotesPayable` (Noncurrent notes payable only — excludes current maturities.); `NotesPayableCurrent` (Current notes payable only — excludes noncurrent maturities.) | us-gaap | USD |',
    );
  });

  it('lists dividends_per_share under Per Share (#278)', () => {
    const text = conceptsResource.handler({}, createMockContext()) as string;
    const start = text.indexOf('## Per Share');
    const end = text.indexOf('\n## ', start);
    const perShare = text.slice(start, end === -1 ? undefined : end);
    expect(perShare).toContain(
      '| `dividends_per_share` | Dividends Per Share | `CommonStockDividendsPerShareDeclared`, `CommonStockDividendsPerShareCashPaid`<br>_ifrs-full:_ `DividendsRecognisedAsDistributionsToOwnersPerShare`, `DividendsPaidOrdinarySharesPerShare` | us-gaap | USD/shares |',
    );
  });

  it('lists resources correctly', async () => {
    const listing = await listResources(conceptsResource.list!);
    expect(listing.resources).toHaveLength(1);
    expect(listing.resources[0]).toMatchObject({
      uri: 'secedgar://concepts',
      name: 'XBRL Financial Concepts',
      mimeType: 'text/markdown',
    });
  });
});

describe('conceptsResource — the tools its names feed (#129)', () => {
  const conceptTools = [
    'secedgar_get_financials',
    'secedgar_compare_companies',
    'secedgar_fetch_frames',
  ];

  it('names every tool that takes a friendly name in the markdown intro, and not get_snapshot', () => {
    const text = conceptsResource.handler({}, createMockContext()) as string;
    const intro = text.slice(0, text.indexOf('\n## '));
    for (const name of conceptTools) expect(intro).toContain(`\`${name}\``);
    expect(intro).not.toContain('secedgar_get_snapshot');
  });

  it('names the same three tools in its description', () => {
    for (const name of conceptTools) expect(conceptsResource.description).toContain(name);
    expect(conceptsResource.description).not.toContain('secedgar_get_snapshot');
  });
});
