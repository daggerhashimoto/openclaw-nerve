import { createContext, useCallback, useContext, useEffect, useId, useState } from 'react';
import type { Dispatch, PropsWithChildren, SetStateAction } from 'react';
import { ChevronDown, ChevronUp, RefreshCw, X } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { useGateway } from '@/contexts/GatewayContext';
import { writable as sessionWritable } from '@/features/chat/intervention';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { getSessionKey, type Session } from '@/types';
import { summarizeProgress, type ProgressCard } from './cardModel';
import { ProgressDetails, ProgressReadError } from './ProgressDetails';
import { useProgressCard } from './useProgressCard';

interface Props {
  active: boolean;
  session?: Session;
  agentId?: string | null;
  runStartedAt?: number | null;
  compact: boolean;
  running: boolean;
}

interface Choice {
  mode: 'open' | 'closed' | 'dismissed';
  revision: number;
  observedThrough: number;
  idle?: { revision: number; earlySave: boolean };
}

function startsNewTask(choice: Choice, card: ProgressCard, taskStart: number, running: boolean, startedAt?: number) {
  if (card.revision <= choice.revision) return false;
  const { idle } = choice;
  // The local clock can start after the first save while the session list still shows the previous run.
  const freshStart = startedAt && startedAt > choice.observedThrough;
  if (running && !freshStart && idle?.earlySave && card.revision === idle.revision) return true;
  if (card.updatedAt !== undefined && card.updatedAt < taskStart) return false;
  if (card.updatedAt === undefined && idle && card.revision <= idle.revision) return false;
  return taskStart > choice.observedThrough || (running && !!idle && card.revision > idle.revision);
}

type Update = { baseline: number; idempotencyKey: string } & (
  | { status: 'waiting'; deadline: number }
  | { status: 'sending' | 'failed' | 'late' }
);

interface Room {
  choice?: Choice;
  update?: Update;
}

type ReplaceUpdate = (previous: Update | undefined, next?: Update) => void;

type Rooms = Record<string, Room>;
const RoomsContext = createContext<[Rooms, Dispatch<SetStateAction<Rooms>>] | null>(null);

// A resize replaces the chat panel, but the gateway may still be processing a request.
export function ChatProgressProvider({ children }: PropsWithChildren) {
  const rooms = useState<Rooms>({});
  return <RoomsContext.Provider value={rooms}>{children}</RoomsContext.Provider>;
}

export function ChatProgress({ active, session, agentId, runStartedAt, compact, running }: Props) {
  const { nativeAttention, methods, connectionState, connectionEpoch } = useGateway();
  const state = useContext(RoomsContext);
  if (!state) throw new Error('ChatProgress must be used within ChatProgressProvider');
  const [rooms, setRooms] = state;
  const sessionKey = session && getSessionKey(session);
  const legacyRead = Boolean(sessionKey && agentId && !getSessionAgentId(sessionKey) && !nativeAttention?.progressAgentScope);
  const id = JSON.stringify([sessionKey, session?.sessionId, agentId, legacyRead]);
  const room = rooms[id];

  // Acknowledgements can arrive after a clear or after another room is opened.
  const edit = useCallback((change: (current: Room) => Room) => {
    setRooms(previous => {
      const current = previous[id] ?? {};
      const updated = change(current);
      if (current === updated) return previous;
      if (updated.choice || updated.update) return { ...previous, [id]: updated };
      if (!previous[id]) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }, [id, setRooms]);
  const choose = useCallback((choice?: Choice) => {
    edit(current => ({ ...current, choice }));
  }, [edit]);
  const replaceUpdate = useCallback<ReplaceUpdate>((previous, next) => {
    edit(current => current.update === previous ? { ...current, update: next } : current);
  }, [edit]);
  const forget = useCallback(() => edit(() => ({})), [edit]);

  if (!active || !session || !sessionKey || connectionState !== 'connected' ||
      !nativeAttention?.progress || !methods?.has('progressCard.get')) return null;

  const writable = !legacyRead && nativeAttention.progressWrite && methods.has('progressCard.refresh') && sessionWritable(session);
  return (
    <SessionProgress key={connectionEpoch + ':' + id} sessionKey={sessionKey} agentId={legacyRead ? undefined : agentId} running={running}
      startedAt={session.startedAt} endedAt={session.endedAt} runStartedAt={runStartedAt} compact={compact} writable={writable}
      choice={room?.choice} update={room?.update} replaceUpdate={replaceUpdate}
      onChoose={choose} onClear={forget} />
  );
}

interface SessionProgressProps {
  sessionKey: string;
  agentId?: string | null;
  startedAt?: number;
  endedAt?: number;
  runStartedAt?: number | null;
  running: boolean;
  compact: boolean;
  writable: boolean;
  choice?: Choice;
  update?: Update;
  replaceUpdate: ReplaceUpdate;
  onChoose: (choice?: Choice) => void;
  onClear: () => void;
}

function SessionProgress({
  sessionKey, agentId, startedAt, endedAt, runStartedAt, running, compact, writable, choice,
  update, replaceUpdate, onChoose, onClear,
}: SessionProgressProps) {
  const { card, stale, reload, target } = useProgressCard(sessionKey, { agentId, onClear });
  const detailsId = useId();

  // A fresh session start outranks a later local observation. After idle, the
  // session list can still describe the previous run when a new one starts.
  const oldSessionStart = choice?.idle && startedAt && startedAt <= choice.observedThrough;
  const taskStart = oldSessionStart ? Math.max(startedAt, runStartedAt ?? 0) : startedAt || runStartedAt || 0;
  const newTask = choice && card && startsNewTask(choice, card, taskStart, running, startedAt);
  useEffect(() => {
    if (!choice || !card) return;
    if (newTask) onChoose(undefined);
    else if (!running && choice.idle?.revision !== card.revision) {
      const afterEnd = endedAt ? (card.updatedAt ?? 0) > endedAt : !taskStart;
      const earlySave = afterEnd && !!choice.idle && card.revision > choice.idle.revision;
      onChoose({ ...choice, idle: { revision: card.revision, earlySave } });
    }
  }, [choice, card, newTask, running, taskStart, endedAt, onChoose]);

  // Acceptance only queues a request. A newer saved revision confirms the response.
  const answered = update && update.status !== 'sending' && card && card.revision > update.baseline;
  useEffect(() => {
    if (answered) replaceUpdate(update);
  }, [answered, update, replaceUpdate]);

  const mode = newTask ? undefined : choice?.mode;
  if (mode === 'dismissed') return null;
  if (!card) return stale ? <ProgressReadError reload={reload} /> : null;
  const choose = (mode: Choice['mode']) => onChoose({
    mode, revision: card.revision, observedThrough: Math.max(card.updatedAt ?? 0, taskStart),
  });
  const { done, complete, current, headline } = summarizeProgress(card);
  const fromOlderRun = !!startedAt && !!card.updatedAt && card.updatedAt < startedAt;
  const paused = !!current && (!running || fromOlderRun);
  const open = mode ? mode === 'open' : !(compact || complete || paused || fromOlderRun);
  const updated = card.updatedAt ? new Date(card.updatedAt) : null;
  const count = card.steps.length ? done + '/' + card.steps.length : '';
  const Chevron = open ? ChevronDown : ChevronUp;

  return (
    <div className="flex max-h-[60%] min-h-0 flex-col px-3 pt-1.5 sm:px-6">
      <div className="relative flex min-h-0 flex-col pl-6">
        <Pane className="absolute left-0 top-3" size="sm" state={running && !fromOlderRun && !complete && !stale ? 'live' : 'off'} />
        <section className="task-progress" aria-label="Task progress">
          <div className="flex min-w-0 shrink-0 flex-wrap items-center px-1">
            <button type="button" className="progress-toggle" aria-expanded={open} aria-controls={open ? detailsId : undefined}
              aria-label={open ? 'Collapse task progress' : 'Expand task progress'} onClick={() => choose(open ? 'closed' : 'open')}>
              <Chevron size={14} className="shrink-0" aria-hidden="true" />
              <span className="progress-title font-medium"><span>Task </span>progress</span>
              {count && <span className="shrink-0 font-mono tabular text-muted-foreground">{count}</span>}
              {paused && <span className="progress-paused shrink-0 text-muted-foreground">Paused</span>}
              {!open && <span className="truncate text-muted-foreground">{headline}</span>}
            </button>
            {updated && <time className="progress-time font-mono tabular text-muted-foreground"
              dateTime={updated.toISOString()} title={'Updated ' + updated.toLocaleString()}>
              {updated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </time>}
            {writable && !stale && <RequestUpdate revision={card.revision} params={target.params} reload={reload}
              pending={answered ? undefined : update} replaceUpdate={replaceUpdate} />}
            <button type="button" className="progress-ask" aria-label="Dismiss task progress"
              title="Hide progress for this task" onClick={() => choose('dismissed')}>
              <X size={15} aria-hidden="true" />
            </button>
          </div>
          <span className="sr-only" role="status">{count && count + ' steps complete. '}{paused && 'Paused. '}{headline}</span>
          {stale && <ProgressReadError reload={reload} hasCard />}
          {open && <ProgressDetails id={detailsId} card={card} paused={paused} />}
        </section>
      </div>
    </div>
  );
}

interface RequestProps {
  params: { sessionKey: string; agentId?: string };
  revision: number;
  reload: () => void;
  pending?: Update;
  replaceUpdate: ReplaceUpdate;
}

function RequestUpdate({ params, revision, reload, pending, replaceUpdate }: RequestProps) {
  const { rpc } = useGateway();
  const busy = pending?.status === 'sending' || pending?.status === 'waiting';

  useEffect(() => {
    if (pending?.status !== 'waiting') return;
    const timer = setTimeout(() => {
      reload();
      replaceUpdate(pending, { ...pending, status: 'late' });
    }, Math.max(0, pending.deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [pending, reload, replaceUpdate]);

  async function request() {
    if (busy) return;
    const idempotencyKey = pending?.idempotencyKey ?? crypto.randomUUID?.() ??
      'progress-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    const attempt: Update = { idempotencyKey, baseline: revision, status: 'sending' };
    replaceUpdate(pending, attempt);
    try {
      const response = await rpc('progressCard.refresh', { ...params, idempotencyKey }) as {
        status?: unknown; revision?: unknown;
      } | null;
      const baseline = response?.revision;
      if (response?.status === 'accepted' && typeof baseline === 'number' && Number.isSafeInteger(baseline) && baseline > 0) {
        replaceUpdate(attempt, { idempotencyKey, status: 'waiting', baseline, deadline: Date.now() + 30_000 });
        return;
      }
    } catch {
      // The gateway may have accepted the request before the connection failed.
    }
    replaceUpdate(attempt, { ...attempt, status: 'failed' });
  }

  const label = busy ? 'Waiting for a progress update'
    : pending ? 'Retry progress update' : 'Ask agent for a progress update';
  return (
    <>
      {pending && !busy && (
        <span className="order-last basis-full px-2 pb-1 text-muted-foreground" role="status">
          {pending.status === 'failed' ? 'Couldn’t request an update.' : 'No update yet.'}
        </span>
      )}
      <button type="button" aria-label={label} title={label} className="progress-ask progress-request" onClick={request} disabled={busy}>
        <RefreshCw size={14} className={busy ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
        <span>{busy ? 'Waiting' : pending ? 'Retry update' : 'Ask for update'}</span>
      </button>
    </>
  );
}
