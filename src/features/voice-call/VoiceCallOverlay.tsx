/**
 * Full-screen voice call surface for desktop and installed phone PWAs.
 *
 * The overlay is mounted by App when a Call action is tapped; the hook asks
 * for microphone permission at that moment. It shows the agent identity, call
 * state, mute/end controls, the live transcript and an explicit working state
 * while an agent consult runs.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Mic, MicOff, Phone, PhoneOff, Volume2, X } from 'lucide-react';
import '@/features/calls/calls.css';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { formatDuration, formatRunningClock } from '@/lib/timeWords';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useGateway } from '@/contexts/GatewayContext';
import { sendChatMessage } from '@/features/chat/operations/sendMessage';
import { buildFailedAnswerNote } from '@/features/calls/opening';
import { CONNECT_BLIP, createTonePlayer, playToneOnce, RINGBACK } from '@/features/calls/tones';
import { useVoiceCall, type VoiceCallTarget } from './useVoiceCall';
import { useAndroidAudioRoute, useAndroidCallActive } from './androidAudioRoute';
import { PICKED_UP_MS, statusLabel } from './callStatus';

interface VoiceCallOverlayProps {
  target: VoiceCallTarget;
  onClose: () => void;
}

/**
 * The operator answered an agent's call that then never connected. The agent ended its turn on
 * "Calling you now." and will not send what it called about, so it is told in the session it
 * called from (the open chat may be another one), through the same chat.send the composer uses.
 */
async function tellAgentCallFailed(
  rpc: ReturnType<typeof useGateway>['rpc'],
  sessionKey: string,
  error: string | null,
): Promise<void> {
  try {
    await sendChatMessage({
      rpc,
      sessionKey,
      text: buildFailedAnswerNote(error),
      idempotencyKey: crypto.randomUUID ? crypto.randomUUID() : `call-note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    });
  } catch (sendError) {
    console.warn('[voice-call] could not tell the agent the call failed:', sendError);
  }
}

/** Something about the call that has to be said: a lamp and a sentence, under the head. */
function CallNote({ state, role, children }: { state: 'live' | 'operator' | 'error'; role: 'status' | 'alert'; children: ReactNode }) {
  return (
    <div role={role} className={`call-note type-text ${state === 'error' ? 'text-red-text' : ''}`}>
      <Lamp state={state} className="mt-[0.2667rem]" />
      <span className="min-w-0">{children}</span>
    </div>
  );
}

export function VoiceCallOverlay({ target, onClose }: VoiceCallOverlayProps) {
  const { state, audioBlocked, end, retry, toggleMute, resumeAudio } = useVoiceCall(target);
  const { rpc } = useGateway();
  const [now, setNow] = useState(() => Date.now());
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const incoming = target.direction === 'incoming';

  // Closing an answered call that never connected tells the agent, which is waiting for it.
  // A call that connected once did take place, even if a retry after a drop then failed.
  const connectedOnce = useRef(false);
  useEffect(() => {
    if (state.phase === 'connected') connectedOnce.current = true;
  }, [state.phase]);
  const close = useCallback(() => {
    if (incoming && !connectedOnce.current) {
      void tellAgentCallFailed(rpc, target.sessionKey, state.error?.message ?? null);
    }
    onClose();
  }, [incoming, onClose, rpc, state.error, target.sessionKey]);

  // Outgoing calls ring back while the line is really being set up (no added
  // delay), then mark the connect with a blip and a short "picked up" moment.
  const ringbackPlayer = useMemo(() => createTonePlayer(RINGBACK), []);
  const ringingBack = !incoming && (state.phase === 'creating' || state.phase === 'connecting');
  useEffect(() => {
    if (!ringingBack) return;
    ringbackPlayer.start();
    return () => ringbackPlayer.stop();
  }, [ringbackPlayer, ringingBack]);

  const [pickedUpShownFor, setPickedUpShownFor] = useState<number | null>(null);
  useEffect(() => {
    if (incoming || state.phase !== 'connected' || state.startedAt === null) return;
    const startedAt = state.startedAt;
    playToneOnce(CONNECT_BLIP);
    const timer = setTimeout(() => setPickedUpShownFor(startedAt), PICKED_UP_MS);
    return () => clearTimeout(timer);
  }, [incoming, state.phase, state.startedAt]);
  const pickedUp = !incoming
    && state.phase === 'connected'
    && state.startedAt !== null
    && pickedUpShownFor !== state.startedAt;

  const active = state.phase === 'requesting-mic'
    || state.phase === 'creating'
    || state.phase === 'connecting'
    || state.phase === 'connected'
    || state.phase === 'ending';
  // Android hardware back ends the call (then closes the sheet); it never leaves the app
  // with a live microphone behind it.
  useBackHandler(true, () => {
    if (active) void end();
    else close();
  });
  // Inside the Android app: tell the app while the call holds the microphone (it then runs
  // its in-call notification and the earpiece), and switch earpiece or loudspeaker once connected.
  useAndroidCallActive(state.phase === 'creating' || state.phase === 'connecting' || state.phase === 'connected');
  const audioRoute = useAndroidAudioRoute(state.phase === 'connected');

  useEffect(() => {
    if (state.phase !== 'connected') return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [state.phase]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ block: 'end' });
  }, [state.transcript]);

  // Lock the page behind the call sheet, like a native call screen.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      // The call lies over everything, so the key ends here: nothing behind it closes as well
      event.preventDefault();
      event.stopPropagation();
      if (active) {
        void end();
      } else {
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [active, close, end]);

  // The call has the focus while it is open, and what opened it gets it back
  const sheetRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    sheetRef.current?.focus({ preventScroll: true });
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  const elapsed = state.startedAt ? (state.endedAt ?? now) - state.startedAt : 0;
  const name = target.agentName;
  const words = statusLabel(state.phase, { agentWorking: state.agentWorking, muted: state.muted, incoming, pickedUp, agentName: name });
  const [title, note] = ((): [string, string?] => {
    switch (state.phase) {
      case 'connected':
        if (pickedUp) return [`${name} picked up`];
        return incoming ? [`${name} is on the line`] : ['Listening', `Say hello to ${name}.`];
      case 'ended': return ['The call is over'];
      case 'error': return ['The call failed', state.error?.message];
      case 'ending': return ['Ending the call'];
      default: return ringingBack ? [`Calling ${name}`] : ['Opening a line'];
    }
  })();

  return (
    <div className="call-place" role="dialog" aria-modal="true" aria-label={`Voice call with ${name}`} data-testid="voice-call-overlay">
      <div ref={sheetRef} tabIndex={-1} className="call pt-safe pr-safe pb-safe pl-safe">
        <div className="call-head">
          <AgentKey name={name} letters={target.agentLetters} agentId={target.agentId} state={state.phase === 'error' ? 'error' : active ? 'live' : 'off'} size={36} decorative />
          <div className="min-w-0 flex-1">
            <h2 className="type-title truncate">{name}</h2>
            <p className="type-small" data-testid="voice-call-status">
              {words}
              {state.phase === 'connected' && <>, <span className="type-mono">{formatRunningClock(elapsed)}</span></>}
              {state.phase === 'ended' && state.startedAt !== null && <>, it took <span className="type-mono">{formatDuration(elapsed)}</span></>}
            </p>
          </div>
          <ToolButton
            icon={X}
            label="Close call screen"
            title={active ? 'End the call and close (Esc)' : 'Close (Esc)'}
            onClick={() => {
              if (active) void end();
              else close();
            }}
          />
        </div>

        {audioBlocked && state.phase === 'connected' && (
          <div className="call-note">
            <Button onClick={() => { void resumeAudio(); }}><Volume2 aria-hidden="true" />Turn on the sound of the call</Button>
          </div>
        )}
        {state.notice && <CallNote state="operator" role="status">{state.notice}</CallNote>}
        {state.agentWorking && <CallNote state="live" role="status">{name} is working on it</CallNote>}
        {state.error && state.transcript.length > 0 && <CallNote state="error" role="alert">{state.error.message}</CallNote>}

        <div className="call-lines" data-testid="voice-call-transcript" aria-live="polite">
          {state.transcript.length === 0 && (
            <div className="m-auto max-w-[22rem] text-center" data-testid={state.phase === 'connected' && pickedUp ? 'voice-call-picked-up' : undefined}>
              <p className="type-title">{title}</p>
              {note && <p className="type-small" role={state.phase === 'error' ? 'alert' : undefined}>{note}</p>}
            </div>
          )}
          {state.transcript.map((line) => (
            <div key={line.id} className="call-line">
              <span className="type-small">{line.role === 'user' ? 'You' : name}</span>
              <p className={`whitespace-pre-wrap break-words ${line.role === 'user' ? 'type-reading text-heading' : 'type-reading'} ${line.final ? '' : 'arriving'}`}>{line.text}</p>
            </div>
          ))}
          <div ref={transcriptEndRef} />
        </div>

        <div className="call-acts border-t border-border">
          {state.phase === 'error' || state.phase === 'ended' ? (
            <>
              {state.phase === 'error' && <Button variant="main" onClick={() => { void retry(); }}><Phone aria-hidden="true" />Try again</Button>}
              <Button onClick={close}>Close</Button>
            </>
          ) : (
            <>
              <Button
                onClick={toggleMute}
                disabled={state.phase !== 'connected'}
                aria-pressed={state.muted}
                aria-label={state.muted ? 'Unmute microphone' : 'Mute microphone'}
                data-testid="voice-call-mute"
              >
                {state.muted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
                {state.muted ? 'Unmute' : 'Mute'}
              </Button>
              {audioRoute.available && (
                <Button
                  onClick={() => audioRoute.setSpeaker(!audioRoute.speaker)}
                  disabled={state.phase !== 'connected'}
                  aria-pressed={audioRoute.speaker}
                  aria-label={audioRoute.speaker ? 'Turn speaker off' : 'Turn speaker on'}
                  data-testid="voice-call-speaker"
                >
                  <Volume2 aria-hidden="true" />Speaker
                </Button>
              )}
              <Button variant="danger" onClick={() => { void end(); }} busy={state.phase === 'ending'} aria-label="End call" data-testid="voice-call-end">
                <PhoneOff aria-hidden="true" />End call
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
