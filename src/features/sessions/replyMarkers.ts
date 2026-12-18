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
  /**
   * A reply surfaced again after a newer one was read. Its row is older than the latest prompt, so it is
   * found only by id, exact reply time, or inside its own run on the gateway clock (`earliestReplyAt`
   * to `endedAt`), never by a guess at a newer row.
   */
  surfaced?: boolean;
  /** Gateway end of the reply's run: the upper bound of its window. */
  endedAt?: number;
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
  /**
   * Forget the oldest replies, and the links only they used: read ones first, then ones nobody waits
   * for. A reply still owed a marker, the newest, and the one shown now stay (up to a hard cap), so a
   * run of unread replies can all come back one by one.
   */
  private trim(shown?: ReplyTurn) {
    const spare = (turn: ReplyTurn, index: number) => index > 0 && turn !== shown;
    while (this.turns.length > KEEP) {
      const pick = (test: (turn: ReplyTurn) => boolean) => {
        for (let index = this.turns.length - 1; index > 0; index -= 1) {
          if (spare(this.turns[index], index) && test(this.turns[index])) return index;
        }
        return -1;
      };
      let index = pick(turn => !!turn.read);
      if (index < 0) index = pick(turn => !turn.owed);
      if (index < 0) {
        if (this.turns.length <= KEEP * 4) return;
        index = pick(() => true);
        if (index < 0) return;
      }
      const [dropped] = this.turns.splice(index, 1);
      for (const id of dropped.runIds) this.links.delete(id);
    }
  }

  /** Ids of replies read here, kept longer than the turns so a late replay stays quiet. */
  private readIds = new Set<string>();

  private remember(turn: ReplyTurn) {
    if (!turn.read) return;
    for (const id of turn.runIds) {
      this.readIds.delete(id);
      this.readIds.add(id);
    }
    while (this.readIds.size > 128) this.readIds.delete(this.readIds.keys().next().value!);
  }

  private group(runId: string): string[] {
    return [...(this.links.get(runId) ?? [runId])];
  }

  private find(runId: string) {
    const ids = this.group(runId);
    return this.turns.find(turn => turn.runIds.some(id => ids.includes(id)));
  }

  // Client receipt can lag the next answer. Only compare gateway clocks.
  private afterLast(activity = 0) {
    // An untimed notice must not hide the last gateway time before it.
    const at = Math.max(activity, ...this.turns.map(completedAt));
    return at > 0 ? at + 1 : undefined;
  }

  private bound(runId: string) {
    for (const id of this.group(runId)) if (this.starts.has(id)) return this.starts.get(id);
  }

  read(runId: string) {
    const turn = this.find(runId);
    if (!turn) return;
    turn.read = true;
    this.remember(turn);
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
    // The run's own start is its bound, also for a turn that completed before the link: it replaces
    // a guess from the last reply before it.
    if (bound !== undefined) turn.earliestReplyAt = bound;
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
    this.remember(turn);
    return turn;
  }

  /**
   * A chat final or lifecycle end. Returns the turn and whether it was already known; the turn is
   * marked `read` when the operator has seen this reply. `shownRunId`: the run of the marker shown
   * now, which must stay known.
   */
  complete(runId: string, source: ReplySource, timing: ReplyTiming, shownRunId?: string) {
    let turn = this.find(runId);
    if (!turn && this.group(runId).some(id => this.readIds.has(id))) {
      // Read long ago and no longer cached: still read.
      return { turn: { runIds: this.group(runId), read: true } as ReplyTurn, repeated: true };
    }
    const repeated = !!turn;
    const started = this.bound(runId);
    if (turn && started !== undefined) turn.earliestReplyAt = started;
    if (!turn) {
      turn = { runIds: this.group(runId), earliestReplyAt: timing.startedAt ?? this.bound(runId) ?? this.afterLast() };
      this.turns = [turn, ...this.turns];
      this.trim(shownRunId ? this.find(shownRunId) : undefined);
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
  // Without words (a completion notice, or a reply surfaced again) only the id, the exact reply time
  // or a guarded window can find the row: never just any newer row.
  const bare = !marker.preview;
  const earliest = marker.replyAt ?? marker.earliestReplyAt ?? marker.received - 1500;
  const matchesId = (id?: string) => id && (id === marker.runId || marker.runIds?.includes(id));
  // An exact run id wins over any match by time and words.
  if (marker.runId) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.role !== 'assistant' || row.streaming || row.intermediate || row.isThinking || isBlankAssistantRow(row)) continue;
      if (matchesId(row.terminalRunId ?? row.liveFinal?.runId ?? row.reconciledRunId) || matchesId(row.reconciledRunId)) return i;
    }
  }
  let beforePrompt = false;
  let candidate = -1;
  let conflictingRun = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === 'user' && !row.isSystemNotification) beforePrompt = true;
    if (row.role !== 'assistant' || row.streaming || row.intermediate || row.isThinking || isBlankAssistantRow(row)) continue;
    const id = row.terminalRunId ?? row.liveFinal?.runId ?? row.reconciledRunId;
    const inWindow = row.timestamp.getTime() >= earliest && (marker.endedAt === undefined || row.timestamp.getTime() <= marker.endedAt);
    // A surfaced reply has a window only with both ends known; a first notice, after the latest prompt.
    const windowed = marker.surfaced ? marker.endedAt !== undefined && inWindow : !beforePrompt && inWindow;
    if (marker.runId && id) {
      if (matchesId(id) || matchesId(row.reconciledRunId)) return i;
      if (bare && windowed) conflictingRun = true;
      continue;
    }
    // An unnumbered answer before the latest prompt cannot satisfy a bare notice.
    if (bare) {
      if (marker.replyAt !== undefined
        && (row.timestamp.getTime() === marker.replyAt || row.reconciledFinal?.timestamp === marker.replyAt)) return i;
      // Prefer a numbered match. Time alone cannot disambiguate two runs.
      if (!row.delivered && windowed && candidate < 0) candidate = i;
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
    if (!row.delivered && row.timestamp.getTime() >= earliest
      && (!marker.preview || replyExcerpt(row.rawText) === marker.preview)) return i;
  }
  return conflictingRun ? -1 : candidate;
}
