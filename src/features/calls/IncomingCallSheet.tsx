/**
 * Incoming call sheet: shown anywhere in Nerve while an agent's call rings.
 *
 * Bottom sheet on phones, a floating card on wider screens. Portaled to
 * <body> above every other layer, so it stays visible and tappable over open
 * dialogs, drawers and the call screen. Rings with a
 * WebAudio ringtone and vibrates where supported while the request is
 * ringing; both stop the moment it is answered, declined, silenced or ends.
 * Inside the Android app, when the app rings for calls itself, the sheet
 * leaves the ringing to it and its Silence quiets the app's ringtone instead
 * (see nativeRing.ts).
 *
 * It is not modal, but it has to stay reachable while a modal dialog is open:
 * focus may move into the sheet without the dialog's focus trap pulling it
 * back, and its live region keeps assistive technology from hiding it the way
 * it hides other content behind a modal.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, BellOff, Loader2, Phone, PhoneOff } from 'lucide-react';
import { silenceNativeRing, useNativeRinging } from './nativeRing';
import { localRingMs } from './ringWindow';
import { createTonePlayer, RINGTONE, startRingVibration } from './tones';
import type { IncomingCallView } from './useIncomingCalls';

export interface IncomingCallSheetProps {
  view: IncomingCallView;
  agentName: string;
  agentHue: string;
  onAnswer: () => void;
  onDecline: () => void;
}

/**
 * Modal dialogs: those that announce `aria-modal`, and Radix dialogs, which trap
 * focus with focus events but do not set it, so they are matched by content slot.
 */
const MODAL_DIALOG = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], [role="dialog"][data-slot="dialog-content"]';

function insideModalDialog(node: EventTarget | null): boolean {
  return node instanceof Element && node.closest(MODAL_DIALOG) !== null;
}

export function IncomingCallSheet({ view, agentName, agentHue, onAnswer, onDecline }: IncomingCallSheetProps) {
  const { request, pending, notice } = view;
  const [silencedId, setSilencedId] = useState<string | null>(null);
  const [expiredId, setExpiredId] = useState<string | null>(null);
  // Mirrors `silencedId` so a second Escape in the same tick sees the first.
  const silencedRef = useRef<string | null>(null);
  const titleId = useId();
  const reasonId = useId();
  const isRinging = request.state === 'ringing' && !notice;
  const shouldRing = isRinging && !pending && silencedId !== request.id && expiredId !== request.id;
  const critical = request.urgency === 'critical';
  const initial = agentName.trim().charAt(0).toUpperCase() || 'A';
  const player = useMemo(() => createTonePlayer(RINGTONE), []);
  const rootRef = useRef<HTMLDivElement>(null);

  const silence = () => {
    silencedRef.current = request.id;
    setSilencedId(request.id);
  };

  // The server ends the ring at `ringUntil` and says so over SSE, but with the
  // stream down nothing would stop the ringtone: stop it locally at the deadline
  // (see localRingMs for a device clock that disagrees with the server's).
  const { id: requestId, createdAt, ringUntil } = request;
  useEffect(() => {
    if (!isRinging) return;
    const timer = setTimeout(() => setExpiredId(requestId), localRingMs({ createdAt, ringUntil }, Date.now()));
    return () => clearTimeout(timer);
  }, [isRinging, requestId, createdAt, ringUntil]);

  // In the Android app with call pushes on, the phone itself rings: a second
  // ringtone would play over it.
  const nativeRings = useNativeRinging();
  useEffect(() => {
    if (!shouldRing || nativeRings) return;
    player.start();
    const stopVibration = startRingVibration();
    return () => {
      player.stop();
      stopVibration();
    };
  }, [player, shouldRing, nativeRings]);

  // Silence, Escape, and a pending Answer or Decline quiet the app's ringtone
  // too; the call ending stops the rest of the app's ring.
  const quietNative = nativeRings && isRinging && (pending !== null || silencedId === request.id);
  useEffect(() => {
    if (quietNative) silenceNativeRing(requestId);
  }, [quietNative, requestId]);

  // Escape silences the ringer without declining, like a phone's side button.
  // Capture phase, so a shortcut or dialog that handles Escape first cannot swallow it.
  // The press that silences a ringing call is used up: it does not also reach
  // handlers below (a call screen would end the active call on the same key).
  // Once the ringer is quiet, Escape passes through to them again.
  useEffect(() => {
    if (!isRinging) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const ringing = !pending && silencedRef.current !== request.id && expiredId !== request.id;
      silencedRef.current = request.id;
      setSilencedId(request.id);
      if (ringing) event.stopPropagation();
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [expiredId, isRinging, pending, request.id]);

  // A modal dialog traps focus: it listens for focus moving outside itself and
  // sends it back. Focus entering or leaving this sheet is not a reason to do
  // that, so hide those events from the dialog (window capture runs before the
  // document-level listeners that implement the trap). Focus moving anywhere
  // else is still trapped.
  //
  // Only focus moves that touch a modal dialog are hidden. Hiding the others
  // would also hide them from React: the element losing focus never sees its
  // `onBlur`, so an inline rename left open stays open when Answer is clicked.
  useEffect(() => {
    const onFocusChange = (event: FocusEvent) => {
      const root = rootRef.current;
      if (!root) return;
      const { target, relatedTarget } = event;
      const targetInSheet = target instanceof Node && root.contains(target);
      const relatedInSheet = relatedTarget instanceof Node && root.contains(relatedTarget);
      if (!targetInSheet && !relatedInSheet) return;
      // The other side of the move: what focus came from or went to.
      const other = targetInSheet ? relatedTarget : target;
      const otherInSheet = other instanceof Node && root.contains(other);
      if (!(other instanceof Node) || otherInSheet) {
        // Within the sheet, or from/to nowhere: only an open dialog would pull focus back.
        if (document.querySelector(MODAL_DIALOG)) event.stopPropagation();
      } else if (insideModalDialog(other)) {
        event.stopPropagation();
      }
    };
    window.addEventListener('focusin', onFocusChange, { capture: true });
    window.addEventListener('focusout', onFocusChange, { capture: true });
    return () => {
      window.removeEventListener('focusin', onFocusChange, { capture: true });
      window.removeEventListener('focusout', onFocusChange, { capture: true });
    };
  }, []);

  return createPortal(
    <div
      ref={rootRef}
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[1200] flex justify-center sm:inset-x-auto sm:bottom-auto sm:right-4 sm:top-4"
      data-testid="incoming-call-sheet"
      data-state={notice ? 'ended' : request.state}
      aria-live="polite"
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
              onClick={silence}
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
                className="flex size-14 items-center justify-center rounded-full bg-destructive text-destructive-foreground shadow-md disabled:opacity-50"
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
