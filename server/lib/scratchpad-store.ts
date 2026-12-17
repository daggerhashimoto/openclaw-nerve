/**
 * Scratchpad note store: one JSON file behind a mutex.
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

function isNote(value: unknown): value is ScratchpadNote {
  const note = value as Partial<ScratchpadNote> | null;
  return typeof note === 'object' && note !== null
    && typeof note.id === 'string'
    && typeof note.text === 'string'
    && typeof note.pinned === 'boolean'
    && (note.archivedAt === null || typeof note.archivedAt === 'number')
    && typeof note.createdAt === 'number'
    && typeof note.updatedAt === 'number'
    && typeof note.version === 'number';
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
    || typeof data.revision !== 'number'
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

export class ScratchpadStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly withLock = createMutex();

  constructor(filePath: string = defaultScratchpadPath(), now: () => number = Date.now) {
    this.filePath = filePath;
    this.now = now;
  }

  async list(): Promise<{ notes: ScratchpadNote[]; revision: number }> {
    return this.withLock(async () => {
      const { notes, revision } = await this.read();
      return { notes, revision };
    });
  }

  async create(input: { id: string; text: string; createdAt?: number }): Promise<NoteChange> {
    return this.withLock(async () => {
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
      return { note, revision: await this.commit(data), changed: true };
    });
  }

  async update(id: string, patch: NotePatch): Promise<NoteChange> {
    return this.withLock(async () => {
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
        note.version += 1;
      }
      note.pinned = pinned;
      note.archivedAt = archived ? note.archivedAt ?? now : null;
      note.updatedAt = now;
      return { note, revision: await this.commit(data), changed: true };
    });
  }

  /** Deletes the note if its text is still the version the operator saw. Null when it was already gone. */
  async remove(id: string, version: number): Promise<{ revision: number } | null> {
    return this.withLock(async () => {
      const data = await this.read();
      if (data.deletedIds.includes(id)) return null;
      const note = this.find(data, id);
      if (note.version !== version) throw new NoteConflictError(note, data.revision);
      data.notes = data.notes.filter((other) => other !== note);
      data.deletedIds = [...data.deletedIds, id].slice(-DELETED_IDS_MAX);
      return { revision: await this.commit(data) };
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
    return parseData(raw);
  }

  private async commit(data: ScratchpadData): Promise<number> {
    data.revision += 1;
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp`;
    try {
      const file = await fs.promises.open(tmp, 'w', 0o600);
      try {
        await file.writeFile(JSON.stringify(data, null, 2));
        // The device drops its own copy once the server confirms, so the note has to be on disk by then.
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.promises.rename(tmp, this.filePath);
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
