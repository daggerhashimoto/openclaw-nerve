/* @vitest-environment node */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installBundledSkills, resolveOpenClawStateDir, type SkillsLog } from './openclaw-skills.js';

/**
 * Every test names its own home directory and environment, so none of them can
 * reach the real ~/.openclaw of whoever runs the suite.
 */

let root = '';
let home = '';
let source = '';

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

/** A bundled skill: SKILL.md plus a reference file. */
function bundle(name: string, version: string, extra: Record<string, string> = {}): void {
  write(path.join(source, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} ${version}\n---\n`);
  write(path.join(source, name, 'references', 'api.md'), `reference ${version}\n`);
  for (const [file, content] of Object.entries(extra)) write(path.join(source, name, file), content);
}

function recordingLog(): SkillsLog & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    ok: (message) => lines.push(`ok ${message}`),
    info: (message) => lines.push(`info ${message}`),
    warn: (message) => lines.push(`warn ${message}`),
  };
}

function install(env: Record<string, string | undefined> = {}, log?: SkillsLog) {
  return installBundledSkills({ sourceDir: source, env, osHome: home, log });
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'nerve-skills-'));
  home = path.join(root, 'home');
  source = path.join(root, 'bundle');
  mkdirSync(home, { recursive: true });
  mkdirSync(source, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('resolveOpenClawStateDir', () => {
  const state = (env: Record<string, string | undefined>) => resolveOpenClawStateDir(env, '/os/home');

  it('defaults to ~/.openclaw', () => {
    expect(state({})).toBe(path.join('/os/home', '.openclaw'));
  });

  it('follows OPENCLAW_STATE_DIR first', () => {
    expect(state({
      OPENCLAW_STATE_DIR: '/data/state',
      OPENCLAW_CONFIG_PATH: '/etc/oc/openclaw.json',
      OPENCLAW_PROFILE: 'work',
    })).toBe('/data/state');
  });

  it('does not move the state with OPENCLAW_CONFIG_PATH, which OpenClaw keeps apart from it', () => {
    expect(state({ OPENCLAW_CONFIG_PATH: '/etc/oc/openclaw.json' })).toBe(path.join('/os/home', '.openclaw'));
    expect(state({ OPENCLAW_CONFIG_PATH: '/etc/oc/openclaw.json', OPENCLAW_PROFILE: 'work' })).toBe(path.join('/os/home', '.openclaw-work'));
  });

  it('uses ~/.openclaw-<name> for a named profile, and ~/.openclaw for the default one', () => {
    expect(state({ OPENCLAW_PROFILE: 'work' })).toBe(path.join('/os/home', '.openclaw-work'));
    expect(state({ OPENCLAW_PROFILE: 'default' })).toBe(path.join('/os/home', '.openclaw'));
    expect(state({ OPENCLAW_PROFILE: 'Default' })).toBe(path.join('/os/home', '.openclaw'));
  });

  it('takes the home directory from OPENCLAW_HOME, then HOME, then USERPROFILE, then the OS', () => {
    expect(state({ OPENCLAW_HOME: '/svc', HOME: '/h' })).toBe(path.join('/svc', '.openclaw'));
    expect(state({ HOME: '/h', USERPROFILE: '/u' })).toBe(path.join('/h', '.openclaw'));
    expect(state({ USERPROFILE: '/u' })).toBe(path.join('/u', '.openclaw'));
    expect(state({ OPENCLAW_HOME: '/svc', OPENCLAW_PROFILE: 'work' })).toBe(path.join('/svc', '.openclaw-work'));
  });

  it('expands a leading ~ against the home directory', () => {
    expect(state({ OPENCLAW_STATE_DIR: '~/oc-state', HOME: '/h' })).toBe(path.join('/h', 'oc-state'));
    expect(state({ OPENCLAW_HOME: '~/svc', HOME: '/h' })).toBe(path.join('/h', 'svc', '.openclaw'));
  });

  it('treats blank values and the literal undefined or null as unset', () => {
    expect(state({
      OPENCLAW_STATE_DIR: '  ',
      OPENCLAW_CONFIG_PATH: 'undefined',
      OPENCLAW_PROFILE: 'null',
      OPENCLAW_HOME: '',
    })).toBe(path.join('/os/home', '.openclaw'));
  });
});

describe('installBundledSkills: fresh install', () => {
  it('installs every bundled skill into <state dir>/skills with its reference files', () => {
    bundle('nerve-kanban', 'v1');
    bundle('nerve-rich-output', 'v1');

    const log = recordingLog();
    const result = install({}, log);

    const skillsDir = path.join(home, '.openclaw', 'skills');
    expect(result.skillsDir).toBe(skillsDir);
    expect(result.installed.sort()).toEqual(['nerve-kanban', 'nerve-rich-output']);
    expect(result.failed).toEqual([]);
    for (const name of ['nerve-kanban', 'nerve-rich-output']) {
      expect(readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf-8')).toContain(`description: ${name} v1`);
      expect(readFileSync(path.join(skillsDir, name, 'references', 'api.md'), 'utf-8')).toBe('reference v1\n');
    }
    expect(log.lines.some((line) => line.startsWith('ok Installed 2 bundled skills'))).toBe(true);
  });

  it('puts nothing in any workspace', () => {
    bundle('nerve-kanban', 'v1');

    install();

    expect(existsSync(path.join(home, '.openclaw', 'workspace'))).toBe(false);
  });

  it('ignores entries that are not skills (no SKILL.md, plain files)', () => {
    bundle('nerve-kanban', 'v1');
    write(path.join(source, 'not-a-skill', 'README.md'), 'x');
    write(path.join(source, 'stray.md'), 'x');

    const result = install();

    expect(result.installed).toEqual(['nerve-kanban']);
    expect(readdirSync(result.skillsDir)).toEqual(['nerve-kanban']);
  });

  it('does nothing when the bundle has no skills', () => {
    const result = install();

    expect(result.installed).toEqual([]);
    expect(existsSync(path.join(home, '.openclaw'))).toBe(false);
  });

  it('is idempotent: a second run reports the same install and migrates nothing', () => {
    bundle('nerve-kanban', 'v1');

    install();
    const second = install();

    expect(second.installed).toEqual(['nerve-kanban']);
    expect(second.migrated).toEqual([]);
    expect(readdirSync(path.join(home, '.openclaw', 'skills'))).toEqual(['nerve-kanban']);
  });

  it('copies files, not symbolic links that the bundle contains', () => {
    bundle('nerve-kanban', 'v1');
    symlinkSync('/etc/hosts', path.join(source, 'nerve-kanban', 'hosts-link'));

    install();

    expect(existsSync(path.join(home, '.openclaw', 'skills', 'nerve-kanban', 'hosts-link'))).toBe(false);
    expect(existsSync(path.join(home, '.openclaw', 'skills', 'nerve-kanban', 'SKILL.md'))).toBe(true);
  });
});

describe('installBundledSkills: refreshing an install', () => {
  it('replaces the previous copy, so a file a newer version dropped does not linger', () => {
    bundle('nerve-kanban', 'v1', { 'references/old.md': 'dropped later' });
    install();
    const installed = path.join(home, '.openclaw', 'skills', 'nerve-kanban');
    expect(existsSync(path.join(installed, 'references', 'old.md'))).toBe(true);

    rmSync(source, { recursive: true, force: true });
    bundle('nerve-kanban', 'v2');
    install();

    expect(readFileSync(path.join(installed, 'SKILL.md'), 'utf-8')).toContain('nerve-kanban v2');
    expect(readFileSync(path.join(installed, 'references', 'api.md'), 'utf-8')).toBe('reference v2\n');
    expect(existsSync(path.join(installed, 'references', 'old.md'))).toBe(false);
  });

  it('leaves other skills in the shared directory alone', () => {
    bundle('nerve-kanban', 'v1');
    const other = path.join(home, '.openclaw', 'skills', 'web-search', 'SKILL.md');
    write(other, 'someone else');

    install();

    expect(readFileSync(other, 'utf-8')).toBe('someone else');
  });

  it('leaves a skill that is a symbolic link alone, and keeps its old workspace copy', () => {
    bundle('nerve-kanban', 'v1');
    const checkout = path.join(root, 'my-checkout');
    write(path.join(checkout, 'SKILL.md'), 'developed here');
    const skillsDir = path.join(home, '.openclaw', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    symlinkSync(checkout, path.join(skillsDir, 'nerve-kanban'));
    const workspaceCopy = path.join(home, '.openclaw', 'workspace', 'skills', 'nerve-kanban', 'SKILL.md');
    write(workspaceCopy, 'old');

    const log = recordingLog();
    const result = install({}, log);

    expect(result.installed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.failed).toEqual([]);
    expect(readFileSync(path.join(checkout, 'SKILL.md'), 'utf-8')).toBe('developed here');
    expect(lstatSync(path.join(skillsDir, 'nerve-kanban')).isSymbolicLink()).toBe(true);
    expect(existsSync(workspaceCopy)).toBe(true);
    expect(log.lines.some((line) => line.startsWith('warn'))).toBe(true);
  });
});

describe('installBundledSkills: upgrade from workspace skills', () => {
  const workspaceSkills = () => path.join(home, '.openclaw', 'workspace', 'skills');

  it('moves nerve-kanban out of the workspace, leaving one copy that agents can see', () => {
    bundle('nerve-kanban', 'v2');
    write(path.join(workspaceSkills(), 'nerve-kanban', 'SKILL.md'), 'old copy');
    write(path.join(workspaceSkills(), 'nerve-kanban', 'references', 'api.md'), 'old reference');

    const log = recordingLog();
    const result = install({}, log);

    expect(result.migrated).toEqual([path.join(workspaceSkills(), 'nerve-kanban')]);
    expect(existsSync(path.join(workspaceSkills(), 'nerve-kanban'))).toBe(false);
    expect(readFileSync(path.join(home, '.openclaw', 'skills', 'nerve-kanban', 'SKILL.md'), 'utf-8'))
      .toContain('nerve-kanban v2');
    expect(log.lines.some((line) => line.startsWith('info Removed the old copy'))).toBe(true);
  });

  it('leaves no duplicate: each bundled skill name exists once across workspace and shared skills', () => {
    bundle('nerve-kanban', 'v2');
    bundle('nerve-rich-output', 'v2');
    write(path.join(workspaceSkills(), 'nerve-kanban', 'SKILL.md'), 'old copy');

    install();

    const copies = (name: string) => [
      path.join(workspaceSkills(), name),
      path.join(home, '.openclaw', 'skills', name),
    ].filter((candidate) => existsSync(candidate));
    expect(copies('nerve-kanban')).toEqual([path.join(home, '.openclaw', 'skills', 'nerve-kanban')]);
    expect(copies('nerve-rich-output')).toEqual([path.join(home, '.openclaw', 'skills', 'nerve-rich-output')]);
  });

  it('removes only skills named like a bundled one, and keeps the operator\'s own workspace skills', () => {
    bundle('nerve-kanban', 'v2');
    write(path.join(workspaceSkills(), 'nerve-kanban', 'SKILL.md'), 'old copy');
    write(path.join(workspaceSkills(), 'my-own-skill', 'SKILL.md'), 'mine');

    install();

    expect(readFileSync(path.join(workspaceSkills(), 'my-own-skill', 'SKILL.md'), 'utf-8')).toBe('mine');
  });

  it('keeps the workspace copy when the shared copy could not be installed', () => {
    bundle('nerve-kanban', 'v2');
    write(path.join(workspaceSkills(), 'nerve-kanban', 'SKILL.md'), 'old copy');
    // A file where the shared skills directory has to be: the install fails.
    write(path.join(home, '.openclaw', 'skills'), 'not a directory');

    const result = install();

    expect(result.installed).toEqual([]);
    expect(result.failed.map((entry) => entry.name)).toEqual(['nerve-kanban']);
    expect(existsSync(path.join(workspaceSkills(), 'nerve-kanban', 'SKILL.md'))).toBe(true);
  });

  it('skips and warns instead of deleting a symbolic link in the legacy workspace skills dir', () => {
    bundle('nerve-kanban', 'v2');
    const devCheckout = path.join(root, 'dev-kanban');
    write(path.join(devCheckout, 'SKILL.md'), 'local checkout');
    mkdirSync(workspaceSkills(), { recursive: true });
    const legacyLink = path.join(workspaceSkills(), 'nerve-kanban');
    symlinkSync(devCheckout, legacyLink);

    const log = recordingLog();
    const result = install({}, log);

    expect(result.installed).toEqual(['nerve-kanban']);
    expect(result.migrated).toEqual([]);
    expect(lstatSync(legacyLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(devCheckout, 'SKILL.md'), 'utf-8')).toBe('local checkout');
    expect(log.lines.some((line) => line.startsWith(`warn Left ${legacyLink} alone: it is a symbolic link`))).toBe(true);
  });
});

describe('installBundledSkills: a custom state directory', () => {
  it('installs into OPENCLAW_STATE_DIR and touches nothing under the home directory', () => {
    bundle('nerve-kanban', 'v2');
    const stateDir = path.join(root, 'srv', 'openclaw-state');

    const result = install({ OPENCLAW_STATE_DIR: stateDir });

    expect(result.skillsDir).toBe(path.join(stateDir, 'skills'));
    expect(existsSync(path.join(stateDir, 'skills', 'nerve-kanban', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(home, '.openclaw'))).toBe(false);
  });

  it('migrates the old copy from the workspace of that state directory', () => {
    bundle('nerve-kanban', 'v2');
    const stateDir = path.join(root, 'srv', 'openclaw-state');
    write(path.join(stateDir, 'workspace', 'skills', 'nerve-kanban', 'SKILL.md'), 'old copy');
    // The default state directory belongs to another OpenClaw: its copy stays.
    write(path.join(home, '.openclaw', 'workspace', 'skills', 'nerve-kanban', 'SKILL.md'), 'other instance');

    install({ OPENCLAW_STATE_DIR: stateDir });

    expect(existsSync(path.join(stateDir, 'workspace', 'skills', 'nerve-kanban'))).toBe(false);
    expect(existsSync(path.join(home, '.openclaw', 'workspace', 'skills', 'nerve-kanban', 'SKILL.md'))).toBe(true);
  });

  it('installs into the home-derived state dir even when OPENCLAW_CONFIG_PATH points elsewhere', () => {
    bundle('nerve-kanban', 'v2');
    const configDir = path.join(root, 'etc', 'openclaw');

    const result = install({ OPENCLAW_CONFIG_PATH: path.join(configDir, 'openclaw.json') });

    expect(result.skillsDir).toBe(path.join(home, '.openclaw', 'skills'));
    expect(existsSync(path.join(home, '.openclaw', 'skills', 'nerve-kanban', 'SKILL.md'))).toBe(true);
    expect(existsSync(configDir)).toBe(false);
  });

  it('installs into ~/.openclaw-<profile> for OPENCLAW_PROFILE', () => {
    bundle('nerve-kanban', 'v2');

    const result = install({ OPENCLAW_PROFILE: 'work' });

    expect(result.skillsDir).toBe(path.join(home, '.openclaw-work', 'skills'));
    expect(existsSync(path.join(home, '.openclaw'))).toBe(false);
  });

  it('follows OPENCLAW_HOME', () => {
    bundle('nerve-kanban', 'v2');
    const svcHome = path.join(root, 'svc');

    const result = install({ OPENCLAW_HOME: svcHome });

    expect(result.skillsDir).toBe(path.join(svcHome, '.openclaw', 'skills'));
  });
});

describe('the skills Nerve bundles', () => {
  const bundled = fileURLToPath(new URL('../../skills', import.meta.url));
  const names = readdirSync(bundled).filter((entry) => existsSync(path.join(bundled, entry, 'SKILL.md')));

  it('ships nerve-kanban, nerve-notes, nerve-rich-output, nerve-questions and nerve-workboard', () => {
    expect(names).toEqual(expect.arrayContaining(['nerve-kanban', 'nerve-notes', 'nerve-rich-output', 'nerve-questions', 'nerve-workboard']));
  });

  it.each(names)('%s has frontmatter whose name is its folder and a description', (name) => {
    const text = readFileSync(path.join(bundled, name, 'SKILL.md'), 'utf-8');
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
    expect(/^name: (.+)$/m.exec(frontmatter)?.[1].trim()).toBe(name);
    expect(/^description: .{20,}$/m.test(frontmatter)).toBe(true);
  });

  it.each(names)('%s has frontmatter a strict YAML parser accepts', (name) => {
    // OpenClaw's own loader forgives a plain value with ": " in it; strict YAML (and ClawHub) does not.
    const text = readFileSync(path.join(bundled, name, 'SKILL.md'), 'utf-8');
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
    for (const line of frontmatter.split('\n').filter((entry) => /^[\w-]+: /.test(entry))) {
      const value = line.slice(line.indexOf(': ') + 2);
      if (/^['"|>]/.test(value)) continue;
      expect(value, `${name}: ${line}`).not.toMatch(/: |\s#/);
    }
  });

  it('keeps every description under the 160 characters OpenClaw asks for', () => {
    for (const name of names) {
      const text = readFileSync(path.join(bundled, name, 'SKILL.md'), 'utf-8');
      const description = /^description: (.+)$/m.exec(text)?.[1] ?? '';
      // nerve-kanban predates the guideline and is not part of this card.
      if (name !== 'nerve-kanban') expect(description.length).toBeLessThanOrEqual(160);
    }
  });

  describe('nerve-notes', () => {
    const skillDir = path.join(bundled, 'nerve-notes');

    it('has no em dashes or emojis', () => {
      for (const file of ['SKILL.md', 'references/api.md']) {
        expect(readFileSync(path.join(skillDir, file), 'utf-8'), file).not.toMatch(/[\u2013\u2014\u{1F300}-\u{1FAFF}]/u);
      }
    });

    it('shows no update example that sends a version without text', () => {
      const text = readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8');
      for (const line of text.split('\n').filter((entry) => entry.includes('"action": "update"'))) {
        if (line.includes('"version"')) expect(line, line).toContain('"text"');
      }
    });
  });

  describe('nerve-questions', () => {
    const text = readFileSync(path.join(bundled, 'nerve-questions', 'SKILL.md'), 'utf-8');
    const description = /^description: (.+)$/m.exec(text)?.[1] ?? '';

    it('carries the instruction in its description, which is in every prompt', () => {
      // An agent sees only the description until it loads the skill, so the description must say what to do.
      expect(description).toMatch(/^Nerve webchat only\./);
      expect(description).toContain('ask_user');
    });

    it('teaches the recommended label the dock turns into a badge', () => {
      expect(text).toContain('(Recommended)');
      expect(text).toContain('mcp__openclaw__ask_user');
    });

    it('has no em dashes or emojis', () => {
      expect(text).not.toMatch(/[\u2013\u2014\u{1F300}-\u{1FAFF}]/u);
    });
  });

  describe('nerve-rich-output', () => {
    const skillDir = path.join(bundled, 'nerve-rich-output');
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);

    it('is self-contained: it points at no file of the Nerve repository, and its own references exist', () => {
      for (const file of files(skillDir)) {
        const text = readFileSync(file, 'utf-8');
        expect(text, file).not.toMatch(/\b(docs|src|server)\/[\w.-]+/);
        for (const ref of text.matchAll(/\{baseDir\}\/([\w./-]+\.md)/g)) {
          expect(existsSync(path.join(skillDir, ref[1])), `${file} points at ${ref[1]}`).toBe(true);
        }
      }
    });

    it('has no em dashes or emojis', () => {
      for (const file of files(skillDir)) {
        expect(readFileSync(file, 'utf-8'), file).not.toMatch(/[\u2013\u2014\u{1F300}-\u{1FAFF}]/u);
      }
    });

    it('ships a short always-on guidance file that sets the webchat condition before any syntax', () => {
      const text = readFileSync(path.join(skillDir, 'agent-guidance', 'nerve-rendering.md'), 'utf-8');
      const lines = text.split('\n').filter((line) => line.trim() !== '');

      expect(lines.length).toBeLessThanOrEqual(25);
      expect(text.length).toBeLessThan(16 * 1024);
      // The file is in every turn on every channel, so the condition leads.
      const firstSyntax = text.search(/\[chart:|```flow|\$\$/);
      expect(text.indexOf('webchat')).toBeGreaterThan(-1);
      expect(text.indexOf('webchat')).toBeLessThan(firstSyntax);
      expect(text).toContain('nerve-rich-output');
    });
  });

  it('installs into a throwaway state directory', () => {
    const stateDir = path.join(root, 'state');

    const result = installBundledSkills({ sourceDir: bundled, env: { OPENCLAW_STATE_DIR: stateDir }, osHome: home });

    expect(result.failed).toEqual([]);
    expect(result.installed.sort()).toEqual([...names].sort());
    expect(existsSync(path.join(home, '.openclaw'))).toBe(false);
  });
});
