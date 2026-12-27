/**
 * @fileoverview Parses a large XML document slice by slice, giving the event loop a turn after
 * each one. An XBRL instance can run past 40 million characters, and one process answers every
 * caller, so a parse never holds the thread for longer than a slice takes.
 * @module services/edgar/xml-slices
 */

import { setImmediate as nextTurn } from 'node:timers/promises';
import { Parser } from 'htmlparser2';
import { localName } from './xml-nodes.js';

/** Characters parsed between two turns of the event loop. */
export const XML_SLICE_CHARS = 65_536;

/**
 * Deepest nesting read. The parser searches its stack of open elements on every close, so an
 * unbounded depth would cost more than linear time. The deepest instance measured nests 9.
 */
const MAX_DEPTH = 512;

/** The document isn't XML of the kind asked for, or ends before its root element closes. */
export class UnreadableXmlError extends Error {
  override readonly name = 'UnreadableXmlError';
}

/** What a reader is told, in document order. `depth` is 1 for the root element. */
export interface XmlEvents {
  onClose(name: string, depth: number): void;
  onOpen(name: string, attributes: Record<string, string>, depth: number): void;
  onText(text: string): void;
}

/**
 * Parses a document handed over in pieces of any size, whose root element has the local name
 * `root`, and tells `events` about every element and text run. Rejects with the signal's reason
 * once it fires, checked before each slice, and with {@link UnreadableXmlError} for another
 * root, a document cut short, or one nested too deep.
 */
export class XmlSliceParser {
  readonly #parser: Parser;
  readonly #root: string;
  readonly #signal: AbortSignal;
  #closed = false;
  #depth = 0;
  #sinceTurn = 0;

  constructor(root: string, events: XmlEvents, signal: AbortSignal) {
    this.#root = root;
    this.#signal = signal;
    this.#parser = new Parser(
      {
        onopentag: (name, attributes) => {
          this.#depth++;
          if (this.#depth === 1 && localName(name) !== root) {
            throw new UnreadableXmlError(`The document opens with <${name.slice(0, 80)}>.`);
          }
          if (this.#depth > MAX_DEPTH) throw new UnreadableXmlError('The document nests too deep.');
          events.onOpen(name, attributes, this.#depth);
        },
        ontext: (text) => events.onText(text),
        onclosetag: (name, implied) => {
          events.onClose(name, this.#depth);
          this.#depth--;
          if (this.#depth === 0) this.#closed = !implied;
        },
      },
      { xmlMode: true },
    );
  }

  /** Parse the next piece, with a turn of the event loop each {@link XML_SLICE_CHARS} characters. */
  async write(text: string): Promise<void> {
    for (let at = 0; at < text.length; ) {
      this.#signal.throwIfAborted();
      const slice = text.slice(at, at + XML_SLICE_CHARS - this.#sinceTurn);
      this.#parser.write(slice);
      at += slice.length;
      this.#sinceTurn += slice.length;
      if (this.#sinceTurn >= XML_SLICE_CHARS) {
        this.#sinceTurn = 0;
        await nextTurn();
      }
    }
  }

  /** Close the document once its last piece is in. */
  end(): void {
    this.#signal.throwIfAborted();
    this.#parser.end();
    if (!this.#closed) {
      throw new UnreadableXmlError(`The document ends before its <${this.#root}> does.`);
    }
  }
}

/**
 * `text` in memory of its own. A slice keeps the whole string it was cut from alive, so one name
 * kept in a cache would hold its entire document there.
 */
export function detached(text: string): string {
  return Buffer.from(text).toString();
}
