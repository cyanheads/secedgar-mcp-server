# secedgar-mcp-server - Directory Structure

Generated on: 2027-01-01 04:12:36

```text
secedgar-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.13.x/
│   ├── 0.14.x/
│   ├── 0.15.x/
│   ├── 0.16.x/
│   ├── 0.17.x/
│   ├── 0.18.x/
│   ├── 0.19.x/
│   ├── 0.2.x/
│   ├── 0.20.x/
│   ├── 0.21.x/
│   ├── 0.22.x/
│   ├── 0.23.x/
│   ├── 0.24.x/
│   ├── 0.25.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── claude-plans/
├── docs/
│   └── sec-edgar-mcp-design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── _mirror-context.ts
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── edgar-mirror-init.ts
│   ├── edgar-mirror-refresh.ts
│   ├── edgar-mirror-verify.ts
│   ├── gen-former-names.ts
│   ├── gen-former-tickers.ts
│   ├── gen-joint-filings.ts
│   ├── install-otel.ts
│   ├── joint-filing-leads.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── secedgar-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── company-analysis.prompt.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── concepts.resource.ts
│   │   │       └── filing-types.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── company-search.tool.ts
│   │       │   ├── compare-companies.tool.ts
│   │       │   ├── dataframe-describe.tool.ts
│   │       │   ├── dataframe-drop.tool.ts
│   │       │   ├── dataframe-query.tool.ts
│   │       │   ├── fetch-frames.tool.ts
│   │       │   ├── find-holders.tool.ts
│   │       │   ├── get-beneficial-owners.tool.ts
│   │       │   ├── get-filing-facts.tool.ts
│   │       │   ├── get-filing.tool.ts
│   │       │   ├── get-financials.tool.ts
│   │       │   ├── get-fund-holdings.tool.ts
│   │       │   ├── get-insider-transactions.tool.ts
│   │       │   ├── get-institutional-holdings.tool.ts
│   │       │   ├── get-material-events.tool.ts
│   │       │   ├── get-snapshot.tool.ts
│   │       │   ├── index.ts
│   │       │   ├── save-document.tool.ts
│   │       │   ├── screen-insider-trades.tool.ts
│   │       │   ├── search-concepts.tool.ts
│   │       │   └── search-filings.tool.ts
│   │       ├── ambiguous-matches.ts
│   │       ├── annual-report-reads.ts
│   │       ├── blockquote.ts
│   │       ├── calendar-quarter.ts
│   │       ├── company-in-text.ts
│   │       ├── dataset-schema.ts
│   │       ├── derived-from.ts
│   │       ├── entity-token.ts
│   │       ├── filing-dates.ts
│   │       ├── filing-facts-result.ts
│   │       ├── filing-inputs.ts
│   │       ├── filing-parties.ts
│   │       ├── filing-query.ts
│   │       ├── filing-read-failure.ts
│   │       ├── filing-result.ts
│   │       ├── fixed-point.ts
│   │       ├── form-filter.ts
│   │       ├── format-usd.ts
│   │       ├── fund-name-match.ts
│   │       ├── limit-clamp.ts
│   │       ├── position-tickers.ts
│   │       ├── ranked-holders.ts
│   │       ├── resolve-filer.ts
│   │       ├── resolved-as.ts
│   │       ├── save-file-name.ts
│   │       ├── search-archive.ts
│   │       ├── search-full-text.ts
│   │       ├── search-locations.ts
│   │       ├── search-rows.ts
│   │       └── sec-upstream-errors.ts
│   ├── services/
│   │   ├── canvas-bridge/
│   │   │   └── canvas-bridge.ts
│   │   └── edgar/
│   │       ├── data/
│   │       │   ├── former-names.json
│   │       │   ├── former-tickers.json
│   │       │   └── joint-filings.json
│   │       ├── mirror/
│   │       │   ├── companyfacts-sync.ts
│   │       │   ├── data-set-mirror.ts
│   │       │   ├── data-set-tables.ts
│   │       │   ├── edgar-mirror.ts
│   │       │   ├── index.ts
│   │       │   ├── insider-catch-up.ts
│   │       │   ├── insider-filing.ts
│   │       │   ├── insider-layer.ts
│   │       │   ├── insider-load.ts
│   │       │   ├── insider-store.ts
│   │       │   ├── refresh-schedule.ts
│   │       │   ├── sec-data-sets.ts
│   │       │   ├── thirteen-f-layer.ts
│   │       │   ├── tickers-sync.ts
│   │       │   └── types.ts
│   │       ├── abort-waits.ts
│   │       ├── beneficial-ownership-parser.ts
│   │       ├── body-text-decoder.ts
│   │       ├── call-scope.ts
│   │       ├── company-names.ts
│   │       ├── company-profile.ts
│   │       ├── company-tags.ts
│   │       ├── concept-map.ts
│   │       ├── concept-series.ts
│   │       ├── cusip-issuer.ts
│   │       ├── cusip-tickers.ts
│   │       ├── daily-form4s.ts
│   │       ├── document-search.ts
│   │       ├── edgar-api-service.ts
│   │       ├── efts-errors.ts
│   │       ├── eight-k-items.ts
│   │       ├── fact-periods.ts
│   │       ├── fact-selection.ts
│   │       ├── fails-files.ts
│   │       ├── fails-to-deliver.ts
│   │       ├── filer-name.ts
│   │       ├── filer-sic-codes.ts
│   │       ├── filing-archive.ts
│   │       ├── filing-directories.ts
│   │       ├── filing-documents.ts
│   │       ├── filing-download.ts
│   │       ├── filing-facts.ts
│   │       ├── filing-headers.ts
│   │       ├── filing-headings.ts
│   │       ├── filing-outline.ts
│   │       ├── filing-to-text.ts
│   │       ├── find-phrase.ts
│   │       ├── fiscal-periods.ts
│   │       ├── form-controls.ts
│   │       ├── form4-amendments.ts
│   │       ├── form4-footnotes.ts
│   │       ├── former-listed-names.ts
│   │       ├── former-tickers.ts
│   │       ├── fund-names.ts
│   │       ├── gzip-body.ts
│   │       ├── indexed-rendering.ts
│   │       ├── insider-screen.ts
│   │       ├── insider-trade.ts
│   │       ├── issuer-cusip.ts
│   │       ├── joint-filing-name.ts
│   │       ├── joint-filings.ts
│   │       ├── later-filings.ts
│   │       ├── link-markers.ts
│   │       ├── listing-codes.ts
│   │       ├── load-failure.ts
│   │       ├── lru-map.ts
│   │       ├── nport-parser.ts
│   │       ├── open-market-trades.ts
│   │       ├── owner-relationship.ts
│   │       ├── ownership-parser.ts
│   │       ├── pending-file.ts
│   │       ├── proxy-held-frames.ts
│   │       ├── repeated-trades.ts
│   │       ├── response-body.ts
│   │       ├── revenue-subset.ts
│   │       ├── same-cik.ts
│   │       ├── sec-attempt.ts
│   │       ├── sec-client.ts
│   │       ├── section-landing.ts
│   │       ├── section-lines.ts
│   │       ├── series-holes.ts
│   │       ├── series-revisions.ts
│   │       ├── sgml-submission.ts
│   │       ├── sic-codes.ts
│   │       ├── side-read-tier.ts
│   │       ├── statement-titles.ts
│   │       ├── submissions-archive.ts
│   │       ├── table-rows.ts
│   │       ├── text-page.ts
│   │       ├── thirteen-f.ts
│   │       ├── toc-rows.ts
│   │       ├── trade-price.ts
│   │       ├── trigram-similarity.ts
│   │       ├── types.ts
│   │       ├── unframed-quarters.ts
│   │       ├── xbrl-instance.ts
│   │       ├── xbrl-labels.ts
│   │       ├── xml-nodes.ts
│   │       └── xml-slices.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── 13f/
│   │   │   ├── berkshire-2025q1-new-holdings-infotable.xml
│   │   │   ├── berkshire-2025q1-new-holdings-primary_doc.xml
│   │   │   ├── berkshire-2025q1-original-infotable.xml
│   │   │   ├── berkshire-2025q1-original-primary_doc.xml
│   │   │   └── royce-2026q3-primary_doc.xml
│   │   ├── company-search/
│   │   │   ├── fts10k-clinisys.json
│   │   │   ├── fts10k-strata-decision-technology.json
│   │   │   └── fts10k-vertafore.json
│   │   ├── companyfacts/
│   │   │   ├── series/
│   │   │   │   ├── C.json
│   │   │   │   ├── CAT.json
│   │   │   │   ├── COST.json
│   │   │   │   ├── GE.json
│   │   │   │   ├── HD.json
│   │   │   │   ├── HON.json
│   │   │   │   ├── HPE.json
│   │   │   │   ├── INTC.json
│   │   │   │   ├── MMM.json
│   │   │   │   ├── MOS.json
│   │   │   │   ├── MSFT.json
│   │   │   │   ├── PG.json
│   │   │   │   ├── RTX.json
│   │   │   │   ├── SPCE.json
│   │   │   │   ├── STX.json
│   │   │   │   ├── TSLA.json
│   │   │   │   ├── WDC.json
│   │   │   │   ├── WMT.json
│   │   │   │   └── XOM.json
│   │   │   ├── CIK0000320193.json
│   │   │   └── CIK0001827635.json
│   │   ├── fails-to-deliver/
│   │   │   ├── cnsfails202609a.txt
│   │   │   ├── cnsfails202609b.txt
│   │   │   └── company_tickers.json
│   │   ├── frames/
│   │   │   └── net-income-cy2024.json
│   │   ├── get-filing/
│   │   │   ├── maplebear-13da-primary_doc.xml
│   │   │   └── maplebear-13da-rendering.html
│   │   ├── input-schemas/
│   │   │   └── tools-list.json
│   │   ├── raw-fetch/
│   │   │   └── form144-0002152878-26-000010-rendering.html
│   │   ├── xbrl/
│   │   │   ├── 0000007084-10-000043/
│   │   │   │   ├── adm-20100630_lab.xml
│   │   │   │   ├── adm-20100630.xml
│   │   │   │   └── index.json
│   │   │   ├── 0000320193-26-000026/
│   │   │   │   ├── aapl-20260926_htm.xml
│   │   │   │   ├── index.json
│   │   │   │   └── MetaLinks.json
│   │   │   ├── 0000831001-26-000011/
│   │   │   │   ├── c-20251231_htm.xml
│   │   │   │   ├── index.json
│   │   │   │   └── MetaLinks.json
│   │   │   ├── 0001308179-26-000008/
│   │   │   │   ├── aapl014016-def14a_htm.xml
│   │   │   │   └── index.json
│   │   │   └── 0001803498-26-000014/
│   │   │       ├── bcred-20251231_htm.xml
│   │   │       └── index.json
│   │   ├── edgar-form-names.txt
│   │   └── ownership-schedules.json
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── company-analysis.prompt.test.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── concepts.resource.test.ts
│   │   │       └── filing-types.resource.test.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── company-search.tool.test.ts
│   │       │   ├── compare-companies.basis-breaks.test.ts
│   │       │   ├── compare-companies.fact-reads.test.ts
│   │       │   ├── compare-companies.tool.test.ts
│   │       │   ├── dataframe-describe.tool.test.ts
│   │       │   ├── dataframe-drop.tool.test.ts
│   │       │   ├── dataframe-query.tool.test.ts
│   │       │   ├── fetch-frames.sic.test.ts
│   │       │   ├── fetch-frames.tool.test.ts
│   │       │   ├── find-holders.cusip.test.ts
│   │       │   ├── find-holders.ranked.test.ts
│   │       │   ├── find-holders.tool.test.ts
│   │       │   ├── get-beneficial-owners.tool.test.ts
│   │       │   ├── get-filing-facts.tool.test.ts
│   │       │   ├── get-filing.find.test.ts
│   │       │   ├── get-filing.links.test.ts
│   │       │   ├── get-filing.sec-links.test.ts
│   │       │   ├── get-filing.text-extract.test.ts
│   │       │   ├── get-filing.tool.test.ts
│   │       │   ├── get-financials.concept-reads.test.ts
│   │       │   ├── get-financials.series-history.test.ts
│   │       │   ├── get-financials.tool.test.ts
│   │       │   ├── get-financials.ytd-mirror.test.ts
│   │       │   ├── get-fund-holdings.tool.test.ts
│   │       │   ├── get-insider-transactions.tool.test.ts
│   │       │   ├── get-institutional-holdings.tool.test.ts
│   │       │   ├── get-material-events.tool.test.ts
│   │       │   ├── get-snapshot.tool.test.ts
│   │       │   ├── output-descriptions.test.ts
│   │       │   ├── save-document.tool.test.ts
│   │       │   ├── screen-insider-trades.tool.test.ts
│   │       │   ├── search-concepts.tool.test.ts
│   │       │   ├── search-filings.query-syntax.test.ts
│   │       │   ├── search-filings.relevance-pages.test.ts
│   │       │   ├── search-filings.tool.test.ts
│   │       │   ├── security.test.ts
│   │       │   └── tool-definitions.test.ts
│   │       ├── advertised-input-schemas.test.ts
│   │       ├── ambiguous-matches.test.ts
│   │       ├── amendment-disclosure.test.ts
│   │       ├── annual-report-reads.test.ts
│   │       ├── blank-optional-inputs.test.ts
│   │       ├── calendar-quarter.test.ts
│   │       ├── company-in-text.test.ts
│   │       ├── dataframe-pointers.test.ts
│   │       ├── entity-index-names.test.ts
│   │       ├── filing-dates.test.ts
│   │       ├── filing-query.test.ts
│   │       ├── fixed-point.test.ts
│   │       ├── form-filter.test.ts
│   │       ├── form-notices.test.ts
│   │       ├── format-usd.test.ts
│   │       ├── former-ticker-resolution.test.ts
│   │       ├── fund-ticker-resolution.test.ts
│   │       ├── input-aliases.test.ts
│   │       ├── limit-clamp.test.ts
│   │       ├── markdown-escaping.test.ts
│   │       ├── position-tickers.test.ts
│   │       ├── ranked-holders.test.ts
│   │       ├── rate-limit-contract.test.ts
│   │       ├── resolve-filer.test.ts
│   │       ├── save-file-name.test.ts
│   │       └── strict-inputs.test.ts
│   ├── scripts/
│   │   ├── bundle-entry-patterns.test.ts
│   │   ├── joint-filing-leads.test.ts
│   │   └── mirror-layers.test.ts
│   ├── services/
│   │   ├── canvas-bridge/
│   │   │   ├── canvas-bridge.duckdb.test.ts
│   │   │   └── canvas-bridge.test.ts
│   │   └── edgar/
│   │       ├── mirror/
│   │       │   ├── companyfacts-sync.test.ts
│   │       │   ├── data-set-mirror.test.ts
│   │       │   ├── data-set-tables.test.ts
│   │       │   ├── edgar-mirror.test.ts
│   │       │   ├── insider-catch-up.test.ts
│   │       │   ├── insider-filing.test.ts
│   │       │   ├── insider-layer.test.ts
│   │       │   ├── refresh-schedule.test.ts
│   │       │   ├── sec-data-sets.test.ts
│   │       │   ├── singleton.test.ts
│   │       │   ├── thirteen-f-layer.test.ts
│   │       │   └── tickers-sync.test.ts
│   │       ├── beneficial-ownership-parser.test.ts
│   │       ├── company-names.test.ts
│   │       ├── company-tags.test.ts
│   │       ├── concept-map.test.ts
│   │       ├── concept-series.test.ts
│   │       ├── cusip-issuer.test.ts
│   │       ├── cusip-tickers.test.ts
│   │       ├── daily-form4s.test.ts
│   │       ├── edgar-api-service.archive-urls.test.ts
│   │       ├── edgar-api-service.caches.test.ts
│   │       ├── edgar-api-service.cusip-tickers.test.ts
│   │       ├── edgar-api-service.efts.test.ts
│   │       ├── edgar-api-service.fails-to-deliver.test.ts
│   │       ├── edgar-api-service.filing-headers.test.ts
│   │       ├── edgar-api-service.full-index.test.ts
│   │       ├── edgar-api-service.fund-tickers.test.ts
│   │       ├── edgar-api-service.listed-company.test.ts
│   │       ├── edgar-api-service.mirror.test.ts
│   │       ├── edgar-api-service.resolve-cik.test.ts
│   │       ├── edgar-api-service.test.ts
│   │       ├── edgar-api-service.xbrl-units.test.ts
│   │       ├── eight-k-items.test.ts
│   │       ├── fact-selection.test.ts
│   │       ├── fails-to-deliver.test.ts
│   │       ├── filer-name.test.ts
│   │       ├── filer-sic-codes.test.ts
│   │       ├── filing-archive.test.ts
│   │       ├── filing-directories.test.ts
│   │       ├── filing-documents.test.ts
│   │       ├── filing-facts.test.ts
│   │       ├── filing-headers.test.ts
│   │       ├── filing-to-text.find.test.ts
│   │       ├── filing-to-text.form-controls.test.ts
│   │       ├── filing-to-text.links.test.ts
│   │       ├── filing-to-text.test.ts
│   │       ├── fiscal-periods.test.ts
│   │       ├── form4-amendments.test.ts
│   │       ├── former-listed-names.test.ts
│   │       ├── former-tickers.test.ts
│   │       ├── fund-names.test.ts
│   │       ├── insider-screen.test.ts
│   │       ├── issuer-cusip.test.ts
│   │       ├── joint-filings.test.ts
│   │       ├── listing-codes.test.ts
│   │       ├── nport-parser.test.ts
│   │       ├── open-market-trades.test.ts
│   │       ├── ownership-parser.test.ts
│   │       ├── pending-file.test.ts
│   │       ├── proxy-held-frames.test.ts
│   │       ├── repeated-trades.test.ts
│   │       ├── same-cik.test.ts
│   │       ├── sec-client.gzip-body.test.ts
│   │       ├── sec-client.rate-limit-block.test.ts
│   │       ├── sec-client.stream-bytes.test.ts
│   │       ├── sec-client.test.ts
│   │       ├── section-landing.test.ts
│   │       ├── series-holes.test.ts
│   │       ├── series-revisions.test.ts
│   │       ├── submissions-archive.test.ts
│   │       ├── thirteen-f.test.ts
│   │       ├── trade-price.test.ts
│   │       ├── trigram-similarity.test.ts
│   │       ├── unframed-quarters.test.ts
│   │       ├── xbrl-instance.test.ts
│   │       ├── xbrl-labels.test.ts
│   │       └── xml-nodes.test.ts
│   ├── support/
│   │   ├── assertions.ts
│   │   ├── async-linear-time.ts
│   │   ├── commonmark.ts
│   │   ├── cusip-tickers.ts
│   │   ├── insider-sets.ts
│   │   ├── linear-time.ts
│   │   ├── nvda-form4.ts
│   │   ├── recorded-series.ts
│   │   ├── sec-data-sets.ts
│   │   ├── submissions-feed.ts
│   │   ├── thirteen-f-set.ts
│   │   ├── ticker-files.ts
│   │   ├── tsla-ocf-facts.ts
│   │   └── xbrl-filings.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
