/**
 * useServerEvents - React hook for Server-Sent Events (SSE).
 * 
 * Connects to /api/events and receives real-time updates from the server.
 * Automatically reconnects on disconnect with exponential backoff.
 * 
 * Event types:
 * - connected: Connection confirmation, on every (re)connect
 * - ping: Keep-alive (every 30s)
 * - memory.changed: Memory file was modified
 * - file.changed: Workspace file was modified
 * - call.incoming / call.updated: an agent call request rang or changed
 * - scratchpad.changed: a scratchpad note was written, changed or deleted
 */

import { useEffect, useRef, useCallback, useState } from 'react';

export interface ServerEvent {
  event: string;
  data: unknown;
  ts: number;
}

export type EventHandler = (event: ServerEvent) => void;

interface UseServerEventsOptions {
  /** Whether to connect (default: true) */
  enabled?: boolean;
  /** Base delay for reconnection in ms (default: 1000) */
  reconnectBaseDelay?: number;
  /** Maximum reconnection delay in ms (default: 30000) */
  reconnectMaxDelay?: number;
  /**
   * Called when the stream is back after a drop (its `connected` event), not on the first connect.
   * Events sent while it was down are gone, so this is the moment to read again what they would have said.
   */
  onReconnect?: () => void;
}

interface UseServerEventsReturn {
  /** Current connection state */
  connected: boolean;
  /** Number of reconnection attempts */
  reconnectAttempts: number;
}

/**
 * Subscribe to server-sent events.
 * 
 * @param onEvent - Callback for each received event
 * @param options - Connection options
 * 
 * @example
 * ```tsx
 * useServerEvents((event) => {
 *   if (event.event === 'memory.changed') {
 *     refreshMemories();
 *   }
 * });
 * ```
 */
export function useServerEvents(
  onEvent: EventHandler,
  options: UseServerEventsOptions = {}
): UseServerEventsReturn {
  const {
    enabled = true,
    reconnectBaseDelay = 1000,
    reconnectMaxDelay = 30000,
    onReconnect,
  } = options;

  const [connected, setConnected] = useState(false);
  const [reconnectAttempts, setReconnectAttempts] = useState(0);

  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimeoutRef = useRef<number | null>(null);
  const onEventRef = useRef(onEvent);
  const onReconnectRef = useRef(onReconnect);
  /** Set when the stream drops, cleared by the `connected` event that follows it. */
  const droppedRef = useRef(false);
  const connectRef = useRef<() => void>(null);

  // Keep onEvent ref updated to avoid stale closures
  useEffect(() => {
    onEventRef.current = onEvent;
    onReconnectRef.current = onReconnect;
  }, [onEvent, onReconnect]);

  const connect = useCallback(function connectToSSE() {
    // Don't connect if disabled or already connected
    if (!enabled || eventSourceRef.current) return;

    const es = new EventSource('/api/events');
    eventSourceRef.current = es;

    es.onopen = () => {
      setConnected(true);
      setReconnectAttempts(0);
    };

    // Handle named events
    const handleEvent = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as ServerEvent;

        if (data.event === 'connected' && droppedRef.current) {
          droppedRef.current = false;
          onReconnectRef.current?.();
        }

        // Skip ping events for the callback. Events are not kept in state: the component holding the stream
        // (App) would render again for every file change of every agent.
        if (data.event !== 'ping') {
          onEventRef.current(data);
        }
      } catch {
        // Invalid JSON, ignore
      }
    };

    // Listen for specific event types
    es.addEventListener('connected', handleEvent);
    es.addEventListener('ping', handleEvent);
    es.addEventListener('memory.changed', handleEvent);
    es.addEventListener('file.changed', handleEvent);
    es.addEventListener('call.incoming', handleEvent);
    es.addEventListener('call.updated', handleEvent);
    es.addEventListener('scratchpad.changed', handleEvent);

    // Also handle generic message events (fallback)
    es.onmessage = handleEvent;

    es.onerror = () => {
      // Connection failed or closed
      es.close();
      eventSourceRef.current = null;
      droppedRef.current = true;
      setConnected(false);

      // Reconnect with exponential backoff
      setReconnectAttempts(prev => {
        const attempt = prev + 1;
        const delay = Math.min(
          reconnectBaseDelay * Math.pow(1.5, attempt - 1),
          reconnectMaxDelay
        );

        console.debug(`[SSE] Reconnecting in ${Math.round(delay)}ms (attempt ${attempt})`);

        reconnectTimeoutRef.current = window.setTimeout(() => {
          connectRef.current?.();
        }, delay);

        return attempt;
      });
    };
  }, [enabled, reconnectBaseDelay, reconnectMaxDelay]);

  // Keep connectRef in sync so stale setTimeout closures call the latest version
  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  // Connect on mount (when enabled), disconnect on unmount or when deps change
  useEffect(() => {
    if (enabled) {
      connect();
    }

    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      setConnected(false);
    };
  }, [connect, enabled]);

  return { connected, reconnectAttempts };
}
