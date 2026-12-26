/**
 * @fileoverview Which company a CUSIP read from SEC's fails-to-deliver files is (#354, #356,
 * #357). A SCHEDULE 13D or 13G states the CUSIP on its cover and is filed about the security's
 * issuer, so the filings EDGAR full-text search finds for the CUSIP name the company. Where they
 * don't settle it (few funds, notes, and small banks have any), SEC's description does, and what
 * it doesn't name stays unnamed.
 * @module services/edgar/cusip-issuer
 */

import { cleanDisplayName } from './edgar-api-service.js';
import type { FailsSecurity } from './fails-to-deliver.js';
import {
  describesOnly,
  isDescribed,
  type ListedCusips,
  type ListedTicker,
  type NamedCompany,
  type NoRow,
  type OtherSecurity,
  type TickerHolder,
} from './issuer-cusip.js';
import type { EftsHit } from './types.js';

/** The forms searched: EDGAR renamed the schedules in December 2024, and files amendments under each. */
export const OWNERSHIP_SCHEDULES = ['SC 13D', 'SC 13G', 'SCHEDULE 13D', 'SCHEDULE 13G'];

/** The schedules on a CUSIP, or `undefined` when the search failed. */
export type ReadSchedules = (cusip: string) => Promise<readonly EftsHit[] | undefined>;

/** A company as the schedules on a CUSIP name it. */
export interface CusipIssuer {
  readonly cik: string;
  readonly name: string;
}

/** Why a name, CIK, or ticker reading is not searched by a CUSIP. */
export type CusipMiss =
  | NoRow
  /** SEC describes the row as a company that had the issuer's ticker before. */
  | { readonly reason: 'other_holder'; readonly holder: TickerHolder; readonly ticker: string }
  /** The schedules on the CUSIP name another company. */
  | ({ readonly reason: 'other_issuer'; readonly issuer: CusipIssuer } & Row)
  /** No schedule settles the CUSIP, and SEC's description does not name the issuer. */
  | ({ readonly reason: 'other_security' } & Row)
  /** The ticker the issuer had then has a CUSIP, but no schedule on it names the issuer. */
  | ({ readonly reason: 'unconfirmed' } & Row);

interface Row {
  readonly security: FailsSecurity;
  readonly ticker: string;
}

/** Whose security a typed ticker's CUSIP is. */
export type CusipHolder =
  /** The company the input resolved to. `filedAs` is the name the schedules on the CUSIP give it. */
  | { readonly kind: 'company'; readonly filedAs?: string }
  /** Another one, by the schedules on the CUSIP. */
  | { readonly kind: 'filed'; readonly issuer: CusipIssuer }
  /** Another one, which had the ticker by SEC's ticker file and which SEC's description names. */
  | { readonly kind: 'listed'; readonly issuer: CusipIssuer }
  /** Nobody the evidence names. `holders` had the ticker then or since. */
  | { readonly kind: 'unknown'; readonly holders: readonly TickerHolder[] };

/** An issuer's CUSIP in a past month, or why there is none. */
export type CusipLookup = {
  /** The issuer's other securities the files list, when the input named the company alone. */
  readonly others: readonly OtherSecurity[];
  /** Whether a search for the schedules failed, leaving the ticker file and description to decide. */
  readonly unchecked: boolean;
} & (
  | ({
      readonly kind: 'mapped';
      /** Whether `ticker` is one the company had then and has no more (#356). */
      readonly earlier: boolean;
      readonly holder: CusipHolder;
    } & Row)
  | { readonly kind: 'unmapped'; readonly miss: CusipMiss }
);

/**
 * Decide which of a query's rows to search and whose security it is, the schedules filed by
 * `filedTo` (YYYY-MM-DD) counting first:
 * - a typed ticker's row is searched whoever issued it
 * - any other input means one company, so a row of another's is a miss; the ticker the company
 *   had then is tried after its own (#356)
 */
export async function findIssuerCusip(
  { company, earlier, others, own, typed }: ListedCusips,
  filedTo: string,
  read: ReadSchedules,
): Promise<CusipLookup> {
  let unchecked = false;
  const hitsByCusip = new Map<string, Promise<readonly EftsHit[] | undefined>>();
  const readCusip = (cusip: string): Promise<readonly EftsHit[] | undefined> => {
    let pending = hitsByCusip.get(cusip);
    if (!pending) {
      pending = read(cusip);
      hitsByCusip.set(cusip, pending);
    }
    return pending;
  };
  const schedulesOn = async ({ security }: ListedTicker): Promise<Schedule[]> => {
    const hits = await readCusip(security.cusip);
    if (hits === undefined) unchecked = true;
    return toSchedules(hits ?? [], security.description);
  };

  if (typed) {
    const { security, ticker } = typed;
    const holder = holderOf(company, typed, await schedulesOn(typed), filedTo);
    return { kind: 'mapped', earlier: false, holder, others, security, ticker, unchecked };
  }

  let miss: CusipMiss;
  if ('reason' in own) miss = own;
  else {
    const schedules = await schedulesOn(own);
    const rejected = rejectionOf(company, own, schedules, filedTo);
    if (!rejected) {
      const { security, ticker } = own;
      const holder = companyHolder(company, schedules);
      return { kind: 'mapped', earlier: false, holder, others, security, ticker, unchecked };
    }
    miss = rejected;
  }

  // A former ticker's row counts only when schedules name the company: a description names the
  // company on its notes and warrants too.
  const candidates = await Promise.all(
    earlier.map(async (row) => ({ row, schedules: await schedulesOn(row) })),
  );
  const [confirmed] = candidates
    .filter(({ row, schedules }) => isIssuer(company, row.security, schedules, filedTo))
    .sort(
      (a, b) =>
        aboutCompany(company, b.schedules).length - aboutCompany(company, a.schedules).length,
    );
  if (confirmed) {
    const { security, ticker } = confirmed.row;
    const holder = companyHolder(company, confirmed.schedules);
    return { kind: 'mapped', earlier: true, holder, others, security, ticker, unchecked };
  }
  // Only report an earlier ticker as unconfirmed when neither schedules nor description identify
  // another company on it, preserving `own`'s miss when the ticker belonged to someone else (#356).
  const unconfirmed = candidates.find(
    ({ row, schedules }) =>
      !issuerNamed(row, filedInTime(schedules, filedTo)) &&
      !describedHolder(row) &&
      describesOnly(company, row),
  );
  if (unconfirmed) {
    const { security, ticker } = unconfirmed.row;
    miss = { reason: 'unconfirmed', security, ticker };
  }
  return { kind: 'unmapped', miss, others, unchecked };
}

/** One 13D or 13G on a CUSIP. */
interface Schedule {
  readonly cik: string;
  readonly filed: string;
  readonly filer: string;
  readonly name: string;
}

/** A company schedules are about: how many, by how many filers, and the names they give it. */
interface Subject extends NamedCompany, CusipIssuer {
  readonly filers: number;
  readonly schedules: number;
}

/**
 * The filings of a schedule search, once each. A hit lists the issuer and the filer with no word
 * on which is which. The issuer comes first in all but about one in forty, so the first party is
 * it unless SEC's description names another that more of the filings list: WisdomTree, on a fund
 * Wells Fargo filed on, but not Grupo Mexico, which filed on `GRUPO AEROPORTUARIO DEL PACIFI`. A
 * hit that lists one party can be the filer's own, so it is passed over.
 */
function toSchedules(hits: readonly EftsHit[], description: string): Schedule[] {
  const filings = [...new Map(hits.map(({ _source }) => [_source.adsh, _source])).values()].map(
    (source) => ({
      filed: source.file_date,
      parties: (source.ciks ?? []).map((cik, i) => ({
        cik,
        name: cleanDisplayName(source.display_names?.[i] ?? ''),
      })),
    }),
  );
  const listedIn = (cik: string) =>
    filings.filter(({ parties }) => parties.some((party) => party.cik === cik)).length;
  return filings.flatMap(({ filed, parties }) => {
    const [first] = parties;
    if (!first) return [];
    const issuer =
      parties.find(
        ({ cik, name }) => isDescribed([name], description) && listedIn(cik) > listedIn(first.cik),
      ) ?? first;
    const filer = parties.find(({ cik }) => cik !== issuer.cik);
    return filer ? [{ ...issuer, filed, filer: filer.cik }] : [];
  });
}

/** The companies `schedules` are about, the most filed about first, each by its newest name. */
function subjectsOf(schedules: readonly Schedule[]): Subject[] {
  return [...Map.groupBy(schedules, ({ cik }) => cik)]
    .map(([cik, about]) => {
      const names = about.toSorted((a, b) => b.filed.localeCompare(a.filed)).map((s) => s.name);
      return {
        cik,
        filers: new Set(about.map(({ filer }) => filer)).size,
        name: names[0] as string,
        names: [...new Set(names)],
        schedules: about.length,
      };
    })
    .sort((a, b) => b.schedules - a.schedules);
}

/**
 * The schedules filed by the end of the quarter's filing window, or all of them when none was: a
 * successor's come later (Walt Disney's second CIK), and so do some that give a ticker's old CUSIP
 * for the company that has it since.
 */
function filedInTime(schedules: readonly Schedule[], filedTo: string): readonly Schedule[] {
  const inTime = schedules.filter(({ filed }) => filed <= filedTo);
  return inTime.length > 0 ? inTime : schedules;
}

const aboutCompany = ({ cik }: NamedCompany, schedules: readonly Schedule[]) =>
  schedules.filter((schedule) => schedule.cik === cik);

/**
 * Whether two or more of `schedules` are about `company` under a name SEC's description gives the
 * security. That is what tells a second real issuer of a CUSIP from filings that mistype it.
 */
function sharesCusip(
  company: NamedCompany,
  { description }: FailsSecurity,
  schedules: readonly Schedule[],
): boolean {
  const about = aboutCompany(company, schedules);
  return (
    about.length >= 2 &&
    isDescribed([...company.names, ...about.map(({ name }) => name)], description)
  );
}

/** Whether the schedules name `company`: more often than any other in time, or as a second issuer. */
function isIssuer(
  company: NamedCompany,
  security: FailsSecurity,
  schedules: readonly Schedule[],
  filedTo: string,
): boolean {
  const [top] = subjectsOf(filedInTime(schedules, filedTo));
  return top?.cik === company.cik || sharesCusip(company, security, schedules);
}

/**
 * The company the schedules name most, when that is evidence enough to name one the input did not
 * resolve to: SEC's ticker file listed the ticker for it too, or two schedules are about it and
 * either two filers made them or SEC's description names it. One schedule alone can carry a
 * mistyped CUSIP, and its filer's amendments repeat it.
 */
function issuerNamed(
  { holders, security }: ListedTicker,
  schedules: readonly Schedule[],
): CusipIssuer | undefined {
  const [top] = subjectsOf(schedules);
  if (!top) return;
  const named =
    holders.some(({ cik }) => cik === top.cik) ||
    (top.schedules >= 2 && (top.filers >= 2 || isDescribed(top.names, security.description)));
  return named ? { cik: top.cik, name: top.name } : undefined;
}

/**
 * The company that had the row's ticker by SEC's ticker file and that SEC's description names. Of
 * two funds of one family, the one listed under it past the month.
 */
function describedHolder({ holders, security }: ListedTicker): TickerHolder | undefined {
  const described = holders.filter(({ names }) => isDescribed(names, security.description));
  return described.find(({ month }) => month > security.settled.slice(0, 7)) ?? described[0];
}

/** The company the input resolved to, with the name `schedules` give it. */
function companyHolder(company: NamedCompany, schedules: readonly Schedule[]): CusipHolder {
  const [filed] = subjectsOf(aboutCompany(company, schedules));
  return { kind: 'company', ...(filed && { filedAs: filed.name }) };
}

/** Whose security a typed ticker's row is. */
function holderOf(
  company: NamedCompany,
  row: ListedTicker,
  schedules: readonly Schedule[],
  filedTo: string,
): CusipHolder {
  const inTime = filedInTime(schedules, filedTo);
  if (isIssuer(company, row.security, inTime, filedTo)) return companyHolder(company, inTime);
  const filed = issuerNamed(row, inTime);
  if (filed) return { kind: 'filed', issuer: filed };
  const listed = describedHolder(row);
  if (listed) return { kind: 'listed', issuer: { cik: listed.cik, name: listed.title } };
  return describesOnly(company, row)
    ? { kind: 'company' }
    : { kind: 'unknown', holders: row.holders };
}

/** Why the company's own ticker's row is not its security, or `undefined` when it is. */
function rejectionOf(
  company: NamedCompany,
  row: ListedTicker,
  schedules: readonly Schedule[],
  filedTo: string,
): CusipMiss | undefined {
  const { security, ticker } = row;
  if (isIssuer(company, security, schedules, filedTo)) return;
  const issuer = issuerNamed(row, filedInTime(schedules, filedTo));
  if (issuer) return { reason: 'other_issuer', issuer, security, ticker };
  if (describesOnly(company, row)) return;
  const holder = describedHolder(row);
  return holder
    ? { reason: 'other_holder', holder, ticker }
    : { reason: 'other_security', security, ticker };
}
