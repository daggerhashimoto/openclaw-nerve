/**
 * Missed calls: a top-bar button with an unseen badge and a small panel to
 * call each agent back. Opening the panel marks the calls seen.
 */

import { useEffect, useRef, useState } from 'react';
import { Phone, PhoneMissed, X } from 'lucide-react';
import { useBackHandler } from '@/hooks/useBackHandler';
import { formatCallTime } from './format';
import type { CallRequest } from './types';

export interface AgentIdentity {
  name: string;
  hue: string;
}

export interface MissedCallsButtonProps {
  missed: CallRequest[];
  unseenMissed: number;
  describeAgent: (request: CallRequest) => AgentIdentity;
  onOpen: () => void;
  onCallBack: (request: CallRequest) => void;
  onDismiss: (id: string) => void;
  /**
   * Tells the parent whether the panel is showing. While it is, Escape closes
   * it, so the parent should leave Escape to the panel (see App's shortcuts).
   */
  onOpenChange?: (open: boolean) => void;
  now?: () => number;
}

export function MissedCallsButton({
  missed,
  unseenMissed,
  describeAgent,
  onOpen,
  onCallBack,
  onDismiss,
  onOpenChange,
  now = Date.now,
}: MissedCallsButtonProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // Close the panel once the last missed call is gone. Otherwise it would
  // reopen on its own, without marking anything seen, when the next one arrives.
  if (open && missed.length === 0) setOpen(false);
  const visible = open && missed.length > 0;
  // Android hardware back closes the panel before it changes the view.
  useBackHandler(visible, () => setOpen(false));

  const onOpenChangeRef = useRef(onOpenChange);
  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);
  useEffect(() => {
    onOpenChangeRef.current?.(visible);
  }, [visible]);
  useEffect(() => () => onOpenChangeRef.current?.(false), []);

  if (missed.length === 0) return null;

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && unseenMissed > 0) onOpen();
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={toggle}
        title="Missed calls"
        aria-label={unseenMissed > 0 ? `Missed calls, ${unseenMissed} new` : 'Missed calls'}
        aria-expanded={visible}
        aria-haspopup="true"
        data-active={visible}
        className="shell-icon-button relative px-2"
        data-testid="missed-calls-button"
      >
        <PhoneMissed size={14} aria-hidden="true" className={unseenMissed > 0 ? 'text-destructive' : undefined} />
        <span className="hidden sm:inline">Missed</span>
        {unseenMissed > 0 ? (
          <span
            className="inline-flex min-w-4 items-center justify-center rounded-[2px] bg-destructive px-1 font-mono text-[0.733rem] leading-4 tabular text-white"
            data-testid="missed-calls-badge"
          >
            {unseenMissed}
          </span>
        ) : null}
      </button>

      {visible ? (
        <div
          role="dialog"
          aria-label="Missed calls"
          className="fixed inset-x-2 top-14 z-50 rounded-[3px] sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-1 sm:w-[22rem] border border-border bg-popover text-popover-foreground nerve-menu-shadow"
          data-testid="missed-calls-panel"
        >
          <div className="border-b border-border px-3 py-2 text-[0.733rem] uppercase tracking-wide text-muted-foreground">
            Missed calls
          </div>
          <ul className="max-h-[60vh] overflow-y-auto">
            {missed.map((request) => {
              const identity = describeAgent(request);
              return (
                <li key={request.id} className="flex items-start gap-2 border-b border-border px-3 py-2 last:border-b-0">
                  <PhoneMissed size={14} className="mt-1 shrink-0 text-destructive" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="truncate text-sm font-semibold" style={{ color: identity.hue }}>{identity.name}</span>
                      <span className="shrink-0 text-[0.733rem] text-muted-foreground">
                        {formatCallTime(request.createdAt, now())}
                        {request.urgency === 'critical' ? ' · critical' : ''}
                      </span>
                    </div>
                    <p className="line-clamp-2 break-words text-[0.867rem] text-muted-foreground">{request.reason}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onCallBack(request);
                    }}
                    className="flex h-8 shrink-0 items-center gap-1 rounded-full border border-border px-2.5 text-[0.8rem] hover:bg-raised"
                    aria-label={`Call ${identity.name} back`}
                    data-testid="missed-call-back"
                  >
                    <Phone size={12} aria-hidden="true" />
                    Call back
                  </button>
                  <button
                    type="button"
                    onClick={() => onDismiss(request.id)}
                    className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-raised hover:text-foreground"
                    aria-label={`Remove missed call from ${identity.name}`}
                    title="Remove"
                  >
                    <X size={14} />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
