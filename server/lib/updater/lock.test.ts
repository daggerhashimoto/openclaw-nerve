import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLock, releaseLock } from './lock.js';

describe('updater lockfile', () => {
  let dir = '';
  let lockFile = '';

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'nerve-updater-lock-'));
    lockFile = path.join(dir, 'update.lock');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('acquires and releases a lock owned by the current process', () => {
    acquireLock(lockFile);
    expect(readFileSync(lockFile, 'utf-8').trim()).toBe(String(process.pid));

    releaseLock(lockFile);
    expect(existsSync(lockFile)).toBe(false);
  });

  it('treats EPERM from process.kill as a live process held by another user', () => {
    writeFileSync(lockFile, '424242', 'utf-8');
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });

    expect(() => acquireLock(lockFile)).toThrow(/Another update is already running \(PID 424242\)/);
    expect(killSpy).toHaveBeenCalledWith(424242, 0);
    expect(readFileSync(lockFile, 'utf-8').trim()).toBe('424242');
  });

  it.each(['0', '-1', '-999', 'not-a-pid', ''])('reclaims stale lock with invalid pid %j without calling process.kill', (raw) => {
    writeFileSync(lockFile, raw, 'utf-8');
    const killSpy = vi.spyOn(process, 'kill');

    acquireLock(lockFile);
    expect(killSpy).not.toHaveBeenCalled();
    expect(readFileSync(lockFile, 'utf-8').trim()).toBe(String(process.pid));
  });

  it('does not unlink a lock owned by another PID on releaseLock', () => {
    writeFileSync(lockFile, String(process.pid + 12345), 'utf-8');
    releaseLock(lockFile);
    expect(existsSync(lockFile)).toBe(true);
    expect(readFileSync(lockFile, 'utf-8').trim()).toBe(String(process.pid + 12345));
  });
});
