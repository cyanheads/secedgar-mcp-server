<div align="center">
  <h1>@cyanheads/secedgar-mcp-server</h1>
  <p><b>Query SEC EDGAR filings, XBRL financials, and company data via MCP. STDIO or Streamable HTTP.</b>
  <div>16 Tools (+1 opt-in) • 2 Resources • 1 Prompt</div>
  </p>
</div>

<div align="center">

[![npm](https://img.shields.io/npm/v/@cyanheads/secedgar-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/secedgar-mcp-server) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/secedgar-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/secedgar-mcp-server/releases/latest/download/secedgar-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22secedgar-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fsecedgar-mcp-server%22%5D%2C%22env%22%3A%7B%22EDGAR_USER_AGENT%22%3A%22YourName%20your-email%40example.com%22%7D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://secedgar.caseyjhand.com/mcp](https://secedgar.caseyjhand.com/mcp)

</div>

---

## Overview

SEC EDGAR filings, financials, and ownership data. Look up companies by ticker, name, or CIK, search filings back to 1993, compare financials across companies, and trace ownership through insider trades, 13F holdings, 13D/13G blockholders, and fund portfolios. No API key required.

### Tools

| Tool | Description |
|:---|:---|
| `secedgar_company_search` | Find companies and retrieve entity info with optional recent filings |
| `secedgar_search_filings` | Search EDGAR filings since 1993: full text from 2001, archive browse before that |
| `secedgar_get_filing` | Fetch a filing's metadata and document text, paged, by section, or at a phrase |
| `secedgar_get_financials` | Get historical XBRL financial data for one company and concept |
| `secedgar_get_snapshot` | One-call financial profile: the latest value of every supported concept |
| `secedgar_get_material_events` | 8-K filings with item codes decoded and filterable |
| `secedgar_get_insider_transactions` | Form 4 / 4/A insider transactions parsed from ownership XML, of an issuer's insiders or of one insider across issuers |
| `secedgar_get_institutional_holdings` | 13F-HR quarterly holdings of one institutional manager |
| `secedgar_find_holders` | Reverse 13F lookup: which managers reported holding an issuer |
| `secedgar_get_beneficial_owners` | 5%+ blockholders of an issuer from structured SCHEDULE 13D / 13G filings, or a holder's own 13D/13G stakes across issuers (`role: "filer"`) |
| `secedgar_get_fund_holdings` | ETF and mutual fund portfolio holdings from the quarterly NPORT-P report |
| `secedgar_fetch_frames` | One XBRL concept × one period across every reporting company |
| `secedgar_compare_companies` | Compare named companies across several concepts, aligned on fiscal years or calendar quarters |
| `secedgar_search_concepts` | Discover supported XBRL concept names, reverse-lookup a raw tag, or search the raw tags a specific filer reports |
| `secedgar_dataframe_describe` | Describe canvas dataframes by `name` with provenance, TTL, and schema; the nameless listing is refused over HTTP with auth none |
| `secedgar_dataframe_query` | Run a single-statement SELECT across dataframes |
| `secedgar_dataframe_drop` | Drop a canvas dataframe by name; opt-in via `EDGAR_DATAFRAME_DROP_ENABLED=true` |

### Resources

| Resource | Description |
|:---|:---|
| `secedgar://concepts` | XBRL financial concepts grouped by statement, mapping friendly names to XBRL tags |
| `secedgar://filing-types` | Common SEC filing types, plus the 8-K item-code tables for both numbering regimes |

`secedgar_search_concepts` serves the same concept catalog to tool-only clients.

### Prompts

| Prompt | Description |
|:---|:---|
| `secedgar_company_analysis` | Structured analysis of a company's SEC filings: financial trends, risk factors, material events |

### Skills

| Skill | Description |
|:---|:---|
| `secedgar-guide` | Which tool answers each ownership question, where CIKs, accession numbers, CUSIPs, and fund series IDs come from, and the coverage limits to check before reporting data absent |

The skill ships in `skills/secedgar-guide/SKILL.md`. Plugin hosts load it from the package, and MCP clients that support the Skills extension read it from the server as `skill://secedgar-guide/SKILL.md`.

## Capability reference

### `secedgar_company_search` <sub>tool</sub>

- `query` takes a ticker (equities, ETFs, mutual funds), a current or former company name, or a CIK; `include_filings` (default on) adds up to `filing_limit` filings (default 10; a value up to 1,000 is served at the 50 inline cap), filtered by `forms`, `filed_after`, and `filed_before`
- An uppercase ticker also resolves as market-data feeds write it: venue-coded (`UEC.N`), a preferred class run together (`CFGPH`), or a root listed only as share classes (`GLOP`); `resolvedAs` says how it was read (`UEC.N read as UEC (URANIUM ENERGY CORP)`), and a non-US listing such as `7203.T` fails `no_match` with a note that EDGAR indexes SEC registrants by US ticker, name, or CIK
- A ticker SEC's file no longer lists resolves to the company that held it last (`AMRK` → Gold.com, Inc.), and a listed ticker an earlier company held names that company in `resolvedAs` (`XOM`). A name whose words are in another order also matches when nothing else does (`Charles Schwab` → SCHWAB CHARLES CORP)
- A name SEC's ticker file lacks is looked up in EDGAR's entity index of every filer, which holds filers with no ticker (`Exxon Mobil` → EXXON MOBIL CORP, `resolvedAs` saying so), then among the names that file used to list, for a company delisted or renamed since (`Aetna` → AETNA INC /PA/). A private company found only in a 10-K's subsidiaries exhibit (EX-21) fails `no_match` with the filers of that exhibit in `data.parents`
- Returns SIC code, exchanges, fiscal year end, and state of incorporation, plus `series_id` / `class_id` for a fund ticker; fails as `no_match` (with near matches in `data.suggestions`) or, for a name matching several companies, `ambiguous_company`, listing up to 10 by CIK, name, and ticker to retry with, plus the full count in `total_matches`
- A date or form filter can reach into the archive (up to 10 pages); `history_scanned_through` reports how far it got, `older_filings_unexamined` whether older filings in the requested range went unread, and a cap-ended scan sets `truncated` and names `filed_before` to continue

---

### `secedgar_search_filings` <sub>tool</sub>

- Full-text `query`: terms are AND'd, `"phrases"` and `wildcard*` match, `-x` and `NOT x` exclude, parentheses group, and `OR` binds tighter than AND; punctuation standing alone is dropped. From 2001 on a search takes one `OR` group, `*` only on a required word, and `NEAR(n)` only between two plain words; a query it can't evaluate fails as `unsupported_query_syntax`, whose message and `error.data.searches` give the searches to run instead (`NEAR()` is refused before 2001)
- `forms` spellings with one reading are searched as EDGAR's form name (`Form 4` as `4`, `10K` as `10-K`) and disclosed in `notice`, here and on `secedgar_company_search`; an empty result for an unfamiliar name lists the common forms near it
- One `ticker:` / `cik:` term in `query` scopes the search (it fails as `unsupported_entity_scope` when led by `-` or `NOT` or joined by a second; enclosing `()` or `""` wrappers around the token are peeled cleanly). Or browse by `forms` and/or entity with no query; `filed_after` / `filed_before` work alone (a lone `filed_after` runs through today, a lone `filed_before` starts at 2001-01-01, or at 1993-01-01 before 2001); `limit` up to 100 (default 20; a value up to 1,000 is served at 100), `offset` up to 9,999, with `next_offset` naming the next page; `sort: "relevance"` on a non-split 2001-onward search (with or without `ticker:` / `cik:` scope) pages EDGAR server-side, where offsets reach 9,900 (a page of 100 there ends at its 10,000-document cap) and a deeper one fails as `offset_out_of_range`
- Full text covers 2001 onward; earlier ranges back to 1993 come from the archives (dates before 1993-01-01 are not scanned on the full-index path and carry a notice), where free text needs `ticker:` / `cik:` scope and reads up to 50 documents (`scan` reports the counts)
- `ticker:` takes the spellings `secedgar_company_search` resolves, and `effectiveQuery` names the CIK it scoped to and how a market-data spelling was read (`CIK 0001334933, UEC.N read as UEC (URANIUM ENERGY CORP)`)
- 8-K and 8-K/A rows carry `items`, decoded as `secedgar_get_material_events` decodes them (`[]` when EDGAR records none; absent on other forms and on full-index rows, whose index lists none), and the dataframe adds `item_codes`, `item_labels`, and `item_regime` (null on rows without items), so a cross-company item screen filters its `item_codes`
- One row per filing, tagged with `source` (`efts`, `submissions`, `full-index`); full-text rows list `matched_documents` (filenames for `secedgar_get_filing`, which can't read the PDFs among them); the response carries `total`, `form_distribution`, `total_is_exact`, and `total_documents` for full-text searches
- `next_offset` is the next page's offset (in `offset`'s unit: documents under `sort: "relevance"` on a 2001-onward search that is not split by forms, the call's assembled filings elsewhere) and is absent on the last page; a relevance page is last when `offset + limit` reaches an exact `total_documents`. `truncated` and the paging notice appear only when filings lie past the page; when no `next_offset` reaches them (a date-sorted or split-forms window short of the match set, an archive or scan cap, offset 9,900), the notice says how to narrow

---

### `secedgar_get_filing` <sub>tool</sub>

- `accession_number` in dash or 18-digit form, optional `cik` to speed the lookup, `document` for an exhibit, `include_xbrl` for XBRL artifacts; `content_limit` 1,000–200,000 characters per page (default 50,000; up to 1,000,000 is served at 200,000)
- Page with `offset` / `next_offset` until `content_truncated` is false, jump with `section` (a heading such as `item 1` or `part i`), or open at a phrase with `find` (`net revenue retention`), which lists up to 20 `occurrences` with context and counts them all in `occurrences_total`; a phrase with no occurrence at or after `offset` fails as `phrase_not_found`. Drop `section` or `find` to page on: `section` outranks `offset`, and under `find`, `offset` is where the search starts. The first page of a truncated document carries an `outline` of up to 50 headings with offsets
- Document text prints each HTML table row on one line with its cells tab-separated, so a statement's labels stay apart from their figures; a row whose text sits in a single cell, such as a filer's paragraphs set in a table, keeps its own line breaks
- `documents` splits the filing into primary, exhibits, and auxiliary; a PDF primary (SEC comment letters) reads as EDGAR's own text extract when the filing has one, and `notice` says so; a `binary` entry (scan, PDF, archive) named as `document`, or a filing with no readable text, fails as `binary_document`, and a `section` miss returns `section_not_found` with the outline
- A structured XML form the filer's submissions feed records through SEC's stylesheet (a recent Form 4, SCHEDULE 13D, or NPORT-P) reads as SEC renders it, with its labels and line breaks, so `section` reaches its Items; `documents` still lists the raw XML, which `document` returns as filed. A holdings report whose raw file passes 600 KB reads as filed
- A 2000–2001 document the archive doesn't serve under its listed name (`0001.htm`) is read under its accession-prefixed name, and `document` takes either spelling; if neither is served, the full submission `<accession>.txt` is read instead and the notice says so
- Without `cik`, the filer is found through EDGAR full-text search and the accession number's prefix, then, when none of those directories serves the filing, through the filers on the filing's index page — so a pre-2001 filing made through a filing agent resolves on its own, and a full-text search outage falls back instead of failing the call
- `later_filings` lists, oldest first, the filings after this one that amend or withdraw it, read from the submissions feed's recent window with no added request: the `/A` of a 10-K, 10-KT, 10-Q, 10-QT, 20-F, or 40-F for the same period, or the `/A` or `RW` of an S-1, S-3, S-4, S-11, F-1, F-3, F-4, F-6, F-10, SF-1, or SF-3 under the same `333-` file number; the notice names them, and for a filing outside the window says how far back the window reached, whether or not it names one. A registration statement outside the window is checked on the `333-` number of the resolved filer's party block in its SEC header (a co-registrant's own suffixed number, matched exactly). It says nothing was looked for when the period cannot be read, when the filer has no `333-` number (none in the header, a number outside the `333-` series, or a feed that records no file numbers), or when the filing is newer than the cached feed, and it names a same-day amendment of such a filing as of unknown order
- A filing EDGAR shows exists (full-text search lists it, or its index page answers) whose archive listing answers 404 under every CIK tried fails `filing_not_served`, retryable, rather than `filing_not_found`, with or without `cik`; `filing_not_found` means no EDGAR source lists the accession

---

### `secedgar_get_financials` <sub>tool</sub>

- `company` (ticker or CIK) plus `concept` as a friendly name or raw XBRL tag; `taxonomy` `us-gaap` (default), `ifrs-full`, or `dei` (`shares_outstanding` resolves under `dei` for both `us-gaap` and `ifrs-full`); `period_type` `annual`, `quarterly`, `all`, or `ytd` (year-to-date values from 10-Q, 10-QT, and 6-K durations longer than a quarter and shorter than a year, keyed by `start` / `end` and never mixed with calendar-period rows); `unit` picks one SEC unit key (`ZAR`, `USD`, `USD/EUR`) when a concept is reported in several; `limit` 1–100 trims the inline series (up to 1,000 is served at 100)
- Returns a deduplicated series, newest first, one value per calendar period with `form`, `filed`, `accession_number`, `tag`, and, where a later filing revised the value, `first_reported` (`value`, `accession_number`, `filed`; dataframe columns `first_reported_value`, `first_reported_accession`, `first_reported_filed`), all in one `unit` (other units are named in `caveats`); `tags_tried` lists the tags checked, and an empty result fails as `no_concept_data` (naming callable namespaces and matching reported tags), `no_frame_data`, `no_period_data` (both pointing to `period_type: "ytd"` when cumulative interim values exist), or `no_unit_data`
- `caveats` name the years an annual series has no row for and what SEC's data holds for them, and consecutive returned values that may be on different reporting bases after a restatement that moved one by 1% or more
- When the filer reports a related us-gaap tag past where the concept's own tags stop, or in a gap inside the annual series (`ProfitLoss` for `net_income`, which includes noncontrolling interests), `caveats` name it (past the end, with its newest period, in place of the generic staleness caveat), and the `no_concept_data` and `no_frame_data` hints name it; values never change, and passing the tag as `concept` reads it. Related tags are never read under `ifrs-full` or `dei`. For `us-gaap` `revenue`, when `Revenues` exceeds the ASC 606 contract-revenue value for the newest period shown, a caveat reports both figures and points to `"Revenues"`
- Under `taxonomy: "ifrs-full"` the call also reads the filer's submissions feed once and, when SEC's XBRL data holds none of the statement facts of the filer's newest annual report (20-F or 40-F), adds a caveat saying so and pointing to `secedgar_get_filing`; a failed read only drops the caveat
- A friendly name matches in any case or separator form, in lowerCamelCase (`operatingIncome`), or spelled from its label (`capital_expenditures` for `capex`), while an exact single-word TitleCase spelling (`Equity`, `Cash`, `Revenue`) reads as a raw XBRL tag first and falls back to the friendly concept with a caveat if the raw tag has no facts; a `concept` that is neither a friendly name nor an UpperCamelCase tag fails as `unknown_concept`, with a formula for standard combinations (`free_cash_flow`, `ebitda`, `working_capital`) or up to three closest friendly names

---

### `secedgar_get_snapshot` <sub>tool</sub>

- `company`, `taxonomy` `us-gaap` (default) or `ifrs-full` (`shares_outstanding` resolves under `dei` for both), and `period_type` `annual`, `quarterly`, or `both` (default); one companyfacts read covers every supported concept, and nothing is staged as a dataframe
- Each `lines` entry reports the latest `annual` and `quarterly` value for a duration concept, or the latest `instant` value for balance-sheet and entity-info concepts, each with the `tag` it came from, under the line's `taxonomy`; concepts the filer doesn't report land in `gaps` with `tags_tried`, and a gap the other taxonomy answers adds `retry_taxonomy` and `retry_tag`, the value to pass as `taxonomy` and the tag it resolves to there; a line or gap whose related tags the filer reports past it (or a `revenue` line where `Revenues` exceeds the ASC 606 tag) gets a concept-prefixed `caveats` entry naming each such tag
- Under `taxonomy: "ifrs-full"` the call reads the filer's submissions feed once more, and a caveat says when SEC's XBRL data holds none of the statement facts of the newest annual report (the newest values then come from earlier filings)
- When the other taxonomy carries the filer's statements through a later period than the requested one, the first `caveats` entry says to retry with it (a 20-F filer read under `us-gaap` whose statements run on under `ifrs-full`)

---

### `secedgar_get_material_events` <sub>tool</sub>

- `company` plus up to 20 `items` codes, dotted (`2.02`, including `6.10`) since 2004-08-23 and single integers (`12`) before; the two regimes don't overlap, so pair them across the changeover; `filed_after` / `filed_before` work alone and reach into the archive; `limit` 1–1,000, served at 100 (default 20)
- Each filing decodes its `items` to `code`, `label`, and `regime` (`current` / `legacy`); `item_distribution` counts every code in the window, and `total_8k_scanned` against `total_matched` shows what the filter removed
- A scan that finds no 8-K says how far it read, and when the rows read hold Form 6-K reports (a foreign private issuer files 6-K in place of 8-K) it counts them and gives the `secedgar_search_filings` call that lists them
- A date window reads up to 10 archive pages; `history_scanned_through` reports how far the scan reached, `older_filings_unexamined` whether older filings in the requested range went unread, `dataset.truncated` whether pages in the window did, and a cap-ended scan notes `filed_before` to continue

---

### `secedgar_get_insider_transactions` <sub>tool</sub>

- `company` is the issuer, as a ticker, CIK, or current or former name, or with `role: "reporting_owner"` the insider who filed (unlisted filers and people also resolve by name through EDGAR's entity index); `role` is `issuer` (default) or `reporting_owner`, which reads the Form 4s that CIK filed as an insider across every issuer and takes the person and relationship from the owner entry matching it; a name matching several companies fails as `ambiguous_company`, listing up to 10 by CIK, name, and ticker to retry with, plus the full count in `total_matches`; `transaction_type` `purchase` (code P), `sale` (code S), equity-swap trades included, or `all` (default); `limit` 1–1,000, served at 100 (default 20); does not cover Forms 3 or 5
- Without a date window it scans up to 100 of the newest Form 4 / 4/A filings; `filed_after` / `filed_before` (inclusive, either alone) read any period since mid-2003, up to 100 filings
- The scan reads whole filing dates: without a canvas it stops at the end of the date on which `limit` is met, a date that would carry it past the scan cap is left to the next call, and one date holding more Form 4s than the cap is read up to it. `history_scanned_through` is the oldest filing date reached, on every call that reached a Form 4. When Form 4s remain past it, the notice ends with the way on: `filed_before=<the day before>`; `filed_before=<that date>` with a note to dedupe on `accession_number`, for a date over a scan cap below 100 or a dated walk the 10-page archive cap ended; or, when an undated scan read the whole recent window and archive pages exist, the same `filed_before` worded "may exist". Without a canvas, when `limit` cuts `transactions`, the notice resumes at the filing date of the first row cut and says the rows shown from that date repeat and the next call's rows for it replace them
- Each transaction carries the reporting person, relationship, `transaction_code` and `transaction_type`, `is_derivative`, unsigned `shares_traded` with `direction` (`acquire` / `dispose`), price per share, shares owned after, `equity_swap` (true only when the filing marks the trade as made through an equity swap), and, on derivative rows, `conversion_or_exercise_price` (as filed, with no currency), `exercise_date`, `expiration_date`, `underlying_security_title`, `underlying_security_shares`, and `underlying_security_value` (a term stated only in a footnote is absent); `dataset.truncated` means Form 4 filings exist, or may exist, past those read, and `filings_other_issuer` counts Form 4s the company filed as a reporting owner of another issuer, which add no rows (the notice points to `role: "reporting_owner"`, which reads them; the count is 0 under it). Most of them are recognized by the submissions feed's file number without being read, so `filings_scanned`, which includes them, can exceed the 100 filings one call reads. Under `reporting_owner` each transaction also carries `issuer_cik`, `issuer_name`, and `issuer_ticker`, and `role` is echoed; dataframe rows carry the three issuer columns under both roles. The top-level issuer name comes from the submissions document when SEC's ticker file has none or the match was made on a former name; a former-name match of a listed company still returns its ticker. Price text preserves the numeric digits in fixed-point notation, with at least two decimal places.
- Rows carry `rule10b5_1`, the filing's `aff10b5One` box: one value for every row of the filing, including rows no plan covers, and absent when the filing has no box (filings before April 2023) or another value. Rows carry `footnotes: [{id, field}]` in filing order, where `field` names the output field the citing element annotates (`securityTitle` → `security_title`, `transactionDate` → `transaction_date`, `transactionCoding` → `transaction_code`, `transactionShares` → `shares_traded`, `transactionAcquiredDisposedCode` → `direction`, `transactionPricePerShare` → `price_per_share`, `sharesOwnedFollowingTransaction` → `shares_owned_after`, `directOrIndirectOwnership` → `ownership_type`, `natureOfOwnership` → `ownership_nature`; any other element takes its snake_case name). Top-level `footnote_texts: [{accession_number, id, text}]` lists each footnote an inline row cites once per filing, uncut; footnotes cited only by rows `limit` cuts appear only in the dataframe. `content[]` shows `| Rule 10b5-1: true|false` on each row's Code line, a `Footnotes:` line per row, and a closing `Footnotes in <accession>:` section with each text as a blockquote
- A joint filing is one row per transaction: `reporting_person` is the first owner listed (under `reporting_owner`, the one with the filer's CIK), `reporting_person_cik` its CIK, and `joint_filers` the other owners with CIK and relationship, since the XML ties no transaction to one owner (the dataframe's `joint_filers` column lists them as `Name (CIK x, relationship)` joined by `; `, NULL on a single-owner filing)
- Rows carry `form` (`4` or `4/A`); a 4/A row adds `amends_filing_date`, and a row of the original Form 4 that a 4/A in the scan restates carries `amended_by`, the 4/A's accession, so a net-activity sum adds `WHERE amended_by IS NULL` to count the trade once, as corrected. The notice names each pair, and flags the cases it cannot settle, naming the `filed_after` or `filed_before` that reaches an original outside the window: a 4/A that states no original date or matches several Form 4s, two 4/As amending one Form 4, a 4/A row matching no row of its original, and a restated key shared by several rows, none of which carries `amended_by`

---

### `secedgar_get_institutional_holdings` <sub>tool</sub>

- `company` is the 13F filer (a CIK is most reliable), not a portfolio company, which is `secedgar_find_holders`' job; `quarter` as `YYYY-QN`, defaulting to the 13F-HR with the latest period in the recent submissions window, with a notice when a later 13F is on file, or when none is and a later quarter ended more than 50 days ago; `limit` 1–500 (default 20; up to 1,000 is served at 500) with `offset` / `next_offset`; `consolidate` (default true) merges sub-lines into positions sorted by value
- Older quarters are found in the archive (up to 10 pages); a quarter covered only by a 13F-NT notice fails as `no_filings_found` naming the notice's accession number and period; any other quarter with no 13F-HR fails as `no_filings_found` naming the filer (`resolved_name`, `resolved_cik`) and the newest quarter an original 13F-HR among the filings read covers (`latest_quarter`, as `YYYY-QN`; absent when none was read)
- Holdings, paging, consolidation, and the dataframe cover the quarter composed from the original 13F-HR and its same-period 13F-HR/A amendments, applied in `acceptanceDateTime` order: a `RESTATEMENT` replaces everything composed so far (earlier `NEW HOLDINGS` included); a `NEW HOLDINGS` amendment appends its rows, unless its table repeats every composed row (CUSIP, class, put/call, discretion, shares, share type), in which case it applies as a restatement. Values normalize by each accession's own filing date. Only tables from the last readable restatement on are read
- `amendments` (newest filed first) discloses each accession, filing date, and cover-page type (`UNAVAILABLE` with a reason when unreadable), plus `applied_as`: `restatement`, `new_holdings`, `superseded`, or `not_applied` (type or table unreadable, named in the notice); inspect any with `secedgar_get_filing`. `composed_accessions` lists the filings the rows come from, in application order. `amendment_search_complete=false` warns that bounded or unavailable archive discovery may have missed amendments
- Holdings carry issuer, CUSIP, `market_value_usd` in whole USD, shares or principal, `put_call`, and `source_accession_numbers` (a consolidated position lists each filing it came from; also a dataframe column); `report_type`, `other_managers_reporting[]` (`name`, `cik?`, `file_number?`), and `confidential_omitted` come from the cover pages, and a notice says when a combination report leaves part of the holdings to other managers' filings or positions were omitted under a confidential treatment request; `total_holdings_in_filing` counts the original 13F-HR's raw rows, `total_holdings_composed` the composed raw rows, and `total_positions` distinct composed positions; `accession_number` and `filing_date` name the original 13F-HR; a shared legal name fails as `ambiguous_entity`, listing up to 10 by CIK and name plus the full count in `total_matches` (EDGAR's own count for a name found by entity search, a floor when `total_matches_is_lower_bound` is true)

---

### `secedgar_find_holders` <sub>tool</sub>

- `issuer` as a ticker, CIK, or name, plus an optional 9-character `cusip`, searched as given. Without it, the issuer's ticker is mapped to its CUSIP in SEC's fails-to-deliver files for the searched quarter's last month, shown in `search_key` and `resolvedAs`: a ticker searches its own share class (resolving to the company that held it that month when SEC's records show it was another, and searching a fund's own ticker as the fund), and a CIK or name the main ticker, with a notice naming the other securities. `quarter` as `YYYY-QN`, defaulting to the newest quarter past its 45-day filing deadline; `limit` 1–100 (default 20; up to 1,000 is served at 100) from up to 500 fetched filings
- When those files give no CUSIP, or list the ticker as an unrelated fund, the fallback phrase-matches the issuer's registry name minus a trailing qualifier such as `\DE\` or `/OH/`, which both over- and under-matches; a notice says why and that the count is not the holder count. When another registrant's name reduces to the same phrase (`FIRST BANCORP /PR/` and `/NC/`), the holders can include that company's, and the notice names it with CIK and ticker and points to `cusip`
- Rows carry `filer_cik`, `accession_number`, and `form`, while `search_mode` (`cusip` / `name`), `total_filings`, `fetched`, and `holders_in_quarter` size the result; the list is unranked, so pass a `filer_cik` to `secedgar_get_institutional_holdings` to read the position
- When matching documents exceed the fetch budget, the notice gives an exact `secedgar_search_filings` continuation with the query, dates and document offset. Filter `results.period_ending` to the quarter end, then deduplicate across the sample's `filer_cik` and search results' `cik`, keeping the latest `filing_date`. Advance by 100 documents per full page up to offset 9,900, whose page ends at EDGAR's 10,000-document paging ceiling; lower-bound totals may hide more beyond it

---

### `secedgar_get_beneficial_owners` <sub>tool</sub>

- `issuer` is the company being held, or with `role: "filer"` the holder whose own schedules to read (unlisted holders also resolve by name through EDGAR's entity index); `role` is `issuer` (default) or `filer`; `form_kind` `all` (default), `13D`, or `13G`; `include_amendments` (default true); `filed_after` / `filed_before` (inclusive filing dates, either alone) and `offset` (default 0, the matching schedules to skip, newest first by filing date, acceptance time, then accession number); `limit` 1–20 matching parsed filings (default 10; up to 1,000 is served at 20). The newest-first scan examines at most 50 documents, excluding schedules naming another issuer; exclusions and failed documents do not consume `limit`
- A window reads the recent submissions, then archive pages newest first, up to 10 pages, from the later of `filed_after` and 2024-12-18; a window ending before that date reads no page and says structured coverage starts then. Without a window, `offset` pages the recent submissions only — and when archive pages back to 2024-12-18 exist unread, the notice (or `no_filings_found`) says so and `dataset.truncated` is true. A truncated result ends with `To continue, repeat the call with filed_before=<date> and offset=<n>, its other arguments unchanged`; when the page cap stopped the scan, the notice names the filing date it reached and no `limit` lever is offered. A window with no match is a success with a notice, and `offset` past every match says so
- Each filing lists `reporting_persons` with voting power, dispositive power, and `percent_of_class` per person, which joint filers report for the same shares, so they don't sum; a 13D carries `purpose_of_transaction`, a 13G has none
- `purpose_of_transaction` and each person's `notes` come back as filed, line breaks included, up to 5,000 and 2,000 characters; a longer value keeps its first characters and sets `purpose_truncated` or `notes_truncated`, and the notice points to the whole text in the dataframe's `purpose_of_transaction` and `notes` columns or through `secedgar_get_filing`
- The submissions feed lists each schedule under both its subject and its filer, and each role reads its own side by `fileNumber` before any document is read, counting the other side for its notice; under `role: "filer"` each filing carries its subject as `issuer_cik` / `issuer_name`, the dataframe's `issuer_*` columns name each schedule's subject, and a co-reporting person named only on another filer's cover page is found with `secedgar_search_filings` on its quoted 10-digit CIK. A side with no schedules while the other holds some is a zero-filing success, and `no_filings_found` means both are empty on an undated call
- Coverage starts 2024-12-18 with the structured XML schedules; `legacy_filings_before_coverage` counts the role's side of older `SC 13D` / `SC 13G` text filings
- `total_structured_filings`, counted on the role's side, partitions into `filings_examined` + `filings_not_examined`; examined documents partition into `filings_parsed` + `filings_excluded_other_issuer` + `filings_failed.length`. Failed accessions carry `document_not_found` (404) or `unparseable` (including missing issuer identity), and set `partial`. `truncated` means indexed schedules remain unexamined after the result limit or scan ceiling, or the 10-page archive cap stopped a windowed scan, independently of failures. With a window the totals count the role's matches from `offset` on in the pages read

---

### `secedgar_get_fund_holdings` <sub>tool</sub>

- `fund` as a ticker (`VOO`), series ID (`S000002839`), or CIK; a multi-series trust fails as `series_required` with the series listed, so pass `series_id`; `report_date` picks a period end, including, on a trust with many funds, ones missing from `available_report_periods`, which lists only those the call dated; `limit` 1–100 (default 20; up to 1,000 is served at 100) with `offset` / `next_offset`
- Positions come largest first by `percent_of_net_assets` (with missing weights or values sorted last, below any negative short), with name, CUSIP (all-zero placeholders omitted) / ISIN / LEI, `balance` and `units`, `value_usd`, asset and issuer category, `fair_value_level`, `restricted`, debt terms (`debt`), and derivative terms (`derivative`), alongside fund net assets, total assets, and total liabilities. Position `currency` is its denomination; valuations stay in USD. Percentage text preserves the numeric digits in fixed-point notation.
- A notice counts the report's derivatives by kind: a derivative's `value_usd` is its mark, not its exposure. The dataframe carries the terms as flat `debt_*` and `derivative_*` columns
- Holdings are as of `report_period_date`, roughly two months before `filing_date`; `publication_lag_days` states the gap

---

### `secedgar_fetch_frames` <sub>tool</sub>

- `concept` as a friendly name or raw tag, `period` as `CY2023`, `CY2024Q2`, or `CY2023Q4I`, `taxonomy` `us-gaap` (default) or `dei`, `unit` (default `USD`), `sort` `desc` / `asc`; `limit` 1–100 (default 25; up to 1,000 is served at 100) with `offset` / `next_offset`
- One call queries one tag: `unqueried_tags` and `related_tags` list variants to fetch separately; `value_distribution.max_to_p95_ratio` flags scale outliers, `period_end_range` shows fiscal-year mixing, and `caveats` flags fiscal-Q4 gaps and open-year trailing-twelve-month rows (through October of the following year)
- A `concept` that is neither a friendly name nor an UpperCamelCase tag fails as `unknown_concept`; one whose tag has no frame for the period is `no_data`, which names the tag read and lists a friendly name's other tags in `unqueried_tags` (older periods often sit under an older tag: `revenue` before CY2014 is under `Revenues` or `SalesRevenueNet`)

---

### `secedgar_compare_companies` <sub>tool</sub>

- 2–10 `companies` × 1–8 `concepts` (up to 100 of each are accepted: the first 10 companies and first 8 distinct concepts are compared, and the rest come back unread in `deferred_companies` / `deferred_concepts`, with a notice naming the re-calls that compare them); `taxonomy` `us-gaap` (default) or `ifrs-full` (`shares_outstanding` resolves under `dei` for both); `period_type` `annual` (default) or `quarterly`; `periods` 1–12 (default 4; up to 1,000 is served at 12), trimmed further when the inline matrix gets too large
- Under `taxonomy: "ifrs-full"` each company's submissions feed is read once, and a company-prefixed caveat says when SEC's XBRL data holds none of the statement facts of its newest annual report; `cells` align each value on a calendar `period` and keep its `frame`, `period_end`, and source `tag`; a call with no comparable annual data fails `no_comparable_data`, whose hint lists what the payloads support, in order: the taxonomy to retry with, every related tag to pass as a raw concept (each with `period_type` only when the requested one holds none of its periods), then `period_type: "quarterly"` for off-year-end snapshots
- `failed_companies` (reason `not_found`, `ambiguous`, or `no_company_facts`) and `gaps` report what's missing, a gap the other taxonomy answers adding `retry_taxonomy` and `retry_tag`, and `caveats` flag differing period ends and unit mismatches between companies, consecutive values that may be on different reporting bases, single-quarter YTD series under quarterly alignment, the related tags a company reports past a concept's series (or `Revenues` exceeding ASC 606 `revenue`), a company whose statements run further under the other taxonomy (company-prefixed, to compare in a separate call since `taxonomy` applies to every company in one call), and say how a ticker spelling EDGAR doesn't list was read (`UEC.N read as UEC (URANIUM ENERGY CORP)`); a company named twice (a ticker and its CIK) is read once, under the first input
- An unrecognized concept is listed in `unknown_concepts` with a hint; the call fails as `unknown_concept` only when every concept is unrecognized

---

### `secedgar_search_concepts` <sub>tool</sub>

- Without `company`: offline catalog search where `search` is a substring over friendly name, aliases, label, and tags (so a raw tag like `NetIncomeLoss` reverse-maps to its friendly name), `group` and `taxonomy` filter, and no arguments return the full catalog
- With `company` (ticker, name, or CIK; cannot combine with `group`): searches the callable XBRL tags (`us-gaap`, `ifrs-full`, `dei`) that filer actually reports in companyfacts, matching camelCase/word tokens over tag names and SEC labels, returning `reported_tags` with `taxonomy`, `tag`, `label`, `units`, `newest_period_end`, and `fact_count`; `limit` 1–100 (default 50; up to 1,000 is served at 100), and a list longer than `limit` is staged whole as a dataframe, one row per tag in `rank` order
- Each catalog concept lists `tags`, `ifrs_tags` (only where an IFRS element was confirmed in live 20-F filings), `related_tags` (us-gaap, so absent under an `ifrs-full` or `dei` filter), `unit`, and `group`

---

### `secedgar_dataframe_describe` <sub>tool</sub>

- Optional `name` for one dataframe (the `dataset` name a data tool returned); omit it to list the tenant's active dataframes, newest first, except over HTTP with auth `none`, where that listing is refused
- Each entry carries `source_tool`, `query_params`, `created_at` / `expires_at`, `row_count`, `truncated`, and the `column_schema` that SQL for `secedgar_dataframe_query` has to match

---

### `secedgar_dataframe_query` <sub>tool</sub>

- One DuckDB SELECT in `sql` (joins, aggregates, window functions, CTEs); `row_limit` 1–10,000 (default 1,000) and `preview` for fewer inline rows (a `preview` above `row_limit` is read as `row_limit`), each served at 10,000 up to 100,000, and `register_as` (`df_XXXXX_XXXXX`) to save the result as a new dataframe
- Returns `columns`, `rows`, `row_count`, and `row_count_capped`, which when true means `row_count` is the cap, not a total; BIGINT columns serialize as strings
- Writes, DDL, file-reading functions, multiple statements, and system catalogs are rejected with typed reasons (`non_select_statement`, `denied_function`, `multi_statement`, `system_catalog_access`, and others); an unqualified `current_schema` is refused as `denied_function` even when it names a column, so read such a column as `<table>.current_schema`

---

### `secedgar_dataframe_drop` <sub>tool</sub>

- `name` of the dataframe to drop; idempotent, returning `dropped: false` when nothing matched
- Off unless `EDGAR_DATAFRAME_DROP_ENABLED=true`; when disabled it is absent from `tools/list`

---

### `secedgar://concepts` <sub>resource</sub>

- The friendly-name catalog grouped by statement, as `text/markdown`, with the us-gaap, IFRS, and alternate-definition tags for each concept
- The names are what `secedgar_get_financials`, `secedgar_compare_companies`, and `secedgar_fetch_frames` accept as concepts

---

### `secedgar://filing-types` <sub>resource</sub>

- Common SEC forms with cadence and use cases, as `text/markdown`
- Includes the 8-K item-code tables for both numbering regimes, the vocabulary of `secedgar_get_material_events`' `items` filter

---

### `secedgar_company_analysis` <sub>prompt</sub>

- Arguments: `company` required; `focus_areas` optional free text
- Returns one user message with a numbered workflow (company search, a financial profile via `secedgar_get_snapshot` with trends via `secedgar_get_financials`, filing review, material events, and a peer comparison via `secedgar_compare_companies` with `secedgar_fetch_frames` for a market-wide ranking) and a findings template; the workflow points a 20-F or 40-F filer at `taxonomy: "ifrs-full"` and its 6-Ks, and says to compare IFRS and us-gaap peers in separate calls; insider, institutional, or blockholder terms in `focus_areas` add those ownership steps, and "ownership" adds all three

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

EDGAR-specific:

- Requests are paced under SEC's 10 req/s limit; after a 429, calls fail locally as `rate_limited` with a `retryAfter` countdown for `EDGAR_RATE_LIMIT_COOLDOWN_SECONDS`, then one probe goes out
- CIK resolution from tickers (fund and former tickers included), current and former company names (reordered words and delisted companies too), or raw CIKs, with near-match suggestions on a miss; `secedgar_company_search` also tries EDGAR's entity index and 10-K subsidiaries exhibits
- Friendly XBRL concept names that handle historical tag changes; `secedgar_get_financials`, `secedgar_get_snapshot`, and `secedgar_compare_companies` share the same dedup and tag priority, so their numbers agree, and `caveats` flag gaps in the series
- Filing documents converted from HTML to text, with heading detection and offset paging for oversized filings
- Opt-in local SQLite mirror of company tickers and XBRL company-facts (`EDGAR_MIRROR_ENABLED`) that serves CIK resolution and financials from disk

Agent-friendly output:

- In-conversation SQL: any tool whose response carries a `dataset` field has staged its full result as a DuckDB dataframe (`df_<id>`), while the inline list stays capped at `limit`; inspect it with `secedgar_dataframe_describe`, then query it with `secedgar_dataframe_query`
- Discriminated outputs and explicit gaps: `source` on filing-search rows, `search_mode`, 8-K item `regime`, typed `failed_companies` reasons, and `gaps` with `tags_tried` in place of zero-filled values
- Completeness disclosure: `history_scanned_through`, `older_filings_unexamined`, `total_is_exact`, `publication_lag_days`, and `dataset.truncated` tell agents how deep a scan went and what it left out
- One parameter name per concept: `company`, `filed_after` / `filed_before`, and `forms` mean the same thing on every tool, and common alternate spellings (`ticker`, `cik`, `start_date`, `end_date`, `form_types`, `form_type`, and others) are accepted as aliases, as are `filing_limit` for `limit` on `secedgar_search_filings`, `secedgar_get_material_events`, and `secedgar_get_beneficial_owners` (where `limit` counts filings), `accession` for `accession_number` and `max_chars` for `content_limit` on `secedgar_get_filing`, and `query` for `search` on `secedgar_search_concepts`. A date bound must be a real calendar day, and a `filed_after` later than `filed_before` fails `invalid_arguments` before any request, naming the field; `secedgar_get_institutional_holdings` fails a malformed `quarter` as `invalid_quarter`

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http secedgar-mcp-server https://secedgar.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add secedgar-mcp-server -e EDGAR_USER_AGENT="YourAppName your-email@example.com" -- npx -y @cyanheads/secedgar-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "secedgar-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/secedgar-mcp-server"],
      "env": { "EDGAR_USER_AGENT": "YourAppName your-email@example.com" }
    }
  }
}
```

SEC requires a User-Agent in `"AppName contact@email.com"` form on every request; no account or key is needed. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `EDGAR_USER_AGENT` | **Required.** User-Agent sent to SEC, as `"AppName contact@email.com"`. SEC blocks IPs without one. A value that can't be sent as an HTTP header (an em dash or curly quote, an inner line break) stops the server at startup with an error naming this variable. | — |
| `EDGAR_RATE_LIMIT_RPS` | Max requests per second to SEC (1–10). | `10` |
| `EDGAR_RATE_LIMIT_COOLDOWN_SECONDS` | Seconds to refuse calls locally after a 429 before one probe goes out. | `600` |
| `EDGAR_TICKER_CACHE_TTL` | Seconds to cache the company and fund ticker files. | `3600` |
| `EDGAR_DATASET_TTL_SECONDS` | Seconds a canvas dataframe lives, counted from when it is staged; queries do not extend it. | `86400` |
| `EDGAR_DATAFRAME_DROP_ENABLED` | Set `true` to expose `secedgar_dataframe_drop`, the only destructive tool. | `false` |
| `EDGAR_CLAMP_OVERSIZED_LIMITS` | Serve an over-cap `limit`, `content_limit`, `periods`, `preview`, or `row_limit` at its cap, and answer an over-cap `companies` or `concepts` list up to its cap with the rest returned unread, instead of rejecting it. Set `false` to reject above the cap. | `true` |
| `EDGAR_MIRROR_ENABLED` | Enable the local SQLite mirror of company tickers and XBRL company-facts. Node/Bun only; bootstrap once with `bun run mirror:init`. | `false` |
| `EDGAR_MIRROR_PATH` | Directory holding the mirror databases. | `./data/edgar-mirror` |
| `EDGAR_MIRROR_REFRESH_CRON` | In-process refresh cron (HTTP transport only), e.g. `0 9 * * *`. Omit to refresh with `bun run mirror:refresh`. | — |
| `EDGAR_MIRROR_FALLBACK_LIVE` | Read the live SEC API wherever SEC may hold something newer than the mirror: the ticker index every cache TTL, a company's XBRL facts once it has filed XBRL since the mirror's companyfacts archive was compiled, a frames period still open for filing, and anything the mirror lacks. The mirror answers when that read fails. Set `false` for mirror-only reads. | `true` |
| `CANVAS_PROVIDER_TYPE` | Canvas engine; `none` disables dataframes. | `duckdb` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. With HTTP and `none`, every caller shares one canvas, so `secedgar_dataframe_describe` needs a `name`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP base URL for traces and metrics. | — |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | OTLP log export endpoint (e.g. `http://localhost:4318/v1/logs`). | — |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/secedgar-mcp-server.git
  cd secedgar-mcp-server && bun install
  cp .env.example .env   # set EDGAR_USER_AGENT
  ```

- **Build and run:**

  ```sh
  bun run rebuild
  bun run start:http   # or start:stdio; HTTP listens at http://localhost:3010/mcp
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck     # Lint, format, typecheck, security
  bun run test         # Vitest test suite
  bun run lint:mcp     # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e EDGAR_USER_AGENT="YourAppName your-email@example.com" -p 3010:3010 ghcr.io/cyanheads/secedgar-mcp-server:latest
```

The image defaults to HTTP transport on port 3010, stateless session mode, and logs to `/var/log/secedgar-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-e", "EDGAR_USER_AGENT=YourAppName your-email@example.com", "ghcr.io/cyanheads/secedgar-mcp-server:latest"]`. To build locally, `docker build -t secedgar-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

The image ships the mirror CLI, so a running container can bootstrap and refresh its own mirror:

```sh
docker exec <container> bun run mirror:verify    # sync status + sample reads
docker exec <container> bun run mirror:init      # one-time bootstrap from the SEC bulk archive
docker exec <container> bun run mirror:refresh   # re-ingest after SEC rebuilds the archive
```

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: registers resources and prompts, starts the SEC client, canvas, and optional mirror. |
| `src/config` | Server environment variable parsing and validation with Zod. |
| `src/mcp-server/tools/definitions` | Tool definitions (`*.tool.ts`) and the `buildToolDefinitions()` registration list. |
| `src/mcp-server/resources/definitions` | Resource definitions: XBRL concepts and filing types. |
| `src/mcp-server/prompts/definitions` | Prompt definitions: company analysis. |
| `src/services/edgar` | Paced SEC client, CIK resolution, XBRL concept mapping and series dedup, ownership / 13D / 13G / NPORT-P parsers, 8-K item tables, HTML-to-text. |
| `src/services/edgar/mirror` | Opt-in local SQLite mirror of company tickers and XBRL company-facts. |
| `src/services/canvas-bridge` | Adapter over the framework `DataCanvas`: `df_<id>` naming, per-table TTL, system-catalog SQL deny. |
| `scripts` | Build, devcheck, and lint tooling, plus the `mirror:*` commands. |
| `tests` | Unit and integration tests, mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) and [`AGENTS.md`](./AGENTS.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools in `buildToolDefinitions()` (`src/mcp-server/tools/definitions/index.ts`), and resources and prompts in the `createApp()` arrays in `src/index.ts`
- Wrap external SEC EDGAR calls: validate the raw response → normalize to a domain type → return the output schema; never fabricate a missing XBRL field — report it under `gaps` instead

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
