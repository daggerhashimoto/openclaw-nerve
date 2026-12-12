/** Tests for the operator-side call request hook: sync, SSE, actions, deep links. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { ENDED_FLASH_MS, REFRESH_RETRY_DELAYS_MS, useIncomingCalls } from './useIncomingCalls';
import { PUSH_ACTION_MESSAGE_TYPE } from '../../push/contract';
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

  it('acknowledges a warm Android answer without navigating or answering twice', async () => {
    const calls = mockServer([
      { method: 'GET', path: '/api/calls', body: EMPTY },
      { method: 'POST', path: `/api/calls/${ID}/answer`, body: { request: req({ state: 'answered' }) } },
    ]);
    const onAnswered = vi.fn();
    const { unmount } = renderHook(() => useIncomingCalls({ onAnswered }));
    const url = window.location.href;
    const send = (detail: string) =>
      !window.dispatchEvent(new CustomEvent('nerve-android:answer', { detail, cancelable: true }));
    expect(send('invalid')).toBe(false);
    await act(async () => {
      expect(send(ID)).toBe(true);
      expect(send(ID)).toBe(true);
    });
    await waitFor(() => expect(onAnswered).toHaveBeenCalledOnce());
    expect(send(ID)).toBe(true);
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(window.location.href).toBe(url);
    unmount();
    expect(send(ID)).toBe(false);
  });

  it('loads immediately during backoff and preserves distinct phone answers', async () => {
    vi.useFakeTimers();
    const second = 'call_QrStUv123456';
    const calls = mockServer([
      { method: 'GET', path: '/api/calls', body: EMPTY },
      ...[ID, second].map(id => ({ method: 'POST', path: `/api/calls/${id}/answer`, body: { request: req({ id, state: 'answered' }) } })),
    ]);
    vi.mocked(fetch).mockRejectedValueOnce(new Error('connection lost'));
    renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => {
      for (const detail of [ID, second, ID]) window.dispatchEvent(new CustomEvent('nerve-android:answer', { detail, cancelable: true }));
    });
    expect(calls.filter(call => call.method === 'POST').map(call => call.path)).toEqual([
      `/api/calls/${ID}/answer`, `/api/calls/${second}/answer`,
    ]);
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
      // The shape src/sw/push.ts posts: a PushActionMessage with the call id on top.
      container.dispatchEvent(new MessageEvent('message', {
        data: {
          type: PUSH_ACTION_MESSAGE_TYPE,
          kind: 'call',
          tag: `call:${ID}`,
          callId: ID,
          action: 'answer',
          url: `/?call=${ID}&action=answer`,
        },
      }));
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

  describe('races and recovery', () => {
    const OTHER = 'call_ZyXwVu987654';

    /** A fetch whose handler can reject, delay or answer each request. */
    function scriptedFetch(handler: (method: string, path: string, body: unknown) => Promise<Response> | Response) {
      const log: Array<{ method: string; path: string; body: unknown }> = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        const path = String(input);
        const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
        log.push({ method, path, body });
        return handler(method, path, body);
      });
      vi.stubGlobal('fetch', fetchMock);
      return log;
    }

    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

    it('opens the call when an answer whose response was lost shows up on the event stream', async () => {
      let answerBody: { clientId?: string } = {};
      scriptedFetch((method, path, body) => {
        if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
        if (path === `/api/calls/${ID}/answer`) {
          answerBody = body as { clientId?: string };
          throw new TypeError('network error');
        }
        return reply(500, {});
      });
      const onAnswered = vi.fn();
      const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());

      await act(async () => {
        await result.current.answer(ID);
      });
      expect(answerBody.clientId).toMatch(/^op_[A-Za-z0-9_-]+$/);
      // The sheet is still up and can be retried.
      expect(result.current.incoming).toMatchObject({ pending: null, notice: null });
      expect(onAnswered).not.toHaveBeenCalled();

      act(() => {
        result.current.handleServerEvent({
          event: 'call.updated',
          data: { request: req({ state: 'answered', resolvedBy: answerBody.clientId }) },
        });
      });
      expect(onAnswered).toHaveBeenCalledTimes(1);
      expect(onAnswered).toHaveBeenCalledWith(expect.objectContaining({ id: ID, state: 'answered' }));
      expect(result.current.incoming).toBeNull();
    });

    describe('after an answer or decline that got no response', () => {
      /** An Answer whose request fails at the network, and what the server says when asked afterwards. */
      function failedAnswer(lookup: (clientId: string) => Response) {
        let clientId = '';
        const log = scriptedFetch((method, path, body) => {
          if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
          if (path === `/api/calls/${ID}/answer` || path === `/api/calls/${ID}/decline`) {
            clientId = (body as { clientId: string }).clientId;
            throw new TypeError('network error');
          }
          if (method === 'GET' && path === `/api/calls/${ID}`) return lookup(clientId);
          return reply(500, {});
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        return { log, warn };
      }

      it('opens the call when the server says this window answered it', async () => {
        const { log, warn } = failedAnswer((clientId) => reply(200, {
          request: req({ state: 'answered', resolvedBy: clientId }),
        }));
        const onAnswered = vi.fn();
        const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        await act(async () => {
          await result.current.answer(ID);
        });
        expect(log).toContainEqual(expect.objectContaining({ method: 'GET', path: `/api/calls/${ID}` }));
        expect(onAnswered).toHaveBeenCalledTimes(1);
        expect(onAnswered).toHaveBeenCalledWith(expect.objectContaining({ id: ID, state: 'answered' }));
        expect(result.current.incoming).toBeNull();
        warn.mockRestore();
      });

      it('shows another device as the one that answered', async () => {
        const { warn } = failedAnswer(() => reply(200, {
          request: req({ state: 'answered', resolvedBy: 'op_someone-else' }),
        }));
        const onAnswered = vi.fn();
        const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        await act(async () => {
          await result.current.answer(ID);
        });
        expect(onAnswered).not.toHaveBeenCalled();
        expect(result.current.incoming?.notice).toBe('Answered on another device');
        warn.mockRestore();
      });

      it('shows a declined call as declined here', async () => {
        const { warn } = failedAnswer((clientId) => reply(200, {
          request: req({ state: 'declined', resolvedBy: clientId }),
        }));
        const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        await act(async () => {
          await result.current.decline(ID);
        });
        expect(result.current.incoming?.notice).toBe('Declined');
        warn.mockRestore();
      });

      it('offers a retry when the call is still ringing', async () => {
        const { warn } = failedAnswer(() => reply(200, { request: req() }));
        const onAnswered = vi.fn();
        const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        await act(async () => {
          await result.current.answer(ID);
        });
        expect(onAnswered).not.toHaveBeenCalled();
        expect(result.current.incoming).toMatchObject({ pending: null, notice: null, request: { state: 'ringing' } });
        warn.mockRestore();
      });

      it('offers a retry when the server cannot be asked either', async () => {
        const { warn } = failedAnswer(() => reply(503, { error: 'down' }));
        const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        await act(async () => {
          await result.current.answer(ID);
        });
        expect(result.current.incoming).toMatchObject({ pending: null, notice: null });
        warn.mockRestore();
      });

      it('drops the lookup when an event about the call arrived while it was in flight', async () => {
        let releaseLookup: (response: Response) => void = () => undefined;
        let clientId = '';
        const log = scriptedFetch((method, path, body) => {
          if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
          if (path === `/api/calls/${ID}/answer`) {
            clientId = (body as { clientId: string }).clientId;
            throw new TypeError('network error');
          }
          if (method === 'GET' && path === `/api/calls/${ID}`) {
            return new Promise<Response>((resolve) => { releaseLookup = resolve; });
          }
          return reply(500, {});
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const onAnswered = vi.fn();
        const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        let answering: Promise<void> = Promise.resolve();
        act(() => {
          answering = result.current.answer(ID);
        });
        await waitFor(() => expect(log.some((entry) => entry.method === 'GET' && entry.path === `/api/calls/${ID}`)).toBe(true));
        expect(result.current.incoming?.pending).toBe('answer');

        // The call was cancelled; the stream said so while the lookup was still out.
        act(() => {
          result.current.handleServerEvent({ event: 'call.updated', data: { request: req({ state: 'cancelled' }) } });
        });
        expect(result.current.incoming?.notice).toBe('Call cancelled');

        // The lookup was answered before the cancel: it still says ringing.
        await act(async () => {
          releaseLookup(reply(200, { request: req() }));
          await answering;
        });
        expect(result.current.incoming?.notice).toBe('Call cancelled');
        expect(result.current.incoming?.request.state).toBe('cancelled');
        expect(onAnswered).not.toHaveBeenCalled();
        expect(clientId).not.toBe('');
        warn.mockRestore();
      });
    });

    it('opens the call when a retried answer finds its own committed answer', async () => {
      let attempts = 0;
      let clientId = '';
      scriptedFetch((method, path, body) => {
        if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
        if (path === `/api/calls/${ID}/answer`) {
          attempts += 1;
          clientId = (body as { clientId: string }).clientId;
          if (attempts === 1) throw new TypeError('network error');
          return reply(409, {
            code: 'not_ringing',
            error: 'no longer ringing',
            request: req({ state: 'answered', resolvedBy: clientId }),
          });
        }
        return reply(500, {});
      });
      const onAnswered = vi.fn();
      const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());

      await act(async () => {
        await result.current.answer(ID);
      });
      await act(async () => {
        await result.current.answer(ID);
      });
      expect(onAnswered).toHaveBeenCalledTimes(1);
      expect(result.current.incoming).toBeNull();
    });

    it('does not open a second call when another window wins while this answer is still in flight', async () => {
      let settleAnswer: (response: Response) => void = () => {};
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
        if (path === `/api/calls/${ID}/answer`) {
          return new Promise<Response>((resolve) => {
            settleAnswer = resolve;
          });
        }
        return reply(500, {});
      });
      const onAnswered = vi.fn();
      const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());

      // This window presses Answer; its request has not been answered yet.
      let answering: Promise<void> = Promise.resolve();
      act(() => {
        answering = result.current.answer(ID);
      });
      await waitFor(() => expect(result.current.incoming?.pending).toBe('answer'));

      // Meanwhile the server accepted another window's answer and broadcast it.
      act(() => {
        result.current.handleServerEvent({
          event: 'call.updated',
          data: { request: req({ state: 'answered', resolvedBy: 'op_other-window' }) },
        });
      });
      expect(onAnswered).not.toHaveBeenCalled();
      expect(result.current.incoming?.notice).toBe('Answered on another device');

      // This window's own answer then loses with a 409.
      await act(async () => {
        settleAnswer(reply(409, {
          code: 'not_ringing',
          error: 'no longer ringing',
          request: req({ state: 'answered', resolvedBy: 'op_other-window' }),
        }));
        await answering;
      });
      expect(onAnswered).not.toHaveBeenCalled();
    });

    it('does not open a call that another device answered', async () => {
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
        if (path === `/api/calls/${ID}/answer`) {
          return reply(409, {
            code: 'not_ringing',
            error: 'no longer ringing',
            request: req({ state: 'answered', resolvedBy: 'op_someone-else' }),
          });
        }
        return reply(500, {});
      });
      const onAnswered = vi.fn();
      const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());
      await act(async () => {
        await result.current.answer(ID);
      });
      expect(onAnswered).not.toHaveBeenCalled();
      expect(result.current.incoming?.notice).toBe('Answered on another device');
    });

    it('does not report a call as missed when it was answered elsewhere during a disconnect', async () => {
      let listCalls = 0;
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          listCalls += 1;
          return reply(200, listCalls === 1 ? { ...EMPTY, active: req() } : EMPTY);
        }
        if (method === 'GET' && path === `/api/calls/${ID}`) {
          return reply(200, { request: req({ state: 'answered', resolvedBy: 'op_someone-else' }) });
        }
        return reply(500, {});
      });
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());

      act(() => {
        result.current.handleServerEvent({ event: 'connected', data: {} });
      });
      await waitFor(() => expect(result.current.incoming?.notice).toBe('Answered on another device'));
      expect(result.current.missed).toEqual([]);
      expect(result.current.unseenMissed).toBe(0);
    });

    it('closes a stale sheet without a missed entry when the call cannot be found', async () => {
      let listCalls = 0;
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          listCalls += 1;
          return reply(200, listCalls === 1 ? { ...EMPTY, active: req() } : EMPTY);
        }
        return reply(404, { code: 'not_found', error: 'gone' });
      });
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());

      act(() => {
        result.current.handleServerEvent({ event: 'connected', data: {} });
      });
      await waitFor(() => expect(result.current.incoming).toBeNull());
      expect(result.current.missed).toEqual([]);
    });

    it('keeps a ringing call on screen when an old deep link answers an ended one', async () => {
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req({ id: OTHER }) });
        if (path === `/api/calls/${ID}/answer`) {
          return reply(409, { code: 'not_ringing', error: 'no longer ringing', request: req({ state: 'missed' }) });
        }
        return reply(500, {});
      });
      const onAnswered = vi.fn();
      const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
      await waitFor(() => expect(result.current.incoming?.request.id).toBe(OTHER));

      vi.useFakeTimers();
      await act(async () => {
        await result.current.answer(ID);
      });
      expect(result.current.incoming).toMatchObject({ notice: null, request: { id: OTHER, state: 'ringing' } });
      act(() => {
        vi.advanceTimersByTime(ENDED_FLASH_MS * 2);
      });
      expect(result.current.incoming?.request.id).toBe(OTHER);
      expect(onAnswered).not.toHaveBeenCalled();
    });

    it('does not let a snapshot older than an SSE event overwrite it', async () => {
      let listCalls = 0;
      let releaseStale: (response: Response) => void = () => undefined;
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          listCalls += 1;
          if (listCalls === 1) return reply(200, { ...EMPTY, active: req() });
          if (listCalls === 2) return new Promise<Response>((resolve) => { releaseStale = resolve; });
          return reply(200, { ...EMPTY, missed: [req({ state: 'missed' })], unseenMissed: 1 });
        }
        return reply(500, {});
      });
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());

      act(() => {
        result.current.handleServerEvent({ event: 'connected', data: {} });
      });
      await waitFor(() => expect(listCalls).toBe(2));
      act(() => {
        result.current.handleServerEvent({ event: 'call.updated', data: { request: req({ state: 'missed' }) } });
      });
      expect(result.current.incoming?.notice).toBe('Missed call');

      // The slow response still shows the call ringing: it predates the event.
      await act(async () => {
        releaseStale(reply(200, { ...EMPTY, active: req() }));
      });
      await waitFor(() => expect(listCalls).toBe(3));
      expect(result.current.incoming?.notice).toBe('Missed call');
      expect(result.current.incoming?.request.state).toBe('missed');
    });

    it('does not bring back a call another window dismissed when an older answer response arrives', async () => {
      let settleAnswer: (response: Response) => void = () => {};
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
        if (path === `/api/calls/${ID}/answer`) {
          return new Promise<Response>((resolve) => {
            settleAnswer = resolve;
          });
        }
        return reply(500, {});
      });
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());

      let answering: Promise<void> = Promise.resolve();
      act(() => {
        answering = result.current.answer(ID);
      });
      await waitFor(() => expect(result.current.incoming?.pending).toBe('answer'));

      // The ring ran out; another window dismissed the missed call before this answer's response came back.
      act(() => {
        result.current.handleServerEvent({
          event: 'call.updated',
          data: { request: req({ state: 'missed', endedAt: 46_000, dismissedAt: 47_000, updatedAt: 47_000 }) },
        });
      });
      expect(result.current.missed).toEqual([]);

      // The 409 describes the call as it was before it was dismissed.
      await act(async () => {
        settleAnswer(reply(409, {
          code: 'not_ringing',
          error: 'no longer ringing',
          request: req({ state: 'missed', endedAt: 46_000, updatedAt: 46_000 }),
        }));
        await answering;
      });
      expect(result.current.missed).toEqual([]);
      expect(result.current.unseenMissed).toBe(0);
    });

    it('does not bring back a dismissed call from an older snapshot either', async () => {
      let listCalls = 0;
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          listCalls += 1;
          return reply(200, { ...EMPTY, missed: [req({ state: 'missed' })], unseenMissed: 1 });
        }
        return reply(500, {});
      });
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.missed).toHaveLength(1));

      act(() => {
        result.current.handleServerEvent({
          event: 'call.updated',
          data: { request: req({ state: 'missed', dismissedAt: 5, updatedAt: 5 }) },
        });
      });
      expect(result.current.missed).toEqual([]);

      act(() => {
        result.current.handleServerEvent({ event: 'connected', data: {} });
      });
      await waitFor(() => expect(listCalls).toBe(2));
      expect(result.current.missed).toEqual([]);
    });

    it('keeps a dismissal the server confirmed when this window\'s dismiss request then fails', async () => {
      let listCalls = 0;
      let failDismiss: (error: Error) => void = () => undefined;
      const log = scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          listCalls += 1;
          return reply(200, listCalls === 1 ? { ...EMPTY, missed: [req({ state: 'missed' })], unseenMissed: 1 } : EMPTY);
        }
        if (path === `/api/calls/${ID}/dismiss`) {
          return new Promise<Response>((_resolve, reject) => { failDismiss = reject; });
        }
        return reply(500, {});
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.missed).toHaveLength(1));

      let dismissing: Promise<void> = Promise.resolve();
      act(() => {
        dismissing = result.current.dismissMissed(ID);
      });
      await waitFor(() => expect(log.some((entry) => entry.path === `/api/calls/${ID}/dismiss`)).toBe(true));
      expect(result.current.missed).toEqual([]);

      // The server took the dismissal and said so on the stream; only the response was lost.
      act(() => {
        result.current.handleServerEvent({
          event: 'call.updated',
          data: { request: req({ state: 'missed', dismissedAt: 5, updatedAt: 5 }) },
        });
      });
      await act(async () => {
        failDismiss(new TypeError('network error'));
        await dismissing;
      });
      expect(listCalls).toBe(2);
      expect(result.current.missed).toEqual([]);

      // A copy from before the dismissal, arriving late, must not put the call back.
      act(() => {
        result.current.handleServerEvent({ event: 'call.updated', data: { request: req({ state: 'missed' }) } });
      });
      expect(result.current.missed).toEqual([]);
      warn.mockRestore();
    });

    it('keeps suppressing an older copy of a call this window dismissed successfully', async () => {
      const log = scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          return reply(200, { ...EMPTY, missed: [req({ state: 'missed' })], unseenMissed: 1 });
        }
        if (path === `/api/calls/${ID}/dismiss`) return reply(200, { request: req({ state: 'missed', dismissedAt: 5 }) });
        return reply(500, {});
      });
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.missed).toHaveLength(1));

      await act(async () => {
        await result.current.dismissMissed(ID);
      });
      expect(log.filter((entry) => entry.method === 'POST')).toHaveLength(1);
      act(() => {
        result.current.handleServerEvent({ event: 'call.updated', data: { request: req({ state: 'missed' }) } });
      });
      expect(result.current.missed).toEqual([]);
    });

    it('drops a lookup of a vanished call when an event about it arrived first', async () => {
      let listCalls = 0;
      let releaseLookup: (response: Response) => void = () => undefined;
      const log = scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          listCalls += 1;
          return reply(200, listCalls === 1 ? { ...EMPTY, active: req() } : EMPTY);
        }
        if (method === 'GET' && path === `/api/calls/${ID}`) {
          return new Promise<Response>((resolve) => { releaseLookup = resolve; });
        }
        return reply(500, {});
      });
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.incoming).not.toBeNull());

      // The reconnect snapshot no longer lists the call, so the hook asks the server about it.
      act(() => {
        result.current.handleServerEvent({ event: 'connected', data: {} });
      });
      await waitFor(() => expect(log.some((entry) => entry.method === 'GET' && entry.path === `/api/calls/${ID}`)).toBe(true));

      // The stream reports how it ended while that lookup is still out.
      act(() => {
        result.current.handleServerEvent({
          event: 'call.updated',
          data: { request: req({ state: 'answered', resolvedBy: 'op_someone-else' }) },
        });
      });
      expect(result.current.incoming?.notice).toBe('Answered on another device');

      // The lookup was read before that: it still says ringing, and must not bring the ringer back.
      await act(async () => {
        releaseLookup(reply(200, { request: req() }));
      });
      expect(result.current.incoming?.notice).toBe('Answered on another device');
      expect(result.current.incoming?.request.state).toBe('answered');
    });

    describe('when an update for another call overtakes a lookup', () => {
      /** An update about a call that is not on the sheet. */
      const unrelatedUpdate = (n: number) => ({
        event: 'call.updated',
        data: { request: req({ id: OTHER, state: 'missed', endedAt: 1, updatedAt: n }) },
      });

      it('asks again for a vanished call instead of leaving the sheet ringing', async () => {
        let listCalls = 0;
        let lookups = 0;
        let releaseFirst: (response: Response) => void = () => undefined;
        scriptedFetch((method, path) => {
          if (method === 'GET' && path === '/api/calls') {
            listCalls += 1;
            return reply(200, listCalls === 1 ? { ...EMPTY, active: req() } : EMPTY);
          }
          if (method === 'GET' && path === `/api/calls/${ID}`) {
            lookups += 1;
            if (lookups === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
            return reply(200, { request: req({ state: 'answered', resolvedBy: 'op_someone-else' }) });
          }
          return reply(500, {});
        });
        const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        act(() => {
          result.current.handleServerEvent({ event: 'connected', data: {} });
        });
        await waitFor(() => expect(lookups).toBe(1));
        act(() => {
          result.current.handleServerEvent(unrelatedUpdate(2));
        });
        await act(async () => {
          releaseFirst(reply(200, { request: req() }));
        });

        await waitFor(() => expect(result.current.incoming?.notice).toBe('Answered on another device'));
        expect(lookups).toBe(2);
      });

      it('asks again after a lost answer and opens the call this window answered', async () => {
        let clientId = '';
        let lookups = 0;
        let releaseFirst: (response: Response) => void = () => undefined;
        scriptedFetch((method, path, body) => {
          if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
          if (path === `/api/calls/${ID}/answer`) {
            clientId = (body as { clientId: string }).clientId;
            throw new TypeError('network error');
          }
          if (method === 'GET' && path === `/api/calls/${ID}`) {
            lookups += 1;
            if (lookups === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
            return reply(200, { request: req({ state: 'answered', resolvedBy: clientId }) });
          }
          return reply(500, {});
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const onAnswered = vi.fn();
        const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        let answering: Promise<void> = Promise.resolve();
        act(() => {
          answering = result.current.answer(ID);
        });
        await waitFor(() => expect(lookups).toBe(1));
        act(() => {
          result.current.handleServerEvent(unrelatedUpdate(2));
        });
        await act(async () => {
          releaseFirst(reply(200, { request: req() }));
          await answering;
        });

        expect(lookups).toBe(2);
        expect(onAnswered).toHaveBeenCalledTimes(1);
        expect(onAnswered).toHaveBeenCalledWith(expect.objectContaining({ id: ID, state: 'answered' }));
        expect(result.current.incoming).toBeNull();
        warn.mockRestore();
      });

      it('does not flash a call\'s ending a second time when the lookup outlasts the notice', async () => {
        let lookups = 0;
        let releaseFirst: (response: Response) => void = () => undefined;
        scriptedFetch((method, path) => {
          if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
          if (path === `/api/calls/${ID}/answer`) throw new TypeError('network error');
          if (method === 'GET' && path === `/api/calls/${ID}`) {
            lookups += 1;
            if (lookups === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
            return reply(200, { request: req({ state: 'cancelled', endedAt: 2, updatedAt: 2 }) });
          }
          return reply(500, {});
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const onAnswered = vi.fn();
        const { result } = renderHook(() => useIncomingCalls({ onAnswered }));
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        let answering: Promise<void> = Promise.resolve();
        act(() => {
          answering = result.current.answer(ID);
        });
        await waitFor(() => expect(lookups).toBe(1));

        // The agent hangs up while that lookup is still out: the stream shows
        // the ending, and the sheet closes after its flash.
        vi.useFakeTimers();
        act(() => {
          result.current.handleServerEvent({
            event: 'call.updated',
            data: { request: req({ state: 'cancelled', endedAt: 2, updatedAt: 2 }) },
          });
        });
        expect(result.current.incoming?.notice).toBe('Call cancelled');
        act(() => {
          vi.advanceTimersByTime(ENDED_FLASH_MS);
        });
        expect(result.current.incoming).toBeNull();

        // The slow lookup comes back (from before the hang-up). Nothing is left to recover.
        await act(async () => {
          releaseFirst(reply(200, { request: req() }));
          await answering;
        });
        expect(lookups).toBe(1);
        expect(result.current.incoming).toBeNull();
        expect(onAnswered).not.toHaveBeenCalled();
        warn.mockRestore();
      });

      it('gives up after a bounded number of tries, and a lost answer can be retried', async () => {
        let lookups = 0;
        const hookRef: { current: ReturnType<typeof useIncomingCalls> | null } = { current: null };
        scriptedFetch((method, path) => {
          if (method === 'GET' && path === '/api/calls') return reply(200, { ...EMPTY, active: req() });
          if (path === `/api/calls/${ID}/answer`) throw new TypeError('network error');
          if (method === 'GET' && path === `/api/calls/${ID}`) {
            lookups += 1;
            // Something else changes while every lookup is out.
            act(() => {
              hookRef.current?.handleServerEvent(unrelatedUpdate(lookups + 1));
            });
            return reply(200, { request: req() });
          }
          return reply(500, {});
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { result } = renderHook(() => {
          const value = useIncomingCalls({ onAnswered: vi.fn() });
          hookRef.current = value;
          return value;
        });
        await waitFor(() => expect(result.current.incoming).not.toBeNull());

        await act(async () => {
          await result.current.answer(ID);
        });
        // The first lookup and two more, then the sheet is handed back for another try.
        expect(lookups).toBe(3);
        expect(result.current.incoming).toMatchObject({ pending: null, notice: null, request: { state: 'ringing' } });
        warn.mockRestore();
      });
    });

    it('does not let an older list overwrite a newer empty one', async () => {
      let listCalls = 0;
      let releaseSlow: (response: Response) => void = () => undefined;
      scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          listCalls += 1;
          // The first load is slow and shows a call that has since ended.
          if (listCalls === 1) return new Promise<Response>((resolve) => { releaseSlow = resolve; });
          return reply(200, EMPTY);
        }
        return reply(500, {});
      });
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(listCalls).toBe(1));

      // A reconnect loads again and gets the current, empty list first.
      await act(async () => {
        await result.current.refresh();
      });
      expect(listCalls).toBe(2);
      expect(result.current.incoming).toBeNull();

      await act(async () => {
        releaseSlow(reply(200, { ...EMPTY, active: req() }));
      });
      // The slow list is older than the empty one already applied: it is loaded again, not applied.
      await waitFor(() => expect(listCalls).toBe(3));
      expect(result.current.incoming).toBeNull();
    });

    describe('when the call list cannot be loaded', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      const flush = (ms: number) => act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });

      it('retries, so a deep link waiting for the list still runs while the stream stays connected', async () => {
        window.history.replaceState(null, '', `/?call=${ID}&action=answer`);
        let listCalls = 0;
        const log = scriptedFetch((method, path) => {
          if (method === 'GET' && path === '/api/calls') {
            listCalls += 1;
            if (listCalls === 1) throw new TypeError('network error');
            return reply(200, { ...EMPTY, active: req() });
          }
          if (path === `/api/calls/${ID}/answer`) return reply(200, { request: req({ state: 'answered' }) });
          return reply(500, {});
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const onAnswered = vi.fn();
        renderHook(() => useIncomingCalls({ onAnswered }));
        await flush(0);
        expect(listCalls).toBe(1);
        expect(log.filter((entry) => entry.method === 'POST')).toHaveLength(0);

        await flush(REFRESH_RETRY_DELAYS_MS[0] - 1);
        expect(listCalls).toBe(1);
        await flush(1);
        expect(listCalls).toBe(2);
        expect(log).toContainEqual(expect.objectContaining({ method: 'POST', path: `/api/calls/${ID}/answer` }));
        expect(onAnswered).toHaveBeenCalledWith(expect.objectContaining({ id: ID, state: 'answered' }));
        warn.mockRestore();
      });

      it('gives up after a bounded number of tries', async () => {
        let listCalls = 0;
        scriptedFetch(() => {
          listCalls += 1;
          throw new TypeError('network error');
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
        await flush(0);
        const total = REFRESH_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
        await flush(total * 2);
        expect(listCalls).toBe(1 + REFRESH_RETRY_DELAYS_MS.length);
        warn.mockRestore();
      });

      /** Two loads in flight at once (the first load and a reconnect's), both about to fail. */
      function twoFailingLoads() {
        const rejects: Array<(error: Error) => void> = [];
        const log = scriptedFetch(() => new Promise<Response>((_resolve, reject) => { rejects.push(reject); }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const lists = () => log.filter((entry) => entry.method === 'GET' && entry.path === '/api/calls').length;
        const failBoth = () => act(async () => {
          for (const reject of rejects) reject(new TypeError('network error'));
          await vi.advanceTimersByTimeAsync(0);
        });
        return { lists, failBoth, warn };
      }

      it('leaves no orphaned retry behind when two loads fail together and the hook unmounts', async () => {
        const { lists, failBoth, warn } = twoFailingLoads();
        const { result, unmount } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
        await flush(0);
        act(() => {
          result.current.handleServerEvent({ event: 'connected', data: {} });
        });
        await flush(0);
        expect(lists()).toBe(2);

        await failBoth();
        unmount();
        await flush(REFRESH_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
        expect(lists()).toBe(2);
        warn.mockRestore();
      });

      it('does not load again once the hook is switched off while a retry is waiting', async () => {
        const { lists, failBoth, warn } = twoFailingLoads();
        const { result, rerender } = renderHook(
          ({ enabled }) => useIncomingCalls({ onAnswered: vi.fn(), enabled }),
          { initialProps: { enabled: true } },
        );
        await flush(0);
        act(() => {
          result.current.handleServerEvent({ event: 'connected', data: {} });
        });
        await flush(0);
        expect(lists()).toBe(2);

        await failBoth();
        rerender({ enabled: false });
        await flush(REFRESH_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
        expect(lists()).toBe(2);
        warn.mockRestore();
      });

      it('does not apply a retry list that is in flight when the hook is switched off', async () => {
        let listCalls = 0;
        let releaseRetry: (response: Response) => void = () => undefined;
        scriptedFetch((method, path) => {
          if (method === 'GET' && path === '/api/calls') {
            listCalls += 1;
            if (listCalls === 1) throw new TypeError('network error');
            return new Promise<Response>((resolve) => { releaseRetry = resolve; });
          }
          return reply(500, {});
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { result, rerender } = renderHook(
          ({ enabled }) => useIncomingCalls({ onAnswered: vi.fn(), enabled }),
          { initialProps: { enabled: true } },
        );
        await flush(0);
        expect(listCalls).toBe(1);

        // Wait for the retry timer, then leave its list in flight.
        await flush(REFRESH_RETRY_DELAYS_MS[0]);
        expect(listCalls).toBe(2);

        rerender({ enabled: false });
        await act(async () => {
          releaseRetry(reply(200, { ...EMPTY, active: req() }));
        });
        await flush(0);

        expect(result.current.incoming).toBeNull();
        expect(result.current.missed).toEqual([]);
        warn.mockRestore();
      });

      it('stops retrying when the hook unmounts', async () => {
        let listCalls = 0;
        scriptedFetch(() => {
          listCalls += 1;
          throw new TypeError('network error');
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { unmount } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
        await flush(0);
        expect(listCalls).toBe(1);

        unmount();
        await flush(REFRESH_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
        expect(listCalls).toBe(1);
        warn.mockRestore();
      });
    });

    describe('when the hook is switched off or goes away with a list in flight', () => {
      /** A call list request that stays out until the test resolves it. */
      function deferredList() {
        let release: (response: Response) => void = () => undefined;
        const log = scriptedFetch((method, path) => {
          if (method === 'GET' && path === '/api/calls') {
            return new Promise<Response>((resolve) => { release = resolve; });
          }
          if (path === `/api/calls/${ID}/decline`) return reply(200, { request: req({ state: 'declined' }) });
          if (path === `/api/calls/${ID}/answer`) return reply(200, { request: req({ state: 'answered' }) });
          return reply(500, {});
        });
        return {
          log,
          release: (body: unknown) => release(reply(200, body)),
          lists: () => log.filter((entry) => entry.method === 'GET' && entry.path === '/api/calls').length,
          posts: () => log.filter((entry) => entry.method === 'POST'),
        };
      }

      it('does not apply the list or run its queued link once the hook is switched off', async () => {
        window.history.replaceState(null, '', `/?call=${ID}&action=answer`);
        const { release, lists, posts } = deferredList();
        const onAnswered = vi.fn();
        const { result, rerender } = renderHook(
          ({ enabled }) => useIncomingCalls({ onAnswered, enabled }),
          { initialProps: { enabled: true } },
        );
        await waitFor(() => expect(lists()).toBe(1));

        act(() => {
          rerender({ enabled: false });
        });
        await act(async () => {
          release({
            ...EMPTY,
            active: req(),
            missed: [req({ id: OTHER, state: 'missed', endedAt: 46_000 })],
            unseenMissed: 1,
          });
        });

        expect(result.current.incoming).toBeNull();
        expect(result.current.missed).toEqual([]);
        expect(result.current.unseenMissed).toBe(0);
        expect(posts()).toHaveLength(0);
        expect(onAnswered).not.toHaveBeenCalled();
      });

      it('does not run a queued link after the hook is switched off and back on', async () => {
        window.history.replaceState(null, '', `/?call=${ID}&action=decline`);
        let releaseFirst: (response: Response) => void = () => undefined;
        let lists = 0;
        const log = scriptedFetch((method, path) => {
          if (method === 'GET' && path === '/api/calls') {
            lists += 1;
            // The first load is still out when the hook is switched off.
            if (lists === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
            return reply(200, { ...EMPTY, active: req() });
          }
          if (path === `/api/calls/${ID}/decline`) return reply(200, { request: req({ state: 'declined' }) });
          return reply(500, {});
        });
        const { result, rerender } = renderHook(
          ({ enabled }) => useIncomingCalls({ onAnswered: vi.fn(), enabled }),
          { initialProps: { enabled: true } },
        );
        await waitFor(() => expect(lists).toBe(1));

        act(() => {
          rerender({ enabled: false });
        });
        await act(async () => {
          releaseFirst(reply(200, { ...EMPTY, active: req() }));
        });

        // The list loads again, but the link that waited through the disable is gone.
        act(() => {
          rerender({ enabled: true });
        });
        await waitFor(() => expect(result.current.incoming?.request.id).toBe(ID));

        expect(log.filter((entry) => entry.method === 'POST')).toHaveLength(0);
        expect(result.current.incoming).toMatchObject({ notice: null, request: { state: 'ringing' } });
      });

      it('refetches a list that started before a disable instead of applying it after re-enable', async () => {
        let lists = 0;
        let releaseFirst: (response: Response) => void = () => undefined;
        scriptedFetch((method, path) => {
          if (method === 'GET' && path === '/api/calls') {
            lists += 1;
            if (lists === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
            // The re-enable load stays out too, so the pre-disable response is
            // the only list that can land first.
            if (lists === 2) return new Promise<Response>(() => undefined);
            return reply(200, EMPTY);
          }
          return reply(500, {});
        });
        const { result, rerender } = renderHook(
          ({ enabled }) => useIncomingCalls({ onAnswered: vi.fn(), enabled }),
          { initialProps: { enabled: true } },
        );
        await waitFor(() => expect(lists).toBe(1));

        act(() => {
          rerender({ enabled: false });
        });
        act(() => {
          rerender({ enabled: true });
        });
        await waitFor(() => expect(lists).toBe(2));

        // The pre-disable list lands after the hook is back on, before its new
        // list does. It must be dropped and fetched again, not applied.
        await act(async () => {
          releaseFirst(reply(200, { ...EMPTY, active: req({ id: OTHER }) }));
        });

        expect(result.current.incoming).toBeNull();
        await waitFor(() => expect(lists).toBe(3));
        expect(result.current.incoming).toBeNull();
      });

      it('does not re-read the URL deep link after the hook is switched off and back on', async () => {
        window.history.replaceState(null, '', `/?call=${ID}&action=decline`);
        // Embedded browsers can refuse replaceState, so the link stays in the
        // URL; it must still be read only once per page load.
        const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {
          throw new Error('replaceState refused');
        });
        try {
          let lists = 0;
          let releaseFirst: (response: Response) => void = () => undefined;
          const log = scriptedFetch((method, path) => {
            if (method === 'GET' && path === '/api/calls') {
              lists += 1;
              if (lists === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
              return reply(200, { ...EMPTY, active: req() });
            }
            if (path === `/api/calls/${ID}/decline`) return reply(200, { request: req({ state: 'declined' }) });
            return reply(500, {});
          });
          const { result, rerender } = renderHook(
            ({ enabled }) => useIncomingCalls({ onAnswered: vi.fn(), enabled }),
            { initialProps: { enabled: true } },
          );
          await waitFor(() => expect(lists).toBe(1));
          expect(window.location.search).toContain(`call=${ID}`);

          act(() => {
            rerender({ enabled: false });
          });
          await act(async () => {
            releaseFirst(reply(200, { ...EMPTY, active: req() }));
          });
          act(() => {
            rerender({ enabled: true });
          });
          await waitFor(() => expect(result.current.incoming?.request.id).toBe(ID));

          expect(log.filter((entry) => entry.method === 'POST')).toHaveLength(0);
        } finally {
          replaceState.mockRestore();
        }
      });

      it('does not run its queued link after the hook unmounts', async () => {
        window.history.replaceState(null, '', `/?call=${ID}&action=answer`);
        const { release, lists, posts } = deferredList();
        const onAnswered = vi.fn();
        const { unmount } = renderHook(() => useIncomingCalls({ onAnswered }));
        await waitFor(() => expect(lists()).toBe(1));

        unmount();
        // A list that lands after unmount must not reach act: an answer here
        // would post and open the call screen for a hook that is already gone.
        await act(async () => {
          release({ ...EMPTY, active: req() });
        });

        expect(posts()).toHaveLength(0);
        expect(onAnswered).not.toHaveBeenCalled();
      });
    });

    it('reloads the list when marking seen or dismissing fails', async () => {
      let listCalls = 0;
      const log = scriptedFetch((method, path) => {
        if (method === 'GET' && path === '/api/calls') {
          listCalls += 1;
          return reply(200, { ...EMPTY, missed: [req({ state: 'missed' })], unseenMissed: 1 });
        }
        return reply(500, { error: 'boom' });
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { result } = renderHook(() => useIncomingCalls({ onAnswered: vi.fn() }));
      await waitFor(() => expect(result.current.unseenMissed).toBe(1));

      await act(async () => {
        await result.current.markMissedSeen();
      });
      expect(listCalls).toBe(2);
      expect(result.current.unseenMissed).toBe(1);

      await act(async () => {
        await result.current.dismissMissed(ID);
      });
      expect(listCalls).toBe(3);
      expect(result.current.missed.map((entry) => entry.id)).toEqual([ID]);
      expect(log.filter((entry) => entry.method === 'POST')).toHaveLength(2);
      warn.mockRestore();
    });
  });
});
