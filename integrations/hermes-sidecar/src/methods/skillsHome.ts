/**
 * Reading Hermes' skills from its home directory (HS-14), for a sidecar on Hermes' own machine.
 *
 * Hermes' HTTP API lists the skills it offers (GET /v1/skills) but not the ones it does not, nor
 * where a skill came from, nor what turns one off, so `skills.status` reads those here. What is
 * read is fixed, and nothing a client sends names a path:
 *
 * - `skills/` under the Hermes home: every `SKILL.md` (its first 16 KiB; Hermes reads the first
 *   4000 characters for its list, tools/skills_tool.py:352), `.bundled_manifest`, `.hub/lock.json`.
 * - `config.yaml` under the Hermes home, of which only the `skills:` block is parsed
 *   (skillsCatalog.ts `parseSkillsConfig`); the rest of the file, which can hold credentials, is
 *   dropped unread and never logged or kept.
 *
 * Never `.env`, `auth.json` or anything else. Every path is resolved to its real path and must
 * stay inside the Hermes home (inside `skills/` for skill files): a symlink that leads out is not
 * followed. Hermes itself follows symlinks in its skills directory (agent/skill_utils.py:896-906,
 * `os.walk(followlinks=True)`), so a skill reached only through such a link is still listed when
 * Hermes offers it, just without the detail read here. Directories, skills, depth and file sizes
 * are capped; past a cap the read says it is cut.
 */
import { constants as fsConstants, type Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  parseBundledManifest,
  parseHubLock,
  parseSkillFile,
  parseSkillsConfig,
  skillIdentity,
  SKILL_TEXT_CHARS,
  type DiskSkill,
  type SkillsConfig,
} from './skillsCatalog.js';

/** Directories Hermes never scans for skills (agent/skill_utils.py:28-32). */
export const EXCLUDED_SKILL_DIRS: ReadonlySet<string> = new Set([
  '.git', '.github', '.hub', '.archive', '.curator_backups', '.locks', '.hermes-dist',
  '.venv', 'venv', 'node_modules', 'site-packages', '__pycache__',
  '.tox', '.nox', '.pytest_cache', '.mypy_cache', '.ruff_cache',
]);
/** A skill's own support directories, never scanned as skills (agent/skill_utils.py:34-36). */
export const SKILL_SUPPORT_DIRS: ReadonlySet<string> = new Set(['references', 'templates', 'assets', 'scripts']);

export interface HomeLimits {
  /** Directories visited under `skills/`. */
  maxDirs: number;
  /** Skills read. */
  maxSkills: number;
  /** Directory depth under `skills/`. */
  maxDepth: number;
  /** Bytes read from one SKILL.md. */
  maxSkillBytes: number;
  /** Bytes of config.yaml read; a larger file is not read (unknown). */
  maxConfigBytes: number;
  /** Bytes of `.bundled_manifest` or `.hub/lock.json` read; a larger file is not read. */
  maxRecordBytes: number;
}

export const DEFAULT_HOME_LIMITS: HomeLimits = {
  maxDirs: 5_000,
  maxSkills: 1_000,
  maxDepth: 8,
  maxSkillBytes: 16 * 1024,
  maxConfigBytes: 1024 * 1024,
  maxRecordBytes: 1024 * 1024,
};

export interface HomeRead {
  skills: DiskSkill[];
  bundled: Set<string>;
  hub: Set<string>;
  /** Null: config.yaml could not be read or understood. */
  config: SkillsConfig | null;
  /** A cap cut the walk, so skills may be missing. */
  truncated: boolean;
  /** Links under `skills/` that lead out of it, not followed. */
  linksRefused: number;
}

/** Whether `child` is `parent` or inside it (both real paths). */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Whether a directory looks like a Hermes home the sidecar may read: what `enabled` checks. */
export async function checkHermesHome(home: string): Promise<{ ok: true; real: string } | { ok: false; reason: string }> {
  let real: string;
  try {
    real = await fs.realpath(home);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) return { ok: false, reason: 'HERMES_SIDECAR_HERMES_HOME is not a directory' };
    await fs.access(real, fsConstants.R_OK | fsConstants.X_OK);
  } catch {
    return { ok: false, reason: 'HERMES_SIDECAR_HERMES_HOME cannot be read' };
  }
  // A Hermes home holds config.yaml and skills/ once Hermes has run (hermes_constants.py:1450-1452,
  // tools/skills_tool.py:186-196); neither means it is not one, or Hermes never ran there
  const looks = await Promise.all(['config.yaml', 'skills'].map((name) => fs.lstat(path.join(real, name)).then(() => true, () => false)));
  if (!looks.some(Boolean)) return { ok: false, reason: 'HERMES_SIDECAR_HERMES_HOME holds neither config.yaml nor skills/: not a Hermes home' };
  return { ok: true, real };
}

/**
 * Read a regular file inside `within` (real path) whose name is fixed by the caller: at most
 * `maxBytes`, or null when it is missing, not a regular file, leads out of `within`, or is larger
 * than `maxBytes` and `whole` is asked.
 */
async function readContained(file: string, within: string, maxBytes: number, whole: boolean): Promise<string | null> {
  let real: string;
  try {
    real = await fs.realpath(file);
  } catch {
    return null;
  }
  if (!isInside(within, real)) return null;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    if (whole && stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(Math.min(maxBytes, Math.max(0, stat.size)));
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Read the skills, their provenance and the skills config from a Hermes home (`home` a real path). */
export async function readSkillsHome(home: string, limits: HomeLimits = DEFAULT_HOME_LIMITS): Promise<HomeRead> {
  const result: HomeRead = { skills: [], bundled: new Set(), hub: new Set(), config: null, truncated: false, linksRefused: 0 };

  const configText = await readContained(path.join(home, 'config.yaml'), home, limits.maxConfigBytes, true);
  if (configText !== null) result.config = parseSkillsConfig(configText);
  else if (!(await exists(path.join(home, 'config.yaml')))) result.config = parseSkillsConfig('');

  let root: string;
  try {
    root = await fs.realpath(path.join(home, 'skills'));
    if (!isInside(home, root) || !(await fs.stat(root)).isDirectory()) {
      result.linksRefused += isInside(home, root) ? 0 : 1;
      return result;
    }
  } catch {
    return result;
  }

  const manifest = await readContained(path.join(root, '.bundled_manifest'), root, limits.maxRecordBytes, true);
  if (manifest !== null) result.bundled = parseBundledManifest(manifest);
  const lock = await readContained(path.join(root, '.hub', 'lock.json'), root, limits.maxRecordBytes, true);
  if (lock !== null) result.hub = parseHubLock(lock);

  const visited = new Set<string>([root]);
  // Breadth-first, sorted at each level, so a cut keeps the same skills from one read to the next
  const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: '', depth: 0 }];
  let dirs = 0;
  while (queue.length > 0) {
    const { dir, rel, depth } = queue.shift()!;
    if (++dirs > limits.maxDirs) {
      result.truncated = true;
      break;
    }
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const hasSkill = entries.some((entry) => entry.name === 'SKILL.md' && (entry.isFile() || entry.isSymbolicLink()));
    if (hasSkill && rel !== '') {
      if (result.skills.length >= limits.maxSkills) {
        result.truncated = true;
        break;
      }
      const text = await readContained(path.join(dir, 'SKILL.md'), root, limits.maxSkillBytes, false);
      if (text !== null) {
        const { frontMatter, body } = parseSkillFile(text.slice(0, SKILL_TEXT_CHARS));
        const { name, description } = skillIdentity(frontMatter, body, path.posix.basename(rel));
        result.skills.push({ name, description, relativePath: rel, ...(frontMatter.platforms ? { platforms: frontMatter.platforms } : {}) });
      }
    }
    for (const entry of entries) {
      if (EXCLUDED_SKILL_DIRS.has(entry.name) || (hasSkill && SKILL_SUPPORT_DIRS.has(entry.name))) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const child = path.join(dir, entry.name);
      let real = child;
      if (entry.isSymbolicLink()) {
        try {
          real = await fs.realpath(child);
          if (!(await fs.stat(real)).isDirectory()) continue;
        } catch {
          continue;
        }
        if (!isInside(root, real)) {
          result.linksRefused += 1;
          continue;
        }
      }
      if (visited.has(real)) continue;
      if (depth + 1 > limits.maxDepth || visited.size >= limits.maxDirs) {
        result.truncated = true;
        continue;
      }
      visited.add(real);
      queue.push({ dir: real, rel: rel === '' ? entry.name : `${rel}/${entry.name}`, depth: depth + 1 });
    }
  }
  return result;
}

async function exists(file: string): Promise<boolean> {
  return fs.lstat(file).then(() => true, () => false);
}
