/**
 * @fileoverview Tests for `locateFiling`: which directory answers for a filing, how many requests
 * finding it takes, and how a filing no directory lists is told from one that does not exist. The
 * same search under a document read is covered through `secedgar_get_filing`.
 * @module tests/services/edgar/filing-directories
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CallScope } from '@/services/edgar/call-scope.js';
import type { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { locateFiling } from '@/services/edgar/filing-directories.js';

/** Duke Energy's 10-Q of 2026: one filing, a copy under each co-registrant, filed by an agent. */
const ACCN = '0001193125-26-409402';
const AGENT = '0001193125';
const DUKE = '0001326160';
const CAROLINAS = '0000030371';
const ITEMS = [{ name: 'duk-20260930.htm', size: '9', type: 'text.gif', 'last-modified': '' }];

const sent: string[] = [];
/** The directories that answer, and what each lists. */
let listings: Record<string, typeof ITEMS>;
let searched: () => Promise<string[]>;
let parties: () => Promise<string[] | null>;

const api = {
  findFilingCiks: async () => {
    sent.push('search');
    return searched();
  },
  tryGetFilingIndex: async (cik: string) => {
    sent.push(`index ${cik}`);
    return listings[cik] ? { directory: { name: '', item: listings[cik] } } : null;
  },
  tryGetFilingPartyCiks: async (cik: string) => {
    sent.push(`parties ${cik}`);
    return parties();
  },
  getSubmissions: async (cik: string) => {
    sent.push(`feed ${cik}`);
    return { cik, name: `Filer ${cik}` };
  },
} as unknown as ReturnType<typeof getEdgarApiService>;

const locate = (cik?: string, signal = new AbortController().signal) =>
  locateFiling(api, new CallScope(signal), ACCN, cik);

const unavailable = () =>
  Promise.reject(
    new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down', { reason: 'sec_unavailable' }),
  );

beforeEach(() => {
  sent.length = 0;
  listings = { [DUKE]: ITEMS };
  searched = async () => [DUKE, CAROLINAS];
  parties = async () => null;
});

describe('locateFiling', () => {
  it('answers from the first filer full-text search names, with its listing and feed', async () => {
    expect(await locate()).toEqual({
      ok: true,
      cik: DUKE,
      items: ITEMS,
      submissions: { cik: DUKE, name: `Filer ${DUKE}` },
    });
    expect(sent).toEqual(['search', `index ${DUKE}`, `feed ${DUKE}`]);
  });

  it('reads the caller’s own directory, padded, and searches nothing', async () => {
    listings = { [CAROLINAS]: ITEMS };

    expect(await locate('30371')).toMatchObject({ ok: true, cik: CAROLINAS });
    expect(sent).toEqual([`index ${CAROLINAS}`, `feed ${CAROLINAS}`]);
  });

  it('goes past a directory that lists no file', async () => {
    listings = { [DUKE]: [], [CAROLINAS]: ITEMS };

    expect(await locate()).toMatchObject({ ok: true, cik: CAROLINAS });
  });

  it('tries the parties the index page names, three at most, once no candidate lists it', async () => {
    searched = async () => [];
    parties = async () => [AGENT, '0000000005', '0000000003', '0000000004', DUKE];

    expect(await locate()).toMatchObject({ ok: false, kind: 'filing_not_served' });
    expect(sent).toEqual([
      'search',
      `index ${AGENT}`,
      `parties ${AGENT}`,
      'index 0000000005',
      'index 0000000003',
      'index 0000000004',
    ]);

    parties = async () => [AGENT, DUKE];
    expect(await locate()).toMatchObject({ ok: true, cik: DUKE });
  });

  it('asks full-text search for the filers when neither the caller’s directory nor the page answers', async () => {
    expect(await locate('1')).toMatchObject({ ok: true, cik: DUKE });
    expect(sent).toEqual([
      'index 0000000001',
      `parties ${AGENT}`,
      'search',
      `index ${DUKE}`,
      `feed ${DUKE}`,
    ]);
  });

  it.each<[string, string[], string[] | null, string[]]>([
    ['full_text_search', [DUKE], null, [DUKE, AGENT]],
    ['index_page', [], [DUKE], [AGENT, DUKE]],
  ])(
    'says a filing %s shows is not served, and under which CIKs',
    async (evidence, search, page, ciksTried) => {
      listings = {};
      searched = async () => search;
      parties = async () => page;

      expect(await locate()).toEqual({
        ok: false,
        kind: 'filing_not_served',
        evidence,
        ciksTried,
        filerLookupFailed: false,
      });
    },
  );

  it.each([
    ['no source knows the accession', async () => [], async () => null, false],
    ['the lookups that could show it were down', unavailable, unavailable, true],
  ])('is filing_not_found when %s', async (_when, search, page, filerLookupFailed) => {
    listings = {};
    searched = search;
    parties = page;

    expect(await locate()).toEqual({
      ok: false,
      kind: 'filing_not_found',
      providedCik: undefined,
      filerLookupFailed,
    });
  });

  it('is filing_not_found when every listing that answers is empty', async () => {
    listings = { [DUKE]: [], [CAROLINAS]: [], [AGENT]: [] };

    expect(await locate()).toMatchObject({ kind: 'filing_not_found' });
  });

  it.each(['the search', 'the index page'])(
    'ends with the failure of %s when it is a refusal or the caller’s cancel',
    async (which) => {
      listings = {};
      const refusal = new McpError(JsonRpcErrorCode.RateLimited, 'blocked', {
        reason: 'rate_limited',
      });
      const caller = new AbortController();
      let fail = (): Promise<never> => Promise.reject(refusal);
      const lookup = () => fail();
      if (which === 'the search') searched = lookup;
      else parties = lookup;

      await expect(locate()).rejects.toBe(refusal);

      const cancelled = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down');
      fail = vi.fn(() => {
        caller.abort();
        return Promise.reject(cancelled);
      });
      await expect(locate(undefined, caller.signal)).rejects.toBe(cancelled);
    },
  );
});
