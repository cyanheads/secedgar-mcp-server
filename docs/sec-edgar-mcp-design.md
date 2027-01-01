# SEC EDGAR MCP Server: Design

How `@cyanheads/secedgar-mcp-server` is shaped, what SEC's systems force on it, and which decisions are still in force. Conventions for editing the code are in [`CLAUDE.md`](../CLAUDE.md). Installation and configuration are in the [README](../README.md).

| Section | Read it before |
|:--------|:---------------|
| [Purpose](#purpose) | Judging whether something belongs in this server |
| [Tools](#tools) | Adding a tool, or merging or splitting one |
| [Endpoints](#endpoints) | Adding or moving an upstream read |
| [SEC quirks](#sec-quirks) | Trusting anything an SEC endpoint returns |
| [Local mirror](#local-mirror) | Changing a read the mirror serves, or how it syncs |
| [Decisions](#decisions) | Reversing a default |

---

## Purpose

[EDGAR](https://www.sec.gov/edgar) is the SEC's public filing system. Every US public company, fund, and corporate insider files there. The data is free and needs no key, but it is spread over three hosts and many formats: JSON APIs, a full-text search index, static ticker files, quarterly index files, and an archive of HTML, XML, and plain text going back to 1993.

This server gives an agent the answers people go to EDGAR for: what a company filed, what a filing says, what the numbers were, and who owns what. The users are analysts, investors, researchers, journalists, and compliance staff, usually through an agent that does not know EDGAR's conventions.

Three goals follow from that:

- **Absorb EDGAR's vocabulary.** Callers say "revenue" and "Apple", not `RevenueFromContractWithCustomerExcludingAssessedTax` and `0000320193`.
- **Never return a wrong number quietly.** EDGAR has many ways to give a plausible wrong answer: a rounded proxy figure, a retired tag, a partial index. When the server can tell, it says so in the result. When it can't answer, it says what would.
- **Stay inside SEC's rate limit.** One 429 blocks the server's address for at least ten minutes, for every caller.

**Out of scope.** The server only reads from EDGAR; the one file it writes for a caller is the document `save_document` downloads. EDGAR's filer submission APIs need filer credentials and are not wrapped. Prices, estimates, and news are not in EDGAR.

**License.** The data is treated as public domain. Works of the US government carry no copyright (17 U.S.C. § 105), and nothing in SEC's terms bars caching, redistributing, or hosting what EDGAR publishes. SEC's [access policy](https://www.sec.gov/search-filings/edgar-search-assistance/accessing-edgar-data) limits request rate and asks for a User-Agent with a contact address.

---

## Tools

Every name starts with `secedgar_`. The input and output schemas are in `src/mcp-server/tools/definitions/`.

| Tool | Why it exists | Why it is separate |
|:-----|:--------------|:-------------------|
| `company_search` | Everything starts from a CIK, and people have a name or a ticker. Returns the company, SEC name intervals, filer category, business contact and EIN when supplied, and optionally recent filings. | One submissions read returns both, so a second tool for the filing list would repeat the request. |
| `search_filings` | Finds filings by what they say, by form and date from 1993 on, and by business address or incorporation from 2001 on. Lists the parties EDGAR names. | The only tool with a text query and no company requirement. |
| `get_filing` | Reads one filing as text: a page, a named section, or the page around a phrase. | A 10-K can pass 500,000 characters, so reading needs its own paging and navigation. |
| `get_filing_facts` | One filing's XBRL facts with their dimensions: segment, product, region, debt instrument, and so on. | Company facts carry no dimensions and miss some filings entirely, so this reads the filing's own instance. |
| `save_document` | Saves one document of a filing as SEC serves it, for a caller who needs the file itself. | The only tool that writes to disk, so it is off without a save folder, and on stdio only. |
| `get_material_events` | Lists a company's 8-Ks with each item code decoded and filterable. | 8-K questions are about the event ("officer departures"), and the event is only a code in the filing list. |
| `get_financials` | One concept's full history for one company, one value per period. | A series has problems a single value doesn't: mixed units, restatements, year-to-date rows, missing years. |
| `get_snapshot` | The latest value of every catalog concept for one company, from one request. | "How does this company look now" would otherwise take one `get_financials` call per concept. |
| `compare_companies` | Up to 8 concepts across 10 named companies, aligned by period. | Aligning fiscal years across companies is where hand-built comparisons go wrong. |
| `fetch_frames` | One concept in one period for every filer, or for one industry (`sic`), ranked. | Answers "who had the most", which needs all companies and not a named list. |
| `search_concepts` | Finds the friendly name or raw tag to ask for, or lists the tags one filer reports. | The catalog covers a few dozen concepts. Everything else starts from a tag the filer uses. |
| `get_insider_transactions` | Form 4 trades in an issuer, or one insider's trades across issuers. | Form 4 is XML with its own codes, derivative tables, and footnotes. |
| `screen_insider_trades` | Companies ranked by how many officers and directors bought, or sold, in the open market. | Starts from the market, not a company. SEC has no endpoint for it, so it reads the mirror and is off without one. |
| `get_institutional_holdings` | What a 13F manager held in a quarter (with amendments applied), and optionally what changed since another quarter (`compare_to`). | Starts from the manager, where `find_holders` starts from the issuer. |
| `find_holders` | Which 13F managers held an issuer in a quarter. | SEC has no endpoint for it. It ranks by position size from the mirror's 13F data sets for a stored quarter, and otherwise searches filing text by CUSIP. |
| `get_beneficial_owners` | Holders of 5% or more of an issuer, or one holder's own 13D and 13G filings. | These carry percent of class and stated purpose, which 13F doesn't have. |
| `get_fund_holdings` | A mutual fund or ETF series' positions, from NPORT-P. | Funds report by series, not by company, and on their own schedule. |
| `dataframe_describe` | Lists the columns of a table another tool staged. | Column names have to be known before writing SQL. |
| `dataframe_query` | Runs read-only SQL over staged tables, and joins them. | Aggregation in SQL returns one answer in place of thousands of rows. |
| `dataframe_drop` | Removes a staged table early. | The only destructive tool, so it is off unless the operator turns it on. Tables expire on their own. |

Fourteen tools can stage their full result as a table named `df_<id>` and return a page of it. A caller who needs the whole set queries it with SQL.

**Resources.** `secedgar://concepts` is the concept catalog and `secedgar://filing-types` explains common forms and decodes 8-K items. Both are static. Company data stayed a tool: the submissions document is large, and callers need to filter it.

**Prompt.** `secedgar_company_analysis` walks through a filings review of one company.

**Skill.** `skills/secedgar-guide/` holds what no single tool description can: which ownership tool answers which question, where each identifier comes from, and what to check before saying something is absent.

---

## Endpoints

| Source | URL | Used for |
|:-------|:----|:---------|
| Ticker files | `www.sec.gov/files/company_tickers.json`, `company_tickers_mf.json` | Resolving companies and funds, in every tool that takes one |
| Investment company series and class file | `www.sec.gov/data-research/sec-markets-data/investment-company-series-class-information` | Discover the newest annual CSV for series names, including classes without tickers. The download path varies by year. |
| Submissions | `data.sec.gov/submissions/CIK{cik}.json`, plus older pages it names | A filer's filing list: company search, 8-Ks, insider, 13F, 13D/G, and fund filings, filing metadata |
| Company concept | `data.sec.gov/api/xbrl/companyconcept/CIK{cik}/{taxonomy}/{tag}.json` | `get_financials` |
| Company facts | `data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json` | `get_snapshot`, `compare_companies`, `search_concepts` for one filer, and `get_financials` where company concept falls short |
| Frames | `data.sec.gov/api/xbrl/frames/{taxonomy}/{tag}/{unit}/{period}.json` | `fetch_frames` |
| Full-text search (EFTS) | `efts.sec.gov/LATEST/search-index?q=` | `search_filings` from 2001, `find_holders` without a ranking, the filer of an accession number, subsidiaries exhibits, NPORT-P dates |
| Entity index | `efts.sec.gov/LATEST/search-index?keysTyped=` | Filers with no ticker: private companies, managers, people |
| Full index | `www.sec.gov/Archives/edgar/full-index/{year}/QTR{n}/master.idx` | `search_filings` before 2001 |
| Filing archive | `www.sec.gov/Archives/edgar/data/{cik}/{accession}/` | Documents, their index, SEC's header pages, and the XBRL instance and labels (`MetaLinks.json` or the label linkbase) `get_filing_facts` reads |
| Company browse | `www.sec.gov/cgi-bin/browse-edgar` (Atom) | The filings of one fund series |
| Fails-to-deliver | `www.sec.gov/files/data/fails-deliver-data/cnsfails{YYYYMM}{a,b}.zip`, listed on `www.sec.gov/data-research/sec-markets-data/fails-deliver-data` | The CUSIP behind a ticker in a past month, and the ticker behind a holding's CUSIP |
| Financial Statement Data Sets | `www.sec.gov/files/dera/data/financial-statement-data-sets/{year}q{n}.zip` | Filers’ SIC codes for `fetch_frames` with `sic`, and lead registrants for `gen:joint-filings` |
| Quarterly XBRL index | `www.sec.gov/Archives/edgar/full-index/{year}/QTR{n}/xbrl.idx` | `bun run gen:joint-filings` builds the joint periodic filing index offline for frame rankings |
| Bulk facts | `www.sec.gov/Archives/edgar/daily-index/xbrl/companyfacts.zip` | The mirror only |
| 13F data sets | linked from `www.sec.gov/data-research/sec-markets-data/form-13f-data-sets` | The mirror only |
| Insider data sets | linked from `www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets` | The mirror only |
| Daily index | `www.sec.gov/Archives/edgar/daily-index/{year}/QTR{n}/`, and the Form 4 submissions it lists | The mirror only: Form 4s filed since the newest insider data set |

---

## SEC quirks

Each of these was observed on the live service. Most return a success status, so nothing fails if the code forgets one.

### Limits and transport

| Quirk | What the server does |
|:------|:---------------------|
| SEC allows 10 requests a second per IP and answers more with a 429. The block lifts only after the rate has stayed under the limit for ten minutes, and each request sent meanwhile restarts that clock. | Spaces request starts, never retries a 429, refuses calls locally during the cool-down, then sends one probe. |
| A request with no contact in the User-Agent gets blocked. | Startup fails without `EDGAR_USER_AGENT`, or when the runtime can't send its value as a header. |
| `data.sec.gov` needs the CIK padded to ten digits. The archive wants it unpadded and answers the padded path with a 301. | Pads for one, strips for the other. Otherwise every archive read costs two requests. |
| The archive ignores `Range`. A ranged request returns the whole body with a 200. | Reads the head of a large document and cancels the stream. Bun delivers at least 262,144 bytes in the first chunk, so that is the floor. |
| Archive text is served as `text/html` with no charset, and some SEC renderings are ISO-8859-1 declared only in a `<meta>` tag. | Decodes by the header's charset, then the `<meta>` tag, then UTF-8. |
| The archive sometimes answers 404 for a filing that exists, and caches that answer for minutes. | Checks other EDGAR sources first. If one shows the filing, the error is the retryable `filing_not_served`. |
| Bun's `fetch` returns a compressed body cut off on the way as if it were whole. | On Bun, asks for gzip undecoded and decodes it itself, so a short body fails. |
| SEC adds a script tag to the HTML it serves, and the sizes its listings give are approximate. | `save_document` saves the bytes as served, and notes a text file that came shorter than listed. |

### Companies

| Quirk | What the server does |
|:------|:---------------------|
| The ticker file lists current tickers only, and drops a company when it delists or changes its symbol. | Ships two generated assets, former names and former tickers. |
| Until 2020-05 the ticker file kept companies that had delisted long before. | Treats the month in a former-ticker row as when it was last captured, never as a delisting date. |
| Names are written surname first (`SCHWAB CHARLES CORP`), with spaced initials (`J M SMUCKER Co`), state tags (`US BANCORP \DE\`), and no accents. | Compares folded forms and word sets, and returns the name as SEC writes it. |
| Class shares are hyphenated (`BRK-B`), while brokers write `BRK.B`. `ALDF.U` is the file's one dotted ticker. | Retries a dotted or slashed symbol with a hyphen after the exact lookup misses. |
| Registrants can differ only in their suffix: TORO CO and TORO CORP. are unrelated. | Keeps `corp`, `inc`, `co`, and `ltd` apart when comparing. |

### Filing lists

| Quirk | What the server does |
|:------|:---------------------|
| The submissions document's `recent` block holds the last year or 1,000 filings, whichever is more. JPMorgan's holds more than 26,000. Older filings are on separate pages of a few hundred kilobytes each. | Walks the pages through one shared reader, 10 at most per call, and reports how far it got. |
| A page's listed date range can be a day off its own rows, in either direction. | Widens the page selection by a day on each side and filters rows by their own dates. |
| A filing appears in the feed of every party to it. `fileNumber` tells the sides apart, in opposite directions: a Form 4 row carries one in the reporting owner's feed and none in the issuer's, and a 13D or 13G row carries one in the subject company's feed and none in the filer's. | Picks the side from the row, before reading any document. |
| An issuer can be a reporting owner of itself, and then its own Form 4 rows carry its own file number. | Learns the company's own numbers from its other forms and reads those rows. |

### Full-text search

| Quirk | What the server does |
|:------|:---------------------|
| The index starts in 2001. | Serves 1993–2000 from the full index and the archive. Text matching there needs a company, because the server reads the filings itself. |
| A hit is a matching document. A filing whose body and exhibit both match is two hits, and `hits.total` counts documents. | Returns one row per filing. A filing count is exact only when one window held every match, or when the search has no text and so matches primary documents alone. |
| EDGAR ignores `size` and serves up to 100 documents from an offset no greater than 9,900. Totals stop at 10,000. | Send `sort=desc` or `sort=asc` before paging by `from`. Omit `sort` for relevance. |
| A filing can have hundreds of parties. Locations and SIC codes can omit entries. | Keep the party list in EDGAR order. Show five additional parties only when all are available in the dataframe. Never assign roles or join a partial list of addresses by position. |
| `collapse`, `aggs`, and the singular `entity` parameter are ignored. | Collapses and counts locally, and scopes with the plural `ciks`. |
| A date range needs `dateRange=custom` and both ends. With one end, the dates are ignored. | Fills in the missing end and says so. |
| A base form matches its amendments too, an `/A` form matches only itself, and a list holding both matches nothing. | Sends one request for each kind and merges them. |
| An uppercase `NOT` or a leading `-` inside a phrase excludes, `NEAR()` works only between two index words, and lone punctuation is a required term that matches nothing. | Parses the query itself and refuses what EDGAR would misread. |
| A failure in SEC's search cluster arrives as a 200 with `errorType` in place of hits. | Retries the connection and timeout classes, fails the others at once, and never reads either as an empty result. |

### XBRL

| Quirk | What the server does |
|:------|:---------------------|
| Every filing repeats earlier periods, so one year's revenue appears in several filings. SEC marks one fact per period with a `frame`. | Keeps framed facts only. |
| The frame goes to the latest-filed fact. Since the pay-versus-performance rule, proxy statements repeat five years of net income, often rounded and sometimes with the wrong scale or sign. | Replaces a proxy-held frame with the figure from the filer's own report. A frame across all filers names no form, so there the operating cash flow frame tells which rows to check. |
| Any year-long duration can take an annual frame, including a 10-Q's trailing twelve months. | Drops a 10-Q-held annual frame unless it covers a fiscal year that has closed. |
| Since about 2021, a fiscal fourth quarter has no value of its own. The 10-K gives only the year, so one calendar quarter a year is missing. | For amounts that add up, derives it from two reported totals and marks it. Otherwise names its dates and why it is missing. |
| SEC gives a calendar quarter to the one fiscal quarter ending nearest its close. A 12-week quarter can lose it to the next, though the 10-Q reports both. | Returns the quarter under its own dates. |
| Most 10-Q cash-flow lines are year-to-date totals with no frame. | Derives the single quarters, and serves the totals as a separate `ytd` series. |
| Filers change tags. Revenue moved to the ASC 606 elements around 2018, so its current tag has no annual frame before 2014. | Walks an ordered list of tags and names the tag behind each value. |
| A 20-F filer reports the same year in its own currency and in a USD convenience translation. | Reads one unit per series and names the others. |
| SEC's XBRL data stopped carrying IFRS filings' `ifrs-full` facts in late March 2026, though the filings are still flagged as XBRL. | Compares the filer's newest annual report with the newest fact and warns when the report's facts are missing. |
| Company concept serves some units as an empty object where a list belongs. | Drops such a unit and answers from company facts. |
| Frames are published for `us-gaap` and `dei` only. | `fetch_frames` offers only those two. |
| Company facts and frames carry no dimensions, and some filings, such as a proxy statement's pay table, never reach them. | `get_filing_facts` parses the filing's own instance. |
| An axis can hold subtotals and repeated segment figures beside its parts. | Keep each context. A marker-only subtotal or an equal segment repeated with a consolidation marker stays out of the sum. A nonzero gap as large as the largest absolute part cannot pass as rounding. |
| Frames carry no industry code. The Financial Statement Data Sets do, in `sub.txt`, the first entry of a zip of up to 122 MB. | Reads each quarter's zip only until that entry is whole, under 1 MB. |

### Filing documents

| Quirk | What the server does |
|:------|:---------------------|
| The largest document in a filing is often an exhibit. | Reads the primary document SEC's feed or header page records. |
| The submissions feed can name a bare XML file even where SEC publishes labeled text, as on ATS-N. | For a default read up to 600,000 raw bytes, prefer the feed's stylesheet, then the matching rendering in the accession's `-index.json`. When the copy or that index can't be read, serve the raw text with a notice, and look for the copy again, for at most 10 seconds, on a later call from `offset` 0. A save defaults to the original file. |
| Many 2000–2001 indexes list documents as `0001.txt`, which answers 404. The file is served as `<accession>-0001.txt`. | Tries the second spelling, then the full submission. |
| Older filings are one plain-text submission, with documents inside SGML tags. | Keeps the lines of plain-text bodies, since headings depend on them, and converts every document in order. |
| Full submissions contain encoded images and pages SEC's XBRL viewer generated. | Leaves both out of the text. |
| Inline XBRL filers put a `style` attribute on every span. In ASML's 20-F that is 20.5 of 24.9 million characters. | Drops the attributes before parsing. The parser takes 16,777,216 characters, and ASML's financial statements fell past that. A document still too large says how much is missing. |
| A 10-Q numbers its Items from 1 in each Part, and no heading prints the two together. | Reads `Part II, Item 1A` as that Item inside that Part, and the notice says so. |
| Before 2005, layout tables make text noisy. Figures inside images are invisible. | A known limitation. |
| SEC's renderings draw a ticked or unticked box as an image with a fixed path and a varying `alt` text. Form 25-NSE uses inputs, and Form MA keeps answers in text inputs. | Prints `[x]` or `[ ]` for a box, and a text input's value. |
| Renderings of N-MFP3, SBSE, and SBSE-A close `</body></html>` after a title block and put the report behind it. | Drops an early closing tag, so the report is read. |

### Ownership and funds

| Quirk | What the server does |
|:------|:---------------------|
| Schedules 13D and 13G became XML on 2024-12-18. Earlier ones are text, and a few text filings still arrive under the old form names. | Parses the XML, counts the older filings, and points to them. |
| 13D and 13G are different schemas: other element names, other nesting, no owner CIK and no purpose text in 13G. | One parser for each. |
| 13F values were in thousands of dollars until 2023-01-03 and whole dollars since. About 2% of earlier filings gave dollars already, and about 4% of recent ones still give thousands. | Goes by the filing date, unless the share prices the values imply rule that unit out, which the answer states. A NEW HOLDINGS amendment with fewer than five prices is read in the unit of the table it amends when its own prices allow it. |
| About half of 13F amendments marked NEW HOLDINGS resubmit the whole table. | One that repeats half the positions or more, or has the same total value, replaces the table. |
| 13F tables state no ticker, and NPORT-P positions are identified by CUSIP or ISIN. | Takes each CUSIP's symbol from the fails-to-deliver files of the three months ending with the report date. One month alone misses securities with no fails. |
| The fails files sit in four directories, pad some symbols with `XXXX` or `ZZZZ`, put payment codes in the symbol column, and write class shares without a separator (`BRKB`). | Asks at the usual address and reads SEC's page after a 404, strips the padding, and respells a class as the ticker file does. |
| SEC's insider data sets round counts and prices to 0.01, attach natures of ownership to the wrong rows in some filings, and list rows in no order. | Rounds Form 4s from the daily index the same way, restores row order from each row's key, and puts each nature back on the indirect rows. |
| SEC posts a day's index around 22:00 New York time, sometimes days late or twice. | The catch-up records each index it has read by the time SEC posted it, and reads one posted again. |
| 13F tables leave off a registrant's state tag. `"US BANCORP"` matches 2,315 documents in one quarter's window; the name with its `\DE\` tag matches 2. | Drops the tag before searching by name. |
| A fund ticker's CIK is a trust. iShares Trust lists 390 series. | Resolves a fund to its series. |
| An NPORT-P names its series only inside the document. Neither the filing list nor full-text results carry the series ID as a field. | Finds a series' reports through company browse, which accepts a series ID where a CIK goes. |
| Series in one trust have different quarter ends, and reports publish about 60 days late. | Orders reports by period and returns the period and the lag. |

---

## Local mirror

`EDGAR_MIRROR_ENABLED=true` keeps a SQLite copy of the ticker files, SEC's bulk XBRL facts, and its 13F and insider data sets, built on the framework's `MirrorService`. It takes the heaviest reads off the shared rate limit, answers some of them during a 429 block, and answers two questions SEC has no endpoint for: who holds a security, by size, and where insiders are buying. It needs SQLite and a disk, so it runs on Node and Bun and is skipped on Cloudflare Workers.

### Layers

| Layer | Source | Table | Serves |
|:------|:-------|:------|:-------|
| Tickers | `company_tickers.json` and `company_tickers_mf.json` | `tickers`, keyed by ticker, indexed by CIK | `resolveCik` |
| Company facts | `companyfacts.zip` (about 1.3 GB) | `company_concepts`, keyed by CIK, taxonomy, and tag; indexed by taxonomy and tag, and by CIK | `tryGetCompanyConcept`, `tryGetCompanyFacts`, `tryGetFrames` |
| 13F | The newest five 13F data sets (`thirteenf.sqlite`) | Filings, and each one's position per CUSIP and kind | `find_holders` |
| Insiders | The newest five quarterly insider data sets, and the daily index since (`insiders.sqlite`) | Form 4 and 4/A filings, their open-market trades, and their other rows | `screen_insider_trades` |

In the company-facts layer, one row holds a filer's full history for one tag, in SEC's own JSON. A point read, a whole-company read, and a cross-company frame all come from that one table. Storing each fact as a row would take about 10⁸ rows and leave the range where embedded SQLite works well. There is no text index, since every read is an exact lookup.

Filing text, the submissions documents, and full-text search are not mirrored.

### Syncing

- `mirror:init` builds every layer, or the ones named, streaming the facts archive with bounded memory. `mirror:refresh` updates them, by hand or in the server over HTTP: `EDGAR_MIRROR_REFRESH_CRON` drives the ticker and facts layers, and setting it also starts an hourly job for the 13F and insider layers. Each layer syncs even when another fails, and the run then reports the first failure.
- A data-set layer loads its files newest first and publishes each in one commit, so readers keep the old answer until then. It asks once a day whether SEC has replaced a stored file. A failed download or replacement check leaves the published copy intact. Other files can still load. The first failure survives the daily step and the scheduled job's six-hour budget.
- `mirror:refresh` then reads each Form 4 filed since the newest insider data set from the daily index, one at a time, at no more than half the configured request rate, and behind callers' requests when the server itself runs it. A separate process has its own pacer, so its requests add to the server's. A first run late in a quarter is about 30,000 filings. It resumes where it stopped, and `mirror:init` leaves it out.
- A published insider file supersedes daily data for that quarter even when SEC drops its link. Coverage joins adjacent quarters over days without indexes. A 403 with XML `AccessDenied` counts as pending only for a current quarter with no stored index when the parent listing confirms the directory is absent.
- The facts layer records the archive's `Last-Modified` as its checkpoint only after reading the whole archive. An interrupted run leaves no checkpoint, so the next one starts over instead of passing for complete. With no valid date, it records none. An invented timestamp would make stale facts look current.
- The ticker layer deletes symbols that SEC's files no longer list. A refresh that would delete more than a quarter of the rows fails and changes nothing, since that points to a truncated file. `mirror:init` applies such a drop.
- A lease lets one process sync a store at a time. A killed run's lease lapses after 2 minutes.
- The Docker image includes the `mirror:*` commands, so a running container syncs with `docker exec <container> bun run mirror:refresh`.

### Routing

With `EDGAR_MIRROR_FALLBACK_LIVE` on (the default), a read goes live wherever SEC may have something newer. The store answers when that live read fails for any reason but the caller's cancel.

| Read | Goes live when | Otherwise |
|:-----|:---------------|:----------|
| Ticker index | Every `EDGAR_TICKER_CACHE_TTL` | The store's rows, if `company_tickers.json` fails. Its fund rows always fill in behind the live fund file. |
| One filer's facts | The filer's newest XBRL filing was accepted on or after the day before the checkpoint, or the store doesn't hold the filer | The store. A tag it lacks is an answer (not reported), with no live read. |
| A frame | The period was still open for filing at the checkpoint: until November 1 of the next year for an annual frame, and until six months after the quarter for others | The store, with the frame-holder corrections applied. Live on a miss. |

- Learning when a filer last filed XBRL costs one submissions read per filer per TTL, and none when the call has already read that document.
- After a failed live read, the store answers for that filer without asking SEC for 60 seconds, or for `retryAfter` when that is longer.
- A live 404 for a tag the store holds answers from the store, because SEC never removes a reported fact.
- Frames need a store whose last sync finished. A partial store returns a frame that looks complete. Point reads use any store that has completed once.
- With `EDGAR_MIRROR_FALLBACK_LIVE=false`, these reads send nothing to SEC. A miss is empty, and a layer that never synced is an error.
- Frames built from the store have no business location, which only the live API adds.
- The 13F and insider layers have no live counterpart and ignore `EDGAR_MIRROR_FALLBACK_LIVE`. `find_holders` ranks a quarter the 13F layer covers and searches filing text otherwise; `screen_insider_trades` states the dates the insider layer covers.
- Industry codes for `fetch_frames` `sic` and the tickers on holdings have no layer, so they come from SEC in every mode.

**Why these rules.** Reading the ticker file each TTL costs one request and picks up new listings. Checking each filer's latest filing makes a miss in the store trustworthy, so unchanged filers cost nothing. A closed frame is better from the store, because only the store knows which form each fact came from. A gate on the store's age was rejected: with a monthly refresh it would send every read live, and with a nightly one it would still miss filings made the same day.

---

## Decisions

Each entry is still in force. Most of the measurements behind them are in the comments of the modules concerned.

### Requests

- **The client owns the 429 gate.** The pacer's own cool-down holds queued calls and releases them all when it ends, which can bring on another block. The client's gate refuses calls at once and lets one probe through.
- **A call has a budget for SEC's failures, not a deadline.** Only the time SEC spends failing counts against its 40 seconds. A slow, healthy call is never cut, and a call against a dead SEC still ends inside a client's 60-second default.
- **A download that could outlast the client is waited for by the clock.** A large body that keeps arriving never counts as failing. `get_filing_facts` waits 45 seconds and lets the read go on for up to 180, so a retry finds it done. The industry files behind `fetch_frames` `sic` must arrive within 45 seconds of the call's start, and keep loading for the next one.
- **Optional reads wait behind required ones.** Checks such as the missing-annual-report warning run as side reads, so they add no delay to other calls. If one can't run, the answer goes out without its caveat.
- **A lookup that failed is not a miss.** When EDGAR's entity index is down, the server can't know whether a company exists, so the call fails with that reason and never reports `no_match`.

### Names and tickers

- **An ambiguous name lists its candidates.** Picking the first of several gives a confident answer about the wrong company, and nothing in the result shows it.
- **Local matches outrank EDGAR's entity index.** The index answers "Charles Schwab" with a filer from 2008–2010 as its only exact hit. The ticker file has the broker under SCHWAB CHARLES CORP, which the word-order comparison finds.
- **New ways to match run last.** A new pass is reached only when the existing ones miss, so input that resolves today keeps its answer.
- **Uppercase input is read as a ticker first.** `BK` is BNY, not BK Technologies. The accepted cost is that a two-letter initialism typed without its last period reads as a ticker with an exchange code: `B.P` is Barrick, while `B.P.` and `b.p` are BP.
- **A ticker several companies have held means the latest holder.** The result names the earlier ones. Failing it as ambiguous would break calls that work today.
- **A former ticker gives way to a better name match.** `CHUBB` is Chubb Ltd's exact name, not CommerceHub's old symbol. `DINE` is Dine Brands, because the symbol's last holder is gone and one company's name starts with it. The result then names the former holder too.
- **Letters inside a name don't beat a former ticker.** `FDC` is First Data, not FDCTech, and `DENN` is Denny's, not Avery Dennison. Of 23,357 former symbols, 256 used to answer another company that only had those letters in its name.
- **A delisted company's name still resolves, but only when typed whole.** The former-ticker asset holds the name each symbol was listed under. A partial match on a company that no longer trades is weaker evidence than a suggestion.
- **The entity index goes before former listed names for filers.** A 13F manager, an insider, or a 13D filer may never have had a ticker, and the index lists the manager beside the delisted issuer of the same name.
- **Name matches need evidence of the filing role.** A document search can find a manager in a holdings table or a company on the subject side of a schedule. Use form-specific evidence for a disputed name, preserve explicit identifiers and keep ambiguous matches visible. A quarter's filing window alone cannot establish the report period.
- **Trust and series are different identities.** A name shared with a trust can add a series ID to the company profile. A partial series name offers choices, since a fund name can contain the name of an unrelated company. The annual file can lag a new fund.
- **`company_search` puts one former listing ahead of the index.** The index holds only today's names, so its one exact hit for `LendingClub` is a subsidiary of the company meant. It keeps its answer when several companies were listed by the name, or when the old listing was a foreign company's receipts or home shares, whose registrant files no annual reports. Either way, the result names the other.
- **Only a subsidiaries exhibit names a parent.** For a private company, other 10-K mentions are mostly a lender's investment list or a competitor's description, and neither shows ownership.
- **A failed exhibits search leaves `no_match`.** It is the last step and the answer is already "no match", so the message says that search didn't run.

### Search

- **A query EDGAR can't evaluate is refused.** EDGAR would return an exact count for a different question. The error carries searches that do work.
- **One grammar covers both sides of 2001.** A query means the same thing whether SEC's index or the local scan answers it. Both ignore quotes and punctuation around a term.
- **`OR` joins only the word or quoted phrase on each side.** Words that look like unquoted phrases are read as written, and the answer or refusal gives the quoted form to send instead.
- **Form names are respelled only when the reading is certain.** `Form 4` and `10K` used to return an exact zero that read as "no such filings". Anything else is searched as typed, and an empty result suggests close names.
- **Date order stays the default, and a notice offers the company search.** Relevance put more of the company's own filings on the first page for some of nine company queries, fewer for others, and brought up filings from as far back as 2005 for topics. A `ticker:` term answers all nine, so an unscoped query that reads as a company and a form gets that call in the notice.
- **One company per search.** `company` can carry a multiword name, so it uses the filer resolver, including EDGAR’s entity index for unlisted filers. A `ticker:` term still uses the ticker resolver. Both paths pass one CIK to the full-text index and the archives. Show the filer and former-name reading when known, including when no filing matched.
- **A second company term, or an excluded one, is an error.** EDGAR ignores `-ticker:AAPL` and returns the same documents without it.
- **Page in the source's units.** For a single full-text request, `next_offset` counts documents for all sort orders. A filing can recur across pages. Past 9,900, narrow the search. Archive, cross-era and mixed-group searches count filings already in hand. Each full-text group contributes one sorted window to a merge.
- **Place filters require full-text coverage.** A pre-2001 index has no addresses. Use `locationCodes` with `locationType=incorporated` for incorporation. Canada spans its province codes and the country code. The US country code alone would omit most US filers.
- **Impossible dates and inverted windows fail before any request.** They used to come back as empty successes. The checks are refinements, which left the advertised schema unchanged.

### Concepts and series

- **Friendly names, with raw tags as the way out.** A model will not reliably write a 50-character element name, and the right one changes over time. The catalog has 42 concepts, and any raw tag works.
- **A banking line can be a flow or a balance.** Deposits and net loans are balances. Keep bank lines from any filer but show their gaps only for deposit reporters. Net interest by itself is common outside banking. SEC's loan frames can omit a filer whose company facts contain the figure.
- **A warning preserves the reported revenue series.** An ASC 606 line below revenue net of interest expense or the sum of net interest and noninterest income can represent only fees. Compare like periods and units. Neither a different definition nor a calculated sum replaces the reported value.
- **An alias has one reading.** `eps`, `net_sales`, and `total_debt` each name more than one quantity, so they stay unknown and the error suggests names. `total_debt` gets no formula either: the catalog has no current-debt concept, and any formula would understate it.
- **A filer's tags are listed by last use.** Company facts keep every tag a filer ever used. JPMorgan has 215 tags about securities and still reports 102 of them, and an alphabetical first page of 50 held 11 of those.
- **Anything shaped like a tag is tried.** Every SEC element has that shape and matching is case-sensitive, so nothing that could return data is refused. Everything else stops before it reaches a request path.
- **camelCase is split only when it opens in lowercase.** No SEC element does. Splitting `InterestExpense` would read a ladder of four tags in place of the one asked for.
- **A tag with a different definition is offered, never substituted.** `debt` means noncurrent debt. For most filers that report both, the total including current maturities is a different number, so it is a related tag. A bank that tags only the total gets a pointer to it. So does a filer whose own tag lacks the period type asked for: PNC reports net income as `NetIncomeLoss` in its quarters and as `ProfitLoss` for the year, so an annual request names `ProfitLoss`. Give the call for each missing period type a related tag supplies, defining that tag once per line. An annual call cannot retrieve a quarter. A related tag with short durations alone is readable with `get_financials` and `period_type: "all"` even when neither comparison produces a cell.
- **An instant frame can hold a short duration.** A start date distinguishes it from a balance. Keep the dated fact in the series, but leave it out of annual and quarterly comparisons, even at a fiscal year-end. If no full period fills the cell, give the short amount and both dates in a caveat.
- **The order of a concept's tags decides which one leads.** Choosing the tag with the most periods would give Molson Coors a revenue element SEC retired in 2018. Stock compensation under IFRS is the exception, because its two tags swap roles between filers.
- **Dividends per share is a ladder, declared before paid.** Filers split between the two tags and some switch, so a ladder reads a switcher as one series. Where both are reported they nearly always agree.
- **The default unit is the newest value's.** The catalog's own unit says USD even under IFRS, where USD is often only a translation.
- **`fetch_frames` reads one tag and names the rest.** Combining tags is a judgment about definitions, so it is left to the caller.
- **Joint filings are matched by accession, then by the CIK's earlier joint reports.** The bundled XBRL index lists the reporting parties for each joint periodic report. Reassign a frame row only if its CIK is a party and its name identifies one other party. A mirror can instead give a consolidated figure the subsidiary’s own name. Drop that copy only when the indexed report has an identified lead and the lead has the same value and dates. Use the lead from SEC’s quarterly `sub.txt` only when the accession and complete set of CIKs agree. While the quarterly data set is pending, require the same named parties in the latest published quarter, one consistent lead in that group and a co-registrant naming that lead on this accession in SEC’s preceding quarter-end Assets frame. A lead can change even if the parties stay the same. A less frequent lead bracketed by the same more frequent lead is insufficient evidence to drop a stored row. Use the current listed name for display only after resolving the original names. Keep the issuer's own row for equal facts with the same dates, and leave conflicts alone. SEC's frames cite each company's newest filing, so within a quarter most joint accessions are ones the index lacks. Those rows use the CIK's newest joint report that settles the name. This works on live and stored frames without fetching a filing per row.
- **A report filed alone stays with its filer.** A mirror gives every row of a CIK its newest name, and Westar's own 10-Ks then read "Evergy, Inc.". So an unlisted accession from a year the index covers is never reassigned, and the index also lists the reports that joint parties filed alone in its newest year. One filed after the index was built can still be merged into its parent's equal row on a mirror. A row whose name its own CIK has filed under stays too: Noble's parent now has the name its subsidiary had in 2014.
- **`sic` cuts the frame before anything is ranked,** so ranks, totals, the distribution, and the staged table describe the same companies. A data set SEC fails to deliver fails the call, since part of an industry would read as the whole. A 404 is cached for one minute so the next retry can see a restored file.
- **An annual net income ranking is checked before it is returned.** SEC's CY2024 frame ranks The RealReal first with $134 billion, for a loss of $134 million, and a quarter of its top 40 values differ from the annual report. A caveat alone left the answer wrong. A row whose accession number matches the filer's operating cash flow comes from the annual report, and in 288 sampled rows that never cleared a proxy figure. The rest are read one by one, down to the page returned, for at most 10 seconds.
- **Nothing is dropped for looking wrong.** Two tags can disagree by a factor of ten, and the data doesn't show which is right. Each value names its tag so the caller can see the switch.
- **The other taxonomy is suggested, never read silently.** `taxonomy` defaults to `us-gaap`, so the server can't tell a choice from an omission.
- **`taxonomy` means the same on every tool.** A friendly name with an explicit `dei` reads `dei` in `fetch_frames` because it does in `get_financials`.
- **Year-to-date values are a separate series.** A 10-Q duration of more than 121 and fewer than 335 days counts, which is the gap SEC's frame tolerances leave between a quarter and a year.
- **Missing quarters are derived, and only where quarters add up.** "The last eight quarters" needs the fiscal fourth, and callers were doing the subtraction themselves. Earnings per share and averages don't add up, so for those the caveat points to the earnings release.
- **A derived quarter needs two totals on one basis.** A spin-off or an accounting change between two filings makes their difference meaningless: Honeywell's gave a cost of sales of −$2.7 billion. The quarter is left out when a value of the tag changed between the filings, when they share no period to compare, or when the filer's net income shows it recast its own year. Of 954 fourth quarters derived this way that the filers also reported, 930 matched within rounding.
- **Restatements are marked on every row and explained only when they matter.** A caveat appears for a change of 1% or more between returned rows. Naming all of them would put one on about a third of large filers' series.
- **`get_snapshot` doesn't mark restatements.** Of 1,441 newest values across 23 filers, one was a revision, and each value already names its filing.
- **A missing year is found by dates.** Frame labels shift when a fiscal year ends near a month's turn, though no year is missing.
- **A comparison past its caps is answered up to them.** The first 10 companies and 8 concepts are compared, and the rest come back by name with the calls that finish the job. Rejecting the list would cost a round trip, and raising the caps would add a large read for each company.
- **The company cap counts inputs as given.** Nothing past the tenth is resolved, and two names for one company are read once with a caveat. When both lists overflow, the notice names three follow-up calls that read each remaining cell once. A list past 100 is rejected, since a screen that wide is what `fetch_frames` is for.

### Reading filings

- **Tables print as tab-separated rows.** The HTML library's own table layout added 24.8% to text size, broke up 814 multi-word cells so a phrase search missed them, and changed 12 of 14 sampled filings when section links were tracked.
- **A row with text in one cell is layout.** It prints as paragraphs. Filers put prose in table cells, and joining it into one line would destroy the paragraphs of a 13D's Item 4.
- **Sections match a title, a line, or a labeled row, in a fixed order.** There is no fuzzy matching, so `item 8` never opens another item. Filings repeat their section names in the table of contents and in table rows, and the order decides which one a name means.
- **A dash can be typed as a hyphen.** Compare phrases and section titles with dashes folded, but keep differently printed headings in the outline. Certificate schedules can differ only by the separator.
- **Graphics have a summary on reads.** Scanned exhibits can repeat hundreds of filenames on every page. `include_images` restores the list independently of `include_xbrl`. A typed exhibit or primary stays listed, and requesting a binary still gives its link.
- **A financial statement opens by its usual name.** Filers title an income statement "Statements of Operations", "Statements of Earnings", and more, and print the name all over their notes. A title counts only above rows of figures. Over 32 annual and quarterly reports, the three main statements opened by name in 96 of 96 cases, up from 23, though three of those land on a summary table instead of the full statement.
- **A read document stays in memory with its listing.** SEC never changes a filing, so pages after the first send the archive nothing, and they can't fail on the 404s it gives for minutes at a time.
- **A page ends at a line break.** The cut looks back over the last fifth of the page, so a table row isn't split between two pages.
- **Index pages and the submission's zip aren't listed as documents.** They hold only links to the other documents, or copies of them.
- **Conversion depth is capped at 512 levels.** The library recurses, and Node's stack overflows near 1,360 levels, which used to fail a whole pre-2001 text scan. Real filings stay under 100 once legacy page markers are removed.
- **A saved file is the document asked for, never a readable stand-in.** A read swaps a PDF for its text extract; a save doesn't. Only when SEC doesn't serve the primary does the full submission come instead, and the result says so.
- **A save never replaces a file.** The download goes to a `.secedgar-<id>.part` file that is linked to its name when whole. The folder is never created, and the tool stays off over HTTP, where the caller can't reach the file.
- **One filing's facts are staged as one table.** A filing can hold 30,000 facts, and staging it again with every page would fill the shared canvas.

### Ownership

- **13F amendments are applied.** Leaving them as a note made totals wrong: one Berkshire amendment added $1.1 billion. Order is acceptance time, since two amendments can share a day and filers skip amendment numbers. A "new holdings" table that repeats half the positions or more, or has the same total value, counts as a restatement, because adding it would double the portfolio. In data sets from 2025 and 2026, additions share at most 42% and repeats at least 51%; three amendments from early 2019 share 9 to 22% and look like replacements.
- **With no quarter given, the latest period wins.** Managers file old quarters late. The notice says when a later 13F is on file, or when a later quarter ended more than 50 days ago, which covers the 45-day deadline and any weekend or holiday after it.
- **The base filing answers for the cover page.** The original, or the last restatement applied, gives the report type and the other managers. A confidential omission on any of the filings is reported, since it leaves the holdings short.
- **Options stay in the 13F total.** Form 13F values a put or call at its underlying shares, so an options book can dwarf the stock beside it. The total adds up the rows as filed, and the notice says how much of it is options.
- **Holders are searched by CUSIP.** Managers abbreviate issuer names, so a name search can return a small part of the holders as an exact count. The CUSIP comes from SEC's fails-to-deliver file for the quarter's last month. Names are the fallback, and the result says so. A 404 establishes absence only if SEC's links page omits that file. An incomplete side read never supplies a later primary lookup.
- **13D and 13G filings say whose a CUSIP is.** Tickers pass between companies, and the ticker file records only who had one at each capture. A 13D or 13G carries the CUSIP on its cover and names the issuer as its subject, so a full-text search for the CUSIP finds the company. One schedule alone can mistype a CUSIP, so it takes two, or one that the ticker file agrees with. SEC's description of the security decides when the schedules don't.
- **A listing the company still has settles what both miss.** EDGAR lists Banco Bradesco under a translation, `BANK BRADESCO`, and files the 13D and 13G filings on its CUSIP under an older registrant. The first six characters of a CUSIP number the issuer, so the company's ticker carrying the same number in a later month shows the listing is the same one. A successor can take a listing over with its number, as Navigator Gas did `NVGS`, so the company must also have registered or reported by the quarter's end. The check is skipped when another company is on record for the ticker, when 13D and 13G filings name another registrant currently listed in SEC's ticker files, when SEC describes a fund and the company isn't one, and when SEC's description opens with another listed company's full name, as `UBS AG ETRACS` does on notes still listed for Credit Suisse AG. A ticker with no fails has no row, and SEC posts a month in two halves, so a month without the ticker says nothing and the one before it is read, three months at most. Only a row for the company's ticker under another issuer number shows the listing moved; when no later month settles it — whether no later month is out yet, the newest is half posted, the later files read were whole with no fails for the ticker, or a file or the company's filings can't be read — the answer stands as it was and the notice says why.
- **A ticker means a security, a name means a company.** A typed ticker is searched whoever had it that quarter, and the result names that company. A name or CIK follows one company, so its own ticker's row is rejected when it was another's, and the ticker it had then is tried: Meta Platforms in 2019 is `FB`.
- **An unidentified issuer stays blank.** Few funds, notes, and small banks have a 13D or 13G. When SEC's description names no company on record for the ticker, and no later listing settles it, the CUSIP is searched and no issuer is given, since a wrong name over real holders would look right.
- **A search answer from `find_holders` continues through `search_filings`.** It reads up to five pages, then hands over the exact query and offset. That tool already pages the same index.
- **A holder ranking counts one unit.** It ranks the unit most managers report the security in, shares or principal. The other unit and options are counted in the notice, never added to a position.
- **Insider totals count a trade once.** Related filers each file a Form 4 for the same shares, so the monthly totals and the market screen leave out repeats. `transactions` still lists every report. A repeat has to be tied to one holder: a shared owner, organization, or family name, a spouse, or filings that all leave the holder to an exhibit. Filers whose holdings differ, because one also counts another fund, need a closer tie: an organization both name that files on the trade itself. Insiders can each sell equal lots out of one voting trust, and two groups can name each other in a joint filing agreement. Reports by 10% owners alone can establish a tie without contributing a trade or an insider to the screen. When a filing breaks a total into lots, keep each separate trade in the filing that reports the total, even if two totals equal the same set of lots. An indirect report cannot turn two direct trades into one. Two indirect reports can name the same subtotal with different ending balances. Require the same holders and a breakdown that agrees with both the shares and one reported balance before matching those reports. Conflicting share classes stay separate, while spelling differences alone need not separate reports of a trade. Without a tie both count, since two insiders often trade equal lots at one price.
- **A 4/A can add a trade.** It restates the one row the Form 4 has for that security, date, and code, unless its share count differs and its holding continues from that row's. Then both count, and the notice says the 4/A holds a row that matches none.
- **An unusable insider price gives no amount.** One price filed as the trade's total, in another currency, or per depositary share would put an issuer at the top of a ranking, so a sum that includes one is left out instead of guessed. $10,000 or more is a price only for fewer than 100 whole shares, for a fund's auction, variable-rate, or municipal preferred shares, or where its footnote says only "per unit" or "per share". A price of $100 or more is also refused at over 50 times the median of the issuer's trades in that security within 30 days. With at least four usable trades, the screen sets aside a price below one fiftieth of the median only if that low range occurs on a single day and prices more than 50 times as high occur on both earlier and later trade dates in the window. A reverse split can put them all on one side. Monthly totals keep low prices.
- **Insider scans end on whole days.** 71–90% of Form 4s share a filing date with another. A scan that stopped mid-day would skip or repeat trades when it continued from a date.
- **Rows cut by `limit` resume at the cut row's date.** The next call's rows for that date replace the earlier ones. Removing duplicates by accession number would lose trades, because one filing's rows can fall on both sides of the cut.
- **Open-market trades are also totaled by month.** "Are insiders buying?" needs every trade in the range, and one page shows up to 100. The totals cover codes P and S only, since grants, exercises, tax withholding, and gifts aren't decisions to trade. A trade without a usable price or a size removes its month's amount instead of lowering it.
- **The issuer named in a filing has the last word.** The feed decides which filings to read. When a company is asked about as the issuer, the issuer CIK parsed from each filing is still checked before anything in it is attributed to that company.
- **13D and 13G paging adds an offset to the date.** One manager filed 3,790 of its 3,955 schedules on 13 days, so continuing by date alone would never get past a busy day.
- **Footnotes are listed once per filing.** On one page of 15 Form 4s, 553 footnote references would have added about 511 KB of repeated text. Listing each note once added about 104 KB. Staged rows carry the text beside each reference, so SQL needs no join.
- **Item 4 text is cut at 5,000 characters inline.** That returned 44 of 48 sampled texts whole, and a cut one is flagged. The staged table has the full text.

### Dataframes

- **One canvas per tenant.** Tables from different tools can only be joined if they are in the same place.
- **A replaced canvas clears its records.** Concurrent first calls share one canvas through `acquireShared`. Records left by a dead canvas are purged, or `dataframe_describe` would list tables that are gone.
- **Unnamed listing is refused over HTTP without auth.** Every caller is the same tenant there, and a list would show each one the others' tables and queries.
- **DuckDB decides whether a table exists.** The bridge passes the SQL through as written, so a missing table is always the same `missing_table` error, whatever the query looks like.

### Alternatives not taken

- **Wrapping an existing client.** `sec-edgar-toolkit`, the TypeScript option available, is AGPL-3.0, which would extend to any server built on it. SEC's endpoints are plain HTTP, so a client adds little.
- **A mirror of filing history.** `submissions.zip` exists but isn't used, and the full-text index has no bulk download.
