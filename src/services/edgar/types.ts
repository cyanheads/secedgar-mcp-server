/**
 * @fileoverview Domain types for SEC EDGAR API responses and internal data structures.
 * @module services/edgar/types
 */

/** CIK resolution result from company_tickers.json lookup. */
export interface CikMatch {
  cik: string;
  /** SEC fund class ID (e.g. "C000092055"). Present only for ETF/mutual-fund tickers resolved via company_tickers_mf.json. */
  classId?: string;
  /**
   * The CIK that held this listed symbol last before the match did (#237). A company that
   * reorganizes under a new registrant leaves its older reports there: `XOM`'s annual figures are
   * EXXON MOBIL CORP's. The holder can as well be an unrelated company, as `earlierHolderReading`
   * lets a caller see.
   */
  earlierHolderCik?: string;
  /**
   * Earlier-holder wording for the match's listed symbol (`XOM was earlier the ticker of …`),
   * carried on CIK and name lookups as well as ticker lookups so `newRegistrantCaveat` can name
   * the prior CIK without forcing a `resolvedAs` banner on an exact CIK lookup (#359).
   */
  earlierHolderReading?: string;
  exchange?: string;
  /**
   * The former listed name the input matched (#352), whatever `name` the company goes by now.
   * Present only for that match, whose `reading` therefore reads a name, never a ticker.
   */
  listedAs?: string;
  name?: string;
  /**
   * How the input was read, for a match that is more than a current listing or name hit: a ticker
   * spelling the file does not list (`UEC.N read as UEC (URANIUM ENERGY CORP)`, `GLOP read as
   * GasLog Partners LP (GLOP-PA, GLOP-PB, GLOP-PC)`, #235); a former ticker (`AMRK read as a
   * former ticker of Gold.com, Inc. (GOLD, CIK 0001591588) as late as 2025-12 in SEC's ticker
   * file`) or a listed one's earlier holders (`XOM was earlier the ticker of EXXON MOBIL CORP (CIK
   * 0000034088) …`, #237); a match in EDGAR's entity index (#236); or a name the file used to list
   * the company under (`'Twitter' read as TWITTER, INC. (CIK 0001418091), listed in SEC's ticker
   * file as late as 2023-02`, #352). Absent for every other match.
   */
  reading?: string;
  /** SEC fund series ID (e.g. "S000002839"). Present only for ETF/mutual-fund tickers resolved via company_tickers_mf.json. */
  seriesId?: string;
  ticker?: string;
}

/** Submissions API response (data.sec.gov/submissions/CIK*.json). */
export interface SubmissionsResponse {
  /** Optional identity fields validated when company_search projects them. */
  addresses?: unknown;
  category?: unknown;
  cik: string;
  ein?: unknown;
  entityType: string;
  /** Listed exchanges. SEC returns `null` elements for entities with no listed exchange (e.g. private or pre-IPO filers). */
  exchanges: Array<string | null>;
  filings: {
    recent: FilingsRecent;
    files: Array<{ name: string; filingCount: number; filingFrom: string; filingTo: string }>;
  };
  /** Fiscal year end (MMDD). `null` for filers SEC records no fiscal year end for. */
  fiscalYearEnd: string | null;
  formerNames?: unknown;
  name: string;
  phone?: unknown;
  sic: string;
  sicDescription: string;
  stateOfIncorporation?: string;
  tickers: string[];
}

/**
 * Parallel arrays from the submissions API filings — both the inline `recent`
 * window and the older archive pages (`filings.files[].name`, e.g.
 * `CIK0000320193-submissions-001.json`). An archive page is a flat parallel-array
 * object at the JSON root carrying the same columns as `recent`. The six required
 * arrays, `items` (8-K item codes), and `acceptanceDateTime` (13F amendment
 * ordering) are consumed; the optional rest document the real shape.
 */
export interface FilingsRecent {
  acceptanceDateTime?: string[];
  accessionNumber: string[];
  act?: string[];
  core_type?: string[];
  fileNumber?: string[];
  filingDate: string[];
  filmNumber?: string[];
  form: string[];
  isInlineXBRL?: number[];
  isXBRL?: number[];
  isXBRLNumeric?: number[];
  items?: string[];
  primaryDocDescription: string[];
  primaryDocument: string[];
  reportDate: string[];
  size?: number[];
}

/**
 * Provenance of a `secedgar_search_filings` result row — which EDGAR backend
 * served it. `efts` is the full-text index (2001-present); `submissions` and
 * `full-index` are the pre-2001 archive paths (#77).
 */
export type FilingSource = 'efts' | 'submissions' | 'full-index';

/**
 * One filing row parsed from a quarterly EDGAR full-index `master.idx`
 * (`edgar/full-index/{year}/QTR{n}/master.idx`) — the pipe-delimited
 * `CIK|Company Name|Form Type|Date Filed|Filename` manifest of every filing
 * accepted that quarter, available back to 1993 QTR1. This is the pre-2001
 * unscoped browse source: the EFTS full-text index only reaches 2001, but the
 * quarterly indexes reach 1993.
 */
export interface FullIndexEntry {
  /** Dashed accession number, derived from the manifest filename. */
  accessionNumber: string;
  /** Zero-padded 10-digit CIK. */
  cik: string;
  companyName: string;
  /** Filing date, YYYY-MM-DD. */
  filingDate: string;
  form: string;
}

/** EFTS full-text search response. */
export interface EftsResponse {
  hits: {
    hits: EftsHit[];
    total: { value: number; relation: string };
  };
  query: { from: number; size: number; query: string };
}

export interface EftsHit {
  _id: string;
  /** Relevance on a search with terms; null on a browse. */
  _score?: number | null;
  _source: {
    adsh: string;
    ciks?: string[];
    display_names?: string[];
    file_date: string;
    file_description?: string;
    file_num?: string[];
    file_type?: string;
    film_num?: string[];
    form?: string;
    biz_locations?: string[];
    inc_states?: string[];
    items?: string[];
    period_ending?: string | null;
    root_forms?: string[];
    sequence?: number;
    sics?: string[];
    xsl?: string | null;
  };
}

/**
 * EFTS entity-autocomplete response (`search-index?keysTyped=`). Distinct from
 * `EftsResponse`: it resolves a typed name to filer ENTITIES (any EDGAR filer, not
 * just ticker-backed registrants), so each hit's `_id` is the bare CIK and `_source`
 * carries the entity display name and a prominence `rank` — not a filing document.
 */
export interface EftsEntityAutocompleteResponse {
  hits: {
    hits: EftsEntityHit[];
    total?: { value: number; relation: string };
  };
}

export interface EftsEntityHit {
  /** Bare (non-zero-padded) CIK of the matched entity. */
  _id: string;
  _source: {
    /** Entity display name, with a listed entity's tickers appended (e.g. "SCHWAB CHARLES CORP (SCHW, SCHW-PJ, SCHW-PD)"). */
    entity: string;
    /** SEC prominence weight. Deliberately NOT used to auto-select a match — two entities can share a legal name under different CIKs. */
    rank?: number;
    /** A listed entity's tickers, comma-separated (e.g. "SCHW, SCHW-PJ, SCHW-PD"); undocumented by SEC, absent for an entity with none. */
    tickers?: string;
  };
}

/** Filing index JSON response. */
export interface FilingIndex {
  directory: {
    name: string;
    item: Array<{ name: string; type: string; size: string; 'last-modified': string }>;
  };
}

/** XBRL companyconcept API response. */
export interface CompanyConceptResponse {
  cik: number;
  description?: string;
  entityName: string;
  label: string;
  tag: string;
  taxonomy: string;
  units: Record<string, CompanyConceptUnit[]>;
}

export interface CompanyConceptUnit {
  accn: string;
  end: string;
  filed: string;
  form: string;
  /** Fiscal period of the source filing. Null on filings that encode none (a DEF 14A). */
  fp: string | null;
  frame?: string;
  /** Fiscal year of the source filing. Null on filings that encode none (a DEF 14A). */
  fy: number | null;
  start?: string;
  val: number;
}

/**
 * One concept inside a companyfacts payload — the per-tag entry under
 * `facts[taxonomy][tag]`, carrying the same `units` map the companyconcept API
 * returns for that tag on its own.
 */
export interface CompanyFactsConcept {
  description?: string;
  label?: string;
  units: Record<string, CompanyConceptUnit[]>;
}

/**
 * XBRL companyfacts API response — every fact a filer has reported, keyed by
 * taxonomy then tag. The same payload shape appears as one `CIK*.json` entry
 * inside SEC's `companyfacts.zip` bulk archive, which the mirror ingests.
 * SEC serves `cik` as a number for some filers and as a zero-padded string for
 * others (#263).
 */
export interface CompanyFactsResponse {
  cik?: number | string;
  entityName?: string;
  facts: Record<string, Record<string, CompanyFactsConcept>>;
}

/** XBRL frames API response. */
export interface FramesResponse {
  ccp: string;
  data: FrameEntry[];
  description?: string;
  /**
   * Set by the local mirror's frame assembly, which reads each fact's form and
   * applies the per-filer holder-form rules: a proxy-held frame answers with the
   * filer's reporting-form fact (#123), and a 10-Q's trailing-twelve-month row
   * drops out of an annual frame (#142). SEC's frames endpoint carries no form,
   * so a live response leaves it unset.
   */
  holderFormsResolved?: boolean;
  label: string;
  pts: number;
  tag: string;
  taxonomy: string;
  uom: string;
}

export interface FrameEntry {
  accn: string;
  cik: number;
  end: string;
  entityName: string;
  loc: string;
  /** Period start date — present for duration frames, absent for instant frames. */
  start?: string;
  val: number;
}

/** Financial statement grouping for XBRL concepts. */
export type ConceptGroup =
  'income_statement' | 'balance_sheet' | 'cash_flow' | 'per_share' | 'entity_info' | 'banking';

/** XBRL taxonomy a concept belongs to. */
export type ConceptTaxonomy = 'us-gaap' | 'ifrs-full' | 'dei';

/** An alternate-semantics XBRL tag related to a concept, with the reason it differs. */
export interface RelatedTag {
  /** How this tag differs semantically from the mapped tag (e.g. "includes restricted cash"). */
  note: string;
  /** XBRL tag a meaningful share of filers report this metric under instead. */
  tag: string;
}

/**
 * How a concept's tag array is walked when a filer reports more than one of its
 * tags.
 *
 * `priority` — the declared order is semantic: index 0 is the preferred
 * definition and wins every frame it reports, lower tags only filling frames it
 * does not cover. Correct whenever the tags mean different things and one of
 * them is the answer to the concept (revenue's gross/net variants, the
 * trade-only vs trade-and-other receivable captions).
 *
 * `coverage` — the tags are interchangeable alternates that filers choose
 * between rather than a ladder, so the one this filer actually maintains wins:
 * whichever covers the most standard calendar periods, with the declared order
 * breaking a tie. The losers then drop out rather than filling the winner's
 * gaps: alternates are not interchangeable value by value, and the filers
 * reporting both disagree on the years they overlap. Only correct when no fixed
 * order can be right, because filers split in both directions (#101).
 *
 * `priority` stays the default and coverage is opt-in per concept, because
 * coverage is wrong as a general rule and SEC's own data says so. Molson Coors
 * (TAP) tags eleven calendar years under `SalesRevenueGoodsNet`, which SEC
 * retired in 2018, and ten under the assessed-tax-inclusive element against five
 * under `Revenues` — so ranking `revenue` by coverage hands that filer either an
 * eight-year-dead tag or its gross-of-excise line, replacing the continuous net
 * series (CY2016-CY2019 at 6,597 / 13,472 / 13,338 / 13,009 million) with values
 * roughly a fifth lower. Smucker (SJM) and Spotify (SPOT) survive it only on a
 * coincidental tie in period count. Coverage answers "which element does this
 * filer maintain", which is the question only when the elements mean the same
 * thing; where they mean different things, the array order is the answer and
 * period count is noise.
 */
export type TagSelection = 'coverage' | 'priority';

/** Friendly concept name mapping. */
export interface ConceptMapping {
  /**
   * Other spellings that resolve to this concept, keyed like its name: the label
   * (`capital_expenditures`), or the label without its sign qualifier
   * (`income_tax_expense` for `Income Tax Expense (Benefit)`). Each has one
   * reading, so a spelling that could name another concept (`eps`, `total_debt`)
   * is never one. Lookup and search only — the concept listings never show them.
   */
  aliases?: readonly string[];
  /** Clarifies the concept's scope when its label alone is ambiguous. */
  description?: string;
  group: ConceptGroup;
  /**
   * How to pick among `ifrsTags` for a filer reporting several of them. Defaults
   * to `priority`. Scoped to the IFRS array on purpose — the us-gaap `tags` of
   * the same concept can be a genuine priority ladder even when its IFRS
   * counterparts are alternates.
   */
  ifrsTagSelection?: TagSelection;
  /**
   * IFRS tag variants for this concept (used when taxonomy === 'ifrs-full').
   * When present, these replace `tags` for IFRS lookups so friendly names resolve
   * correctly against ifrs-full filers (e.g. Spotify's 20-F filings).
   */
  ifrsTags?: string[];
  label: string;
  /**
   * Alternate-semantics us-gaap tags a meaningful share of filers report instead of
   * this metric's own. NOT pure synonyms of `tags` (those differ
   * historically but mean the same thing) — these carry a different definition
   * (e.g. cash incl. restricted cash, equity incl. noncontrolling interest), so they
   * are deliberately kept OUT of `tags` to avoid conflating them into
   * `secedgar_get_financials`' first-non-null fallback chain. Never read in the
   * concept's place: `secedgar_fetch_frames` and `secedgar_search_concepts` list
   * them, and `get_financials`, `get_snapshot`, and `compare_companies` name each one
   * the filer reports past where the concept's own tags stop, in this order (#258, #319).
   */
  relatedTags?: RelatedTag[];
  /**
   * Set when `relatedTags` holds exactly the two parts of the total `tags` names
   * (current and noncurrent notes), so the two add up to the concept at a period end
   * both report. A caveat naming both says so (#319). Read through `totalPartsFor`;
   * no tool output carries it.
   */
  relatedTagsAreParts?: true;
  tags: string[];
  taxonomy: ConceptTaxonomy;
  unit: string;
}
