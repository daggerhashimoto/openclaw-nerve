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

function otherStream(turn: ReplyTurn, source: ReplySource) {
  return turn.startedBy !== source && turn.startedBy !== 'both' && turn.runIds.length === 1;
}

function completedAt(turn?: ReplyTurn) {
  return Math.max(turn?.replyAt ?? 0, turn?.endedAt ?? 0);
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
  if (reply && end) return source === 'lifecycle' || (!!turn.earliestReplyAt && reply >= turn.earliestReplyAt);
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
    const at = Math.max(activity, completedAt(this.history[0]));
    return at > 0 ? at + 1 : undefined;
  }

  read(runId: string) {
    const turn = this.completed(runId);
    if (turn) turn.read = true;
  }

  start(runId: string, source: ReplySource, activity: number, startedAt?: number) {
    if (this.completed(runId)) return;
    const live = this.live;
    const pairedStart = live && otherStream(live, source)
      && (!startedAt || !live.earliestReplyAt || startedAt >= live.earliestReplyAt)
      && (!live.startedAt || live.startedAt > completedAt(this.history[0]));
    if (live && (live.runIds.includes(runId) || pairedStart)) {
      if (!live.runIds.includes(runId)) live.runIds = [...live.runIds, runId];
      if (live.startedBy !== source) live.startedBy = 'both';
      if (startedAt) {
        live.startedAt = startedAt;
        live.earliestReplyAt = startedAt;
      }
      return;
    }
    this.live = {
      runIds: [runId], startedBy: source, startedAt,
      earliestReplyAt: startedAt ?? this.afterLast(activity),
    };
  }

  cancel(runId: string | undefined) {
    if (runId && this.completed(runId)) return;
    if (!runId || this.live?.runIds.includes(runId)) this.live = undefined;
  }

  private alias(source: ReplySource, timing: ReplyTiming, marker?: ReplyMarker) {
    const { startedAt, endedAt } = timing;
    if (endedAt && !startedAt) {
      // Only the last completion before this end can own it. Don't skip
      // past a later reply just because it already has both ids.
      const previous = this.history.find(turn => {
        const at = turn.replyAt ?? turn.endedAt;
        return at && at <= endedAt;
      });
      return previous && matchesEnd(previous, source, timing, false, marker) ? previous : undefined;
    }
    // An untimed end cannot distinguish two adjacent chat replies.
    if (source === 'lifecycle' && !startedAt && this.history.length > 1) return;
    return this.history.find((turn, index) =>
      matchesEnd(turn, source, timing, index === 0 && !this.live, marker));
  }

  complete(runId: string, source: ReplySource, timing: ReplyTiming, marker?: ReplyMarker) {
    const live = this.live;
    const known = live?.runIds.includes(runId) ? live : undefined;
    const latest = this.history[0];
    let turn = this.completed(runId);

    // The raw chat frame can be bare. Retry the interval check when the
    // actual reply supplies its timestamp, before publishing its preview.
    const bare = turn && turn === latest && turn.finished === 'chat' && !turn.replyAt && timing.replyAt ? turn : undefined;
    if (!turn || bare) {
      const candidate = this.alias(source, timing, marker);
      const start = known ?? (bare?.startedBy ? bare : undefined);
      const reply = timing.replyAt ?? candidate?.replyAt;
      if (candidate && (!start || (start.earliestReplyAt && reply && reply >= start.earliestReplyAt))) {
        if (bare) {
          this.history.shift();
          if (bare.read) candidate.read = true;
        }
        if (known) this.live = undefined;
        turn = candidate;
      }
    }

    if (!turn) {
      // A status can follow an older reply before its lifecycle end arrives.
      // Even an end after the status bound says nothing about when it began.
      const proven = live && otherStream(live, source) && timing.startedAt && live.earliestReplyAt
        && timing.startedAt >= live.earliestReplyAt;
      // A delayed, unplaced end must not displace a newer answer, even
      // when we recognise its id from an earlier start.
      const at = timing.endedAt ?? timing.replyAt ?? timing.startedAt;
      if (marker && at && at < Math.max(completedAt(latest), latest?.startedAt ?? 0)) {
        if (known) this.live = undefined;
        return;
      }
      if (live && (known || proven)) {
        turn = live;
        this.live = undefined;
      } else {
        // With an outstanding chat and a just-read answer, an untimed end
        // proves neither a new reply nor which of those two runs it belongs to.
        if (source === 'lifecycle' && !timing.startedAt && !timing.endedAt
          && (marker || (live && latest?.read && latest.finished === 'chat'))) return;
        const bound = live && otherStream(live, source) ? live.earliestReplyAt : undefined;
        turn = { runIds: [runId], earliestReplyAt: bound ?? this.afterLast() };
      }
      this.history = [turn, ...this.history.slice(0, 1)];
    }
    if (!turn.runIds.includes(runId)) turn.runIds = [...turn.runIds, runId];
    if (timing.startedAt) {
      turn.startedAt = timing.startedAt;
      turn.earliestReplyAt = timing.startedAt;
    }
    if (timing.endedAt) turn.endedAt = timing.endedAt;
    if (timing.replyAt && (!turn.read || !turn.replyAt)) turn.replyAt = timing.replyAt;
    const repeated = !!turn.finished;
    turn.finished = repeated && turn.finished !== source ? 'both' : source;
    const ownsMarker = !!marker?.runId && turn.runIds.includes(marker.runId);
    if (!ownsMarker && (turn.read || turn !== this.history[0])) return;
    // A bare chat marker can find the transcript under the lifecycle id
    // without transferring a read or consuming the start before its end.
    if (!repeated && source === 'chat' && !turn.replyAt && this.live?.startedAt && otherStream(this.live, source)) {
      return { turn: { ...turn, runIds: [...turn.runIds, ...this.live.runIds] }, repeated };
    }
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
