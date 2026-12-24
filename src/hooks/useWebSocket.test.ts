import { fetchConnectDefaults } from '@/features/auth/connectDefaults';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { socketErrorText, useWebSocket } from './useWebSocket';
import { showLoginIfSessionEnded } from '@/features/auth/useAuth';
import { GatewayRequestError } from '@/lib/gatewayRequestError';

// The check itself is tested with useAuth; here only when the socket asks for it.
vi.mock('@/features/auth/useAuth', () => ({ showLoginIfSessionEnded: vi.fn() }));

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  
  sentMessages: string[] = [];
  url: string;
  
  constructor(url: string) {
    this.url = url;
    setTimeout(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.(new Event('open'));
    }, 0);
  }

  send(data: string) {
    this.sentMessages.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    setTimeout(() => {
      this.onclose?.(new CloseEvent('close'));
    }, 0);
  }

  simulateMessage(data: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) }));
  }
}

function getConnectRequest(ws: MockWebSocket): Record<string, unknown> | null {
  const connectReq = ws.sentMessages.find(m => {
    try {
      const parsed = JSON.parse(m) as Record<string, unknown>;
      return parsed.method === 'connect';
    } catch {
      return false;
    }
  });

  if (!connectReq) return null;
  return JSON.parse(connectReq) as Record<string, unknown>;
}

function simulateAuthHandshake(ws: MockWebSocket, nonce = 'test-nonce', tickIntervalMs?: number) {
  ws.simulateMessage({
    type: 'event',
    event: 'connect.challenge',
    payload: { nonce },
  });

  const connectReq = getConnectRequest(ws);
  expect(connectReq).toBeTruthy();

  ws.simulateMessage({
    type: 'res',
    id: connectReq?.id,
    ok: true,
    payload: { sessionId: 'test-session', policy: { tickIntervalMs } },
  });
}

describe('useWebSocket', () => {
  let originalWebSocket: typeof WebSocket;

  beforeEach(() => {
    originalWebSocket = (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket;
    (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = MockWebSocket;
    window.sessionStorage.clear();
    vi.mocked(showLoginIfSessionEnded).mockClear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('Connection States', () => {
    it('should start in disconnected state', () => {
      const { result } = renderHook(() => useWebSocket());
      expect(result.current.connectionState).toBe('disconnected');
    });

    it('rejects the initial connect promise if the socket closes before handshake completes', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());

      let connectError: Error | null = null;
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch((err: Error) => {
          connectError = err;
        });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      act(() => {
        wsInstances[0].close();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(connectError?.message).toBe('WebSocket disconnected before connect completed');
      expect(result.current.connectionState).toBe('disconnected');
    });

    it('rejects the initial connect promise if the socket closes mid-handshake after challenge', async () => {
      // Covers the specific case the PR set out to fix: connect.challenge has
      // arrived, the auth request is in flight, then the socket closes before
      // the auth response. connectReqIdRef.current is non-null when onclose
      // fires, so this exercises a different code path than the close-before-
      // challenge test above.
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());

      let connectError: Error | null = null;
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch((err: Error) => {
          connectError = err;
        });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const ws = wsInstances[0];
      act(() => {
        ws.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'mid-handshake' } });
      });

      // The hook should have sent the auth request now; verify so the test fails
      // loudly if the precondition stops holding.
      expect(getConnectRequest(ws)).toBeTruthy();

      act(() => {
        ws.close();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(connectError?.message).toBe('WebSocket disconnected before connect completed');
      expect(result.current.connectionState).toBe('disconnected');
    });

    it('rejects the previous in-flight connect when a new connect() supersedes it', async () => {
      // Regression: a second connect() used to overwrite connectResolveRef /
      // connectRejectRef without settling the first attempt. Combined with the
      // stale-generation guard in onclose, that left the first promise pending
      // forever and re-introduced the hang the PR set out to fix.
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());

      let firstError: Error | null = null;
      let secondError: Error | null = null;
      act(() => {
        result.current.connect('ws://localhost:8080', 'first-token').catch((err: Error) => {
          firstError = err;
        });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Start a second connect before the first one settles.
      act(() => {
        result.current.connect('ws://localhost:8080', 'second-token').catch((err: Error) => {
          secondError = err;
        });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(firstError?.message).toBe('Superseded by a new connection attempt');
      expect(secondError).toBeNull();
    });

    it('times out the initial connect attempt instead of hanging forever', async () => {
      const { result } = renderHook(() => useWebSocket());

      let connectError: Error | null = null;
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch((err: Error) => {
          connectError = err;
        });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10001);
        await vi.runAllTimersAsync();
      });

      expect(connectError?.message).toBe('Connection timed out');
      expect(result.current.connectionState).toBe('disconnected');
      expect(result.current.connectError).toBe('Connection timed out — retry');
    });

    describe('a first connect that closes before it completes', () => {
      /** Track the sockets the hook opens. */
      function trackSockets(): MockWebSocket[] {
        const wsInstances: MockWebSocket[] = [];
        const OriginalMockWS = MockWebSocket;
        (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
          constructor(url: string) {
            super(url);
            wsInstances.push(this);
          }
        };
        return wsInstances;
      }

      /** The proxy ends a refused gateway or a blocked target with a close and no error event. */
      function closeCleanly(ws: MockWebSocket, reason = '') {
        ws.readyState = MockWebSocket.CLOSED;
        ws.onclose?.(new CloseEvent('close', { code: reason ? 1008 : 1000, reason }));
      }

      it('says the gateway is unreachable when the close carries no reason', async () => {
        const wsInstances = trackSockets();
        const { result } = renderHook(() => useWebSocket());

        act(() => {
          result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        act(() => {
          closeCleanly(wsInstances[0]);
        });

        expect(result.current.connectionState).toBe('disconnected');
        expect(result.current.connectError).toBe('Gateway unreachable at ws://localhost:8080');
      });

      it('shows the reason the proxy closed with', async () => {
        const wsInstances = trackSockets();
        const { result } = renderHook(() => useWebSocket());

        act(() => {
          result.current.connect('ws://remote.example:8080', 'test-token').catch(() => {});
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        act(() => {
          closeCleanly(wsInstances[0], 'Target not allowed');
        });

        expect(result.current.connectError).toBe('Target not allowed');
      });

      it('keeps an error that was already set, such as a failed auth', async () => {
        const wsInstances = trackSockets();
        const { result } = renderHook(() => useWebSocket());

        act(() => {
          result.current.connect('ws://localhost:8080', 'bad-token').catch(() => {});
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        const ws = wsInstances[0];
        act(() => {
          ws.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n' } });
        });
        act(() => {
          ws.simulateMessage({
            type: 'res',
            id: getConnectRequest(ws)?.id,
            ok: false,
            error: { message: 'bad token' },
          });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(result.current.connectError).toBe('Auth failed: bad token');
      });

      it('keeps the socket error through the close that follows a refused handshake', async () => {
        const wsInstances = trackSockets();
        const { result } = renderHook(() => useWebSocket());

        act(() => {
          result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        // A handshake the server refuses (403, 401) reaches the page as an error, then a 1006 close.
        act(() => {
          const ws = wsInstances[0];
          ws.readyState = MockWebSocket.CLOSED;
          ws.onerror?.(new Event('error'));
          ws.onclose?.(new CloseEvent('close', { code: 1006 }));
        });

        expect(result.current.connectError).toBe(socketErrorText(window.location));
        expect(result.current.connectError).toContain('check URL');
      });

      it('stays quiet when a connection that was accepted drops with an error', async () => {
        const wsInstances = trackSockets();
        const { result } = renderHook(() => useWebSocket());

        act(() => {
          result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        act(() => {
          simulateAuthHandshake(wsInstances[0]);
        });
        act(() => {
          const ws = wsInstances[0];
          ws.readyState = MockWebSocket.CLOSED;
          ws.onerror?.(new Event('error'));
          ws.onclose?.(new CloseEvent('close', { code: 1006 }));
        });

        expect(result.current.connectionState).toBe('reconnecting');
        expect(result.current.connectError).toBe('');
      });

      it('says why an explicit reconnect is refused after a session that was accepted', async () => {
        const wsInstances = trackSockets();
        const { result } = renderHook(() => useWebSocket());

        act(() => {
          result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        act(() => {
          simulateAuthHandshake(wsInstances[0]);
        });
        // The connect form's Reconnect: a clean disconnect, then a new address.
        act(() => {
          result.current.disconnect();
        });
        act(() => {
          result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        act(() => {
          const ws = wsInstances[wsInstances.length - 1];
          ws.readyState = MockWebSocket.CLOSED;
          ws.onerror?.(new Event('error'));
          ws.onclose?.(new CloseEvent('close', { code: 1006 }));
        });

        // The socket error, not the generic "Gateway unreachable" close fallback.
        expect(result.current.connectError).toBe(socketErrorText(window.location));
        expect(result.current.connectError).not.toContain('Gateway unreachable');
      });

      it('stays quiet when a reconnect after a lost connection fails', async () => {
        const wsInstances = trackSockets();
        const { result } = renderHook(() => useWebSocket());

        act(() => {
          result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        act(() => {
          simulateAuthHandshake(wsInstances[0]);
        });
        act(() => {
          closeCleanly(wsInstances[0]);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
        });
        expect(wsInstances.length).toBe(2);

        act(() => {
          closeCleanly(wsInstances[1]);
        });

        expect(result.current.connectionState).toBe('reconnecting');
        expect(result.current.connectError).toBe('');
      });
    });

    it('should transition to connecting state when connect is called', async () => {
      const { result } = renderHook(() => useWebSocket());
      
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      expect(result.current.connectionState).toBe('connecting');
    });

    it('should transition to disconnected when disconnect is called', async () => {
      const { result } = renderHook(() => useWebSocket());
      
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      act(() => {
        result.current.disconnect();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(result.current.connectionState).toBe('disconnected');
    });
  });

  describe('Connect handshake payload', () => {
    it('should identify as the OpenClaw control UI client', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());

      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const ws = wsInstances[0];
      act(() => {
        ws.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n0' } });
      });

      const connectReq = getConnectRequest(ws);
      const params = connectReq?.params as {
        minProtocol?: number;
        maxProtocol?: number;
        client?: { id?: string; mode?: string };
      } | undefined;
      const client = params?.client;

      expect(params).toMatchObject({ minProtocol: 4, maxProtocol: 4 });
      expect(client?.id).toBe('openclaw-control-ui');
      expect(client?.mode).toBe('webchat');
    });

    it('should include a stable per-tab client.instanceId in connect params', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());

      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const ws = wsInstances[0];
      act(() => {
        ws.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n1' } });
      });

      const connectReq = getConnectRequest(ws);
      expect(connectReq).toBeTruthy();

      const params = connectReq?.params as { client?: { instanceId?: string } } | undefined;
      expect(params?.client?.instanceId).toBeTruthy();
      expect(typeof params?.client?.instanceId).toBe('string');
    });

    it('should reuse the same instanceId across reconnects in the same tab', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());

      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const firstWs = wsInstances[0];
      act(() => {
        firstWs.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'first' } });
      });

      const firstConnectReq = getConnectRequest(firstWs);
      expect(firstConnectReq).toBeTruthy();

      const firstInstanceId = (firstConnectReq?.params as { client?: { instanceId?: string } } | undefined)
        ?.client?.instanceId;
      expect(firstInstanceId).toBeTruthy();

      // complete auth so reconnect is enabled
      const firstReqId = firstConnectReq?.id as string | undefined;
      expect(firstReqId).toBeTruthy();
      act(() => {
        firstWs.simulateMessage({ type: 'res', id: firstReqId, ok: true, payload: {} });
      });

      // unexpected close triggers reconnect. Advance only enough to fire the
      // reconnect delay (~1000-1500ms) without letting the new socket's
      // CONNECT_TIMEOUT_MS (10s) fire, which would close it and cause an
      // infinite reconnect loop under correct stale-onclose handling.
      act(() => {
        firstWs.close();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(wsInstances.length).toBeGreaterThanOrEqual(2);
      const secondWs = wsInstances[1];

      act(() => {
        secondWs.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'second' } });
      });

      const secondConnectReq = getConnectRequest(secondWs);
      const secondInstanceId = (secondConnectReq?.params as { client?: { instanceId?: string } } | undefined)
        ?.client?.instanceId;

      expect(secondInstanceId).toBe(firstInstanceId);
    });
  });

  describe('Reconnection Logic', () => {
    /** Simulate the gateway auth handshake so hasConnectedRef becomes true. */
    function simulateAuthHandshake(ws: MockWebSocket) {
      // Gateway sends connect.challenge
      ws.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({ type: 'event', event: 'connect.challenge', data: {} })
      }));
      // Find the connect request the hook sent and reply with ok
      const connectReq = ws.sentMessages.find(m => m.includes('"method":"connect"'));
      if (connectReq) {
        const parsed = JSON.parse(connectReq);
        ws.onmessage?.(new MessageEvent('message', {
          data: JSON.stringify({ type: 'res', id: parsed.id, ok: true })
        }));
      }
    }

    it('should attempt to reconnect after unexpected disconnect', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());
      
      // Initial connection
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(wsInstances.length).toBeGreaterThanOrEqual(1);

      // Complete the auth handshake so reconnect is allowed
      const firstWs = wsInstances[0];
      act(() => {
        simulateAuthHandshake(firstWs);
      });

      // Simulate unexpected close. Advance just past the reconnect delay
      // without letting the new socket's CONNECT_TIMEOUT_MS (10s) fire.
      act(() => {
        firstWs.close();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(result.current.connectionState).toBe('reconnecting');
      expect(result.current.reconnectAttempt).toBeGreaterThan(0);
    });

    it('should stop reconnecting after intentional disconnect', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());
      
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const initialCount = wsInstances.length;

      // Intentional disconnect
      act(() => {
        result.current.disconnect();
      });

      await act(async () => {
        await vi.runAllTimersAsync();
      });

      // Wait for potential reconnect attempt
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });

      expect(wsInstances.length).toBe(initialCount);
      expect(result.current.connectionState).toBe('disconnected');
      expect(result.current.reconnectAttempt).toBe(0);
    });

    it('should manage reconnect counter', async () => {
      const { result } = renderHook(() => useWebSocket());
      
      expect(result.current.reconnectAttempt).toBe(0);
      
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      expect(result.current.reconnectAttempt).toBe(0);
      
      act(() => {
        result.current.disconnect();
      });

      expect(result.current.reconnectAttempt).toBe(0);
    });

    it('should keep reconnecting after a reconnect auth failure', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
        }
      };

      const { result } = renderHook(() => useWebSocket());

      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const firstWs = wsInstances[0];
      act(() => {
        simulateAuthHandshake(firstWs);
      });

      // Advance only past the reconnect delay so the new ws is created without
      // letting its CONNECT_TIMEOUT_MS fire (which would otherwise loop forever
      // now that stale onclose no longer clobbers the new socket's timeout).
      act(() => {
        firstWs.close();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(wsInstances.length).toBeGreaterThanOrEqual(2);
      const reconnectWs = wsInstances[1];
      act(() => {
        reconnectWs.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'retry-1' } });
      });

      const reconnectReq = getConnectRequest(reconnectWs);
      expect(reconnectReq).toBeTruthy();
      const reconnectReqId = reconnectReq?.id as string;

      act(() => {
        reconnectWs.simulateMessage({
          type: 'res',
          id: reconnectReqId,
          ok: false,
          error: { message: 'temporary auth issue' },
        });
      });

      // Auth failure triggers another reconnect; advance past that delay too.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });

      expect(result.current.connectionState).toBe('reconnecting');
      expect(result.current.reconnectAttempt).toBeGreaterThan(0);
      expect(wsInstances.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('Retrying a reconnect at once', () => {
    type Hook = ReturnType<typeof renderHook<ReturnType<typeof useWebSocket>, unknown>>;

    /** Every socket the hook opens, in order. */
    function trackSockets(): MockWebSocket[] {
      const sockets: MockWebSocket[] = [];
      const Base = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends Base {
        constructor(url: string) {
          super(url);
          sockets.push(this);
        }
      };
      return sockets;
    }

    async function settle(ms = 0) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    /** Connect and finish the handshake. */
    async function connectHook(sockets: MockWebSocket[]): Promise<Hook> {
      const hook = renderHook(() => useWebSocket());
      act(() => {
        hook.result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });
      await settle();
      act(() => {
        simulateAuthHandshake(sockets[0]);
      });
      expect(hook.result.current.connectionState).toBe('connected');
      return hook;
    }

    /** Lose the last socket: the hook is then waiting out its backoff. */
    async function loseSocket(sockets: MockWebSocket[]) {
      act(() => {
        sockets[sockets.length - 1].close();
      });
      await settle();
    }

    function setVisibility(state: 'visible' | 'hidden') {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }

    beforeEach(() => {
      // No jitter: the backoff is 1000, 1500, 2250 ms.
      vi.spyOn(Math, 'random').mockReturnValue(0);
    });

    afterEach(() => {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    });

    it('permits only read-only progress on the trusted empty-token relay, never approval or requester authority', async () => {
      const url = 'ws://localhost:8080/ws';
      const fetchDefaults = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ wsUrl: url, token: null, serverSideAuth: true })),
      );
      await fetchConnectDefaults();
      fetchDefaults.mockRestore();
      const sockets = trackSockets();
      const hook = renderHook(() => useWebSocket());
      act(() => { hook.result.current.connect(url, '').catch(() => {}); });
      await settle();
      const ws = sockets[0];
      act(() => ws.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'relay' } }));
      const req = getConnectRequest(ws);
      expect(req?.params).toMatchObject({ auth: { token: '' },
        caps: ['tool-events', 'roster-message-bodies-optional', 'question-form-message'] });
      act(() => ws.simulateMessage({ type: 'res', id: req?.id, ok: true, payload: {
        features: { methods: ['progressCard.get', 'plugin.approval.list'] },
        auth: { role: 'operator', method: 'token', scopes: ['operator.admin'] },
      } }));
      expect(hook.result.current.nativeAttention).toMatchObject({ progress: true, approvals: false, requester: false });
      await loseSocket(sockets);
      expect(hook.result.current.nativeAttention).toBeNull();
    });

    describe('whether what the page keeps is still this viewer\'s', () => {
      const auth = { method: 'token', role: 'operator', scopes: ['operator.read', 'operator.write'], profileActivityViewerId: 'p1', deviceToken: 'one' };
      const answer = async (ws: MockWebSocket, reply: Record<string, unknown>) => {
        act(() => ws.simulateMessage({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n' } }));
        act(() => ws.simulateMessage({ type: 'res', id: getConnectRequest(ws)?.id, ...reply }));
      };
      async function connectAs() {
        const sockets = trackSockets();
        const hook = renderHook(() => useWebSocket());
        act(() => { hook.result.current.connect('ws://localhost:8080', 'test-token').catch(() => {}); });
        await settle();
        await answer(sockets[0], { ok: true, payload: { auth } });
        const drop = async () => {
          await loseSocket(sockets);
          act(() => hook.result.current.retryNow());
          await settle();
          return sockets.at(-1)!;
        };
        return { hook, drop, epoch: () => hook.result.current.viewerEpoch };
      }

      it('is, after a drop and a new connection of the same viewer', async () => {
        const { hook, drop, epoch } = await connectAs();
        const before = epoch();
        const socket = await drop();
        expect(epoch()).toBe(before);
        await answer(socket, { ok: true, payload: { auth: { ...auth, scopes: [...auth.scopes].reverse(), deviceToken: 'two' } } });
        expect(hook.result.current.connectionState).toBe('connected');
        expect(epoch()).toBe(before);
      });

      it.each([
        ['fewer rights', { ...auth, scopes: ['operator.read'] }],
        ['another profile', { ...auth, profileActivityViewerId: 'p2' }],
        ['a lower session cap', { ...auth, sessionCap: 'view' }],
      ])('is not, when the line comes back with %s', async (_name, next) => {
        const { drop, epoch } = await connectAs();
        const before = epoch();
        await answer(await drop(), { ok: true, payload: { auth: next } });
        expect(epoch()).toBeGreaterThan(before);
      });

      it('is not, when the gateway refuses the reconnect, but is while the gateway only starts up', async () => {
        const { hook, drop, epoch } = await connectAs();
        const before = epoch();
        await answer(await drop(), { ok: false, error: {
          code: 'UNAVAILABLE', message: 'gateway starting; retry shortly', retryable: true, retryAfterMs: 500, details: { reason: 'startup-sidecars' },
        } });
        expect(epoch()).toBe(before);
        act(() => hook.result.current.retryNow());
        await settle();
        const socket = await drop();
        await answer(socket, { ok: false, error: { code: 'INVALID_REQUEST', message: 'unauthorized', details: { code: 'AUTH_TOKEN_MISMATCH' } } });
        expect(hook.result.current.connectionState).toBe('reconnecting');
        expect(epoch()).toBeGreaterThan(before);
      });

      it('is not, once the operator connects anew or disconnects', async () => {
        const { hook, epoch } = await connectAs();
        const before = epoch();
        act(() => { hook.result.current.connect('ws://localhost:9090', 'test-token').catch(() => {}); });
        const after = epoch();
        expect(after).toBeGreaterThan(before);
        act(() => hook.result.current.disconnect());
        expect(epoch()).toBeGreaterThan(after);
      });
    });

    it('opts only session lists into the relay projection and accepts full replies after reconnect', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      await loseSocket(sockets);
      act(() => result.current.retryNow());
      await settle();
      const ws = sockets[1];
      act(() => simulateAuthHandshake(ws));

      const params = { limit: 1000 };
      const subscription = result.current.rpc('sessions.subscribe', params);
      const sub = JSON.parse(ws.sentMessages.at(-1)!);
      expect(sub.id).toMatch(/^nerve\.sessions\.v3:\d+$/);
      const hello = ws.sentMessages.map(raw => JSON.parse(raw)).find(msg => msg.method === 'connect');
      expect(hello.params.caps).toEqual(['tool-events', 'roster-message-bodies-optional', 'question-form-message', 'question-requester-session', 'plugin-approvals']);
      act(() => ws.simulateMessage({ type: 'res', id: sub.id, ok: true, payload: { subscribed: true } }));
      await expect(subscription).resolves.toEqual({ subscribed: true });
      const list = result.current.rpc('sessions.list', params);
      const other = result.current.rpc('sessions.get', { key: 'main' });
      const [a, b] = ws.sentMessages.slice(-2).map(raw => JSON.parse(raw));
      const payload = { sessions: [{ key: 'main', extra: 'older proxy' }] };
      act(() => {
        ws.simulateMessage({ type: 'res', id: b.id, ok: true, payload: { key: 'main' } });
        ws.simulateMessage({ type: 'res', id: a.id, ok: true, payload });
      });
      await expect(list).resolves.toEqual(payload);
      await expect(other).resolves.toEqual({ key: 'main' });
      expect(a).toEqual({ type: 'req', method: 'sessions.list', id: expect.stringMatching(/^nerve\.sessions\.v3:\d+$/), params });
      expect(b.id).toMatch(/^\d+$/);
    });

    it('reconnects at once instead of waiting out the backoff', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      await loseSocket(sockets);
      expect(result.current.connectionState).toBe('reconnecting');
      expect(sockets).toHaveLength(1);

      act(() => {
        result.current.retryNow();
      });

      expect(sockets).toHaveLength(2);
      expect(result.current.connectionState).toBe('reconnecting');

      // The backoff timer it replaced does not open a second socket later.
      await settle(5000);
      expect(sockets).toHaveLength(2);

      // And the new socket connects like any reconnect.
      await act(async () => {
        simulateAuthHandshake(sockets[1]);
      });
      expect(result.current.connectionState).toBe('connected');
      expect(result.current.reconnectAttempt).toBe(0);
    });

    it('starts the backoff over, so a retry that fails waits one second again', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      await loseSocket(sockets);

      // Two reconnects fail on their own: the third attempt waits 2250 ms.
      await settle(1000);
      expect(sockets).toHaveLength(2);
      await loseSocket(sockets);
      await settle(1500);
      expect(sockets).toHaveLength(3);
      await loseSocket(sockets);
      expect(result.current.reconnectAttempt).toBe(3);

      act(() => {
        result.current.retryNow();
      });
      expect(sockets).toHaveLength(4);
      expect(result.current.reconnectAttempt).toBe(0);

      await loseSocket(sockets);
      expect(result.current.reconnectAttempt).toBe(1);
      await settle(999);
      expect(sockets).toHaveLength(4);
      await settle(1);
      expect(sockets).toHaveLength(5);
    });

    it('keeps an automatic reconnect in flight across visibility and network events', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      await loseSocket(sockets);
      await settle(1000);
      setVisibility('visible');
      act(() => { window.dispatchEvent(new Event('online')); });
      expect(sockets).toHaveLength(2);
      act(() => simulateAuthHandshake(sockets[1]));
      expect(result.current.connectionState).toBe('connected');
    });

    it('continues after a handshake times out even when close never arrives', async () => {
      const sockets = trackSockets();
      await connectHook(sockets);
      await loseSocket(sockets);
      await settle(1000);
      sockets[1].close = vi.fn();
      await settle(11_501);
      expect(sockets).toHaveLength(3);
      expect(sockets[1].close).toHaveBeenCalledOnce();
    });

    it('allows three advertised intervals after the last frame on a slow heartbeat', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      await loseSocket(sockets);
      await settle(1001);
      act(() => simulateAuthHandshake(sockets[1], 'test', 30_000));
      await settle(30_000);
      expect(result.current.connectionState).toBe('connected');
      act(() => sockets[1].simulateMessage({ type: 'event', event: 'tick' }));
      await settle(89_999);
      expect(result.current.connectionState).toBe('connected');
      expect(sockets).toHaveLength(2);
      await settle(1);
      expect(result.current.connectionState).toBe('reconnecting');
      await settle(1_000);
      expect(sockets).toHaveLength(3);
    });

    it('uses the advertised heartbeat to recover a silent socket without new polls or replaying writes', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      await loseSocket(sockets);
      await settle(1001);
      act(() => simulateAuthHandshake(sockets[1], 'test', 5_000));
      const write = result.current.rpc('sessions.patch').catch(err => err.message);
      await settle(9_000);
      act(() => sockets[1].simulateMessage({ type: 'event', event: 'tick' }));
      await settle(10_000);
      expect(sockets).toHaveLength(2);
      expect(sockets[1].sentMessages).toHaveLength(2);
      await settle(6_001);
      expect(sockets).toHaveLength(3);
      expect(await write).toMatch(/disconnect/i);
      act(() => simulateAuthHandshake(sockets[2]));
      expect(sockets[2].sentMessages).toHaveLength(1);
    });

    it('says when the gateway was last heard, from the drop until it is back', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      expect(result.current.lostAt).toBeNull();
      await settle(20_000);
      act(() => sockets[0].simulateMessage({ type: 'event', event: 'tick' }));
      const heard = Date.now();
      expect(result.current.heardAt()).toBe(heard);
      await settle(40_000);
      await loseSocket(sockets);
      expect(result.current.lostAt).toBe(heard);

      // Attempts that fail do not move it
      await settle(1_000);
      await loseSocket(sockets);
      expect(result.current.connectionState).toBe('reconnecting');
      expect(result.current.lostAt).toBe(heard);

      await settle(3_000);
      act(() => simulateAuthHandshake(sockets[2]));
      expect(result.current.connectionState).toBe('connected');
      expect(result.current.lostAt).toBeNull();
    });

    it('does nothing while the socket is connected', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);

      act(() => {
        result.current.retryNow();
      });
      await settle(5000);

      expect(sockets).toHaveLength(1);
      expect(result.current.connectionState).toBe('connected');
    });

    it('does nothing after an intentional disconnect', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      act(() => {
        result.current.disconnect();
      });
      await settle();

      act(() => {
        result.current.retryNow();
      });
      await settle(5000);

      expect(sockets).toHaveLength(1);
      expect(result.current.connectionState).toBe('disconnected');
    });

    it('does nothing during a first connect that has not completed', async () => {
      const sockets = trackSockets();
      const { result } = renderHook(() => useWebSocket());
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });
      await settle();

      act(() => {
        result.current.retryNow();
        window.dispatchEvent(new Event('online'));
      });

      expect(sockets).toHaveLength(1);
      expect(result.current.connectionState).toBe('connecting');
    });

    it('retries at once when the browser comes back online', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      await loseSocket(sockets);
      expect(sockets).toHaveLength(1);

      act(() => {
        window.dispatchEvent(new Event('online'));
      });

      expect(sockets).toHaveLength(2);
      expect(result.current.connectionState).toBe('reconnecting');
    });

    it('does not schedule or attempt reconnects while navigator.onLine is false, and reconnects immediately on online', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      expect(sockets).toHaveLength(1);

      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      act(() => {
        window.dispatchEvent(new Event('offline'));
      });
      await loseSocket(sockets);
      await settle(15_000);

      expect(sockets).toHaveLength(1);
      expect(result.current.connectionState).toBe('reconnecting');

      onLineSpy.mockReturnValue(true);
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      expect(sockets).toHaveLength(2);
    });

    it('cancels a pending backoff reconnect timer if the browser goes offline before it fires', async () => {
      const sockets = trackSockets();
      await connectHook(sockets);
      await loseSocket(sockets);
      expect(sockets).toHaveLength(1);

      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      act(() => {
        window.dispatchEvent(new Event('offline'));
      });
      await settle(15_000);
      expect(sockets).toHaveLength(1);

      onLineSpy.mockReturnValue(true);
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      expect(sockets).toHaveLength(2);
    });

    it('does not retry when the browser goes offline', async () => {
      const sockets = trackSockets();
      await connectHook(sockets);
      await loseSocket(sockets);
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

      act(() => {
        window.dispatchEvent(new Event('offline'));
      });

      expect(sockets).toHaveLength(1);
    });

    it('does not touch a healthy socket when the browser reports online', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);

      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      await settle(5000);

      expect(sockets).toHaveLength(1);
      expect(result.current.connectionState).toBe('connected');
    });

    it('retries at once when the page becomes visible again, not when it is hidden', async () => {
      const sockets = trackSockets();
      const { result } = await connectHook(sockets);
      setVisibility('hidden');
      await loseSocket(sockets);

      setVisibility('hidden');
      expect(sockets).toHaveLength(1);

      setVisibility('visible');
      expect(sockets).toHaveLength(2);
      expect(result.current.connectionState).toBe('reconnecting');
    });

    it('asks once when the network and the page come back together', async () => {
      const sockets = trackSockets();
      await connectHook(sockets);
      await loseSocket(sockets);
      setVisibility('visible');

      act(() => {
        window.dispatchEvent(new Event('online'));
      });

      expect(sockets).toHaveLength(2);
    });

    describe('when reconnects keep failing', () => {
      it('asks whether the session is still good after the second failed reconnect, not before', async () => {
        const sockets = trackSockets();
        await connectHook(sockets);

        // The drop itself, then the first failed reconnect: too soon to ask.
        await loseSocket(sockets);
        await settle(1000);
        expect(sockets).toHaveLength(2);
        await loseSocket(sockets);
        expect(showLoginIfSessionEnded).not.toHaveBeenCalled();

        // The second failed reconnect.
        await settle(1500);
        expect(sockets).toHaveLength(3);
        await loseSocket(sockets);
        expect(showLoginIfSessionEnded).toHaveBeenCalledTimes(1);
      });

      it('keeps asking on each further failed reconnect, since the session can end during a long outage', async () => {
        const sockets = trackSockets();
        await connectHook(sockets);
        await loseSocket(sockets);
        await settle(1000);
        await loseSocket(sockets);
        await settle(1500);
        await loseSocket(sockets);
        expect(showLoginIfSessionEnded).toHaveBeenCalledTimes(1);

        await settle(2250);
        await loseSocket(sockets);

        expect(showLoginIfSessionEnded).toHaveBeenCalledTimes(2);
      });

      it('does not ask when a reconnect gets through', async () => {
        const sockets = trackSockets();
        await connectHook(sockets);
        await loseSocket(sockets);
        await settle(1000);
        await loseSocket(sockets);
        await settle(1500);
        act(() => {
          simulateAuthHandshake(sockets[2]);
        });
        await loseSocket(sockets);
        await settle(1000);
        act(() => {
          simulateAuthHandshake(sockets[3]);
        });

        expect(showLoginIfSessionEnded).not.toHaveBeenCalled();
      });

      it('counts again from the start after a retry at once', async () => {
        const sockets = trackSockets();
        const { result } = await connectHook(sockets);
        await loseSocket(sockets);
        await settle(1000);
        await loseSocket(sockets);
        act(() => {
          result.current.retryNow();
        });
        await loseSocket(sockets);
        expect(showLoginIfSessionEnded).not.toHaveBeenCalled();
      });
    });
  });

  describe('RPC Timeout Handling', () => {
    it('should timeout RPC calls after 30 seconds', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
          this.readyState = MockWebSocket.OPEN;
        }
      };

      const { result } = renderHook(() => useWebSocket());
      
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      act(() => {
        simulateAuthHandshake(wsInstances[0]);
      });

      let rpcError: Error | null = null;
      act(() => {
        result.current.rpc('test.method', { foo: 'bar' }).catch((e: unknown) => {
          rpcError = e as Error;
        });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(31000);
      });

      expect(rpcError).not.toBeNull();
      expect(rpcError?.message).toBe('Timeout');
    });

    it('rejects a refused request with the gateway\'s code and details, apart from a transport failure', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
          this.readyState = MockWebSocket.OPEN;
        }
      };

      const { result } = renderHook(() => useWebSocket());
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      act(() => {
        simulateAuthHandshake(wsInstances[0]);
      });

      let rpcError: unknown = null;
      act(() => {
        result.current.rpc('sessions.patch', { key: 'k', model: 'acp-antigravity/gemini-4-neon' }).catch((e: unknown) => {
          rpcError = e;
        });
      });
      const req = JSON.parse(wsInstances[0].sentMessages.find((m) => JSON.parse(m).method === 'sessions.patch')!) as { id: string };
      const details = { code: 'AGENT_RUNTIME_RESTRICTED', runtimeId: 'acp-antigravity', runtimeLabel: 'Antigravity', reason: 'sandbox' };
      await act(async () => {
        wsInstances[0].simulateMessage({
          type: 'res',
          id: req.id,
          ok: false,
          error: { message: 'Antigravity uses native tools that can’t run inside the OpenClaw sandbox.', code: 'INVALID_REQUEST', details },
        });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(rpcError).toBeInstanceOf(GatewayRequestError);
      expect(rpcError).toBeInstanceOf(Error);
      expect((rpcError as GatewayRequestError).message).toBe('Antigravity uses native tools that can’t run inside the OpenClaw sandbox.');
      expect((rpcError as GatewayRequestError).code).toBe('INVALID_REQUEST');
      expect((rpcError as GatewayRequestError).details).toEqual(details);

      const busy = result.current.rpc('sessions.patch', { key: 'k', model: null });
      const last = JSON.parse(wsInstances[0].sentMessages.at(-1)!);
      const sent = wsInstances[0].sentMessages.length;
      wsInstances[0].simulateMessage({
        type: 'res', id: last.id, ok: false,
        error: { message: 'busy', retryable: true, retryAfterMs: 40_000 },
      });
      await expect(busy).rejects.toMatchObject({ retryAfterMs: 40_000, retryable: true });
      expect(result.current.isPollDeferred()).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
      expect(result.current.isPollDeferred()).toBe(false);
      expect(wsInstances[0].sentMessages).toHaveLength(sent);
    });

    it('should reject RPC calls when not connected', async () => {
      const { result } = renderHook(() => useWebSocket());
      
      let rpcError: Error | null = null;
      await act(async () => {
        try {
          await result.current.rpc('test.method');
        } catch (e) {
          rpcError = e as Error;
        }
      });

      expect(rpcError).not.toBeNull();
      expect(rpcError?.message).toBe('Not connected');
      // A request that never reached the gateway is not one it refused.
      expect(rpcError).not.toBeInstanceOf(GatewayRequestError);
    });

    it('should handle RPC with params', async () => {
      const wsInstances: MockWebSocket[] = [];
      const OriginalMockWS = MockWebSocket;
      (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = class extends OriginalMockWS {
        constructor(url: string) {
          super(url);
          wsInstances.push(this);
          this.readyState = MockWebSocket.OPEN;
        }
      };

      const { result } = renderHook(() => useWebSocket());
      
      act(() => {
        result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      act(() => {
        result.current.rpc('test.method', { foo: 'bar', num: 42 }).catch(() => {});
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const ws = wsInstances[0];
      expect(ws.sentMessages.length).toBeGreaterThan(0);
      
      const rpcMsg = ws.sentMessages.find(msg => {
        const parsed = JSON.parse(msg);
        return parsed.method === 'test.method';
      });
      
      expect(rpcMsg).toBeDefined();
      if (rpcMsg) {
        const parsed = JSON.parse(rpcMsg);
        expect(parsed.type).toBe('req');
        expect(parsed.params).toEqual({ foo: 'bar', num: 42 });
      }
    });
  });

  describe('Security - Connection Validation', () => {
    it('should support secure WebSocket URLs (wss://)', async () => {
      const { result } = renderHook(() => useWebSocket());
      
      act(() => {
        result.current.connect('wss://secure.example.com', 'token').catch(() => {});
      });

      expect(result.current.connectionState).toBe('connecting');
    });

    it('should handle connection errors gracefully', async () => {
      const { result } = renderHook(() => useWebSocket());
      
      expect(() => {
        act(() => {
          result.current.connect('ws://localhost:8080', 'test-token').catch(() => {});
        });
      }).not.toThrow();
    });

    it('should clear error state on successful disconnect', async () => {
      const { result } = renderHook(() => useWebSocket());
      
      act(() => {
        result.current.disconnect();
      });

      expect(result.current.connectError).toBe('');
    });
  });
});

describe('socketErrorText', () => {
  it('asks to check the URL on a page opened at localhost', () => {
    expect(socketErrorText({ hostname: 'localhost', origin: 'http://localhost:3080' })).toContain('check URL');
    expect(socketErrorText({ hostname: '127.0.0.1', origin: 'http://127.0.0.1:3080' })).toContain('check URL');
    expect(socketErrorText({ hostname: '[::1]', origin: 'http://[::1]:3080' })).toContain('check URL');
  });

  it.each([
    ['a tailnet name', 'mybox', 'http://mybox:3080'],
    ['a .local name', 'mybox.local', 'http://mybox.local:3080'],
    ['another IP', '192.168.1.20', 'http://192.168.1.20:3080'],
  ])('on a page opened at %s, names the address and ALLOWED_ORIGINS instead of the gateway URL', (_label, hostname, origin) => {
    const text = socketErrorText({ hostname, origin });

    expect(text).toContain(`Could not connect to Nerve from ${origin}.`);
    expect(text).toContain('not on its allowed list');
    expect(text).toContain("ALLOWED_ORIGINS in Nerve's .env");
    expect(text).toContain('restart Nerve');
    expect(text).not.toContain('check URL');
  });
});
