/**
 * Runs: from `chat.send` to the frames Nerve sees, through a Hermes run and back.
 *
 * - One run at a time per session. A send while a run goes is queued (bounded) and acknowledged
 *   as started; it starts when the run before it ends, as an OpenClaw gateway queues a follow-up.
 * - The run id Nerve sees is the send's idempotency key. A second send with a key already taken
 *   answers `in_flight` while that run is queued or going and `ok` once it is over, and starts
 *   nothing. The key also goes to Hermes as `Idempotency-Key`, so a POST whose answer was lost can
 *   be sent again safely (Hermes replays the run it took, api_server_runs.py:805).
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
 * - Unsettled runs are in the run registry with their last event seq: a restarted sidecar resumes
 *   their streams, posts sends that were queued, and posts again a send whose POST it never heard
 *   back from.
 */
import type { HermesClient } from '../hermes/client.js';
import { HermesError } from '../hermes/http.js';
import { hermesIdempotencyKey, type RunEventStream } from '../hermes/runs.js';
import { TERMINAL_RUN_STATUSES, type HermesRunEvent, type HermesRunStatus } from '../hermes/types.js';
import type { Logger } from '../log.js';
import { RunTranslator, type InFlightSnapshot, type OutboundEvent, type TerminalInfo } from '../mapping/events.js';
import { textOf } from '../mapping/transcript.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import type { ConnectionHub } from '../protocol/hub.js';
import { SETTLED_SEND_STATUSES, type SendRecord, type SendStatus, type SidecarState } from '../state/store.js';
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
};

export interface RunRef {
  runId: string;
  sessionKey: string;
  hermesRunId: string;
}

/** A listener for raw Hermes run events: how HS-04 (approvals) and HS-05 (clarify) see a run. */
export type RunEventListener = (run: RunRef, event: HermesRunEvent) => void;

/**
 * The model a session's runs use. `/v1/runs` ignores a session's stored model lock, so the model
 * goes in every run body. HS-01 (the model picker) supplies it with `RunManager.setRunOptions`
 * from its group's `attach`; until then runs use Hermes' configured model.
 */
export interface RunOptions {
  model?: string;
  provider?: string;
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
}

interface QueuedSend {
  key: string;
  text: string;
}

export class RunManager {
  private readonly deps: RunManagerDeps;
  private readonly timing: RunTiming;
  /** sessionKey → the run going in it (posted or being posted). */
  private readonly active = new Map<string, LiveRun>();
  private readonly queues = new Map<string, QueuedSend[]>();
  private readonly pumps = new Set<Promise<void>>();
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

  /** The run going in a session, as chat.history reports it; null when none has been posted. */
  snapshot(sessionKey: string): InFlightSnapshot | null {
    const live = this.active.get(sessionKey);
    return live && live.hermesRunId ? live.translator.snapshot() : null;
  }

  /** Where each run's model comes from (HS-01's seam; see RunOptions). */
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
    if (existing) {
      if (existing.sessionKey !== sessionKey) throw invalidRequest('idempotencyKey was already used for another session');
      const unanswered = existing.status === 'lost' && existing.hermesRunId === null && existing.pendingText !== null;
      if (!unanswered) {
        return { ack: { runId: key, status: SETTLED_SEND_STATUSES.has(existing.status) ? 'ok' : 'in_flight' }, begin: null };
      }
    }
    if (!this.deps.directory.keys.owns(sessionKey)) {
      throw invalidRequest(`session ${sessionKey.slice(0, 80)} does not belong to agent ${this.deps.agentId}`);
    }
    const record: SendRecord = {
      key,
      sessionKey,
      sessionId: null,
      hermesRunId: null,
      textDigest: digestText(text),
      pendingText: text,
      status: 'queued',
      createdAt: Date.now(),
      endedAt: null,
      userRowId: null,
      lastRowId: null,
      terminalRowId: null,
    };
    if (this.isBusy(sessionKey)) {
      const queue = this.queues.get(sessionKey) ?? [];
      if (queue.length >= this.timing.maxQueuedPerSession) {
        throw new MethodError(ErrorCodes.UNAVAILABLE, 'too many messages are waiting in this session; wait for the run to finish or stop it', { retryable: true });
      }
      queue.push({ key, text });
      this.queues.set(sessionKey, queue);
      this.deps.state.putSend(record);
      this.deps.log.info('send queued behind the active run', { sessionKey, runId: key, position: queue.length });
      return { ack: { runId: key, status: 'started' }, begin: null };
    }
    const live = this.claim(record);
    try {
      await this.post(live, record, text);
    } catch (err) {
      this.release(live);
      this.drainSoon(sessionKey);
      throw err;
    }
    return { ack: { runId: key, status: 'started' }, begin: () => this.startPump(live) };
  }

  private claim(record: SendRecord, init: { hermesRunId?: string; lastSeq?: number; startedAt?: number } = {}): LiveRun {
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
      lastSeq: init.lastSeq ?? -1,
      abortRequested: false,
    };
    this.active.set(record.sessionKey, live);
    return live;
  }

  private release(live: LiveRun): void {
    if (this.active.get(live.sessionKey) === live) this.active.delete(live.sessionKey);
  }

  /**
   * Create the Hermes session if needed and post the run. The send is on disk before the POST. A
   * main conversation whose Hermes session was deleted starts over in a new one; another session
   * that is gone fails the send with NOT_FOUND.
   */
  private async post(live: LiveRun, record: SendRecord, text: string): Promise<void> {
    let posting: SendRecord = record;
    let accepted;
    for (let attempt = 0; ; attempt++) {
      const session = await this.deps.directory.ensureForSend(record.sessionKey);
      live.sessionId = session.sessionId;
      posting = { ...record, sessionId: session.sessionId, status: 'posting', pendingText: text };
      this.deps.state.putSend(posting);
      await this.deps.state.flush();
      try {
        const options = this.runOptions(record.sessionKey) ?? {};
        accepted = await this.deps.hermes.runs.start({
          input: text,
          sessionId: session.sessionId,
          idempotencyKey: hermesIdempotencyKey(record.key, digestText),
          ...(options.model ? { model: options.model } : {}),
          ...(options.provider ? { provider: options.provider } : {}),
        });
        break;
      } catch (err) {
        if (isSessionGone(err)) {
          this.deps.directory.forget(record.sessionKey);
          if (attempt === 0 && this.deps.directory.keys.isMain(record.sessionKey)) continue;
          this.deps.state.deleteSend(record.key);
          throw new MethodError(ErrorCodes.NOT_FOUND, 'this Hermes session was deleted');
        }
        if (err instanceof HermesError && (err.kind === 'network' || err.kind === 'timeout')) {
          // Hermes may have taken it: keep the prompt, so a resend under the same key replays it
          this.deps.state.putSend({ ...posting, status: 'lost', endedAt: Date.now() });
        } else {
          this.deps.state.deleteSend(record.key);
        }
        throw err;
      }
    }
    live.hermesRunId = accepted.runId;
    this.deps.state.putSend({ ...posting, hermesRunId: accepted.runId, status: 'running', pendingText: null });
    this.deps.state.putRun({
      runId: record.key,
      hermesRunId: accepted.runId,
      sessionKey: record.sessionKey,
      lastSeq: -1,
      startedAt: live.translator.startedAt,
    });
    void this.deps.state.flush().catch((err) => this.deps.log.error('state write failed', { error: err }));
    this.deps.directory.invalidate();
    this.deps.log.info('run started', { sessionKey: record.sessionKey, runId: record.key, hermesRunId: accepted.runId, replayed: accepted.replayed });
    if (live.abortRequested) void this.stopHermes(live).catch(() => {});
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

  private emit(frames: readonly OutboundEvent[]): void {
    for (const frame of frames) this.deps.hub.broadcast(frame.event, frame.payload);
  }

  private notify(live: LiveRun, event: HermesRunEvent): void {
    if (!live.hermesRunId) return;
    const ref: RunRef = { runId: live.runId, sessionKey: live.sessionKey, hermesRunId: live.hermesRunId };
    for (const listener of this.listeners) {
      try {
        listener(ref, event);
      } catch (err) {
        this.deps.log.error('run event listener failed', { error: err });
      }
    }
  }

  private async pump(live: LiveRun): Promise<void> {
    const hermesRunId = live.hermesRunId;
    if (!hermesRunId) return;
    this.emit(live.translator.start());
    const delays = this.timing.reconnectDelaysMs;
    let terminal: TerminalInfo | null = null;
    let failures = 0;
    while (!terminal && !this.closing) {
      let stream: RunEventStream;
      try {
        stream = await this.deps.hermes.runs.events(hermesRunId, { lastSeq: live.lastSeq, idleTimeoutMs: this.timing.idleTimeoutMs });
      } catch (err) {
        if (this.closing) return;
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
      live.stream = stream;
      try {
        for await (const event of stream) {
          if (typeof event.seq === 'number') {
            if (event.seq <= live.lastSeq) continue;
            live.lastSeq = event.seq;
            this.noteSeq(live);
          }
          failures = 0;
          this.notify(live, event);
          const out = live.translator.translate(event);
          this.emit(out.frames);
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
    if (run) this.deps.state.putRun({ ...run, lastSeq: live.lastSeq });
  }

  /** The run's outcome from its status, once it has one; a run Hermes forgot or cannot be asked about is lost. */
  private async pollStatus(live: LiveRun): Promise<TerminalInfo | null> {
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
    this.emit(live.translator.finish(terminal, replyText ?? null));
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
      this.deps.directory.noteSessionId(live.sessionKey, page.sessionId);
      const reply = recordRunRows(this.deps.state, this.deps.state.send(live.runId) ?? send, page.rows);
      return reply ? textOf(reply.content) : null;
    } catch (err) {
      this.deps.log.warn('could not read the transcript after the run', { runId: live.runId, error: err });
      return undefined;
    }
  }

  /** Tell every tab the session's transcript changed, so one showing it reads history again. */
  private nudge(sessionKey: string, runId: string): void {
    if (this.closing) return;
    this.deps.hub.broadcast('sessions.changed', { sessionKey, phase: 'message', runId, ts: Date.now() });
  }

  // ─── The queue ─────────────────────────────────────────────────────────────

  private drainSoon(sessionKey: string): void {
    this.later(0, () => this.drain(sessionKey));
  }

  /** Start the next queued send of a session, if it is free. */
  private drain(sessionKey: string): void {
    if (this.closing || this.active.has(sessionKey)) return;
    const queue = this.queues.get(sessionKey);
    const next = queue?.shift();
    if (queue && queue.length === 0) this.queues.delete(sessionKey);
    if (!next) return;
    const record = this.deps.state.send(next.key);
    if (!record || record.status !== 'queued') {
      this.drain(sessionKey);
      return;
    }
    const live = this.claim(record);
    void this.post(live, record, next.text).then(
      () => this.startPump(live),
      (err) => {
        this.release(live);
        const message = err instanceof MethodError || err instanceof HermesError ? err.message : 'the queued message could not be sent';
        this.deps.log.warn('queued send failed', { runId: record.key, error: err });
        this.emit(live.translator.finish({ kind: 'failed', status: 'failed', error: this.deps.scrub(message) }, null));
        this.nudge(sessionKey, record.key);
        this.drain(sessionKey);
      },
    );
  }

  // ─── Restart ───────────────────────────────────────────────────────────────

  /** After a restart: resume unsettled runs, post sends whose POST was not answered, rebuild queues. */
  async resume(): Promise<void> {
    const { state, log } = this.deps;
    for (const run of state.allRuns()) {
      const send = state.send(run.runId);
      if (!send || this.active.has(run.sessionKey)) {
        state.deleteRun(run.runId);
        continue;
      }
      const live = this.claim(send, { hermesRunId: run.hermesRunId, lastSeq: run.lastSeq, startedAt: run.startedAt });
      log.info('resuming run after restart', { runId: run.runId, lastSeq: run.lastSeq });
      this.startPump(live);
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

  /** Stop reading every stream. Unsettled runs stay in the registry for the next start. */
  async close(timeoutMs = 2_000): Promise<void> {
    this.closing = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const wake of [...this.sleepers]) wake();
    for (const live of this.active.values()) live.stream?.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.pumps]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
  }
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
