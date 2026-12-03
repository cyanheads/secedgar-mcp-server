---
name: secedgar-guide
description: Route SEC EDGAR research across the secedgar_* tools — which ownership tool answers each who-holds-what question, where CIKs, accession numbers, CUSIPs, fund series IDs, and filer CIKs come from, how XBRL period keys relate to fiscal years, and the coverage limits to check before calling a filing, figure, or holder absent. Use when answering questions about a company's SEC filings, financials, insiders, institutional or 5% holders, or fund portfolios with secedgar_* tools.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.1"
---

## Scope

Every filing on EDGAR from 1993, the XBRL facts filers tag in their financial statements, and the structured ownership disclosures: Form 4, 13F-HR, SCHEDULE 13D/13G, and NPORT-P. Keyless and read-only.

Not here: market prices, quotes, or returns (the only prices are the per-share prices on Form 4 transactions), estimates, and companies that do not file with the SEC. A figure no filer tagged in XBRL, such as anything from before XBRL or a number that appears only in MD&A prose, is read from the filing text with secedgar_get_filing: its `find` opens the page at a phrase naming the figure (`net revenue retention`) and lists every place the phrase occurs, where `section` reaches only headings and lines that start with the value.

## Identifiers

| Identifier | Comes from | Goes to |
|:-----------|:-----------|:--------|
| CIK (up to 10 digits) | secedgar_company_search, from a ticker (a former one too), name, or CIK; a name with no ticker-file entry is looked up in EDGAR's entity index, and a private company's possible parents come back in the not-found error's `data.parents`. A `resolvedAs` note says when the input was read as something else, such as a former ticker | any company, issuer, filer, or fund input, and secedgar_get_filing's `cik` |
| Accession number (`0000320193-23-000106`) | filing rows of secedgar_company_search and secedgar_search_filings, and the `accession_number` on every data row | secedgar_get_filing. Its first ten digits name the submitter, often a filing agent, so never read the company's CIK off it |
| Concept (`eps_diluted`) or raw tag (`NetIncomeLoss`) | secedgar_search_concepts, which also reverse-maps a raw tag to its friendly name | secedgar_get_financials, secedgar_compare_companies, secedgar_fetch_frames |
| Frame period (`CY2024`, `CY2024Q2`, `CY2024Q4I`) | written directly; the `I` suffix marks a balance-sheet instant | secedgar_fetch_frames |
| Filer CIK | rows of secedgar_find_holders | secedgar_get_institutional_holdings, with the same quarter |
| CUSIP (9 characters, one per share class) | positions returned by secedgar_get_institutional_holdings or secedgar_get_fund_holdings; no tool maps a ticker to a CUSIP | secedgar_find_holders, or a quoted term in secedgar_search_filings |
| Fund series ID (`S` plus 9 digits) | secedgar_company_search on a fund ticker, the `series_required` error, or the header of an NPORT-P report | secedgar_get_fund_holdings |
| 8-K item code (`2.02`; legacy `12`) | the `secedgar://filing-types` resource | secedgar_get_material_events |
| `df_<id>` | the `dataset` handle on a data tool's response | secedgar_dataframe_describe, then secedgar_dataframe_query |

## Gates

### Before reporting something absent

- **XBRL tagging phased in from 2009.** Earlier years appear only as comparatives restated in later filings, so they are sparse. No financial facts for a year means the year was never tagged, not that the company did not report the line. Read the 10-K or 10-Q text instead.
- **Foreign private issuers file 20-F or 40-F**, where a domestic company files 10-K, and many report under `ifrs-full`. Check those forms before saying no annual report exists, and on `no_concept_data` retry with the taxonomy its hint names. secedgar_fetch_frames holds no IFRS filers at all, so a cross-company screen silently leaves them out.
- **A secedgar_fetch_frames `no_data` covers one tag.** A friendly name maps to several tags and one call reads the first; revenue's current tag has no annual frame before CY2014. Query each tag the error lists in `unqueried_tags` before calling a period empty.
- **Structured coverage has start dates.** Form 4 XML starts in mid-2003. SCHEDULE 13D/13G XML starts 2024-12-18; earlier stakes are legacy `SC 13D` / `SC 13G` text filings, so a forms filter spanning that date must list both spellings.
- **Ownership filings lag their period.** A 13F-HR is due 45 days after its quarter ends, so a quarter still inside that window holds only the managers that filed early. An NPORT-P publishes about two months after its period. Managers under $100M in 13(f) securities file no 13F, and a 13F-NT means another manager reported the holdings.
- **Without a quarter, secedgar_get_institutional_holdings reads only the recent submissions window**: the filer's last year or 1,000 filings, whichever holds more. Name the quarter for a manager whose latest 13F-HR is older.
- **Fiscal Q4 is not a quarterly fact.** A quarterly series skips the calendar quarter a filer's fiscal Q4 spans. Derive that quarter as the annual total minus the three reported quarters, as the caveat says, instead of reporting it missing.

### Before stating a number

- **Label each value by its period end, never by `fiscal_year`.** On secedgar_get_financials rows, `fiscal_year` and `fiscal_period` (`source_filing_fy` / `source_filing_fp` in the dataframe) belong to the filing that reported the value, and a restated comparative carries the later filing's year. Key time on `end` (`period_end` in the dataframe). That dataframe also names `company` as `entity_name` and `start` as `period_start`.
- **A `CY` key is SEC's calendar frame, not a fiscal-year label.** One column of secedgar_compare_companies holds fiscal years that end on different dates. Name each company's fiscal year from the cell's `period_end`.
- **Derived metrics are not concepts.** Free cash flow is `operating_cash_flow` − `capex`, EBITDA is `operating_income` + `depreciation_amortization`, and working capital is `current_assets` − `current_liabilities`. `debt` is long-term debt only, and no concept gives total debt.
- **Search totals are lower bounds** unless `total_is_exact` is true. Full-text search stops at 10,000 hits, so count a large set by splitting the date range.
- **Check whether a dataframe is complete** before presenting an aggregate as the whole population: secedgar_dataframe_describe reports `truncated`. secedgar_find_holders reads at most 500 13F filings, and secedgar_get_insider_transactions parses at most 100 Form 4 filings.
- **Insider "sale" and "purchase" are open-market trades only** (codes S and P). Tax withholding (F), gifts (G), awards, and exercises appear only under `all`; total every disposal with `direction`. The date bounds filter filing dates, and a Form 4 is filed after its trade, so filter on `transaction_date` for when trades happened and let the window run past the period end.
- **Forms filters differ between tools.** secedgar_company_search matches forms exactly, so `10-K` leaves out `10-K/A`. secedgar_search_filings's `10-K` also returns `10-K/A`. Check a row's form before reading it as the annual report.

## Workflows

### Ownership: which tool answers which question

| Question | Tool, and its input | Notes |
|:---------|:--------------------|:------|
| What did officers, directors, or 10% owners trade? | secedgar_get_insider_transactions, the issuer | Form 4 and 4-A. Forms 3 and 5 only through secedgar_search_filings plus secedgar_get_filing |
| What did one person or fund trade as an insider, across companies? | secedgar_get_insider_transactions with `role` `reporting_owner`, the filer's CIK | A person resolves only by CIK. Each row names its issuer; the default role reads a company's own insiders |
| Who holds 5% or more, and with what intent? | secedgar_get_beneficial_owners, the issuer | A 13D states a purpose; a 13G is passive and has none. Percent of class is per reporting person and never sums across a joint filing |
| Which institutional managers hold it? | secedgar_find_holders, the issuer and its CUSIP | Unranked; open a position with secedgar_get_institutional_holdings and the filer CIK for size |
| What does one manager hold? | secedgar_get_institutional_holdings, the manager | Never the issuer: an operating company files no 13F |
| What does one fund hold? | secedgar_get_fund_holdings, the fund ticker or series ID | One series per report; a multi-fund trust needs the series |
| Which funds hold it? | secedgar_search_filings, the CUSIP in quotes as the query and forms `NPORT-P` | No dedicated tool, and the hits are a relevance-ordered sample, not a complete list. Each hit names the registrant trust; the report's header names the series for secedgar_get_fund_holdings |

**Getting a CUSIP.** secedgar_find_holders is precise only with a CUSIP, and a name search both over- and under-matches. Read one off any position that already holds the security: secedgar_get_institutional_holdings for a broad manager such as VANGUARD GROUP INC (CIK `0000102909`; when its latest quarter is a 13F-NT, an earlier quarter still lists the positions), then a query on its dataframe filtering `issuer_name`; or secedgar_get_fund_holdings for a broad index fund such as VOO when the company is in the S&P 500. A multi-class issuer has one CUSIP per class, so run secedgar_find_holders once per class.

### Matching and paging rules

**Company names and tickers.** secedgar_company_search, and a `ticker:` term in secedgar_search_filings, read a multi-class ticker in either form (`BRK-B`, `BRK.B`) and an uppercase ticker as market-data feeds write it: venue-coded (`UEC.N`), a preferred class run together (`CFGPH`), or a class root (`GLOP`). A former ticker resolves to the company that last held it (`AMRK` finds Gold.com). A ticker is the fastest lookup. A name matches current and former names, an exact match ahead of one the query only starts or appears in, and never from inside a word (`SY Bancorp` does not find Embassy Bancorp). Exact and starts-with matches ignore commas, periods, apostrophes, extra spaces, and the spaces between single initials (`U.S. Bancorp` finds US BANCORP; `JM Smucker` finds J M SMUCKER Co). The corporate suffix (Inc, Corp, Co, Ltd, PLC, LLC, LP, N.V., S.A., AG, SE) can be left off (`Rio Tinto` lists both the Ltd and the PLC) or spelled out (`Corporation` finds `Corp`), but Corp, Inc, Co, and Ltd stay distinct, since separate registrants can differ only by which one they use. When nothing else matches, the words may come in another order (`Charles Schwab` finds SCHWAB CHARLES CORP).

**Where secedgar_get_filing's `section` lands.** The first match wins, in this order: a heading equal to the value, or whose title after its Item or Part marker equals it; the first Item or Part heading containing it; a document line equal to it (a subheading the outline omits), unless the line labels a table row or heads a table's columns; the first other heading containing it; a table-row label equal to it; a document line starting with it, or a table row with a cell that opens on it and a figure (`Net income $57.0B`); a table's column-header row whose first cell equals it (`Proposal→Voting options→Vote requirement`). In a proxy statement (DEF 14A and its variants), whose ITEM headings are ballot proposals, the first heading of any kind containing the value comes before both document-line steps. Within each heading step a body heading beats a table-of-contents row, which lands only when nothing else at that step matches, and a row that links to its section lands on that section; an Item or Part table-of-contents row that only contains the value, and whose title opens on it, gives way to the document line equal to or starting with the value (a cross-reference index row to the section it indexes), under the notice `No detected heading outside the table of contents matches section '<value>', so this page starts at the first document line that does.`; table-of-contents rows and wrapped cross-references are never line landings. A leading 20-F sub-item label (`3D.`, `B.`) on a heading or line is ignored, so `risk factors` reaches `3D. RISK FACTORS`; the value itself is matched as given. A value ending in a number matches only that number, the number alone first: `item 9` reaches Item 9 — a table-of-contents row for it included — ahead of Items 9A–9C, `item 1` reaches Item 1 and then Item 1A, never Items 10–16, and `part i` never reaches Part II. The steps comparing a whole heading or line also ignore the punctuation between an Item or Part marker and its title (`Item 1A Risk Factors` reaches `Item 1A. – Risk Factors`), so a heading copied from the outline resolves with or without the filing's non-breaking spaces and curly quotes.

**secedgar_get_filing's `find`.** The page opens at the first occurrence at or after offset: at its line's start when that is at most 200 characters earlier, else at the first word starting within those 200. The match is a plain substring, so a phrase broken across a line still matches; there are no patterns or whole-word matches. The default 50,000-character page typically holds a 10-K's business overview, risk factors, and MD&A.

**Paging and sorting secedgar_search_filings.** Under sort=relevance on a 2001-onward search, EDGAR indexes each document of a filing separately and pages by document, so a page lists the filings among its `limit` documents, possibly fewer than `limit`, and a filing whose matching documents straddle a page edge recurs on the next page; stepping by `next_offset` never skips one. Everywhere else the offset indexes the filings this call assembled: one 100-document full-text window for date sorts and ticker:/cik: scope, the whole match set on a pre-2001 archive path, or both on a range crossing 2001-01-01. Date sorts reorder only that window, so for the newest filings of a broad search add ticker:/cik: scope or narrow the query; relevance weights term-match strength over recency. Query terms are ANDed unless joined by OR. The pre-2001 local scan honors the same phrase, OR, exclusion, and wildcard syntax as full-text search.

**Concepts in secedgar_compare_companies.** Spellings of one concept count once toward the 8-concept cap, and an unrecognized name does not count.

### Dataframes

Data tools stage their full result as a `df_<id>` table, named by the response's `dataset` handle, on one canvas that every secedgar_* call shares. Call secedgar_dataframe_describe with the `dataset` name the producing tool returned to get the table's column names before writing SQL, then secedgar_dataframe_query with one read-only SELECT. Describe without a name lists the active tables, except over HTTP with auth none, where every caller shares one canvas and that listing is refused. Tables from different tools join where they share a key: 13F positions, NPORT-P positions, and blockholder rows on `cusip`; insider and blockholder rows on `issuer_cik`. Insider rows carry no `cusip` and 13F rows no `issuer_cik`. Under `role` `reporting_owner`, an insider row's `issuer_cik` is its own filing's issuer, so that join reads across companies. A table expires a fixed time after it is staged (a day by default), and queries do not extend it; `missing_table` means the name is wrong or the table expired: check it against the `dataset` name, and run the source tool again for an expired one. A deployment without a canvas, such as the MCPB bundle, returns results inline only.
