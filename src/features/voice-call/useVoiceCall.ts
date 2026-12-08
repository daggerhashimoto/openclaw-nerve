/**
 * React lifecycle for a browser realtime voice call.
 *
 * Owns microphone permission, the Gateway proxy calls, the WebRTC transport,
 * transcript persistence and the unconditional close path. Permission is only
 * requested when the call starts (the call button's tap), never on mount of the
 * surrounding chat.
 */

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { HANGUP_EVENT, postCallMuted, SET_MUTED_EVENT } from './androidAudioRoute';
import { closeVoiceCallKeepalive, VoiceCallApiError, voiceCallApi } from './api';
import {
  initialVoiceCallState,
  toVoiceCallError,
  voiceCallReducer,
  type VoiceCallErrorCode,
  type VoiceCallState,
} from './callMachine';
import { resolveRealtimeReadiness } from './readiness';
import { RealtimeCallTransport } from './realtimeTransport';
import type { VoiceTranscriptLine } from './types';

export interface VoiceCallTarget {
  /** Agent-scoped session key, e.g. agent:linus:main. */
  sessionKey: string;
  agentId: string;
  agentName: string;
  agentHue?: string;
  /**
   * `outgoing` (default): the operator dialled, so the call rings back while it
   * connects. `incoming`: the operator answered an agent's call request.
   */
  direction?: 'outgoing' | 'incoming';
  /** Context the agent opens the call with, e.g. why it called. */
  openingContext?: string;
  /** The agent call request this call answers or returns. */
  callRequestId?: string;
}

interface ActiveSession {
  sessionKey: string;
  voiceSessionId: string;
  callToken: string;
  /** Set only once the Gateway confirmed the close. */
  closed: boolean;
  /** In-flight close, so duplicates wait on it instead of sending another. */
  closing: Promise<void> | null;
}

export interface UseVoiceCallResult {
  state: VoiceCallState;
  audioBlocked: boolean;
  start: () => Promise<void>;
  end: () => Promise<void>;
  retry: () => Promise<void>;
  toggleMute: () => void;
  resumeAudio: () => Promise<void>;
}

function stopTracks(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // Already stopped.
    }
  });
}

export function useVoiceCall(target: VoiceCallTarget | null): UseVoiceCallResult {
  const [state, dispatch] = useReducer(voiceCallReducer, initialVoiceCallState);
  const [audioBlocked, setAudioBlocked] = useState(false);

  const stateRef = useRef(state);
  stateRef.current = state;
  const streamRef = useRef<MediaStream | null>(null);
  const transportRef = useRef<RealtimeCallTransport | null>(null);
  const sessionRef = useRef<ActiveSession | null>(null);
  const generationRef = useRef(0);
  const mountEffectRef = useRef(0);
  const startingRef = useRef(false);
  const endingRef = useRef(false);
  const mutedRef = useRef(false);
  const targetRef = useRef(target);
  targetRef.current = target;

  const releaseMedia = useCallback(() => {
    stopTracks(streamRef.current);
    streamRef.current = null;
  }, []);

  /**
   * Close one specific session. A failed close leaves it eligible for another
   * attempt (retry startup, hardClose); a close that is already in flight is
   * shared rather than sent twice.
   */
  const closeSession = useCallback((session: ActiveSession): Promise<void> => {
    if (session.closed) return Promise.resolve();
    if (session.closing) return session.closing;
    const closing = Promise.resolve()
      .then(() => voiceCallApi.close({
        sessionKey: session.sessionKey,
        voiceSessionId: session.voiceSessionId,
        callToken: session.callToken,
      }))
      .then(() => {
        session.closed = true;
      })
      .catch((error) => {
        console.warn('[voice-call] close failed:', error);
      })
      .finally(() => {
        session.closing = null;
      });
    session.closing = closing;
    return closing;
  }, []);

  const closeCurrentSession = useCallback(async (): Promise<void> => {
    const session = sessionRef.current;
    if (session) await closeSession(session);
  }, [closeSession]);

  const failCall = useCallback((code: VoiceCallErrorCode, message: string) => {
    startingRef.current = false;
    transportRef.current?.stop();
    transportRef.current = null;
    releaseMedia();
    void closeCurrentSession();
    dispatch({ type: 'FAIL', code, message });
  }, [closeCurrentSession, releaseMedia]);

  const start = useCallback(async (): Promise<void> => {
    const activeTarget = targetRef.current;
    if (!activeTarget) return;
    if (startingRef.current) return;
    const phase = stateRef.current.phase;
    if (phase === 'requesting-mic' || phase === 'creating' || phase === 'connecting' || phase === 'connected' || phase === 'ending') {
      return;
    }

    startingRef.current = true;
    generationRef.current += 1;
    const generation = generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    endingRef.current = false;
    mutedRef.current = false;
    setAudioBlocked(false);
    dispatch({ type: 'BEGIN' });

    // A retry starts clean: stop any old transport/media and close a session
    // that survived a failed startup.
    transportRef.current?.stop();
    transportRef.current = null;
    releaseMedia();
    await closeCurrentSession();
    // The user may have ended the call while this retry waited for the earlier
    // session to close. Do not prompt for the microphone for a cancelled start.
    if (!isCurrent()) return;

    try {
      if (!window.isSecureContext) {
        throw new Error('Voice calls need a secure context (HTTPS or localhost).');
      }
      const mediaDevices = navigator.mediaDevices;
      if (!mediaDevices?.getUserMedia) {
        throw new Error('getUserMedia is not available in this browser.');
      }

      const stream = await mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (!isCurrent()) {
        stopTracks(stream);
        return;
      }
      streamRef.current = stream;
      dispatch({ type: 'MIC_GRANTED' });

      const catalog = await voiceCallApi.catalog(activeTarget.sessionKey);
      if (!isCurrent()) return;

      const readiness = resolveRealtimeReadiness(catalog);
      if (!readiness.ready) {
        throw new VoiceCallApiError('provider_not_ready', readiness.message);
      }

      const created = await voiceCallApi.create({
        sessionKey: activeTarget.sessionKey,
        provider: 'openai',
      });
      if (!created?.voiceSessionId || !created.callToken) {
        throw new VoiceCallApiError('gateway_error', 'The Gateway did not return a usable voice session.');
      }

      const session: ActiveSession = {
        sessionKey: activeTarget.sessionKey,
        voiceSessionId: created.voiceSessionId,
        callToken: created.callToken,
        closed: false,
        closing: null,
      };

      // The user may have ended this call (and started another) while create
      // was in flight. Close this result's own session; never publish it to
      // sessionRef, which now belongs to the newer call.
      if (!isCurrent()) {
        await closeSession(session);
        return;
      }
      sessionRef.current = session;
      dispatch({ type: 'SESSION_CREATED' });

      const transport = new RealtimeCallTransport({
        sessionKey: session.sessionKey,
        voiceSessionId: session.voiceSessionId,
        callToken: session.callToken,
        stream,
        callbacks: {
          onTranscript: (line) => {
            dispatch({ type: 'TRANSCRIPT', line });
            if (line.final && line.text.trim()) persistTranscript(session, line);
          },
          onAgentWorking: (working) => {
            if (isCurrent()) dispatch({ type: 'AGENT_WORKING', working });
          },
          onStatus: () => undefined,
          onNotice: (message) => {
            if (isCurrent()) dispatch({ type: 'NOTICE', message });
          },
          onPlaybackBlocked: () => {
            if (isCurrent()) setAudioBlocked(true);
          },
          onFatal: (message) => {
            if (isCurrent()) failCall('connection_failed', message);
          },
          onProviderClosed: () => {
            if (isCurrent()) failCall('connection_failed', 'The voice provider closed the call.');
          },
        },
      });
      transportRef.current = transport;

      await transport.connect();
      if (!isCurrent()) {
        // Stale: tear down only this call's resources, not the newer call's.
        transport.stop();
        stopTracks(stream);
        await closeSession(session);
        return;
      }

      dispatch({ type: 'CONNECTED' });
      // An answered agent call (or a call back) opens with the agent's reason,
      // so the agent speaks first instead of waiting for "hello".
      if (activeTarget.openingContext && !transport.sendContextMessage(activeTarget.openingContext)) {
        console.warn('[voice-call] could not send the opening context');
      }
    } catch (error) {
      if (!isCurrent()) return;
      const callError = toVoiceCallError(error);
      failCall(callError.code, callError.message);
    }
  }, [closeCurrentSession, closeSession, failCall, releaseMedia]);

  const end = useCallback(async (): Promise<void> => {
    const phase = stateRef.current.phase;
    if (phase === 'idle' || phase === 'ended' || phase === 'ending' || endingRef.current) return;
    endingRef.current = true;
    startingRef.current = false;
    generationRef.current += 1;
    dispatch({ type: 'END' });

    transportRef.current?.stop();
    transportRef.current = null;
    releaseMedia();
    await closeCurrentSession();
    dispatch({ type: 'CLOSED' });
  }, [closeCurrentSession, releaseMedia]);

  /**
   * Mute or unmute the microphone; false when no call is connected to apply it
   * to. Does not tell the native app: CallKit's own mute comes in through here.
   */
  const setMuted = useCallback((muted: boolean): boolean => {
    if (stateRef.current.phase !== 'connected') return false;
    mutedRef.current = muted;
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    dispatch({ type: 'MUTE', muted });
    return true;
  }, []);

  // The page's Mute button: the iOS app mirrors it in the system call screen.
  const toggleMute = useCallback(() => {
    const muted = !mutedRef.current;
    if (setMuted(muted)) postCallMuted(muted);
  }, [setMuted]);

  const resumeAudio = useCallback(async () => {
    const transport = transportRef.current;
    if (!transport) return;
    const resumed = await transport.tryPlay();
    if (resumed) setAudioBlocked(false);
  }, []);

  /** Hard teardown used when the page goes away or the overlay unmounts. */
  const hardClose = useCallback(() => {
    startingRef.current = false;
    generationRef.current += 1;
    transportRef.current?.stop();
    transportRef.current = null;
    releaseMedia();
    const session = sessionRef.current;
    if (session && !session.closed) {
      // Page teardown can cancel an in-flight close, so send the keepalive
      // close even when one is pending; a duplicate's result is ignored.
      session.closed = true;
      closeVoiceCallKeepalive({
        sessionKey: session.sessionKey,
        voiceSessionId: session.voiceSessionId,
        callToken: session.callToken,
      });
    }
  }, [releaseMedia]);

  // The call button tap mounts this hook; ask for the microphone immediately.
  useEffect(() => {
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- start once per mounted call target
  }, []);

  // Closing the tab or navigating away must always close the Gateway session.
  useEffect(() => {
    const effectGeneration = ++mountEffectRef.current;
    window.addEventListener('pagehide', hardClose);
    window.addEventListener('beforeunload', hardClose);
    return () => {
      window.removeEventListener('pagehide', hardClose);
      window.removeEventListener('beforeunload', hardClose);
      // React StrictMode runs cleanup and setup back to back in development.
      // Defer the teardown one task so a remount (which increments the token)
      // keeps the call that the first effect already started.
      setTimeout(() => {
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the ref is the remount token, read at cleanup time
        if (mountEffectRef.current === effectGeneration) hardClose();
      }, 0);
    };
  }, [hardClose]);

  // Hang up in the Android app's in-call notification ends the call like the End button.
  useEffect(() => {
    const onHangUp = () => { void end(); };
    window.addEventListener(HANGUP_EVENT, onHangUp);
    return () => window.removeEventListener(HANGUP_EVENT, onHangUp);
  }, [end]);

  // Mute in the iOS system call screen sets the same state as the Mute button.
  // preventDefault() tells the app the requested state was applied.
  useEffect(() => {
    const onSetMuted = (event: Event) => {
      const muted = (event as CustomEvent<{ muted?: unknown }>).detail?.muted;
      if (typeof muted === 'boolean' && setMuted(muted)) event.preventDefault();
    };
    window.addEventListener(SET_MUTED_EVENT, onSetMuted);
    return () => window.removeEventListener(SET_MUTED_EVENT, onSetMuted);
  }, [setMuted]);

  return { state, audioBlocked, start, end, retry: start, toggleMute, resumeAudio };
}

/** Save one finalized speech item into the agent session with a stable id. */
function persistTranscript(session: ActiveSession, line: VoiceTranscriptLine): void {
  if (session.closed || session.closing) return;
  void voiceCallApi.transcript({
    sessionKey: session.sessionKey,
    voiceSessionId: session.voiceSessionId,
    entryId: line.id,
    role: line.role,
    text: line.text,
    timestamp: Date.now(),
  }).catch((error) => {
    console.warn('[voice-call] transcript save failed:', error);
  });
}
