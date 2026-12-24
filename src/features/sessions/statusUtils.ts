import type { GranularAgentState } from '@/types';
import { latestRetry } from '@/lib/runRetry';

/**
 * The state the gateway reported next for a session, or null when it changes nothing the row shows.
 *
 * A tool start counts up `toolSeq`, so a second call to the same tool is a new state with its own
 * description. A run start resets the count, and so does a live state that follows a finished run.
 * Other states carry the count, so the tool result and the text that follows a call keep it, and a
 * terminal state drops it.
 */
export function nextGranularState(
  existing: GranularAgentState | undefined,
  incoming: GranularAgentState,
  runStart = false,
): GranularAgentState | null {
  const terminal = incoming.status === 'DONE' || incoming.status === 'IDLE' || incoming.status === 'ERROR';
  const carried = runStart || !existing || existing.status === 'DONE' || existing.status === 'IDLE' || existing.status === 'ERROR'
    ? 0
    : existing.toolSeq ?? 0;
  const toolSeq = terminal ? undefined : incoming.toolName ? carried + 1 : carried;
  const retry = incoming.retry && latestRetry(existing?.retry, incoming.retry);
  if (
    existing
    && existing.status === incoming.status
    && existing.retry === retry
    && existing.toolName === incoming.toolName
    && existing.toolDescription === incoming.toolDescription
    && (existing.toolSeq ?? 0) === (toolSeq ?? 0)
  ) return null;
  const next: GranularAgentState = { ...incoming, ...(retry ? { retry } : {}) };
  if (toolSeq) next.toolSeq = toolSeq;
  else delete next.toolSeq;
  return next;
}

/** What a live row says next to its name: the tool and what it is doing, or the status word. */
export interface StatusMeta {
  /** The tool's name, set in primary text. */
  name?: string;
  /** What the tool is doing (its description), or the status word. */
  text: string;
}

export function getStatusMeta(state: GranularAgentState): StatusMeta {
  if (state.retry) return { text: state.retry.message };
  if (state.toolName) return { name: state.toolName, text: state.toolDescription ?? '' };
  return { text: state.status.toLowerCase() };
}
