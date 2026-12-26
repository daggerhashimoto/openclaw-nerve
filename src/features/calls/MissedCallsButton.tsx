/**
 * Missed calls: a top-bar button with an unseen badge and a small panel to
 * call each agent back. Opening the panel marks the calls seen.
 */

import { useEffect, useRef, useState } from 'react';
import { Phone, PhoneMissed, X } from 'lucide-react';
import './calls.css';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { useBackHandler } from '@/hooks/useBackHandler';
import { isModalDialogOpen } from '@/lib/modalDialog';
import { timeInWords } from '@/lib/timeWords';
import type { CallRequest } from './types';

export interface AgentIdentity {
  name: string;
  /** What stands on its key. */
  letters?: string;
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
    // Used up here, so nothing behind the panel closes on the same key; the focus goes back to its button.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isModalDialogOpen()) return;
      event.preventDefault();
      setOpen(false);
      rootRef.current?.querySelector('button')?.focus();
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
        <div role="dialog" aria-label="Missed calls" data-owns-escape="" className="missed-calls surface-float" data-testid="missed-calls-panel">
          <h2 className="type-title">Missed calls</h2>
          <ul>
            {missed.map((request) => {
              const { name, letters } = describeAgent(request);
              return (
                <li key={request.id}>
                  <AgentKey name={name} letters={letters} agentId={request.agentId} decorative />
                  <div className="min-w-0">
                    <p className="type-card truncate">{name}</p>
                    <p className="type-small">
                      Called {timeInWords(request.createdAt, now())}{request.urgency === 'critical' && <span className="text-operator-text">, critical</span>}
                    </p>
                    <p className="type-text mt-[0.2667rem] line-clamp-3 break-words">{request.reason}</p>
                  </div>
                  <div className="missed-call-acts">
                    <Button
                      size="row"
                      onClick={() => {
                        setOpen(false);
                        onCallBack(request);
                      }}
                      aria-label={`Call ${name} back`}
                      data-testid="missed-call-back"
                    >
                      <Phone aria-hidden="true" />
                      Call back
                    </Button>
                    <ToolButton icon={X} label={`Remove missed call from ${name}`} title="Remove" onClick={() => onDismiss(request.id)} />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
