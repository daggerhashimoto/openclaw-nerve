import { useCallback, useEffect, useState } from 'react';
import { decodeCronJobs } from '@/features/workspace/hooks/useCrons';
import { howOften, scheduleOfJob } from '@/features/workspace/schedule';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';

/** How often each cron runs, by its id, as last read. A chat that never saw a cron never asks. */
let known: ReadonlyMap<string, string> = new Map();
let readAt = 0;
/** Schedules change rarely; a chat opened again within this time goes by what was read. */
const FRESH_MS = 60_000;

async function readCronWords(): Promise<ReadonlyMap<string, string>> {
  const answer = await (await fetchGatewayRoute('/api/crons')).json() as { ok?: boolean; result?: unknown };
  return new Map((answer.ok ? decodeCronJobs(answer.result) : []).flatMap((job) => {
    const schedule = scheduleOfJob(job);
    return schedule ? [[job.id, howOften(schedule)] as const] : [];
  }));
}

/** Says how often a cron runs, once the chat holds a prompt of one. What cannot be read stays unsaid. */
export function useCronWords(active: boolean): (cronId: string) => string | undefined {
  const [words, setWords] = useState(known);
  useEffect(() => {
    if (!active || Date.now() - readAt < FRESH_MS) return;
    let current = true;
    readCronWords().then((read) => {
      known = read;
      readAt = Date.now();
      if (current) setWords(read);
    }).catch(() => {
      // The line then says only "Cron"
    });
    return () => { current = false; };
  }, [active]);
  return useCallback((cronId) => words.get(cronId), [words]);
}
