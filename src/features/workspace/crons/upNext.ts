/**
 * The next runs of all crons, for a list outside the panel: the Desk's Up next.
 *
 * The times are the gateway's own, so a cron without one is not listed.
 */

import type { CronJob } from '../hooks/useCrons';
import { cronTitle } from '../cronTitle';
import { howOften, runLabel, scheduleOfJob } from '../schedule';

export interface UpNext {
  id: string;
  name: string;
  at: number;
  /** "16:00" today, "Tue 08:00" within a week, else "30 Nov". */
  when: string;
  /** "weekdays", "every 30 minutes", "once". Empty when it does not go by the clock. */
  often: string;
}

/** The next run of a cron that is on, by the gateway. */
export function nextRunOf(job: Pick<CronJob, 'enabled' | 'nextRun'>): number | undefined {
  const at = job.enabled && job.nextRun ? Date.parse(job.nextRun) : NaN;
  return Number.isNaN(at) ? undefined : at;
}

export function upNext(jobs: readonly CronJob[], now: number, zone: string, count = 3): UpNext[] {
  return jobs
    .flatMap((job) => {
      const at = nextRunOf(job);
      return at === undefined || at < now ? [] : [{ job, at }];
    })
    .sort((a, b) => a.at - b.at)
    .slice(0, count)
    .map(({ job, at }) => {
      const schedule = scheduleOfJob(job);
      return { id: job.id, name: cronTitle(job), at, when: runLabel(at, now, zone), often: schedule ? howOften(schedule) : '' };
    });
}
