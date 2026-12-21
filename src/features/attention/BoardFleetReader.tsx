/**
 * Keeps the top bar's counts true while the Desk is off screen.
 *
 * The Desk reads its sources only while it is on screen, so in Chat or Tasks the top bar used to
 * fall back to a count by agent, and a review that became ready or a cron that failed could not
 * be seen from there. This reads the same sources in the background (tasks and proposals every
 * 15 s, crons every minute, approvals, Later and seen on their own clocks, sessions and questions
 * from their stores), runs the Desk's own derivation over them ({@link backgroundFleet}) and
 * publishes the result to the store the Desk publishes to ({@link ./boardFleet}).
 *
 * It asks for no chat summaries: judging whether a chat's newest message is a question is a model
 * run, and those are only spent while the Desk is on screen. Chat questions the Desk had already
 * read are carried over until their chat moves ({@link ./carriedAsks}).
 *
 * Nothing is published until every source has answered since the Desk left the screen, so a
 * number never comes from a half-read board or from an answer cached before that; until then the
 * Desk's last counts stand. It renders nothing.
 */

import { useNativeApprovals } from './useNativeApprovals';
import { memo, useEffect, useMemo, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { readLastLook } from './attentionStorage';
import { backgroundFleet } from './backgroundFleet';
import { publishBackgroundFleet, useBoardFleet } from './boardFleet';
import { useCarriedAsks } from './carriedAsks';
import { useExecApprovals } from './execApprovals';
import type { AttentionSources, SourceStatus } from './types';
import { useAttentionSources } from './useAttentionSources';
import { useLater } from './useLater';
import { useSeen } from './useSeen';

/** Tasks and proposals off screen: slower than the Desk's own 5 s. */
export const BACKGROUND_KANBAN_POLL_MS = 15_000;
/** The clock that lets a Later time, an approval or a question run out without a new answer. */
const CLOCK_MS = 30_000;
/** How long the Desk's counts outlast a source that fails: longer than the slowest poll, so each is asked twice. */
const ERROR_GRACE_MS = 90_000;
const SESSIONS_LIVE: SourceStatus = { state: 'live' };

/** The source is off, answered since `since`, or fails and is no longer waited for. */
function answeredSince(status: SourceStatus | undefined, since: number, passErrors: boolean): boolean {
  if (!status) return false;
  if (status.state === 'off') return true;
  if (status.state === 'error') return passErrors;
  return status.state === 'live' && (status.checkedAt ?? 0) >= since;
}

export interface BoardFleetReaderProps {
  /** The Desk is not on screen. */
  active: boolean;
  kanbanEnabled: boolean;
  /** The hidden Crons tab only needs a count. On failure it can read for itself. */
  onCronCount?: (count: number | undefined) => void;
}

/**
 * One reading per stay away from the Desk: it mounts when the Desk leaves the screen and unmounts
 * when it returns, so every source starts over and nothing here outlives the stay.
 */
export const BoardFleetReader = memo(function BoardFleetReader({ active, ...props }: BoardFleetReaderProps) {
  return active ? <BackgroundReading {...props} /> : null;
});

function BackgroundReading({ kanbanEnabled, onCronCount }: Omit<BoardFleetReaderProps, 'active'>) {
  // When this reading began. An answer older than it was read before the Desk left the screen.
  const [since] = useState(() => Date.now());

  const { tasks, proposals, crons, sources: polled } = useAttentionSources({
    active: true,
    kanbanEnabled,
    kanbanPollMs: BACKGROUND_KANBAN_POLL_MS,
    countsOnly: true,
  });
  const { sessions, sessionsLoading, agentStatus, busyState } = useSessionContext();
  useEffect(() => {
    if (polled.crons.state === 'live') onCronCount?.(crons.filter(job => job.enabled).length);
    if (polled.crons.state === 'off') onCronCount?.(0);
    if (polled.crons.state === 'error') onCronCount?.(undefined);
  }, [crons, onCronCount, polled.crons.state]);
  const questions = useQuestionsContext();
  const { connectionState } = useGateway();
  const connected = connectionState === 'connected';
  const native = useNativeApprovals(true);
  const approvals = useExecApprovals({ active: true, connected });
  const later = useLater({ active: true });
  const { seen, status: seenStatus } = useSeen({ active: true });
  const carried = useCarriedAsks();

  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    let id: ReturnType<typeof setInterval> | null = null;
    const canTick = () =>
      (typeof document === 'undefined' || document.visibilityState !== 'hidden') && readOnlineStatus();
    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
    };
    const start = () => {
      if (id !== null) return;
      id = setInterval(() => setClock(Date.now()), CLOCK_MS);
    };
    const sync = () => {
      if (canTick()) {
        setClock(Date.now());
        start();
      } else {
        stop();
      }
    };
    if (canTick()) start();
    document.addEventListener('visibilitychange', sync);
    const unsubscribeOnline = subscribeToOnlineStatus(sync);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', sync);
      unsubscribeOnline();
    };
  }, []);

  // A source that fails its first read here has an empty list, which must not wipe what the Desk
  // had just counted. With no counts to keep, or once it keeps failing, the others are shown.
  const standing = useBoardFleet() !== null;
  const [hadCounts] = useState(standing);
  const passErrors = !hadCounts || clock - since >= ERROR_GRACE_MS;

  const ready =
    connected &&
    !sessionsLoading &&
    native.ready &&
    answeredSince(polled.tasks, since, passErrors) &&
    answeredSince(polled.proposals, since, passErrors) &&
    answeredSince(polled.crons, since, passErrors) &&
    answeredSince(approvals.status, since, passErrors) &&
    answeredSince(later.status, since, passErrors) &&
    answeredSince(seenStatus, since, passErrors);

  const prompts = questions?.state.prompts;
  const counts = useMemo(() => {
    if (!ready) return null;
    const now = Math.max(
      clock,
      since,
      polled.tasks.checkedAt ?? 0,
      polled.proposals.checkedAt ?? 0,
      polled.crons.checkedAt ?? 0,
      approvals.status.checkedAt ?? 0,
    );
    const sources: AttentionSources = {
      tasks: polled.tasks,
      proposals: polled.proposals,
      crons: polled.crons,
      sessions: SESSIONS_LIVE,
      approvals: approvals.status,
    };
    return backgroundFleet({
      now,
      lastLook: readLastLook(),
      seen,
      tasks,
      proposals,
      crons,
      approvals: approvals.approvals,
      sessions,
      agentStatus,
      busyState,
      sources,
      later: later.entries,
      prompts: prompts ? Object.values(prompts) : [],
      carried,
    });
  }, [
    ready,
    clock,
    since,
    polled,
    approvals.status,
    approvals.approvals,
    seen,
    tasks,
    proposals,
    crons,
    sessions,
    agentStatus,
    busyState,
    later.entries,
    prompts,
    carried,
  ]);

  const id = counts ? `${counts.total}:${counts.running}:${counts.waiting + native.count}:${counts.failed}` : '';
  useEffect(() => {
    if (!id) return;
    const [total, running, waiting, failed] = id.split(':').map(Number);
    publishBackgroundFleet({ total, running, waiting, failed });
  }, [id]);

  return null;
}
