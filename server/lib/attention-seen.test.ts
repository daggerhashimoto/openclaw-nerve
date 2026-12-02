/** Tests for the seen store: add, list, the cap and the file it keeps. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
});
