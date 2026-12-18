import type { ChatMsg } from '@/features/chat/types';
import { isBlankAssistantRow } from '@/features/chat/types';

/** Plain text only, from the same filtered assistant rows that go into the room cache. */
export interface ReplyMarker {
  runId?: string;
  /** The chat and lifecycle ids known when this marker was published. */
  runIds?: readonly string[];
  received: number;
  /** Lower bound for matching history when the gateway sends only a completion notice. */
  earliestReplyAt?: number;
  /** Timestamp from the actual final, which can precede delivery by several seconds. */
  replyAt?: number;
  preview: string;
}

export type ReplySource = 'chat' | 'lifecycle';

export interface ReplyTurn {
  runIds: readonly string[];
  startedBy?: ReplySource;
  earliestReplyAt?: number;
  finished?: { source: ReplySource | 'both'; at: number };
  read?: boolean;
}

// Pair terminal streams in either order. A different id on the same
// stream is a new turn, even if we missed its start.
export function completeReplyTurn(prior: ReplyTurn | undefined, runId: string, source: ReplySource, now: number) {
  const end = prior?.finished;
  const known = prior?.runIds.includes(runId);
  const canPair = prior?.runIds.length === 1 && (!end || (end.source !== 'both' && end.source !== source));
  if (!prior || (!known && !canPair)) {
    return { turn: { runIds: [runId], finished: { source, at: now } }, repeated: false };
  }
  const turn: ReplyTurn = {
    ...prior,
    runIds: known ? prior.runIds : [...prior.runIds, runId],
    finished: { source: end && end.source !== source ? 'both' : source, at: end?.at ?? now },
  };
  return { turn, repeated: !!end };
}

export function replyExcerpt(text: string): string {
  return text.slice(0, 480).replace(/!?(?:\[([^\]]+)\])\([^)]+\)/g, '$1')
    .replace(/^[#>\s-]+|[*`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

export function replyIndex(rows: ChatMsg[], marker: ReplyMarker | undefined): number {
  if (!marker) return -1;
  const bare = marker.replyAt === undefined && !marker.preview;
  const earliest = marker.replyAt === undefined && marker.earliestReplyAt !== undefined
    ? marker.earliestReplyAt : marker.received - 1500;
  const matchesId = (id?: string) => id && (id === marker.runId || marker.runIds?.includes(id));
  let beforePrompt = false;
  let candidate = -1;
  let conflictingRun = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === 'user' && !row.isSystemNotification) beforePrompt = true;
    if (row.role !== 'assistant' || row.streaming || row.intermediate || row.isThinking || isBlankAssistantRow(row)) continue;
    const id = row.terminalRunId ?? row.liveFinal?.runId ?? row.reconciledRunId;
    if (marker.runId && id) {
      if (matchesId(id) || matchesId(row.reconciledRunId)) return i;
      if (bare && !beforePrompt && row.timestamp.getTime() >= earliest) conflictingRun = true;
      continue;
    }
    // An unnumbered answer before the latest prompt cannot satisfy a bare notice.
    if (bare) {
      // Prefer a numbered match. Time alone cannot disambiguate two runs.
      if (!beforePrompt && candidate < 0 && row.timestamp.getTime() >= earliest) candidate = i;
      continue;
    }
    // Either side can lack an id. Match a delayed final by its timestamp and words.
    if (marker.replyAt !== undefined) {
      if ((row.timestamp.getTime() === marker.replyAt || row.reconciledFinal?.timestamp === marker.replyAt)
        && replyExcerpt(row.rawText) === marker.preview) return i;
      if (!marker.runId) continue;
    }
    // History can timestamp an answer well before the completion notice arrives.
    // Never extend the window to a previous turn or use it to match a conflicting id.
    if (row.timestamp.getTime() >= earliest
      && (!marker.preview || replyExcerpt(row.rawText) === marker.preview)) return i;
  }
  return conflictingRun ? -1 : candidate;
}
