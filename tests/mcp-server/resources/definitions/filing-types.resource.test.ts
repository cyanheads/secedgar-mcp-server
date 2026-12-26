/**
 * @fileoverview Tests for filing-types resource — SEC filing type reference listing.
 * @module tests/mcp-server/resources/definitions/filing-types.resource
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { filingTypesResource } from '@/mcp-server/resources/definitions/filing-types.resource.js';
import { COMMON_FORMS, normalizeFormFilter } from '@/mcp-server/tools/form-filter.js';
import { listResources } from '../../../support/assertions.js';

describe('filingTypesResource', () => {
  it('returns markdown content with filing type table', () => {
    const ctx = createMockContext();
    const result = filingTypesResource.handler({}, ctx);
    expect(typeof result).toBe('string');
    const text = result as string;
    expect(text).toContain('# SEC Filing Types');
    expect(text).toContain('| Form |');
    expect(text).toContain('| Cadence |');
  });

  it('includes major filing types', () => {
    const ctx = createMockContext();
    const text = filingTypesResource.handler({}, ctx) as string;
    expect(text).toContain('10-K');
    expect(text).toContain('10-Q');
    expect(text).toContain('8-K');
    expect(text).toContain('DEF 14A');
    expect(text).toContain('S-1');
    expect(text).toContain('13F-HR');
    expect(text).toContain('| **4** |');
  });

  it('writes each form as the forms filter takes it, a common form both tools know (#335)', () => {
    const text = filingTypesResource.handler({}, createMockContext()) as string;
    const listed = [...text.matchAll(/^\| \*\*(.+?)\*\* \|/gm)].map(([, form]) => form ?? '');
    expect(listed).toHaveLength(13);
    expect(normalizeFormFilter(listed)).toEqual(listed);
    expect(listed.filter((form) => !COMMON_FORMS.some((common) => common === form))).toEqual([]);
  });

  it('includes descriptions and use cases', () => {
    const ctx = createMockContext();
    const text = filingTypesResource.handler({}, ctx) as string;
    expect(text).toContain('Annual report');
    expect(text).toContain('Financial analysis');
  });

  // #83 — beneficial-ownership filings use the structured SCHEDULE 13D/13G form
  // names since December 2024; the legacy SC 13D/SC 13G names match zero current
  // filings, so the resource must list the current names plus the transition note.
  it('uses the current SCHEDULE 13D/13G form names, not the legacy SC 13D/SC 13G', () => {
    const ctx = createMockContext();
    const text = filingTypesResource.handler({}, ctx) as string;
    expect(text).toContain('SCHEDULE 13D');
    expect(text).toContain('SCHEDULE 13G');
    // The legacy names must not appear as the table's form label.
    expect(text).not.toContain('**SC 13D**');
    expect(text).not.toContain('**SC 13G**');
  });

  it('notes the December 2024 structured-form transition', () => {
    const ctx = createMockContext();
    const text = filingTypesResource.handler({}, ctx) as string;
    expect(text).toContain('December 2024');
    expect(text).toContain('primary_doc.xml');
  });

  it('lists NPORT-P, the fund portfolio report, with its per-series cadence (#80)', () => {
    const ctx = createMockContext();
    const text = filingTypesResource.handler({}, ctx) as string;
    expect(text).toContain('**NPORT-P**');
    expect(text).toContain('per fund series');
  });

  it('lists Item 6.10 under Section 6 in the 8-K item table (#312)', () => {
    const ctx = createMockContext();
    const text = filingTypesResource.handler({}, ctx) as string;
    const section6Start = text.indexOf('Section 6 — Asset-Backed Securities');
    const section7Start = text.indexOf('Section 7 — Regulation FD');
    expect(section6Start).toBeGreaterThan(-1);
    expect(section7Start).toBeGreaterThan(section6Start);
    expect(text.slice(section6Start, section7Start)).toContain(
      '| `6.10` | Alternative Filings of Asset-Backed Issuers |',
    );
  });

  it('lists resources correctly', async () => {
    const listing = await listResources(filingTypesResource.list!);
    expect(listing.resources).toHaveLength(1);
    expect(listing.resources[0]).toMatchObject({
      uri: 'secedgar://filing-types',
      name: 'SEC Filing Types',
      mimeType: 'text/markdown',
    });
  });
});
