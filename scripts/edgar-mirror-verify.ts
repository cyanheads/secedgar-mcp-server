/**
 * @fileoverview Operability check for the EDGAR local mirror. Prints the sync
 * status of every layer and runs a few sample reads so an operator can
 * confirm the mirror is populated and queryable after an init or refresh.
 *
 * Usage:
 *   bun run mirror:verify
 *
 * @module scripts/edgar-mirror-verify
 */

import { getServerConfig } from '@/config/server-config.js';
import { EdgarMirror } from '@/services/edgar/mirror/edgar-mirror.js';

async function main(): Promise<void> {
  const cfg = getServerConfig();
  const mirror = new EdgarMirror({ dir: cfg.mirrorPath, userAgent: cfg.userAgent });

  try {
    const status = await mirror.status();
    console.log(`Mirror directory: ${cfg.mirrorPath}`);
    console.log(JSON.stringify(status, null, 2));

    if (await mirror.tickersReady()) {
      const rows = await mirror.getTickerRows();
      console.log(`tickers: ${rows.length} rows`);
    } else {
      console.log('tickers: not ready (run `bun run mirror:init`)');
    }

    if (await mirror.companyFactsReady()) {
      // Apple Inc. (CIK 0000320193) — a stable probe for the company-facts layer.
      const concept = await mirror.getCompanyConcept('320193', 'us-gaap', 'Revenues');
      console.log(
        `company-facts probe (AAPL us-gaap/Revenues): ${
          concept ? `${Object.keys(concept.units).length} unit(s)` : 'absent'
        }`,
      );
    } else {
      console.log('company-facts: not ready (run `bun run mirror:init`)');
    }

    const newest = await mirror.newestThirteenFPeriod();
    if (newest) {
      const coverage = await mirror.thirteenFCoverage(newest);
      // Apple Inc.'s common stock, which most managers hold.
      const holders = await mirror.holdersOf('037833100', newest);
      console.log(
        `13f probe (${newest}, filed through ${coverage?.filedThrough}): ${coverage?.managers} managers, ${holders?.rows.filter((r) => r.kind === 'shares').length} holding AAPL shares`,
      );
    } else {
      console.log('13f: covers no quarter (run `bun run mirror:init 13f`)');
    }

    console.log(
      status.insiders.ready
        ? `insiders: ${status.insiders.total} data sets`
        : 'insiders: not ready (run `bun run mirror:init insiders`)',
    );

    await mirror.close();
  } catch (err) {
    console.error('Verify failed:', err instanceof Error ? err.message : err);
    await mirror.close().catch(() => {});
    process.exit(1);
  }
}

void main();
