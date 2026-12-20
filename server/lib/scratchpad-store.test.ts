/** Tests for the scratchpad note store: what could lose a note, copy one, or bring one back. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  processStartTime,
  NoteConflictError,
  NoteDeletedError,
  NoteNotFoundError,
  ScratchpadStore,
  ScratchpadUnreadableError,
} from './scratchpad-store.js';

describe('ScratchpadStore', () => {
  let dir: string;
  let file: string;
  let clock: number;
  let store: ScratchpadStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scratchpad-store-'));
    file = path.join(dir, 'scratchpad', 'notes.json');
    clock = 1_000;
    store = new ScratchpadStore(file, () => clock);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('starts empty without a file, and a fresh store reads back what was written', async () => {
    expect(await store.list()).toEqual({ notes: [], revision: 0 });
    const { note } = await store.create({ id: randomUUID(), text: 'Buy milk', createdAt: 900 });
    expect(note).toMatchObject({ text: 'Buy milk', createdAt: 900, updatedAt: 1_000, version: 1, pinned: false, archivedAt: null });
    expect(await new ScratchpadStore(file).list()).toEqual({ notes: [note], revision: 1 });
  });

  it('stores the text and times of a note and nothing about where it was written', async () => {
    const { note } = await store.create({ id: randomUUID(), text: 'x' });
    expect(Object.keys(note).sort()).toEqual(['archivedAt', 'createdAt', 'id', 'pinned', 'text', 'updatedAt', 'version']);
  });

  it('keeps the file to its owner', async () => {
    await store.create({ id: randomUUID(), text: 'x' });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  });

  it('answers a repeated create with the note it already made', async () => {
    const id = randomUUID();
    const first = await store.create({ id, text: 'Once' });
    const again = await store.create({ id, text: 'Once' });
    expect(again).toEqual({ ...first, changed: false });
    expect((await store.list()).notes).toHaveLength(1);
  });

  it('makes one note when the same create arrives many times at once', async () => {
    const id = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => store.create({ id, text: 'Once' })));
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect((await store.list()).notes).toHaveLength(1);
  });

  it('keeps every note when many are written at once', async () => {
    const ids = Array.from({ length: 25 }, () => randomUUID());
    await Promise.all(ids.map((id, index) => store.create({ id, text: `Note ${index}` })));
    const { notes, revision } = await store.list();
    expect(new Set(notes.map((note) => note.id))).toEqual(new Set(ids));
    expect(revision).toBe(25);
  });

  it('keeps every complete note and revision when two instances write the same file', async () => {
    const second = new ScratchpadStore(file);
    const entries = Array.from({ length: 20 }, (_, i) => ({ id: randomUUID(), text: String(i).repeat(1_000) }));
    const rename = vi.spyOn(fs, 'rename');
    const results = await Promise.allSettled(entries.map((entry, i) => (i % 2 ? store : second).create(entry)));
    expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
    const { revision, notes } = await new ScratchpadStore(file).list();
    expect(revision).toBe(entries.length);
    expect(new Map(notes.map(({ id, text }) => [id, text]))).toEqual(new Map(entries.map(({ id, text }) => [id, text])));
    const temps = rename.mock.calls.filter(([, to]) => to === file).map(([from]) => from);
    expect(new Set(temps).size).toBe(entries.length);
    expect(await fs.readdir(path.dirname(file))).toEqual(['notes.json']);
  });

  it('lets another store reclaim a finished writer marker after repeated cleanup failures', async () => {
    const lock = `${file}.lock`;
    const { rm } = fs;
    const failed = vi.spyOn(fs, 'rm').mockImplementation(async (name, options) => {
      if (String(name).startsWith(lock + path.sep)) throw new Error('busy');
      return rm(name, options);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(store.create({ id: randomUUID(), text: 'First' })).resolves.toMatchObject({ revision: 1 });
    expect(await fs.readdir(lock)).toHaveLength(1);
    failed.mockRestore();
    const second = new ScratchpadStore(file);
    await expect(second.create({ id: randomUUID(), text: 'Second' })).resolves.toMatchObject({ revision: 2 });
    expect(await fs.readdir(path.dirname(file))).toEqual(['notes.json']);
  });

  it('recovers a lock left by a dead writer even when two instances race to reclaim it', async () => {
    const lock = `${file}.lock`;
    await fs.mkdir(lock, { recursive: true });
    await fs.writeFile(path.join(lock, `2147483647.0.${randomUUID()}`), '');
    const second = new ScratchpadStore(file);
    await Promise.allSettled([
      store.create({ id: randomUUID(), text: 'One' }),
      second.create({ id: randomUUID(), text: 'Two' }),
    ]);
    expect((await store.list()).revision).toBe(2);
    expect(await fs.readdir(path.dirname(file))).toEqual(['notes.json']);
  });

  it.skipIf(process.platform !== 'linux')('recovers a lock whose PID now belongs to a process that started later', async () => {
    const lock = `${file}.lock`;
    await fs.mkdir(lock, { recursive: true });
    // This test's own PID is alive, but not since tick 1: the system gave it to a new process.
    await fs.writeFile(path.join(lock, `${process.pid}.1.${randomUUID()}`), '');
    await store.create({ id: randomUUID(), text: 'After a crash' });
    expect((await store.list()).revision).toBe(1);
    expect(await fs.readdir(path.dirname(file))).toEqual(['notes.json']);
  });

  it('recovers a lock when process.kill reports EPERM for a reused PID with a different start time', async () => {
    const lock = `${file}.lock`;
    await fs.mkdir(lock, { recursive: true });
    await fs.writeFile(path.join(lock, `${process.pid}.1.${randomUUID()}`), '');
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === process.pid && signal === 0) {
        throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
      }
      return kill(pid, signal);
    });
    await store.create({ id: randomUUID(), text: 'Recovered across UID reuse' });
    expect((await store.list()).revision).toBe(1);
    expect(await fs.readdir(path.dirname(file))).toEqual(['notes.json']);
  });

  it('keeps waiting when process.kill reports EPERM and the PID still has the same start time', async () => {
    const lock = `${file}.lock`;
    await fs.mkdir(lock, { recursive: true });
    const started = await processStartTime(process.pid);
    await fs.writeFile(path.join(lock, `${process.pid}.${started}.${randomUUID()}`), '');
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === process.pid && signal === 0) {
        throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
      }
      return kill(pid, signal);
    });
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1_000));
    await expect(store.create({ id: randomUUID(), text: 'Still owned' })).rejects.toThrow('Timed out waiting for scratchpad writer');
    expect(await fs.readdir(lock)).toHaveLength(1);
  });

  it('memoizes the current process start time across subsequent writes', async () => {
    await store.create({ id: randomUUID(), text: 'Warm' });
    const execSpy = vi.spyOn(childProcess, 'execFile');
    const readSpy = vi.spyOn(fs, 'readFile');
    await store.create({ id: randomUUID(), text: 'Second' });
    await store.create({ id: randomUUID(), text: 'Third' });
    expect(execSpy).not.toHaveBeenCalled();
    const procReads = readSpy.mock.calls.filter(([target]) => String(target) === `/proc/${process.pid}/stat`);
    expect(procReads).toEqual([]);
  });

  it('keeps waiting for a live writer whose start time matches', async () => {
    const lock = `${file}.lock`;
    await fs.mkdir(lock, { recursive: true });
    const stat = await fs.readFile('/proc/self/stat', 'utf8').catch(() => '');
    const started = stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] : '0';
    await fs.writeFile(path.join(lock, `${process.pid}.${started}.${randomUUID()}`), '');
    // Each look at the clock moves it a second on, so the five-second wait runs out quickly.
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1_000));
    await expect(store.create({ id: randomUUID(), text: 'Waits' })).rejects.toThrow('Timed out waiting for scratchpad writer');
    expect(await fs.readdir(lock)).toHaveLength(1);
  });

  it('syncs the parent of every new directory on the first write only', async () => {
    const data = path.join(dir, 'data');
    const nested = new ScratchpadStore(path.join(data, 'scratchpad', 'notes.json'));
    const synced: string[] = [];
    const { open } = fs;
    vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      if (name !== data && name !== dir) return open(name, flags, mode);
      return {
        sync: async () => { synced.push(name); },
        close: async () => {},
      } as unknown as fs.FileHandle;
    });
    await nested.create({ id: randomUUID(), text: 'First' });
    expect(synced).toEqual([data, dir]);
    await nested.create({ id: randomUUID(), text: 'Second' });
    expect(synced).toEqual([data, dir]);
  });

  it('retries a failed parent sync even when the directories already exist', async () => {
    const nested = new ScratchpadStore(path.join(dir, 'data', 'scratchpad', 'notes.json'));
    const input = { id: randomUUID(), text: 'First' };
    const { open } = fs;
    const error = Object.assign(new Error('I/O failure'), { code: 'EIO' });
    const sync = vi.fn().mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValue(undefined);
    vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      if (name !== dir) return open(name, flags, mode);
      return { sync, close: async () => {} } as unknown as fs.FileHandle;
    });
    await expect(nested.create(input)).rejects.toBe(error);
    await expect(nested.create(input)).rejects.toBe(error);
    expect(await nested.list()).toEqual({ notes: [], revision: 0 });
    await expect(nested.create(input)).resolves.toMatchObject({ revision: 1, changed: true });
    await expect(nested.create(input)).resolves.toMatchObject({ revision: 1, changed: false });
    expect(sync).toHaveBeenCalledTimes(3);
  });

  it('reads a comparable start time where /proc is missing, as on macOS', async () => {
    const first = await processStartTime(process.pid, 'ps');
    expect(first).toBeGreaterThan(1_600_000_000);
    expect(Math.abs(first - Math.floor((Date.now() - process.uptime() * 1000) / 1000))).toBeLessThanOrEqual(2);
    expect(await processStartTime(process.pid, 'ps')).toBe(first);
    expect(await processStartTime(2147483647, 'ps')).toBe(0);
  });

  it('syncs and closes the parent directory after rename before acknowledging a save', async () => {
    const events: string[] = [];
    const { open, rename } = fs;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === file) events.push('rename');
    });
    vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      if (name !== path.dirname(file)) return open(name, flags, mode);
      events.push('open ' + flags);
      return {
        sync: async () => { events.push('sync'); throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }); },
        close: async () => { events.push('close'); },
      } as unknown as fs.FileHandle;
    });
    await store.create({ id: randomUUID(), text: 'Durable' });
    expect(events).toEqual(['rename', 'open r', 'sync', 'close']);
  });

  it.each([
    ['open', 'EMFILE'], ['sync', 'EIO'], ['sync', 'EACCES'], ['close', 'EIO'],
  ])('fails a save on directory %s error %s after rename', async (stage, code) => {
    const { open } = fs;
    const error = Object.assign(new Error(code), { code });
    const close = vi.fn(async () => { if (stage === 'close') throw error; });
    vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      if (name !== path.dirname(file)) return open(name, flags, mode);
      if (stage === 'open') throw error;
      return {
        sync: async () => { if (stage === 'sync') throw error; },
        close,
      } as unknown as fs.FileHandle;
    });
    await expect(store.create({ id: randomUUID(), text: 'Pending' })).rejects.toBe(error);
    expect((await store.list()).revision).toBe(1);
    expect(close).toHaveBeenCalledTimes(stage === 'open' ? 0 : 1);
  });

  it('drops a missed announcement that another process has overtaken', async () => {
    const { open } = fs;
    // The next sync of the scratchpad directory fails; everything else is real.
    const failSync = () => {
      let failing = true;
      vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
        if (!failing || name !== path.dirname(file)) return open(name, flags, mode);
        failing = false;
        return { sync: async () => { throw Object.assign(new Error('I/O failure'), { code: 'EIO' }); }, close: async () => {} } as unknown as fs.FileHandle;
      });
    };
    const announced: number[] = [];
    // On its own, the missed change is announced by the next successful request.
    failSync();
    await expect(store.create({ id: randomUUID(), text: 'Missed' })).rejects.toThrow('I/O failure');
    vi.restoreAllMocks();
    await store.list();
    store.announcePending((change) => announced.push(change.revision));
    expect(announced).toEqual([1]);
    // Overtaken by another writer, it is not.
    failSync();
    await expect(store.create({ id: randomUUID(), text: 'Missed again' })).rejects.toThrow('I/O failure');
    vi.restoreAllMocks();
    await new ScratchpadStore(file).create({ id: randomUUID(), text: 'Newer elsewhere' });
    await store.list();
    store.announcePending((change) => announced.push(change.revision));
    expect(announced).toEqual([1]);
  });

  it('keeps removing a finished writer marker in the background after both attempts fail', async () => {
    const lock = `${file}.lock`;
    const { rm } = fs;
    let failures = 2;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target).startsWith(lock + path.sep) && failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return rm(target, options);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await store.create({ id: randomUUID(), text: 'Kept' });
    expect(await fs.readdir(lock)).toHaveLength(1);
    await vi.waitFor(async () => expect(await fs.readdir(path.dirname(file))).toEqual(['notes.json']), { timeout: 2_000 });
  });

  it('syncs every ancestor of a new data directory once', async () => {
    const deep = path.join(dir, 'a', 'b', 'c', 'scratchpad', 'notes.json');
    const { open } = fs;
    const opened: string[] = [];
    vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      if (flags === 'r') opened.push(String(name));
      return open(name, flags, mode);
    });
    const deepStore = new ScratchpadStore(deep);
    await deepStore.create({ id: randomUUID(), text: 'Deep' });
    for (const ancestor of [path.join(dir, 'a', 'b', 'c'), path.join(dir, 'a', 'b'), path.join(dir, 'a'), dir, path.parse(dir).root]) {
      expect(opened).toContain(ancestor);
    }
    opened.length = 0;
    await deepStore.create({ id: randomUUID(), text: 'Again' });
    expect(opened).toEqual([path.dirname(deep)]);
  });

  it('syncs an existing note on each create retry before confirming it', async () => {
    const input = { id: randomUUID(), text: 'Pending' };
    const first = await store.create(input);
    const { open } = fs;
    const sync = vi.fn().mockRejectedValueOnce(Object.assign(new Error('I/O failure'), { code: 'EIO' }))
      .mockResolvedValue(undefined);
    vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      if (name !== path.dirname(file)) return open(name, flags, mode);
      return { sync, close: async () => {} } as unknown as fs.FileHandle;
    });
    await expect(store.create(input)).rejects.toThrow('I/O failure');
    await expect(store.create(input)).resolves.toEqual({ ...first, changed: false });
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('removes abandoned snapshots before deleting a note but leaves unrelated files alone', async () => {
    const id = randomUUID();
    await store.create({ id, text: 'Private' });
    await fs.copyFile(file, `${file}.123.${randomUUID()}.tmp`);
    await fs.copyFile(file, `${file}.456.${randomUUID()}.tmp`);
    await fs.writeFile(`${file}.bak`, '');
    await fs.writeFile(path.join(path.dirname(file), 'other.tmp'), '');
    await store.remove(id, 1);
    expect(await fs.readFile(file, 'utf8')).not.toContain('Private');
    expect((await fs.readdir(path.dirname(file))).sort()).toEqual(['notes.json', 'notes.json.bak', 'other.tmp']);
  });

  it('preserves temporary files without the exact snapshot PID and UUID', async () => {
    const names = ['backup', '123.not-a-uuid', `backup.${randomUUID()}`, `123.${randomUUID()}.copy`];
    await fs.mkdir(path.dirname(file), { recursive: true });
    for (const name of names) await fs.writeFile(`${file}.${name}.tmp`, 'backup');
    await store.create({ id: randomUUID(), text: 'New' });
    for (const name of names) expect(await fs.readFile(`${file}.${name}.tmp`, 'utf8')).toBe('backup');
  });

  it('does not confirm deletion if a snapshot cannot be cleaned up', async () => {
    const id = randomUUID();
    await store.create({ id, text: 'Private' });
    await fs.copyFile(file, `${file}.123.${randomUUID()}.tmp`);
    vi.spyOn(fs, 'unlink').mockRejectedValueOnce(new Error('busy'));
    await expect(store.remove(id, 1)).rejects.toThrow('busy');
    expect((await store.list()).notes).toHaveLength(1);
    await expect(store.remove(id, 1)).resolves.toEqual({ revision: 2 });
    expect(await fs.readdir(path.dirname(file))).toEqual(['notes.json']);
  });

  it('does not bring a deleted note back when its create is sent again', async () => {
    const id = randomUUID();
    await store.create({ id, text: 'Gone' });
    await store.remove(id, 1);
    await expect(store.create({ id, text: 'Gone' })).rejects.toBeInstanceOf(NoteDeletedError);
    expect((await store.list()).notes).toEqual([]);
  });

  it('does not let a device clock that runs ahead date a note in the future', async () => {
    const { note } = await store.create({ id: randomUUID(), text: 'x', createdAt: 5_000 });
    expect(note.createdAt).toBe(1_000);
  });

  it('refuses the second of two edits based on the same version and hands back the first', async () => {
    const id = randomUUID();
    await store.create({ id, text: 'Draft' });
    const results = await Promise.allSettled([
      store.update(id, { text: 'From the phone', version: 1 }),
      store.update(id, { text: 'From the desk', version: 1 }),
    ]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    const refusal = (results[1] as PromiseRejectedResult).reason as NoteConflictError;
    expect(refusal).toBeInstanceOf(NoteConflictError);
    expect(refusal.latest).toMatchObject({ text: 'From the phone', version: 2 });
    expect((await store.list()).notes[0].text).toBe('From the phone');
  });

  it('accepts an edit that was already saved, so a retry after a lost answer is not a conflict', async () => {
    const id = randomUUID();
    await store.create({ id, text: 'Draft' });
    await store.update(id, { text: 'Final', version: 1 });
    expect(await store.update(id, { text: 'Final', version: 1 })).toMatchObject({ changed: false, revision: 2 });
  });

  it('pins and archives without touching the version, so an edit open elsewhere still saves', async () => {
    const id = randomUUID();
    await store.create({ id, text: 'Draft' });
    clock = 2_000;
    await store.update(id, { pinned: true, archived: true });
    const { note } = await store.update(id, { text: 'Final', version: 1 });
    expect(note).toMatchObject({ text: 'Final', version: 2, pinned: true, archivedAt: 2_000 });
    expect((await store.update(id, { archived: false })).note).toMatchObject({ archivedAt: null, pinned: true });
  });

  it('refuses to delete text the operator has not seen', async () => {
    const id = randomUUID();
    await store.create({ id, text: 'Draft' });
    await store.update(id, { text: 'Much longer now', version: 1 });
    await expect(store.remove(id, 1)).rejects.toBeInstanceOf(NoteConflictError);
    expect(await store.remove(id, 2)).toEqual({ revision: 3 });
    expect(await store.remove(id, 2)).toBeNull();
  });

  it('tells a deleted note from one it never had', async () => {
    const id = randomUUID();
    await store.create({ id, text: 'x' });
    await store.remove(id, 1);
    await expect(store.update(id, { pinned: true })).rejects.toBeInstanceOf(NoteDeletedError);
    await expect(store.update(randomUUID(), { pinned: true })).rejects.toBeInstanceOf(NoteNotFoundError);
  });

  it.each([
    ['cut off', '{"schemaVersion":1,"revision":3,"notes":[{"id":"a","text":"secret plan'],
    ['empty', ''],
    ['not a note list', '{"schemaVersion":1,"revision":3,"notes":{"text":"secret plan"},"deletedIds":[]}'],
    ['holding a broken note', '{"schemaVersion":1,"revision":3,"notes":[{"text":"secret plan"}],"deletedIds":[]}'],
    ['from a newer Nerve', '{"schemaVersion":2,"notes":[{"text":"secret plan"}]}'],
  ])('leaves a file that is %s as it is and does not quote it', async (_name, content) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    for (const attempt of [store.list(), store.create({ id: randomUUID(), text: 'New' })]) {
      const error = await attempt.then(() => null, (err: unknown) => err as Error);
      expect(error).toBeInstanceOf(ScratchpadUnreadableError);
      expect(error!.message).not.toContain('secret');
    }
    expect(await fs.readFile(file, 'utf-8')).toBe(content);
  });

  it.each([
    ['revision', '1e400'], ['revision', '-1'], ['revision', '0.5'], ['revision', '9007199254740992'],
    ['version', '1e400'], ['version', '0'], ['version', '1.5'], ['version', '9007199254740992'],
    ['createdAt', '8640000000000001'], ['updatedAt', '8640000000000001'], ['archivedAt', '8640000000000001'],
    ['createdAt', '1e400'], ['updatedAt', '-1'], ['archivedAt', '1e400'],
  ])('does not read or overwrite a file with %s set to %s', async (field, value) => {
    await store.create({ id: randomUUID(), text: 'Kept' });
    // JSON.parse accepts 1e400 as Infinity; JSON.stringify would turn it into null.
    const raw = (await fs.readFile(file, 'utf8')).replace(new RegExp(`"${field}": (null|[0-9]+)`), `"${field}": ${value}`);
    await fs.writeFile(file, raw);
    await expect(store.list()).rejects.toBeInstanceOf(ScratchpadUnreadableError);
    await expect(store.create({ id: randomUUID(), text: 'New' })).rejects.toBeInstanceOf(ScratchpadUnreadableError);
    expect(await fs.readFile(file, 'utf8')).toBe(raw);
  });

  it('accepts timestamps at the last millisecond representable by Date', async () => {
    clock = 8_640_000_000_000_000;
    const { note } = await store.create({ id: randomUUID(), text: 'Kept' });
    await store.update(note.id, { archived: true });
    expect((await store.list()).notes[0]).toMatchObject({ createdAt: clock, updatedAt: clock, archivedAt: clock });
  });

  it.each(['revision', 'version'])('does not overflow the %s on edit', async (field) => {
    const { note } = await store.create({ id: randomUUID(), text: 'Kept' });
    const raw = (await fs.readFile(file, 'utf8')).replace(`"${field}": 1`, `"${field}": ${Number.MAX_SAFE_INTEGER}`);
    await fs.writeFile(file, raw);
    const { notes } = await store.list();
    await expect(store.update(note.id, { text: 'New', version: notes[0].version })).rejects.toBeInstanceOf(ScratchpadUnreadableError);
    expect(await fs.readFile(file, 'utf8')).toBe(raw);
  });

  it('keeps the old file and the next write when one write fails', async () => {
    const { note } = await store.create({ id: randomUUID(), text: 'Kept' });
    const { rename } = fs;
    const failingRename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === file) throw new Error('disk failure');
      await rename(from, to);
    });
    await expect(store.create({ id: randomUUID(), text: 'Lost?' })).rejects.toThrow();
    expect((await store.list()).notes).toEqual([note]);
    failingRename.mockRestore();
    expect(await fs.readdir(path.dirname(file))).toEqual(['notes.json']);
    await store.create({ id: randomUUID(), text: 'Second try' });
    expect((await store.list()).notes.map((entry) => entry.text)).toEqual(['Kept', 'Second try']);
  });
});
