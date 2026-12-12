/**
 * MemoryTab: wraps the existing MemoryList component.
 * Zero changes to the underlying memory feature.
 */

import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { lazy, Suspense } from 'react';
import type { Memory } from '@/types';

const MemoryList = lazy(() => import('@/features/dashboard/MemoryList').then(m => ({ default: m.MemoryList })));

interface MemoryTabProps {
  agentId: string;
  memories: Memory[];
  onRefresh: (signal?: AbortSignal) => void | Promise<void>;
  isLoading?: boolean;
  /** Compact mode for mobile/topbar dropdown; uses kebab actions for rows. */
  compact?: boolean;
}

/** Workspace tab displaying agent memories with add/refresh actions. */
export function MemoryTab({ agentId, memories, onRefresh, isLoading, compact = false }: MemoryTabProps) {
  return (
    <Suspense fallback={<LoadingStatus label="Loading memories" />}>
      <MemoryList agentId={agentId} memories={memories} onRefresh={onRefresh} isLoading={isLoading} hideHeader compact={compact} />
    </Suspense>
  );
}
