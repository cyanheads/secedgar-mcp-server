/**
 * @fileoverview Reference list of common XBRL financial concepts grouped by financial statement.
 * The "menu" an agent reads before calling secedgar_get_financials, secedgar_compare_companies,
 * or secedgar_fetch_frames — the three tools that take a friendly name as concept input.
 * @module mcp-server/resources/definitions/concepts
 */

import { resource } from '@cyanheads/mcp-ts-core';
import type { ConceptEntry } from '@/services/edgar/concept-map.js';
import { listConcepts } from '@/services/edgar/concept-map.js';
import type { ConceptGroup } from '@/services/edgar/types.js';

const GROUP_LABELS: Record<ConceptGroup, string> = {
  income_statement: 'Income Statement',
  balance_sheet: 'Balance Sheet',
  banking: 'Banking',
  cash_flow: 'Cash Flow',
  per_share: 'Per Share',
  entity_info: 'Entity Info',
};

export const conceptsResource = resource('secedgar://concepts', {
  name: 'XBRL Financial Concepts',
  description:
    'Reference list of common XBRL financial concepts grouped by financial statement, mapping friendly names accepted by secedgar_get_financials, secedgar_compare_companies, and secedgar_fetch_frames to their XBRL tags.',
  mimeType: 'text/markdown',

  handler(_params, _ctx) {
    const groups = new Map<ConceptGroup, ConceptEntry[]>();
    for (const entry of listConcepts()) {
      const list = groups.get(entry.group) ?? [];
      list.push(entry);
      groups.set(entry.group, list);
    }

    const lines: string[] = ['# XBRL Financial Concepts', ''];
    lines.push(
      'Use these friendly names with `secedgar_get_financials`, `secedgar_compare_companies`, and `secedgar_fetch_frames`.',
      '',
    );
    lines.push(
      'Raw XBRL tags (UpperCamelCase element names such as `NetIncomeLoss`) are also accepted as an escape hatch for concepts not listed here.',
      '',
    );

    for (const [group, items] of groups) {
      if (items.length === 0) continue;
      lines.push(`## ${GROUP_LABELS[group]}`, '');
      lines.push('| Friendly Name | Label | XBRL Tags | Taxonomy | Unit |');
      lines.push('|:------|:------|:----------|:---------|:-----|');
      for (const item of items) {
        const tagCell = item.tags.map((t) => `\`${t}\``).join(', ');
        const scope = item.description ? `<br>${item.description}` : '';
        // A concept resolves to a different element set under ifrs-full, so a
        // menu listing only the us-gaap tags reads as the whole story.
        const ifrsCell = item.ifrsTags?.length
          ? `<br>_ifrs-full:_ ${item.ifrsTags.map((t) => `\`${t}\``).join(', ')}`
          : '';
        const altCell = item.relatedTags?.length
          ? `<br>_alt (different definition, query separately):_ ${item.relatedTags
              .map((r) => `\`${r.tag}\` (${r.note})`)
              .join('; ')}`
          : '';
        lines.push(
          `| \`${item.name}\` | ${item.label}${scope} | ${tagCell}${ifrsCell}${altCell} | ${item.taxonomy} | ${item.unit} |`,
        );
      }
      lines.push('');
    }

    return lines.join('\n');
  },

  list: async () => ({
    resources: [
      {
        uri: 'secedgar://concepts',
        name: 'XBRL Financial Concepts',
        description: 'Common financial concept names and their XBRL tag mappings',
        mimeType: 'text/markdown',
      },
    ],
  }),
});
