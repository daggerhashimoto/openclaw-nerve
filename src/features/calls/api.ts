/** Typed client for Nerve's /api/calls (operator side). */

import type { CallRequest, CallsSnapshot } from './types';

export class CallsApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly request?: CallRequest;

  constructor(code: string, message: string, status: number, request?: CallRequest) {
    super(message);
    this.name = 'CallsApiError';
    this.code = code;
    this.status = status;
    this.request = request;
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<T> {
  const response = await fetch(`/api/calls${path}`, {
    method,
    credentials: 'include',
    headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON error page.
  }
  if (!response.ok) {
    const record = payload && typeof payload === 'object'
      ? payload as { error?: unknown; code?: unknown; request?: unknown }
      : {};
    throw new CallsApiError(
      typeof record.code === 'string' ? record.code : 'request_failed',
      typeof record.error === 'string' ? record.error : `Call request failed (${response.status})`,
      response.status,
      record.request && typeof record.request === 'object' ? record.request as CallRequest : undefined,
    );
  }
  return (payload ?? {}) as T;
}

export const callsApi = {
  list(): Promise<CallsSnapshot> {
    return call('GET', '');
  },
  get(id: string): Promise<{ request: CallRequest }> {
    return call('GET', `/${encodeURIComponent(id)}`);
  },
  /** `clientId` marks this client as the one that answered, so it can recognise its own answer later. */
  answer(id: string, clientId?: string): Promise<{ request: CallRequest }> {
    return call('POST', `/${encodeURIComponent(id)}/answer`, clientId ? { clientId } : undefined);
  },
  decline(id: string, clientId?: string): Promise<{ request: CallRequest }> {
    return call('POST', `/${encodeURIComponent(id)}/decline`, clientId ? { clientId } : undefined);
  },
  markSeen(): Promise<{ ok: boolean; unseenMissed: number }> {
    return call('POST', '/seen');
  },
  dismiss(id: string): Promise<{ request: CallRequest }> {
    return call('POST', `/${encodeURIComponent(id)}/dismiss`);
  },
};
