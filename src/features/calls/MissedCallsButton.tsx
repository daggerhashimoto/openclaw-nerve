/**
 * Missed calls: a top-bar button with an unseen badge and a small panel to
 * call each agent back. Opening the panel marks the calls seen.
 */

import { useEffect, useRef, useState } from 'react';
import { Phone, PhoneMissed, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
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
      <ToolButton
        icon={PhoneMissed}
        label={unseenMissed > 0 ? `Missed calls, ${unseenMissed} new` : 'Missed calls'}
        title="Missed calls"
        word={
          <>
            <span className="top-bar-word">Missed</span>
            {unseenMissed > 0 && <span className="font-mono text-red-text" data-testid="missed-calls-badge">{unseenMissed}</span>}
          </>
        }
        className={unseenMissed > 0 ? '[&>svg]:text-red-text' : undefined}
        onClick={toggle}
        aria-expanded={visible}
        aria-haspopup="true"
        data-testid="missed-calls-button"
      />

      {visible ? (
        <div
          role="dialog"
          aria-label="Missed calls"
          className="fixed inset-x-2 top-14 z-50 surface-float sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-3 sm:w-[22rem]"
          data-testid="missed-calls-panel"
        >
          <h2 className="type-card border-b border-border px-[1.0667rem] py-[0.6667rem]">Missed calls</h2>
          <ul className="max-h-[60vh] overflow-y-auto">
            {missed.map((request) => {
              const identity = describeAgent(request);
              return (
                <li key={request.id} className="flex items-start gap-[0.5333rem] border-b border-border py-[0.6667rem] pl-[1.0667rem] pr-[0.5333rem] last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="type-card truncate">{identity.name}</span>
                      <span className="type-small shrink-0">
                        {formatCallTime(request.createdAt, now())}
                        {request.urgency === 'critical' ? ' · critical' : ''}
                      </span>
                    </div>
                    <p className="type-small line-clamp-2 break-words">{request.reason}</p>
                  </div>
                  <Button
                    size="small"
                    onClick={() => {
                      setOpen(false);
                      onCallBack(request);
                    }}
                    aria-label={`Call ${identity.name} back`}
                    data-testid="missed-call-back"
                  >
                    <Phone aria-hidden="true" />
                    Call back
                  </Button>
                  <ToolButton
                    icon={X}
                    label={`Remove missed call from ${identity.name}`}
                    title="Remove"
                    onClick={() => onDismiss(request.id)}
                  />
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
