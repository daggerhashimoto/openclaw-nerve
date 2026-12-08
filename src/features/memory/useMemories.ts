/**
 * useMemories: custom hook for memory CRUD operations with optimistic updates.
 *
 * Features:
 * - Optimistic add: Shows new memory immediately, confirms on response
 * - Optimistic delete: Fades out immediately, rolls back on error
 * - Pending/failed states for visual feedback
 * - Auto-rollback on errors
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
  const agentIdRef = useRef(agentId);
  const generationRef = useRef(0);
  
  // AbortController for in-flight refresh requests
  const refreshAbortRef = useRef<AbortController | null>(null);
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
    for (const timeout of timeoutsRef.current) {
      clearTimeout(timeout);
    }
    timeoutsRef.current = [];
  }, []);

  // Reset state immediately when switching agents so optimistic rows never bleed across workspaces.
  const prevInitialRef = useRef(initialMemories);
  useLayoutEffect(() => {
    if (agentIdRef.current === agentId) return;

    agentIdRef.current = agentId;
    generationRef.current += 1;
    pendingOpsRef.current.clear();
    clearPendingAsync();
    prevInitialRef.current = initialMemories;
    setMemories(initialMemories);
    setIsLoading(false);
    setError(null);
  }, [agentId, clearPendingAsync, initialMemories]);

  // Sync with parent's memories when they change (from SSE updates)
  // but preserve any pending/deleting states for the current agent only.
  useEffect(() => {
    if (prevInitialRef.current === initialMemories) return;
    prevInitialRef.current = initialMemories;

    const requestAgentId = agentIdRef.current;
    const requestGeneration = generationRef.current;
    setMemories(prev => {
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return prev;

      const pendingItems = prev.filter(m => m.pending || m.deleting || m.failed);
      if (pendingItems.length === 0) return initialMemories;

      const newData = [...initialMemories];
      for (const pending of pendingItems) {
        if (pending.pending && !pending.deleting) {
          const exists = initialMemories.some(m => m.text === pending.text);
          if (!exists) newData.push(pending);
        }
      }
      return newData;
    });
  }, [initialMemories, isCurrentRequest]);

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
      
      // Merge with pending optimistic updates
      setMemories(prev => {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return prev;

        const pendingItems = prev.filter(m => m.pending || m.deleting);
        if (pendingItems.length === 0) return data;
        
        const newData = [...data];
        for (const pending of pendingItems) {
          if (pending.pending && !pending.deleting) {
            const exists = data.some(m => m.tempId === pending.tempId || m.text === pending.text);
            if (!exists) {
              newData.push(pending);
            }
          }
        }
        return newData;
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
  }, [isCurrentRequest]);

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
            if (prev[j].type === 'section' || prev[j].type === 'daily') break;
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

  const deleteMemory = useCallback(async (query: string, type?: Memory['type'], date?: string): Promise<boolean> => {
    const requestAgentId = agentIdRef.current;
    const requestGeneration = generationRef.current;
    setError(null);

    const headerKeyOf = (m: Memory) => `${m.type}:${m.date ?? ''}:${m.text}`;
    const isHeaderRow = (m: Memory) => m.type === 'section' || m.type === 'daily';
    const annotateRows = (list: Memory[]) => {
      let currentSection = '__root__';
      const seenInSection = new Map<string, number>();
      return list.map((m) => {
        if (isHeaderRow(m)) {
          currentSection = headerKeyOf(m);
          return { row: m, sectionKey: currentSection, rowKey: `header:${currentSection}` };
        }
        const base = `item:${currentSection}:${m.date ?? ''}:${m.text}`;
        const occ = (seenInSection.get(base) ?? 0) + 1;
        seenInSection.set(base, occ);
        return { row: m, sectionKey: currentSection, rowKey: `${base}#${occ}` };
      });
    };

    type CapturedRow = { row: Memory; sectionKey: string; rowKey: string };
    let capturedRows: CapturedRow[] = [];
    let anchorIndex = 0;
    let isHeaderDelete = false;
    let owningSectionKey = '__root__';
    let offsetInSection = 0;
    let prevSectionKey: string | null = null;
    let nextSectionKey: string | null = null;

    // Dim the matching rows while the request runs. The request goes out whether or not a row matches:
    // the server answers for the file, and its 404 is the error shown.
    setMemories(prev => {
      const removedIndex = prev.findIndex(m =>
        m.text === query &&
        (type === undefined || m.type === type) &&
        (date === undefined || m.date === date)
      );
      if (removedIndex === -1) return prev;

      const annotated = annotateRows(prev);
      let indicesToDelete: number[] = [removedIndex];
      isHeaderDelete = isHeaderRow(prev[removedIndex]);
      if (isHeaderDelete) {
        let endIndex = prev.length;
        for (let i = removedIndex + 1; i < prev.length; i++) {
          if (isHeaderRow(prev[i])) {
            endIndex = i;
            break;
          }
        }
        indicesToDelete = Array.from({ length: endIndex - removedIndex }, (_, i) => removedIndex + i);
        // Track neighboring section headers so rollback places the restored block on section boundaries.
        for (let i = removedIndex - 1; i >= 0; i--) {
          if (isHeaderRow(prev[i])) {
            prevSectionKey = headerKeyOf(prev[i]);
            break;
          }
        }
        if (endIndex < prev.length && isHeaderRow(prev[endIndex])) {
          nextSectionKey = headerKeyOf(prev[endIndex]);
        }
      } else {
        owningSectionKey = annotated[removedIndex].sectionKey;
        let secStart = -1;
        for (let i = removedIndex - 1; i >= 0; i--) {
          if (isHeaderRow(prev[i])) {
            secStart = i;
            break;
          }
        }
        offsetInSection = secStart === -1 ? removedIndex : removedIndex - secStart - 1;
      }

      anchorIndex = removedIndex;
      capturedRows = indicesToDelete.map(i => annotated[i]);

      return prev.map((m, i) =>
        indicesToDelete.includes(i) ? { ...m, deleting: true } : m
      );
    });

    let removedAfterDelay = false;
    // Remove after brief animation delay
    const removeDeleting = () => {
      removedAfterDelay = true;
      setMemories(prev => prev.filter(m => !m.deleting));
    };
    const removeTimeout = scheduleTimeout(removeDeleting, 300);

    const rollbackFailure = (message: string) => {
      clearTimeout(removeTimeout);
      timeoutsRef.current = timeoutsRef.current.filter(activeTimeout => activeTimeout !== removeTimeout);
      setMemories(prev => {
        if (removedAfterDelay && capturedRows.length > 0) {
          // Restore only affected rows using section-aware keys and current section boundaries,
          // preserving unrelated rows added by concurrent edits or refreshes without duplicates.
          const currentAnnotated = annotateRows(prev);
          const capturedKeys = new Set(capturedRows.map(c => c.rowKey));
          const existingKeys = new Set(currentAnnotated.map(c => c.rowKey));
          const next = currentAnnotated.map(c =>
            capturedKeys.has(c.rowKey) ? { ...c.row, deleting: false, failed: true } : c.row
          );
          const missing = capturedRows
            .filter(c => !existingKeys.has(c.rowKey))
            .map(c => ({ ...c.row, deleting: false, failed: true }));
          if (missing.length === 0) return next;

          let insertAt = Math.min(anchorIndex, next.length);
          if (isHeaderDelete) {
            const nextHdrIdx = nextSectionKey
              ? next.findIndex(m => isHeaderRow(m) && headerKeyOf(m) === nextSectionKey)
              : -1;
            if (nextHdrIdx !== -1) {
              insertAt = nextHdrIdx;
            } else if (prevSectionKey) {
              const prevHdrIdx = next.findIndex(m => isHeaderRow(m) && headerKeyOf(m) === prevSectionKey);
              if (prevHdrIdx !== -1) {
                let endOfPrevSection = next.length;
                for (let i = prevHdrIdx + 1; i < next.length; i++) {
                  if (isHeaderRow(next[i])) {
                    endOfPrevSection = i;
                    break;
                  }
                }
                insertAt = endOfPrevSection;
              }
            }
          } else if (owningSectionKey !== '__root__') {
            const secIdx = next.findIndex(m => isHeaderRow(m) && headerKeyOf(m) === owningSectionKey);
            if (secIdx !== -1) {
              let secEnd = next.length;
              for (let i = secIdx + 1; i < next.length; i++) {
                if (isHeaderRow(next[i])) {
                  secEnd = i;
                  break;
                }
              }
              insertAt = Math.min(secIdx + 1 + offsetInSection, secEnd);
            }
          }
          next.splice(insertAt, 0, ...missing);
          return next;
        }
        return prev.map(m =>
          m.deleting ? { ...m, deleting: false, failed: true } : m
        );
      });
      scheduleTimeout(() => {
        if (!isCurrentRequest(requestAgentId, requestGeneration)) return;
        setMemories(prev => prev.map(m =>
          m.failed ? { ...m, failed: false } : m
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

      if (!data.ok) {
        rollbackFailure(data.error || 'Failed to delete memory');
        return false;
      }

      return true;
    } catch (err) {
      if (!isCurrentRequest(requestAgentId, requestGeneration)) return false;
      rollbackFailure((err as Error).message);
      return false;
    }
  }, [isCurrentRequest, scheduleTimeout]);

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
