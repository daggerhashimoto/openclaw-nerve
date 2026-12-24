/**
 * Async file helpers for reading text files.
 *
 * They swallow `ENOENT` errors and return a caller-supplied fallback,
 * making them safe to use before files exist.
 * @module
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createMutex } from './mutex.js';

/**
 * Read a text file. Returns `fallback` on any error.
 */
export async function readText(filePath: string, fallback: string = ''): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[files] readText failed for ${filePath}:`, (err as Error).message);
    }
    return fallback;
  }
}

const HARDLINK_UNSUPPORTED_CODES = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS']);

/** Publish a completed write in one step. Resolve existing symlinks before replacing the target. */
export async function writeTextAtomically(filePath: string, content: string, createOnly = false): Promise<void> {
  const target = createOnly ? filePath : await fs.realpath(filePath);
  const mode = createOnly ? 0o600 : (await fs.stat(target)).mode & 0o777;
  if (!createOnly) await fs.access(target, fs.constants.W_OK);
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { encoding: 'utf8', mode, flag: 'wx' });
    // A file created since the missing read must win over this attempt.
    if (createOnly) {
      try {
        await fs.link(temp, target);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (!HARDLINK_UNSUPPORTED_CODES.has(code)) throw err;
        await fs.writeFile(target, content, { encoding: 'utf8', mode, flag: 'wx' });
      }
    } else {
      await fs.rename(temp, target);
    }
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

/**
 * Atomically create or replace a text file via a same-directory temp file and rename.
 * Preserves permissions and symlink targets when replacing an existing file.
 */
export async function writeTextAtomicallyAllowCreate(filePath: string, content: string): Promise<void> {
  let target = filePath;
  let mode: number | undefined;
  try {
    target = await fs.realpath(filePath);
    mode = (await fs.stat(target)).mode & 0o777;
    await fs.access(target, fs.constants.W_OK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, {
      encoding: 'utf8',
      flag: 'wx',
      ...(mode !== undefined ? { mode } : {}),
    });
    await fs.rename(temp, target);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

/** Why a save does not go through: the file is no longer the version the caller read. */
export interface SaveConflict {
  error: string;
  /** The version there is now. Left out when the file is gone. */
  currentMtime?: number;
}

export const FILE_CHANGED_ERROR = 'File was modified since you loaded it';

/**
 * Compares the version a caller read with the one there is now. `null` stands for "no file" on
 * either side. Returns null when the save may go ahead.
 */
export function findSaveConflict(expectedMtime: number | null, currentMtime: number | null): SaveConflict | null {
  if (currentMtime === expectedMtime) return null;
  // The caller loaded this file and it is gone now (deleted or moved away). Saving would quietly
  // recreate it, so ask first. A save that means to recreate it names no version, or null.
  if (currentMtime === null) return { error: 'File was deleted since you loaded it' };
  return {
    error: expectedMtime === null ? 'File was created since you looked for it' : FILE_CHANGED_ERROR,
    currentMtime,
  };
}

export type VersionedSave =
  | { ok: true; mtime: number }
  | ({ ok: false; status: 409 | 500 } & SaveConflict);

/**
 * Runs one save at a time, whichever route it comes through. Two windows that save the same version at
 * the same moment would both pass the check, and the later write would drop the earlier one.
 */
export const saveInTurn = createMutex();

/**
 * Save a text file over the version the caller read, and return the new version.
 *
 * `expectedMtime` is that version (`Math.floor(mtimeMs)`), or null when there was no file. When the
 * file is another version by now, nothing is written. Without it the file is created or overwritten.
 * Missing parent folders are created. A failed write throws.
 */
export async function saveTextVersioned(filePath: string, content: string, expectedMtime?: number | null): Promise<VersionedSave> {
  return saveInTurn(async () => {
    if (expectedMtime !== undefined) {
      let currentMtime: number | null = null;
      try {
        currentMtime = Math.floor((await fs.stat(filePath)).mtimeMs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          return { ok: false, status: 500, error: 'Could not check the file before saving.' };
        }
      }
      const conflict = findSaveConflict(expectedMtime, currentMtime);
      if (conflict) return { ok: false, status: 409, ...conflict };
    }

    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await writeTextAtomicallyAllowCreate(filePath, content);
    return { ok: true, mtime: Math.floor((await fs.stat(filePath)).mtimeMs) };
  });
}
