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
 * - Nothing at all while no connection is subscribed to a session or subscribing: no timer, no
 *   request (a subscribe reads the session's head before it is answered). Every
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
 * A session deleted in Hermes is read at most once more by this module: the first 404 (this
 * module's, or a history read's, which records the deletion in the key's mapping, methods/chat.ts
 * `rememberGone`) or the list no longer showing it stops its reads, and its subscribers are told
 * once to read history again.
 *
 * Every read may be overtaken by what happens while it is out: an unsubscribe, a closed
 * connection, the key moving to another session or losing it, a send of the sidecar's starting to
 * post, a shutdown. Each answer is checked against the state as it is when it comes back before
 * anything is sent or kept.
 *
 * Subscriptions belong to a connection, are capped per connection (the oldest goes) and in all,
 * and are dropped when the connection closes. Everything is in memory: after a restart every
 * client connects again, subscribes again and reads history after its subscribe answer, so no
 * cursor needs to survive one.
 */
import { bindingsFor, bindPrompts, digestText } from '../../core/bindings.js';
import { isSessionGone } from '../../core/sessionDirectory.js';
import { HermesError } from '../../hermes/http.js';
import type { HermesMessagesPage, HermesRunEvent, HermesSession } from '../../hermes/types.js';
import { TERMINAL_RUN_EVENTS } from '../../hermes/types.js';
import { mapRow, textOf } from '../../mapping/transcript.js';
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
  /** A watched mapping not stored for this long is stored again, so the state keeps it (see `keepMapped`). */
  touchMs: number;
  /** How often a failed read for a run of the sidecar's is tried again. */
  runReadRetries: number;
  /** Sessions missing from one list read that Hermes is asked about (the rest wait for the next). */
  confirmsPerList: number;
  /** A missing session Hermes said is still there is asked about again after this long. */
  recheckMs: number;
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
  touchMs: 30_000,
  runReadRetries: 3,
  confirmsPerList: 4,
  recheckMs: 5 * 60_000,
  maxChars: 8_000,
};

/** Run events after which the head holds new rows of the run (see the module comment). */
const READ_ON_EVENTS = new Set(['tool.started', 'tool.completed', 'run.steered']);

const OWNER = 'events';


/** One connection's subscriptions. */
interface ConnectionSubs {
  /** Keys subscribed to, oldest first. */
  keys: Map<string, number>;
  /** Subscribes still waiting on their first read: key → the token of the latest one. */
  pending: Map<string, number>;
}

interface Watch {
  key: string;
  /** The Hermes session the cursor belongs to; null while the key has none. */
  sessionId: string | null;
  lineageRootId: string | null;
  /** Highest row id handed out or taken as the start; 0: every row of the session is new; null: not known yet. */
  cursor: number | null;
  /** A session Hermes said is gone: not read again while the key still maps it. */
  goneSessionId: string | null;
  /**
   * The session left the list (deleted, archived or hidden in Hermes) and the subscribers were told.
   * It is read again only for a run of the sidecar's, which shows it is there, or once it is listed.
   */
  unlisted: string | null;
  /** Reads until then are for a run of the sidecar's in the session. */
  runUntil: number;
  /**
   * The session was found by resolving the key, and the state did not keep the mapping (its map
   * was full): the watch holds it itself, and a missing mapping does not mean the key lost it.
   */
  unstored: boolean;
  /** Connection ids. */
  subscribers: Set<string>;
  /** Subscribed while the cursor was not known: told to read history once it is. */
  awaitingStart: Set<string>;
  /** Subscribes still waiting on their first read and not cancelled: the watch stays while there are any. */
  joining: number;
  /**
   * Where the watch was when the key lost its mapping without a deletion being seen: the mapping
   * may come back for the same conversation (the state evicted it, a history read found it again),
   * and the watch then goes on from its cursor rather than taking every row for new.
   */
  parked: { sessionId: string; lineageRootId: string | null; cursor: number; unlisted: boolean } | null;
  /** When the watch last stored its mapping again. */
  touchedAt: number;
  interval: number;
  dueAt: number;
  /** Extra read times, soonest first. */
  /** Extra reads, soonest first: `forRun` for a run of the sidecar's, `tries` how often it failed. */
  urgent: Array<{ at: number; forRun: boolean; tries: number }>;
  /** Bumped each time the list shows the session gone: a clock read that began before is not used. */
  listEpoch: number;
  /**
   * The key moved to another conversation and its subscribers have not been told yet: the first
   * read of the new one that gets through tells them, before any of its rows (any read-again notice
   * does).
   */
  switchPending: boolean;
  /** A read asked for by a run of the sidecar's is waiting to start (it may read a session off the list). */
  runNext: boolean;
  /** The directory refused the key (another key's session): the subscribe is refused with it. */
  refusal: MethodError | null;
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
  /**
   * Keys whose session this module saw go (key → Hermes id; bounded, oldest out): a new watch on
   * one does not read it again, nor ask Hermes to find it. Cleared when the list shows it again.
   */
  private readonly gone = new Map<string, { id: string; root: string }>();
  /**
   * Missing sessions Hermes was asked about (lineage root → when, and whether it said the session is
   * there; bounded): the ones asked longest ago go first, and one Hermes said is there is not asked
   * again for a while.
   */
  private readonly asked = new Map<string, { at: number; there: boolean }>();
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

  /** The list's first read is in: later reads are compared with it (tests). */
  get listStarted(): boolean {
    return this.snapshot !== null;
  }

  get currentListInterval(): number {
    return this.listInterval;
  }

  // ─── Subscriptions ─────────────────────────────────────────────────────────

  private subsOf(conn: Connection): ConnectionSubs {
    return conn.data(OWNER, () => ({ keys: new Map<string, number>(), pending: new Map<string, number>() }));
  }

  /** The watch was dropped (all its subscribers went) or the service is closing: what a read found is not used. */
  private stale(watch: Watch): boolean {
    return this.closed || this.watches.get(watch.key) !== watch;
  }

  /**
   * Subscribe a connection to a session. The subscription takes effect before the answer goes
   * out: the session's head is read first, so a row stored after that read is sent, and one
   * stored before it is in the history read Nerve makes once it has the answer.
   */
  async subscribe(conn: Connection, key: string): Promise<SubscribeAnswer> {
    if (this.closed) throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar is shutting down', { retryable: true });
    const subs = this.subsOf(conn);
    let watch = this.watches.get(key);
    if (!watch) {
      if (this.watches.size >= this.limits.maxWatches) {
        throw new MethodError(ErrorCodes.UNAVAILABLE, `too many sessions are watched (${this.limits.maxWatches}); close some tabs and try again`, { retryable: true });
      }
      watch = this.newWatch(key);
      this.watches.set(key, watch);
      this.ensureTicker();
    }
    // An unsubscribe, or a later subscribe, for this key while the read is out takes this one's
    // place. `joining` counts the subscribes not cancelled: a cancelled one keeps no watch alive, so
    // a read the watch has out is not used once nobody wants it
    const token = ++this.keyOrder;
    const replaced = subs.pending.has(key);
    subs.pending.set(key, token);
    if (!replaced) watch.joining += 1;
    await this.read(watch);
    const current = subs.pending.get(key) === token;
    if (current) {
      subs.pending.delete(key);
      watch.joining -= 1;
    }
    // The directory refuses the key for good (it names a session another key maps): so does the subscribe
    const refusal = watch.refusal;
    if (refusal) {
      this.dropIfUnwatched(watch);
      throw refusal;
    }
    if (!current || conn.phase === 'closed' || this.closed) {
      this.dropIfUnwatched(watch);
      return { subscribed: false, key };
    }
    watch.subscribers.add(conn.id);
    if (watch.cursor === null) watch.awaitingStart.add(conn.id);
    subs.keys.delete(key);
    subs.keys.set(key, ++this.keyOrder);
    // A connection keeps its newest subscriptions: a tab shows one session at a time
    while (subs.keys.size > this.limits.maxKeysPerConnection) {
      const oldest = subs.keys.keys().next().value as string;
      this.unsubscribe(conn, oldest);
    }
    this.startList();
    return { subscribed: true, key, agentId: this.ctx.agentId };
  }

  /** Drop a connection's subscription, or the one it is making; whether it had either. */
  unsubscribe(conn: Connection, key: string): boolean {
    const subs = this.subsOf(conn);
    const making = subs.pending.delete(key);
    const had = subs.keys.delete(key) || making;
    const watch = this.watches.get(key);
    if (watch) {
      if (making) watch.joining -= 1;
      watch.subscribers.delete(conn.id);
      watch.awaitingStart.delete(conn.id);
      this.dropIfUnwatched(watch);
    }
    return had;
  }

  private dropConnection(conn: Connection): void {
    const subs = this.subsOf(conn);
    for (const key of new Set([...subs.keys.keys(), ...subs.pending.keys()])) this.unsubscribe(conn, key);
  }

  private newWatch(key: string): Watch {
    return {
      key,
      sessionId: null,
      lineageRootId: null,
      cursor: null,
      goneSessionId: null,
      unlisted: null,
      runUntil: 0,
      unstored: false,
      parked: null,
      touchedAt: Date.now(),
      subscribers: new Set(),
      awaitingStart: new Set(),
      joining: 0,
      interval: this.settings.pollMs,
      dueAt: Date.now() + this.settings.pollMs,
      urgent: [],
      listEpoch: 0,
      switchPending: false,
      runNext: false,
      refusal: null,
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
  private read(watch: Watch, forRun = false): Promise<void> {
    // A run's read that joins one going on keeps its reason for the pass it asks for
    if (forRun) watch.runNext = true;
    if (watch.reading) {
      watch.again = true;
      return watch.reading;
    }
    const work = (async () => {
      let changed = false;
      // A key that keeps moving while it is read is read again a few times at most here; the clock
      // reads it after that
      let passes = 0;
      do {
        passes += 1;
        watch.again = false;
        // The extra reads due by now are met by this one; one due later is kept for a later read,
        // even if it falls due while this one is out (a settle read after a slow answer)
        const startedAt = Date.now();
        // A read queued for a run of the sidecar's keeps that reason when it is met late
        const met = watch.urgent.filter((u) => u.at <= startedAt);
        const forRun = met.some((u) => u.forRun) || watch.runNext;
        watch.runNext = false;
        const tries = met.reduce((most, u) => (u.forRun ? Math.max(most, u.tries) : most), 0);
        watch.urgent = watch.urgent.filter((u) => u.at > startedAt);
        try {
          if (await this.readOnce(watch, forRun)) changed = true;
        } catch (err) {
          this.ctx.log.debug('session head read failed', { sessionKey: watch.key, error: err });
          // A read for a run of the sidecar's that failed (Hermes unreachable for a moment) is tried
          // again, a few times, later each time: it may be the only read a session off the list gets
          if (forRun && !this.stale(watch) && tries < this.limits.runReadRetries) {
            this.readSoon(watch, this.limits.settleMs * 2 ** tries, true, tries + 1);
          }
        }
      } while (watch.again && passes < 3 && !this.stale(watch));
      const now = Date.now();
      watch.interval = watch.busy
        ? this.settings.pollMs
        : nextInterval(watch.interval, this.settings.pollMs, this.settings.pollMs * this.limits.headIdleFactor, changed);
      watch.dueAt = now + watch.interval;
    })();
    watch.reading = this.track(work.finally(() => { watch.reading = null; }));
    return watch.reading;
  }

  /**
   * Ask for a read `delayMs` from now (at once when it is 0 and no read is going on). `forRun`: the
   * read is for a run of the sidecar's, which may read a session that left the list.
   */
  private readSoon(watch: Watch, delayMs: number, forRun = false, tries = 0): void {
    if (this.closed) return;
    if (delayMs <= 0) {
      void this.read(watch, forRun);
      return;
    }
    const at = Date.now() + delayMs;
    if (watch.urgent.length >= this.limits.maxUrgent) return;
    watch.urgent.push({ at, forRun, tries });
    watch.urgent.sort((a, b) => a.at - b.at);
  }

  /** Send to the watch's subscribers. */
  private toSubscribers(watch: Watch, event: string, payload: unknown, only?: ReadonlySet<string>): void {
    for (const connId of only ?? watch.subscribers) {
      if (watch.subscribers.has(connId)) this.ctx.hub.sendTo(connId, event, payload);
    }
  }

  /** "This session's transcript changed in a way not sent row by row: read it again." */
  private notice(watch: Watch, only?: ReadonlySet<string>): void {
    // A notice to every subscriber is the one those waiting for the start need too, and the one a
    // conversation change owes them
    if (!only) {
      watch.awaitingStart.clear();
      watch.switchPending = false;
    }
    this.toSubscribers(watch, 'sessions.changed', { sessionKey: watch.key, agentId: this.ctx.agentId, phase: 'message', ts: Date.now() }, only);
  }

  /** The cursor is known now: subscribers that joined without one read history again. */
  private started(watch: Watch): void {
    if (watch.awaitingStart.size === 0) return;
    const waiting = new Set(watch.awaitingStart);
    watch.awaitingStart.clear();
    this.notice(watch, waiting);
  }

  /** Whether a send of the sidecar's in the session is being posted. */
  private posting(key: string): boolean {
    return this.ctx.state.sendsForSession(key).some((send) => send.status === 'posting');
  }

  /** The key still names the conversation a read began on (a newer live tip of it included). */
  private stillOn(watch: Watch, sessionId: string, lineage: string | null): boolean {
    const now = this.ctx.state.session(watch.key);
    if (!now) return watch.unstored;
    if (!now.sessionId) return false;
    return now.sessionId === sessionId || (lineage !== null && now.lineageRootId === lineage);
  }

  /** One head read; true when it found a change (or took the start, which keeps the base interval). */
  private async readOnce(watch: Watch, queuedForRun = false): Promise<boolean> {
    const forRun = queuedForRun || Date.now() <= watch.runUntil;
    let entry: { sessionId: string | null; lineageRootId: string | null } | null = this.ctx.state.session(watch.key);
    if (entry) {
      watch.unstored = false;
    } else if (watch.unstored && watch.sessionId) {
      entry = { sessionId: watch.sessionId, lineageRootId: watch.lineageRootId };
    } else if (watch.cursor === null && !this.gone.has(watch.key)) {
      // A direct key from before the sidecar: find its session. A failure (Hermes unreachable)
      // propagates, so the cursor stays unknown and the next read tries again
      try {
        entry = await this.ctx.directory.resolve(watch.key);
        watch.refusal = null;
      } catch (err) {
        if (err instanceof MethodError && err.code === ErrorCodes.INVALID_REQUEST) watch.refusal = err;
        throw err;
      }
      if (this.stale(watch)) return false;
      watch.unstored = Boolean(entry?.sessionId) && !this.ctx.state.session(watch.key);
    }
    const sessionId = entry?.sessionId ?? null;
    // A key whose mapping records the deletion (a history read's 404, methods/chat.ts rememberGone)
    const tombstoned = entry !== null && !sessionId;
    if (!sessionId || sessionId === watch.goneSessionId || sessionId === this.gone.get(watch.key)?.id) {
      return this.noSession(watch, sessionId, tombstoned);
    }
    const parked = watch.parked;
    watch.parked = null;
    if (watch.sessionId === null && parked && (parked.sessionId === sessionId || (parked.lineageRootId !== null && parked.lineageRootId === entry!.lineageRootId))) {
      // The mapping came back for the conversation the watch was on: go on from where it was
      watch.sessionId = parked.sessionId;
      watch.lineageRootId = parked.lineageRootId;
      watch.cursor = parked.cursor;
      if (parked.unlisted) watch.unlisted = parked.sessionId;
    }
    if (watch.sessionId !== sessionId) {
      const was = watch.sessionId;
      const rotated = watch.sessionId !== null && entry!.lineageRootId !== null && entry!.lineageRootId === watch.lineageRootId;
      // Another conversation under the key (main started over, a reset): its rows are all new
      if (watch.sessionId !== null && !rotated) {
        watch.cursor = 0;
        watch.switchPending = true;
      }
      watch.sessionId = sessionId;
      watch.lineageRootId = entry!.lineageRootId;
      // A rotation is the same conversation under a new id: it stays off the list as it was
      if (!rotated) watch.unlisted = null;
      else if (watch.unlisted !== null && watch.unlisted === was) watch.unlisted = sessionId;
    }
    // It left the list and its subscribers were told: no clock reads of it
    if (watch.unlisted === sessionId && !forRun) return false;

    // A send of the sidecar's is being posted: Hermes may hold its prompt already, but the prompt
    // cannot be bound to the send before Hermes answers the POST. Wait for that, so the row goes
    // out carrying its idempotency key, as chat.history will show it.
    if (watch.cursor !== null && this.posting(watch.key)) {
      this.readSoon(watch, this.limits.postingWaitMs);
      return false;
    }

    const lineage = watch.lineageRootId;
    const listEpoch = watch.listEpoch;
    let page: HermesMessagesPage;
    try {
      page = await this.ctx.hermes.sessions.messages(sessionId, { limit: this.limits.headRows });
    } catch (err) {
      if (!isSessionGone(err)) throw err;
      if (this.stale(watch)) return false;
      // The key moved to another session while the read was out: the 404 is about the one it left
      const now = this.ctx.state.session(watch.key);
      if (now?.sessionId && !this.stillOn(watch, sessionId, lineage)) {
        watch.again = true;
        return false;
      }
      watch.unstored = false;
      // Deleted in Hermes: say so once, and do not ask again (Hermes fences a deleted id: it never
      // comes back, surprise 21 of the captures). The key's mapping records the deletion, as after a
      // history read's 404, so the history read the notice brings answers without asking Hermes
      this.markGone(watch.key, sessionId, lineage);
      // Recorded too when the mapping went while the read was out (the state evicted it); a key mapped
      // to another session meanwhile keeps that (rememberGone leaves a mapped key alone)
      if (this.ctx.directory.forget(watch.key, sessionId) || !this.ctx.state.session(watch.key)) {
        this.ctx.directory.rememberGone(watch.key, sessionId);
      }
      const told = watch.unlisted === sessionId;
      watch.goneSessionId = sessionId;
      watch.sessionId = null;
      watch.lineageRootId = null;
      watch.unlisted = null;
      watch.cursor = 0;
      if (!told) this.notice(watch);
      this.started(watch);
      return true;
    }
    if (this.stale(watch) || watch.sessionId !== sessionId) return false;
    // The list showed the session gone while a clock read was out: the page may predate a deletion,
    // and the subscribers were told to read history. A read for a run of the sidecar's still counts
    if (watch.listEpoch !== listEpoch && !forRun) return false;
    // The key moved to another conversation, or lost it, while the read was out: the page is not
    // its own any more. Nothing of it is sent or kept; the key is read again as it is now
    if (!this.stillOn(watch, sessionId, lineage)) {
      watch.again = true;
      return false;
    }
    // A send began posting while the read was out: its prompt may be in the page, not bound yet
    if (watch.cursor !== null && this.posting(watch.key)) {
      this.readSoon(watch, this.limits.postingWaitMs);
      return false;
    }
    // An answer shows Hermes serves the session by id, not that it is listed again: a session
    // that left the list stays off the clock until the list shows it (or a run of the sidecar's)
    this.keepMapped(watch);
    // Compression moved the conversation to a new id: record it as a history read does
    if (page.sessionId !== sessionId) {
      this.ctx.directory.noteSessionId(watch.key, page.sessionId, sessionId);
      if (watch.unlisted === sessionId) watch.unlisted = page.sessionId;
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
    // The conversation changed under the key since the last read that got through: say so first
    const switched = watch.switchPending;
    if (switched) this.notice(watch);
    if (outcome.rows.length === 0) return switched;
    // Bind prompts of the sidecar's own sends first, so a row carries what chat.history would show:
    // only with evidence it is the send's own, a page that reaches the conversation's start counting
    // as such (core/bindings.ts bindPrompts)
    bindPrompts(this.ctx.state, watch.key, page.rows, { complete: !page.hasMore });
    const bindings = bindingsFor(this.ctx.state, watch.key);
    if (this.unclaimedPrompt(watch.key, outcome.rows, bindings)) {
      // A prompt that may be a send's but could not be bound from this page would go out without its
      // idempotency key, and Nerve would show it twice: a history read binds it with more rows
      if (!switched) this.notice(watch);
      return true;
    }
    this.deliver(watch, outcome.rows, bindings);
    return true;
  }

  /**
   * The key maps no session now (main before its first send, one Hermes deleted): rows of one that
   * comes are all new. Subscribers are told once that the one they saw went, unless they were told
   * already when it left the list.
   */
  private noSession(watch: Watch, sessionId: string | null, tombstoned = false): boolean {
    const had = watch.sessionId;
    const starting = watch.cursor === null;
    const unlisted = had !== null && watch.unlisted === had;
    // The mapping records the deletion (a history read's 404): deleted
    if (had !== null && tombstoned) this.markGone(watch.key, had, watch.lineageRootId);
    // The mapping went with no deletion recorded (the state evicted it; an archived session's too):
    // keep where the watch was, and whether the session had left the list, until it comes back for
    // the same conversation. Reads while it is still gone keep it; a recorded deletion drops it
    if (tombstoned || sessionId) watch.parked = null;
    else if (had !== null && watch.cursor !== null) {
      watch.parked = { sessionId: had, lineageRootId: watch.lineageRootId, cursor: watch.cursor, unlisted };
    }
    if (had !== null && !unlisted) this.notice(watch);
    if (!sessionId) watch.goneSessionId = null;
    watch.sessionId = null;
    watch.lineageRootId = null;
    watch.unlisted = null;
    watch.unstored = false;
    if (starting || had !== null) watch.cursor = 0;
    this.started(watch);
    return had !== null || starting;
  }

  /**
   * Store a watched mapping again now and then. The state evicts the direct mappings stored longest
   * ago when its map is full (state/store.ts `evictSession`); one a tab follows is kept recent, so it
   * is not the one to go. Done at most every `touchMs`, so the state file is not rewritten per read.
   */
  private keepMapped(watch: Watch): void {
    const now = Date.now();
    if (now - watch.touchedAt < this.limits.touchMs) return;
    watch.touchedAt = now;
    const entry = this.ctx.state.session(watch.key);
    if (!entry?.sessionId || this.ctx.keys.isMain(watch.key)) return;
    try {
      this.ctx.state.putSession({ ...entry });
    } catch (err) {
      this.ctx.log.debug('could not keep a watched mapping', { sessionKey: watch.key, error: err });
    }
  }

  private markGone(key: string, sessionId: string, lineageRootId: string | null): void {
    this.gone.delete(key);
    this.gone.set(key, { id: sessionId, root: lineageRootId ?? sessionId });
    if (this.gone.size > this.limits.maxWatches * 4) this.gone.delete(this.gone.keys().next().value as string);
  }

  /**
   * Whether one of `rows` is a prompt (a user row, not a steer) with the words of a send of the
   * sidecar's that Hermes took and that is not bound to a row yet, above that send's floor, and that
   * the bindings do not mark as a prompt: it may be that send's, unproven.
   */
  private unclaimedPrompt(key: string, rows: HermesMessagesPage['rows'], bindings: ReturnType<typeof bindingsFor>): boolean {
    // Hermes took it, or may have: a POST that got no answer can still have stored the prompt
    const open = this.ctx.state.sendsForSession(key).filter((send) => send.userRowId === null
      && (send.hermesRunId !== null || (send.status === 'lost' && send.postAttempted === true)));
    if (open.length === 0) return false;
    for (const row of rows) {
      if (row.role !== 'user' || row.display_kind === 'steer' || bindings(row.id)?.promptOf) continue;
      const digest = digestText(textOf(row.content));
      if (open.some((send) => send.textDigest === digest && row.id > (send.floorRowId ?? 0))) return true;
    }
    return false;
  }

  private deliver(watch: Watch, rows: HermesMessagesPage['rows'], bindings: ReturnType<typeof bindingsFor>): void {
    for (const row of rows) {
      const message = mapRow(row, { maxChars: this.limits.maxChars, bindings, scrub: this.ctx.scrub });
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
    const due: Array<{ watch: Watch; at: number }> = [];
    for (const watch of this.watches.values()) {
      if (watch.subscribers.size === 0) continue;
      const busy = this.ctx.runs.isBusy(watch.key);
      if (busy && !watch.busy) {
        // A send of the sidecar's was taken in this session: chase its prompt
        for (const ms of this.limits.promptChaseMs) this.readSoon(watch, Math.max(1, ms), true);
      }
      if (busy) this.forRun(watch);
      watch.busy = busy;
      // The key moved to another session or lost it (a history read found it deleted, a reset):
      // read now, so its subscribers hear of it at once (a key that lost it costs no request)
      const mapped = this.ctx.state.session(watch.key)?.sessionId ?? null;
      const moved = watch.sessionId !== null && !watch.unstored && mapped !== watch.sessionId;
      if (watch.reading) continue;
      const at = moved ? Number.NEGATIVE_INFINITY : Math.min(watch.dueAt, watch.urgent[0]?.at ?? Number.POSITIVE_INFINITY);
      if (at <= now) due.push({ watch, at });
    }
    // The ones due longest start first, so every due session gets a read within a few ticks
    due.sort((x, y) => x.at - y.at);
    for (const { watch } of due.slice(0, this.limits.readsPerTick)) void this.read(watch);
  }

  /** Reads for a while from now are for a run of the sidecar's: the session is there. */
  private forRun(watch: Watch): void {
    watch.runUntil = Math.max(watch.runUntil, Date.now() + this.limits.settleMs + 2 * this.limits.tickMs);
  }

  private onRunEvent(runId: string, sessionKey: string, event: HermesRunEvent, replayed: boolean): void {
    if (replayed || this.closed) return;
    const watch = this.watches.get(sessionKey);
    if (!watch || watch.subscribers.size === 0) return;
    this.forRun(watch);
    const first = !this.seenRuns.has(runId);
    if (first) {
      this.seenRuns.add(runId);
      if (this.seenRuns.size > 256) this.seenRuns.delete(this.seenRuns.values().next().value as string);
    }
    if (first || READ_ON_EVENTS.has(event.event) || TERMINAL_RUN_EVENTS.has(event.event)) this.readSoon(watch, 0, true);
    if (TERMINAL_RUN_EVENTS.has(event.event)) this.readSoon(watch, this.limits.settleMs, true);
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
    if (this.listTimer) {
      clearTimeout(this.listTimer);
      this.timers.delete(this.listTimer);
    }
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
    // The keys mapped when the read began: one that loses its mapping while the read is out (a
    // history read found it deleted, sessions.delete) is not mapped again from the late answer
    const mappedAtStart = new Map<string, string>();
    for (const entry of this.ctx.state.allSessions()) {
      if (entry.sessionId) mappedAtStart.set(entry.sessionId, entry.key);
      if (entry.lineageRootId) mappedAtStart.set(entry.lineageRootId, entry.key);
    }
    // The first read is the start: the next one comes after the base interval
    let changed = this.snapshot === null;
    try {
      // The sessions `sessions.list` shows: hidden, archived and delegate children left out, and the
      // sessions the sidecar keeps out of the list (a group's throwaway sessions, one being made).
      // `truncated`: Hermes holds more than were shown, or may; `oldestActive`: the activity stamp of
      // the oldest unpinned session the read went through, the sessions left out included
      const { sessions: visible, truncated, oldestActive } = await this.ctx.directory.listHermesPage();
      if (generation !== this.listGeneration || this.closed) return;
      const previous = this.snapshot;
      const next = snapshotOf(visible, (session) => this.keyOf(session, previous, mappedAtStart));
      if (this.snapshot) {
        const watched = (key: string) => (this.watches.get(key)?.subscribers.size ?? 0) > 0;
        const listed = new Set(next.keys());
        const found = diffSnapshots(this.snapshot, next, { complete: !truncated, oldestActive, watched });
        const { changes, gone } = await this.confirmMissing(found, previous!, next);
        // Stopped or closed while Hermes was asked: nothing it said is kept or told
        if (generation !== this.listGeneration || this.closed) return;
        this.settleAsked(listed, next);
        for (const { key, id, rootId } of gone) {
          // Deleted in Hermes: recorded for the key as a read's 404 is (a key mapped elsewhere keeps that)
          this.markGone(key, id, rootId);
          if (this.ctx.directory.forget(key, id) || !this.ctx.state.session(key)) this.ctx.directory.rememberGone(key, id);
        }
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

  /**
   * The changes with each `missing` session settled by asking Hermes for it (`GET /api/sessions/{id}`,
   * api_server.py:2625). A missing session is not proof of anything: the list may be incomplete.
   * - 404: deleted. Told as `deleted`; returned in `gone`, to be recorded for the key once the
   *   caller has checked the read still counts.
   * - archived or hidden: it left the list. Told as `deleted` (gone from the list), as before.
   * - there: only skipped by the read. Kept in the next snapshot, so it is no news when it shows
   *   again, and not asked about again for `recheckMs`.
   * - no answer, or past `confirmsPerList`: undecided. Kept, and judged again on the next read.
   * The ones asked longest ago (never asked first) are asked first, so failures cannot starve others.
   * Nothing here changes the state: the caller does, if the read still counts.
   */
  private async confirmMissing(changes: ListChange[], before: ListSnapshot, next: ListSnapshot): Promise<{ changes: ListChange[]; gone: Array<{ key: string; id: string; rootId: string }> }> {
    const out: ListChange[] = [];
    const gone: Array<{ key: string; id: string; rootId: string }> = [];
    const now = Date.now();
    const missing: ListChange[] = [];
    for (const change of changes) {
      if (change.kind === 'missing') missing.push(change);
      else out.push(change);
    }
    const lastAsked = (change: ListChange) => this.asked.get(change.rootId)?.at ?? Number.NEGATIVE_INFINITY;
    missing.sort((x, y) => lastAsked(x) - lastAsked(y));
    let budget = this.limits.confirmsPerList;
    for (const change of missing) {
      const was = before.get(change.rootId);
      if (!was) continue;
      const known = this.asked.get(change.rootId);
      if (budget <= 0 || this.closed || (known?.there === true && now - known.at < this.limits.recheckMs)) {
        next.set(change.rootId, was);
        continue;
      }
      budget -= 1;
      try {
        const session = await this.ctx.hermes.sessions.get(was.id);
        if (session.archived === true || session.hidden === true) {
          out.push({ ...change, kind: 'deleted' });
        } else {
          next.set(change.rootId, was);
          this.noteAsked(change.rootId, true);
        }
      } catch (err) {
        if (err instanceof HermesError && err.status === 404) {
          gone.push({ key: change.key, id: was.id, rootId: change.rootId });
          out.push({ ...change, kind: 'deleted' });
        } else {
          next.set(change.rootId, was);
          this.noteAsked(change.rootId, false);
        }
      }
    }
    return { changes: out, gone };
  }

  private noteAsked(rootId: string, there: boolean): void {
    this.asked.delete(rootId);
    this.asked.set(rootId, { at: Date.now(), there });
    while (this.asked.size > this.limits.maxWatches * 16) this.asked.delete(this.asked.keys().next().value as string);
  }

  /** Forget what was asked about sessions the list shows again, or that are no longer kept at all. */
  private settleAsked(listed: ReadonlySet<string>, next: ListSnapshot): void {
    for (const rootId of [...this.asked.keys()]) if (listed.has(rootId) || !next.has(rootId)) this.asked.delete(rootId);
  }

  /**
   * The Nerve key of a listed session, as `sessions.list` names it; null when it cannot be named now.
   * A session this module saw mapped before (in the last list, or mapped when this read began) and
   * that has no mapping now was deleted or forgotten while the list was read (sessions.delete, a
   * history read's 404): it keeps its key here and is not mapped again, which `directory.keyFor`
   * would do. Only a session new to the list and to the map is named that way.
   */
  private keyOf(session: HermesSession, previous: ListSnapshot | null, mappedAtStart: ReadonlyMap<string, string>): string | null {
    const root = session._lineage_root_id || session.id;
    const mapped = this.ctx.state.sessionByHermesId(session.id) ?? this.ctx.state.sessionByHermesId(root);
    if (mapped) return mapped.key;
    const known = previous?.get(root)?.key ?? mappedAtStart.get(session.id) ?? mappedAtStart.get(root);
    if (known) return known;
    try {
      return this.ctx.directory.keyFor(session);
    } catch {
      return null;
    }
  }

  private applyListChange(change: ListChange): void {
    // A deletion Hermes confirmed stays: it fences a deleted id, so a list showing that session is
    // an answer taken before the deletion, and nothing in it is acted on. Another session under the
    // key clears it
    const gone = this.gone.get(change.key);
    const sameAsGone = gone !== undefined && (gone.root === change.rootId || gone.id === change.rootId);
    if (change.kind !== 'deleted' && sameAsGone) return;
    if (change.kind !== 'deleted' && gone) this.gone.delete(change.key);
    const watch = this.watches.get(change.key);
    if (change.kind === 'created' || change.kind === 'patched' || change.kind === 'deleted') {
      const reason = change.kind === 'created' ? 'create' : change.kind === 'patched' ? 'patch' : 'delete';
      this.ctx.hub.broadcast(
        'sessions.changed',
        { sessionKey: change.key, agentId: this.ctx.agentId, reason, ts: Date.now() },
        (conn) => scopeAllows(conn.scopes, 'operator.read'),
      );
    }
    if (!watch || watch.subscribers.size === 0) return;
    if (change.kind === 'deleted') {
      // The session the watch is on left the list: deleted in Hermes, or archived or hidden. Its
      // subscribers are told once to read history, which tells the two apart, and it is not read
      // here from now on (no 404 to fetch: the list said enough)
      const on = watch.sessionId !== null && (watch.lineageRootId ?? watch.sessionId) === change.rootId;
      if (on && watch.unlisted !== watch.sessionId) {
        watch.unlisted = watch.sessionId;
        watch.listEpoch += 1;
        this.notice(watch);
      }
      return;
    }
    // Listed (again): read as before, a parked watch of the same conversation included. A watched
    // session that changed is read now, not at the next tick
    if (watch.unlisted !== null) watch.unlisted = null;
    if (watch.parked && (watch.parked.lineageRootId ?? watch.parked.sessionId) === change.rootId) watch.parked.unlisted = false;
    this.readSoon(watch, 0);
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
    this.gone.clear();
    this.asked.clear();
  }
}

/** Whether a subscribe call's params ask for something the sidecar cannot give (see events.ts). */
export function unsupportedSubscribeField(params: Readonly<Record<string, unknown>>): string | null {
  for (const field of ['mode', 'includeApprovals', 'includeLiveToolOutput', 'initialHistory']) {
    if (params[field] !== undefined && params[field] !== null) return field;
  }
  return null;
}
