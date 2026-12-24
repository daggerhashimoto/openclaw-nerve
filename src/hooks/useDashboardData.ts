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
 *
 * The memories here are the short list that the command palette searches. The Memory page reads the notes
 * in full by itself (features/memory/useMemories.ts) and hears of changes from here (memoryEvents.ts).
 */
import { useState, useCallback, useEffect, useRef } from 'react';
import { RecentWorkspaces } from '@/features/workspace/recentWorkspaces';
import { useGateway } from '@/contexts/GatewayContext';
import { usePageInUse } from '@/hooks/usePageInUse';
import { useServerEvents, type ServerEvent } from '@/hooks/useServerEvents';
import { handleMemoryEvent, readMemoryAgain } from '@/features/memory/memoryEvents';
import type { Memory, TokenData, TokenRange, GatewayEvent } from '@/types';
import { fetchGatewayRoute, gatewayRouteUnsupportedNow } from '@/lib/gatewayMethods';

const TOKENS_URL = '/api/tokens';

// Polling intervals - much longer now since SSE/WS provide real-time updates
// These are just safety nets for edge cases
const MEMORY_POLL_INTERVAL = 60000;

/** How often the usage report is read again while its panel stays open. */
const TOKEN_POLL_INTERVAL = 60000;

/** `ts` is when the server noticed the change, in ms. */
export type FileChangedHandler = (path: string, agentId: string, ts: number) => void;

export interface DashboardDataOptions {
  agentId?: string;
  /** Called when a file.changed SSE event arrives */
  onFileChanged?: FileChangedHandler;
  /** The same for a file of another agent, which the side panel may have open. */
  onOtherFileChanged?: FileChangedHandler;
  /** Called for every SSE event, so other features share this one connection. */
  onServerEvent?: (event: ServerEvent) => void;
  /** Called when the SSE stream is back after a drop, to read again what its missed events would have said. */
  onReconnect?: () => void;
  /** Whether somebody searches the memories. When false, the event stream stays and the list is not read. */
  enabled?: boolean;
  /** Whether the usage panel shows. The report costs the gateway seconds of work, so it is read only then. */
  usageOpen?: boolean;
}

export interface DashboardDataState {
  memories: Memory[];
  memoriesLoading: boolean;
  memoriesFailed: boolean;
  tokenData: TokenData | null;
  /** The date range `tokenData` covers; the usage panel and the top bar share it. */
  tokenRange: TokenRange;
  setTokenRange: (range: TokenRange) => void;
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
  const activeAgentId = options.agentId ?? '';
  const available = usePageInUse();
  const enabled = (options.enabled ?? true) && available;
  const usageWanted = options.usageOpen === true && available;
  const [recent] = useState(() => new RecentWorkspaces<Memory[]>());
  const remember = useCallback((agent: string, rows: Memory[]) => {
    const small = rows.length <= 2000 && rows.reduce((size, row) => size + (row?.text?.length ?? 0), 0) <= 512_000;
    recent.put(agent, small ? rows : undefined);
  }, [recent]);
  useEffect(() => {
    if (connectionState === 'disconnected' || connectionState === 'connecting') {
      recent.clear();
    }
  }, [connectionState, recent]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(true);
  const [memoriesFailed, setMemoriesFailed] = useState(false);
  const [memoryOwner, setMemoryOwner] = useState(activeAgentId);
  const [tokenData, setTokenData] = useState<TokenData | null>(null);
  const [tokenRange, setTokenRangeState] = useState<TokenRange>('30d');
  
  // Refs for callbacks (to avoid stale closures in subscriptions)
  const refreshMemoriesRef = useRef<((signal?: AbortSignal) => Promise<void>) | undefined>(undefined);
  const onFileChangedRef = useRef(options.onFileChanged);
  const onOtherFileChangedRef = useRef(options.onOtherFileChanged);
  const onServerEventRef = useRef(options.onServerEvent);
  const onReconnectRef = useRef(options.onReconnect);
  const agentIdRef = useRef(activeAgentId);
  const enabledRef = useRef(enabled);
  const tokenRangeRef = useRef(tokenRange);
  /** Counts usage reads, so a late "not available" can tell a newer read was made after it. */
  const tokenRequestRef = useRef(0);
  const memoryRequestRef = useRef(0);

  const refreshMemories = useCallback(async (signal?: AbortSignal) => {
    if (!activeAgentId || agentIdRef.current !== activeAgentId) return;
    const requestAgentId = activeAgentId;
    if (agentIdRef.current !== requestAgentId || signal?.aborted) return;
    const request = ++memoryRequestRef.current;
    const params = new URLSearchParams({ agentId: requestAgentId });
    const current = () => !signal?.aborted && agentIdRef.current === requestAgentId && request === memoryRequestRef.current;
    let received = false;

    try {
      const res = await fetch(`/api/memories?${params.toString()}`, { signal });
      if (res.ok && current()) {
        const data: unknown = await res.json();
        if (current() && Array.isArray(data)) {
          received = true;
          remember(requestAgentId, data);
          setMemories(data as Memory[]);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name !== 'AbortError') {
        console.debug('[DashboardData] Failed to refresh memories:', err.message);
      }
    } finally {
      if (current()) {
        setMemoriesFailed(!received);
        setMemoriesLoading(false);
      }
    }
  }, [activeAgentId, remember]);

  const refreshTokens = useCallback(async (signal?: AbortSignal) => {
    const requestRange = tokenRangeRef.current;
    const request = ++tokenRequestRef.current;
    // Days start and end on the operator's calendar, so the server needs the browser's zone.
    const params = new URLSearchParams({ range: requestRange });
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timeZone) params.set('tz', timeZone);

    try {
      const res = await fetchGatewayRoute(`${TOKENS_URL}?${params.toString()}`, { signal });
      if (!signal?.aborted && res.ok) {
        const data = (await res.json()) as TokenData;
        // A late poll cannot replace a newer report or availability response.
        if (request !== tokenRequestRef.current) return;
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
  onFileChangedRef.current = options.onFileChanged;
  onOtherFileChangedRef.current = options.onOtherFileChanged;
  onServerEventRef.current = options.onServerEvent;
  onReconnectRef.current = options.onReconnect;
  agentIdRef.current = activeAgentId;
  enabledRef.current = enabled;
  tokenRangeRef.current = tokenRange;

  const setTokenRange = useCallback((range: TokenRange) => {
    // The range on screen again: nothing changes, so the range effect would never refetch what is cleared here.
    if (range === tokenRangeRef.current) return;
    setTokenRangeState(range);
    setTokenData(null);
  }, []);

  // The next panel must never mount with the previous agent's rows or sandbox status.
  if (memoryOwner !== activeAgentId) {
    setMemoryOwner(activeAgentId);
    setMemories(recent.get(activeAgentId) ?? []);
    setMemoriesLoading(true);
    setMemoriesFailed(false);
  }

  // SSE event handler for real-time updates from backend
  const handleSSEEvent = useCallback((event: ServerEvent) => {
    handleMemoryEvent(event);
    if (event.event === 'memory.changed') {
      const data = event.data as MemoryChangedEventData | undefined;
      const eventAgentId = typeof data?.agentId === 'string' ? data.agentId : undefined;

      if (enabledRef.current && (!eventAgentId || eventAgentId === agentIdRef.current)) {
        console.debug('[DashboardData] SSE memory.changed, refreshing...');
        refreshMemoriesRef.current?.();
      }
    }
    if (event.event === 'file.changed') {
      const data = event.data as FileChangedEventData | undefined;
      const eventAgentId = typeof data?.agentId === 'string' ? data.agentId : undefined;

      if (data?.path && eventAgentId !== undefined) {
        const tell = eventAgentId === agentIdRef.current ? onFileChangedRef.current : onOtherFileChangedRef.current;
        tell?.(data.path, eventAgentId, event.ts);
      }
    }
    onServerEventRef.current?.(event);
  }, []);

  // Subscribe to SSE events from the backend
  // This catches local file changes and API-triggered updates
  const handleSSEReconnect = useCallback(() => {
    onReconnectRef.current?.();
    readMemoryAgain();
    if (enabledRef.current) void refreshMemoriesRef.current?.();
  }, []);
  useServerEvents(handleSSEEvent, { onReconnect: handleSSEReconnect });

  // Subscribe to WebSocket events for real-time memory updates
  useEffect(() => {
    if (connectionState !== 'connected') return;
    
    return subscribe((msg: GatewayEvent) => {
      const evt = msg.event;
      
      // Memory events - refresh immediately when memories change
      // Gateway may emit: memory.stored, memory.deleted, memory.changed
      if (evt === 'memory.stored' || evt === 'memory.deleted' || evt === 'memory.changed') {
        readMemoryAgain();
        if (enabledRef.current) refreshMemoriesRef.current?.();
      }
    });
  }, [subscribe, connectionState]);

  // The shared event stream can start before a workspace is known.
  useEffect(() => {
    if (!enabled || !activeAgentId) return;
    const controller = new AbortController();
    
    // Initial fetch
    refreshMemories(controller.signal);

    // Polling as safety net — SSE/WS provide real-time updates
    const memIv = setInterval(() => refreshMemories(controller.signal), MEMORY_POLL_INTERVAL);
    
    return () => {
      controller.abort();
      clearInterval(memIv);
    };
  }, [activeAgentId, enabled, refreshMemories]);

  // Usage is per range, not per agent, and read as its panel opens, on another range and every minute
  // while it stays open. The last report is kept, so the panel opens with it and fills in the new one.
  useEffect(() => {
    if (!usageWanted) return;
    const controller = new AbortController();
    refreshTokens(controller.signal);
    // A gateway without usage, as the route said on this connection, is not asked again until the next one
    const tokIv = setInterval(() => {
      if (!gatewayRouteUnsupportedNow(TOKENS_URL)) void refreshTokens(controller.signal);
    }, TOKEN_POLL_INTERVAL);

    return () => {
      controller.abort();
      clearInterval(tokIv);
    };
  }, [usageWanted, tokenRange, refreshTokens]);

  return {
    memories,
    memoriesLoading,
    memoriesFailed,
    tokenData,
    tokenRange,
    setTokenRange,
    refreshTokens,
  };
}
