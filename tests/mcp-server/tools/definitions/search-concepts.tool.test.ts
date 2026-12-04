/**
 * @fileoverview Tests for search-concepts tool — XBRL concept discovery.
 * @module tests/mcp-server/tools/definitions/search-concepts.tool
 */

import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { searchConceptsTool } from '@/mcp-server/tools/definitions/search-concepts.tool.js';
import { blockAt, blockText } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

describe('searchConceptsTool', () => {
  it('returns concepts for a keyword match', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'revenue' });
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.total).toBeGreaterThan(0);
    expect(result.concepts.length).toBe(result.total);
  });

  it('returns full catalog when search is empty', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({});
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.total).toBeGreaterThan(0);
  });

  it('filters by group', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ group: 'income_statement' });
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.total).toBeGreaterThan(0);
    expect(result.concepts.every((c) => c.group === 'income_statement')).toBe(true);
  });

  it('populates enrichment notice when no concepts match', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'zzz_no_match_concept' });
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.total).toBe(0);
    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('zzz_no_match_concept');
  });

  it('escapes the search text inside the authored no-match notice', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'zzz *no* [match](x)' });
    await searchConceptsTool.handler(input, ctx);

    const notice = getEnrichment(ctx).notice;
    expect(typeof notice).toBe('string');
    expect(readCommonMark(String(notice))).toBe(
      'No concepts matched "zzz *no* [match](x)". Try a broader search term, a different group, or call with no filters to see the full catalog.',
    );
  });

  it('does not populate enrichment notice when concepts are found', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'revenue' });
    await searchConceptsTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeUndefined();
  });

  it('formats non-empty results with group headers', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'revenue' });
    const result = await searchConceptsTool.handler(input, ctx);
    const blocks = searchConceptsTool.format!(result);

    expect(blocks).toHaveLength(1);
    expect(blockAt(blocks).type).toBe('text');
    expect(blockText(blocks)).toContain('revenue');
  });

  it('formats empty results without guidance text (enrichment handles it)', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'zzznomatch' });
    const result = await searchConceptsTool.handler(input, ctx);
    const blocks = searchConceptsTool.format!(result);

    expect(blockText(blocks)).toContain('0 concepts');
  });

  it('surfaces related_tags for concepts with an alternate-definition tag (cash) (#36)', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'cash' });
    const result = await searchConceptsTool.handler(input, ctx);

    const cash = result.concepts.find((c) => c.name === 'cash');
    expect(cash?.related_tags?.map((r) => r.tag)).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
  });

  it('omits related_tags for concepts without an alternate (revenue) (#36)', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'revenue' });
    const result = await searchConceptsTool.handler(input, ctx);

    const revenue = result.concepts.find((c) => c.name === 'revenue');
    expect(revenue?.related_tags).toBeUndefined();
  });

  it('lists no related tag under ifrs-full, where none applies (#258)', async () => {
    const search = async (taxonomy: 'us-gaap' | 'ifrs-full') => {
      const input = searchConceptsTool.input.parse({ search: 'net_income', taxonomy });
      return searchConceptsTool.handler(input, createMockContext());
    };

    const usGaap = await search('us-gaap');
    expect(usGaap.concepts.find((c) => c.name === 'net_income')?.related_tags).toEqual([
      {
        tag: 'ProfitLoss',
        note: 'Net income including the portion attributable to noncontrolling interests; the primary line for filers that tag only the consolidated total.',
      },
    ]);

    const ifrs = await search('ifrs-full');
    expect(ifrs.concepts.map((c) => c.name)).toContain('net_income');
    expect(ifrs.concepts.filter((c) => c.related_tags !== undefined)).toEqual([]);
    expect(blockText(searchConceptsTool.format!(ifrs))).not.toContain('ProfitLoss` (');
  });

  it('renders the related (alternate definition) line in format text (#36)', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'cash' });
    const result = await searchConceptsTool.handler(input, ctx);
    const blocks = searchConceptsTool.format!(result);

    expect(blockText(blocks)).toContain('related (alternate definition)');
    expect(blockText(blocks)).toContain(
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
    );
  });
  it('surfaces the IFRS element set, which differs from tags (#99)', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'inventory' });
    const result = await searchConceptsTool.handler(input, ctx);

    const inventory = result.concepts.find((c) => c.name === 'inventory');
    expect(inventory?.tags).toContain('InventoryNet');
    // Without this, an ifrs-full caller reads the us-gaap tags as the whole story.
    expect(inventory?.ifrs_tags).toEqual(['Inventories']);
  });

  it('omits ifrs_tags for a concept with no IFRS equivalent (#99)', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'notes_payable' });
    const result = await searchConceptsTool.handler(input, ctx);

    expect(result.concepts.find((c) => c.name === 'notes_payable')?.ifrs_tags).toBeUndefined();
  });

  it('lists the per-share group with EPS, the diluted share count, and dividends per share (#130, #278)', async () => {
    const result = await runToolContract(searchConceptsTool, { group: 'per_share' });
    expect(result.isError).toBeFalsy();
    const output = searchConceptsTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.name)).toEqual([
      'dividends_per_share',
      'eps_basic',
      'eps_diluted',
      'shares_diluted',
    ]);
    const text = blockText(result.content);
    expect(text).toContain('shares_diluted');
    expect(text).toContain('WeightedAverageNumberOfDilutedSharesOutstanding');
  });

  it('finds ppe_net and pretax_income by name and surfaces the PP&E related tag (#130)', async () => {
    const ctx = createMockContext();
    const ppe = await searchConceptsTool.handler(
      searchConceptsTool.input.parse({ search: 'ppe_net' }),
      ctx,
    );
    expect(ppe.concepts.find((c) => c.name === 'ppe_net')?.related_tags?.[0]?.tag).toBe(
      'PropertyPlantAndEquipmentAndFinanceLeaseRightOfUseAssetAfterAccumulatedDepreciationAndAmortization',
    );
    const pretax = await searchConceptsTool.handler(
      searchConceptsTool.input.parse({ search: 'pretax' }),
      ctx,
    );
    expect(pretax.concepts.map((c) => c.name)).toContain('pretax_income');
  });

  it('finds dividends_per_share beside dividends_paid searching dividend, on both surfaces (#278)', async () => {
    const result = await runToolContract(searchConceptsTool, { search: 'dividend' });
    const output = searchConceptsTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.name)).toEqual(['dividends_paid', 'dividends_per_share']);
    expect(output.concepts.find((c) => c.name === 'dividends_per_share')).toEqual({
      name: 'dividends_per_share',
      label: 'Dividends Per Share',
      tags: ['CommonStockDividendsPerShareDeclared', 'CommonStockDividendsPerShareCashPaid'],
      ifrs_tags: [
        'DividendsRecognisedAsDistributionsToOwnersPerShare',
        'DividendsPaidOrdinarySharesPerShare',
      ],
      taxonomy: 'us-gaap',
      unit: 'USD/shares',
      group: 'per_share',
    });
    const text = blockText(result.content);
    expect(text).toContain(
      '- `dividends_per_share` — Dividends Per Share (us-gaap, USD/shares) → `CommonStockDividendsPerShareDeclared`, `CommonStockDividendsPerShareCashPaid`',
    );
    expect(text).toContain(
      'ifrs-full: `DividendsRecognisedAsDistributionsToOwnersPerShare`, `DividendsPaidOrdinarySharesPerShare`',
    );
  });

  it('reverse-maps LongTermDebt to debt, its related tag, and to notes_payable (#270)', async () => {
    const note =
      'Long-term debt including current maturities; the primary line for filers with an unclassified balance sheet (banks) and others that tag only the total.';
    const result = await runToolContract(searchConceptsTool, { search: 'LongTermDebt' });
    const output = searchConceptsTool.output.parse(result.structuredContent);
    expect(output.concepts.map((c) => c.name)).toEqual(['debt', 'notes_payable']);
    const debt = output.concepts.find((c) => c.name === 'debt');
    expect(debt?.label).toBe('Long-Term Debt (Excluding Current Maturities)');
    expect(debt?.tags).toEqual(['LongTermDebtNoncurrent']);
    expect(debt?.related_tags).toEqual([{ tag: 'LongTermDebt', note }]);
    expect(blockText(result.content)).toContain(
      `related (alternate definition): \`LongTermDebt\` (${note})`,
    );
  });

  it('renders the ifrs-full line in format text (#99)', async () => {
    const ctx = createMockContext();
    const input = searchConceptsTool.input.parse({ search: 'inventory' });
    const result = await searchConceptsTool.handler(input, ctx);
    const blocks = searchConceptsTool.format!(result);

    expect(blockText(blocks)).toContain('ifrs-full: `Inventories`');
  });
});

describe('searchConceptsTool — the tools its names feed (#129)', () => {
  const conceptTools = [
    'secedgar_get_financials',
    'secedgar_compare_companies',
    'secedgar_fetch_frames',
  ];

  it('names every tool that takes a friendly name, and not get_snapshot, in its description', () => {
    for (const name of conceptTools) expect(searchConceptsTool.description).toContain(name);
    expect(searchConceptsTool.description).not.toContain('secedgar_get_snapshot');
  });

  it('names the same three tools on the name output field', () => {
    const description = searchConceptsTool.output.shape.concepts.element.shape.name.description;
    for (const name of conceptTools) expect(description).toContain(name);
    expect(description).not.toContain('secedgar_get_snapshot');
  });
});
