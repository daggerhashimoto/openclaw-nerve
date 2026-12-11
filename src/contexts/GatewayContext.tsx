/* eslint-disable react-refresh/only-export-components -- hooks and helpers intentionally co-located with provider */
import { createContext, useContext, useCallback, useRef, useEffect, useState, useMemo, type ReactNode } from 'react';
import { useWebSocket, type RpcOptions } from '@/hooks/useWebSocket';
import { gatewayLacks, type GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import type { GatewayEvent } from '@/types';
import { isTopLevelAgentSessionKey } from '@/features/sessions/sessionKeys';

type EventHandler = (msg: GatewayEvent) => void;

interface GatewayContextValue {
  connectionState: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  connect: (url: string, token: string) => Promise<void>;
  disconnect: () => void;
  /** Reconnect now instead of when the backoff ends. Does nothing unless the socket is reconnecting. */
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
  isVisibleRef: React.MutableRefObject<boolean>;
  /** Subscribe to all gateway events. Returns unsubscribe function. */
  subscribe: (handler: EventHandler) => () => void;
}

const GatewayContext = createContext<GatewayContextValue | null>(null);

const SESSIONS_ACTIVE_MINUTES = 24 * 60;
const SESSIONS_LIMIT = 200;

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
  localStorage.setItem('oc-config', JSON.stringify({ url, token }));
}

export function GatewayProvider({ children }: { children: ReactNode }) {
  const { connectionState, connect: wsConnect, disconnect, retryNow, rpc, onEvent, connectError, reconnectAttempt, attachmentPolicy = null, methods = null } = useWebSocket();
  const [model, setModel] = useState('--');
  const [thinking, setThinking] = useState('--');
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
    // eslint-disable-next-line react-hooks/immutability -- onEvent is a ref from useWebSocket, intentionally mutable
    onEvent.current = (msg: GatewayEvent) => {
      for (const handler of subscribersRef.current) {
        try { handler(msg); } catch (e) { console.error('[GatewayContext] event handler error:', e); }
      }
    };
    return () => { onEvent.current = null; };
  }, [onEvent]);

  const rpcRef = useRef(rpc);
  useEffect(() => { rpcRef.current = rpc; }, [rpc]);

  const updateStatus = useCallback(async () => {
    const currentRpc = rpcRef.current;
    try {
      const h = await currentRpc('status', {}) as Record<string, unknown>;
      const agent = h?.agent as Record<string, unknown> | undefined;
      const config = h?.config as Record<string, unknown> | undefined;
      let clean = normalizeModel(String(agent?.model || h?.model || config?.model || h?.defaultModel || '--'));

      // Extract thinking/effort level from status response
      const rawThinking = String(
        agent?.thinking || config?.thinking || h?.thinking || ''
      ).trim().toLowerCase();
      const hasThinking = rawThinking && rawThinking !== 'undefined' && rawThinking !== 'null';

      // Fallback to sessions.list for model and/or thinking (single RPC call for both)
      if (clean === '--' || !hasThinking) {
        try {
          const sr = await currentRpc('sessions.list', { activeMinutes: SESSIONS_ACTIVE_MINUTES, limit: SESSIONS_LIMIT }) as Record<string, unknown>;
          const list = (sr?.sessions as Array<{ sessionKey?: string; key?: string; model?: string; thinking?: string }>) || [];
          const primarySession = list.find(s => (s.sessionKey || s.key) === 'agent:main:main')
            || list.find(s => isTopLevelAgentSessionKey(s.sessionKey || s.key || ''));
          if (clean === '--' && primarySession?.model) clean = normalizeModel(primarySession.model);
          if (!hasThinking && primarySession?.thinking) {
            setThinking(primarySession.thinking.toLowerCase());
          }
        } catch { /* fallback to '--' */ }
      }

      setModel(clean);
      if (hasThinking) setThinking(rawThinking);
    } catch (err) {
      console.debug('[GatewayContext] Failed to poll status:', err);
    }
  }, []);

  // Poll status when connected, unless this Gateway listed its methods without `status`
  const statusAbsent = gatewayLacks(methods, 'status');
  useEffect(() => {
    if (connectionState !== 'connected' || statusAbsent) return;
    updateStatus();
    const iv = setInterval(() => {
      if (isVisibleRef.current) updateStatus();
    }, 10000);
    return () => clearInterval(iv);
  }, [connectionState, statusAbsent, updateStatus]);

  // Wrap connect to save config
  const connect = useCallback(async (url: string, token: string) => {
    saveConfig(url, token);
    await wsConnect(url, token);
  }, [wsConnect]);

  const value = useMemo<GatewayContextValue>(() => ({
    connectionState,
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
    isVisibleRef,
    subscribe,
  }), [
    connectionState, connect, disconnect, retryNow, rpc, connectError,
    reconnectAttempt, attachmentPolicy, methods, model, thinking, subscribe,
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
