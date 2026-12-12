import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Reporter, ServiceManager } from './types.js';

const mocks = vi.hoisted(() => ({
  refreshBundledSkills: vi.fn(),
  rollback: vi.fn(),
  detectServiceManager: vi.fn(),
  checkHealth: vi.fn(),
  writeFileSync: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const overrides = { writeFileSync: mocks.writeFileSync, mkdirSync: vi.fn() };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});
vi.mock('./lock.js', () => ({ acquireLock: vi.fn(), releaseLock: vi.fn() }));
vi.mock('./preflight.js', () => ({
  runPreflight: vi.fn(() => ({ gitVersion: '2.0.0', nodeVersion: '22.0.0', npmVersion: '10.0.0' })),
}));
vi.mock('./release-resolver.js', () => ({
  resolveVersion: vi.fn(async () => ({
    current: '1.0.0',
    version: '1.1.0',
    tag: 'v1.1.0',
    source: 'release',
    isUpToDate: false,
  })),
}));
vi.mock('./snapshot.js', () => ({
  createSnapshot: vi.fn(() => ({ ref: 'abcdef1234567890', version: '1.0.0' })),
  publishSnapshot: vi.fn(),
  reconcileCheckout: vi.fn(() => false),
}));
vi.mock('./installer.js', () => ({
  requireCleanCheckout: vi.fn(),
  gitFetchTags: vi.fn(),
  gitCheckoutTag: vi.fn(),
  checkoutRevision: vi.fn(() => 'abcdef1234567890'),
  gitCheckoutLocal: vi.fn(),
  buildProject: vi.fn(),
  refreshBundledSkills: mocks.refreshBundledSkills,
}));
vi.mock('./service-manager.js', () => ({ detectServiceManager: mocks.detectServiceManager }));
vi.mock('./health.js', () => ({
  checkHealth: mocks.checkHealth,
  resolveHealthCheckBaseUrl: vi.fn(() => 'http://127.0.0.1:3080'),
}));
vi.mock('./rollback.js', () => ({ rollback: mocks.rollback }));

const { orchestrate } = await import('./orchestrator.js');
const { EXIT_CODES, UpdateError } = await import('./types.js');
const { createSnapshot, publishSnapshot } = await import('./snapshot.js');
const { resolveVersion } = await import('./release-resolver.js');
const { checkoutRevision, requireCleanCheckout, gitFetchTags, gitCheckoutTag, gitCheckoutLocal, buildProject } = await import('./installer.js');

function makeReporter(): Reporter {
  return {
    stage: vi.fn(),
    ok: vi.fn(),
    warn: vi.fn(),
    fail: vi.fn(),
    info: vi.fn(),
    dry: vi.fn(),
    verbose: vi.fn(),
    hint: vi.fn(),
    cmd: vi.fn(),
    confirm: vi.fn(async () => true),
    done: vi.fn(),
    summary: vi.fn(),
  };
}

function makeServiceManager(overrides: Partial<ServiceManager> = {}): ServiceManager {
  return {
    name: 'systemd',
    detect: () => true,
    restart: vi.fn(async () => {}),
    isActive: vi.fn(async () => true),
    getLogs: vi.fn(async () => ''),
    logsCommand: (lines: number) => `journalctl -u nerve.service -n ${lines} --no-pager`,
    manualRestartCommand: () => null,
    ...overrides,
  };
}

const options = {
  yes: true,
  dryRun: false,
  verbose: false,
  rollback: false,
  noRestart: false,
  cwd: '/tmp/nerve-test',
};

describe('orchestrate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.detectServiceManager.mockReturnValue(null);
    vi.mocked(resolveVersion).mockReset(); // drops a once-value a failed test left unused
    mocks.refreshBundledSkills.mockReturnValue({ ok: true });
    mocks.rollback.mockResolvedValue({ success: true, snapshot: { version: '1.0.0' } });
    mocks.checkHealth.mockResolvedValue({ healthy: true, versionMatch: true, reportedVersion: '1.1.0' });
  });

  it.each([true, false])('refuses local edits before changing anything (rollback=%s)', async rollback => {
    vi.mocked(requireCleanCheckout).mockImplementationOnce(() => { throw new UpdateError('edits', 'preflight', 10); });
    expect(await orchestrate({ ...options, rollback }, makeReporter())).toBe(EXIT_CODES.PREFLIGHT);
    expect(createSnapshot).not.toHaveBeenCalled();
    expect(gitCheckoutTag).not.toHaveBeenCalled();
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it('does not replace the recovery point or roll back after a failed fetch', async () => {
    vi.mocked(gitFetchTags).mockImplementationOnce(() => { throw new UpdateError('offline', 'update', 40); });
    expect(await orchestrate(options, makeReporter())).toBe(EXIT_CODES.BUILD);
    expect(createSnapshot).not.toHaveBeenCalled();
    expect(gitCheckoutTag).not.toHaveBeenCalled();
    expect(buildProject).not.toHaveBeenCalled();
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it('keeps the prior recovery point when git refuses checkout', async () => {
    vi.mocked(gitCheckoutTag).mockImplementationOnce(() => { throw new UpdateError('checkout refused', 'update', 40); });
    expect(await orchestrate(options, makeReporter())).toBe(EXIT_CODES.BUILD);
    expect(createSnapshot).toHaveBeenCalledOnce();
    expect(publishSnapshot).not.toHaveBeenCalled();
    expect(buildProject).not.toHaveBeenCalled();
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it('returns to the captured revision if the recovery point cannot be published', async () => {
    vi.mocked(publishSnapshot).mockImplementationOnce(() => { throw new Error('disk full'); });
    const reporter = makeReporter();
    expect(await orchestrate(options, reporter)).toBe(EXIT_CODES.BUILD);
    expect(reporter.fail).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(gitCheckoutLocal).toHaveBeenCalledWith(options.cwd, 'abcdef1234567890');
    expect(buildProject).not.toHaveBeenCalled();
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it('reports both failures when the checkout cannot be restored', async () => {
    vi.mocked(publishSnapshot).mockImplementationOnce(() => { throw new Error('disk full'); });
    vi.mocked(gitCheckoutLocal).mockImplementationOnce(() => { throw new Error('refused checkout'); });
    const reporter = makeReporter();
    expect(await orchestrate(options, reporter)).toBe(EXIT_CODES.ROLLBACK);
    expect(reporter.fail).toHaveBeenCalledWith(expect.stringMatching(/disk full.*abcdef1234567890.*refused checkout/));
    expect(buildProject).not.toHaveBeenCalled();
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it('restores the captured checkout when a hook fails after HEAD moves', async () => {
    vi.mocked(gitCheckoutTag).mockImplementationOnce(() => { throw new UpdateError('hook failed', 'update', 40); });
    vi.mocked(checkoutRevision).mockReturnValueOnce('fedcba9876543210');
    expect(await orchestrate(options, makeReporter())).toBe(EXIT_CODES.BUILD);
    expect(gitCheckoutLocal).toHaveBeenCalledWith(options.cwd, 'abcdef1234567890');
    expect(publishSnapshot).not.toHaveBeenCalled();
    expect(buildProject).not.toHaveBeenCalled();
  });

  it('rejects a rollback preview before touching the checkout or service', async () => {
    expect(await orchestrate({ ...options, rollback: true, dryRun: true }, makeReporter())).toBe(EXIT_CODES.PREFLIGHT);
    expect(mocks.rollback).not.toHaveBeenCalled();
    expect(mocks.detectServiceManager).not.toHaveBeenCalled();
    expect(buildProject).not.toHaveBeenCalled();
  });

  it('still rolls back a checked-out version whose build failed', async () => {
    vi.mocked(buildProject).mockImplementationOnce(() => { throw new UpdateError('build failed', 'build', 40); });
    expect(await orchestrate(options, makeReporter())).toBe(EXIT_CODES.BUILD);
    expect(gitCheckoutTag).toHaveBeenCalledWith(options.cwd, 'v1.1.0');
    expect(mocks.rollback).toHaveBeenCalledOnce();
  });

  it('rolls back and exits with the restart code when the restart command throws', async () => {
    const serviceManager = makeServiceManager({
      restart: vi.fn(async () => {
        throw new Error('Command failed: systemctl restart nerve');
      }),
    });
    mocks.detectServiceManager.mockReturnValue(serviceManager);

    const code = await orchestrate(options, makeReporter());

    expect(mocks.rollback).toHaveBeenCalledTimes(1);
    expect(code).toBe(EXIT_CODES.RESTART);
  });

  it('hints at the log command of the service manager that failed to restart', async () => {
    const serviceManager = makeServiceManager({
      name: 'launchd',
      restart: vi.fn(async () => {
        throw new Error('launchctl failed');
      }),
      logsCommand: (lines: number) => `tail -n ${lines} '/tmp/nerve-test/nerve.log'`,
    });
    mocks.detectServiceManager.mockReturnValue(serviceManager);
    const reporter = makeReporter();

    await orchestrate(options, reporter);

    expect(reporter.hint).toHaveBeenCalledWith('Check service logs:');
    expect(reporter.cmd).toHaveBeenCalledWith("tail -n 50 '/tmp/nerve-test/nerve.log'");
  });

  it('looks for the service manager from the install directory', async () => {
    await orchestrate(options, makeReporter());

    expect(mocks.detectServiceManager).toHaveBeenCalledWith(options.cwd);
  });

  it('rolls back when the service is not active after a restart', async () => {
    const serviceManager = makeServiceManager({ isActive: vi.fn(async () => false) });
    mocks.detectServiceManager.mockReturnValue(serviceManager);
    vi.useFakeTimers();
    try {
      const pending = orchestrate(options, makeReporter());
      await vi.runAllTimersAsync();
      const code = await pending;

      expect(mocks.rollback).toHaveBeenCalledTimes(1);
      expect(code).toBe(EXIT_CODES.RESTART);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the rollback code when the rollback itself fails', async () => {
    const serviceManager = makeServiceManager({
      restart: vi.fn(async () => {
        throw new Error('Command failed');
      }),
    });
    mocks.detectServiceManager.mockReturnValue(serviceManager);
    mocks.rollback.mockResolvedValue({ success: false, error: 'checkout failed' });

    const code = await orchestrate(options, makeReporter());

    expect(code).toBe(EXIT_CODES.ROLLBACK);
  });

  describe('a service that only restarts with a password', () => {
    const passwordService = () =>
      makeServiceManager({ manualRestartCommand: () => 'sudo systemctl restart nerve.service' });

    it('stops an update with exit 10 before the snapshot, with the command that works', async () => {
      mocks.detectServiceManager.mockReturnValue(passwordService());
      const reporter = makeReporter();

      const code = await orchestrate(options, reporter);

      expect(code).toBe(EXIT_CODES.PREFLIGHT);
      expect(resolveVersion).toHaveBeenCalledTimes(1);
      expect(createSnapshot).not.toHaveBeenCalled();
      expect(gitCheckoutTag).not.toHaveBeenCalled();
      expect(buildProject).not.toHaveBeenCalled();
      expect(mocks.rollback).not.toHaveBeenCalled();
      expect(reporter.fail).toHaveBeenCalledWith(
        expect.stringContaining('npm run update -- --yes --no-restart && sudo systemctl restart nerve.service'),
      );
    });

    it('keeps a pinned version in that command', async () => {
      mocks.detectServiceManager.mockReturnValue(passwordService());
      const reporter = makeReporter();

      await orchestrate({ ...options, version: 'v1.1.0' }, reporter);

      expect(reporter.fail).toHaveBeenCalledWith(
        expect.stringContaining('npm run update -- --version v1.1.0 --yes --no-restart && sudo systemctl restart nerve.service'),
      );
    });

    it('still reports an install that is already up to date as usual', async () => {
      mocks.detectServiceManager.mockReturnValue(passwordService());
      vi.mocked(resolveVersion).mockResolvedValueOnce({
        current: '1.1.0',
        version: '1.1.0',
        tag: 'v1.1.0',
        source: 'release',
        isUpToDate: true,
      });
      const reporter = makeReporter();

      const code = await orchestrate(options, reporter);

      expect(code).toBe(EXIT_CODES.UP_TO_DATE);
      expect(reporter.ok).toHaveBeenCalledWith('Already up to date (v1.1.0)');
      expect(reporter.fail).not.toHaveBeenCalled();
    });

    it('only warns, with the same fix, in a dry run', async () => {
      mocks.detectServiceManager.mockReturnValue(passwordService());
      const reporter = makeReporter();

      const code = await orchestrate({ ...options, dryRun: true }, reporter);

      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(reporter.warn).toHaveBeenCalledWith(
        expect.stringContaining('npm run update -- --yes --no-restart && sudo systemctl restart nerve.service'),
      );
      expect(reporter.fail).not.toHaveBeenCalled();
      expect(reporter.dry).toHaveBeenCalledWith('Would snapshot current state');
      expect(createSnapshot).not.toHaveBeenCalled();
    });

    it('updates with --no-restart, which leaves the restart to the operator', async () => {
      mocks.detectServiceManager.mockReturnValue(passwordService());

      const code = await orchestrate({ ...options, noRestart: true }, makeReporter());

      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(buildProject).toHaveBeenCalledTimes(1);
    });
  });

  describe('bundled agent skills', () => {
    it('refreshes them after a healthy restart, as the last stage', async () => {
      mocks.detectServiceManager.mockReturnValue(makeServiceManager());
      vi.useFakeTimers();
      try {
        const reporter = makeReporter();
        const pending = orchestrate(options, reporter);
        await vi.runAllTimersAsync();
        const code = await pending;

        expect(code).toBe(EXIT_CODES.SUCCESS);
        expect(mocks.refreshBundledSkills).toHaveBeenCalledWith(options.cwd);
        expect(reporter.ok).toHaveBeenCalledWith('Bundled agent skills refreshed');
        const stages = vi.mocked(reporter.stage).mock.calls;
        expect(stages.at(-1)?.slice(0, 1)).toEqual(['Agent skills']);
        // Every stage counts toward the same total, the skills stage included.
        expect(new Set(stages.map((call) => call[2])).size).toBe(1);
        expect(stages.at(-1)?.[1]).toBe(stages.at(-1)?.[2]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('only warns, and still succeeds, when they cannot be refreshed', async () => {
      mocks.detectServiceManager.mockReturnValue(makeServiceManager());
      mocks.refreshBundledSkills.mockReturnValue({ ok: false, error: 'tsx: not found' });
      vi.useFakeTimers();
      try {
        const reporter = makeReporter();
        const pending = orchestrate(options, reporter);
        await vi.runAllTimersAsync();
        const code = await pending;

        expect(code).toBe(EXIT_CODES.SUCCESS);
        expect(mocks.rollback).not.toHaveBeenCalled();
        expect(reporter.warn).toHaveBeenCalledWith(expect.stringContaining('tsx: not found'));
        expect(reporter.cmd).toHaveBeenCalledWith('npm run skills:install');
      } finally {
        vi.useRealTimers();
      }
    });

    it('leaves them alone when the update is rolled back', async () => {
      mocks.detectServiceManager.mockReturnValue(
        makeServiceManager({ restart: vi.fn(async () => { throw new Error('boom'); }) }),
      );

      await orchestrate(options, makeReporter());

      expect(mocks.rollback).toHaveBeenCalledTimes(1);
      expect(mocks.refreshBundledSkills).not.toHaveBeenCalled();
    });

    it('is named in a dry run and not run', async () => {
      const reporter = makeReporter();
      const code = await orchestrate({ ...options, dryRun: true }, reporter);

      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(reporter.dry).toHaveBeenCalledWith('Would refresh the bundled agent skills');
      expect(mocks.refreshBundledSkills).not.toHaveBeenCalled();
    });
  });

  describe('manual --rollback', () => {
    it('honors --no-restart and passes null serviceManager to rollback', async () => {
      const serviceManager = makeServiceManager({
        manualRestartCommand: () => 'sudo systemctl restart nerve.service',
      });
      mocks.detectServiceManager.mockReturnValue(serviceManager);
      const reporter = makeReporter();

      const code = await orchestrate({ ...options, rollback: true, noRestart: true }, reporter);

      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(mocks.detectServiceManager).not.toHaveBeenCalled();
      expect(mocks.rollback).toHaveBeenCalledWith(options.cwd, null, reporter);
    });

    it('runs manualRestartCommand preflight before rolling back and exits 10 when sudo needs a password', async () => {
      const serviceManager = makeServiceManager({
        manualRestartCommand: () => 'sudo systemctl restart nerve.service',
      });
      mocks.detectServiceManager.mockReturnValue(serviceManager);
      const reporter = makeReporter();

      const code = await orchestrate({ ...options, rollback: true, noRestart: false }, reporter);

      expect(code).toBe(EXIT_CODES.PREFLIGHT);
      expect(mocks.rollback).not.toHaveBeenCalled();
      expect(reporter.fail).toHaveBeenCalledWith(
        expect.stringContaining('npm run update -- --rollback --no-restart && sudo systemctl restart nerve.service'),
      );
    });

    it('passes the detected serviceManager when restart can run unattended', async () => {
      const serviceManager = makeServiceManager();
      mocks.detectServiceManager.mockReturnValue(serviceManager);
      const reporter = makeReporter();

      const code = await orchestrate({ ...options, rollback: true, noRestart: false }, reporter);

      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(mocks.rollback).toHaveBeenCalledWith(options.cwd, serviceManager, reporter);
    });
  });
});
