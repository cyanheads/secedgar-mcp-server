/**
 * @fileoverview `EdgarMirror` — owns the two framework `Mirror` instances (the
 * ticker/CIK layer and the XBRL company-facts layer) and the read helpers that
 * reconstruct the live API's `companyconcept` and `frames` response shapes off
 * the local SQLite stores. The service routes through these when the mirror is
 * ready; callers gate on `tickersReady()` / `companyFactsReady()`.
 * @module services/edgar/mirror/edgar-mirror
 */

import { join } from 'node:path';
import {
  defineMirror,
  type Mirror,
  type MirrorLogger,
  type SyncMode,
  type SyncProgress,
  type SyncResult,
  sqliteMirrorStore,
} from '@cyanheads/mcp-ts-core/mirror';
import { frameHolderFact } from '../concept-series.js';
import { fiscalYearEnds } from '../fact-periods.js';
import type {
  CompanyConceptResponse,
  CompanyConceptUnit,
  CompanyFactsConcept,
  CompanyFactsResponse,
  FrameEntry,
  FramesResponse,
} from '../types.js';
import { makeCompanyFactsSync } from './companyfacts-sync.js';
import { makeTickersSync } from './tickers-sync.js';
import {
  COMPANY_CONCEPTS_TABLE,
  COMPANY_FACTS_DB_FILE,
  TICKERS_DB_FILE,
  TICKERS_TABLE,
  type TickerRow,
} from './types.js';

export interface EdgarMirrorOptions {
  /** Directory holding the SQLite databases (`EDGAR_MIRROR_PATH`). */
  dir: string;
  /** Logger for ingester warnings (per-file skips, refresh no-ops). */
  log?: MirrorLogger;
  /** SEC User-Agent for the bulk downloads. */
  userAgent: string;
}

type MirrorLayer = 'tickers' | 'companyfacts';

export interface MirrorRunArgs {
  onProgress?: (layer: MirrorLayer, info: Parameters<SyncProgress>[0]) => void;
  signal: AbortSignal;
}

/** A subset of `company_concepts` columns selected for the frames scan. */
interface FrameScanRow {
  cik: string;
  description: string | null;
  entity_name: string;
  label: string;
  units_json: string;
}

/** A subset of `company_concepts` columns selected for the per-filer companyfacts read. */
interface CompanyFactsScanRow {
  description: string | null;
  entity_name: string;
  label: string;
  tag: string;
  taxonomy: string;
  units_json: string;
}

/** A camel-case compound element name (`InterestExpenseNonoperating`) — never prose. */
const COMPOUND_TAG = /[a-z][A-Z]/;

/**
 * Most `units_json` characters one {@link EdgarMirror.getFrames} call reads to
 * find filers' fiscal-year ends (#148) — about 40 ms of JSON parsing. A row
 * needs its filer's ends only when its own series cannot test a 10-Q-held year:
 * one row in about 5,000 annual frame rows across 33 large filers, never more
 * than one per frame. A filer's whole fact set runs from under 1 MB to about
 * 8 MB (JPMorgan), so the budget covers the rare frame's few such rows and
 * caps a pathological one.
 */
export const FISCAL_YEAR_END_READ_BUDGET = 16 * 1024 * 1024;

/**
 * A stored taxonomy label, or `undefined` when SEC served the tag without one.
 * The ingester writes the tag itself in that case (`concept.label ?? tag`), so a
 * label equal to a compound tag is read as none — callers then fall back to the
 * concept's own label instead of printing the raw tag as one. A one-word
 * element's real label is the word itself (`Revenues`, `Assets`), so equality
 * there is kept. Read-side, so rows already stored need no migration.
 */
function storedLabel(label: unknown, tag: string): string | undefined {
  if (label == null) return;
  const text = String(label);
  return text === tag && COMPOUND_TAG.test(tag) ? undefined : text;
}

export class EdgarMirror {
  readonly tickers: Mirror;
  readonly companyFacts: Mirror;
  private _tickersReady = false;
  private _companyFactsReady = false;

  constructor(opts: EdgarMirrorOptions) {
    this.tickers = defineMirror({
      name: 'edgar-tickers',
      store: sqliteMirrorStore({
        path: join(opts.dir, TICKERS_DB_FILE),
        table: TICKERS_TABLE,
        primaryKey: 'ticker',
        columns: { ticker: 'TEXT', cik: 'TEXT', name: 'TEXT' },
        indexes: [{ columns: ['cik'] }],
      }),
      sync: makeTickersSync({
        userAgent: opts.userAgent,
        storedRows: () => this.getTickerRows(),
        ...(opts.log ? { log: opts.log } : {}),
      }),
      ...(opts.log ? { logger: opts.log } : {}),
    });
    this.companyFacts = defineMirror({
      name: 'edgar-companyfacts',
      store: sqliteMirrorStore({
        path: join(opts.dir, COMPANY_FACTS_DB_FILE),
        table: COMPANY_CONCEPTS_TABLE,
        primaryKey: 'id',
        columns: {
          id: 'TEXT',
          cik: 'TEXT',
          taxonomy: 'TEXT',
          tag: 'TEXT',
          entity_name: 'TEXT',
          label: 'TEXT',
          description: 'TEXT',
          units_json: 'TEXT',
        },
        // `(taxonomy, tag)` backs the cross-company frames scan; `cik` backs the
        // per-filer companyfacts read. Both are created idempotently on open, so
        // an already-synced store picks the second one up on next start.
        indexes: [{ columns: ['taxonomy', 'tag'] }, { columns: ['cik'] }],
      }),
      sync: makeCompanyFactsSync({
        userAgent: opts.userAgent,
        ...(opts.log ? { log: opts.log } : {}),
      }),
      ...(opts.log ? { logger: opts.log } : {}),
    });
  }

  /** Memoized readiness — the durable completion marker only flips false→true. */
  async tickersReady(): Promise<boolean> {
    if (!this._tickersReady) this._tickersReady = await this.tickers.ready();
    return this._tickersReady;
  }

  async companyFactsReady(): Promise<boolean> {
    if (!this._companyFactsReady) this._companyFactsReady = await this.companyFacts.ready();
    return this._companyFactsReady;
  }

  /**
   * Stricter readiness for the cross-company frames AGGREGATION. `getFrames`
   * scans every row for a (taxonomy, tag), so a partial or mid-sync store yields
   * a plausible-but-incomplete frame with no detectable "miss" to trigger a live
   * fallback — unlike a point lookup, which reads live for a filer the store does
   * not hold (`holdsFiler`).
   * Keys off `status === 'complete'` (read fresh, never memoized): false while a
   * sync is in progress or after a failed one, so frames fall back to live until
   * the layer is fully synced again. Contrast `companyFactsReady()` — the durable
   * "ever completed" marker that stays true through a refresh for point reads. (#29)
   */
  async companyFactsComplete(): Promise<boolean> {
    return (await this.companyFacts.status()).status === 'complete';
  }

  /**
   * The company-facts layer's checkpoint: the `Last-Modified` of the `companyfacts.zip`
   * its last completed sync ingested, as ISO 8601 — when SEC compiled the facts the
   * store holds. `undefined` before any sync completes. Read fresh, so a refresh that
   * lands moves it (#234).
   */
  async companyFactsCheckpoint(): Promise<string | undefined> {
    return (await this.companyFacts.status()).checkpoint;
  }

  /** True when the store holds any row for the filer — one lookup through the `cik` index (#234). */
  async holdsFiler(cik: string): Promise<boolean> {
    const handle = await this.companyFacts.raw();
    const row = handle
      .prepare<{ held: number }>(
        `SELECT 1 AS held FROM ${COMPANY_CONCEPTS_TABLE} WHERE cik = ? LIMIT 1`,
      )
      .get(cik.padStart(10, '0'));
    return row !== undefined;
  }

  /**
   * All ticker rows: the in-memory CIK index rebuilds from them once the layer is ready,
   * and the ticker sync reads them to find the symbols its files no longer list (#247).
   */
  async getTickerRows(): Promise<TickerRow[]> {
    const handle = await this.tickers.raw();
    return handle.prepare<TickerRow>(`SELECT ticker, cik, name FROM ${TICKERS_TABLE}`).all();
  }

  /**
   * One company's full concept series in `companyconcept` API shape, or null when
   * the mirror has no row for this (cik, taxonomy, tag). Assumes the layer is ready.
   * A tag SEC serves without a label reads back with an empty one ({@link storedLabel}).
   */
  async getCompanyConcept(
    cik: string,
    taxonomy: string,
    tag: string,
  ): Promise<CompanyConceptResponse | null> {
    const id = `${cik.padStart(10, '0')}|${taxonomy}|${tag}`;
    const [row] = await this.companyFacts.getByIds([id]);
    if (!row) return null;
    const description = row.description == null ? undefined : String(row.description);
    const storedTag = String(row.tag ?? tag);
    return {
      cik: Number(row.cik),
      entityName: String(row.entity_name ?? ''),
      taxonomy: String(row.taxonomy ?? taxonomy),
      tag: storedTag,
      label: storedLabel(row.label, storedTag) ?? '',
      units: JSON.parse(String(row.units_json ?? '{}')) as Record<string, CompanyConceptUnit[]>,
      ...(description !== undefined ? { description } : {}),
    };
  }

  /**
   * One company's complete fact set in `companyfacts` API shape, reassembled from
   * every `(cik, taxonomy, tag)` row this filer has. Returns null when the mirror
   * holds no row for the CIK. Assumes the layer is ready.
   *
   * Reads through the `cik` index — a point lookup per filer, not a scan of the
   * whole store.
   */
  async getCompanyFacts(cik: string): Promise<CompanyFactsResponse | null> {
    const padded = cik.padStart(10, '0');
    const handle = await this.companyFacts.raw();
    const rows = handle
      .prepare<CompanyFactsScanRow>(
        `SELECT taxonomy, tag, entity_name, label, description, units_json FROM ${COMPANY_CONCEPTS_TABLE} WHERE cik = ?`,
      )
      .all(padded);
    if (rows.length === 0) return null;

    const facts: Record<string, Record<string, CompanyFactsConcept>> = {};
    for (const row of rows) {
      let namespace = facts[row.taxonomy];
      if (!namespace) {
        namespace = {};
        facts[row.taxonomy] = namespace;
      }
      const label = storedLabel(row.label, row.tag);
      namespace[row.tag] = {
        units: JSON.parse(row.units_json) as Record<string, CompanyConceptUnit[]>,
        ...(label === undefined ? {} : { label }),
        ...(row.description == null ? {} : { description: row.description }),
      };
    }
    return { cik: Number(padded), entityName: rows[0]?.entity_name ?? '', facts };
  }

  /**
   * Cross-company frame in `frames` API shape, assembled by scanning every company
   * reporting (taxonomy, tag) and extracting the period's frame-aligned value.
   * Returns null when no company reports the combination. Assumes the layer is ready.
   *
   * `unit` arrives in the dashed wire form the tool uses (`USD-per-shares`); the
   * `units` map is keyed by the slashed form (`USD/shares`). `loc` (business
   * location) is absent — companyfacts carries no location; the live frames API
   * adds it. The tool treats an empty `loc` as absent. A tag SEC serves without
   * a label answers with an empty `label`, as the live frames API does
   * ({@link storedLabel}).
   *
   * Unlike the live frames API, the store carries each fact's form, so the
   * per-filer holder-form rules apply ({@link frameHolderFact}): a proxy-held
   * frame answers with the filer's reporting-form fact (#123), and an annual
   * frame a 10-Q holds with a trailing-twelve-month figure drops that filer's row
   * (#142). The response says so (`holderFormsResolved`).
   *
   * A 10-Q-held year that filer's series cannot test is tested against its
   * fiscal-year ends ({@link fiscalYearEnds}), read from its own rows through the
   * `cik` index (#148). A scan holds one row per filer, so each filer is read at
   * most once. The reads share {@link FISCAL_YEAR_END_READ_BUDGET}; once a filer
   * overruns it, no further filer is read and those rows keep the untested frame.
   */
  async getFrames(
    taxonomy: string,
    tag: string,
    unit: string,
    period: string,
  ): Promise<FramesResponse | null> {
    const unitKey = unit.replace('-per-', '/');
    const handle = await this.companyFacts.raw();
    const rows = handle
      .prepare<FrameScanRow>(
        `SELECT cik, entity_name, label, description, units_json FROM ${COMPANY_CONCEPTS_TABLE} WHERE taxonomy = ? AND tag = ?`,
      )
      .all(taxonomy, tag);
    if (rows.length === 0) return null;

    const filerRows = handle.prepare<{ units_json: string }>(
      `SELECT units_json FROM ${COMPANY_CONCEPTS_TABLE} WHERE cik = ?`,
    );
    let budget = FISCAL_YEAR_END_READ_BUDGET;
    const filerYearEnds = (cik: string): string[] | undefined => {
      if (budget < 0) return;
      const filer = filerRows.all(cik);
      budget -= filer.reduce((chars, row) => chars + row.units_json.length, 0);
      if (budget < 0) return;
      return fiscalYearEnds(
        filer.map((row) => JSON.parse(row.units_json) as Record<string, unknown>),
      );
    };

    const data: FrameEntry[] = [];
    /** Empty until a row carries a real label — the live API's answer for an unlabeled tag. */
    let label = '';
    let description: string | undefined;
    for (const row of rows) {
      const units = JSON.parse(row.units_json) as Record<string, unknown>;
      // SEC serves some filers' units as an object where an array belongs (#141).
      const series = units[unitKey];
      if (!Array.isArray(series)) continue;
      const facts: CompanyConceptUnit[] = series;
      // The frame members are the datapoints whose `frame` equals the period; if a
      // value was re-filed, the latest filing wins (matches get_financials dedup).
      let holder: CompanyConceptUnit | undefined;
      for (const u of facts) {
        if (u.frame !== period) continue;
        if (!holder || u.filed > holder.filed) holder = u;
      }
      if (!holder) continue;
      // The same holder-form rules the per-filer reads apply (#123, #142, #148).
      const best = frameHolderFact(holder, facts, () => filerYearEnds(row.cik));
      if (!best) continue;
      if (!label) {
        const rowLabel = storedLabel(row.label, tag);
        if (rowLabel) {
          label = rowLabel;
          description = row.description ?? undefined;
        }
      }
      data.push({
        accn: best.accn,
        cik: Number(row.cik),
        end: best.end,
        entityName: row.entity_name,
        loc: '',
        ...(best.start !== undefined ? { start: best.start } : {}),
        val: best.val,
      });
    }
    if (data.length === 0) return null;
    return {
      ccp: period,
      data,
      label,
      pts: data.length,
      holderFormsResolved: true,
      tag,
      taxonomy,
      uom: unit,
      ...(description !== undefined ? { description } : {}),
    };
  }

  /** Full init (bootstrap) of both layers — tickers first (fast), then company-facts. */
  runInit(args: MirrorRunArgs): Promise<{ tickers: SyncResult; companyFacts: SyncResult }> {
    return this.runBothLayers('init', args);
  }

  /** Incremental refresh of both layers. */
  runRefresh(args: MirrorRunArgs): Promise<{ tickers: SyncResult; companyFacts: SyncResult }> {
    return this.runBothLayers('refresh', args);
  }

  /**
   * Sync the ticker layer, then the company-facts layer whatever the ticker sync's
   * outcome, and reject with the first failure once both have run (#247): a failed ticker
   * download no longer costs that run's company-facts refresh. A run the caller stopped
   * starts no company-facts sync, which on an aborted signal would only record a stop over
   * that layer's last completed state.
   */
  private async runBothLayers(
    mode: SyncMode,
    args: MirrorRunArgs,
  ): Promise<{ tickers: SyncResult; companyFacts: SyncResult }> {
    const sync = (mirror: Mirror, layer: MirrorLayer) =>
      mirror.runSync({
        mode,
        signal: args.signal,
        ...(args.onProgress ? { onProgress: (i) => args.onProgress?.(layer, i) } : {}),
      });
    const [tickers] = await Promise.allSettled([sync(this.tickers, 'tickers')]);
    if (args.signal.aborted) {
      throw tickers.status === 'rejected' ? tickers.reason : args.signal.reason;
    }
    const [companyFacts] = await Promise.allSettled([sync(this.companyFacts, 'companyfacts')]);
    if (tickers.status === 'rejected') throw tickers.reason;
    if (companyFacts.status === 'rejected') throw companyFacts.reason;
    return { tickers: tickers.value, companyFacts: companyFacts.value };
  }

  /** Combined status of both layers, for the verify script and operability checks. */
  async status() {
    return {
      tickers: await this.tickers.status(),
      companyFacts: await this.companyFacts.status(),
    };
  }

  async close(): Promise<void> {
    await this.tickers.close();
    await this.companyFacts.close();
  }
}
