import { describe, expect, it } from 'vitest';
import { LAUNCHD_PLIST_PATH, printNextSteps, SYSTEMD_UNIT_PATH, type NextStepsHost } from './next-steps.js';

const NO_SERVICE: NextStepsHost = { exists: () => false, isRoot: false };

/** The printed lines without their colour codes. */
function printed(port: string, host: NextStepsHost = NO_SERVICE): string {
  const lines: string[] = [];
  printNextSteps(port, (line) => lines.push(line), host);
  // eslint-disable-next-line no-control-regex
  return lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

describe('the next steps standalone setup prints', () => {
  it('start Nerve with npm run prod and open the configured port', () => {
    const text = printed('3090');

    expect(text).toContain('npm run prod');
    expect(text).toContain('http://localhost:3090');
  });

  it('leave out the dev commands, which cannot start the backend as one line', () => {
    // `npm run dev` is Vite and never exits, so `&& npm run dev:server` never runs.
    expect(printed('3080')).not.toMatch(/npm run dev/);
  });

  describe('when the installer set Nerve up as a service', () => {
    it('restart the systemd service with sudo instead of starting a second Nerve', () => {
      const text = printed('3080', { exists: (path) => path === SYSTEMD_UNIT_PATH, isRoot: false });

      expect(text).toContain('sudo systemctl restart nerve.service');
      expect(text).not.toContain('npm run prod');
    });

    it('restart the systemd service without sudo when setup runs as root', () => {
      const text = printed('3080', { exists: (path) => path === SYSTEMD_UNIT_PATH, isRoot: true });

      expect(text).toContain('systemctl restart nerve.service');
      expect(text).not.toContain('sudo');
    });

    it('restart the launchd service on a Mac', () => {
      const text = printed('3080', { exists: (path) => path === LAUNCHD_PLIST_PATH, isRoot: false });

      expect(text).toContain('launchctl kickstart -k gui/$(id -u)/com.nerve.server');
      expect(text).not.toContain('npm run prod');
    });
  });
});
