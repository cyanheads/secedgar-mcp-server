/**
 * @fileoverview One parameter name per concept across the tool surface (#115).
 * Every tool naming a company, a filing-date bound, or a form filter uses the
 * canonical key — `company`, `filed_after` / `filed_before`, `forms` — and
 * accepts the same set of other spellings as aliases, so a caller carrying a
 * parameter name from one tool to the next is never rejected for it. A tool whose
 * only company input carries another name (`query`, `issuer`) accepts the
 * company-identifier spellings on it too (#152), and a tool whose one count input
 * counts filings accepts `company_search`'s name for that count (#212). The
 * per-tool test files drive each alias through the argument parser; this file pins
 * that the declarations agree across tools, and that a filing-date bound under any
 * spelling meets the same calendar and window checks on every tool carrying one (#272).
 * @module tests/mcp-server/tools/input-aliases
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { blockText, wireError } from '../../support/assertions.js';

/** Canonical key → every other spelling a tool declaring that key must accept. */
const ALIASES_BY_KEY: Record<string, string[]> = {
  company: ['ticker', 'cik', 'ticker_or_cik'],
  filed_after: ['start_date', 'date_from'],
  filed_before: ['end_date', 'date_to'],
  forms: ['form_types', 'form_type'],
  traded_after: ['start_date', 'date_from'],
  traded_before: ['end_date', 'date_to'],
};

const RETIRED_KEYS = ['ticker_or_cik', 'start_date', 'end_date', 'form_types', 'form_type'];

/** Tools whose single company input is not named `company` → that key and the spellings it takes (#152). */
const COMPANY_INPUT_UNDER_ANOTHER_NAME: Record<string, { key: string; spellings: string[] }> = {
  secedgar_company_search: {
    key: 'query',
    spellings: ['company', 'ticker', 'cik', 'ticker_or_cik', 'name', 'search'],
  },
  secedgar_find_holders: {
    key: 'issuer',
    spellings: ['company', 'ticker', 'cik', 'ticker_or_cik'],
  },
  secedgar_get_beneficial_owners: {
    key: 'issuer',
    spellings: ['company', 'ticker', 'cik', 'ticker_or_cik'],
  },
};

/** Tools whose `limit` counts filings, so `filing_limit` maps onto it (#212). */
const FILING_COUNT_TOOLS = [
  'secedgar_get_beneficial_owners',
  'secedgar_get_material_events',
  'secedgar_search_filings',
];

const tools = buildToolDefinitions({ dropEnabled: true, clampOversizedLimits: true }).map(
  (def) => ({
    name: def.name,
    keys: Object.keys((def.input as unknown as { shape: Record<string, unknown> }).shape),
    aliases: def.inputAliases ?? {},
  }),
);

describe('parameter names across tools (#115)', () => {
  it('declares no retired spelling as a parameter', () => {
    for (const tool of tools) {
      for (const retired of RETIRED_KEYS) {
        expect(tool.keys, `${tool.name} declares ${retired}`).not.toContain(retired);
      }
    }
  });

  it('gives every tool carrying a canonical key the full alias set for it', () => {
    const covered = new Set<string>();
    for (const tool of tools) {
      for (const [key, spellings] of Object.entries(ALIASES_BY_KEY)) {
        if (!tool.keys.includes(key)) continue;
        covered.add(`${tool.name}.${key}`);
        for (const spelling of spellings) {
          expect(tool.aliases[spelling], `${tool.name}: ${spelling} → ${key}`).toBe(key);
        }
      }
    }
    expect([...covered].sort()).toEqual([
      'secedgar_company_search.filed_after',
      'secedgar_company_search.filed_before',
      'secedgar_company_search.forms',
      'secedgar_get_beneficial_owners.filed_after',
      'secedgar_get_beneficial_owners.filed_before',
      'secedgar_get_financials.company',
      'secedgar_get_insider_transactions.company',
      'secedgar_get_insider_transactions.filed_after',
      'secedgar_get_insider_transactions.filed_before',
      'secedgar_get_institutional_holdings.company',
      'secedgar_get_material_events.company',
      'secedgar_get_material_events.filed_after',
      'secedgar_get_material_events.filed_before',
      'secedgar_get_snapshot.company',
      'secedgar_screen_insider_trades.traded_after',
      'secedgar_screen_insider_trades.traded_before',
      'secedgar_search_concepts.company',
      'secedgar_search_filings.company',
      'secedgar_search_filings.filed_after',
      'secedgar_search_filings.filed_before',
      'secedgar_search_filings.forms',
    ]);
  });

  it('maps the company-identifier spellings onto a company input under another name (#152)', () => {
    for (const [name, { key, spellings }] of Object.entries(COMPANY_INPUT_UNDER_ANOTHER_NAME)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.keys, `${name} declares ${key}`).toContain(key);
      for (const spelling of spellings) {
        expect(tool?.aliases[spelling], `${name}: ${spelling} → ${key}`).toBe(key);
      }
    }
  });

  it('leaves a fund and a company list unaliased (#152)', () => {
    // `fund` names a fund or series and `companies` is an array: neither takes the
    // single-company spellings.
    for (const name of ['secedgar_get_fund_holdings', 'secedgar_compare_companies']) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.aliases, name).not.toHaveProperty('company');
      expect(tool?.aliases, name).not.toHaveProperty('ticker');
    }
  });

  it('declares aliases only on tools carrying their target', () => {
    for (const tool of tools) {
      for (const target of Object.values(tool.aliases)) {
        expect(tool.keys, `${tool.name} aliases to ${target}`).toContain(target);
      }
    }
  });

  it('maps filing_limit onto limit exactly where limit counts filings (#212)', () => {
    const aliased = tools.filter((tool) => 'filing_limit' in tool.aliases);
    expect(aliased.map((tool) => tool.name).sort()).toEqual(FILING_COUNT_TOOLS);
    for (const tool of aliased) expect(tool.aliases.filing_limit, tool.name).toBe('limit');
    // On a company search, `limit` would read as a count of companies.
    const companySearch = tools.find((tool) => tool.name === 'secedgar_company_search');
    expect(companySearch?.aliases).not.toHaveProperty('limit');
  });

  it('aliases accession alike on both tools that open a filing by its number', () => {
    const facts = tools.find((tool) => tool.name === 'secedgar_get_filing_facts');
    expect(facts?.aliases).toEqual({ accession: 'accession_number' });
  });

  it('aliases accession and max_chars on secedgar_get_filing, leaving ambiguous keys out (#317)', () => {
    const getFiling = tools.find((tool) => tool.name === 'secedgar_get_filing');
    expect(getFiling?.aliases).toEqual({
      accession: 'accession_number',
      max_chars: 'content_limit',
    });
    for (const excluded of ['query', 'company', 'ticker', 'ticker_or_cik', 'limit']) {
      expect(getFiling?.aliases, excluded).not.toHaveProperty(excluded);
    }
  });

  it('aliases query onto search on secedgar_search_concepts (#325)', () => {
    const searchConcepts = tools.find((tool) => tool.name === 'secedgar_search_concepts');
    expect(searchConcepts?.aliases).toEqual({
      ticker: 'company',
      cik: 'company',
      ticker_or_cik: 'company',
      query: 'search',
    });
  });

  it('aliases the two spellings that mean one input on their own tool alone (#397)', () => {
    const aliasing = (spelling: string, target: string) =>
      tools.filter(({ aliases }) => aliases[spelling] === target).map(({ name }) => name);
    expect(aliasing('include_recent_filings', 'include_filings')).toEqual([
      'secedgar_company_search',
    ]);
    expect(aliasing('query', 'sql')).toEqual(['secedgar_dataframe_query']);
  });

  it('keeps every alias with the limit clamps switched off', () => {
    const off = buildToolDefinitions({ dropEnabled: true, clampOversizedLimits: false });
    for (const tool of tools) {
      const def = off.find((d) => d.name === tool.name);
      expect(def?.inputAliases ?? {}, tool.name).toEqual(tool.aliases);
    }
  });
});

/** The arguments each tool carrying a filing-date bound needs beside its dates. */
const DATE_TOOL_BASE_ARGS: Record<string, Record<string, unknown>> = {
  secedgar_company_search: { query: 'AAPL' },
  secedgar_get_beneficial_owners: { issuer: 'AAPL' },
  secedgar_get_insider_transactions: { company: 'AAPL' },
  secedgar_get_material_events: { company: 'AAPL' },
  secedgar_search_filings: { forms: ['8-K'] },
};

/** An impossible date for each bound. */
const IMPOSSIBLE: Record<'filed_after' | 'filed_before', string> = {
  filed_after: '2026-02-30',
  filed_before: '2026-13-01',
};

// The aliases are rewritten before validation, so a bound sent under any spelling meets the
// calendar and window checks. Wiring across the surface; the rules themselves are tabled in
// tests/mcp-server/tools/filing-dates.test.ts (#272).
describe.each([
  ['clamped', true],
  ['bounded', false],
] as const)(
  'filing-date checks under every spelling, %s limits (#272)',
  (_mode, clampOversizedLimits) => {
    const dateTools = buildToolDefinitions({ dropEnabled: true, clampOversizedLimits }).filter(
      (def) => 'filed_after' in (def.input as unknown as { shape: Record<string, unknown> }).shape,
    );

    const call = (name: string, args: Record<string, unknown>) => {
      const definition = dateTools.find((d) => d.name === name);
      const base = DATE_TOOL_BASE_ARGS[name];
      if (!definition || !base) throw new Error(`${name} has no base arguments here.`);
      return runToolContract(definition, { ...base, ...args } as never);
    };

    it('covers every tool carrying the pair', () => {
      expect(dateTools.map((d) => d.name).sort()).toEqual(Object.keys(DATE_TOOL_BASE_ARGS).sort());
    });

    it.each(
      dateTools.flatMap((def) =>
        (['filed_after', 'filed_before'] as const).flatMap((key) =>
          [key, ...(ALIASES_BY_KEY[key] ?? [])].map((spelling) => ({
            name: def.name,
            spelling,
            key,
          })),
        ),
      ),
    )(
      '$name rejects an impossible date sent as $spelling, naming $key',
      async ({ name, spelling, key }) => {
        const result = await call(name, { [spelling]: IMPOSSIBLE[key] });

        const error = wireError(result);
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data.reason).toBe('invalid_arguments');
        const text = blockText(result.content);
        expect(text).toContain(`${key}: ${IMPOSSIBLE[key]} is not a calendar date`);
        if (spelling !== key) expect(text).toContain(`Validated ${spelling} as ${key}.`);
      },
    );

    const pairs = [
      { after: 'filed_after', before: 'filed_before' },
      { after: 'start_date', before: 'end_date' },
      { after: 'date_from', before: 'date_to' },
    ];

    it.each(dateTools.flatMap((def) => pairs.map((pair) => ({ name: def.name, ...pair }))))(
      '$name rejects an inverted window sent as $after / $before',
      async ({ name, after, before }) => {
        const result = await call(name, { [after]: '2026-11-01', [before]: '2026-10-01' });

        const error = wireError(result);
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data.issues).toEqual([
          expect.objectContaining({
            path: ['filed_after'],
            message: '2026-11-01 is after filed_before 2026-10-01; swap the bounds',
          }),
        ]);
      },
    );
  },
);
