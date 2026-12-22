import type { GranularAgentState } from '@/types';
import { latestRetry } from '@/lib/runRetry';
import { isGranularLive, paneActivity, paneStateFor, type PaneState } from '@/lib/paneState';

export { isGranularLive, paneActivity };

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

/** Pane state for a granular agent state: live work lights the pane, errors go red, done and idle go dark. */
export function getStatusPaneState(state: GranularAgentState): PaneState {
  if (state.status === 'ERROR') return 'error';
  return isGranularLive(state) ? 'live' : 'off';
}

interface SessionPaneInput {
  running: boolean;
  unread?: boolean;
  granularStatus?: GranularAgentState;
  /** The agent waits on an ask_user answer from the operator. */
  awaiting?: boolean;
}

/**
 * Pane state for a session row. Granular status is authoritative when present
 * (error beats live beats waiting-on-you); otherwise the binary running flag decides.
 */
export function getSessionPaneState({ running, unread, granularStatus, awaiting }: SessionPaneInput): PaneState {
  if (!granularStatus) return paneStateFor({ running, unread, awaiting });
  return paneStateFor({
    running: isGranularLive(granularStatus),
    unread,
    error: granularStatus.status === 'ERROR',
    awaiting,
  });
}

/** Plain sentence-case text for a granular state: the tool name, or the status in lower case. */
export function getStatusBadgeText(state: GranularAgentState): string {
  if (state.toolName) return state.toolName;
  return state.status.toLowerCase();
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

/** Text colour for the granular state: live text while working, destructive on error, muted otherwise. */
export function getStatusBadgeClasses(state: GranularAgentState): string {
  switch (getStatusPaneState(state)) {
    case 'live':
      return 'text-live-text';
    case 'error':
      return 'text-destructive';
    default:
      return 'text-muted-foreground';
  }
}
