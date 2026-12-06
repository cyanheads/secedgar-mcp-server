/**
 * @fileoverview Pins the one client-visible wire change in mcp-ts-core 0.12.0:
 *   tool input objects are strict at the root, so an argument key no tool
 *   declares is rejected by name instead of being silently stripped. Exercised
 *   through `runToolContract`, which runs the same validate → handle → format
 *   pipeline the transport does — the raw `definition.input` schema alone does
 *   not carry the strictness.
 * @module tests/mcp-server/tools/strict-inputs
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { searchConceptsTool } from '@/mcp-server/tools/definitions/search-concepts.tool.js';
import { blockText } from '../../support/assertions.js';

describe('strict tool inputs', () => {
  it('accepts a call using only declared keys', async () => {
    const result = await runToolContract(searchConceptsTool, { search: 'revenue' });

    expect(result.isError).toBeFalsy();
    expect(blockText(result.content)).toContain('revenue');
  });

  it('rejects an undeclared argument key by name instead of stripping it', async () => {
    // The cast is the point of the test: `offset` is not declared by the tool, so
    // the input type forbids it. Before 0.12.0 the key was dropped and the call
    // succeeded; it is now a validation failure naming the offending key.
    const undeclared = { search: 'revenue', offset: 5 } as unknown as z.input<
      typeof searchConceptsTool.input
    >;
    const result = await runToolContract(searchConceptsTool, undeclared);

    expect(result.isError).toBe(true);
    expect(blockText(result.content)).toContain('offset');
  });

  // An input carrying an object check (the filing-date window, #272) is rebuilt with the
  // limit clamps switched off; the rebuild keeps the root strict and the check in force.
  describe.each([
    ['clamped', true],
    ['bounded', false],
  ] as const)('a date tool, %s limits', (_mode, clampOversizedLimits) => {
    const definitions = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits });

    it.each([
      ['secedgar_company_search', { query: 'AAPL' }],
      ['secedgar_search_filings', {}],
      ['secedgar_get_material_events', { company: 'AAPL' }],
      ['secedgar_get_insider_transactions', { company: 'AAPL' }],
    ])('%s stays strict and checks its window', async (name, base) => {
      const definition = definitions.find((d) => d.name === name);
      if (!definition) throw new Error(`${name} is not registered.`);
      const call = (args: Record<string, unknown>) => runToolContract(definition, args as never);

      const undeclared = await call({ ...base, bogus: true });
      expect(undeclared.isError).toBe(true);
      expect(blockText(undeclared.content)).toContain('bogus');

      const inverted = await call({
        ...base,
        filed_after: '2026-11-01',
        filed_before: '2026-10-01',
      });
      expect(inverted.isError).toBe(true);
      expect(blockText(inverted.content)).toContain('is after filed_before 2026-10-01');
    });
  });
});
