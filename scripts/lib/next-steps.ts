import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where install.sh puts Nerve's service on Linux and on macOS. */
export const SYSTEMD_UNIT_PATH = '/etc/systemd/system/nerve.service';
export const LAUNCHD_PLIST_PATH = join(homedir(), 'Library', 'LaunchAgents', 'com.nerve.server.plist');

export interface NextStepsHost {
  /** Whether a file exists; tests pass their own. */
  exists?: (path: string) => boolean;
  /** Whether setup runs as root, which restarts a system unit without sudo. */
  isRoot?: boolean;
}

/**
 * The command that restarts the service install.sh set up, the same one the
 * installer and the docs print, or null when this machine has no such service.
 */
export function serviceRestartCommand(host: NextStepsHost = {}): string | null {
  const exists = host.exists ?? existsSync;
  const isRoot = host.isRoot ?? process.getuid?.() === 0;
  if (exists(SYSTEMD_UNIT_PATH)) return `${isRoot ? '' : 'sudo '}systemctl restart nerve.service`;
  if (exists(LAUNCHD_PLIST_PATH)) return 'launchctl kickstart -k gui/$(id -u)/com.nerve.server';
  return null;
}

/**
 * What standalone setup prints after it writes .env. On a machine where the
 * installer set Nerve up as a service, that service is already running with
 * the old .env, so the step is to restart it. A manual install
 * (`npm ci && npm run setup`) has not built anything yet, so the step is
 * `npm run prod`. The two-terminal dev setup needs `PORT=3081` on both
 * commands; CONTRIBUTING.md has it.
 */
export function printNextSteps(
  port: string,
  log: (line: string) => void = console.log,
  host: NextStepsHost = {},
): void {
  const restart = serviceRestartCommand(host);
  log('');
  log('  \x1b[1mNext steps:\x1b[0m');
  if (restart) {
    log('    Nerve runs as a service. Restart it to use the new settings:');
    log(`    \x1b[36m${restart}\x1b[0m`);
  } else {
    log(`    Production:    \x1b[36mnpm run prod\x1b[0m`);
  }
  log('');
  log(`  Open \x1b[36mhttp://localhost:${port}\x1b[0m in your browser.`);
  log('');
}
