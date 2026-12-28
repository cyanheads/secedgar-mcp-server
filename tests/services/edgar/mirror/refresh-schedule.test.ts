/**
 * @fileoverview Which mirror layers each scheduled job refreshes, how a job ends, and that a run
 * over several layers reports the failure that matters.
 * @module tests/services/edgar/mirror/refresh-schedule
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conflict, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService, schedulerService } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EdgarMirror, type MirrorLayer } from '@/services/edgar/mirror/edgar-mirror.js';
import {
  refreshJobs,
  runRefreshJob,
  scheduleMirrorRefreshes,
} from '@/services/edgar/mirror/refresh-schedule.js';

const locked = () => conflict('Mirror sync is already in progress.', { reason: 'sync_locked' });
const ctx = requestContextService.createRequestContext({ operation: 'test' });

describe('scheduled mirror refreshes', () => {
  let dir: string;
  let mirror: EdgarMirror;
  let ran: MirrorLayer[];
  /** What each layer's sync does; one that is absent completes. */
  let outcomes: Partial<Record<MirrorLayer, () => Promise<never>>>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'refresh-schedule-'));
    mirror = new EdgarMirror({ dir, userAgent: 'test test@example.com' });
    ran = [];
    outcomes = {};
    const layers = {
      tickers: mirror.tickers,
      companyfacts: mirror.companyFacts,
      '13f': mirror.thirteenF,
      insiders: mirror.insiders,
    };
    for (const [layer, target] of Object.entries(layers) as Array<
      [MirrorLayer, typeof mirror.tickers]
    >) {
      vi.spyOn(target, 'runSync').mockImplementation(async () => {
        ran.push(layer);
        await outcomes[layer]?.();
        return { pagesFetched: 1, recordsApplied: 0, tombstonesApplied: 0, total: 0 };
      });
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    schedulerService.destroyAll();
    await mirror.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const [bulk, dataSets] = refreshJobs('0 9 * * *') as [
    ReturnType<typeof refreshJobs>[number],
    ReturnType<typeof refreshJobs>[number],
  ];
  const run = (job: typeof bulk, signal = new AbortController().signal) =>
    runRefreshJob(mirror, job, { ctx, log: logger, signal });

  it('starts no company-facts refresh from the hourly job, and no layer from both', async () => {
    await run(dataSets);
    expect(ran).toEqual(['13f', 'insiders']);
    ran = [];
    await run(bulk);
    expect(ran).toEqual(['tickers', 'companyfacts']);
  });

  it('schedules both jobs, the bulk one on the operator’s cron and the other hourly', async () => {
    await scheduleMirrorRefreshes(mirror, {
      bulkCron: '0 9 * * *',
      log: logger,
      signal: new AbortController().signal,
    });
    expect(schedulerService.listJobs().map((job) => [job.id, job.schedule])).toEqual([
      ['edgar-mirror-refresh', '0 9 * * *'],
      ['edgar-mirror-data-sets', '17 * * * *'],
    ]);
  });

  it('still schedules the hourly job when the operator’s cron is invalid', async () => {
    await scheduleMirrorRefreshes(mirror, {
      bulkCron: 'every morning',
      log: logger,
      signal: new AbortController().signal,
    });
    expect(schedulerService.listJobs().map((job) => job.id)).toEqual(['edgar-mirror-data-sets']);
  });

  it('ends quietly when stopped or locked out, and rejects on a real failure', async () => {
    outcomes = { '13f': () => Promise.reject(locked()) };
    await run(dataSets);
    expect(ran).toEqual(['13f', 'insiders']);

    // A lock on one layer never hides the other's failure.
    outcomes.insiders = () => Promise.reject(new Error('SEC is down'));
    await expect(run(dataSets)).rejects.toThrow('SEC is down');

    const stop = new AbortController();
    ran = [];
    outcomes = {
      '13f': () => {
        stop.abort(new Error('shutting down'));
        return Promise.reject(new Error('stopped'));
      },
    };
    await run(dataSets, stop.signal);
    expect(ran).toEqual(['13f']);
  });

  it('syncs every layer in order by default, and only those named', async () => {
    const signal = new AbortController().signal;
    expect(Object.keys(await mirror.runInit({ signal }))).toEqual([
      'tickers',
      'companyfacts',
      '13f',
      'insiders',
    ]);
    ran = [];
    await mirror.runInit({ layers: ['13f'], signal });
    expect(ran).toEqual(['13f']);
  });

  it('logs budget expiry at info without hiding an earlier layer failure', async () => {
    const info = vi.spyOn(logger, 'info');
    let budget = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => budget.signal);
    outcomes.insiders = async () => {
      budget.abort(new DOMException('Budget expired', 'TimeoutError'));
      throw budget.signal.reason;
    };
    outcomes['13f'] = () => Promise.reject(new Error('download failed'));
    await expect(run(dataSets)).rejects.toThrow('download failed');
    delete outcomes['13f'];
    budget = new AbortController();
    await run(dataSets);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('budget'), ctx);
  });

  it('starts no further layer when SEC rate limits a data set', async () => {
    outcomes['13f'] = () => Promise.reject(serviceUnavailable('Rate limited', { status: 429 }));
    await expect(run(dataSets)).rejects.toMatchObject({ data: { status: 429 } });
    expect(ran).toEqual(['13f']);
  });
});
