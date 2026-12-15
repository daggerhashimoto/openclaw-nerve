import type { ChatMsg } from '@/features/chat/types';
import { isBlankAssistantRow } from '@/features/chat/types';

/** Plain text only, from the same filtered assistant rows that go into the room cache. */
export interface ReplyMarker {
  runId?: string;
  received: number;
  /** Lower bound for matching history when the gateway sends only a completion notice. */
  earliestReplyAt?: number;
  /** Timestamp from the actual final, which can precede delivery by several seconds. */
  replyAt?: number;
  preview: string;
}

export function replyExcerpt(text: string): string {
  return text.slice(0, 480).replace(/!?(?:\[([^\]]+)\])\([^)]+\)/g, '$1')
    .replace(/^[#>\s-]+|[*`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

export function replyIndex(rows: ChatMsg[], marker: ReplyMarker | undefined): number {
  if (!marker) return -1;
  let beforePrompt = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === 'user') beforePrompt = true;
    if (row.role !== 'assistant' || row.streaming || row.intermediate || row.isThinking || isBlankAssistantRow(row)) continue;
    const id = row.terminalRunId ?? row.liveFinal?.runId;
    if (marker.runId && id) {
      if (marker.runId === id || marker.runId === row.reconciledRunId) return i;
      continue;
    }
    // An unnumbered answer before the latest prompt cannot satisfy a bare notice.
    if (beforePrompt && marker.replyAt === undefined && !marker.preview) continue;
    // Either side can lack an id. Match a delayed final by its timestamp and words.
    if (marker.replyAt !== undefined) {
      if ((row.timestamp.getTime() === marker.replyAt || row.reconciledFinal?.timestamp === marker.replyAt)
        && replyExcerpt(row.rawText) === marker.preview) return i;
      if (!marker.runId) continue;
    }
    // History can timestamp an answer well before the completion notice arrives.
    // Never extend the window to a previous turn or use it to match a conflicting id.
    const earliest = marker.replyAt === undefined && marker.earliestReplyAt !== undefined
      ? marker.earliestReplyAt : marker.received - 1500;
    if (row.timestamp.getTime() >= earliest
      && (!marker.preview || replyExcerpt(row.rawText) === marker.preview)) return i;
  }
  return -1;
}
