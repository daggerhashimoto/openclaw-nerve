import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Session } from '@/types';
import { getSessionKey } from '@/types';
import { contextPercent, fmtK } from '@/lib/formatting';
import { DEFAULT_CONTEXT_LIMIT } from '@/lib/constants';
import { cn } from '@/lib/utils';
import { useMinute } from '@/hooks/useMinute';
import { formatDayClock } from '@/lib/timeWords';
import { isSessionLive, paneStateFor, paneStateLabel } from '@/lib/paneState';
import { getRootAgentId } from './sessionKeys';
import { getSessionType } from './sessionTree';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';
import { ProgressPreview } from '@/features/progress/ProgressPreview';

/** How long the pointer or the focus rests on a row before its card opens. */
const OPEN_AFTER_MS = 500;

interface SessionInfoPanelProps {
  session: Session;
  running?: boolean;
  /** The start of a reply nobody has read. */
  preview?: string;
  /** What it does right now, in words, while it works. */
  doing?: ReactNode;
  /** Its tokens with what it has written in this run, when that is more than its total. */
  tokens?: number;
  className?: string;
  children: ReactNode;
}

interface InfoRowProps {
  label: string;
  value: ReactNode;
  /** Counts and times. */
  mono?: boolean;
}

function InfoRow({ label, value, mono = false }: InfoRowProps) {
  return (
    <div className="chat-card-row">
      <span className="type-small shrink-0">{label}</span>
      <span className={cn('min-w-0 truncate text-right', mono ? 'type-mono text-foreground' : 'type-small text-foreground')}>{value}</span>
    </div>
  );
}

/**
 * A row of the agents list and the card that opens beside the panel when the pointer or the focus
 * rests on it: the reply nobody has read, its model, its tokens and what it does. The row itself
 * only has room for one word, so what it leaves out is here.
 */
export const SessionInfoPanel = memo(function SessionInfoPanel({
  session, running: runningProp, preview, doing, tokens, className, children,
}: SessionInfoPanelProps) {
  const [hover, setHover] = useState<'idle' | 'pending' | 'open'>('idle');
  const now = useMinute();
  const triggerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const hovering = hover !== 'idle';
  const open = hover === 'open';
  const dismiss = useCallback(() => setHover('idle'), []);

  const pending = hover === 'pending';

  // The open delay follows the pending state, not the hover as a whole, so a leave and a
  // re-enter that React batches together (open, idle, pending) still arm a fresh timer.
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      setHover(current => current === 'pending' ? 'open' : current);
    }, OPEN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [pending]);

  useEffect(() => {
    if (!hovering) return;
    // A session row can change under the pointer without delivering a mouseleave.
    const handleMove = (event: PointerEvent) => {
      if (!triggerRef.current?.contains(event.target as Node)) dismiss();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    document.addEventListener('pointermove', handleMove, true);
    document.addEventListener('keydown', handleKey);
    // The card stands beside a place in the list, so it goes when the list moves
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(triggerRef.current)) dismiss();
    };
    document.addEventListener('scroll', handleScroll, true);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointermove', handleMove, true);
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('blur', dismiss);
    };
  }, [hovering, dismiss]);

  // Beside the panel, level with the row, so it covers no other row. Without room there, under the row.
  useLayoutEffect(() => {
    const card = cardRef.current;
    const trigger = triggerRef.current;
    if (!open || !card || !trigger) return;
    const place = () => {
      const row = trigger.getBoundingClientRect();
      const panel = trigger.closest('.side-panel')?.getBoundingClientRect() ?? row;
      const { offsetWidth: width, offsetHeight: height } = card;
      const beside = panel.left - width - 12;
      const roomBeside = beside >= 8;
      const left = roomBeside ? beside : Math.max(8, Math.min(row.left, window.innerWidth - width - 8));
      const top = Math.max(8, Math.min(roomBeside ? row.top - 6 : row.bottom + 4, window.innerHeight - height - 14));
      // A gutter kept for the page's scrollbar moves the place that left: 0 names
      card.style.left = '0';
      card.style.top = '0';
      const origin = card.getBoundingClientRect();
      card.style.left = `${left - origin.left}px`;
      card.style.top = `${top - origin.top}px`;
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(card);
    return () => observer.disconnect();
  }, [open]);

  /* For cron/subagent sessions, resolve the actual model used */
  const [actualModel, setActualModel] = useState<string | null>(null);
  const sessionKey = getSessionKey(session);
  const sessionType = getSessionType(sessionKey);

  useEffect(() => {
    if (!open) return;
    if (sessionType === 'main') return;

    let cancelled = false;

    if (sessionType === 'cron') {
      // Cron parent: extract jobId from key, look up cron job for payload.model
      const jobIdMatch = sessionKey.match(/:cron:([^:]+)$/);
      if (jobIdMatch) {
        fetchGatewayRoute('/api/crons')
          .then(r => r.json())
          .then((data: { ok: boolean; result?: { jobs?: Array<{ id: string; payload?: { model?: string } }>; details?: { jobs?: Array<{ id: string; payload?: { model?: string } }> } } }) => {
            if (cancelled || !data.ok) return;
            const jobs = data.result?.jobs || data.result?.details?.jobs || [];
            const job = jobs.find(j => j.id === jobIdMatch[1]);
            if (job?.payload?.model) setActualModel(job.payload.model);
          })
          .catch(() => {});
      }
    } else {
      // Cron-run or subagent: read model from transcript
      const parts = sessionKey.split(':');
      const sessionId = parts[parts.length - 1];
      if (sessionId && /^[0-9a-f-]{36}$/.test(sessionId)) {
        const rootId = getRootAgentId(sessionKey);
        const query = rootId && rootId !== 'main' ? `?agentId=${encodeURIComponent(rootId)}` : '';
        fetch(`/api/sessions/${sessionId}/model${query}`)
          .then(r => r.json())
          .then((data: { ok: boolean; model?: string | null; missing?: boolean }) => {
            if (cancelled || !data.ok) return;
            if (data.model != null) setActualModel(data.model);
          })
          .catch(() => {});
      }
    }

    return () => { cancelled = true; };
  }, [open, sessionKey, sessionType]);

  /* Derived values */
  const model = actualModel ?? session.model;
  const thinking = session.thinking ?? session.thinkingLevel;
  const totalTok = session.totalTokens == null ? undefined : Math.max(session.totalTokens, tokens ?? 0);
  const ctxTok = session.contextTokens || DEFAULT_CONTEXT_LIMIT;
  const pct = contextPercent(totalTok, ctxTok);
  const running = runningProp ?? isSessionLive(session);
  const status = paneStateLabel(paneStateFor({ running }));
  const lastActivity = session.updatedAt ?? session.lastActivity;
  const lastActive = lastActivity === undefined ? NaN : new Date(lastActivity).getTime();

  return (
    <div
      ref={triggerRef}
      className={cn('relative min-w-0', className)}
      onMouseEnter={() => setHover(current => current === 'idle' ? 'pending' : current)}
      onMouseLeave={dismiss}
      onPointerCancel={dismiss}
      onFocus={(event: FocusEvent<HTMLElement>) => {
        // The keyboard's focus rests here. The one a press leaves behind says nothing.
        if (event.target.matches(':focus-visible')) setHover(current => current === 'idle' ? 'pending' : current);
      }}
      onBlur={dismiss}
    >
      {children}

      {open && createPortal(
        <div ref={cardRef} className="chat-card surface-float">
          {preview && <p className="chat-card-reply type-text">{preview}</p>}
          <InfoRow label="Model" value={model ?? 'Not known'} />
          {thinking && <InfoRow label="Thinking" value={thinking} />}
          {totalTok != null && pct != null && (
            <>
              <InfoRow label="Tokens" mono value={`${fmtK(totalTok)} / ${fmtK(ctxTok)} (${pct}%)`} />
              <div className="chat-card-context" aria-hidden="true"><span style={{ width: `${pct}%` }} /></div>
            </>
          )}
          {(session.inputTokens != null || session.outputTokens != null) && (
            <InfoRow
              label="In and out"
              mono
              value={`${session.inputTokens != null ? fmtK(session.inputTokens) : 'n/a'} / ${session.outputTokens != null ? fmtK(session.outputTokens) : 'n/a'}`}
            />
          )}
          {Number.isFinite(lastActive) && <InfoRow label="Last active" mono value={formatDayClock(lastActive, now)} />}
          {session.channel && <InfoRow label="Channel" value={session.channel} />}
          <InfoRow label="Now" value={running && doing ? doing : status} />
          {running && sessionType !== 'subagent' && <ProgressPreview session={session} />}
        </div>,
        document.body,
      )}
    </div>
  );
});
