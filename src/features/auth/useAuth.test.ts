/** Tests for useAuth hook. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

describe('useAuth', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.resetModules();
  });

  afterEach(() => {
    localStorage.removeItem('nerve:sign-out-pending');
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  async function importUseAuth(
    statusResponse: Record<string, unknown> = { authEnabled: false, authenticated: true },
    loginOverride?: () => Response | Promise<Response>,
  ) {
    // Mock fetch before importing the module (module fires fetch on load)
    globalThis.fetch = vi.fn().mockImplementation(async (url: string, opts?: RequestInit) => {
      if (typeof url === 'string' && url.includes('/api/auth/status')) {
        return { ok: true, json: async () => statusResponse };
      }
      if (typeof url === 'string' && url.includes('/api/auth/login')) {
        if (loginOverride) return loginOverride();
        const body = JSON.parse(opts?.body as string || '{}');
        if (body.password === 'correct') {
          return { ok: true, json: async () => ({ ok: true }) };
        }
        return { ok: true, json: async () => ({ ok: false, error: 'Invalid password' }) };
      }
      if (typeof url === 'string' && url.includes('/api/auth/logout')) {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({}) };
    });

    const mod = await import('./useAuth.js');
    return mod.useAuth;
  }

  it('resolves to authenticated when auth is disabled', async () => {
    const useAuth = await importUseAuth({ authEnabled: false, authenticated: true });
    const { result } = renderHook(() => useAuth());

    await waitFor(() => {
      expect(result.current.state).toBe('authenticated');
    });
  });

  it('resolves to login when auth is enabled and not authenticated', async () => {
    const useAuth = await importUseAuth({ authEnabled: true, authenticated: false });
    const { result } = renderHook(() => useAuth());

    await waitFor(() => {
      expect(result.current.state).toBe('login');
    });
  });

  it('login with correct password transitions to authenticated', async () => {
    const useAuth = await importUseAuth({ authEnabled: true, authenticated: false });
    const { result } = renderHook(() => useAuth());

    await waitFor(() => {
      expect(result.current.state).toBe('login');
    });

    await act(async () => {
      await result.current.login('correct');
    });

    expect(result.current.state).toBe('authenticated');
  });

  it('login with wrong password sets error', async () => {
    const useAuth = await importUseAuth({ authEnabled: true, authenticated: false });
    const { result } = renderHook(() => useAuth());

    await waitFor(() => {
      expect(result.current.state).toBe('login');
    });

    await act(async () => {
      await result.current.login('wrong');
    });

    expect(result.current.error).toContain('Invalid password');
    expect(result.current.state).toBe('login');
  });

  describe('login failures', () => {
    // Mirrors server/middleware/rate-limit.ts: a plain-text body with Retry-After in whole seconds.
    const rateLimited = (headers: Record<string, string> = {}) => () =>
      new Response('Too many requests. Please try again later.', {
        status: 429,
        headers: { 'Content-Type': 'text/plain; charset=UTF-8', ...headers },
      });

    async function loginWith(loginOverride: () => Response | Promise<Response>) {
      const useAuth = await importUseAuth({ authEnabled: true, authenticated: false }, loginOverride);
      const { result } = renderHook(() => useAuth());

      await waitFor(() => {
        expect(result.current.state).toBe('login');
      });

      await act(async () => {
        await result.current.login('anything');
      });

      return result;
    }

    it('names the wait when a 429 carries Retry-After', async () => {
      const result = await loginWith(rateLimited({ 'Retry-After': '42' }));

      expect(result.current.error).toBe('Too many attempts. Try again in 42 seconds.');
      expect(result.current.state).toBe('login');
    });

    it('uses the singular for a one second wait', async () => {
      const result = await loginWith(rateLimited({ 'Retry-After': '1' }));

      expect(result.current.error).toBe('Too many attempts. Try again in 1 second.');
    });

    it('falls back to a generic message when a 429 has no Retry-After', async () => {
      const result = await loginWith(rateLimited());

      expect(result.current.error).toBe('Too many attempts. Wait a minute and try again.');
      expect(result.current.state).toBe('login');
    });

    it.each(['0', '-5', 'soon', '1.5', 'Wed, 21 Oct 2026 07:28:00 GMT'])(
      'falls back to the generic message for an unusable Retry-After (%s)',
      async (value) => {
        const result = await loginWith(rateLimited({ 'Retry-After': value }));

        expect(result.current.error).toBe('Too many attempts. Wait a minute and try again.');
      },
    );

    it('still prefers the server message for a JSON error body', async () => {
      const result = await loginWith(
        () => new Response(JSON.stringify({ error: 'Password required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      expect(result.current.error).toBe('Password required');
    });

    it('reports a failed login, not a lost connection, for a non-JSON client error', async () => {
      const result = await loginWith(() => new Response('Forbidden', { status: 403 }));

      expect(result.current.error).toBe('You could not be signed in.');
      expect(result.current.state).toBe('login');
    });

    it('keeps the connection message for a non-JSON server error', async () => {
      const result = await loginWith(
        () => new Response('<html>Bad Gateway</html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        }),
      );

      expect(result.current.error).toBe('Nerve does not answer. Try again in a moment.');
      expect(result.current.state).toBe('login');
    });

    it('reports a lost connection when the login request itself fails', async () => {
      const result = await loginWith(() => Promise.reject(new Error('Network error')));

      expect(result.current.error).toBe('Nerve does not answer. Try again in a moment.');
      expect(result.current.state).toBe('login');
    });
  });

  it('logout transitions to login', async () => {
    const useAuth = await importUseAuth({ authEnabled: false, authenticated: true });
    const { result } = renderHook(() => useAuth());

    await waitFor(() => {
      expect(result.current.state).toBe('authenticated');
    });

    await act(async () => {
      await result.current.logout();
    });

    expect(result.current.state).toBe('login');
  });

  it.each([() => Promise.reject(new Error('offline')), () => new Response('error', { status: 503 }),
    () => new Response('<html>proxy</html>')])('locks across reload until logout is confirmed', async (failure) => {
    const useAuth = await importUseAuth({ authEnabled: true, authenticated: true });
    const first = renderHook(() => useAuth());
    await waitFor(() => expect(first.result.current.state).toBe('authenticated'));
    const request = vi.fn().mockImplementation(failure);
    globalThis.fetch = request;
    localStorage.setItem('nerve-input-history', 'private');
    await act(async () => first.result.current.logout());
    expect(first.result.current.state).toBe('sign-out-pending');
    expect(localStorage.getItem('nerve-input-history')).toBeNull();
    first.unmount();

    vi.resetModules();
    const reloaded = await import('./useAuth.js');
    const second = renderHook(() => reloaded.useAuth());
    await waitFor(() => expect(second.result.current.state).toBe('sign-out-pending'));
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/auth/logout', '/api/auth/logout']);
    request.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ authEnabled: true, authenticated: false, loginMethod: 'gateway-token' })));
    await act(async () => second.result.current.retry());
    expect(second.result.current.state).toBe('login');
    expect(second.result.current.usesGatewayToken).toBe(true);
    expect(localStorage.getItem('nerve:sign-out-pending')).toBeNull();
  });

  describe('a session that ended while the app was open', () => {
    it('retries only status when login settings fail after a confirmed logout', async () => {
      localStorage.setItem('nerve:sign-out-pending', '1');
      const request = vi.fn().mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(Response.json({ authEnabled: true, authenticated: false, loginMethod: 'gateway-token' }));
      globalThis.fetch = request;
      const { useAuth } = await import('./useAuth.js');
      const { result } = renderHook(() => useAuth());
      await waitFor(() => expect(result.current.state).toBe('error'));
      expect(localStorage.getItem('nerve:sign-out-pending')).toBeNull();
      await act(async () => result.current.retry());
      expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/auth/logout', '/api/auth/status', '/api/auth/status']);
      expect(result.current.state).toBe('login');
      expect(result.current.usesGatewayToken).toBe(true);
    });

    /** Load the module signed in, then let `statusNow` answer the check made later. */
    async function signedInThen(statusNow: () => Response | Promise<Response>) {
      const useAuth = await importUseAuth({ authEnabled: true, authenticated: true });
      const mod = await import('./useAuth.js');
      const { result } = renderHook(() => useAuth());
      await waitFor(() => {
        expect(result.current.state).toBe('authenticated');
      });
      const fetchLater = vi.fn(async () => statusNow());
      globalThis.fetch = fetchLater as unknown as typeof fetch;
      return { result, fetchLater, showLoginIfSessionEnded: mod.showLoginIfSessionEnded };
    }

    const status = (body: unknown) => () =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

    it('shows the login page when the server says the session is gone', async () => {
      const { result, fetchLater, showLoginIfSessionEnded } = await signedInThen(
        status({ authEnabled: true, authenticated: false }),
      );

      await act(async () => {
        await showLoginIfSessionEnded();
      });

      expect(fetchLater).toHaveBeenCalledWith('/api/auth/status', expect.objectContaining({ credentials: 'include' }));
      expect(result.current.state).toBe('login');
    });

    it('keeps the app when the session is still good', async () => {
      const { result, showLoginIfSessionEnded } = await signedInThen(
        status({ authEnabled: true, authenticated: true }),
      );

      await act(async () => {
        await showLoginIfSessionEnded();
      });

      expect(result.current.state).toBe('authenticated');
    });

    it('keeps the app when the check itself fails, since that says nothing about the session', async () => {
      const failures: Array<() => Response | Promise<Response>> = [
        () => Promise.reject(new Error('Network error')),
        () => new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
        () => new Response(JSON.stringify({ error: 'down' }), { status: 500 }),
        () => new Response('not json', { status: 200 }),
      ];
      for (const failure of failures) {
        vi.resetModules();
        const { result, showLoginIfSessionEnded } = await signedInThen(failure);

        await act(async () => {
          await showLoginIfSessionEnded();
        });

        expect(result.current.state).toBe('authenticated');
      }
    });

    it('keeps the app when the server has auth off', async () => {
      const { result, showLoginIfSessionEnded } = await signedInThen(
        status({ authEnabled: false, authenticated: true }),
      );

      await act(async () => {
        await showLoginIfSessionEnded();
      });

      expect(result.current.state).toBe('authenticated');
    });
  });

  it('resolves to error when initial status fetch fails and recovers on retry', async () => {
    let attempt = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('Network error');
      return { ok: true, status: 200, json: async () => ({ authEnabled: false, authenticated: true }) };
    });
    vi.resetModules();

    const mod = await import('./useAuth.js');
    const { result } = renderHook(() => mod.useAuth());

    await waitFor(() => {
      expect(result.current.state).toBe('error');
    });

    await act(async () => {
      await result.current.retry();
    });

    expect(result.current.state).toBe('authenticated');
  });

  it('resolves to error when initial status returns a 502 non-JSON body', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('<html>Bad Gateway</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    vi.resetModules();

    const mod = await import('./useAuth.js');
    const { result } = renderHook(() => mod.useAuth());

    await waitFor(() => {
      expect(result.current.state).toBe('error');
    });
  });

  it('boots cleanly when AbortSignal.timeout is unavailable (Safari < 16.4) and clears fallback timers', async () => {
    const originalTimeout = AbortSignal.timeout;
    Object.defineProperty(AbortSignal, 'timeout', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      const { timeoutSignal } = await import('./connectDefaults');
      vi.useFakeTimers();
      try {
        const cancelled = timeoutSignal(1_000);
        cancelled.clear();
        vi.advanceTimersByTime(2_000);
        expect(cancelled.signal.aborted).toBe(false);

        const expiring = timeoutSignal(500);
        vi.advanceTimersByTime(500);
        expect(expiring.signal.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }

      const useAuth = await importUseAuth({ authEnabled: false, authenticated: true });
      const { result } = renderHook(() => useAuth());

      await waitFor(() => {
        expect(result.current.state).toBe('authenticated');
      });
    } finally {
      Object.defineProperty(AbortSignal, 'timeout', {
        configurable: true,
        writable: true,
        value: originalTimeout,
      });
    }
  });
});
