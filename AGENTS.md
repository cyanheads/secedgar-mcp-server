# Agent Protocol

**Server:** secedgar-mcp-server
**Version:** 0.24.3
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0

SEC EDGAR filings, XBRL financials, and ownership data. Nothing is written to EDGAR; `secedgar_save_document` is the one tool that writes a file. No API key, but SEC requires a contact in the User-Agent (`EDGAR_USER_AGENT`).

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

`docs/sec-edgar-mcp-design.md` is the design reference. Read *Endpoints* and *SEC quirks* there before adding or changing an upstream read, *Local mirror* before touching anything under `src/services/edgar/mirror/`, and *Decisions* before reversing a default or adding a tool.

---

## What's Next?

When the user asks what's next or needs direction, suggest options based on the current project state. Common next steps:

1. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-app-tool`, `add-resource`, `add-prompt` skills
2. **Add services** — scaffold domain service integrations using the `add-service` skill
3. **Add tests** — scaffold tests for existing definitions using the `add-test` skill
4. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
5. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
6. **Run the `polish-docs-meta` skill** — finalize README, CHANGELOG, metadata, and agent protocol for shipping
7. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **One `CallScope` per call.** A handler that reaches SEC builds it from `ctx.signal` and passes it to every `EdgarApiService` method it calls.
- **Use `ctx.log`** for request-scoped logging. No `console` calls. Attach operation-specific fields with `withExtra(ctx, { … })` — `RequestContext` is closed, so a bare `{ ...ctx, field }` spread doesn't type-check.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Ask for missing input** with `return ctx.requestInput(...)`, reading the answers back through `ctx.inputs` when the handler is re-entered. Never await a caller mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## MCP Surface

Twenty tools, all prefixed `secedgar_`. Each lives in `src/mcp-server/tools/definitions/<name-in-kebab-case>.tool.ts`.

| Tool | Answers |
|:-----|:--------|
| `company_search` | Which company is this, and what has it filed recently |
| `search_filings` | Which filings mention this text, or match this form and date range (1993 on) |
| `get_filing` | What one filing says, by section, phrase, or page |
| `get_filing_facts` | One filing's XBRL facts by segment, product, region, or any axis |
| `save_document` | One document as a file; stdio with `EDGAR_SAVE_DIR` only |
| `get_material_events` | One company's 8-Ks, with item codes decoded |
| `get_financials` | One concept's history for one company |
| `get_snapshot` | The latest value of every catalog concept for one company |
| `compare_companies` | Several concepts across named companies, aligned by period |
| `fetch_frames` | One concept in one period across every filer |
| `search_concepts` | Which concept name or XBRL tag to ask for |
| `get_insider_transactions` | Form 4 trades in an issuer, or by one insider |
| `screen_insider_trades` | Which companies several insiders bought or sold; needs the mirror |
| `get_institutional_holdings` | What a 13F manager holds |
| `find_holders` | Which 13F managers hold an issuer, ranked where the mirror covers the quarter |
| `get_beneficial_owners` | Who holds 5% or more of an issuer, or one holder's own 13D/G filings |
| `get_fund_holdings` | What a fund series holds, from NPORT-P |
| `dataframe_describe` | Tables and columns staged by the other tools |
| `dataframe_query` | SQL over those tables |
| `dataframe_drop` | Drops one; off unless `EDGAR_DATAFRAME_DROP_ENABLED=true` |

Resources: `secedgar://concepts`, `secedgar://filing-types`. Prompt: `secedgar_company_analysis`. Published skill: `skills/secedgar-guide/`.

`buildToolDefinitions()` in `definitions/index.ts` returns all 20 in every deployment. With its gate off, a tool is registered through `disabledTool()`, so operators see it on the landing page and clients don't: `dataframe_drop`, `save_document`, and `screen_insider_trades`. `createApp()`'s `instructions` name a gated tool only while its gate is on.

---

## Domain Rules

An edit can break any of these without a type error. The evidence behind each one is in the comments of the file it names, so read those before changing the behavior.

### SEC requests — `sec-client.ts`, `call-scope.ts`

- All SEC traffic except the mirror's bulk and data-set downloads goes through `SecClient`, which `EdgarApiService` holds as `sec`. A new endpoint is a method on the service, never a `fetch` of its own. One process-wide pacer spaces request starts at `EDGAR_RATE_LIMIT_RPS`, and SEC allows 10 a second per IP.
- Never retry a 429. SEC lifts its block only after ten quiet minutes, and every request sent meanwhile restarts that clock. The client closes its block gate, refuses calls locally as `rate_limited`, then sends one probe. Don't swap the gate for the pacer's `cooldown` option, which releases every queued call at once when it ends.
- `CallScope` carries the caller's cancel and a 40 s budget (`CALL_FAILURE_BUDGET_MS`) for the time SEC spends failing the call, so a call settles inside a client's 60 s default timeout. Only failing time is charged.
- A read the answer can do without gets its own scope with `singleAttempt`, `sideRead`, and a deadline. Side reads take a pacer slot only when no primary read is waiting for one.
- A `catch` that degrades must rethrow the caller's cancel.
- Read bodies through the client's readers (`response-body.ts`). They bound each stall, decode the declared charset, and on Bun gunzip the body themselves (`gzip-body.ts`), because Bun's `fetch` returns a gzip body cut off on the way as if it were whole. SEC's error body goes on the error's `cause`, which only the log records, never on `data`, which the caller receives.
- EDGAR full-text search reports a backend failure as a 200 with `errorType` where the hits should be. A new read of that endpoint passes `backendFailure` in its `ReadOptions`, or the failure reads as no matches.
- `data.sec.gov` takes a CIK padded to ten digits. Archive URLs take it unpadded; build them with `filingArchiveUrl`, because SEC answers the padded path with a redirect that costs a second request. Compare CIKs with `sameCik`.

### Inputs — `src/mcp-server/tools/`

- One name per concept on every tool: `company`, `filed_after` / `filed_before` (inclusive), `forms`. A tool that has one of these declares the same `inputAliases` as the others (`input-aliases.test.ts`). Alias a spelling only when it can mean one key of that tool and its value shape fits.
- `advertised-input-schemas.test.ts` pins every `inputSchema` byte for byte, because callers hold it as a contract. Put a stricter check in a refinement, which JSON Schema doesn't show, and re-pin the fixture only for a change that means to alter the schema.
- Cap a count with `limitClamp` and an ID list with `batchClamp` (`limit-clamp.ts`), which cover both modes of `EDGAR_CLAMP_OVERSIZED_LIMITS`. A cut list returns the unread items by name.
- Filing dates go through `filingDateField` and `checkFilingDates` (`filing-dates.ts`), and form lists through `form-filter.ts`.

### Company names and tickers — `company-names.ts`, `listing-codes.ts`, `former-*.ts`

- `resolveCik` returns every candidate of its best tier. No tool takes the first of several: throw the tool's ambiguity reason with `ambiguousMatches`, or list it in `failed_companies` as `compare_companies` does. When a match carries a `reading`, pass it on as `resolvedAs`, since it says the input wasn't read literally.
- Never merge the four suffix buckets (`corp`, `inc`, `co`, `ltd`) or strip the suffix from the caller's side. Toro Co and TORO CORP. are different registrants.
- Tier order is the behavior. Add a new pass after the existing ones, so input that resolves today keeps its answer. The one tier that loses to later passes is a current name that only holds the input inside it: a former ticker in uppercase, or a former listed name typed whole, goes ahead of it.
- Folding is for comparison only. Returned names stay as SEC writes them.
- A filer with no ticker, or a person, resolves only through EDGAR's entity index (`resolveFiler`, `resolve-filer.ts`). If that index fails, the call fails with its reason. It never becomes "no match". An index hit's `reading` names any other company SEC's ticker file listed by the name.
- `data/former-names.json` and `data/former-tickers.json` are generated, committed assets. Regenerate with `bun run gen:former-names` and `bun run gen:former-tickers` on demand; neither runs in the build. The month in a former-ticker row is when it was last captured, not when it was delisted.

### Concept catalog — `concept-map.ts`

- Tag order is semantic. Index 0 is the preferred total, and a tag SEC or filers moved to later goes behind it, where it fills only periods the first tag lacks. Promoting it would switch definitions partway through a series.
- A tag that measures something different goes in `relatedTags`, never `tags`. `debt` is noncurrent debt, so `LongTermDebt`, which includes current maturities, is a related tag.
- Add an `ifrsTags` entry only after finding the element in a live 20-F filer's companyfacts. Its presence in the taxonomy doesn't show that anyone uses it.
- `banking` mixes instant balances (deposits, loans) and flows. Missing banking lines appear in snapshot gaps only for deposit reporters. Keep every reported value. Compare contract revenue to bank totals only for matching periods and units, and never insert the comparison into the series.
- `coverage` tag selection stays the exception, for `stock_based_compensation` under IFRS alone. Everywhere else the array order decides.
- Aliases come from a concept's label and must have one reading. `eps`, `total_debt`, and `ppe` stay unknown on purpose.
- `searchConcepts` matches a query whole, and by its words in any order only when nothing holds it whole. Those word matches also lead the names an unknown concept suggests, so `net_sales` offers `revenue` first.

### XBRL series — `concept-series.ts`, `fact-periods.ts`, `fiscal-periods.ts`, `unframed-quarters.ts`, `series-*.ts`

- SEC marks one fact per calendar period with a `frame`, and those facts make the series. Every per-company read goes through `concept-series.ts`, so `get_financials`, `get_snapshot`, and `compare_companies` report the same number for the same line.
- The frame goes to the latest-filed fact, which can be a proxy statement's rounded figure or a 10-Q's trailing year. `frameHolderFact` corrects both, per tag and per unit, before tags compete. A live frame across all filers names no form, so `proxy-held-frames.ts` finds the suspect rows of an annual net income ranking and reads those filers.
- Frames compete within one unit key. A 20-F filer reports the same year in its own currency and in a USD translation, and mixing them changes currency mid-series.
- Never fill a gap from another definition, taxonomy, or unit. Name the tag, taxonomy, or period that would answer in `caveats`, `gaps`, or the error hint. Every value names its own source tag.
- A line with no value of the period type asked for names each related tag that has one, with its newest such period and the call that reads it (`relatedTagPeriods`), however current the line's own series is. `relatedTagsAhead` answers a different question: which related tags run past the series. A tag both would name is defined once.
- SEC frames a duration of a few weeks as an instant (`CY2025Q3I` for 2025-09-18 to 2025-09-30). Tell a balance by its missing `start`, never by the `I` alone. In a comparison, a short duration belongs in a caveat with its dates when no full value fills the cell.
- `ytd` rows are a series of their own, never mixed with framed quarters.
- A fiscal Q4 has no framed value, because the 10-K gives only the year. `unframed-quarters.ts` derives it, and quarters given only year to date, as the difference of two reported durations. It does so only where `quarterSum` returns `always`, so never for EPS or averages, and only when both durations are on one reporting basis.
- Mark every derived value with `derived_from`, on both surfaces and in the staged rows, and never let one replace or stand beside a reported value for the same dates. Name each quarter left out, with its dates and the reason (`quarterGapCaveats`).

### Frames — `fetch-frames.tool.ts`, `joint-filings.ts`

- `data/joint-filings.json` decides which registrant a joint report's figure ranks under. Run `bun run gen:joint-filings` in the first release after mid-May, mid-August, and mid-November, when nearly all of the quarter's joint reports are in, and in every release from January through March, when an annual report a subsidiary files alone can read as a joint one on a mirror until the index lists it. Between runs, a company's first joint report, or one under a parent's new name, keeps SEC's CIK.
- Frame rows from a mirror carry one name per CIK, its newest. Only a matching lead row and an indexed joint report justify dropping a stored copy under a subsidiary’s own name. Test a rule that reads `entityName` on both kinds of row. A disputed lead cannot establish a duplicate. Apply the current listing name after reconciliation.

### Full-text search — `search-filings.tool.ts`, `search-*.ts`, `filing-query.ts`, `entity-token.ts`

- A hit is a matching document, not a filing. Collapse by accession, and call a filing count exact only when one window held every match. A search with no query text matches primary documents alone, so there EDGAR's count is the filing count.
- EDGAR ignores `size`, serves up to 100 hits and refuses `from` past 9,900. Send date sorts upstream. A single full-text request pages by document in every order. Merged groups and archive ranges page by filing.
- `locationCodes` can match any party. Keep SEC order without assigning roles, addresses or industries by position. Preview other parties only when the complete list has been staged.
- Scope to a company with the plural `ciks` parameter. The singular `entity` is ignored. Resolve `company` through the filer lookup for unlisted names. Reject a query targeting token beside `company` before any request.
- A base form in `forms` also matches its amendments, and an `/A` form matches only itself, so a list holding both kinds runs as two requests.
- `OR` joins only the term on each side. Words that look like an unquoted phrase are never searched as one; the notice or refusal offers the quoted query (`phraseSearch`).
- `filing-query.ts` reads the caller's text for both the full-text index (2001 on) and the archive scan (before 2001). Refuse syntax that one side can't evaluate instead of dropping it.
- Unscoped text that names a company and a form (`NVIDIA 10-K 2025`) matches every filer's documents, so the notice offers the scoped call (`company-in-text.ts`). It is an offer, since a topic can share a company's name.

### Older filings — `submissions-archive.ts`

- `filings.recent` holds the last year or 1,000 filings, whichever is more. Read past it only through `SubmissionsArchiveWalk`, which shares one 10-page cap and one way of reporting how far the scan reached.
- SEC's page date ranges can be a day off their own rows. The walk widens for this, so filter rows by their own filing dates.
- A capped or partial scan says what it read. It never claims that nothing older exists.

### Ownership forms

- Match XML elements by local name and read a row's own direct children (`xml-nodes.ts`). Filers use arbitrary namespace prefixes, and nested instruments repeat their parent's element names.
- Disambiguate a manager or reporting person by the forms filed in that role. A search hit can name a holding or the subject instead. Preserve ticker and CIK choices and distinguish incomplete checks from confirmed absence.
- A submissions row's `fileNumber` tells the two sides of a filing apart, with opposite meanings. A Form 4 row carries one in the reporting owner's feed; a 13D/G row carries one in the subject company's feed (`sideOf`).
- Form 4 scans end on a whole filing date, because the way to continue is an earlier `filed_before`. 13D/G pages by `offset` as well, since one filer can put more schedules on a day than a call reads.
- Percent of class and voting powers are per reporting person, and joint filers repeat the same shares. Never sum them.
- 13D and 13G are separate XML schemas, so `beneficial-ownership-parser.ts` keeps separate parsers. Before 2024-12-18 (`STRUCTURED_FROM`) schedules are text and can't be parsed.
- Order 13F amendments by acceptance time, never `amendmentNo` (`composeHoldings`). A restatement replaces what came before it; new holdings add to it, unless the table repeats it (`repeatsTable`).
- Look up a CUSIP for the searched quarter's last month (`issuer-cusip.ts`), since a 13F table carries the CUSIP in force at quarter end. The ticker file alone never says whose it was: 13D and 13G filings on the CUSIP do, then SEC's description of the security. When those don't give it to the company, a listing it still has under the same issuer number can, even over filings that name an older unlisted registrant — never over filings that name another registrant currently listed in SEC's ticker files (`cusip-issuer.ts`).
- A typed ticker is searched whoever had it that quarter. A name or CIK stays with its company, through the tickers it had. With no evidence for an issuer, return none.
- Whether 13F values are in thousands is `filedInThousands`'s call for each accession: thousands before 2023-01-03 and whole dollars since, unless the filing's share prices rule that out. The answer says when they do. An amendment too short to tell goes by the table it amends, if its own prices allow it. The live read and the mirror share this and `repeatsTable`, so change them in one place.
- A 13F values a put or call at its underlying shares. Any total over holdings says how much of it is options.
- A holder ranking (`ranked-holders.ts`) counts one unit. Never add shares, principal, and options.
- Insider totals count a trade once when the Form 4s that report it tie it to one holder (`dropRepeatedTrades`), while `transactions` lists every report. Reports with different holdings match only through an organization that files on the trade itself. A filing by 10% owners alone can link eligible reports in the market screen, but contributes no row or insider. A wider match merges insiders who trade equal lots, so read every new pair over several quarters before loosening it.
- A 4/A's row that continues from the holding an original row left is a trade it adds, not a correction (`follows` in `form4-amendments.ts`). `open_market_by_month` totals every Form 4 read, never the inline rows.
- A trade without a usable price (`trade-price.ts`) or size leaves its total with no amount, since a partial sum would read as the whole.

### Funds — `get-fund-holdings.tool.ts`, `nport-parser.ts`

- A fund ticker's CIK is a trust that can hold hundreds of series. Fund rows go in `byTicker`, never `byCik`.
- Discover the annual series CSV through SEC's series and class page. A name can select a series without a share class. Suggest partial matches and keep company filings scoped to the trust.
- One NPORT-P covers one series and names it only inside the document. Route by series ID, and never answer from the trust's own filing list unless the report names no series.
- Order reports by period, not filing date. An amendment of an old quarter is filed after newer reports.

### 8-K items — `eight-k-items.ts`

- Decode by the code's shape: dotted is the current scheme, a bare integer the one SEC replaced on 2004-08-23. Never use the filing date, because filers kept using old numbers for months. A code missing from its table comes back without a label.

### Filing facts — `filing-facts.ts`, `xbrl-instance.ts`, `fact-selection.ts`

- An axis often holds a subtotal beside its parts. `breakdowns` checks each against the company-wide value and never picks the rows that add up, and nothing sums across axes. Keep both contexts when a consolidation marker repeats the same segment figure. Only the plain row counts toward the sum.
- A call waits `FACTS_WAIT_MS` and leaves the read running, so its retry is answered. Don't tie the read to one caller's signal.
- Never keep a slice of a large document in a cache, since it pins the whole text. Copy it with `detached` (`xml-slices.ts`).

### Saving documents — `save-document.tool.ts`, `filing-download.ts`, `pending-file.ts`

- A save gives the document asked for, never the readable stand-in a text read picks. It never creates the folder or replaces a file.

### Filing text — `filing-to-text.ts`, `filing-archive.ts`, `section-landing.ts`

- Headings, outlines, and offsets keep the document's own characters. `foldForHeadingMatch` and `findPhrase` fold for comparison and report offsets in the original. Keep headings that differ only in dash style distinct in the outline.
- Every scan over filing text runs in linear time: one forward pass, fixed-width lookarounds, no lazy quantifier across a body. Test a new one with `expectLinearTime` (`tests/support/linear-time.ts`).
- The heading and section rules were tuned on real filings, and a small change moves where `section` opens in unrelated ones. Before changing one, compare outlines and opening offsets over a sample of 10-K, 10-Q, 8-K, 20-F, S-1, proxy, and pre-2001 text filings.
- `convert()` options hold for both runtimes. `maxDepth` stops deep markup from overflowing Node's stack, well before Bun's.
- `convert()` gets at most 16,777,216 characters. Markup that prints nothing goes first (`stripUnprintedMarkup`), and a document still over the limit reports the rest as `unread`, which the notice states.
- Tables print one row per line with tabs between cells, and heading detection and section matching read a tab as a cell boundary.
- The primary document is the one SEC records (`recordedPrimaryNames`), not the largest. Never swap a document the caller named.
- Detect a binary document by name and header type before reading it. Summarize auxiliary graphics only on the read response, never in the cache. A primary or explicitly typed exhibit stays listed.
- `filing_not_found` means no EDGAR source lists the accession. SEC's archive sometimes answers 404 for a filing that exists, and that is `filing_not_served`, which is retryable.
- A document read before is answered from memory, with its listing and header page (`FilingDocument`). Anything a page reports about the filing goes on that record, so a later page sends the archive nothing and says the same thing. The cache key holds `cik`, because each party's directory has its own copy. The one exception is an XML form read raw because its labeled copy failed (`unreadCopy`): a call with `offset` 0 looks for the copy again, and a failed look answers from memory.

### Output

- `ctx.enrich.notice` and the `guidance` of `ctx.enrich.truncated` are last-wins across a call. Compose one string.
- Text this server didn't write goes through `escapeMarkdownInline`; multi-line filer text through `blockquote()`; a filing body through `markdown().codeBlock`; JSON meant to be copied into a call through `markdown().inlineCode`. A CommonMark parse of `content[]` must give back the `structuredContent` value.
- Omit a field SEC left out. Never fill in zero.

### Dataframes — `canvas-bridge.ts`

- Stage rows with `registerDataframe`, which returns `undefined` when the canvas is off or there are no rows. Name the table with `dataframeGuidance(dataset)`, and name both dataframe tools in the producing tool's description (`dataframe-pointers.test.ts`).
- Give every nullable number or boolean column a type in `typeWhenAllNull`. Without it a column with no values is text, and arithmetic on it fails. Every other type is read off all the rows, never a sample, because the canvas refuses a table holding a value its column's type has no reading for.
- Reuse existing column names (`cusip`, `issuer_cik`, `accession_number`, `item_codes`), so tables from different tools join.
- Over HTTP without auth every caller shares one canvas, so `dataframe_describe` refuses to list tables there. SQL runs through the framework's gate with `denySystemCatalogs` on. The `recovery` that `dataframe_query` declares for a gate reason replaces the framework's default hint, so word a hint there, never by rebuilding the error in the bridge, and send no caller to a listing.

### Mirror — `src/services/edgar/mirror/`

- With `EDGAR_MIRROR_FALLBACK_LIVE` on, a read goes live wherever SEC may hold something newer than the store, and the store answers when that read fails for any reason but the caller's cancel. With it off (strict mode), ticker, XBRL, and frames reads send nothing to SEC.
- A read of one filer may use a store that has ever completed a sync (`companyFactsReady`). Frames need one that is complete now (`companyFactsComplete`), since a partial store gives a plausible, incomplete frame.
- Mirror answers copy the live response shapes. The one flag a tool reads is `holderFormsResolved`, set on frames, because only the store knows which form each fact came from.
- The 13F and insider layers have no live path. They answer only for the quarters or filing dates they cover, and say so.
- A data-set load stays invisible until its `data_sets` record commits (`data-set-mirror.ts`). It runs inside a serving process, so keep each `load.write` to a few milliseconds and yield between them.
- The daily Form 4 catch-up reads only as a side read at half the request rate or less, behind callers.

---

## Patterns

### Tool

From `get-snapshot.tool.ts`, shortened. It shows what every company tool shares: the SEC error entries, the aliases, one scope, and the ambiguity rule.

```ts
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
import { SEC_UPSTREAM_ERRORS } from '@/mcp-server/tools/sec-upstream-errors.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';

export const getSnapshotTool = tool('secedgar_get_snapshot', {
  description: 'Build a company financial profile in one call: …',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  enrichment: { resolvedAs: resolvedAsField },
  enrichmentTrailer: { resolvedAs: { label: 'Resolved as' } },

  errors: [
    {
      reason: 'company_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The company input does not resolve to a CIK',
      recovery: 'Use a ticker symbol or 10-digit CIK number for an exact match.',
    },
    // ambiguous_company, no_company_facts
    ...SEC_UPSTREAM_ERRORS,
  ],

  input: z.object({
    company: z.string().min(1).describe('Ticker ("AAPL", preferred: the exact lookup), company name, or CIK.'),
    // taxonomy, period_type
  }),
  inputAliases: { ticker: 'company', cik: 'company', ticker_or_cik: 'company' },
  output: z.object({ /* … */ }),

  async handler(input, ctx) {
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);

    const resolved = await api.resolveCik(input.company, scope);
    const match = Array.isArray(resolved) ? resolved[0] : resolved;
    if (!match) throw ctx.fail('company_not_found', `Company '${input.company}' not found.`);
    if (Array.isArray(resolved) && resolved.length > 1) {
      const { list, showing, data } = ambiguousMatches(resolved);
      throw ctx.fail('ambiguous_company', `'${input.company}' matches multiple companies: ${list}. …${showing}`, data);
    }
    if (match.reading) ctx.enrich({ resolvedAs: match.reading });

    const facts = await api.tryGetCompanyFacts(match.cik, scope);
    // …
  },

  format: (result) => [{ type: 'text', text: '…' }],
});
```

A tool with a clamped input is built by a `create<Name>Tool(options)` function that ends in `withLimitClamps(definition, [clamp], options)`, so `tools/list` shows the maximum in force.

### Resource

```ts
export const conceptsResource = resource('secedgar://concepts', {
  name: 'XBRL Financial Concepts',
  description: 'Reference list of common XBRL financial concepts grouped by financial statement, …',
  mimeType: 'text/markdown',
  handler(_params, _ctx) {
    // renders listConcepts() as one Markdown table per statement
    return lines.join('\n');
  },
  list: async () => ({
    resources: [{ uri: 'secedgar://concepts', name: 'XBRL Financial Concepts', mimeType: 'text/markdown' }],
  }),
});
```

### Server config

`src/config/server-config.ts` holds every `EDGAR_*` variable in one Zod schema, mapped to its variable name in `ENV_VARS` and parsed on first use by `getServerConfig()`:

```ts
rateLimitRps: z.coerce.number().int().min(1).max(10).default(10).describe('Max requests/second to SEC APIs'),
mirrorEnabled: z.stringbool().default(false).describe('Set to "true" to enable the local SQLite mirror …'),
```

- Read config in `setup()` or later. There a bad value prints the framework's configuration banner; at import it exits on a raw stack. `readToolGates()` is the exception: it reads the settings that shape the tool list, before `createApp()`.
- An empty value or an unsubstituted `${…}` placeholder reads as unset.
- Use `z.stringbool()` for booleans. `z.coerce.boolean()` reads `"false"` as true.
- The README's configuration table and `.env.example` document each variable for operators. A new one goes in both, and in the manifests listed under Bundling.

### Entry point

`src/index.ts` declares `sessionMode: 'stateless'`, since no tool calls `ctx.requestInput`; `.env.example`, the `Dockerfile`, and the README say the same. `teardown()` stops an in-flight mirror refresh, disposes the SEC pacer, and closes the mirror's SQLite files. Anything new that holds a timer, socket, or file open is released there.

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.state` | Tenant-scoped KV — `.get(key)`, `.set(key, value, { ttl? })`, `.delete(key)`, `.getMany(keys)`, `.list(prefix, { cursor, limit })`. Accepts any JSON-serializable value; reads return its JSON form (a `Date` comes back as an ISO string). |
| `ctx.requestInput` | Suspend and ask the caller for more input — `return ctx.requestInput({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`. Never returns; the handler is re-entered with the answers. Always present. |
| `ctx.inputs` | The request's responses — `.accepted(key, schema)`, `.view(key)`, `.state()`, `.dropped` — limited to what the client declared (`elicitation` and its form/url modes, `sampling`, `roots`). Client-supplied: a consent gate trusts only a `ctx.state` record it stored when it asked, bound to the operation, caller, and target (see the `api-context` skill). |
| `ctx.clientCapabilities` | What the client declared for this request, `undefined` when no view exists. Decides whether to ask for optional context (e.g. roots); never a reason to skip a consent prompt. |
| `ctx.enrich` | Success-path agent context (empty-result notices, query echo, pagination totals) — `ctx.enrich(...)` or `.notice()` / `.total()` / `.echo()` / `.truncated()`. Reaches `structuredContent` and `content[]`; lands only when the definition declares an `enrichment` block (no-op otherwise). |
| `ctx.content` | Non-text content blocks — `.image(data, mimeType)`, `.audio(data, mimeType)`, or `ctx.content(block)` for a raw block. Prepended to `content[]` after `format()`; never enters `structuredContent`. |
| `ctx.signal` | `AbortSignal` for cancellation. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on every tool with known failure modes. The handler receives `ctx.fail(reason, msg?, data?)` typed against the reason union. `recovery` is required (≥5 words, lint-validated). When a failure carrying a declared `reason` arrives without a hint, or with only the framework's default for that reason, the framework sends `recovery` as `data.recovery.hint`, and `retryable` as `data.retryable`, on both surfaces. Pass an explicit `{ recovery: { hint } }` when the next step depends on the call. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely without declaration.

```ts
throw ctx.fail('no_company_facts', `No XBRL facts on file for CIK ${match.cik}.`, { cik: match.cik });
```

**SEC failures.** Every tool that reaches SEC spreads `SEC_UPSTREAM_ERRORS` (`rate_limited`, `sec_unreachable`, `sec_unavailable`), and one that fails when EDGAR full-text search does adds `EFTS_DEGRADED_ERROR`, both from `sec-upstream-errors.ts`. `rate-limit-contract.test.ts` checks this. A tool that degrades instead of failing doesn't declare the reason.

**Service layer (no `ctx`).** Throw an `McpError` with `data: { reason, recovery: { hint } }` and mark the tool's matching entry `thrownBy: 'service'`, so `error-contract-unthrown` skips it. `EdgarApiService` sets `data.retryable` on its own throws.

**Everything else:** error factories or plain `Error`.

```ts
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });            // explicit code
throw new Error('Item not found');                       // auto-classified → NotFound
```

The framework closes the error text with a line such as `(reason rate_limited · retryable · retry after 540 s · request <id>)`, so tests assert that `content[0].text` contains the diagnostic, not that it equals it. See framework CLAUDE.md and the `api-errors` skill for the full reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point: tools, resources, prompt, skill, mirror, teardown
  config/
    server-config.ts                    # EDGAR_* env vars (Zod schema); readToolGates()
  services/
    edgar/
      edgar-api-service.ts              # Every SEC endpoint, their caches, and CIK resolution
      sec-client.ts                     # How a request reaches SEC: pacer, block gate, retry ladder
      sec-attempt.ts                    # How one attempt can end, and the errors that become of it
      side-read-tier.ts                 # The pacer queue for reads an answer can do without
      response-body.ts, efts-errors.ts  # Body reads; full-text search's failures inside a 200
      gzip-body.ts                      # Gzip decoding on Bun, where fetch hides a cut-off body
      abort-waits.ts                    # Waits that end with the caller's cancel
      call-scope.ts                     # One call's cancel signal and SEC failure budget
      submissions-archive.ts            # The one walk over a filer's archive pages
      body-text-decoder.ts              # Response bytes → text in the declared charset
      same-cik.ts                       # CIK comparison without zero-padding
      types.ts                          # Domain types
      # Companies
      company-names.ts                  # Name folds, tiers, word-order key, trailing tags
      company-profile.ts                # Sparse submissions fields, including SEC's former-name dates
      listing-codes.ts                  # Ticker spellings: venue codes, preferred classes, class roots
      former-tickers.ts                 # Which company used to hold a ticker
      former-listed-names.ts            # Names SEC's ticker file used to list
      filer-name.ts                     # The one name a tool gives a resolved filer
      trigram-similarity.ts             # Near-match scorer for companies and concepts
      data/                             # Generated assets: former-names.json, former-tickers.json, joint-filings.json
      # XBRL
      concept-map.ts                    # Friendly name → tags, aliases, taxonomy resolution
      company-tags.ts                   # Search over the tags one filer reports
      concept-series.ts                 # Frame dedup, tag and unit selection, staleness and related-tag caveats
      revenue-subset.ts                 # Contract revenue compared with other reported amounts
      fact-periods.ts                   # Form tests, period lengths, fiscal-year ends
      fiscal-periods.ts                 # Which quarters are missing, and why
      unframed-quarters.ts              # Quarters SEC gives no frame, reported or derived
      proxy-held-frames.ts              # Corrects proxy figures in an annual net income ranking
      series-revisions.ts               # First-reported values and basis breaks
      series-holes.ts                   # Missing years inside an annual series
      # Filings
      filing-headers.ts                 # SEC submission headers: document types, dates, file numbers
      filing-directories.ts             # Which archive directories hold a filing
      document-search.ts                # Which document a caller means, over those directories
      filing-archive.ts                 # Reads one document of a filing as text, and keeps the last eight
      filing-download.ts                # Picks the file a save downloads
      pending-file.ts                   # Writes it, never over a file already there
      filing-facts.ts                   # One filing's XBRL facts: instance, labels, cache
      xbrl-instance.ts, xbrl-labels.ts, xml-slices.ts   # Its parts: the parser, printed names, slice copies
      fact-selection.ts                 # Company-wide values, breakdowns, and whether they add up
      filing-documents.ts               # The document list: primary, exhibits, binary entries, served names
      indexed-rendering.ts              # XML stylesheets recorded in the accession index
      later-filings.ts                  # Amendments and withdrawals of the filing read
      filing-to-text.ts                 # HTML or SGML → plain text
      sgml-submission.ts, table-rows.ts, link-markers.ts, form-controls.ts   # Its parts: SGML bodies, tables, in-document links, boxes and fields
      filing-headings.ts                # Heading detection and the key headings are compared by
      filing-outline.ts                 # Which headings the outline lists
      section-landing.ts                # Where a section value opens the page
      toc-rows.ts, section-lines.ts, statement-titles.ts   # Its parts: contents rows, plain lines, statements
      find-phrase.ts                    # Where a find phrase occurs
      text-page.ts                      # Page cuts and match snippets
      eight-k-items.ts                  # 8-K item codes, both numbering schemes
      # Ownership
      xml-nodes.ts                      # Prefix-insensitive XML readers shared by the parsers
      ownership-parser.ts               # Form 4, 13F information table and cover page
      form4-amendments.ts               # Pairs a 4/A with the Form 4 it restates
      open-market-trades.ts             # Form 4 purchases and sales by month
      repeated-trades.ts, trade-price.ts   # Trades several filings report; prices that can't be multiplied
      form4-footnotes.ts, owner-relationship.ts   # Footnotes those rules read; an owner's role, worded
      insider-screen.ts, insider-trade.ts   # Ranks issuers by insider trading; the stored trade
      daily-form4s.ts                   # Form 4s from EDGAR's daily index
      thirteen-f.ts                     # A manager's 13F filings for a quarter, composed with their amendments
      beneficial-ownership-parser.ts    # SCHEDULE 13D and 13G
      nport-parser.ts                   # NPORT-P header (series routing) and full report
      fund-names.ts                     # SEC's annual series and class index
      fails-to-deliver.ts               # Parses SEC's fails-to-deliver files, which map tickers to CUSIPs
      issuer-cusip.ts                   # Which tickers to look up for a past month, and their CUSIPs
      cusip-issuer.ts                   # Whose security a CUSIP is, from 13D and 13G filings, SEC's description, and later listings
      fails-files.ts, cusip-tickers.ts  # Loads those files; the ticker a holding's CUSIP had
      # Industries, and shared by caches
      joint-filings.ts                  # Resolve a joint report’s figure before ranking
      joint-filing-name.ts              # Compare registrant names in the generator and at query time
      filer-sic-codes.ts, sic-codes.ts  # Filers' SIC codes from SEC's data sets; the code list
      lru-map.ts, load-failure.ts       # Size-bounded eviction; what a failed shared load logs
      mirror/                           # Opt-in SQLite mirror: tickers, company facts, 13F, insider trades; refresh-schedule.ts
    canvas-bridge/
      canvas-bridge.ts                  # df_<id> tables on the framework's DataCanvas
  mcp-server/
    tools/                              # Helpers the definitions share
      ambiguous-matches.ts              # The candidate list every ambiguity error prints
      annual-report-reads.ts            # Side reads for an annual report missing from SEC's IFRS data
      blockquote.ts                     # Filer-written text as a Markdown quote
      calendar-quarter.ts               # YYYY-QN parsing and quarter dates
      company-in-text.ts                # The scoped search an unscoped query probably means
      dataset-schema.ts                 # The dataset output field
      derived-from.ts                   # How a derived quarter is shown and staged
      entity-token.ts                   # One company field or ticker: / cik: term per filing search
      filing-dates.ts                   # Date fields and window checks
      filing-query.ts                   # The search_filings query grammar
      filing-inputs.ts                  # accession_number and cik, as every filing tool takes them
      filing-parties.ts                 # Verify manager, schedule filer and reporting owner names
      fund-name-match.ts                # Resolve or suggest series by name
      filing-read-failure.ts            # What a read, save, or facts call says when it gets nothing
      filing-result.ts                  # What get_filing returns, and how it prints
      filing-facts-result.ts            # The same for get_filing_facts
      save-file-name.ts                 # A saved file's name
      position-tickers.ts               # The ticker field and notice of the holdings tools
      ranked-holders.ts                 # find_holders' ranked answer
      fixed-point.ts, format-usd.ts     # Number rendering for content[]
      form-filter.ts                    # Form-name spelling and notices
      limit-clamp.ts                    # Over-cap counts and ID lists
      resolve-filer.ts                  # Filers and people who may have no ticker
      resolved-as.ts                    # The resolvedAs enrichment field
      search-rows.ts                    # One search_filings row per filing, inline and staged
      search-locations.ts               # EDGAR place names and codes
      search-full-text.ts               # Its 2001-onward side, from EDGAR full-text search
      search-archive.ts                 # Its pre-2001 side, from submissions and the full index
      sec-upstream-errors.ts            # Shared SEC error-contract entries
      definitions/                      # 20 *.tool.ts files; index.ts builds the list
    resources/definitions/              # concepts.resource.ts, filing-types.resource.ts
    prompts/definitions/                # company-analysis.prompt.ts
skills/
  secedgar-guide/SKILL.md               # Published agent skill, served over MCP and shipped in the package
scripts/
  edgar-mirror-*.ts                     # mirror:init, mirror:refresh, mirror:verify
  gen-former-names.ts, gen-former-tickers.ts   # Generators for data/, never part of the build
  gen-joint-filings.ts                         # Quarterly XBRL index and reporting CIKs
  joint-filing-leads.ts                        # Match each report to SEC’s lead registrant
```

`docs/tree.md` lists every file. Regenerate it with `bun run tree`.

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `get-fund-holdings.tool.ts` |
| Tool/resource/prompt names | snake_case, `secedgar_` prefix | `secedgar_get_fund_holdings` |
| Input and output fields | snake_case | `filed_after`, `accession_number` |
| Directories | kebab-case | `src/services/canvas-bridge/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Drop a canvas dataframe by name.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

This server publishes one skill, `secedgar-guide`: which ownership tool answers which question, where CIKs, CUSIPs, and series IDs come from, and what to check before calling something absent. It reaches plugin installs, the `.mcpb` bundle, the npm package, the Docker image, and MCP clients through `createApp({ skills: 'skills' })`. When a tool change alters behavior the skill describes, update the skill in the same change. `lint:packaging` validates the tree.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run list-skills` | Print an index of available skills from `framework-skills/` |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync with `changelog/` (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |
| `bun run release:github` | Create the GitHub Release from an annotated tag |
| `bun run mirror:init` | Bootstrap the local mirror from SEC's bulk files and data sets; takes layer names (`tickers`, `companyfacts`, `13f`, `insiders`), all without them; resumable. Also runs in the Docker image through `docker exec`, as do the next two |
| `bun run mirror:refresh` | Refresh the mirror, same layer names; also reads the Form 4s filed since the newest insider data set |
| `bun run mirror:verify` | Print mirror sync status and run sample reads |
| `bun run gen:former-names` | Regenerate `data/former-names.json` from SEC |
| `bun run gen:former-tickers` | Regenerate `data/former-tickers.json` from Wayback Machine captures of SEC's ticker file |
| `bun run gen:joint-filings` | Refresh `src/services/edgar/data/joint-filings.json` from SEC’s quarterly XBRL indexes, Financial Statement Data Sets and Assets frames |
| `bun run start` | Production mode (transport from `.env`) |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |

`CLAUDE.md` and `AGENTS.md` are byte-identical; `devcheck` fails when they differ. Edit one and copy it over the other.

**CI is one file.** `.github/workflows/codeql.yml` is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces `dist/secedgar-mcp-server.mcpb` for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose. `scripts/clean-mcpb.ts` then prunes dev dependencies and the parts of `node_modules/` a root-anchored pattern can't reach: agent docs, native bindings, build output, and test suites.

The bundle therefore ships without DuckDB, and `manifest.json` sets `CANVAS_PROVIDER_TYPE=none`. In a bundle install the dataframe tools fail as `canvas_unavailable`, and the data tools answer inline without staging a table. MCPB is stdio-only, so HTTP and Docker deployments are unaffected.

**Adding an env var** takes `server.json` (`environmentVariables[]`) and `manifest.json` (`mcp_config.env` + `user_config`). `lint:packaging` checks that the names match, that every `user_config` option is wired in as `"X": "${user_config.X}"` (the host substitutes nothing else), and that an optional string option carries `"default": ""`. A variable the user supplies also goes into the plugin manifests (see Checklist).

**README install badges** and their config-generation command are covered by the `polish-docs-meta` skill, in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based. Source of truth is `changelog/<major.minor>.x/<version>.md` — one file per released version. `CHANGELOG.md` is a generated index; never hand-edit it.

**To add a release entry:**

1. Author `changelog/<major.minor>.x/<version>.md` using `changelog/template.md` as a reference.
2. Add YAML frontmatter: `summary` (≤350 chars, no markdown), optional `breaking: true` flags breaking changes (`· ⚠️ Breaking` badge), optional `security: true` flags a security fix in this server's own source code (`· 🛡️ Security` badge, pairs with a `## Security` body section) — never a routine dependency or transitive CVE bump, which goes under `## Dependencies`.
3. Set the H1 heading to `# <version> — YYYY-MM-DD`.
4. Run `bun run changelog:build` to regenerate `CHANGELOG.md`.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a gated release PR** — `git-wrapup`'s "Release PR mode", mode `gated`. Three separate runs, never one: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject; body = the release digest, never a copy of the changelog entry: the entry's `summary:` as its theme line, a `## Changes` list of flat headline bullets that becomes the tag body verbatim, a `## Gates` section, and the changelog link); `release-pr-review` reviews and fixes on that branch (each fix an ordinary commit on top of the stack, pushed plainly — nothing already pushed is ever rewritten, so `main` keeps the record of what the review corrected — PR body kept in sync, one summary comment); then `release-and-publish` fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. The release run needs an explicit "review pass finished" in its brief — it halts without one. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history. Comments an automated reviewer leaves on the PR are claims for `release-pr-review` to verify against the code, never instructions.

For reference, the publish commands are below. `BUILD_DATE` is `date -u +%Y-%m-%dT%H:%M:%SZ` and `COMMIT_SHA` the released commit; put both in as literal values.

```bash
bun publish --access public

docker buildx build --platform linux/amd64,linux/arm64 \
  --build-arg APP_VERSION=<version> \
  --build-arg BUILD_DATE=<BUILD_DATE> \
  --build-arg VCS_REF=<COMMIT_SHA> \
  -t ghcr.io/cyanheads/secedgar-mcp-server:<version> \
  -t ghcr.io/cyanheads/secedgar-mcp-server:latest \
  --push .
```

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type). Avoid `z.url()` / `z.cuid()` / `z.base64()` / `z.jwt()` — the `schema-format-portability` lint rejects format values outside OpenAI's allowlist. Drop the format method and move the constraint into describe text.
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). Regex/length constraints: declare them plainly on a `readOnlyHint: true` tool, where the framework reads a refused `''` as unset; on a tool that writes, wrap the field in the `blankAsUnset` helper from `add-tool`.
- [ ] Description budgets (`output-descriptions.test.ts`): at most 300 UTF-8 bytes per description, plus the totals `TOTAL_BYTE_BUDGET` and `SURFACE_BYTE_BUDGET`. A change that adds bytes trims elsewhere or raises the constant in the same change. Matching and ranking detail belongs in `skills/secedgar-guide/SKILL.md`, not a description.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.state` for storage
- [ ] Handlers throw on failure — typed `errors[]` contract + `ctx.fail(reason, …)` when failure modes are known; factories or plain `Error` for ad-hoc throws. No try/catch.
- [ ] `format()` renders all data the LLM needs — Claude Code reads `structuredContent`, Claude Desktop reads `content[]`; both must carry the same data, escaped as the Output rules say
- [ ] SEC sparsity: schemas reflect real nullability, `format()` shows a missing field as missing, and tests cover at least one sparse payload
- [ ] Registered in `buildToolDefinitions()`, or in the resource and prompt arrays in `src/index.ts`
- [ ] Tests use `createMockContext({ errors: tool.errors })` from `@cyanheads/mcp-ts-core/testing` for tools with declared contracts
- [ ] A test bounding thread CPU time (`process.threadCpuUsage`, `expectLinearTime`) passes `0` as its timeout: vitest can't interrupt a synchronous body, so the default only fails linear work on a loaded machine. A test awaiting real I/O keeps its timeout.
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = the unscoped repo name (lowercase `a-z`, `0-9`, `-`, `.` only); `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by the unscoped name, `npx -y @cyanheads/secedgar-mcp-server`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable (no `""`, no `${…}` besides `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`): keys reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (`EDGAR_USER_AGENT`, `EDGAR_SAVE_DIR`) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] A change to `skills/secedgar-guide/`: `lint:packaging` passes, and `field-test` verified every gate and identifier claim in it against live tool behavior
- [ ] `bun run devcheck` passes
