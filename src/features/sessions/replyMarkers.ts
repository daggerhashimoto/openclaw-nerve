import type { ChatMsg } from '@/features/chat/types';
import { isBlankAssistantRow } from '@/features/chat/types';

/** Plain text only, from the same filtered assistant rows that go into the room cache. */
export interface ReplyMarker {
  runId?: string;
  received: number;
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
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role !== 'assistant' || row.streaming || row.intermediate || row.isThinking || isBlankAssistantRow(row)) continue;
    const id = row.terminalRunId ?? row.liveFinal?.runId;
    if (marker.runId && id) {
      if (marker.runId === id || marker.runId === row.reconciledRunId) return i;
      continue;
    }
    // Match the delivered object, even if history has since supplied its own timestamp.
    if (!marker.runId && marker.replyAt !== undefined) {
      if ((row.timestamp.getTime() === marker.replyAt || row.reconciledFinal?.timestamp === marker.replyAt)
        && replyExcerpt(row.rawText) === marker.preview) return i;
      continue;
    }
    // Some gateways omit the run id in history. Do not consume an older cached answer.
    if (row.timestamp.getTime() >= marker.received - 1500
      && (!marker.preview || replyExcerpt(row.rawText) === marker.preview)) return i;
  }
  return -1;
}
