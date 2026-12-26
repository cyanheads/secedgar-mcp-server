/**
 * @fileoverview The company-scoped search a `secedgar_search_filings` text query stands for, when
 * its words name a listed company and a form (`NVIDIA 10-K 2025`). Full-text search matches those
 * words in every filer's documents, so the company's own filings can be missing from the page.
 * @module mcp-server/tools/company-in-text
 */

import { parseFilingQuery, plainTerms } from '@/mcp-server/tools/filing-query.js';
import { commonForm } from '@/mcp-server/tools/form-filter.js';
import type { CallScope } from '@/services/edgar/call-scope.js';
import { LAST_EXACT_TIER, nameQuery, nameTier } from '@/services/edgar/company-names.js';
import type { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import type { CikMatch } from '@/services/edgar/types.js';

/** A company a query names, and the arguments of the search scoped to it. */
export interface CompanySearch {
  call: { query: string; forms?: string[]; filed_after?: string; filed_before?: string };
  company: CikMatch & { name: string; ticker: string };
}

/** The filters a search was given beside its text. */
interface SearchFilters {
  filed_after: string | undefined;
  filed_before: string | undefined;
  forms: string[] | undefined;
}

/** Reports callers name in words, each with the forms it is filed on. */
const REPORT_FORMS: ReadonlyMap<string, readonly string[]> = new Map([
  ['annual report', ['10-K', '20-F', '40-F']],
  ['quarterly report', ['10-Q']],
  ['proxy statement', ['DEF 14A']],
]);

/** Words that join a company to a form, and name neither. */
const FILLER_RE = /^(?:by|filed|filings?|for|form|from|in|latest|most|of|recent|the)$/i;

/** The most words of a query read as a company's name. */
const MAX_NAME_WORDS = 5;

/** The forms the words at `at` name, and how many words they take. */
function formsAt(
  terms: readonly string[],
  at: number,
): { forms: string[]; words: number } | undefined {
  const pair = terms.slice(at, at + 2).join(' ');
  const report = REPORT_FORMS.get(pair.toLowerCase().replace(/s$/, ''));
  if (report) return { forms: [...report], words: 2 };
  const [spaced, single] = [commonForm(pair), commonForm(terms[at] ?? '')];
  if (single) return { forms: [single], words: 1 };
  return spaced ? { forms: [spaced], words: 2 } : undefined;
}

/** `words` without the {@link FILLER_RE} words at either end; one inside a name stays (`Bank of America`). */
function trimFiller(words: string[]): string[] {
  while (FILLER_RE.test(words[0] ?? '')) words.shift();
  while (FILLER_RE.test(words.at(-1) ?? '')) words.pop();
  return words;
}

/** Terms as query text, one holding a space quoted. */
const asText = (terms: readonly string[]): string =>
  terms.map((term) => (/\s/.test(term) ? `"${term}"` : term)).join(' ');

/**
 * The search scoped to the listed company `text` names, or `undefined` when it names none.
 *
 * Read only from text that is plain words and phrases, all required. A form or a report named in
 * it becomes the `forms` filter, and a year beside one the start of the filing dates, since the
 * report on a fiscal year is filed that year or the next. Of the words left, a leading run names
 * the company when it is the company's name, or, with a form to say that a filer is meant, its
 * ticker in uppercase or the start of the name (`Costco`). With no form the whole text must be
 * the name, so a topic that opens with a company's name (`target date funds`) is not read as one.
 */
export async function companySearchFor(
  text: string,
  filters: SearchFilters,
  api: Pick<ReturnType<typeof getEdgarApiService>, 'resolveCik'>,
  scope: CallScope,
): Promise<CompanySearch | undefined> {
  const terms = plainTerms(parseFilingQuery(text));
  if (!terms) return;

  const forms: string[] = [];
  const words: string[] = [];
  let year: string | undefined;
  for (let at = 0; at < terms.length; ) {
    const named = formsAt(terms, at);
    if (named) forms.push(...named.forms);
    else words.push(terms[at] as string);
    at += named?.words ?? 1;
  }
  const filerMeant = forms.length > 0 || filters.forms !== undefined;
  const rest = words.filter((word) => {
    if (!filerMeant) return true;
    const filed = /^(?:FY)?(20\d\d)$/i.exec(word)?.[1];
    if (filed && Number(filed) > 2000 && Number(filed) <= new Date().getUTCFullYear()) year = filed;
    return !filed;
  });
  if (filerMeant) trimFiller(rest);

  const longest = Math.min(rest.length, MAX_NAME_WORDS);
  const shortest = filerMeant ? 1 : rest.length;
  for (let length = longest; length >= shortest && length > 0; length--) {
    const name = rest
      .slice(0, length)
      .join(' ')
      .replace(/['’]s$/, '');
    const company = await namedCompany(name, filerMeant, api, scope);
    if (!company) continue;
    const after = filters.filed_after || (!filters.filed_before && year ? `${year}-01-01` : '');
    const left = trimFiller(rest.slice(length));
    const allForms = filters.forms ?? [...new Set(forms)];
    return {
      company,
      call: {
        query: [`ticker:${company.ticker}`, asText(left)].join(' ').trimEnd(),
        ...(allForms.length > 0 && { forms: allForms }),
        ...(after && { filed_after: after }),
        ...(filters.filed_before && { filed_before: filters.filed_before }),
      },
    };
  }
  return;
}

/** The one listed company `name` names, or `undefined`; see {@link companySearchFor}. */
async function namedCompany(
  name: string,
  filerMeant: boolean,
  api: Pick<ReturnType<typeof getEdgarApiService>, 'resolveCik'>,
  scope: CallScope,
): Promise<CompanySearch['company'] | undefined> {
  // No listed name holds a colon, which marks a field search EDGAR does not have (`cusip:…`).
  if (name.includes(':')) return;
  const [match, ...others] = [await api.resolveCik(name, scope, { nameFallback: false })].flat();
  if (!match?.name || !match.ticker || others.length > 0) return;
  const tier = nameTier(match.name, nameQuery(name));
  const isTicker = name.length > 1 && match.ticker === name;
  const names =
    (tier !== undefined && (tier <= LAST_EXACT_TIER || (filerMeant && tier === 3))) ||
    (filerMeant && isTicker);
  return names ? { ...match, name: match.name, ticker: match.ticker } : undefined;
}
