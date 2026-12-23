import { useCallback, useMemo } from 'react';
import { stillOpen, useOnTheWay } from '@/features/attention/onTheWay';
import { useBoardPoll } from './useBoardPoll';
import { proposalReads, PENDING_PROPOSALS } from '../lib/boardReads';

/* ── Proposal types (frontend-only, mirrors backend KanbanProposal) ── */

export interface KanbanProposal {
  id: string;
  type: 'create' | 'update';
  payload: Record<string, unknown>;
  sourceSessionKey?: string;
  proposedBy: string;
  proposedAt: number;
  status: 'pending' | 'approved' | 'rejected';
  version: number;
  resolvedAt?: number;
  resolvedBy?: string;
  reason?: string;
  resultTaskId?: string;
}

/** The server's reason a proposal answer failed, or null when it was already handled elsewhere (the phone, Attention). */
async function answerFailure(res: Response): Promise<Error | null> {
  const body = await res.json().catch(() => ({}));
  if (res.status === 409 && body.error === 'already_resolved') return null;
  return new Error(body.details || body.error || `HTTP ${res.status}`);
}

/** What agents propose. `active` is false while nobody sees it: then the server is not asked. */
export function useProposals({ active = true }: { active?: boolean } = {}) {
  const { rows, setRows: setProposals, loading, error, refresh: fetchProposals, cancel } =
    useBoardPoll(proposalReads, PENDING_PROPOSALS, active);
  // One that was answered on the Desk is not asked again while its answer is on the way
  const decided = useOnTheWay('proposals');
  const proposals = useMemo(() => stillOpen(rows, decided, ({ id }) => id), [rows, decided]);

  const removeHandled = useCallback((id: string) => {
    cancel();
    proposalReads.invalidate();
    setProposals(prev => prev.filter(p => p.id !== id));
  }, [cancel, setProposals]);

  const pendingCount = proposals.length;

  const approveProposal = useCallback(async (id: string) => {
    const res = await fetch(`/api/kanban/proposals/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
    });
    let data: unknown = null;
    if (res.ok) {
      data = await res.json();
    } else {
      // Anything but "already handled" fails and keeps the row, which shows why
      const failure = await answerFailure(res);
      if (failure) throw failure;
    }
    // Remove from local state immediately; a proposal handled elsewhere goes too
    removeHandled(id);
    return data;
  }, [removeHandled]);

  const rejectProposal = useCallback(async (id: string, reason?: string) => {
    const res = await fetch(`/api/kanban/proposals/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) {
      const failure = await answerFailure(res);
      if (failure) throw failure;
    }
    // Remove from local state immediately; a proposal handled elsewhere goes too
    removeHandled(id);
  }, [removeHandled]);

  return {
    proposals,
    pendingCount,
    loading,
    error,
    approveProposal,
    rejectProposal,
    refetch: fetchProposals,
  };
}
