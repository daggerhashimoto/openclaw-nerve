import { isTrustedRelayTarget } from '@/features/auth/connectDefaults';
import { readInterventionAccess, readViewerKey, type InterventionAccess } from '@/lib/interventionAccess';
import { readNativeAttention, type NativeAttention } from '@/lib/nativeAttention';
import { useRef, useCallback, useState, useEffect } from 'react';
import type { GatewayMessage, GatewayEvent, GatewayResponse } from '@/types';
import type { SessionListPrefix } from '@/session';
import { gatewayLacks, readGatewayAnnouncesCapabilities, readGatewayAttachmentPolicy, readGatewayMethods, type GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { showLoginIfSessionEnded } from '@/features/auth/useAuth';
import { GatewayRequestError, isGatewayBusy } from '@/lib/gatewayRequestError';
import { forgetGatewayRouteAnswers, publishGatewayAnnouncesCapabilities, publishGatewayMethods } from '@/lib/gatewayMethods';

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

// An opaque request ID lets the Nerve relay recognize list replies without changing
// gateway parameters. An older relay will return the full rows as usual.
const SESSION_LIST_PREFIX: SessionListPrefix = 'nerve.sessions.v3:';

interface PendingReq {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface UseWebSocketReturn {
  isPollDeferred: () => boolean;
  connectionState: ConnectionState;
  /** Unique per successful socket, even if React batches away the connecting state. */
  connectionEpoch: number;
  /**
   * Moves when what the page still shows of the gateway may not be this viewer's: the operator
   * connects or disconnects, the gateway refuses the connection, or the line comes back with other
   * rights. A line that drops and comes back as it was leaves it alone.
   */
  viewerEpoch: number;
  /**
   * When the gateway was last heard, from the drop of an accepted connection until the next one is
   * accepted; null otherwise. A line can hang for a while before it closes, so this is the last frame
   * that came, not the moment the page noticed.
   */
  lostAt: number | null;
  /** When the last frame of the accepted connection came, or null before the first one. */
  heardAt: () => number | null;
  nativeAttention: NativeAttention | null;
  interventionAccess: InterventionAccess | null;
  connect: (url: string, token: string) => Promise<void>;
  disconnect: () => void;
  /** Reconnect now instead of when the backoff ends. Does nothing unless the socket is reconnecting. */
  retryNow: () => void;
  rpc: (method: string, params?: Record<string, unknown>, options?: RpcOptions) => Promise<unknown>;
  onEvent: React.MutableRefObject<((msg: GatewayEvent) => void) | null>;
  connectError: string;
  reconnectAttempt: number;
  /** What the Gateway said at connect about attachment sizes; null before connect, or when it says nothing. */
  attachmentPolicy: GatewayAttachmentPolicy | null;
  /** The Gateway methods this connection was told it may call; null before a connect that lists them. */
  methods: ReadonlySet<string> | null;
}

/** Per-request settings for `rpc`. */
export interface RpcOptions {
  /** How long to wait for the reply (default 30 s); a request carrying files needs longer. */
  timeoutMs?: number;
}

const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 30000;
const CONNECT_TIMEOUT_MS = 10000;
const RPC_TIMEOUT_MS = 30000;
const INSTANCE_ID_STORAGE_KEY = 'oc-webchat-instance-id';

/** How long to wait before reconnect attempt `attempt` (1 is the first): exponential backoff with jitter, capped. */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(
    RECONNECT_BASE_DELAY * Math.pow(1.5, attempt - 1) + Math.random() * 500,
    RECONNECT_MAX_DELAY,
  );
}

/**
 * What a first connect says when the socket to Nerve's own /ws fails before it opens. The browser
 * hides the handshake's status, and on a page opened at an address other than localhost the likely
 * cause is the 403 the server gives an origin missing from ALLOWED_ORIGINS. Nerve being down (the
 * app shell can load from the service worker's cache) or a session ending take the same path, so
 * the text hedges.
 */
export function socketErrorText(page: Pick<Location, 'hostname' | 'origin'>): string {
  const host = page.hostname.replace(/^\[/, '').replace(/\]$/, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'WebSocket error — check URL';
  return `Could not connect to Nerve from ${page.origin}. If Nerve is running, this address is probably not on its allowed list: add it to ALLOWED_ORIGINS in Nerve's .env, then restart Nerve.`;
}

function generateInstanceId(): string {
  return crypto.randomUUID ? crypto.randomUUID() : `inst-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function getOrCreateInstanceId(): string {
  const fallback = generateInstanceId();
  if (typeof window === 'undefined') return fallback;

  try {
    const existing = window.sessionStorage.getItem(INSTANCE_ID_STORAGE_KEY);
    if (existing) return existing;

    window.sessionStorage.setItem(INSTANCE_ID_STORAGE_KEY, fallback);
    return fallback;
  } catch {
    return fallback;
  }
}

/**
 * Low-level WebSocket hook for the OpenClaw gateway protocol.
 *
 * Handles connection (with challenge/auth handshake), JSON-RPC requests
 * with timeouts, event dispatch, and automatic reconnection with
 * exponential backoff + jitter.
 *
 * WebSocket traffic is proxied through Nerve's `/ws` endpoint so the
 * client works behind reverse proxies and HTTPS termination.
 */
export function useWebSocket(): UseWebSocketReturn {
  const [connectionEpoch, setConnectionEpoch] = useState(0);
  const [viewerEpoch, setViewerEpoch] = useState(0);
  /** Who the last accepted connection was for; null when nothing kept here belongs to anyone. */
  const viewerKeyRef = useRef<string | null>(null);
  const forgetViewer = useCallback(() => {
    viewerKeyRef.current = null;
    setViewerEpoch((epoch) => epoch + 1);
  }, []);
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [lostAt, setLostAt] = useState<number | null>(null);
  const heardAtRef = useRef<number | null>(null);
  const heardAt = useCallback(() => heardAtRef.current, []);
  const [connectError, setConnectError] = useState('');
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [attachmentPolicy, setAttachmentPolicy] = useState<GatewayAttachmentPolicy | null>(null);
  const [interventionAccess, setInterventionAccess] = useState<InterventionAccess | null>(null);
  const [nativeAttention, setNativeAttention] = useState<NativeAttention | null>(null);
  const [methods, setMethods] = useState<ReadonlySet<string> | null>(null);
  // The same list for `rpc`, which must see it the moment the connect reply lands
  const methodsRef = useRef<ReadonlySet<string> | null>(null);
  /** A connect reply arrived on this page, so the next one starts a new connection for the route answers. */
  const connectReplySeenRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const reqIdRef = useRef(0);
  const pendingRef = useRef<Record<string, PendingReq>>({});
  const timeoutsRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const connectReqIdRef = useRef<string | null>(null);
  const connectResolveRef = useRef<(() => void) | null>(null);
  const connectRejectRef = useRef<((e: Error) => void) | null>(null);
  const connectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onEvent = useRef<((msg: GatewayEvent) => void) | null>(null);
  
  // Auto-reconnect state
  const credentialsRef = useRef<{ url: string; token: string } | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);
  const intentionalDisconnectRef = useRef(false);
  const hasConnectedRef = useRef(false);
  const doConnectRef = useRef<((url: string, token: string, isReconnect: boolean) => Promise<void>) | null>(null);
  const instanceIdRef = useRef(getOrCreateInstanceId());
  const connectionGenRef = useRef(0);
  const invalidateConnection = useCallback(() => { ++connectionGenRef.current; }, []);
  const pollAfterRef = useRef(0);
  const isPollDeferred = useCallback(() => Date.now() < pollAfterRef.current, []);

  const rejectPending = useCallback((reason: Error) => {
    const pending = pendingRef.current;
    for (const id of Object.keys(pending)) {
      pending[id].reject(reason);
      delete pending[id];
    }
    const timeouts = timeoutsRef.current;
    for (const id of Object.keys(timeouts)) {
      clearTimeout(timeouts[id]);
      delete timeouts[id];
    }
  }, []);

  const clearReconnectTimeout = useCallback(() => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
  }, []);

  const clearConnectTimeout = useCallback(() => {
    clearTimeout(heartbeatRef.current);
    heartbeatRef.current = undefined;
    if (connectTimeoutRef.current) {
      clearTimeout(connectTimeoutRef.current);
      connectTimeoutRef.current = null;
    }
  }, []);

  const settleConnectFailure = useCallback((err: Error) => {
    clearConnectTimeout();
    connectReqIdRef.current = null;
    const reject = connectRejectRef.current;
    connectResolveRef.current = null;
    connectRejectRef.current = null;
    reject?.(err);
  }, [clearConnectTimeout]);

  const settleConnectSuccess = useCallback(() => {
    clearConnectTimeout();
    connectReqIdRef.current = null;
    const resolve = connectResolveRef.current;
    connectResolveRef.current = null;
    connectRejectRef.current = null;
    resolve?.();
  }, [clearConnectTimeout]);

  /** One reconnect attempt with the stored credentials: the backoff timer and retryNow both start it here. */
  const reconnectNow = useCallback(() => {
    if (!readOnlineStatus() || connectRejectRef.current) return;
    const creds = credentialsRef.current;
    if (creds && !intentionalDisconnectRef.current && doConnectRef.current) {
      doConnectRef.current(creds.url, creds.token, true).catch(() => {
        // Error handling is done in onclose/onerror
      });
    }
  }, []);

  const rpc = useCallback((method: string, params: Record<string, unknown> = {}, options: RpcOptions = {}): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== 1) return reject(new Error('Not connected'));
      // A method this Gateway listed itself without is refused here, the way the Gateway would
      // refuse it, so the caller copes as it always has and no request goes out only to fail.
      if (gatewayLacks(methodsRef.current, method)) {
        return reject(new GatewayRequestError(`unknown method: ${method}`, 'INVALID_REQUEST', { notListed: true }));
      }
      const sequence = ++reqIdRef.current;
      const id = method === 'sessions.list' || method === 'sessions.subscribe' ? SESSION_LIST_PREFIX + sequence : String(sequence);
      pendingRef.current[id] = { resolve, reject };
      try {
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      } catch (err) {
        delete pendingRef.current[id];
        reject(err);
        return;
      }
      const timeoutId = setTimeout(() => {
        if (pendingRef.current[id]) {
          delete pendingRef.current[id];
          if (timeoutsRef.current[id]) delete timeoutsRef.current[id];
          reject(new Error('Timeout'));
        }
      }, options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : RPC_TIMEOUT_MS);
      timeoutsRef.current[id] = timeoutId;
    });
  }, []);

  const doConnect = useCallback((url: string, token: string, isReconnect: boolean): Promise<void> => {
    return new Promise((resolve, reject) => {
      const gen = ++connectionGenRef.current;
      pollAfterRef.current = 0;
      if (!isReconnect) {
        setConnectError('');
      }
      if (wsRef.current) { wsRef.current.close(); wsRef.current = null; }
      rejectPending(new Error('Disconnected'));
      // Settle any in-flight previous connect before installing new callbacks.
      // Without this the previous promise leaks: the prior socket's onclose
      // now hits the stale-generation guard below and returns early, so the
      // pending resolve/reject would never be called.
      if (connectRejectRef.current) {
        settleConnectFailure(new Error('Superseded by a new connection attempt'));
      } else {
        clearConnectTimeout();
        connectReqIdRef.current = null;
      }
      connectResolveRef.current = resolve;
      connectRejectRef.current = reject;

      setConnectionState(isReconnect ? 'reconnecting' : 'connecting');

      const closed = (reason?: string) => {
        // Stale connection: a newer doConnect has already superseded this one.
        // Guard BEFORE touching shared refs - otherwise a late close from the
        // previous socket clobbers the current attempt's timeout and pending
        // RPCs, reintroducing the hang/drop race during overlapping reconnects.
        if (gen !== connectionGenRef.current) return;

        invalidateConnection();
        wsRef.current = null;
        clearConnectTimeout();
        rejectPending(new Error('WebSocket disconnected'));

        if (connectRejectRef.current) {
          // The connect never completed. A reconnect stays quiet, but a first connect
          // that closes without an error event (the proxy ends a refused gateway or a
          // blocked target with a clean close) must still say why, or the connect form
          // shows an empty error area.
          if (!isReconnect) {
            setConnectError(prev => prev || reason || `Gateway unreachable at ${url}`);
          }
          settleConnectFailure(new Error('WebSocket disconnected before connect completed'));
        }

        // Don't reconnect if intentionally disconnected, no credentials, or never connected
        if (intentionalDisconnectRef.current || !credentialsRef.current || !hasConnectedRef.current) {
          setConnectionState('disconnected');
          return;
        }

        // The attempts that fail after a drop leave the time of the drop alone
        const heard = heardAtRef.current ?? Date.now();
        setLostAt((lost) => lost ?? heard);

        // Attempt auto-reconnect (paused while browser reports offline; online event resumes immediately)
        const attempt = ++reconnectAttemptRef.current;
        setReconnectAttempt(attempt);
        setConnectionState('reconnecting');

        if (!readOnlineStatus()) {
          clearReconnectTimeout();
          return;
        }

        // The first close is the drop itself, so the third is the second failed reconnect. By then
        // the session may be gone (signed out elsewhere, expired): the proxy refuses the socket with
        // a 401 the browser does not show, so ask the server and let the login page take over.
        if (attempt >= 3) void showLoginIfSessionEnded();

        const delay = reconnectDelayMs(attempt);

        console.debug(`[WS] Reconnecting in ${Math.round(delay)}ms (attempt ${attempt})`);

        reconnectTimeoutRef.current = setTimeout(reconnectNow, delay);
      };

      let ws: WebSocket;
      try {
        // Always proxy WebSocket through Nerve's /ws endpoint.
        // This ensures the connection works regardless of how the user
        // accesses Nerve (direct, SSH tunnel, reverse proxy, HTTPS).
        // The server-side proxy handles Origin headers and auth.
        let wsUrl = url;
        const proxyProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const proxyBase = `${proxyProtocol}//${window.location.host}/ws`;
        wsUrl = `${proxyBase}?target=${encodeURIComponent(url)}`;
        ws = new WebSocket(wsUrl);
      } catch (e: unknown) {
        const errMsg = e instanceof Error ? e.message : String(e);
        setConnectError('Invalid URL: ' + errMsg);
        settleConnectFailure(e instanceof Error ? e : new Error(errMsg));
        closed();
        return;
      }
      wsRef.current = ws;
      let lastFrameAt = Date.now();
      const stop = () => {
        if (gen !== connectionGenRef.current) return;
        // Closing a half-open socket can itself stall. Invalidate it before
        // calling close so a late event cannot start a second retry.
        closed();
        ws.close();
      };
      const watchHeartbeat = (payload: unknown) => {
        const tick = (payload as { policy?: { tickIntervalMs?: unknown } } | null)?.policy?.tickIntervalMs;
        if (typeof tick !== 'number' || !Number.isFinite(tick) || tick <= 0 || tick > 600_000) return;
        const grace = Math.max(15_000, tick * 3);
        const check = () => {
          if (gen !== connectionGenRef.current) return;
          const remaining = grace - Math.max(0, Date.now() - lastFrameAt);
          if (remaining <= 0) stop();
          else heartbeatRef.current = setTimeout(check, remaining);
        };
        heartbeatRef.current = setTimeout(check, grace);
      };

      connectTimeoutRef.current = setTimeout(() => {
        if (gen !== connectionGenRef.current) return;
        const err = new Error('Connection timed out');
        if (!isReconnect) {
          setConnectError('Connection timed out — retry');
        }
        settleConnectFailure(err);
        stop();
      }, CONNECT_TIMEOUT_MS);

      // Same stale-generation guard as onclose: a late event from a
      // superseded socket must not mutate the current attempt's state/refs.
      ws.onopen = () => {
        if (gen !== connectionGenRef.current) return;
        setConnectionState(isReconnect ? 'reconnecting' : 'connecting');
      };

      ws.onmessage = (ev) => {
        if (gen !== connectionGenRef.current) return;
        let msg: GatewayMessage;
        try { msg = JSON.parse(ev.data) as GatewayMessage; } catch { return; }
        lastFrameAt = Date.now();
        // The frames of a handshake that may still be refused are not the gateway's word on anything
        if (connectRejectRef.current === null) heardAtRef.current = lastFrameAt;

        if (msg.type === 'event' && msg.event === 'connect.challenge') {
          const id = String(++reqIdRef.current);
          connectReqIdRef.current = id;
          const handshake = JSON.stringify({
            type: 'req', id, method: 'connect',
            params: {
              minProtocol: 4, maxProtocol: 4,
              client: {
                id: 'openclaw-control-ui',
                version: '0.1.0',
                platform: 'web',
                mode: 'webchat',
                instanceId: instanceIdRef.current,
              },
              role: 'operator',
              scopes: ['operator.admin', 'operator.read', 'operator.write', 'operator.approvals', 'operator.pairing'],
              auth: { token },
              // Keep bodies for exact chat subscriptions, not roster observers.
              caps: ['tool-events', 'roster-message-bodies-optional', 'question-form-message',
                ...(token.trim() ? ['question-requester-session', 'plugin-approvals'] : [])]
            }
          });
          try { ws.send(handshake); } catch { stop(); return; }
          onEvent.current?.(msg);
          return;
        }

        if (msg.type === 'res') {
          const response = msg as GatewayResponse;
          if (response.id === connectReqIdRef.current) {
            if (response.ok) {
              // Success! Reset reconnect counter
              reconnectAttemptRef.current = 0;
              hasConnectedRef.current = true;
              setReconnectAttempt(0);
              setConnectError('');
              heardAtRef.current = lastFrameAt;
              setLostAt(null);
              // The limits and the method list are a snapshot of this connection: each connect replaces them.
              // So do the routes' "not available" answers, from the second connect reply on: the gateway may
              // be another one now. Answers given before the first reply belong to the first connection.
              setAttachmentPolicy(readGatewayAttachmentPolicy(response.payload));
              if (connectReplySeenRef.current) forgetGatewayRouteAnswers();
              connectReplySeenRef.current = true;
              methodsRef.current = readGatewayMethods(response.payload);
              publishGatewayAnnouncesCapabilities(readGatewayAnnouncesCapabilities(response.payload));
              publishGatewayMethods(methodsRef.current);
              setMethods(methodsRef.current);
              setInterventionAccess(readInterventionAccess(response.payload, Boolean(token.trim()), !token && isTrustedRelayTarget(url)));
              setNativeAttention(readNativeAttention(response.payload, url, Boolean(token.trim()), !token && isTrustedRelayTarget(url)));
              const viewer = readViewerKey(response.payload);
              if (viewerKeyRef.current !== null && viewerKeyRef.current !== viewer) forgetViewer();
              viewerKeyRef.current = viewer;
              setConnectionEpoch(gen);
              setConnectionState('connected');
              settleConnectSuccess();
              watchHeartbeat(response.payload);
            } else {
              const errMsg = 'Auth failed: ' + (response.error?.message || 'unknown');
              setConnectError(errMsg);
              setConnectionState('disconnected');
              // The state set above is gone again before anything renders, since the retry below puts
              // it back to reconnecting. A gateway that is only starting up has not judged this viewer.
              const refusal = new GatewayRequestError(errMsg, response.error?.code, response.error?.details, response.error);
              if (refusal.code !== 'UNAVAILABLE' || !isGatewayBusy(refusal)) forgetViewer();
              // Treat auth failures during reconnect like transient failures so the
              // socket keeps retrying instead of getting stuck until a manual reload.
              settleConnectFailure(new Error(errMsg));
              stop();
            }
            return;
          }
          const p = pendingRef.current[response.id];
          if (p) {
            delete pendingRef.current[response.id];
            const timeoutId = timeoutsRef.current[response.id];
            if (timeoutId) {
              clearTimeout(timeoutId);
              delete timeoutsRef.current[response.id];
            }
            if (response.ok) p.resolve(response.payload);
            else {
              const refusal = new GatewayRequestError(
                response.error?.message || 'request failed',
                response.error?.code,
                response.error?.details,
                response.error,
              );
              // Back off scheduled reads on this connection. A refused write
              // still goes straight to its caller, never into a retry queue.
              if (refusal.retryable !== false && refusal.retryAfterMs) {
                pollAfterRef.current = Math.max(pollAfterRef.current, Date.now() + refusal.retryAfterMs);
              }
              p.reject(refusal);
            }
          }
          return;
        }

        if (msg.type === 'event') {
          onEvent.current?.(msg as GatewayEvent);
        }
      };

      ws.onerror = () => {
        if (gen !== connectionGenRef.current) return;
        // Don't set error message during reconnect attempts (too noisy), nor when a connection
        // that was accepted drops: the hint is about a first connect that never got through
        if (!isReconnect && !hasConnectedRef.current) {
          setConnectError(socketErrorText(window.location));
        }
      };

      ws.onclose = (ev) => closed(ev.reason);
    });
  }, [clearConnectTimeout, clearReconnectTimeout, forgetViewer, invalidateConnection, reconnectNow, rejectPending, settleConnectFailure, settleConnectSuccess]);
  
  // Store doConnect in ref so it can reference itself for reconnection
  useEffect(() => {
    doConnectRef.current = doConnect;
  }, [doConnect]);

  // Cleanup reconnect timeout and WebSocket on unmount
  useEffect(() => {
    return () => {
      invalidateConnection();
      settleConnectFailure(new Error('Component unmounted'));
      clearReconnectTimeout();
      clearConnectTimeout();
      if (wsRef.current) {
        intentionalDisconnectRef.current = true;
        wsRef.current.close();
        wsRef.current = null;
      }
      if (methodsRef.current) publishGatewayMethods(null);
      publishGatewayAnnouncesCapabilities(false);
      forgetGatewayRouteAnswers();
      rejectPending(new Error('Component unmounted'));
    };
  }, [clearConnectTimeout, clearReconnectTimeout, invalidateConnection, rejectPending, settleConnectFailure]);

  const disconnect = useCallback(() => {
    invalidateConnection();
    intentionalDisconnectRef.current = true;
    clearReconnectTimeout();
    clearConnectTimeout();
    reconnectAttemptRef.current = 0;
    setReconnectAttempt(0);
    credentialsRef.current = null;
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    rejectPending(new Error('Disconnected'));
    settleConnectFailure(new Error('Disconnected'));
    setAttachmentPolicy(null);
    methodsRef.current = null;
    publishGatewayMethods(null);
    publishGatewayAnnouncesCapabilities(false);
    forgetGatewayRouteAnswers();
    setMethods(null);
    heardAtRef.current = null;
    setLostAt(null);
    forgetViewer();
    setConnectionState('disconnected');
  }, [clearConnectTimeout, clearReconnectTimeout, forgetViewer, invalidateConnection, rejectPending, settleConnectFailure]);

  const connect = useCallback((url: string, token: string): Promise<void> => {
    // Store credentials for reconnection
    credentialsRef.current = { url, token };
    intentionalDisconnectRef.current = false;
    // This is a first connect again: a page that reconnects after an accepted session must still
    // hear why when the address it is given is refused.
    hasConnectedRef.current = false;
    clearReconnectTimeout();
    reconnectAttemptRef.current = 0;
    setReconnectAttempt(0);
    heardAtRef.current = null;
    setLostAt(null);
    forgetViewer();
    return doConnect(url, token, false);
  }, [doConnect, clearReconnectTimeout, forgetViewer]);

  // The attempt counter is above zero for as long as a reconnect is under way, and only then.
  const retryNow = useCallback(() => {
    if (reconnectAttemptRef.current === 0 || connectRejectRef.current) return;
    if (!readOnlineStatus()) return;
    clearReconnectTimeout();
    // The backoff starts over: if this attempt fails too, the next waits one second again.
    reconnectAttemptRef.current = 0;
    setReconnectAttempt(0);
    reconnectNow();
  }, [clearReconnectTimeout, reconnectNow]);

  // A reconnect pauses while offline and goes at once when the network returns or the page is shown again.
  useEffect(() => {
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) {
        clearReconnectTimeout();
        return;
      }
      retryNow();
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') retryNow();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', retryNow);
    return () => {
      unsubscribeOnline();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', retryNow);
    };
  }, [clearReconnectTimeout, retryNow]);

  return { connectionState, connectionEpoch, viewerEpoch, lostAt, heardAt, interventionAccess: connectionState === 'connected' ? interventionAccess : null, nativeAttention: connectionState === 'connected' ? nativeAttention : null, connect, disconnect, retryNow, rpc, onEvent, connectError, reconnectAttempt, attachmentPolicy, methods, isPollDeferred };
}
