/**
 * @fileoverview Reading tables out of a data-set zip: order, slicing, and every way a zip or a
 * table can be other than what it claims.
 * @module tests/services/edgar/mirror/data-set-tables
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  columnIndexes,
  readTables,
  type TableSlice,
} from '@/services/edgar/mirror/data-set-tables.js';
import { tsv, zipOf } from '../../../support/sec-data-sets.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'data-set-tables-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function written(bytes: Uint8Array): string {
  const path = join(dir, 'set.zip');
  writeFileSync(path, bytes);
  return path;
}

const idle = new AbortController().signal;

async function read(bytes: Uint8Array, tables: string[], signal = idle): Promise<TableSlice[]> {
  const slices: TableSlice[] = [];
  for await (const slice of readTables(written(bytes), tables, signal)) slices.push(slice);
  return slices;
}

const SMALL = tsv(
  ['ID', 'NAME'],
  [
    ['a', 'First'],
    ['b', ''],
  ],
);

describe('readTables', () => {
  it('reads tables in the order asked for, whatever their order in the zip', async () => {
    const zip = zipOf({ 'BIG.tsv': tsv(['N'], [[1]]), 'readme.htm': '<p>', 'SMALL.tsv': SMALL });
    const slices = await read(zip, ['SMALL.tsv', 'BIG.tsv']);
    expect(slices.map((s) => [s.table, s.rows])).toEqual([
      [
        'SMALL.tsv',
        [
          ['a', 'First'],
          ['b', ''],
        ],
      ],
      ['BIG.tsv', [['1']]],
    ]);
    expect([...(slices[0]?.columns ?? [])]).toEqual([
      ['ID', 0],
      ['NAME', 1],
    ]);
  });

  it('finds a table inside a folder and in another case, uncompressed or with CRLF line ends', async () => {
    const zip = zipOf({ '2025/Small.TSV': 'ID\tNAME\r\na\tFirst\r\nb\t' }, 0);
    expect((await read(zip, ['SMALL.tsv'])).flatMap((s) => s.rows)).toEqual([
      ['a', 'First'],
      ['b', ''],
    ]);
  });

  it('hands a long table over in slices without losing or splitting a row', async () => {
    const rows = Array.from({ length: 60_000 }, (_, i) => [i, `Zürich ${i} é`]);
    const slices = await read(zipOf({ 'LONG.tsv': tsv(['N', 'NAME'], rows) }), ['LONG.tsv']);
    expect(slices.length).toBeGreaterThan(3);
    expect(slices.flatMap((s) => s.rows)).toEqual(rows.map((row) => row.map(String)));
  });

  it('yields nothing for a table with only its header', async () => {
    expect(await read(zipOf({ 'NONE.tsv': 'ID\tNAME\n' }), ['NONE.tsv'])).toEqual([]);
  });

  it.each([
    ['lacks the table', zipOf({ 'OTHER.tsv': SMALL }), /has no SMALL\.tsv/],
    ['holds an empty table', zipOf({ 'SMALL.tsv': '' }), /has an empty SMALL\.tsv/],
    [
      'has a row short of a cell',
      zipOf({ 'SMALL.tsv': 'ID\tNAME\na\tFirst\nb\n' }),
      /row of 1 cells under 2 columns/,
    ],
    [
      'has a row with a cell too many',
      zipOf({ 'SMALL.tsv': 'ID\tNAME\na\tb\tc\n' }),
      /row of 3 cells under 2 columns/,
    ],
  ])('rejects a zip that %s', async (_what, zip, message) => {
    await expect(read(zip, ['SMALL.tsv'])).rejects.toThrow(message);
  });

  it('rejects bytes that are not what the zip’s directory describes', async () => {
    // Stored uncompressed, so a changed byte still reads as a row and only the checksum tells.
    const zip = zipOf({ 'SMALL.tsv': SMALL }, 0);
    const changed = zip.slice();
    changed[Buffer.from(zip).indexOf('First')] = 'f'.charCodeAt(0);
    await expect(read(changed, ['SMALL.tsv'])).rejects.toThrow(/does not match its own directory/);

    const packed = zipOf({
      'SMALL.tsv': tsv(
        ['N'],
        Array.from({ length: 5000 }, (_, i) => [i]),
      ),
    });
    const torn = packed.slice();
    torn.fill(0, 200, 400);
    await expect(read(torn, ['SMALL.tsv'])).rejects.toThrow();
  });

  it('ends with the caller’s reason once stopped', async () => {
    const rows = Array.from({ length: 60_000 }, (_, i) => [i, 'x'.repeat(20)]);
    const path = written(zipOf({ 'LONG.tsv': tsv(['N', 'NAME'], rows) }));
    const stop = new AbortController();
    const seen: number[] = [];
    await expect(async () => {
      for await (const slice of readTables(path, ['LONG.tsv'], stop.signal)) {
        seen.push(slice.rows.length);
        stop.abort(new Error('shutting down'));
      }
    }).rejects.toThrow('shutting down');
    expect(seen).toHaveLength(1);
  });
});

describe('columnIndexes', () => {
  const slice: TableSlice = {
    table: 'S.tsv',
    columns: new Map([
      ['A', 0],
      ['B', 1],
    ]),
    rows: [],
  };
  it('finds columns by name, and names every one SEC dropped', () => {
    expect(columnIndexes(slice, ['B', 'A'])).toEqual({ B: 1, A: 0 });
    expect(() => columnIndexes(slice, ['A', 'C', 'D'])).toThrow('S.tsv has no column C, D');
  });
});
