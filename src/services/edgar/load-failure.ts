/**
 * @fileoverview What the log records of an SEC file that failed to load for several callers.
 * @module services/edgar/load-failure
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';

/** A failed load's log fields: its HTTP status and `data.reason` when it carries them, and its message. */
export function failureFields(error: unknown): Record<string, unknown> {
  const data = error instanceof McpError ? error.data : undefined;
  return {
    ...(typeof data?.status === 'number' && { status: data.status }),
    ...(typeof data?.reason === 'string' && { reason: data.reason }),
    error: error instanceof Error ? error.message : String(error),
  };
}
