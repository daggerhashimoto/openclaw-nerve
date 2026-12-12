/**
 * Hermes' memory lock taken from Node (src/workspace/lock.ts): the same flock Hermes takes, so the
 * two exclude each other; a holder that is busy past the deadline, missing or killed is reported,
 * and every holder is gone after close.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LockError, probePython, pythonLocker, type FileLocker } from '../../src/workspace/lock.js';
import { makeTempDir, removeDir, sleep } from '../helpers/harness.js';
import { HAS_PYTHON, hermesAdd } from './workspace-support.js';

const dirs: string[] = [];
const lockers: FileLocker[] = [];
afterEach(async () => {
  for (const locker of lockers.splice(0)) locker.close();
  for (const dir of dirs.splice(0)) await removeDir(dir);
});

async function setup(): Promise<{ dir: string; locker: FileLocker }> {
  const dir = await makeTempDir('lock');
  dirs.push(dir);
  const locker = pythonLocker('python3');
  lockers.push(locker);
  return { dir, locker };
}

describe.skipIf(!HAS_PYTHON)('the memory lock', () => {
  it('excludes a second holder until the first lets go, and makes the lock file 0600', async () => {
    const { dir, locker } = await setup();
    const lockPath = path.join(dir, 'MEMORY.md.lock');
    const first = await locker.acquire(lockPath, 5_000);
    expect(first.held()).toBe(true);
    expect((await fs.stat(lockPath)).mode & 0o777).toBe(0o600);
    let second = false;
    const waiting = locker.acquire(lockPath, 5_000).then((lock) => {
      second = true;
      return lock;
    });
    await sleep(150);
    expect(second).toBe(false);
    await first.release();
    expect(first.held()).toBe(false);
    const lock = await waiting;
    expect(lock.held()).toBe(true);
    await lock.release();
  });

  it('waits for Hermes\' own writer, and Hermes waits for it', async () => {
    const { dir, locker } = await setup();
    const file = path.join(dir, 'MEMORY.md');
    const hermes = hermesAdd(file, 'from Hermes', { hold: true });
    await hermes.locked;
    let ours = false;
    const waiting = locker.acquire(`${file}.lock`, 5_000).then((lock) => {
      ours = true;
      return lock;
    });
    await sleep(150);
    expect(ours).toBe(false);
    hermes.go();
    await hermes.done;
    const lock = await waiting;
    // Now Hermes must wait for us
    const second = hermesAdd(file, 'second from Hermes');
    let hermesLocked = false;
    void second.locked.then(() => { hermesLocked = true; });
    await sleep(150);
    expect(hermesLocked).toBe(false);
    await lock.release();
    await second.done;
    expect(await fs.readFile(file, 'utf8')).toBe('from Hermes\n§\nsecond from Hermes');
  });

  it('gives up as busy past the deadline', async () => {
    const { dir, locker } = await setup();
    const lockPath = path.join(dir, 'MEMORY.md.lock');
    const held = await locker.acquire(lockPath, 5_000);
    await expect(locker.acquire(lockPath, 100)).rejects.toMatchObject({ name: 'LockError', kind: 'busy' });
    await held.release();
  });

  it('refuses a lock file that is a symlink, as Hermes opens it with O_NOFOLLOW', async () => {
    const { dir, locker } = await setup();
    await fs.writeFile(path.join(dir, 'elsewhere'), '');
    await fs.symlink(path.join(dir, 'elsewhere'), path.join(dir, 'MEMORY.md.lock'));
    await expect(locker.acquire(path.join(dir, 'MEMORY.md.lock'), 1_000)).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('says when a holder died, and close stops every holder', async () => {
    const { dir, locker } = await setup();
    const lock = await locker.acquire(path.join(dir, 'a.lock'), 5_000);
    locker.close();
    await expect.poll(() => lock.held()).toBe(false);
    await expect(locker.acquire(path.join(dir, 'b.lock'), 5_000)).rejects.toBeInstanceOf(LockError);
    await lock.release();
  });
});

describe('without Python', () => {
  it('reports the lock as unavailable, and the probe says no', async () => {
    const { dir } = await setup();
    const locker = pythonLocker('no-such-python-for-hermes-sidecar');
    lockers.push(locker);
    await expect(locker.acquire(path.join(dir, 'x.lock'), 1_000)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(await probePython('no-such-python-for-hermes-sidecar')).toBe(false);
  });

  it.skipIf(!HAS_PYTHON)('finds python3 when it is there', async () => {
    expect(await probePython('python3')).toBe(true);
  });
});
