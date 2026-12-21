/**
 * The agent's workspace files on Hermes: list, read and write the allowed files under Hermes' home,
 * and add one memory as Hermes' memory tool does.
 *
 * Memory files are changed only under Hermes' own lock, read again under it, merged and replaced
 * atomically (lock.ts, memoryFormat.ts), with Hermes' checks: its content scan on every new entry
 * (threatScan.ts), its char limit, and its refusal to rewrite a file it cannot read. SOUL.md is a
 * plain file Hermes reads without a lock (agent/prompt_builder.py:1547-1550), replaced atomically.
 *
 * Writes to one file are serialized here as well, so two requests never interleave their reads
 * and writes even before the lock is taken.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import {
  allowedFile, MAX_FILE_BYTES, readFile, replaceFile, resolveFile, sha256Hex, UnreadableFileError, UnsafeFileError,
  WORKSPACE_FILES, type AllowedFile, type FileRead, type ResolvedFile, type WorkspaceFileName,
} from './files.js';
import { LockError, type FileLocker, type HeldLock } from './lock.js';
import {
  charCount, codePoints, ENTRY_DELIMITER, mergeEntries, parseEntries, parseMemoryMarkdown, pyStrip, renderMemoryFile,
  serializeEntries, type MemoryFileName,
} from './memoryFormat.js';
import { firstThreatMessage } from './threatScan.js';

export interface WorkspaceLimits {
  /** Hermes' `memory.memory_char_limit` (default 2200, hermes_cli/config_defaults.py:1267). */
  memoryChars: number;
  /** Hermes' `memory.user_char_limit` (default 1375, hermes_cli/config_defaults.py:1268). */
  userChars: number;
}

export interface WorkspaceOptions {
  /** Hermes' home, its real path (hermes/home.ts checkHermesHome). */
  root: string;
  locker: FileLocker;
  limits: WorkspaceLimits;
  /** How long to wait for Hermes' memory lock. */
  lockTimeoutMs: number;
}

/** One file as agents.files.* describes it (AgentsFileEntry in the published schema). */
export interface FileEntry {
  name: WorkspaceFileName;
  path: string;
  missing: boolean;
  size?: number;
  updatedAtMs?: number;
  hash?: string;
  content?: string;
}

export interface ReadResult {
  entry: FileEntry;
  /** A memory file's entries as read: what a later write by the same reader is merged against. */
  entries: string[] | null;
}

export interface WriteOptions {
  /** A memory file's entries the writer last read (`ReadResult.entries`), or null. */
  base: string[] | null;
  /** Write only if the file still reads with this hash (agents.files.set `expectedHash`). */
  expectedHash?: string;
  /** Write only if the file does not exist yet (agents.files.set `expectedMissing`). */
  expectedMissing?: boolean;
}

export type AddResult = { action: 'created' | 'duplicate'; usage: string };

/** `file` holds `entries`: what a file is shown as. */
function shownContent(file: AllowedFile, read: FileRead | null): { content: string; entries: string[] | null } {
  if (file.kind === 'text') return { content: read?.text ?? '', entries: null };
  // Hermes reads memory with utf-8-sig: a BOM is not part of the first entry (memory_tool_store.py:686-702)
  const entries = parseEntries((read?.text ?? '').replace(/^\uFEFF/, ''));
  return { content: renderMemoryFile(file.name as MemoryFileName, entries), entries };
}

function conflict(name: string, currentHash: string | undefined): MethodError {
  return new MethodError(ErrorCodes.INVALID_REQUEST, `agent file "${name}" changed since it was read`, {
    details: { type: 'agent_file_conflict', name, ...(currentHash ? { currentHash } : {}) },
  });
}

/** Thousands separators, as Hermes formats its usage numbers (`{n:,}`). */
const n = (value: number) => value.toLocaleString('en-US');

/** Hermes' usage line, memory_tool_store.py:325-327. */
function usage(count: number, limit: number): string {
  const pct = limit > 0 ? Math.min(100, Math.trunc((count / limit) * 100)) : 0;
  return `${pct}% — ${n(count)}/${n(limit)} chars`;
}

export class HermesWorkspace {
  private readonly queues = new Map<WorkspaceFileName, Promise<unknown>>();
  private closed = false;
  private readonly options: WorkspaceOptions;

  constructor(options: WorkspaceOptions) {
    this.options = options;
  }

  /**
   * Every allowed file, present or not. A file that is not safe to read (a link out of the home, say)
   * is listed as missing, as OpenClaw's handler lists it; reading or writing it is refused.
   */
  async list(): Promise<FileEntry[]> {
    return Promise.all(WORKSPACE_FILES.map(async (file) => {
      let entry: FileEntry;
      try {
        ({ entry } = await this.readAllowed(file));
      } catch (err) {
        if (!(err instanceof MethodError) || !err.message.startsWith('unsafe workspace file')) throw err;
        return { name: file.name, path: this.filePath(file), missing: true };
      }
      // A list carries no content (nor its hash), as OpenClaw's does
      const listed: FileEntry = { name: entry.name, path: entry.path, missing: entry.missing };
      if (entry.size !== undefined) listed.size = entry.size;
      if (entry.updatedAtMs !== undefined) listed.updatedAtMs = entry.updatedAtMs;
      return listed;
    }));
  }

  /** One file with its content; `missing: true` when it does not exist. Throws for a name off the list. */
  async get(name: string): Promise<ReadResult> {
    return this.readAllowed(this.allowed(name));
  }

  /** Replace one file's content; for a memory file, merge it into the entries as described in memoryFormat.ts. */
  async set(name: string, content: string, options: WriteOptions): Promise<ReadResult> {
    const file = this.allowed(name);
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw invalidRequest(`content is larger than ${MAX_FILE_BYTES} bytes`);
    return this.serial(file.name, () => (file.kind === 'memory' ? this.setMemory(file, content, options) : this.setText(file, content, options)));
  }

  /**
   * Add one memory entry, as Hermes' memory tool `add` does (memory_tool_store.py:405-421): stripped,
   * scanned, a duplicate left alone, refused over the char limit.
   */
  async addMemory(target: 'memory' | 'user', text: string): Promise<AddResult> {
    const file = WORKSPACE_FILES.find((f) => f.name === (target === 'user' ? 'USER.md' : 'MEMORY.md'))!;
    const content = pyStrip(text);
    if (!content) throw invalidRequest('Content cannot be empty.');
    if (content.includes(ENTRY_DELIMITER) || content.endsWith('\n§')) {
      throw invalidRequest('text cannot contain a line holding only §: it separates Hermes\' memory entries');
    }
    const limit = this.limit(file);
    if (codePoints(content) > limit) {
      throw invalidRequest(`An entry of ${n(codePoints(content))} chars is longer than ${file.name}'s whole limit of ${n(limit)} chars.`);
    }
    const scan = firstThreatMessage(content);
    if (scan) throw invalidRequest(scan);
    return this.serial(file.name, () => this.underLock(file, async (resolved, lock) => {
      const { current } = await this.readCurrent(file, resolved);
      if (current.includes(content)) return { action: 'duplicate', usage: usage(charCount(current), limit) };
      const next = [...current, content];
      const total = charCount(next);
      if (total > limit) {
        throw invalidRequest(`Memory at ${n(charCount(current))}/${n(limit)} chars; adding this entry (${codePoints(content)} chars) would exceed the limit by ${n(total - limit)} chars.`);
      }
      await this.write(file, resolved, serializeEntries(next), lock);
      return { action: 'created', usage: usage(total, limit) };
    }));
  }

  /** Stop: holders of Hermes' lock are stopped (their locks freed); later calls are refused. */
  close(): void {
    this.closed = true;
    this.options.locker.close();
  }

  private allowed(name: string): AllowedFile {
    const file = allowedFile(name);
    if (!file) throw invalidRequest(`unsupported file "${name.trim().slice(0, 64)}"`);
    return file;
  }

  private limit(file: AllowedFile): number {
    return file.name === 'USER.md' ? this.options.limits.userChars : this.options.limits.memoryChars;
  }

  private filePath(file: AllowedFile): string {
    return path.join(this.options.root, ...file.segments);
  }

  private async resolve(file: AllowedFile): Promise<ResolvedFile> {
    try {
      return await resolveFile(this.options.root, file);
    } catch (err) {
      throw this.fileError(file, err);
    }
  }

  private fileError(file: AllowedFile, err: unknown): MethodError {
    if (err instanceof MethodError) return err;
    if (err instanceof UnsafeFileError) return invalidRequest(`unsafe workspace file "${file.name}"`);
    if (err instanceof UnreadableFileError) return new MethodError(ErrorCodes.UNAVAILABLE, `${err.message}; nothing was changed`);
    if (err instanceof LockError) {
      return err.kind === 'busy'
        ? new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes is changing its memory right now; try again', { retryable: true })
        : new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes\' memory lock could not be taken (the sidecar needs Python for it); nothing was changed');
    }
    return new MethodError(ErrorCodes.UNAVAILABLE, `${file.name} could not be read or written`);
  }

  private async readAllowed(file: AllowedFile): Promise<ReadResult> {
    const resolved = await this.resolve(file);
    let read: FileRead | null = null;
    if (resolved.exists) {
      try {
        read = await readFile(resolved, file.name);
      } catch (err) {
        throw this.fileError(file, err);
      }
    }
    return this.result(file, read);
  }

  private result(file: AllowedFile, read: FileRead | null): ReadResult {
    const entryPath = this.filePath(file);
    if (!read) return { entry: { name: file.name, path: entryPath, missing: true }, entries: file.kind === 'memory' ? [] : null };
    const { content, entries } = shownContent(file, read);
    return {
      entry: {
        name: file.name,
        path: entryPath,
        missing: false,
        size: Buffer.byteLength(content, 'utf8'),
        updatedAtMs: Math.max(0, Math.floor(read.mtimeMs)),
        hash: sha256Hex(content),
        content,
      },
      entries,
    };
  }

  /** Run `task` after every earlier write to the same file (bounded: one chain per allowed file). */
  private serial<T>(name: WorkspaceFileName, task: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar is shutting down'));
    const previous = this.queues.get(name) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(() => undefined, () => undefined);
    this.queues.set(name, tail);
    void tail.then(() => {
      if (this.queues.get(name) === tail) this.queues.delete(name);
    });
    return run;
  }

  private async setText(file: AllowedFile, content: string, options: WriteOptions): Promise<ReadResult> {
    const resolved = await this.resolve(file);
    let read: FileRead | null = null;
    try {
      read = resolved.exists ? await readFile(resolved, file.name) : null;
    } catch (err) {
      throw this.fileError(file, err);
    }
    if (options.expectedMissing && read) throw conflict(file.name, sha256Hex(read.text));
    if (options.expectedHash !== undefined && (read ? sha256Hex(read.text) : undefined) !== options.expectedHash.toLowerCase()) {
      throw conflict(file.name, read ? sha256Hex(read.text) : undefined);
    }
    try {
      await replaceFile(resolved.real, content, read?.mode ?? 0o600);
      return this.result(file, await readFile(await resolveFile(this.options.root, file), file.name));
    } catch (err) {
      throw this.fileError(file, err);
    }
  }

  private async setMemory(file: AllowedFile, content: string, options: WriteOptions): Promise<ReadResult> {
    return this.underLock(file, async (resolved, lock) => {
      const { read, current } = await this.readCurrent(file, resolved);
      const shown = shownContent(file, read).content;
      if (options.expectedMissing && read) throw conflict(file.name, sha256Hex(shown));
      if (options.expectedHash !== undefined && (read ? sha256Hex(shown) : undefined) !== options.expectedHash.toLowerCase()) {
        throw conflict(file.name, read ? sha256Hex(shown) : undefined);
      }
      const next = parseMemoryMarkdown(content, [...current, ...(options.base ?? [])]);
      const result = mergeEntries(options.base, current, next);
      this.checkMemoryWrite(file, current, result);
      if (!read || serializeEntries(result) !== serializeEntries(current)) {
        await this.write(file, resolved, serializeEntries(result), lock, read?.mode);
      }
      const after = await readFile(resolved, file.name).catch((err: unknown) => {
        throw this.fileError(file, err);
      });
      return this.result(file, after);
    });
  }

  /**
   * Hermes' rules for a write, applied to the whole new list (memory_tool_store.py): each entry that
   * is new is scanned (:410, :433, :155) and must fit the limit on its own; the list must fit the
   * limit unless the write only removes entries (pruning is the way back under a lowered limit,
   * :386-397); an entry longer than the whole limit is free text written without delimiters, and
   * is not dropped from here (Hermes keeps a backup before it drops one, :389-397, :733-749).
   */
  private checkMemoryWrite(file: AllowedFile, current: readonly string[], result: readonly string[]): void {
    const limit = this.limit(file);
    const before = new Set(current);
    const added = result.filter((entry) => !before.has(entry));
    for (const entry of added) {
      if (entry.includes(ENTRY_DELIMITER) || entry.endsWith('\n§')) {
        throw invalidRequest('text cannot contain a line holding only §: it separates Hermes\' memory entries');
      }
      if (codePoints(entry) > limit) {
        throw invalidRequest(`An entry of ${n(codePoints(entry))} chars is longer than ${file.name}'s whole limit of ${n(limit)} chars.`);
      }
      const scan = firstThreatMessage(entry);
      if (scan) throw invalidRequest(scan);
    }
    const kept = new Set(result);
    const droppedOversized = current.some((entry) => !kept.has(entry) && codePoints(entry) > limit);
    if (droppedOversized) {
      throw invalidRequest(`${file.name} holds an entry longer than its whole limit (text written without § delimiters); remove it with Hermes' memory tool, which keeps a backup, or by hand. Nothing was written.`);
    }
    const total = charCount(result);
    if (added.length > 0 && total > limit) {
      throw invalidRequest(`This would put ${file.name} at ${n(total)}/${n(limit)} chars: free at least ${n(total - limit)} chars.`);
    }
  }

  /** The file now, as Hermes reads it under its lock; refused when it exists but cannot be read (memory_tool_store.py:64-70). */
  private async readCurrent(file: AllowedFile, resolved: ResolvedFile): Promise<{ read: FileRead | null; current: string[] }> {
    let read: FileRead | null;
    try {
      read = await readFile(resolved, file.name);
    } catch (err) {
      throw this.fileError(file, err);
    }
    return { read, current: shownContent(file, read).entries ?? [] };
  }

  private async write(file: AllowedFile, resolved: ResolvedFile, data: string, lock: HeldLock, mode?: number): Promise<void> {
    try {
      await replaceFile(resolved.real, data, mode ?? 0o600, () => lock.held());
    } catch (err) {
      throw this.fileError(file, err);
    }
  }

  /**
   * Run `task` holding Hermes' lock for a memory file: `<dir>/<name>.lock` beside the file's name,
   * as Hermes takes it (memory_tool_store.py:266). The memory directory is made first when it is
   * missing (the lock file goes in it), and the file is resolved again under the lock.
   */
  private async underLock<T>(file: AllowedFile, task: (resolved: ResolvedFile, lock: HeldLock) => Promise<T>): Promise<T> {
    let resolved = await this.resolve(file);
    if (!resolved.exists) {
      try {
        await fs.mkdir(resolved.dir, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw this.fileError(file, err);
      }
      resolved = await this.resolve(file);
    }
    let lock: HeldLock;
    try {
      lock = await this.options.locker.acquire(path.join(resolved.dir, `${file.segments.at(-1)}.lock`), this.options.lockTimeoutMs);
    } catch (err) {
      throw this.fileError(file, err);
    }
    try {
      // Checked again under the lock: what the path leads to may have changed while waiting
      const again = await this.resolve(file);
      if (again.real !== resolved.real || again.dir !== resolved.dir) throw invalidRequest(`unsafe workspace file "${file.name}"`);
      return await task(again, lock);
    } finally {
      await lock.release();
    }
  }
}
