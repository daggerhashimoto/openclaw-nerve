/**
 * Crash-safe JSON files: write a temp file beside the target, fsync it, rename it over the target,
 * fsync the directory. A reader sees the old file or the new one, never a torn one. A file that does
 * not parse is moved aside (`<name>.corrupt-<time>`) rather than overwritten, so nothing is lost
 * silently.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** A file-mode change that failed, said plainly: the sidecar does not run with state others can read. */
export class PrivacyError extends Error {
  constructor(what: string, target: string, mode: number, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | null)?.code ?? 'error';
    super(`cannot make ${what} private (chmod ${mode.toString(8)} ${target}): ${code}`);
    this.name = 'PrivacyError';
  }
}

/** The directory, made if needed and set to 0700 even when it already existed with a wider mode. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(dir, 0o700);
  } catch (err) {
    throw new PrivacyError('the state directory', dir, 0o700, err);
  }
}

/** A file that exists set to 0600 (one written later gets 0600 when it is made). */
export async function ensurePrivateFile(file: string): Promise<void> {
  try {
    await fs.chmod(file, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new PrivacyError('the state file', file, 0o600, err);
  }
}

export async function writeFileAtomic(file: string, data: string): Promise<void> {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let renamed = false;
  try {
    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(data, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
    renamed = true;
  } finally {
    // A write, sync, close or rename that failed leaves no temp file behind
    if (!renamed) await fs.rm(tmp, { force: true }).catch(() => {});
  }
  try {
    const dirHandle = await fs.open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Not every platform lets a directory be opened for fsync; the rename itself is atomic.
  }
}

export type ReadResult =
  | { kind: 'missing' }
  | { kind: 'ok'; value: unknown }
  | { kind: 'corrupt'; movedTo: string };

/** Read and parse a JSON file. A file that does not parse is moved aside and reported. */
export async function readJsonFile(file: string): Promise<ReadResult> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw err;
  }
  try {
    return { kind: 'ok', value: JSON.parse(text) };
  } catch {
    const movedTo = `${file}.corrupt-${Date.now()}`;
    await fs.rename(file, movedTo);
    return { kind: 'corrupt', movedTo };
  }
}

/** Remove temp files a crash left behind. */
export async function removeStaleTemps(file: string): Promise<void> {
  const dir = path.dirname(file);
  const prefix = `.${path.basename(file)}.`;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  await Promise.all(names
    .filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'))
    .map((name) => fs.rm(path.join(dir, name), { force: true })));
}
