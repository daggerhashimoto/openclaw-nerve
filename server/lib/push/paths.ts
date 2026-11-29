/**
 * Filesystem locations for web push state.
 *
 * Everything lives under `${NERVE_DATA_DIR:-~/.nerve}/push/`: the generated
 * VAPID keypair and the subscription list. The directory is private (0700)
 * and the files inside are 0600 because the VAPID private key can send
 * notifications to every subscribed device.
 * @module
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Resolved lazily so tests (and `.env` loading) can change the env first. */
export function getPushDir(): string {
  const dataRoot = process.env.NERVE_DATA_DIR || path.join(os.homedir() || process.cwd(), '.nerve');
  return path.join(dataRoot, 'push');
}

/** Create the push directory (and parents) with owner-only permissions. */
export function ensurePushDir(dir: string = getPushDir()): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Atomically replace `filePath` with `contents`, owner-read/write only.
 * Writes a temp file in the same directory and renames it over the target, so
 * a crash mid-write never leaves a truncated JSON file behind.
 */
export function writeFileAtomic(filePath: string, contents: string): void {
  ensurePushDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    fs.writeFileSync(tmp, contents, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}
