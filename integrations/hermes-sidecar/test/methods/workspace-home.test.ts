/**
 * Hermes' home (src/hermes/home.ts): the one setting the workspace and skills groups share, and the
 * check that decides whether they run.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkHermesHome, group, HERMES_HOME_SETTING, hermesHomeSettings, isInsideHome } from '../../src/hermes/home.js';
import { parseSettings } from '../../src/settings.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeDir(dir);
});

describe('HERMES_SIDECAR_HERMES_HOME', () => {
  it('is declared by a group of its own, with no methods', () => {
    expect(group).toMatchObject({ name: 'hermes-home', settings: hermesHomeSettings, handlers: {} });
    expect(HERMES_HOME_SETTING).toBe('HERMES_SIDECAR_HERMES_HOME');
  });

  it('is unset by default, and takes an absolute path', () => {
    expect(parseSettings([hermesHomeSettings], {}).store.get(hermesHomeSettings)).toEqual({ home: undefined });
    const { store, problems } = parseSettings([hermesHomeSettings], { HERMES_SIDECAR_HERMES_HOME: '/srv/hermes' });
    expect(problems).toEqual([]);
    expect(store.get(hermesHomeSettings)).toEqual({ home: '/srv/hermes' });
  });

  it('refuses a relative path, naming the setting and not the value', () => {
    const { store, problems } = parseSettings([hermesHomeSettings], { HERMES_SIDECAR_HERMES_HOME: 'secret-relative-dir' });
    expect(store.get(hermesHomeSettings)).toEqual({ home: undefined });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('HERMES_SIDECAR_HERMES_HOME must be an absolute path');
    expect(problems[0]).not.toContain('secret-relative-dir');
  });

  it('is parsed once when several groups list it', () => {
    const { problems } = parseSettings([hermesHomeSettings, hermesHomeSettings], { HERMES_SIDECAR_HERMES_HOME: '/srv/hermes' });
    expect(problems).toEqual([]);
  });
});

describe('checkHermesHome', () => {
  it('says why it cannot be used, never naming the path', async () => {
    expect(await checkHermesHome(undefined)).toEqual({ ok: false, reason: 'HERMES_SIDECAR_HERMES_HOME is not set' });
    const base = await makeTempDir('home');
    dirs.push(base);
    const missing = await checkHermesHome(path.join(base, 'nope'));
    expect(missing).toMatchObject({ ok: false });
    expect(JSON.stringify(missing)).not.toContain(base);
    await fs.writeFile(path.join(base, 'file'), 'x');
    expect(await checkHermesHome(path.join(base, 'file'))).toEqual({ ok: false, reason: 'HERMES_SIDECAR_HERMES_HOME does not name a directory' });
  });

  it('answers the real path of a home reached through a symlink', async () => {
    const base = await makeTempDir('home');
    dirs.push(base);
    await fs.mkdir(path.join(base, 'real'));
    await fs.symlink(path.join(base, 'real'), path.join(base, 'link'));
    expect(await checkHermesHome(path.join(base, 'link'))).toEqual({ ok: true, root: await fs.realpath(path.join(base, 'real')) });
  });
});

describe('isInsideHome', () => {
  it('holds the home and what is under it, and nothing else', () => {
    expect(isInsideHome('/srv/hermes', '/srv/hermes')).toBe(true);
    expect(isInsideHome('/srv/hermes', '/srv/hermes/memories/MEMORY.md')).toBe(true);
    expect(isInsideHome('/srv/hermes', '/srv/hermes/..notes')).toBe(true);
    expect(isInsideHome('/srv/hermes', '/srv/hermes2/x')).toBe(false);
    expect(isInsideHome('/srv/hermes', '/srv')).toBe(false);
    expect(isInsideHome('/srv/hermes', '/etc/passwd')).toBe(false);
  });
});
