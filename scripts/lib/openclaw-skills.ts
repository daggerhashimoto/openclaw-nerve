/**
 * Install the skills bundled with Nerve (`skills/`) into OpenClaw's shared
 * managed skills directory, so every agent sees them.
 *
 * Older Nerve versions copied them to `<home>/.openclaw/workspace/skills`, which
 * is the workspace of the `main` agent only. This module installs into
 * `<state dir>/skills` instead and removes the old copies, because a workspace
 * skill outranks a managed one and would keep serving an outdated copy to main.
 *
 * Nothing here reads the process environment or the real home directory: the
 * caller passes both, so the tests (and `scripts/install-skills.ts`, the one
 * caller that passes the real ones) decide what is touched.
 */

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

type Env = Readonly<Record<string, string | undefined>>;

export interface SkillsLog {
  ok(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

export interface InstallSkillsOptions {
  /** The bundled skills directory (`skills/` of the Nerve checkout). */
  sourceDir: string;
  /** The environment OpenClaw would run in. */
  env: Env;
  /** The operating system's home directory, OpenClaw's last fallback for its own home. */
  osHome: string;
  log?: SkillsLog;
}

export interface InstallSkillsResult {
  /** The shared directory the skills went to. */
  skillsDir: string;
  installed: string[];
  /** Old copies in workspace skills directories that were removed. */
  migrated: string[];
  /** Skills left alone on purpose, with the reason. */
  skipped: Array<{ name: string; reason: string }>;
  /** Skills that could not be installed, with the error. */
  failed: Array<{ name: string; reason: string }>;
}

/** A value OpenClaw treats as unset: blank, or the literal `undefined` or `null`. */
function envValue(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  if (!value || value === 'undefined' || value === 'null') return undefined;
  return value;
}

function expandTilde(path: string, home: string): string {
  if (path === '~') return home;
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(home, path.slice(2));
  return path;
}

/**
 * The home directory OpenClaw derives its defaults from: `OPENCLAW_HOME`
 * (a leading `~` is expanded against the next fallback), then `HOME`, then
 * `USERPROFILE`, then the operating system's home.
 */
function resolveOpenClawHome(env: Env, osHome: string): string {
  const base = envValue(env, 'HOME') ?? envValue(env, 'USERPROFILE') ?? osHome;
  const override = envValue(env, 'OPENCLAW_HOME');
  return override ? resolve(expandTilde(override, base)) : base;
}

/**
 * OpenClaw's state directory, in the order its docs give:
 * 1. `OPENCLAW_STATE_DIR`;
 * 2. `~/.openclaw-<name>` for `OPENCLAW_PROFILE=<name>` (the profile `default` is no profile);
 * 3. `~/.openclaw`.
 * `OPENCLAW_CONFIG_PATH` plays no part: OpenClaw keeps the config file and the state
 * directory apart, so a config file kept elsewhere does not move the state.
 * `~` is the OpenClaw home (see `resolveOpenClawHome`).
 */
export function resolveOpenClawStateDir(env: Env, osHome: string): string {
  const home = resolveOpenClawHome(env, osHome);

  const stateDir = envValue(env, 'OPENCLAW_STATE_DIR');
  if (stateDir) return resolve(expandTilde(stateDir, home));

  const profile = envValue(env, 'OPENCLAW_PROFILE');
  if (profile && profile.toLowerCase() !== 'default') return join(home, `.openclaw-${profile}`);

  return join(home, '.openclaw');
}

/** The names of the bundled skills: directories of the source that hold a SKILL.md. */
function bundledSkillNames(sourceDir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(sourceDir);
  } catch {
    return [];
  }
  return entries.filter((name) => {
    try {
      const path = join(sourceDir, name);
      return lstatSync(path).isDirectory() && existsSync(join(path, 'SKILL.md'));
    } catch {
      return false;
    }
  });
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** A copy that leaves symbolic links in the source behind. */
function copySkill(source: string, destination: string): void {
  cpSync(source, destination, {
    recursive: true,
    filter: (path) => !isSymlink(path),
  });
}

/**
 * Install every bundled skill into `<state dir>/skills`, replacing the previous
 * copy of each one (so a file a newer version dropped does not linger), then
 * remove the copy earlier versions left in the default workspace. Safe to run
 * again.
 */
export function installBundledSkills(options: InstallSkillsOptions): InstallSkillsResult {
  const { sourceDir, env, osHome, log } = options;
  const stateDir = resolveOpenClawStateDir(env, osHome);
  const skillsDir = join(stateDir, 'skills');
  const result: InstallSkillsResult = { skillsDir, installed: [], migrated: [], skipped: [], failed: [] };

  const names = bundledSkillNames(sourceDir);
  if (names.length === 0) return result;

  // Where an old Nerve left its copies: the default workspace of this state directory
  // (`~/.openclaw/workspace/skills` unless a state directory or profile moves it).
  const legacyDir = join(stateDir, 'workspace', 'skills');

  try {
    mkdirSync(skillsDir, { recursive: true });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    for (const name of names) result.failed.push({ name, reason });
    log?.warn(`Could not create ${skillsDir}: ${reason}`);
    return result;
  }

  for (const name of names) {
    const destination = join(skillsDir, name);

    try {
      // A link is the operator's own arrangement (a checkout they develop in): leave it be.
      if (isSymlink(destination)) {
        result.skipped.push({ name, reason: `${destination} is a symbolic link` });
        log?.warn(`Left ${destination} alone: it is a symbolic link`);
        continue;
      }

      rmSync(destination, { recursive: true, force: true });
      copySkill(join(sourceDir, name), destination);
      result.installed.push(name);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      result.failed.push({ name, reason });
      log?.warn(`Failed to install skill "${name}": ${reason}`);
      continue;
    }

    // Only now that the shared copy is in place: a workspace copy of the same name
    // would win over it for the agent that owns that workspace.
    const legacy = join(legacyDir, name);
    if (isSymlink(legacy)) {
      log?.warn(`Left ${legacy} alone: it is a symbolic link`);
    } else if (existsSync(legacy)) {
      try {
        rmSync(legacy, { recursive: true, force: true });
        result.migrated.push(legacy);
      } catch (err) {
        log?.warn(`Could not remove the old copy ${legacy}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (result.installed.length > 0) {
    const count = result.installed.length;
    log?.ok(`Installed ${count} bundled skill${count > 1 ? 's' : ''} to ${skillsDir} (${result.installed.join(', ')})`);
  }
  for (const path of result.migrated) {
    log?.info(`Removed the old copy ${path}; the shared one serves every agent`);
  }

  return result;
}
