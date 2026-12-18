import { useCallback, useEffect, useId, useState } from 'react';
import { ChevronDown, ChevronUp, RefreshCw, X } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { useGateway } from '@/contexts/GatewayContext';
import { getSessionKey, type Session } from '@/types';
import { summarizeProgress } from './cardModel';
import { ProgressDetails } from './ProgressDetails';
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

export function ChatProgress({ active, session, agentId, runStartedAt, compact, running }: Props) {
  const { nativeAttention, methods, connectionState } = useGateway();
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const sessionKey = session && getSessionKey(session);
  const id = JSON.stringify([sessionKey, session?.sessionId, agentId]);
  const choose = useCallback((choice: Choice) => {
    setChoices(previous => ({ ...previous, [id]: choice }));
  }, [id]);
  const forget = useCallback(() => {
    setChoices(previous => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }, [id]);

  if (!active || !session || !sessionKey || connectionState !== 'connected' ||
      !nativeAttention?.progress || !methods?.has('progressCard.get')) return null;

  const writable = nativeAttention.progressWrite && methods.has('progressCard.refresh') &&
    !session.sendDisabledReason && (!session.invitedAccess || session.invitedAccess === 'send');
  return (
    <SessionProgress key={id} sessionKey={sessionKey} agentId={agentId} running={running}
      startedAt={session.startedAt} runStartedAt={runStartedAt} compact={compact} writable={writable} choice={choices[id]}
      onChoose={choose} onClear={forget} />
  );
}

interface SessionProgressProps {
  sessionKey: string;
  agentId?: string | null;
  startedAt?: number;
  runStartedAt?: number | null;
  running: boolean;
  compact: boolean;
  writable: boolean;
  choice?: Choice;
  onChoose: (choice: Choice) => void;
  onClear: () => void;
}

function SessionProgress({
  sessionKey, agentId, startedAt, runStartedAt, running, compact, writable, choice, onChoose, onClear,
}: SessionProgressProps) {
  const { card, stale, reload, target } = useProgressCard(sessionKey, { agentId, onClear });
  const detailsId = useId();

  // OpenClaw can overwrite a session's card without clearing it between runs.
  // The local clock may begin mid-run, so only a later start can end a choice.
  const latestStart = Math.max(startedAt ?? 0, runStartedAt ?? 0);
  const newTask = choice && card && card.revision > choice.revision &&
    (card.updatedAt === undefined || card.updatedAt >= latestStart) && (
      latestStart > choice.observedThrough ||
      (running && choice.idleRevision !== undefined && card.revision > choice.idleRevision)
    );
  useEffect(() => {
    if (!choice || !card) return;
    if (newTask) onClear();
    else if (!running && choice.idleRevision !== card.revision) {
      onChoose({ ...choice, idleRevision: card.revision });
    }
  }, [choice, card, newTask, running, onClear, onChoose]);

  const mode = newTask ? undefined : choice?.mode;
  if (!card || mode === 'dismissed') return null;
  const choose = (mode: Choice['mode']) => onChoose({
    mode, revision: card.revision, observedThrough: Math.max(card.updatedAt ?? 0, runStartedAt ?? 0),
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
            {writable && !stale && <RequestUpdate revision={card.revision} params={target.params} reload={reload} />}
            <button type="button" className="progress-ask" aria-label="Dismiss task progress"
              title="Hide progress for this task" onClick={() => choose('dismissed')}>
              <X size={15} aria-hidden="true" />
            </button>
          </div>
          <span className="sr-only" role="status">{count && count + ' steps complete. '}{paused && 'Paused. '}{headline}</span>
          {stale && <div role="status" className="flex items-center gap-2 px-3 pb-1 text-muted-foreground">
            Progress may be out of date.
            <button type="button" className="min-h-8 cursor-pointer underline" onClick={reload}>Retry</button>
          </div>}
          {open && <ProgressDetails id={detailsId} card={card} paused={paused} />}
        </section>
      </div>
    </div>
  );
}

interface Update {
  baseline: number;
  idempotencyKey: string;
  status: 'sending' | 'waiting' | 'failed' | 'late';
}

interface RequestProps {
  params: { sessionKey: string; agentId?: string };
  revision: number;
  reload: () => void;
}

function RequestUpdate({ params, revision, reload }: RequestProps) {
  const { rpc } = useGateway();
  const [update, setUpdate] = useState<Update | null>(null);
  const pending = update && (update.status === 'sending' || revision <= update.baseline) ? update : null;
  const busy = pending?.status === 'sending' || pending?.status === 'waiting';

  // Acceptance only queues a request. A newer saved revision confirms the response.
  useEffect(() => {
    if (pending?.status !== 'waiting') return;
    const timer = setTimeout(() => {
      reload();
      setUpdate({ ...pending, status: 'late' });
    }, 30_000);
    return () => clearTimeout(timer);
  }, [pending, reload]);

  async function request() {
    if (busy) return;
    const idempotencyKey = pending?.idempotencyKey ?? crypto.randomUUID?.() ??
      'progress-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    const attempt = { idempotencyKey, baseline: revision };
    setUpdate({ ...attempt, status: 'sending' });
    try {
      const response = await rpc('progressCard.refresh', { ...params, idempotencyKey }) as {
        status?: unknown; revision?: unknown;
      } | null;
      const baseline = response?.revision;
      if (response?.status === 'accepted' && typeof baseline === 'number' && Number.isSafeInteger(baseline) && baseline > 0) {
        setUpdate({ idempotencyKey, status: 'waiting', baseline });
      } else {
        setUpdate({ ...attempt, status: 'failed' });
      }
    } catch {
      setUpdate({ ...attempt, status: 'failed' });
    }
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
