/**
 * The Hermes files the workspace methods may touch, and safe reads and writes of them.
 *
 * A fixed allow-list: a name from a client only ever selects one of these entries, and no part of
 * it reaches a path. Each file's real path must lie under Hermes' home (symlinks resolved; one that
 * leads outside, a dangling one, a hard-linked file or anything but a regular file is refused), and
 * nothing else under the home (auth.json, .env, config.yaml, state.db) is ever opened.
 *
 * Which files Hermes really reads into its prompt, from its home:
 * - `SOUL.md`, the persona: `<home>/SOUL.md` (agent/prompt_builder.py:1526-1575 `load_soul_md`,
 *   path at :1547; agent/context_file_sources.py:91-98).
 * - `MEMORY.md` and `USER.md`, its memory and the user profile: `<home>/memories/MEMORY.md` and
 *   `<home>/memories/USER.md` (tools/memory_tool.py:37-39 `get_memory_dir`, tools/memory_tool_store.py:305-308).
 * Project context files (AGENTS.md, .hermes.md, CLAUDE.md, .cursorrules) come from the session's
 * working directory, not from the home (agent/prompt_builder.py:1777-1800), so they are not here.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isInsideHome } from '../hermes/home.js';

export type WorkspaceFileName = 'SOUL.md' | 'MEMORY.md' | 'USER.md';

export interface AllowedFile {
  /** The name Nerve uses (agents.files.* `name`). */
  name: WorkspaceFileName;
  /** Where it is under the home. */
  segments: readonly string[];
  /** `memory`: an entry list Hermes changes under its lock (memoryFormat.ts); `text`: a plain file. */
  kind: 'text' | 'memory';
}

export const WORKSPACE_FILES: readonly AllowedFile[] = [
  { name: 'SOUL.md', segments: ['SOUL.md'], kind: 'text' },
  { name: 'MEMORY.md', segments: ['memories', 'MEMORY.md'], kind: 'memory' },
  { name: 'USER.md', segments: ['memories', 'USER.md'], kind: 'memory' },
];

/** The allow-list entry a client's name selects, or null. Trimmed, as OpenClaw's handler does. */
export function allowedFile(name: string): AllowedFile | null {
  const wanted = name.trim();
  return WORKSPACE_FILES.find((file) => file.name === wanted) ?? null;
}

/** The most a file may hold, read or written: far above Hermes' own caps, and bounded. */
export const MAX_FILE_BYTES = 1024 * 1024;

export class UnsafeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeFileError';
  }
}

export class UnreadableFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnreadableFileError';
  }
}

export interface ResolvedFile {
  /** Where the file is read and written: its real path (through a symlink that stays under the home). */
  real: string;
  /** The directory the file's name sits in (its real path); a lock file goes here, beside the name. */
  dir: string;
  /** Whether it exists. */
  exists: boolean;
}

function code(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/**
 * Where an allowed file is, checked: every directory on the way and the file itself resolve under
 * `root` (the home's real path). A missing directory or file is fine (`exists: false`; a write makes
 * it); anything else that is not as expected throws `UnsafeFileError`.
 */
export async function resolveFile(root: string, file: AllowedFile): Promise<ResolvedFile> {
  let dir = root;
  const parents = file.segments.slice(0, -1);
  const name = file.segments.at(-1)!;
  for (let i = 0; i < parents.length; i += 1) {
    const next = path.join(dir, parents[i]);
    let stat;
    try {
      stat = await fs.lstat(next);
    } catch (err) {
      if (code(err) === 'ENOENT') return { real: path.join(next, ...file.segments.slice(i + 1)), dir: path.join(next, ...parents.slice(i + 1)), exists: false };
      throw new UnsafeFileError(`cannot reach the directory of ${file.name}`);
    }
    if (stat.isSymbolicLink()) {
      let real: string;
      try {
        real = await fs.realpath(next);
      } catch {
        throw new UnsafeFileError(`the directory of ${file.name} is a broken link`);
      }
      if (!isInsideHome(root, real)) throw new UnsafeFileError(`the directory of ${file.name} leads outside Hermes' home`);
      if (!(await fs.stat(real)).isDirectory()) throw new UnsafeFileError(`the directory of ${file.name} is not a directory`);
      dir = real;
    } else if (stat.isDirectory()) {
      dir = next;
    } else {
      throw new UnsafeFileError(`the directory of ${file.name} is not a directory`);
    }
  }
  const at = path.join(dir, name);
  let stat;
  try {
    stat = await fs.lstat(at);
  } catch (err) {
    if (code(err) === 'ENOENT') return { real: at, dir, exists: false };
    throw new UnsafeFileError(`cannot reach ${file.name}`);
  }
  let real = at;
  if (stat.isSymbolicLink()) {
    try {
      real = await fs.realpath(at);
    } catch {
      throw new UnsafeFileError(`${file.name} is a broken link`);
    }
    if (!isInsideHome(root, real)) throw new UnsafeFileError(`${file.name} leads outside Hermes' home`);
    stat = await fs.stat(real);
  }
  if (!stat.isFile()) throw new UnsafeFileError(`${file.name} is not a regular file`);
  // A hard link can make a file under the home the same file as one outside it
  if (stat.nlink > 1) throw new UnsafeFileError(`${file.name} has more than one hard link`);
  return { real, dir, exists: true };
}

export interface FileRead {
  bytes: Buffer;
  /** Decoded strictly (invalid UTF-8 throws `UnreadableFileError`); a leading BOM kept. */
  text: string;
  mtimeMs: number;
  mode: number;
}

/**
 * Read a resolved file: opened without following a link (the path is already real), checked to be
 * the regular, single-link file it was, capped at `MAX_FILE_BYTES`. Null when it is gone.
 */
export async function readFile(resolved: ResolvedFile, name: string): Promise<FileRead | null> {
  let handle;
  try {
    handle = await fs.open(resolved.real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (code(err) === 'ENOENT') return null;
    if (code(err) === 'ELOOP') throw new UnsafeFileError(`${name} changed into a link`);
    throw new UnreadableFileError(`${name} could not be read`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1) throw new UnsafeFileError(`${name} is not a regular file`);
    if (stat.size > MAX_FILE_BYTES) throw new UnreadableFileError(`${name} is larger than ${MAX_FILE_BYTES} bytes`);
    const bytes = Buffer.alloc(Math.min(stat.size + 1, MAX_FILE_BYTES + 1));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_FILE_BYTES) throw new UnreadableFileError(`${name} is larger than ${MAX_FILE_BYTES} bytes`);
    const data = bytes.subarray(0, length);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
      throw new UnreadableFileError(`${name} is not valid UTF-8`);
    }
    return { bytes: data, text, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Replace a file atomically: a temp file beside it, written and synced, then renamed over it, then
 * the directory synced; a reader sees the old file or the new one (Hermes writes its own the same
 * way, utils/files.py:418-470 `atomic_write_text`). `mode` is the file's new mode (its old one, or
 * 0600 for a new file). `stillMine` is asked right before the rename: when it says no (the lock was
 * lost), nothing is replaced and the write throws.
 */
export async function replaceFile(target: string, data: string, mode: number, stillMine: () => boolean = () => true): Promise<void> {
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let renamed = false;
  try {
    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(data, 'utf8');
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!stillMine()) throw new UnreadableFileError('the lock on the file was lost before it could be replaced; nothing was written');
    await fs.rename(tmp, target);
    renamed = true;
  } finally {
    if (!renamed) await fs.rm(tmp, { force: true }).catch(() => {});
  }
  try {
    const handle = await fs.open(dir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Not every platform lets a directory be opened for fsync; the rename itself is atomic
  }
}
