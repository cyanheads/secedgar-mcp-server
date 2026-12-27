/**
 * @fileoverview Writes one file into a folder its owner may keep other files in: under a temporary
 * name while it downloads, under its own once whole, and never over a file already there.
 * @module services/edgar/pending-file
 */

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, type FileHandle, link, lstat, open, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { configurationError, conflict, type McpError } from '@cyanheads/mcp-ts-core/errors';
import type { TakeChunk } from './response-body.js';

/** The `code` a rejected file system call carries. */
const codeOf = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;

/** For a cleanup that fails: the save has its outcome, and a leftover file does not change it. */
const ignored = () => {};

/** What is wrong with the folder, and the way out, by the error a call on it met. */
function folderProblem(code: string | undefined): { hint: string; problem: string } {
  const elsewhere = 'or point EDGAR_SAVE_DIR at another folder and restart the server.';
  switch (code) {
    case 'ENOENT':
      return {
        problem: 'does not exist',
        hint: `The server never creates it. Create it or mount its disk, then retry, ${elsewhere}`,
      };
    case 'ENOTDIR':
      return { problem: 'is not a folder', hint: `Put a folder there, ${elsewhere}` };
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return {
        problem: `is not writable by this server (${code})`,
        hint: `Give this server write access to it, ${elsewhere}`,
      };
    case 'ENOSPC':
    case 'EDQUOT':
      return {
        problem: `has no space left for the file (${code})`,
        hint: `Free some space there, then retry, ${elsewhere}`,
      };
    case 'ENAMETOOLONG':
      return {
        problem: `cannot hold a file name this long (${code})`,
        hint: `Pass a shorter filename, ${elsewhere}`,
      };
    default:
      return {
        problem: `did not take the file (${code ?? 'no error code'})`,
        hint: `Check the disk it is on, ${elsewhere}`,
      };
  }
}

/**
 * A file on its way into `folder`. Its bytes go to a `.secedgar-<id>.part` file there, which
 * {@link commit} hard-links to the final name, so a name is taken only by a whole file and only
 * when nothing has it: a link never replaces a file and never writes through a symlink, whichever
 * of several calls gets there first. A process killed midway leaves the `.part` file, which no
 * later call cleans up, since another process may own it.
 *
 * Every failure of the folder is thrown as `save_dir_unusable`, and a taken name as `file_exists`.
 */
export class PendingFile implements AsyncDisposable {
  /** Bytes written, once the download that filled it has ended. */
  sizeBytes = 0;
  readonly #folder: string;
  #handle: FileHandle | undefined;
  readonly #temporary: string;

  private constructor(folder: string) {
    this.#folder = folder;
    this.#temporary = join(folder, `.secedgar-${randomUUID()}.part`);
  }

  /** A pending file for `folder`, once it is known to be a folder this process can write to. */
  static async in(folder: string): Promise<PendingFile> {
    const file = new PendingFile(folder);
    await file.#onDisk(async () => {
      if (!(await stat(folder)).isDirectory()) {
        throw Object.assign(new Error('Not a folder'), { code: 'ENOTDIR' });
      }
      await access(folder, constants.W_OK | constants.X_OK);
    });
    return file;
  }

  /** Throw `file_exists` when something in the folder has `name`, a dangling symlink included. */
  async requireFree(name: string): Promise<void> {
    const path = join(this.#folder, name);
    const taken = await this.#onDisk(async () => {
      try {
        await lstat(path);
        return true;
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return false;
        throw error;
      }
    });
    if (taken) throw fileExists(path, name);
  }

  /** Start the file over, empty, and take the bytes of one download attempt into it. */
  async begin(): Promise<TakeChunk> {
    const handle = await this.#onDisk(async () => {
      this.#handle ??= await open(this.#temporary, 'wx');
      await this.#handle.truncate(0);
      return this.#handle;
    });
    this.sizeBytes = 0;
    return async (chunk) => {
      // One write may take only part of a chunk.
      for (let at = 0; at < chunk.byteLength; ) {
        const { bytesWritten } = await this.#onDisk(() =>
          handle.write(chunk, at, chunk.byteLength - at, this.sizeBytes),
        );
        at += bytesWritten;
        this.sizeBytes += bytesWritten;
      }
      return false;
    };
  }

  /**
   * Give the finished file its own name, and return its path. Flushing a large file takes a while,
   * so `signal` is checked after it: a cancelled call takes no name.
   */
  async commit(name: string, signal: AbortSignal): Promise<string> {
    const path = join(this.#folder, name);
    await this.#onDisk(async () => {
      await this.#handle?.sync();
      await this.#close();
    });
    signal.throwIfAborted();
    try {
      await link(this.#temporary, path);
    } catch (error) {
      if (codeOf(error) === 'EEXIST') throw fileExists(path, name);
      // Any other failure may only mean a disk with no hard links, such as exFAT.
      await this.#claimAndFill(path, name);
    }
    return path;
  }

  /** Remove the temporary file, whatever became of it. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.#close().catch(ignored);
    await rm(this.#temporary, { force: true }).catch(ignored);
  }

  /**
   * {@link commit} without hard links: an exclusive create takes the name, and a rename puts the
   * file there. A crash between the two leaves an empty file under the name, which is why this is
   * only the fallback.
   */
  async #claimAndFill(path: string, name: string): Promise<void> {
    let claim: FileHandle;
    try {
      claim = await open(path, 'wx');
    } catch (error) {
      throw codeOf(error) === 'EEXIST' ? fileExists(path, name) : this.#unusable(error);
    }
    try {
      await claim.close();
      await rename(this.#temporary, path);
    } catch (error) {
      await rm(path, { force: true }).catch(ignored);
      throw this.#unusable(error);
    }
  }

  async #close(): Promise<void> {
    const handle = this.#handle;
    this.#handle = undefined;
    await handle?.close();
  }

  /** Run a file system call, its failure reported as the folder's. */
  async #onDisk<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw this.#unusable(error);
    }
  }

  #unusable(cause: unknown): McpError {
    const { hint, problem } = folderProblem(codeOf(cause));
    return configurationError(
      `The save folder ${this.#folder} ${problem}.`,
      { reason: 'save_dir_unusable', path: this.#folder, recovery: { hint } },
      { cause, literals: [this.#folder] },
    );
  }
}

function fileExists(path: string, name: string): McpError {
  return conflict(
    `A file is already at ${path}, and it was left as it is.`,
    { reason: 'file_exists', path, filename: name },
    { literals: [path] },
  );
}
