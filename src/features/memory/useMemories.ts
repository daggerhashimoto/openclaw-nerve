/**
 * useMemories: custom hook for memory CRUD operations with optimistic updates.
 *
 * Features:
 * - Optimistic add: Shows new memory immediately, confirms on response
 * - Optimistic delete: Dims immediately while in flight, removes after confirmation, un-dims on error
 * - Pending/failed states for visual feedback
 * - Server reconciliation on ambiguous failures
 */

import { useState, useCallback, useRef, useEffect, useLayoutEffect } from 'react';
import type { Memory, MemoryCategory, MemoryApiResponse } from '@/types';

/** Generate a unique temporary ID for optimistic updates */
function generateTempId(): string {
  return `temp-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function getMemoriesUrl(agentId: string): string {
  const params = new URLSearchParams({ agentId });
  return `/api/memories?${params.toString()}`;
}

function isHeaderRow(m: Memory): boolean {
  return m.type === 'section' || m.type === 'daily';
}

/**
 * Build section-occurrence-scoped keys for each row so duplicate headings and
 * identical items across sections keep distinct identities during server merges.
 */
function buildRowKeys(list: Memory[]): string[] {
  let currentSection = '__root__';
  const headerCounts = new Map<string, number>();
  return list.map((m) => {
    if (isHeaderRow(m)) {
      const baseHeader = `${m.type}\0${m.date ?? ''}\0${m.text}`;
      const occurrence = (headerCounts.get(baseHeader) ?? 0) + 1;
      headerCounts.set(baseHeader, occurrence);
      currentSection = `${baseHeader}\0#${occurrence}`;
      return `header\0${currentSection}`;
    }
    return `item\0${currentSection}\0${m.date ?? ''}\0${m.text}`;
  });
}

export interface UseMemoriesReturn {
  memories: Memory[];
  isLoading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  addMemory: (text: string, section?: string, category?: MemoryCategory) => Promise<boolean>;
  deleteMemory: (query: string, type?: Memory['type'], date?: string) => Promise<boolean>;
  clearError: () => void;
}

/** Hook to manage agent memories (CRUD operations via the gateway API). */
export function useMemories(initialMemories: Memory[] = [], agentId = 'main'): UseMemoriesReturn {
  const [memories, setMemories] = useState<Memory[]>(initialMemories);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Track pending operations to avoid race conditions
  const pendingOpsRef = useRef<Set<string>>(new Set());
  const inFlightDeletesRef = useRef<Map<string, Promise<boolean>>>(new Map());
  const deleteOwnerRef = useRef<WeakMap<Memory, string>>(new WeakMap());
  const failedOwnerRef = useRef<WeakMap<Memory, string>>(new WeakMap());
  const agentIdRef = useRef(agentId);
  const generationRef = useRef(0);

  // AbortControllers for in-flight refresh and reconciliation requests
  const refreshAbortRef = useRef<AbortController | null>(null);
  const reconcileAbortsRef = useRef<Set<AbortController>>(new Set());
  const timeoutsRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  const isCurrentRequest = useCallback((requestAgentId: string, requestGeneration: number) => (
    agentIdRef.current === requestAgentId && generationRef.current === requestGeneration
  ), []);

  const scheduleTimeout = useCallback((callback: () => void, delayMs: number) => {
    const timeout = setTimeout(() => {
      timeoutsRef.current = timeoutsRef.current.filter(activeTimeout => activeTimeout !== timeout);
      callback();
    }, delayMs);

    timeoutsRef.current.push(timeout);
    return timeout;
  }, []);

  const clearPendingAsync = useCallback(() => {
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    for (const controller of reconcileAbortsRef.current) {
      controller.abort();
    }
    reconcileAbortsRef.current.clear();
    for (const timeout of timeoutsRef.current) {
      clearTimeout(timeout);
    }
    timeoutsRef.current = [];
  }, []);

  /**
   * Merge authoritative server rows with active optimistic state:
   * - Never reinsert rows the server has already removed.
   * - Preserve per-operation deleting/failed flags on rows still present on the server.
   * - Keep unconfirmed pending adds not yet reflected in server data.
   */
  const mergeServerMemories = useCallback((prev: Memory[], data: Memory[]): Memory[] => {
    const prevKeys = buildRowKeys(prev);
    const deletingByKey = new Map<string, string[]>();
    const failedByKey = new Map<string, string[]>();

    for (let i = 0; i < prev.length; i++) {
      const m = prev[i];
      if (m.deleting) {
        const opId = deleteOwnerRef.current.get(m);
        if (opId) {
          const queue = deletingByKey.get(prevKeys[i]);
          if (queue) queue.push(opId);
          else deletingByKey.set(prevKeys[i], [opId]);
        }
      } else if (m.failed && !m.pending) {
        const opId = failedOwnerRef.current.get(m);
        if (opId) {
          const queue = failedByKey.get(prevKeys[i]);
          if (queue) queue.push(opId);
          else failedByKey.set(prevKeys[i], [opId]);
        }
      }
    }

    const dataKeys = buildRowKeys(data);
    const merged: Memory[] = data.map((m, i) => {
      const key = dataKeys[i];
      const deletingQueue = deletingByKey.get(key);
      if (deletingQueue && deletingQueue.length > 0) {
        const opId = deletingQueue.shift()!;
        const marked: Memory = { ...m, deleting: true };
        deleteOwnerRef.current.set(marked, opId);
        return marked;
      }
      const failedQueue = failedByKey.get(key);
      if (failedQueue && failedQueue.length > 0) {
        const opId = failedQueue.shift()!;
        const marked: Memory = { ...m, failed: true };
        failedOwnerRef.current.set(marked, opId);
        return marked;
      }
      return m;
    });

    for (const pending of prev) {
      if (pending.pending && !pending.deleting) {
        const exists = data.some(
          m => (pending.tempId !== undefined && m.tempId === pending.tempId) || m.text === pending.text,
        );
        if (!exists) {
          merged.push(pending);
        }
      }
    }

    return merged;
  }, []);

  // Reset state immediately when switching agents so optimistic rows never bleed across workspaces.
  const prevInitialRef = useRef(initialMemories);
  useLayoutEffect(() => {
    if (agentIdRef.current === agentId) return;

    agentIdRef.current = agentId;
    generationRef.current += 1;
    pendingOpsRef.current.clear();
    inFlightDeletesRef.current.clear();
    deleteOwnerRef.current = new WeakMap();
    failedOwnerRef.current = new WeakMap();
    clearPendingAsync();
    prevInitialRef.current = initialMemories;
    setMemories(initialMemories);
    setIsLoading(false);
    setError(null);
  }, [agentId, clearPendingAsync, initialMemories]);

  // Sync with parent's memories when they change (from SSE updates)
  // while preserving active optimistic states for the current agent only.
  useEffect(() => {
    if (prevInitialRef.current === initialMemories) return;
    prevInitialRef.current = initialMemories;

    const requestAgentId = agentIdRef.current;
    const requestGeneration = generationRef.current;
    setMemories(prev => {
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return prev;
      return mergeServerMemories(prev, initialMemories);
    });
  }, [initialMemories, isCurrentRequest, mergeServerMemories]);

  // Abort in-flight refreshes and timers on unmount
  useEffect(() => () => {
    clearPendingAsync();
  }, [clearPendingAsync]);

  const refresh = useCallback(async () => {
    const requestAgentId = agentIdRef.current;
    const requestGeneration = generationRef.current;

    // Cancel any in-flight refresh to prevent stale data overwriting fresh data
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;

    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch(getMemoriesUrl(requestAgentId), { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`Failed to fetch memories: ${res.status}`);
      }
      const data: Memory[] = await res.json();
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return;

      setMemories(prev => {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return prev;
        return mergeServerMemories(prev, data);
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
      setError((err as Error).message);
    } finally {
      if (isCurrentRequest(requestAgentId, requestGeneration)) {
        setIsLoading(false);
      }
    }
  }, [isCurrentRequest, mergeServerMemories]);

  const reconcileWithServer = useCallback(async (requestAgentId: string, requestGeneration: number) => {
    const controller = new AbortController();
    reconcileAbortsRef.current.add(controller);
    try {
      const res = await fetch(getMemoriesUrl(requestAgentId), { signal: controller.signal });
      if (!res?.ok) return;
      const data: Memory[] = await res.json();
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
      setMemories(prev => {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return prev;
        return mergeServerMemories(prev, data);
      });
    } catch {
      // Ignore reconciliation failures (abort or offline); local rollback state stays visible.
    } finally {
      reconcileAbortsRef.current.delete(controller);
    }
  }, [isCurrentRequest, mergeServerMemories]);

  const addMemory = useCallback(async (text: string, section?: string, category: MemoryCategory = 'other'): Promise<boolean> => {
    const requestAgentId = agentIdRef.current;
    const requestGeneration = generationRef.current;
    setError(null);

    // Generate temp ID for tracking
    const tempId = generateTempId();
    pendingOpsRef.current.add(tempId);

    // Optimistic add: show immediately with pending state
    const optimisticMemory: Memory = {
      type: 'item',
      text,
      tempId,
      pending: true,
    };

    // Insert optimistically under the right section (or at end)
    setMemories(prev => {
      if (!section) return [...prev, optimisticMemory];

      // Find the section and insert after its last item
      let insertIndex = -1;
      for (let i = 0; i < prev.length; i++) {
        if (prev[i].type === 'section' && prev[i].text === section) {
          insertIndex = i + 1;
          // Find the end of this section's items
          for (let j = i + 1; j < prev.length; j++) {
            if (isHeaderRow(prev[j])) break;
            insertIndex = j + 1;
          }
          break;
        }
      }

      if (insertIndex === -1) {
        // Section not found yet: append section header + item at end
        return [
          ...prev,
          { type: 'section' as const, text: section },
          optimisticMemory,
        ];
      }

      const result = [...prev];
      result.splice(insertIndex, 0, optimisticMemory);
      return result;
    });

    try {
      const res = await fetch('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, section, category, agentId: requestAgentId }),
      });

      const data: MemoryApiResponse = await res.json();
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;

      if (!data.ok) {
        setMemories(prev => prev.map(m =>
          m.tempId === tempId ? { ...m, pending: false, failed: true } : m
        ));
        scheduleTimeout(() => {
          if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
          setMemories(prev => prev.filter(m => m.tempId !== tempId));
        }, 2000);
        setError(data.error || 'Failed to add memory');
        return false;
      }

      setMemories(prev => prev.map(m =>
        m.tempId === tempId ? { ...m, pending: false, tempId: undefined } : m
      ));

      scheduleTimeout(() => {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
        void refresh();
      }, 1000);
      return true;
    } catch (err) {
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;
      setMemories(prev => prev.map(m =>
        m.tempId === tempId ? { ...m, pending: false, failed: true } : m
      ));
      scheduleTimeout(() => {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
        setMemories(prev => prev.filter(m => m.tempId !== tempId));
      }, 2000);
      setError((err as Error).message);
      return false;
    } finally {
      pendingOpsRef.current.delete(tempId);
    }
  }, [isCurrentRequest, refresh, scheduleTimeout]);

  const deleteMemory = useCallback((query: string, type?: Memory['type'], date?: string): Promise<boolean> => {
    const requestAgentId = agentIdRef.current;
    const requestGeneration = generationRef.current;
    const deleteKey = JSON.stringify([requestAgentId, type ?? null, date ?? null, query]);

    // Guard against duplicate in-flight deletes for the same agent and target.
    const existingDelete = inFlightDeletesRef.current.get(deleteKey);
    if (existingDelete) {
      return existingDelete;
    }

    const deleteOpId = generateTempId();

    const runDelete = async (): Promise<boolean> => {
      setError(null);

      // Dim the matching rows in place while the request is in flight. The request goes out
      // whether or not a row matches: the server answers for the file, and its 404 is shown.
      setMemories(prev => {
        const removedIndex = prev.findIndex(m =>
          !m.deleting &&
          m.text === query &&
          (type === undefined || m.type === type) &&
          (date === undefined || m.date === date)
        );
        if (removedIndex === -1) return prev;

        let indicesToDelete: number[] = [removedIndex];
        if (isHeaderRow(prev[removedIndex])) {
          let endIndex = prev.length;
          for (let i = removedIndex + 1; i < prev.length; i++) {
            if (isHeaderRow(prev[i])) {
              endIndex = i;
              break;
            }
          }
          indicesToDelete = Array.from({ length: endIndex - removedIndex }, (_, i) => removedIndex + i);
        }

        const indexSet = new Set(indicesToDelete);
        return prev.map((m, i) => {
          if (!indexSet.has(i)) return m;
          const marked: Memory = { ...m, deleting: true };
          deleteOwnerRef.current.set(marked, deleteOpId);
          return marked;
        });
      });

      const markOperationFailed = (message: string) => {
        // Only un-dim rows owned by this delete operation that are still present in state.
        // Rows already dropped by a server refresh are never reinserted.
        setMemories(prev => prev.map(m => {
          if (deleteOwnerRef.current.get(m) !== deleteOpId) return m;
          const restored: Memory = { ...m, deleting: false, failed: true };
          failedOwnerRef.current.set(restored, deleteOpId);
          return restored;
        }));
        scheduleTimeout(() => {
          if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
          setMemories(prev => prev.map(m =>
            failedOwnerRef.current.get(m) === deleteOpId ? { ...m, failed: false } : m
          ));
        }, 2000);
        setError(message);
      };

      try {
        const res = await fetch('/api/memories', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, type, date, agentId: requestAgentId }),
        });

        const data: MemoryApiResponse = await res.json();
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;

        if (!res.ok || !data.ok) {
          markOperationFailed(data.error || 'Failed to delete memory');
          if (res.status === 404) {
            await reconcileWithServer(requestAgentId, requestGeneration);
          }
          return false;
        }

        // Remove only the rows owned by this confirmed delete after a brief fade-out delay.
        scheduleTimeout(() => {
          if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
          setMemories(prev => prev.filter(m => deleteOwnerRef.current.get(m) !== deleteOpId));
        }, 300);

        return true;
      } catch (err) {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;
        markOperationFailed((err as Error).message);
        // Transport or response-body read failure is ambiguous: reconcile with authoritative server state
        // so rows already deleted on disk are not left behind as failed.
        await reconcileWithServer(requestAgentId, requestGeneration);
        return false;
      }
    };

    const promise = runDelete().finally(() => {
      if (inFlightDeletesRef.current.get(deleteKey) === promise) {
        inFlightDeletesRef.current.delete(deleteKey);
      }
    });
    inFlightDeletesRef.current.set(deleteKey, promise);
    return promise;
  }, [isCurrentRequest, reconcileWithServer, scheduleTimeout]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  return {
    memories,
    isLoading,
    error,
    refresh,
    addMemory,
    deleteMemory,
    clearError,
  };
}
