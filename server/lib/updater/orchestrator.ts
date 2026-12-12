/**
 * Update orchestrator — the state machine that wires all modules together.
 *
 * Flow: lock → preflight → resolve → confirm → snapshot → update → build
 *       → restart → health → skills → commit/rollback → unlock
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { acquireLock, releaseLock } from './lock.js';
import { runPreflight } from './preflight.js';
import { resolveVersion } from './release-resolver.js';
import { createSnapshot, publishSnapshot, reconcileCheckout } from './snapshot.js';
import { checkoutRevision, requireCleanCheckout, gitFetchTags, gitCheckoutTag, gitCheckoutLocal, buildProject, refreshBundledSkills } from './installer.js';
import { detectServiceManager } from './service-manager.js';
import { checkHealth, resolveHealthCheckBaseUrl } from './health.js';
import { rollback } from './rollback.js';
import { EXIT_CODES, UpdateError } from './types.js';
import type { UpdateOptions, Reporter, ExitCode, ServiceManager } from './types.js';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/**
 * Run the full update flow. Returns an exit code.
 * All terminal output goes through the reporter.
 */
export async function orchestrate(options: UpdateOptions, reporter: Reporter): Promise<ExitCode> {
  if (options.rollback) {
    if (options.dryRun) {
      reporter.fail('Cannot combine --rollback and --dry-run. Nothing changed.');
      return EXIT_CODES.PREFLIGHT;
    }
    return handleManualRollback(options, reporter);
  }

  // Calculate total stages dynamically based on which stages will actually run
  // lock + preflight + resolve + snapshot + update + build + skills = 7
  // + confirm (only if not --yes) + restart + health (only if not --no-restart)
  const totalStages = 7 + (options.yes ? 0 : 1) + (options.noRestart ? 0 : 2);
  let stageNum = 0;
  let locked = false;
  let serviceManager: ServiceManager | null = null;
  let checkedOut = false;

  try {
    // ── 1. Lock ────────────────────────────────────────────────────
    stageNum++;
    reporter.stage('Acquiring lock', stageNum, totalStages);
    acquireLock();
    locked = true;
    reporter.ok('Lock acquired');

    // ── 2. Preflight ───────────────────────────────────────────────
    stageNum++;
    reporter.stage('Preflight checks', stageNum, totalStages);
    const preflight = runPreflight(options.cwd);
    reporter.ok(`git ${preflight.gitVersion}`);
    reporter.ok(`Node.js v${preflight.nodeVersion}`);
    reporter.ok(`npm ${preflight.npmVersion}`);

    // ── 3. Resolve version ─────────────────────────────────────────
    if (!options.dryRun && reconcileCheckout(options.cwd)) {
      reporter.warn('Recovered the previous revision after an interrupted checkout. The build may be incomplete. Use --rollback to restore it.');
    }
    stageNum++;
    reporter.stage('Resolving version', stageNum, totalStages);
    const resolved = await resolveVersion(options.cwd, options.version);

    if (resolved.isUpToDate) {
      reporter.ok(`Already up to date (v${resolved.current})`);
      return EXIT_CODES.UP_TO_DATE;
    }

    const sourceLabel =
      resolved.source === 'release'
        ? 'latest release'
        : resolved.source === 'tag'
          ? 'latest tag fallback'
          : 'pinned version';
    reporter.info(`v${resolved.current} → v${resolved.version} (${sourceLabel})`);

    // The restart runs unattended after the build. If it would need a password,
    // stop now, before anything changes: otherwise the restart fails, the
    // rollback rebuilds the old version, and its restart fails the same way.
    // Checked only for a run that would change something; a dry run just warns.
    const restartManager = options.noRestart ? null : detectServiceManager(options.cwd);
    const manualRestart = restartManager?.manualRestartCommand() ?? null;
    if (manualRestart) {
      const pin = options.version ? ` --version ${options.version}` : '';
      const message =
        `Restarting the Nerve service needs a password, which the updater cannot enter\n` +
        `  Fix: npm run update --${pin} --yes --no-restart && ${manualRestart}`;
      if (!options.dryRun) throw new UpdateError(message, 'preflight', EXIT_CODES.PREFLIGHT);
      reporter.warn(message);
    }

    // ── Dry-run stops here ─────────────────────────────────────────
    if (options.dryRun) {
      reporter.dry('Would snapshot current state');
      reporter.dry(`Would checkout ${resolved.tag}`);
      reporter.dry('Would run npm install && build');
      if (!options.noRestart) {
        reporter.dry('Would restart service');
        reporter.dry('Would run health checks');
      }
      reporter.dry('Would refresh the bundled agent skills');
      return EXIT_CODES.SUCCESS;
    }

    // ── 4. Confirm ─────────────────────────────────────────────────
    if (!options.yes) {
      stageNum++;
      reporter.stage('Confirm', stageNum, totalStages);
      const confirmed = await reporter.confirm(
        `Update v${resolved.current} → v${resolved.version}?`,
      );
      if (!confirmed) {
        reporter.info('Update cancelled');
        return EXIT_CODES.SUCCESS;
      }
      reporter.ok('Confirmed');
    }

    // Fetch before replacing the last recovery point. Recheck for edits made during the download.
    stageNum++;
    reporter.stage('Fetching tags and creating snapshot', stageNum, totalStages);
    requireCleanCheckout(options.cwd);
    reporter.verbose('git fetch --tags origin');
    gitFetchTags(options.cwd);
    requireCleanCheckout(options.cwd);
    const snapshot = createSnapshot(options.cwd, resolved.tag);
    reporter.ok(`Snapshot prepared (ref: ${snapshot.ref.slice(0, 8)})`);

    // ── 6. Update (git checkout) ───────────────────────────────────
    stageNum++;
    reporter.stage('Updating', stageNum, totalStages);
    reporter.verbose(`git checkout --detach ${resolved.tag}`);
    const restoreCheckout = (cause: unknown) => {
      try {
        gitCheckoutLocal(options.cwd, snapshot.ref);
      } catch (failure) {
        const original = cause instanceof Error ? cause.message : String(cause);
        const recovery = failure instanceof Error ? failure.message : String(failure);
        throw new UpdateError(`${original}. Could not restore ${snapshot.ref}: ${recovery}`, 'update', EXIT_CODES.ROLLBACK);
      }
    };
    try {
      gitCheckoutTag(options.cwd, resolved.tag);
    } catch (err) {
      // A post-checkout hook can fail after Git has switched HEAD.
      if (checkoutRevision(options.cwd) !== snapshot.ref) {
        reporter.fail(`Checkout failed after HEAD moved. Returning to ${snapshot.ref}.`);
        restoreCheckout(err);
      }
      throw err;
    }
    try {
      publishSnapshot(options.cwd);
    } catch (err) {
      // No build or service action has run yet. Return to the captured revision
      // directly, since last-good still refers to an earlier update.
      reporter.fail(`Could not save the recovery point. Returning to ${snapshot.ref}.`);
      restoreCheckout(err);
      throw new UpdateError(`Update stopped before the build. Could not publish the recovery point: ${err instanceof Error ? err.message : String(err)}`, 'update', EXIT_CODES.BUILD);
    }
    checkedOut = true;
    reporter.ok(`Checked out ${resolved.tag}`);

    // ── 7. Build ───────────────────────────────────────────────────
    stageNum++;
    reporter.stage('Building', stageNum, totalStages);
    reporter.verbose('npm install && npm run build');
    buildProject(options.cwd);
    reporter.ok('Build complete');

    // ── 8–9. Restart + health (unless --no-restart) ────────────────
    if (!options.noRestart) {
      stageNum++;
      reporter.stage('Restarting service', stageNum, totalStages);
      // Assigned only now, so a failed update or build rolls back without a restart.
      serviceManager = restartManager;

      if (serviceManager) {
        reporter.verbose(`Detected ${serviceManager.name}`);
        try {
          await serviceManager.restart();
        } catch (err) {
          // Tag the failure with its stage so handleFailure rolls back
          // instead of reporting an unknown stage with the build exit code.
          const detail = err instanceof Error ? err.message : String(err);
          throw new UpdateError(
            `Service restart via ${serviceManager.name} failed: ${detail}`,
            'restart',
            EXIT_CODES.RESTART,
          );
        }
        // Give the service a moment to stabilize before checking
        await sleep(2000);
        let active = await serviceManager.isActive();
        if (!active) {
          // Retry once after another short delay (systemd may show "activating")
          await sleep(2000);
          active = await serviceManager.isActive();
        }
        if (!active) {
          throw new UpdateError(
            `Service failed to start via ${serviceManager.name}`,
            'restart',
            EXIT_CODES.RESTART,
          );
        }
        reporter.ok(`Service restarted via ${serviceManager.name}`);
      } else {
        reporter.warn('No service manager detected — skipping restart');
        reporter.hint('Start the server manually:');
        reporter.cmd('npm start');
      }

      stageNum++;
      reporter.stage('Health check', stageNum, totalStages);
      if (serviceManager) {
        const healthBaseUrl = resolveHealthCheckBaseUrl(options.cwd);
        reporter.verbose(`Polling ${healthBaseUrl}/health and ${healthBaseUrl}/api/version...`);
        const health = await checkHealth(options.cwd, resolved.version);

        if (!health.healthy || !health.versionMatch) {
          throw new UpdateError(
            health.error ?? 'Health check failed',
            'health',
            EXIT_CODES.HEALTH,
          );
        }

        reporter.ok(`Healthy — v${health.reportedVersion}`);
      } else {
        reporter.warn('Skipped — no running service to verify');
      }
    }

    // ── Bundled agent skills ───────────────────────────────────────
    // After the restart and health check, so a rolled-back update never leaves
    // the new release's skills behind, and a failure here is a warning only.
    stageNum++;
    reporter.stage('Agent skills', stageNum, totalStages);
    const skills = refreshBundledSkills(options.cwd);
    if (skills.ok) {
      reporter.ok('Bundled agent skills refreshed');
    } else {
      reporter.warn(`Could not refresh the bundled agent skills: ${skills.error}`);
      reporter.hint('Refresh them by hand:');
      reporter.cmd('npm run skills:install');
    }

    // ── Success ────────────────────────────────────────────────────
    writeLastRun({ success: true, from: resolved.current, to: resolved.version, exitCode: EXIT_CODES.SUCCESS });
    reporter.done(resolved.current, resolved.version);
    return EXIT_CODES.SUCCESS;
  } catch (err) {
    return await handleFailure(err, options, serviceManager, checkedOut, reporter);
  } finally {
    if (locked) releaseLock();
  }
}

// ── Failure handler ──────────────────────────────────────────────────

async function handleFailure(
  err: unknown,
  options: UpdateOptions,
  serviceManager: ServiceManager | null,
  checkedOut: boolean,
  reporter: Reporter,
): Promise<ExitCode> {
  const isUpdateError = err instanceof UpdateError;
  const stage = isUpdateError ? err.stage : 'unknown';
  const message = err instanceof Error ? err.message : String(err);
  let exitCode: ExitCode = isUpdateError ? err.exitCode : EXIT_CODES.BUILD;

  reporter.fail(`Failed at stage: ${stage}`);
  reporter.fail(message);

  // A failed fetch or a refused checkout never needs a rebuild or restart.
  const rollbackStages = new Set(['build', 'restart', 'health']);
  if (checkedOut && rollbackStages.has(stage)) {
    reporter.info('Attempting rollback...');
    const result = await rollback(options.cwd, serviceManager, reporter);

    if (result.success) {
      reporter.warn(`Rolled back to v${result.snapshot?.version}`);
    } else {
      reporter.fail(`Rollback failed: ${result.error}`);
      exitCode = EXIT_CODES.ROLLBACK;
    }
  }

  writeLastRun({ success: false, stage, error: message, exitCode });

  // Helpful hints based on failure stage
  if (stage === 'build') {
    reporter.hint('Troubleshooting:');
    reporter.cmd('npm install');
    reporter.cmd('npm run build');
  } else if (stage === 'restart' || stage === 'health') {
    if (serviceManager) {
      reporter.hint('Check service logs:');
      reporter.cmd(serviceManager.logsCommand(50));
    }
  }

  return exitCode;
}

// ── Manual rollback ──────────────────────────────────────────────────

async function handleManualRollback(
  options: UpdateOptions,
  reporter: Reporter,
): Promise<ExitCode> {
  let locked = false;

  try {
    reporter.stage('Acquiring lock', 1, 2);
    acquireLock();
    locked = true;
    reporter.ok('Lock acquired');

    reporter.stage('Rolling back', 2, 2);
    requireCleanCheckout(options.cwd);
    reconcileCheckout(options.cwd);
    const serviceManager = options.noRestart ? null : detectServiceManager(options.cwd);
    const manualRestart = serviceManager?.manualRestartCommand() ?? null;
    if (manualRestart) {
      const message =
        `Restarting the Nerve service needs a password, which the updater cannot enter\n` +
        `  Fix: npm run update -- --rollback --no-restart && ${manualRestart}`;
      throw new UpdateError(message, 'preflight', EXIT_CODES.PREFLIGHT);
    }
    const result = await rollback(options.cwd, serviceManager, reporter);

    if (result.success) {
      reporter.ok(`Rolled back to v${result.snapshot?.version}`);
      return EXIT_CODES.SUCCESS;
    }

    reporter.fail(result.error ?? 'Rollback failed');
    return EXIT_CODES.ROLLBACK;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    reporter.fail(message);
    if (err instanceof UpdateError) return err.exitCode;
    return EXIT_CODES.ROLLBACK;
  } finally {
    if (locked) releaseLock();
  }
}

// ── Last run persistence ─────────────────────────────────────────────

const STATE_DIR = join(homedir(), '.nerve', 'updater');

function writeLastRun(data: Record<string, unknown>): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(
      join(STATE_DIR, 'last-run.json'),
      JSON.stringify({ timestamp: Date.now(), ...data }, null, 2),
      'utf-8',
    );
  } catch {
    // Non-critical — don't let this fail the update
  }
}
