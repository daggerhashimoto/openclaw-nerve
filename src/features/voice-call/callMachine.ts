/**
 * Pure state machine for a browser realtime voice call.
 *
 * The hook owns WebRTC and the server API; this reducer owns the visible call
 * state so transitions, transcript merging and error wording are testable
 * without a microphone, a Gateway or a provider.
 */

import type { VoiceTranscriptLine } from './types';

export type VoiceCallPhase =
  | 'idle'
  | 'requesting-mic'
  | 'creating'
  | 'connecting'
  | 'connected'
  | 'ending'
  | 'ended'
  | 'error';

export type VoiceCallErrorCode =
  | 'mic_denied'
  | 'mic_unavailable'
  | 'insecure_context'
  | 'unsupported'
  | 'provider_not_ready'
  | 'gateway_limit'
  | 'gateway_unavailable'
  | 'gateway_error'
  | 'connection_failed'
  | 'offer_expired'
  | 'invalid_request'
  | 'unknown';

export interface VoiceCallError {
  code: VoiceCallErrorCode;
  message: string;
}

export interface VoiceCallState {
  phase: VoiceCallPhase;
  muted: boolean;
  agentWorking: boolean;
  transcript: VoiceTranscriptLine[];
  error: VoiceCallError | null;
  notice: string | null;
  startedAt: number | null;
  endedAt: number | null;
}

export type VoiceCallAction =
  | { type: 'BEGIN' }
  | { type: 'MIC_GRANTED' }
  | { type: 'SESSION_CREATED' }
  | { type: 'CONNECTED'; at?: number }
  | { type: 'TRANSCRIPT'; line: VoiceTranscriptLine }
  | { type: 'AGENT_WORKING'; working: boolean }
  | { type: 'NOTICE'; message: string }
  | { type: 'CLEAR_NOTICE' }
  | { type: 'MUTE'; muted: boolean }
  | { type: 'END'; at?: number }
  | { type: 'CLOSED'; at?: number }
  | { type: 'FAIL'; code: string; message: string };

export const initialVoiceCallState: VoiceCallState = {
  phase: 'idle',
  muted: false,
  agentWorking: false,
  transcript: [],
  error: null,
  notice: null,
  startedAt: null,
  endedAt: null,
};

const MAX_TRANSCRIPT_LINES = 200;

const ACTIVE_PHASES: ReadonlySet<VoiceCallPhase> = new Set([
  'requesting-mic',
  'creating',
  'connecting',
  'connected',
]);

/** Merge a partial/final line by provider item id, keeping one row per item. */
export function mergeTranscriptLine(
  lines: VoiceTranscriptLine[],
  line: VoiceTranscriptLine,
): VoiceTranscriptLine[] {
  const text = line.text.trim();
  if (!text) return lines;

  const index = lines.findIndex((entry) => entry.id === line.id);
  if (index >= 0) {
    const previous = lines[index];
    if (previous.final && line.final && previous.text === text) return lines;
    const next = lines.slice();
    next[index] = { ...line, text };
    return next;
  }

  const next = [...lines, { ...line, text }];
  return next.length > MAX_TRANSCRIPT_LINES ? next.slice(-MAX_TRANSCRIPT_LINES) : next;
}

export function voiceCallReducer(state: VoiceCallState, action: VoiceCallAction): VoiceCallState {
  switch (action.type) {
    case 'BEGIN':
      if (ACTIVE_PHASES.has(state.phase)) return state;
      return {
        ...initialVoiceCallState,
        phase: 'requesting-mic',
      };

    case 'MIC_GRANTED':
      if (state.phase !== 'requesting-mic') return state;
      return { ...state, phase: 'creating' };

    case 'SESSION_CREATED':
      if (state.phase !== 'creating') return state;
      return { ...state, phase: 'connecting' };

    case 'CONNECTED':
      if (state.phase !== 'connecting') return state;
      return {
        ...state,
        phase: 'connected',
        startedAt: state.startedAt ?? action.at ?? Date.now(),
        error: null,
      };

    case 'TRANSCRIPT':
      if (state.phase === 'idle' || state.phase === 'ended') return state;
      return {
        ...state,
        transcript: mergeTranscriptLine(state.transcript, action.line),
        notice: action.line.final ? null : state.notice,
      };

    case 'AGENT_WORKING':
      if (!ACTIVE_PHASES.has(state.phase)) return state;
      return { ...state, agentWorking: action.working };

    case 'NOTICE':
      if (state.phase !== 'connected') return state;
      return { ...state, notice: action.message };

    case 'CLEAR_NOTICE':
      return state.notice ? { ...state, notice: null } : state;

    case 'MUTE':
      return { ...state, muted: action.muted };

    case 'END':
      if (state.phase === 'ending' || state.phase === 'ended') return state;
      if (state.phase === 'idle') return state;
      return {
        ...state,
        phase: 'ending',
        agentWorking: false,
        muted: false,
        ...(state.startedAt ? { endedAt: action.at ?? Date.now() } : {}),
      };

    case 'CLOSED':
      if (state.phase === 'ended') return state;
      return {
        ...state,
        phase: 'ended',
        agentWorking: false,
        muted: false,
        endedAt: state.endedAt ?? action.at ?? Date.now(),
      };

    case 'FAIL':
      if (state.phase === 'ended') return state;
      return {
        ...state,
        phase: 'error',
        agentWorking: false,
        muted: false,
        error: {
          code: normalizeErrorCode(action.code),
          message: action.message || 'The voice call failed.',
        },
      };

    default:
      return state;
  }
}

function normalizeErrorCode(code: string): VoiceCallErrorCode {
  switch (code) {
    case 'mic_denied':
    case 'mic_unavailable':
    case 'insecure_context':
    case 'unsupported':
    case 'provider_not_ready':
    case 'gateway_limit':
    case 'gateway_unavailable':
    case 'gateway_error':
    case 'connection_failed':
    case 'offer_expired':
    case 'invalid_request':
      return code;
    default:
      return 'unknown';
  }
}

/** Turn a thrown browser/API error into a stable call error code and message. */
export function toVoiceCallError(error: unknown): VoiceCallError {
  const record = (error && typeof error === 'object') ? error as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
  } : {};
  const rawCode = typeof record.code === 'string' ? record.code : '';
  const name = typeof record.name === 'string' ? record.name : '';
  const message = typeof record.message === 'string' && record.message.trim()
    ? record.message.trim()
    : String(error || 'Unknown error');

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return { code: 'mic_denied', message: voiceCallErrorMessage('mic_denied', message) };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return { code: 'mic_unavailable', message: voiceCallErrorMessage('mic_unavailable', message) };
  }

  const known: VoiceCallErrorCode[] = [
    'provider_not_ready',
    'gateway_limit',
    'gateway_unavailable',
    'gateway_error',
    'connection_failed',
    'offer_expired',
    'invalid_request',
  ];
  if (rawCode && (known as string[]).includes(rawCode)) {
    const code = rawCode as VoiceCallErrorCode;
    return { code, message: voiceCallErrorMessage(code, message) };
  }
  if (rawCode === 'mic_denied' || rawCode === 'mic_unavailable' || rawCode === 'insecure_context' || rawCode === 'unsupported') {
    return { code: rawCode, message: voiceCallErrorMessage(rawCode, message) };
  }

  if (name === 'SecurityError' || /secure context|only be used in secure|https/i.test(message)) {
    return { code: 'insecure_context', message: voiceCallErrorMessage('insecure_context', message) };
  }
  if (/RTCPeerConnection|WebRTC|getUserMedia is not a function/i.test(message)) {
    return { code: 'unsupported', message: voiceCallErrorMessage('unsupported', message) };
  }

  return { code: 'connection_failed', message: voiceCallErrorMessage('connection_failed', message) };
}

/** Human-facing explanation for each failure, with the Gateway's detail kept. */
export function voiceCallErrorMessage(code: VoiceCallErrorCode, detail?: string): string {
  const suffix = detail && detail.trim() ? detail.trim() : '';
  switch (code) {
    case 'mic_denied':
      return 'Microphone access was denied. Allow microphone access for this site, then try the call again.';
    case 'mic_unavailable':
      return 'No microphone is available. Connect a microphone and try again.';
    case 'insecure_context':
      return 'Voice calls need a secure page. Open Nerve over HTTPS (or localhost) and try again.';
    case 'unsupported':
      return 'This browser cannot open a WebRTC voice call. Try current Chrome, Edge, or Safari.';
    case 'provider_not_ready':
      return suffix || "OpenAI realtime Talk isn't ready on the Gateway. Enable Talk realtime with the OpenAI provider.";
    case 'gateway_limit':
      return `${suffix || 'The Gateway refused another voice call.'} The Gateway allows up to 8 concurrent calls and ends calls after 30 minutes.`;
    case 'gateway_unavailable':
      return suffix ? `Could not reach the OpenClaw Gateway: ${suffix}` : 'Could not reach the OpenClaw Gateway.';
    case 'gateway_error':
      return suffix || 'The OpenClaw Gateway could not complete the voice call.';
    case 'connection_failed':
      return suffix ? `The voice connection failed: ${suffix}` : 'The voice connection failed.';
    case 'offer_expired':
      return 'The call setup expired before it connected. Start the call again.';
    case 'invalid_request':
      return suffix || 'The voice call request was invalid.';
    default:
      return suffix || 'The voice call failed.';
  }
}
