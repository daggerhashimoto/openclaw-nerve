import { useEffect, useMemo, useRef, useState } from 'react';
import { useGatewayRouteEpoch, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';
import type { CronRunEntry } from '../cronReceipts';
import { cronRunsUrl, RUNS_NOT_READ, type CronJob, type CronsState } from '../hooks/useCrons';

export interface CronHistory {
  /** Newest first. */
  runs: readonly CronRunEntry[];
  /** An answer was read, even an empty one. */
  known: boolean;
  /** What is missing from it, as a sentence. */
  note: string;
  /** The gateway keeps no run history for this cron. */
  unavailable: boolean;
}

interface Read {
  id: string;
  runs: readonly CronRunEntry[];
  known: boolean;
  note: string;
}

/**
 * The run history of the cron whose page is open. It is read again when the cron ran, when a run began
 * or ended, and on a new connection. What was read before stays while that fails.
 */
export function useCronHistory(job: CronJob, fetchRuns: CronsState['fetchRuns'], canAsk: boolean): CronHistory {
  const [read, setRead] = useState<Read>({ id: job.id, runs: [], known: false, note: '' });
  const connection = useGatewayRouteEpoch();
  const unavailable = useGatewayRouteUnsupported(cronRunsUrl(job.id));
  const { id, lastRun, running, lastStatus, lastManualAtMs } = job;
  const asked = useRef(0);

  useEffect(() => {
    if (!canAsk) return;
    asked.current += 1;
    const turn = asked.current;
    let note = '';
    void fetchRuns(id, (coverage) => { note = coverage; }).then((history) => {
      if (turn !== asked.current) return;
      const failed = note === RUNS_NOT_READ;
      const runs = [...history].sort((a, b) => b.at - a.at);
      setRead((was) => (failed && was.id === id ? { ...was, note } : { id, runs, known: !failed, note }));
    });
    return () => { asked.current += 1; };
  }, [id, lastRun, running, lastStatus, lastManualAtMs, connection, canAsk, fetchRuns]);

  return useMemo(() => {
    const mine = read.id === id ? read : { runs: [], known: false, note: '' };
    return { runs: mine.runs, known: mine.known, note: mine.note, unavailable };
  }, [read, id, unavailable]);
}
