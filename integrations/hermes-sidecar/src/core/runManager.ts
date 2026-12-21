/**
 * Runs: from `chat.send` to the frames Nerve sees, through a Hermes run and back.
 *
 * - One run at a time per session. A send while a run goes is queued (bounded), written to disk,
 *   and only then acknowledged as started; it starts when the run before it ends, as an OpenClaw
 *   gateway queues a follow-up.
 * - The run id Nerve sees is the send's idempotency key. The key is reserved in the send map
 *   before anything waits, so a second send with it answers `in_flight` while that run is queued
 *   or going and `ok` once it is over, and starts nothing. The key also goes to Hermes as
 *   `Idempotency-Key`, so a POST whose answer was lost can be sent again safely (Hermes replays the
 *   run it took, api_server_runs.py:805). A send that fails before its POST leaves nothing behind
 *   and can be sent again under the same key, unless it was acknowledged as queued: then it is kept
 *   as failed, with its error. A duplicate that comes while the first answer is still being
 *   prepared waits for it and gets the same outcome.
 * - Before a send is posted, the newest row id in its session is recorded as the send's floor
 *   (core/bindings.ts), so its prompt is never confused with an older turn.
 * - Runs belong to the sidecar, not to a connection: every ready connection gets their frames, a
 *   tab that drops and comes back sees the run in `chat.history` (`inFlightRun`) and its later
 *   frames, and two tabs see the same turn.
 * - The event stream is resumed from the last event seq after a drop (`Last-Event-ID`, which
 *   Hermes replays from a 1000-event backlog). When the stream cannot come back (Hermes sweeps a
 *   run's stream after 5 minutes without a reader, api_server.py:3775), the run's status is polled
 *   until it ends.
 * - However a run ends (completed, cancelled, failed, interrupted, the stream lost), the sidecar
 *   reads back what Hermes stored, binds those rows to the send, sends the lifecycle end and the
 *   terminal chat frame (whose words are the stored reply, so Hermes' canned answer to a stop
 *   shows at once), and then `sessions.changed` (phase `message`), which makes every Nerve tab on
 *   that session read history again: the live view converges on what a reload shows. A second
 *   read a moment later catches rows Hermes commits after its terminal event.
 * - Unsettled runs are in the run registry with their last event seq and frame seq: a restarted
 *   sidecar replays each stream from Hermes' backlog to rebuild what it had streamed (text, tool
 *   calls, frame numbering) without sending those frames again, then goes on; it posts sends that
 *   were queued, and posts again a send whose POST it never heard back from.
 */
import type { HermesClient } from '../hermes/client.js';
import { HermesError } from '../hermes/http.js';
import { hermesIdempotencyKey, type RunEventStream } from '../hermes/runs.js';
import { TERMINAL_RUN_EVENTS, TERMINAL_RUN_STATUSES, type HermesRunEvent, type HermesRunStatus } from '../hermes/types.js';
import type { Logger } from '../log.js';
import { RunTranslator, type InFlightSnapshot, type OutboundEvent, type TerminalInfo } from '../mapping/events.js';
import { textOf } from '../mapping/transcript.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import type { Connection } from '../protocol/connection.js';
import type { ConnectionHub } from '../protocol/hub.js';
import { scopeAllows } from '../protocol/scopes.js';
import { methodScope } from '../manifest.js';
import { SETTLED_SEND_STATUSES, type PostedRun, type SendRecord, type SendStatus, type SessionMapEntry, type SidecarState } from '../state/store.js';
import { digestText, recordRunRows } from './bindings.js';
import { isSessionGone, type SessionDirectory } from './sessionDirectory.js';

export interface RunTiming {
  /** Waits before each reconnect of a dropped event stream; after the last, the status is polled. */
  reconnectDelaysMs: number[];
  statusPollMs: number;
  /** How long status polls may keep failing before the run is given up as lost. */
  statusGiveUpMs: number;
  postRunReadTimeoutMs: number;
  /** When the second read after a run ends. */
  settleCheckMs: number;
  idleTimeoutMs: number;
  maxQueuedPerSession: number;
  maxPromptChars: number;
  /** How long startup waits for resumed runs to rebuild their state from Hermes' replay. */
  resumeReplayMs: number;
}

export const DEFAULT_TIMING: RunTiming = {
  reconnectDelaysMs: [250, 1_000, 2_000, 4_000],
  statusPollMs: 2_000,
  statusGiveUpMs: 120_000,
  postRunReadTimeoutMs: 5_000,
  settleCheckMs: 1_500,
  idleTimeoutMs: 45_000,
  maxQueuedPerSession: 8,
  maxPromptChars: 1_000_000,
  resumeReplayMs: 3_000,
};

export interface RunRef {
  runId: string;
  sessionKey: string;
  hermesRunId: string;
  /**
   * The send's reservation order (`SendRecord.createdAt`), set on every ref the run manager hands
   * out: a listener can order a run's end against other sends without the send record, which the
   * send map may prune once the run has ended.
   */
  createdAt?: number;
}

/**
 * A listener for raw Hermes run events: how approvals and questions see a run.
 * After a restart, a resumed run's earlier events are delivered again with `replayed: true`, so a
 * listener can rebuild what it held (a pending approval, say).
 *
 * Every run `activeRuns()` lists ends with exactly one end-of-run event for listeners
 * (`run.completed`, `run.failed` with its `error`, `run.cancelled` or `run.interrupted`), whatever
 * ended it: Hermes' own when it came on the stream; otherwise one the sidecar makes from the outcome
 * it learned (the run's status after its stream was swept, a run Hermes no longer knows, a run that
 * ended across a restart), with `synthesized: true` and no `seq`. When a previous process already
 * told its listeners the run ended, the end comes again with `replayed: true`. A send acknowledged
 * as queued that fails before Hermes took it ends with a synthesized `run.failed` too; Hermes never
 * had it, so its `RunRef.hermesRunId` is ''. When its POST got no answer, that end is marked
 * `resendable` (see RunEventInfo). One dropped from its queue by `abort` ends with a synthesized
 * `run.cancelled`, with `hermesRunId` '' too.
 */
export type RunEventListener = (run: RunRef, event: HermesRunEvent, info: RunEventInfo) => void;

export interface RunEventInfo {
  /** The event was handled before a restart and comes again so a listener can rebuild its state. */
  replayed: boolean;
  /** The sidecar made this end-of-run event: Hermes' own did not come on the stream. */
  synthesized?: boolean;
  /**
   * The end of a send acknowledged as queued whose POST got no answer (kept as `lost`): Hermes may
   * have the run, and the client may send it again under the same key. That resend posts the first
   * request again (Hermes replays it) and is a run of its own: the same `runId`, a later
   * `RunRef.createdAt`, and its own end. After the conversation was reset, the resend is refused
   * and this end is the last; a resend queued before the reset and refused when its turn came ends
   * without this mark. Absent on every other end, which is final for its send.
   */
  resendable?: boolean;
}


/**
 * The model a session's runs use. `/v1/runs` ignores a session's stored model lock, so the model
 * goes in every run body. The model picker supplies it with `RunManager.setRunOptions`
 * from its group's `attach`; until then runs use Hermes' configured model. The source is asked at a
 * send's first POST, with the send on record as `posting`; a resend of a send whose answer was lost
 * repeats what it gave then (`SendRecord.posted`), as Hermes replays a key only for the same body.
 */
export interface RunOptions {
  model?: string;
  provider?: string;
  /** Hermes `model_options` for the run (the reasoning effort). */
  modelOptions?: Record<string, unknown>;
}

export type RunOptionsSource = (sessionKey: string) => RunOptions | null;

export interface SendAck {
  runId: string;
  status: 'started' | 'in_flight' | 'ok';
}

export interface RunManagerDeps {
  hermes: HermesClient;
  state: SidecarState;
  hub: ConnectionHub;
  directory: SessionDirectory;
  agentId: string;
  log: Logger;
  scrub: (text: string) => string;
  timing?: Partial<RunTiming>;
}

interface LiveRun {
  runId: string;
  sessionKey: string;
  sessionId: string | null;
  hermesRunId: string | null;
  translator: RunTranslator;
  stream: RunEventStream | null;
  lastSeq: number;
  abortRequested: boolean;
  /** Events up to this Hermes seq were streamed before a restart: replay them silently; -1 for none. */
  replayUntil: number;
  /** The frame seq reached before a restart: frames after the replay go on above it. */
  frameSeqFloor: number;
  /**
   * Resolves once the replay stopped holding up startup: it reached what was streamed before, or
   * its stream ended or broke first (at once for a run that is not resumed).
   */
  replayed: Promise<void>;
  finishReplay: () => void;
  /** Resolves once the run holds again what it streamed before the restart (`markRestored`). */
  restoredDone: Promise<void>;
  /** The replay reached what was streamed before, or the run no longer goes: `snapshot` is whole. */
  restored: boolean;
  markRestored: () => void;
  /** Hermes truncated the replay after a restart: the text streamed before is gone (`snapshot` is withheld). */
  replayGap: boolean;
  /** Claimed from the run registry at a restart (its replay may hold text streamed before it). */
  resumed: boolean;
  /** The send's reservation order (`SendRecord.createdAt`), carried on its RunRefs. */
  createdAt: number;
  /** Run listeners in this process were told the run ended. */
  endSeen: boolean;
  /** A previous process told its listeners the run ended (RunRecord.endNotified). */
  endNotifiedBefore: boolean;
}

interface QueuedSend {
  key: string;
  text: string;
}

/** Why a send stops before its POST when its reservation was undone while it waited (see `post`). */
const WITHDRAWN = 'the send was withdrawn';

function isWithdrawn(err: unknown): boolean {
  return err instanceof MethodError && err.message === WITHDRAWN;
}

/**
 * A send under a key whose first send went to another conversation: the key moved since (a reset)
 * and the message belongs to the old one. Nerve shows this text, and the operator sends the message
 * again as a new one.
 */
/**
 * Whether a key's conversation now is the one a send was posted to: the same lineage. Compaction
 * with rotation (`in_place: false`, which can rotate twice in one turn) gives the session new ids
 * under the same root; only a reset binds the key to another root. A send from before lineage roots
 * were kept on sends falls back to its session id, the current one or the root.
 */
function sameConversation(now: SessionMapEntry, sent: { sessionId?: string | null; lineageRootId?: string | null }): boolean {
  if (sent.lineageRootId && now.lineageRootId) return sent.lineageRootId === now.lineageRootId;
  return now.sessionId === sent.sessionId || now.lineageRootId === sent.sessionId;
}

/** Refusals of a resend because the conversation was reset since: final, never another unanswered POST. */
const resetRefusals = new WeakSet<object>();

function resetSinceSent(): MethodError {
  const err = invalidRequest('this message was first sent before this conversation was reset; send it again as a new message');
  resetRefusals.add(err);
  return err;
}

/** A resend under the key of a send whose POST got no answer, with other words: Hermes must never get them under that key. */
function otherMessage(): MethodError {
  return invalidRequest('this key was first sent with another message; send this one under a new key');
}

/** An independent copy of what the run-options source gave: kept on disk and posted as it was then. */
function snapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class RunManager {
  private readonly deps: RunManagerDeps;
  private readonly timing: RunTiming;
  /** sessionKey → the run going in it (posted or being posted). */
  private readonly active = new Map<string, LiveRun>();
  private readonly queues = new Map<string, QueuedSend[]>();
  private readonly pumps = new Set<Promise<void>>();
  /** Sends being prepared and posted (`post`): close waits for them as for the pumps. */
  private readonly posts = new Set<Promise<unknown>>();
  /**
   * The answer still being prepared for a reserved send (until it is on disk, or posted): a
   * duplicate waits for it and shares its outcome, and the queue does not take the send before.
   */
  private readonly acking = new Map<string, { createdAt: number; done: Promise<void> }>();
  /**
   * Reservations (`createdAt`) of queued sends `fail` kept as failed, until the queue has told the
   * listeners: the send map may prune the record first. Each is removed as soon as it is read.
   */
  private readonly keptFailed = new Map<number, { resendable: boolean }>();
  /** Runs being posted now: they hold a place in the run registry until Hermes answers. */
  private admitting = 0;
  /** Sessions whose queue head waits for its own first write before the queue takes it. */
  private readonly waitingOnWrite = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly sleepers = new Set<() => void>();
  private readonly listeners = new Set<RunEventListener>();
  private runOptions: RunOptionsSource = () => null;
  private closing = false;

  constructor(deps: RunManagerDeps) {
    this.deps = deps;
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
  }

  // ─── Queries ────────────────────────────────────────────────────────────────

  /** A run is going or waiting in this session. */
  isBusy(sessionKey: string): boolean {
    return this.active.has(sessionKey) || (this.queues.get(sessionKey)?.length ?? 0) > 0;
  }

  /** The runs Hermes holds now (posted, not settled), one per session at most. */
  activeRuns(): RunRef[] {
    const out: RunRef[] = [];
    for (const live of this.active.values()) {
      if (live.hermesRunId) out.push({ runId: live.runId, sessionKey: live.sessionKey, hermesRunId: live.hermesRunId, createdAt: live.createdAt });
    }
    return out;
  }

  /** The run going in a session, as chat.history reports it; null when none has been posted. */
  snapshot(sessionKey: string, maxChars?: number): InFlightSnapshot | null {
    const live = this.active.get(sessionKey);
    // A run whose replay Hermes truncated after a restart cannot be rebuilt: what it streamed before
    // is gone, so no snapshot is served (the run is still reported as going; its last frame carries
    // the reply Hermes stored)
    return live && live.hermesRunId && !live.replayGap ? live.translator.snapshot(maxChars) : null;
  }

  /**
   * Whether the run going in a session has been rebuilt from Hermes' replay after a restart, so
   * `snapshot` holds what was streamed before. Resolves true at once when it has (or no run goes),
   * else when its replay finishes, and false when that takes longer than `resumeReplayMs`.
   */
  async restored(sessionKey: string): Promise<boolean> {
    const live = this.active.get(sessionKey);
    if (!live || live.restored) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      live.restoredDone.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), this.timing.resumeReplayMs); }),
    ]);
    if (timer) clearTimeout(timer);
    return done;
  }

  /** Where each run's model comes from (see RunOptions). */
  setRunOptions(source: RunOptionsSource): void {
    this.runOptions = source;
  }

  /** Subscribe to raw Hermes events of every run; returns the unsubscribe. */
  onEvent(listener: RunEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ─── Send ──────────────────────────────────────────────────────────────────

  /**
   * Take a send. Resolves with the ack and, when a run was posted now, `begin`, which starts
   * streaming it and must be called once the ack has gone out.
   */
  async send(input: { sessionKey: string; text: string; idempotencyKey: string }): Promise<{ ack: SendAck; begin: (() => void) | null }> {
    const { sessionKey, text, idempotencyKey: key } = input;
    if (this.closing) throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar is shutting down', { retryable: true });
    if (text.length > this.timing.maxPromptChars) throw invalidRequest(`message is longer than ${this.timing.maxPromptChars} characters`);
    const existing = this.deps.state.send(key);
    // A send pruned from the map since: answered as it would have been, settled, and not posted
    // again (Hermes would refuse or replay the reused key within its idempotency window)
    const retired = existing ? null : this.deps.state.retiredSend(key);
    if (retired) {
      if (retired.sessionKey !== sessionKey) throw resetSinceSent();
      if (!retired.unanswered) return { ack: { runId: key, status: 'ok' }, begin: null };
      if (retired.textDigest && retired.textDigest !== digestText(text)) throw otherMessage();
      // Its POST got no answer, so Hermes may never have had it: it is sent again, to the
      // conversation it was posted to, never to one the key moved to since
      const now = this.deps.state.session(sessionKey);
      if (now?.sessionId && retired.sessionId && !sameConversation(now, retired)) throw resetSinceSent();
    }
    const prior: Pick<SendRecord, 'floorRowId' | 'lineageRootId' | 'posted'> | null = existing ?? (retired?.unanswered ? retired : null);
    if (existing) {
      if (existing.sessionKey !== sessionKey) throw resetSinceSent();
      const unanswered = existing.status === 'lost' && existing.hermesRunId === null && existing.pendingText !== null;
      if (unanswered) {
        // Hermes may hold its first words under this key, or never got them: either way it gets those or nothing
        if (existing.textDigest !== digestText(text)) throw otherMessage();
        // Sent again after a reset: refused now, not acknowledged and queued to be refused later
        this.repostTarget(existing);
      }
      if (!unanswered) {
        // Still being saved or posted for the first caller: answer only once that is done, and with
        // its refusal when it fails (the reservation is undone then)
        const pending = this.acking.get(key);
        if (pending && pending.createdAt === existing.createdAt) await pending.done;
        const now = this.deps.state.send(key) ?? existing;
        return { ack: { runId: key, status: SETTLED_SEND_STATUSES.has(now.status) ? 'ok' : 'in_flight' }, begin: null };
      }
    }
    if (!this.deps.directory.keys.owns(sessionKey)) {
      throw invalidRequest(`session ${sessionKey.slice(0, 80)} does not belong to agent ${this.deps.agentId}`);
    }
    const busy = this.isBusy(sessionKey);
    const queue = this.queues.get(sessionKey) ?? [];
    if (busy && queue.length >= this.timing.maxQueuedPerSession) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'too many messages are waiting in this session; wait for the run to finish or stop it', { retryable: true });
    }
    const record: SendRecord = {
      key,
      sessionKey,
      sessionId: null,
      hermesRunId: null,
      textDigest: digestText(text),
      pendingText: text,
      status: 'queued',
      // Unique and never going back, across restarts too: a reservation is told apart from a later one for the same key
      createdAt: this.deps.state.nextCreatedAt(),
      endedAt: null,
      userRowId: null,
      lastRowId: null,
      terminalRowId: null,
      // A send POSTed before (its answer lost) keeps its floor, conversation and first request,
      // whether its record is still here or was pruned: Hermes may already hold its prompt, and
      // replays it only for the same request
      floorRowId: prior?.floorRowId ?? null,
      postAttempted: existing ? existing.postAttempted === true : prior !== null,
      ...(prior?.lineageRootId !== undefined ? { lineageRootId: prior.lineageRootId } : {}),
      ...(prior?.posted ? { posted: prior.posted } : {}),
    };
    // The key is reserved before anything waits: a duplicate from now on finds it, and waits for this answer
    this.deps.state.putSend(record);
    let settle: (err?: unknown) => void = () => {};
    const done = new Promise<void>((resolve, reject) => { settle = (err) => (err === undefined ? resolve() : reject(err)); });
    done.catch(() => {});
    this.acking.set(key, { createdAt: record.createdAt, done });
    try {
      const answer = await this.reserved(record, existing, text, busy, queue);
      settle();
      return answer;
    } catch (err) {
      // The reservation was undone (or kept as lost): on disk before the caller hears it was refused.
      // A debounced write may have put it there as `queued` while it waited, and a restart posts those.
      // While closing, the last state write does it.
      if (!this.closing) {
        await this.deps.state.flush().catch((writeErr: unknown) => this.deps.log.error('could not write a refused send\'s undo', { runId: key, error: writeErr }));
      }
      settle(err ?? new Error('send failed'));
      throw err;
    } finally {
      if (this.acking.get(key)?.done === done) this.acking.delete(key);
    }
  }

  /** The rest of `send`, once the key is reserved: queue it on disk, or post it. */
  private async reserved(record: SendRecord, existing: SendRecord | null, text: string, busy: boolean, queue: QueuedSend[]): Promise<{ ack: SendAck; begin: (() => void) | null }> {
    const { key, sessionKey } = record;
    if (busy) {
      queue.push({ key, text });
      this.queues.set(sessionKey, queue);
      try {
        // On disk before it is acknowledged: a crash after the ack must not lose it
        await this.deps.state.flush();
      } catch (err) {
        this.unqueue(sessionKey, key);
        this.restore(record, existing);
        this.deps.log.error('could not write a queued send', { runId: key, error: err });
        throw new MethodError(ErrorCodes.UNAVAILABLE, 'the message could not be saved; try again', { retryable: true });
      }
      this.deps.log.info('send queued behind the active run', { sessionKey, runId: key, position: queue.length });
      return { ack: { runId: key, status: 'started' }, begin: null };
    }
    const live = this.claim(record);
    let started: boolean;
    try {
      started = await this.track(this.post(live, record, text, false));
    } catch (err) {
      this.release(live);
      this.drainSoon(sessionKey);
      throw err;
    }
    if (!started) {
      this.release(live);
      this.drainSoon(sessionKey);
      return {
        ack: { runId: key, status: 'started' },
        begin: () => {
          this.emit(live.translator.finish({ kind: 'cancelled', status: 'cancelled' }, null));
          this.notifyNeverPosted(record, { event: 'run.cancelled' }, false);
        },
      };
    }
    return { ack: { runId: key, status: 'started' }, begin: () => this.startPump(live) };
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.posts.add(work);
    work.then(() => this.posts.delete(work), () => this.posts.delete(work));
    return work;
  }

  /** Whether the send map still holds this reservation (not a later one for the same key). */
  private holds(record: SendRecord): boolean {
    return this.deps.state.send(record.key)?.createdAt === record.createdAt;
  }

  /** Undo a reservation: back to the send it replaced, or gone. */
  private restore(record: SendRecord, previous: SendRecord | null): void {
    if (!this.holds(record)) return;
    if (previous) this.deps.state.putSend(previous);
    else this.deps.state.deleteSend(record.key);
  }

  /**
   * A send acknowledged as queued that failed before Hermes took it: kept as `failed`, with its error.
   * The outcome is noted by the send's reservation, for the queue to tell listeners: the send map
   * may prune the record at once.
   */
  private fail(record: SendRecord, err: unknown): void {
    if (!this.holds(record)) return;
    const current = this.deps.state.send(record.key) ?? record;
    this.deps.state.putSend({ ...current, status: 'failed', endedAt: Date.now(), pendingText: null, error: failureText(err, this.deps.scrub) });
    // Noted by the send's reservation, whatever was thrown: the queue tells listeners from this
    this.keptFailed.set(record.createdAt, { resendable: false });
  }

  private unqueue(sessionKey: string, key: string): void {
    const queue = (this.queues.get(sessionKey) ?? []).filter((q) => q.key !== key);
    if (queue.length > 0) this.queues.set(sessionKey, queue);
    else this.queues.delete(sessionKey);
  }

  private claim(record: SendRecord, init: { hermesRunId?: string; replayUntil?: number; frameSeq?: number; startedAt?: number; endNotified?: boolean; resumed?: boolean } = {}): LiveRun {
    let resolveReplay = () => {};
    const replayed = new Promise<void>((resolve) => { resolveReplay = resolve; });
    let resolveRestored = () => {};
    const restoredDone = new Promise<void>((resolve) => { resolveRestored = resolve; });
    const replayUntil = init.replayUntil ?? -1;
    const live: LiveRun = {
      runId: record.key,
      sessionKey: record.sessionKey,
      sessionId: record.sessionId,
      hermesRunId: init.hermesRunId ?? null,
      translator: new RunTranslator({
        runId: record.key,
        sessionKey: record.sessionKey,
        agentId: this.deps.agentId,
        startedAt: init.startedAt,
        scrub: this.deps.scrub,
      }),
      stream: null,
      lastSeq: -1,
      abortRequested: false,
      replayUntil,
      frameSeqFloor: init.frameSeq ?? 0,
      replayed,
      finishReplay: () => resolveReplay(),
      restoredDone,
      restored: false,
      replayGap: false,
      resumed: init.resumed === true,
      createdAt: record.createdAt,
      markRestored: () => {
        live.restored = true;
        resolveRestored();
        resolveReplay();
      },
      endSeen: false,
      endNotifiedBefore: init.endNotified === true,
    };
    if (replayUntil < 0) live.markRestored();
    this.active.set(record.sessionKey, live);
    return live;
  }

  private release(live: LiveRun): void {
    // A run that no longer goes has no snapshot to wait for
    live.markRestored();
    if (this.active.get(live.sessionKey) === live) this.active.delete(live.sessionKey);
  }

  /** Every run Hermes holds keeps its record, for a restart to find it: a full registry takes no more. */
  private refuseWhenRegistryFull(): void {
    if (!this.deps.state.hasRoomForRun(this.admitting)) {
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'too many runs are going; send it again when one has ended', { retryable: true });
    }
  }

  private stopIfClosing(): void {
    if (this.closing) throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar is shutting down; send it again', { retryable: true });
  }

  /**
   * Where a send posted before (its answer lost) goes again: the conversation it was posted to, as
   * the key maps it now (compaction may have rotated the id). Null when that is not known (a send
   * written before its first request was kept): it goes where the key maps now. A key whose
   * conversation was deleted or reset since (a tombstone, or another lineage) refuses it: Hermes may
   * hold it in the old one, and a new conversation must not get it.
   */
  private repostTarget(record: SendRecord): { sessionId: string; lineageRootId: string | null } | null {
    if (!record.posted) return null;
    const now = this.deps.state.session(record.sessionKey);
    if (!now) return { sessionId: record.posted.sessionId, lineageRootId: record.lineageRootId ?? null };
    if (!now.sessionId || !sameConversation(now, { sessionId: record.posted.sessionId, lineageRootId: record.lineageRootId })) throw resetSinceSent();
    return { sessionId: now.sessionId, lineageRootId: now.lineageRootId ?? null };
  }

  /** The newest row id in a Hermes session now (0 for an empty one): the floor of a send about to be posted. */
  private async readFloor(sessionId: string): Promise<number> {
    const page = await this.deps.hermes.sessions.messages(sessionId, { limit: 1 });
    return page.rows.reduce((max, row) => Math.max(max, row.id), 0);
  }

  /**
   * Create the Hermes session if needed, record the send's floor, and post the run. The send is
   * on disk before the POST. A main conversation whose Hermes session was deleted starts over in a
   * new one; another session that is gone fails the send with NOT_FOUND.
   *
   * On failure the send is cleaned up so the key can be sent again: removed when Hermes cannot
   * hold it, kept as `lost` (with its prompt) when a POST may have reached Hermes.
   *
   * Once the manager is closing nothing is written or posted: an acknowledged send (`acked`, one
   * taken off a queue) stays on disk as it is and the next start posts it; a send whose caller has
   * no answer yet is undone, and the caller is told to send it again.
   */
  private async post(live: LiveRun, record: SendRecord, text: string, acked: boolean): Promise<boolean> {
    const postedBefore = record.postAttempted === true;
    let floor = record.floorRowId ?? null;
    let posting: SendRecord = record;
    let accepted: Awaited<ReturnType<RunManagerDeps['hermes']['runs']['start']>> | null = null;
    for (let attempt = 0; accepted === null; attempt++) {
      let posted = false;
      let admitted = false;
      try {
        // A send posted before goes to the conversation it was posted to, never to a new one, and
        // with its first request: Hermes replays the key only for the same body
        const again = postedBefore ? this.repostTarget(record) : null;
        const session = again ?? await this.deps.directory.ensureForSend(record.sessionKey);
        this.stopIfClosing();
        live.sessionId = session.sessionId;
        if (!postedBefore && live.abortRequested) {
          this.deps.state.putSend({ ...record, sessionId: session.sessionId, lineageRootId: session.lineageRootId, status: 'cancelled', endedAt: Date.now(), pendingText: null });
          void this.deps.state.flush().catch((err) => this.deps.log.error('state write failed', { error: err }));
          return false;
        }
        if (floor === null) floor = await this.readFloor(session.sessionId);
        this.stopIfClosing();
        if (!postedBefore && live.abortRequested) {
          this.deps.state.putSend({ ...record, sessionId: session.sessionId, lineageRootId: session.lineageRootId, status: 'cancelled', endedAt: Date.now(), pendingText: null });
          void this.deps.state.flush().catch((err) => this.deps.log.error('state write failed', { error: err }));
          return false;
        }
        posting = { ...record, sessionId: session.sessionId, lineageRootId: session.lineageRootId, status: 'posting', pendingText: text, floorRowId: floor, postAttempted: true };
        if (!this.holds(record)) throw new MethodError(ErrorCodes.UNAVAILABLE, WITHDRAWN, { retryable: true });
        // The place in the run registry is taken before the send is written as being posted, and
        // becomes the run's record when Hermes takes it (synchronously after the answer): two POSTs
        // out at once cannot both take the last place, and a refused send never reaches the state
        // file as `posting`, for a restart to post
        this.refuseWhenRegistryFull();
        this.admitting += 1;
        admitted = true;
        this.deps.state.putSend(posting);
        // Record the send as posting before asking for options: the sessions group uses that
        // record to find the send's effort. Save the options before posting so a retry repeats them.
        // A copy, taken once: the source may change the object it gave, and the request on disk and the one posted must be the same
        const request: PostedRun = posting.posted ?? snapshot({ sessionId: session.sessionId, ...(this.runOptions(record.sessionKey) ?? {}) });
        posting = { ...posting, posted: request };
        this.deps.state.putSend(posting);
        try {
          await this.deps.state.flush();
        } catch (err) {
          // As for a queued send that cannot be written: the caller may send it again
          this.deps.log.error('could not write a send before its POST', { runId: record.key, error: err });
          throw new MethodError(ErrorCodes.UNAVAILABLE, 'the message could not be saved; try again', { retryable: true });
        }
        this.stopIfClosing();
        // A queued send can be taken off the queue while its own first write is still out; when that
        // write fails, its caller is told it was not taken and the reservation is undone. Never post it then.
        if (!this.holds(record)) throw new MethodError(ErrorCodes.UNAVAILABLE, WITHDRAWN, { retryable: true });
        if (!postedBefore && live.abortRequested) {
          this.deps.state.putSend({ ...posting, status: 'cancelled', endedAt: Date.now(), pendingText: null });
          void this.deps.state.flush().catch((err) => this.deps.log.error('state write failed', { error: err }));
          return false;
        }
        // The key was mapped to another conversation while this waited (a group reset it, say): post
        // there instead, with that session's floor. A send posted before stays where Hermes may hold it.
        const now = this.deps.state.session(record.sessionKey);
        const moved = now?.sessionId && now.sessionId !== session.sessionId && now.lineageRootId !== session.lineageRootId;
        if (moved && !postedBefore) {
          // A key that keeps moving: never post to a session it has left
          if (attempt >= 3) throw new MethodError(ErrorCodes.UNAVAILABLE, 'the conversation kept moving to another Hermes session; send it again', { retryable: true });
          floor = null;
          continue;
        }
        posted = true;
        accepted = await this.deps.hermes.runs.start({
          input: text,
          sessionId: request.sessionId,
          idempotencyKey: hermesIdempotencyKey(record.key, digestText),
          ...(request.model ? { model: request.model } : {}),
          ...(request.provider ? { provider: request.provider } : {}),
          ...(request.modelOptions ? { modelOptions: request.modelOptions } : {}),
        });
      } catch (err) {
        if (this.closing && !posted) {
          if (!acked && !postedBefore) this.restore(record, null);
          throw err;
        }
        if (isSessionGone(err)) {
          if (live.sessionId && this.deps.directory.forget(record.sessionKey, live.sessionId)) {
            this.deps.directory.rememberGone(record.sessionKey, live.sessionId);
          }
          // Main starts over in a new conversation, unless this send was posted to the one that is gone
          if (attempt === 0 && !postedBefore && this.deps.directory.keys.isMain(record.sessionKey)) {
            floor = null;
            continue;
          }
          const gone = new MethodError(ErrorCodes.NOT_FOUND, 'this Hermes session was deleted');
          if (acked) this.fail(record, gone);
          else this.restore(record, null);
          throw gone;
        }
        const unanswered = posted && err instanceof HermesError && (err.kind === 'network' || err.kind === 'timeout');
        if ((unanswered || postedBefore) && this.holds(record)) {
          // Hermes may hold it: keep the prompt, so a resend under the same key replays it
          this.deps.state.putSend({ ...posting, status: 'lost', endedAt: Date.now() });
          // Its caller was told it started: listeners hear it ended, as one a resend may post again,
          // unless the conversation was reset since (a resend is refused then)
          if (acked) this.keptFailed.set(record.createdAt, { resendable: !resetRefusals.has(err as object) });
        } else if (acked) {
          // Its caller was told it started: keep it, as a run that failed, with what went wrong
          this.fail(record, err);
        } else {
          this.restore(record, null);
        }
        throw err;
      } finally {
        if (admitted) this.admitting -= 1;
      }
    }
    live.hermesRunId = accepted.runId;
    this.deps.state.putSend({ ...posting, hermesRunId: accepted.runId, status: 'running', pendingText: null });
    this.deps.state.putRun({
      runId: record.key,
      hermesRunId: accepted.runId,
      sessionKey: record.sessionKey,
      lastSeq: -1,
      frameSeq: 0,
      startedAt: live.translator.startedAt,
    });
    void this.deps.state.flush().catch((err) => this.deps.log.error('state write failed', { error: err }));
    this.deps.directory.invalidate();
    this.deps.log.info('run started', { sessionKey: record.sessionKey, runId: record.key, hermesRunId: accepted.runId, replayed: accepted.replayed });
    if (live.abortRequested) {
      void this.stopHermes(live).catch((err) => {
        this.deps.log.warn('could not stop Hermes run after deferred abort', { runId: record.key, hermesRunId: accepted.runId, error: err });
      });
    }
    return true;
  }

  // ─── Abort ─────────────────────────────────────────────────────────────────

  /**
   * Stop the run going in a session (or the run `runId` names) and drop what is queued (or the
   * queued send `runId` names). A queued send that is dropped ends with an `aborted` frame.
   */
  async abort(input: { sessionKey: string; runId?: string }): Promise<{ ok: true; aborted: boolean; runIds: string[] }> {
    const { sessionKey, runId } = input;
    const runIds: string[] = [];
    const queue = this.queues.get(sessionKey) ?? [];
    const dropped = runId ? queue.filter((q) => q.key === runId) : [...queue];
    if (dropped.length > 0) {
      this.queues.set(sessionKey, queue.filter((q) => !dropped.includes(q)));
      for (const q of dropped) {
        const record = this.deps.state.send(q.key);
        if (record) this.deps.state.putSend({ ...record, status: 'cancelled', endedAt: Date.now(), pendingText: null });
        const translator = new RunTranslator({ runId: q.key, sessionKey, agentId: this.deps.agentId, scrub: this.deps.scrub });
        this.emit(translator.finish({ kind: 'cancelled', status: 'cancelled' }, null));
        // Its caller was told it started: listeners hear it ended, in its own place in the order, so
        // the run before it cannot stand for it
        if (record) this.notifyNeverPosted(record, { event: 'run.cancelled' }, false);
        runIds.push(q.key);
      }
    }
    const live = this.active.get(sessionKey);
    if (live && (!runId || runId === live.runId)) {
      live.abortRequested = true;
      runIds.push(live.runId);
      if (live.hermesRunId) await this.stopHermes(live);
    }
    return { ok: true, aborted: runIds.length > 0, runIds };
  }

  private async stopHermes(live: LiveRun): Promise<void> {
    if (!live.hermesRunId) return;
    try {
      await this.deps.hermes.runs.stop(live.hermesRunId);
      this.deps.log.info('stop requested', { runId: live.runId, hermesRunId: live.hermesRunId });
    } catch (err) {
      // Not active any more (409) or gone (404): its stream ends it
      if (err instanceof HermesError && (err.status === 409 || err.status === 404)) return;
      throw err;
    }
  }

  // ─── The stream ────────────────────────────────────────────────────────────

  private startPump(live: LiveRun): void {
    const pump = this.pump(live).catch((err) => {
      this.deps.log.error('run pump failed', { runId: live.runId, error: err });
    });
    this.pumps.add(pump);
    void pump.finally(() => this.pumps.delete(pump));
  }

  /**
   * A run's frames (`chat`, `agent`) and its `sessions.changed` nudge carry the conversation: only a
   * connection with the scope to read a chat gets them, as the groups filter their own events.
   */
  private readonly mayRead = (conn: Connection): boolean => scopeAllows(conn.scopes, methodScope('chat.history') ?? 'operator.read');

  private emit(frames: readonly OutboundEvent[]): void {
    for (const frame of frames) this.deps.hub.broadcast(frame.event, frame.payload, this.mayRead);
  }

  private notify(live: LiveRun, event: HermesRunEvent, replayed: boolean, synthesized = false): void {
    if (!live.hermesRunId) return;
    const ref: RunRef = { runId: live.runId, sessionKey: live.sessionKey, hermesRunId: live.hermesRunId, createdAt: live.createdAt };
    const end = TERMINAL_RUN_EVENTS.has(event.event);
    // An end a previous process already told its listeners about comes again as a replay
    const info: RunEventInfo = { replayed: replayed || (end && live.endNotifiedBefore), ...(synthesized ? { synthesized: true } : {}) };
    for (const listener of this.listeners) {
      try {
        listener(ref, event, info);
      } catch (err) {
        this.deps.log.error('run event listener failed', { error: err });
      }
    }
    if (end && !live.endSeen) {
      live.endSeen = true;
      // Written at once: a process that stops before settling tells the next one it was said
      const run = this.deps.state.run(live.runId);
      if (run && !run.endNotified) {
        this.deps.state.putRun({ ...run, endNotified: true });
        void this.deps.state.flush().catch((err) => this.deps.log.error('state write failed', { error: err }));
      }
    }
  }

  /**
   * The end of a send acknowledged as queued that failed before Hermes took it, or whose POST got no
   * answer (`resendable`): a synthesized `run.failed` with its error; or that `abort` dropped from its
   * queue: a synthesized `run.cancelled`. Hermes never had it, or the sidecar never learned its run,
   * so its `hermesRunId` is ''.
   */
  private notifyNeverPosted(record: SendRecord, end: { event: 'run.failed'; error: string } | { event: 'run.cancelled' }, resendable: boolean): void {
    const ref: RunRef = { runId: record.key, sessionKey: record.sessionKey, hermesRunId: '', createdAt: record.createdAt };
    const event: HermesRunEvent = { run_id: '', timestamp: Date.now() / 1000, ...end };
    for (const listener of this.listeners) {
      try {
        listener(ref, event, { replayed: false, synthesized: true, ...(resendable ? { resendable: true } : {}) });
      } catch (err) {
        this.deps.log.error('run event listener failed', { error: err });
      }
    }
  }

  /** The end-of-run event for listeners when Hermes' own did not come on the stream (see RunEventListener). */
  private notifyEnd(live: LiveRun, terminal: TerminalInfo): void {
    if (live.endSeen || !live.hermesRunId) return;
    const base = { run_id: live.hermesRunId, timestamp: Date.now() / 1000 };
    let event: HermesRunEvent;
    if (terminal.kind === 'completed') event = { event: 'run.completed', ...base, ...(terminal.output !== undefined ? { output: terminal.output } : {}) };
    else if (terminal.kind === 'cancelled') event = { event: terminal.status === 'interrupted' ? 'run.interrupted' : 'run.cancelled', ...base, ...(terminal.error ? { error: terminal.error } : {}) };
    else event = { event: 'run.failed', ...base, error: terminal.error ?? 'Hermes run failed' };
    this.notify(live, event, false, true);
  }

  private async pump(live: LiveRun): Promise<void> {
    try {
      await this.stream(live);
    } finally {
      live.finishReplay();
    }
  }

  private async stream(live: LiveRun): Promise<void> {
    const hermesRunId = live.hermesRunId;
    if (!hermesRunId) return;
    // A resumed run sent its start frames before the restart: rebuild them, do not send them again
    const startFrames = live.translator.start();
    if (live.replayUntil < 0) this.emit(startFrames);
    const delays = this.timing.reconnectDelaysMs;
    let terminal: TerminalInfo | null = null;
    let failures = 0;
    while (!terminal && !this.closing) {
      let stream: RunEventStream;
      try {
        stream = await this.deps.hermes.runs.events(hermesRunId, { lastSeq: live.lastSeq, idleTimeoutMs: this.timing.idleTimeoutMs });
      } catch (err) {
        if (this.closing) return;
        live.finishReplay();
        if (err instanceof HermesError && err.status === 404) {
          terminal = await this.pollStatus(live);
          break;
        }
        failures += 1;
        this.deps.log.warn('run stream did not open', { runId: live.runId, attempt: failures, error: err });
        if (failures > delays.length) {
          terminal = await this.pollStatus(live);
          break;
        }
        await this.sleep(delays[failures - 1]);
        continue;
      }
      // Shut down while the stream was opening: close it rather than read it
      if (this.closing) {
        stream.close();
        return;
      }
      live.stream = stream;
      try {
        for await (const event of stream) {
          let replaying = false;
          // Hermes no longer holds every event the run streamed before the restart
          // (for a run restored after a restart, before this process saw an event past its checkpoint;
          // a checkpoint of -1, saved before the first event, included)
          if (event.event === 'replay.truncated' && live.resumed && live.lastSeq <= live.replayUntil) live.replayGap = true;
          if (typeof event.seq === 'number') {
            if (event.seq <= live.lastSeq) continue;
            live.lastSeq = event.seq;
            replaying = event.seq <= live.replayUntil;
          }
          failures = 0;
          if (!replaying && live.frameSeqFloor > 0) {
            live.translator.advanceSeqTo(live.frameSeqFloor);
            live.frameSeqFloor = 0;
          }
          this.notify(live, event, replaying);
          const out = live.translator.translate(event);
          if (!replaying) {
            this.emit(out.frames);
            this.noteSeq(live);
          }
          // Only an event at or past what was streamed before ends the replay: a stream that breaks
          // first is resumed from `lastSeq`, and the run's snapshot is not whole until then
          if (typeof event.seq === 'number' && event.seq >= live.replayUntil) live.markRestored();
          if (out.terminal) {
            terminal = out.terminal;
            break;
          }
        }
      } catch (err) {
        if (this.closing) return;
        this.deps.log.warn('run stream broke', { runId: live.runId, error: err });
      } finally {
        stream.close();
        live.stream = null;
        live.finishReplay();
      }
      if (!terminal && !this.closing) {
        failures += 1;
        if (failures > delays.length) {
          terminal = await this.pollStatus(live);
          break;
        }
        this.deps.log.info('resuming run stream', { runId: live.runId, lastSeq: live.lastSeq, attempt: failures });
        await this.sleep(delays[failures - 1]);
      }
    }
    // Shutting down: the run stays in the registry, and the next start resumes it
    if (this.closing || !terminal) return;
    await this.settle(live, terminal);
  }

  private noteSeq(live: LiveRun): void {
    const run = this.deps.state.run(live.runId);
    if (run) this.deps.state.putRun({ ...run, lastSeq: live.lastSeq, frameSeq: live.translator.frameSeq });
  }

  /** The run's outcome from its status, once it has one; a run Hermes forgot or cannot be asked about is lost. */
  private async pollStatus(live: LiveRun): Promise<TerminalInfo | null> {
    // Entering status polling means SSE replay cannot finish; release history waiters without serving a partial snapshot.
    if (!live.restored) {
      live.replayGap = true;
      live.markRestored();
    }
    const hermesRunId = live.hermesRunId!;
    let lastAnswer = Date.now();
    while (!this.closing) {
      let status: HermesRunStatus | null = null;
      try {
        status = await this.deps.hermes.runs.status(hermesRunId);
        lastAnswer = Date.now();
      } catch (err) {
        if (err instanceof HermesError && err.status === 404) {
          return { kind: 'failed', status: 'lost', error: 'Hermes no longer knows this run. Reload to see what it wrote.' };
        }
        if (Date.now() - lastAnswer > this.timing.statusGiveUpMs) {
          return { kind: 'failed', status: 'lost', error: 'Lost contact with Hermes; the run may still be going. Reload to see what it wrote.' };
        }
      }
      if (status && TERMINAL_RUN_STATUSES.has(status.status)) return terminalFromStatus(status, this.deps.scrub);
      await this.sleep(this.timing.statusPollMs);
    }
    return null;
  }

  // ─── The end of a run ──────────────────────────────────────────────────────

  private async settle(live: LiveRun, terminal: TerminalInfo): Promise<void> {
    const status = sendStatusFor(terminal);
    const send = this.deps.state.send(live.runId);
    if (send) this.deps.state.putSend({ ...send, status, endedAt: Date.now(), pendingText: null });
    const replyText = await this.readBack(live);
    live.translator.advanceSeqTo(live.frameSeqFloor);
    this.emit(live.translator.finish(terminal, replyText ?? null));
    // Listeners hear of the end whatever ended the run (a swept stream, a lost run): see RunEventListener
    this.notifyEnd(live, terminal);
    this.deps.state.deleteRun(live.runId);
    this.release(live);
    void this.deps.state.flush().catch((err) => this.deps.log.error('state write failed', { error: err }));
    this.nudge(live.sessionKey, live.runId);
    this.deps.directory.invalidate();
    this.deps.log.info('run ended', { sessionKey: live.sessionKey, runId: live.runId, status: terminal.status });
    this.later(this.timing.settleCheckMs, () => {
      void this.readBack(live).then((text) => {
        if (text !== undefined) this.nudge(live.sessionKey, live.runId);
      });
    });
    this.drain(live.sessionKey);
  }

  /**
   * Read the session tail and bind the run's rows. Resolves with the text of the reply that ended
   * the run (null when there is none), or undefined when the read failed.
   */
  private async readBack(live: LiveRun): Promise<string | null | undefined> {
    const send = this.deps.state.send(live.runId);
    if (!send || !live.sessionId) return undefined;
    try {
      const page = await withTimeout(
        this.deps.hermes.sessions.messages(live.sessionId, { limit: 100 }),
        this.timing.postRunReadTimeoutMs,
      );
      this.deps.directory.noteSessionId(live.sessionKey, page.sessionId, live.sessionId);
      const reply = recordRunRows(this.deps.state, this.deps.state.send(live.runId) ?? send, page.rows, { complete: !page.hasMore });
      return reply ? textOf(reply.content) : null;
    } catch (err) {
      this.deps.log.warn('could not read the transcript after the run', { runId: live.runId, error: err });
      return undefined;
    }
  }

  /** Tell every tab the session's transcript changed, so one showing it reads history again. */
  private nudge(sessionKey: string, runId: string): void {
    if (this.closing) return;
    this.deps.hub.broadcast('sessions.changed', { sessionKey, phase: 'message', runId, ts: Date.now() }, this.mayRead);
  }

  // ─── The queue ─────────────────────────────────────────────────────────────

  private drainSoon(sessionKey: string): void {
    this.later(0, () => this.drain(sessionKey));
  }

  /** Start the next queued send of a session, if it is free. */
  private drain(sessionKey: string): void {
    if (this.closing || this.active.has(sessionKey)) return;
    const queue = this.queues.get(sessionKey);
    const head = queue?.[0];
    if (!queue || !head) {
      this.queues.delete(sessionKey);
      return;
    }
    // A send whose own first write is still out stays in the queue (an abort can still drop it
    // there) until that write is done; then the queue is looked at again. When the write fails,
    // its caller was refused and the send left the queue with it.
    const saving = this.acking.get(head.key);
    const headRecord = this.deps.state.send(head.key);
    if (saving && headRecord && saving.createdAt === headRecord.createdAt) {
      if (!this.waitingOnWrite.has(sessionKey)) {
        this.waitingOnWrite.add(sessionKey);
        void saving.done.catch(() => {}).then(() => {
          this.waitingOnWrite.delete(sessionKey);
          this.drain(sessionKey);
        });
      }
      return;
    }
    const next = queue.shift()!;
    if (queue.length === 0) this.queues.delete(sessionKey);
    const record = this.deps.state.send(next.key);
    if (!record || record.status !== 'queued') {
      this.drain(sessionKey);
      return;
    }
    const live = this.claim(record);
    void this.track(this.post(live, record, next.text, true)).then(
      (started) => {
        if (started) {
          this.startPump(live);
          return;
        }
        this.release(live);
        this.emit(live.translator.finish({ kind: 'cancelled', status: 'cancelled' }, null));
        this.notifyNeverPosted(record, { event: 'run.cancelled' }, false);
        this.drain(sessionKey);
      },
      (err) => {
        this.release(live);
        // A withdrawn send was already answered with an error, and one stopped by close is posted at
        // the next start: no frame says anything more about either
        if (isWithdrawn(err)) {
          this.drain(sessionKey);
          return;
        }
        const message = failureText(err, this.deps.scrub);
        // Kept as failed or lost: run listeners hear it ended, as they hear of every run's end, also
        // while the sidecar closes (they are told until the groups detach, after the runs)
        const kept = this.keptFailed.get(record.createdAt);
        if (kept) {
          this.keptFailed.delete(record.createdAt);
          this.notifyNeverPosted(record, { event: 'run.failed', error: message }, kept.resendable);
        }
        if (!this.closing) {
          this.deps.log.warn('queued send failed', { runId: record.key, error: err });
          this.emit(live.translator.finish({ kind: 'failed', status: 'failed', error: message }, null));
          this.nudge(sessionKey, record.key);
        }
        this.drain(sessionKey);
      },
    );
  }

  // ─── Restart ───────────────────────────────────────────────────────────────

  /** After a restart: resume unsettled runs, post sends whose POST was not answered, rebuild queues. */
  async resume(): Promise<void> {
    const { state, log } = this.deps;
    const replays: Promise<void>[] = [];
    for (const run of state.allRuns()) {
      const send = state.send(run.runId);
      if (!send || this.active.has(run.sessionKey)) {
        state.deleteRun(run.runId);
        continue;
      }
      // Hermes replays its backlog from the start: events up to lastSeq rebuild what was streamed
      const live = this.claim(send, { hermesRunId: run.hermesRunId, replayUntil: run.lastSeq, frameSeq: run.frameSeq ?? 0, startedAt: run.startedAt, endNotified: run.endNotified, resumed: true });
      log.info('resuming run after restart', { runId: run.runId, lastSeq: run.lastSeq });
      this.startPump(live);
      replays.push(live.replayed);
    }
    const waiting = state.allSends()
      .filter((send) => send.status === 'posting' || send.status === 'queued')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const send of waiting) {
      if (send.pendingText === null) {
        state.putSend({ ...send, status: 'lost', endedAt: Date.now() });
        continue;
      }
      const queue = this.queues.get(send.sessionKey) ?? [];
      queue.push({ key: send.key, text: send.pendingText });
      this.queues.set(send.sessionKey, queue);
      // A send that was being posted goes again first, under the same key: Hermes replays it if it took it
      if (send.status === 'posting') state.putSend({ ...send, status: 'queued' });
    }
    for (const sessionKey of [...this.queues.keys()]) this.drain(sessionKey);
    await state.flush();
    // A tab that reads history right after the restart sees the rebuilt run, not an empty one
    if (replays.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(replays),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, this.timing.resumeReplayMs); }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }

  // ─── Timers and shutdown ───────────────────────────────────────────────────

  private later(ms: number, fn: () => void): void {
    if (this.closing) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    timer.unref();
    this.timers.add(timer);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.closing) return resolve();
      const wake = () => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      timer.unref();
      this.sleepers.add(wake);
    });
  }

  /**
   * Stop: nothing new is posted, every stream closes, and close waits (bounded) for the pumps and the
   * sends still being prepared. Unsettled runs stay in the registry, and sends not posted stay on
   * disk, for the next start.
   */
  async close(timeoutMs = 2_000): Promise<void> {
    this.closing = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const wake of [...this.sleepers]) wake();
    for (const live of this.active.values()) live.stream?.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.pumps, ...this.posts]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

/** What a failure says to a client: a method or Hermes error's message (scrubbed, short), else a plain sentence. */
function failureText(err: unknown, scrub: (text: string) => string): string {
  const message = err instanceof MethodError || err instanceof HermesError ? err.message : 'the queued message could not be sent';
  return scrub(message).slice(0, 2_000);
}

function sendStatusFor(terminal: TerminalInfo): SendStatus {
  if (terminal.kind === 'completed') return 'completed';
  if (terminal.kind === 'cancelled') return terminal.status === 'interrupted' ? 'interrupted' : 'cancelled';
  return terminal.status === 'lost' ? 'lost' : 'failed';
}

function terminalFromStatus(status: HermesRunStatus, scrub: (text: string) => string): TerminalInfo {
  const error = typeof status.error === 'string' && status.error ? scrub(status.error).slice(0, 2_000) : undefined;
  if (status.status === 'completed') return { kind: 'completed', status: 'completed', output: typeof status.output === 'string' ? status.output : undefined };
  if (status.status === 'cancelled' || status.status === 'interrupted') return { kind: 'cancelled', status: status.status, error };
  return { kind: 'failed', status: 'failed', error: error ?? 'Hermes run failed' };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new HermesError('timeout', `no answer within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
