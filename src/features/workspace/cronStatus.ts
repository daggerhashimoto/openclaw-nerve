/** Cron run status helpers shared by the Crons tab and the Attention brief. */
import type { CronJob } from './hooks/useCrons';

const OK_STATUSES = new Set(['success', 'ok', 'finished']);

export function isOkCronStatus(status?: string): boolean {
  return Boolean(status) && OK_STATUSES.has(status!.toLowerCase());
}

/** A run that did not happen (a skipped heartbeat) is quiet, not broken. */
export function isFailedCronStatus(status?: string): boolean {
  if (!status) return false;
  const normalized = status.toLowerCase();
  return ['error', 'failed', 'failure', 'timeout', 'timed-out'].includes(normalized);
}

/**
 * When a check of the job's trigger went well after the one that failed at `failedAt`, or undefined.
 * The gateway records a check that fails as a failed run. A good one finds nothing to do, so it is no
 * run and leaves the job's last status as it was.
 *
 * It says nothing of a run that a check had started and that failed: that work was never done.
 */
export function goodCheckSince(
  job: Pick<CronJob, 'consecutiveErrors' | 'lastTriggerEvalAtMs' | 'lastTriggerFireAtMs' | 'lastRun'>, failedAt: number | undefined,
): number | undefined {
  if (job.lastTriggerFireAtMs !== undefined && job.lastRun && job.lastTriggerFireAtMs >= Date.parse(job.lastRun)) return undefined;
  const check = job.consecutiveErrors === 0 ? job.lastTriggerEvalAtMs : undefined;
  return check !== undefined && failedAt !== undefined && check > failedAt ? check : undefined;
}
