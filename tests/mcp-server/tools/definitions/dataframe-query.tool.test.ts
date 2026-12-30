/**
 * @fileoverview Tests for dataframe-query tool — SQL against canvas dataframes.
 * @module tests/mcp-server/tools/definitions/dataframe-query.tool
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import {
  CanvasRegistry,
  DataCanvas,
  DUCKDB_ERROR_REASONS,
  DuckdbProvider,
  SQL_GATE_REASONS,
} from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDataframeQueryTool,
  dataframeQueryTool,
} from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import { buildToolDefinitions } from '@/mcp-server/tools/definitions/index.js';

vi.mock('@/services/canvas-bridge/canvas-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/canvas-bridge/canvas-bridge.js')>()),
  getCanvasBridge: vi.fn(),
}));

import { CanvasBridge, getCanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { allText, bag, blockText, wireError } from '../../../support/assertions.js';
import { readCommonMark } from '../../../support/commonmark.js';

const mockBridge = {
  query: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
});

/**
 * Runs a query returning a table of string cells through the tool contract,
 * asserts structuredContent carries every cell unchanged and a CommonMark parse
 * of the whole rendered table reads each header and cell back as its value — a
 * line break read as the `<br>` the cell carries in its place — and returns the
 * rendered text. A `|` or line break left live in a cell would split it or end
 * the row, and the parse would show the extra cell or row.
 */
async function expectTableReadsBack(columns: string[], cells: string[][]): Promise<string> {
  const rows = cells.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]])));
  vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
  mockBridge.query.mockResolvedValue({
    result: { columns, rowCount: rows.length, rows },
    meta: undefined,
  });

  const result = await runToolContract(dataframeQueryTool, { sql: 'SELECT * FROM df_ABCDE_FGHIJ' });

  expect(result.isError).toBeFalsy();
  const output = dataframeQueryTool.output.parse(result.structuredContent);
  expect(output.columns).toEqual(columns);
  expect(output.rows).toEqual(rows);
  const cell = (tag: 'th' | 'td', value: string) => [
    `⟨${tag}_open⟩`,
    value.replace(/\r\n|\r|\n/g, '⟨html_inline:<br>⟩'),
    `⟨${tag}_close⟩`,
  ];
  const text = blockText(result.content);
  expect(readCommonMark(text)).toBe(
    [
      `⟨strong⟩${cells.length} rows⟨/strong⟩`,
      '⟨table_open⟩',
      '⟨thead_open⟩',
      '⟨tr_open⟩',
      ...columns.flatMap((name) => cell('th', name)),
      '⟨tr_close⟩',
      '⟨thead_close⟩',
      '⟨tbody_open⟩',
      ...cells.flatMap((row) => [
        '⟨tr_open⟩',
        ...row.flatMap((value) => cell('td', value)),
        '⟨tr_close⟩',
      ]),
      '⟨tbody_close⟩',
      '⟨table_close⟩',
    ].join('\n\n'),
  );
  return text;
}

describe('dataframeQueryTool', () => {
  it('throws canvas_unavailable when no bridge is configured', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({ sql: 'SELECT 1' });

    await expect(dataframeQueryTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
  });

  it('names the npm/Docker switch and the MCPB bundle in the canvas_unavailable recovery, on both surfaces', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(undefined);
    const result = await runToolContract(dataframeQueryTool, { sql: 'SELECT 1' });

    const error = wireError(result);
    expect(error.data.reason).toBe('canvas_unavailable');
    const hint = String(bag(error.data.recovery).hint);
    expect(hint).toBe(
      'Dataframes need the DuckDB canvas. On an npm or Docker install, set CANVAS_PROVIDER_TYPE=duckdb (the default when unset) and restart the server; the MCPB bundle ships without DuckDB, so there the data tools return their results inline and stage no dataframe.',
    );
    expect(blockText(result.content)).toContain(hint);
  });

  it('runs the statement sent as query like the one sent as sql (#397)', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: { columns: ['n'], rowCount: 1, rows: [{ n: 7 }] },
      meta: undefined,
    });
    const statement = 'SELECT count(*) AS n FROM df_ABCDE_FGHIJ';

    const bySql = await runToolContract(dataframeQueryTool, { sql: statement });
    const byQuery = await runToolContract(dataframeQueryTool, { query: statement } as never);

    expect(byQuery.isError).toBeFalsy();
    expect(byQuery.structuredContent).toEqual(bySql.structuredContent);
    expect(byQuery.content).toEqual(bySql.content);
    expect(mockBridge.query.mock.calls.map(([, sent]) => sent)).toEqual([statement, statement]);

    const both = await runToolContract(dataframeQueryTool, {
      sql: statement,
      query: statement,
    } as never);
    expect(wireError(both).data.reason).toBe('invalid_arguments');
    expect(blockText(both.content)).toContain('query is an alias of sql');
    expect(mockBridge.query).toHaveBeenCalledTimes(2);
  });

  it('declares system_catalog_access in errors contract (#22)', () => {
    const entry = dataframeQueryTool.errors?.find((e) => e.reason === 'system_catalog_access');
    expect(entry).toBeDefined();
    expect(entry!.code).toBe(JsonRpcErrorCode.ValidationError);
  });

  it('declares missing_table in errors contract (#47)', () => {
    const entry = dataframeQueryTool.errors?.find((e) => e.reason === 'missing_table');
    expect(entry).toBeDefined();
    expect(entry!.code).toBe(JsonRpcErrorCode.NotFound);
    expect(entry!.recovery.length).toBeGreaterThan(4);
  });

  it('declares invalid_sql in errors contract (#47)', () => {
    const entry = dataframeQueryTool.errors?.find((e) => e.reason === 'invalid_sql');
    expect(entry).toBeDefined();
    expect(entry!.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(entry!.recovery.length).toBeGreaterThan(4);
  });

  it('declares register_as_clash in errors contract (#60)', () => {
    const entry = dataframeQueryTool.errors?.find((e) => e.reason === 'register_as_clash');
    expect(entry).toBeDefined();
    expect(entry!.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(entry!.recovery).toMatch(/secedgar_dataframe_drop/);
  });

  it('declares non_select_statement in errors contract (#74)', () => {
    const entry = dataframeQueryTool.errors?.find((e) => e.reason === 'non_select_statement');
    expect(entry).toBeDefined();
    expect(entry!.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(entry!.recovery).toMatch(/read-only SELECT over the df_<id> tables/);
  });

  it('declares every framework canvas reason the query path reaches the client with', () => {
    // The gate and engine reasons pass through the bridge untouched, so the
    // contract names them by the framework's own strings. Pinned against the
    // exported constants so an upstream rename fails here, not on the wire.
    const declared = new Set(dataframeQueryTool.errors?.map((e) => e.reason));
    for (const reason of [
      DUCKDB_ERROR_REASONS.sqlExecutionError,
      DUCKDB_ERROR_REASONS.sqlReadOnly,
      DUCKDB_ERROR_REASONS.queryOutOfMemory,
      SQL_GATE_REASONS.invalidSql,
      SQL_GATE_REASONS.nonSelectStatement,
      SQL_GATE_REASONS.multiStatement,
      SQL_GATE_REASONS.deniedFunction,
      SQL_GATE_REASONS.planOperatorNotAllowed,
      SQL_GATE_REASONS.systemCatalogAccess,
    ]) {
      expect(declared, reason).toContain(reason);
    }
  });

  it('marks every bridge- and framework-thrown reason thrownBy service', () => {
    // Only canvas_unavailable is raised in the handler body; everything else
    // comes up through bridge.query().
    const handlerThrown = new Set(['canvas_unavailable']);
    for (const entry of dataframeQueryTool.errors ?? []) {
      const thrownBy = 'thrownBy' in entry ? entry.thrownBy : undefined;
      expect(thrownBy, entry.reason).toBe(handlerThrown.has(entry.reason) ? undefined : 'service');
    }
  });

  it('sql_execution_error from the canvas passes through with its reason and hint', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockRejectedValue(
      Object.assign(
        new Error("Canvas query failed: Conversion Error: Could not convert string 'abc' to INT32"),
        {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'sql_execution_error',
            recovery: { hint: 'Wrap the cast in TRY_CAST, or filter out the rows.' },
          },
        },
      ),
    );
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({ sql: "SELECT CAST('abc' AS INTEGER)" });

    await expect(dataframeQueryTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'sql_execution_error',
        recovery: { hint: expect.stringContaining('TRY_CAST') },
      },
    });
  });

  it('returns query results', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: {
        columns: ['id', 'name'],
        rowCount: 2,
        rows: [
          { id: '1', name: 'Apple' },
          { id: '2', name: 'NVIDIA' },
        ],
      },
      meta: undefined,
    });
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({ sql: 'SELECT id, name FROM df_ABC' });
    const result = await dataframeQueryTool.handler(input, ctx);

    expect(result.row_count).toBe(2);
    expect(result.columns).toEqual(['id', 'name']);
    expect(result.rows).toHaveLength(2);
  });

  it('populates enrichment notice when query returns 0 rows', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: { columns: ['id'], rowCount: 0, rows: [] },
      meta: undefined,
    });
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({ sql: 'SELECT id FROM df_EMPTY WHERE 1=0' });
    await dataframeQueryTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('0 rows');
  });

  it('populates enrichment notice when results are capped', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: {
        columns: ['id'],
        rowCount: 5000,
        rows: Array.from({ length: 1000 }, (_, i) => ({ id: String(i) })),
      },
      meta: undefined,
    });
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({ sql: 'SELECT id FROM df_BIG' });
    await dataframeQueryTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('1000 of 5000');
    // The cap is disclosed structurally, not only in the notice prose.
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.shown).toBe(1000);
    expect(enrichment.cap).toBe(dataframeQueryTool.input.parse({ sql: 'SELECT 1' }).row_limit);
  });

  it('reports preview as the cap when it binds below row_limit', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: {
        columns: ['id'],
        rowCount: 67,
        rows: Array.from({ length: 3 }, (_, i) => ({ id: String(i) })),
      },
      meta: undefined,
    });
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({
      sql: 'SELECT id FROM df_MID',
      preview: 3,
      row_limit: 1000,
    });
    await dataframeQueryTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.shown).toBe(3);
    // preview (3), not row_limit (1000), is what actually withheld the rows.
    expect(enrichment.cap).toBe(3);
    expect(enrichment.notice).toContain('raise preview');
  });

  it('reports row_limit as the cap when preview does not bind below it', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    // Without register_as the canvas stops the query at row_limit, so 5000 matching
    // rows come back as the cap with `truncated` set.
    mockBridge.query.mockResolvedValue({
      result: {
        columns: ['id'],
        rowCount: 100,
        rows: Array.from({ length: 100 }, (_, i) => ({ id: String(i) })),
        truncated: true,
      },
      meta: undefined,
    });
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    // preview === row_limit does not bind; a larger preview is read as row_limit.
    const input = dataframeQueryTool.input.parse({
      sql: 'SELECT id FROM df_BIG',
      preview: 100,
      row_limit: 100,
    });
    await dataframeQueryTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.cap).toBe(100);
    expect(enrichment.notice).toContain('raise row_limit');
  });

  // (#109) `row_limit` is pushed into the query as the provider's `rowLimit`, so a
  // capped result comes back with `rowCount === rows.length` and the row arithmetic
  // cannot see it. `QueryResult.truncated` is the only signal, and when it is set
  // `rowCount` is the cap rather than a total — so the guidance must never print
  // "of {rowCount}". Each case below mirrors one row of the issue's truth table.
  describe('row_limit-bound truncation (#109)', () => {
    it('discloses truncation when row_limit bound and rowCount equals rows.length', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
      mockBridge.query.mockResolvedValue({
        result: {
          columns: ['id'],
          rowCount: 3,
          rows: Array.from({ length: 3 }, (_, i) => ({ id: String(i) })),
          truncated: true,
        },
        meta: undefined,
      });
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });
      const input = dataframeQueryTool.input.parse({ sql: 'SELECT * FROM df_BIG', row_limit: 3 });
      const result = await dataframeQueryTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(3);
      expect(enrichment.cap).toBe(3);
      expect(enrichment.notice).toContain('row_limit');
      // rowCount is the cap here, so no "of 3 rows" total may be claimed.
      expect(enrichment.notice).not.toMatch(/of \d+ rows/);
      expect(result.row_count_capped).toBe(true);
    });

    it('names both ceilings when row_limit and preview bind on the same query', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
      // row_limit=5 capped the query (truncated), preview=3 cut the inline rows further.
      mockBridge.query.mockResolvedValue({
        result: {
          columns: ['id'],
          rowCount: 5,
          rows: Array.from({ length: 3 }, (_, i) => ({ id: String(i) })),
          truncated: true,
        },
        meta: undefined,
      });
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });
      const input = dataframeQueryTool.input.parse({
        sql: 'SELECT * FROM df_BIG',
        row_limit: 5,
        preview: 3,
      });
      const result = await dataframeQueryTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(3);
      // preview is the ceiling that bound the inline list.
      expect(enrichment.cap).toBe(3);
      expect(enrichment.notice).toContain('preview');
      expect(enrichment.notice).toContain('row_limit');
      // 5 is the row_limit cap, not the size of the result — never presented as a total.
      expect(enrichment.notice).not.toContain('of 5');
      expect(result.row_count_capped).toBe(true);
    });

    it('stays silent when row_limit is above the true row count', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
      mockBridge.query.mockResolvedValue({
        result: { columns: ['id'], rowCount: 2, rows: [{ id: '1' }, { id: '2' }] },
        meta: undefined,
      });
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });
      const input = dataframeQueryTool.input.parse({ sql: 'SELECT * FROM df_SMALL' });
      const result = await dataframeQueryTool.handler(input, ctx);

      expect(getEnrichment(ctx).truncated).toBeUndefined();
      expect(result.row_count_capped).toBe(false);
    });

    it('stays silent for a caller-supplied LIMIT equal to row_limit (documented ambiguity)', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
      // DuckDB cannot distinguish this from a table holding exactly 10 matching rows:
      // its own LIMIT bounds what the engine ever produces, so `truncated` stays unset.
      mockBridge.query.mockResolvedValue({
        result: {
          columns: ['id'],
          rowCount: 10,
          rows: Array.from({ length: 10 }, (_, i) => ({ id: String(i) })),
        },
        meta: undefined,
      });
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });
      const input = dataframeQueryTool.input.parse({
        sql: 'SELECT * FROM df_BIG LIMIT 10',
        row_limit: 10,
      });
      const result = await dataframeQueryTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.notice).toBeUndefined();
      expect(result.row_count_capped).toBe(false);
    });

    it('keeps the exact-total wording on the register_as path, where truncated is never set', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
      // registerAs materializes the whole result and counts it with COUNT(*), so
      // rowCount is exact and the fallback comparison stays load-bearing.
      mockBridge.query.mockResolvedValue({
        result: {
          columns: ['id'],
          rowCount: 67,
          rows: Array.from({ length: 3 }, (_, i) => ({ id: String(i) })),
          tableName: 'df_NEW01_NEW02',
        },
        meta: { tableName: 'df_NEW01_NEW02', expiresAt: '2026-05-18T00:00:00.000Z' },
      });
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });
      const input = dataframeQueryTool.input.parse({
        sql: 'SELECT * FROM df_BIG',
        register_as: 'df_NEW01_NEW02',
        preview: 3,
      });
      const result = await dataframeQueryTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.notice).toContain('3 of 67');
      expect(result.row_count_capped).toBe(false);
    });

    it('stays silent when a register_as query is fully materialized within the preview', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
      mockBridge.query.mockResolvedValue({
        result: {
          columns: ['id'],
          rowCount: 3,
          rows: [{ id: '1' }, { id: '2' }, { id: '3' }],
          tableName: 'df_NEW01_NEW02',
        },
        meta: { tableName: 'df_NEW01_NEW02', expiresAt: '2026-05-18T00:00:00.000Z' },
      });
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });
      const input = dataframeQueryTool.input.parse({
        sql: 'SELECT * FROM df_SMALL',
        register_as: 'df_NEW01_NEW02',
      });
      await dataframeQueryTool.handler(input, ctx);

      expect(getEnrichment(ctx).truncated).toBeUndefined();
    });

    it('stays silent on an aggregate producing fewer rows than any cap', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
      mockBridge.query.mockResolvedValue({
        result: { columns: ['count'], rowCount: 1, rows: [{ count: '4200' }] },
        meta: undefined,
      });
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });
      const input = dataframeQueryTool.input.parse({ sql: 'SELECT COUNT(*) AS count FROM df_BIG' });
      await dataframeQueryTool.handler(input, ctx);

      expect(getEnrichment(ctx).truncated).toBeUndefined();
    });

    it('keeps the empty-result notice untouched when the cap never bound', async () => {
      vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
      mockBridge.query.mockResolvedValue({
        result: { columns: ['id'], rowCount: 0, rows: [] },
        meta: undefined,
      });
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });
      const input = dataframeQueryTool.input.parse({
        sql: 'SELECT id FROM df_BIG OFFSET 9999',
      });
      const result = await dataframeQueryTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toContain('0 rows');
      expect(enrichment.truncated).toBeUndefined();
      expect(result.row_count_capped).toBe(false);
    });

    it('carries the cap disclosure into format() output, without claiming a total', () => {
      // content[]-only clients read format(); row_count is the cap in this state, so
      // the header must not present it as the size of the result.
      const blocks = dataframeQueryTool.format!({
        columns: ['id'],
        row_count: 3,
        row_count_capped: true,
        rows: [{ id: '1' }, { id: '2' }, { id: '3' }],
      });

      const text = blockText(blocks);
      expect(text).toContain('row_limit');
      expect(text).not.toContain('showing 3 of 3');
    });

    it('names the cap, not a total, in format() when row_limit and preview both bind', () => {
      // row_limit=5 capped the query and preview=3 cut further: row_count is the
      // cap, so the "of M" wording the preview-only branch uses must not appear.
      const blocks = dataframeQueryTool.format!({
        columns: ['id'],
        row_count: 5,
        row_count_capped: true,
        rows: [{ id: '1' }, { id: '2' }, { id: '3' }],
      });

      const text = blockText(blocks);
      expect(text).toContain('capped at row_limit');
      expect(text).toContain('showing 3');
      expect(text).not.toContain('of 5');
    });

    it('keeps the of-total wording in format() when the count is exact', () => {
      const blocks = dataframeQueryTool.format!({
        columns: ['id'],
        row_count: 67,
        row_count_capped: false,
        rows: [{ id: '1' }, { id: '2' }, { id: '3' }],
      });

      expect(blockText(blocks)).toContain('showing 3 of 67');
    });
  });

  it('does not populate enrichment notice on normal results', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: { columns: ['id'], rowCount: 3, rows: [{ id: '1' }, { id: '2' }, { id: '3' }] },
      meta: undefined,
    });
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({ sql: 'SELECT id FROM df_SMALL' });
    await dataframeQueryTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeUndefined();
    expect(enrichment.truncated).toBeUndefined();
  });

  it('register_as rejects names not matching df_XXXXX_XXXXX pattern (#53)', () => {
    // The Zod schema enforces the pattern at parse time — arbitrary names should never
    // reach DuckDB. register_as has never worked before (#53), so tightening breaks no one.
    expect(() =>
      dataframeQueryTool.input.parse({ sql: 'SELECT 1', register_as: 'aapl_big_years' }),
    ).toThrow();
    expect(() =>
      dataframeQueryTool.input.parse({ sql: 'SELECT 1', register_as: 'df_xxxxx_yyyyy' }),
    ).toThrow();
    expect(() =>
      dataframeQueryTool.input.parse({ sql: 'SELECT 1', register_as: 'df_ABCDE' }),
    ).toThrow();
    // Valid pattern passes
    expect(() =>
      dataframeQueryTool.input.parse({ sql: 'SELECT 1', register_as: 'df_ABCDE_12345' }),
    ).not.toThrow();
  });

  it('surfaces registered_as and expires_at when register_as is set (#28)', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: {
        columns: ['rev_b', 'ticker'],
        rowCount: 2,
        rows: [
          { rev_b: 383.285, ticker: 'AAPL' },
          { rev_b: 211.915, ticker: 'MSFT' },
        ],
        tableName: 'df_NEW01_NEW02',
      },
      meta: { tableName: 'df_NEW01_NEW02', expiresAt: '2026-05-18T00:00:00.000Z' },
    });
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({
      sql: 'SELECT CAST(value AS DOUBLE)/1e9 AS rev_b, ticker FROM df_A',
      register_as: 'df_NEW01_NEW02',
    });
    const result = await dataframeQueryTool.handler(input, ctx);

    expect(result.registered_as).toBe('df_NEW01_NEW02');
    expect(result.expires_at).toBe('2026-05-18T00:00:00.000Z');
  });

  it('formats results as a markdown table', async () => {
    const result = {
      columns: ['name', 'value'],
      row_count: 1,
      row_count_capped: false,
      rows: [{ name: 'Apple', value: '100' }],
    };
    const blocks = dataframeQueryTool.format!(result);

    expect(blocks).toHaveLength(1);
    expect(blockText(blocks)).toContain('| name | value |');
    expect(blockText(blocks)).toContain('Apple');
  });

  it('escapes pipes in string and serialized-object cells so the row keeps its columns', () => {
    const blocks = dataframeQueryTool.format!({
      columns: ['a', 'b'],
      row_count: 1,
      row_count_capped: false,
      rows: [{ a: 'x|y', b: { k: 'p|q' } }],
    });

    expect(blockText(blocks)).toContain('| x\\|y | {"k":"p\\|q"} |');
  });

  it('escapes backslashes before pipes, so a literal backslash survives rendering (#114)', () => {
    // Markdown consumes a backslash before ASCII punctuation as an escape, so an
    // unescaped `x\|y` renders as `x|y` and `a\*b` as `a*b`. Each literal
    // backslash before punctuation has to reach the text doubled, and the
    // punctuation itself escaped when it is syntax.
    const blocks = dataframeQueryTool.format!({
      columns: ['a', 'b', 'c'],
      row_count: 1,
      row_count_capped: false,
      rows: [{ a: 'x\\|y', b: 'a\\*b', c: { k: 'p\\|q' } }],
    });

    // `x\|y` → `x\\\|y`; `a\*b` → `a\\\*b`; the JSON text `{"k":"p\\|q"}` → `{"k":"p\\\\\|q"}`.
    expect(blockText(blocks)).toContain('| x\\\\\\|y | a\\\\\\*b | {"k":"p\\\\\\\\\\|q"} |');
  });

  it('keeps structuredContent raw while content[] carries the escaped cell (#114)', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: { columns: ['a', 'b'], rowCount: 1, rows: [{ a: 'x\\|y', b: 'a\\*b' }] },
      meta: undefined,
    });

    const result = await runToolContract(dataframeQueryTool, {
      sql: "SELECT 'x\\|y' AS a, 'a\\*b' AS b",
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ rows: [{ a: 'x\\|y', b: 'a\\*b' }] });
    expect(blockText(result.content)).toContain('| x\\\\\\|y | a\\\\\\*b |');
  });

  it('escapes the header row the same way as the cells (#114)', () => {
    // `c\d` stays as is: a backslash before a letter is no escape, so it reads back literally.
    const blocks = dataframeQueryTool.format!({
      columns: ['a|b', 'c\\d'],
      row_count: 1,
      row_count_capped: false,
      rows: [{ 'a|b': 1, 'c\\d': 2 }],
    });

    expect(blockText(blocks)).toContain('| a\\|b | c\\d |\n| --- | --- |\n| 1 | 2 |');
  });

  it('keeps a cell holding \\n, \\r\\n, or a lone \\r on one table row (#121)', () => {
    // Each is a CommonMark line ending, which would end the row mid-cell.
    const blocks = dataframeQueryTool.format!({
      columns: ['lf', 'crlf', 'cr', 'b'],
      row_count: 1,
      row_count_capped: false,
      rows: [{ lf: 'line1\nline2', crlf: 'a\r\nb', cr: 'c\rd', b: 'x' }],
    });

    const lines = blockText(blocks).split('\n');
    expect(lines.slice(-3)).toEqual([
      '| lf | crlf | cr | b |',
      '| --- | --- | --- | --- |',
      '| line1<br>line2 | a<br>b | c<br>d | x |',
    ]);
  });

  it('keeps a column name holding a line break on one header row (#121)', () => {
    const blocks = dataframeQueryTool.format!({
      columns: ['a\nb', 'c'],
      row_count: 1,
      row_count_capped: false,
      rows: [{ 'a\nb': 1, c: 'x|y\r\nz' }],
    });

    expect(blockText(blocks)).toContain('| a<br>b | c |\n| --- | --- |\n| 1 | x\\|y<br>z |');
  });

  it('keeps structuredContent raw while content[] carries the line break as <br> (#121)', async () => {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: { columns: ['a', 'b'], rowCount: 1, rows: [{ a: 'line1\nline2', b: 'x' }] },
      meta: undefined,
    });

    const result = await runToolContract(dataframeQueryTool, {
      sql: "SELECT 'line1' || chr(10) || 'line2' AS a, 'x' AS b",
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ rows: [{ a: 'line1\nline2', b: 'x' }] });
    expect(blockText(result.content)).toContain('| a | b |\n| --- | --- |\n| line1<br>line2 | x |');
  });

  it('reads every header and cell of the table back as its value under a CommonMark parse (#221)', async () => {
    // Each kind of inline syntax, plus the shapes the escaper writes for edge whitespace and a line-start marker.
    const values = [
      'a *b* c',
      'a_b_ _c_',
      'x `code` y',
      '<b>x</b>',
      '[x](y)',
      'AT&amp;T',
      'x|y',
      'US BANCORP \\DE\\',
      'x\\|y',
      'crlf\r\n- item',
      'lf\n  # padded ',
    ];
    await expectTableReadsBack(
      ['value', 'a*b*'],
      values.map((value) => [value, value]),
    );
  });

  it('reads back a cell holding a long whitespace run before a block marker as its value', async () => {
    // A run mid-line stays literal, and a marker after it is mid-line text, never a block opener;
    // the escaper's own read-back cases are in tests/mcp-server/tools/markdown-escaping.test.ts.
    const run = ' '.repeat(40);
    const text = await expectTableReadsBack(
      ['v', 'w'],
      [
        [`a${run}# b`, 'x'],
        [`line\nb${run}> c`, 'y'],
      ],
    );

    expect(text).toContain(`| a${run}# b | x |`);
    expect(text).toContain(`| line<br>b${run}> c | y |`);
  });

  it('formats empty results with no-rows message', () => {
    const result = { columns: ['id'], row_count: 0, row_count_capped: false, rows: [] };
    const blocks = dataframeQueryTool.format!(result);

    expect(blockText(blocks)).toContain('No rows');
  });

  it('renders a value a row holds under a key columns does not name, so content[] carries every value structuredContent does', async () => {
    // `rows` does not tie a row's keys to `columns`; the key first appears on the second row.
    const rows = [{ a: 1 }, { a: 2, b: 'later|row' }, { a: 3 }];
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockResolvedValue({
      result: { columns: ['a'], rowCount: 3, rows },
      meta: undefined,
    });

    const result = await runToolContract(dataframeQueryTool, {
      sql: 'SELECT * FROM df_ABCDE_FGHIJ',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ columns: ['a'], row_count: 3, rows });
    expect(blockText(result.content)).toContain(
      '| a | b |\n| --- | --- |\n| 1 |  |\n| 2 | later\\|row |\n| 3 |  |',
    );
  });
});

// preview and row_limit above 10000 are served at 10000 while EDGAR_CLAMP_OVERSIZED_LIMITS
// is on; the mechanism itself is tabled in tests/mcp-server/tools/limit-clamp.test.ts (#197).
describe('preview and row_limit above the 10000 cap (#197)', () => {
  /** A canvas that holds 12,000 rows and honors rowLimit and preview as the provider does. */
  function canvasOf(total: number) {
    const all = Array.from({ length: total }, (_, i) => ({ id: String(i) }));
    mockBridge.query.mockImplementation(
      async (_ctx: unknown, _sql: string, options: { rowLimit: number; preview?: number }) => {
        const capped = all.slice(0, options.rowLimit);
        return {
          result: {
            columns: ['id'],
            rowCount: capped.length,
            rows: options.preview === undefined ? capped : capped.slice(0, options.preview),
            truncated: all.length > options.rowLimit,
          },
          meta: undefined,
        };
      },
    );
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
  }

  const sql = 'SELECT * FROM df_BIG';

  it.each([
    ['row_limit', { row_limit: 10_000 }, { row_limit: 10_001 }],
    ['preview', { row_limit: 10_000, preview: 10_000 }, { row_limit: 10_000, preview: 10_001 }],
  ])('answers %s 10001 exactly as 10000, canvas call included', async (_field, atCap, overCap) => {
    canvasOf(12_000);
    const atCapResult = await runToolContract(dataframeQueryTool, { sql, ...atCap });
    const overCapResult = await runToolContract(dataframeQueryTool, { sql, ...overCap });

    expect(mockBridge.query).toHaveBeenCalledTimes(2);
    expect(mockBridge.query.mock.calls[1]?.[2]).toEqual(mockBridge.query.mock.calls[0]?.[2]);
    expect(mockBridge.query.mock.calls[1]?.[2]).toMatchObject({ rowLimit: 10_000 });
    expect(overCapResult).toEqual(atCapResult);
    expect(overCapResult.structuredContent).toMatchObject({ cap: 10_000, shown: 10_000 });
    expect(String((overCapResult.structuredContent as { notice?: string }).notice)).toContain(
      'more than row_limit (10000)',
    );
  });

  it('advertises 100000 as both maxima with the switch on and 10000 with it off, which rejects 10001', async () => {
    const properties = (clampOversizedLimits: boolean) => {
      const def = buildToolDefinitions({ dropEnabled: false, clampOversizedLimits }).find(
        (d) => d.name === 'secedgar_dataframe_query',
      );
      return (z.toJSONSchema(def!.input, { io: 'input' }) as any).properties;
    };
    expect(properties(true).row_limit.maximum).toBe(100_000);
    expect(properties(true).preview.maximum).toBe(100_000);
    expect(properties(false).row_limit.maximum).toBe(10_000);
    expect(properties(false).preview.maximum).toBe(10_000);

    canvasOf(12_000);
    const off = createDataframeQueryTool({ clampOversizedLimits: false });
    for (const overCap of [{ row_limit: 10_001 }, { preview: 10_001 }]) {
      const rejected = await runToolContract(off, { sql, ...overCap });
      expect(wireError(rejected).code).toBe(JsonRpcErrorCode.InvalidParams);
    }
    expect(mockBridge.query).not.toHaveBeenCalled();
  });
});

/**
 * The truncation notice in every case the handler reaches (#252), on both
 * surfaces. The fake answers as the canvas provider does: `preview` defaults to
 * `rowLimit`; without `registerAs` the query stops at `rowLimit` and reports
 * `truncated` past it; with `registerAs` every row is materialized, `rowCount` is
 * the table's COUNT(*), and `truncated` is never set.
 */
describe('truncation notice per case (#252)', () => {
  const sql = 'SELECT id FROM df_ABCDE_FGHIJ';
  const name = 'df_FRM25_ALLRW';

  function canvasHolding(total: number) {
    vi.mocked(getCanvasBridge).mockReturnValue(mockBridge as any);
    mockBridge.query.mockImplementation(
      async (
        _ctx: unknown,
        _sql: string,
        options: { rowLimit: number; preview?: number; registerAs?: string },
      ) => {
        const all = Array.from({ length: total }, (_, i) => ({ id: String(i) }));
        const preview = options.preview ?? options.rowLimit;
        if (options.registerAs !== undefined) {
          return {
            result: {
              columns: ['id'],
              rowCount: total,
              rows: all.slice(0, preview),
              tableName: options.registerAs,
            },
            meta: { tableName: options.registerAs, expiresAt: '2026-11-19T00:00:00.000Z' },
          };
        }
        const fetched = all.slice(0, options.rowLimit);
        return {
          result: {
            columns: ['id'],
            rowCount: fetched.length,
            rows: fetched.slice(0, preview),
            ...(total > options.rowLimit && { truncated: true }),
          },
          meta: undefined,
        };
      },
    );
  }

  it.each([
    {
      case: 'B — preview below an exact count, no register_as',
      total: 50,
      input: { preview: 10 },
      notice:
        'Showing 10 of 50 rows. Use register_as to persist the full result, or raise preview.',
      shown: 10,
      cap: 10,
    },
    {
      case: 'C — row_limit below its maximum capped the query (unchanged)',
      total: 3578,
      input: { row_limit: 100 },
      notice:
        'Showing 100 rows. The query matched more than row_limit (100), so row_count is that cap and the full size is not in this response. Use register_as to materialize the whole result — its row_count is then exact — or raise row_limit (max 10000).',
      shown: 100,
      cap: 100,
    },
    {
      case: 'C′ — row_limit at its maximum capped the query',
      total: 10_001,
      input: { row_limit: 10_000 },
      notice:
        'Showing 10000 rows. The query matched more than row_limit (10000), so row_count is that cap and the full size is not in this response. Use register_as to materialize the whole result — its row_count is then exact.',
      shown: 10_000,
      cap: 10_000,
    },
    {
      case: 'C′ — row_limit above its maximum, served at it',
      total: 10_001,
      input: { row_limit: 50_000 },
      notice:
        'Showing 10000 rows. The query matched more than row_limit (10000), so row_count is that cap and the full size is not in this response. Use register_as to materialize the whole result — its row_count is then exact.',
      shown: 10_000,
      cap: 10_000,
    },
    {
      case: 'D — row_limit below its maximum capped, preview cut further (unchanged)',
      total: 3578,
      input: { row_limit: 100, preview: 10 },
      notice:
        'Showing 10 rows. The query matched more than row_limit (100), so row_count is that cap and the full size is not in this response. Use register_as to materialize the whole result — its row_count is then exact — or raise preview, and raise row_limit (max 10000) to fetch past the query cap.',
      shown: 10,
      cap: 10,
    },
    {
      case: 'D′ — row_limit at its maximum capped, preview cut further',
      total: 10_001,
      input: { row_limit: 10_000, preview: 5 },
      notice:
        'Showing 5 rows. The query matched more than row_limit (10000), so row_count is that cap and the full size is not in this response. Use register_as to materialize the whole result — its row_count is then exact — or raise preview.',
      shown: 5,
      cap: 5,
    },
    {
      case: 'E — register_as with preview 0',
      total: 3578,
      input: { register_as: name, preview: 0 },
      notice:
        'Showing 0 of 3578 rows. The full result is registered as df_FRM25_ALLRW — query it with secedgar_dataframe_query.',
      shown: 0,
      cap: 0,
    },
    {
      case: 'F — register_as, preview omitted, row_limit standing in for it',
      total: 3578,
      input: { register_as: name, row_limit: 100 },
      notice:
        'Showing 100 of 3578 rows. The full result is registered as df_FRM25_ALLRW — query it with secedgar_dataframe_query.',
      shown: 100,
      cap: 100,
    },
    {
      case: 'F — register_as, row_limit at its maximum',
      total: 10_001,
      input: { register_as: name, row_limit: 10_000 },
      notice:
        'Showing 10000 of 10001 rows. The full result is registered as df_FRM25_ALLRW — query it with secedgar_dataframe_query.',
      shown: 10_000,
      cap: 10_000,
    },
    {
      case: 'F′ — register_as, preview below row_limit',
      total: 3578,
      input: { register_as: name, row_limit: 100, preview: 10 },
      notice:
        'Showing 10 of 3578 rows. The full result is registered as df_FRM25_ALLRW — query it with secedgar_dataframe_query.',
      shown: 10,
      cap: 10,
    },
    {
      case: 'register_as, preview above row_limit, read as row_limit',
      total: 3578,
      input: { register_as: name, row_limit: 100, preview: 500 },
      notice:
        'Showing 100 of 3578 rows. The full result is registered as df_FRM25_ALLRW — query it with secedgar_dataframe_query.',
      shown: 100,
      cap: 100,
    },
    {
      case: 'preview above the default row_limit, read as row_limit',
      total: 3578,
      input: { preview: 2000 },
      notice:
        'Showing 1000 rows. The query matched more than row_limit (1000), so row_count is that cap and the full size is not in this response. Use register_as to materialize the whole result — its row_count is then exact — or raise row_limit (max 10000).',
      shown: 1000,
      cap: 1000,
    },
  ])('$case', async ({ total, input, notice, shown, cap }) => {
    canvasHolding(total);

    const result = await runToolContract(dataframeQueryTool, { sql, ...input });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ notice, truncated: true, shown, cap });
    expect(allText(result)).toContain(`> ${notice}`);
  });

  it.each([
    { case: 'A — every row inline, no register_as', total: 5, input: {} },
    { case: 'G — every row inline, register_as', total: 5, input: { register_as: name } },
    { case: 'preview above row_limit with every row inline', total: 50, input: { preview: 2000 } },
  ])('$case: no notice', async ({ total, input }) => {
    canvasHolding(total);

    const result = await runToolContract(dataframeQueryTool, { sql, ...input });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.rows).toHaveLength(total);
    expect(structured).not.toHaveProperty('notice');
    expect(structured).not.toHaveProperty('truncated');
    expect(allText(result)).not.toContain('> ');
  });

  it.each([
    { case: 'without register_as', input: {} },
    { case: 'with register_as', input: { register_as: name, preview: 0 } },
  ])('keeps the zero-row notice $case', async ({ input }) => {
    canvasHolding(0);
    const notice =
      'Query returned 0 rows. Check the WHERE conditions against the column values; secedgar_dataframe_describe on the df_<id> name shows the columns.';

    const result = await runToolContract(dataframeQueryTool, { sql, ...input });

    expect(result.structuredContent).toMatchObject({ notice });
    expect(result.structuredContent).not.toHaveProperty('truncated');
    expect(allText(result)).toContain(`> ${notice}`);
  });

  it('hands the canvas a preview no larger than row_limit', async () => {
    canvasHolding(3578);

    await runToolContract(dataframeQueryTool, { sql, preview: 2000 });
    await runToolContract(dataframeQueryTool, { sql, preview: 500, row_limit: 100 });

    expect(mockBridge.query.mock.calls.map((call) => call[2])).toMatchObject([
      { preview: 1000, rowLimit: 1000 },
      { preview: 100, rowLimit: 100 },
    ]);
  });
});

/**
 * The cases above on the framework's real `DataCanvas` and DuckDB provider, with
 * production's default row limit: the canvas refuses a `preview` above `rowLimit`
 * (`invalid_query_bounds`), and a `registerAs` table holds the whole result
 * whatever `row_limit` is, which the registered notice states as its size (#252).
 */
describe('on the real DuckDB canvas (#252)', () => {
  let exportRoot: string;
  let canvas: DataCanvas;
  let bridge: CanvasBridge;

  beforeAll(() => {
    process.env.EDGAR_USER_AGENT ??= 'test test@example.com';
  });

  beforeEach(() => {
    exportRoot = mkdtempSync(join(tmpdir(), 'secedgar-query-'));
    const provider = new DuckdbProvider({
      memoryLimitMb: 256,
      exportRootPath: exportRoot,
      defaultRowLimit: 10_000,
      schemaSniffRows: 100,
    });
    canvas = new DataCanvas(
      provider,
      new CanvasRegistry(provider, {
        ttlMs: 60_000,
        absoluteCapMs: 600_000,
        maxCanvasesPerTenant: 100,
        sweeperIntervalMs: 0,
      }),
    );
    bridge = new CanvasBridge(canvas, { listingEnabled: true });
    vi.mocked(getCanvasBridge).mockReturnValue(bridge);
  });

  afterEach(async () => {
    await canvas.shutdown(createMockContext());
    rmSync(exportRoot, { recursive: true, force: true });
  });

  const rows3578 = 'SELECT range AS n FROM range(3578)';

  it('serves a preview above row_limit at row_limit instead of failing', async () => {
    const result = await runToolContract(dataframeQueryTool, { sql: rows3578, preview: 2000 });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.rows).toHaveLength(1000);
    expect(structured).toMatchObject({
      row_count: 1000,
      row_count_capped: true,
      truncated: true,
      shown: 1000,
      cap: 1000,
      notice:
        'Showing 1000 rows. The query matched more than row_limit (1000), so row_count is that cap and the full size is not in this response. Use register_as to materialize the whole result — its row_count is then exact — or raise row_limit (max 10000).',
    });
  });

  it('serves a preview above row_limit at row_limit when every row fits', async () => {
    const result = await runToolContract(dataframeQueryTool, {
      sql: 'SELECT range AS n FROM range(50)',
      preview: 2000,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.rows).toHaveLength(50);
    expect(structured).toMatchObject({ row_count: 50, row_count_capped: false });
    expect(structured).not.toHaveProperty('notice');
  });

  it.each([
    {
      input: { preview: 0 },
      shown: 0,
      notice:
        'Showing 0 of 3578 rows. The full result is registered as df_REGIS_PRV00 — query it with secedgar_dataframe_query.',
      table: 'df_REGIS_PRV00',
    },
    {
      input: { row_limit: 100 },
      shown: 100,
      notice:
        'Showing 100 of 3578 rows. The full result is registered as df_REGIS_LIM01 — query it with secedgar_dataframe_query.',
      table: 'df_REGIS_LIM01',
    },
    {
      input: { row_limit: 100, preview: 500 },
      shown: 100,
      notice:
        'Showing 100 of 3578 rows. The full result is registered as df_REGIS_PRVHI — query it with secedgar_dataframe_query.',
      table: 'df_REGIS_PRVHI',
    },
  ])(
    'registers all 3578 rows under $input and states that size',
    async ({ input, shown, notice, table }) => {
      const ctx = createMockContext({ errors: dataframeQueryTool.errors });

      const output = await dataframeQueryTool.handler(
        dataframeQueryTool.input.parse({ sql: rows3578, register_as: table, ...input }),
        ctx,
      );

      expect(output.rows).toHaveLength(shown);
      expect(output.row_count).toBe(3578);
      expect(output.row_count_capped).toBe(false);
      expect(getEnrichment(ctx).notice).toBe(notice);
      const { result } = await bridge.query(ctx, `SELECT COUNT(*) AS n FROM ${table}`);
      expect(Number(result.rows[0]?.n)).toBe(3578);
    },
  );

  it('advertises row_count as every row of a register_as table, the count the case above observes', () => {
    const { properties } = z.toJSONSchema(dataframeQueryTool.output) as {
      properties: Record<string, { description?: string }>;
    };

    const description = properties.row_count?.description;
    expect(description).toContain('with `register_as`, every row of the registered table');
    expect(description).toContain('when `preview` or `row_limit` returned fewer');
  });

  it('names no row_limit lever when row_limit 10000 capped the query', async () => {
    const result = await runToolContract(dataframeQueryTool, {
      sql: 'SELECT range AS n FROM range(10001)',
      row_limit: 10_000,
      preview: 5,
    });

    expect(result.structuredContent).toMatchObject({
      row_count: 10_000,
      row_count_capped: true,
      shown: 5,
      cap: 5,
      notice:
        'Showing 5 rows. The query matched more than row_limit (10000), so row_count is that cap and the full size is not in this response. Use register_as to materialize the whole result — its row_count is then exact — or raise preview.',
    });
  });

  it('renders the table in projection order, an integer-like column name included, each cell under its own column', async () => {
    // A JS object lists integer-like keys first, so a row's own key order is not the projection order.
    const result = await runToolContract(dataframeQueryTool, {
      sql: `SELECT 'Apple' AS name, 11 AS "2024", 22 AS "2023" FROM range(1)`,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      columns: ['name', '2024', '2023'],
      rows: [{ name: 'Apple', '2024': 11, '2023': 22 }],
    });
    expect(blockText(result.content)).toContain(
      '| name | 2024 | 2023 |\n| --- | --- | --- |\n| Apple | 11 | 22 |',
    );
  });

  /**
   * The framework throws each refusal with a hint written for any server, and the
   * `recovery` this tool declares replaces it at the tool boundary, so the caller reads
   * this server's tool names and `df_<id>` handles.
   */
  it.each([
    {
      shape: 'a table the canvas does not hold',
      sql: 'SELECT * FROM df_ZZZZZ_ZZZZZ',
      reason: 'missing_table',
      hint: 'secedgar_dataframe_describe without a name lists the active dataframes, except over HTTP with auth none',
    },
    {
      shape: 'a system catalog',
      sql: 'SELECT * FROM information_schema.tables',
      reason: 'system_catalog_access',
      hint: 'Query only the df_<id> tables, by the name the producing tool returned',
    },
    {
      shape: 'an alias spelled like a metadata view',
      sql: 'SELECT 1 AS pg_class',
      reason: 'system_catalog_access',
      hint: 'is refused too, so rename it.',
    },
    {
      shape: 'a file named as a table',
      sql: "SELECT * FROM 'data.csv'",
      reason: 'sql_read_only',
      hint: 'Query only the df_<id> tables, by the name the producing tool returned',
    },
    {
      shape: 'a file-reading function',
      sql: "SELECT * FROM read_csv('data.csv')",
      reason: 'denied_function',
      hint: 'query only the df_<id> tables the data tools returned',
    },
    {
      shape: 'an unknown column',
      sql: 'SELECT nope FROM range(1)',
      reason: 'invalid_sql',
      hint: 'secedgar_dataframe_describe on the df_<id> name lists its columns',
    },
    {
      shape: 'a write',
      sql: 'DROP TABLE df_ZZZZZ_ZZZZZ',
      reason: 'non_select_statement',
      hint: 'Rewrite as one read-only SELECT over the df_<id> tables',
    },
    {
      shape: 'two statements',
      sql: 'SELECT 1; SELECT 2',
      reason: 'multi_statement',
      hint: 'split multi-statement SQL into separate calls',
    },
    {
      shape: 'range() over a column',
      sql: 'SELECT * FROM (SELECT 3 AS n) t, range(t.n)',
      reason: 'plan_operator_not_allowed',
      hint: 'range() or generate_series() over constant arguments are supported',
    },
    {
      shape: 'a result past the canvas memory limit',
      sql: "SELECT length(string_agg(repeat('x', 1000000), '')) AS n FROM range(2000)",
      reason: 'query_out_of_memory',
      hint: 'aggregate in stages through register_as',
    },
  ])(
    'answers $shape as $reason with this tool’s own hint, on both surfaces',
    async ({ sql, reason, hint }) => {
      const result = await runToolContract(dataframeQueryTool, { sql });

      const error = wireError(result);
      expect(error.data.reason).toBe(reason);
      expect(error.data).not.toHaveProperty('statementType');
      const sent = String(bag(error.data.recovery).hint);
      expect(sent).toContain(hint);
      expect(sent).not.toContain("this server's");
      expect(readCommonMark(blockText(result.content))).toContain(sent);
    },
  );

  it('answers a register_as name in use as register_as_clash with this tool’s own hint (#60)', async () => {
    // Each contract run has a `ctx.state` of its own, and so a canvas of its own; one caller has one.
    const caller = createMockContext();
    vi.mocked(getCanvasBridge).mockReturnValue({
      query: (_ctx, sql, options) => bridge.query(caller, sql, options),
    } as Partial<CanvasBridge> as CanvasBridge);
    const input = { sql: 'SELECT 1 AS x', register_as: 'df_TAKEN_00001' };
    expect((await runToolContract(dataframeQueryTool, input)).isError).toBeFalsy();

    const error = wireError(await runToolContract(dataframeQueryTool, input));
    expect(error.data).toMatchObject({
      reason: 'register_as_clash',
      tableName: 'df_TAKEN_00001',
      recovery: { hint: expect.stringContaining('secedgar_dataframe_drop (when enabled)') },
    });
  });

  // A hint the engine's own error picked says more than a declared sentence, so it stays.
  it.each([
    ['a syntax error', 'SELECT 1 FORM t', 'invalid_sql', 'Fix the SQL syntax the message names'],
    ['an unknown function', 'SELECT nosuchfn(1)', 'invalid_sql', 'Correct the function, type,'],
    ['text in arithmetic', "SELECT 'a' + 1 AS x", 'invalid_sql', 'TRY_CAST(column AS DOUBLE)'],
    [
      'a PIVOT that lists no values',
      'PIVOT (SELECT 1 AS a, 2 AS b) ON a USING sum(b)',
      'non_select_statement',
      'ON column IN (value, ...)',
    ],
  ])('keeps the hint written for %s', async (_shape, sql, reason, hint) => {
    const error = wireError(await runToolContract(dataframeQueryTool, { sql }));

    expect(error.data.reason).toBe(reason);
    expect(String(bag(error.data.recovery).hint)).toContain(hint);
  });

  it('renders each value of a duplicated column name under the key its row holds it by', async () => {
    const result = await runToolContract(dataframeQueryTool, {
      sql: 'SELECT 1 AS a, 2 AS b, 3 AS a FROM range(1)',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.columns).toEqual(['a', 'b', 'a:1']);
    expect(structured.rows).toEqual([{ a: 1, b: 2, 'a:1': 3 }]);
    expect(blockText(result.content)).toContain(
      '| a | b | a:1 |\n| --- | --- | --- |\n| 1 | 2 | 3 |',
    );
  });

  it('keeps projection order when a name repeats before another column', async () => {
    // The k-th repeat of `a` sits where it was projected, not after the columns named once.
    const result = await runToolContract(dataframeQueryTool, {
      sql: 'SELECT 1 AS a, 2 AS a, 3 AS b, 4 AS a FROM range(1)',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.columns).toEqual(['a', 'a:1', 'b', 'a:2']);
    expect(structured.rows).toEqual([{ a: 1, 'a:1': 2, b: 3, 'a:2': 4 }]);
    expect(blockText(result.content)).toContain(
      '| a | a:1 | b | a:2 |\n| --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 |',
    );
  });

  it('prints one column for a key a repeat and an alias share', async () => {
    // The row keeps the later value under `a:1`; a second column for it would be empty.
    const result = await runToolContract(dataframeQueryTool, {
      sql: 'SELECT 1 AS a, 2 AS a, 3 AS "a:1" FROM range(1)',
    });

    expect(bag(result.structuredContent).rows).toEqual([{ a: 1, 'a:1': 3 }]);
    expect(blockText(result.content)).toContain('| a | a:1 |\n| --- | --- |\n| 1 | 3 |');
  });
});
