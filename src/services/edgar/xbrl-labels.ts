/**
 * @fileoverview The filer's printed names for the tags, axes, and members of an instance: from
 * SEC's `MetaLinks.json` beside an inline filing, or the label linkbase of an older one.
 * @module services/edgar/xbrl-labels
 */

import { z } from '@cyanheads/mcp-ts-core';
import { textContent } from 'domutils';
import { parseDocument } from 'htmlparser2';
import { localName } from './xml-nodes.js';
import { type XmlEvents, XmlSliceParser } from './xml-slices.js';

/**
 * The label of a prefixed name (`aapl:IPhoneMember`), `undefined` when the filing gives none: the
 * one the filer prints, or with `standard` the one that defines the element.
 */
export type LabelLookup = (name: string, role?: 'standard') => string | undefined;

/** The kind of element, which SEC has filers write after a label and never print. */
const ELEMENT_KIND = /\[(?:member|axis|domain)\]$/i;

/** An element's labels, each absent when the filing gives none. */
interface Labeled {
  /** The short one the filer prints, else the standard one. */
  shown: string | undefined;
  standard: string | undefined;
}

/** Both sources key an element by its ID, `aapl_IPhoneMember`. */
function lookupIn(labels: ReadonlyMap<string, Labeled>): LabelLookup {
  return (name, role) => labels.get(name.replaceAll(':', '_'))?.[role ?? 'shown'];
}

function labeled(terse: string | undefined, standard: string | undefined): Labeled {
  const printed = (label: string | undefined) =>
    label?.replace(ELEMENT_KIND, '').trim() || undefined;
  return { shown: printed(terse || standard), standard: printed(standard) };
}

const metaLinksSchema = z.object({
  instance: z.record(
    z.string(),
    z.object({
      tag: z.record(
        z.string(),
        z.object({
          lang: z
            .record(
              z.string(),
              z.object({
                role: z.object({
                  label: z.string().optional(),
                  terseLabel: z.string().optional(),
                }),
              }),
            )
            .optional(),
        }),
      ),
    }),
  ),
});

/**
 * The labels `MetaLinks.json` gives the elements of `instance` (`aapl-20260926_htm.xml`). The
 * file describes each instance under the inline documents it was built from, joined with
 * spaces, and escapes its text as HTML. Throws for a file of another shape.
 */
export function metaLinksLabels(json: string, instance: string): LabelLookup {
  const { instance: instances } = metaLinksSchema.parse(JSON.parse(json));
  const document = instance.replace(/_htm\.xml$/i, '.htm').toLowerCase();
  const described = Object.entries(instances).find(([documents]) =>
    documents.toLowerCase().split(' ').includes(document),
  );
  const labels = new Map<string, Labeled>();
  for (const [id, { lang }] of Object.entries(described?.[1].tag ?? {})) {
    const languages = Object.entries(lang ?? {});
    const roles = (languages.find(([code]) => isEnglish(code)) ?? languages[0])?.[1].role;
    if (!roles) continue;
    const { shown, standard } = labeled(roles.terseLabel, roles.label);
    labels.set(id, { shown: unescaped(shown), standard: unescaped(standard) });
  }
  return lookupIn(labels);
}

function unescaped(text: string | undefined): string | undefined {
  return text?.includes('&') ? textContent(parseDocument(text, { xmlMode: true })) : text;
}

/**
 * The labels of a label linkbase (`aapl-20180929_lab.xml`). Parsed in slices like an instance,
 * since one runs to megabytes, and fails the same way on a document that isn't a whole linkbase.
 */
export async function linkbaseLabels(xml: string, signal: AbortSignal): Promise<LabelLookup> {
  const reader = new LinkbaseReader();
  const parser = new XmlSliceParser('linkbase', reader, signal);
  await parser.write(xml);
  parser.end();
  const labels = new Map<string, Labeled>();
  for (const [id, { standard, terse }] of reader.elements) {
    labels.set(id, labeled(terse?.text, standard?.text));
  }
  return lookupIn(labels);
}

interface LinkbaseLabel {
  english: boolean;
  text: string;
}

interface ElementLabels {
  standard?: LinkbaseLabel | undefined;
  terse?: LinkbaseLabel | undefined;
}

/** A linkbase can label one element in several languages, in any order: the first English one, else the first. */
function preferred(
  known: LinkbaseLabel | undefined,
  next: LinkbaseLabel | undefined,
): LinkbaseLabel | undefined {
  return known && (known.english || !next?.english) ? known : next;
}

/**
 * Follows a linkbase from elements to labels. A `loc` names an element, a `label` holds text,
 * and a `labelArc` joins the two by names that mean something only inside their `labelLink`.
 */
class LinkbaseReader implements XmlEvents {
  readonly elements = new Map<string, ElementLabels>();

  readonly #locators = new Map<string, string>();
  readonly #resources = new Map<string, ElementLabels>();
  #arcs: Array<{ from: string; to: string }> = [];
  #label: { english: boolean; key: string; role: keyof ElementLabels } | undefined;
  #text = '';

  onOpen(name: string, attributes: Record<string, string>): void {
    const key = attributes['xlink:label'] ?? '';
    switch (localName(name)) {
      case 'loc': {
        const href = attributes['xlink:href'] ?? '';
        this.#locators.set(key, href.slice(href.lastIndexOf('#') + 1));
        break;
      }
      case 'labelArc':
        this.#arcs.push({
          from: attributes['xlink:from'] ?? '',
          to: attributes['xlink:to'] ?? '',
        });
        break;
      case 'label': {
        const role = attributes['xlink:role']?.split('/').at(-1);
        this.#text = '';
        this.#label =
          role === 'terseLabel' || role === 'label'
            ? {
                english: isEnglish(attributes['xml:lang'] ?? 'en'),
                key,
                role: role === 'label' ? 'standard' : 'terse',
              }
            : undefined;
        break;
      }
    }
  }

  onText(text: string): void {
    if (this.#label) this.#text += text;
  }

  onClose(name: string): void {
    const local = localName(name);
    if (local === 'label' && this.#label) {
      const { english, key, role } = this.#label;
      const labels = this.#resources.get(key) ?? {};
      labels[role] = preferred(labels[role], { english, text: this.#text.trim() });
      this.#resources.set(key, labels);
      this.#label = undefined;
    } else if (local === 'labelLink') {
      this.#joinArcs();
    }
  }

  #joinArcs(): void {
    for (const { from, to } of this.#arcs) {
      const id = this.#locators.get(from);
      const labels = this.#resources.get(to);
      if (id === undefined || labels === undefined) continue;
      const known = this.elements.get(id) ?? {};
      known.standard = preferred(known.standard, labels.standard);
      known.terse = preferred(known.terse, labels.terse);
      this.elements.set(id, known);
    }
    this.#arcs = [];
    this.#locators.clear();
    this.#resources.clear();
  }
}

function isEnglish(language: string): boolean {
  return /^en\b/i.test(language);
}
