/**
 * @fileoverview Reads the facts of one XBRL instance: each tagged value with its unit, dates,
 * and dimensions, repeats merged. The parse builds no document tree, only a record per fact.
 * @module services/edgar/xbrl-instance
 */

import { localName, xsDate } from './xml-nodes.js';
import { detached, UnreadableXmlError, type XmlEvents, XmlSliceParser } from './xml-slices.js';

/** One axis a fact is broken down by, and where on it the fact sits. */
export interface XbrlDimension {
  /** Prefixed name, `srt:ProductOrServiceAxis`. */
  axis: string;
  /** Prefixed name, `aapl:IPhoneMember`, or a typed member's text. */
  member: string;
}

/** The dates and dimensions a fact holds for. Facts for the same ones share one object. */
export interface XbrlContext {
  /** Sorted by axis; empty for a value of the whole company. */
  dimensions: readonly XbrlDimension[];
  /** The last day of a duration, or the day of a balance. */
  periodEnd: string | undefined;
  /** Absent on a balance. */
  periodStart: string | undefined;
}

interface NumberValue {
  /** Places the value is accurate to, negative left of the point; absent when it is exact. */
  decimals: number | undefined;
  kind: 'number';
  /** Signed and scaled as the filer means it. */
  value: number;
}

type FactValue =
  | NumberValue
  | { kind: 'text'; text: string }
  /** A value written in HTML, of which only the length is kept. */
  | { kind: 'html'; textLength: number }
  /** A value the filer reports as empty. */
  | { kind: 'nil' };

/** One reported fact. */
export type XbrlFact = FactValue & {
  context: XbrlContext;
  tag: string;
  taxonomy: string;
  /** `USD`, `USD/shares`, or a filer's own `aapl:Customer`; absent on text. */
  unit: string | undefined;
};

/** A context or unit named by its ID, which facts can use before the document defines it. */
interface Reference<T> {
  id: string;
  value?: T;
}

interface RawFact {
  context: Reference<XbrlContext>;
  name: FactName;
  unit: Reference<string> | undefined;
  value: FactValue;
}

interface FactName {
  tag: string;
  taxonomy: string;
}

/** The second-level elements a reader can be inside of, as read so far. */
interface OpenFact {
  attributes: Record<string, string>;
  name: string;
}

interface OpenContext {
  dimensions: XbrlDimension[];
  end?: string;
  id: string;
  start?: string;
}

interface OpenUnit {
  denominator: string[];
  id: string;
  numerator: string[];
}

/** The namespaces of plain units, which SEC's own data leaves off too. */
const PLAIN_UNIT = /^(?:iso4217|xbrli):/;

/** An opening tag, which only a value written in HTML holds. */
const HTML_TAG = /<[a-z][^<>]*>/i;

/**
 * Parses an instance handed over in pieces of any size, so its text is never held whole. Yields
 * to the event loop between slices and rejects with the signal's reason once it fires. A
 * document that is not an instance, is cut short, or uses a context or unit it doesn't define
 * fails with {@link UnreadableXmlError}, since what was read of it would pass for the whole.
 */
export class XbrlInstanceParser {
  readonly #reader = new InstanceReader();
  readonly #slices: XmlSliceParser;

  constructor(signal: AbortSignal) {
    this.#slices = new XmlSliceParser('xbrl', this.#reader, signal);
  }

  write(text: string): Promise<void> {
    return this.#slices.write(text);
  }

  /** Every fact in document order, repeats merged ({@link mergeRepeats}), once the last piece is in. */
  finish(): XbrlFact[] {
    this.#slices.end();
    const facts = this.#reader.facts();
    if (facts.length === 0) throw new UnreadableXmlError('The document holds no facts.');
    return mergeRepeats(facts);
  }
}

/** Collects contexts, units, and facts as the document goes by. */
class InstanceReader implements XmlEvents {
  readonly #contextRefs = new Map<string, Reference<XbrlContext>>();
  readonly #unitRefs = new Map<string, Reference<string>>();
  readonly #contexts = new Map<string, XbrlContext>();
  readonly #names = new Map<string, FactName>();
  readonly #strings = new Map<string, string>();
  readonly #facts: RawFact[] = [];

  /** The second-level element being read: one of these, or none. */
  #fact: OpenFact | undefined;
  #context: OpenContext | undefined;
  #unit: OpenUnit | undefined;

  /** The axis of the member being read. A typed one holds its value in a child element. */
  #axis: string | undefined;
  #inDenominator = false;
  #text = '';

  onOpen(name: string, attributes: Record<string, string>, depth: number): void {
    if (this.#fact || this.#axis !== undefined) return;
    this.#text = '';
    const local = localName(name);
    if (depth === 2) {
      const { contextRef, id = '' } = attributes;
      if (contextRef !== undefined) this.#fact = { attributes, name };
      else if (local === 'context') this.#context = { dimensions: [], id };
      else if (local === 'unit') this.#unit = { denominator: [], id, numerator: [] };
    } else if (local === 'explicitMember' || local === 'typedMember') {
      this.#axis = attributes.dimension ?? '';
    } else if (local === 'unitDenominator') {
      this.#inDenominator = true;
    }
  }

  onText(text: string): void {
    if (this.#fact || this.#context || this.#unit) this.#text += text;
  }

  onClose(name: string, depth: number): void {
    if (this.#fact) {
      if (depth === 2) this.#endFact(this.#fact);
    } else if (this.#context) {
      this.#endContextPart(this.#context, localName(name));
    } else if (this.#unit) {
      this.#endUnitPart(this.#unit, localName(name));
    }
  }

  /** The facts read, each with the context and unit it names. */
  facts(): XbrlFact[] {
    return this.#facts.map(({ context, name, unit, value }) => ({
      ...value,
      context: defined(context, 'context'),
      tag: name.tag,
      taxonomy: name.taxonomy,
      unit: unit && defined(unit, 'unit'),
    }));
  }

  #endFact({ attributes, name }: OpenFact): void {
    const { contextRef = '', unitRef } = attributes;
    this.#facts.push({
      context: reference(this.#contextRefs, contextRef),
      name: this.#factName(name),
      unit: unitRef === undefined ? undefined : reference(this.#unitRefs, unitRef),
      value: factValue(this.#text.trim(), attributes),
    });
    this.#fact = undefined;
    this.#text = '';
  }

  #endContextPart(context: OpenContext, part: string): void {
    const text = this.#text.trim();
    switch (part) {
      case 'explicitMember':
      case 'typedMember':
        context.dimensions.push({
          axis: this.#shared(this.#axis ?? ''),
          member: this.#shared(text),
        });
        this.#axis = undefined;
        break;
      case 'startDate':
        context.start = text;
        break;
      case 'endDate':
      case 'instant':
        context.end = text;
        break;
      case 'context':
        reference(this.#contextRefs, context.id).value = this.#sharedContext(context);
        this.#context = undefined;
        break;
    }
  }

  #endUnitPart(unit: OpenUnit, part: string): void {
    if (part === 'measure') {
      const measure = this.#text.trim().replace(PLAIN_UNIT, '');
      (this.#inDenominator ? unit.denominator : unit.numerator).push(measure);
    } else if (part === 'unit') {
      const sides = [unit.numerator, unit.denominator].filter((side) => side.length > 0);
      const name = sides.map((side) => side.join('*')).join('/');
      reference(this.#unitRefs, unit.id).value = this.#shared(name);
      this.#unit = undefined;
      this.#inDenominator = false;
    }
  }

  /** One object for all contexts with these dates and dimensions, however many IDs they have. */
  #sharedContext({ dimensions, end, start }: OpenContext): XbrlContext {
    dimensions.sort((a, b) => (a.axis < b.axis ? -1 : a.axis > b.axis ? 1 : 0));
    const key = JSON.stringify([start, end, ...dimensions.flatMap((d) => [d.axis, d.member])]);
    let context = this.#contexts.get(key);
    if (context === undefined) {
      const day = (text: string | undefined) => {
        const date = xsDate(text);
        return date && this.#shared(date);
      };
      context = { dimensions, periodEnd: day(end), periodStart: day(start) };
      this.#contexts.set(key, context);
    }
    return context;
  }

  #factName(name: string): FactName {
    let split = this.#names.get(name);
    if (split === undefined) {
      const tag = localName(name);
      const taxonomy = name.slice(0, -tag.length - 1);
      split = { tag: this.#shared(tag), taxonomy: this.#shared(taxonomy) };
      this.#names.set(name, split);
    }
    return split;
  }

  /** The one copy kept of a string the document repeats. */
  #shared(text: string): string {
    let copy = this.#strings.get(text);
    if (copy === undefined) {
      copy = detached(text);
      this.#strings.set(copy, copy);
    }
    return copy;
  }
}

function reference<T>(references: Map<string, Reference<T>>, id: string): Reference<T> {
  let found = references.get(id);
  if (found === undefined) {
    found = { id };
    references.set(id, found);
  }
  return found;
}

function defined<T>({ id, value }: Reference<T>, what: string): T {
  if (value === undefined) {
    throw new UnreadableXmlError(`A fact uses ${what} '${id.slice(0, 80)}', which is not defined.`);
  }
  return value;
}

function factValue(text: string, attributes: Record<string, string>): FactValue {
  if (text === '' && isNil(attributes)) return { kind: 'nil' };
  if (attributes.unitRef !== undefined && text !== '') {
    const value = Number(text);
    const decimals = Number.parseInt(attributes.decimals ?? '', 10);
    if (Number.isFinite(value)) {
      return { decimals: Number.isNaN(decimals) ? undefined : decimals, kind: 'number', value };
    }
  }
  return HTML_TAG.test(text)
    ? { kind: 'html', textLength: text.length }
    : { kind: 'text', text: detached(text) };
}

/** Whether `xsi:nil` is set, under whatever prefix the document gives that namespace. */
function isNil(attributes: Record<string, string>): boolean {
  return Object.entries(attributes).some(
    ([name, value]) => localName(name) === 'nil' && (value === 'true' || value === '1'),
  );
}

/**
 * Merge the repeats of each fact: those with one tag, unit, dates, and dimensions whose values
 * agree. A document prints a figure in several tables, rounded differently in some, and the most
 * precise one is kept, where the first stood. Values that disagree are different facts, since
 * filers put two loans to one borrower under one identifier.
 */
function mergeRepeats(facts: XbrlFact[]): XbrlFact[] {
  const contextIds = new Map<XbrlContext, number>();
  const groups = new Map<string, number[]>();
  facts.forEach(({ context, tag, taxonomy, unit = '' }, at) => {
    const id = contextIds.get(context) ?? contextIds.size;
    contextIds.set(context, id);
    const key = `${id} ${unit} ${taxonomy}:${tag}`;
    const group = groups.get(key);
    if (group) group.push(at);
    else groups.set(key, [at]);
  });

  const kept: Array<XbrlFact | undefined> = [...facts];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const members = group.flatMap((at) => {
      const fact = facts[at];
      kept[at] = undefined;
      return fact ? [{ at, fact }] : [];
    });
    for (const { at, fact } of [...agreeingNumbers(members), ...sameValues(members)]) {
      kept[at] = fact;
    }
  }
  return kept.filter((fact) => fact !== undefined);
}

interface PlacedFact {
  at: number;
  fact: XbrlFact;
}

/**
 * The numbers of one group, each run of agreeing ones as its most precise. Read in order of
 * value, a figure and its rounded forms stand next to each other.
 */
function agreeingNumbers(group: PlacedFact[]): PlacedFact[] {
  const runs: Array<{ at: number; fact: XbrlFact & NumberValue }> = [];
  const numbers = group.flatMap(({ at, fact }) => (fact.kind === 'number' ? [{ at, fact }] : []));
  numbers.sort((a, b) => a.fact.value - b.fact.value || a.at - b.at);
  for (const { at, fact } of numbers) {
    const run = runs.at(-1);
    if (run && agree(run.fact, fact)) {
      run.at = Math.min(run.at, at);
      if (halfUnit(fact) < halfUnit(run.fact)) run.fact = fact;
    } else {
      runs.push({ at, fact });
    }
  }
  return runs;
}

/** The text, HTML, and empty values of one group, equal ones once. */
function sameValues(group: PlacedFact[]): PlacedFact[] {
  const first = new Map<string, PlacedFact>();
  for (const placed of group) {
    const { fact } = placed;
    if (fact.kind === 'number') continue;
    const value =
      fact.kind === 'text'
        ? fact.text.replace(/\s+/g, ' ')
        : fact.kind === 'html'
          ? fact.textLength
          : '';
    const key = `${fact.kind} ${value}`;
    if (!first.has(key)) first.set(key, placed);
  }
  return [...first.values()];
}

/** Half of the last place a value is accurate to: how far rounding can have moved it. */
export function halfUnit({ decimals }: NumberValue): number {
  return decimals === undefined ? 0 : 10 ** -decimals / 2;
}

/**
 * Whether two values can be one figure rounded differently: the ranges they were rounded from
 * overlap. Values given to the same precision would have been rounded alike, so those that
 * differ are two figures.
 */
function agree(a: NumberValue, b: NumberValue): boolean {
  if (a.value === b.value) return true;
  if (a.decimals === b.decimals) return false;
  return Math.abs(a.value - b.value) <= (halfUnit(a) + halfUnit(b)) * (1 + 1e-9);
}
