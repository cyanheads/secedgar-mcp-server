/**
 * @fileoverview Filer-written text as Markdown blockquote lines.
 * @module mcp-server/tools/blockquote
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';

/**
 * Filer-written text as the lines of a Markdown blockquote that a CommonMark parse reads back
 * as `text`: escaped, then every line of the escaped value prefixed `> ` under `indent`. The
 * escape writes each LF as a hard break and each CR as a character reference, so the quote
 * stays one paragraph. The caller follows the quote with a blank line before anything else it writes,
 * or the next line would continue the quote.
 */
export function blockquote(text: string, indent = ''): string[] {
  return escapeMarkdownInline(text)
    .split('\n')
    .map((line) => `${indent}> ${line}`);
}
