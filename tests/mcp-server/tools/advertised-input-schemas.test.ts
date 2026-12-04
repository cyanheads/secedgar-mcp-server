/**
 * @fileoverview Every tool's advertised input JSON Schema, pinned (#272). An existing tool's
 *   `inputSchema` is a contract its callers hold within a release line, and a check that
 *   validates input more tightly (a refinement, the clamps' rebuild of a field) must leave it
 *   alone. Each schema is built as `tools/list` serializes it — the input's Standard JSON
 *   Schema at draft 2020-12, stamped `type: "object"` — and compared byte for byte with
 *   tests/fixtures/input-schemas/tools-list.json, in both `EDGAR_CLAMP_OVERSIZED_LIMITS`
 *   modes. A change that means to alter an input schema re-pins the fixture in the same change.
 * @module tests/mcp-server/tools/advertised-input-schemas
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';

type Pinned = Record<'clamped' | 'bounded', Record<string, unknown>>;

const pinned = JSON.parse(
  readFileSync(new URL('../../fixtures/input-schemas/tools-list.json', import.meta.url), 'utf8'),
) as Pinned;

/** The input's Standard JSON Schema surface, which the framework hands the SDK unchanged. */
interface StandardJsonSchemaInput {
  '~standard': {
    jsonSchema: { input(options: { target: 'draft-2020-12' }): Record<string, unknown> };
  };
}

/** The `inputSchema` tools/list serializes for one definition. */
function advertised(input: unknown): string {
  const schema = (input as StandardJsonSchemaInput)['~standard'].jsonSchema.input({
    target: 'draft-2020-12',
  });
  return JSON.stringify({ type: 'object', ...schema });
}

describe.each([
  ['clamped', true],
  ['bounded', false],
] as const)('advertised input schemas, %s limits', (mode, clampOversizedLimits) => {
  const definitions = buildToolDefinitions({ dropEnabled: true, clampOversizedLimits });

  it('pins every tool and no other', () => {
    expect(definitions.map((d) => d.name).sort()).toEqual(Object.keys(pinned[mode]).sort());
  });

  it.each(definitions.map((d) => [d.name, d.input] as const))('%s', (name, input) => {
    expect(advertised(input)).toBe(JSON.stringify(pinned[mode][name]));
  });
});
