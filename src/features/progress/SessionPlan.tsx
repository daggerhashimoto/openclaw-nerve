/**
 * The plan of the open chat, as data: what the agent wrote down, whether the run that wrote it is over,
 * and what the operator can do about it (ask for an update, dismiss it). It draws nothing. The turn that
 * the plan belongs to does (see `features/chat/transcript`).
 */

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, PropsWithChildren, RefObject, SetStateAction } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { writable as sessionWritable } from '@/features/chat/intervention';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { isGatewayRefusal } from '@/lib/gatewayRequestError';
import { getSessionKey, type Session } from '@/types';
import { progressTarget, summarizeProgress, type ProgressCard, type ProgressStep } from './cardModel';
import {
  DISMISSALS_KEY, readDismissals, updateStoredDismissals, withDismissal, withoutDismissal, type Dismissal, type Dismissals,
} from './dismissals';
import { continuesPlan, sharesMostSteps, toPlan } from './plan';
import { useProgressCard } from './useProgressCard';

/** A version of the plan this page saw arrive. */
export interface SeenPlan {
  at: number;
  steps: readonly ProgressStep[];
  /** The first one: its current step was under way already, nobody knows since when. */
  underWay?: boolean;
}

export interface SessionPlan {
  /** Null while it could not be read. */
  card: ProgressCard | null;
  /** The run that wrote it is over, or a later one is on screen that has written none. */
  over: boolean;
  /** Not finished, and nobody works on it now. */
  paused: boolean;
  /** The versions seen since the page opened, oldest first. */
  seen: readonly SeenPlan[];
  /** The last read failed, so this may be out of date. */
  stale: boolean;
  reload: () => void;
  /** Ask the agent to bring it up to date; left out where the gateway or the access does not allow it. */
  ask?: { busy: boolean; again: boolean; message?: string; disabled: boolean; send: () => void };
  /** Hides it, and clears it on every device once its run is over and the access allows it. */
  dismiss: () => void;
  clears: boolean;
}

interface Props {
  active: boolean;
  /** The chat on screen. */
  chatKey: string;
  /** Its row in the list of chats; none while that list is out of date. */
  session?: Session;
  agentId?: string | null;
  runStartedAt?: number | null;
  running: boolean;
  /** Told of every change; null when there is no plan to show. */
  onPlan: (plan: SessionPlan | null) => void;
}

type Run = Pick<SourceProps, 'startedAt' | 'endedAt' | 'runStartedAt' | 'running'>;

/** The run that saved a card newer than the choice: the one the choice was made in, a later one, or no way to tell. */
function savingRun(choice: Dismissal, card: ProgressCard, { startedAt = 0, endedAt, runStartedAt, running }: Run): 'same' | 'later' | 'unknown' {
  const { updatedAt } = card;
  const { idleRevision, observedThrough } = choice;
  // A local clock can start after the first save. Use gateway times regardless of when the read finished.
  if (updatedAt !== undefined) {
    if (startedAt > observedThrough) {
      if (updatedAt >= startedAt) return 'later';
      // A save from before the run that was active at the choice belongs to the run the card was from.
      if (updatedAt <= observedThrough || startedAt === choice.startedAt) return 'same';
      // Another run may have come and gone while this page was closed.
      if (idleRevision === undefined) return 'unknown';
      return card.revision > idleRevision ? 'later' : 'same';
    }
    if (running && endedAt && endedAt >= observedThrough) return updatedAt > endedAt ? 'later' : 'same';
  }
  if (idleRevision !== undefined && card.revision <= idleRevision) return 'same';
  const start = idleRevision === undefined ? startedAt || runStartedAt || 0 : Math.max(startedAt, runStartedAt ?? 0);
  if (updatedAt !== undefined && updatedAt < start) return 'same';
  return start > observedThrough || (running && idleRevision !== undefined) ? 'later' : 'same';
}

function startsNewTask(choice: Dismissal, card: ProgressCard, run: ReturnType<typeof savingRun>) {
  if (card.revision <= choice.revision) {
    // Revisions only grow for one progress store. One that does not, in a later save, means the store was
    // reset or replaced. In an earlier save, another tab chose on a card this one has not read yet.
    const lower = card.revision < choice.revision;
    if (card.updatedAt === undefined || choice.updatedAt === undefined) return lower;
    return card.updatedAt > choice.updatedAt || (lower && card.updatedAt === choice.updatedAt);
  }
  if (!choice.plan || !card.steps.length) return run !== 'same';
  const plan = toPlan(card.steps);
  return !(run === 'same' ? sharesMostSteps(choice.plan, plan) : continuesPlan(choice.plan, plan));
}

type Update = { baseline: number } & (
  | { status: 'waiting'; idempotencyKey: string; deadline: number }
  | { status: 'sending' | 'failed' | 'late'; idempotencyKey: string }
  | { status: 'terminal'; idempotencyKey?: never }
);

interface Room {
  update?: Update;
  endedAt?: number;
  finishedRevision?: number;
}

type ReplaceUpdate = (previous: Update | undefined, next?: Update) => void;

type Rooms = Record<string, Room>;

interface ProgressState {
  rooms: Rooms;
  setRooms: Dispatch<SetStateAction<Rooms>>;
  dismissals: Dismissals;
  setDismissals: Dispatch<SetStateAction<Dismissals>>;
  /** By chat: versions of its plan, for the times of its steps. */
  seen: RefObject<Map<string, SeenPlan[]>>;
}

const PlanContext = createContext<ProgressState | null>(null);

const MOST_SEEN = 100;

// A resize replaces the chat panel, but the gateway may still be processing a request.
export function SessionPlanProvider({ children }: PropsWithChildren) {
  const [rooms, setRooms] = useState<Rooms>({});
  const [dismissals, setDismissals] = useState(readDismissals);
  const seen = useRef(new Map<string, SeenPlan[]>());
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === DISMISSALS_KEY || event.key === null) setDismissals(readDismissals());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const state = useMemo(() => ({ rooms, setRooms, dismissals, setDismissals, seen }), [rooms, dismissals]);
  return <PlanContext.Provider value={state}>{children}</PlanContext.Provider>;
}

/** Reads the plan of the open chat and tells `onPlan`. */
export function SessionPlanSource({ active, chatKey, session, agentId, runStartedAt, running, onPlan }: Props) {
  const { nativeAttention, methods, connectionState, connectionEpoch } = useGateway();
  const state = useContext(PlanContext);
  if (!state) throw new Error('SessionPlanSource must be used within SessionPlanProvider');
  const { rooms, setRooms, dismissals, setDismissals, seen } = state;
  const sessionKey = session && getSessionKey(session);
  const legacyRead = Boolean(sessionKey && agentId && !getSessionAgentId(sessionKey) && !nativeAttention?.progressAgentScope);
  const id = JSON.stringify([sessionKey, session?.sessionId, agentId, legacyRead]);
  const room = rooms[id];
  const cardKey = sessionKey ? progressTarget(sessionKey, legacyRead ? undefined : agentId).key : '';
  const dismissal = Object.hasOwn(dismissals, cardKey) ? dismissals[cardKey] : undefined;

  // Acknowledgements can arrive after a clear or after another room is opened.
  const edit = useCallback((change: (current: Room) => Room) => {
    setRooms(previous => {
      const current = previous[id] ?? {};
      const updated = change(current);
      if (current === updated) return previous;
      if (updated.update || updated.endedAt || updated.finishedRevision) return { ...previous, [id]: updated };
      if (!previous[id]) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }, [id, setRooms]);
  const changeDismissals = useCallback((change: (current: Dismissals) => Dismissals) => {
    setDismissals(change);
    updateStoredDismissals(change);
  }, [setDismissals]);
  const choose = useCallback((next?: Dismissal) => {
    if (next) changeDismissals(current => withDismissal(current, cardKey, next));
    // Another tab may have dismissed a newer card since.
    else changeDismissals(current => withoutDismissal(current, cardKey, saved => saved.revision === dismissal?.revision && saved.updatedAt === dismissal.updatedAt));
  }, [cardKey, changeDismissals, dismissal]);
  const replaceUpdate = useCallback<ReplaceUpdate>((previous, next) => {
    edit(current => current.update === previous ? { ...current, update: next } : current);
  }, [edit]);
  const finish = useCallback((finishedRevision: number) => {
    edit(current => current.finishedRevision === finishedRevision ? current : { ...current, finishedRevision });
  }, [edit]);
  const forget = useCallback(() => {
    changeDismissals(current => withoutDismissal(current, cardKey, saved => !saved.cleared));
    edit(() => ({}));
  }, [cardKey, changeDismissals, edit]);

  // The next lifecycle event can arrive before the session row has its new start time.
  const endedAt = session?.endedAt;
  useEffect(() => {
    if (!active || !sessionKey || !nativeAttention?.progress || running || !endedAt) return;
    edit(current => endedAt > (current.endedAt ?? 0) ? { ...current, endedAt } : current);
  }, [active, sessionKey, nativeAttention?.progress, running, endedAt, edit]);

  const readable = Boolean(active && session && sessionKey && nativeAttention?.progress && methods?.has('progressCard.get'));
  // Another chat, or this one begun anew: what was said is not about it
  useLayoutEffect(() => () => onPlan(null), [chatKey, onPlan]);
  const told = useRef<string | null>(null);
  const isListed = Boolean(session);
  // A line that is down, and the list of chats after it, keep what is shown until this chat can be read again
  useLayoutEffect(() => {
    if (!isListed) return;
    if ((told.current !== null && told.current !== id) || (!readable && connectionState === 'connected')) onPlan(null);
    told.current = id;
  }, [isListed, id, readable, connectionState, onPlan]);
  if (!readable || !session || !sessionKey || !nativeAttention || !methods || connectionState !== 'connected') return null;

  const writable = !legacyRead && nativeAttention.progressWrite && sessionWritable(session);
  return (
    <Source key={connectionEpoch + ':' + id} id={id} seen={seen} sessionKey={sessionKey} agentId={legacyRead ? undefined : agentId} running={running}
      startedAt={session.startedAt} endedAt={Math.max(endedAt ?? 0, room?.endedAt ?? 0)}
      runStartedAt={runStartedAt}
      refreshable={writable && methods.has('progressCard.refresh')} clearable={writable && methods.has('progressCard.put')}
      choice={dismissal} update={room?.update} replaceUpdate={replaceUpdate}
      finishedRevision={room?.finishedRevision} onFinish={finish}
      onChoose={choose} onClear={forget} onPlan={onPlan} />
  );
}

interface SourceProps {
  id: string;
  seen: RefObject<Map<string, SeenPlan[]>>;
  sessionKey: string;
  agentId?: string | null;
  startedAt?: number;
  endedAt: number;
  runStartedAt?: number | null;
  running: boolean;
  refreshable: boolean;
  clearable: boolean;
  choice?: Dismissal;
  update?: Update;
  replaceUpdate: ReplaceUpdate;
  finishedRevision?: number;
  onFinish: (revision: number) => void;
  onChoose: (choice?: Dismissal) => void;
  onClear: () => void;
  onPlan: (plan: SessionPlan | null) => void;
}

/** The versions of a plan this page has seen, the one on screen last. */
function withVersion(known: SeenPlan[], card: ProgressCard): SeenPlan[] {
  const steps = card.steps;
  const last = known[known.length - 1];
  if (!steps.length || (last && JSON.stringify(last.steps) === JSON.stringify(steps))) return known;
  return [...known, { at: card.updatedAt ?? Date.now(), steps, ...(last ? {} : { underWay: true }) }].slice(-MOST_SEEN);
}

function Source(props: SourceProps) {
  const {
    id, seen: seenByChat, sessionKey, agentId, startedAt, endedAt, runStartedAt, running, refreshable, clearable, choice,
    update, replaceUpdate, finishedRevision, onFinish, onChoose, onClear, onPlan,
  } = props;
  const { rpc } = useGateway();
  const { card, known, stale, confirmRevision, reload, recheck, target } = useProgressCard(sessionKey, { agentId, onClear });

  const updatedAt = card?.updatedAt;
  const fromOlderRun = updatedAt !== undefined && (updatedAt < (startedAt ?? 0) || (running && updatedAt <= endedAt));
  const runEnded = !running || fromOlderRun;
  const savedIn = choice && card ? savingRun(choice, card, props) : 'same';
  const newTask = choice && card && startsNewTask(choice, card, savedIn);
  useEffect(() => {
    if (!choice || !card) return;
    // The dismissed task goes on, in its own run or a later one. Later plans are compared with its latest.
    // While that run may be over, only a save from before its end is known to be its own.
    const beforeEnd = card.updatedAt !== undefined && card.updatedAt <= endedAt;
    const goesOn = card.revision > choice.revision
      && (savedIn !== 'same' || beforeEnd || (!runEnded && choice.idleRevision === undefined));
    if (newTask) onChoose(undefined);
    else if (goesOn) {
      onChoose({
        revision: card.revision, updatedAt: card.updatedAt, startedAt,
        observedThrough: Math.max(choice.observedThrough, card.updatedAt ?? Math.max(startedAt ?? 0, runStartedAt ?? 0)),
        idleRevision: beforeEnd ? card.revision : undefined,
        plan: card.steps.length ? toPlan(card.steps) : choice.plan,
      });
    } else if (!running && card.revision >= choice.revision && card.revision > (choice.idleRevision ?? 0)) {
      onChoose({ ...choice, idleRevision: card.revision });
    }
  }, [choice, card, newTask, savedIn, running, runEnded, startedAt, endedAt, runStartedAt, onChoose]);

  // Acceptance only queues a request. A newer saved revision confirms the response.
  const answered = update && update.status !== 'sending' && card && card.revision > update.baseline;
  useEffect(() => {
    if (answered) return replaceUpdate(update);
    if (update?.status !== 'waiting') return;
    const timer = setTimeout(() => {
      recheck();
      replaceUpdate(update, { ...update, status: 'late' });
    }, Math.max(0, update.deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [answered, update, recheck, replaceUpdate]);

  const summary = card && summarizeProgress(card);
  const ended = summary?.complete && runEnded ? card?.revision : undefined;
  // The next run can start before the session row says when, so a card seen finished stays finished.
  useEffect(() => {
    if (ended !== undefined) onFinish(ended);
  }, [ended, onFinish]);
  const finished = summary?.complete && (runEnded || card?.revision === finishedRevision);

  const dismissed = Boolean(choice) && !newTask;
  const paused = Boolean(summary?.current) && runEnded;
  const hidden = !card || !summary || finished || dismissed;
  const clears = clearable && runEnded;

  const [seen, setSeen] = useState<SeenPlan[]>(() => seenByChat.current.get(id) ?? []);
  const versions = card ? withVersion(seen, card) : seen;
  if (versions !== seen) setSeen(versions);
  useEffect(() => { seenByChat.current.set(id, versions); }, [seenByChat, id, versions]);

  // An agent at work saves its card again, so only a card whose run is over is cleared for every device.
  const dismiss = () => {
    if (!card) return;
    onChoose({
      revision: card.revision, updatedAt, startedAt,
      observedThrough: fromOlderRun ? updatedAt : Math.max(updatedAt ?? 0, startedAt || runStartedAt || 0),
      ...(card.steps.length ? { plan: toPlan(card.steps), cleared: clears } : {}),
    });
    // The gateway keeps a newer card. If it refuses or cannot be reached, the saved dismissal still hides this one.
    if (clears) void rpc('progressCard.put', { ...target.params, expectedRevision: card.revision }).catch(() => {});
  };
  const send = () => {
    if (card) void requestUpdate({ rpc, params: target.params, revision: card.revision, confirmRevision, pending: answered ? undefined : update, replaceUpdate });
  };
  // The plan goes out as a value that changes only when it does; what it can do is looked up when it is done.
  const actions = useRef({ dismiss, send, reload });
  useLayoutEffect(() => { actions.current = { dismiss, send, reload }; });

  const status = answered ? undefined : update?.status;
  const busy = status === 'sending' || status === 'waiting';
  const message = status && status in updateMessages ? updateMessages[status as keyof typeof updateMessages] : undefined;
  const askable = refreshable && !stale;
  const disabled = busy || !confirmRevision;
  const plan = useMemo<SessionPlan | null>(() => (hidden && !stale ? null : {
    card: hidden ? null : card, over: runEnded, paused, seen: versions, stale, clears,
    reload: () => actions.current.reload(),
    dismiss: () => actions.current.dismiss(),
    ...(askable ? { ask: { busy, again: Boolean(status) && !busy, message, disabled, send: () => actions.current.send() } } : {}),
  }), [hidden, stale, card, runEnded, paused, versions, clears, askable, busy, status, message, disabled]);
  // Before the first answer nothing is known, so what stands there stays.
  const settled = known || stale;
  useLayoutEffect(() => {
    if (settled) onPlan(plan);
  }, [settled, plan, onPlan]);
  return null;
}

const updateMessages = {
  late: 'No update yet.',
  terminal: 'The agent couldn’t update its plan.',
  failed: 'Couldn’t ask for an update.',
};

function newRefreshKey(): string {
  return crypto.randomUUID?.() ?? 'progress-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

interface UpdateRequest {
  rpc: ReturnType<typeof useGateway>['rpc'];
  params: { sessionKey: string; agentId?: string };
  revision: number;
  confirmRevision: ((revision: number) => boolean) | undefined;
  pending?: Update;
  replaceUpdate: ReplaceUpdate;
}

async function requestUpdate({ rpc, params, revision, confirmRevision, pending, replaceUpdate }: UpdateRequest) {
  if (pending?.status === 'sending' || pending?.status === 'waiting' || !confirmRevision?.(revision)) return;
  const idempotencyKey = pending?.idempotencyKey ?? newRefreshKey();
  const attempt: Update = { idempotencyKey, baseline: Math.max(revision, pending?.baseline ?? 0), status: 'sending' };
  replaceUpdate(pending, attempt);
  try {
    const response = await rpc('progressCard.refresh', { ...params, idempotencyKey }) as {
      status?: unknown; revision?: unknown;
    } | null;
    const baseline = response?.revision;
    if (response?.status === 'accepted' && typeof baseline === 'number' && Number.isSafeInteger(baseline) && baseline > 0) {
      replaceUpdate(attempt, {
        idempotencyKey, status: 'waiting', baseline: Math.max(attempt.baseline, baseline), deadline: Date.now() + 30_000,
      });
      return;
    }
  } catch (error) {
    const details = isGatewayRefusal(error) ? error.details : null;
    if (details && typeof details === 'object' && 'code' in details && details.code === 'PROGRESS_CARD_REFRESH_TERMINAL') {
      replaceUpdate(attempt, { status: 'terminal', baseline: revision });
      return;
    }
  }
  // Otherwise the gateway may have accepted the request before the connection failed.
  replaceUpdate(attempt, { ...attempt, status: 'failed' });
}
