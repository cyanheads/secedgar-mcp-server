/**
 * @fileoverview Tag-name lookup helpers shared by the SEC XML parsers. SEC ships the
 * same logical document under a default namespace on some filings and a prefixed one
 * on others (`<infoTable>` vs `<ns1:infoTable>`), so every lookup here matches on the
 * local name and ignores whatever prefix the filer used. htmlparser2's `xmlMode`
 * performs no DTD or external-entity expansion, so parsing untrusted filer XML is not
 * an XXE sink.
 * @module services/edgar/xml-nodes
 */

import type { AnyNode, Element } from 'domhandler';
import { findAll, findOne, textContent } from 'domutils';

/** A tag name without its namespace prefix, in the filer's own case: `ns1:infoTable` → `infoTable`. */
export function localName(name: string): string {
  const colon = name.lastIndexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

/**
 * Predicate matching any element whose local tag name equals `tagName`, whatever its case. Each
 * lookup runs it on every node it passes, so a local name of another length is turned away
 * before any string is built.
 */
export function isTag(tagName: string): (node: AnyNode) => node is Element {
  const wanted = tagName.toLowerCase();
  return (node): node is Element => {
    if (node.type !== 'tag') return false;
    const { name } = node;
    const start = name.length - wanted.length;
    return (start === 0 || name[start - 1] === ':') && name.slice(start).toLowerCase() === wanted;
  };
}

/**
 * First descendant element with this local tag name, or undefined.
 *
 * Every lookup here takes an optional parent and answers "absent" for one, because a filer
 * omitting an outer element is ordinary — a caller reading a nested field would otherwise
 * guard each level by hand for a result these already return.
 */
export function findTag(
  nodes: AnyNode[] | undefined,
  tagName: string,
  recurse = true,
): Element | undefined {
  if (!nodes) return;
  return findOne(isTag(tagName), nodes, recurse) ?? undefined;
}

/** Every descendant element with this local tag name, in document order. */
export function findTags(nodes: AnyNode[] | undefined, tagName: string): Element[] {
  return nodes ? findAll(isTag(tagName), nodes) : [];
}

/** Trimmed text of the first descendant with this tag name, or undefined when absent or blank. */
export function childText(parent: Element | undefined, tagName: string): string | undefined {
  const child = findTag(parent?.children, tagName);
  if (!child) return;
  return textContent(child).trim() || undefined;
}

/** Trimmed text of every descendant with this tag name, skipping blanks. */
export function childTexts(parent: Element | undefined, tagName: string): string[] {
  const out: string[] = [];
  for (const el of findTags(parent?.children, tagName)) {
    const text = textContent(el).trim();
    if (text) out.push(text);
  }
  return out;
}

/**
 * First direct child with this tag name, or undefined. The lookups above search every
 * descendant, so on an element that nests another of its own kind they can answer with the
 * nested one's field; this one and the two below never leave the parent's own children.
 */
export function directTag(parent: Element | undefined, tagName: string): Element | undefined {
  return findTag(parent?.children, tagName, false);
}

/** Trimmed text of the first direct child with this tag name, or undefined when absent or blank. */
export function directText(parent: Element | undefined, tagName: string): string | undefined {
  const child = directTag(parent, tagName);
  return child && (textContent(child).trim() || undefined);
}

/** Value of `attr` on the first direct child with this tag name, or undefined when absent or blank. */
export function directAttr(
  parent: Element | undefined,
  tagName: string,
  attr: string,
): string | undefined {
  return directTag(parent, tagName)?.attribs[attr]?.trim() || undefined;
}

/** First child that is an element, whatever its name: the one an `xs:choice` was filled with. */
export function firstElement(parent: Element | undefined): Element | undefined {
  return parent?.children.find((node): node is Element => node.type === 'tag');
}

/** Parse a numeric string, tolerating thousands separators. Undefined when not finite. */
export function parseNumber(value: string | undefined): number | undefined {
  if (!value) return;
  const n = Number(value.replace(/,/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

/**
 * The day of an xs:date as YYYY-MM-DD, which is its first ten characters: a timezone suffix may
 * follow (`2026-05-29-05:00`). Undefined for text that is no such date.
 */
export function xsDate(text: string | undefined): string | undefined {
  return text?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
}

/** SEC cover pages date fields as MM/DD/YYYY; normalize to YYYY-MM-DD, else undefined. */
export function toIsoDate(value: string | undefined): string | undefined {
  if (!value) return;
  const m = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[1]}-${m[2]}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}
