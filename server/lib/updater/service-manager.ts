/**
 * Service management — detect and control systemd / launchd services.
 * Detection order: systemd first, then launchd.
 */

import { execSync } from 'node:child_process';
import type { ServiceManager } from './types.js';

// ── Systemd adapter ──────────────────────────────────────────────────

class SystemdManager implements ServiceManager {
  readonly name = 'systemd';
  private unit = '';
  private isUserUnit = false;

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

  async getLogs(lines: number): Promise<string> {
    try {
      const flag = this.isUserUnit ? '--user ' : '';
      return execSync(
        `journalctl ${flag}-u ${this.unit} -n ${lines} --no-pager`.trim(),
        { stdio: 'pipe' },
      ).toString();
    } catch {
      return '';
    }
  }

  private findUnit(user: boolean): string | null {
    try {
      const flag = user ? '--user ' : '';
      const output = execSync(
        `systemctl ${flag}list-units --type=service --all --no-legend`.trim(),
        { stdio: 'pipe' },
      ).toString();

      for (const line of output.split('\n')) {
        if (/nerve/i.test(line)) {
          const unit = line.trim().split(/\s+/)[0];
          if (unit) return unit;
        }
      }
    } catch {
      // systemd not available for this scope
    }
    return null;
  }
}

// ── Launchd adapter ──────────────────────────────────────────────────

class LaunchdManager implements ServiceManager {
  readonly name = 'launchd';
  private label = '';

  detect(): boolean {
    if (process.platform !== 'darwin') return false;

    try {
      const output = execSync('launchctl list', { stdio: 'pipe' }).toString();
      for (const line of output.split('\n')) {
        if (/nerve/i.test(line)) {
          const parts = line.trim().split(/\s+/);
          const candidate = parts[parts.length - 1];
          if (candidate) {
            this.label = candidate;
            return true;
          }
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

  async getLogs(lines: number): Promise<string> {
    try {
      return execSync(
        `log show --predicate 'processImagePath contains "nerve"' --last 5m --info | tail -${lines}`,
        { stdio: 'pipe' },
      ).toString();
    } catch {
      return '';
    }
  }
}

// ── Factory ──────────────────────────────────────────────────────────

/**
 * Detect the active service manager, or null if neither is found.
 * Tries systemd first, then launchd.
 */
export function detectServiceManager(): ServiceManager | null {
  const systemd = new SystemdManager();
  if (systemd.detect()) return systemd;

  const launchd = new LaunchdManager();
  if (launchd.detect()) return launchd;

  return null;
}
