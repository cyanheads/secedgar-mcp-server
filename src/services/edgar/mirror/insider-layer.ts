/**
 * @fileoverview The insider-trades layer of the mirror: Form 4 purchases and sales from SEC's
 * insider transactions data sets, one file per calendar quarter, and from the daily index for the
 * days since the newest of them.
 * @module services/edgar/mirror/insider-layer
 */

import type { Mirror, SqliteHandle, SyncContext } from '@cyanheads/mcp-ts-core/mirror';
import type { DailyForm4Source } from '../daily-form4s.js';
import { type DataSetMirrorOptions, defineDataSetMirror } from './data-set-mirror.js';
import { catchUpOnForm4s, replacedDaily } from './insider-catch-up.js';
import { loadInsiderSet } from './insider-load.js';
import { INSIDER_DDL, removeInsiderLoad } from './insider-store.js';
import { FORM_345_SETS_URL, listForm345Sets } from './sec-data-sets.js';

/** A year of trades, and the quarter before it for the Form 4s its amendments restate. */
const KEPT_SETS = 5;

export interface InsiderMirrorOptions extends DataSetMirrorOptions {
  /** Reads the Form 4s filed since the newest data set. Without it the layer ends with that set. */
  dailyForm4s?: DailyForm4Source;
}

/** The insider layer's mirror, stored in `insiders.sqlite`. */
export function defineInsiderMirror(opts: InsiderMirrorOptions): Mirror {
  const { dailyForm4s: source, log } = opts;
  /** Last filing date of the newest file on SEC's page, once a run has read it. */
  let newestPosted: string | undefined;
  return defineDataSetMirror(
    {
      name: 'insiders',
      pageUrl: FORM_345_SETS_URL,
      keep: KEPT_SETS,
      ddl: INSIDER_DDL,
      listSets: (html) => {
        const sets = listForm345Sets(html);
        newestPosted = sets[0]?.filedTo ?? newestPosted;
        return sets;
      },
      load: loadInsiderSet,
      removeLoad: removeInsiderLoad,
      publishedWith: (set, live) => ({ tombstones: replacedDaily(set, live) }),
      ...(source && {
        afterSets: (ctx: SyncContext, db: SqliteHandle) =>
          catchUpOnForm4s(ctx, db, { log, newestPosted, source }),
      }),
    },
    opts,
  );
}
