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
 *
 * What it reads also tells the side panel which chats hold a command or belong to a task in Review,
 * and which tabs need a lamp (panel/signals.ts), so the panel asks nobody a second time.
 */

import { memo, useEffect, useMemo, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { useAskedQuestions } from '@/features/questions/QuestionsContext';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { readLastLook } from './attentionStorage';
import { backgroundFleet } from './backgroundFleet';
import { publishBackgroundFleet, useBoardFleet, useFleetThings, type FleetThings } from './boardFleet';
import { useCarriedAsks } from './carriedAsks';
import { useExecApprovals } from './execApprovals';
import { stillOpen, tasksAsDecided, useOnTheWay } from './onTheWay';
import type { AttentionSources, SourceStatus } from './types';
import { useAttentionSources } from './useAttentionSources';
import { useLater } from './useLater';
import { useNativeApprovals } from './useNativeApprovals';
import { useSeen } from './useSeen';
import { failingCrons, publishSignals, taskSignals } from '@/features/workspace/panel/signals';

/** Tasks and proposals off screen: slower than the Desk's own 5 s. */
export const BACKGROUND_KANBAN_POLL_MS = 15_000;
/** The clock that lets a Later time, an approval or a question run out without a new answer. */
const CLOCK_MS = 30_000;
/** How long a failing source cannot lower the Desk's counts: longer than the slowest poll, so each is asked twice. */
const ERROR_GRACE_MS = 90_000;
const SESSIONS_LIVE: SourceStatus = { state: 'live' };

/** The source is off, answered since `since`, or errored after attempting. */
function answeredSince(status: SourceStatus | undefined, since: number): boolean {
  if (!status) return false;
  if (status.state === 'off') return true;
  if (status.state === 'error') return status.checkedAt === undefined || status.checkedAt >= since;
  return status.state === 'live' && (status.checkedAt ?? 0) >= since;
}

export interface BoardFleetReaderProps {
  /** The Desk is not on screen. */
  active: boolean;
  kanbanEnabled: boolean;
}

/**
 * One reading per stay away from the Desk: it mounts when the Desk leaves the screen and unmounts
 * when it returns, so every source starts over and nothing here outlives the stay.
 */
export const BoardFleetReader = memo(function BoardFleetReader({ active, ...props }: BoardFleetReaderProps) {
  return active ? <BackgroundReading {...props} /> : null;
});

function BackgroundReading({ kanbanEnabled }: Omit<BoardFleetReaderProps, 'active'>) {
  // When this reading began. An answer older than it was read before the Desk left the screen.
  const [since] = useState(() => Date.now());

  const { tasks: readTasks, proposals: readProposals, crons, sources: polled } = useAttentionSources({
    active: true,
    kanbanEnabled,
    kanbanPollMs: BACKGROUND_KANBAN_POLL_MS,
    countsOnly: true,
  });
  const { sessions, sessionsLoading, agentStatus, busyState } = useSessionContext();
  const questions = useAskedQuestions();
  const { connectionState, viewerEpoch } = useGateway();
  const connected = connectionState === 'connected';
  const native = useNativeApprovals(true);
  const readApprovals = useExecApprovals({ active: true, connected });
  const later = useLater({ active: true });
  const { seen, status: seenStatus } = useSeen({ active: true });
  const carried = useCarriedAsks();

  // What was decided on the Desk as it left the screen no longer waits, though the server may not know yet
  const decidedTasks = useOnTheWay('tasks');
  const decidedProposals = useOnTheWay('proposals');
  const decidedCommands = useOnTheWay('commands');
  const tasks = useMemo(() => tasksAsDecided(readTasks, decidedTasks), [readTasks, decidedTasks]);
  const proposals = useMemo(() => stillOpen(readProposals, decidedProposals, ({ id }) => id), [readProposals, decidedProposals]);
  const approvals = useMemo(
    () => ({ status: readApprovals.status, approvals: stillOpen(readApprovals.approvals, decidedCommands, ({ id }) => id) }),
    [readApprovals.status, readApprovals.approvals, decidedCommands],
  );

  // The side panel shows some of this per chat and per tab. A source that fails for a moment leaves
  // its last word; one that is off has nothing to say.
  useEffect(() => () => publishSignals({ approvals: null }), [viewerEpoch]);
  useEffect(() => {
    if (polled.crons.state === 'live') publishSignals({ failingCrons: failingCrons(crons) });
    if (polled.crons.state === 'off') publishSignals({ failingCrons: 0 });
  }, [crons, polled.crons.state, viewerEpoch]);
  useEffect(() => {
    if (polled.tasks.state === 'live') publishSignals({ tasks: taskSignals(tasks) });
    if (polled.tasks.state === 'off') publishSignals({ tasks: [] });
  }, [tasks, polled.tasks.state, viewerEpoch]);
  useEffect(() => {
    if (polled.proposals.state === 'live') publishSignals({ proposals: proposals.length });
    if (polled.proposals.state === 'off') publishSignals({ proposals: 0 });
  }, [proposals, polled.proposals.state, viewerEpoch]);
  useEffect(() => {
    if (!connected || !native.ready || (approvals.status.state !== 'live' && approvals.status.state !== 'off')) return;
    const waiting = [...approvals.approvals, ...native.plugins.rows, ...native.system.rows];
    publishSignals({ approvals: waiting.flatMap(({ sessionKey }) => (sessionKey ? [sessionKey] : [])) });
  }, [connected, native.ready, native.plugins.rows, native.system.rows, approvals.approvals, approvals.status.state, viewerEpoch]);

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
  // had just counted. For a while its failure can only add to those counts, not lower them.
  const standing = useBoardFleet();
  const [deskCounts] = useState(standing);
  const standingThings = useFleetThings();
  const [deskThings] = useState(standingThings);
  const failing = [polled.tasks, polled.proposals, polled.crons, approvals.status, later.status, seenStatus]
    .some((status) => status?.state === 'error');
  const floor = failing && clock - since < ERROR_GRACE_MS ? deskCounts : null;

  const ready =
    connected &&
    !sessionsLoading &&
    native.ready &&
    questions?.listed !== false &&
    answeredSince(polled.tasks, since) &&
    answeredSince(polled.proposals, since) &&
    answeredSince(polled.crons, since) &&
    answeredSince(approvals.status, since) &&
    answeredSince(later.status, since) &&
    answeredSince(seenStatus, since);

  const prompts = questions?.prompts;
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

  const id = counts
    ? [
        Math.max(counts.total, floor?.total ?? 0),
        Math.max(counts.running, floor?.running ?? 0),
        Math.max(counts.waiting + native.count, floor?.waiting ?? 0),
        Math.max(counts.failed, floor?.failed ?? 0),
      ].join(':')
    : '';
  // Where the Desk's number still stands, what it counted stands with it
  const things = counts ? JSON.stringify({
    failed: floor && floor.failed > counts.failed ? deskThings?.failed ?? [] : counts.things.failed,
    working: floor && floor.running > counts.running ? deskThings?.working ?? [] : counts.things.working,
  } satisfies FleetThings) : '';
  const unread = [polled.tasks, polled.proposals, polled.crons, approvals.status].some((status) => status?.state === 'error');
  useEffect(() => {
    if (!id) return;
    const [total, running, waiting, failed] = id.split(':').map(Number);
    publishBackgroundFleet({ total, running, waiting, failed, ...(unread ? { known: 'failed' as const } : {}) }, JSON.parse(things) as FleetThings);
  }, [id, unread, things]);
  const aside = counts?.aside;
  useEffect(() => { if (aside) publishSignals({ aside }); }, [aside]);

  return null;
}
