/**
 * @fileoverview The form types a caller's `forms` filter names, read once per call by
 * every tool that takes one, and what the call's `notice` says about that reading. EDGAR
 * matches a form name exactly, so a spelling it does not use finds nothing and looks like
 * an answer (#335).
 * @module mcp-server/tools/form-filter
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';

/**
 * The form types callers filter on most, as EDGAR's indexes name them. EDGAR has used over
 * 500 names, so one missing here is unfamiliar, never invalid. No two are equal once hyphens
 * and spaces are ignored; `NT N-CEN` and `NT-NCEN`, the one pair in EDGAR that is, stay out.
 */
export const COMMON_FORMS: readonly string[] = [
  ['10-K', '10-Q', '8-K', '6-K', '20-F', '40-F', '10-KT', '10-QT', '10-K405', '11-K'],
  // SEC calls these Form 10-KSB, 10-QSB, and 10-SB.
  ['10KSB', '10KSB40', '10QSB', '10SB12B', '10SB12G'],
  ['10-12B', '10-12G', '8-A12B', '8-A12G', '3', '4', '5', '144', 'D', '13F-HR', '13F-NT'],
  ['SCHEDULE 13D', 'SCHEDULE 13G', 'SC 13D', 'SC 13G', 'SC TO-T', 'SC TO-I', 'SC 13E3'],
  ['SC 14D9', 'DEF 14A', 'DEFA14A', 'DEFM14A', 'DEFC14A', 'PRE 14A', 'PREM14A', 'DEF 14C'],
  ['S-1', 'S-3', 'S-3ASR', 'S-4', 'S-8', 'S-11', 'F-1', 'F-3', 'F-4', 'F-6', 'F-10'],
  ['424B1', '424B2', '424B3', '424B4', '424B5', 'FWP', 'N-CSR', 'N-CSRS', 'N-PX', 'N-CEN'],
  ['NPORT-P', 'N-1A', '485BPOS', '497', '497K', 'NT 10-K', 'NT 10-Q', 'ARS', 'SD'],
  ['CORRESP', 'UPLOAD'],
].flat();

/** A form name without the hyphens and spaces spellings differ in, its `/A` apart. */
function formKey(form: string): { amendment: string; key: string } {
  const compact = form.replace(/[\s\p{Pd}]+/gu, '');
  return compact.endsWith('/A')
    ? { key: compact.slice(0, -2), amendment: '/A' }
    : { key: compact, amendment: '' };
}

const COMMON_BY_KEY = new Map(COMMON_FORMS.map((form) => [formKey(form).key, form]));

/**
 * `Form 4`, `Forms 3`, `Form-4`, and `Form4` without the word. Touching the name, it counts only
 * before a digit or a common form, so a name that merely starts with those letters stays whole.
 */
function withoutFormWord(value: string): string {
  const spaced = value.replace(/^FORMS?\s[\s\p{Pd}]*/u, '');
  if (spaced !== value) return spaced || value;
  const touching = value.replace(/^FORM\p{Pd}?/u, '');
  return /^\d/.test(touching) || COMMON_BY_KEY.has(formKey(touching).key) ? touching : value;
}

/** Every form the filter names, in order: as typed, and as EDGAR names it. */
function readForms(forms: readonly string[] | undefined): Array<{ form: string; typed: string }> {
  // No form name holds a comma, so one separates names, as it does in EDGAR's own parameter.
  return (forms ?? [])
    .flatMap((element) => element.split(','))
    .map((element) => element.trim())
    .filter((typed) => typed !== '')
    .map((typed) => {
      const named = withoutFormWord(typed.toUpperCase());
      const { key, amendment } = formKey(named);
      const common = COMMON_BY_KEY.get(key);
      return { typed, form: common ? `${common}${amendment}` : named };
    });
}

/**
 * The form types to search for; `undefined` when none is named, so a form client's blank
 * element reads as no filter rather than a form named "" (#194). EDGAR form types carry no
 * lowercase letter, and EFTS matches them case-sensitively, so the uppercase spelling is the
 * one every route matches. A leading "Form" goes, and a value equal to one of
 * {@link COMMON_FORMS} but for hyphens and spaces becomes it, keeping any `/A` (#335). Every
 * other value passes as typed.
 */
export function normalizeFormFilter(forms: readonly string[] | undefined): string[] | undefined {
  const named = readForms(forms).map(({ form }) => form);
  return named.length > 0 ? named : undefined;
}

/**
 * The common form a word or two of search text names (`10K`, `Form 4`, `DEF 14A`), its `/A` kept,
 * or `undefined`. Only a name holding both a digit and a letter counts: `3`, `144`, and `ARS` are
 * forms too, but stand for other things in a text.
 */
export function commonForm(text: string): string | undefined {
  if (!/\d/.test(text) || !/\p{L}/u.test(text)) return;
  const [read] = readForms([text]);
  return read && COMMON_BY_KEY.has(formKey(read.form).key) ? read.form : undefined;
}

/** The common forms that start or end with a form that is not one, its `/A` kept. */
export function nearForms(form: string): string[] {
  const { key, amendment } = formKey(form);
  if (!key || COMMON_BY_KEY.has(key)) return [];
  return [...COMMON_BY_KEY]
    .filter(([common]) => common.startsWith(key) || common.endsWith(key))
    .map(([, common]) => `${common}${amendment}`);
}

/** The writers a call with a `forms` filter emits every notice through; see {@link formNotices}. */
export type FormNotices = ReturnType<typeof formNotices>;

/**
 * Write a call's `notice` around what its `forms` filter was read as (#335). `notice` keeps only
 * the last text written, `truncated` guidance included, so the reading of a respelled form is
 * written at once and opens every text that follows. A result with no match closes on the common
 * forms near a name that is not one. A filter spelled as EDGAR spells it, letter case and outer
 * spaces aside, adds nothing. Each `text` is authored Markdown.
 */
export function formNotices(
  { enrich }: Pick<Context, 'enrich'>,
  forms: readonly string[] | undefined,
) {
  const read = readForms(forms);
  const respelled = new Map(
    read
      .filter(({ typed, form }) => typed.toUpperCase() !== form)
      .map(({ typed, form }) => [typed, form]),
  );
  const readings = [...respelled].map(
    ([typed, form]) => `"${escapeMarkdownInline(typed)}" as ${escapeMarkdownInline(form)}`,
  );
  const reading = readings.length > 0 ? [`Read forms ${readings.join(', ')}.`] : [];

  const near = [...new Set(read.map(({ form }) => form))].flatMap((form) => {
    const forms = nearForms(form);
    return forms.length > 0 ? [`like "${escapeMarkdownInline(form)}": ${forms.join(', ')}`] : [];
  });
  const suggestion = near.length > 0 ? [`Common forms ${near.join('; ')}.`] : [];

  const [alone] = reading;
  if (alone) enrich.notice(alone);
  return {
    /** Write `text` at once, and open every notice after it with it. */
    open: (text: string) => {
      reading.push(text);
      enrich.notice(reading.join(' '));
    },
    /** A notice on a result that matched something. */
    notice: (text: string) => enrich.notice([...reading, text].join(' ')),
    /** The notice of a result nothing matched. */
    noMatch: (text: string) => enrich.notice([...reading, text, ...suggestion].join(' ')),
    truncated: ({ shown, cap, guidance }: { shown: number; cap: number; guidance: string }) =>
      enrich.truncated({ shown, cap, guidance: [...reading, guidance].join(' ') }),
  };
}
