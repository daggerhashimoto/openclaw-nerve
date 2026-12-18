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

export interface ReplyTiming {
  startedAt?: number;
  endedAt?: number;
  replyAt?: number;
}

interface ReplyTurn extends ReplyTiming {
  runIds: readonly string[];
  startedBy?: ReplySource | 'both';
  earliestReplyAt?: number;
  finished?: ReplySource | 'both';
  read?: boolean;
}

function sameLiveRun(turn: ReplyTurn, runId: string, source: ReplySource, timing: ReplyTiming) {
  if (turn.runIds.includes(runId)) return true;
  if (turn.startedBy === source || turn.startedBy === 'both' || turn.runIds.length !== 1) return false;
  const at = timing.startedAt ?? timing.replyAt ?? timing.endedAt;
  return !at || !turn.earliestReplyAt || at >= turn.earliestReplyAt;
}

// A different stream alone cannot transfer a read. Require a matching start
// or a chat timestamp within the lifecycle. Without an end time, only a
// lifecycle we actually saw start, with no intervening turn, can claim a
// later chat final. An untimed notice may enrich a visible answer, not a read.
function matchesEnd(turn: ReplyTurn, source: ReplySource, timing: ReplyTiming, latest: boolean, marker?: ReplyMarker) {
  if (turn.finished === source || turn.finished === 'both' || turn.runIds.length !== 1) return false;
  const reply = turn.replyAt ?? timing.replyAt;
  const start = turn.startedAt ?? timing.startedAt;
  const end = turn.endedAt ?? timing.endedAt;
  if (source === 'chat' && !end && (!turn.startedBy || !latest)) return false;
  if (reply && end && reply > end) return false;
  if (turn.startedAt && timing.startedAt) return turn.startedAt === timing.startedAt;
  if (start && turn.earliestReplyAt && start < turn.earliestReplyAt) return false;
  if (reply && start) return reply >= start;
  return source === 'lifecycle' && marker?.runId === turn.runIds[0] && !!marker.preview;
}

/** One live run and the last two completions per root. Keep ids and times, never chat text. */
export class ReplyTurns {
  private live?: ReplyTurn;
  private history: ReplyTurn[] = [];

  private completed(runId: string) {
    return this.history.find(turn => turn.runIds.includes(runId));
  }

  // Client receipt can lag the next answer. Only compare gateway clocks.
  private afterLast(activity = 0) {
    const last = this.history[0];
    const at = Math.max(activity, last?.replyAt ?? 0, last?.endedAt ?? 0);
    return at > 0 ? at + 1 : undefined;
  }

  read(runId: string) {
    const turn = this.completed(runId);
    if (turn) turn.read = true;
  }

  start(runId: string, source: ReplySource, activity: number, startedAt?: number) {
    if (this.completed(runId)) return;
    if (this.live && sameLiveRun(this.live, runId, source, { startedAt })) {
      if (!this.live.runIds.includes(runId)) this.live.runIds = [...this.live.runIds, runId];
      if (this.live.startedBy !== source) this.live.startedBy = 'both';
      if (startedAt) {
        this.live.startedAt = startedAt;
        this.live.earliestReplyAt = startedAt;
      }
      return;
    }
    this.live = {
      runIds: [runId], startedBy: source, startedAt,
      earliestReplyAt: startedAt ?? this.afterLast(activity),
    };
  }

  cancel(runId: string | undefined, source: ReplySource) {
    if (runId && this.completed(runId)) return;
    if (!runId || (this.live && sameLiveRun(this.live, runId, source, {}))) this.live = undefined;
  }

  complete(runId: string, source: ReplySource, timing: ReplyTiming, marker?: ReplyMarker) {
    // Look up both ids before considering the current start: a late end for A
    // must not consume B's status or replace B's already published answer.
    let turn = this.completed(runId);
    if (!turn && !this.live?.runIds.includes(runId)) {
      turn = this.history.find((candidate, index) =>
        matchesEnd(candidate, source, timing, index === 0 && !this.live, marker));
    }
    if (!turn) {
      turn = this.live && sameLiveRun(this.live, runId, source, timing)
        ? this.live : { runIds: [runId], earliestReplyAt: this.afterLast() };
      this.live = undefined;
      this.history = [turn, ...this.history.slice(0, 1)];
    }
    if (!turn.runIds.includes(runId)) turn.runIds = [...turn.runIds, runId];
    if (timing.startedAt) {
      turn.startedAt = timing.startedAt;
      turn.earliestReplyAt = timing.startedAt;
    }
    if (timing.endedAt) turn.endedAt = timing.endedAt;
    if (timing.replyAt && !turn.read) turn.replyAt = timing.replyAt;
    const repeated = !!turn.finished;
    turn.finished = repeated && turn.finished !== source ? 'both' : source;
    const ownsMarker = !!marker?.runId && turn.runIds.includes(marker.runId);
    if (turn.read || (turn !== this.history[0] && !ownsMarker)) return;
    return { turn, repeated };
  }
}

export function replyExcerpt(text: string): string {
  return text.slice(0, 480).replace(/!?(?:\[([^\]]+)\])\([^)]+\)/g, '$1')
    .replace(/^[#>\s-]+|[*`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

export function replyIndex(rows: ChatMsg[], marker: ReplyMarker | undefined): number {
  if (!marker) return -1;
  const bare = marker.replyAt === undefined && !marker.preview;
  const earliest = marker.replyAt ?? marker.earliestReplyAt ?? marker.received - 1500;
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
      if (!row.delivered && !beforePrompt && candidate < 0 && row.timestamp.getTime() >= earliest) candidate = i;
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
