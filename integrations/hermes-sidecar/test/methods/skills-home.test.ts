/**
 * Reading a Hermes home for `skills.status`: what is read, what is refused, the caps.
 * Each test works on a copy of test/fixtures/skills-hermes-home in a temporary directory.
 */
import { promises as fsp } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHermesHome, isInsideHome as isInside } from '../../src/hermes/home.js';
import { DEFAULT_HOME_LIMITS, notAHermesHome, readSkillsHome } from '../../src/methods/skillsHome.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/skills-hermes-home');

let base: string;
let home: string;
let outside: string;

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

beforeEach(async () => {
  base = await fs.realpath(await makeTempDir('skills-home'));
  home = path.join(base, 'home');
  outside = path.join(base, 'outside');
  await fs.cp(fixture, home, { recursive: true });
  await fs.rm(path.join(home, 'README.md'));
  await fs.mkdir(outside);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeDir(base);
});

const byPath = (read: Awaited<ReturnType<typeof readSkillsHome>>) => read.skills.map((s) => s.relativePath).sort();

describe('readSkillsHome', () => {
  it('reads every skill of the sample home, the manifest, and a missing config as nothing turned off', async () => {
    const read = await readSkillsHome(home);
    expect(byPath(read)).toEqual(['apple/apple-notes', 'autonomous-ai-agents/hermes-agent', 'creative/humanizer', 'research/arxiv', 'software-development/spike']);
    expect(read.skills.find((s) => s.name === 'apple-notes')).toEqual({
      name: 'apple-notes', description: 'Manage Apple Notes via memo CLI: create, search, edit.', relativePath: 'apple/apple-notes', platforms: ['macos'],
    });
    expect([...read.bundled].sort()).toEqual(['apple-notes', 'arxiv', 'hermes-agent', 'humanizer', 'spike']);
    expect(read.config).toEqual({ disabled: new Set(), apiDisabled: new Set() });
    expect(read).toMatchObject({ truncated: false, linksRefused: 0 });
  });

  it('reads the config\'s skills block and the hub lock', async () => {
    await write(path.join(home, 'config.yaml'), 'model:\n  default: x\nskills:\n  disabled:\n    - arxiv\n');
    await write(path.join(home, 'skills/.hub/lock.json'), JSON.stringify({ version: 1, installed: { 'hub-one': {} } }));
    await write(path.join(home, 'skills/.hub/hub-one/SKILL.md'), '---\nname: hidden-in-hub-dir\n---\n');
    const read = await readSkillsHome(home);
    expect([...read.config!.disabled]).toEqual(['arxiv']);
    expect([...read.hub]).toEqual(['hub-one']);
    // .hub is never scanned for skills (agent/skill_utils.py:28-32)
    expect(read.skills.some((s) => s.name === 'hidden-in-hub-dir')).toBe(false);
  });

  it('skips excluded and support directories, and finds a skill nested in another', async () => {
    await write(path.join(home, 'skills/research/arxiv/scripts/SKILL.md'), '---\nname: support-file\n---\n');
    await write(path.join(home, 'skills/research/arxiv/sub/SKILL.md'), '---\nname: nested\n---\n');
    await write(path.join(home, 'skills/node_modules/x/SKILL.md'), '---\nname: dependency\n---\n');
    await write(path.join(home, 'skills/SKILL.md'), '---\nname: at-the-root\n---\n');
    const names = (await readSkillsHome(home)).skills.map((s) => s.name);
    expect(names).toContain('nested');
    expect(names).not.toContain('support-file');
    expect(names).not.toContain('dependency');
    expect(names).not.toContain('at-the-root');
  });

  it('follows a link inside skills/, and refuses links that lead out', async () => {
    await write(path.join(outside, 'evil/SKILL.md'), '---\nname: evil\n---\n');
    await write(path.join(outside, 'SKILL.md'), '---\nname: evil-file\n---\n');
    await fs.symlink(path.join(outside, 'evil'), path.join(home, 'skills/evil-dir'));
    await fs.mkdir(path.join(home, 'skills/linked-file'));
    await fs.symlink(path.join(outside, 'SKILL.md'), path.join(home, 'skills/linked-file/SKILL.md'));
    await fs.symlink(path.join(home, 'skills/research'), path.join(home, 'skills/also-research'));
    await fs.symlink(path.join(home, 'skills'), path.join(home, 'skills/research/loop'));
    const read = await readSkillsHome(home);
    const names = read.skills.map((s) => s.name);
    expect(names).not.toContain('evil');
    expect(names).not.toContain('evil-file');
    expect(read.linksRefused).toBe(1);
    // research is read once, through whichever path comes first; the loop back to skills/ ends
    expect(names.filter((n) => n === 'arxiv')).toHaveLength(1);
  });

  it('refuses a skills directory or a config that leads out of the home', async () => {
    await fs.rename(path.join(home, 'skills'), path.join(outside, 'skills'));
    await fs.symlink(path.join(outside, 'skills'), path.join(home, 'skills'));
    await write(path.join(outside, 'config.yaml'), 'skills:\n  disabled: [arxiv]\n');
    await fs.symlink(path.join(outside, 'config.yaml'), path.join(home, 'config.yaml'));
    const read = await readSkillsHome(home);
    expect(read.skills).toEqual([]);
    expect(read.linksRefused).toBe(1);
    expect(read.config).toBeNull();
  });

  it('opens nothing but SKILL.md files, the two provenance files and config.yaml', async () => {
    await write(path.join(home, '.env'), 'OPENAI_API_KEY=sk-secret\n');
    await write(path.join(home, 'auth.json'), '{"token":"secret"}');
    await write(path.join(home, 'skills/research/arxiv/.env'), 'X=1\n');
    await write(path.join(home, 'config.yaml'), 'api_key: sk-secret\nskills:\n  disabled: []\n');
    await write(path.join(home, 'skills/.hub/lock.json'), '{"installed":{}}');
    // A skill whose SKILL.md is a link to another file inside skills/ is not read through it
    await write(path.join(home, 'skills/leaky/.env'), 'TOKEN=sk-secret\n');
    await fs.symlink(path.join(home, 'skills/leaky/.env'), path.join(home, 'skills/leaky/SKILL.md'));
    const opened: string[] = [];
    const open = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, ...rest) => {
      opened.push(String(file));
      return open(file, ...(rest as [never]));
    });
    const read = await readSkillsHome(home);
    expect(opened.length).toBeGreaterThan(0);
    for (const file of opened) {
      expect(isInside(home, file), file).toBe(true);
      expect(path.basename(file), file).toMatch(/^(SKILL\.md|\.bundled_manifest|lock\.json|config\.yaml)$/);
    }
    expect(JSON.stringify({ ...read, bundled: [...read.bundled], hub: [...read.hub] })).not.toMatch(/sk-secret|"secret"/);
  });

  it('reads only the head of a large SKILL.md, and does not read an oversized config', async () => {
    await write(path.join(home, 'skills/big/SKILL.md'), `---\nname: big\ndescription: short\n---\n${'x'.repeat(200_000)}\n`);
    await write(path.join(home, 'config.yaml'), `skills:\n  disabled: [arxiv]\n# ${'y'.repeat(DEFAULT_HOME_LIMITS.maxConfigBytes)}\n`);
    const read = await readSkillsHome(home);
    expect(read.skills.find((s) => s.name === 'big')?.description).toBe('short');
    expect(read.config).toBeNull();
  });

  it('stops at its caps and says the read was cut', async () => {
    const few = await readSkillsHome(home, { ...DEFAULT_HOME_LIMITS, maxSkills: 2 });
    expect(few.skills).toHaveLength(2);
    expect(few.truncated).toBe(true);
    await write(path.join(home, 'skills/a/b/c/d/SKILL.md'), '---\nname: deep\n---\n');
    const shallow = await readSkillsHome(home, { ...DEFAULT_HOME_LIMITS, maxDepth: 3 });
    expect(shallow.skills.map((s) => s.name)).not.toContain('deep');
    expect(shallow.truncated).toBe(true);
    const fewDirs = await readSkillsHome(home, { ...DEFAULT_HOME_LIMITS, maxDirs: 3 });
    expect(fewDirs.truncated).toBe(true);
    // The same skills on every read: the walk is sorted
    expect(byPath(await readSkillsHome(home, { ...DEFAULT_HOME_LIMITS, maxSkills: 2 }))).toEqual(byPath(few));
  });

  it('reads a home without skills/ as no skills', async () => {
    await fs.rm(path.join(home, 'skills'), { recursive: true });
    await write(path.join(home, 'config.yaml'), 'skills:\n  disabled: []\n');
    expect((await readSkillsHome(home)).skills).toEqual([]);
  });

  it('refuses a hard-linked SKILL.md pointing to .env', async () => {
    const envFile = path.join(home, '.env');
    await write(envFile, 'SECRET_KEY=top-secret-value\n');
    const skillDir = path.join(home, 'skills', 'hardlink-leak');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.link(envFile, path.join(skillDir, 'SKILL.md'));
    const read = await readSkillsHome(home);
    expect(JSON.stringify(read.skills)).not.toContain('top-secret-value');
  });
});

describe('notAHermesHome', () => {
  it('takes a directory with config.yaml or skills/', async () => {
    expect(await notAHermesHome(home)).toBeNull();
    await fs.rm(path.join(home, 'skills'), { recursive: true });
    await write(path.join(home, 'config.yaml'), '');
    expect(await notAHermesHome(home)).toBeNull();
  });

  it('refuses a directory with neither, naming the setting and not its value', async () => {
    const checked = await checkHermesHome(outside);
    expect(checked).toEqual({ ok: true, root: outside });
    const why = await notAHermesHome(outside);
    expect(why).toMatch(/HERMES_SIDECAR_HERMES_HOME .*not a Hermes home/);
    expect(why).not.toContain(outside);
  });
});
