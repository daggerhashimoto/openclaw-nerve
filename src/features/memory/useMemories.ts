/**
 * useMemories: custom hook for memory CRUD operations with optimistic updates.
 *
 * Features:
 * - Optimistic add: Shows new memory immediately, confirms on response
 * - Optimistic delete: Dims immediately while in flight, removes after confirmation, un-dims on error
 * - Pending/failed states for visual feedback
 * - Non-blocking server reconciliation on ambiguous failures
 */

import { useState, useCallback, useRef, useEffect, useLayoutEffect } from 'react';
import type { Memory, MemoryCategory, MemoryApiResponse } from '@/types';

export const MEMORIES_SYNC_EVENT = 'nerve:memories-sync';

// Shared monotonic revision per agent across useMemories and useDashboardData so overlapping
// polls, refreshes, and reconciliations never allow an older snapshot to overwrite a newer one.
const latestMemoryRevByAgent = new Map<string, number>();
let nextMemoryRev = 0;

/** Claim the latest monotonic read/write revision for an agent's memory list. */
export function claimMemoryRevision(agentId: string): number {
  const rev = ++nextMemoryRev;
  latestMemoryRevByAgent.set(agentId, rev);
  return rev;
}

/** Return true only if `rev` is still the latest revision for `agentId`. */
export function isLatestMemoryRevision(agentId: string, rev: number): boolean {
  return latestMemoryRevByAgent.get(agentId) === rev;
}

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

function emitMemoriesSync(agentId: string, rev: number, memories: Memory[]): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(MEMORIES_SYNC_EVENT, { detail: { agentId, rev, memories } }));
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
  /** `section` names the heading an item sits under, so an identical item elsewhere stays. */
  deleteMemory: (query: string, type?: Memory['type'], date?: string, section?: string) => Promise<boolean>;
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
  // Each row can be owned by multiple overlapping deletes (e.g. an item delete plus its parent section delete).
  const deleteOwnerRef = useRef<WeakMap<Memory, Set<string>>>(new WeakMap());
  const confirmedDeletesRef = useRef<Set<string>>(new Set());
  const failedOwnerRef = useRef<WeakMap<Memory, string>>(new WeakMap());
  const agentIdRef = useRef(agentId);
  const generationRef = useRef(0);
  const lastReconciledRef = useRef<Memory[] | null>(null);

  // AbortControllers for in-flight refresh and reconciliation requests
  const refreshAbortRef = useRef<AbortController | null>(null);
  const reconcileAbortRef = useRef<AbortController | null>(null);
  const timeoutsRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  const isCurrentRequest = useCallback((requestAgentId: string, requestGeneration: number) => (
    agentIdRef.current === requestAgentId && generationRef.current === requestGeneration
  ), []);

  const cancelReconciliation = useCallback((requestAgentId: string) => {
    claimMemoryRevision(requestAgentId);
    reconcileAbortRef.current?.abort();
    reconcileAbortRef.current = null;
  }, []);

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
    reconcileAbortRef.current?.abort();
    reconcileAbortRef.current = null;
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
    const dataKeys = buildRowKeys(data);

    // Detect when a heading occurrence disappeared in the incoming snapshot so shifted
    // duplicate occurrences cannot inherit deletion ownership from a removed heading.
    const countBaseHeaders = (list: Memory[]) => {
      const counts = new Map<string, number>();
      for (const m of list) {
        if (m.pending || !isHeaderRow(m)) continue;
        const base = `${m.type}\0${m.date ?? ''}\0${m.text}`;
        counts.set(base, (counts.get(base) ?? 0) + 1);
      }
      return counts;
    };

    const prevHeaderCounts = countBaseHeaders(prev);
    const dataHeaderCounts = countBaseHeaders(data);
    const shrunkHeaders = new Set<string>();
    for (const [base, prevCount] of prevHeaderCounts) {
      if ((dataHeaderCounts.get(base) ?? 0) < prevCount) {
        shrunkHeaders.add(base);
      }
    }

    const prevItemCounts = new Map<string, number>();
    for (let i = 0; i < prev.length; i++) {
      if (prev[i].pending || isHeaderRow(prev[i])) continue;
      prevItemCounts.set(prevKeys[i], (prevItemCounts.get(prevKeys[i]) ?? 0) + 1);
    }
    const dataItemCounts = new Map<string, number>();
    for (let i = 0; i < data.length; i++) {
      if (isHeaderRow(data[i])) continue;
      dataItemCounts.set(dataKeys[i], (dataItemCounts.get(dataKeys[i]) ?? 0) + 1);
    }

    const deletingByKey = new Map<string, Array<Set<string>>>();
    const failedByKey = new Map<string, string[]>();

    let currentPrevBaseHeader = '__root__';
    for (let i = 0; i < prev.length; i++) {
      const m = prev[i];
      if (isHeaderRow(m)) {
        currentPrevBaseHeader = `${m.type}\0${m.date ?? ''}\0${m.text}`;
      }
      if (shrunkHeaders.has(currentPrevBaseHeader)) continue;

      if (m.deleting) {
        const owners = deleteOwnerRef.current.get(m);
        if (owners && owners.size > 0) {
          // Do not carry confirmed-delete ownership into an authoritative post-delete snapshot.
          const unconfirmedOwners = new Set(
            [...owners].filter(opId => !confirmedDeletesRef.current.has(opId)),
          );
          if (unconfirmedOwners.size > 0) {
            const queue = deletingByKey.get(prevKeys[i]);
            if (queue) queue.push(unconfirmedOwners);
            else deletingByKey.set(prevKeys[i], [unconfirmedOwners]);
          }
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

    // If duplicate items in a section already shrank in `data`, drop the corresponding leading
    // deleting owners so surviving duplicates never inherit a deleted item's owner.
    for (const [key, queue] of deletingByKey) {
      if (key.startsWith('header\0')) continue;
      const dropped = Math.max(0, (prevItemCounts.get(key) ?? 0) - (dataItemCounts.get(key) ?? 0));
      if (dropped > 0) {
        queue.splice(0, dropped);
      }
    }

    const merged: Memory[] = data.map((m, i) => {
      const key = dataKeys[i];
      const deletingQueue = deletingByKey.get(key);
      if (deletingQueue && deletingQueue.length > 0) {
        const owners = deletingQueue.shift()!;
        const marked: Memory = { ...m, deleting: true };
        deleteOwnerRef.current.set(marked, new Set(owners));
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
    lastReconciledRef.current = null;
    pendingOpsRef.current.clear();
    inFlightDeletesRef.current.clear();
    confirmedDeletesRef.current.clear();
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
    if (lastReconciledRef.current === initialMemories) return;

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
    const rev = claimMemoryRevision(requestAgentId);
    reconcileAbortRef.current?.abort();
    reconcileAbortRef.current = null;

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
      const data: unknown = await res.json();
      if (!Array.isArray(data)) {
        throw new Error('Invalid memories response');
      }
      if (!isCurrentRequest(requestAgentId, requestGeneration) || !isLatestMemoryRevision(requestAgentId, rev)) {
        return;
      }

      const rows = data as Memory[];
      lastReconciledRef.current = rows;
      setMemories(prev => {
        if (!isCurrentRequest(requestAgentId, requestGeneration) || !isLatestMemoryRevision(requestAgentId, rev)) {
          return prev;
        }
        return mergeServerMemories(prev, rows);
      });
      emitMemoriesSync(requestAgentId, rev, rows);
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

  /**
   * Non-blocking server reconciliation for ambiguous failures (transport/parse errors or 404).
   * Shares a monotonic read revision with dashboard refreshes so neither an older poll nor an
   * older reconciliation can overwrite a newer snapshot.
   */
  const reconcileWithServer = useCallback((requestAgentId: string, requestGeneration: number) => {
    const rev = claimMemoryRevision(requestAgentId);
    reconcileAbortRef.current?.abort();
    const controller = new AbortController();
    reconcileAbortRef.current = controller;

    void (async () => {
      try {
        const res = await fetch(getMemoriesUrl(requestAgentId), { signal: controller.signal });
        if (!res?.ok) return;
        const data: unknown = await res.json();
        if (!Array.isArray(data)) return;
        if (
          controller.signal.aborted ||
          !isCurrentRequest(requestAgentId, requestGeneration) ||
          !isLatestMemoryRevision(requestAgentId, rev)
        ) {
          return;
        }
        const rows = data as Memory[];
        lastReconciledRef.current = rows;
        setMemories(prev => {
          if (
            controller.signal.aborted ||
            !isCurrentRequest(requestAgentId, requestGeneration) ||
            !isLatestMemoryRevision(requestAgentId, rev)
          ) {
            return prev;
          }
          return mergeServerMemories(prev, rows);
        });
        if (!controller.signal.aborted && isLatestMemoryRevision(requestAgentId, rev)) {
          emitMemoriesSync(requestAgentId, rev, rows);
        }
      } catch {
        // Ignore reconciliation failures (abort or offline); local rollback state stays visible.
      } finally {
        if (reconcileAbortRef.current === controller) {
          reconcileAbortRef.current = null;
        }
      }
    })();
  }, [isCurrentRequest, mergeServerMemories]);

  const addMemory = useCallback(async (text: string, section?: string, category: MemoryCategory = 'other'): Promise<boolean> => {
    const requestAgentId = agentIdRef.current;
    const requestGeneration = generationRef.current;
    cancelReconciliation(requestAgentId);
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
          { type: 'section' as const, text: section, tempId, pending: true },
          optimisticMemory,
        ];
      }

      const result = [...prev];
      result.splice(insertIndex, 0, optimisticMemory);
      return result;
    });

    const rollbackFailedAdd = (errorMessage: string) => {
      setMemories(prev => prev.map(m =>
        m.tempId === tempId ? { ...m, pending: false, failed: true } : m
      ));
      scheduleTimeout(() => {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
        setMemories(prev => {
          const withoutItem = prev.filter(m => !(m.tempId === tempId && m.type !== 'section'));
          return withoutItem.reduce<Memory[]>((acc, row, index) => {
            if (row.tempId === tempId && row.type === 'section') {
              const nextRow = withoutItem[index + 1];
              const hasRemainingChildren = nextRow !== undefined && !isHeaderRow(nextRow);
              if (hasRemainingChildren) {
                acc.push({ ...row, pending: false, failed: false, tempId: undefined });
              }
              return acc;
            }
            acc.push(row);
            return acc;
          }, []);
        });
      }, 2000);
      setError(errorMessage);
    };

    try {
      const res = await fetch('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, section, category, agentId: requestAgentId }),
      });

      const data = await res.json().catch(() => null) as MemoryApiResponse | null;
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;

      if (!res.ok || !data?.ok) {
        rollbackFailedAdd(data?.error || (res.ok ? 'Failed to add memory' : `HTTP ${res.status}`));
        return false;
      }

      cancelReconciliation(requestAgentId);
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
      rollbackFailedAdd((err as Error).message);
      return false;
    } finally {
      pendingOpsRef.current.delete(tempId);
    }
  }, [cancelReconciliation, isCurrentRequest, refresh, scheduleTimeout]);

  const deleteMemory = useCallback((query: string, type?: Memory['type'], date?: string, section?: string): Promise<boolean> => {
    const requestAgentId = agentIdRef.current;
    const requestGeneration = generationRef.current;
    const deleteKey = JSON.stringify([requestAgentId, type ?? null, date ?? null, section ?? null, query]);

    // Guard against duplicate in-flight deletes for the same agent and target.
    const existingDelete = inFlightDeletesRef.current.get(deleteKey);
    if (existingDelete) {
      return existingDelete;
    }

    cancelReconciliation(requestAgentId);
    const deleteOpId = generateTempId();

    const runDelete = async (): Promise<boolean> => {
      setError(null);

      // Dim the matching rows in place while the request is in flight. The request goes out
      // whether or not a row matches: the server answers for the file, and its 404 is shown.
      setMemories(prev => {
        let currentSection: string | undefined;
        const removedIndex = prev.findIndex(m => {
          if (m.type === 'section') currentSection = m.text;
          return !m.deleting &&
            m.text === query &&
            (type === undefined || m.type === type) &&
            (date === undefined || m.date === date) &&
            (section === undefined || currentSection === section);
        });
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
          const nextOwners = new Set(deleteOwnerRef.current.get(m));
          nextOwners.add(deleteOpId);
          const marked: Memory = { ...m, deleting: true };
          deleteOwnerRef.current.set(marked, nextOwners);
          return marked;
        });
      });

      const markOperationFailed = (message: string) => {
        // Release this operation's ownership only. Rows still owned by another overlapping delete
        // stay dimmed under their remaining owner(s), and rows already dropped by a refresh are never reinserted.
        setMemories(prev => prev.map(m => {
          const owners = deleteOwnerRef.current.get(m);
          if (!owners || !owners.has(deleteOpId)) return m;
          const remainingOwners = new Set(owners);
          remainingOwners.delete(deleteOpId);
          if (remainingOwners.size > 0) {
            const stillDeleting: Memory = { ...m, deleting: true };
            deleteOwnerRef.current.set(stillDeleting, remainingOwners);
            return stillDeleting;
          }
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
          body: JSON.stringify({ query, type, date, section, agentId: requestAgentId }),
        });

        if (!res.ok) {
          const data = await res.json().catch(() => null) as MemoryApiResponse | null;
          if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;
          markOperationFailed(data?.error || `HTTP ${res.status}`);
          if (res.status === 404) {
            reconcileWithServer(requestAgentId, requestGeneration);
          }
          return false;
        }

        const data: MemoryApiResponse = await res.json();
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;

        if (!data?.ok) {
          markOperationFailed(data?.error || 'Failed to delete memory');
          return false;
        }

        cancelReconciliation(requestAgentId);
        confirmedDeletesRef.current.add(deleteOpId);
        // Remove only the rows owned by this confirmed delete after a brief fade-out delay.
        scheduleTimeout(() => {
          confirmedDeletesRef.current.delete(deleteOpId);
          if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
          setMemories(prev => prev.filter(m => !deleteOwnerRef.current.get(m)?.has(deleteOpId)));
        }, 300);

        return true;
      } catch (err) {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;
        markOperationFailed((err as Error).message);
        // Transport or response-body read failure is ambiguous: trigger non-blocking server reconciliation
        // while releasing the retry guard immediately.
        reconcileWithServer(requestAgentId, requestGeneration);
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
  }, [cancelReconciliation, isCurrentRequest, reconcileWithServer, scheduleTimeout]);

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
