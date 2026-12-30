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
import { BellOff, Phone, PhoneOff } from 'lucide-react';
import './calls.css';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { isModalDialogOpen, MODAL_DIALOG_SELECTOR } from '@/lib/modalDialog';
import { silenceNativeRing, useNativeRinging } from './nativeRing';
import { localRingMs } from './ringWindow';
import { createTonePlayer, RINGTONE, startRingVibration } from './tones';
import type { IncomingCallView } from './useIncomingCalls';

export interface IncomingCallSheetProps {
  view: IncomingCallView;
  agentName: string;
  /** What stands on the agent's key. */
  agentLetters?: string;
  /** The agent the call is from, for its identity icon. */
  agentId?: string;
  onAnswer: () => void;
  onDecline: () => void;
}

function insideModalDialog(node: EventTarget | null): boolean {
  return node instanceof Element && node.closest(MODAL_DIALOG_SELECTOR) !== null;
}

export function IncomingCallSheet({ view, agentName, agentLetters, agentId, onAnswer, onDecline }: IncomingCallSheetProps) {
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
        if (isModalDialogOpen()) event.stopPropagation();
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
      className="call-sheet-place"
      data-testid="incoming-call-sheet"
      data-state={notice ? 'ended' : request.state}
      aria-live="polite"
    >
      <div
        role="alertdialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={reasonId}
        className="call-sheet surface-plate"
        data-edge={isRinging ? 'operator' : undefined}
      >
        <div className="flex items-start gap-[0.9333rem]">
          <AgentKey name={agentName} letters={agentLetters} agentId={agentId} state={isRinging ? 'operator' : 'off'} size={36} decorative />
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="type-title truncate">{agentName}</h2>
            <p className={`type-small ${isRinging ? 'text-operator-text' : ''}`} data-testid="incoming-call-status">
              {notice ?? (pending === 'answer' ? 'Answering' : pending === 'decline' ? 'Declining' : critical ? 'Critical call' : 'Incoming call')}
            </p>
          </div>
          {isRinging && !pending && (
            <ToolButton
              icon={BellOff}
              label="Silence ringer"
              title="Silence (Esc)"
              onClick={silence}
              disabled={silencedId === request.id}
              data-testid="incoming-call-silence"
            />
          )}
        </div>

        <p id={reasonId} className="type-reading mt-[0.8rem] line-clamp-4 whitespace-pre-wrap break-words" data-testid="incoming-call-reason">
          {request.reason}
        </p>

        {isRinging && (
          <div className="call-acts mt-[1.2rem]">
            <Button
              variant="main"
              onClick={onAnswer}
              busy={pending === 'answer'}
              disabled={pending !== null}
              aria-label={`Answer call from ${agentName}`}
              data-testid="incoming-call-answer"
            >
              <Phone aria-hidden="true" />Answer
            </Button>
            <Button
              onClick={onDecline}
              busy={pending === 'decline'}
              disabled={pending !== null}
              aria-label={`Decline call from ${agentName}`}
              data-testid="incoming-call-decline"
            >
              <PhoneOff aria-hidden="true" />Decline
            </Button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
