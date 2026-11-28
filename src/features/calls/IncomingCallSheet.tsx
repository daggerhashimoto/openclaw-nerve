/**
 * Incoming call sheet: shown anywhere in Nerve while an agent's call rings.
 *
 * Bottom sheet on phones, a floating card on wider screens. Portaled to
 * <body> above every other layer, so it stays visible and tappable over open
 * dialogs, drawers and the call screen. Rings with a
 * WebAudio ringtone and vibrates where supported while the request is
 * ringing; both stop the moment it is answered, declined, silenced or ends.
 */

import { useEffect, useId, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, BellOff, Loader2, Phone, PhoneOff } from 'lucide-react';
import { createTonePlayer, RINGTONE, startRingVibration } from './tones';
import type { IncomingCallView } from './useIncomingCalls';

export interface IncomingCallSheetProps {
  view: IncomingCallView;
  agentName: string;
  agentHue: string;
  onAnswer: () => void;
  onDecline: () => void;
}

export function IncomingCallSheet({ view, agentName, agentHue, onAnswer, onDecline }: IncomingCallSheetProps) {
  const { request, pending, notice } = view;
  const [silencedId, setSilencedId] = useState<string | null>(null);
  const titleId = useId();
  const reasonId = useId();
  const isRinging = request.state === 'ringing' && !notice;
  const shouldRing = isRinging && !pending && silencedId !== request.id;
  const critical = request.urgency === 'critical';
  const initial = agentName.trim().charAt(0).toUpperCase() || 'A';
  const player = useMemo(() => createTonePlayer(RINGTONE), []);

  useEffect(() => {
    if (!shouldRing) return;
    player.start();
    const stopVibration = startRingVibration();
    return () => {
      player.stop();
      stopVibration();
    };
  }, [player, shouldRing]);

  // Escape silences the ringer without declining, like a phone's side button.
  useEffect(() => {
    if (!isRinging) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSilencedId(request.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRinging, request.id]);

  return createPortal(
    <div
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[1200] flex justify-center sm:inset-x-auto sm:bottom-auto sm:right-4 sm:top-4"
      data-testid="incoming-call-sheet"
      data-state={notice ? 'ended' : request.state}
    >
      <div
        role="alertdialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={reasonId}
        className="pointer-events-auto w-full border-t border-border bg-popover text-popover-foreground nerve-menu-shadow sm:w-[22rem] sm:rounded-xl sm:border"
        style={{
          paddingBottom: 'max(1rem, env(safe-area-inset-bottom))',
          borderTopColor: `color-mix(in srgb, ${agentHue} 55%, var(--border))`,
        }}
      >
        <div className="flex items-start gap-3 px-4 pt-4">
          <div className="relative flex size-12 shrink-0 items-center justify-center" aria-hidden="true">
            {shouldRing ? (
              <span
                className="absolute inset-0 animate-ping rounded-full opacity-40"
                style={{ backgroundColor: agentHue }}
              />
            ) : null}
            <span
              className="relative flex size-12 items-center justify-center rounded-full border text-lg font-semibold"
              style={{
                color: agentHue,
                borderColor: `color-mix(in srgb, ${agentHue} 55%, transparent)`,
                backgroundColor: `color-mix(in srgb, ${agentHue} 18%, var(--popover))`,
              }}
            >
              {initial}
            </span>
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[0.733rem] uppercase tracking-wide text-muted-foreground" data-testid="incoming-call-status">
              {notice ?? (pending === 'answer' ? 'Answering…' : pending === 'decline' ? 'Declining…' : critical ? 'Urgent call' : 'Incoming call')}
            </p>
            <h2 id={titleId} className="truncate text-base font-semibold" style={{ color: agentHue }}>
              {agentName}
            </h2>
            {critical ? (
              <span className="mt-0.5 inline-flex items-center gap-1 rounded-[3px] bg-destructive/15 px-1.5 py-0.5 text-[0.733rem] font-medium text-destructive">
                <AlertTriangle size={12} aria-hidden="true" />
                Critical
              </span>
            ) : null}
          </div>
          {isRinging && !pending ? (
            <button
              type="button"
              onClick={() => setSilencedId(request.id)}
              disabled={silencedId === request.id}
              className="flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-raised hover:text-foreground disabled:opacity-40"
              aria-label="Silence ringer"
              title="Silence"
              data-testid="incoming-call-silence"
            >
              <BellOff size={16} />
            </button>
          ) : null}
        </div>

        <p
          id={reasonId}
          className="mx-4 mt-3 line-clamp-4 whitespace-pre-wrap break-words text-sm text-foreground"
          data-testid="incoming-call-reason"
        >
          {request.reason}
        </p>

        {isRinging ? (
          <div className="mt-4 flex items-center justify-around px-4">
            <div className="flex flex-col items-center gap-1">
              <button
                type="button"
                onClick={onDecline}
                disabled={pending !== null}
                className="flex size-14 items-center justify-center rounded-full bg-destructive text-white shadow-md disabled:opacity-50"
                aria-label={`Decline call from ${agentName}`}
                data-testid="incoming-call-decline"
              >
                {pending === 'decline' ? <Loader2 size={22} className="animate-spin" /> : <PhoneOff size={22} />}
              </button>
              <span className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">Decline</span>
            </div>
            <div className="flex flex-col items-center gap-1">
              <button
                type="button"
                onClick={onAnswer}
                disabled={pending !== null}
                className="flex size-14 items-center justify-center rounded-full text-background shadow-md disabled:opacity-50"
                style={{ backgroundColor: agentHue }}
                aria-label={`Answer call from ${agentName}`}
                data-testid="incoming-call-answer"
              >
                {pending === 'answer' ? <Loader2 size={22} className="animate-spin" /> : <Phone size={22} />}
              </button>
              <span className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">Answer</span>
            </div>
          </div>
        ) : (
          <div className="h-2" />
        )}
      </div>
    </div>,
    document.body,
  );
}
