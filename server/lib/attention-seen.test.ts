/** Tests for the seen store: add, list, the cap and the file it keeps. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAttentionSeen as createStore, SEEN_MAX_KEYS, type AttentionSeen } from './attention-seen.js';

describe('createAttentionSeen', () => {
  let tmpDir: string;
  let filePath: string;
  let stores: AttentionSeen[] = [];
  /** Each store's writes settle before the directory goes. */
  const createAttentionSeen = (options: Parameters<typeof createStore>[0]) => {
    const store = createStore(options);
    stores.push(store);
    return store;
  };

  beforeEach(async () => {
    stores = [];
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'attention-seen-'));
    filePath = path.join(tmpDir, 'attention', 'seen.json');
  });

  afterEach(async () => {
    await Promise.all(stores.map((store) => store.whenIdle()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('lists the keys oldest first, and marking one again makes it the newest', async () => {
    const seen = createAttentionSeen({ filePath });
    expect(await seen.list()).toEqual([]);
    await seen.add(['a', 'b']);
    await seen.add(['c', 'a']);
    expect(await seen.list()).toEqual(['b', 'c', 'a']);
  });

  it('keeps keys on disk, so a mark made on one device holds on another', async () => {
    const first = createAttentionSeen({ filePath });
    await first.add(['tasks:t1:task-failed:5', 'crons:c1:cron-failed:6']);
    await first.whenIdle();

    const second = createAttentionSeen({ filePath });
    expect(await second.list()).toEqual(['tasks:t1:task-failed:5', 'crons:c1:cron-failed:6']);
  });

  it('reads a missing or broken file as nothing seen', async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, '{not json');
    expect(await createAttentionSeen({ filePath }).list()).toEqual([]);
  });

  it('keeps the newest keys when the cap is hit', async () => {
    const seen = createAttentionSeen({});
    await seen.add(Array.from({ length: SEEN_MAX_KEYS }, (_, index) => `k${index}`));
    await seen.add(['newest']);
    const keys = await seen.list();
    expect(keys).toHaveLength(SEEN_MAX_KEYS);
    expect(keys).not.toContain('k0');
    expect(keys.at(-1)).toBe('newest');
  });

  it('[D-48/M3] logs a warning when seen.json on disk contains corrupt JSON', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, '{corrupt-json');
      expect(await createAttentionSeen({ filePath }).list()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[attention-seen]'), expect.any(String));
    } finally {
      warn.mockRestore();
    }
  });

  it('[D-48/M4] concurrent writes from two instances targeting the same filePath do not collide on .tmp', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const a = createAttentionSeen({ filePath });
      const b = createAttentionSeen({ filePath });
      await Promise.all([
        ...Array.from({ length: 10 }, (_, i) => a.add([`a:${i}`])),
        ...Array.from({ length: 10 }, (_, i) => b.add([`b:${i}`])),
      ]);
      await Promise.all([a.whenIdle(), b.whenIdle()]);
      const saveWarnings = warn.mock.calls.filter(([message]) => String(message).includes('could not save'));
      expect(saveWarnings).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('[D-48/M6] rejects add() when disk path is unwritable instead of silently succeeding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const blocker = path.join(tmpDir, 'not-a-dir');
      await fs.writeFile(blocker, 'block');
      const impossiblePath = path.join(blocker, 'sub', 'seen.json');
      const seen = createAttentionSeen({ filePath: impossiblePath });
      await expect(seen.add(['tasks:t1:task-failed:5'])).rejects.toThrow();
      expect(await seen.list()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('[CR#3] serializes overlapping add transactions so rejected keys are never persisted or retained', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realWrite = fsSync.promises.writeFile.bind(fsSync.promises);
    let writeCalls = 0;
    const writeSpy = vi.spyOn(fsSync.promises, 'writeFile').mockImplementation(async (...args) => {
      writeCalls += 1;
      if (writeCalls === 1) throw new Error('disk full on A');
      return realWrite(...args);
    });
    try {
      const seen = createAttentionSeen({ filePath });
      const [resA, resB] = await Promise.allSettled([seen.add(['A']), seen.add(['B'])]);
      expect(resA.status).toBe('rejected');
      expect(resB.status).toBe('fulfilled');

      expect(await seen.list()).toEqual(['B']);
      const reloaded = createAttentionSeen({ filePath });
      expect(await reloaded.list()).toEqual(['B']);
    } finally {
      writeSpy.mockRestore();
      warn.mockRestore();
    }

    // Both overlapping adds failing leaves committed state clean
    const failBoth = vi.spyOn(fsSync.promises, 'writeFile').mockRejectedValue(new Error('ENOSPC'));
    const warn2 = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const seen2 = createAttentionSeen({ filePath });
      const results = await Promise.allSettled([seen2.add(['C']), seen2.add(['D'])]);
      expect(results.every((r) => r.status === 'rejected')).toBe(true);
      expect(await seen2.list()).toEqual(['B']);
    } finally {
      failBoth.mockRestore();
      warn2.mockRestore();
    }
  });
});
