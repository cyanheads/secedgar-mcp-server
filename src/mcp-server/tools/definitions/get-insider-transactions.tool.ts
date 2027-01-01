/**
 * @fileoverview Fetch Form 4 insider transactions (purchases, sales, awards, exercises)
 * for a company by parsing ownership XML from SEC EDGAR.
 * @module mcp-server/tools/definitions/get-insider-transactions
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { ambiguousMatches } from '@/mcp-server/tools/ambiguous-matches.js';
import { blockquote } from '@/mcp-server/tools/blockquote.js';
import { addDays } from '@/mcp-server/tools/calendar-quarter.js';
import { datasetSchema } from '@/mcp-server/tools/dataset-schema.js';
import {
  checkFilingDates,
  describeWindow,
  filingDateField,
} from '@/mcp-server/tools/filing-dates.js';
import { fixedPoint } from '@/mcp-server/tools/fixed-point.js';
import { formatUsd, groupedDigits } from '@/mcp-server/tools/format-usd.js';
import {
  type LimitClampOptions,
  limitClamp,
  withLimitClamps,
} from '@/mcp-server/tools/limit-clamp.js';
import {
  type FilerCandidates,
  readFilerFeed,
  resolveFiler,
} from '@/mcp-server/tools/resolve-filer.js';
import { resolvedAsField } from '@/mcp-server/tools/resolved-as.js';
import {
  EFTS_DEGRADED_ERROR,
  SEC_UPSTREAM_ERRORS,
} from '@/mcp-server/tools/sec-upstream-errors.js';
import {
  dataframeGuidance,
  getCanvasBridge,
  toDatasetField,
} from '@/services/canvas-bridge/canvas-bridge.js';
import { CallScope } from '@/services/edgar/call-scope.js';
import { getEdgarApiService } from '@/services/edgar/edgar-api-service.js';
import { filerName } from '@/services/edgar/filer-name.js';
import { AND } from '@/services/edgar/fiscal-periods.js';
import {
  type Form4Amendments,
  pairAmendments,
  type ScannedForm4,
} from '@/services/edgar/form4-amendments.js';
import { nonUsListingNote } from '@/services/edgar/listing-codes.js';
import { openMarketByMonth, personOf } from '@/services/edgar/open-market-trades.js';
import { ownerRelationship } from '@/services/edgar/owner-relationship.js';
import {
  type DerivativeTerms,
  type FootnoteRef,
  type InsiderTransaction,
  parseForm4Xml,
} from '@/services/edgar/ownership-parser.js';
import type { RepeatedTrade } from '@/services/edgar/repeated-trades.js';
import { sameCik } from '@/services/edgar/same-cik.js';
import { SubmissionsArchiveWalk } from '@/services/edgar/submissions-archive.js';
import type { FilingsRecent } from '@/services/edgar/types.js';

/** The one SEC transaction code each `transaction_type` filter keeps. */
const FILTER_CODES = { purchase: 'P', sale: 'S' } as const;

/**
 * When a canvas is available, scan at least this many recent Form 4 filings —
 * as many as the submissions window offers (one rate-limited fetch each) — so
 * the dataframe holds a useful aggregation window even when the inline `limit`
 * is small (#63). Without a canvas, scanning stops at the end of the filing date
 * on which the inline limit is met.
 */
const INSIDER_CANVAS_FILING_SCAN = 40;

/** Most Form 4 filings one call parses — one rate-limited document request each. */
const INSIDER_FILING_SCAN_CAP = 100;

/** Form 4 filings a call reaches for per transaction asked, for multi-transaction filings and filter losses. */
const FILINGS_PER_TRANSACTION = 5;

/** Transactions the inline list holds at most; `limit` clamps here (#197). */
const INLINE_TRANSACTION_CAP = 100;

/** Structured Form 4 XML became mandatory for filings on and after this date. */
const STRUCTURED_FORM4_START = '2003-06-30';

/** Form 4 metadata the scan needs, from the recent Form 4 list or a submissions block. */
interface Form4Filing {
  accessionNumber: string;
  /** The file number the feed lists the row under; empty when it lists none. */
  fileNumber: string;
  filingDate: string;
  /** EDGAR's form type for the filing: an original Form 4, or a 4/A amending one (#267). */
  form: '4' | '4/A';
  primaryDocument: string;
}

/** Ownership forms, whose rows in a reporting owner's feed carry the issuer's file number. */
const OWNERSHIP_FORMS = new Set(['3', '3/A', '4', '4/A', '5', '5/A']);

/**
 * The Form 4 / 4/A rows of a submissions block filed inside the window, in block order
 * (newest first), and the file numbers the block shows to be the filer's own. Only rows
 * whose primary document is ownership XML — EDGAR's structured Form 4 began in mid-2003,
 * and an earlier HTML or text filing has nothing this tool can parse, so fetching it
 * would spend a request on an empty result.
 *
 * EDGAR lists a Form 4 in each reporting owner's feed under the issuer's file number. In
 * the issuer's own feed it lists one under none, unless the issuer is also a reporting
 * owner of it — CTT Pharmaceutical is on its CEO's Form 4s — and then under the issuer's
 * own number. The filer's own numbers are those on its rows of every other form, whatever
 * their date, so a row under any other number is a Form 4 it filed as another issuer's
 * owner (#260, #265).
 */
function windowForm4Rows(
  block: FilingsRecent,
  inWindow: (date: string) => boolean,
): { rows: Form4Filing[]; ownFileNumbers: string[] } {
  const rows: Form4Filing[] = [];
  const ownFileNumbers: string[] = [];
  for (let i = 0; i < block.form.length; i++) {
    const form = block.form[i] ?? '';
    const fileNumber = block.fileNumber?.[i] ?? '';
    if (!OWNERSHIP_FORMS.has(form)) {
      if (fileNumber) ownFileNumbers.push(fileNumber);
      continue;
    }
    const filingDate = block.filingDate[i] ?? '';
    const primaryDocument = block.primaryDocument[i] ?? '';
    if ((form !== '4' && form !== '4/A') || !inWindow(filingDate)) continue;
    if (!/\.xml$/i.test(primaryDocument)) continue;
    rows.push({
      accessionNumber: block.accessionNumber[i] ?? '',
      fileNumber,
      filingDate,
      form,
      primaryDocument,
    });
  }
  return { rows, ownFileNumbers };
}

/**
 * The filings a scan of at most `cap` reads from `batch` (newest first), ending on a whole
 * filing date so a `filed_before` continuation neither skips nor repeats one (#261): the
 * first `cap` rows, less the date the row after them continues. When that date opens the
 * batch — more Form 4s filed on it than the cap — its first `cap` rows are read and it is
 * returned as `overCapDate`.
 */
function capAtWholeDate(
  batch: Form4Filing[],
  cap: number,
): { rows: Form4Filing[]; overCapDate?: string } {
  const rows = batch.slice(0, cap);
  const next = batch[cap];
  const start = next ? rows.findIndex((filing) => filing.filingDate === next.filingDate) : -1;
  if (!next || start === -1) return { rows };
  return start === 0 ? { rows, overCapDate: next.filingDate } : { rows: rows.slice(0, start) };
}

/** The date one day before a YYYY-MM-DD one. */
const dayBefore = (date: string) => addDays(date, -1);

/** The way past an archive walk the page cap ended: the date its oldest page starts on. */
function archiveCapNote(walk: SubmissionsArchiveWalk): string {
  return `The archive scan stopped after ${walk.pagesRead} pages, at filings from ${walk.scannedThrough}; narrow the window with filed_before=${walk.scannedThrough} to reach older ones.`;
}

/**
 * The way on when `limit` cut `transactions[]` and no dataset holds the rows past the cut
 * (#261): `filed_before` the filing date of the first row cut, where the rows shown from that
 * date repeat and the next call's rows for it replace them — a dedupe on accession_number
 * would drop the rest of a filing the cut split. When every row shown is from that date, the
 * next call needs a larger `limit` to get past them, so one is named; a date holding more
 * transactions than one call returns is read once at the inline cap, then stepped past, so
 * no continuation repeats a call's rows.
 */
function cutContinuation(scan: {
  /** Filing date of every transaction parsed, newest first; longer than `limit`. */
  dates: string[];
  limit: number;
  /** The filings read, when they all fall on one date holding more (`capAtWholeDate`'s `overCapDate`). */
  overCapScan: number | undefined;
  /** The least `limit` at which a dated call scans 100 filings: 20 without a canvas, none with one. */
  scanFillLimit: number;
  /** Whether Form 4 filings may exist filed before a date. */
  olderBefore: (date: string) => boolean;
}): string {
  const { dates, limit } = scan;
  const cut = dates[limit] as string;
  const total = dates.filter((date) => date === cut).length;
  const shown = dates.slice(0, limit).filter((date) => date === cut).length;
  const repeat =
    shown === 0
      ? ''
      : shown === 1
        ? ` The row shown from ${cut} repeats there; that call's rows for ${cut} replace it, since a filing's rows can straddle the cut.`
        : ` The ${shown} rows shown from ${cut} repeat there; that call's rows for ${cut} replace them, since a filing's rows can straddle the cut.`;
  if (shown < limit) {
    return `The transactions past the ${limit} shown start on ${cut}; pass filed_before=${cut} to read on.${repeat}`;
  }
  if (total > INLINE_TRANSACTION_CAP && limit < INLINE_TRANSACTION_CAP) {
    return `${cut} holds more than ${INLINE_TRANSACTION_CAP} transactions, more than one call returns; pass filed_before=${cut} with limit=${INLINE_TRANSACTION_CAP} to read ${INLINE_TRANSACTION_CAP} of them.${repeat}`;
  }
  if (total > INLINE_TRANSACTION_CAP) {
    const older = scan.olderBefore(cut)
      ? `; pass filed_before=${dayBefore(cut)} to read the older ones`
      : '';
    return `${cut} holds more than ${INLINE_TRANSACTION_CAP} transactions, more than one call returns${older}.`;
  }
  if (scan.overCapScan !== undefined && scan.overCapScan < INSIDER_FILING_SCAN_CAP) {
    return `${cut} holds more Form 4 filings than the ${scan.overCapScan} this call read; pass filed_before=${cut} with limit=${Math.max(total, scan.scanFillLimit)} to read up to ${INSIDER_FILING_SCAN_CAP} of them.${repeat}`;
  }
  return `This call read ${total} transactions filed on ${cut} and shows ${limit} of them; pass filed_before=${cut} with limit=${total} to read them all.${repeat}`;
}

/** Closes every notice that reports filings naming another issuer (#260). */
const ROLE_LEVER = 'Pass role: "reporting_owner" to read them as this filer\'s own trades.';

/** `<count> of <scanned> names a different issuer … and contributes none.`, closed by the role lever (#157). */
function otherIssuerSentence(count: number, scanned: string): string {
  const one = count === 1;
  return `${count} of ${scanned} ${one ? 'names' : 'name'} a different issuer — a Form 4 this company filed as a reporting owner of another company — and ${one ? 'contributes' : 'contribute'} none. ${ROLE_LEVER}`;
}

/** The `<N> name it as the issuer` close of a `reporting_owner` miss, naming the default role as the way to them. */
function issuerFilingsNote(count: number): string {
  return `${count} ${count === 1 ? 'names' : 'name'} it as the issuer, which omitting role reads.`;
}

/** ` at Tesla, Inc. (TSLA, CIK 0001318605)` for a `reporting_owner` row; nothing for an issuer-role row. */
function issuerClause(tx: {
  issuer_cik?: string | undefined;
  issuer_name?: string | undefined;
  issuer_ticker?: string | undefined;
}) {
  const ids = [
    tx.issuer_ticker && escapeMarkdownInline(tx.issuer_ticker),
    tx.issuer_cik && `CIK ${tx.issuer_cik}`,
  ]
    .filter(Boolean)
    .join(', ');
  if (!tx.issuer_name) return ids ? ` at ${ids}` : '';
  return ` at ${escapeMarkdownInline(tx.issuer_name)}${ids ? ` (${ids})` : ''}`;
}

/**
 * The notice sentences on the scan's Form 4/A amendments whose filings put a row in the
 * result (#267): each pair, each case no rule settled, and for a 4/A whose Form 4 predates
 * the filings read, the window holding both.
 */
function amendmentSentences(
  amendments: Form4Amendments,
  inResult: ReadonlySet<string>,
  scan: { scannedThrough: string; filedAfter: string | undefined; filedBefore: string | undefined },
): string[] {
  const sentences: string[] = [];
  const pairs = amendments.pairs.filter(
    (pair) => inResult.has(pair.amendment) || inResult.has(pair.original),
  );
  if (pairs.length > 0) {
    sentences.push(
      `Form 4/A amendments in this scan: ${pairs.map((pair) => `${pair.amendment} amends ${pair.original}`).join('; ')}. Rows a 4/A restates carry amended_by; leave them out of net activity (WHERE amended_by IS NULL).`,
    );
  }
  // Each kind of flag is one sentence however many pairs raise it; the pair list maps each 4/A to its Form 4.
  const flagged = (kind: 'sharedKey' | 'unmatched') => pairs.filter((pair) => pair[kind]);
  const [shared, unmatched] = [flagged('sharedKey'), flagged('unmatched')];
  const [oneShared] = shared;
  if (oneShared) {
    sentences.push(
      shared.length === 1
        ? `${oneShared.amendment} restates a security, date, and code that several rows of ${oneShared.original} share, and share counts don't settle which, so check those without amended_by against it.`
        : `${AND.format(shared.map((pair) => pair.amendment))} each restate a security, date, and code that several rows of the Form 4 it amends share, and share counts don't settle which, so check those without amended_by against the 4/A.`,
    );
  }
  const [oneUnmatched] = unmatched;
  if (oneUnmatched) {
    sentences.push(
      unmatched.length === 1
        ? `${oneUnmatched.amendment} holds a row that matches none of ${oneUnmatched.original}: a trade it adds, or a correction of a row that carries no amended_by; check them against it.`
        : `${AND.format(unmatched.map((pair) => pair.amendment))} each hold a row that matches none of the Form 4 it amends: a trade it adds, or a correction of a row that carries no amended_by; check them against the 4/A.`,
    );
  }
  for (const { original, amendments: several } of amendments.contested) {
    if (!inResult.has(original) && !several.some((accession) => inResult.has(accession))) continue;
    const two = several.length === 2;
    sentences.push(
      `${AND.format(several)} ${two ? 'both' : 'all'} amend ${original}, so none of its rows carries amended_by; check them against ${two ? 'both' : 'each'}.`,
    );
  }

  // 4/As whose Form 4 predates the oldest date read, grouped by the date they amend. Filings
  // run newest first, so the first 4/A a group meets is its newest.
  const unreached = new Map<string, { amendments: string[]; newest: string }>();
  for (const unpaired of amendments.unpaired) {
    if (!inResult.has(unpaired.amendment)) continue;
    if (unpaired.reason === 'no_date') {
      sentences.push(
        `${unpaired.amendment} states no original filing date, so it pairs with no Form 4.`,
      );
    } else if (unpaired.reason === 'several') {
      sentences.push(
        `${unpaired.amendment} matches several Form 4s filed ${unpaired.amendsDate} by the same reporting owners, and neither period nor a shared row singles one out, so it pairs with none.`,
      );
    } else if (unpaired.amendsDate < scan.scannedThrough) {
      const group = unreached.get(unpaired.amendsDate);
      if (group) group.amendments.push(unpaired.amendment);
      else {
        unreached.set(unpaired.amendsDate, {
          amendments: [unpaired.amendment],
          newest: unpaired.filingDate,
        });
      }
    } else {
      sentences.push(
        `${unpaired.amendment} amends a Form 4 filed ${unpaired.amendsDate}, but no Form 4 this call read from that date has its issuer and reporting owners.`,
      );
    }
  }
  for (const [amendsDate, { amendments: group, newest }] of unreached) {
    // The window from the amended date to the newest 4/A holds both; name the bounds it changes.
    const levers = [
      scan.filedAfter !== amendsDate && `filed_after=${amendsDate}`,
      scan.filedBefore !== newest && `filed_before=${newest}`,
    ].filter(Boolean);
    const one = group.length === 1;
    const lead = `${AND.format(group)} ${one ? 'amends a Form 4' : 'amend Form 4s'} filed ${amendsDate}`;
    sentences.push(
      levers.length > 0
        ? `${lead}, before the filings this call read; pass ${levers.join(' and ')} to read ${one ? 'it with the Form 4 it amends' : 'them with the Form 4s they amend'}.`
        : `${lead}, which this call did not reach.`,
    );
  }
  return sentences;
}

/** The notice sentence on trades `open_market_by_month` counts once though several Form 4s report them. */
function repeatedTradesSentence(repeats: readonly RepeatedTrade<TransactionRow>[]) {
  if (repeats.length === 0) return;
  const groups = [...Map.groupBy(repeats, ({ counted }) => counted.accession_number)].flatMap(
    ([counted, of]) => {
      // At another price a repeat is one its own filer has filed again: on the counted filing, or on
      // one that repeats it.
      const {
        alike = [],
        again = [],
        corrected = [],
      } = Object.groupBy(of, ({ counted: kept, repeat }) => {
        if (kept.price_per_share === repeat.price_per_share) return 'alike';
        return personOf(kept) === personOf(repeat) ? 'again' : 'corrected';
      });
      const filings = (pairs: typeof of) => [
        ...new Set(pairs.map(({ repeat }) => repeat.accession_number)),
      ];
      const clause = (pairs: typeof of, say: (accessions: string[]) => string) =>
        pairs.length > 0 ? [say(filings(pairs))] : [];
      return [
        ...clause(
          alike,
          (by) => `${AND.format(by)} ${by.length === 1 ? 'repeats' : 'repeat'} ${counted}`,
        ),
        ...clause(
          again,
          (by) =>
            `${counted} files trades of ${AND.format(by)} again at another price, the one counted`,
        ),
        ...clause(
          corrected,
          (by) =>
            `${AND.format(by)} ${by.length === 1 ? 'reports' : 'report'} trades of ${counted} at another price`,
        ),
      ];
    },
  );
  return `open_market_by_month counts once each trade it could match across Form 4s: ${groups.join('; ')}. transactions lists every report, so a sum over its rows counts such a trade each time.`;
}

function matchesFilter(tx: InsiderTransaction, filter: 'purchase' | 'sale' | 'all'): boolean {
  return filter === 'all' || tx.transaction_code === FILTER_CODES[filter];
}

/** A CIK zero-padded to 10 digits; nothing when the filing gives none, rather than an all-zero one. */
function paddedCik(cik: string): string | undefined {
  return cik ? cik.padStart(10, '0') : undefined;
}

/** Another reporting owner of a joint Form 4, which reports each transaction once for the group (#264). */
interface JointFiler {
  cik?: string;
  name: string;
  relationship: string;
}

/** One result row: a parsed transaction, its shares as a magnitude, beside the facts of its filing. */
interface TransactionRow extends InsiderTransaction {
  accession_number: string;
  /** The 4/A in this scan restating the row (#267). */
  amended_by?: string;
  /** On a 4/A row: the filing date it states for the Form 4 it amends (#267). */
  amends_filing_date?: string;
  direction: 'acquire' | 'dispose' | undefined;
  filing_date: string;
  form: '4' | '4/A';
  /** The filing's own issuer, on a `reporting_owner` row only. */
  issuer_cik?: string;
  issuer_name?: string;
  issuer_ticker?: string;
  /** The filing's other reporting owners, on a joint filing only (#264). */
  joint_filers?: JointFiler[];
  period_of_report: string | undefined;
  relationship: string;
  reporting_person: string;
  reporting_person_cik?: string;
  /** The filing's Rule 10b5-1 checkbox; absent when unknown (#285). */
  rule10b5_1?: boolean;
  /** Absolute magnitude — always positive when present. Use `direction` for sign. */
  shares_traded: number | undefined;
}

/** `(CIK 0000019617, 10% Owner)`, the CIK left out when the filing gives none; `escapeText` for Markdown. */
function ownerDetail(
  owner: { cik?: string | undefined; relationship: string },
  escapeText: (text: string) => string = (text) => text,
): string {
  return `(${owner.cik ? `CIK ${owner.cik}, ` : ''}${escapeText(owner.relationship)})`;
}

/** `DNT Asset Trust (CIK 0002005954, 10% Owner)` — one joint filer, as the dataframe and content[] list it. */
function jointFilerLabel(
  owner: { cik?: string | undefined; name: string; relationship: string },
  escapeText: (text: string) => string = (text) => text,
) {
  return `${escapeText(owner.name)} ${ownerDetail(owner, escapeText)}`;
}

/** `F3 (transaction_code)` — one footnote reference, as the dataframe and content[] list it (#285). */
function footnoteLabel(
  ref: FootnoteRef,
  escapeText: (text: string) => string = (text) => text,
): string {
  return `${escapeText(ref.id)} (${escapeText(ref.field)})`;
}

/** The terms a derivative row carries as content[] lists them, amounts to every digit; empty for any other row (#339). */
function derivativeTermsLine(
  tx: {
    [Term in keyof DerivativeTerms]: DerivativeTerms[Term] | undefined;
  },
): string {
  const {
    conversion_or_exercise_price: price,
    exercise_date: exercisable,
    expiration_date: expiration,
    underlying_security_title: title,
    underlying_security_shares: shares,
    underlying_security_value: value,
  } = tx;
  return [
    price !== undefined && `Conversion or exercise price: ${groupedDigits(price)} (as filed)`,
    exercisable && `Date exercisable: ${exercisable}`,
    expiration && `Expiration date: ${expiration}`,
    title && `Underlying security: ${escapeMarkdownInline(title)}`,
    shares !== undefined && `Underlying shares: ${groupedDigits(shares)}`,
    value !== undefined && `Underlying value: ${groupedDigits(value)} (as filed)`,
  ]
    .filter(Boolean)
    .join(' | ');
}

/** `limit`: the inline list holds at most 100 transactions (#197). */
const transactionsLimit = limitClamp({
  tool: 'secedgar_get_insider_transactions',
  field: 'limit',
  min: 1,
  cap: INLINE_TRANSACTION_CAP,
  bound: 1000,
  shape: (n) => n.default(20),
  description:
    'Maximum number of transactions to return across all Form 4 filings fetched. Filings are scanned newest-first. Default 20.',
});

export const getInsiderTransactionsTool = tool('secedgar_get_insider_transactions', {
  title: 'Get Insider Transactions',
  description:
    'Fetch Form 4 and 4/A insider transactions (purchases, sales, grants, exercises) for a company by parsing SEC EDGAR ownership XML: nonDerivative transactions (buys, sells, gifts) and derivative ones (option exercises, RSU vests). With role "reporting_owner", company is instead the insider who filed (a person, fund, or 10% holder by name or CIK), and the result is that filer\'s own trades across every issuer, each transaction naming its issuer. Without a date window it reads the newest Form 4 filings; filed_after / filed_before read any period since mid-2003, past the recent submissions window into the archive. When a canvas is available, every transaction parsed from the scanned filings is materialized as df_<id> (the inline list is a preview capped at limit) — inspect it with secedgar_dataframe_describe, then aggregate net buy/sell by insider with secedgar_dataframe_query: SUM(CASE WHEN direction=\'dispose\' THEN -shares_traded ELSE shares_traded END) ... WHERE amended_by IS NULL, leaving out rows a 4/A in the scan restates. Use secedgar_search_filings with forms=["4"] to search Form 4 filings across all companies.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'company_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The company input does not resolve to a known company',
      recovery: 'Use secedgar_company_search to find the correct ticker or CIK.',
    },
    {
      reason: 'ambiguous_company',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The company input resolves to multiple entities and the target is ambiguous',
      recovery: 'Use a ticker symbol or 10-digit CIK from the matches list for an exact match.',
    },
    {
      reason: 'no_filings_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'A call without a date window finds no Form 4 filings in the recent submissions window, or under role reporting_owner none listing the company as a reporting owner',
      recovery:
        'Pass filed_after / filed_before to read an older period, or use secedgar_search_filings with forms=["4"] to find the filings.',
    },
    ...SEC_UPSTREAM_ERRORS,
    EFTS_DEGRADED_ERROR,
  ],

  input: z
    .object({
      company: z
        .string()
        .min(1)
        .describe(
          'The issuer whose Form 4s to read, or under role reporting_owner the insider who filed them: a ticker ("AAPL"), CIK ("320193"), or name; reporting_owner also searches EDGAR for unlisted filers and people. Ambiguous names fail and list matches.',
        ),
      role: z
        .enum(['issuer', 'reporting_owner'])
        .default('issuer')
        .describe(
          'Whose Form 4s to read. "issuer" (default): those of the company\'s insiders. "reporting_owner": those the company filed as an insider itself (a person, or a 10% holder), across every issuer, each transaction naming its issuer.',
        ),
      transaction_type: z
        .enum(['purchase', 'sale', 'all'])
        .default('all')
        .describe(
          'Filter by direction. "purchase" and "sale" = open-market or private trades (codes P and S). "all" includes grants, awards, exercises, gifts, and other coded transaction types as well.',
        ),
      limit: transactionsLimit.schema(true),
      filed_after: filingDateField(
        'Only read Form 4 filings filed on or after this date (YYYY-MM-DD). A date window pages into the archive past the recent submissions window, and with a canvas every Form 4 filed inside it is parsed, up to 100. Structured Form 4 XML begins in mid-2003, so an earlier window finds nothing.',
      ),
      filed_before: filingDateField(
        'Only read Form 4 filings filed on or before this date (YYYY-MM-DD). Use alone or with filed_after. Without either bound the tool reads the newest Form 4 filings.',
      ),
    })
    .superRefine(checkFilingDates),
  // Other tools' spellings of the company and filing-date parameters, and this tool's
  // former company name (#115).
  inputAliases: {
    ticker: 'company',
    cik: 'company',
    ticker_or_cik: 'company',
    start_date: 'filed_after',
    date_from: 'filed_after',
    end_date: 'filed_before',
    date_to: 'filed_before',
  },

  output: z.object({
    issuer_name: z.string().describe('Issuer entity name (SEC-conformed).'),
    issuer_cik: z.string().describe('Issuer CIK, zero-padded to 10 digits.'),
    issuer_ticker: z.string().optional().describe('Issuer ticker symbol when available.'),
    role: z
      .literal('reporting_owner')
      .optional()
      .describe('Present only under role reporting_owner, where issuer_* name the filer.'),
    transactions: z
      .array(
        z
          .object({
            filing_date: z.string().describe('Date the Form 4 was filed (YYYY-MM-DD).'),
            period_of_report: z
              .string()
              .optional()
              .describe(
                "The filing's period of report: its earliest transaction date (YYYY-MM-DD).",
              ),
            accession_number: z
              .string()
              .describe('Form 4 accession number, for secedgar_get_filing.'),
            form: z.enum(['4', '4/A']).describe('"4", or "4/A" for an amendment.'),
            amends_filing_date: z
              .string()
              .optional()
              .describe('4/A rows: filing date of the Form 4 it amends (YYYY-MM-DD).'),
            amended_by: z
              .string()
              .optional()
              .describe(
                'Accession of the 4/A in this scan that restates and so supersedes this row; net activity omits it.',
              ),
            reporting_person: z
              .string()
              .describe(
                'First reporting owner listed; under role reporting_owner, the one with that CIK.',
              ),
            reporting_person_cik: z
              .string()
              .optional()
              .describe('CIK of reporting_person, zero-padded.'),
            relationship: z
              .string()
              .describe('Relationship to issuer (e.g., "Director", "Officer (CEO)", "10% Owner").'),
            joint_filers: z
              .array(
                z
                  .object({
                    name: z.string().describe('Name as filed.'),
                    cik: z.string().optional().describe('CIK, zero-padded.'),
                    relationship: z.string().describe('Relationship to issuer.'),
                  })
                  .describe('A joint filer.'),
              )
              .optional()
              .describe(
                'Other owners of a joint filing, in filing order; the trade is reported once for all.',
              ),
            issuer_cik: z
              .string()
              .optional()
              .describe('Issuer CIK, zero-padded (role reporting_owner only).'),
            issuer_name: z
              .string()
              .optional()
              .describe('Issuer name as filed (role reporting_owner only).'),
            issuer_ticker: z
              .string()
              .optional()
              .describe('Issuer ticker as filed (role reporting_owner only).'),
            security_title: z.string().describe('Security type (e.g., "Common Stock").'),
            transaction_date: z
              .string()
              .optional()
              .describe('Date the transaction occurred (YYYY-MM-DD). Absent on some filings.'),
            transaction_code: z
              .string()
              .describe(
                'SEC transaction code: P purchase, S sale, M exercise or conversion, A award, G gift, F exercise price or tax paid in securities, among others.',
              ),
            transaction_type: z
              .string()
              .describe(
                'Plain-language name of the code (e.g., "purchase", "exercise_or_conversion"); "unknown" when SEC defines none.',
              ),
            equity_swap: z
              .boolean()
              .optional()
              .describe('True on a trade made through an equity swap, else absent.'),
            is_derivative: z
              .boolean()
              .describe('True for derivative securities (options, RSUs, convertible notes).'),
            shares_traded: z
              .number()
              .optional()
              .describe(
                'Shares involved, always positive; direction gives the sign. Absent when the filing omits it.',
              ),
            direction: z
              .enum(['acquire', 'dispose'])
              .optional()
              .describe(
                '"acquire" (buy, award, exercise) or "dispose" (sale, gift, return). Absent when shares_traded is.',
              ),
            price_per_share: z
              .number()
              .optional()
              .describe(
                'Price per share in USD; 0 for gifts and RSU awards. Absent when not reported.',
              ),
            shares_owned_after: z
              .number()
              .optional()
              .describe('Shares owned after this transaction, as reported. Absent when omitted.'),
            ownership_type: z
              .enum(['direct', 'indirect'])
              .optional()
              .describe(
                'Direct, or indirect (trust, family member, etc.). Absent when not reported.',
              ),
            ownership_nature: z
              .string()
              .optional()
              .describe(
                'Nature of indirect ownership (e.g., "By Trust"). Present only when ownership_type is indirect.',
              ),
            conversion_or_exercise_price: z
              .number()
              .optional()
              .describe(
                'Derivative rows: conversion or exercise price as filed, any foreign currency named in its footnote. A term given only in a footnote is absent.',
              ),
            exercise_date: z
              .string()
              .optional()
              .describe('Derivative rows: date it becomes exercisable (YYYY-MM-DD).'),
            expiration_date: z
              .string()
              .optional()
              .describe('Derivative rows: expiration date (YYYY-MM-DD).'),
            underlying_security_title: z
              .string()
              .optional()
              .describe('Title of the underlying security.'),
            underlying_security_shares: z
              .number()
              .optional()
              .describe('Shares of the underlying security.'),
            underlying_security_value: z
              .number()
              .optional()
              .describe('Underlying value as filed, given instead of shares.'),
            rule10b5_1: z
              .boolean()
              .optional()
              .describe(
                "The filing's Rule 10b5-1 box (aff10b5One), on rows no plan covers too; absent if not filed (pre-April 2023) or unrecognized.",
              ),
            footnotes: z
              .array(
                z
                  .object({
                    id: z.string().describe('Footnote id, e.g. "F3".'),
                    field: z
                      .string()
                      .describe(
                        'Output field the citing element feeds, else its element name in snake_case.',
                      ),
                  })
                  .describe('A footnote reference.'),
              )
              .optional()
              .describe('Footnotes cited, in filing order; text in footnote_texts.'),
          })
          .describe('One insider transaction parsed from a Form 4 filing.'),
      )
      .describe(
        "Insider transactions, newest filing first, capped at limit; dataset or the notice's next call reaches the rest.",
      ),
    open_market_by_month: z
      .array(
        z
          .object({
            month: z.string().describe('Month of the transaction dates (YYYY-MM).'),
            purchases: z.number().describe('Code P trades.'),
            buyers: z.number().describe('Distinct reporting persons buying.'),
            purchased_usd: z
              .number()
              .optional()
              .describe(
                'Shares times price, summed. Absent when a purchase has no size, or its price is missing, not USD, or too high for one share (a narrow window reads few trades to judge that by).',
              ),
            sales: z.number().describe('Code S trades.'),
            sellers: z.number().describe('Distinct reporting persons selling.'),
            sold_usd: z.number().optional().describe('As purchased_usd, for sales.'),
          })
          .describe('One month.'),
      )
      .optional()
      .describe(
        'Purchases and sales per month, newest first, in every Form 4 scanned, whatever transaction_type and limit. Excludes derivatives and rows with amended_by; a trade matched across filings counts once. Months up to history_scanned_through can be incomplete. Absent when there were none.',
      ),
    footnote_texts: z
      .array(
        z
          .object({
            accession_number: z.string().describe('Filing defining it.'),
            id: z.string().describe('Footnote id.'),
            text: z.string().describe('Text as filed, uncut.'),
          })
          .describe('A cited footnote.'),
      )
      .optional()
      .describe('Text of each footnote inline rows cite, once per filing.'),
    filings_scanned: z
      .number()
      .describe('Form 4 filings scanned, including those in filings_other_issuer.'),
    filings_other_issuer: z
      .number()
      .describe(
        'Scanned Form 4s naming another issuer, filed by this company as its reporting owner; they add no transactions. Role reporting_owner reads them.',
      ),
    history_scanned_through: z
      .string()
      .optional()
      .describe(
        'Filing date of the oldest Form 4 the scan reached (YYYY-MM-DD); absent when it reached none.',
      ),
    dataset: datasetSchema
      .extend({
        truncated: z
          .boolean()
          .describe(
            'True when Form 4 filings exist, or may exist on archive pages, past those read; the notice names the filed_before reaching them.',
          ),
      })
      .optional()
      .describe(
        'Dataframe of every parsed transaction with issuer keys, for net buy/sell by insider and cross-issuer joins; absent without a canvas or rows.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "Why the result is empty, the dataframe pointer, 4/A pairings, repeated trades, and the next call's date bounds and limit.",
      ),
    truncated: z.boolean().optional().describe('True when limit capped transactions[].'),
    shown: z.number().optional().describe('Transactions shown inline.'),
    cap: z.number().optional().describe('The limit cap applied.'),
    resolvedAs: resolvedAsField,
  },

  enrichmentTrailer: {
    resolvedAs: { label: 'Resolved as' },
  },

  async handler(input, ctx) {
    const api = getEdgarApiService();
    const scope = new CallScope(ctx.signal);

    // Several companies fail before any Form 4 is read: the first is often not the one meant — a
    // tie, a looser match, or the current holder of a name whose former holder filed the window
    // asked for (#223). A reporting owner is a filer, seldom listed under a ticker (#309).
    const { candidates, total, feed }: FilerCandidates =
      input.role === 'reporting_owner'
        ? await resolveFiler(api, input.company, scope, 'reporting_owner')
        : { candidates: [await api.resolveCik(input.company, scope)].flat() };
    if (candidates.length > 1 || total?.lowerBound) {
      const { list, showing, data } = ambiguousMatches(candidates, { total });
      throw ctx.fail(
        'ambiguous_company',
        `'${input.company}' ${candidates.length === 1 ? 'has one confirmed candidate in an incomplete search' : 'matches multiple companies'}: ${list}. Retry with one of these tickers or 10-digit CIKs.${showing}`,
        data,
      );
    }
    const [match] = candidates;
    if (!match) {
      const note = nonUsListingNote(input.company.trim());
      throw ctx.fail(
        'company_not_found',
        `Company '${input.company}' not found.${note ? ` ${note}` : ''}`,
      );
    }
    if (match.reading) ctx.enrich({ resolvedAs: match.reading });
    // A match made on a former name carries no ticker, though its CIK may be listed; the ticker
    // index `resolveCik` just read answers with the ticker the same CIK resolves to.
    const issuerTicker = match.ticker ?? (await api.cikToTicker(match.cik, scope));

    // Every read of the limit takes the applied value, so a call above the cap answers
    // exactly as the same call at the cap does, scan depth included (#197).
    const limit = transactionsLimit.apply(input.limit, ctx);
    const filedAfter = input.filed_after || undefined;
    const filedBefore = input.filed_before || undefined;
    const dateWindow = filedAfter || filedBefore ? { filedAfter, filedBefore } : undefined;

    // With a canvas available, scan deeper than the inline `limit` so the dataframe
    // holds a useful window for aggregation; without one, stop at the end of the filing
    // date on which the inline limit is met (the low-fetch path). A date window already
    // bounds the set, so with a canvas every filing inside it is parsed, up to the cap (#127).
    const bridge = getCanvasBridge();
    const scanFloor = bridge
      ? dateWindow
        ? INSIDER_FILING_SCAN_CAP
        : INSIDER_CANVAS_FILING_SCAN
      : 0;

    // Reach for 5x the filings `limit` asks for, to account for multi-transaction filings
    // and filter losses; with a canvas, also for at least the scan floor so a small inline
    // `limit` doesn't under-scan the dataframe window (#63). Capped at 100; the row past
    // the cap, when the feed holds one, shows Form 4 filings beyond the scan window.
    const scanCap = Math.min(
      Math.max(limit * FILINGS_PER_TRANSACTION, scanFloor),
      INSIDER_FILING_SCAN_CAP,
    );

    const submissions = feed ?? (await readFilerFeed(api, match, scope));
    if (!submissions) {
      throw ctx.fail(
        'company_not_found',
        `No EDGAR filer found for CIK ${match.cik}. If this looks like an accession-number prefix, it's the filing agent, not the issuer — use secedgar_company_search to find the company.`,
        { ...ctx.recoveryFor('company_not_found') },
      );
    }

    const ownerRole = input.role === 'reporting_owner';
    // The in-window Form 4 rows, newest first: the recent window, then in a date window
    // the archive pages overlapping it, read until the scan budget plus one sentinel row
    // the role reads is in hand or the shared page cap ends the walk.
    const inWindow = (date: string) =>
      (!filedAfter || date >= filedAfter) && (!filedBefore || date <= filedBefore);
    const form4Rows: Form4Filing[] = [];
    /** The company's own file numbers, from every block read (#265). */
    const ownFileNumbers = new Set<string>();
    const take = (block: FilingsRecent) => {
      const selected = windowForm4Rows(block, inWindow);
      form4Rows.push(...selected.rows);
      for (const fileNumber of selected.ownFileNumbers) ownFileNumbers.add(fileNumber);
    };
    /**
     * Whether the scan reads a row. Under `reporting_owner`, a row listed under a file number,
     * the company's as an owner; the rest name it as their issuer (#260). Otherwise a row
     * listed under none or the company's own; any other number marks a Form 4 it filed as
     * another issuer's owner, skipped unread (#265). Own numbers only accrue as pages are
     * read, so a row skipped early can turn out to be read, never the reverse.
     */
    const reads = (row: Form4Filing) =>
      ownerRole ? row.fileNumber !== '' : !row.fileNumber || ownFileNumbers.has(row.fileNumber);
    const rowsRead = () => form4Rows.filter(reads).length;
    take(submissions.filings.recent);
    let walk: SubmissionsArchiveWalk | undefined;
    if (dateWindow) {
      walk = new SubmissionsArchiveWalk(
        api,
        submissions,
        { filedAfter, filedBefore, order: 'newest-first' },
        scope,
      );
      if (rowsRead() <= scanCap) {
        for await (const { block } of walk) {
          take(block);
          if (rowsRead() > scanCap) break;
        }
      }
    }
    const filingBatch = form4Rows.filter(reads);
    /**
     * The in-window rows the role leaves unread: under `reporting_owner` those naming the
     * company as issuer, otherwise those it filed as another issuer's owner.
     */
    const unread = form4Rows.filter((row) => !reads(row));
    const issuerRows = ownerRole ? unread.length : 0;
    const otherIssuerRows = ownerRole ? [] : unread;
    const { rows: filingsToScan, overCapDate } = capAtWholeDate(filingBatch, scanCap);

    // A window holding only Form 4s filed as another issuer's owner is a success that says
    // so, not a miss (#157, #265).
    if (filingBatch.length === 0 && otherIssuerRows.length === 0 && !dateWindow) {
      throw ctx.fail(
        'no_filings_found',
        issuerRows > 0
          ? `No Form 4 in the recent filings of '${input.company}' names it as a reporting owner; ${issuerFilingsNote(issuerRows)}`
          : `No Form 4 filings found for '${input.company}'.`,
      );
    }

    // The ticker file names listed companies only; a person, an unlisted filer, or a match made
    // on a former name takes the name its submissions document carries, already read (#260).
    const companyName = filerName(match, submissions.name) ?? input.company;

    /** Every transaction read, the filter's and the rest: the monthly totals count both sides. */
    const allRows: TransactionRow[] = [];
    /** The row made of each parsed transaction, which is what an amendment pair names. */
    const rowOf = new Map<InsiderTransaction, TransactionRow>();
    /** How many of them the filter keeps. */
    let matching = 0;
    /** Filings that gave no rows though they may hold trades: SEC served no document, or none of its owners has the CIK. */
    const unreadable: string[] = [];

    /** The filings whose rows this call reads, for pairing each 4/A with its Form 4 (#267). */
    const scanned: ScannedForm4[] = [];
    /** Footnote text by id, for each filing read that defines any (#285). */
    const footnoteTexts = new Map<string, ReadonlyMap<string, string>>();
    /** Form 4 documents read, the canvas floor's measure; `filings_scanned` adds the rows skipped unread. */
    let filingsRead = 0;
    let filingsOtherIssuer = 0;
    /** Filings the scan reached, and the filing date of the last — the oldest, since filings run newest first. */
    let reached = 0;
    let scannedThrough: string | undefined;

    for (const filing of filingsToScan) {
      // Whole filing dates only: once limit and the floor are in hand, stop where the
      // next date begins, so filed_before the day before resumes without a gap (#261).
      if (matching >= limit && filingsRead >= scanFloor && filing.filingDate !== scannedThrough) {
        break;
      }
      reached++;
      scannedThrough = filing.filingDate;

      // primaryDocument may be prefixed with xslF345X06/ — strip to get the bare filename
      const docName = filing.primaryDocument.replace(/^xsl[^/]+\//, '');
      const xmlText = await api.tryGetFilingDocument(
        match.cik,
        filing.accessionNumber,
        docName,
        scope,
      );
      if (!xmlText) {
        unreadable.push(filing.accessionNumber);
        continue;
      }

      filingsRead++;
      const parsed = parseForm4Xml(xmlText);

      // A Form 4 this company filed as a reporting owner of another issuer is that issuer's
      // insider activity, not this one's (#157), and under `reporting_owner` the very filing
      // the call reads (#260). The feed's file number skipped most unread; this drops one it
      // lists under none or the company's own (#265).
      if (!ownerRole && parsed.issuer_cik && !sameCik(parsed.issuer_cik, match.cik)) {
        filingsOtherIssuer++;
        continue;
      }

      // The row's person is the first reporting owner listed — under `reporting_owner`,
      // the one carrying this filer's CIK, since a joint filing lists several (#260). The
      // others ride on every row as joint filers: the XML ties no transaction to one owner,
      // so a row per owner would multiply each trade by the owner count (#264).
      const primaryOwner = ownerRole
        ? parsed.reporting_owners.find((owner) => sameCik(owner.cik, match.cik))
        : parsed.reporting_owners[0];
      if (ownerRole && !primaryOwner) {
        ctx.log.warning('Form 4 lists no reporting owner with the resolved CIK', {
          accessionNumber: filing.accessionNumber,
        });
        unreadable.push(filing.accessionNumber);
        continue;
      }
      const personName = primaryOwner?.name ?? 'Unknown';
      const personCik = primaryOwner && paddedCik(primaryOwner.cik);
      const relationship = primaryOwner ? ownerRelationship(primaryOwner) : 'Unknown';
      const jointFilers = parsed.reporting_owners
        .filter((owner) => owner !== primaryOwner)
        .map((owner): JointFiler => {
          const cik = paddedCik(owner.cik);
          return { name: owner.name, ...(cik && { cik }), relationship: ownerRelationship(owner) };
        });
      const rowIssuer = ownerRole
        ? {
            ...(parsed.issuer_cik && { issuer_cik: parsed.issuer_cik.padStart(10, '0') }),
            ...(parsed.issuer_name && { issuer_name: parsed.issuer_name }),
            ...(parsed.issuer_ticker && { issuer_ticker: parsed.issuer_ticker }),
          }
        : {};
      scanned.push({
        accession: filing.accessionNumber,
        filingDate: filing.filingDate,
        form: filing.form,
        parsed,
      });
      if (parsed.footnotes) footnoteTexts.set(filing.accessionNumber, parsed.footnotes);
      const amendsDate = filing.form === '4/A' ? parsed.date_of_original_submission : undefined;

      for (const tx of parsed.transactions) {
        if (matchesFilter(tx, input.transaction_type)) matching++;

        // Derive direction from the raw signed shares_traded, then store magnitude (#46).
        const rawShares = tx.shares_traded;
        const direction: 'acquire' | 'dispose' | undefined =
          rawShares !== undefined ? (rawShares < 0 ? 'dispose' : 'acquire') : undefined;
        const sharesMagnitude = rawShares !== undefined ? Math.abs(rawShares) : undefined;

        const row: TransactionRow = {
          filing_date: filing.filingDate,
          period_of_report: parsed.period_of_report,
          accession_number: filing.accessionNumber,
          form: filing.form,
          ...(amendsDate && { amends_filing_date: amendsDate }),
          reporting_person: personName,
          ...(personCik && { reporting_person_cik: personCik }),
          relationship,
          ...(jointFilers.length > 0 && { joint_filers: jointFilers }),
          ...rowIssuer,
          ...tx,
          shares_traded: sharesMagnitude,
          direction,
          ...(parsed.rule10b5_1 !== undefined && { rule10b5_1: parsed.rule10b5_1 }),
        };
        allRows.push(row);
        rowOf.set(tx, row);
      }
    }

    // A row a 4/A in the scan restates is superseded: it names that 4/A, so a net-activity
    // sum can leave it out and count the trade once, as corrected (#267).
    const amendments = pairAmendments(scanned);
    for (const { amendment, restated } of amendments.pairs) {
      for (const tx of restated) {
        const row = rowOf.get(tx);
        if (row) row.amended_by = amendment;
      }
    }
    // The full matching set backs the canvas; the inline response is its first `limit`.
    const transactions = allRows.filter((row) => matchesFilter(row, input.transaction_type));
    const { months: openMarket, repeats } = openMarketByMonth(allRows, {
      footnotes: footnoteTexts,
      issuerName: companyName,
    });
    const repeatedNote = repeatedTradesSentence(repeats);

    // The rows skipped as another issuer's that the scan passed count as scanned and as
    // naming another issuer (#265): those filed on or after the oldest filing read, or every
    // one when the scan read all of the company's own.
    const stoppedAt = reached < filingBatch.length ? scannedThrough : undefined;
    const passed = stoppedAt
      ? otherIssuerRows.filter((row) => row.filingDate >= stoppedAt)
      : otherIssuerRows;
    const filingsScanned = filingsRead + passed.length;
    filingsOtherIssuer += passed.length;
    /** The oldest Form 4 the scan reached, read or passed. */
    const historyThrough = passed.reduce<string | undefined>(
      (oldest, row) => (oldest && oldest <= row.filingDate ? oldest : row.filingDate),
      scannedThrough,
    );

    // Form 4 filings past those read, and the filed_before that reaches them (#261). The
    // scan read whole filing dates, so the day before the oldest one resumes it without a
    // gap or a repeat; a date it could not finish, or an archive walk the page cap cut
    // short, resumes on that date instead, and the rows read from it come back again.
    let continuation: string | undefined;
    if (historyThrough) {
      const through = historyThrough;
      if (overCapDate) {
        continuation =
          scanCap < INSIDER_FILING_SCAN_CAP
            ? `${through} holds more Form 4 filings than the ${scanCap} this call read; pass filed_before=${through}${bridge ? '' : ` with limit=${INSIDER_FILING_SCAN_CAP / FILINGS_PER_TRANSACTION}`} to read up to ${INSIDER_FILING_SCAN_CAP} of them. The rows already read from ${through} repeat, so dedupe on accession_number.`
            : `${through} holds more than ${INSIDER_FILING_SCAN_CAP} Form 4 filings, more than one call reads; pass filed_before=${dayBefore(through)} to read the older ones.`;
      } else if (reached < filingBatch.length) {
        continuation = dateWindow
          ? `More Form 4 filings in this window predate ${through}; narrow it with filed_before=${dayBefore(through)} to read them.`
          : `Older Form 4 filings exist before ${through}; pass filed_before=${dayBefore(through)} to read them.`;
      } else if (walk?.truncated) {
        continuation = `${archiveCapNote(walk)} Any rows already read from ${walk.scannedThrough} repeat, so dedupe on accession_number.`;
      } else if (!dateWindow && submissions.filings.files.length > 0) {
        // Every recent Form 4 is read, and older ones can sit on the archive pages.
        continuation = `Older Form 4 filings may exist before ${through}; pass filed_before=${dayBefore(through)} to read them.`;
      }
    }

    const windowText = dateWindow && describeWindow(filedAfter, filedBefore);
    // The notices are authored Markdown, so the caller's company text is escaped.
    const companyText = escapeMarkdownInline(input.company);
    const unreadableNote =
      unreadable.length > 0 &&
      `${AND.format(unreadable)} could not be used, so any trades there are missing here; open ${unreadable.length === 1 ? 'it' : 'each'} with secedgar_get_filing.`;
    // `ctx.enrich.notice` is last-wins, so these close whichever notice is set.
    const continuationTail = [repeatedNote, unreadableNote, continuation]
      .filter(Boolean)
      .map((sentence) => ` ${sentence}`)
      .join('');
    if (windowText && filingBatch.length === 0 && otherIssuerRows.length === 0) {
      // The walk runs newest first, so only an earlier upper bound reaches older filings.
      const walkNote = walk?.truncated ? ` ${archiveCapNote(walk)}` : '';
      const eraNote =
        filedBefore && filedBefore < STRUCTURED_FORM4_START
          ? ' Structured Form 4 filings begin in mid-2003, so an earlier window finds none.'
          : '';
      const lead =
        issuerRows > 0
          ? `No Form 4 of '${companyText}' filed ${windowText} names it as a reporting owner; ${issuerFilingsNote(issuerRows)}`
          : `No Form 4 filings filed ${windowText} for '${companyText}'.`;
      ctx.enrich.notice(`${lead}${walkNote}${eraNote}`);
    } else if (transactions.length === 0) {
      const filterNote =
        input.transaction_type !== 'all'
          ? ` with transaction_type="${input.transaction_type}"`
          : '';
      const filings = `Form 4 filing${filingsScanned === 1 ? '' : 's'}`;
      const ownerNote = ownerRole ? ' naming it as a reporting owner' : '';
      const scope = windowText
        ? `the ${filingsScanned} ${filings} filed ${windowText}${ownerNote}`
        : `the ${filingsScanned} most recent ${filings}${ownerNote}`;
      const lead = `No insider transactions found for '${companyText}'${filterNote} in ${scope}`;
      // Filings naming another issuer are this filer's own trades, which the other role reads (#260).
      if (filingsOtherIssuer > 0 && filingsOtherIssuer === filingsScanned) {
        // Every filing read is another issuer's insider activity, so no filter or
        // broader form search surfaces this company's rows from them (#157).
        const single = filingsScanned === 1;
        ctx.enrich.notice(
          `${lead}: ${single ? 'it names' : 'each names'} a different issuer — a Form 4 this company filed as a reporting owner of another company — so ${single ? "it reports that company's" : "they report those companies'"} insider activity, not this one's. ${ROLE_LEVER}${continuationTail}`,
        );
      } else {
        const otherIssuerNote =
          filingsOtherIssuer > 0 ? ` ${otherIssuerSentence(filingsOtherIssuer, 'them')}` : '';
        ctx.enrich.notice(
          `${lead}. Try transaction_type="all" or use secedgar_search_filings with forms=["4"] for broader coverage.${otherIssuerNote}${continuationTail}`,
        );
      }
    }

    // Register the full scanned transaction set to the canvas; the inline response
    // is a preview sliced to `limit`. Denormalize the issuer onto every row so the
    // dataframe is self-contained for SQL aggregation and cross-issuer joins: the
    // resolved company, or under `reporting_owner` each filing's own issuer.
    let dataset:
      | { name: string; row_count: number; expires_at: string; truncated: boolean }
      | undefined;
    if (bridge && transactions.length > 0) {
      // Truncated exactly when the continuation names Form 4 filings past those read (#63, #261).
      const truncated = continuation !== undefined;
      const registered = await bridge.registerDataframe(ctx, {
        rows: transactions.map((t) => ({
          issuer_cik: ownerRole ? (t.issuer_cik ?? null) : match.cik,
          issuer_ticker: ownerRole ? (t.issuer_ticker ?? null) : (issuerTicker ?? null),
          issuer_name: ownerRole ? (t.issuer_name ?? null) : companyName,
          reporting_person: t.reporting_person,
          reporting_person_cik: t.reporting_person_cik ?? null,
          relationship: t.relationship,
          joint_filers: t.joint_filers?.map((owner) => jointFilerLabel(owner)).join('; ') ?? null,
          security_title: t.security_title,
          transaction_date: t.transaction_date ?? null,
          filing_date: t.filing_date,
          period_of_report: t.period_of_report ?? null,
          transaction_code: t.transaction_code,
          transaction_type: t.transaction_type,
          equity_swap: t.equity_swap ?? null,
          is_derivative: t.is_derivative,
          shares_traded: t.shares_traded ?? null,
          direction: t.direction ?? null,
          price_per_share: t.price_per_share ?? null,
          shares_owned_after: t.shares_owned_after ?? null,
          ownership_type: t.ownership_type ?? null,
          ownership_nature: t.ownership_nature ?? null,
          conversion_or_exercise_price: t.conversion_or_exercise_price ?? null,
          exercise_date: t.exercise_date ?? null,
          expiration_date: t.expiration_date ?? null,
          underlying_security_title: t.underlying_security_title ?? null,
          underlying_security_shares: t.underlying_security_shares ?? null,
          underlying_security_value: t.underlying_security_value ?? null,
          accession_number: t.accession_number,
          form: t.form,
          amends_filing_date: t.amends_filing_date ?? null,
          amended_by: t.amended_by ?? null,
          rule10b5_1: t.rule10b5_1 ?? null,
          // Every reference with its text, one per line (#285).
          footnotes:
            t.footnotes
              ?.map((ref) => {
                const text = footnoteTexts.get(t.accession_number)?.get(ref.id);
                return text === undefined ? footnoteLabel(ref) : `${footnoteLabel(ref)}: ${text}`;
              })
              .join('\n') ?? null,
        })),
        typeWhenAllNull: {
          equity_swap: 'BOOLEAN',
          shares_traded: 'BIGINT',
          price_per_share: 'BIGINT',
          shares_owned_after: 'BIGINT',
          conversion_or_exercise_price: 'BIGINT',
          underlying_security_shares: 'BIGINT',
          underlying_security_value: 'BIGINT',
          rule10b5_1: 'BOOLEAN',
        },
        sourceTool: 'secedgar_get_insider_transactions',
        queryParams: {
          company: input.company,
          cik: match.cik,
          role: input.role,
          transaction_type: input.transaction_type,
          filed_after: filedAfter,
          filed_before: filedBefore,
        },
        truncated,
      });
      if (registered) dataset = { ...toDatasetField(registered), truncated };
    }

    const inlineTransactions = transactions.slice(0, limit);
    // Each footnote an inline row cites, once per filing and in citation order; the rows
    // `limit` cut carry theirs on the dataframe (#285).
    const citedTexts = new Map<string, { accession_number: string; id: string; text: string }>();
    for (const row of inlineTransactions) {
      for (const { id } of row.footnotes ?? []) {
        const key = JSON.stringify([row.accession_number, id]);
        const text = footnoteTexts.get(row.accession_number)?.get(id);
        if (text !== undefined && !citedTexts.has(key)) {
          citedTexts.set(key, { accession_number: row.accession_number, id, text });
        }
      }
    }
    // With no dataset to hold them, the rows `limit` cut are reached only by reading their
    // filing date again, so the way on resumes there in place of the one past the scan (#261).
    const wayOn =
      !dataset && transactions.length > limit
        ? cutContinuation({
            dates: transactions.map((t) => t.filing_date),
            limit,
            overCapScan: overCapDate ? scanCap : undefined,
            scanFillLimit: bridge ? 0 : INSIDER_FILING_SCAN_CAP / FILINGS_PER_TRANSACTION,
            olderBefore: (date) =>
              filingBatch.some((filing) => filing.filingDate < date) ||
              Boolean(walk?.truncated) ||
              (!dateWindow && submissions.filings.files.length > 0),
          })
        : continuation;
    if (transactions.length > 0 && scannedThrough) {
      // Filings naming another issuer are this filer's own trades, which the other role reads (#260).
      const closing = [
        filingsOtherIssuer > 0 &&
          otherIssuerSentence(filingsOtherIssuer, `the ${filingsScanned} Form 4 filings scanned`),
        ...amendmentSentences(
          amendments,
          new Set(transactions.map((row) => row.accession_number)),
          { scannedThrough, filedAfter, filedBefore },
        ),
        repeatedNote,
        unreadableNote,
        wayOn,
      ];
      const sentences = (...parts: Array<string | false | undefined>) =>
        parts.filter(Boolean).join(' ');
      if (transactions.length > limit) {
        ctx.enrich.truncated({
          shown: inlineTransactions.length,
          cap: limit,
          guidance: sentences(
            dataset
              ? dataframeGuidance(dataset)
              : limit < INLINE_TRANSACTION_CAP
                ? `Raise limit (at most ${INLINE_TRANSACTION_CAP} inline), or narrow with filed_after, filed_before, or transaction_type.`
                : 'Narrow with filed_after, filed_before, or transaction_type to reach the rest.',
            ...closing,
          ),
        });
      } else {
        const notice = sentences(dataset && dataframeGuidance(dataset), ...closing);
        if (notice) ctx.enrich.notice(notice);
      }
    }

    ctx.log.info('Insider transactions retrieved', {
      cik: match.cik,
      role: input.role,
      filingsScanned,
      filingsRead,
      filingsOtherIssuer,
      transactionCount: transactions.length,
      returned: inlineTransactions.length,
      filter: input.transaction_type,
      datasetName: dataset?.name,
    });

    return {
      issuer_name: companyName,
      issuer_cik: match.cik,
      issuer_ticker: issuerTicker,
      ...(ownerRole && { role: 'reporting_owner' as const }),
      transactions: inlineTransactions,
      ...(openMarket.length > 0 && { open_market_by_month: openMarket }),
      ...(citedTexts.size > 0 && { footnote_texts: [...citedTexts.values()] }),
      filings_scanned: filingsScanned,
      filings_other_issuer: filingsOtherIssuer,
      ...(historyThrough && { history_scanned_through: historyThrough }),
      dataset,
    };
  },

  format: (result) => {
    const otherIssuer = result.filings_other_issuer;
    const otherIssuerNote =
      otherIssuer > 0
        ? `; ${otherIssuer} ${otherIssuer === 1 ? 'names another issuer and contributes' : 'name another issuer and contribute'} none`
        : '';
    const owner = result.role === 'reporting_owner';
    // Names and titles are SEC or filer text, escaped to read back as written.
    const lines: string[] = [
      `**Insider Transactions** — ${escapeMarkdownInline(result.issuer_name)} (CIK ${result.issuer_cik}${result.issuer_ticker ? `, ${result.issuer_ticker}` : ''})${owner ? ' as reporting owner' : ''}`,
      `${result.transactions.length} transaction(s) from ${result.filings_scanned} Form 4 filing(s) scanned${otherIssuerNote}${owner ? ' (role: reporting_owner)' : ''}`,
    ];

    if (result.open_market_by_month) {
      const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
      // A month without a trade on one side has no person or amount to state there.
      const side = (trades: number, trade: string, people: string, usd: number | undefined) =>
        trades === 0
          ? count(0, trade)
          : `${count(trades, trade)} by ${people}, ${usd === undefined ? 'amount not stated' : `${formatUsd(usd)} (${formatUsd(usd, 'exact')})`}`;
      const since = result.history_scanned_through;
      lines.push(
        '',
        `Open-market trades by month${since ? `, from Form 4s filed since ${since}` : ''}:`,
      );
      for (const m of result.open_market_by_month) {
        lines.push(
          `${m.month}: ${side(m.purchases, 'purchase', count(m.buyers, 'buyer'), m.purchased_usd)} | ${side(m.sales, 'sale', count(m.sellers, 'seller'), m.sold_usd)}`,
        );
      }
      if (
        result.open_market_by_month.some(
          (m) =>
            (m.purchases > 0 && m.purchased_usd === undefined) ||
            (m.sales > 0 && m.sold_usd === undefined),
        )
      ) {
        lines.push(
          "An amount is not stated where a trade has no size, or no price in USD that can be one share's.",
        );
      }
      lines.push('');
    }

    // One legend rather than a per-row tag: every row spells the direction out
    // as "shares acquired" / "shares disposed", and repeating the raw enum on
    // each line would grow the rendered text without adding information.
    if (result.transactions.length > 0) {
      lines.push('Direction: "shares acquired" = acquire, "shares disposed" = dispose.');
    }

    for (const tx of result.transactions) {
      lines.push('');
      const sharesStr =
        tx.shares_traded !== undefined
          ? tx.direction === 'dispose'
            ? `${groupedDigits(tx.shares_traded)} shares disposed`
            : `${groupedDigits(tx.shares_traded)} shares acquired`
          : 'shares not reported';
      const priceStr =
        tx.price_per_share !== undefined ? `@ $${fixedPoint(tx.price_per_share, 2)}` : '';
      const ownedStr =
        tx.shares_owned_after !== undefined
          ? ` | owns ${groupedDigits(tx.shares_owned_after)} after`
          : '';
      const derivStr = tx.is_derivative ? ' [derivative]' : '';
      const ownershipStr = tx.ownership_nature
        ? ` (${tx.ownership_type ?? 'indirect'}: ${escapeMarkdownInline(tx.ownership_nature)})`
        : tx.ownership_type
          ? ` (${tx.ownership_type})`
          : '';

      const person = { cik: tx.reporting_person_cik, relationship: tx.relationship };
      lines.push(
        `**${escapeMarkdownInline(tx.reporting_person)}** ${ownerDetail(person, escapeMarkdownInline)}${issuerClause(tx)} — ${tx.transaction_type}${derivStr}`,
      );
      if (tx.joint_filers) {
        lines.push(
          `Joint filers: ${tx.joint_filers.map((owner) => jointFilerLabel(owner, escapeMarkdownInline)).join('; ')}`,
        );
      }
      const txDate = tx.transaction_date ?? 'transaction date not reported';
      const periodStr = tx.period_of_report ? ` | report period: ${tx.period_of_report}` : '';
      lines.push(
        `${txDate} | ${escapeMarkdownInline(tx.security_title)} | ${sharesStr} ${priceStr}${ownedStr}${ownershipStr}${periodStr}`,
      );
      const terms = derivativeTermsLine(tx);
      if (terms) lines.push(terms);
      const amendsStr = tx.amends_filing_date
        ? ` | Amends: Form 4 filed ${tx.amends_filing_date}`
        : '';
      const amendedStr = tx.amended_by ? ` | Amended by: ${tx.amended_by}` : '';
      const planStr = tx.rule10b5_1 === undefined ? '' : ` | Rule 10b5-1: ${tx.rule10b5_1}`;
      const swapStr = tx.equity_swap === undefined ? '' : ` | Equity swap: ${tx.equity_swap}`;
      lines.push(
        `Code: ${tx.transaction_code} | Form ${tx.form} | Filed: ${tx.filing_date} [${tx.accession_number}]${amendsStr}${amendedStr}${planStr}${swapStr}`,
      );
      if (tx.footnotes) {
        lines.push(
          `Footnotes: ${tx.footnotes.map((ref) => footnoteLabel(ref, escapeMarkdownInline)).join(', ')}`,
        );
      }
    }

    if (result.history_scanned_through) {
      lines.push(`\nHistory scanned through: ${result.history_scanned_through}`);
    }

    if (result.dataset) {
      const truncatedNote = result.dataset.truncated
        ? ' (truncated — more Form 4 filings may exist beyond those scanned)'
        : '';
      lines.push(
        `\nDataset: ${result.dataset.name} (${result.dataset.row_count} rows, expires ${result.dataset.expires_at})${truncatedNote} — query with secedgar_dataframe_query.`,
      );
    }

    // Footnote texts, grouped by filing, go last: a line after a quote without a blank
    // line between would continue it (#285).
    let group: string | undefined;
    for (const note of result.footnote_texts ?? []) {
      if (note.accession_number !== group) {
        group = note.accession_number;
        lines.push('', `Footnotes in ${note.accession_number}:`);
      }
      lines.push('', `${escapeMarkdownInline(note.id)}:`, ...blockquote(note.text));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** `secedgar_get_insider_transactions` as this deployment's `EDGAR_CLAMP_OVERSIZED_LIMITS` builds it. */
export function createGetInsiderTransactionsTool(options: LimitClampOptions) {
  return withLimitClamps(getInsiderTransactionsTool, [transactionsLimit], options);
}
