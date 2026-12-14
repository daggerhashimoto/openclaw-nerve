import type { ChatMsg } from '@/features/chat/types';
import { isBlankAssistantRow } from '@/features/chat/types';

/** Plain text only, from the same filtered assistant rows that go into the room cache. */
export interface ReplyMarker {
  runId?: string;
  received: number;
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
    // Some gateways omit the run id in history. Do not consume an older cached answer.
    if (row.timestamp.getTime() >= marker.received - 1500
      && (!marker.preview || replyExcerpt(row.rawText) === marker.preview)) return i;
  }
  return -1;
}
