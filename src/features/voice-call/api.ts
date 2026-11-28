/** Typed client for Nerve's /api/voice-call Gateway proxy. */

import type {
  CreateVoiceCallRequest,
  CreateVoiceCallResponse,
  VoiceAgentWaitResponse,
  VoiceCatalog,
  VoiceSteerResponse,
  VoiceToolCallResponse,
} from './types';

export class VoiceCallApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = 'VoiceCallApiError';
    this.code = code;
    this.status = status;
  }
}

interface RequestOptions {
  timeoutMs?: number;
  keepalive?: boolean;
}

async function request<T>(
  path: string,
  body: Record<string, unknown>,
  options: RequestOptions = {},
): Promise<T> {
  const { timeoutMs = 20_000, keepalive = false } = options;
  const response = await fetch(`/api/voice-call/${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive,
    ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON errors (a proxy page, an empty response) fall back to status text.
  }

  if (!response.ok) {
    const record = payload && typeof payload === 'object' ? payload as { error?: unknown; code?: unknown } : {};
    const message = typeof record.error === 'string' && record.error.trim()
      ? record.error.trim()
      : `Voice call request failed (${response.status})`;
    const code = typeof record.code === 'string' && record.code ? record.code : 'gateway_error';
    throw new VoiceCallApiError(code, message, response.status);
  }

  return (payload ?? {}) as T;
}

export const voiceCallApi = {
  catalog(sessionKey: string, options: RequestOptions = {}): Promise<VoiceCatalog> {
    return request('catalog', { sessionKey }, { timeoutMs: 20_000, ...options });
  },

  create(body: CreateVoiceCallRequest, options: RequestOptions = {}): Promise<CreateVoiceCallResponse> {
    return request('create', { ...body }, { timeoutMs: 35_000, ...options });
  },

  offer(callToken: string, sdp: string, options: RequestOptions = {}): Promise<{ sdp: string }> {
    return request('offer', { callToken, sdp }, { timeoutMs: 35_000, ...options });
  },

  toolCall(body: {
    sessionKey: string;
    voiceSessionId: string;
    callId: string;
    name: string;
    args: unknown;
  }): Promise<VoiceToolCallResponse> {
    return request('tool-call', body, { timeoutMs: 20_000 });
  },

  waitAgent(runId: string, timeoutMs = 120_000): Promise<VoiceAgentWaitResponse> {
    return request('wait', { runId, timeoutMs }, { timeoutMs: timeoutMs + 15_000 });
  },

  steer(body: {
    sessionKey: string;
    text: string;
    mode?: 'status' | 'steer' | 'cancel' | 'followup';
  }): Promise<VoiceSteerResponse> {
    return request('steer', body, { timeoutMs: 20_000 });
  },

  transcript(body: {
    sessionKey: string;
    voiceSessionId: string;
    entryId: string;
    role: 'user' | 'assistant';
    text: string;
    timestamp?: number;
  }): Promise<{ ok?: boolean }> {
    return request('transcript', body, { timeoutMs: 10_000 });
  },

  close(body: {
    sessionKey: string;
    voiceSessionId: string;
    callToken?: string;
  }): Promise<{ ok?: boolean }> {
    return request('close', body, { timeoutMs: 10_000 });
  },
};

/**
 * Best-effort close for pagehide/beforeunload. `keepalive` lets the request
 * outlive the document; the normal close path still runs when the page stays
 * alive, and the server treats close as idempotent.
 */
export function closeVoiceCallKeepalive(body: {
  sessionKey: string;
  voiceSessionId: string;
  callToken?: string;
}): void {
  try {
    void request('close', body, { timeoutMs: 5_000, keepalive: true }).catch(() => undefined);
  } catch {
    // Nothing can be done while the document is being discarded.
  }
}
