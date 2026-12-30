/* eslint-disable react-refresh/only-export-components -- hooks and helpers intentionally co-located with provider */
import { createContext, useContext, useCallback, useRef, useEffect, useState, useMemo, type ReactNode } from 'react';
import { isTrustedRelayTarget } from '@/features/auth/connectDefaults';
import { useHangingLine } from '@/hooks/useHangingLine';
import { useWebSocket, type RpcOptions } from '@/hooks/useWebSocket';
import { gatewayLacks, type GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import { getSessionKey, type GatewayEvent, type Session } from '@/types';
import { isTopLevelAgentSessionKey } from '@/features/sessions/sessionKeys';

type EventHandler = (msg: GatewayEvent) => void;

interface GatewayContextValue {
  /**
   * The one word on the connection, for the whole app. A line that hangs, open but silent, reads as
   * `reconnecting` from the moment it is noticed, before the socket itself gives up (useHangingLine).
   */
  connectionState: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  connectionEpoch: number;
  canProxyAvatars?: boolean;
  /** Moves when what is kept of the gateway must go at once; a dropped line leaves it alone. See useWebSocket. */
  viewerEpoch?: number;
  /** When the gateway was last heard, while an accepted connection is gone or hangs; else null. See useWebSocket. */
  lostAt?: number | null;
  /** When the last frame came. It moves without a render: read it when it is needed. */
  heardAt?: () => number | null;
  interventionAccess?: ReturnType<typeof useWebSocket>['interventionAccess'];
  nativeAttention?: ReturnType<typeof useWebSocket>['nativeAttention'];
  connect: (url: string, token: string) => Promise<void>;
  disconnect: () => void;
  /** Reconnect now instead of when the backoff ends, or look again at a line that hangs. Else does nothing. */
  retryNow: () => void;
  rpc: (method: string, params?: Record<string, unknown>, options?: RpcOptions) => Promise<unknown>;
  connectError: string;
  reconnectAttempt: number;
  /** The attachment limits the Gateway advertised at connect; null when it advertised none. */
  attachmentPolicy: GatewayAttachmentPolicy | null;
  /** The Gateway methods this connection was told it may call; null when it said nothing. */
  methods: ReadonlySet<string> | null;
  model: string;
  thinking: string;
  /** The regular session refresh supplies the fallback for incomplete status answers. */
  reportSessions: (sessions: Session[]) => void;
  isPollDeferred: () => boolean;
  isVisibleRef: React.MutableRefObject<boolean>;
  /** Subscribe to all gateway events. Returns unsubscribe function. */
  subscribe: (handler: EventHandler) => () => void;
}

const GatewayContext = createContext<GatewayContextValue | null>(null);

const neverDeferred = () => false;
const neverHeard = () => null;

function normalizeThinking(level: unknown): string {
  const clean = typeof level === 'string' ? level.trim().toLowerCase() : '';
  return clean === 'undefined' || clean === 'null' ? '' : clean;
}

/**
 * Normalize a model ref to a consistent string, but preserve the full
 * provider/model format.  Previous versions stripped the provider prefix,
 * which broke model selection when the gateway reported models under
 * providers not in the strip list (e.g. "openai-codex/gpt-5.2-codex").
 */
const normalizeModel = (m: string) => m.trim() || '--';

// Connection preferences (gateway URL and any manually entered token) are kept
// in localStorage under 'oc-config' for reconnects; when server-side token
// injection is used, the stored token remains empty.
function loadConfig() {
  try { return JSON.parse(localStorage.getItem('oc-config') || '{}'); } catch { return {}; }
}
function saveConfig(url: string, token: string) {
  try {
    localStorage.setItem('oc-config', JSON.stringify({ url, token }));
  } catch {
    // Storage can be full or blocked (e.g. Safari private browsing).
  }
}

export function GatewayProvider({ children }: { children: ReactNode }) {
  const { connectionState: socketState, connectionEpoch, viewerEpoch = 0, lostAt: closedAt = null, heardAt, interventionAccess, nativeAttention, connect: wsConnect, disconnect, retryNow: reconnectNow, rpc, onEvent, connectError, reconnectAttempt, attachmentPolicy = null, methods = null, isPollDeferred = neverDeferred } = useWebSocket();
  const { since: hangingSince, look } = useHangingLine(socketState === 'connected', heardAt ?? neverHeard);
  const hangs = hangingSince !== null;
  const connectionState = hangs ? 'reconnecting' : socketState;
  const lostAt = closedAt ?? hangingSince;
  const retryNow = useCallback(() => {
    if (hangs) look();
    else reconnectNow();
  }, [hangs, look, reconnectNow]);
  const [statusModel, setStatusModel] = useState('--');
  const [statusThinking, setStatusThinking] = useState('');
  const [sessionModel, setSessionModel] = useState('--');
  const [sessionThinking, setSessionThinking] = useState('');
  const model = statusModel === '--' ? sessionModel : statusModel;
  const thinking = statusThinking || sessionThinking || '--';
  const isVisibleRef = useRef(true);
  const subscribersRef = useRef<Set<EventHandler>>(new Set());

  // Track page visibility
  useEffect(() => {
    const handleVisibility = () => { isVisibleRef.current = document.visibilityState === 'visible'; };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  // Subscribe/unsubscribe pattern for event listeners
  const subscribe = useCallback((handler: EventHandler) => {
    subscribersRef.current.add(handler);
    return () => { subscribersRef.current.delete(handler); };
  }, []);

  // Wire up the single onEvent ref to fan out to all subscribers
  useEffect(() => {
    onEvent.current = (msg: GatewayEvent) => {
      for (const handler of subscribersRef.current) {
        try { handler(msg); } catch (e) { console.error('[GatewayContext] event handler error:', e); }
      }
    };
    return () => { onEvent.current = null; };
  }, [onEvent]);

  const rpcRef = useRef(rpc);
  useEffect(() => { rpcRef.current = rpc; }, [rpc]);

  const reportSessions = useCallback((sessions: Session[]) => {
    const primary = sessions.find(s => getSessionKey(s) === 'agent:main:main')
      ?? sessions.find(s => isTopLevelAgentSessionKey(getSessionKey(s)));
    setSessionModel(normalizeModel(primary?.model || '--'));
    setSessionThinking(normalizeThinking(primary?.thinkingLevel) || normalizeThinking(primary?.thinking));
  }, []);

  // Discard both sources together when the gateway or the viewer may be another one. A dropped line
  // keeps them until the next answer: the model and effort on screen must not blink with it.
  const viewer = connectionState === 'connected' || connectionState === 'reconnecting' ? viewerEpoch : null;
  const [modelsOf, setModelsOf] = useState(viewer);
  if (modelsOf !== viewer) {
    setModelsOf(viewer);
    setStatusModel('--');
    setStatusThinking('');
    setSessionModel('--');
    setSessionThinking('');
  }

  // Poll status when connected, unless this Gateway listed its methods without `status`
  const statusAbsent = gatewayLacks(methods, 'status');
  useEffect(() => {
    if (connectionState !== 'connected' || statusAbsent) return;
    let polling = false;
    let cancelled = false;
    const updateStatus = async () => {
      if (polling || isPollDeferred() || !isVisibleRef.current) return;
      polling = true;
      try {
        const h = await rpcRef.current('status', {}) as Record<string, unknown>;
        if (cancelled) return;
        const agent = h?.agent as Record<string, unknown> | undefined;
        const config = h?.config as Record<string, unknown> | undefined;
        setStatusModel(normalizeModel(String(agent?.model || h?.model || config?.model || h?.defaultModel || '--')));
        setStatusThinking(normalizeThinking(agent?.thinking || config?.thinking || h?.thinking || h?.thinkingLevel));
      } catch (err) {
        if (!cancelled) console.debug('[GatewayContext] Failed to poll status:', err);
      } finally {
        polling = false;
      }
    };
    void updateStatus();
    const iv = setInterval(updateStatus, 10_000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [connectionState, statusAbsent, isPollDeferred]);

  const [canProxyAvatars, setCanProxyAvatars] = useState(false);

  // Wrap connect to save config
  const connect = useCallback(async (url: string, token: string) => {
    setCanProxyAvatars(!token && isTrustedRelayTarget(url));
    saveConfig(url, token);
    await wsConnect(url, token);
  }, [wsConnect]);

  const value = useMemo<GatewayContextValue>(() => ({
    connectionState,
    connectionEpoch,
    canProxyAvatars,
    viewerEpoch,
    lostAt,
    heardAt,
    nativeAttention,
    interventionAccess,
    connect,
    disconnect,
    retryNow,
    rpc,
    connectError,
    reconnectAttempt,
    attachmentPolicy,
    methods,
    model,
    thinking,
    reportSessions,
    isPollDeferred,
    isVisibleRef,
    subscribe,
  }), [
    connectionState, connectionEpoch, canProxyAvatars, viewerEpoch, lostAt, heardAt, interventionAccess, nativeAttention, connect, disconnect, retryNow, rpc, connectError,
    reconnectAttempt, attachmentPolicy, methods, model, thinking, reportSessions, isPollDeferred, subscribe,
    // isVisibleRef is a stable ref — no need to track
  ]);

  return <GatewayContext.Provider value={value}>{children}</GatewayContext.Provider>;
}

export function useGateway() {
  const ctx = useContext(GatewayContext);
  if (!ctx) throw new Error('useGateway must be used within GatewayProvider');
  return ctx;
}

/**
 * The Gateway context, or null outside the provider (a test, a preview). For a composer
 * that must keep rendering without a Gateway, rather than the throwing `useGateway`.
 */
export function useGatewayOptional(): GatewayContextValue | null {
  return useContext(GatewayContext);
}

/**
 * Whether this connection's Gateway listed `name` among the methods it takes, read
 * straight from the context so a component outside the provider simply stays off.
 */
export function useGatewayMethod(name: string): boolean {
  return useContext(GatewayContext)?.methods?.has(name) ?? false;
}

/**
 * The Gateway's attachment limits, or null without a provider or when the Gateway
 * advertised none. Reads the context directly so a composer rendered outside the
 * provider (a test, a preview) keeps working as it did without limits.
 */
export function useGatewayAttachmentPolicy(): GatewayAttachmentPolicy | null {
  return useContext(GatewayContext)?.attachmentPolicy ?? null;
}

export { loadConfig, saveConfig };
