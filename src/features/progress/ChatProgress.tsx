import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState } from 'react';
import type { Dispatch, PropsWithChildren, SetStateAction } from 'react';
import { ChevronDown, ChevronUp, RefreshCw, X } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { useGateway } from '@/contexts/GatewayContext';
import { writable as sessionWritable } from '@/features/chat/intervention';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { isGatewayRefusal } from '@/lib/gatewayRequestError';
import { getSessionKey, type Session } from '@/types';
import { progressTarget, summarizeProgress, type ProgressCard } from './cardModel';
import {
  DISMISSALS_KEY, readDismissals, updateStoredDismissals, withDismissal, withoutDismissal, type Dismissal, type Dismissals,
} from './dismissals';
import { continuesPlan, sharesMostSteps, toPlan } from './plan';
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

interface Choice extends Dismissal {
  mode: 'open' | 'closed' | 'dismissed';
}

type Run = Pick<SessionProgressProps, 'startedAt' | 'endedAt' | 'runStartedAt' | 'running'>;

/** The run that saved a card newer than the choice: the one the choice was made in, a later one, or no way to tell. */
function savingRun(choice: Choice, card: ProgressCard, { startedAt = 0, endedAt, runStartedAt, running }: Run): 'same' | 'later' | 'unknown' {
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

function startsNewTask(choice: Choice, card: ProgressCard, run: ReturnType<typeof savingRun>) {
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
  choice?: Choice;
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
}

const ProgressContext = createContext<ProgressState | null>(null);

// A resize replaces the chat panel, but the gateway may still be processing a request.
export function ChatProgressProvider({ children }: PropsWithChildren) {
  const [rooms, setRooms] = useState<Rooms>({});
  const [dismissals, setDismissals] = useState(readDismissals);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === DISMISSALS_KEY || event.key === null) setDismissals(readDismissals());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const state = useMemo(() => ({ rooms, setRooms, dismissals, setDismissals }), [rooms, dismissals]);
  return <ProgressContext.Provider value={state}>{children}</ProgressContext.Provider>;
}

export function ChatProgress({ active, session, agentId, runStartedAt, compact, running }: Props) {
  const { nativeAttention, methods, connectionState, connectionEpoch } = useGateway();
  const state = useContext(ProgressContext);
  if (!state) throw new Error('ChatProgress must be used within ChatProgressProvider');
  const { rooms, setRooms, dismissals, setDismissals } = state;
  const sessionKey = session && getSessionKey(session);
  const legacyRead = Boolean(sessionKey && agentId && !getSessionAgentId(sessionKey) && !nativeAttention?.progressAgentScope);
  const id = JSON.stringify([sessionKey, session?.sessionId, agentId, legacyRead]);
  const room = rooms[id];
  const cardKey = sessionKey ? progressTarget(sessionKey, legacyRead ? undefined : agentId).key : '';
  const dismissal = Object.hasOwn(dismissals, cardKey) ? dismissals[cardKey] : undefined;
  const choice = useMemo<Choice | undefined>(() => dismissal ? { ...dismissal, mode: 'dismissed' } : room?.choice, [dismissal, room?.choice]);

  // Acknowledgements can arrive after a clear or after another room is opened.
  const edit = useCallback((change: (current: Room) => Room) => {
    setRooms(previous => {
      const current = previous[id] ?? {};
      const updated = change(current);
      if (current === updated) return previous;
      if (updated.choice || updated.update || updated.endedAt || updated.finishedRevision) return { ...previous, [id]: updated };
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
  const choose = useCallback((next?: Choice) => {
    if (next?.mode === 'dismissed') {
      const { revision, updatedAt, observedThrough, startedAt, idleRevision, plan, cleared } = next;
      changeDismissals(current => withDismissal(current, cardKey, {
        revision, updatedAt, observedThrough, startedAt, idleRevision, plan, cleared,
      }));
      edit(current => current.choice ? { ...current, choice: undefined } : current);
    } else {
      // Another tab may have dismissed a newer card since.
      changeDismissals(current => withoutDismissal(current, cardKey, saved => saved.revision === dismissal?.revision && saved.updatedAt === dismissal.updatedAt));
      edit(current => ({ ...current, choice: next }));
    }
  }, [cardKey, changeDismissals, dismissal, edit]);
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

  if (!active || !session || !sessionKey || connectionState !== 'connected' ||
      !nativeAttention?.progress || !methods?.has('progressCard.get')) return null;

  const writable = !legacyRead && nativeAttention.progressWrite && sessionWritable(session);
  return (
    <SessionProgress key={connectionEpoch + ':' + id} sessionKey={sessionKey} agentId={legacyRead ? undefined : agentId} running={running}
      startedAt={session.startedAt} endedAt={Math.max(endedAt ?? 0, room?.endedAt ?? 0)}
      runStartedAt={runStartedAt} compact={compact}
      refreshable={writable && methods.has('progressCard.refresh')} clearable={writable && methods.has('progressCard.put')}
      choice={choice} update={room?.update} replaceUpdate={replaceUpdate}
      finishedRevision={room?.finishedRevision} onFinish={finish}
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
  refreshable: boolean;
  clearable: boolean;
  choice?: Choice;
  update?: Update;
  replaceUpdate: ReplaceUpdate;
  finishedRevision?: number;
  onFinish: (revision: number) => void;
  onChoose: (choice?: Choice) => void;
  onClear: () => void;
}

function SessionProgress(props: SessionProgressProps) {
  const {
    sessionKey, agentId, startedAt, endedAt, runStartedAt, running, compact, refreshable, clearable, choice,
    update, replaceUpdate, finishedRevision, onFinish, onChoose, onClear,
  } = props;
  const { rpc } = useGateway();
  const { card, stale, confirmRevision, reload, recheck, target } = useProgressCard(sessionKey, { agentId, onClear });
  const detailsId = useId();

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
    else if (choice.mode === 'dismissed' && goesOn) {
      onChoose({
        mode: 'dismissed', revision: card.revision, updatedAt: card.updatedAt, startedAt,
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

  const mode = newTask ? undefined : choice?.mode;
  if (!card || !summary || finished || mode === 'dismissed') return stale ? <ProgressReadError reload={reload} /> : null;
  const choose = (mode: Choice['mode'], dismissed?: Pick<Choice, 'plan' | 'cleared'>) => onChoose({
    mode, revision: card.revision, updatedAt, startedAt,
    observedThrough: fromOlderRun ? updatedAt : Math.max(updatedAt ?? 0, startedAt || runStartedAt || 0),
    ...dismissed,
  });
  // An agent at work saves its card again, so only a card whose run is over is cleared for every device.
  const clears = clearable && runEnded;
  const dismiss = () => {
    choose('dismissed', card.steps.length ? { plan: toPlan(card.steps), cleared: clears } : undefined);
    // The gateway keeps a newer card. If it refuses or cannot be reached, the saved dismissal still hides this one.
    if (clears) void rpc('progressCard.put', { ...target.params, expectedRevision: card.revision }).catch(() => {});
  };
  const { done, complete, current, headline } = summary;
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
            {refreshable && !stale && <RequestUpdate revision={card.revision} confirmRevision={confirmRevision} params={target.params}
              pending={answered ? undefined : update} replaceUpdate={replaceUpdate} />}
            <button type="button" className="progress-ask" aria-label="Dismiss task progress"
              title={clears ? 'Clear this progress card on all devices' : 'Hide progress for this task'} onClick={dismiss}>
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
