import { createContext, useCallback, useContext, useEffect, useId, useState } from 'react';
import type { Dispatch, PropsWithChildren, SetStateAction } from 'react';
import { ChevronDown, ChevronUp, RefreshCw, X } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { useGateway } from '@/contexts/GatewayContext';
import { writable as sessionWritable } from '@/features/chat/intervention';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { isGatewayRefusal } from '@/lib/gatewayRequestError';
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
  idleRevision?: number;
}

function startsNewTask(choice: Choice, card: ProgressCard, { startedAt = 0, endedAt, runStartedAt, running }: SessionProgressProps) {
  // Revisions only grow for one progress store. A lower one means the store was reset or replaced,
  // so the dismissed card is gone and this one is new.
  if (card.revision < choice.revision) return true;
  if (card.revision === choice.revision) return false;
  const { idleRevision, observedThrough } = choice;
  const { updatedAt } = card;
  // A local clock can start after the first save. Use gateway times regardless of when the read finished.
  if (updatedAt !== undefined) {
    if (startedAt > observedThrough) return updatedAt >= startedAt;
    if (running && endedAt && endedAt >= observedThrough) return updatedAt > endedAt;
  }
  if (idleRevision !== undefined && card.revision <= idleRevision) return false;
  const start = idleRevision === undefined ? startedAt || runStartedAt || 0 : Math.max(startedAt, runStartedAt ?? 0);
  if (updatedAt !== undefined && updatedAt < start) return false;
  return start > observedThrough || (running && idleRevision !== undefined);
}

type Update = { baseline: number } & (
  | { status: 'waiting'; idempotencyKey: string; deadline: number }
  | { status: 'sending' | 'failed' | 'late'; idempotencyKey: string }
  | { status: 'terminal'; idempotencyKey?: never }
);

interface Room {
  choice?: Choice;
  update?: Update;
  endedAt?: number;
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
      if (updated.choice || updated.update || updated.endedAt) return { ...previous, [id]: updated };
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

  // The next lifecycle event can arrive before the session row has its new start time.
  const endedAt = session?.endedAt;
  useEffect(() => {
    if (!active || !sessionKey || !nativeAttention?.progress || running || !endedAt) return;
    edit(current => endedAt > (current.endedAt ?? 0) ? { ...current, endedAt } : current);
  }, [active, sessionKey, nativeAttention?.progress, running, endedAt, edit]);

  if (!active || !session || !sessionKey || connectionState !== 'connected' ||
      !nativeAttention?.progress || !methods?.has('progressCard.get')) return null;

  const writable = !legacyRead && nativeAttention.progressWrite && methods.has('progressCard.refresh') && sessionWritable(session);
  return (
    <SessionProgress key={connectionEpoch + ':' + id} sessionKey={sessionKey} agentId={legacyRead ? undefined : agentId} running={running}
      startedAt={session.startedAt} endedAt={Math.max(endedAt ?? 0, room?.endedAt ?? 0)}
      runStartedAt={runStartedAt} compact={compact} writable={writable}
      choice={room?.choice} update={room?.update} replaceUpdate={replaceUpdate}
      onChoose={choose} onClear={forget} />
  );
}

interface SessionProgressProps {
  sessionKey: string;
  agentId?: string | null;
  startedAt?: number;
  endedAt: number;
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

function SessionProgress(props: SessionProgressProps) {
  const {
    sessionKey, agentId, startedAt, endedAt, runStartedAt, running, compact, writable, choice,
    update, replaceUpdate, onChoose, onClear,
  } = props;
  const { card, stale, confirmRevision, reload, recheck, target } = useProgressCard(sessionKey, { agentId, onClear });
  const detailsId = useId();

  const newTask = choice && card && startsNewTask(choice, card, props);
  useEffect(() => {
    if (!choice || !card) return;
    if (newTask) onChoose(undefined);
    else if (!running && choice.idleRevision !== card.revision) {
      onChoose({ ...choice, idleRevision: card.revision });
    }
  }, [choice, card, newTask, running, onChoose]);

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

  const mode = newTask ? undefined : choice?.mode;
  if (!card || mode === 'dismissed') return stale ? <ProgressReadError reload={reload} /> : null;
  const { updatedAt } = card;
  const fromOlderRun = updatedAt !== undefined && (updatedAt < (startedAt ?? 0) || (running && updatedAt <= endedAt));
  const choose = (mode: Choice['mode']) => onChoose({
    mode, revision: card.revision,
    observedThrough: fromOlderRun ? updatedAt : Math.max(updatedAt ?? 0, startedAt || runStartedAt || 0),
  });
  const { done, complete, current, headline } = summarizeProgress(card);
  const paused = !!current && (!running || fromOlderRun);
  const open = mode ? mode === 'open' : !(compact || complete || paused || fromOlderRun);
  const updated = updatedAt ? new Date(updatedAt) : null;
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
            {writable && !stale && <RequestUpdate revision={card.revision} confirmRevision={confirmRevision} params={target.params}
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
  confirmRevision: ((revision: number) => boolean) | undefined;
  pending?: Update;
  replaceUpdate: ReplaceUpdate;
}

const updateMessages = {
  late: 'No update yet.',
  terminal: 'The agent couldn’t update this card.',
  failed: 'Couldn’t request an update.',
};

function newRefreshKey(): string {
  return crypto.randomUUID?.() ?? 'progress-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

function RequestUpdate({ params, revision, confirmRevision, pending, replaceUpdate }: RequestProps) {
  const { rpc } = useGateway();
  const status = pending?.status;
  const busy = status === 'sending' || status === 'waiting';

  async function request() {
    if (busy || !confirmRevision?.(revision)) return;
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

  const label = busy ? 'Waiting for a progress update'
    : pending ? 'Retry progress update' : 'Ask agent for a progress update';
  return (
    <>
      {status && !busy && (
        <span className="order-last basis-full px-2 pb-1 text-muted-foreground" role="status">
          {updateMessages[status]}
        </span>
      )}
      <button type="button" aria-label={label} title={label} className="progress-ask progress-request" onClick={request} disabled={busy || !confirmRevision}>
        <RefreshCw size={14} className={busy ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
        <span>{busy ? 'Waiting' : pending ? 'Retry update' : 'Ask for update'}</span>
      </button>
    </>
  );
}
