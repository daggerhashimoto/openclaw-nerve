import type { CronJob } from '../hooks/useCrons';
import { runsToCome, scheduleOfJob } from '../schedule';
import { nextRunOf } from './upNext';

/** The clock of the panel ticks by the minute, so the gateway's next run may lie this much further on. */
const TICK_MS = 59_999;

/**
 * The runs still to come of a cron that is on, between two times. The gateway's own next run comes
 * first, and where the schedule says something else, only that one.
 */
export function plannedRuns(job: CronJob, now: number, serverZone: string | undefined, from: number, to: number, limit?: number): number[] {
  const next = nextRunOf(job);
  if (next === undefined) return [];
  return runsToCome(scheduleOfJob(job), { nextRun: next, now: now + TICK_MS, serverZone: serverZone ?? '' }, Math.max(from, now), to, limit).runs;
}

/** Times that read the same are one, for a cron that runs more often than every minute. */
export function byMinute(runs: readonly number[]): number[] {
  return runs.filter((run, index) => index === 0 || Math.floor(run / 60_000) !== Math.floor(runs[index - 1] / 60_000));
}
