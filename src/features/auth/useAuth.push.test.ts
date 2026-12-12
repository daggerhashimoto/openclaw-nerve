/** Sign-out must stop this device's pushes while the session cookie still exists. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

describe('useAuth logout and push', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.doUnmock('@/push/subscription');
    vi.restoreAllMocks();
  });

  it('releases the push subscription before the logout request clears the cookie', async () => {
    const order: string[] = [];
    vi.doMock('@/push/subscription', () => ({
      releasePushForSignOut: vi.fn(async () => {
        order.push('push-release');
      }),
    }));
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/api/auth/logout')) order.push('logout-request');
      return { ok: true, json: async () => ({ ok: true, authEnabled: true, authenticated: true }) };
    });

    const { useAuth } = await import('./useAuth.js');
    const { result } = renderHook(() => useAuth());
    await waitFor(() => expect(result.current.state).toBe('authenticated'));

    await act(async () => {
      await result.current.logout();
    });

    expect(order).toEqual(['push-release', 'logout-request']);
    expect(result.current.state).toBe('login');
  });

  it('still signs out when releasing push throws', async () => {
    vi.doMock('@/push/subscription', () => ({
      releasePushForSignOut: vi.fn(async () => {
        throw new Error('push service exploded');
      }),
    }));
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, authEnabled: true, authenticated: true }),
    });

    const { useAuth } = await import('./useAuth.js');
    const { result } = renderHook(() => useAuth());
    await waitFor(() => expect(result.current.state).toBe('authenticated'));

    await act(async () => {
      await result.current.logout();
    });

    expect(result.current.state).toBe('login');
  });
});
