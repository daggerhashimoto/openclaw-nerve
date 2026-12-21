/**
 * GET /api/version/check — Check if a newer version is available.
 *
 * Uses latest published GitHub release first, then latest semver tag fallback.
 */

import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import { compareSemver, resolveLatestVersion } from '../lib/release-source.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf-8')) as {
  version: string;
};

interface VersionCache {
  latest: string | null;
  source: 'release' | 'tag' | null;
  checkedAt: number;
  ttlMs: number;
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const FAILURE_CACHE_TTL_MS = 5 * 60 * 1000;
let cache: VersionCache | null = null;
let inFlightCheck: Promise<{ version: string; source: 'release' | 'tag' } | null> | null = null;
const projectDir = resolve(__dirname, '../..');

/**
 * The systemd system unit Nerve runs under, read from its cgroup, when it runs
 * as a user other than root. Only root restarts a system unit, so the Update
 * dialog then hands out a command that restarts it with sudo.
 */
export function sudoRestartUnitFromCgroup(cgroup: string, uid: number | undefined): string | null {
  if (uid === undefined || uid === 0) return null;
  const match = /^[^:\n]*:[^:\n]*:\/system\.slice\/(?:[^\n]*\/)?([^/\n]+\.service)$/m.exec(cgroup);
  return match?.[1] ?? null;
}

function readSudoRestartUnit(): string | null {
  try {
    return sudoRestartUnitFromCgroup(readFileSync('/proc/self/cgroup', 'utf-8'), process.getuid?.());
  } catch {
    return null;
  }
}

const sudoRestartUnit = readSudoRestartUnit();

const app = new Hono();

app.get('/api/version/check', rateLimitGeneral, async (c) => {
  const now = Date.now();

  // Serve from cache if fresh (including negative-cached failures).
  if (cache && now - cache.checkedAt < cache.ttlMs) {
    if (cache.latest === null) {
      return c.json({
        current: pkg.version,
        latest: null,
        source: null,
        updateAvailable: false,
        error: 'Could not fetch release or semver tags',
        projectDir,
        sudoRestartUnit,
      });
    }
    return c.json({
      current: pkg.version,
      latest: cache.latest,
      source: cache.source,
      updateAvailable: compareSemver(cache.latest, pkg.version) > 0,
      projectDir,
      sudoRestartUnit,
    });
  }

  if (!inFlightCheck) {
    inFlightCheck = resolveLatestVersion(projectDir).finally(() => {
      inFlightCheck = null;
    });
  }
  const latest = await inFlightCheck;
  if (!latest) {
    cache = {
      latest: null,
      source: null,
      checkedAt: Date.now(),
      ttlMs: FAILURE_CACHE_TTL_MS,
    };
    return c.json({
      current: pkg.version,
      latest: null,
      source: null,
      updateAvailable: false,
      error: 'Could not fetch release or semver tags',
      projectDir,
      sudoRestartUnit,
    });
  }

  cache = {
    latest: latest.version,
    source: latest.source,
    checkedAt: Date.now(),
    ttlMs: CACHE_TTL_MS,
  };

  return c.json({
    current: pkg.version,
    latest: latest.version,
    source: latest.source,
    updateAvailable: compareSemver(latest.version, pkg.version) > 0,
    projectDir,
    sudoRestartUnit,
  });
});

export default app;
