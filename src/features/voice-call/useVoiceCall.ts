/**
 * React lifecycle for a browser realtime voice call.
 *
 * Owns microphone permission, the Gateway proxy calls, the WebRTC transport,
 * transcript persistence and the unconditional close path. Permission is only
 * requested when the call starts (the call button's tap), never on mount of the
 * surrounding chat.
 */

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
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
import type { CreateVoiceCallResponse, VoiceTranscriptLine } from './types';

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
  closed: boolean;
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
  const ttlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const targetRef = useRef(target);
  targetRef.current = target;

  const clearTtlTimer = useCallback(() => {
    if (ttlTimerRef.current) {
      clearTimeout(ttlTimerRef.current);
      ttlTimerRef.current = null;
    }
  }, []);

  const releaseMedia = useCallback(() => {
    stopTracks(streamRef.current);
    streamRef.current = null;
  }, []);

  const closeCurrentSession = useCallback(async (): Promise<void> => {
    const session = sessionRef.current;
    if (!session || session.closed) return;
    session.closed = true;
    try {
      await voiceCallApi.close({
        sessionKey: session.sessionKey,
        voiceSessionId: session.voiceSessionId,
        callToken: session.callToken,
      });
    } catch (error) {
      console.warn('[voice-call] close failed:', error);
    }
  }, []);

  const failCall = useCallback((code: VoiceCallErrorCode, message: string) => {
    startingRef.current = false;
    clearTtlTimer();
    transportRef.current?.stop();
    transportRef.current = null;
    releaseMedia();
    void closeCurrentSession();
    dispatch({ type: 'FAIL', code, message });
  }, [clearTtlTimer, closeCurrentSession, releaseMedia]);

  const scheduleTtl = useCallback((created: CreateVoiceCallResponse) => {
    clearTtlTimer();
    if (!created.expiresAt) return;
    // Providers report expiry in seconds or milliseconds depending on the
    // provider; normalize before scheduling the friendly 30-minute ending.
    const expiresAtMs = created.expiresAt < 1_000_000_000_000
      ? created.expiresAt * 1_000
      : created.expiresAt;
    const delay = expiresAtMs - Date.now();
    if (delay <= 0) return;
    ttlTimerRef.current = setTimeout(() => {
      ttlTimerRef.current = null;
      failCall('gateway_limit', 'This call reached the Gateway 30-minute limit.');
    }, delay);
  }, [clearTtlTimer, failCall]);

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
      };
      sessionRef.current = session;

      if (!isCurrent()) {
        await closeCurrentSession();
        return;
      }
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
        transport.stop();
        releaseMedia();
        await closeCurrentSession();
        return;
      }

      dispatch({ type: 'CONNECTED' });
      scheduleTtl(created);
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
  }, [closeCurrentSession, failCall, releaseMedia, scheduleTtl]);

  const end = useCallback(async (): Promise<void> => {
    const phase = stateRef.current.phase;
    if (phase === 'idle' || phase === 'ended' || phase === 'ending' || endingRef.current) return;
    endingRef.current = true;
    startingRef.current = false;
    generationRef.current += 1;
    clearTtlTimer();
    dispatch({ type: 'END' });

    transportRef.current?.stop();
    transportRef.current = null;
    releaseMedia();
    await closeCurrentSession();
    dispatch({ type: 'CLOSED' });
  }, [clearTtlTimer, closeCurrentSession, releaseMedia]);

  const toggleMute = useCallback(() => {
    if (stateRef.current.phase !== 'connected') return;
    const next = !mutedRef.current;
    mutedRef.current = next;
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = !next;
    });
    dispatch({ type: 'MUTE', muted: next });
  }, []);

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
    clearTtlTimer();
    transportRef.current?.stop();
    transportRef.current = null;
    releaseMedia();
    const session = sessionRef.current;
    if (session && !session.closed) {
      session.closed = true;
      closeVoiceCallKeepalive({
        sessionKey: session.sessionKey,
        voiceSessionId: session.voiceSessionId,
        callToken: session.callToken,
      });
    }
  }, [clearTtlTimer, releaseMedia]);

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

  return { state, audioBlocked, start, end, retry: start, toggleMute, resumeAudio };
}

/** Save one finalized speech item into the agent session with a stable id. */
function persistTranscript(session: ActiveSession, line: VoiceTranscriptLine): void {
  if (session.closed) return;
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
