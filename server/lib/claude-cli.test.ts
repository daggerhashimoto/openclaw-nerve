import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claudeBinOverride,
  claudeCandidates,
  claudeUsageDir,
  ensureClaudeUsageDir,
  findClaudeBin,
  findClaudeBinViaLoginShell,
  hasCompletedOnboarding,
  parseCommandV,
  resetLoginShellCache,
} from './claude-cli.js';

// Every test works in a throwaway home. The files stand in for the CLI and are never run.

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'nerve-claude-cli-'));
  resetLoginShellCache();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function fakeBin(...parts: string[]): string {
  const file = path.join(home, ...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
  return file;
}

const find = (env: NodeJS.ProcessEnv = {}) => findClaudeBin({ home, env: { PATH: '', ...env }, systemDirs: [] });

describe('findClaudeBin', () => {
  it('finds an npm-global install that is not on PATH', () => {
    const bin = fakeBin('.npm-global', 'bin', 'claude');
    expect(find({ PATH: '/usr/bin:/bin' })).toBe(bin);
  });

  it('prefers the native installer over a global npm one', () => {
    fakeBin('.npm-global', 'bin', 'claude');
    const native = fakeBin('.local', 'bin', 'claude');
    expect(find()).toBe(native);
  });

  it('finds the CLI under volta, bun, and a custom npm prefix', () => {
    const volta = fakeBin('.volta', 'bin', 'claude');
    expect(find()).toBe(volta);
    rmSync(volta);

    const bun = fakeBin('.bun', 'bin', 'claude');
    expect(find()).toBe(bun);
    rmSync(bun);

    const custom = fakeBin('custom-prefix', 'bin', 'claude');
    expect(find({ npm_config_prefix: path.join(home, 'custom-prefix') })).toBe(custom);
  });

  it('picks the newest Node version under nvm', () => {
    fakeBin('.nvm', 'versions', 'node', 'v20.11.0', 'bin', 'claude');
    const newest = fakeBin('.nvm', 'versions', 'node', 'v22.18.0', 'bin', 'claude');
    fakeBin('.nvm', 'versions', 'node', 'v22.9.0', 'bin', 'claude');
    expect(find()).toBe(newest);
  });

  it('finds it under fnm and honours NVM_DIR', () => {
    const fnm = fakeBin('.local', 'share', 'fnm', 'node-versions', 'v24.1.0', 'installation', 'bin', 'claude');
    expect(find()).toBe(fnm);
    rmSync(fnm);

    const elsewhere = fakeBin('opt-nvm', 'versions', 'node', 'v22.0.0', 'bin', 'claude');
    expect(find({ NVM_DIR: path.join(home, 'opt-nvm') })).toBe(elsewhere);
  });

  it('finds it on the PATH of the process', () => {
    const bin = fakeBin('some', 'dir', 'claude');
    expect(find({ PATH: `/usr/bin:${path.dirname(bin)}` })).toBe(bin);
  });

  it('skips a candidate that is not executable', () => {
    const file = fakeBin('.local', 'bin', 'claude');
    chmodSync(file, 0o644);
    const real = fakeBin('.npm-global', 'bin', 'claude');
    expect(find()).toBe(real);
  });

  it('returns null when it is nowhere', () => {
    expect(find()).toBeNull();
  });

  it('uses CLAUDE_BIN when set, and does not search past it when it is wrong', () => {
    const custom = fakeBin('tools', 'claude-wrapper');
    fakeBin('.local', 'bin', 'claude');
    expect(find({ CLAUDE_BIN: custom })).toBe(custom);
    expect(find({ CLAUDE_BIN: path.join(home, 'missing', 'claude') })).toBeNull();
    expect(claudeBinOverride({ CLAUDE_BIN: ' /x/claude ' })).toBe('/x/claude');
    expect(claudeBinOverride({})).toBeNull();
  });

  it('lists the native installer folders first', () => {
    const list = claudeCandidates({ home, env: { PATH: '/usr/bin' }, systemDirs: ['/usr/local/bin'] });
    expect(list.slice(0, 2)).toEqual([
      path.join(home, '.local', 'bin', 'claude'),
      path.join(home, '.claude', 'local', 'claude'),
    ]);
    expect(list[2]).toBe('/usr/local/bin/claude');
    expect(list).toContain(path.join(home, '.npm-global', 'bin', 'claude'));
  });
});

describe('the login shell lookup', () => {
  it('reads the path off the last line, past profile noise', () => {
    expect(parseCommandV('Welcome back\nloading nvm...\n/home/ops/.nvm/versions/node/v22.0.0/bin/claude\n')).toBe(
      '/home/ops/.nvm/versions/node/v22.0.0/bin/claude',
    );
    expect(parseCommandV('claude: aliased\n')).toBeNull();
    expect(parseCommandV('')).toBeNull();
  });

  it('asks the user\'s shell with an interactive login and returns an executable it prints', async () => {
    const bin = fakeBin('nvm-elsewhere', 'claude');
    const calls: Array<{ shell: string; args: string[] }> = [];
    const found = await findClaudeBinViaLoginShell({ SHELL: '/bin/zsh' }, async (shell, args) => {
      calls.push({ shell, args });
      return `noise\n${bin}\n`;
    });
    expect(found).toBe(bin);
    expect(calls).toEqual([{ shell: '/bin/zsh', args: ['-ilc', 'command -v claude'] }]);
  });

  it('treats a failing shell or a path that does not exist as not found, and remembers the miss', async () => {
    let runs = 0;
    const failing = async () => {
      runs++;
      throw new Error('timed out');
    };
    expect(await findClaudeBinViaLoginShell({}, failing)).toBeNull();
    expect(await findClaudeBinViaLoginShell({}, failing)).toBeNull();
    expect(runs).toBe(1);

    resetLoginShellCache();
    expect(await findClaudeBinViaLoginShell({}, async () => '/no/such/claude\n')).toBeNull();
  });
});

describe('hasCompletedOnboarding', () => {
  it('is true once ~/.claude.json carries the flag', () => {
    writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, numStartups: 4 }));
    expect(hasCompletedOnboarding({ home, env: {} })).toBe(true);
  });

  it('is false for a fresh install, a file without the flag, and unreadable JSON', () => {
    expect(hasCompletedOnboarding({ home, env: {} })).toBe(false);
    writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ numStartups: 1 }));
    expect(hasCompletedOnboarding({ home, env: {} })).toBe(false);
    writeFileSync(path.join(home, '.claude.json'), '{ not json');
    expect(hasCompletedOnboarding({ home, env: {} })).toBe(false);
  });

  it('reads CLAUDE_CONFIG_DIR when the CLI keeps its state there', () => {
    const configDir = path.join(home, 'claude-config');
    mkdirSync(configDir);
    writeFileSync(path.join(configDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
    expect(hasCompletedOnboarding({ home, env: { CLAUDE_CONFIG_DIR: configDir } })).toBe(true);
    expect(hasCompletedOnboarding({ home, env: {} })).toBe(false);
  });

  it('only reads: a check on a fresh home leaves no file behind', () => {
    hasCompletedOnboarding({ home, env: {} });
    expect(() => statSync(path.join(home, '.claude.json'))).toThrow();
    expect(() => statSync(path.join(home, '.claude'))).toThrow();
  });
});

describe('the private working folder', () => {
  it('lives in Nerve\'s data folder, not in a shared one', () => {
    expect(claudeUsageDir({ home, env: {} })).toBe(path.join(home, '.nerve', 'claude-usage'));
    expect(claudeUsageDir({ home, env: { NERVE_DATA_DIR: '/srv/nerve' } })).toBe(path.join('/srv/nerve', 'claude-usage'));
  });

  it('is created for the owner alone', () => {
    const dir = ensureClaudeUsageDir({ home, env: {} });
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(statSync(dir).mode & 0o077).toBe(0);
  });
});
