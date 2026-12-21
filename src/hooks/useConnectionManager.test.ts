/** Tests for useConnectionManager hook. */
import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

// Mock GatewayContext exports used by useConnectionManager
const connectMock = vi.fn(async () => {});
const disconnectMock = vi.fn();
const gateway = { connectionState: 'disconnected' };

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({
    connectionState: gateway.connectionState,
    connect: connectMock,
    disconnect: disconnectMock,
  }),
  loadConfig: vi.fn(() => ({})),
  saveConfig: vi.fn(),
}));

describe('useConnectionManager', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    vi.resetModules();
    connectMock.mockClear();
    disconnectMock.mockClear();
    gateway.connectionState = 'disconnected';
    // The mocked module outlives a test: forget the config the last one saved.
    const { loadConfig, saveConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReset();
    vi.mocked(saveConfig).mockClear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('auto-connects without token when serverSideAuth is true and wsUrl is provided', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        wsUrl: 'ws://127.0.0.1:18789/ws',
        token: null,
        authEnabled: true,
        serverSideAuth: true,
      }),
    });

    const mod = await import('./useConnectionManager');
    const { result } = renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(connectMock).toHaveBeenCalledTimes(1);
    });

    expect(connectMock).toHaveBeenCalledWith('ws://127.0.0.1:18789/ws', '');
    expect(result.current.serverSideAuth).toBe(true);
  });

  it('shows the official gateway url in the UI even when a stale custom saved URL exists', async () => {
    const { loadConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReturnValue({ url: 'ws://custom.host:1234/ws', token: 'saved-token' });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ wsUrl: 'ws://default:1234/ws', serverSideAuth: true }),
    });

    const mod = await import('./useConnectionManager');
    const { result } = renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(result.current.serverSideAuth).toBe(true);
    });

    expect(connectMock).not.toHaveBeenCalled();
    expect(result.current.editableUrl).toBe('ws://default:1234/ws');
    expect(result.current.editableToken).toBe('');
  });

  it('keeps a manually saved token when the official url changes but server-side auth is unavailable', async () => {
    const { loadConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReturnValue({ url: 'ws://custom.host:1234/ws', token: 'saved-token' });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ wsUrl: 'ws://default:1234/ws', serverSideAuth: false }),
    });

    const mod = await import('./useConnectionManager');
    const { result } = renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(result.current.officialUrl).toBe('ws://default:1234/ws');
    });

    expect(connectMock).not.toHaveBeenCalled();
    expect(result.current.editableUrl).toBe('ws://default:1234/ws');
    expect(result.current.editableToken).toBe('saved-token');
  });

  it('auto-connects if saved URL matches official URL but token is missing (Managed Upgrade)', async () => {
    const { loadConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReturnValue({ url: 'ws://official:18789/ws', token: '' });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ wsUrl: 'ws://official:18789/ws', serverSideAuth: true }),
    });

    const mod = await import('./useConnectionManager');
    renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(connectMock).toHaveBeenCalledWith('ws://official:18789/ws', '');
    });
  });

  it('auto-connects and clears stale saved token when saved URL is the official loopback alias', async () => {
    const { loadConfig, saveConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReturnValue({ url: 'ws://localhost:18789/ws', token: 'stale-token' });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ wsUrl: 'ws://127.0.0.1:18789/ws', serverSideAuth: true }),
    });

    const mod = await import('./useConnectionManager');
    const { result } = renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(connectMock).toHaveBeenCalledWith('ws://127.0.0.1:18789/ws', '');
    });

    // GatewayContext.connect persists the config itself; the manager must not save it a second time.
    expect(saveConfig).not.toHaveBeenCalled();
    expect(result.current.editableUrl).toBe('ws://127.0.0.1:18789/ws');
    expect(result.current.editableToken).toBe('');
  });

  it('forces empty token on reconnect when serverSideAuth is active for official URL', async () => {
    const { loadConfig, saveConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReturnValue({ url: 'ws://official:18789/ws', token: 'stale-token' });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ wsUrl: 'ws://official:18789/ws', serverSideAuth: true }),
    });

    const mod = await import('./useConnectionManager');
    const { result } = renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(result.current.serverSideAuth).toBe(true);
    });

    await act(async () => {
      await result.current.handleReconnect();
    });

    expect(saveConfig).toHaveBeenCalledWith('ws://official:18789/ws', '');
    expect(connectMock).toHaveBeenCalledWith('ws://official:18789/ws', '');
    expect(result.current.editableToken).toBe('');
  });

  it('treats loopback aliases as the official gateway during reconnect', async () => {
    const { loadConfig, saveConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReturnValue({ url: 'ws://localhost:18789/ws', token: 'stale-token' });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ wsUrl: 'ws://127.0.0.1:18789/ws', serverSideAuth: true }),
    });

    const mod = await import('./useConnectionManager');
    const { result } = renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(result.current.serverSideAuth).toBe(true);
    });

    connectMock.mockClear();
    vi.mocked(saveConfig).mockClear();

    await act(async () => {
      await result.current.handleReconnect();
    });

    expect(saveConfig).toHaveBeenCalledWith('ws://127.0.0.1:18789/ws', '');
    expect(connectMock).toHaveBeenCalledWith('ws://127.0.0.1:18789/ws', '');
    expect(result.current.editableUrl).toBe('ws://127.0.0.1:18789/ws');
    expect(result.current.editableToken).toBe('');
  });

  it('reconnects with the edited URL and token while the socket is already reconnecting', async () => {
    const { loadConfig, saveConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReturnValue({ url: 'ws://old.host:1234/ws', token: 'old-token' });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ wsUrl: 'ws://default:1234/ws', serverSideAuth: false }),
    });

    gateway.connectionState = 'reconnecting';
    const mod = await import('./useConnectionManager');
    const { result } = renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(result.current.officialUrl).toBe('ws://default:1234/ws');
    });

    act(() => {
      result.current.setEditableUrl('ws://moved.host:1234/ws');
      result.current.setEditableToken('new-token');
    });

    await act(async () => {
      await result.current.handleReconnect();
    });

    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(saveConfig).toHaveBeenCalledWith('ws://moved.host:1234/ws', 'new-token');
    expect(connectMock).toHaveBeenCalledWith('ws://moved.host:1234/ws', 'new-token');
  });

  it('does not start a second connect while the first one is still in flight', async () => {
    const { loadConfig } = await import('../contexts/GatewayContext');
    vi.mocked(loadConfig).mockReturnValue({ url: 'ws://old.host:1234/ws', token: 'old-token' });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ wsUrl: 'ws://default:1234/ws', serverSideAuth: false }),
    });

    gateway.connectionState = 'connecting';
    const mod = await import('./useConnectionManager');
    const { result } = renderHook(() => mod.useConnectionManager());

    await waitFor(() => {
      expect(result.current.officialUrl).toBe('ws://default:1234/ws');
    });

    await act(async () => {
      await result.current.handleReconnect();
    });

    expect(disconnectMock).not.toHaveBeenCalled();
    expect(connectMock).not.toHaveBeenCalled();
  });

  describe('when the gateway is not up yet', () => {
    const OFFICIAL = 'ws://127.0.0.1:18789/ws';

    function serveDefaults(serverSideAuth = true) {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ wsUrl: OFFICIAL, token: null, serverSideAuth }),
      });
    }

    /** The defaults answer arrives only when the returned function is called. */
    function serveDefaultsLater(serverSideAuth = true) {
      let answer: () => void = () => {};
      globalThis.fetch = vi.fn().mockReturnValue(new Promise((resolve) => {
        answer = () => resolve({
          ok: true,
          json: async () => ({ wsUrl: OFFICIAL, token: null, serverSideAuth }),
        });
      }));
      return () => answer();
    }

    /** Let the defaults fetch and the attempt it starts settle, then move the clock. */
    async function advance(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    beforeEach(() => {
      vi.useFakeTimers();
      // No jitter, so the backoff is 1000, 1500, 2250 ms, the same as a reconnect.
      vi.spyOn(Math, 'random').mockReturnValue(0);
    });

    afterEach(() => {
      vi.useRealTimers();
      connectMock.mockReset();
    });

    function delayFirstDefaults() {
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
      vi.mocked(globalThis.fetch).mockImplementationOnce((_url, init) => new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
      }));
      return () => deadline.abort();
    }

    it('retries a slow initial defaults read once and connects without manual input', async () => {
      const mod = await import('./useConnectionManager');
      serveDefaults();
      const expire = delayFirstDefaults();
      const { result } = renderHook(() => mod.useConnectionManager(), { wrapper: StrictMode });
      expire();
      await advance(0);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(connectMock).toHaveBeenCalledExactlyOnceWith(OFFICIAL, '');
      expect(result.current.dialogOpen).toBe(false);
    });

    it('keeps the manual form available and does not overwrite edits during the retry', async () => {
      const mod = await import('./useConnectionManager');
      const answer = serveDefaultsLater();
      const expire = delayFirstDefaults();
      const { result } = renderHook(() => mod.useConnectionManager());
      expire();
      await advance(0);
      expect(result.current.dialogOpen).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      act(() => {
        result.current.cancelAutoConnect();
        result.current.setEditableUrl('ws://custom:1234/ws');
      });
      answer();
      await advance(0);
      expect(connectMock).not.toHaveBeenCalled();
      expect(result.current.editableUrl).toBe('ws://custom:1234/ws');
    });

    it('stops after the second deadline and leaves the form open', async () => {
      const mod = await import('./useConnectionManager');
      serveDefaults();
      const first = delayFirstDefaults();
      const second = delayFirstDefaults();
      const { result } = renderHook(() => mod.useConnectionManager());
      first();
      await advance(0);
      second();
      await advance(60_000);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(connectMock).not.toHaveBeenCalled();
      expect(result.current.dialogOpen).toBe(true);
    });

    it('retries the automatic connect on the reconnect backoff until it connects', async () => {
      serveDefaults();
      connectMock
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'));

      const mod = await import('./useConnectionManager');
      const { result } = renderHook(() => mod.useConnectionManager());

      await advance(0);
      expect(connectMock).toHaveBeenCalledTimes(1);
      expect(result.current.dialogOpen).toBe(true);

      await advance(999);
      expect(connectMock).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(connectMock).toHaveBeenCalledTimes(2);

      await advance(1500);
      expect(connectMock).toHaveBeenCalledTimes(3);

      // The fourth attempt gets through: the form closes and the retrying ends.
      await advance(2250);
      expect(connectMock).toHaveBeenCalledTimes(4);
      expect(connectMock).toHaveBeenLastCalledWith(OFFICIAL, '');
      expect(result.current.dialogOpen).toBe(false);

      await advance(120_000);
      expect(connectMock).toHaveBeenCalledTimes(4);
    });

    it('stops retrying once the operator connects by hand', async () => {
      serveDefaults();
      connectMock.mockRejectedValue(new Error('down'));

      const mod = await import('./useConnectionManager');
      const { result } = renderHook(() => mod.useConnectionManager());

      await advance(0);
      expect(connectMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await result.current.handleConnect('ws://other.host:18789', 'typed-token').catch(() => {});
      });
      expect(connectMock).toHaveBeenCalledTimes(2);

      // Neither the automatic connect nor the manual one is tried again.
      await advance(300_000);
      expect(connectMock).toHaveBeenCalledTimes(2);
    });

    it('stops retrying once the operator edits the URL or token', async () => {
      serveDefaults();
      connectMock.mockRejectedValue(new Error('down'));

      const mod = await import('./useConnectionManager');
      const { result } = renderHook(() => mod.useConnectionManager());

      await advance(0);
      expect(connectMock).toHaveBeenCalledTimes(1);

      act(() => {
        result.current.cancelAutoConnect();
      });

      await advance(300_000);
      expect(connectMock).toHaveBeenCalledTimes(1);
    });

    it('does not let an attempt already in flight schedule another after the operator takes over', async () => {
      serveDefaults();
      let failAttempt: (e: Error) => void = () => {};
      connectMock.mockImplementationOnce(() => new Promise<void>((_, reject) => { failAttempt = reject; }));

      const mod = await import('./useConnectionManager');
      const { result } = renderHook(() => mod.useConnectionManager());

      await advance(0);
      expect(connectMock).toHaveBeenCalledTimes(1);

      act(() => {
        result.current.cancelAutoConnect();
      });
      failAttempt(new Error('Connection timed out'));

      await advance(300_000);
      expect(connectMock).toHaveBeenCalledTimes(1);
    });

    it('stops retrying when the page goes away', async () => {
      serveDefaults();
      connectMock.mockRejectedValue(new Error('down'));

      const mod = await import('./useConnectionManager');
      const { unmount } = renderHook(() => mod.useConnectionManager());

      await advance(0);
      expect(connectMock).toHaveBeenCalledTimes(1);

      unmount();

      await advance(300_000);
      expect(connectMock).toHaveBeenCalledTimes(1);
    });

    it('does not start the automatic connect when the operator edits the form before the defaults arrive', async () => {
      const answerDefaults = serveDefaultsLater();
      connectMock.mockRejectedValue(new Error('down'));

      const mod = await import('./useConnectionManager');
      const { result } = renderHook(() => mod.useConnectionManager());
      await advance(0);

      act(() => {
        result.current.cancelAutoConnect();
      });
      answerDefaults();
      await advance(300_000);

      expect(result.current.serverSideAuth).toBe(true);
      expect(connectMock).not.toHaveBeenCalled();
    });

    it('does not start the automatic connect when the page goes away before the defaults arrive', async () => {
      const answerDefaults = serveDefaultsLater();
      connectMock.mockRejectedValue(new Error('down'));

      const mod = await import('./useConnectionManager');
      const { unmount } = renderHook(() => mod.useConnectionManager());
      await advance(0);

      unmount();
      answerDefaults();
      await advance(300_000);

      expect(connectMock).not.toHaveBeenCalled();
    });

    it('does not retry an attempt that fails after the page has gone away', async () => {
      serveDefaults();
      let failAttempt: (e: Error) => void = () => {};
      connectMock.mockImplementationOnce(() => new Promise<void>((_, reject) => { failAttempt = reject; }));

      const mod = await import('./useConnectionManager');
      const { unmount } = renderHook(() => mod.useConnectionManager());
      await advance(0);
      expect(connectMock).toHaveBeenCalledTimes(1);

      unmount();
      failAttempt(new Error('down'));
      await advance(300_000);

      expect(connectMock).toHaveBeenCalledTimes(1);
    });

    it('still starts under StrictMode, whose effect replay is not the page going away', async () => {
      const answerDefaults = serveDefaultsLater();

      const mod = await import('./useConnectionManager');
      renderHook(() => mod.useConnectionManager(), { wrapper: StrictMode });
      await advance(0);

      answerDefaults();
      await advance(0);

      expect(connectMock).toHaveBeenCalledTimes(1);
      expect(connectMock).toHaveBeenCalledWith(OFFICIAL, '');
    });

    it('stops retrying once the operator reconnects from the status bar', async () => {
      serveDefaults();
      connectMock.mockRejectedValue(new Error('down'));

      const mod = await import('./useConnectionManager');
      const { result } = renderHook(() => mod.useConnectionManager());

      await advance(0);
      expect(connectMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        const pending = result.current.handleReconnect();
        await vi.advanceTimersByTimeAsync(100);
        await pending;
      });
      expect(connectMock).toHaveBeenCalledTimes(2);

      await advance(300_000);
      expect(connectMock).toHaveBeenCalledTimes(2);
    });

    it('never retries a manual connect to a URL the operator typed', async () => {
      // No server-side auth, so nothing connects on its own.
      serveDefaults(false);
      connectMock.mockRejectedValue(new Error('down'));

      const mod = await import('./useConnectionManager');
      const { result } = renderHook(() => mod.useConnectionManager());

      await advance(0);
      expect(connectMock).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.handleConnect('ws://typed.host:18789', 'typed-token').catch(() => {});
      });
      expect(connectMock).toHaveBeenCalledTimes(1);

      await advance(300_000);
      expect(connectMock).toHaveBeenCalledTimes(1);
    });

    describe('the connect form', () => {
      it('stays closed while the defaults are on their way', async () => {
        serveDefaultsLater();

        const mod = await import('./useConnectionManager');
        const { result } = renderHook(() => mod.useConnectionManager());
        await advance(0);

        expect(result.current.dialogOpen).toBe(false);
      });

      it('stays closed while the automatic connect is running, and once it has connected', async () => {
        serveDefaults();
        let connected: () => void = () => {};
        connectMock.mockImplementationOnce(() => new Promise<void>((resolve) => { connected = resolve; }));

        const mod = await import('./useConnectionManager');
        const { result } = renderHook(() => mod.useConnectionManager());
        await advance(0);

        expect(connectMock).toHaveBeenCalledTimes(1);
        expect(result.current.dialogOpen).toBe(false);

        connected();
        await advance(0);

        expect(result.current.dialogOpen).toBe(false);
      });

      it('opens when the automatic connect fails, and closes again once a retry connects', async () => {
        serveDefaults();
        let fail: (e: Error) => void = () => {};
        connectMock.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));

        const mod = await import('./useConnectionManager');
        const { result } = renderHook(() => mod.useConnectionManager());
        await advance(0);

        expect(connectMock).toHaveBeenCalledTimes(1);
        expect(result.current.dialogOpen).toBe(false);

        fail(new Error('Gateway unreachable'));
        await advance(0);

        expect(result.current.dialogOpen).toBe(true);

        await advance(1000);

        expect(connectMock).toHaveBeenCalledTimes(2);
        expect(result.current.dialogOpen).toBe(false);
      });

      it('opens when the gateway has no server-side auth, so there is nothing to connect to by itself', async () => {
        const answerDefaults = serveDefaultsLater(false);

        const mod = await import('./useConnectionManager');
        const { result } = renderHook(() => mod.useConnectionManager());
        await advance(0);
        expect(result.current.dialogOpen).toBe(false);

        answerDefaults();
        await advance(0);

        expect(connectMock).not.toHaveBeenCalled();
        expect(result.current.dialogOpen).toBe(true);
      });

      it('opens when the saved gateway is not the official one', async () => {
        const { loadConfig } = await import('../contexts/GatewayContext');
        vi.mocked(loadConfig).mockReturnValue({ url: 'ws://custom.host:1234/ws', token: 'saved-token' });
        const answerDefaults = serveDefaultsLater();

        const mod = await import('./useConnectionManager');
        const { result } = renderHook(() => mod.useConnectionManager());
        await advance(0);
        expect(result.current.dialogOpen).toBe(false);

        answerDefaults();
        await advance(0);

        expect(connectMock).not.toHaveBeenCalled();
        expect(result.current.dialogOpen).toBe(true);
      });

      it('opens when the defaults cannot be fetched', async () => {
        let failFetch: (e: Error) => void = () => {};
        globalThis.fetch = vi.fn().mockReturnValue(new Promise((_, reject) => { failFetch = reject; }));

        const mod = await import('./useConnectionManager');
        const { result } = renderHook(() => mod.useConnectionManager());
        await advance(0);
        expect(result.current.dialogOpen).toBe(false);

        failFetch(new Error('offline'));
        await advance(0);

        expect(connectMock).not.toHaveBeenCalled();
        expect(result.current.dialogOpen).toBe(true);
      });

      it('opens when the operator edited the form before the defaults arrived', async () => {
        const answerDefaults = serveDefaultsLater();

        const mod = await import('./useConnectionManager');
        const { result } = renderHook(() => mod.useConnectionManager());
        await advance(0);

        act(() => {
          result.current.cancelAutoConnect();
        });
        expect(result.current.dialogOpen).toBe(false);

        answerDefaults();
        await advance(0);

        expect(connectMock).not.toHaveBeenCalled();
        expect(result.current.dialogOpen).toBe(true);
      });
    });
  });
});
