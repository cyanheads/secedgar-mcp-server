/**
 * @fileoverview The name a saved filing document takes: the caller's, checked, or one built from
 * the accession number and the document's own.
 * @module mcp-server/tools/save-file-name
 */

import { extname } from 'node:path';

/** The longest name a file system takes: ext4 counts 255 bytes, so characters are counted as UTF-8. */
const MAX_NAME_BYTES = 255;

/**
 * What a caller's name may not hold, each with how the refusal puts it. One rule on every
 * platform, so a folder synced to Windows stays readable there.
 */
const REFUSED: ReadonlyArray<readonly [RegExp, string]> = [
  [/[/\\]/, 'holds a slash or backslash; the folder is fixed by the server'],
  [/\.\./, 'holds two dots in a row'],
  [/[<>:"|?*]/, 'holds one of < > : " | ? *, which Windows does not allow'],
  // Variation selectors are ignorable too, but an emoji typed on a Mac carries one.
  [
    /[\p{C}\p{Zl}\p{Zp}]|(?!\p{Variation_Selector})\p{Default_Ignorable_Code_Point}/u,
    'holds a control or invisible character',
  ],
  [/^\./, 'starts with a dot'],
  [/\.$/, 'ends with a dot'],
  [
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i,
    'is a device name on Windows',
  ],
];

/** Why a caller's `filename` is refused, as the rest of a sentence about it; `undefined` when it is fine. */
export function fileNameProblem(filename: string): string | undefined {
  return REFUSED.find(([pattern]) => pattern.test(filename))?.[1];
}

/** Whether `name` is too long to be a file's, extension included. */
export function isTooLong(name: string): boolean {
  return Buffer.byteLength(name) > MAX_NAME_BYTES;
}

/** Extensions that name one kind of file, so a caller's spelling of either is kept. */
const SAME_KIND = [
  ['.htm', '.html'],
  ['.jpg', '.jpeg'],
  ['.tif', '.tiff'],
];

/** The path the submissions feed records SEC's rendering of an XML form under. */
const RENDERING_FOLDER = /^xsl[^/]+\//;

/**
 * The name `document` is saved under: `filename` with the document's extension when it has none
 * for that kind of file, else `<accession>_<document>`, or the document's own name when that
 * starts with the accession number. SEC's rendering of an XML form is HTML, whatever its path says.
 */
export function saveFileName(
  accessionNumber: string,
  document: string,
  filename: string | undefined,
): string {
  const rendering = RENDERING_FOLDER.test(document);
  // SEC's own names need no change. A separator in one would leave the folder.
  const listed = document.replace(RENDERING_FOLDER, '').replace(/[^\p{L}\p{N}._-]+/gu, '_');
  const extension = rendering ? '.html' : extname(listed);
  if (filename) {
    const kinds = SAME_KIND.find((kind) => kind.includes(extension.toLowerCase())) ?? [extension];
    const lower = filename.toLowerCase();
    return kinds.some((kind) => lower.endsWith(kind.toLowerCase()))
      ? filename
      : `${filename}${extension}`;
  }
  const name = rendering ? listed.replace(/(?:\.[^.]*)?$/, '.html') : listed;
  return name.startsWith(accessionNumber) ? name : `${accessionNumber}_${name}`;
}
