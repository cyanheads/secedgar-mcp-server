/**
 * @fileoverview Verify a name against filings made in one role. Document counts are
 * never entity counts, and the subject and the reporting person share a hit.
 * @module mcp-server/tools/filing-parties
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { CallScope } from '@/services/edgar/call-scope.js';
import { isWholeName, nameQuery } from '@/services/edgar/company-names.js';
import {
  cleanDisplayName,
  type getEdgarApiService,
  rawDocumentName,
  subsidiaryPhrase,
} from '@/services/edgar/edgar-api-service.js';
import { parseForm4Xml } from '@/services/edgar/ownership-parser.js';
import { sameCik } from '@/services/edgar/same-cik.js';
import { SubmissionsArchiveWalk } from '@/services/edgar/submissions-archive.js';
import type { CikMatch, FilingsRecent, SubmissionsResponse } from '@/services/edgar/types.js';
import { MAX_AMBIGUITY_MATCHES } from './ambiguous-matches.js';
import { addDays, type CalendarQuarter } from './calendar-quarter.js';
import type { FilerCandidates } from './resolve-filer.js';
import { windowHoldsEveryMatch } from './search-full-text.js';

type Api = ReturnType<typeof getEdgarApiService>;
/** A 13F filing window, a structured Schedule filer, or a Form 4 reporting owner. */
export type FilingRole = CalendarQuarter | 'filer' | 'reporting_owner';

function onSide(block: FilingsRecent, i: number, role: FilingRole, period?: string): boolean {
  const form = block.form[i] ?? '';
  if (role === 'filer')
    return /^SCHEDULE 13[DG](?:\/A)?$/.test(form) && block.fileNumber?.[i] === '';
  if (role === 'reporting_owner')
    return (form === '4' || form === '4/A') && Boolean(block.fileNumber?.[i]);
  return /^13F-(?:HR|NT)(?:\/A)?$/.test(form) && (!period || block.reportDate[i] === period);
}

/** A single already resolved filer stays put regardless of the requested period or filters. */
async function provesRole(
  api: Api,
  scope: CallScope,
  cik: string,
  role: FilingRole,
  feed: SubmissionsResponse,
  period?: string,
  existing = false,
) {
  async function check(block: FilingsRecent) {
    for (let i = 0; i < block.form.length; i++) {
      if (!onSide(block, i, role, period)) continue;
      if (role !== 'reporting_owner' || existing) return true;
      const accession = block.accessionNumber[i];
      const doc = block.primaryDocument[i];
      if (!accession || !doc?.toLowerCase().endsWith('.xml')) continue;
      const xml = await api.tryGetFilingDocument(cik, accession, rawDocumentName(doc), scope);
      if (xml && parseForm4Xml(xml).reporting_owners.some((owner) => sameCik(owner.cik, cik)))
        return true;
      return;
    }
    return false;
  }
  const recent = await check(feed.filings.recent);
  if (recent !== false || !feed.filings.files?.length) return recent;
  const walk = new SubmissionsArchiveWalk(
    api,
    feed,
    {
      order: 'newest-first',
      ...(period && typeof role === 'object' && { filedAfter: period, filedBefore: role.nextEnd }),
    },
    scope,
  );
  for await (const { block } of walk) {
    const hit = await check(block);
    if (hit !== false) return hit;
  }
  return walk.truncated ? undefined : false;
}

/** Narrow ambiguity or replace a namesake only with evidence from the requested side. */
export async function filingParties(
  api: Api,
  input: string,
  caller: CallScope,
  original: FilerCandidates,
  role: FilingRole,
): Promise<FilerCandidates> {
  if (!original.candidates.length) return original;
  // Healthy but slow archive pages don't consume the SEC failure budget. Leave
  // time for the selected tool's own reads in a 60-second client request.
  const deadline = AbortSignal.timeout(12_000);
  const scope = new CallScope(AbortSignal.any([caller.signal, deadline]));
  scope.charge(caller.spentMs);
  const before = scope.spentMs;
  try {
    return await qualify(api, input, scope, original, role);
  } catch (error) {
    caller.signal.throwIfAborted();
    if (!deadline.aborted) throw error;
    throw serviceUnavailable(
      'SEC could not confirm the filer in time. Retry with a more specific name or a CIK.',
      { reason: 'sec_unreachable' },
    );
  } finally {
    caller.charge(scope.spentMs - before);
  }
}

async function qualify(
  api: Api,
  input: string,
  scope: CallScope,
  original: FilerCandidates,
  role: FilingRole,
): Promise<FilerCandidates> {
  const { candidates } = original;
  const [first] = candidates;
  if (!first) return original;
  if (candidates.length === 1) {
    const feed = await api.getSubmissions(first.cik, scope);
    original = { ...original, feed };
    if ((await provesRole(api, scope, first.cik, role, feed, undefined, true)) !== false)
      return original;
  }
  const quarter = typeof role === 'object' ? role : undefined;
  const forms =
    role === 'filer'
      ? ['SCHEDULE 13D', 'SCHEDULE 13G']
      : role === 'reporting_owner'
        ? ['4']
        : ['13F-HR'];
  const page = await api.searchFilings(
    {
      query: subsidiaryPhrase(input),
      forms,
      size: 100,
      ...(quarter && { startDate: addDays(quarter.end, 1), endDate: quarter.nextEnd }),
    },
    scope,
  );
  const query = nameQuery(input);
  const found = new Map<string, CikMatch>();
  const confirmed = new Set<string>();
  let partial = !windowHoldsEveryMatch(page, 0);
  let unknown = false;
  for (const { _source: hit } of page.hits.hits) {
    if (!hit.display_names?.length || !hit.ciks?.length) {
      unknown = true;
      continue;
    }
    for (const display of hit.display_names) {
      const cik = display.match(/\(CIK (\d+)\)$/)?.[1]?.padStart(10, '0');
      if (!cik || !hit.ciks.some((id) => sameCik(id, cik))) {
        unknown = true;
        continue;
      }
      // A 13F with one named party identifies its manager directly. Late
      // amendments filed in this window may describe a different quarter.
      if (quarter && hit.period_ending && hit.period_ending !== quarter.end) continue;
      if (
        quarter &&
        hit.period_ending === quarter.end &&
        hit.ciks.length === 1 &&
        /^13F-HR(?:\/A)?$/.test(hit.form ?? '')
      )
        confirmed.add(cik);
      if (found.has(cik)) continue;
      const name = cleanDisplayName(display);
      if (!` ${nameQuery(name).folded} `.includes(` ${query.folded} `)) continue;
      found.set(cik, { cik, name });
    }
  }
  const verified: CikMatch[] = [];
  let verifiedFeed: SubmissionsResponse | undefined;
  async function check(matches: Iterable<CikMatch>, period?: string) {
    for (const match of matches) {
      if (period && confirmed.has(match.cik)) {
        verified.push(match);
        continue;
      }
      if (verified.length >= MAX_AMBIGUITY_MATCHES) {
        partial = true;
        return;
      }
      const feed = await api.getSubmissions(match.cik, scope);
      const proof = await provesRole(api, scope, match.cik, role, feed, period);
      if (proof === undefined) unknown = true;
      if (proof) {
        verified.push(match);
        verifiedFeed = feed;
      }
    }
  }
  await check(found.values(), quarter?.end);
  if (!verified.length && candidates.length > 1) {
    // Remove every party seen before asking again. A prolific filer can fill a
    // whole page by itself, hiding the other candidates even in a CIK search.
    partial = Boolean(
      original.total?.lowerBound || (original.total && original.total.count > candidates.length),
    );
    const remaining = new Map(candidates.map((x) => [x.cik, x]));
    while (remaining.size) {
      if (verified.length >= MAX_AMBIGUITY_MATCHES) {
        partial = true;
        break;
      }
      const ciks = Array.from(remaining.keys()).slice(0, MAX_AMBIGUITY_MATCHES);
      const history = await api.searchFilings({ query: '', forms, ciks, size: 100 }, scope);
      const seen = new Set(
        history.hits.hits.flatMap((h) => h._source.ciks ?? []).map((id) => id.padStart(10, '0')),
      );
      const hits = ciks.filter((id) => seen.has(id.padStart(10, '0')));
      await check(hits.flatMap((id) => remaining.get(id) ?? []));
      const incomplete = !windowHoldsEveryMatch(history, 0);
      if (incomplete && !hits.length) unknown = true;
      for (const id of incomplete && hits.length ? hits : ciks) remaining.delete(id);
    }
  }
  const [only] = verified;
  if (!only) return original;
  if (
    verified.length === 1 &&
    !unknown &&
    (!partial || (only.name && isWholeName(only.name, query)))
  ) {
    const reading = `'${input}' matched ${only.name ?? 'the filer'} (CIK ${only.cik}) by ${forms.join(' or ')} filings`;
    return {
      candidates: [{ ...only, reading: only.reading ? `${only.reading}; ${reading}` : reading }],
      ...(verifiedFeed && { feed: verifiedFeed }),
    };
  }
  return {
    candidates: verified,
    ...((partial || unknown) && { total: { count: verified.length, lowerBound: true } }),
  };
}
