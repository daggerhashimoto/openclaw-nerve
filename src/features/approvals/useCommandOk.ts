import { useCallback, useState } from 'react';
import { useGatewayOptional } from '@/contexts/GatewayContext';
import { resolveApproval, type ApprovalDecision, type ApprovalEnd, type ExecApproval, type ExecApprovalsState } from '@/features/attention/execApprovals';

export interface CommandControl {
  approval: ExecApproval;
  busy: boolean;
  /** Why the last decision did not go through. The command still waits then. */
  error: string | null;
  /** Sends a decision at once. False when the gateway did not take it. */
  decide: (decision: ApprovalDecision, as?: ApprovalEnd) => Promise<boolean>;
}

/** Answers one command at once, for a chat, where the agent is right there waiting. */
export function useCommandOk(approval: ExecApproval | null, { forget, reload }: Pick<ExecApprovalsState, 'forget' | 'reload'>): CommandControl | null {
  const rpc = useGatewayOptional()?.rpc;
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; reason: string } | null>(null);
  const id = approval?.id ?? null;
  const decide = useCallback(async (decision: ApprovalDecision, as?: ApprovalEnd) => {
    if (!id) return false;
    setBusy(id);
    setFailed(null);
    try {
      await resolveApproval(rpc, id, decision, as);
      forget(id);
      return true;
    } catch (error) {
      setFailed({ id, reason: error instanceof Error ? error.message : String(error) });
      // It may have been answered elsewhere meanwhile: the list says so
      reload();
      return false;
    } finally {
      setBusy(null);
    }
  }, [id, rpc, forget, reload]);
  return approval && { approval, busy: busy === id, error: failed?.id === id ? failed.reason : null, decide };
}
