/**
 * Async file helpers for reading text files.
 *
 * They swallow `ENOENT` errors and return a caller-supplied fallback,
 * making them safe to use before files exist.
 * @module
 */

import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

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
