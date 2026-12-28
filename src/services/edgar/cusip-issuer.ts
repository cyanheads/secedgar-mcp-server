/**
 * @fileoverview Which company a CUSIP read from SEC's fails-to-deliver files is (#354, #356,
 * #357). A SCHEDULE 13D or 13G states the CUSIP on its cover and is filed about the security's
 * issuer, so the filings EDGAR full-text search finds for the CUSIP name the company. Where they
 * don't settle it (few funds, notes, and small banks have any), SEC's description does. EDGAR's
 * name for a foreign company is often a translation, and its schedules can be filed under an older
 * registrant of it, so the company's listing since then is read where both miss it (#362). What
 * none of them names stays unnamed.
 * @module services/edgar/cusip-issuer
 */

import { cleanDisplayName } from './edgar-api-service.js';
import {
  type FailsMonth,
  type FailsSecurity,
  failsSymbol,
  fileReadFailed,
} from './fails-to-deliver.js';
import {
  describesOnly,
  isAnothersFund,
  isDescribed,
  isOpenedByAnother,
  type ListedCusips,
  type ListedTicker,
  type NamedCompany,
  type NoRow,
  type OtherSecurity,
  sameIssuerNumber,
  type TickerHolder,
} from './issuer-cusip.js';
import type { CikMatch, EftsHit } from './types.js';

/** The forms searched: EDGAR renamed the schedules in December 2024, and files amendments under each. */
export const OWNERSHIP_SCHEDULES = ['SC 13D', 'SC 13G', 'SCHEDULE 13D', 'SCHEDULE 13G'];

/** What SEC is asked about a CUSIP and its company. A read is `undefined` when it got no answer. */
export interface IssuerReads {
  /**
   * The newest fails-to-deliver files for a later month than the one looked up that `settles`
   * accepts, else a failing month, else the newest of any; `null` when no later month is out yet;
   * `undefined` when the read failed or timed out.
   */
  laterFails(settles: (fails: FailsMonth) => boolean): Promise<FailsMonth | null | undefined>;
  /** Whether SEC's current ticker files list `cik` (#366). */
  listed(cik: string): Promise<boolean>;
  /** Every company SEC's ticker file lists. */
  registrants(): Promise<readonly CikMatch[]>;
  /** Whether a company had registered a security or filed a periodic report by the quarter's end. */
  reported(cik: string): Promise<boolean | undefined>;
  /** The schedules on a CUSIP. */
  schedules(cusip: string): Promise<readonly EftsHit[] | undefined>;
}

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

/** A ticker and its security in the month. */
export interface Row {
  readonly security: FailsSecurity;
  readonly ticker: string;
}

/** Why the company's listing since could not confirm or rule out a CUSIP (#365). */
export type UncomparedReason =
  /** A later fails-to-deliver file could not be read or timed out. */
  | 'file_failed'
  /** Every later fails-to-deliver file read was whole and listed no fails for the ticker(s). */
  | 'no_later_fails'
  /** SEC has not posted fails-to-deliver files for any month after the quarter yet. */
  | 'not_out'
  /** The newest later month is only half posted and no later file read lists the ticker(s). */
  | 'half_posted'
  /** The search for the company's registrations and periodic reports failed. */
  | 'reports_unread';

/** A row the company's listing since might have settled, and why the check left it open (#365). */
export interface UncomparedRow extends Row {
  readonly reason: UncomparedReason;
  /** The company's current fails-to-deliver symbol(s) checked in later months. */
  readonly speaking: readonly string[];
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
  /** The row the company's listing since might have settled, and why it stayed open (#365). */
  readonly uncompared?: UncomparedRow;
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
 * - a row neither the schedules nor SEC's description gives the company is still its own when it
 *   has the listing to this day (#362)
 */
export async function findIssuerCusip(
  { company, current, earlier, others, own, typed }: ListedCusips,
  filedTo: string,
  read: IssuerReads,
): Promise<CusipLookup> {
  let unchecked = false;
  let uncompared: UncomparedRow | undefined;
  const hitsByCusip = new Map<string, Promise<readonly EftsHit[] | undefined>>();
  const readCusip = (cusip: string): Promise<readonly EftsHit[] | undefined> => {
    let pending = hitsByCusip.get(cusip);
    if (!pending) {
      pending = read.schedules(cusip);
      hitsByCusip.set(cusip, pending);
    }
    return pending;
  };
  const schedulesOn = async ({ security }: ListedTicker): Promise<Schedule[]> => {
    const hits = await readCusip(security.cusip);
    if (hits === undefined) unchecked = true;
    return toSchedules(hits ?? [], security.description);
  };
  /**
   * Whether the company has `row`'s listing still: a ticker of its own has the same issuer number
   * in a later month, and it was a registrant already, which a successor that takes the listing
   * over is not until then (Navigator Gas and `NVGS`). The schedules' word is then for an older
   * registrant of the company's. Never asked where another company is on record for the ticker or
   * named by SEC's description, or of a fund's registrant, since funds move between trusts.
   */
  const hasListingStill = async ({ holders, security, ticker }: ListedTicker): Promise<boolean> => {
    if (holders.length > 0 || company.names.length === 0 || current.length === 0) return false;
    if (isAnothersFund(company, security)) return false;
    if (isOpenedByAnother(company, security, await read.registrants())) return false;
    const isListed = ({ securities }: FailsMonth) =>
      current.some((symbol) => {
        const now = securities.get(symbol);
        return now !== undefined && sameIssuerNumber(now, security);
      });
    // Without its own row in a month, the ticker had no fails or its half is not out: that says
    // nothing. A former ticker has none, so any the company has now speaks for it.
    const itsSymbol = failsSymbol(ticker);
    const speaking = itsSymbol !== undefined && current.includes(itsSymbol) ? [itsSymbol] : current;
    const settles = (fails: FailsMonth) =>
      isListed(fails) || speaking.some((symbol) => fails.securities.has(symbol));
    const later = await read.laterFails(settles);
    const listed = later != null && isListed(later);
    // Only a row for the speaking ticker(s) under another issuer number proves the listing moved;
    // absence from whole fails-to-deliver files means zero fails were reported, not delisting (#365).
    if (!listed && later != null && settles(later)) {
      return false;
    }
    const settled = listed ? await read.reported(company.cik) : undefined;
    if (settled === undefined) {
      uncompared = { reason: uncomparedReason(listed, later), security, speaking, ticker };
    }
    // The schedules could not have overruled it.
    if (settled) unchecked = false;
    return settled ?? false;
  };
  /** The issuer's other securities: those described as its own, or numbered as `confirmed` is. */
  const othersBeside = (confirmed?: FailsSecurity): OtherSecurity[] =>
    others
      .filter(
        (row) =>
          describesOnly(company, row) ||
          (confirmed !== undefined && sameIssuerNumber(row.security, confirmed)),
      )
      .map(({ security, ticker }) => ({ cusip: security.cusip, ticker }));

  if (typed) {
    const { security, ticker } = typed;
    const schedules = await schedulesOn(typed);
    let holder = holderOf(company, typed, schedules, filedTo);
    // A later listing only overrules schedules on an older unlisted registrant, never another
    // company that is itself currently listed in SEC's ticker files (#366).
    if (
      holder.kind !== 'company' &&
      !(holder.kind === 'filed' && (await read.listed(holder.issuer.cik))) &&
      (await hasListingStill(typed))
    ) {
      holder = companyHolder(company, schedules);
    }
    return {
      kind: 'mapped',
      earlier: false,
      holder,
      others: othersBeside(),
      security,
      ticker,
      unchecked,
      ...(uncompared && { uncompared }),
    };
  }

  let miss: CusipMiss;
  if ('reason' in own) miss = own;
  else {
    const schedules = await schedulesOn(own);
    const rejected = rejectionOf(company, own, schedules, filedTo);
    if (
      !rejected ||
      (!(rejected.reason === 'other_issuer' && (await read.listed(rejected.issuer.cik))) &&
        (await hasListingStill(own)))
    ) {
      const { security, ticker } = own;
      return {
        kind: 'mapped',
        earlier: false,
        holder: companyHolder(company, schedules),
        others: othersBeside(security),
        security,
        ticker,
        unchecked,
      };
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
    return {
      kind: 'mapped',
      earlier: true,
      holder: companyHolder(company, confirmed.schedules),
      others: othersBeside(security),
      security,
      ticker,
      unchecked,
      ...(uncompared && { uncompared }),
    };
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
  return {
    kind: 'unmapped',
    miss,
    others: othersBeside(),
    unchecked,
    ...(uncompared && { uncompared }),
  };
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

/** Why a later-listing check left the CUSIP open (#365). */
function uncomparedReason(listed: boolean, later: FailsMonth | null | undefined): UncomparedReason {
  if (listed) return 'reports_unread';
  if (later === undefined) return 'file_failed';
  if (later === null) return 'not_out';
  if (later.files.some(fileReadFailed)) return 'file_failed';
  if (!later.files.includes('read')) return 'not_out';
  return later.files.every((state) => state === 'read') ? 'no_later_fails' : 'half_posted';
}
