import { useCallback, useState } from 'react';
import { useGatewayOptional } from '@/contexts/GatewayContext';
import { isLostAnswer } from '@/lib/lostAnswer';
import { resolveApproval, type ApprovalDecision, type ApprovalEnd, type ExecApproval, type ExecApprovalsState } from '@/features/attention/execApprovals';

export interface CommandControl {
  approval: ExecApproval;
  busy: boolean;
  /** Why the last decision did not go through, or that nobody knows whether it did. A whole sentence. */
  error: string | null;
  /** Sends a decision at once. False when the gateway did not take it. */
  decide: (decision: ApprovalDecision, as?: ApprovalEnd) => Promise<boolean>;
}

/** The shared list of commands, as far as the controls of one need it. */
export interface CommandList extends Pick<ExecApprovalsState, 'forget' | 'reload'> {
  /** Epoch ms of the last read. Without it a lost answer stays unknown until the command goes. */
  checkedAt?: number;
}

interface Failure {
  id: string;
  reason: string;
  /** Epoch ms when the answer was lost with the line; nobody knows whether the gateway took it. */
  lostAt?: number;
}

function failureWords({ reason, lostAt }: Failure, checkedAt: number | undefined): string {
  if (lostAt === undefined) return `The command still waits: ${reason}`;
  return checkedAt !== undefined && checkedAt > lostAt
    ? 'The command still waits. If it stays, your answer did not arrive.'
    : 'The line was lost before an answer came. Whether yours arrived shows once it is back.';
}

/** Answers one command at once, for a chat, where the agent is right there waiting. */
export function useCommandOk(approval: ExecApproval | null, { forget, reload, checkedAt }: CommandList): CommandControl | null {
  const rpc = useGatewayOptional()?.rpc;
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<Failure | null>(null);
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
      setFailed({ id, reason: error instanceof Error ? error.message : String(error), ...(isLostAnswer(error) ? { lostAt: Date.now() } : {}) });
      // It may have been answered elsewhere meanwhile: the list says so
      reload();
      return false;
    } finally {
      setBusy(null);
    }
  }, [id, rpc, forget, reload]);
  return approval && { approval, busy: busy === id, error: failed?.id === id ? failureWords(failed, checkedAt) : null, decide };
}
