/**
 * Git checkout + npm install + build, and the bundled skills refresh.
 */

import { execFileSync, execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_CODES, UpdateError } from './types.js';

const EXEC_TIMEOUT = 300_000;

/** Staged and unstaged changes are absent from the recovery snapshot. */
export function requireCleanCheckout(cwd: string): void {
  let changes: string;
  try {
    changes = execSync('git status --porcelain --untracked-files=no', { cwd, stdio: 'pipe', timeout: EXEC_TIMEOUT }).toString();
  } catch (err) {
    throw new UpdateError(`Could not check local changes: ${errorMessage(err)}`, 'preflight', EXIT_CODES.PREFLIGHT);
  }
  if (changes.trim()) {
    throw new UpdateError('Local changes found. Commit or stash your edits before updating or rolling back.', 'preflight', EXIT_CODES.PREFLIGHT);
  }
}

export function gitFetchTags(cwd: string): void {
  try {
    execSync('git fetch --tags origin', { cwd, stdio: 'pipe', timeout: EXEC_TIMEOUT });
  } catch (err) {
    throw new UpdateError(
      `git fetch failed: ${errorMessage(err)}`,
      'update',
      EXIT_CODES.BUILD,
    );
  }
}

export function checkoutRevision(cwd: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, stdio: 'pipe', timeout: EXEC_TIMEOUT }).toString().trim();
}

export function gitCheckoutTag(cwd: string, tag: string): void {
  try {
    execFileSync('git', ['checkout', '--detach', `refs/tags/${tag}`], { cwd, stdio: 'pipe', timeout: EXEC_TIMEOUT });
  } catch (err) {
    throw new UpdateError(
      `git checkout ${tag} failed: ${errorMessage(err)}`,
      'update',
      EXIT_CODES.BUILD,
    );
  }
}

/**
 * Checkout a local ref without fetching from remote. Used for rollback.
 */
export function gitCheckoutLocal(cwd: string, ref: string): void {
  requireCleanCheckout(cwd);
  try {
    if (!/^[0-9a-f]{7,64}$/i.test(ref)) throw new Error('Invalid recovery revision');
    execFileSync('git', ['checkout', '--detach', ref], { cwd, stdio: 'pipe', timeout: EXEC_TIMEOUT });
  } catch (err) {
    throw new UpdateError(
      `git checkout ${ref} failed: ${errorMessage(err)}`,
      'rollback',
      EXIT_CODES.ROLLBACK,
    );
  }
}

/**
 * Check whether package.json's build script already runs build:server.
 */
function buildScriptRunsServerBuild(cwd: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf-8')) as {
      scripts?: Record<string, string>;
    };
    return typeof pkg.scripts?.build === 'string' && pkg.scripts.build.includes('build:server');
  } catch {
    return false;
  }
}

/**
 * Run npm install, then build client and server.
 */
export function buildProject(cwd: string): void {
  const steps: [string, string][] = [
    // Never turn a clean checkout into a dirty one before a possible rollback.
    // Pass --include=dev so NODE_ENV=production does not omit build tools (typescript, vite, tsx).
    [existsSync(join(cwd, 'package-lock.json')) ? 'npm ci --include=dev' : 'npm install --include=dev --no-package-lock', 'Dependency installation failed'],
    ['npm run build', 'Project build failed'],
  ];
  if (!buildScriptRunsServerBuild(cwd)) {
    steps.push(['npm run build:server', 'Server build failed']);
  }

  for (const [cmd, label] of steps) {
    try {
      execSync(cmd, { cwd, stdio: 'pipe', timeout: EXEC_TIMEOUT });
    } catch (err) {
      throw new UpdateError(
        `${label}: ${errorMessage(err)}`,
        'build',
        EXIT_CODES.BUILD,
      );
    }
  }
}

/**
 * Refresh the bundled agent skills in OpenClaw's shared skills directory, with
 * the script of the checkout that was just built (so a new release's skills
 * come with it). It never throws: skills are not worth rolling an update back.
 */
export function refreshBundledSkills(cwd: string): { ok: true } | { ok: false; error: string } {
  try {
    execSync('npm run --silent skills:install', { cwd, stdio: 'pipe', timeout: EXEC_TIMEOUT });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  // execSync errors carry stderr with the actual useful output
  if (err && typeof err === 'object' && 'stderr' in err) {
    const stderr = (err as { stderr: Buffer | string }).stderr;
    const text = Buffer.isBuffer(stderr) ? stderr.toString().trim() : String(stderr).trim();
    if (text) return text;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}
