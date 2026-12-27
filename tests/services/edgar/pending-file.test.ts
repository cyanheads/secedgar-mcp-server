/**
 * @fileoverview `PendingFile` on a real folder: a name is taken only by a whole file and never from
 *   another one, and a save that fails or is cancelled leaves the folder as it was. The failures a
 *   disk gives, no hard links and no space among them, are injected one call at a time into
 *   `node:fs/promises`; everything else runs for real.
 * @module tests/services/edgar/pending-file
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, link, open, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PendingFile } from '@/services/edgar/pending-file.js';
import { caught, recoveryHint } from '../../support/assertions.js';

vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>();
  return {
    ...actual,
    default: actual,
    link: vi.fn(actual.link),
    open: vi.fn(actual.open),
    rename: vi.fn(actual.rename),
  };
});
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

const bytes = (text: string) => new TextEncoder().encode(text);
const failure = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
const LIVE = new AbortController().signal;

/** The folder saves go to, and the one around it, where nothing may appear. */
let folder: string;
let around: string;

beforeEach(() => {
  around = mkdtempSync(join(realpathSync(tmpdir()), 'pending-file-'));
  folder = join(around, 'Filings');
  mkdirSync(folder);
});

afterEach(() => {
  vi.mocked(link).mockReset().mockImplementation(actual.link);
  vi.mocked(open).mockReset().mockImplementation(actual.open);
  vi.mocked(rename).mockReset().mockImplementation(actual.rename);
  chmodSync(folder, 0o755);
  rmSync(around, { recursive: true });
});

/** Save `name` from the attempts given, each a list of chunks, as the tool does. */
async function save(
  name: string,
  attempts: string[][],
  { beforeCommit, signal = LIVE }: { beforeCommit?: () => void; signal?: AbortSignal } = {},
): Promise<{ path: string; sizeBytes: number }> {
  await using file = await PendingFile.in(folder);
  await file.requireFree(name);
  for (const chunks of attempts) {
    const take = await file.begin();
    for (const chunk of chunks) await take(bytes(chunk));
  }
  beforeCommit?.();
  return { path: await file.commit(name, signal), sizeBytes: file.sizeBytes };
}

const listed = () => readdirSync(folder).sort();
const text = (name: string) => readFileSync(join(folder, name), 'utf8');

/** A disk whose hard links fail with `code`, as exFAT's do. */
const withoutHardLinks = (code = 'ENOTSUP') =>
  vi.mocked(link).mockImplementation(async () => {
    throw failure(code);
  });

/** Every handle opened from here on, with `overrides` in place of its own methods. */
function handlesWith(overrides: (handle: FileHandle) => Partial<FileHandle>) {
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await actual.open(...args);
    return Object.assign(handle, overrides(handle));
  });
}

describe.each([
  ['a disk with hard links', () => {}],
  ['a disk without them', () => withoutHardLinks()],
])('PendingFile on %s', (_disk, prepare) => {
  beforeEach(() => {
    prepare();
  });

  it('saves the last attempt whole, whatever an earlier one left', async () => {
    const saved = await save('a.pdf', [['a longer first attempt'], ['one', 'two']]);

    expect(saved).toEqual({ path: join(folder, 'a.pdf'), sizeBytes: 6 });
    expect(text('a.pdf')).toBe('onetwo');
    expect(listed()).toEqual(['a.pdf']);
  });

  it('gives a name to one of eight saves at once, and leaves nothing of the other seven', async () => {
    const saves = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => save('race.pdf', [[String(i).repeat(5000 + i)]])),
    );

    const won = saves.findIndex((s) => s.status === 'fulfilled');
    expect(saves.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    for (const lost of saves.filter((s) => s.status === 'rejected')) {
      expect(lost.reason).toMatchObject({ data: { reason: 'file_exists' } });
    }
    expect(text('race.pdf')).toBe(String(won).repeat(5000 + won));
    expect(listed()).toEqual(['race.pdf']);
  });

  it.each<[string, () => void, () => void]>([
    [
      'a file',
      () => writeFileSync(join(folder, 'late.pdf'), 'theirs'),
      () => expect(text('late.pdf')).toBe('theirs'),
    ],
    [
      'a dangling symlink out of the folder',
      () => symlinkSync(join(around, 'outside.pdf'), join(folder, 'late.pdf')),
      () => expect(existsSync(join(around, 'outside.pdf'))).toBe(false),
    ],
    [
      'a symlink to a file outside the folder',
      () => {
        writeFileSync(join(around, 'outside.pdf'), 'theirs');
        symlinkSync(join(around, 'outside.pdf'), join(folder, 'late.pdf'));
      },
      () => expect(readFileSync(join(around, 'outside.pdf'), 'utf8')).toBe('theirs'),
    ],
    [
      'a folder',
      () => mkdirSync(join(folder, 'late.pdf')),
      () => expect(readdirSync(join(folder, 'late.pdf'))).toEqual([]),
    ],
  ])('keeps %s that took the name while the download ran', async (_what, take, unchanged) => {
    const error = await caught(save('late.pdf', [['ours']], { beforeCommit: take }));

    expect(error.data).toMatchObject({ reason: 'file_exists', path: join(folder, 'late.pdf') });
    unchanged();
    expect(listed()).toEqual(['late.pdf']);
  });

  it('takes no name once the call is cancelled, however late that comes', async () => {
    const call = new AbortController();
    // The cancel lands while the finished file is being flushed, the last wait before the name.
    handlesWith((handle) => {
      const sync = handle.sync.bind(handle);
      return {
        sync: async () => {
          await sync();
          call.abort(new Error('client cancelled'));
        },
      };
    });

    await expect(save('late.pdf', [['ours']], { signal: call.signal })).rejects.toThrow(
      'client cancelled',
    );
    expect(listed()).toEqual([]);
  });

  it('saves under a name of 255 bytes with multi-byte characters', async () => {
    const name = `${'é'.repeat(125)}x.pdf`;
    expect(Buffer.byteLength(name)).toBe(255);

    await save(name, [['whole']]);
    expect(text(name)).toBe('whole');
  });
});

describe('PendingFile.requireFree', () => {
  it('refuses a name something in the folder has, a symlink to nothing included', async () => {
    writeFileSync(join(folder, 'mine.txt'), 'mine');
    symlinkSync(join(around, 'nowhere'), join(folder, 'dangling.pdf'));
    await using file = await PendingFile.in(folder);

    for (const name of ['mine.txt', 'dangling.pdf']) {
      const path = join(folder, name);
      const error = await caught(file.requireFree(name));
      expect(error.code).toBe(JsonRpcErrorCode.Conflict);
      expect(error.data).toEqual({ reason: 'file_exists', path, filename: name });
      expect(error.message).toBe(`A file is already at ${path}, and it was left as it is.`);
    }
    await expect(file.requireFree('free.pdf')).resolves.toBeUndefined();
    expect(text('mine.txt')).toBe('mine');
    expect(existsSync(join(around, 'nowhere'))).toBe(false);
  });

  it('refuses a name that differs only in case where the disk holds the two as one', async () => {
    writeFileSync(join(folder, 'mine.txt'), 'mine');
    const sameFile = existsSync(join(folder, 'MINE.TXT'));

    const outcome = await save('MINE.TXT', [['ours']]).then(
      () => 'saved',
      (error) => error.data.reason,
    );
    expect(outcome).toBe(sameFile ? 'file_exists' : 'saved');
    expect(text('mine.txt')).toBe('mine');
  });
});

describe('the save folder', () => {
  it.each<[string, () => string, string, string]>([
    ['is missing', () => join(around, 'nope'), 'does not exist', 'Create it or mount its disk'],
    [
      'is a file',
      () => {
        writeFileSync(join(around, 'file'), '');
        return join(around, 'file');
      },
      'is not a folder',
      'Put a folder there',
    ],
    [
      'is a symlink to nothing',
      () => {
        symlinkSync(join(around, 'gone'), join(around, 'link'));
        return join(around, 'link');
      },
      'does not exist',
      'Create it or mount its disk',
    ],
    [
      'cannot be written to',
      () => {
        chmodSync(folder, 0o555);
        return folder;
      },
      'is not writable by this server (EACCES)',
      'Give this server write access',
    ],
  ])('that %s is reported, and never made', async (_what, make, problem, hint) => {
    const path = make();
    const before = readdirSync(around);
    const error = await caught(PendingFile.in(path));

    expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(error.message).toBe(`The save folder ${path} ${problem}.`);
    expect(error.data).toMatchObject({ reason: 'save_dir_unusable', path });
    expect(recoveryHint(error)).toContain(hint);
    expect(recoveryHint(error)).toContain('EDGAR_SAVE_DIR');
    expect(readdirSync(around)).toEqual(before);
  });

  it('may itself be a symlink to a folder', async () => {
    const alias = join(around, 'alias');
    symlinkSync(folder, alias);
    await using file = await PendingFile.in(alias);
    await (await file.begin())(bytes('whole'));

    expect(await file.commit('a.pdf', LIVE)).toBe(join(alias, 'a.pdf'));
    expect(text('a.pdf')).toBe('whole');
  });
});

describe('a disk that stops taking the file', () => {
  /** The write that fails takes part of its chunk first, as a disk with a little space left does. */
  const fullAfter = (room: number) =>
    handlesWith((handle) => {
      const write = handle.write.bind(handle) as (
        ...args: [Uint8Array, number, number, number]
      ) => Promise<{ buffer: Uint8Array; bytesWritten: number }>;
      let left = room;
      return {
        write: (async (chunk: Uint8Array, at: number, length: number, position: number) => {
          if (left === 0) throw failure('ENOSPC');
          const written = await write(chunk, at, Math.min(length, left), position);
          left -= written.bytesWritten;
          return written;
        }) as unknown as FileHandle['write'],
      };
    });

  it('writes the rest of a chunk the disk took only part of', async () => {
    handlesWith((handle) => {
      const write = handle.write.bind(handle) as (
        ...args: [Uint8Array, number, number, number]
      ) => Promise<unknown>;
      return {
        write: ((chunk: Uint8Array, at: number, length: number, position: number) =>
          write(chunk, at, Math.min(length, 3), position)) as unknown as FileHandle['write'],
      };
    });

    expect(await save('a.txt', [['0123456789', 'abcd']])).toMatchObject({ sizeBytes: 14 });
    expect(text('a.txt')).toBe('0123456789abcd');
  });

  it('reports a full disk as the folder’s, and leaves nothing on it', async () => {
    fullAfter(5);
    const error = await caught(save('a.pdf', [['0123', '4567']]));

    expect(error.data).toMatchObject({ reason: 'save_dir_unusable', path: folder });
    expect(error.message).toBe(
      `The save folder ${folder} has no space left for the file (ENOSPC).`,
    );
    expect(recoveryHint(error)).toContain('Free some space there');
    expect(listed()).toEqual([]);
  });

  it.each<[string, () => void]>([
    [
      'the flush fails',
      () =>
        handlesWith(() => ({
          sync: async () => {
            throw failure('EIO');
          },
        })),
    ],
    [
      'the claimed name cannot be closed',
      () => {
        withoutHardLinks();
        vi.mocked(open).mockImplementation(async (...args) => {
          const handle = await actual.open(...args);
          if (!String(args[0]).endsWith('.part')) {
            const close = handle.close.bind(handle);
            handle.close = async () => {
              await close();
              throw failure('EIO');
            };
          }
          return handle;
        });
      },
    ],
    [
      'the rename onto the claimed name fails',
      () => {
        withoutHardLinks();
        vi.mocked(rename).mockRejectedValue(failure('EIO'));
      },
    ],
  ])('leaves nothing behind when %s', async (_what, prepare) => {
    prepare();
    const error = await caught(save('a.pdf', [['whole']]));

    expect(error.data).toMatchObject({ reason: 'save_dir_unusable', path: folder });
    expect(error.message).toContain('did not take the file (EIO)');
    expect(listed()).toEqual([]);
  });

  it('says a path the disk finds too long wants a shorter name', async () => {
    await using file = await PendingFile.in(folder);
    const error = await caught(file.requireFree(`${'x'.repeat(300)}.pdf`));

    expect(error.data).toMatchObject({ reason: 'save_dir_unusable' });
    expect(recoveryHint(error)).toContain('Pass a shorter filename');
  });

  it('leaves nothing of a download that ends before the file is named', async () => {
    await expect(
      (async () => {
        await using file = await PendingFile.in(folder);
        await (await file.begin())(bytes('half'));
        expect(listed()).toHaveLength(1);
        expect(listed()[0]).toMatch(/^\.secedgar-[\da-f-]{36}\.part$/);
        throw new Error('connection reset');
      })(),
    ).rejects.toThrow('connection reset');
    expect(listed()).toEqual([]);
  });
});
