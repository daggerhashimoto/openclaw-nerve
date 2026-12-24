import { useEffect, useMemo, useRef, useState } from 'react';
import { goodCheckSince, isFailedCronStatus } from '@/features/workspace/cronStatus';
import { useCrons, type CronJob } from '@/features/workspace/hooks/useCrons';
import { getSessionType } from '@/features/sessions/sessionKeys';
import { cronFailureKey } from '@/features/attention/failureKeys';
import type { RunFailure } from './needs';

const CRON_ID = /:cron:([^:]+)/;

/** How long a run that was asked for may take to show up before the button is offered again. */
const START_MS = 15_000;

/** When to ask how a run ended: the gateway writes it down a moment after the last word in the chat. */
const ENDED_MS = [800, 5_000];

/** What there is to say of a cron whose latest run failed, or null when all is well. */
export function cronFailure(job: CronJob): Omit<RunFailure, 'again' | 'see'> | null {
  const at = job.lastRun ? Date.parse(job.lastRun) : undefined;
  if (job.running || !isFailedCronStatus(job.lastStatus) || goodCheckSince(job, at) !== undefined) return null;
  return { what: job.name || 'The cron', at, next: job.enabled && job.nextRun ? Date.parse(job.nextRun) : undefined, reason: job.lastError };
}

/** The failed run of the cron whose chat this is. */
export function useCronFailure(sessionKey: string, { active, running, onOpenCron, shown }: {
  active: boolean;
  running: boolean;
  onOpenCron?: (id: string) => void;
  /** The cron whose page stands beside the chat: there is no need to lead to it. */
  shown?: string | null;
}): (RunFailure & { seenAs: string }) | null {
  const type = getSessionType(sessionKey);
  const id = type === 'cron' || type === 'cron-run' ? CRON_ID.exec(sessionKey)?.[1] : undefined;
  const { jobs, runJob, fetchJobs } = useCrons({ active: active && id !== undefined });

  // A run has just ended here, so what is known of the job is from before it
  const [wasRunning, setWasRunning] = useState(running);
  const [before, setBefore] = useState<readonly CronJob[] | null>(null);
  if (wasRunning !== running) {
    setWasRunning(running);
    setBefore(running ? null : jobs);
  }
  useEffect(() => {
    if (!before || id === undefined) return;
    const timers = ENDED_MS.map((delay) => setTimeout(() => { void fetchJobs(); }, delay));
    return () => { timers.forEach(clearTimeout); };
  }, [before, id, fetchJobs]);
  const job = id === undefined || jobs === before ? undefined : jobs.find((row) => row.id === id);

  // A run that was asked for is not there at once: until it is, the failure stays and the button turns
  const [asked, setAsked] = useState<string | null>(null);
  const run = `${job?.id} ${job?.lastRun} ${job?.running}`;
  const settle = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (asked !== null && asked !== run) settle.current?.();
  }, [asked, run]);
  useEffect(() => () => settle.current?.(), []);

  return useMemo(() => {
    const failure = job && cronFailure(job);
    if (!failure || !id) return null;
    return {
      ...failure,
      seenAs: cronFailureKey(id, failure.at, job.lastRun),
      again: {
        label: 'Run now',
        async press() {
          if (!await runJob(id)) return 'The run did not start. Nothing was changed.';
          setAsked(run);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, START_MS);
            settle.current = () => { clearTimeout(timer); resolve(); };
          });
          return null;
        },
      },
      see: onOpenCron && shown !== id ? { label: 'See the cron', press: () => onOpenCron(id) } : undefined,
    };
  }, [job, id, run, runJob, onOpenCron, shown]);
}
