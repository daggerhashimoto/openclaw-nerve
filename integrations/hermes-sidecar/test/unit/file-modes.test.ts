/**
 * The state directory (0700), the state file and the frame log (0600) are private also when they
 * existed before with wider modes; when they cannot be made so, the sidecar does not start.
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/log.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';

const failing = vi.hoisted(() => ({ chmod: false, fchmod: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const chmod = async (...args: Parameters<typeof actual.chmod>) => {
    if (failing.chmod) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return actual.chmod(...args);
  };
  return { ...actual, chmod, default: { ...actual, chmod } };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fchmodSync = (...args: Parameters<typeof actual.fchmodSync>) => {
    if (failing.fchmod) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return actual.fchmodSync(...args);
  };
  return { ...actual, fchmodSync, default: { ...actual, fchmodSync } };
});

const { SidecarState } = await import('../../src/state/store.js');
const { openFrameLog } = await import('../../src/protocol/frameLog.js');

const modeOf = async (file: string) => (await fs.stat(file)).mode & 0o777;

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('modes');
});
afterEach(async () => {
  failing.chmod = false;
  failing.fchmod = false;
  await removeDir(dir);
});

describe('file modes', () => {
  it('sets an existing state directory to 0700 and its state file to 0600', async () => {
    const stateDir = path.join(dir, 'state');
    await fs.mkdir(stateDir, { mode: 0o755 });
    await fs.chmod(stateDir, 0o755);
    await fs.writeFile(path.join(stateDir, 'state.json'), '{}', { mode: 0o644 });
    await fs.chmod(path.join(stateDir, 'state.json'), 0o644);
    const state = await SidecarState.open(stateDir, { log: silentLogger });
    expect(await modeOf(stateDir)).toBe(0o700);
    expect(await modeOf(path.join(stateDir, 'state.json'))).toBe(0o600);
    await state.close();
  });

  it('sets an existing frame log to 0600', async () => {
    const file = path.join(dir, 'frames.jsonl');
    fsSync.writeFileSync(file, '', { mode: 0o644 });
    fsSync.chmodSync(file, 0o644);
    const log = openFrameLog(file, []);
    expect(await modeOf(file)).toBe(0o600);
    await log.close();
  });

  it('refuses to open the state when the directory cannot be made private, and says which', async () => {
    failing.chmod = true;
    await expect(SidecarState.open(path.join(dir, 'state'), { log: silentLogger }))
      .rejects.toThrow(/cannot make the state directory private \(chmod 700 .*state\): EPERM/);
  });

  it('refuses to open the frame log when it cannot be made private, and says which', () => {
    failing.fchmod = true;
    expect(() => openFrameLog(path.join(dir, 'frames.jsonl'), [])).toThrow(/cannot make the frame log private \(chmod 600 .*frames\.jsonl\): EPERM/);
  });
});
