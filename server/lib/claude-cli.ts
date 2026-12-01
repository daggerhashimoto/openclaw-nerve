/**
 * Finding and preparing the Claude Code CLI for the plan-limit fallback.
 *
 * The server process, especially under systemd or launchd, has a thin PATH that
 * misses where npm, nvm, volta and friends put `claude`. These helpers look
 * where a login shell would, without running the CLI. Nothing here writes
 * outside Nerve's own data folder.
 * @module
 */

import { execFile } from 'node:child_process';
import { accessSync, constants, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export interface ClaudeLookup {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** System-wide bin folders to try after the native installer's. Tests pass none. */
  systemDirs?: readonly string[];
}

const SYSTEM_DIRS = ['/usr/local/bin', '/opt/homebrew/bin'];

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** `v22.18.0` before `v22.9.0`, and `v22` before `v20`. */
function compareVersionsDescending(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** `<root>/<version>/<suffix>/claude` for every installed Node version, newest first. */
function versionedBins(root: string, suffix: string): string[] {
  return subdirs(root)
    .sort(compareVersionsDescending)
    .map((version) => join(root, version, suffix, 'claude'));
}

/**
 * Every place the CLI may live, best first: the native installer's folders,
 * the PATH of this process, then the global bin folders of npm, pnpm, Volta,
 * Bun and Yarn, then the version managers (nvm, fnm, asdf, mise).
 */
export function claudeCandidates({
  home = homedir(),
  env = process.env,
  systemDirs = SYSTEM_DIRS,
}: ClaudeLookup = {}): string[] {
  const paths: string[] = [
    join(home, '.local', 'bin', 'claude'),
    join(home, '.claude', 'local', 'claude'),
    ...systemDirs.map((dir) => join(dir, 'claude')),
  ];

  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir) paths.push(join(dir, 'claude'));
  }

  for (const prefix of [env.npm_config_prefix, env.NPM_CONFIG_PREFIX]) {
    if (prefix) paths.push(join(prefix, 'bin', 'claude'));
  }
  if (env.PNPM_HOME) paths.push(join(env.PNPM_HOME, 'claude'));
  if (env.VOLTA_HOME) paths.push(join(env.VOLTA_HOME, 'bin', 'claude'));
  paths.push(
    join(home, '.npm-global', 'bin', 'claude'),
    join(home, '.volta', 'bin', 'claude'),
    join(home, '.local', 'share', 'pnpm', 'claude'),
    join(home, '.bun', 'bin', 'claude'),
    join(home, '.yarn', 'bin', 'claude'),
    join(home, '.config', 'yarn', 'global', 'node_modules', '.bin', 'claude'),
  );

  const nvmDir = env.NVM_DIR || join(home, '.nvm');
  paths.push(...versionedBins(join(nvmDir, 'versions', 'node'), 'bin'));
  for (const fnmDir of [
    env.FNM_DIR,
    join(home, '.local', 'share', 'fnm'),
    join(home, 'Library', 'Application Support', 'fnm'),
    join(home, '.fnm'),
  ]) {
    if (fnmDir) paths.push(...versionedBins(join(fnmDir, 'node-versions'), join('installation', 'bin')));
  }
  paths.push(
    ...versionedBins(join(home, '.asdf', 'installs', 'nodejs'), 'bin'),
    join(home, '.asdf', 'shims', 'claude'),
    join(home, '.local', 'share', 'mise', 'shims', 'claude'),
  );

  return paths;
}

/**
 * The CLI to run: `CLAUDE_BIN` when set, otherwise the first candidate that
 * exists. A `CLAUDE_BIN` that points nowhere is an error to report, not a hint
 * to keep looking, so it returns null.
 */
export function findClaudeBin(lookup: ClaudeLookup = {}): string | null {
  const env = lookup.env ?? process.env;
  const override = env.CLAUDE_BIN?.trim();
  if (override) return isExecutableFile(override) ? override : null;
  return claudeCandidates(lookup).find(isExecutableFile) ?? null;
}

/** Whether `CLAUDE_BIN` is set, so a miss can name it. */
export function claudeBinOverride(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.CLAUDE_BIN?.trim() || null;
}

// ── Login shell lookup ───────────────────────────────────────────────

const LOGIN_SHELL_TTL_MS = 5 * 60_000;
const LOGIN_SHELL_TIMEOUT_MS = 4_000;
let loginShellCache: { bin: string | null; at: number } | null = null;

/** Forget the login shell answer (tests). */
export function resetLoginShellCache(): void {
  loginShellCache = null;
}

/** The absolute path a shell printed for `command -v claude`: its last line that is one. */
export function parseCommandV(output: string): string | null {
  const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('/')) return lines[i];
  }
  return null;
}

/**
 * Last resort: ask the user's own login shell, which has loaded nvm and the
 * rest of their profile. The answer is cached for five minutes, misses too.
 */
export async function findClaudeBinViaLoginShell(
  env: NodeJS.ProcessEnv = process.env,
  run: (shell: string, args: string[], timeoutMs: number) => Promise<string> = defaultRun,
): Promise<string | null> {
  if (process.platform === 'win32') return null;
  if (loginShellCache && Date.now() - loginShellCache.at < LOGIN_SHELL_TTL_MS) return loginShellCache.bin;

  let bin: string | null = null;
  try {
    const out = await run(env.SHELL || '/bin/sh', ['-ilc', 'command -v claude'], LOGIN_SHELL_TIMEOUT_MS);
    const found = parseCommandV(out);
    if (found && isExecutableFile(found)) bin = found;
  } catch {
    // No such shell, a profile that failed, or a timeout: treat as not found.
  }
  loginShellCache = { bin, at: Date.now() };
  return bin;
}

function defaultRun(shell: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      shell,
      args,
      { timeout: timeoutMs, env: { ...process.env, TERM: 'dumb' }, maxBuffer: 256 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    child.stdin?.end();
  });
}

// ── First-run state and working folder ───────────────────────────────

/**
 * Whether Claude Code has finished its first-run setup (theme, login method,
 * security notes). A CLI that has not would show that setup when started, and
 * starting it writes the flags it sets into the user's `~/.claude.json`. Nerve
 * must not be what first-starts the user's CLI, so it checks the flag first.
 */
export function hasCompletedOnboarding({ home = homedir(), env = process.env }: ClaudeLookup = {}): boolean {
  const files = [
    env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : null,
    join(home, '.claude.json'),
    join(home, '.claude', '.claude.json'),
  ].filter((f): f is string => f !== null);

  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { hasCompletedOnboarding?: unknown };
      if (parsed?.hasCompletedOnboarding === true) return true;
    } catch {
      // Missing or unreadable: look at the next file.
    }
  }
  return false;
}

/**
 * The folder the CLI runs in, private to Nerve: `claude-usage` in Nerve's data
 * folder. The CLI asks to trust the folder it starts in, so it must never be a
 * shared one such as `/tmp`.
 */
export function claudeUsageDir({ home = homedir(), env = process.env }: ClaudeLookup = {}): string {
  return join(env.NERVE_DATA_DIR || join(home, '.nerve'), 'claude-usage');
}

/** Create the folder (owner only) and return it. */
export function ensureClaudeUsageDir(lookup: ClaudeLookup = {}): string {
  const dir = claudeUsageDir(lookup);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
