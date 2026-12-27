/**
 * @fileoverview Serves the XBRL filing fixtures as SEC's archive does, through a stubbed `fetch`,
 * so that a test runs the whole read under it: the search, the pacer, and the parsers.
 * @module tests/support/xbrl-filings
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { feed } from './submissions-feed.js';

export const APPLE = { accession: '0000320193-26-000026', cik: '320193' };
export const APPLE_PROXY = { accession: '0001308179-26-000008', cik: '320193' };
export const ADM = { accession: '0000007084-10-000043', cik: '7084' };
export const CITI = { accession: '0000831001-26-000011', cik: '831001' };
export const BLACKSTONE = { accession: '0001803498-26-000014', cik: '1803498' };

type Filing = { accession: string; cik: string };
/** What a URL answers: a body, a bare status, or a response made for each request. */
type Answer = string | number | ((signal: AbortSignal | undefined) => Response | Promise<Response>);

export const archiveUrl = ({ accession, cik }: Filing, file: string) =>
  `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replaceAll('-', '')}/${file}`;
export const feedUrl = ({ cik }: Filing) =>
  `https://data.sec.gov/submissions/CIK${cik.padStart(10, '0')}.json`;

export const fixtureText = ({ accession }: Filing, file: string) =>
  readFileSync(new URL(`../fixtures/xbrl/${accession}/${file}`, import.meta.url), 'utf8');

/** A directory listing of these files and sizes. */
export const listing = (files: Record<string, number | ''>) =>
  JSON.stringify({
    directory: { item: Object.entries(files).map(([name, size]) => ({ name, size: `${size}` })) },
  });

/** A filer's feed holding one filing, or none in its recent window. */
export const feedOf = (filing: Filing, form: string, filed: string, name: string) =>
  JSON.stringify({ ...feed([[form, filed, '', filing.accession, 1]]), name });

/**
 * Stub `fetch` with the fixtures of these filings, each with its feed. `answers` adds to them or
 * takes their place, and any other URL answers 404. `requested` lists the file asked for by each
 * request, in order.
 */
export function stubFilings(
  filings: Array<{ filed: string; filing: Filing; form: string; name: string }>,
  answers: Record<string, Answer> = {},
) {
  const routes = new Map<string, Answer>();
  for (const { filing, name } of filings) {
    const directory = new URL(`../fixtures/xbrl/${filing.accession}/`, import.meta.url);
    for (const file of existsSync(directory) ? readdirSync(directory) : []) {
      routes.set(archiveUrl(filing, file), fixtureText(filing, file));
    }
    const rows = filings
      .filter((other) => other.filing.cik === filing.cik)
      .map((other) => [other.form, other.filed, '', other.filing.accession, 1] as const);
    routes.set(feedUrl(filing), JSON.stringify({ ...feed(rows), name }));
  }
  for (const [url, answer] of Object.entries(answers)) routes.set(url, answer);

  const requested: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    requested.push(url.slice(url.lastIndexOf('/') + 1).replace(/\?.*$/, ''));
    const answer = routes.get(url) ?? routes.get(url.replace(/\?.*$/, '')) ?? 404;
    if (typeof answer === 'function') return await answer(init?.signal ?? undefined);
    return typeof answer === 'number'
      ? new Response(`status ${answer}`, { status: answer })
      : new Response(answer);
  });
  return { requested, routes };
}

export const APPLE_FILING = {
  filing: APPLE,
  form: '10-K',
  filed: '2026-10-30',
  name: 'Apple Inc.',
};
