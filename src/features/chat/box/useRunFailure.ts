import { useMemo } from 'react';
import { useSessionContext } from '@/contexts/SessionContext';
import { lastRunEnd } from '@/lib/paneState';
import { getSessionType } from '@/features/sessions/sessionKeys';
import { getSessionKey } from '@/types';
import type { FailedTurn } from '../components/RetryTurn';
import type { RunFailure } from './needs';
import { useCronFailure } from './useCronFailure';

/** The last run of a chat failed: which, when, and how to try it again. */
export function useRunFailure(sessionKey: string, { active, running, failedTurn, onOpenCron, cronShown }: {
  active: boolean;
  /** A reply is on its way, so nothing before it counts. */
  running: boolean;
  /** The message that can be sent again. */
  failedTurn?: FailedTurn | null;
  onOpenCron?: (id: string) => void;
  /** The cron whose page is open already. */
  cronShown?: string | null;
}): RunFailure | null {
  const { sessions, busyState, agentStatus } = useSessionContext();
  const cron = useCronFailure(sessionKey, { active, running, onOpenCron, shown: cronShown });
  const type = getSessionType(sessionKey);
  const ofCron = type === 'cron' || type === 'cron-run';
  const session = ofCron ? undefined : sessions.find((row) => getSessionKey(row) === sessionKey);
  const end = session && lastRunEnd(session, busyState, agentStatus);
  const failedAt = end?.failed ? end.at ?? 0 : null;
  const own = useMemo((): RunFailure | null => (failedAt === null ? null : {
    what: 'The last run',
    at: failedAt || undefined,
    again: failedTurn ? {
      label: 'Try again',
      async press() {
        const sent = await failedTurn.send();
        if (sent.ok) return null;
        return 'missing' in sent ? `Nothing was sent: ${sent.missing.join(', ')} ${sent.missing.length === 1 ? 'is' : 'are'} no longer available.` : `Not sent: ${sent.error}`;
      },
    } : undefined,
  }), [failedAt, failedTurn]);
  if (running) return null;
  return ofCron ? cron : own;
}
