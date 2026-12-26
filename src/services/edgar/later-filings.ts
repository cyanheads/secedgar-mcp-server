/**
 * @fileoverview Finds the filings in a filer's submissions feed that amend or withdraw the one read.
 * @module services/edgar/later-filings
 */

import type { FilingsRecent } from './types.js';

/**
 * Periodic reports whose amendment (`<form>/A`) carries the original's period of
 * report as its feed `reportDate` (#268): checked on GoPro's and Tesla's 10-K/A,
 * GoPro's 10-Q/A, KalVista's 10-KT/A, Shorepower's 10-QT/A, Cosan's 20-F/A, and
 * Americas Gold & Silver's two 40-F/As. Their Exchange Act file number is shared
 * by every 10-K, 10-Q, and 8-K, so it identifies nothing.
 */
const PERIODIC_FORMS = new Set(['10-K', '10-KT', '10-Q', '10-QT', '20-F', '40-F']);
/**
 * Securities Act registration statements whose amendments (`<form>/A`) and
 * withdrawal (`RW`) carry their `333-` file number (#268), in each filer's feed
 * that filer's own number, suffixed for a co-registrant (#282). Other rows under
 * that number — EFFECT, 424B prospectuses, POS AM — are not amendments of it. An
 * N-2/A as often carries only an `811-` number, so N-2 is left out.
 */
const REGISTRATION_FORMS = new Set([
  'S-1',
  'S-3',
  'S-4',
  'S-11',
  'F-1',
  'F-3',
  'F-4',
  'F-6',
  'F-10',
  'SF-1',
  'SF-3',
]);

/** A filing after the one read that amends or withdraws it (#268). */
export interface LaterFiling {
  accession_number: string;
  filing_date: string;
  form: string;
}

/**
 * Which rows of `recent` follow the filing read (#268). `row`: it is listed, so
 * the rows above its own. `window`: it is dated before the window's first filing
 * `date`, so every row, and nothing filed before `date` was looked at. `date`: the
 * window omits it though it reaches the filing's own filing `date` — the feed can
 * lag a filing just made — so only rows dated after `date` follow it (`past` says
 * whether any is), while a row of that date may precede it: the feed orders a
 * day's rows by acceptance time, which it does not hold for a filing it omits.
 */
type LaterFilingsReach =
  | { from: 'row' }
  | { from: 'window'; date: string }
  | { from: 'date'; date: string; past: boolean };

/**
 * What the feed's recent window shows of filings after the one read (#268):
 * `checked` with what it found, how far it reached, and — for a filing the window
 * omits — the matching rows of its own filing date, whose order against it is
 * unknown; or `unchecked` when the key the rows match on, or the filing date that
 * places an omitted filing among them, could not be read, so nothing was looked
 * for and an empty result would claim what the check never saw.
 */
type LaterFilingsCheck =
  | { kind: 'checked'; filings: LaterFiling[]; sameDay: LaterFiling[]; reach: LaterFilingsReach }
  | { kind: 'unchecked'; missing: 'period' | 'file_number' | 'filing_date' };

/**
 * The filing read, as its feed row records it or, at -1, its own header: the
 * filer's `333-` file number from the party block for the CIK whose feed is read.
 */
interface FilingRead {
  fileNumber: string | undefined;
  filingDate: string | undefined;
  form: string | undefined;
  period: string | undefined;
}

/**
 * The filings in `recent` after the filing at row `idx` that amend or withdraw
 * it, oldest first; undefined for a form the check does not cover. At -1 the
 * window omits the filing, whose facts then come from its own header. Unchecked
 * when the match key is not in reach: a periodic report with no period of report,
 * or a registration statement with no `333-` file number, or a feed whose rows
 * record no file numbers. Rows match the key exactly, so a co-registrant's
 * suffixed number never matches its base. An amendment is read by its base form,
 * so a later amendment of an amendment is named. `recent` lists filings newest
 * first — filing date descending, then acceptance time within a day, across ten
 * feeds sampled — so the rows above a listed filing's are those filed after it.
 * Reads only arrays in hand.
 */
export function checkLaterFilings(
  recent: FilingsRecent,
  idx: number,
  filing: FilingRead,
): LaterFilingsCheck | undefined {
  const { form, period, filingDate, fileNumber } = filing;
  const base = form?.replace(/\/A$/, '');
  if (!base) return;
  const periodic = PERIODIC_FORMS.has(base);
  if (!periodic && !REGISTRATION_FORMS.has(base)) return;
  const keys = periodic ? recent.reportDate : recent.fileNumber;
  const key = periodic ? period : fileNumber;
  if (!keys || !key || (!periodic && !key.startsWith('333-'))) {
    return { kind: 'unchecked', missing: periodic ? 'period' : 'file_number' };
  }
  let reach: LaterFilingsReach = { from: 'row' };
  if (idx < 0) {
    if (!filingDate) return { kind: 'unchecked', missing: 'filing_date' };
    const first = recent.filingDate.at(-1);
    reach =
      first !== undefined && filingDate < first
        ? { from: 'window', date: first }
        : { from: 'date', date: filingDate, past: recent.filingDate.some((d) => d > filingDate) };
  }
  const amendment = `${base}/A`;
  const filings: LaterFiling[] = [];
  const sameDay: LaterFiling[] = [];
  for (let i = (idx >= 0 ? idx : recent.accessionNumber.length) - 1; i >= 0; i--) {
    const rowForm = recent.form[i];
    const accession = recent.accessionNumber[i];
    const rowDate = recent.filingDate[i];
    if (keys[i] !== key || accession === undefined || rowDate === undefined) continue;
    if (rowForm !== amendment && (periodic || rowForm !== 'RW')) continue;
    const row = { accession_number: accession, form: rowForm, filing_date: rowDate };
    if (reach.from !== 'date' || rowDate > reach.date) filings.push(row);
    else if (rowDate === reach.date) sameDay.push(row);
  }
  return { kind: 'checked', filings, sameDay, reach };
}

/**
 * The notice naming the later filings and saying what was not looked for:
 * nothing when the check could not run, everything filed before the window for a
 * filing older than it, every later filing for one dated after every row; and
 * naming an omitted filing's same-day amendments as of unknown order. Undefined
 * only when the window holds every filing after this one and none amends it.
 */
export function laterFilingsNotice(check: LaterFilingsCheck): string | undefined {
  if (check.kind === 'unchecked') {
    switch (check.missing) {
      case 'period':
        return 'Amendments of it were not looked for, since its period of report could not be read.';
      case 'file_number':
        return 'Amendments and withdrawals of it were not looked for, since its 333- file number could not be read.';
      case 'filing_date':
        return 'Amendments of it were not looked for, since its filing date could not be read.';
    }
  }
  const { filings, sameDay, reach } = check;
  const sentences: string[] = [];
  if (filings.length > 0) {
    sentences.push(
      `Later filings amend or withdraw this one: ${filings
        .map((f) => `${f.form} ${f.accession_number} (filed ${f.filing_date})`)
        .join(', ')}. Read one by passing its accession_number to secedgar_get_filing.`,
    );
  } else if (reach.from === 'window') {
    sentences.push(`No amendment of it was filed from ${reach.date} on.`);
  } else if (reach.from === 'date') {
    sentences.push(
      reach.past
        ? `No amendment of it was filed after ${reach.date}.`
        : `The filer's submissions feed lists neither this filing nor any filed after ${reach.date}, so later amendments of it were not looked for.`,
    );
  }
  if (reach.from === 'window') {
    sentences.push(`Amendments filed before ${reach.date} were not looked for.`);
  }
  if (sameDay.length > 0 && reach.from === 'date') {
    sentences.push(
      `${sameDay.map((f) => `${f.form} ${f.accession_number}`).join(', ')} ${sameDay.length === 1 ? 'was' : 'were'} filed the same day (${reach.date}); the feed does not show whether before or after this one.`,
    );
  }
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}
