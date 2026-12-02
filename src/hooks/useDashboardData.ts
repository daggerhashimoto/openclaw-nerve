/**
 * useDashboardData - Handles dashboard data fetching (memories, tokens)
 * 
 * Extracted from App.tsx to separate data fetching concerns from layout.
 * Includes AbortController support for proper cleanup on unmount.
 * 
 * Real-time updates via:
 * 1. SSE (Server-Sent Events) - for local file/API changes
 * 2. WebSocket (Gateway) - for gateway memory/token events
 * 
 * Polling is now much slower, serving only as a safety net.
 */
import { useState, useCallback, useEffect, useRef } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useServerEvents, type ServerEvent } from '@/hooks/useServerEvents';
import type { Memory, TokenData, TokenRange, GatewayEvent } from '@/types';

// Polling intervals - much longer now since SSE/WS provide real-time updates
// These are just safety nets for edge cases
const MEMORY_POLL_INTERVAL = 60000; // 60s fallback (was 10s)
const TOKEN_POLL_INTERVAL = 60000;  // 60s fallback (was 30s)

export type FileChangedHandler = (path: string, agentId: string) => void;

export interface DashboardDataOptions {
  agentId?: string;
  /** Called when a file.changed SSE event arrives */
  onFileChanged?: FileChangedHandler;
  /** Called for every SSE event, so other features share this one connection. */
  onServerEvent?: (event: ServerEvent) => void;
  /** Called when the SSE stream is back after a drop, to read again what its missed events would have said. */
  onReconnect?: () => void;
}

export interface DashboardDataState {
  memories: Memory[];
  memoriesLoading: boolean;
  tokenData: TokenData | null;
  /** The date range `tokenData` covers; the usage panel and the top bar share it. */
  tokenRange: TokenRange;
  setTokenRange: (range: TokenRange) => void;
  remoteWorkspace: boolean;
  refreshMemories: (signal?: AbortSignal) => Promise<void>;
  refreshTokens: (signal?: AbortSignal) => Promise<void>;
}

interface MemoryChangedEventData {
  agentId?: string;
}

interface FileChangedEventData {
  path?: string;
  agentId?: string;
}

export function useDashboardData(options: DashboardDataOptions = {}): DashboardDataState {
  const { subscribe, connectionState } = useGateway();
  const activeAgentId = options.agentId ?? 'main';
  const [memories, setMemories] = useState<Memory[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(true);
  const [tokenData, setTokenData] = useState<TokenData | null>(null);
  const [tokenRange, setTokenRangeState] = useState<TokenRange>('30d');
  const [remoteWorkspace, setRemoteWorkspace] = useState(false);
  
  // Refs for callbacks (to avoid stale closures in subscriptions)
  const refreshMemoriesRef = useRef<((signal?: AbortSignal) => Promise<void>) | undefined>(undefined);
  const refreshTokensRef = useRef<((signal?: AbortSignal) => Promise<void>) | undefined>(undefined);
  const onFileChangedRef = useRef(options.onFileChanged);
  const onServerEventRef = useRef(options.onServerEvent);
  const onReconnectRef = useRef(options.onReconnect);
  const agentIdRef = useRef(activeAgentId);
  const tokenRangeRef = useRef(tokenRange);

  const refreshMemories = useCallback(async (signal?: AbortSignal) => {
    const requestAgentId = activeAgentId;
    const params = new URLSearchParams({ agentId: requestAgentId });

    try {
      const res = await fetch(`/api/memories?${params.toString()}`, { signal });
      if (!signal?.aborted && res.ok && agentIdRef.current === requestAgentId) {
        setMemories(await res.json());
      }
    } catch (err) {
      if (err instanceof Error && err.name !== 'AbortError') {
        console.debug('[DashboardData] Failed to refresh memories:', err.message);
      }
    } finally {
      if (!signal?.aborted && agentIdRef.current === requestAgentId) {
        setMemoriesLoading(false);
      }
    }
  }, [activeAgentId]);

  const refreshTokens = useCallback(async (signal?: AbortSignal) => {
    const requestRange = tokenRangeRef.current;
    // Days start and end on the operator's calendar, so the server needs the browser's zone.
    const params = new URLSearchParams({ range: requestRange });
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timeZone) params.set('tz', timeZone);

    try {
      const res = await fetch(`/api/tokens?${params.toString()}`, { signal });
      if (!signal?.aborted && res.ok) {
        const data = (await res.json()) as TokenData;
        // A slower answer for the range the operator just left must not replace this one's.
        if (tokenRangeRef.current === requestRange) setTokenData(data);
      }
    } catch (err) {
      if (err instanceof Error && err.name !== 'AbortError') {
        console.debug('[DashboardData] Failed to refresh tokens:', err.message);
      }
    }
  }, []);

  // These refs back long-lived SSE/WS handlers and must update during render.
  // Waiting for a passive effect leaves a switch-gap where an old agent event can
  // be accepted under stale refs after the UI already rerendered.
  refreshMemoriesRef.current = refreshMemories;
  refreshTokensRef.current = refreshTokens;
  onFileChangedRef.current = options.onFileChanged;
  onServerEventRef.current = options.onServerEvent;
  onReconnectRef.current = options.onReconnect;
  agentIdRef.current = activeAgentId;
  tokenRangeRef.current = tokenRange;

  const setTokenRange = useCallback((range: TokenRange) => {
    // The range on screen again: nothing changes, so the range effect would never refetch what is cleared here.
    if (range === tokenRangeRef.current) return;
    setTokenRangeState(range);
    setTokenData(null); // Numbers for another range would read as this one's until the answer lands.
  }, []);

  useEffect(() => {
    setMemories([]);
    setMemoriesLoading(true);
  }, [activeAgentId]);

  // SSE event handler for real-time updates from backend
  const handleSSEEvent = useCallback((event: ServerEvent) => {
    if (event.event === 'memory.changed') {
      const data = event.data as MemoryChangedEventData | undefined;
      const eventAgentId = typeof data?.agentId === 'string' ? data.agentId : undefined;

      if (!eventAgentId || eventAgentId === agentIdRef.current) {
        console.debug('[DashboardData] SSE memory.changed, refreshing...');
        refreshMemoriesRef.current?.();
      }
    }
    if (event.event === 'file.changed') {
      const data = event.data as FileChangedEventData | undefined;
      const eventAgentId = typeof data?.agentId === 'string' ? data.agentId : undefined;

      if (data?.path && eventAgentId === agentIdRef.current) {
        onFileChangedRef.current?.(data.path, eventAgentId);
      }
    }
    onServerEventRef.current?.(event);
  }, []);

  // Subscribe to SSE events from the backend
  // This catches local file changes and API-triggered updates
  const handleSSEReconnect = useCallback(() => onReconnectRef.current?.(), []);
  useServerEvents(handleSSEEvent, { onReconnect: handleSSEReconnect });

  // Subscribe to WebSocket events for real-time memory and token updates
  useEffect(() => {
    if (connectionState !== 'connected') return;
    
    return subscribe((msg: GatewayEvent) => {
      const evt = msg.event;
      
      // Memory events - refresh immediately when memories change
      // Gateway may emit: memory.stored, memory.deleted, memory.changed
      if (evt === 'memory.stored' || evt === 'memory.deleted' || evt === 'memory.changed') {
        refreshMemoriesRef.current?.();
      }
      
      // Token/cost events - refresh when token usage changes
      // Gateway may emit: tokens.update, cost.update
      if (evt === 'tokens.update' || evt === 'cost.update') {
        refreshTokensRef.current?.();
      }
      
      // Also trigger token refresh on chat.final events (response completed = tokens used)
      // This ensures token counts update after each agent response
      const payload = msg.payload as Record<string, unknown> | undefined;
      if (evt === 'chat' && payload?.state === 'final') {
        // Small delay to allow gateway to update token counts
        setTimeout(() => refreshTokensRef.current?.(), 500);
      }
    });
  }, [subscribe, connectionState]);

  // Initial fetch and polling
  useEffect(() => {
    const controller = new AbortController();
    
    // Initial fetch
    refreshMemories(controller.signal);

    // Check if workspace is remote (one-time per agent switch)
    const params = new URLSearchParams({ agentId: activeAgentId });
    fetch(`/api/workspace?${params.toString()}`, { signal: controller.signal })
      .then(res => {
        if (res.ok) return res.json();
        if (!controller.signal.aborted) setRemoteWorkspace(false);
        return null;
      })
      .then(data => {
        if (data && !controller.signal.aborted) {
          setRemoteWorkspace(data?.remoteWorkspace === true);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setRemoteWorkspace(false);
      });
    
    // Polling as safety net — SSE/WS provide real-time updates
    const memIv = setInterval(() => refreshMemories(controller.signal), MEMORY_POLL_INTERVAL);
    
    return () => {
      controller.abort();
      clearInterval(memIv);
    };
  }, [activeAgentId, refreshMemories]);

  // Usage is per range, not per agent: a new range loads on its own and keeps its own poll.
  useEffect(() => {
    const controller = new AbortController();
    refreshTokens(controller.signal);
    const tokIv = setInterval(() => refreshTokens(controller.signal), TOKEN_POLL_INTERVAL);

    return () => {
      controller.abort();
      clearInterval(tokIv);
    };
  }, [tokenRange, refreshTokens]);

  return {
    memories,
    memoriesLoading,
    tokenData,
    tokenRange,
    setTokenRange,
    remoteWorkspace,
    refreshMemories,
    refreshTokens,
  };
}
