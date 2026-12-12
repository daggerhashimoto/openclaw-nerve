/**
 * Service management — detect and control systemd / launchd services.
 * Detection order: systemd first, then launchd.
 */

import { execSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import type { ServiceManager } from './types.js';

// The Hermes sidecar can share Nerve's working directory, but restarting it won't update Nerve.
function isNerveService(name: string): boolean {
  return /nerve/i.test(name) && !/hermes[-_.]sidecar/i.test(name);
}

// ── Systemd adapter ──────────────────────────────────────────────────

class SystemdManager implements ServiceManager {
  readonly name = 'systemd';
  private unit = '';
  private isUserUnit = false;
  private readonly cwd: string;

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  detect(): boolean {
    try {
      execSync('systemctl --version', { stdio: 'pipe' });
    } catch {
      return false;
    }

    // Search system units first, then user units
    const systemUnit = this.findUnit(false);
    if (systemUnit) {
      this.unit = systemUnit;
      this.isUserUnit = false;
      return true;
    }

    const userUnit = this.findUnit(true);
    if (userUnit) {
      this.unit = userUnit;
      this.isUserUnit = true;
      return true;
    }

    return false;
  }

  async restart(): Promise<void> {
    const flag = this.isUserUnit ? '--user ' : '';
    // -n: fail instead of waiting on a password prompt nobody can answer.
    const sudo = this.needsSudo() ? 'sudo -n ' : '';
    execSync(`${sudo}systemctl ${flag}restart ${this.unit}`, { stdio: 'pipe' });
  }

  manualRestartCommand(): string | null {
    if (!this.needsSudo()) return null;
    try {
      // With a command, -l only asks sudo whether it would run it.
      execSync(`sudo -n -l systemctl restart ${this.unit}`, { stdio: 'pipe' });
      return null;
    } catch {
      return `sudo systemctl restart ${this.unit}`;
    }
  }

  /** Only root may restart a system unit, so anyone else goes through sudo. */
  private needsSudo(): boolean {
    return !this.isUserUnit && process.getuid?.() !== 0;
  }

  async isActive(): Promise<boolean> {
    try {
      const flag = this.isUserUnit ? '--user ' : '';
      const result = execSync(`systemctl ${flag}is-active ${this.unit}`.trim(), {
        stdio: 'pipe',
      })
        .toString()
        .trim();
      return result === 'active';
    } catch {
      return false;
    }
  }

  logsCommand(lines: number): string {
    const flag = this.isUserUnit ? '--user ' : '';
    return `journalctl ${flag}-u ${this.unit} -n ${lines} --no-pager`;
  }

  async getLogs(lines: number): Promise<string> {
    try {
      return execSync(this.logsCommand(lines), { stdio: 'pipe' }).toString();
    } catch {
      return '';
    }
  }

  private findUnit(user: boolean): string | null {
    try {
      const flag = user ? '--user ' : '';
      const output = execSync(
        `systemctl ${flag}list-units --type=service --all --no-legend --plain`.trim(),
        { stdio: 'pipe' },
      ).toString();

      const candidates: string[] = [];
      for (const line of output.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const unit = trimmed.split(/\s+/)[0];
        if (unit && isNerveService(unit)) {
          candidates.push(unit);
        }
      }

      if (candidates.length === 0) return null;
      if (candidates.length === 1) return candidates[0];

      const normalizedCwd = resolve(this.cwd);
      const matchingCwd = candidates.filter((unit) => {
        const workDir = this.getUnitWorkingDirectory(unit, user);
        return workDir !== null && resolve(workDir) === normalizedCwd;
      });
      if (matchingCwd.length > 0) {
        return matchingCwd.find((u) => u === 'nerve.service') ?? matchingCwd[0];
      }

      return candidates.find((u) => u === 'nerve.service') ?? candidates[0];
    } catch {
      // systemd not available for this scope
    }
    return null;
  }

  private getUnitWorkingDirectory(unit: string, user: boolean): string | null {
    try {
      const flag = user ? '--user ' : '';
      const out = execSync(
        `systemctl ${flag}show -p WorkingDirectory --value ${unit}`.trim(),
        { stdio: 'pipe' },
      )
        .toString()
        .trim();
      return out || null;
    } catch {
      return null;
    }
  }
}

// ── Launchd adapter ──────────────────────────────────────────────────

class LaunchdManager implements ServiceManager {
  readonly name = 'launchd';
  private label = '';
  private readonly cwd: string;

  /** `cwd` is the install directory, where the installer's plist sends stdout and stderr. */
  constructor(cwd: string) {
    this.cwd = cwd;
  }

  detect(): boolean {
    if (process.platform !== 'darwin') return false;

    try {
      const output = execSync('launchctl list', { stdio: 'pipe' }).toString();
      for (const line of output.split('\n')) {
        const candidate = line.trim().split(/\s+/).at(-1);
        if (candidate && isNerveService(candidate)) {
          this.label = candidate;
          return true;
        }
      }
    } catch {
      // no launchd
    }

    return false;
  }

  async restart(): Promise<void> {
    const uid = execSync('id -u', { stdio: 'pipe' }).toString().trim();
    try {
      execSync(`launchctl kickstart -k gui/${uid}/${this.label}`, { stdio: 'pipe' });
    } catch {
      // Fallback to stop + start
      try {
        execSync(`launchctl stop ${this.label}`, { stdio: 'pipe' });
      } catch {
        // may already be stopped
      }
      execSync(`launchctl start ${this.label}`, { stdio: 'pipe' });
    }
  }

  manualRestartCommand(): string | null {
    return null;
  }

  async isActive(): Promise<boolean> {
    try {
      const output = execSync('launchctl list', { stdio: 'pipe' }).toString();
      for (const line of output.split('\n')) {
        if (line.includes(this.label)) {
          const pid = line.trim().split(/\s+/)[0];
          return pid !== '-' && pid !== '' && !isNaN(Number(pid));
        }
      }
    } catch {
      // can't determine
    }
    return false;
  }

  /**
   * Under launchd the process image is node, so a `log show` for "nerve" finds
   * nothing. The installer's plist writes Nerve's output to `<install dir>/nerve.log`.
   */
  logsCommand(lines: number): string {
    return `tail -n ${lines} ${shellQuote(join(this.cwd, 'nerve.log'))}`;
  }

  async getLogs(lines: number): Promise<string> {
    try {
      return execSync(this.logsCommand(lines), { stdio: 'pipe' }).toString();
    } catch {
      return '';
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// ── Factory ──────────────────────────────────────────────────────────

/**
 * Detect the active service manager, or null if neither is found.
 * Tries systemd first, then launchd. `cwd` is the install directory.
 */
export function detectServiceManager(cwd: string): ServiceManager | null {
  const systemd = new SystemdManager(cwd);
  if (systemd.detect()) return systemd;

  const launchd = new LaunchdManager(cwd);
  if (launchd.detect()) return launchd;

  return null;
}
