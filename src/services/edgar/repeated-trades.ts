/**
 * @fileoverview Finds the Form 4 purchases and sales that several filings report. Related filers (a
 * fund, its general partner, and the director it appointed; an executive and a spouse) each file a
 * Form 4 for shares one of them traded, so a sum over filings counts one trade two or three times.
 * Every row left out claims that two filings are about the same shares, so a match needs the trade
 * to agree and the filings to tie it to one holder (`related`). When one of them counts another
 * fund's shares too, their holdings differ, and the tie has to be a fund that files on the trade
 * itself (`tied`). Some give the holder's initials alone or its name in a footnote on
 * another field, and such trades count again. A filer can also file its own Form 4 again to correct a
 * price (`replacedRows`).
 * @module services/edgar/repeated-trades
 */

/** What the rules read of a code P or S row of a Form 4. */
export interface TradeFacts {
  accession: string;
  code: 'P' | 'S';
  /** Filing date, YYYY-MM-DD. */
  filed: string;
  /** The row leaves who holds the shares to an exhibit (`pointsToExhibit`). */
  holderInExhibit?: boolean | undefined;
  /** Whoever the row's ownership text names as holding the shares (`holderNames`). */
  holders: readonly string[];
  /** Held indirectly: through a fund, a trust, or a relative. */
  indirect: boolean;
  issuerCik: string;
  /** How an indirect holding is held, as filed ("By Trust"). */
  nature?: string | undefined;
  /** Every reporting owner of the filing, CIKs in one spelling. */
  owners: ReadonlyArray<{ cik: string; name: string }>;
  price?: number | undefined;
  /** Always positive. */
  shares: number;
  /** Shares owned following the transaction, as reported. */
  sharesAfter?: number | undefined;
  title: string;
  /** Transaction date, YYYY-MM-DD. */
  traded: string;
}

/** A row left out because `counted`, on another filing, reports the same trade. `counted` is never left out itself. */
export interface RepeatedTrade<T> {
  counted: T;
  repeat: T;
}

/** Closing words that say only what kind of entity an organization is, matched without periods or case. */
const LEGAL_FORM =
  'LLC|L\\. ?L\\. ?C|LP|L\\. ?P|LLLP|LLP|Inc|Ltd|Limited|Corp|Corporation|Company|Co|GmbH|S\\.A|N\\.V';

/** What closes an organization's name. */
const ORGANIZATION = `${LEGAL_FORM}|Trust|Fund|Partnership|Partners|Foundation|Holdings|Sponsor|Estate`;

/** Up to eight capitalized words and an organization's closing word; bounded, so a scan stays linear. */
const ORGANIZATION_NAME = new RegExp(
  `\\b(?:\\(?[A-Z0-9][\\w&'’.-]{0,40}\\)?,? ){1,8}(?:${ORGANIZATION})\\b`,
  'g',
);

const CLOSING_WORDS = new RegExp(`(?:[ ,.]+(?:${ORGANIZATION})\\b\\.?)+$`, 'i');
const CLOSING_FORM = new RegExp(`(?:[ ,.]+(?:${LEGAL_FORM})\\b\\.?)+$`, 'i');

/** Words that open a sentence or an ownership description rather than a name. */
const LEAD_WORDS =
  /^(?:(?:the|by|via|held|through|see|represents|includes|consists|of|shares|a|an)[ :]+)+/i;

/** A bank or administrator that holds shares in trust for many unrelated people, from its name and what follows it. */
const PROFESSIONAL_TRUSTEE =
  /\btrusts\b|\btrustees?\b|\btrust,? (?:company|co|corp|management|services|n\.?a)\b/i;

/** Characters read past a name to tell a professional trustee: ` Management`, `, as trustee`. */
const TRUSTEE_LOOKAHEAD = 13;

/**
 * What a footnote says that lists the parties to an agreement to file jointly: two groups that
 * coordinate and each trade for themselves. A form "filed jointly by" its owners does name holders.
 */
const JOINT_FILING_AGREEMENT = /\bjoint filing\b[^.]{0,40}\bagreement\b/i;

/** One spelling of an organization's name: lowercase, without punctuation or its `closing` words. */
function bareName(name: string, closing = CLOSING_WORDS): string {
  // The leading space lets a name that is only a closing word ("By Trust") come out empty.
  return ` ${name.replace(LEAD_WORDS, '')}`
    .replace(closing, '')
    .replace(/[.,'’()]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * The organizations a row's ownership text names, each once and in one spelling: `texts` are its
 * nature of ownership and the footnotes cited on who holds the shares. Leaves out the issuer, which
 * every filing about it can name, professional trustees, which unrelated insiders share, and whoever
 * a footnote names on a joint filing agreement. An affiliate that shares the issuer's name keeps the
 * word that sets it apart: LandBridge Holdings LLC, at LandBridge Co LLC.
 */
export function holderNames(texts: Iterable<string>, issuerName: string): string[] {
  const issuer = bareName(issuerName);
  const issuerInFull = bareName(issuerName, CLOSING_FORM);
  const names = new Set<string>();
  for (const text of texts) {
    const line = text.replace(/\s+/g, ' ');
    if (JOINT_FILING_AGREEMENT.test(line)) continue;
    for (const match of line.matchAll(ORGANIZATION_NAME)) {
      const [name] = match;
      const bare = bareName(name);
      const context = line.slice(match.index, match.index + name.length + TRUSTEE_LOOKAHEAD);
      if (!bare || PROFESSIONAL_TRUSTEE.test(context)) continue;
      if (bare !== issuer) {
        names.add(bare);
        continue;
      }
      const inFull = bareName(name, CLOSING_FORM);
      if (inFull !== bare && inFull !== issuerInFull) names.add(inFull);
    }
  }
  return [...names].sort();
}

/** "See footnotes", "See Exhibit 99.1 for text of footnote (4).", and the ways filers misspell them. */
const POINTER =
  /^(?:please )?(?:see|notes are included on) (?:the )?(?:ex\b|exhibits?\b|foo\w{0,6}notes?\b|notes?\b|remarks?\b)[^,;]{0,50}$/i;

/**
 * Whether all a row's ownership `texts` say of who holds the shares is to read it in an exhibit. A
 * bare "See footnote" isn't enough: the footnote may name someone, on a field that isn't read.
 */
export function pointsToExhibit(texts: Iterable<string>): boolean {
  const stated = [...texts].map((text) => text.trim()).filter(Boolean);
  return (
    stated.every((text) => POINTER.test(text)) &&
    stated.some((text) => /\bex(?:hibits?)?\b/i.test(text))
  );
}

/** Who one filing's trades are about, from its owners and every purchase and sale it reports. */
interface FilingNames {
  /** Whether it reports a trade held directly, and one held through someone else. */
  direct: boolean;
  indirect: boolean;
  /** Organizations that own or hold, in one spelling. */
  organizations: ReadonlySet<string>;
  /** The reporting owners' CIKs. */
  owners: ReadonlySet<string>;
  surnames: readonly string[];
  /** The words of its people's names and of its rows' nature of ownership. */
  words: ReadonlySet<string>;
}

const isOrganization = (name: string) => CLOSING_WORDS.test(` ${name}`);
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(Boolean);

/**
 * The organizations among a filing's owners, in one spelling. In full too, as `holderNames` gives one
 * that shares the issuer's name. A name that runs on past its closing word isn't read as one ("BTR
 * 2012 GST Trust for Clara R. Williams"), which keeps a family's sibling trusts apart.
 */
const ownerOrganizations = ({ owners }: Pick<TradeFacts, 'owners'>) =>
  owners
    .filter(({ name }) => isOrganization(name))
    .flatMap(({ name }) => [bareName(name), bareName(name, CLOSING_FORM)]);

function filingNames(rows: readonly TradeFacts[]): FilingNames {
  const owners = rows[0]?.owners ?? [];
  const people = owners.flatMap(({ name }) => (isOrganization(name) ? [] : [wordsOf(name)]));
  return {
    direct: rows.some((row) => !row.indirect),
    indirect: rows.some((row) => row.indirect),
    organizations: new Set([
      ...ownerOrganizations({ owners }),
      ...rows.flatMap((row) => row.holders),
    ]),
    owners: new Set(owners.map((owner) => owner.cik)),
    // EDGAR lists a person surname first.
    surnames: people.flatMap(([surname]) => surname ?? []),
    words: new Set([...people.flat(), ...rows.flatMap((row) => wordsOf(row.nature ?? ''))]),
  };
}

/** Rows of one filing at one date, code, and price: all of them, or a single one. */
interface FilingSide<T> {
  after: number | undefined;
  /** The shares of them held directly. */
  direct: number;
  names: FilingNames;
  rows: T[];
  shares: number;
}

/** Sums rows of one filing; `after` stays absent when a row states no holding. */
function filingSide<T extends TradeFacts>(rows: T[], names: FilingNames): FilingSide<T> {
  let after: number | undefined = 0;
  let direct = 0;
  let shares = 0;
  for (const row of rows) {
    shares += row.shares;
    if (!row.indirect) direct += row.shares;
    after =
      after === undefined || row.sharesAfter === undefined ? undefined : after + row.sharesAfter;
  }
  return { rows, names, shares, after, direct };
}

/**
 * Whether `side` reports as a spouse's the shares `spouse` reports as its own. An insider married to
 * another reports the other's shares too, so when `side` has shares of its own, `spouse` must report
 * some held by someone else. Otherwise the two only bought or sold as many.
 */
const heldBySpouse = (side: FilingSide<TradeFacts>, spouse: FilingSide<TradeFacts>) =>
  spouse.direct > 0 &&
  (!side.names.direct || spouse.names.indirect) &&
  side.rows.some((row) => /\b(?:spouse|wife|husband)\b/i.test(row.nature ?? ''));

/** Whether all of `side` is held through someone it leaves to an exhibit to name. */
const leavesHolderOut = ({ rows }: FilingSide<TradeFacts>) =>
  rows.every((row) => row.indirect && row.holderInExhibit);

/** The holding a row is about, as named. */
const holding = (row: TradeFacts) => [(row.nature ?? '').trim().toLowerCase(), row.holders];

/** The holdings a filing's rows are about, in one order. */
const holdings = ({ rows }: FilingSide<TradeFacts>) => JSON.stringify(rows.map(holding).sort());

/**
 * Whether two filings can be about the same shares.
 *
 * - The same owners filing twice: only when both name the same holdings. A Form 4 holds 30 rows, so
 *   someone selling through many trusts files several, with rows alike for each trust.
 * - Owners partly in common: yes. A group too large for one Form 4 files the same rows on several.
 * - No owner in common: only when one of them reports a holding through someone else, and the two name
 *   one organization, one family, or a spouse. Directors who take equal allotments, and founders whose
 *   trusts sell under twin plans, file rows as alike as a fund and its director do. Two who each
 *   hold shares directly match only when each reports the other's. Two who both hold through someone
 *   else and both leave the name to an exhibit match too: a fund's long footnotes go there, on its own
 *   filing and on each of its directors'.
 */
function related(a: FilingSide<TradeFacts>, b: FilingSide<TradeFacts>): boolean {
  const [x, y] = [a.names, b.names];
  const shared = x.owners.intersection(y.owners).size;
  if (shared === x.owners.size && shared === y.owners.size) return holdings(a) === holdings(b);
  if (shared > 0) return true;
  // What one holds directly, the other can only report as held by someone else.
  if (a.direct > 0 && b.direct > 0 && !sameShares(a.direct, b.shares - b.direct)) return false;
  return (
    !x.organizations.isDisjointFrom(y.organizations) ||
    x.surnames.some((surname) => y.words.has(surname)) ||
    y.surnames.some((surname) => x.words.has(surname)) ||
    heldBySpouse(a, b) ||
    heldBySpouse(b, a) ||
    (leavesHolderOut(a) && leavesHolderOut(b))
  );
}

/**
 * Which people count as one: whoever `together` names in one group, through any chain of groups.
 * The function returned gives every id of a group the same id, and any other id itself.
 */
export function joinPeople(together: Iterable<readonly string[]>): (id: string) => string {
  const leaders = new Map<string, string>();
  const leaderOf = (id: string): string => {
    let leader = id;
    for (let next = leaders.get(leader); next !== undefined; next = leaders.get(leader))
      leader = next;
    if (leader !== id) leaders.set(id, leader);
    return leader;
  };
  for (const [first, ...rest] of together) {
    if (first === undefined) continue;
    for (const id of rest) {
      const [a, b] = [leaderOf(first), leaderOf(id)];
      if (a !== b) leaders.set(b, a);
    }
  }
  return leaderOf;
}

/** Whether two sums of share counts are equal, SEC's data sets rounding each count to 0.01. */
export const sameShares = (a: number, b: number) => Math.abs(a - b) < 0.015;

/** What two rows of one issuer, code, date, and price have in common when they report one trade. */
const tradeKey = ({ shares, sharesAfter, title }: TradeFacts) =>
  JSON.stringify([title, shares, sharesAfter ?? null]);

/** Everything about a trade that a filing with another price for it still says. */
const tradeButPrice = (row: TradeFacts) =>
  JSON.stringify([
    [row.issuerCik, row.code, row.traded, row.title, row.shares, row.sharesAfter],
    holding(row),
    row.owners.map((owner) => owner.cik).sort(),
  ]);

/**
 * The rows a later filing replaces with another price. Some filers correct a price (0, or that of a
 * depositary share) on a new Form 4 and not on a 4/A. The same owners can't reach the same holding
 * twice in a day by the same count, so such rows are one trade, at the price filed last. That needs
 * shares owned after to tell a filer's trades apart, which it doesn't where one filing gives the
 * same figure for lots at several prices or of several sizes, such as the day's final holding.
 */
function replacedRows<T extends TradeFacts>(
  rows: readonly T[],
  filings: ReadonlyMap<string, readonly T[]>,
): RepeatedTrade<T>[] {
  const trades = Map.groupBy(
    rows.filter((row) => row.sharesAfter !== undefined),
    tradeButPrice,
  );
  return [...trades.values()].flatMap((reports) => {
    if (new Set(reports.map((row) => row.price)).size < 2) return [];
    const prices = new Map<string, number | undefined>();
    for (const { accession, price } of reports) {
      if (prices.has(accession) && prices.get(accession) !== price) return [];
      prices.set(accession, price);
    }
    const ambiguous = reports.some((row) =>
      filings
        .get(row.accession)
        ?.some(
          (other) =>
            other.sharesAfter === row.sharesAfter &&
            other.shares !== row.shares &&
            other.title === row.title &&
            other.traded === row.traded,
        ),
    );
    if (ambiguous) return [];
    // One filer agent numbers a day's filings in order.
    const last = reports.reduce((a, b) =>
      (a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession)) < 0 ? b : a,
    );
    return reports
      .filter((row) => row.accession !== last.accession)
      .map((repeat) => ({ counted: last, repeat }));
  });
}

/** What two rows of one issuer have in common when they may report one trade with different holdings. */
const tradeButHolding = (row: TradeFacts) =>
  JSON.stringify([
    [row.issuerCik, row.code, row.traded, row.price ?? null],
    [row.title, row.shares],
  ]);

/** "Institutional Class Shares" and "Class of Beneficial Interest" state no class code. */
const DESIGNATIONS = [
  /\bclass\s+"?(?!shar(?:es?)?\b|of\b|units?\b)([a-z0-9]+(?:-[a-z0-9]+)*)\b/i,
  /\bseries\s+"?([a-z0-9]+(?:-[a-z0-9]+)*)\b/i,
];

/** A missing designation is common, but two explicit and different ones identify different stock. */
function conflictingTitles(a: string, b: string): boolean {
  if (a === b) return false;
  const common = /\bcommon\b/i;
  const preferred = /\bpref(?:erred)?\b/i;
  if ((common.test(a) && preferred.test(b)) || (common.test(b) && preferred.test(a))) return true;
  return DESIGNATIONS.some((pattern) => {
    const x = pattern.exec(a)?.[1]?.toLowerCase();
    const y = pattern.exec(b)?.[1]?.toLowerCase();
    return x !== undefined && y !== undefined && x !== y;
  });
}

/** One report of a trade, with what ties it to another's. */
interface TradeReport<T> {
  /** The organizations it names that file on the trade themselves. */
  filers: ReadonlySet<string>;
  /** The reporting owners' CIKs. */
  owners: ReadonlySet<string>;
  row: T;
}

/** The organizations among the owners of the filing a row is on (`ownerOrganizations`). */
type OrganizationsOf = (row: TradeFacts) => readonly string[];

/** Reads `rows` as reports of a trade that the organizations `filers` file on. */
const tradeReports = <T extends TradeFacts>(
  rows: readonly T[],
  filers: ReadonlySet<string>,
  organizationsOf: OrganizationsOf,
): TradeReport<T>[] =>
  rows.map((row) => ({
    filers: filers.intersection(new Set([...row.holders, ...organizationsOf(row)])),
    owners: new Set(row.owners.map(({ cik }) => cik)),
    row,
  }));

type Reports = readonly TradeReport<TradeFacts>[];

/** Whether a report of one trade names the same filer as one of another, either on a holding of someone else's, with no owner in common. */
const tied = (one: Reports, other: Reports) =>
  one.some((a) =>
    other.some(
      (b) =>
        (a.row.indirect || b.row.indirect) &&
        !a.filers.isDisjointFrom(b.filers) &&
        a.owners.isDisjointFrom(b.owners),
    ),
  );

/** Whether reports can't all be of one trade: two are rows of one filing, or give one owner two holdings. */
const separate = (one: Reports, other: Reports) =>
  one.some((a) =>
    other.some(
      (b) =>
        a.row.accession === b.row.accession ||
        (a.row.sharesAfter !== b.row.sharesAfter && !a.owners.isDisjointFrom(b.owners)),
    ),
  );

/**
 * Joins trades that are one but for the holding their reports give, because one filer counts another
 * fund's shares too. `trades` are alike in all else, each with its reports, in the order they count.
 * `filers` are the organizations that file on the trade themselves.
 *
 * Two are one trade when their reports are `tied`. A name in common isn't enough: insiders can each
 * sell equal lots out of one voting trust or partnership, which then files nothing. Two that only a
 * third ties together are one trade too, unless they are `separate`: a fund can sell two equal lots of
 * which a director reports one.
 */
function joinOtherHoldings<T extends TradeFacts>(
  trades: Iterable<readonly T[]>,
  filers: ReadonlySet<string>,
  organizationsOf: OrganizationsOf,
): T[][] {
  const joined: TradeReport<T>[][] = [];
  for (const rows of trades) {
    const trade = tradeReports(rows, filers, organizationsOf);
    const parts = [trade];
    for (const other of joined) {
      if (tied(trade, other) && !parts.some((part) => separate(part, other))) parts.push(other);
    }
    const [, first, ...others] = parts;
    if (!first) {
      joined.push(trade);
      continue;
    }
    // Into the first of them, whose first row counts.
    first.push(...others.flat(), ...trade);
    for (const other of others) joined.splice(joined.indexOf(other), 1);
  }
  return joined.map((trade) => trade.map(({ row }) => row));
}

/**
 * A matched subtotal can corroborate an indirect report with a different closing balance.
 * Require both sums to agree with all the lots naming those holders on one filing. At least
 * two holders must themselves file on the lots. Never choose a subset to make a sum fit.
 */
function matchSubtotals<T extends TradeFacts>(
  sides: readonly FilingSide<T>[],
  reportsByPart: Map<T, T[]>,
  repeated: Map<T, T>,
  countedRow: (row: T) => T,
  organizationsOf: OrganizationsOf,
  eligible: ReadonlySet<T> | undefined,
): void {
  for (const [part, reports] of reportsByPart) {
    if (reports.length < 2) continue;
    for (const subtotal of reports) {
      if (
        !subtotal.indirect ||
        subtotal.shares === part.shares ||
        subtotal.holders.length < 2 ||
        subtotal.sharesAfter === undefined
      )
        continue;
      const holders = new Set(subtotal.holders);
      const copies = [...reportsByPart.keys()].filter(
        (row) =>
          row.indirect &&
          row.shares === subtotal.shares &&
          row.title === subtotal.title &&
          row.holders.length === holders.size &&
          row.holders.every((name) => holders.has(name)),
      );
      if (!copies.length) continue;
      for (const side of sides) {
        if (side.rows.length < 2) continue;
        const named = new Set<string>();
        const lots = side.rows.filter((lot) => {
          if (lot.title !== subtotal.title) return false;
          const filings = reportsByPart.get(countedRow(lot));
          const filers = filings
            ?.filter((row) => row.shares === lot.shares)
            .flatMap(organizationsOf);
          const common = lot.holders.filter((name) => holders.has(name) && filers?.includes(name));
          for (const name of common) named.add(name);
          return common.length > 0;
        });
        if (lots.length < 2 || named.size < 2) continue;
        const { shares, after } = filingSide(lots, side.names);
        if (
          after === undefined ||
          !sameShares(shares, subtotal.shares) ||
          !sameShares(after, subtotal.sharesAfter)
        )
          continue;
        const counts = lots.map(countedRow);
        if (
          new Set(counts).size !== lots.length ||
          counts.some((row) => eligible && !eligible.has(row))
        )
          continue;
        const evidence = tradeReports([subtotal, ...lots], named, organizationsOf);
        const target = counts[0] as T;
        for (const copy of copies) {
          const group = reportsByPart.get(copy);
          if (!group || counts.includes(copy)) continue;
          const candidate = tradeReports(group, named, organizationsOf);
          if (separate(candidate, evidence)) continue;
          repeated.set(copy, target);
          evidence.push(...candidate);
          reportsByPart.get(target)?.push(...group);
          reportsByPart.delete(copy);
        }
        break;
      }
    }
  }
}

/**
 * Leaves out trades other filings also report, so each counts once. Rows of two `related` filings
 * are one trade when they agree on issuer, code, date, title, shares, price, and shares owned after.
 * A filer may also report the group's total in one row where another lists each fund, so a whole
 * filing repeats a related one when both sums match at one date, code, and price: shares, and shares
 * owned after. The sums run first and the filing with more rows stays. Reports that differ in the
 * shares owned after come last, with the same two shapes and a closer tie (`tied`): rows alike in all
 * else, then a row that gives another filing's total. A row stating no holding repeats none.
 *
 * `reports` includes filings the screen excludes. A report can connect two eligible filings,
 * but neither the counted row nor a repeat in the result can be an excluded report.
 *
 * Rows filed again with another price go first (`replacedRows`).
 */
export function dropRepeatedTrades<T extends TradeFacts>(
  rows: readonly T[],
  reports: readonly T[] = rows,
): { kept: T[]; repeats: RepeatedTrade<T>[] } {
  /** The row each row left out repeats, which a later rule can leave out in turn. */
  const repeated = new Map<T, T>();
  const countedRow = (row: T): T => {
    const counted = repeated.get(row);
    return counted ? countedRow(counted) : row;
  };
  const filings = Map.groupBy(reports, (row) => row.accession);
  for (const { counted, repeat } of replacedRows(rows, filings)) repeated.set(repeat, counted);

  const names = new Map<string, FilingNames>();
  const namesFor = (accession: string) => {
    const known = names.get(accession) ?? filingNames(filings.get(accession) ?? []);
    names.set(accession, known);
    return known;
  };
  const organizations = new Map<string, readonly string[]>();
  const organizationsOf: OrganizationsOf = (row) => {
    const known = organizations.get(row.accession) ?? ownerOrganizations(row);
    organizations.set(row.accession, known);
    return known;
  };
  const byOrganizations = Map.groupBy(
    reports.filter((row) => organizationsOf(row).length > 0),
    tradeButHolding,
  );
  const momentOf = (row: T) =>
    JSON.stringify([row.issuerCik, row.code, row.traded, row.price ?? null]);
  const moments = Map.groupBy(
    rows.filter((row) => !repeated.has(row)),
    momentOf,
  );
  const eligible = reports.length === rows.length ? undefined : new Set(rows);
  if (eligible) {
    /**
     * Eligible rows go first even if the fund filed earlier. A single eligible filing has
     * nothing to match, and its own rows must never be joined through an excluded filing.
     */
    for (const [key, moment] of moments) {
      if (moment.every((row) => row.accession === moment[0]?.accession)) moments.delete(key);
    }
    for (const report of reports) {
      if (!eligible.has(report)) moments.get(momentOf(report))?.push(report);
    }
  }
  const canCount = (side: FilingSide<T>) => !eligible || eligible.has(side.rows[0] as T);
  for (const moment of moments.values()) {
    if (moment.length < 2) continue;
    const byFiling = Map.groupBy(moment, (row) => row.accession);
    if (byFiling.size < 2) continue;
    const sides = [...byFiling].map(([accession, filed]) => filingSide(filed, namesFor(accession)));
    // Array.sort is stable, so filings with as many rows stay in the order given.
    sides.sort((a, b) => b.rows.length - a.rows.length);

    const whole: FilingSide<T>[] = [];
    const bridges: { detail: T[]; summary: T[] }[] = [];
    for (const side of sides) {
      const { after, shares } = side;
      const eligibleSide = canCount(side);
      const twin =
        after !== undefined &&
        whole.find((kept) => {
          if (
            kept.after === undefined ||
            !sameShares(kept.shares, shares) ||
            !sameShares(kept.after, after) ||
            side.rows.some((row) =>
              kept.rows.some((part) => conflictingTitles(row.title, part.title)),
            ) ||
            !related(kept, side)
          )
            return false;
          // An indirect copy of a direct breakdown cannot make a second direct trade its total.
          if (
            side.direct === shares &&
            kept.rows.length > side.rows.length &&
            sides.some(
              (candidate) =>
                candidate.direct === candidate.shares &&
                candidate.rows.length === kept.rows.length &&
                candidate.after !== undefined &&
                sameShares(candidate.after, after) &&
                sameShares(candidate.shares, shares) &&
                related(candidate, kept),
            )
          )
            return false;
          /**
           * An excluded breakdown can explain a director's summary only if eligible
           * reports account for every part. The row matches below establish that.
           */
          if (eligibleSide && !canCount(kept)) {
            bridges.push({ detail: kept.rows, summary: side.rows });
            return false;
          }
          return true;
        });
      if (twin) {
        // Each beside the row it equals, and a total beside the first of the rows it adds up.
        const left = [...twin.rows];
        for (const row of side.rows) {
          const equal = left.findIndex((kept) => tradeButHolding(kept) === tradeButHolding(row));
          repeated.set(row, (equal === -1 ? twin.rows[0] : left.splice(equal, 1)[0]) as T);
        }
      } else whole.push(side);
    }

    /**
     * A longer filing can explain a shorter one's total. For individual lots, however,
     * even the longest excluded filing must not take priority over a director's report.
     */
    if (eligible) {
      const eligibleFirst = (a: FilingSide<T>, b: FilingSide<T>) =>
        Number(canCount(b)) - Number(canCount(a));
      whole.sort(eligibleFirst);
      sides.sort(eligibleFirst);
    }
    const counted = new Map<string, FilingSide<T>[]>();
    for (const { rows: filed, names: filer } of whole) {
      // A filing's own rows never repeat each other, and each of them repeats one row at most.
      const own: [string, FilingSide<T>][] = [];
      const taken = new Set<FilingSide<T>>();
      for (const row of filed) {
        const side = filingSide([row], filer);
        const key = tradeKey(row);
        const twin =
          row.sharesAfter !== undefined &&
          counted.get(key)?.find((kept) => !taken.has(kept) && related(kept, side));
        if (twin) {
          taken.add(twin);
          repeated.set(row, twin.rows[0] as T);
        } else own.push([key, side]);
      }
      for (const [key, side] of own) counted.set(key, [...(counted.get(key) ?? []), side]);
    }

    const stated = sides.flatMap((side) =>
      side.rows.filter((row) => row.sharesAfter !== undefined),
    );
    /** Each trade of `alike` that still counts, the row that counts first among its reports. */
    const tradesOf = (alike: readonly T[]) =>
      [...Map.groupBy(alike, countedRow)].flatMap(([counts, ofTrade]) => {
        // A total points at a part of a different size. Only join like-sized reports.
        if (ofTrade[0] === counts) return [ofTrade];
        if (!ofTrade.includes(counts)) return [];
        return [[counts, ...ofTrade.filter((row) => row !== counts)]];
      });
    // Rows alike but for the holding.
    for (const [key, alike] of Map.groupBy(stated, tradeButHolding)) {
      const filers = new Set(byOrganizations.get(key)?.flatMap(organizationsOf));
      if (filers.size === 0) continue;
      for (const [counts, ...others] of joinOtherHoldings(
        tradesOf(alike),
        filers,
        organizationsOf,
      )) {
        for (const row of others) if (!repeated.has(row)) repeated.set(row, counts as T);
      }
    }
    for (const { detail, summary } of bridges) {
      const counts = detail.map(countedRow);
      if (!counts.every((row) => eligible?.has(row))) continue;
      const target = counts.find((row) => !summary.includes(row));
      if (!target) continue;
      for (const row of summary) {
        if (!counts.includes(row) && !repeated.has(row)) repeated.set(row, target);
      }
    }
    /**
     * A fund can be the repeat of a partner's breakdown. Retain the evidence of every
     * report of each part, including totals already assigned to these parts.
     */
    if (!sides.some((side) => side.rows.length > 1)) continue;
    const reportsByPart = Map.groupBy(stated, countedRow);
    matchSubtotals(sides, reportsByPart, repeated, countedRow, organizationsOf, eligible);
    for (const { after, rows: listed, shares } of sides) {
      if (after === undefined || listed.length < 2) continue;
      const filers = new Set(listed.flatMap(organizationsOf));
      if (filers.size === 0) continue;
      const counts = listed.map(countedRow);
      if (
        (eligible && counts.some((row) => !eligible.has(row))) ||
        new Set(counts).size !== listed.length ||
        listed.some((row, i) => tradeButHolding(row) !== tradeButHolding(counts[i] as T))
      )
        continue;
      const parts = tradeReports(
        counts.flatMap((row) => reportsByPart.get(row) ?? []),
        filers,
        organizationsOf,
      );
      for (const ofTotal of tradesOf(stated.filter((row) => sameShares(row.shares, shares)))) {
        const total = tradeReports(ofTotal, filers, organizationsOf);
        if (total.some(({ row }) => !row.indirect) && parts.some(({ row }) => !row.indirect))
          continue;
        if (ofTotal.some((row) => listed.some((part) => conflictingTitles(row.title, part.title))))
          continue;
        if (tied(total, parts) && !separate(total, parts)) {
          const first = counts[0] as T;
          repeated.set(ofTotal[0] as T, first);
          parts.push(...total);
          reportsByPart.get(first)?.push(...ofTotal);
        }
      }
    }
  }
  return {
    kept: rows.filter((row) => !repeated.has(row)),
    repeats: rows.flatMap((repeat) =>
      repeated.has(repeat) ? { counted: countedRow(repeat), repeat } : [],
    ),
  };
}
