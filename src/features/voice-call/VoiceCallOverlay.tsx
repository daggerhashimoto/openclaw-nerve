/**
 * Full-screen voice call surface for desktop and installed phone PWAs.
 *
 * The overlay is mounted by App when a Call action is tapped; the hook asks
 * for microphone permission at that moment. It shows the agent identity, call
 * state, mute/end controls, the live transcript and an explicit working state
 * while an agent consult runs.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Volume2,
  X,
} from 'lucide-react';
import { useAgentHues, shadeFor } from '@/lib/agentColors';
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

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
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

const controlButtonClass =
  'inline-flex min-h-12 items-center justify-center gap-2 rounded-full border border-border bg-card px-5 text-sm font-medium text-foreground transition-colors hover:bg-raised disabled:pointer-events-none disabled:opacity-40';

export function VoiceCallOverlay({ target, onClose }: VoiceCallOverlayProps) {
  const { state, audioBlocked, end, retry, toggleMute, resumeAudio } = useVoiceCall(target);
  const { rpc } = useGateway();
  const [now, setNow] = useState(() => Date.now());
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const rootIds = useMemo(() => [target.agentId], [target.agentId]);
  const { hueFor } = useAgentHues(rootIds);
  const hue = target.agentHue ?? shadeFor(hueFor(target.agentId), 0);
  const initial = target.agentName.trim().charAt(0).toUpperCase() || 'A';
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
      if (event.key !== 'Escape') return;
      if (active) {
        void end();
      } else {
        close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, close, end]);

  const elapsedSeconds = state.startedAt
    ? ((state.endedAt ?? now) - state.startedAt) / 1_000
    : 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-[2px] sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Voice call with ${target.agentName}`}
      data-testid="voice-call-overlay"
    >
      <div
        className="flex h-[100dvh] w-full flex-col border-border bg-background pt-safe pr-safe pb-safe pl-safe text-foreground shadow-2xl sm:h-auto sm:max-h-[85vh] sm:max-w-md sm:rounded-xl sm:border sm:pt-0"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
      >
        {/* Identity + close */}
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <div
            className="flex size-12 shrink-0 items-center justify-center rounded-full border text-lg font-semibold"
            style={{
              color: hue,
              borderColor: `color-mix(in srgb, ${hue} 55%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${hue} 18%, transparent)`,
            }}
            aria-hidden="true"
          >
            {initial}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-semibold" style={{ color: hue }}>{target.agentName}</h2>
            <p className="truncate text-xs text-muted-foreground" data-testid="voice-call-status">
              {statusLabel(state.phase, {
                agentWorking: state.agentWorking,
                muted: state.muted,
                incoming,
                pickedUp,
                agentName: target.agentName,
              })}
              {state.phase === 'connected' || state.phase === 'ended' ? ` · ${formatDuration(elapsedSeconds)}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              if (active) {
                void end();
              } else {
                close();
              }
            }}
            className="flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-raised hover:text-foreground"
            aria-label="Close call screen"
            title="Close"
          >
            <X size={18} />
          </button>
        </div>

        {/* Audio unlock + non-fatal notices */}
        {audioBlocked && state.phase === 'connected' ? (
          <button
            type="button"
            onClick={() => { void resumeAudio(); }}
            className="flex items-center justify-center gap-2 border-b border-border bg-raised px-4 py-2 text-sm text-foreground"
          >
            <Volume2 size={16} />
            Tap to enable call audio
          </button>
        ) : null}
        {state.notice ? (
          <div className="flex items-start gap-2 border-b border-border px-4 py-2 text-xs text-muted-foreground" role="status">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>{state.notice}</span>
          </div>
        ) : null}
        {state.agentWorking ? (
          <div className="flex items-center gap-2 border-b border-border bg-raised px-4 py-2 text-sm" role="status">
            <span className="relative flex size-2">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-current opacity-60" />
              <span className="relative inline-flex size-2 rounded-full bg-current" />
            </span>
            Agent is working…
          </div>
        ) : null}
        {state.error && state.transcript.length > 0 ? (
          <div className="flex items-start gap-2 border-b border-border bg-destructive/10 px-4 py-2 text-sm text-destructive" role="alert">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <span>{state.error.message}</span>
          </div>
        ) : null}

        {/* Transcript */}
        <div
          className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-4"
          data-testid="voice-call-transcript"
          aria-live="polite"
        >
          {state.transcript.length === 0 ? (
            <div className="flex h-full min-h-32 flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
              {state.phase === 'connected' && pickedUp ? (
                <div className="flex flex-col items-center gap-2" data-testid="voice-call-picked-up">
                  <span
                    className="flex size-14 items-center justify-center rounded-full border text-xl font-semibold"
                    style={{
                      color: hue,
                      borderColor: `color-mix(in srgb, ${hue} 55%, transparent)`,
                      backgroundColor: `color-mix(in srgb, ${hue} 18%, transparent)`,
                    }}
                  >
                    {initial}
                  </span>
                  <p className="text-base font-medium" style={{ color: hue }}>{target.agentName} picked up</p>
                </div>
              ) : state.phase === 'connected' ? (
                <>
                  <Phone size={20} style={{ color: hue }} />
                  <p>{incoming ? `${target.agentName} is on the line…` : `Listening — say hello to ${target.agentName}.`}</p>
                </>
              ) : state.phase === 'ended' ? (
                <>
                  <PhoneOff size={20} className="text-muted-foreground" />
                  <p>Call ended.</p>
                </>
              ) : state.phase === 'error' ? (
                <>
                  <AlertTriangle size={20} className="text-destructive" />
                  <p role="alert">{state.error?.message || 'The call failed.'}</p>
                </>
              ) : state.phase === 'ending' ? (
                <>
                  <Loader2 size={20} className="animate-spin" />
                  <p>Ending call…</p>
                </>
              ) : (
                <>
                  {ringingBack ? (
                    <Phone size={20} className="animate-pulse" style={{ color: hue }} />
                  ) : (
                    <Loader2 size={20} className="animate-spin" style={{ color: hue }} />
                  )}
                  <p>{ringingBack ? `Calling ${target.agentName}…` : 'Opening a live voice line…'}</p>
                </>
              )}
            </div>
          ) : null}

          {state.transcript.map((line) => (
            <div
              key={line.id}
              className={`flex ${line.role === 'user' ? 'justify-end' : 'justify-start'}`}
            >
              <p
                className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm ${
                  line.role === 'user'
                    ? 'rounded-br-sm bg-primary text-primary-foreground'
                    : 'rounded-bl-sm bg-raised text-foreground'
                } ${line.final ? '' : 'opacity-70'}`}
                style={line.role === 'assistant' && line.final ? { borderLeft: `2px solid ${hue}` } : undefined}
              >
                {line.text}
                {line.final ? null : <span className="ml-1 animate-pulse">…</span>}
              </p>
            </div>
          ))}
          <div ref={transcriptEndRef} />
        </div>

        {/* Controls */}
        <div className="border-t border-border px-4 py-4">
          {state.phase === 'error' ? (
            <div className="flex flex-col gap-2">
              <button type="button" className={`${controlButtonClass} w-full`} onClick={() => { void retry(); }}>
                <Phone size={16} />
                Try again
              </button>
              <button type="button" className={`${controlButtonClass} w-full`} onClick={close}>
                Close
              </button>
            </div>
          ) : state.phase === 'ended' ? (
            <button type="button" className={`${controlButtonClass} w-full`} onClick={close}>
              Close
            </button>
          ) : (
            <div className="flex items-center justify-center gap-6">
              <div className="flex flex-col items-center gap-1">
                <button
                  type="button"
                  onClick={toggleMute}
                  disabled={state.phase !== 'connected'}
                  aria-pressed={state.muted}
                  aria-label={state.muted ? 'Unmute microphone' : 'Mute microphone'}
                  className={`flex size-14 items-center justify-center rounded-full border border-border ${
                    state.muted ? 'bg-foreground text-background' : 'bg-card text-foreground hover:bg-raised'
                  } disabled:pointer-events-none disabled:opacity-40`}
                  data-testid="voice-call-mute"
                >
                  {state.muted ? <MicOff size={20} /> : <Mic size={20} />}
                </button>
                <span className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">
                  {state.muted ? 'Unmute' : 'Mute'}
                </span>
              </div>

              <div className="flex flex-col items-center gap-1">
                <button
                  type="button"
                  onClick={() => { void end(); }}
                  disabled={state.phase === 'ending'}
                  aria-label="End call"
                  className="flex size-16 items-center justify-center rounded-full bg-destructive text-destructive-foreground shadow-md disabled:opacity-50"
                  data-testid="voice-call-end"
                >
                  {state.phase === 'ending' ? <Loader2 size={24} className="animate-spin" /> : <PhoneOff size={24} />}
                </button>
                <span className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">End</span>
              </div>

              {audioRoute.available && (
                <div className="flex flex-col items-center gap-1">
                  <button
                    type="button"
                    onClick={() => audioRoute.setSpeaker(!audioRoute.speaker)}
                    disabled={state.phase !== 'connected'}
                    aria-pressed={audioRoute.speaker}
                    aria-label={audioRoute.speaker ? 'Turn speaker off' : 'Turn speaker on'}
                    className={`flex size-14 items-center justify-center rounded-full border border-border ${
                      audioRoute.speaker ? 'bg-foreground text-background' : 'bg-card text-foreground hover:bg-raised'
                    } disabled:pointer-events-none disabled:opacity-40`}
                    data-testid="voice-call-speaker"
                  >
                    <Volume2 size={20} />
                  </button>
                  <span className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">Speaker</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
