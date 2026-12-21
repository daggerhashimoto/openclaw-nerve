import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execSync: vi.fn() }));

vi.mock('node:child_process', () => ({ execSync: mocks.execSync }));

const { buildProject, gitCheckoutLocal } = await import('./installer.js');

describe('checkout protection', () => {
  it.each(['M  staged.ts', ' M unstaged.ts'])('preserves edits on rollback (%s)', status => {
    mocks.execSync.mockClear().mockReturnValueOnce(Buffer.from(status));
    expect(() => gitCheckoutLocal('/test', 'abc123')).toThrow(/commit or stash/i);
    expect(mocks.execSync.mock.calls.map(call => call[0])).toEqual(['git status --porcelain --untracked-files=no']);
  });
});

describe('buildProject', () => {
  let cwd = '';

  beforeEach(() => {
    vi.clearAllMocks();
    cwd = mkdtempSync(path.join(os.tmpdir(), 'nerve-installer-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('does not run duplicate npm run build:server when package.json build already runs it', () => {
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ scripts: { build: 'tsc -b && vite build && npm run build:server' } }),
    );

    buildProject(cwd);

    expect(mocks.execSync.mock.calls.map((c) => c[0])).toEqual([
      'npm install --include=dev --no-package-lock',
      'npm run build',
    ]);
  });

  it('runs npm run build:server when an older tag build script does not include it', () => {
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ scripts: { build: 'tsc -b && vite build', 'build:server': 'tsc -p config/tsconfig.server.json' } }),
    );

    buildProject(cwd);

    expect(mocks.execSync.mock.calls.map((c) => c[0])).toEqual([
      'npm install --include=dev --no-package-lock',
      'npm run build',
      'npm run build:server',
    ]);
  });

  it('uses the committed lockfile without rewriting it and includes dev dependencies', () => {
    writeFileSync(path.join(cwd, 'package-lock.json'), '{}');
    buildProject(cwd);
    expect(mocks.execSync.mock.calls[0]?.[0]).toBe('npm ci --include=dev');
  });
});
