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

interface ReplyTurn {
  runIds: string[];
  read?: boolean;
  /** Unread, but the marker was kept for another reply's words: it is owed one when that is read. */
  owed?: boolean;
  finished?: ReplySource | 'both';
  /** Gateway clock: when the answer was written, and when its run ended. */
  replyAt?: number;
  endedAt?: number;
  /** Lower bound for matching history when the gateway sends only a completion notice. */
  earliestReplyAt?: number;
}

/** Completed turns kept per root. Ids and gateway times only, never chat text. */
const KEEP = 8;

const completedAt = (turn?: ReplyTurn) => Math.max(turn?.replyAt ?? 0, turn?.endedAt ?? 0);

/**
 * Which completions of a root belong to the same reply.
 *
 * Two run ids are the same reply only on proof: they are equal, or the gateway linked them. It can
 * name one run differently in chat events (the client's run id) and in agent events (its own), and
 * says so in its `sessions.changed` start and end snapshots, which carry both `runId` and
 * `clientRunId`. Arrival order and timing are never proof. A completion of a run not yet known is a
 * new reply, so the worst case is a badge that shows twice until the link arrives, never a reply
 * hidden behind one that was read.
 */
export class ReplyTurns {
  /** Ids the gateway reported as one run, each mapped to the shared set. */
  private links = new Map<string, Set<string>>();
  /** Gateway-time lower bound of runs that started and have not completed. */
  private starts = new Map<string, number | undefined>();
  /** Newest first. */
  private turns: ReplyTurn[] = [];

  private group(runId: string): string[] {
    return [...(this.links.get(runId) ?? [runId])];
  }

  private find(runId: string) {
    const ids = this.group(runId);
    return this.turns.find(turn => turn.runIds.some(id => ids.includes(id)));
  }

  // Client receipt can lag the next answer. Only compare gateway clocks.
  private afterLast(activity = 0) {
    const at = Math.max(activity, completedAt(this.turns[0]));
    return at > 0 ? at + 1 : undefined;
  }

  private bound(runId: string) {
    for (const id of this.group(runId)) if (this.starts.has(id)) return this.starts.get(id);
  }

  read(runId: string) {
    const turn = this.find(runId);
    if (turn) turn.read = true;
  }

  /** This reply is unread but has no marker of its own while another reply keeps it. */
  owe(runId: string) {
    const turn = this.find(runId);
    if (turn && !turn.read) turn.owed = true;
  }

  /** The newest reply still owed a marker, taken off the list. */
  takeOwed(): ReplyTurn | undefined {
    const turn = this.turns.find(other => other.owed && !other.read);
    if (turn) turn.owed = false;
    return turn;
  }

  /** When this run's reply was written and when the run ended, on the gateway's clock. */
  times(runId: string): ReplyTiming {
    const turn = this.find(runId);
    return { replyAt: turn?.replyAt, endedAt: turn?.endedAt };
  }

  start(runId: string, activity: number, startedAt?: number) {
    if (this.find(runId)) return;
    const bound = startedAt ?? this.bound(runId) ?? this.afterLast(activity);
    for (const id of this.group(runId)) this.starts.set(id, bound);
    while (this.starts.size > 16) this.starts.delete(this.starts.keys().next().value!);
  }

  cancel(runId: string | undefined) {
    if (runId) for (const id of this.group(runId)) this.starts.delete(id);
  }

  /**
   * The gateway reported that two ids name one run. Returns the turn that now holds both, merging
   * two turns that were counted apart; it is read if either was.
   */
  link(a: string, b: string): ReplyTurn | undefined {
    if (a === b) return;
    // Every start and end snapshot repeats the link.
    if (this.group(a).includes(b)) return this.find(a);
    const first = this.find(a);
    const second = this.find(b);
    const ids = new Set([...this.group(a), ...this.group(b)]);
    for (const id of ids) this.links.set(id, ids);
    // Links of runs that never completed here (another tab's room, a lost end) age out.
    while (this.links.size > 64) this.links.delete(this.links.keys().next().value!);
    const bound = this.bound(a) ?? this.bound(b);
    if (this.starts.has(a) || this.starts.has(b)) for (const id of ids) this.starts.set(id, bound);
    const turn = first ?? second;
    if (!turn) return;
    if (first && second && first !== second) {
      first.read = first.read || second.read;
      first.owed = (first.owed || second.owed) && !first.read;
      first.finished = first.finished === second.finished ? first.finished : 'both';
      first.replyAt ??= second.replyAt;
      first.endedAt ??= second.endedAt;
      first.earliestReplyAt = Math.min(first.earliestReplyAt ?? Infinity, second.earliestReplyAt ?? Infinity);
      if (!Number.isFinite(first.earliestReplyAt)) first.earliestReplyAt = undefined;
      this.turns = this.turns.filter(other => other !== second);
    }
    turn.runIds = [...new Set([...turn.runIds, ...ids])];
    return turn;
  }

  /**
   * A chat final or lifecycle end. Returns the turn and whether it was already known; the turn is
   * marked `read` when the operator has seen this reply.
   */
  complete(runId: string, source: ReplySource, timing: ReplyTiming) {
    let turn = this.find(runId);
    const repeated = !!turn;
    if (!turn) {
      turn = { runIds: this.group(runId), earliestReplyAt: timing.startedAt ?? this.bound(runId) ?? this.afterLast() };
      this.turns = [turn, ...this.turns];
      // Forget the oldest reply, and the links that only it used.
      for (const dropped of this.turns.splice(KEEP)) for (const id of dropped.runIds) this.links.delete(id);
    } else if (!turn.runIds.includes(runId)) {
      turn.runIds = [...new Set([...turn.runIds, ...this.group(runId)])];
    }
    for (const id of turn.runIds) this.starts.delete(id);
    if (timing.endedAt) turn.endedAt = timing.endedAt;
    if (timing.replyAt && (!turn.read || !turn.replyAt)) turn.replyAt = timing.replyAt;
    turn.finished = turn.finished && turn.finished !== source ? 'both' : source;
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
