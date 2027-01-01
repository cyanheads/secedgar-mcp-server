<div align="center">
  <h1>@cyanheads/secedgar-mcp-server</h1>
  <p><b>Search and read SEC EDGAR filings, compare XBRL financials, break figures down by segment or region, and look up insider trades, 13F holdings, 5% owners, and fund portfolios via MCP. STDIO or Streamable HTTP.</b>
  <div>17 Tools (+3 opt-in) • 2 Resources • 1 Prompt</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.25.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/secedgar-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/secedgar-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/secedgar-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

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

SEC EDGAR filings, XBRL financials, and ownership data. Look up a company by ticker, name, or CIK, search and read its filings back to 1993, compare financials across companies, break one filing's figures down by segment, product, or region, and trace ownership through insider trades, 13F holdings, 13D and 13G stakes, and fund portfolios. No API key required. Runs as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above. Ships the `secedgar-guide` agent skill (`skill://secedgar-guide/SKILL.md`), which MCP clients read for choosing between the ownership tools, where each identifier comes from, and what to check before reporting a filing, figure, or holder as absent.

### Tools

| Tool | Description |
|:---|:---|
| `secedgar_company_search` | Find a company by ticker, name, or CIK, with its entity details and recent filings |
| `secedgar_search_filings` | Search filings since 1993: full text from 2001, by form and company before that |
| `secedgar_get_filing` | Read a filing's text by page, by section, or from a phrase, and list its documents |
| `secedgar_get_filing_facts` | Read one filing's XBRL facts by segment, product, region, or any other axis |
| `secedgar_save_document` | Save one document of a filing as a file; stdio only, off unless `EDGAR_SAVE_DIR` is set |
| `secedgar_get_financials` | Get one company's reported history for one line item, such as revenue or diluted EPS |
| `secedgar_get_snapshot` | Get one company's latest value for every supported line item |
| `secedgar_get_material_events` | List a company's 8-K filings with their item codes decoded |
| `secedgar_get_insider_transactions` | List Form 4 trades by a company's insiders, or by one insider across companies |
| `secedgar_screen_insider_trades` | Rank companies by how many insiders bought or sold in the open market; off unless the mirror is on |
| `secedgar_get_institutional_holdings` | List one institutional manager's 13F holdings for a quarter |
| `secedgar_find_holders` | Find the institutional managers that reported holding a company, ranked by position size where the mirror has the quarter |
| `secedgar_get_beneficial_owners` | List 13D and 13G filings by a company's 5% owners, or by one holder across companies |
| `secedgar_get_fund_holdings` | List an ETF's or mutual fund's portfolio from its NPORT-P report |
| `secedgar_fetch_frames` | Rank every reporting company, or one industry, on one line item for one period |
| `secedgar_compare_companies` | Compare 2–10 companies on up to 8 line items |
| `secedgar_search_concepts` | Find the names the financial tools accept, or the XBRL tags one company reports |
| `secedgar_dataframe_describe` | Show a staged dataframe's columns, source, row count, and expiry |
| `secedgar_dataframe_query` | Run a SQL `SELECT` across staged dataframes |
| `secedgar_dataframe_drop` | Drop a staged dataframe; off unless `EDGAR_DATAFRAME_DROP_ENABLED=true` |

### Resources

| Resource | Description |
|:---|:---|
| `secedgar://concepts` | Supported financial concepts by statement, with the XBRL tags behind each |
| `secedgar://filing-types` | Common SEC form types and the 8-K item codes |

`secedgar_search_concepts` serves the same concept list to clients that only use tools.

### Prompts

| Prompt | Description |
|:---|:---|
| `secedgar_company_analysis` | Analyze a company's filings: financial trends, risk factors, and material events |

## Capability reference

### `secedgar_company_search` <sub>tool</sub>

- `query` is a ticker (stocks, ETFs, and mutual funds), a current or former company name, a fund series name, or a CIK. A name several companies share fails as `ambiguous_company` and lists them. A miss can return `no_match`. `data.suggestions` holds near matches, and `data.parents` holds the filers that name a private company as their subsidiary
- Returns the CIK, tickers, exchanges, SIC code, state of incorporation, and fiscal year end, plus `series_id` and `class_id` for a fund ticker
- When SEC supplies them, the profile includes `former_names` with SEC's date ranges, `filer_category`, `business_address`, `phone` and `ein`. A series name can identify a fund without naming a share class. Filings cover the trust
- `include_filings` (on by default) adds up to `filing_limit` filings (default 10, max 50), filtered by `forms`, `filed_after`, and `filed_before`. `forms` matches exactly, so list `10-K/A` beside `10-K` to get amendments

---

### `secedgar_search_filings` <sub>tool</sub>

- `company` accepts a ticker, filer name or CIK. You can also use `ticker`, `cik` or `ticker_or_cik` as the field name. For a name shared by several filers, retry with a CIK from the matches. Check the name and CIK in `effectiveQuery`, especially for a former name or a prefix
- `query` searches the text of filings since 2001, with quoted phrases, `OR` (which joins only the word or quoted phrase on each side), `-` or `NOT` to exclude, a trailing `*` wildcard, and `NEAR(5)`. A single `ticker:` or `cik:` term in `query` can take the place of `company`. A query EDGAR can't run fails as `unsupported_query_syntax`, with the searches to run instead
- Leave `query` out to browse by `forms` or `company`. Filings from 1993 to 2000 come from EDGAR's archives, where a text search needs `company` or one `ticker:` or `cik:` term and reads up to 50 filings
- Returns one row per filing on a page, up to 100 (default 20). `total` is a minimum unless `total_is_exact` is true. EDGAR sorts by filing date (newest first by default) or relevance before paging. Follow `next_offset` rather than counting rows. From 2001 on, it counts documents up to offset 9,900, so a filing can recur across pages. A range reaching before 2001 or a mix of base forms and another form's amendment uses filing offsets over the merged results, with one full-text window per forms group
- From 2001 on, add `location: ["CA", "New York"]` for business addresses or set `location_type: "incorporated"` for incorporation. Any party can match, including another party on a company search
- `other_parties` lists additional names, CIKs and available tickers in SEC order. Order, location and SIC don't identify the parties' roles. When a row shows five of a longer list, its dataframe holds the full list in aligned JSON arrays (`other_party_names`, `other_party_ciks`, `other_party_tickers`)
- Text such as `NVIDIA 10-K 2025` matches every filer's documents. When a query reads like a company and a form, the notice gives the same search limited to that company

---

### `secedgar_get_filing` <sub>tool</sub>

- `accession_number` with or without dashes. `cik` is optional and speeds up the lookup. `document` reads an exhibit by its filename or SEC type (`EX-99.1`), both listed under `documents`. Entries marked `binary`, such as scans and PDFs, have no readable text, and the refusal gives their SEC.gov link. `documents_url` is the filing's folder on SEC.gov
- Graphics are summarized in `documents.images` with their count and total bytes when known. Set `include_images: true` to list them and `include_xbrl: true` for viewer and taxonomy files. A primary image or an image SEC identifies as an exhibit stays listed
- For XML forms such as ATS-N, the default read uses SEC's labeled copy when available and the raw file is at most 600,000 bytes. If the copy can't be read, the response says so and returns the raw text, and the same call without `offset` tries again. Pass the XML filename from `documents` to read it as filed
- Ticked and unticked boxes on a form print as `[x]` and `[ ]`
- Returns up to `content_limit` characters per page (default 50,000, max 200,000). `section` opens at a heading such as `item 7` or at a statement such as `income statement`, and `find` opens at a phrase and lists up to 20 places it occurs. Both accept a plain hyphen for a typographic dash and keep the original text and offsets. To read on, pass `next_offset` as `offset` and leave `section` and `find` out
- `later_filings` lists later amendments to an annual or quarterly report, and later amendments or withdrawals of a registration statement. When it's absent, the notice says what wasn't checked

---

### `secedgar_get_filing_facts` <sub>tool</sub>

- Reads one filing's own XBRL, including what SEC's company facts leave out: figures broken down by segment, product, region, or any other axis, and filings that never reach them, such as a proxy statement's pay table or a fund's report
- `concept` picks a figure by friendly name or XBRL tag, and `axis` (`segment`, `product`, `geography`, or an axis named in `axes`) what it is broken down by. Returns up to 200 facts per page (default 50), and each call stages the whole filing as a dataframe
- `breakdowns` checks each axis against the company-wide value. Sum only `row_type: "breakdown"` within one axis, tag, unit and period. A repeated segment figure marked `duplicate` stays visible and contributes nothing to the sum
- A filing with no XBRL fails as `no_xbrl`, and an XBRL instance listed above 100,000,000 bytes as `instance_too_large`. After a 45-second wait, retry to pick up the pending read. If the read itself expires after 180 seconds, retry to start a new one

---

### `secedgar_save_document` <sub>tool</sub>

- Saves one document, as SEC serves it, into the folder `EDGAR_SAVE_DIR` names, and returns its path and size. Stdio only, and off until the variable is set. The folder must already exist
- Without `document`, saves the primary document as filed, such as a PDF or a Form 4's XML. When SEC doesn't serve it, saves the full submission and says so
- Never replaces a file: a name already taken fails as `file_exists` with its path. A file downloads as `.secedgar-<id>.part` and takes its name once whole, so a killed server can leave a `.part` behind
- SEC adds a script tag to the HTML it serves, and its listed file sizes are approximate

---

### `secedgar_get_financials` <sub>tool</sub>

- `company` plus one `concept`, as a friendly name (`revenue`, `eps_diluted`) or a raw XBRL tag. Foreign companies that report under IFRS need `taxonomy: "ifrs-full"`
- `period_type` is `annual`, `quarterly`, `all`, or `ytd`. Each period has one value, newest first, with its tag, form, and accession number, plus `first_reported` where a later filing changed it. `limit` (max 100) shortens the list; without it, every period comes back
- No filing states a company's fiscal fourth quarter, and most 10-Q cash flow lines are year to date. For amounts that add up, those quarters are computed from two reported totals and marked with `derived_from`
- Date a value by `period` or `end`: `fiscal_year` belongs to the filing that reported it. `caveats` name missing years and quarters, other tags the company reports, and values that may not be comparable after a restatement
- A bank's `revenue` can cover only contract fees. Check the caveat against `RevenuesNetOfInterestExpense` or the reported `net_interest_income` and `noninterest_income` for the same period and unit. Snapshots and comparisons use the same check

---

### `secedgar_get_snapshot` <sub>tool</sub>

- `company`, `taxonomy` (`us-gaap` by default, or `ifrs-full`), and `period_type` (`annual`, `quarterly`, or `both`, the default)
- Income, cash flow, and per-share lines carry the latest full year and latest quarter, which can be a computed one marked with `derived_from`. Balance sheet lines carry the latest reported date
- Concepts with no value are listed under `gaps` with the tags tried, never as zero. `retry_taxonomy` names the taxonomy to use instead when the company reports the concept there. Reported banking lines appear for any filer, but missing ones appear only for deposit reporters

---

### `secedgar_get_material_events` <sub>tool</sub>

- `company`, with up to 20 `items` codes to filter by: dotted codes such as `2.02` for filings since 2004-08-23, and single numbers such as `12` before that. A date range that spans the change needs both
- Up to 100 filings inline (default 20), and `item_distribution` counts every item in the scanned range. When `older_filings_unexamined` is true, use `filed_after` and `filed_before` to reach the rest
- To screen 8-K items across companies, use `secedgar_search_filings`, whose 8-K rows carry the same decoded items. Foreign private issuers file Form 6-K instead of 8-K, and that tool finds those too

---

### `secedgar_get_insider_transactions` <sub>tool</sub>

- `company` is the company whose insiders traded. With `role: "reporting_owner"` it is the insider, a person or a fund, and the result covers their trades in every company. `transaction_type` narrows to a `purchase` or `sale`. Forms 3 and 5 aren't covered
- Reads up to 100 Form 4 filings per call, the newest by default or those in a `filed_after` / `filed_before` range back to mid-2003. Up to 100 transactions come back inline (default 20), and the notice says how to continue
- `shares_traded` is always positive, so take the sign from `direction`. Leave out rows with `amended_by` when adding trades up, since a later 4/A replaces them. Rows also carry option terms, footnotes, and the filing's Rule 10b5-1 box
- `open_market_by_month` counts and totals open-market purchases and sales per month, with the number of insiders on each side. It covers every filing read, whatever `transaction_type` and `limit` say
- A trade that related filers each report counts once in those totals when their forms tie it to one holder, while `transactions` lists every report. A side of a month has no amount when one of its trades has no size or no usable price

---

### `secedgar_screen_insider_trades` <sub>tool</sub>

- Ranks companies across the market by how many officers and directors bought (the default) or sold (`transaction_type`) in the open market, by trade date. The window is the 30 days up to the last filing date stored unless `traded_after` or `traded_before` say otherwise, and at most 366 days
- `min_insiders` defaults to 3. Returns up to 100 companies (default 20), and `min_value_usd` sets a floor on the amount traded
- People on one joint filing are one insider, a trade that several filings tie to one holder counts once, and filings by 10% owners alone can connect reports of the same trade without adding trades or insiders. `value_usd` is absent when a counted trade has no usable price
- Code `P` includes purchases under employee share plans, so a company with many small ones can rank high; raise `min_value_usd`. Filter `unpriced IS NULL` before summing prices in the dataframe
- Reads the local mirror and sends nothing to SEC, so it is off unless `EDGAR_MIRROR_ENABLED=true`. Load it with `bun run mirror:init insiders`

---

### `secedgar_get_institutional_holdings` <sub>tool</sub>

- A manager name that matches several entities or a namesake can be resolved by its filings. Check `resolvedAs` or choose a CIK from the candidates. The same check uses the filing side for Schedule 13D/G filers and the reporting owner for Form 4
- `company` is the manager that filed the 13F, never a company it holds. A CIK is the most reliable input. `quarter` is `YYYY-QN`; leave it out for the latest report. Pass `compare_to` (`YYYY-QN`, with `consolidate: true`) to attach that quarter's shares and values to each holding and list `exited_positions`
- Positions come largest first, up to 500 per page (default 20), with amendments for the quarter already applied and listed in `amendments`. `total_market_value_usd` is the whole portfolio, not the page. `consolidate: false` returns the raw table rows
- Form 13F values a put or call at its underlying shares. The notice says how much of the total is options
- Each position carries the `ticker` its CUSIP had in SEC's fails-to-deliver files up to the report date; foreign listings and bonds have none, and the notice counts the rows without one
- Some filings since 2023 still give values in thousands, and a few older ones already gave dollars. They are recognized by the share prices they imply, read in the right unit, and named in the notice
- A 13F can leave positions out: `other_managers_reporting` names managers that report some of them, and `confidential_omitted` marks a confidentiality request. A quarter covered only by a 13F-NT notice fails as `no_filings_found`

---

### `secedgar_find_holders` <sub>tool</sub>

- `issuer` is the company being held, by ticker, CIK, or name. A ticker searches whatever traded under it that quarter; a CIK or name follows the company through ticker changes, so `Meta Platforms` finds its 2019 holders under `FB`. `quarter` defaults to the newest one past its 45-day filing deadline
- The CUSIP is looked up in SEC data, or pass `cusip` yourself. Each share class has its own, so search each one separately. `resolvedAs` gives the CUSIP and says when it belonged to another company then; with no `resolved_issuer_name`, SEC's data did not show whose it was
- With the mirror on, the quarter stored, and a CUSIP known, every manager comes back ranked by position size, with market value and the change from the quarter before. `ranked_by` names the unit (shares, or principal amount for a bond); options are counted in the notice, never ranked or added in. `amount_change` isn't adjusted for a split or a CUSIP change
- Without `ranked_by`, the answer is a full-text search of at most 500 filings, in no order of size. Check `search_mode`: `cusip` matched the security's identifier, `name` only the company's name in the filing text, which can miss holders and include unrelated companies
- Returns up to 100 managers inline (default 20). Pass a `filer_cik` to `secedgar_get_institutional_holdings` to see the position

---

### `secedgar_get_beneficial_owners` <sub>tool</sub>

- `issuer` is the company being held. With `role: "filer"` it is the holder, and the result is that holder's own filings across companies. `form_kind` picks `13D` (activist, with a stated purpose) or `13G` (passive)
- Covers filings since 2024-12-18, when SEC moved these forms to structured data. `legacy_filings_before_coverage` counts older ones, which `secedgar_search_filings` finds
- Returns up to 20 filings per call (default 10), and the notice says how to continue. People filing together report the same shares, so don't add up `percent_of_class`

---

### `secedgar_get_fund_holdings` <sub>tool</sub>

- `fund` accepts a ticker, series name, series ID (`S000002839`) or CIK. A CIK whose trust runs several funds fails as `series_required` and lists choices. Retry with `series_id`
- SEC's annual series and class file includes funds without tickers. A partial or shared name can return several choices. Try a ticker or series ID for a newer fund
- Positions come largest first by percent of net assets, up to 100 per page (default 20), with debt and derivative terms. A derivative's `value_usd` is its current mark, not its exposure
- Holdings are as of `report_period_date`, about two months before the report was filed. Set `report_date` for an earlier period
- Positions carry a `ticker` where SEC's fails-to-deliver files give one for the CUSIP

---

### `secedgar_fetch_frames` <sub>tool</sub>

- One `concept` for one `period`: `CY2023` for a year, `CY2024Q2` for a quarter, or `CY2023Q4I` for a balance sheet date. Returns up to 100 companies per page (default 25), highest value first unless `sort: "asc"`
- A joint filing can put the same consolidated figure under multiple CIKs. The server ranks it once, under the company that reports it, from a bundled index of joint reports. A report newer than the index goes by the same company's earlier ones. Ambiguous rows keep SEC's CIK, and so do a company's first joint report since the index was built and one under a parent's new name. On a mirror, a subsidiary’s name can hide a copy of the lead registrant’s figure. The server drops that copy only when the index identifies the lead and its row matches the amount and dates. A conflicting lead between reports naming the same other lead can leave both rows in place
- Rankings use the current listed company name when available, even for historical periods. A `loans_net` ranking can miss banks that report the amount in company facts
- `sic` cuts the frame to one four-digit industry code before anything is ranked. A company's code is the one at its newest XBRL filing, so close competitors can sit under other codes, and business development companies have none
- Each call reads one XBRL tag, and companies that use another tag are missing from it. `unqueried_tags` lists tags with the same meaning to fetch as well; `related_tags` lists tags that are defined differently. Companies that report under IFRS are never included
- SEC's annual net income ranking often holds a proxy statement's copy, sometimes in the wrong scale or sign. The ranks through the page returned (up to 200) are checked against each company's annual report, and `frame_value` keeps SEC's number where it was replaced
- Check `value_distribution` and `caveats` before trusting any other ranking: a filing with the wrong scale can land at the top, and quarterly frames miss companies' fiscal fourth quarters

---

### `secedgar_compare_companies` <sub>tool</sub>

- 2–10 `companies` and 1–8 `concepts`, by fiscal year or calendar quarter (`period_type`), for up to 12 `periods` (default 4). Longer lists return the extra entries unread in `deferred_companies` and `deferred_concepts`
- `taxonomy` applies to every company in the call, so compare IFRS and US GAAP companies separately
- `failed_companies`, `gaps`, and `unknown_concepts` list what couldn't be compared without failing the rest. `caveats` point out different units or fiscal year ends. When SEC frames a short duration as an instant, its value and dates appear in the caveats if no full period fills that cell. The cell stays empty in the comparison and dataframe

---

### `secedgar_search_concepts` <sub>tool</sub>

- Without `company`, searches the supported concepts by `search`, `group`, or `taxonomy`. Plain words (`diluted eps`, `net sales`) and raw tags such as `NetIncomeLoss` both find the friendly name
- `group: "banking"` lists `deposits`, `loans_net`, `net_interest_income`, `noninterest_income` and `noninterest_expense`. The first three have IFRS tags. Check the scope of deposits and loans before comparing across taxonomies
- A search with no match returns the closest names, or the formula for a derived figure such as free cash flow
- With `company`, searches the XBRL tags that company has reported, up to 100 (default 50), most recently used first. Use it for industry-specific lines the friendly names don't cover

---

### `secedgar_dataframe_describe` <sub>tool</sub>

- `name` is the `dataset.name` from another tool's response. Returns the columns to write SQL against, the source tool and its inputs, the row count, whether rows were cut (`truncated`), and the expiry time
- Without `name`, lists the active dataframes. That listing is refused over HTTP with `MCP_AUTH_MODE=none`, where every caller shares one canvas

---

### `secedgar_dataframe_query` <sub>tool</sub>

- `sql` is one DuckDB `SELECT`, with joins, aggregates, window functions, and CTEs. Writes, file access, and system catalogs are rejected
- Returns up to `row_limit` rows (default 1,000, max 10,000), and `row_count_capped` is true when more matched. `preview` returns fewer rows inline, and `register_as` saves the full result as a new dataframe

---

### `secedgar_dataframe_drop` <sub>tool</sub>

- `name` is the dataframe to drop. Returns `dropped: false` when nothing matched
- Off unless `EDGAR_DATAFRAME_DROP_ENABLED=true`. Dataframes expire on their own, after a day by default

---

### `secedgar://concepts` <sub>resource</sub>

- The supported concepts grouped by statement, as `text/markdown`, with the US GAAP and IFRS tags for each and related tags that are defined differently
- `secedgar_get_financials`, `secedgar_compare_companies`, and `secedgar_fetch_frames` accept these names

---

### `secedgar://filing-types` <sub>resource</sub>

- Common SEC forms with how often each is filed and what it's used for, as `text/markdown`
- The 8-K item codes for both numbering systems, as `secedgar_get_material_events` accepts them in `items`

---

### `secedgar_company_analysis` <sub>prompt</sub>

- Arguments: `company` required; `focus_areas` optional free text. Naming insider, institutional, or 5% ownership in `focus_areas` adds those steps
- Returns one user message with a step-by-step workflow over the tools above, ending in a peer comparison, and an outline for the findings

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

EDGAR-specific:

- Requests stay under SEC's limit of 10 per second. After a 429, calls fail as `rate_limited` with a `retryAfter` in seconds until the block can lift, ten minutes by default
- Companies resolve from current and former tickers and names, including delisted companies and tickers written the way market data feeds write them (`BRK.B`, `UEC.N`). `resolvedAs` says when the input was read as something else
- Friendly concept names follow the XBRL tags companies have used over the years. `secedgar_get_financials`, `secedgar_get_snapshot`, and `secedgar_compare_companies` read them the same way, so their numbers agree
- Date and form filters reach past a company's recent filings into SEC's older archive pages, up to 10 pages per call
- An optional local SQLite mirror answers ticker lookups and XBRL financials from disk, ranks 13F holders, and screens insider trades across the market (`EDGAR_MIRROR_ENABLED`)

Agent-friendly output:

- SQL over full results: when a response has a `dataset` field, the full result is staged as a DuckDB dataframe (`df_<id>`) while the inline list stays short. Read its columns with `secedgar_dataframe_describe`, then query it with `secedgar_dataframe_query`. The Claude Desktop bundle ships without DuckDB and returns inline results only
- Missing data is named, never filled in: `gaps` with the tags tried, `failed_companies` with a typed `reason`, and `caveats` on incomplete series
- Scan depth is reported: `total_is_exact`, `history_scanned_through`, `older_filings_unexamined`, and `dataset.truncated` tell an agent whether it has everything
- Forgiving inputs: `ticker`, `cik`, and `start_date` are among the accepted spellings of `company` and `filed_after`, and a `limit` above a tool's maximum is served at the maximum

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

SEC asks every client to identify itself with a User-Agent such as `YourAppName your-email@example.com`. There is no account or key to get. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `EDGAR_USER_AGENT` | **Required.** User-Agent sent to SEC, as `AppName contact@email.com`. SEC blocks requests without one. Use plain characters: a curly quote or long dash stops the server at startup. | none |
| `EDGAR_RATE_LIMIT_RPS` | Max requests per second to SEC, 1–10. | `10` |
| `EDGAR_RATE_LIMIT_COOLDOWN_SECONDS` | How long to refuse calls locally after a 429 before trying SEC again, in seconds. | `600` |
| `EDGAR_TICKER_CACHE_TTL` | How long to cache SEC's company and fund ticker files, in seconds. | `3600` |
| `EDGAR_DATASET_TTL_SECONDS` | How long a dataframe lasts after it is staged, in seconds. Queries don't extend it. | `86400` |
| `EDGAR_DATAFRAME_DROP_ENABLED` | Set `true` to turn on `secedgar_dataframe_drop`. | `false` |
| `EDGAR_CLAMP_OVERSIZED_LIMITS` | Serve a `limit` above a tool's maximum at the maximum, and answer a list up to its maximum with the rest named. Set `false` to reject both. | `true` |
| `EDGAR_SAVE_DIR` | Existing folder `secedgar_save_document` saves into: an absolute path, or one starting with `~/`. Used over stdio only. | none (tool off) |
| `EDGAR_MIRROR_ENABLED` | Set `true` to use a [local SQLite mirror](#local-mirror) of SEC's ticker file, XBRL company facts, and 13F and insider data sets. Build it once with `bun run mirror:init`. | `false` |
| `EDGAR_MIRROR_PATH` | Directory for the mirror databases. | `./data/edgar-mirror` |
| `EDGAR_MIRROR_REFRESH_CRON` | Schedule for refreshing the mirror inside an HTTP server, such as `0 9 * * *`. Setting it also starts an hourly job for the 13F and insider data. Without it, run `bun run mirror:refresh`. | none |
| `EDGAR_MIRROR_FALLBACK_LIVE` | Read SEC directly when it may have newer data than the mirror, and use the mirror if that fails. Set `false` to read only the mirror. | `true` |
| `CANVAS_PROVIDER_TYPE` | Engine for dataframes. Set `none` to turn them off. | `duckdb` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install**:

  ```sh
  git clone https://github.com/cyanheads/secedgar-mcp-server.git
  cd secedgar-mcp-server && bun install
  cp .env.example .env   # set EDGAR_USER_AGENT
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run --rm -e EDGAR_USER_AGENT="YourAppName your-email@example.com" -p 3010:3010 ghcr.io/cyanheads/secedgar-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/secedgar-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-e", "EDGAR_USER_AGENT=YourAppName your-email@example.com", "ghcr.io/cyanheads/secedgar-mcp-server:latest"]`. To build locally, `docker build -t secedgar-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

### Local mirror

With `EDGAR_MIRROR_ENABLED=true`, build the mirror once, then refresh it daily. In Docker, run these with `docker exec <container>` and keep `EDGAR_MIRROR_PATH` on a volume.

```sh
bun run mirror:init      # Build the mirror from SEC's bulk files
bun run mirror:refresh   # Update it
bun run mirror:verify    # Show its status and test a few reads
```

The mirror has four layers. `mirror:init` and `mirror:refresh` take layer names, such as `bun run mirror:init 13f insiders`, and run all four without them.

| Layer | Holds | Size |
|:---|:---|:---|
| `tickers` | SEC's company and fund ticker files | small |
| `companyfacts` | XBRL facts of every company | about 1.3 GB to download |
| `13f` | The newest five 13F data sets, for ranked holders | about 0.5 GB to download, 81 MB of disk a quarter |
| `insiders` | The newest five quarters of insider data sets, plus the days since | per quarter, about 10 MB to download and 20 MB of disk |

`mirror:init` loads SEC's files only. A refresh also reads each Form 4 filed since the newest insider data set from EDGAR, one request at a time at no more than half of `EDGAR_RATE_LIMIT_RPS`. A first run late in a quarter can span about 30,000 filings. Catch-up time depends on the backlog and request rate.

With `EDGAR_MIRROR_REFRESH_CRON` set, an HTTP server loads `13f` and `insiders` hourly even if `mirror:init` never ran. A scheduled run that reaches six hours resumes on its next turn. If one quarterly file fails, the refresh continues with the others and reports the first failure.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Twenty tools across filings, financials, ownership, and dataframes. |
| `src/mcp-server/resources` | Resource definitions. XBRL concepts and filing types. |
| `src/mcp-server/prompts` | Prompt definitions. Company analysis prompt. |
| `src/services/edgar` | SEC EDGAR service layer — paced client, company lookup, XBRL concept series and filing instances, ownership-form parsers, and HTML-to-text conversion. |
| `src/services/edgar/mirror` | Optional local SQLite mirror of tickers, XBRL company facts, 13F holdings, and insider trades. |
| `src/services/canvas-bridge` | Dataframe staging on the framework's DuckDB canvas: naming, expiry, and SQL limits. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `scripts/` | Build and check tooling, plus the `mirror:*` commands. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |
| `skills/` | The published `secedgar-guide` agent skill, served over MCP and shipped in the package, the `.mcpb` bundle, and the Docker image. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools in `buildToolDefinitions()` (`src/mcp-server/tools/definitions/index.ts`), and resources and prompts in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
