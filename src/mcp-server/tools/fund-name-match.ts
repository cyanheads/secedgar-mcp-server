/** @fileoverview Route a fund name to one series, or present the alternatives. @module mcp-server/tools/fund-name-match */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { CallScope } from '@/services/edgar/call-scope.js';
import { NAME_WORD_CHAR } from '@/services/edgar/company-names.js';
import type { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import type { CikMatch } from '@/services/edgar/types.js';
import { MAX_AMBIGUITY_MATCHES } from './ambiguous-matches.js';

/** Preserve an existing trust on a failed enrichment. A name miss requires a readable index. */
export async function fundNameMatch(
  api: ReturnType<typeof getEdgarApiService>,
  input: string,
  scope: CallScope,
  trust?: CikMatch,
) {
  if (!NAME_WORD_CHAR.test(input) || nonUsListingNote(input) || /^(?:\d+|[SC]\d{9})$/i.test(input))
    return;
  let lookup: Awaited<ReturnType<typeof api.findFundNames>>;
  try {
    lookup = await api.findFundNames(input, scope, trust?.cik);
  } catch (error) {
    scope.signal.throwIfAborted();
    // SEC supplies both URLs, so a refusal says nothing about the resolved trust.
    if (
      !trust ||
      !(error instanceof McpError) ||
      (typeof error.data?.status !== 'number' &&
        error.code !== JsonRpcErrorCode.ServiceUnavailable &&
        error.code !== JsonRpcErrorCode.Timeout &&
        error.code !== JsonRpcErrorCode.RateLimited)
    )
      throw error;
    return {
      notice:
        'SEC’s annual fund series file was unavailable. The result identifies the trust alone.',
    };
  }
  const { funds, exact } = lookup;
  const [fund] = funds;
  if (!fund) return;
  if (exact && funds.length === 1) {
    const reading = `'${input}' matched ${fund.name} (series ${fund.seriesId}) in SEC's annual fund file`;
    const match: CikMatch = {
      ...trust,
      cik: fund.cik,
      seriesId: fund.seriesId,
      reading: trust?.reading ? `${trust.reading}; ${reading}` : reading,
    };
    return { match };
  }
  const shown = funds.slice(0, MAX_AMBIGUITY_MATCHES);
  const series = shown.map((f) => ({
    series_id: f.seriesId,
    series_name: f.name,
    registrant_cik: f.cik,
    tickers: f.tickers,
  }));
  const list = shown
    .map(
      (f) =>
        `${f.seriesId} ${f.name} (CIK ${f.cik}${f.tickers.length ? `, ${f.tickers.join(', ')}` : ''})`,
    )
    .join('; ');
  const hint =
    'Retry with the full series name or ticker, or pass the series ID as fund to secedgar_get_fund_holdings.';
  const showing =
    shown.length < funds.length ? ` Showing ${shown.length} of ${funds.length} matches.` : '';
  const message = `Fund series matching '${input}': ${list}.${showing} ${hint}`;
  return trust
    ? { notice: message }
    : {
        exact,
        ambiguity: { message, data: { series, total_matches: funds.length, recovery: { hint } } },
      };
}
