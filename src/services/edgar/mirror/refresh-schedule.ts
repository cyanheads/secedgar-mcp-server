/**
 * @fileoverview The mirror's scheduled refreshes inside an HTTP server: the bulk layers on the
 * operator's cron, and the data-set layers every hour. Each job has layers of its own, so
 * neither waits for or repeats the other's.
 * @module services/edgar/mirror/refresh-schedule
 */

import {
  type logger,
  type RequestContext,
  requestContextService,
  schedulerService,
  withExtra,
} from '@cyanheads/mcp-ts-core/utils';
import { type EdgarMirror, isLocked, type MirrorLayer } from './edgar-mirror.js';

/** One scheduled refresh. */
interface RefreshJob {
  cron: string;
  description: string;
  id: string;
  layers: readonly MirrorLayer[];
}

/**
 * When the data-set layers look for new files, which SEC posts once a quarter on no fixed day, and
 * for the Form 4s of days it has listed since. A look that finds nothing costs one page per layer
 * and one listing.
 */
const DATA_SETS_CRON = '17 * * * *';

/** The longest one run may take before its signal ends it. The next run picks up what it left. */
const RUN_BUDGET_MS = 6 * 60 * 60_000;

/** The refreshes that run while the server does, given the operator's cron for the bulk layers. */
export const refreshJobs = (bulkCron: string): RefreshJob[] => [
  {
    id: 'edgar-mirror-refresh',
    cron: bulkCron,
    layers: ['tickers', 'companyfacts'],
    description:
      'Refresh the EDGAR mirror (company_tickers + XBRL company-facts) from the SEC bulk files.',
  },
  {
    id: 'edgar-mirror-data-sets',
    cron: DATA_SETS_CRON,
    layers: ['13f', 'insiders'],
    description:
      "Load SEC's new 13F and insider data sets into the EDGAR mirror, and the Form 4s filed since.",
  },
];

/**
 * Run one job. The scheduler logs a rejected job at `error`, so it rejects only on a real
 * failure: a run `signal` stopped for shutdown returns (the runner logged it at `info`), and so
 * does one that found a layer locked because another process is syncing it, an out-of-band
 * `mirror:init` or `mirror:refresh`.
 */
export async function runRefreshJob(
  mirror: EdgarMirror,
  job: RefreshJob,
  opts: { ctx: RequestContext; log: typeof logger; signal: AbortSignal },
): Promise<void> {
  const { ctx, log, signal } = opts;
  const budget = AbortSignal.timeout(RUN_BUDGET_MS);
  try {
    const result = await mirror.runRefresh({
      layers: job.layers,
      signal: AbortSignal.any([signal, budget]),
    });
    log.info('EDGAR mirror refresh complete', withExtra(ctx, result));
  } catch (err) {
    if (signal.aborted) return;
    // A previous layer can have failed before this one ran out of time.
    if (budget.aborted && err === budget.reason) {
      log.info('EDGAR mirror refresh reached its time budget and will resume next run', ctx);
      return;
    }
    if (isLocked(err)) {
      log.info('EDGAR mirror refresh skipped a layer another process is syncing', ctx);
      return;
    }
    throw err;
  }
}

/**
 * Schedule every refresh. The scheduler skips a tick while the same job still runs. A job that
 * cannot be scheduled (the framework loads `node-cron` lazily) is logged and left out: the
 * mirror still answers, and `bun run mirror:refresh` refreshes it out-of-band.
 */
export async function scheduleMirrorRefreshes(
  mirror: EdgarMirror,
  opts: { bulkCron: string; log: typeof logger; signal: AbortSignal },
): Promise<void> {
  const { bulkCron, log, signal } = opts;
  const ctx = requestContextService.createRequestContext({
    operation: 'edgar-mirror-refresh-init',
  });
  for (const job of refreshJobs(bulkCron)) {
    try {
      log.info(
        'Scheduling EDGAR mirror refresh',
        withExtra(ctx, { cron: job.cron, layers: job.layers }),
      );
      await schedulerService.schedule(
        job.id,
        job.cron,
        (jobCtx) => runRefreshJob(mirror, job, { ctx: jobCtx, log, signal }),
        job.description,
      );
      schedulerService.start(job.id);
    } catch (err) {
      log.warning(
        'Could not schedule EDGAR mirror refresh. Run `bun run mirror:refresh` out-of-band to refresh the mirror.',
        withExtra(ctx, {
          layers: job.layers,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
}
