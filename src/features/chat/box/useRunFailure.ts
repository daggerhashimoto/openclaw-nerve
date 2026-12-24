import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSessionContext } from '@/contexts/SessionContext';
import { lastRunEnd } from '@/lib/paneState';
import { getSessionType } from '@/features/sessions/sessionKeys';
import { getSessionKey } from '@/types';
import { sessionActivity, sessionFailureKey } from '@/features/attention/failureKeys';
import { useSeen } from '@/features/attention/useSeen';
import type { FailedTurn } from '../components/RetryTurn';
import type { RunFailure } from './needs';
import { useCronFailure } from './useCronFailure';

/** Two reports of one failure are at most so far apart. */
const SAME_MS = 10_000;

/** The last run of a chat failed: which, when, and how to try it again. Nothing once it was seen, here or on the Desk. */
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
  const session = sessions.find((row) => getSessionKey(row) === sessionKey);
  const end = session && lastRunEnd(session, busyState, agentStatus);
  const failedAt = end?.failed ? end.at ?? 0 : null;
  const ownKey = session && end?.failed ? sessionFailureKey(sessionKey, { at: end.at ?? sessionActivity(session), startedAt: end.startedAt }) : null;
  const reason = session?.lastRunError;
  const own = useMemo((): RunFailure | null => (failedAt === null || ofCron ? null : {
    what: 'The last run',
    at: failedAt || undefined,
    reason,
    again: failedTurn ? {
      label: 'Try again',
      async press() {
        const sent = await failedTurn.send();
        if (sent.ok) return null;
        return 'missing' in sent ? `Nothing was sent: ${sent.missing.join(', ')} ${sent.missing.length === 1 ? 'is' : 'are'} no longer available.` : `Not sent: ${sent.error}`;
      },
    } : undefined,
  }), [failedAt, ofCron, reason, failedTurn]);

  const { seen, mark } = useSeen({ active: false });
  // A cron's failure is the Desk's by the cron, and the row of its chat in the list by the run
  const seenAs = ofCron ? cron?.seenAs ?? null : ownKey;
  const failure = running || seenAs === null || seen.has(seenAs) ? null : ofCron ? cron : own;
  // The page can hear of a failure before the list has it, and the list then gives it its proper name. It
  // is the same one as long as nothing ran in between.
  const [dismissed, setDismissed] = useState<{ chat: string; at?: number } | null>(null);
  if (dismissed && (running || dismissed.chat !== sessionKey)) setDismissed(null);
  const isSame = failure !== null && dismissed !== null && dismissed.chat === sessionKey && Math.abs((failure.at ?? 0) - (dismissed.at ?? 0)) < SAME_MS;
  const names = useMemo(() => [seenAs, ownKey].filter((key) => key !== null), [seenAs, ownKey]);
  useEffect(() => { if (isSame) mark(names); }, [isSame, mark, names]);
  const at = failure?.at;
  const dismiss = useCallback(() => {
    setDismissed({ chat: sessionKey, at });
    mark(names);
  }, [mark, names, sessionKey, at]);
  return useMemo(() => (failure && !isSame ? { ...failure, dismiss } : null), [failure, isSame, dismiss]);
}
