/**
 * @fileoverview The tool registration list handed to `createApp()` — every
 * secedgar tool definition, including the ones this deployment gates off.
 *
 * A gated tool stays in the list rather than being omitted from it:
 * `secedgar_dataframe_drop` is wrapped with `disabledTool()` when
 * `EDGAR_DATAFRAME_DROP_ENABLED` is off, `secedgar_save_document` without a
 * save folder or over HTTP, and `secedgar_screen_insider_trades` without the
 * mirror. That keeps it out of MCP registration
 * (clients cannot list or call it) while leaving it visible — with its reason
 * and enable hint — on the HTTP landing page, so an operator auditing the
 * server can see the capability exists and what turns it on (#103).
 *
 * @module mcp-server/tools/definitions/index
 */

import { disabledTool } from '@cyanheads/mcp-ts-core';
import type { LimitClampOptions } from '@/mcp-server/tools/limit-clamp.js';
import { createCompanySearchTool } from './company-search.tool.js';
import { createCompareCompaniesTool } from './compare-companies.tool.js';
import { dataframeDescribeTool } from './dataframe-describe.tool.js';
import { dataframeDropTool } from './dataframe-drop.tool.js';
import { createDataframeQueryTool } from './dataframe-query.tool.js';
import { createFetchFramesTool } from './fetch-frames.tool.js';
import { createFindHoldersTool } from './find-holders.tool.js';
import { createGetBeneficialOwnersTool } from './get-beneficial-owners.tool.js';
import { createGetFilingTool } from './get-filing.tool.js';
import { createGetFilingFactsTool } from './get-filing-facts.tool.js';
import { createGetFinancialsTool } from './get-financials.tool.js';
import { createGetFundHoldingsTool } from './get-fund-holdings.tool.js';
import { createGetInsiderTransactionsTool } from './get-insider-transactions.tool.js';
import { createGetInstitutionalHoldingsTool } from './get-institutional-holdings.tool.js';
import { createGetMaterialEventsTool } from './get-material-events.tool.js';
import { getSnapshotTool } from './get-snapshot.tool.js';
import { createSaveDocumentTool, saveDocumentTool } from './save-document.tool.js';
import { createScreenInsiderTradesTool } from './screen-insider-trades.tool.js';
import { createSearchConceptsTool } from './search-concepts.tool.js';
import { createSearchFilingsTool } from './search-filings.tool.js';

/**
 * Deployment gates that decide how a tool enters the registration list.
 * `clampOversizedLimits` (`EDGAR_CLAMP_OVERSIZED_LIMITS`) picks each clamped
 * field's advertised maximum, so `tools/list` shows the bound in force (#197).
 */
export interface ToolDefinitionOptions extends LimitClampOptions {
  /**
   * `EDGAR_DATAFRAME_DROP_ENABLED`. When false, `secedgar_dataframe_drop` is
   * registered through `disabledTool()` instead of live.
   */
  dropEnabled: boolean;
  /**
   * `EDGAR_MIRROR_ENABLED`, on a runtime that can hold the mirror. Without it,
   * `secedgar_screen_insider_trades` is registered through `disabledTool()`, since SEC has no
   * endpoint that answers it.
   */
  mirrorEnabled?: boolean | undefined;
  /**
   * `EDGAR_SAVE_DIR`, passed over stdio only: a path on a remote host is no use to its caller.
   * Without it, `secedgar_save_document` is registered through `disabledTool()`.
   */
  saveDir?: string | undefined;
}

/**
 * Build the tool list for `createApp({ tools })`. Length is constant across
 * deployments — a gate changes how its tool is registered, never whether
 * it is present, so the manifest's tool count matches the documented surface.
 */
export function buildToolDefinitions(options: ToolDefinitionOptions) {
  return [
    createCompanySearchTool(options),
    createSearchFilingsTool(options),
    createGetFilingTool(options),
    createGetFilingFactsTool(options),
    options.saveDir
      ? createSaveDocumentTool(options.saveDir)
      : disabledTool(saveDocumentTool, {
          reason:
            'Saving a document writes a file on the machine this server runs on, so it takes a server run over stdio on your own machine, with EDGAR_SAVE_DIR set to an existing folder.',
          hint: 'MCP_TRANSPORT_TYPE=stdio\nEDGAR_SAVE_DIR=/absolute/path/to/folder',
        }),
    createGetFinancialsTool(options),
    getSnapshotTool,
    createGetMaterialEventsTool(options),
    createGetInsiderTransactionsTool(options),
    options.mirrorEnabled
      ? createScreenInsiderTradesTool(options)
      : disabledTool(createScreenInsiderTradesTool(options), {
          reason:
            "Screening insider trades reads a local copy of SEC's insider data, which takes the mirror: turned on with EDGAR_MIRROR_ENABLED on Node or Bun, and loaded with mirror:init insiders.",
          hint: 'EDGAR_MIRROR_ENABLED=true',
        }),
    createGetInstitutionalHoldingsTool(options),
    createFindHoldersTool(options),
    createGetBeneficialOwnersTool(options),
    createGetFundHoldingsTool(options),
    createFetchFramesTool(options),
    createCompareCompaniesTool(options),
    createSearchConceptsTool(options),
    dataframeDescribeTool,
    createDataframeQueryTool(options),
    options.dropEnabled
      ? dataframeDropTool
      : disabledTool(dataframeDropTool, {
          reason:
            'Dropping dataframes is turned off in this deployment; the per-table TTL reclaims canvas tables on its own.',
          hint: 'EDGAR_DATAFRAME_DROP_ENABLED=true',
        }),
  ];
}
