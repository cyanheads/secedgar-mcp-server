/**
 * @fileoverview Prompt template for structured analysis of a public company's SEC filings.
 * @module mcp-server/prompts/definitions/company-analysis
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';

export const companyAnalysisPrompt = prompt('secedgar_company_analysis', {
  description: `Guide a structured analysis of a public company's SEC filings: identify recent filings, extract financial trends, surface risk factors, and note material events.`,

  args: z.object({
    company: z.string().describe('Company name, ticker symbol, or CIK number to analyze.'),
    focus_areas: z
      .string()
      .optional()
      .describe(
        'Specific areas to focus on (e.g., "revenue growth, debt levels, insider activity"). If omitted, performs a general analysis.',
      ),
  }),

  generate: (args) => {
    // Route ownership-focused analyses to the purpose-built ownership tools (#75, #83).
    // "ownership" is generic, so it surfaces the insider, institutional, and blockholder
    // steps together; the baseline financial/filing/event/peer workflow is unchanged, and
    // secedgar_search_filings stays the fallback for broad discovery.
    const focus = (args.focus_areas ?? '').toLowerCase();
    const wantsInsider = /insider|management transaction|ownership/.test(focus);
    const wantsInstitutional = /institutional|13[\s-]?f|ownership/.test(focus);
    const wantsBlockholders = /blockholder|activist|beneficial|13[\s-]?[dg]|stake|ownership/.test(
      focus,
    );

    const steps: string[] = [
      '**Company Identification** — Use `secedgar_company_search` to resolve the company and review recent filings.',
      '**Financial Trends** — Use `secedgar_get_snapshot` for the latest value of every supported concept in one call, then `secedgar_get_financials` for the 3-5 year trend of the lines that matter most (for example revenue, net_income, eps_diluted, debt, operating_cash_flow). For a 20-F or 40-F filer that reports under IFRS, pass `taxonomy: "ifrs-full"` to both.',
      '**Recent Filings Review** — Use `secedgar_get_filing` to read the most recent 10-K or 10-Q, or a foreign private issuer’s 20-F or 40-F annual report and recent 6-Ks, for qualitative insights (risk factors, MD&A, business overview).',
      '**Material Events** — Use `secedgar_get_material_events` to surface recent 8-K filings with their item codes decoded, narrowing to the events that matter (`items: ["1.01"]` for material agreements, `["2.02"]` for results, `["5.02"]` for officer changes, `["4.02"]` for non-reliance).',
    ];
    if (wantsInsider) {
      steps.push(
        '**Insider Activity** — Use `secedgar_get_insider_transactions` to review Form 4 / 4-A transactions by officers, directors, and 10% owners (buys, sells, grants, exercises). It does not cover Form 3 initial statements or Form 5 annual statements — reach those with `secedgar_search_filings` (`forms: ["3", "5"]`) plus `secedgar_get_filing`.',
      );
    }
    if (wantsInstitutional) {
      steps.push(
        "**Institutional Ownership** — Use `secedgar_find_holders` to list the managers reporting a position in this company, then `secedgar_get_institutional_holdings` with a returned `filer_cik` to read that manager's reported position. `secedgar_get_institutional_holdings` takes the manager, never the issuer.",
      );
    }
    if (wantsBlockholders) {
      steps.push(
        "**Blockholders** — Use `secedgar_get_beneficial_owners` for the 5%-and-over stakes, reading each reporting person separately (percent of class is per person, so joint filers do not sum). A 13D carries the holder's stated purpose of the transaction; a 13G is the passive form and has none. Structured coverage starts 2024-12-18 — the response counts the earlier text filings, which `secedgar_search_filings` finds and `secedgar_get_filing` reads.",
      );
    }
    steps.push(
      '**Industry Context** — Choose a few comparable companies and use `secedgar_compare_companies` with this company and those peers as `companies` (2-10 in all) and the key metrics as `concepts` (up to 8), aligned on fiscal years (or calendar quarters). `taxonomy` applies to every company in one call, so compare IFRS and us-gaap peers in separate calls. To see where one metric ranks across every reporting company in a single period, use `secedgar_fetch_frames`.',
    );

    const findings: string[] = [
      '- **Company Overview** — entity details, industry, fiscal year',
      '- **Financial Summary** — key metrics table with trends',
      '- **Risk Factors** — material risks from latest filings',
      '- **Recent Events** — notable 8-K filings and their significance',
    ];
    if (wantsInsider || wantsInstitutional || wantsBlockholders) {
      findings.push(
        '- **Ownership Activity** — insider transactions, institutional holdings, and/or 5%+ blockholders for the focus',
      );
    }
    findings.push('- **Peer Comparison** — how the company stacks up on key metrics');
    findings.push('- **Key Takeaways** — 3-5 bullet points summarizing the analysis');

    return [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            `Analyze the SEC filings for **${args.company}**${args.focus_areas ? ` with a focus on: ${args.focus_areas}` : ''}.`,
            '',
            'Follow this structured workflow:',
            '',
            ...steps.map((step, i) => `${i + 1}. ${step}`),
            '',
            'Present findings as:',
            ...findings,
          ].join('\n'),
        },
      },
    ];
  },
});
