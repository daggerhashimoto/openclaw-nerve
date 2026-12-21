/** Tests for the Later store: park, list, bring back, expiry and the file it keeps. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAttentionLater as createStore, DISMISS_STAMP, LATER_CHANGE_TTL_MS, LATER_MAX_ENTRIES, LATER_WOKEN_TTL_MS, type AttentionLater, type AttentionLaterOptions } from './attention-later.js';

const HOUR = 3_600_000;

describe('createAttentionLater', () => {
  let tmpDir: string;
  let filePath: string;
  let clock: number;
  let stores: AttentionLater[] = [];
  /** Each store's writes settle before the directory goes. */
  const createAttentionLater = (options: AttentionLaterOptions) => {
    const store = createStore(options);
    stores.push(store);
    return store;
  };

  beforeEach(async () => {
    stores = [];
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'attention-later-'));
    filePath = path.join(tmpDir, 'attention', 'later.json');
    clock = 1_800_000_000_000;
  });

  afterEach(async () => {
    await Promise.all(stores.map((store) => store.whenIdle()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('parks by time and by change, lists both, and a second park replaces the first', async () => {
    const later = createAttentionLater({ filePath, now: () => clock });
    await later.park({ key: 'tasks:t1:review', wake: 'time', until: clock + HOUR });
    clock += 1000;
    await later.park({ key: 'asks:agent:kim:main:ask:5', wake: 'change', stamp: 5 });

    expect(await later.list()).toEqual([
      { key: 'tasks:t1:review', wake: 'time', until: clock - 1000 + HOUR, parkedAt: clock - 1000 },
      { key: 'asks:agent:kim:main:ask:5', wake: 'change', stamp: 5, parkedAt: clock },
    ]);

    clock += 1000;
    await later.park({ key: 'tasks:t1:review', wake: 'change' });
    const list = await later.list();
    expect(list).toHaveLength(2);
    expect(list.find((entry) => entry.key === 'tasks:t1:review')).toEqual({ key: 'tasks:t1:review', wake: 'change', parkedAt: clock });
  });

  it('keeps a time entry three days after it woke, so a question it brought back still waits, and drops a change entry after a week', async () => {
    const later = createAttentionLater({ filePath, now: () => clock });
    await later.park({ key: 'a', wake: 'time', until: clock + HOUR });
    await later.park({ key: 'b', wake: 'change', stamp: 1 });

    clock += HOUR;
    expect((await later.list()).map((entry) => entry.key)).toEqual(['a', 'b']);
    clock += LATER_WOKEN_TTL_MS - 1;
    expect((await later.list()).map((entry) => entry.key)).toEqual(['a', 'b']);
    clock += 1;
    expect((await later.list()).map((entry) => entry.key)).toEqual(['b']);
    clock += LATER_CHANGE_TTL_MS;
    expect(await later.list()).toEqual([]);
  });

  it('brings an item back by key: its entry wakes now and is kept as a woken one', async () => {
    const later = createAttentionLater({ filePath, now: () => clock });
    const parkedAt = clock;
    await later.park({ key: 'a', wake: 'change', stamp: 5 });
    clock += HOUR;
    expect(await later.remove('a')).toBe(true);
    expect(await later.list()).toEqual([{ key: 'a', wake: 'time', until: clock, parkedAt }]);
    // Already back: nothing to bring back.
    expect(await later.remove('a')).toBe(false);
    expect(await later.remove('b')).toBe(false);
    clock += LATER_WOKEN_TTL_MS;
    expect(await later.list()).toEqual([]);
  });

  it('keeps entries on disk, so a Later set on one device holds on another', async () => {
    const first = createAttentionLater({ filePath, now: () => clock });
    await first.park({ key: 'a', wake: 'time', until: clock + HOUR });
    await first.park({ key: 'b', wake: 'change', stamp: 7 });
    await first.remove('a');
    await first.whenIdle();

    const second = createAttentionLater({ filePath, now: () => clock });
    expect(await second.list()).toEqual([
      { key: 'a', wake: 'time', until: clock, parkedAt: clock },
      { key: 'b', wake: 'change', stamp: 7, parkedAt: clock },
    ]);
  });

  it('reads a missing or broken file as nothing parked', async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, '{not json');
    const later = createAttentionLater({ filePath, now: () => clock });
    expect(await later.list()).toEqual([]);
  });

  it('keeps the newest entries when the cap is hit', async () => {
    const later = createAttentionLater({ now: () => clock });
    for (let index = 0; index <= LATER_MAX_ENTRIES; index += 1) {
      await later.park({ key: `k${index}`, wake: 'change' });
    }
    const keys = (await later.list()).map((entry) => entry.key);
    expect(keys).toHaveLength(LATER_MAX_ENTRIES);
    expect(keys).not.toContain('k0');
    expect(keys).toContain(`k${LATER_MAX_ENTRIES}`);
  });

  it('[D-48/M3] logs a warning when later.json on disk contains corrupt JSON', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, '{corrupt-json');
      const later = createAttentionLater({ filePath, now: () => clock });
      expect(await later.list()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[attention-later]'), expect.any(String));
    } finally {
      warn.mockRestore();
    }
  });

  it('[D-48/M4] concurrent writes from two instances targeting the same filePath do not collide on .tmp', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const a = createAttentionLater({ filePath, now: () => clock });
      const b = createAttentionLater({ filePath, now: () => clock });
      await Promise.all([
        ...Array.from({ length: 10 }, (_, i) => a.park({ key: `a:${i}`, wake: 'change', stamp: i })),
        ...Array.from({ length: 10 }, (_, i) => b.park({ key: `b:${i}`, wake: 'change', stamp: i })),
      ]);
      await Promise.all([a.whenIdle(), b.whenIdle()]);
      const saveWarnings = warn.mock.calls.filter(([message]) => String(message).includes('could not save'));
      expect(saveWarnings).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('[D-48/M6] rejects park() when disk path is unwritable instead of silently succeeding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const blocker = path.join(tmpDir, 'not-a-dir');
      await fs.writeFile(blocker, 'block');
      const impossiblePath = path.join(blocker, 'sub', 'later.json');
      const later = createAttentionLater({ filePath: impossiblePath, now: () => clock });
      await expect(
        later.park({ key: 'tasks:t1:review', wake: 'change', stamp: 100 }).then(async (entry) => {
          await later.whenIdle();
          return entry;
        }),
      ).rejects.toThrow();
      expect(await later.list()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('[CR#1] serializes concurrent park transactions so a failed write cannot be persisted by an overlapping request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realWrite = fsSync.promises.writeFile.bind(fsSync.promises);
    let writeCalls = 0;
    const writeSpy = vi.spyOn(fsSync.promises, 'writeFile').mockImplementation(async (...args) => {
      writeCalls += 1;
      if (writeCalls === 1) throw new Error('disk full on A');
      return realWrite(...args);
    });
    try {
      const later = createAttentionLater({ filePath, now: () => clock });
      const [resA, resB] = await Promise.allSettled([
        later.park({ key: 'tasks:a:review', wake: 'change', stamp: 1 }),
        later.park({ key: 'tasks:b:review', wake: 'change', stamp: 2 }),
      ]);
      expect(resA.status).toBe('rejected');
      expect(resB.status).toBe('fulfilled');

      expect((await later.list()).map((entry) => entry.key)).toEqual(['tasks:b:review']);

      const reloaded = createAttentionLater({ filePath, now: () => clock });
      expect((await reloaded.list()).map((entry) => entry.key)).toEqual(['tasks:b:review']);
    } finally {
      writeSpy.mockRestore();
      warn.mockRestore();
    }
  });

  it('[CR#2] restores evicted oldest entry when parking past the 500-entry cap fails on persistence', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const later = createAttentionLater({ filePath, now: () => clock });
    for (let index = 0; index < LATER_MAX_ENTRIES; index += 1) {
      await later.park({ key: `k${index}`, wake: 'change', stamp: index });
    }
    expect(await later.list()).toHaveLength(LATER_MAX_ENTRIES);

    const writeSpy = vi.spyOn(fsSync.promises, 'writeFile').mockRejectedValueOnce(new Error('ENOSPC'));
    try {
      await expect(later.park({ key: `k${LATER_MAX_ENTRIES}`, wake: 'change', stamp: LATER_MAX_ENTRIES })).rejects.toThrow('ENOSPC');
      const afterFail = (await later.list()).map((entry) => entry.key);
      expect(afterFail).toHaveLength(LATER_MAX_ENTRIES);
      expect(afterFail).toContain('k0');
      expect(afterFail).not.toContain(`k${LATER_MAX_ENTRIES}`);
    } finally {
      writeSpy.mockRestore();
      warn.mockRestore();
    }

    // Subsequent succeeding park enforces the 500-entry cap cleanly
    await later.park({ key: `k${LATER_MAX_ENTRIES}`, wake: 'change', stamp: LATER_MAX_ENTRIES });
    const afterSuccess = (await later.list()).map((entry) => entry.key);
    expect(afterSuccess).toHaveLength(LATER_MAX_ENTRIES);
    expect(afterSuccess).not.toContain('k0');
    expect(afterSuccess).toContain(`k${LATER_MAX_ENTRIES}`);
  });

  it('exempts dismissal entries from the 7-day change TTL while still letting remove() wake them', async () => {
    const later = createAttentionLater({ filePath, now: () => clock });
    await later.park({ key: 'tasks:t1:review:v1', wake: 'change', stamp: DISMISS_STAMP });
    await later.park({ key: 'tasks:t2:review', wake: 'change', stamp: clock });

    clock += LATER_CHANGE_TTL_MS * 4;
    const afterMonth = await later.list();
    expect(afterMonth.map((entry) => entry.key)).toEqual(['tasks:t1:review:v1']);

    expect(await later.remove('tasks:t1:review:v1')).toBe(true);
    clock += LATER_WOKEN_TTL_MS;
    expect(await later.list()).toEqual([]);
  });
});
