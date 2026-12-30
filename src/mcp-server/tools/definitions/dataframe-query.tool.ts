/**
 * @fileoverview Run a single-statement SELECT against the canvas dataframes
 * registered by SEC EDGAR data-returning tools. Layered SQL gate: framework
 * (single-statement → SELECT only → parse-tree check → plan-walk allowlist +
 * denied functions + system-catalog denial via `denySystemCatalogs`) so callers
 * cannot enumerate every df_<id> on the shared canvas.
 * @module mcp-server/tools/definitions/dataframe-query
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import {
  DATAFRAME_NAME_RE,
  getCanvasBridge,
  MISSING_TABLE_HINT,
} from '@/services/canvas-bridge/canvas-bridge.js';

/**
 * Encode text for one Markdown table cell so it reads back as itself (#221).
 * Each line is escaped (`escapeMarkdownInline`), which escapes every `|` and any
 * backslash before punctuation (#114), along with emphasis, code, links, raw
 * HTML, and entities. The lines join with `<br>`: `\n`, `\r\n`, and a lone
 * `\r` each end a CommonMark line, and so a table row, mid-cell (#121) —
 * `\r\n` is matched first so it yields one break, not two.
 */
function escapeTableCell(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map(escapeMarkdownInline)
    .join('<br>');
}

/**
 * The rendered table's columns, in projection order, then each key a row holds
 * that none of them names, in first-appearance order, so every row value lands in
 * `content[]` once. The canvas names the k-th repeat of a projection name `a:k`, as
 * the row's key does; an alias spelled `a:1` beside a repeat of `a` shares that key,
 * so `columns` lists it twice and it prints once. Rows are read by these names, not
 * their own key order, which lists integer-like keys (a `"2023"` column) first.
 */
function tableColumns(columns: readonly string[], rows: readonly Record<string, unknown>[]) {
  return [...new Set([...columns, ...rows.flatMap((row) => Object.keys(row))])];
}

/** Most rows one query returns; `preview` and `row_limit` above it are served at it (#197). */
const MAX_ROWS = 10000;

const previewLimit = limitClamp({
  tool: 'secedgar_dataframe_query',
  field: 'preview',
  min: 0,
  cap: MAX_ROWS,
  bound: 100000,
  shape: (n) => n.optional(),
  description:
    'Rows to include in the immediate response. Defaults to `row_limit`, and a value above `row_limit` is read as `row_limit`. Set lower (e.g., 50) when chaining via register_as and only a sample is needed inline.',
});

const rowLimit = limitClamp({
  tool: 'secedgar_dataframe_query',
  field: 'row_limit',
  min: 1,
  cap: MAX_ROWS,
  bound: 100000,
  shape: (n) => n.default(1000),
  description:
    'Most rows the query materializes. Default 1000. More matching rows stop at the cap with `row_count_capped` true; register_as keeps the full result, so do not raise this to keep it. A SQL LIMIT equal to the cap reads as exact.',
});

export const dataframeQueryTool = tool('secedgar_dataframe_query', {
  description:
    'Run a single-statement SELECT against the canvas dataframes registered by the data-returning secedgar_* tools — any tool whose response carries a `dataset` handle. Inspect a dataframe with secedgar_dataframe_describe first; its column schema is what the SQL has to match. Read-only: writes, DDL, DROP, COPY, PRAGMA, ATTACH, and external-file table functions are rejected. System catalogs (information_schema, pg_catalog, sqlite_master, duckdb_*) are denied — reference dataframes by the df_<id> name a data tool returned. Optional register_as chains the result as a new dataframe with a fresh TTL.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  // Agent-facing context — empty-result and row-cap notices populated via ctx.enrich
  // so they reach structuredContent and content[] automatically.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Guidance when the query returned no rows or the row cap withheld some.'),
    truncated: z.boolean().optional().describe('True when the row cap withheld rows.'),
    shown: z.number().optional().describe('Number of rows returned inline.'),
    cap: z
      .number()
      .optional()
      .describe(
        'The row cap that actually bound — `preview` when it is lower than `row_limit`, otherwise `row_limit`.',
      ),
  },

  errors: [
    {
      reason: 'canvas_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The DataCanvas service is not configured for this deployment',
      recovery:
        'Dataframes need the DuckDB canvas. On an npm or Docker install, set CANVAS_PROVIDER_TYPE=duckdb (the default when unset) and restart the server; the MCPB bundle ships without DuckDB, so there the data tools return their results inline and stage no dataframe.',
    },
    {
      reason: 'system_catalog_access',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SQL query references a denied DuckDB system catalog (information_schema, pg_catalog, sqlite_master, duckdb_*), or names a column alias, table alias, or CTE spelled like one',
      recovery:
        'Query only the df_<id> tables, by the name the producing tool returned in its `dataset` field; a column alias, table alias, or CTE named like a DuckDB metadata view (the name the message gives) is refused too, so rename it.',
      thrownBy: 'service',
    },
    {
      reason: 'missing_table',
      code: JsonRpcErrorCode.NotFound,
      when: 'The SQL query references a df_<id> table that does not exist or has expired',
      recovery: MISSING_TABLE_HINT,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_sql',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SELECT fails to prepare — an unknown column or an invalid expression — or hits an engine error no more specific reason covers',
      recovery:
        'Correct the column or function the message names; secedgar_dataframe_describe on the df_<id> name lists its columns.',
      thrownBy: 'service',
    },
    {
      reason: 'sql_execution_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SELECT prepared but failed on the data it read — a cast or conversion that does not fit, an out-of-range value, or invalid input to a function',
      recovery:
        'Wrap the failing cast in TRY_CAST, or filter out the rows the error message names before converting them.',
      thrownBy: 'service',
    },
    {
      reason: 'query_out_of_memory',
      code: JsonRpcErrorCode.DatabaseError,
      when: 'The engine ran out of canvas memory checking or running the SELECT; the staged tables stay usable',
      recovery:
        'Filter rows before unnesting or aggregating, select fewer or narrower columns, or aggregate in stages through register_as. Queries running at once share the memory, so a small one may only need a retry; if it still does not fit, the operator can raise CANVAS_DEFAULT_MEMORY_LIMIT_MB.',
      thrownBy: 'service',
    },
    {
      reason: 'register_as_clash',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The register_as target name already exists on the canvas',
      recovery:
        'Drop the existing dataframe with secedgar_dataframe_drop (when enabled), choose a different df_XXXXX_XXXXX name, or omit register_as.',
      thrownBy: 'service',
    },
    {
      reason: 'non_select_statement',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SQL is not a SELECT (DROP, INSERT, UPDATE, DDL, PRAGMA, EXPLAIN, etc.) or does not parse — only read-only SELECTs run against dataframes',
      recovery:
        'Rewrite as one read-only SELECT over the df_<id> tables; writes, DDL, and other statements that are not a SELECT are refused.',
      thrownBy: 'service',
    },
    {
      reason: 'multi_statement',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SQL holds more than one statement',
      recovery:
        'Send exactly one SELECT statement per call, and split multi-statement SQL into separate calls.',
      thrownBy: 'service',
    },
    {
      reason: 'denied_function',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SQL calls a file-reading or external-data table function (read_csv, read_parquet, glob), a function that reads an engine setting (current_setting, current_schema — an unqualified current_schema is refused even where it names a column, which reads qualified as <table>.current_schema), or one that runs or binds SQL or names a table from a string (query_table, json_serialize_plan, json_execute_serialized_sql, query() over anything but a single string literal, or the histogram() and histogram_values() table macros over a computed source)',
      recovery:
        'Remove the function the message names, or qualify a column it names with its table, and query only the df_<id> tables the data tools returned.',
      thrownBy: 'service',
    },
    {
      reason: 'sql_read_only',
      code: JsonRpcErrorCode.ValidationError,
      when: "The SQL names a file as a table (FROM 'data.csv', or a dotted string other than 'main.<name>' as the source of histogram()) — the dataframe engine reads no files",
      recovery:
        'Query only the df_<id> tables, by the name the producing tool returned in its `dataset` field, referenced by bare name; this surface reads no files and cannot create, alter, or drop anything.',
      thrownBy: 'service',
    },
    {
      reason: 'plan_operator_not_allowed',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query plan uses an operator outside the read-only allowlist, such as range() or generate_series() given a column or subquery argument instead of constants',
      recovery:
        'Rewrite with read-only SELECT constructs — joins, aggregates, window functions, CTEs, unnest(), and range() or generate_series() over constant arguments are supported.',
      thrownBy: 'service',
    },
  ],

  input: z.object({
    sql: z
      .string()
      .min(1)
      .describe(
        "One SELECT in DuckDB SQL (joins, aggregates, window functions, CTEs) against df_<id> tables: the name in a data tool's `dataset` field, or a register_as name. BIGINT columns (XBRL `value`, COUNT/SUM) come back as JSON strings, exact past 2^53; CAST(col AS DOUBLE) for inline math.",
      ),
    register_as: z
      .string()
      .regex(
        DATAFRAME_NAME_RE,
        'register_as must match df_XXXXX_XXXXX (uppercase letters and digits, exactly 5 characters each segment).',
      )
      .optional()
      .describe(
        'When set, persist the result as a new dataframe under this name (must match df_XXXXX_XXXXX shape, or pass a fresh df_<id> generated by the agent). Fresh TTL window — not inherited from the parents in the SELECT. Use to chain analyses without re-running the source SQL.',
      ),
    preview: previewLimit.schema(true),
    row_limit: rowLimit.schema(true),
  }),
  // The name other tools give a free-text input; here `sql` is the only statement (#397).
  inputAliases: { query: 'sql' },

  output: z.object({
    columns: z.array(z.string()).describe('Column names in projection order.'),
    row_count: z
      .number()
      .describe(
        'Rows the query produced, up to `row_limit` — with `register_as`, every row of the registered table; exceeds `rows.length` when `preview` or `row_limit` returned fewer. When `row_count_capped` is true this is the cap, not the full size.',
      ),
    row_count_capped: z
      .boolean()
      .describe(
        'True when more rows matched than `row_limit`, so `row_count` is the cap; false means `row_count` is exact.',
      ),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .describe('Materialized rows, bounded by `preview` / `row_limit`.'),
    registered_as: z
      .string()
      .optional()
      .describe('Set when `register_as` was supplied and the new dataframe was materialized.'),
    expires_at: z.string().optional().describe('ISO 8601 expiry timestamp of `registered_as`.'),
  }),

  async handler(input, ctx) {
    const bridge = getCanvasBridge();
    if (!bridge) {
      throw ctx.fail('canvas_unavailable', 'DataCanvas is not configured on this server.');
    }

    const rowCap = rowLimit.apply(input.row_limit, ctx);
    /**
     * Inline rows never exceed `row_limit`, and the canvas refuses a `preview`
     * above it, so one is served at `row_limit` — what the call without it returns.
     */
    const requestedPreview = previewLimit.apply(input.preview, ctx);
    const preview = requestedPreview === undefined ? undefined : Math.min(requestedPreview, rowCap);
    const { result, meta } = await bridge.query(ctx, input.sql, {
      ...(input.register_as !== undefined && { registerAs: input.register_as }),
      ...(preview !== undefined && { preview }),
      rowLimit: rowCap,
      sourceTool: 'secedgar_dataframe_query',
      queryParams: { sql: input.sql },
    });

    ctx.log.info('Dataframe query executed', {
      rowCount: result.rowCount,
      returned: result.rows.length,
      registeredAs: meta?.tableName,
    });

    // `preview` and `row_limit` are independent ceilings; report the one that
    // actually bound, so `cap` names a number the caller can act on.
    const previewBinds = preview !== undefined && preview < rowCap;
    const cap = previewBinds ? preview : rowCap;

    if (result.rowCount === 0) {
      ctx.enrich.notice(
        'Query returned 0 rows. Check the WHERE conditions against the column values; secedgar_dataframe_describe on the df_<id> name shows the columns.',
      );
    } else if (result.truncated === true) {
      /**
       * `row_limit` is pushed into the query as the provider's own cap, so the
       * query stops at it and `rowCount` equals `rows.length` — the row
       * arithmetic below cannot see the withheld rows. The provider reads one
       * row past the cap and reports `truncated`, which is the only signal
       * separating a capped result from a table holding exactly `row_limit`
       * rows (#109). `rowCount` is that cap here, never a total, so the
       * guidance names the ceiling instead of claiming a size. The canvas
       * never caps a `registerAs` query, so this is always a call without
       * `register_as`, and `row_limit` already at its maximum is no lever.
       */
      const raiseRowLimit = rowCap < MAX_ROWS ? `raise row_limit (max ${MAX_ROWS})` : undefined;
      let levers = '';
      if (previewBinds) {
        levers = raiseRowLimit
          ? ` — or raise preview, and ${raiseRowLimit} to fetch past the query cap`
          : ' — or raise preview';
      } else if (raiseRowLimit) {
        levers = ` — or ${raiseRowLimit}`;
      }
      ctx.enrich.truncated({
        shown: result.rows.length,
        cap,
        guidance:
          `Showing ${result.rows.length} rows. The query matched more than row_limit (${rowCap}), so row_count is that cap and the full size is not in this response. ` +
          `Use register_as to materialize the whole result — its row_count is then exact${levers}.`,
      });
    } else if (result.rowCount > result.rows.length) {
      /**
       * `preview` slices after the query runs, and the `registerAs` path counts
       * the materialized table with COUNT(*), so `rowCount` is exact on both —
       * the "of M" wording is correct here and only here. A registered table
       * already holds every row, so its notice names the table: raising
       * `preview` or `row_limit` would re-run the query, which its own
       * `register_as` name then refuses. Without `register_as` only `preview`
       * holds rows back here — the canvas defaults it to `row_limit` — so it is
       * the lever.
       */
      ctx.enrich.truncated({
        shown: result.rows.length,
        cap,
        guidance: meta
          ? `Showing ${result.rows.length} of ${result.rowCount} rows. The full result is registered as ${meta.tableName} — query it with secedgar_dataframe_query.`
          : `Showing ${result.rows.length} of ${result.rowCount} rows. Use register_as to persist the full result, or raise preview.`,
      });
    }

    return {
      columns: result.columns,
      row_count: result.rowCount,
      row_count_capped: result.truncated === true,
      rows: result.rows,
      registered_as: meta?.tableName,
      expires_at: meta?.expiresAt,
    };
  },

  format: (result) => {
    const lines: string[] = [];
    if (result.registered_as) {
      lines.push(
        `Registered as ${result.registered_as} (expires ${result.expires_at ?? 'unknown'}).`,
      );
    }
    /**
     * A bare row count reads as the size of the result. When `row_limit` capped
     * the query it is the cap instead, and the header has to say so — this line
     * is the whole disclosure for clients that forward only `content[]` (#109).
     */
    const shownNote =
      result.rows.length < result.row_count ? `, showing ${result.rows.length}` : '';
    const cappedNote = result.row_count_capped
      ? ` — capped at row_limit${shownNote}; more rows matched`
      : shownNote
        ? ` (showing ${result.rows.length} of ${result.row_count})`
        : '';
    lines.push(`**${result.row_count} ${result.row_count === 1 ? 'row' : 'rows'}**${cappedNote}\n`);

    if (result.rows.length === 0) {
      lines.push('_No rows._');
      return [{ type: 'text', text: lines.join('\n') }];
    }

    const columns = tableColumns(result.columns, result.rows);
    const header = `| ${columns.map(escapeTableCell).join(' | ')} |`;
    const sep = `| ${columns.map(() => '---').join(' | ')} |`;
    lines.push(header, sep);
    for (const row of result.rows) {
      const cells = columns.map((c) => {
        const v = row[c];
        if (v === null || v === undefined) return '';
        if (typeof v === 'string') return escapeTableCell(v);
        if (typeof v === 'object') return escapeTableCell(JSON.stringify(v));
        return String(v);
      });
      lines.push(`| ${cells.join(' | ')} |`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_dataframe_query` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createDataframeQueryTool(options: LimitClampOptions) {
  return withLimitClamps(dataframeQueryTool, [previewLimit, rowLimit], options);
}
