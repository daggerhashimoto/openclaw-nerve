/** Tests for the operator-side call request hook: sync, SSE, actions, deep links. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { ENDED_FLASH_MS, useIncomingCalls } from './useIncomingCalls';
import { CALL_ACTION_MESSAGE_TYPE } from './deepLink';
import type { CallRequest, CallsSnapshot } from './types';

const ID = 'call_AbCdEf123456';

function req(overrides: Partial<CallRequest> = {}): CallRequest {
  return {
    id: ID,
    agentId: 'linus',
    sessionKey: 'agent:linus:main',
    reason: 'Deploy decision',
    urgency: 'normal',
    createdAt: 1000,
    ringUntil: 46_000,
    state: 'ringing',
    updatedAt: 1000,
    ...overrides,
  };
}

interface Route {
  method: string;
  path: string;
  status?: number;
  body: unknown;
}

function mockServer(routes: Route[]) {
  const calls: Array<{ method: string; path: string }> = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = String(input);
    const method = init.method ?? 'GET';
    calls.push({ method, path });
    const route = routes.find((entry) => entry.method === method && entry.path === path);
    if (!route) return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const EMPTY: CallsSnapshot = { active: null, missed: [], unseenMissed: 0 };

describe('useIncomingCalls', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('loads a ringing call on mount and follows SSE updates to missed', async () => {
    mockServer([{ method: 'GET', path: '/api/calls', body: { ...EMPTY, active: req() } }]);
    const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
    await waitFor(() => expect(result.current.incoming?.request.id).toBe(ID));
    expect(result.current.incoming?.notice).toBeNull();

    vi.useFakeTimers();
    act(() => {
      result.current.handleServerEvent({ event: 'call.updated', data: { request: req({ state: 'missed', endedAt: 46_000 }) } });
    });
    expect(result.current.incoming?.notice).toBe('Missed call');
    expect(result.current.missed.map((entry) => entry.id)).toEqual([ID]);
    expect(result.current.unseenMissed).toBe(1);

    act(() => {
      vi.advanceTimersByTime(ENDED_FLASH_MS);
    });
    expect(result.current.incoming).toBeNull();
  });

  it('shows a call that starts ringing over SSE', async () => {
    mockServer([{ method: 'GET', path: '/api/calls', body: EMPTY }]);
    const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    act(() => {
      result.current.handleServerEvent({ event: 'call.incoming', data: { request: req() } });
    });
    expect(result.current.incoming?.request.state).toBe('ringing');

    act(() => {
      result.current.handleServerEvent({ event: 'call.updated', data: { request: req({ state: 'answered' }) } });
    });
    expect(result.current.incoming?.notice).toBe('Answered on another device');
  });

  it('answers: posts, closes the sheet and starts the call', async () => {
    const calls = mockServer([
      { method: 'GET', path: '/api/calls', body: { ...EMPTY, active: req() } },
      { method: 'POST', path: `/api/calls/${ID}/answer`, body: { request: req({ state: 'answered' }) } },
    ]);
    const onAnswered = vi.fn();
    const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
    await waitFor(() => expect(result.current.incoming).not.toBeNull());

    await act(async () => {
      await result.current.answer(ID);
    });
    expect(calls).toContainEqual({ method: 'POST', path: `/api/calls/${ID}/answer` });
    expect(onAnswered).toHaveBeenCalledWith(expect.objectContaining({ id: ID, state: 'answered' }));
    expect(result.current.incoming).toBeNull();
  });

  it('shows how a call ended when Answer loses the race', async () => {
    mockServer([
      { method: 'GET', path: '/api/calls', body: { ...EMPTY, active: req() } },
      {
        method: 'POST',
        path: `/api/calls/${ID}/answer`,
        status: 409,
        body: { code: 'not_ringing', error: 'no longer ringing', request: req({ state: 'cancelled' }) },
      },
    ]);
    const onAnswered = vi.fn();
    const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
    await waitFor(() => expect(result.current.incoming).not.toBeNull());
    await act(async () => {
      await result.current.answer(ID);
    });
    expect(onAnswered).not.toHaveBeenCalled();
    expect(result.current.incoming?.notice).toBe('Call cancelled');
  });

  it('declines from a deep link on load and strips it from the URL', async () => {
    window.history.replaceState(null, '', `/?call=${ID}&action=decline`);
    const calls = mockServer([
      { method: 'GET', path: '/api/calls', body: { ...EMPTY, active: req() } },
      { method: 'POST', path: `/api/calls/${ID}/decline`, body: { request: req({ state: 'declined' }) } },
    ]);
    const onAnswered = vi.fn();
    const { result } = renderHook(() => useIncomingCalls({ onAnswered }));

    await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: `/api/calls/${ID}/decline` }));
    expect(window.location.search).toBe('');
    expect(onAnswered).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.incoming?.notice).toBe('Declined'));
  });

  it('answers from a deep link on load', async () => {
    window.history.replaceState(null, '', `/?call=${ID}&action=answer`);
    mockServer([
      { method: 'GET', path: '/api/calls', body: { ...EMPTY, active: req() } },
      { method: 'POST', path: `/api/calls/${ID}/answer`, body: { request: req({ state: 'answered' }) } },
    ]);
    const onAnswered = vi.fn();
    renderHook(() => useIncomingCalls({ onAnswered }));
    await waitFor(() => expect(onAnswered).toHaveBeenCalledWith(expect.objectContaining({ id: ID })));
  });

  it('reports a deep link for a call that already ended', async () => {
    window.history.replaceState(null, '', `/?call=${ID}&action=answer`);
    mockServer([
      { method: 'GET', path: '/api/calls', body: { ...EMPTY, missed: [req({ state: 'missed' })], unseenMissed: 1 } },
      {
        method: 'POST',
        path: `/api/calls/${ID}/answer`,
        status: 409,
        body: { code: 'not_ringing', error: 'no longer ringing', request: req({ state: 'missed' }) },
      },
    ]);
    const onAnswered = vi.fn();
    const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
    await waitFor(() => expect(result.current.incoming?.notice).toBe('Missed call'));
    expect(onAnswered).not.toHaveBeenCalled();
  });

  it('runs actions posted by the service worker', async () => {
    const container = new EventTarget();
    vi.stubGlobal('navigator', { ...navigator, serviceWorker: container });
    const calls = mockServer([
      { method: 'GET', path: '/api/calls', body: { ...EMPTY, active: req() } },
      { method: 'POST', path: `/api/calls/${ID}/answer`, body: { request: req({ state: 'answered' }) } },
    ]);
    const onAnswered = vi.fn();
    const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
    await waitFor(() => expect(result.current.incoming).not.toBeNull());

    act(() => {
      container.dispatchEvent(new MessageEvent('message', { data: { type: CALL_ACTION_MESSAGE_TYPE, callId: ID, action: 'answer' } }));
    });
    await waitFor(() => expect(onAnswered).toHaveBeenCalled());
    expect(calls).toContainEqual({ method: 'POST', path: `/api/calls/${ID}/answer` });
  });

  it('re-syncs when the SSE stream reconnects and marks missed calls seen', async () => {
    const calls = mockServer([
      { method: 'GET', path: '/api/calls', body: { ...EMPTY, missed: [req({ state: 'missed' })], unseenMissed: 1 } },
      { method: 'POST', path: '/api/calls/seen', body: { ok: true, unseenMissed: 0 } },
      { method: 'POST', path: `/api/calls/${ID}/dismiss`, body: { request: req({ state: 'missed', dismissedAt: 5 }) } },
    ]);
    const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
    await waitFor(() => expect(result.current.unseenMissed).toBe(1));

    act(() => {
      result.current.handleServerEvent({ event: 'connected', data: {} });
    });
    await waitFor(() => expect(calls.filter((call) => call.path === '/api/calls')).toHaveLength(2));

    await act(async () => {
      await result.current.markMissedSeen();
    });
    expect(result.current.unseenMissed).toBe(0);
    expect(calls).toContainEqual({ method: 'POST', path: '/api/calls/seen' });

    await act(async () => {
      await result.current.dismissMissed(ID);
    });
    expect(result.current.missed).toEqual([]);
  });
});
