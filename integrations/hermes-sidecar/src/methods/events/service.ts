/**
 * Session events (HS-07): `session.message` to the connections subscribed to a session, and
 * `sessions.changed` when the session list changes, for turns and sessions made anywhere: through
 * the sidecar, in Hermes' own apps, its CLI (`local-…` sessions run inside the Hermes gateway) or
 * its cron (`source: "cron"` sessions).
 *
 * Hermes cannot push any of this to an API-key client. HTTP has no change feed or since-cursor; its
 * WebSocket change feed needs a single-use ticket minted through the gateway's local control socket
 * (gateway/run_api.py:603-622), which the API key cannot get. So the sidecar polls, within bounds:
 *
 * - Nothing at all while no connection is subscribed to a session: no timer, no request. Every
 *   Nerve chat tab subscribes to the session it shows; Nerve's server keeps a connection of its own
 *   open for its RPC calls (server/lib/gateway-rpc.ts) but never subscribes, so it costs nothing.
 * - The session list, while some connection is subscribed, every `listPollMs`, twice as long after each
 *   read that found no change (up to 4x), and back to `listPollMs` after a change. Created,
 *   renamed and deleted sessions go to every client as `sessions.changed` with `reason`.
 * - The newest rows of a session only while some connection is subscribed to it, every `pollMs`,
 *   backing off the same way (up to 8x). Rows stored since the last read go to its subscribers as
 *   `session.message`, oldest first, each row once. A change the list shows in a watched session
 *   makes its head read at once.
 * - Runs the sidecar started are followed by their events, not by the clock: the head is read when
 *   a run is posted, on its first event (Hermes stored the prompt before its first model call), on
 *   each tool start and result (the tool rows are stored before `tool.completed`), on a steer, and
 *   when it ends, then once more a moment later for rows Hermes commits after its end. The run's own
 *   end nudge (`sessions.changed` phase `message`, core/runManager.ts) is the core's; this module
 *   sends no second one.
 *
 * Subscriptions belong to a connection, are capped per connection (the oldest goes) and in all,
 * and are dropped when the connection closes. Everything is in memory: after a restart every
 * client connects again, subscribes again and reads history after its subscribe answer, so no
 * cursor needs to survive one.
 */
import { bindingsFor, bindPrompts } from '../../core/bindings.js';
import { isSessionGone, LISTED_SESSIONS } from '../../core/sessionDirectory.js';
import type { HermesMessagesPage, HermesRunEvent, HermesSession } from '../../hermes/types.js';
import { TERMINAL_RUN_EVENTS } from '../../hermes/types.js';
import { mapRow } from '../../mapping/transcript.js';
import type { Connection } from '../../protocol/connection.js';
import { ErrorCodes, MethodError } from '../../protocol/frames.js';
import { scopeAllows } from '../../protocol/scopes.js';
import type { SidecarContext } from '../context.js';
import { diffSnapshots, nextInterval, snapshotOf, type ListChange, type ListSnapshot } from './listChanges.js';
import { headOf, rowsAfter } from './rows.js';

export interface EventsSettings {
  /** Base interval of a subscribed session's head read. */
  pollMs: number;
  /** Base interval of the session list read. */
  listPollMs: number;
}

export interface EventsLimits {
  /** Sessions watched at once, over every connection. */
  maxWatches: number;
  /** Sessions one connection may be subscribed to; a further one drops its oldest. */
  maxKeysPerConnection: number;
  /** Rows one head read asks Hermes for; more new rows than that are a "read again" notice. */
  headRows: number;
  /** How often due reads are looked for (in memory; no request). */
  tickMs: number;
  /** Head reads one tick may start. */
  readsPerTick: number;
  /** An idle head read waits up to this many times `pollMs`; the list up to `listIdleFactor` times. */
  headIdleFactor: number;
  listIdleFactor: number;
  /** Reads after a run of the sidecar's was posted (ms after), for its prompt. */
  promptChaseMs: readonly number[];
  /** A read this long after a run ended, for rows Hermes commits after its end. */
  settleMs: number;
  /** Extra reads one session may have queued. */
  maxUrgent: number;
  /** How long a read waits while a send of the sidecar's in the session is being posted. */
  postingWaitMs: number;
  /** Text fields of a delivered row are cut to this many characters, as `chat.history` cuts them. */
  maxChars: number;
}

export const DEFAULT_LIMITS: EventsLimits = {
  maxWatches: 64,
  maxKeysPerConnection: 16,
  headRows: 100,
  tickMs: 250,
  readsPerTick: 4,
  headIdleFactor: 8,
  listIdleFactor: 4,
  promptChaseMs: [0, 400, 1_200],
  settleMs: 1_500,
  maxUrgent: 8,
  postingWaitMs: 100,
  maxChars: 8_000,
};

/** Run events after which the head holds new rows of the run (see the module comment). */
const READ_ON_EVENTS = new Set(['tool.started', 'tool.completed', 'run.steered']);

const OWNER = 'events';

interface Watch {
  key: string;
  /** The Hermes session the cursor belongs to; null while the key has none. */
  sessionId: string | null;
  lineageRootId: string | null;
  /** Highest row id handed out or taken as the start; 0: every row of the session is new; null: not known yet. */
  cursor: number | null;
  /** A session Hermes said is gone: not read again while the key still maps it. */
  goneSessionId: string | null;
  /** Connection ids. */
  subscribers: Set<string>;
  /** Subscribed while the cursor was not known: told to read history once it is. */
  awaitingStart: Set<string>;
  /** Subscribe calls still waiting on their first read: the watch stays while there are any. */
  joining: number;
  interval: number;
  dueAt: number;
  /** Extra read times, soonest first. */
  urgent: number[];
  reading: Promise<void> | null;
  again: boolean;
  /** A run of the sidecar's was going at the last tick. */
  busy: boolean;
}

export interface SubscribeAnswer {
  subscribed: boolean;
  key: string;
  agentId?: string;
}

export class SessionEvents {
  private readonly ctx: SidecarContext;
  private readonly settings: EventsSettings;
  private readonly limits: EventsLimits;
  private readonly watches = new Map<string, Watch>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly pending = new Set<Promise<unknown>>();
  /** Run ids whose first event was seen (bounded). */
  private readonly seenRuns = new Set<string>();
  private readonly offs: Array<() => void> = [];
  private ticker: ReturnType<typeof setInterval> | null = null;
  private listTimer: ReturnType<typeof setTimeout> | null = null;
  private listInterval: number;
  private listReading = false;
  /** Bumped when list polling stops: a read that began before is dropped. */
  private listGeneration = 0;
  private snapshot: ListSnapshot | null = null;
  private closed = false;
  private keyOrder = 0;

  constructor(ctx: SidecarContext, settings: EventsSettings, limits: Partial<EventsLimits> = {}) {
    this.ctx = ctx;
    this.settings = settings;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.listInterval = settings.listPollMs;
  }

  /** Start listening to the hub and the run manager; returns nothing, `close` undoes it. */
  start(): void {
    this.offs.push(this.ctx.hub.onClose((conn) => this.dropConnection(conn)));
    this.offs.push(this.ctx.runs.onEvent((run, event, info) => this.onRunEvent(run.runId, run.sessionKey, event, info.replayed)));
  }

  // ─── Queries (tests and diagnostics) ───────────────────────────────────────

  /** Sessions watched now, with their subscriber count. */
  watched(): Array<{ key: string; subscribers: number; cursor: number | null; interval: number }> {
    return [...this.watches.values()].map((w) => ({ key: w.key, subscribers: w.subscribers.size, cursor: w.cursor, interval: w.interval }));
  }

  get listPolling(): boolean {
    return this.listTimer !== null || this.listReading;
  }

  get currentListInterval(): number {
    return this.listInterval;
  }

  // ─── Subscriptions ─────────────────────────────────────────────────────────

  private keysOf(conn: Connection): Map<string, number> {
    return conn.data(OWNER, () => new Map<string, number>());
  }

  /**
   * Subscribe a connection to a session. The subscription takes effect before the answer goes
   * out: the session's head is read first, so a row stored after that read is sent, and one
   * stored before it is in the history read Nerve makes once it has the answer.
   */
  async subscribe(conn: Connection, key: string): Promise<SubscribeAnswer> {
    if (this.closed) throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar is shutting down', { retryable: true });
    const keys = this.keysOf(conn);
    let watch = this.watches.get(key);
    if (!watch) {
      if (this.watches.size >= this.limits.maxWatches) {
        throw new MethodError(ErrorCodes.UNAVAILABLE, `too many sessions are watched (${this.limits.maxWatches}); close some tabs and try again`, { retryable: true });
      }
      watch = this.newWatch(key);
      this.watches.set(key, watch);
      this.ensureTicker();
    }
    watch.joining += 1;
    try {
      await this.read(watch);
    } finally {
      watch.joining -= 1;
    }
    if (conn.phase === 'closed' || this.closed) {
      this.dropIfUnwatched(watch);
      return { subscribed: false, key };
    }
    watch.subscribers.add(conn.id);
    if (watch.cursor === null) watch.awaitingStart.add(conn.id);
    keys.delete(key);
    keys.set(key, ++this.keyOrder);
    // A connection keeps its newest subscriptions: a tab shows one session at a time
    while (keys.size > this.limits.maxKeysPerConnection) {
      const oldest = keys.keys().next().value as string;
      this.unsubscribe(conn, oldest);
    }
    this.startList();
    return { subscribed: true, key, agentId: this.ctx.agentId };
  }

  /** Drop a connection's subscription; whether it had one. */
  unsubscribe(conn: Connection, key: string): boolean {
    const keys = this.keysOf(conn);
    const had = keys.delete(key);
    const watch = this.watches.get(key);
    if (watch) {
      watch.subscribers.delete(conn.id);
      watch.awaitingStart.delete(conn.id);
      this.dropIfUnwatched(watch);
    }
    return had;
  }

  private dropConnection(conn: Connection): void {
    for (const key of [...this.keysOf(conn).keys()]) this.unsubscribe(conn, key);
  }

  private newWatch(key: string): Watch {
    return {
      key,
      sessionId: null,
      lineageRootId: null,
      cursor: null,
      goneSessionId: null,
      subscribers: new Set(),
      awaitingStart: new Set(),
      joining: 0,
      interval: this.settings.pollMs,
      dueAt: Date.now() + this.settings.pollMs,
      urgent: [],
      reading: null,
      again: false,
      busy: this.ctx.runs.isBusy(key),
    };
  }

  private dropIfUnwatched(watch: Watch): void {
    if (watch.subscribers.size > 0 || watch.joining > 0) return;
    if (this.watches.get(watch.key) === watch) this.watches.delete(watch.key);
    if (this.watches.size === 0) {
      this.stopTicker();
      this.stopList();
    }
  }

  // ─── Head reads ────────────────────────────────────────────────────────────

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => {});
    return promise;
  }

  /** Read a session's head now, or once more after the read going on. Never rejects. */
  private read(watch: Watch): Promise<void> {
    if (watch.reading) {
      watch.again = true;
      return watch.reading;
    }
    const work = (async () => {
      let changed = false;
      do {
        watch.again = false;
        try {
          if (await this.readOnce(watch)) changed = true;
        } catch (err) {
          this.ctx.log.debug('session head read failed', { sessionKey: watch.key, error: err });
        }
      } while (watch.again && !this.closed && this.watches.get(watch.key) === watch);
      const now = Date.now();
      watch.urgent = watch.urgent.filter((at) => at > now);
      watch.interval = watch.busy
        ? this.settings.pollMs
        : nextInterval(watch.interval, this.settings.pollMs, this.settings.pollMs * this.limits.headIdleFactor, changed);
      watch.dueAt = now + watch.interval;
    })();
    watch.reading = this.track(work.finally(() => { watch.reading = null; }));
    return watch.reading;
  }

  /** Ask for a read `delayMs` from now (at once when it is 0 and no read is going on). */
  private readSoon(watch: Watch, delayMs: number): void {
    if (this.closed) return;
    if (delayMs <= 0) {
      void this.read(watch);
      return;
    }
    const at = Date.now() + delayMs;
    if (watch.urgent.length >= this.limits.maxUrgent) return;
    watch.urgent.push(at);
    watch.urgent.sort((a, b) => a - b);
  }

  /** Send to the watch's subscribers. */
  private toSubscribers(watch: Watch, event: string, payload: unknown, only?: ReadonlySet<string>): void {
    for (const connId of only ?? watch.subscribers) {
      if (watch.subscribers.has(connId)) this.ctx.hub.sendTo(connId, event, payload);
    }
  }

  /** "This session's transcript changed in a way not sent row by row: read it again." */
  private notice(watch: Watch, only?: ReadonlySet<string>): void {
    this.toSubscribers(watch, 'sessions.changed', { sessionKey: watch.key, agentId: this.ctx.agentId, phase: 'message', ts: Date.now() }, only);
  }

  /** The cursor is known now: subscribers that joined without one read history again. */
  private started(watch: Watch): void {
    if (watch.awaitingStart.size === 0) return;
    const waiting = new Set(watch.awaitingStart);
    watch.awaitingStart.clear();
    this.notice(watch, waiting);
  }

  /** One head read; true when it found a change (or took the start, which keeps the base interval). */
  private async readOnce(watch: Watch): Promise<boolean> {
    const entry = this.ctx.state.session(watch.key) ?? (watch.cursor === null ? await this.resolveQuietly(watch.key) : null);
    const sessionId = entry?.sessionId ?? null;
    if (!sessionId || sessionId === watch.goneSessionId) {
      // No session (main before its first send, a deleted one): rows of one that comes are all new
      const changed = watch.sessionId !== null;
      const starting = watch.cursor === null;
      if (changed) this.notice(watch);
      if (!sessionId) watch.goneSessionId = null;
      watch.sessionId = null;
      watch.lineageRootId = null;
      if (starting || changed) watch.cursor = 0;
      this.started(watch);
      return changed || starting;
    }
    let switched = false;
    if (watch.sessionId !== sessionId) {
      const rotated = watch.sessionId !== null && entry!.lineageRootId !== null && entry!.lineageRootId === watch.lineageRootId;
      // Another conversation under the key (main started over, a reset): its rows are all new
      if (watch.sessionId !== null && !rotated) {
        watch.cursor = 0;
        switched = true;
      }
      watch.sessionId = sessionId;
      watch.lineageRootId = entry!.lineageRootId;
    }

    // A send of the sidecar's is being posted: Hermes may hold its prompt already, but the prompt
    // cannot be bound to the send before Hermes answers the POST. Wait for that, so the row goes
    // out carrying its idempotency key, as chat.history will show it.
    if (watch.cursor !== null && this.ctx.state.sendsForSession(watch.key).some((send) => send.status === 'posting')) {
      this.readSoon(watch, this.limits.postingWaitMs);
      return false;
    }

    let page: HermesMessagesPage;
    try {
      page = await this.ctx.hermes.sessions.messages(sessionId, { limit: this.limits.headRows });
    } catch (err) {
      if (!isSessionGone(err)) throw err;
      // Deleted in Hermes: say so once, and do not ask again while the key still maps it
      watch.goneSessionId = sessionId;
      watch.sessionId = null;
      watch.lineageRootId = null;
      watch.cursor = 0;
      this.notice(watch);
      this.started(watch);
      return true;
    }
    if (this.closed || this.watches.get(watch.key) !== watch || watch.sessionId !== sessionId) return false;
    // Compression moved the conversation to a new id: record it as a history read does
    if (page.sessionId !== sessionId) {
      this.ctx.directory.noteSessionId(watch.key, page.sessionId, sessionId);
      watch.sessionId = page.sessionId;
    }
    if (watch.cursor === null) {
      // The start: what is stored now is in the history read the subscriber makes next
      watch.cursor = headOf(page.rows, 0);
      this.started(watch);
      return true;
    }
    const outcome = rowsAfter(page, watch.cursor, this.limits.headRows - 1);
    watch.cursor = outcome.cursor;
    if (outcome.kind !== 'rows') {
      this.ctx.log.debug('session transcript changed under its cursor', { sessionKey: watch.key, why: outcome.kind });
      this.notice(watch);
      return true;
    }
    if (switched) this.notice(watch);
    if (outcome.rows.length === 0) return switched;
    this.deliver(watch, page, outcome.rows);
    return true;
  }

  /** Resolve a key the state does not map yet (a direct key from before the sidecar); null on failure. */
  private async resolveQuietly(key: string): Promise<{ sessionId: string | null; lineageRootId: string | null } | null> {
    try {
      return await this.ctx.directory.resolve(key);
    } catch (err) {
      this.ctx.log.debug('could not resolve a subscribed session', { sessionKey: key, error: err });
      return null;
    }
  }

  private deliver(watch: Watch, page: HermesMessagesPage, rows: HermesMessagesPage['rows']): void {
    // Bind prompts of the sidecar's own sends first, so a row carries what chat.history would show
    bindPrompts(this.ctx.state, watch.key, page.rows);
    const bindings = bindingsFor(this.ctx.state, watch.key);
    for (const row of rows) {
      const message = mapRow(row, { maxChars: this.limits.maxChars, bindings });
      if (!message) continue;
      const runId = message.__openclaw.runId;
      this.toSubscribers(watch, 'session.message', {
        sessionKey: watch.key,
        agentId: this.ctx.agentId,
        message,
        messageId: message.__openclaw.id,
        ...(runId ? { runId } : {}),
      });
    }
  }

  // ─── The clock ─────────────────────────────────────────────────────────────

  private ensureTicker(): void {
    if (this.ticker || this.closed) return;
    this.ticker = setInterval(() => this.tick(), this.limits.tickMs);
    this.ticker.unref();
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /** Start the reads that are due, and notice runs of the sidecar's that began (memory only). */
  private tick(): void {
    if (this.closed) return;
    const now = Date.now();
    let started = 0;
    for (const watch of this.watches.values()) {
      if (watch.subscribers.size === 0) continue;
      const busy = this.ctx.runs.isBusy(watch.key);
      if (busy && !watch.busy) {
        // A send of the sidecar's was taken in this session: chase its prompt
        for (const ms of this.limits.promptChaseMs) this.readSoon(watch, Math.max(1, ms));
      }
      watch.busy = busy;
      if (watch.reading || started >= this.limits.readsPerTick) continue;
      const due = Math.min(watch.dueAt, watch.urgent[0] ?? Number.POSITIVE_INFINITY);
      if (due > now) continue;
      started += 1;
      void this.read(watch);
    }
  }

  private onRunEvent(runId: string, sessionKey: string, event: HermesRunEvent, replayed: boolean): void {
    if (replayed || this.closed) return;
    const watch = this.watches.get(sessionKey);
    if (!watch || watch.subscribers.size === 0) return;
    const first = !this.seenRuns.has(runId);
    if (first) {
      this.seenRuns.add(runId);
      if (this.seenRuns.size > 256) this.seenRuns.delete(this.seenRuns.values().next().value as string);
    }
    if (first || READ_ON_EVENTS.has(event.event) || TERMINAL_RUN_EVENTS.has(event.event)) this.readSoon(watch, 0);
    if (TERMINAL_RUN_EVENTS.has(event.event)) this.readSoon(watch, this.limits.settleMs);
  }

  // ─── The session list ──────────────────────────────────────────────────────

  /** Whether some connection is subscribed: the only time anything is read. */
  private get watching(): boolean {
    for (const watch of this.watches.values()) if (watch.subscribers.size > 0) return true;
    return false;
  }

  private startList(): void {
    if (this.closed || this.listTimer || this.listReading || !this.watching) return;
    // The first read is the start the next ones are compared with. Nerve lists sessions itself
    // when it connects, so it is not needed at once.
    this.scheduleList(Math.min(1_000, this.settings.listPollMs));
  }

  private stopList(): void {
    if (this.listTimer) clearTimeout(this.listTimer);
    this.listTimer = null;
    this.listGeneration += 1;
    this.listReading = false;
    this.snapshot = null;
    this.listInterval = this.settings.listPollMs;
  }

  private scheduleList(ms: number): void {
    if (this.closed || this.listTimer) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.listTimer === timer) this.listTimer = null;
      void this.track(this.pollList());
    }, ms);
    timer.unref();
    this.listTimer = timer;
    this.timers.add(timer);
  }

  private async pollList(): Promise<void> {
    if (this.closed || !this.watching) {
      this.stopList();
      return;
    }
    const generation = this.listGeneration;
    this.listReading = true;
    // The first read is the start: the next one comes after the base interval
    let changed = this.snapshot === null;
    try {
      const { sessions, hasMore } = await this.ctx.hermes.sessions.list({ limit: LISTED_SESSIONS });
      if (generation !== this.listGeneration || this.closed) return;
      const visible = sessions.filter((s) => !s.hidden && !s.archived && !s.is_internal_child);
      const next = snapshotOf(visible, (session) => this.keyOf(session));
      if (this.snapshot) {
        const changes = diffSnapshots(this.snapshot, next, { complete: !hasMore });
        // Only a change a client hears of counts as one: an activity stamp alone keeps backing off
        changed = changes.some((c) => c.kind !== 'active');
        if (changes.length > 0) this.ctx.directory.invalidate();
        for (const change of changes) this.applyListChange(change);
      }
      this.snapshot = next;
    } catch (err) {
      this.ctx.log.debug('session list read failed', { error: err });
    } finally {
      if (generation === this.listGeneration) {
        this.listReading = false;
        this.listInterval = nextInterval(this.listInterval, this.settings.listPollMs, this.settings.listPollMs * this.limits.listIdleFactor, changed);
        if (this.watching) this.scheduleList(this.listInterval);
        else this.stopList();
      }
    }
  }

  /** The Nerve key of a listed session, as `sessions.list` names it; null when it cannot be named now. */
  private keyOf(session: HermesSession): string | null {
    try {
      return this.ctx.directory.keyFor(session);
    } catch {
      return null;
    }
  }

  private applyListChange(change: ListChange): void {
    const watch = this.watches.get(change.key);
    if (change.kind === 'created' || change.kind === 'patched' || change.kind === 'deleted') {
      const reason = change.kind === 'created' ? 'create' : change.kind === 'patched' ? 'patch' : 'delete';
      this.ctx.hub.broadcast(
        'sessions.changed',
        { sessionKey: change.key, agentId: this.ctx.agentId, reason, ts: Date.now() },
        (conn) => scopeAllows(conn.scopes, 'operator.read'),
      );
    }
    // A watched session that changed is read now: its rows go out as they are, not at the next tick
    if (watch && watch.subscribers.size > 0) this.readSoon(watch, 0);
  }

  // ─── Shutdown ──────────────────────────────────────────────────────────────

  async close(timeoutMs = 2_000): Promise<void> {
    this.closed = true;
    for (const off of this.offs.splice(0)) off();
    this.stopTicker();
    this.stopList();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.pending]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
    this.watches.clear();
    this.seenRuns.clear();
  }
}

/** Whether a subscribe call's params ask for something the sidecar cannot give (see events.ts). */
export function unsupportedSubscribeField(params: Readonly<Record<string, unknown>>): string | null {
  for (const field of ['mode', 'includeApprovals', 'includeLiveToolOutput', 'initialHistory']) {
    if (params[field] !== undefined && params[field] !== null) return field;
  }
  return null;
}
