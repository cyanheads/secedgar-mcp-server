/**
 * @fileoverview Reads the tab-separated tables inside one of SEC's data-set zips. The zip's
 * own directory says where each table starts, so a table is read alone and in any order, and
 * zlib inflates it off the event loop. A table reaches the caller a slice at a time; one that
 * does not match the directory's size and checksum fails at its end, so nothing read from a
 * zip is safe to publish until its last table has been read through.
 * @module services/edgar/mirror/data-set-tables
 */

import { createReadStream } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { basename } from 'node:path';
import { pipeline } from 'node:stream';
import { crc32, createInflateRaw } from 'node:zlib';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

/** Where one file sits inside a zip, from the zip's central directory. */
interface ZipEntry {
  compressedBytes: number;
  crc: number;
  /** Offset of the entry's local header, which precedes its data. */
  headerAt: number;
  method: number;
  /** Uncompressed. */
  sizeBytes: number;
}

const END_OF_DIRECTORY = 0x06_05_4b_50;
const DIRECTORY_ENTRY = 0x02_01_4b_50;
const LOCAL_HEADER = 0x04_03_4b_50;
/** The end record is 22 bytes and a comment of at most 65,535. */
const END_RECORD_BYTES = 22;
const MAX_COMMENT_BYTES = 0xff_ff;
const STORED = 0;
const DEFLATED = 8;

const damaged = (path: string, what: string) =>
  serviceUnavailable(`SEC data set ${basename(path)} ${what}, so none of it was stored`);

async function readAt(file: FileHandle, path: string, position: number, length: number) {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
  if (bytesRead < length) throw damaged(path, 'is cut short');
  return buffer;
}

/**
 * The zip's entries by lowercased file name, whatever folder the zip puts them in. Rejects
 * when the file does not end in a readable zip directory, as a download cut short does not.
 */
export async function zipEntries(path: string): Promise<Map<string, ZipEntry>> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const tail = Math.min(size, END_RECORD_BYTES + MAX_COMMENT_BYTES);
    const end = await readAt(file, path, size - tail, tail);
    let at = tail - END_RECORD_BYTES;
    // The record's last field is its comment's length, so the true record runs exactly to the end.
    while (
      at >= 0 &&
      (end.readUInt32LE(at) !== END_OF_DIRECTORY ||
        at + END_RECORD_BYTES + end.readUInt16LE(at + 20) !== tail)
    ) {
      at--;
    }
    if (at < 0) throw damaged(path, 'has no zip directory at its end');

    const directory = await readAt(
      file,
      path,
      end.readUInt32LE(at + 16),
      end.readUInt32LE(at + 12),
    );
    const entries = new Map<string, ZipEntry>();
    for (let i = 0, next = 0; i < end.readUInt16LE(at + 10); i++) {
      if (next + 46 > directory.length || directory.readUInt32LE(next) !== DIRECTORY_ENTRY) {
        throw damaged(path, 'has an unreadable zip directory');
      }
      const nameEnd = next + 46 + directory.readUInt16LE(next + 28);
      const name = directory.toString('utf8', next + 46, nameEnd);
      entries.set(name.slice(name.lastIndexOf('/') + 1).toLowerCase(), {
        method: directory.readUInt16LE(next + 10),
        crc: directory.readUInt32LE(next + 16),
        compressedBytes: directory.readUInt32LE(next + 20),
        sizeBytes: directory.readUInt32LE(next + 24),
        headerAt: directory.readUInt32LE(next + 42),
      });
      next = nameEnd + directory.readUInt16LE(next + 30) + directory.readUInt16LE(next + 32);
    }
    return entries;
  } finally {
    await file.close();
  }
}

/** Uncompressed bytes parsed per slice: about 2,500 rows of a 13F table, a few milliseconds. */
const SLICE_BYTES = 256 * 1024;

/** The bytes of one entry, inflated, checked against the directory once they have all been read. */
async function* entryBytes(
  path: string,
  table: string,
  { compressedBytes, crc, headerAt, method, sizeBytes }: ZipEntry,
): AsyncGenerator<Buffer> {
  if (method !== DEFLATED && method !== STORED) {
    throw damaged(path, `packs ${table} with unsupported zip method ${method}`);
  }
  if (compressedBytes === 0) {
    if (sizeBytes > 0) throw damaged(path, `holds nothing of ${table}`);
    return;
  }
  const file = await open(path, 'r');
  let start: number;
  try {
    const header = await readAt(file, path, headerAt, 30);
    if (header.readUInt32LE(0) !== LOCAL_HEADER) throw damaged(path, `has no ${table} header`);
    start = headerAt + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  } finally {
    await file.close();
  }
  const packed = createReadStream(path, {
    start,
    end: start + compressedBytes - 1,
    highWaterMark: SLICE_BYTES / 4,
  });
  // A read error destroys the inflater, which hands it to the loop below; leaving the loop destroys both.
  const bytes =
    method === STORED
      ? packed
      : pipeline(packed, createInflateRaw({ chunkSize: SLICE_BYTES }), () => {});
  let read = 0;
  let checksum = 0;
  for await (const chunk of bytes as AsyncIterable<Buffer>) {
    read += chunk.byteLength;
    checksum = crc32(chunk, checksum);
    yield chunk;
  }
  if (read !== sizeBytes || checksum !== crc) {
    throw damaged(path, `holds a ${table} that does not match its own directory`);
  }
}

/** A run of one table's rows, in file order. Every row has a cell for each of `columns`. */
export interface TableSlice {
  /** Column name, as the table's header row spells it, to its index in a row. */
  columns: ReadonlyMap<string, number>;
  rows: string[][];
  table: string;
}

/**
 * Read `tables` (`SUBMISSION.tsv`) out of the zip at `path`, one after another in the order
 * given. Memory stays at a few slices whatever a table's size. A table the zip lacks, a row
 * whose cells do not match the header, or bytes that fail the zip's checksum reject; the last
 * can only come at the table's end. Ends with `signal`'s reason once it aborts.
 */
export async function* readTables(
  path: string,
  tables: readonly string[],
  signal: AbortSignal,
): AsyncGenerator<TableSlice> {
  const entries = await zipEntries(path);
  for (const table of tables) {
    const entry = entries.get(table.toLowerCase());
    if (!entry) throw damaged(path, `has no ${table}`);
    const decoder = new TextDecoder();
    let columns: Map<string, number> | undefined;
    let tail = '';
    const slice = (text: string): TableSlice | undefined => {
      const rows: string[][] = [];
      for (const line of text.split('\n')) {
        if (line === '') continue;
        const cells = (line.endsWith('\r') ? line.slice(0, -1) : line).split('\t');
        if (!columns) {
          columns = new Map(cells.map((name, i) => [name, i]));
        } else if (cells.length === columns.size) {
          rows.push(cells);
        } else {
          throw damaged(
            path,
            `has a ${table} row of ${cells.length} cells under ${columns.size} columns`,
          );
        }
      }
      return columns && rows.length > 0 ? { table, columns, rows } : undefined;
    };
    for await (const chunk of entryBytes(path, table, entry)) {
      signal.throwIfAborted();
      const text = tail + decoder.decode(chunk, { stream: true });
      const cut = text.lastIndexOf('\n') + 1;
      tail = text.slice(cut);
      const read = slice(text.slice(0, cut));
      if (read) yield read;
    }
    signal.throwIfAborted();
    const last = slice(tail + decoder.decode());
    if (last) yield last;
    if (!columns) throw damaged(path, `has an empty ${table}`);
  }
}

/**
 * The index of each named column in `slice`'s rows. Throws when SEC's table no longer has one,
 * rather than read a neighbouring column in its place.
 */
export function columnIndexes<const Name extends string>(
  { columns, table }: TableSlice,
  names: readonly Name[],
): Record<Name, number> {
  const missing = names.filter((name) => !columns.has(name));
  if (missing.length > 0) {
    throw serviceUnavailable(`SEC data-set table ${table} has no column ${missing.join(', ')}`);
  }
  return Object.fromEntries(names.map((name) => [name, columns.get(name)])) as Record<Name, number>;
}
