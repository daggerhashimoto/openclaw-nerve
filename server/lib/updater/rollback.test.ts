import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Reporter, ServiceManager } from './types.js';

const mocks = vi.hoisted(() => ({
  loadSnapshot: vi.fn(),
  gitCheckoutLocal: vi.fn(),
  buildProject: vi.fn(),
}));

vi.mock('./snapshot.js', () => ({ loadSnapshot: mocks.loadSnapshot }));
vi.mock('./installer.js', () => ({
  gitCheckoutLocal: mocks.gitCheckoutLocal,
  buildProject: mocks.buildProject,
}));

const { rollback } = await import('./rollback.js');

function makeReporter(): Reporter {
  return {
    stage: vi.fn(),
    ok: vi.fn(),
    warn: vi.fn(),
    fail: vi.fn(),
    info: vi.fn(),
    dry: vi.fn(),
    verbose: vi.fn(),
    hint: vi.fn(),
    cmd: vi.fn(),
    confirm: vi.fn(async () => true),
    done: vi.fn(),
    summary: vi.fn(),
  };
}

function makeServiceManager(overrides: Partial<ServiceManager> = {}): ServiceManager {
  return {
    name: 'systemd',
    detect: () => true,
    restart: vi.fn(async () => {}),
    isActive: vi.fn(async () => true),
    getLogs: vi.fn(async () => 'service log line'),
    logsCommand: (lines: number) => `journalctl -u nerve.service -n ${lines} --no-pager`,
    manualRestartCommand: () => null,
    ...overrides,
  };
}

describe('rollback', () => {
  let cwd = '';

  beforeEach(() => {
    vi.resetAllMocks();
    cwd = mkdtempSync(path.join(os.tmpdir(), 'nerve-rollback-'));
    mocks.loadSnapshot.mockReturnValue({
      ref: '1234567890abcdef',
      version: '1.6.0',
      timestamp: Date.now(),
      envHash: 'abc',
    });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('restores the previous node_modules if buildProject fails', async () => {
    const nm = path.join(cwd, 'node_modules');
    mkdirSync(nm, { recursive: true });
    writeFileSync(path.join(nm, 'sentinel.txt'), 'working-deps');

    mocks.buildProject.mockImplementation(() => {
      // Simulate npm install creating a partial node_modules before failing
      mkdirSync(nm, { recursive: true });
      writeFileSync(path.join(nm, 'partial.txt'), 'broken');
      throw new Error('npm install failed: EAI_AGAIN');
    });

    const result = await rollback(cwd, null, makeReporter());

    expect(result.success).toBe(false);
    expect(result.error).toContain('npm install failed');
    expect(existsSync(path.join(nm, 'sentinel.txt'))).toBe(true);
    expect(readFileSync(path.join(nm, 'sentinel.txt'), 'utf-8')).toBe('working-deps');
    expect(existsSync(path.join(nm, 'partial.txt'))).toBe(false);
    expect(readdirSync(cwd).filter((e) => e.startsWith('node_modules.rollback-backup-'))).toEqual([]);
  });

  it('removes the node_modules backup once rebuild succeeds', async () => {
    const nm = path.join(cwd, 'node_modules');
    mkdirSync(nm, { recursive: true });
    writeFileSync(path.join(nm, 'old.txt'), 'stale');

    mocks.buildProject.mockImplementation(() => {
      expect(existsSync(nm)).toBe(false);
      mkdirSync(nm, { recursive: true });
      writeFileSync(path.join(nm, 'fresh.txt'), 'rebuilt');
    });

    const result = await rollback(cwd, null, makeReporter());

    expect(result.success).toBe(true);
    expect(readFileSync(path.join(nm, 'fresh.txt'), 'utf-8')).toBe('rebuilt');
    expect(readdirSync(cwd).filter((e) => e.startsWith('node_modules.rollback-backup-'))).toEqual([]);
  });

  it('retries isActive once after a delay before failing rollback restart', async () => {
    const isActive = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const serviceManager = makeServiceManager({ isActive });

    vi.useFakeTimers();
    const pending = rollback(cwd, serviceManager, makeReporter());
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.success).toBe(true);
    expect(isActive).toHaveBeenCalledTimes(2);
  });

  it('returns service logs when both isActive checks fail', async () => {
    const isActive = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    const serviceManager = makeServiceManager({ isActive });

    vi.useFakeTimers();
    const pending = rollback(cwd, serviceManager, makeReporter());
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.success).toBe(false);
    expect(isActive).toHaveBeenCalledTimes(2);
    expect(result.error).toContain('service log line');
  });
});
