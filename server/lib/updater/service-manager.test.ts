import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ execSync: vi.fn() }));

vi.mock('node:child_process', () => ({ execSync: mocks.execSync }));

const { detectServiceManager } = await import('./service-manager.js');

const INSTALL_DIR = '/Users/me/nerve';
const LIST_SYSTEM = 'systemctl list-units --type=service --all --no-legend --plain';
const LIST_USER = 'systemctl --user list-units --type=service --all --no-legend --plain';
const SUDO_CHECK = 'sudo -n -l systemctl restart nerve.service';

/** Answers the systemctl commands the detection runs, with nerve.service in one scope. */
function fakeSystemd(scope: 'system' | 'user', { sudo = false } = {}) {
  mocks.execSync.mockImplementation((cmd: string) => {
    if (cmd === 'systemctl --version') return Buffer.from('systemd 255\n');
    if (cmd === LIST_SYSTEM) {
      return Buffer.from(scope === 'system' ? '  nerve.service loaded active running Nerve\n' : '');
    }
    if (cmd === LIST_USER) {
      return Buffer.from(scope === 'user' ? '  nerve.service loaded active running Nerve\n' : '');
    }
    if (cmd === SUDO_CHECK) {
      if (sudo) return Buffer.from('/usr/bin/systemctl restart nerve.service\n');
      throw new Error('sudo: a password is required');
    }
    return Buffer.from('');
  });
}

function commandsRun(): string[] {
  return mocks.execSync.mock.calls.map((call) => String(call[0]));
}

describe('systemd service manager', () => {
  beforeEach(() => {
    mocks.execSync.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('a system unit run by a user other than root', () => {
    beforeEach(() => {
      vi.spyOn(process, 'getuid').mockReturnValue(1000);
    });

    it('restarts through sudo -n, so it never waits on a password prompt', async () => {
      fakeSystemd('system', { sudo: true });
      const manager = detectServiceManager(INSTALL_DIR);

      await manager?.restart();

      expect(commandsRun().at(-1)).toBe('sudo -n systemctl restart nerve.service');
    });

    it('needs no manual restart when sudo runs the restart without a password', () => {
      fakeSystemd('system', { sudo: true });

      expect(detectServiceManager(INSTALL_DIR)?.manualRestartCommand()).toBeNull();
      expect(commandsRun()).toContain(SUDO_CHECK);
    });

    it('hands out the sudo restart command when sudo would ask for a password', () => {
      fakeSystemd('system', { sudo: false });

      expect(detectServiceManager(INSTALL_DIR)?.manualRestartCommand()).toBe('sudo systemctl restart nerve.service');
    });
  });

  describe('as root', () => {
    beforeEach(() => {
      vi.spyOn(process, 'getuid').mockReturnValue(0);
    });

    it('restarts a system unit with plain systemctl and never asks sudo', async () => {
      fakeSystemd('system');
      const manager = detectServiceManager(INSTALL_DIR);

      expect(manager?.manualRestartCommand()).toBeNull();
      await manager?.restart();

      expect(commandsRun().at(-1)).toBe('systemctl restart nerve.service');
      expect(commandsRun().some((cmd) => cmd.startsWith('sudo'))).toBe(false);
    });
  });

  it('restarts a user unit with systemctl --user and never asks sudo', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    fakeSystemd('user');
    const manager = detectServiceManager(INSTALL_DIR);

    expect(manager?.manualRestartCommand()).toBeNull();
    await manager?.restart();

    expect(commandsRun().at(-1)).toBe('systemctl --user restart nerve.service');
    expect(commandsRun().some((cmd) => cmd.startsWith('sudo'))).toBe(false);
  });

  it.each([
    ['', 'nerve-hermes-sidecar.service', null],
    ['nerve-hermes-sidecar.service', 'nerve.service', 'nerve.service'],
    ['', 'nerve-hermes-sidecar.service\nnerve-staging.service', 'nerve-staging.service'],
  ])('ignores the sidecar in system (%s) and user (%s) listings', (system, user, expected) => {
    mocks.execSync.mockImplementation((cmd: string) => {
      if (cmd === LIST_SYSTEM) return Buffer.from(system);
      if (cmd === LIST_USER) return Buffer.from(user);
      if (cmd.endsWith('WorkingDirectory --value nerve-hermes-sidecar.service')) return Buffer.from(INSTALL_DIR);
      return Buffer.from('');
    });

    const manager = detectServiceManager(INSTALL_DIR);
    if (expected) expect(manager?.logsCommand(10)).toBe(`journalctl --user -u ${expected} -n 10 --no-pager`);
    else expect(manager).toBeNull();
    expect(commandsRun().some((cmd) => cmd.includes('nerve-hermes-sidecar'))).toBe(false);
  });

  it('ignores unrelated units whose description mentions nerve', () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    mocks.execSync.mockImplementation((cmd: string) => {
      if (cmd === 'systemctl --version') return Buffer.from('systemd 255\n');
      if (cmd === LIST_SYSTEM) {
        return Buffer.from(
          'backup.service loaded active running Nightly backup for Nerve\n' +
          'nerve.service loaded failed failed Nerve - OpenClaw Web UI\n',
        );
      }
      return Buffer.from('');
    });

    const manager = detectServiceManager(INSTALL_DIR);

    expect(manager?.logsCommand(50)).toBe('journalctl -u nerve.service -n 50 --no-pager');
  });

  it('prefers exact nerve.service over other matching unit names when WorkingDirectory does not match', () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    mocks.execSync.mockImplementation((cmd: string) => {
      if (cmd === 'systemctl --version') return Buffer.from('systemd 255\n');
      if (cmd === LIST_SYSTEM) {
        return Buffer.from(
          'nerve-helper.service loaded active running Helper\n' +
          'nerve.service loaded active running Nerve\n',
        );
      }
      return Buffer.from('');
    });

    const manager = detectServiceManager(INSTALL_DIR);

    expect(manager?.logsCommand(50)).toBe('journalctl -u nerve.service -n 50 --no-pager');
  });

  it('tie-breaks multiple nerve units by matching WorkingDirectory to cwd', () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    mocks.execSync.mockImplementation((cmd: string) => {
      if (cmd === 'systemctl --version') return Buffer.from('systemd 255\n');
      if (cmd === LIST_SYSTEM) {
        return Buffer.from(
          'nerve.service loaded active running Nerve prod\n' +
          'nerve-staging.service loaded active running Nerve staging\n',
        );
      }
      if (cmd === 'systemctl show -p WorkingDirectory --value nerve.service') {
        return Buffer.from('/srv/nerve-prod\n');
      }
      if (cmd === 'systemctl show -p WorkingDirectory --value nerve-staging.service') {
        return Buffer.from('/srv/nerve-staging\n');
      }
      return Buffer.from('');
    });

    const manager = detectServiceManager('/srv/nerve-staging');

    expect(manager?.logsCommand(50)).toBe('journalctl -u nerve-staging.service -n 50 --no-pager');
  });
});

describe('systemd logs', () => {
  beforeEach(() => {
    mocks.execSync.mockReset();
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('are the journal of the unit, with --user for a user unit', () => {
    fakeSystemd('system');
    expect(detectServiceManager(INSTALL_DIR)?.logsCommand(50)).toBe('journalctl -u nerve.service -n 50 --no-pager');

    fakeSystemd('user');
    expect(detectServiceManager(INSTALL_DIR)?.logsCommand(50)).toBe('journalctl --user -u nerve.service -n 50 --no-pager');
  });
});

describe('launchd service manager', () => {
  const LOG_TAIL = "tail -n 20 '/Users/me/nerve/nerve.log'";

  function fakeLaunchd() {
    mocks.execSync.mockImplementation((cmd: string) => {
      if (cmd === 'systemctl --version') throw new Error('systemctl: command not found');
      if (cmd === 'launchctl list') return Buffer.from('PID\tStatus\tLabel\n4242\t0\tcom.nerve.server\n');
      if (cmd === LOG_TAIL) return Buffer.from('Nerve started on :3080\n');
      return Buffer.from('');
    });
  }

  beforeEach(() => {
    mocks.execSync.mockReset();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not mistake a Hermes sidecar label for Nerve', () => {
    mocks.execSync.mockImplementation((cmd: string) => {
      if (cmd === 'launchctl list') return Buffer.from('1234\t0\tcom.nerve.hermes-sidecar\n');
      throw new Error('no systemd');
    });
    expect(detectServiceManager(INSTALL_DIR)).toBeNull();
  });

  it('reads the log the installer sends Nerve output to, not the unified log', async () => {
    fakeLaunchd();
    const manager = detectServiceManager(INSTALL_DIR);

    expect(manager?.name).toBe('launchd');
    await expect(manager?.getLogs(20)).resolves.toBe('Nerve started on :3080\n');
    expect(commandsRun().some((cmd) => cmd.includes('log show'))).toBe(false);
  });

  it('is not detected off macOS, so the platform mock above is what makes it appear', () => {
    fakeLaunchd();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');

    expect(detectServiceManager(INSTALL_DIR)).toBeNull();
  });

  it('hints at tailing nerve.log in the install directory', () => {
    fakeLaunchd();

    expect(detectServiceManager(INSTALL_DIR)?.logsCommand(50)).toBe("tail -n 50 '/Users/me/nerve/nerve.log'");
  });

  it('quotes an install directory that holds a space or a quote', () => {
    fakeLaunchd();

    expect(detectServiceManager("/Users/me/it's nerve")?.logsCommand(50)).toBe(
      "tail -n 50 '/Users/me/it'\\''s nerve/nerve.log'",
    );
  });
});
