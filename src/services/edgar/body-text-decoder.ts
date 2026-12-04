/**
 * @fileoverview Turns a response body's bytes into text in the charset the response
 * declares (#273). SEC serves its Form 144 rendering as ISO-8859-1, declared only by a
 * `<meta>` tag, and a UTF-8 decode reads each of its no-break-space bytes as U+FFFD.
 * @module services/edgar/body-text-decoder
 */

/**
 * How a read decodes its body: `utf-8` whatever the response declares (JSON, which
 * RFC 8259 fixes as UTF-8), or `declared`, in the charset the response declares.
 */
export type BodyCharset = 'utf-8' | 'declared';

/** How far into a body a `<meta>` charset counts: the WHATWG prescan's bound. */
const META_PRESCAN_BYTES = 1024;

/** A `charset` parameter on a `Content-Type` header value. */
const HEADER_CHARSET = /;\s*charset\s*=\s*(?:"([^"]*)"|([^\s;]+))/i;

/** A comment, closed or running to the end of the prescanned head. */
const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/** A `<meta>` start tag up to its `>`, or to the end of the prescanned head. */
const META_TAG = /<meta[\s/][^>]*/gi;

/** The label a `<meta>` names: its `charset` attribute, or `charset=` in its `http-equiv` content. */
const META_CHARSET = /\bcharset\s*=\s*["']?([^\s"';>/]+)/i;

const EMPTY = new Uint8Array(0);

/**
 * A body's bytes as text, chunk by chunk. A `utf-8` read decodes UTF-8 from the first
 * byte. A `declared` read decodes in the `Content-Type` header's charset, else the
 * charset a `<meta>` in the body's first {@link META_PRESCAN_BYTES} bytes names, else
 * UTF-8 — each label read through `TextDecoder`'s table, so `iso-8859-1` decodes as
 * windows-1252 as browsers read it, and a label the table lacks is passed over. With no
 * header charset the head is held undecoded until the prescan has its bytes or the body
 * ends; a read that settles early (a head read, which checks its cutoff after every
 * chunk) decides on its first chunk, so it stops where a UTF-8 read would. UTF-8 stays
 * non-fatal: an invalid byte reads as U+FFFD.
 */
export class BodyTextDecoder {
  #decoder: TextDecoder | undefined;
  #head: Uint8Array = EMPTY;
  readonly #settlesEarly: boolean;

  constructor(charset: BodyCharset, contentType: string | null, settlesEarly: boolean) {
    this.#decoder =
      charset === 'utf-8' ? new TextDecoder() : headerCharsetDecoder(contentType ?? '');
    this.#settlesEarly = settlesEarly;
  }

  /** The text `chunk` completes; empty while the head is held. */
  push(chunk: Uint8Array): string {
    if (this.#decoder) return this.#decoder.decode(chunk, { stream: true });
    this.#head = this.#head.byteLength === 0 ? chunk : joinBytes(this.#head, chunk);
    return this.#settlesEarly || this.#head.byteLength >= META_PRESCAN_BYTES ? this.settle() : '';
  }

  /** The held head's text, its decoder chosen from it; empty when nothing is held. */
  settle(): string {
    return this.#choose().text;
  }

  /** The rest of the text at the body's end. */
  end(): string {
    const { decoder, text } = this.#choose();
    return text + decoder.decode();
  }

  #choose(): { decoder: TextDecoder; text: string } {
    if (this.#decoder) return { decoder: this.#decoder, text: '' };
    const decoder = metaCharsetDecoder(this.#head) ?? new TextDecoder();
    const text = decoder.decode(this.#head, { stream: true });
    this.#decoder = decoder;
    this.#head = EMPTY;
    return { decoder, text };
  }
}

/** The decoder for a `Content-Type` value's charset, or `undefined` when it names none `TextDecoder` knows. */
function headerCharsetDecoder(contentType: string): TextDecoder | undefined {
  const match = HEADER_CHARSET.exec(contentType);
  const label = match?.[1] ?? match?.[2];
  return label === undefined ? undefined : decoderFor(label);
}

/**
 * The decoder for the first `<meta>` charset in `bytes`' first {@link META_PRESCAN_BYTES}
 * bytes that `TextDecoder` knows, comments skipped, or `undefined`. A `<meta>` this scan
 * can read is not UTF-16, so a UTF-16 label reads as UTF-8, as browsers read it.
 */
function metaCharsetDecoder(bytes: Uint8Array): TextDecoder | undefined {
  // One char per byte: tags read as written whatever the body's charset, since every one SEC uses is ASCII-compatible.
  const head = String.fromCharCode(...bytes.subarray(0, META_PRESCAN_BYTES)).replace(COMMENT, '');
  for (const [tag] of head.matchAll(META_TAG)) {
    const label = META_CHARSET.exec(tag)?.[1];
    const decoder = label === undefined ? undefined : decoderFor(label);
    if (decoder) return decoder.encoding.startsWith('utf-16') ? new TextDecoder() : decoder;
  }
  return undefined;
}

/** A decoder for `label`, or `undefined` for a label `TextDecoder`'s table does not know. */
function decoderFor(label: string): TextDecoder | undefined {
  try {
    return new TextDecoder(label);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function joinBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.byteLength + b.byteLength);
  joined.set(a);
  joined.set(b, a.byteLength);
  return joined;
}
