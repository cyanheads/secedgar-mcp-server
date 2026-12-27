/**
 * @fileoverview One-shot bootstrap of the EDGAR local mirror. Downloads the ticker
 * files, the `companyfacts.zip` bulk archive, and the newest five of SEC's quarterly
 * 13F and insider data sets into the local SQLite stores. Safe to run again after an
 * interrupt: a data set already loaded is kept unless SEC has replaced it.
 *
 * Usage:
 *   bun run mirror:init                  every layer
 *   bun run mirror:init 13f insiders     only the layers named
 *
 * Layers: tickers, companyfacts (1.3 GB to download), 13f (about 0.5 GB), insiders.
 *
 * Env vars (see CLAUDE.md Config table):
 *   EDGAR_USER_AGENT   required — "AppName contact@email.com"
 *   EDGAR_MIRROR_PATH  mirror directory (default ./data/edgar-mirror)
 *
 * @module scripts/edgar-mirror-init
 */

import { getServerConfig } from '@/config/server-config.js';
import { EdgarMirror, MIRROR_LAYERS } from '@/services/edgar/mirror/edgar-mirror.js';
import { layersFromArgs, makeScriptContext } from './_mirror-context.js';

async function main(): Promise<void> {
  const cfg = getServerConfig();
  const ctx = makeScriptContext('mirror:init');
  const layers = layersFromArgs(process.argv.slice(2));
  const mirror = new EdgarMirror({ dir: cfg.mirrorPath, userAgent: cfg.userAgent, log: ctx.log });

  const start = Date.now();
  let lastReport = start;
  ctx.log.notice('Starting EDGAR mirror init', {
    dir: cfg.mirrorPath,
    layers: layers ?? MIRROR_LAYERS,
  });

  try {
    const result = await mirror.runInit({
      ...(layers && { layers }),
      signal: ctx.signal,
      onProgress: (layer, info) => {
        const now = Date.now();
        if (now - lastReport < 10_000) return;
        lastReport = now;
        const elapsedMin = ((now - start) / 60_000).toFixed(1);
        console.log(
          `  [${layer}] pages=${info.pages} records=${info.records} elapsed=${elapsedMin}m`,
        );
      },
    });
    const elapsedMin = ((Date.now() - start) / 60_000).toFixed(1);
    console.log(`\nInit complete in ${elapsedMin}m`);
    for (const [layer, { total }] of Object.entries(result)) {
      console.log(
        `  ${layer}: ${total} ${layer === '13f' || layer === 'insiders' ? 'data sets' : 'rows'}`,
      );
    }
    await mirror.close();
  } catch (err) {
    console.error('\nInit failed:', err instanceof Error ? err.message : err);
    await mirror.close().catch(() => {});
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  // A setting or an argument it cannot use, before anything was opened.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
