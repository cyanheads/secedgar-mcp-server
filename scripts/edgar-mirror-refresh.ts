/**
 * @fileoverview Incremental refresh of the EDGAR local mirror. Re-downloads
 * `company_tickers.json` and re-ingests `companyfacts.zip` when the bulk archive
 * has been rebuilt since the last sync (a HEAD check short-circuits otherwise). Loads
 * any 13F or insider data set SEC has posted since, and once a day checks the loaded
 * ones for a replacement. Then reads the Form 4s filed since the newest insider data set,
 * one request each: a first run late in a quarter reads about 30,000, in one to two hours,
 * and a stopped one goes on where it left off.
 * Intended for an external cron under stdio deployments; HTTP deployments can
 * schedule this in-process via `EDGAR_MIRROR_REFRESH_CRON`.
 *
 * Usage:
 *   bun run mirror:refresh                  every layer
 *   bun run mirror:refresh 13f insiders     only the layers named
 *
 * @module scripts/edgar-mirror-refresh
 */

import { getServerConfig } from '@/config/server-config.js';
import { DailyForm4s } from '@/services/edgar/daily-form4s.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';
import { SecClient } from '@/services/edgar/sec-client.js';
import { layersFromArgs, makeScriptContext } from './_mirror-context.js';

async function main(): Promise<void> {
  const cfg = getServerConfig();
  const ctx = makeScriptContext('mirror:refresh');
  const layers = layersFromArgs(process.argv.slice(2));
  const sec = new SecClient();
  const mirror = new EdgarMirror({
    dir: cfg.mirrorPath,
    userAgent: cfg.userAgent,
    log: ctx.log,
    dailyForm4s: new DailyForm4s(sec),
  });

  const start = Date.now();
  ctx.log.notice('Starting EDGAR mirror refresh', { dir: cfg.mirrorPath });

  try {
    const result = await mirror.runRefresh({ signal: ctx.signal, ...(layers && { layers }) });
    const elapsedMin = ((Date.now() - start) / 60_000).toFixed(1);
    console.log(`\nRefresh complete in ${elapsedMin}m`);
    for (const [layer, { recordsApplied }] of Object.entries(result)) {
      console.log(`  ${layer}: +${recordsApplied}`);
    }
    await mirror.close();
    sec.dispose();
  } catch (err) {
    console.error('\nRefresh failed:', err instanceof Error ? err.message : err);
    await mirror.close().catch(() => {});
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  // A setting or an argument it cannot use, before anything was opened.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
