/**
 * PID-based file lock for the updater.
 * Prevents concurrent update runs.
 */

import { writeFileSync, readFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { EXIT_CODES, UpdateError } from './types.js';

const STATE_DIR = join(homedir(), '.nerve', 'updater');
const LOCK_FILE = join(STATE_DIR, 'update.lock');

/**
 * Acquire an exclusive lock. Throws if another live process holds it.
 * Stale locks (dead PID) are automatically cleaned up.
 * Uses `wx` flag for atomic creation to prevent TOCTOU races.
 */
export function acquireLock(lockFile = LOCK_FILE): void {
  mkdirSync(dirname(lockFile), { recursive: true });

  // Attempt atomic exclusive create
  try {
    writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
    return;
  } catch (err: unknown) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST')) {
      throw err;
    }
  }

  // Lock file exists — check if holder is still alive
  let raw: string;
  try {
    raw = readFileSync(lockFile, 'utf-8').trim();
  } catch {
    // File disappeared between our failed create and read — retry once
    try {
      writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return;
    } catch {
      throw new UpdateError('Failed to acquire lock', 'lock', EXIT_CODES.LOCK);
    }
  }

  const pid = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
    throw new UpdateError(
      `Another update is already running (PID ${pid})`,
      'lock',
      EXIT_CODES.LOCK,
    );
  }

  // Stale lock — previous process died or lock held an invalid PID. Remove and re-acquire atomically.
  try {
    unlinkSync(lockFile);
  } catch {
    // Already gone.
  }
  try {
    writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
  } catch {
    throw new UpdateError('Failed to acquire lock after stale cleanup', 'lock', EXIT_CODES.LOCK);
  }
}

/**
 * Release the lock. Safe to call even if no lock exists.
 * Verifies ownership so a late release cannot remove another process's lock.
 */
export function releaseLock(lockFile = LOCK_FILE): void {
  try {
    const raw = readFileSync(lockFile, 'utf-8').trim();
    if (raw !== String(process.pid)) return;
    unlinkSync(lockFile);
  } catch {
    // Already gone — fine.
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    // EPERM means the process exists but belongs to another user.
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}
