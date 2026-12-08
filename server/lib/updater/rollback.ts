/**
 * Rollback to the last-known-good snapshot.
 * Checks out the saved git ref, rebuilds, and restarts the service.
 */

import { join } from 'node:path';
import { rmSync, existsSync, renameSync } from 'node:fs';
import { loadSnapshot } from './snapshot.js';
import { gitCheckoutLocal, buildProject } from './installer.js';
import type { Snapshot, ServiceManager, Reporter } from './types.js';

export interface RollbackResult {
  success: boolean;
  snapshot: Snapshot | null;
  error?: string;
}

/**
 * Perform a full rollback: checkout previous ref → rebuild → restart.
 * Does NOT throw — returns a result object.
 */
export async function rollback(
  cwd: string,
  serviceManager: ServiceManager | null,
  reporter: Reporter,
): Promise<RollbackResult> {
  const snapshot = loadSnapshot();
  if (!snapshot) {
    return { success: false, snapshot: null, error: 'No snapshot found — cannot rollback' };
  }

  reporter.info(`Rolling back to ${snapshot.version} (${snapshot.ref.slice(0, 8)})`);

  try {
    // 1. Checkout the previous ref (local only — no network needed)
    reporter.verbose(`git checkout ${snapshot.ref}`);
    gitCheckoutLocal(cwd, snapshot.ref);
    reporter.ok(`Checked out ${snapshot.ref.slice(0, 8)}`);

    // 2. Move node_modules aside so stale dependencies do not break the rebuild,
    // while keeping it restorable if npm install / build fails.
    const nodeModulesPath = join(cwd, 'node_modules');
    const nodeModulesBackup = join(cwd, `node_modules.rollback-backup-${process.pid}-${Date.now()}`);
    let movedNodeModules = false;
    if (existsSync(nodeModulesPath)) {
      reporter.verbose('Moving node_modules aside for clean rebuild...');
      try {
        renameSync(nodeModulesPath, nodeModulesBackup);
        movedNodeModules = true;
      } catch {
        // Leave node_modules in place so npm install reconciles directly.
        reporter.verbose('Could not move node_modules aside, proceeding in place');
      }
    }

    // 3. Rebuild
    reporter.verbose('Rebuilding...');
    try {
      buildProject(cwd);
    } catch (buildErr) {
      if (movedNodeModules && existsSync(nodeModulesBackup)) {
        try {
          if (existsSync(nodeModulesPath)) {
            rmSync(nodeModulesPath, { recursive: true, force: true });
          }
          renameSync(nodeModulesBackup, nodeModulesPath);
          reporter.verbose('Restored previous node_modules after rebuild failure');
        } catch {
          reporter.verbose(`Could not restore node_modules backup from ${nodeModulesBackup}`);
        }
      }
      throw buildErr;
    }
    if (movedNodeModules && existsSync(nodeModulesBackup)) {
      try {
        rmSync(nodeModulesBackup, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of old node_modules backup
      }
    }
    reporter.ok('Rebuild complete');

    // 4. Restart service (if available) and verify it is alive
    if (serviceManager) {
      reporter.verbose(`Restarting via ${serviceManager.name}`);
      await serviceManager.restart();
      await new Promise(r => setTimeout(r, 2000));
      let active = await serviceManager.isActive();
      if (!active) {
        // Retry once after another short delay (systemd may show "activating")
        await new Promise(r => setTimeout(r, 2000));
        active = await serviceManager.isActive();
      }
      if (!active) {
        const logs = await serviceManager.getLogs(20);
        return { success: false, snapshot, error: `Service failed to start after rollback:\n${logs}` };
      }
      reporter.ok(`Service restarted via ${serviceManager.name}`);
    }

    return { success: true, snapshot };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, snapshot, error: message };
  }
}
