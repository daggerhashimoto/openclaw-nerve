import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ execSync: vi.fn() }));

vi.mock('node:child_process', () => ({ execSync: mocks.execSync }));

const { detectServiceManager } = await import('./service-manager.js');

const LIST_SYSTEM = 'systemctl list-units --type=service --all --no-legend';
const LIST_USER = 'systemctl --user list-units --type=service --all --no-legend';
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
      const manager = detectServiceManager();

      await manager?.restart();

      expect(commandsRun().at(-1)).toBe('sudo -n systemctl restart nerve.service');
    });

    it('needs no manual restart when sudo runs the restart without a password', () => {
      fakeSystemd('system', { sudo: true });

      expect(detectServiceManager()?.manualRestartCommand()).toBeNull();
      expect(commandsRun()).toContain(SUDO_CHECK);
    });

    it('hands out the sudo restart command when sudo would ask for a password', () => {
      fakeSystemd('system', { sudo: false });

      expect(detectServiceManager()?.manualRestartCommand()).toBe('sudo systemctl restart nerve.service');
    });
  });

  describe('as root', () => {
    beforeEach(() => {
      vi.spyOn(process, 'getuid').mockReturnValue(0);
    });

    it('restarts a system unit with plain systemctl and never asks sudo', async () => {
      fakeSystemd('system');
      const manager = detectServiceManager();

      expect(manager?.manualRestartCommand()).toBeNull();
      await manager?.restart();

      expect(commandsRun().at(-1)).toBe('systemctl restart nerve.service');
      expect(commandsRun().some((cmd) => cmd.startsWith('sudo'))).toBe(false);
    });
  });

  it('restarts a user unit with systemctl --user and never asks sudo', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    fakeSystemd('user');
    const manager = detectServiceManager();

    expect(manager?.manualRestartCommand()).toBeNull();
    await manager?.restart();

    expect(commandsRun().at(-1)).toBe('systemctl --user restart nerve.service');
    expect(commandsRun().some((cmd) => cmd.startsWith('sudo'))).toBe(false);
  });
});
