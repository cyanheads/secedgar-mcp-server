/**
 * @fileoverview Tests for the canvas bridge against a stubbed DataCanvas —
 * schema derivation forcing all-nullable, the accessor and its listing switch,
 * idempotent drop semantics, and the rewraps of framework errors. The real
 * engine's behavior is pinned in `canvas-bridge.duckdb.test.ts`.
 * @module tests/services/canvas-bridge/canvas-bridge
 */

import { inferSchemaFromRows } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CanvasBridge,
  getCanvasBridge,
  initCanvasBridge,
} from '@/services/canvas-bridge/canvas-bridge.js';

const ORIGINAL_ENV = process.env;
const STDIO = { mcpTransportType: 'stdio', mcpAuthMode: 'none' } as const;

beforeEach(() => {
  vi.resetModules();
  process.env = { ...ORIGINAL_ENV, EDGAR_USER_AGENT: 'test test@example.com' };
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
  initCanvasBridge(undefined, STDIO);
});

// Since mcp-ts-core 0.10.4, inferSchemaFromRows always emits nullable: true —
// the bridge's deriveAllNullableSchema wrapper was removed. These tests verify
// the framework guarantee the bridge relies on.
describe('inferSchemaFromRows — always-nullable guarantee (mcp-ts-core ≥0.10.4)', () => {
  it('marks every inferred column nullable, including dense ones', () => {
    const rows = [
      { cik: '0000320193', name: 'Apple', value: 1 },
      { cik: '0000789019', name: 'Microsoft', value: 2 },
    ];
    const schema = inferSchemaFromRows(rows);
    expect(schema).toHaveLength(3);
    for (const col of schema) {
      expect(col.nullable).toBe(true);
    }
  });

  it('preserves the inferred column types', () => {
    const rows = [
      { cik: '0000320193', value: 383285000000, ratio: 0.25, flag: true },
      { cik: '0000789019', value: 211915000000, ratio: 0.31, flag: false },
    ];
    const schema = inferSchemaFromRows(rows);
    const byName = Object.fromEntries(schema.map((c) => [c.name, c]));
    expect(byName.cik?.type).toBe('VARCHAR');
    expect(byName.value?.type).toBe('BIGINT');
    expect(byName.ratio?.type).toBe('DOUBLE');
    expect(byName.flag?.type).toBe('BOOLEAN');
  });

  it('marks columns nullable even when all sampled rows are non-null', () => {
    const rows = [
      { cik: '0000320193', loc: 'CA' },
      { cik: '0000789019', loc: 'WA' },
    ];
    const schema = inferSchemaFromRows(rows);
    const loc = schema.find((c) => c.name === 'loc');
    expect(loc?.nullable).toBe(true);
  });
});

describe('init/accessor', () => {
  it('returns undefined before init', () => {
    initCanvasBridge(undefined, STDIO);
    expect(getCanvasBridge()).toBeUndefined();
  });

  it('returns a bridge when canvas is provided', () => {
    const fakeCanvas = {} as Parameters<typeof initCanvasBridge>[0];
    initCanvasBridge(fakeCanvas, STDIO);
    expect(getCanvasBridge()).toBeDefined();
  });

  it.each([
    ['http', 'none', false],
    ['http', 'jwt', true],
    ['http', 'oauth', true],
    ['stdio', 'none', true],
    ['stdio', 'jwt', true],
  ] as const)(
    'over %s with auth %s, lists dataframes: %s (#242)',
    (mcpTransportType, mcpAuthMode, listingEnabled) => {
      const fakeCanvas = {} as Parameters<typeof initCanvasBridge>[0];
      initCanvasBridge(fakeCanvas, { mcpTransportType, mcpAuthMode });
      expect(getCanvasBridge()?.listingEnabled).toBe(listingEnabled);
    },
  );
});

describe('CanvasBridge.registerDataframe', () => {
  it('returns undefined and skips canvas work when rows is empty', async () => {
    const acquireShared = vi.fn();
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    const result = await bridge.registerDataframe(ctx, {
      rows: [],
      sourceTool: 'secedgar_fetch_frames',
      queryParams: { concept: 'revenue', period: 'CY2023' },
    });

    expect(result).toBeUndefined();
    expect(acquireShared).not.toHaveBeenCalled();
  });

  it('returns undefined and logs warning when canvas acquire fails (best-effort)', async () => {
    const acquireShared = vi.fn().mockRejectedValue(new Error('canvas down'));
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });
    const warningSpy = vi.spyOn(ctx.log, 'warning');

    const result = await bridge.registerDataframe(ctx, {
      rows: [{ x: 1 }],
      sourceTool: 'secedgar_fetch_frames',
      queryParams: {},
    });

    expect(result).toBeUndefined();
    expect(warningSpy).toHaveBeenCalled();
  });

  it('mints df_XXXXX_XXXXX-shaped table names', async () => {
    const registerTable = vi
      .fn()
      .mockImplementation((name: string) =>
        Promise.resolve({ tableName: name, rowCount: 2, columns: ['x'] }),
      );
    const instance = {
      canvasId: 'cid_test',
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      registerTable,
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    const result = await bridge.registerDataframe(ctx, {
      rows: [{ x: 1 }, { x: 2 }],
      sourceTool: 'secedgar_fetch_frames',
      queryParams: { concept: 'revenue' },
    });

    expect(result?.tableName).toMatch(/^df_[A-Z0-9]{5}_[A-Z0-9]{5}$/);
    expect(result?.tableName).toHaveLength(14);
  });

  /** A bridge whose canvas reads every row at once, and what it was handed. */
  function readingBridge() {
    const read: { rows: unknown[]; schema: unknown; turns: number } = {
      rows: [],
      schema: undefined,
      turns: 0,
    };
    const instance = {
      canvasId: 'cid_test',
      async registerTable(
        name: string,
        rows: AsyncIterable<unknown>,
        { schema }: { schema: unknown },
      ) {
        let reading = true;
        const countTurn = () => {
          if (!reading) return;
          read.turns++;
          setImmediate(countTurn);
        };
        setImmediate(countTurn);
        for await (const row of rows) read.rows.push(row);
        reading = false;
        read.schema = schema;
        return { tableName: name, rowCount: read.rows.length, columns: ['x'] };
      },
    };
    const canvas = {
      acquireShared: vi.fn().mockResolvedValue(instance),
    } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    return { bridge: new CanvasBridge(canvas, { listingEnabled: true }), read };
  }

  it('lets other calls run while a long table is written, every row in order', async () => {
    const { bridge, read } = readingBridge();
    const rows = Array.from({ length: 5_000 }, (_, x) => ({ x }));

    const result = await bridge.registerDataframe(createMockContext({ tenantId: 'test-tenant' }), {
      rows,
      sourceTool: 'secedgar_screen_insider_trades',
      queryParams: {},
    });

    expect(result?.rowCount).toBe(5_000);
    expect(read.rows).toEqual(rows);
    expect(read.turns).toBeGreaterThanOrEqual(4);
  });

  it('takes declared columns as they are, whatever the rows would be read as', async () => {
    const { bridge, read } = readingBridge();
    const schema = [
      { name: 'cik', type: 'VARCHAR' as const },
      { name: 'shares', type: 'DOUBLE' as const },
    ];

    const result = await bridge.registerDataframe(createMockContext({ tenantId: 'test-tenant' }), {
      rows: [{ cik: '0000320193', shares: 5 }],
      schema,
      sourceTool: 'secedgar_screen_insider_trades',
      queryParams: {},
    });

    expect(read.schema).toEqual(schema);
    expect(result?.columnSchema).toEqual(schema);
  });
});

describe('CanvasBridge.drop', () => {
  it('is idempotent — returns false when nothing matched', async () => {
    const instance = {
      canvasId: 'cid_test',
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      drop: vi.fn().mockResolvedValue(false),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    const dropped = await bridge.drop(ctx, 'df_NOTHI_NGHER');
    expect(dropped).toBe(false);
    expect(instance.drop).toHaveBeenCalledWith('df_NOTHI_NGHER');
  });
});

describe('CanvasBridge.query error classification (#47)', () => {
  /** The `missing_table` the framework's gate throws, the engine's message on its cause. */
  async function engineMissingTable(tableName: string) {
    const { McpError } = await import('@cyanheads/mcp-ts-core/errors');
    return new McpError(
      JsonRpcErrorCode.NotFound,
      `Canvas table "${tableName}" does not exist. The table may have expired, been dropped, or the name may be mistyped.`,
      {
        reason: 'missing_table',
        tableName,
        recovery: {
          hint: 'Re-run the tool that produced this table to stage it again, or check the name against the one that tool returned.',
        },
      },
      {
        cause: new Error(
          `Catalog Error: Table with name ${tableName} does not exist!\nDid you mean "df_AAAAA_BBBBB"?`,
        ),
      },
    );
  }

  it('hands a query naming only unregistered handles to the canvas acquireShared resolves (#251)', async () => {
    const instance = {
      canvasId: 'cid_test',
      query: vi.fn().mockRejectedValue(await engineMissingTable('df_QQQQQ_QQQQQ')),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    await expect(bridge.query(ctx, 'SELECT * FROM df_QQQQQ_QQQQQ LIMIT 1')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'missing_table', tableName: 'df_QQQQQ_QQQQQ' },
    });
    expect(acquireShared).toHaveBeenCalledWith(ctx, {
      create: true,
      onReplace: expect.any(Function),
    });
    expect(instance.query).toHaveBeenCalledWith(
      'SELECT * FROM df_QQQQQ_QQQQQ LIMIT 1',
      expect.objectContaining({ denySystemCatalogs: true }),
    );
  });

  // The tool's contract supplies the hint for each at its boundary, so the error is not rebuilt.
  it.each([
    'missing_table',
    'register_as_clash',
    'system_catalog_access',
    'sql_read_only',
    'denied_function',
  ])('passes the framework’s %s error through as thrown', async (reason) => {
    const { McpError } = await import('@cyanheads/mcp-ts-core/errors');
    const thrown = new McpError(JsonRpcErrorCode.ValidationError, 'Refused.', {
      reason,
      recovery: { hint: 'The framework’s own.' },
    });
    const instance = { canvasId: 'cid_test', query: vi.fn().mockRejectedValue(thrown) };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });

    const err = await bridge.query(createMockContext(), 'SELECT 1').catch((e) => e);
    expect(err).toBe(thrown);
  });

  it('hands the SQL to the canvas as written, unregistered handles in a comment and a literal included (#251)', async () => {
    const instance = {
      canvasId: 'cid_test',
      query: vi.fn().mockResolvedValue({ columns: ['note'], rows: [], rowCount: 0 }),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });
    const sql =
      "SELECT note FROM df_AAAAA_BBBBB WHERE note = 'see df_OLDXX_OLDXX' -- superseded df_OLDYY_OLDYY";

    const { result } = await bridge.query(ctx, sql);
    expect(result.rowCount).toBe(0);
    expect(instance.query).toHaveBeenCalledExactlyOnceWith(sql, {
      denySystemCatalogs: true,
      signal: ctx.signal,
    });
  });

  it('unclassified DuckDB error → generic invalid_sql reason (#47)', async () => {
    const instance = {
      canvasId: 'cid_test',
      query: vi.fn().mockRejectedValue(new Error('Parser Error: syntax error at or near "SELEKT"')),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    await expect(bridge.query(ctx, 'SELEKT 1')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_sql' },
    });
  });

  // #74 — mcp-ts-core 0.13.22's gate refuses every non-SELECT before it is prepared,
  // with statementType 'UNKNOWN' and a hint of its own (a PIVOT without an IN list
  // gets one naming the list). The rewrap keeps message, reason, and hint, and drops
  // the statementType no caller reads. Which statements reach this refusal — a
  // WITH-led INSERT included — is pinned against the real gate in
  // canvas-bridge.duckdb.test.ts.
  it('non_select_statement → rewrapped without statementType, the gate’s hint kept (#74)', async () => {
    const { McpError } = await import('@cyanheads/mcp-ts-core/errors');
    const hint =
      'Rewrite as a single SELECT — this surface is read-only and cannot create, alter, or drop tables.';
    const gateErr = Object.assign(
      new McpError(JsonRpcErrorCode.ValidationError, 'Canvas query must be SELECT.'),
      {
        data: { reason: 'non_select_statement', statementType: 'UNKNOWN', recovery: { hint } },
      },
    );
    const instance = {
      canvasId: 'cid_test',
      query: vi.fn().mockRejectedValue(gateErr),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });
    await ctx.state.set('df-meta/df_AAAAA_BBBBB', {
      tableName: 'df_AAAAA_BBBBB',
      expiresAt: '2999-01-01T00:00:00.000Z',
    });

    const err = await bridge.query(ctx, 'DROP TABLE df_AAAAA_BBBBB').catch((e) => e);
    expect(err).not.toBe(gateErr); // rewrapped, not the same reference
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.message).toBe('Canvas query must be SELECT.');
    expect(err.data).toEqual({ reason: 'non_select_statement', recovery: { hint } });
  });

  /**
   * The gate's invalid_sql carries statementType 'UNKNOWN' as non_select_statement
   * does; the rewrap drops it the same way, the gate's error kept on cause for the log.
   * The `recovery` stays the gate's own object: the framework knows its default hints by
   * identity, and replaces only those with the one the tool declares.
   */
  it('invalid_sql → rewrapped without statementType, its message, detail, and recovery object kept (#251)', async () => {
    const { McpError } = await import('@cyanheads/mcp-ts-core/errors');
    const binderMessage = 'Binder Error: Referenced column "nope" not found in FROM clause!';
    const recovery = { hint: 'Correct the column or function the message names.' };
    const gateErr = new McpError(
      JsonRpcErrorCode.ValidationError,
      `Canvas query failed to prepare: ${binderMessage}`,
      { reason: 'invalid_sql', statementType: 'UNKNOWN', binderMessage, recovery },
    );
    const instance = { canvasId: 'cid_test', query: vi.fn().mockRejectedValue(gateErr) };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    const err = await bridge.query(ctx, 'SELECT nope FROM df_AAAAA_BBBBB').catch((e) => e);
    expect(err).not.toBe(gateErr);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.message).toBe(`Canvas query failed to prepare: ${binderMessage}`);
    expect(err.data).toEqual({ reason: 'invalid_sql', binderMessage, recovery });
    expect(err.data.recovery).toBe(recovery);
    expect(err.cause).toBe(gateErr);
  });

  it('invalid_sql with no hint → rewrapped with none, for the contract recovery to fill (#251)', async () => {
    const { McpError } = await import('@cyanheads/mcp-ts-core/errors');
    const binderMessage = 'Binder Error: Referenced column "nope" not found in FROM clause!';
    const gateErr = new McpError(
      JsonRpcErrorCode.ValidationError,
      `Canvas query failed to prepare: ${binderMessage}`,
      { reason: 'invalid_sql', statementType: 'UNKNOWN', binderMessage },
    );
    const instance = {
      canvasId: 'cid_test',
      query: vi.fn().mockRejectedValue(gateErr),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    const err = await bridge.query(ctx, 'SELECT nope FROM df_AAAAA_BBBBB').catch((e) => e);
    expect(err.data).toEqual({ reason: 'invalid_sql', binderMessage });
  });
});

describe('CanvasBridge.query with registerAs', () => {
  it("records the registered table's real DuckDB column types from a describe of that table alone (#28, #53)", async () => {
    // Since mcp-ts-core 0.13.4 describe({ tableName }) qualifies its filter, so the
    // bridge reads the one table instead of every table on the canvas (#53).
    const instance = {
      canvasId: 'cid_test',
      query: vi.fn().mockResolvedValue({
        columns: ['rev_b', 'ticker'],
        rowCount: 2,
        rows: [
          { rev_b: 383.285, ticker: 'AAPL' },
          { rev_b: 211.915, ticker: 'MSFT' },
        ],
        tableName: 'df_NEW01_NEW02',
      }),
      describe: vi.fn().mockResolvedValue([
        {
          name: 'df_NEW01_NEW02',
          kind: 'table',
          rowCount: 2,
          columns: [
            { name: 'rev_b', type: 'DOUBLE', nullable: true },
            { name: 'ticker', type: 'VARCHAR', nullable: true },
          ],
        },
      ]),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    const { meta } = await bridge.query(
      ctx,
      'SELECT CAST(value AS DOUBLE)/1e9 AS rev_b, ticker FROM df_A',
      { registerAs: 'df_NEW01_NEW02' },
    );

    expect(instance.describe).toHaveBeenCalledExactlyOnceWith({
      tableName: 'df_NEW01_NEW02',
      signal: ctx.signal,
    });
    const byName = Object.fromEntries((meta?.columnSchema ?? []).map((c) => [c.name, c]));
    expect(byName.rev_b?.type).toBe('DOUBLE');
    expect(byName.ticker?.type).toBe('VARCHAR');
    // Framework's inferSchemaFromRows always emits nullable: true since 0.10.4;
    // bridge reads DuckDB column types verbatim from describe() after registerAs.
    expect(meta?.columnSchema.every((c) => c.nullable)).toBe(true);
  });

  it('types a BIGINT column from describe even with zero result rows (#28)', async () => {
    // DuckDB serializes BIGINT as strings in query rows, and a 0-row result has
    // nothing to sniff — describe() is the authoritative source for both.
    const instance = {
      canvasId: 'cid_test',
      query: vi.fn().mockResolvedValue({
        columns: ['total_value', 'ticker'],
        rowCount: 0,
        rows: [],
        tableName: 'df_BIG01_BIG02',
      }),
      describe: vi.fn().mockResolvedValue([
        {
          name: 'df_BIG01_BIG02',
          kind: 'table',
          rowCount: 0,
          columns: [
            { name: 'total_value', type: 'BIGINT', nullable: true },
            { name: 'ticker', type: 'VARCHAR', nullable: true },
          ],
        },
      ]),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    const { meta } = await bridge.query(
      ctx,
      'SELECT SUM(value) AS total_value, ticker FROM df_A WHERE 1=0 GROUP BY ticker',
      { registerAs: 'df_BIG01_BIG02' },
    );

    const byName = Object.fromEntries((meta?.columnSchema ?? []).map((c) => [c.name, c]));
    expect(byName.total_value?.type).toBe('BIGINT');
    expect(byName.ticker?.type).toBe('VARCHAR');
  });

  it('falls back to VARCHAR when describe returns no entry for the table (#53)', async () => {
    // With no entry for the registered table, the bridge maps result.columns to
    // VARCHAR.
    const instance = {
      canvasId: 'cid_test',
      query: vi.fn().mockResolvedValue({
        columns: ['col_a', 'col_b'],
        rowCount: 1,
        rows: [{ col_a: 'x', col_b: 'y' }],
        tableName: 'df_NEWTB_LEONE',
      }),
      describe: vi.fn().mockResolvedValue([]),
    };
    const acquireShared = vi.fn().mockResolvedValue(instance);
    const canvas = { acquireShared } as unknown as ConstructorParameters<typeof CanvasBridge>[0];
    const bridge = new CanvasBridge(canvas, { listingEnabled: true });
    const ctx = createMockContext({ tenantId: 'test-tenant' });

    const { meta } = await bridge.query(ctx, 'SELECT col_a, col_b FROM df_A', {
      registerAs: 'df_NEWTB_LEONE',
    });

    // Falls back to VARCHAR for each column in result.columns
    const byName = Object.fromEntries((meta?.columnSchema ?? []).map((c) => [c.name, c]));
    expect(byName.col_a?.type).toBe('VARCHAR');
    expect(byName.col_b?.type).toBe('VARCHAR');
  });
});
