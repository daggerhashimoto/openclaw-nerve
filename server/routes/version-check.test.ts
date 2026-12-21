/** Tests for the GET /api/version/check endpoint. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('GET /api/version/check', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.restoreAllMocks();
  });

  async function buildApp({ cgroup }: { cgroup?: string } = {}) {
    if (cgroup !== undefined) {
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs')>();
        const readFileSync = ((path: unknown, ...rest: unknown[]) =>
          path === '/proc/self/cgroup'
            ? cgroup
            : (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)) as typeof actual.readFileSync;
        return { ...actual, readFileSync, default: { ...actual, readFileSync } };
      });
    }

    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));

    vi.doMock('../lib/release-source.js', () => ({
      compareSemver: vi.fn(() => 1),
      resolveLatestVersion: vi.fn(async () => ({ version: '9.9.9', source: 'release' })),
    }));

    const mod = await import('./version-check.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  it('returns the resolved project directory for copy-paste update commands', async () => {
    const app = await buildApp();
    const res = await app.request('/api/version/check');

    expect(res.status).toBe(200);

    const json = await res.json() as {
      current: string;
      latest: string;
      updateAvailable: boolean;
      projectDir: string;
    };

    expect(json.latest).toBe('9.9.9');
    expect(json.updateAvailable).toBe(true);
    expect(json.projectDir).toBe(TEST_REPO_ROOT);
  });

  it('deduplicates concurrent /api/version/check requests while a check is in flight', async () => {
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));

    let resolveLatest!: (val: { version: string; source: 'release' }) => void;
    const resolveLatestVersion = vi.fn(
      () => new Promise<{ version: string; source: 'release' }>((resolve) => { resolveLatest = resolve; }),
    );
    vi.doMock('../lib/release-source.js', () => ({
      compareSemver: vi.fn(() => 1),
      resolveLatestVersion,
    }));

    const mod = await import('./version-check.js');
    const app = new Hono();
    app.route('/', mod.default);

    const p1 = app.request('/api/version/check');
    const p2 = app.request('/api/version/check');
    resolveLatest({ version: '9.9.9', source: 'release' });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(resolveLatestVersion).toHaveBeenCalledTimes(1);
  });

  it('negative-caches failed release lookups for 5 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));

    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));

    const resolveLatestVersion = vi.fn<() => Promise<{ version: string; source: 'release' } | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ version: '9.9.9', source: 'release' });

    vi.doMock('../lib/release-source.js', () => ({
      compareSemver: vi.fn(() => 1),
      resolveLatestVersion,
    }));

    try {
      const mod = await import('./version-check.js');
      const app = new Hono();
      app.route('/', mod.default);

      const first = await (await app.request('/api/version/check')).json() as { latest: string | null; error?: string };
      expect(first.latest).toBeNull();
      expect(first.error).toBe('Could not fetch release or semver tags');
      expect(resolveLatestVersion).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-12-20T12:02:00Z'));
      const cached = await (await app.request('/api/version/check')).json() as { latest: string | null; error?: string };
      expect(cached.latest).toBeNull();
      expect(resolveLatestVersion).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-12-20T12:05:01Z'));
      const recovered = await (await app.request('/api/version/check')).json() as { latest: string | null };
      expect(recovered.latest).toBe('9.9.9');
      expect(resolveLatestVersion).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('sudoRestartUnit', () => {
    it('names the system unit when Nerve runs under one as a user other than root', async () => {
      vi.spyOn(process, 'getuid').mockReturnValue(1000);
      const app = await buildApp({ cgroup: '0::/system.slice/nerve.service\n' });

      const json = await (await app.request('/api/version/check')).json() as { sudoRestartUnit: string | null };

      expect(json.sudoRestartUnit).toBe('nerve.service');
    });

    it('is null when Nerve runs as root, which restarts the unit without sudo', async () => {
      vi.spyOn(process, 'getuid').mockReturnValue(0);
      const app = await buildApp({ cgroup: '0::/system.slice/nerve.service\n' });

      const json = await (await app.request('/api/version/check')).json() as { sudoRestartUnit: string | null };

      expect(json.sudoRestartUnit).toBeNull();
    });
  });
});

describe('sudoRestartUnitFromCgroup', () => {
  it('reads the unit from a cgroup v2 or v1 system slice', async () => {
    const { sudoRestartUnitFromCgroup } = await import('./version-check.js');

    expect(sudoRestartUnitFromCgroup('0::/system.slice/nerve.service\n', 1000)).toBe('nerve.service');
    expect(sudoRestartUnitFromCgroup(
      '12:pids:/system.slice/nerve.service\n1:name=systemd:/system.slice/nerve.service\n',
      1000,
    )).toBe('nerve.service');
  });

  it('is null for a user unit, a login session, a container, root and non-Linux hosts', async () => {
    const { sudoRestartUnitFromCgroup } = await import('./version-check.js');

    expect(sudoRestartUnitFromCgroup(
      '0::/user.slice/user-1000.slice/user@1000.service/app.slice/nerve.service\n',
      1000,
    )).toBeNull();
    expect(sudoRestartUnitFromCgroup('0::/user.slice/user-1000.slice/session-3.scope\n', 1000)).toBeNull();
    expect(sudoRestartUnitFromCgroup('0::/\n', 1000)).toBeNull();
    expect(sudoRestartUnitFromCgroup('0::/system.slice/nerve.service\n', 0)).toBeNull();
    expect(sudoRestartUnitFromCgroup('', 501)).toBeNull();
    expect(sudoRestartUnitFromCgroup('0::/system.slice/nerve.service\n', undefined)).toBeNull();
  });
});
