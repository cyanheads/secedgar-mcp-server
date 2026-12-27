/**
 * @fileoverview A form client sends `""` for every optional text field left empty, so `""` means
 *   the field was not sent (#322). The fields are read from the built definitions at any depth,
 *   never listed by hand, so one added later is held to it too. On a read-only tool the framework
 *   deletes a `""` the field's own schema refuses, and the handler receives the same input as
 *   when the field is left out. A field whose schema takes `""` hands it to the handler, so each
 *   of those has a case that runs the real handler. Calls go through `runToolContract`, since a
 *   bare `input.parse` skips the framework's repairs.
 * @module tests/mcp-server/tools/blank-optional-inputs
 */

import { tmpdir } from 'node:os';
import { type AnyToolDefinition, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';

vi.mock('@/services/edgar/edgar-api-service.js', async (importActual) => ({
  ...(await importActual<typeof import('@/services/edgar/edgar-api-service.js')>()),
  getEdgarApiService: vi.fn(),
}));

vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

vi.mock('@/services/edgar/mirror/index.js', () => ({ getEdgarMirror: vi.fn() }));

import { getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { clearFilingCache } from '@/services/edgar/filing-archive.js';
import { getEdgarMirror } from '@/services/edgar/mirror/index.js';
import { allText, bag, wireError } from '../../support/assertions.js';
import { feed } from '../../support/submissions-feed.js';

type Args = Record<string, unknown>;
/** A field's keys from the root of the arguments; `0` stands for a list's first element. */
type Path = ReadonlyArray<string | 0>;

interface JsonSchema {
  anyOf?: JsonSchema[];
  const?: unknown;
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  type?: string;
}

const takesString = (schema: JsonSchema): boolean =>
  schema.type === 'string' ||
  typeof schema.const === 'string' ||
  (schema.enum ?? []).some((value) => typeof value === 'string') ||
  (schema.anyOf ?? []).some(takesString);

/** Every declared key that takes a string, at any depth, and whether its object requires it. */
function stringFields(schema: JsonSchema, at: Path = []): Array<{ path: Path; required: boolean }> {
  return [
    ...Object.entries(schema.properties ?? {}).flatMap(([key, field]) => {
      const path = [...at, key];
      const required = schema.required?.includes(key) ?? false;
      return [...(takesString(field) ? [{ path, required }] : []), ...stringFields(field, path)];
    }),
    ...(schema.anyOf ?? []).flatMap((branch) => stringFields(branch, at)),
    ...(schema.items ? stringFields(schema.items, [...at, 0]) : []),
  ];
}

const fieldsOf = (definition: AnyToolDefinition) =>
  stringFields(z.toJSONSchema(definition.input as z.ZodType, { io: 'input' }) as JsonSchema);

/** `args` with `path` set, or its key left out when `value` is `undefined`, each object on the way made. */
function withField(args: Args, path: Path, value: string | undefined): Args {
  const [key, ...rest] = path as [string, ...Path];
  if (rest.length === 0) {
    const { [key]: _, ...others } = args;
    return value === undefined ? others : { ...args, [key]: value };
  }
  if (rest[0] === 0) {
    const [first, ...more] = (args[key] as Args[] | undefined) ?? [{}];
    return { ...args, [key]: [withField(first ?? {}, rest.slice(1), value), ...more] };
  }
  return { ...args, [key]: withField((args[key] as Args | undefined) ?? {}, rest, value) };
}

/** Values the tools' required inputs take, tried in order. */
const SAMPLES = ['AAPL', '0000320193-24-000123', 'CY2023', ['AAPL', 'MSFT']];

/** The least a call of the tool needs: a value for each required root input. */
function requiredArgs(definition: AnyToolDefinition): Args {
  const { shape } = definition.input as z.ZodObject;
  return Object.fromEntries(
    Object.entries(shape as Record<string, z.ZodType>)
      .filter(([, field]) => !field.safeParse(undefined).success)
      .map(([key, field]) => {
        const sample = SAMPLES.find((value) => field.safeParse(value).success);
        if (sample === undefined) {
          throw new Error(`No sample fits ${definition.name}.${key}: add one to SAMPLES.`);
        }
        return [key, sample];
      }),
  );
}

/** What the tool's handler receives for `args`, or how the arguments were refused. */
async function received(
  definition: AnyToolDefinition,
  args: Args,
  input?: { blankAsUnset?: boolean; coerce?: boolean },
): Promise<{ input?: unknown; refused?: ReturnType<typeof wireError> }> {
  const handler = vi.fn(async (_input: unknown) => {
    throw new Error('Read, not run.');
  });
  const result = await runToolContract({ ...definition, handler } as AnyToolDefinition, args, {
    ...(input && { input }),
  });
  const [call] = handler.mock.calls;
  return call ? { input: call[0] } : { refused: wireError(result) };
}

/** The fields that hand a handler the `""` itself, since their own schema takes it. */
interface SelfReadCase {
  /** What the call holds beside the field, over the required inputs. */
  beside?: Args;
  /** A value that changes the call, which shows that these stubs would show a `""` read as one. */
  value: string;
}
const DATES: Record<'filed_after' | 'filed_before', SelfReadCase> = {
  filed_after: { value: '2024-01-01' },
  filed_before: { value: '2023-12-31' },
};
const SELF_READ: Record<string, Record<string, SelfReadCase>> = {
  secedgar_company_search: DATES,
  secedgar_dataframe_describe: { name: { value: 'df_ABCDE_FGHIJ' } },
  secedgar_find_holders: { cusip: { value: '037833100' }, quarter: { value: '2023-Q2' } },
  secedgar_get_beneficial_owners: DATES,
  secedgar_get_filing: { document: { value: 'ex99.htm' }, find: { value: 'net sales' } },
  secedgar_get_filing_facts: { document: { value: 'other_htm.xml' } },
  secedgar_get_insider_transactions: DATES,
  secedgar_get_institutional_holdings: {
    // No quarter, which the handler refuses, so it reads the field before any filing.
    compare_to: { value: '2023Q2' },
    quarter: { value: '2023-Q2' },
  },
  secedgar_get_material_events: DATES,
  // The archive serves these cases no bytes, so they save nothing: a name shows by being refused.
  secedgar_save_document: { document: { value: 'ex99.htm' }, filename: { value: 'a/b' } },
  secedgar_screen_insider_trades: {
    traded_after: { value: '2026-09-15' },
    traded_before: { value: '2026-09-15' },
  },
  secedgar_search_concepts: { search: { value: 'revenue' } },
  secedgar_search_filings: {
    filed_after: { beside: { forms: ['10-K'] }, value: '2024-01-01' },
    filed_before: { beside: { forms: ['10-K'] }, value: '2023-12-31' },
    query: { beside: { forms: ['10-K'] }, value: 'revenue' },
  },
};

const definitionsWith = (clampOversizedLimits: boolean) =>
  buildToolDefinitions({
    dropEnabled: true,
    clampOversizedLimits,
    mirrorEnabled: true,
    saveDir: tmpdir(),
  }) as AnyToolDefinition[];
const definitions = definitionsWith(true);

const named = (name: string, among = definitions): AnyToolDefinition => {
  const definition = among.find((d) => d.name === name);
  if (!definition) throw new Error(`${name} is not registered.`);
  return definition;
};
const label = (path: Path) => path.join('.');

/** Each optional string field, by tool. */
const optionalFields = definitions.flatMap((definition) =>
  fieldsOf(definition)
    .filter(({ required }) => !required)
    .map(({ path }) => [definition.name, label(path), path] as const),
);

describe('the fields read from the definitions', () => {
  it('hold every field #322 lists', () => {
    const found = optionalFields.map(
      ([name, field]) => `${name.replace('secedgar_', '')}.${field}`,
    );
    expect(found).toEqual(
      expect.arrayContaining([
        ...['get_filing.cik', 'get_filing.section', 'get_financials.unit'],
        ...['get_financials.taxonomy', 'get_financials.period_type'],
        ...['get_fund_holdings.series_id', 'get_fund_holdings.report_date'],
        ...['search_concepts.company', 'search_concepts.group', 'search_concepts.taxonomy'],
        ...['dataframe_query.register_as', 'search_filings.sort'],
        ...['get_snapshot.taxonomy', 'get_snapshot.period_type'],
        ...['get_insider_transactions.role', 'get_insider_transactions.transaction_type'],
        ...['get_beneficial_owners.role', 'get_beneficial_owners.form_kind'],
        ...['fetch_frames.taxonomy', 'fetch_frames.unit', 'fetch_frames.sort'],
        ...['compare_companies.taxonomy', 'compare_companies.period_type'],
      ]),
    );
  });

  it('would hold a nested one, and read its "" as unset', async () => {
    const nested = tool('nested', {
      description: 'A tool with string inputs below its root.',
      annotations: { readOnlyHint: true },
      input: z.object({
        window: z
          .object({
            from: z.string().min(1).optional().describe('Start.'),
            to: z.string().describe('End.'),
          })
          .optional()
          .describe('Window.'),
        rules: z
          .array(
            z
              .object({ kind: z.enum(['asc', 'desc']).default('asc').describe('Kind.') })
              .describe('One rule.'),
          )
          .optional()
          .describe('Rules.'),
      }),
      output: z.object({}),
      handler: () => ({}),
      format: () => [{ type: 'text', text: '' }],
    }) as unknown as AnyToolDefinition;

    expect(fieldsOf(nested)).toEqual([
      { path: ['window', 'from'], required: false },
      { path: ['window', 'to'], required: true },
      { path: ['rules', 0, 'kind'], required: false },
    ]);
    const args = { window: { to: 'x' } };
    expect(await received(nested, withField(args, ['window', 'from'], ''))).toEqual({
      input: { window: { to: 'x' } },
    });
    expect(await received(nested, withField({}, ['rules', 0, 'kind'], ''))).toEqual({
      input: { rules: [{ kind: 'asc' }] },
    });
  });
});

describe.each([
  ['clamped', true],
  ['bounded', false],
] as const)('a blank optional string field, %s limits', (_mode, clampOversizedLimits) => {
  const built = definitionsWith(clampOversizedLimits);

  it.each(optionalFields)('%s reads a blank %s as unset', async (name, field, path) => {
    const definition = named(name, built);
    const args = requiredArgs(definition);
    const omitted = await received(definition, withField(args, path, undefined));
    expect(omitted.refused).toBeUndefined();

    const blank = await received(definition, withField(args, path, ''));
    // The handler gets the input it gets without the field, a default filled in, or the "" itself
    // where a case under "a handler that receives the blank itself" shows what it does with it.
    const selfRead = SELF_READ[name]?.[field] !== undefined;
    expect(blank).toEqual(
      selfRead ? { input: withField(omitted.input as Args, path, '') } : omitted,
    );
  });

  it.each(definitions.map((d) => [d.name] as const))(
    '%s takes every optional string field blank at once',
    async (name) => {
      const definition = named(name, built);
      const paths = optionalFields.filter(([tool]) => tool === name).map(([, , path]) => path);
      const args = requiredArgs(definition);
      const blank = await received(
        definition,
        paths.reduce((all, path) => withField(all, path, ''), args),
      );
      const { input } = await received(definition, args);
      const selfRead = Object.keys(SELF_READ[name] ?? {});
      expect(blank).toEqual({
        input: selfRead.reduce((all, field) => withField(all, [field], ''), input as Args),
      });
    },
  );
});

describe('a blank beside the fields it works with', () => {
  it.each<[tool: string, blank: Args, sameAs: Args]>([
    ['secedgar_get_filing', { section: '', find: 'net sales' }, { find: 'net sales' }],
    ['secedgar_get_filing', { cik: '', section: 'Item 1A' }, { section: 'Item 1A' }],
    ['secedgar_search_concepts', { company: '', limit: 5 }, { limit: 5 }],
    ['secedgar_search_concepts', { company: 'AAPL', group: '' }, { company: 'AAPL' }],
    ['secedgar_search_concepts', { company: '', group: 'per_share' }, { group: 'per_share' }],
    [
      'secedgar_get_fund_holdings',
      { fund: 'S000002839', series_id: '', report_date: '2025-12-31' },
      { fund: 'S000002839', report_date: '2025-12-31' },
    ],
    [
      'secedgar_get_fund_holdings',
      { series_id: 'S000002839', report_date: '' },
      { series_id: 'S000002839' },
    ],
    [
      'secedgar_get_financials',
      { unit: '', period_type: 'quarterly' },
      { period_type: 'quarterly' },
    ],
    ['secedgar_get_beneficial_owners', { role: '', form_kind: '13D' }, { form_kind: '13D' }],
    ['secedgar_dataframe_query', { register_as: '', preview: 5 }, { preview: 5 }],
    ['secedgar_search_filings', { sort: '', forms: ['8-K'] }, { forms: ['8-K'] }],
  ])('%s reads %j as %j', async (name, blank, sameAs) => {
    const definition = named(name);
    const args = requiredArgs(definition);
    const expected = await received(definition, { ...args, ...sameAs });
    expect(expected.refused).toBeUndefined();
    expect(await received(definition, { ...args, ...blank })).toEqual(expected);
  });

  it('still reports the other field when that one is wrong', async () => {
    const { refused } = await received(named('secedgar_get_insider_transactions'), {
      company: 'AAPL',
      transaction_type: '',
      filed_after: '2026-13-01',
    });
    expect(refused?.message).toContain('filed_after');
    expect(refused?.message).toContain('2026-13-01 is not a calendar date');
    expect(refused?.message).not.toContain('transaction_type');
  });
});

describe('what a blank does not change', () => {
  const required = definitions.flatMap((definition) =>
    fieldsOf(definition)
      .filter(({ path, required }) => required && path.length === 1)
      .map(({ path }) => [definition.name, label(path)] as const),
  );

  it.each(required)('%s refuses a blank %s', async (name, field) => {
    const definition = named(name);
    const { refused } = await received(definition, { ...requiredArgs(definition), [field]: '' });
    expect(refused).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(refused?.message).toContain(field);
  });

  it.each([
    ['companies', ['AAPL', '']],
    ['concepts', ['']],
  ])('secedgar_compare_companies refuses a blank element of %s', async (field, list) => {
    const { refused } = await received(named('secedgar_compare_companies'), {
      companies: ['AAPL', 'MSFT'],
      concepts: ['revenue'],
      [field]: list,
    });
    expect(refused?.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(refused?.message).toContain(field);
  });

  /** Every optional field with a value it refuses; the rest take any text that is not blank. */
  const BAD = 'no such value';
  const refusing = optionalFields.filter(([name, , path]) => {
    const [key] = path as [string];
    const { shape } = named(name).input as z.ZodObject;
    return path.length === 1 && !(shape[key] as z.ZodType).safeParse(BAD).success;
  });

  it.each(refusing)('%s gives a bad %s its own message', async (name, field, path) => {
    const definition = named(name);
    const args = withField(requiredArgs(definition), path, BAD);
    const { refused } = await received(definition, args);
    expect(refused?.message).toContain(field);
    // Word for word the schema's: the message with every repair switched off.
    expect(refused).toEqual((await received(definition, args, { coerce: false })).refused);
  });

  it.each([
    ['secedgar_get_filing', 'cik', 'Expected a CIK'],
    ['secedgar_get_fund_holdings', 'series_id', 'must be the letter S followed by nine digits'],
    ['secedgar_get_fund_holdings', 'report_date', 'Report date must be YYYY-MM-DD'],
    ['secedgar_dataframe_query', 'register_as', 'df_'],
    ['secedgar_get_snapshot', 'period_type', 'expected one of "annual"|"quarterly"|"both"'],
    ['secedgar_search_filings', 'filed_after', 'Expected YYYY-MM-DD'],
  ])('%s names what %s takes', async (name, field, expected) => {
    const definition = named(name);
    const { refused } = await received(definition, { ...requiredArgs(definition), [field]: BAD });
    expect(refused?.message).toContain(expected);
  });
});

describe('a handler that receives the blank itself', () => {
  const calls: unknown[] = [];

  const PERIODS = [
    ['2023-08-10', '2023-06-30', '23'],
    ['2024-02-12', '2023-12-31', '24'],
  ] as const;
  const FORMS = ['8-K', '4', '13F-HR', 'SCHEDULE 13D', '10-K'];
  /** Two filings of each form, one on either side of the dates the cases send. */
  const FEED = feed(
    FORMS.flatMap((form, i) =>
      PERIODS.map(
        ([filed, period, year]) =>
          [form, filed, period, `0000320193-${year}-00000${i}`, 0] as const,
      ),
    ),
  );
  const LISTING = {
    directory: {
      name: '',
      item: ['a10k.htm', 'a10k_htm.xml', 'ex99.htm'].map((name) => ({
        name,
        type: 'text.gif',
        size: '10',
      })),
    },
  };
  const SERVED: Record<string, (...args: never[]) => unknown> = {
    findFilingCiks: () => ['0000320193'],
    getAllEntries: () => [],
    getSubmissions: () => FEED,
    resolveCik: () => ({ cik: '0000320193', name: 'Apple Inc.', ticker: 'AAPL' }),
    searchFilings: () => ({
      hits: { total: { value: 0, relation: 'eq' }, hits: [] },
      query: { from: 0, size: 100, query: '' },
    }),
    tryGetFilingDocument: (_cik: string, _accession: string, name: string) =>
      `<html><body><p>${name}: net sales rose.</p></body></html>`,
    tryGetFilingIndex: () => LISTING,
  };

  /** Records each call the handler makes, scope and callbacks left out, and answers null to any not in SERVED. */
  const recorder = (service: string, served: typeof SERVED) =>
    new Proxy({} as Record<string, unknown>, {
      get: (_target, method: string) =>
        method === 'listingEnabled'
          ? true
          : async (...args: unknown[]) => {
              const sent = args.filter(
                (arg) => !(arg instanceof CallScope) && typeof arg !== 'function',
              );
              calls.push([service, method, ...(service === 'canvas' ? sent.slice(1) : sent)]);
              return served[method]?.(...(sent as never[])) ?? null;
            },
    });

  beforeAll(() => {
    // A window with one bound ends today.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-27T12:00:00Z') });
  });
  afterAll(() => {
    vi.useRealTimers();
  });
  beforeEach(() => {
    vi.mocked(getEdgarApiService).mockReturnValue(recorder('edgar', SERVED) as never);
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    vi.mocked(getEdgarMirror).mockReturnValue({
      insiderCoverage: async () => ({
        filedFrom: '2026-07-01',
        filedThrough: '2026-09-30',
        unread: 0,
      }),
      async *insiderTrades({ signal: _, ...query }: Args) {
        calls.push(['mirror', 'insiderTrades', query]);
        yield [];
      },
    } as never);
  });

  /** What a call answers, and every request it makes on the way. */
  async function outcome(definition: AnyToolDefinition, args: Args) {
    calls.length = 0;
    clearFilingCache();
    const result = await runToolContract(definition, args);
    return { result, calls: structuredClone(calls) };
  }

  it('is covered here for each such field', async () => {
    const receive = await Promise.all(
      optionalFields.map(async ([name, field, path]) => {
        const definition = named(name);
        const { input } = await received(definition, withField(requiredArgs(definition), path, ''));
        const value = path.reduce<unknown>((at, key) => (at as Args | undefined)?.[key], input);
        return value === '' ? [`${name}.${field}`] : [];
      }),
    );
    expect(receive.flat().sort(), 'SELF_READ needs a case for each, and no other').toEqual(
      Object.entries(SELF_READ)
        .flatMap(([name, cases]) => Object.keys(cases).map((field) => `${name}.${field}`))
        .sort(),
    );
  });

  it.each(
    Object.entries(SELF_READ).flatMap(([name, cases]) =>
      Object.entries(cases).map(
        ([field, { beside, value }]) => [name, field, beside, value] as const,
      ),
    ),
  )('%s answers a blank %s as if it were left out', async (name, field, beside, value) => {
    if (name === 'secedgar_dataframe_describe') {
      vi.mocked(getCanvasBridge).mockReturnValue(
        recorder('canvas', { describe: () => [] }) as never,
      );
    }
    const definition = named(name);
    const args = { ...requiredArgs(definition), ...beside };
    const omitted = await outcome(definition, args);
    expect(await outcome(definition, { ...args, [field]: '' })).toEqual(omitted);
    expect(await outcome(definition, { ...args, [field]: value })).not.toEqual(omitted);
  });

  it.each<[tool: string, field: string, beside: Args]>([
    ['secedgar_get_filing', 'find', { section: 'net sales' }],
    ['secedgar_get_filing', 'document', { find: 'net sales' }],
    ['secedgar_find_holders', 'cusip', { quarter: '2023-Q2' }],
    ['secedgar_get_institutional_holdings', 'compare_to', { quarter: '2023-Q2' }],
    ['secedgar_get_material_events', 'filed_after', { filed_before: '2023-12-31' }],
    ['secedgar_search_filings', 'filed_before', { query: 'revenue', filed_after: '2024-01-01' }],
    ['secedgar_search_filings', 'query', { forms: ['10-K'], sort: 'relevance', limit: 5 }],
    ['secedgar_search_concepts', 'search', { group: 'per_share' }],
  ])('%s answers a blank %s beside %j as that alone', async (name, field, beside) => {
    const definition = named(name);
    const args = { ...requiredArgs(definition), ...beside };
    const omitted = await outcome(definition, args);
    expect(await outcome(definition, { ...args, [field]: '' })).toEqual(omitted);
    // The field beside it is read either way.
    expect(await outcome(definition, requiredArgs(definition))).not.toEqual(omitted);
  });

  it('registers no table for a blank register_as', async () => {
    const query = vi.fn(async (_ctx: unknown, _sql: string, _options: Args) => ({
      result: { columns: ['n'], rowCount: 1, rows: [{ n: 1 }] },
    }));
    vi.mocked(getCanvasBridge).mockReturnValue({ query } as never);
    const result = await runToolContract(named('secedgar_dataframe_query'), {
      sql: 'SELECT 1 AS n',
      register_as: '',
    });

    expect(result.isError).toBeFalsy();
    expect(query.mock.calls[0]?.[2]).not.toHaveProperty('registerAs');
    expect(bag(result.structuredContent).registered_as).toBeUndefined();
    expect(allText(result)).not.toContain('Registered');
  });
});
