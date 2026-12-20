/**
 * Scratchpad note store: one JSON file shared by local Nerve processes.
 *
 * Notes live in `${NERVE_DATA_DIR:-~/.nerve}/scratchpad/notes.json` (owner only). Every change
 * takes the lock, reads the file, and writes it back through a temporary file and a rename.
 *
 * The device that wrote a note picks its ID, so a create sent again after a lost answer finds the
 * note it already made. Deleted IDs are remembered for the same reason: a late retry must not
 * bring a deleted note back.
 *
 * A file that cannot be understood is left alone and every call fails. Starting over with an
 * empty list would overwrite the only copy. Errors never quote the file, because they are logged.
 * @module
 */

import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMutex } from './mutex.js';

export const SCRATCHPAD_SCHEMA_VERSION = 1;
/** The longest note, in UTF-16 units. The client holds the same limit. */
export const NOTE_TEXT_MAX = 20_000;
/** Deleted IDs kept, newest last. A retry comes within days, not thousands of deletes later. */
const DELETED_IDS_MAX = 5_000;

export interface ScratchpadNote {
  id: string;
  text: string;
  pinned: boolean;
  archivedAt: number | null;
  /** When it was written, by the clock of the device that wrote it. */
  createdAt: number;
  updatedAt: number;
  /** Counts changes of the text only, so a pin on one device never conflicts with an edit on another. */
  version: number;
}

interface ScratchpadData {
  schemaVersion: number;
  /** Goes up by one with every change, so a client can tell when it missed one. */
  revision: number;
  notes: ScratchpadNote[];
  deletedIds: string[];
}

export interface NoteChange {
  note: ScratchpadNote;
  revision: number;
  /** False when the request asked for what was already there. */
  changed: boolean;
}

type PendingChange = { revision: number } & ({ note: ScratchpadNote } | { deletedId: string });

export interface NotePatch {
  text?: string;
  /** The version the text was based on. Needed with `text`. */
  version?: number;
  pinned?: boolean;
  archived?: boolean;
}

export class NoteNotFoundError extends Error {
  constructor() {
    super('Note not found');
    this.name = 'NoteNotFoundError';
  }
}

export class NoteDeletedError extends Error {
  constructor() {
    super('Note was deleted');
    this.name = 'NoteDeletedError';
  }
}

export class NoteConflictError extends Error {
  latest: ScratchpadNote;
  revision: number;
  constructor(latest: ScratchpadNote, revision: number) {
    super('Note changed since it was read');
    this.name = 'NoteConflictError';
    this.latest = latest;
    this.revision = revision;
  }
}

export class ScratchpadUnreadableError extends Error {
  constructor(reason: string) {
    super(`Scratchpad notes file ${reason}`);
    this.name = 'ScratchpadUnreadableError';
  }
}

function emptyData(): ScratchpadData {
  return { schemaVersion: SCRATCHPAD_SCHEMA_VERSION, revision: 0, notes: [], deletedIds: [] };
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is number {
  // Date can represent at most 100 million days either side of the epoch.
  return isNonnegativeInteger(value) && value <= 8_640_000_000_000_000;
}

function increment(counter: number): number {
  if (counter === Number.MAX_SAFE_INTEGER) {
    throw new ScratchpadUnreadableError('has a counter that cannot be incremented safely');
  }
  return counter + 1;
}

function isNote(value: unknown): value is ScratchpadNote {
  const note = value as Partial<ScratchpadNote> | null;
  return typeof note === 'object' && note !== null
    && typeof note.id === 'string'
    && typeof note.text === 'string'
    && typeof note.pinned === 'boolean'
    && (note.archivedAt === null || isTimestamp(note.archivedAt))
    && isTimestamp(note.createdAt)
    && isTimestamp(note.updatedAt)
    && isNonnegativeInteger(note.version) && note.version > 0;
}

function parseData(raw: string): ScratchpadData {
  let data: Partial<ScratchpadData> | null;
  try {
    data = JSON.parse(raw) as Partial<ScratchpadData> | null;
  } catch {
    // The parser's message quotes the file, so it is dropped here.
    throw new ScratchpadUnreadableError('is not valid JSON');
  }
  if (typeof data?.schemaVersion === 'number' && data.schemaVersion > SCRATCHPAD_SCHEMA_VERSION) {
    throw new ScratchpadUnreadableError('was written by a newer Nerve');
  }
  if (
    data?.schemaVersion !== SCRATCHPAD_SCHEMA_VERSION
    || !isNonnegativeInteger(data.revision)
    || !Array.isArray(data.notes) || !data.notes.every(isNote)
    || !Array.isArray(data.deletedIds) || !data.deletedIds.every((id) => typeof id === 'string')
  ) {
    throw new ScratchpadUnreadableError('does not have the expected shape');
  }
  return data as ScratchpadData;
}

export function defaultScratchpadPath(): string {
  const root = process.env.NERVE_DATA_DIR || path.join(os.homedir() || process.cwd(), '.nerve');
  return path.join(root, 'scratchpad', 'notes.json');
}

/**
 * When a process started: clock ticks since boot from /proc on Linux, seconds since the epoch from
 * `ps` elsewhere (macOS). One source per platform, so a marker is only ever compared with its own
 * kind. 0 when it cannot be read, which never counts as a different process.
 */
export async function processStartTime(pid: number, source: 'proc' | 'ps' = process.platform === 'linux' ? 'proc' : 'ps'): Promise<number> {
  try {
    if (source === 'proc') {
      const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
      // The command name can hold spaces and parentheses; the fields after its last ')' cannot.
      const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
      return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : 0;
    }
    const out = await new Promise<string>((resolve, reject) => {
      childProcess.execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' }, timeout: 2_000 },
        (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
    const seconds = Math.floor(Date.parse(out.trim()) / 1000);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0;
  } catch {
    return 0;
  }
}

let selfStartTime = 0;
let selfStartTimePending: Promise<number> | null = null;

async function startedAt(pid: number | 'self'): Promise<number> {
  if (pid !== 'self') return processStartTime(pid);
  if (selfStartTime !== 0) return selfStartTime;
  if (!selfStartTimePending) {
    selfStartTimePending = processStartTime(process.pid)
      .then((started) => {
        if (started !== 0) selfStartTime = started;
        return started;
      })
      .finally(() => {
        selfStartTimePending = null;
      });
  }
  return selfStartTimePending;
}

// A PID alone cannot distinguish two stores in this process. Only the exact marker
// whose writer finished is safe to reclaim, never an unrecognized live marker.
const finishedOwners = new Set<string>();

/**
 * Whether the writer finished or its process ended. A dead PID has; so has a live one that
 * started at another time than the marker says, since the system gave that PID to a new process.
 */
async function ownerEnded(marker: string): Promise<boolean> {
  if (finishedOwners.has(marker)) return true;
  const [pid, started] = marker.split('.').map(Number);
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return true;
    // EPERM means another user owns this PID now; fall through to verify its start time.
    if (code !== 'EPERM') return false;
  }
  if (!started) return false;
  const now = await startedAt(pid);
  return now !== 0 && now !== started;
}

function unsupportedDirectorySync(err: unknown): boolean {
  // Linux accepts a read-only directory handle. fsync can report EINVAL for
  // unsupported descriptors; other filesystems report operation-not-supported.
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EINVAL' || code === 'ENOTSUP' || code === 'EOPNOTSUPP';
}

async function syncDirectory(directory: string): Promise<void> {
  let dir: fs.promises.FileHandle;
  try {
    dir = await fs.promises.open(directory, 'r');
  } catch (err) {
    // Some platforms refuse directory handles outright. These codes are only
    // expected on open, not when flushing or closing a handle we already got.
    const code = (err as NodeJS.ErrnoException).code;
    if (unsupportedDirectorySync(err) || code === 'EISDIR' || code === 'EPERM' || code === 'EACCES') return;
    throw err;
  }
  try {
    await dir.sync();
  } catch (err) {
    if (!unsupportedDirectorySync(err)) throw err;
  } finally {
    await dir.close();
  }
}

/**
 * Publish a non-empty directory in one rename: it cannot replace another non-empty
 * directory, and there is no window where the lock has no identifiable owner.
 * A waiter can remove a dead owner's unique marker without ever unlinking a new
 * owner's lock. Age alone is not enough: a slow or suspended writer still owns it.
 */
async function acquireWriterLock(file: string, unsyncedParents: Set<string>): Promise<() => Promise<void>> {
  const lock = `${file}.lock`;
  const owner = `${process.pid}.${await startedAt('self')}.${randomUUID()}`;
  const candidate = `${lock}.${owner}`;
  const directory = path.resolve(path.dirname(file));
  const firstCreated = await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  if (firstCreated) {
    // Each new directory has an entry in its parent, up to and including the first one made.
    let child = directory;
    while (child !== path.dirname(child)) {
      const parent = path.dirname(child);
      unsyncedParents.add(parent);
      if (child === firstCreated) break;
      child = parent;
    }
  }
  // mkdir won't report the same directories again after a failed sync.
  for (const parent of unsyncedParents) {
    await syncDirectory(parent);
    unsyncedParents.delete(parent);
  }
  await fs.promises.mkdir(candidate, { mode: 0o700 });
  try {
    await fs.promises.writeFile(path.join(candidate, owner), '', { mode: 0o600 });
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        await fs.promises.rename(candidate, lock);
        return () => finishWriterLock(lock, owner);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EPERM') throw err;
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for scratchpad writer');
      const entries = await fs.promises.readdir(lock).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return [];
      });
      if (entries.length === 0) {
        // Empty after release; some platforms cannot rename over an empty directory.
        await fs.promises.rmdir(lock).catch(() => {});
      } else if (entries.length === 1 && /^\d+\.\d+\.[a-f0-9-]+$/.test(entries[0]) && await ownerEnded(entries[0])) {
        await releaseWriterLock(lock, entries[0]);
        continue;
      }
      await delay(20);
    }
  } catch (err) {
    await fs.promises.rm(candidate, { recursive: true, force: true });
    throw err;
  }
}

async function finishWriterLock(lock: string, owner: string): Promise<void> {
  // Cleanup must not hide the write result (or the original write error). A waiter
  // can also finish this cleanup if the marker outlives both attempts.
  finishedOwners.add(owner);
  try {
    await releaseWriterLock(lock, owner);
  } catch {
    await delay(20);
    await releaseWriterLock(lock, owner).catch(() => {
      console.warn('[scratchpad] Could not remove the writer marker; retrying in the background');
      retryWriterCleanup(lock, owner, 0);
    });
  }
}

/**
 * The finished state lives only in this process, so a writer in another process would wait on a
 * marker that names this live process. Keep trying to remove it until it is gone.
 */
function retryWriterCleanup(lock: string, owner: string, attempt: number): void {
  const timer = setTimeout(() => {
    if (!finishedOwners.has(owner)) return;
    releaseWriterLock(lock, owner).catch(() => retryWriterCleanup(lock, owner, attempt + 1));
  }, Math.min(30_000, 100 * 2 ** attempt));
  timer.unref?.();
}

async function releaseWriterLock(lock: string, owner: string): Promise<void> {
  await fs.promises.rm(path.join(lock, owner), { force: true });
  finishedOwners.delete(owner);
  // A new owner may already have replaced the empty directory. Never remove it recursively.
  await fs.promises.rmdir(lock).catch(() => {});
}

// Only commit creates snapshots, always under the writer lock. Once we own it,
// any remaining snapshot belongs to an interrupted write and may hold deleted text.
async function removeAbandonedSnapshots(file: string): Promise<void> {
  const directory = path.dirname(file);
  const prefix = path.basename(file) + '.';
  const snapshot = /^\d+\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith(prefix) && snapshot.test(entry.name.slice(prefix.length))) {
      await fs.promises.unlink(path.join(directory, entry.name));
    }
  }
}

export class ScratchpadStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly withLock = createMutex();
  private readonly unsyncedParents = new Set<string>();
  private pendingChange?: PendingChange;
  /** The newest revision this store has read or written. */
  private observedRevision = 0;

  constructor(filePath: string = defaultScratchpadPath(), now: () => number = Date.now) {
    this.filePath = filePath;
    this.now = now;
    // A previous writer may have made the scratchpad and data directories but failed to sync them.
    // Any of their ancestors can be new too, so all of them are synced once.
    for (let dir = path.dirname(path.dirname(path.resolve(filePath))); ; dir = path.dirname(dir)) {
      this.unsyncedParents.add(dir);
      if (dir === path.dirname(dir)) break;
    }
  }

  private withWriteLock<T>(write: () => Promise<T>): Promise<T> {
    return this.withLock(async () => {
      const release = await acquireWriterLock(this.filePath, this.unsyncedParents);
      try {
        await removeAbandonedSnapshots(this.filePath);
        const result = await write();
        // Even a no-op retry can be the first successful sync after a rename.
        await syncDirectory(path.dirname(this.filePath));
        return result;
      } finally {
        await release();
      }
    });
  }

  /** After a successful request, publish the latest rename, even if this request changed nothing. */
  announcePending(announce: (change: PendingChange) => void): void {
    if (!this.pendingChange) return;
    // Another process committed since: this change may no longer be true. Its own clients only
    // hear about that change from it, and a later event's revision gap makes them read the list.
    if (this.pendingChange.revision >= this.observedRevision) announce(this.pendingChange);
    this.pendingChange = undefined;
  }

  async list(): Promise<{ notes: ScratchpadNote[]; revision: number }> {
    return this.withLock(async () => {
      const { notes, revision } = await this.read();
      return { notes, revision };
    });
  }

  async get(id: string): Promise<{ note: ScratchpadNote; revision: number }> {
    return this.withLock(async () => {
      const data = await this.read();
      return { note: this.find(data, id), revision: data.revision };
    });
  }

  async create(input: { id: string; text: string; createdAt?: number }): Promise<NoteChange> {
    return this.withWriteLock(async () => {
      const data = await this.read();
      const existing = data.notes.find((note) => note.id === input.id);
      if (existing) return { note: existing, revision: data.revision, changed: false };
      if (data.deletedIds.includes(input.id)) throw new NoteDeletedError();
      const now = this.now();
      const note: ScratchpadNote = {
        id: input.id,
        text: input.text,
        pinned: false,
        archivedAt: null,
        // A device clock that runs ahead must not hold its notes at the top of the list.
        createdAt: Math.min(input.createdAt ?? now, now),
        updatedAt: now,
        version: 1,
      };
      data.notes.push(note);
      return { note, revision: await this.commit(data, { note }), changed: true };
    });
  }

  async update(id: string, patch: NotePatch): Promise<NoteChange> {
    return this.withWriteLock(async () => {
      const data = await this.read();
      const note = this.find(data, id);
      const newText = patch.text !== undefined && patch.text !== note.text;
      if (newText && patch.version !== note.version) throw new NoteConflictError(note, data.revision);

      const pinned = patch.pinned ?? note.pinned;
      const archived = patch.archived ?? note.archivedAt !== null;
      if (!newText && pinned === note.pinned && archived === (note.archivedAt !== null)) {
        return { note, revision: data.revision, changed: false };
      }

      const now = this.now();
      if (newText) {
        note.text = patch.text!;
        note.version = increment(note.version);
      }
      note.pinned = pinned;
      note.archivedAt = archived ? note.archivedAt ?? now : null;
      note.updatedAt = now;
      return { note, revision: await this.commit(data, { note }), changed: true };
    });
  }

  /** Deletes the note if its text is still the version the operator saw. Null when it was already gone. */
  async remove(id: string, version: number): Promise<{ revision: number } | null> {
    return this.withWriteLock(async () => {
      const data = await this.read();
      if (data.deletedIds.includes(id)) return null;
      const note = this.find(data, id);
      if (note.version !== version) throw new NoteConflictError(note, data.revision);
      data.notes = data.notes.filter((other) => other !== note);
      data.deletedIds = [...data.deletedIds, id].slice(-DELETED_IDS_MAX);
      return { revision: await this.commit(data, { deletedId: id }) };
    });
  }

  private find(data: ScratchpadData, id: string): ScratchpadNote {
    const note = data.notes.find((candidate) => candidate.id === id);
    if (note) return note;
    throw data.deletedIds.includes(id) ? new NoteDeletedError() : new NoteNotFoundError();
  }

  private async read(): Promise<ScratchpadData> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyData();
      throw err;
    }
    const data = parseData(raw);
    this.observedRevision = Math.max(this.observedRevision, data.revision);
    return data;
  }

  private async commit(data: ScratchpadData, change: { note: ScratchpadNote } | { deletedId: string }): Promise<number> {
    data.revision = increment(data.revision);
    const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const file = await fs.promises.open(tmp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(data, null, 2));
        // The device drops its own copy once the server confirms, so the note has to be on disk by then.
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.promises.rename(tmp, this.filePath);
      this.observedRevision = Math.max(this.observedRevision, data.revision);
      // A failed directory sync can still leave this revision visible. If another
      // change overtakes it, clients see a revision gap and reload the full list.
      this.pendingChange = { revision: data.revision, ...change };
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw err;
    }
    return data.revision;
  }
}

let shared: ScratchpadStore | undefined;

export function getScratchpadStore(): ScratchpadStore {
  shared ??= new ScratchpadStore();
  return shared;
}
