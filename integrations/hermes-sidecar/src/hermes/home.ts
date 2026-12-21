/**
 * Hermes' home directory on this machine (`HERMES_HOME`), for the parts of the sidecar that read
 * Hermes' own files because its API has no route for them: the agent's workspace files (memory,
 * SOUL.md) and its skills. They work only when the sidecar runs on the same machine as Hermes, as
 * a user that can read (and, for writes, write) that directory.
 *
 * One setting, shared. A group declares one settings spec, so the setting is declared by a group of
 * its own, `group` below (no methods), listed in methods/index.ts; a group that needs the home reads
 * it with `ctx.settings.get(hermesHomeSettings)` and checks it with `checkHermesHome`.
 *
 * Hermes resolves its home as a bound profile directory, else `HERMES_HOME`, else `~/.hermes`
 * (hermes_constants.py:209-216 `get_hermes_home`); a profile's home is its own directory. The
 * sidecar never guesses: unset means the features that need it are off, and the startup log says why.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { defineGroup } from '../methods/context.js';
import { defineSettings } from '../settings.js';

export const HERMES_HOME_SETTING = 'HERMES_SIDECAR_HERMES_HOME';

export const hermesHomeSettings = defineSettings('hermes-home', (read) => {
  const home = read.string(HERMES_HOME_SETTING, { maxLength: 4096 });
  if (home !== undefined && !path.isAbsolute(home)) {
    read.problem(`${HERMES_HOME_SETTING} must be an absolute path (the HERMES_HOME of the Hermes this sidecar fronts)`);
    return { home: undefined };
  }
  return { home };
});

/** The group that declares the setting: no methods of its own. */
export const group = defineGroup({
  name: 'hermes-home',
  settings: hermesHomeSettings,
  handlers: {},
});

export type HermesHomeCheck =
  | { ok: true; root: string }
  /** `reason` names the setting and what is wrong, never the path. */
  | { ok: false; reason: string };

/**
 * Whether the configured home can be used: set, an existing directory this process can read and
 * enter. `root` is its real path (symlinks resolved), the base every file under it is checked against.
 */
export async function checkHermesHome(configured: string | undefined): Promise<HermesHomeCheck> {
  if (!configured) return { ok: false, reason: `${HERMES_HOME_SETTING} is not set` };
  let root: string;
  try {
    root = await fs.realpath(configured);
  } catch {
    return { ok: false, reason: `${HERMES_HOME_SETTING} names a directory that does not exist or cannot be reached` };
  }
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) return { ok: false, reason: `${HERMES_HOME_SETTING} does not name a directory` };
    await fs.access(root, fs.constants.R_OK | fs.constants.X_OK);
  } catch {
    return { ok: false, reason: `${HERMES_HOME_SETTING} names a directory this process cannot read` };
  }
  return { ok: true, root };
}

/** Whether `candidate` (a real path) is `root` itself or lies under it. */
export function isInsideHome(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Whether a usable home (`root`, its real path; `checkHermesHome`) looks like a Hermes home: null
 * when it does, else why not. A Hermes home holds config.yaml and skills/ once Hermes has run there
 * (hermes_constants.py:1450-1452, tools/skills_tool.py:186-196); with neither, the setting names
 * some other directory, or Hermes never ran in it.
 */
export async function notAHermesHome(root: string): Promise<string | null> {
  const looks = await Promise.all(['config.yaml', 'skills'].map((name) => fs.lstat(path.join(root, name)).then(() => true, () => false)));
  return looks.some(Boolean) ? null : `${HERMES_HOME_SETTING} holds neither config.yaml nor skills/: not a Hermes home`;
}
