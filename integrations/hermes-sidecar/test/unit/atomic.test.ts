/**
 * A failed atomic write leaves no temp file behind (the file system made to fail on open or fsync,
 * the same whatever user the tests run as).
 */
import fs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeDir } from '../helpers/harness.js';

const failures = { sync: 0, createTemp: 0 };

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open = async (...args: Parameters<typeof actual.open>) => {
    // The temp file is created exclusively ('wx')
    if (args[1] === 'wx' && failures.createTemp > 0) {
      failures.createTemp -= 1;
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
    const handle = await actual.open(...args);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      if (failures.sync > 0) {
        failures.sync -= 1;
        throw Object.assign(new Error('EIO: fsync failed'), { code: 'EIO' });
      }
      return sync();
    };
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

const { writeFileAtomic } = await import('../../src/state/atomic.js');

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('atomic');
});
afterEach(async () => {
  failures.sync = 0;
  failures.createTemp = 0;
  await removeDir(dir);
});

describe('writeFileAtomic', () => {
  it('removes its temp file when a write step fails, and keeps the old file', async () => {
    const file = `${dir}/state.json`;
    await writeFileAtomic(file, '{"v":1}');
    failures.sync = 1;
    await expect(writeFileAtomic(file, '{"v":2}')).rejects.toThrow(/fsync/);
    expect((await fs.readdir(dir)).sort()).toEqual(['state.json']);
    expect(await fs.readFile(file, 'utf8')).toBe('{"v":1}');
    await writeFileAtomic(file, '{"v":3}');
    expect(await fs.readFile(file, 'utf8')).toBe('{"v":3}');
  });

  it('removes nothing it did not make when the temp file cannot be created', async () => {
    failures.createTemp = 1;
    await expect(writeFileAtomic(`${dir}/state.json`, '{}')).rejects.toMatchObject({ code: 'EACCES' });
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
