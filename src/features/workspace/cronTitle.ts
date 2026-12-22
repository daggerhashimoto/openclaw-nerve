import type { CronJob } from './hooks/useCrons';

/** What a job is called wherever it is shown: its name for people, else its own. */
export function cronTitle(job: Pick<CronJob, 'id' | 'name' | 'label' | 'displayName'>): string {
  return job.displayName || job.name || job.label || job.id;
}
