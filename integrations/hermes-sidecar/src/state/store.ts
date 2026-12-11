/**
 * The sidecar's persistent state, one JSON file under HERMES_SIDECAR_STATE_DIR:
 *
 * - `sessions`, the session-key map: Nerve session key → Hermes session (its current id, which
 *   compression rotates, and the lineage root that stays), plus the newest Hermes row bound to a send.
 * - `sends`, the send map: idempotency key (= the run id Nerve sees) → session, Hermes run id,
 *   a digest of the prompt, status, and the Hermes row ids the run wrote. The prompt itself is
 *   kept only until Hermes has taken it (a queued send, or a POST whose answer was lost), so a
 *   restarted sidecar can still post it; then only the digest stays.
 * - `runs`, the run registry: runs not settled yet, with the last Hermes event seq handled, so a
 *   restarted sidecar can resume each stream where it stopped.
 *
 * Writes are atomic and debounced; `flush()` forces one (before a send is acknowledged or posted,
 * and at shutdown). Every table is bounded: settled sends are pruned oldest first; a session
 * mapping is evicted only when Hermes can give it back (a `direct:` key, found again from Hermes
 * by its session id or slug), and a mapping that cannot be rebuilt is refused when the map is
 * full rather than evicted, so a conversation never silently changes session. The main key is
 * always kept. The file holds no credential: nothing that writes here is ever given the Hermes
 * key or the sidecar token.
 */
import path from 'node:path';
import type { Logger } from '../log.js';
import { ErrorCodes, MethodError } from '../protocol/frames.js';
import { ensurePrivateDir, ensurePrivateFile, readJsonFile, removeStaleTemps, writeFileAtomic } from './atomic.js';

export const STATE_VERSION = 1;
export const STATE_FILE = 'state.json';

export interface SessionMapEntry {
  key: string;
  /** The Hermes session id the conversation lives in now; null until the first send creates it. */
  sessionId: string | null;
  /** The compression lineage root: stays the same when `sessionId` rotates. */
  lineageRootId: string | null;
  /** An `X-Hermes-Session-Key` the sidecar declared for this conversation, if any (HS-01). */
  hermesSessionKey: string | null;
  createdBySidecar: boolean;
  /** The newest Hermes row id bound to a send in this session. */
  lastBoundRowId: number;
  updatedAt: number;
  /**
   * The Hermes session this key had before Hermes deleted it (a tombstone; `sessionId` is null).
   * History reports it changed, so a tab still showing it starts over.
   */
  goneSessionId?: string | null;
}

export type SendStatus =
  | 'queued'
  | 'posting'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'interrupted'
  | 'lost';

export const SETTLED_SEND_STATUSES: ReadonlySet<SendStatus> = new Set(['completed', 'cancelled', 'failed', 'interrupted', 'lost']);

export interface SendRecord {
  /** The idempotency key Nerve sent; also the run id Nerve sees. */
  key: string;
  sessionKey: string;
  sessionId: string | null;
  hermesRunId: string | null;
  /** sha256 of the prompt text (hex, 32 chars), to find its row in Hermes' transcript. */
  textDigest: string;
  /** The prompt, only while Hermes has not taken it yet; null after. */
  pendingText: string | null;
  status: SendStatus;
  createdAt: number;
  endedAt: number | null;
  /** The Hermes row of the prompt, once found. */
  userRowId: number | null;
  /** The newest Hermes row the run wrote, once read back. */
  lastRowId: number | null;
  /** The reply row that ended the run, if it ended with one. */
  terminalRowId: number | null;
  /**
   * The newest Hermes row in the session before this send was posted: the send's own rows are
   * newer, so an older turn with the same words is never taken for its prompt. Null until known.
   */
  floorRowId?: number | null;
  /** A POST for this send was made at least once: Hermes may hold it, whatever came back. */
  postAttempted?: boolean;
  /**
   * What its first POST asked Hermes for, beyond the prompt: a resend of a send whose answer was
   * lost repeats it as it was. Hermes replays a reused Idempotency-Key only for the same body, and
   * answers a different one with 409 `idempotency_key_conflict` (api_server_runs.py:805
   * `_handle_runs`); a rotated session id in it is resolved to the live tip (:664
   * `_resolve_live_session_id`). Null until posted.
   */
  posted?: PostedRun | null;
  /**
   * The lineage root of the conversation the send was posted to (SessionMapEntry.lineageRootId):
   * compaction can rotate the session id, never the root, so this tells the same conversation from
   * a new one after a reset.
   */
  lineageRootId?: string | null;
  /** Why a send acknowledged as queued failed before Hermes took it (scrubbed, short). */
  error?: string | null;
}

/** The request of a send's first POST, beyond the prompt and the key (`SendRecord.posted`). */
export interface PostedRun {
  /** The Hermes session it was posted to (`session_id`). */
  sessionId: string;
  model?: string;
  provider?: string;
  modelOptions?: Record<string, unknown>;
}

export interface RunRecord {
  runId: string;
  hermesRunId: string;
  sessionKey: string;
  /** The last Hermes event seq handled; -1 before the first. */
  lastSeq: number;
  /** The last frame seq sent for the run, so a resumed run never numbers a frame lower. */
  frameSeq?: number;
  startedAt: number;
  /** Run listeners were told the run ended: a later process tells them again marked `replayed`. */
  endNotified?: boolean;
}

export interface StateLimits {
  maxSessions: number;
  maxSends: number;
  maxRuns: number;
  /** Keys of pruned sends remembered (`retiredSend`), oldest dropped first. */
  maxRetired: number;
}

export const DEFAULT_LIMITS: StateLimits = { maxSessions: 2_000, maxSends: 5_000, maxRuns: 256, maxRetired: 20_000 };

/**
 * How long the key of a pruned send is remembered: Hermes' own idempotency window
 * (gateway/platforms/api_server_run_idempotency.py:62-63). A resend within it is answered here as
 * settled, without a POST.
 */
export const RETIRED_KEY_MS = 24 * 60 * 60 * 1000;

/** What is remembered of a pruned send (`SidecarState.retiredSend`). */
export interface RetiredSend {
  sessionKey: string;
  /** Its POST got no answer: Hermes may never have had it, so a resend must reach Hermes. */
  unanswered?: boolean;
  /** For an unanswered send: the Hermes session it was posted to. */
  sessionId?: string | null;
  /** For an unanswered send: that session's lineage root (SendRecord.lineageRootId), when known. */
  lineageRootId?: string | null;
  /** For an unanswered send: its floor (SendRecord.floorRowId), so its prompt still binds when sent again. */
  floorRowId?: number | null;
  /** For an unanswered send: what its first POST asked for (SendRecord.posted), to repeat it as it was. */
  posted?: PostedRun | null;
  /** For an unanswered send: the digest of its prompt (SendRecord.textDigest): a resend must send the same words. */
  textDigest?: string | null;
}

const SEND_STATUSES = new Set<SendStatus>(['queued', 'posting', 'running', 'completed', 'cancelled', 'failed', 'interrupted', 'lost']);

function isString(value: unknown, max = 1024): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function nullableString(value: unknown, max = 1024): string | null {
  return isString(value, max) ? value : null;
}

function rowId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function loadSession(key: string, value: unknown): SessionMapEntry | null {
  const v = asRecord(value);
  if (!v || !isString(key, 512)) return null;
  return {
    key,
    sessionId: nullableString(v.sessionId),
    lineageRootId: nullableString(v.lineageRootId),
    hermesSessionKey: nullableString(v.hermesSessionKey, 256),
    createdBySidecar: v.createdBySidecar === true,
    lastBoundRowId: rowId(v.lastBoundRowId) ?? 0,
    updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0,
    goneSessionId: nullableString(v.goneSessionId),
  };
}

function loadSend(key: string, value: unknown): SendRecord | null {
  const v = asRecord(value);
  if (!v || !isString(key, 512) || !isString(v.sessionKey, 512) || !isString(v.textDigest, 64)) return null;
  const status = SEND_STATUSES.has(v.status as SendStatus) ? v.status as SendStatus : 'lost';
  return {
    key,
    sessionKey: v.sessionKey,
    sessionId: nullableString(v.sessionId),
    hermesRunId: nullableString(v.hermesRunId, 256),
    textDigest: v.textDigest,
    pendingText: typeof v.pendingText === 'string' ? v.pendingText : null,
    status,
    createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
    endedAt: typeof v.endedAt === 'number' ? v.endedAt : null,
    userRowId: rowId(v.userRowId),
    lastRowId: rowId(v.lastRowId),
    terminalRowId: rowId(v.terminalRowId),
    floorRowId: floorRowId(v.floorRowId),
    postAttempted: v.postAttempted === true,
    ...(v.posted !== undefined ? { posted: loadPosted(v.posted) } : {}),
    ...(typeof v.lineageRootId === 'string' ? { lineageRootId: nullableString(v.lineageRootId) } : {}),
    ...(typeof v.error === 'string' ? { error: v.error.slice(0, 2_000) } : {}),
  };
}

function floorRowId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function loadPosted(value: unknown): PostedRun | null {
  const v = asRecord(value);
  if (!v || !isString(v.sessionId)) return null;
  const options = asRecord(v.modelOptions);
  return {
    sessionId: v.sessionId,
    ...(isString(v.model) ? { model: v.model } : {}),
    ...(isString(v.provider) ? { provider: v.provider } : {}),
    ...(options ? { modelOptions: options } : {}),
  };
}

function loadRun(runId: string, value: unknown): RunRecord | null {
  const v = asRecord(value);
  if (!v || !isString(runId, 512) || !isString(v.hermesRunId, 256) || !isString(v.sessionKey, 512)) return null;
  return {
    runId,
    hermesRunId: v.hermesRunId,
    sessionKey: v.sessionKey,
    lastSeq: typeof v.lastSeq === 'number' && Number.isInteger(v.lastSeq) ? v.lastSeq : -1,
    frameSeq: typeof v.frameSeq === 'number' && Number.isInteger(v.frameSeq) && v.frameSeq >= 0 ? v.frameSeq : 0,
    startedAt: typeof v.startedAt === 'number' ? v.startedAt : 0,
    ...(v.endNotified === true ? { endNotified: true } : {}),
  };
}

/** A mapping Hermes can give back after it is evicted: a `direct:` key names its session. */
export function isReconstructibleKey(key: string): boolean {
  return /^agent:[^:]+:direct:./.test(key);
}

function isMainKey(key: string): boolean {
  return /^agent:[^:]+:main$/.test(key);
}

/**
 * A persistent key → value table of one owner (a method group, the tools, the hardening), kept in
 * the state file under `ext.<owner>`: HS-01's per-session model, HS-07's poll cursors, and so on.
 * Bounded (oldest set first is dropped); values are JSON and never hold a credential.
 */
export interface ExtensionTable<T> {
  get(key: string): T | null;
  set(key: string, value: T): void;
  delete(key: string): void;
  keys(): string[];
  entries(): Array<[string, T]>;
  clear(): void;
  readonly size: number;
}

export interface ExtensionOptions<T> {
  /** Entries kept; the oldest set is dropped past it. Default 1000. */
  maxEntries?: number;
  /** Checks a value read back from the file; null drops it. Default: kept as it is. */
  parse?: (value: unknown) => T | null;
}

const OWNER_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** Writes the serialized state to its file (atomically); replaceable in tests. */
export type StateWriter = (file: string, data: string) => Promise<void>;

export class SidecarState {
  private readonly sessions = new Map<string, SessionMapEntry>();
  private readonly sends = new Map<string, SendRecord>();
  private readonly runs = new Map<string, RunRecord>();
  /**
   * Idempotency keys of pruned sends: key → its session key, when it was pruned, and for a send whose
   * POST got no answer (`unanswered`) the Hermes session it was posted to.
   */
  private readonly retired = new Map<string, RetiredSend & { at: number }>();
  /** The last reservation order handed out (`nextCreatedAt`), kept on disk so it never goes back. */
  private lastCreatedAt = 0;
  /** Extension tables opened in this process, and ones read from the file but not opened yet. */
  private readonly extensions = new Map<string, { table: Map<string, unknown>; max: number }>();
  private readonly extensionsRaw = new Map<string, Record<string, unknown>>();
  private readonly file: string;
  private readonly log: Logger;
  private readonly limits: StateLimits;
  private readonly debounceMs: number;
  private readonly writer: StateWriter;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;
  private closed = false;
  /** Set when close begins: from then on no write is admitted but close's own last one. */
  private closing: Promise<void> | null = null;

  private constructor(file: string, log: Logger, limits: StateLimits, debounceMs: number, writer: StateWriter) {
    this.file = file;
    this.log = log;
    this.limits = limits;
    this.debounceMs = debounceMs;
    this.writer = writer;
  }

  /**
   * Open (or create) the state under `dir`. A corrupt file is moved aside and the state starts
   * empty. The directory is set to 0700 and the file to 0600, also when they existed with wider
   * modes; when that fails, opening fails (PrivacyError).
   */
  static async open(dir: string, options: { log: Logger; limits?: Partial<StateLimits>; debounceMs?: number; writer?: StateWriter }): Promise<SidecarState> {
    await ensurePrivateDir(dir);
    const file = path.join(dir, STATE_FILE);
    await ensurePrivateFile(file);
    await removeStaleTemps(file);
    const state = new SidecarState(file, options.log, { ...DEFAULT_LIMITS, ...options.limits }, options.debounceMs ?? 250, options.writer ?? writeFileAtomic);
    const read = await readJsonFile(file);
    if (read.kind === 'corrupt') {
      options.log.warn('state file did not parse; moved it aside and started empty', { movedTo: read.movedTo });
    } else if (read.kind === 'ok') {
      state.load(read.value);
    }
    return state;
  }

  private load(value: unknown): void {
    const root = asRecord(value);
    if (!root || root.version !== STATE_VERSION) {
      this.log.warn('state file has an unknown version; starting empty');
      return;
    }
    for (const [key, entry] of Object.entries(asRecord(root.sessions) ?? {})) {
      const loaded = loadSession(key, entry);
      if (loaded) this.sessions.set(key, loaded);
    }
    for (const [key, entry] of Object.entries(asRecord(root.sends) ?? {})) {
      const loaded = loadSend(key, entry);
      if (loaded) {
        this.sends.set(key, loaded);
        this.lastCreatedAt = Math.max(this.lastCreatedAt, loaded.createdAt);
      }
    }
    if (typeof root.lastCreatedAt === 'number' && Number.isFinite(root.lastCreatedAt)) this.lastCreatedAt = Math.max(this.lastCreatedAt, root.lastCreatedAt);
    for (const [key, entry] of Object.entries(asRecord(root.runs) ?? {})) {
      const loaded = loadRun(key, entry);
      if (loaded) this.runs.set(key, loaded);
    }
    const now = Date.now();
    for (const [key, value] of Object.entries(asRecord(root.retired) ?? {})) {
      const v = asRecord(value);
      if (!v || !isString(key, 512) || !isString(v.sessionKey, 512) || typeof v.at !== 'number' || now - v.at > RETIRED_KEY_MS) continue;
      this.retired.set(key, {
        sessionKey: v.sessionKey, at: v.at,
        ...(v.unanswered === true ? {
          unanswered: true, sessionId: nullableString(v.sessionId), lineageRootId: nullableString(v.lineageRootId),
          floorRowId: floorRowId(v.floorRowId), posted: loadPosted(v.posted),
          textDigest: nullableString(v.textDigest),
        } : {}),
      });
    }
    for (const [owner, table] of Object.entries(asRecord(root.ext) ?? {})) {
      const entries = asRecord(table);
      if (OWNER_RE.test(owner) && entries) this.extensionsRaw.set(owner, entries);
    }
  }

  // ─── Extension tables ───────────────────────────────────────────────────────

  /** The persistent table of one owner (see ExtensionTable). Open it once, from the owner's own file. */
  extension<T>(owner: string, options: ExtensionOptions<T> = {}): ExtensionTable<T> {
    if (!OWNER_RE.test(owner)) throw new Error(`extension owner must be lowercase letters, digits and -: ${owner.slice(0, 64)}`);
    let slot = this.extensions.get(owner);
    if (!slot) {
      const max = Math.max(1, options.maxEntries ?? 1_000);
      const table = new Map<string, unknown>();
      for (const [key, raw] of Object.entries(this.extensionsRaw.get(owner) ?? {})) {
        const value = options.parse ? options.parse(raw) : raw;
        if (value !== null && value !== undefined) table.set(key, value);
      }
      this.extensionsRaw.delete(owner);
      while (table.size > max) table.delete(table.keys().next().value as string);
      slot = { table, max };
      this.extensions.set(owner, slot);
    }
    const { table, max } = slot;
    const changed = () => this.changed();
    return {
      get: (key) => (table.has(key) ? table.get(key) as T : null),
      set: (key, value) => {
        table.delete(key);
        table.set(key, value);
        while (table.size > max) table.delete(table.keys().next().value as string);
        changed();
      },
      delete: (key) => {
        if (table.delete(key)) changed();
      },
      keys: () => [...table.keys()],
      entries: () => [...table.entries()] as Array<[string, T]>,
      clear: () => {
        if (table.size === 0) return;
        table.clear();
        changed();
      },
      get size() {
        return table.size;
      },
    };
  }

  // ─── Session-key map ────────────────────────────────────────────────────────

  session(key: string): SessionMapEntry | null {
    return this.sessions.get(key) ?? null;
  }

  /** The mapping whose Hermes session (current id or lineage root) is `id`. */
  sessionByHermesId(id: string): SessionMapEntry | null {
    for (const entry of this.sessions.values()) {
      if (entry.sessionId === id || entry.lineageRootId === id) return entry;
    }
    return null;
  }

  allSessions(): SessionMapEntry[] {
    return [...this.sessions.values()];
  }

  /**
   * Store a mapping. A new one when the map is full first evicts the oldest idle mapping Hermes
   * can give back. When none can go: a new mapping that can be rebuilt is not stored (it is
   * rebuilt when next needed), and one that cannot is refused with UNAVAILABLE.
   */
  putSession(entry: SessionMapEntry): void {
    const isNew = !this.sessions.has(entry.key);
    if (isNew && !isMainKey(entry.key) && this.countedSessions() >= this.limits.maxSessions && !this.evictSession()) {
      if (isReconstructibleKey(entry.key)) return;
      throw new MethodError(ErrorCodes.UNAVAILABLE, 'the sidecar\'s session map is full; remove sessions you no longer need');
    }
    this.sessions.set(entry.key, { ...entry, updatedAt: Date.now() });
    this.changed();
  }

  deleteSession(key: string): void {
    if (this.sessions.delete(key)) this.changed();
  }

  // ─── Send map ──────────────────────────────────────────────────────────────

  send(key: string): SendRecord | null {
    return this.sends.get(key) ?? null;
  }

  sendsForSession(sessionKey: string): SendRecord[] {
    return [...this.sends.values()].filter((send) => send.sessionKey === sessionKey);
  }

  allSends(): SendRecord[] {
    return [...this.sends.values()];
  }

  putSend(record: SendRecord): void {
    this.sends.set(record.key, { ...record });
    this.pruneSends();
    this.changed();
  }

  deleteSend(key: string): void {
    if (this.sends.delete(key)) this.changed();
  }

  // ─── Run registry ──────────────────────────────────────────────────────────

  run(runId: string): RunRecord | null {
    return this.runs.get(runId) ?? null;
  }

  allRuns(): RunRecord[] {
    return [...this.runs.values()];
  }

  /**
   * Store a run. A run record is never dropped to make room: it is how a restart finds a run Hermes
   * still holds. The run manager refuses a new run before its POST when `hasRoomForRun` is false.
   */
  putRun(record: RunRecord): void {
    this.runs.set(record.runId, { ...record });
    this.changed();
  }

  /** Whether the registry has room for one more run, with `pending` runs being posted counted as held. */
  hasRoomForRun(pending = 0): boolean {
    return this.runs.size + pending < this.limits.maxRuns;
  }

  deleteRun(runId: string): void {
    if (this.runs.delete(runId)) this.changed();
  }

  /**
   * The reservation order of a new send (`SendRecord.createdAt`, `RunRef.createdAt`): the time now,
   * or one more than the last one handed out when that is later. The last one is kept on disk, so
   * the order never goes back, also across a restart after the clock moved back.
   */
  nextCreatedAt(): number {
    this.lastCreatedAt = Math.max(Date.now(), this.lastCreatedAt + 1);
    this.changed();
    return this.lastCreatedAt;
  }

  // ─── Bounds ────────────────────────────────────────────────────────────────

  private pruneSends(): void {
    const over = this.sends.size - this.limits.maxSends;
    if (over <= 0) return;
    const settled = [...this.sends.values()]
      .filter((send) => SETTLED_SEND_STATUSES.has(send.status))
      .sort((a, b) => (a.endedAt ?? a.createdAt) - (b.endedAt ?? b.createdAt));
    for (const send of settled.slice(0, over)) {
      this.sends.delete(send.key);
      this.retire(send);
    }
  }

  /**
   * Remember a pruned send's key for Hermes' idempotency window. A send whose POST got no answer
   * (Hermes may never have had it) is remembered as `unanswered`, with the session it was posted to:
   * a resend of it must reach Hermes, not be answered as settled.
   */
  private retire(send: SendRecord): void {
    const now = Date.now();
    const unanswered = send.status === 'lost' && send.hermesRunId === null;
    this.retired.delete(send.key);
    this.retired.set(send.key, {
      sessionKey: send.sessionKey, at: now,
      ...(unanswered ? {
        unanswered: true, sessionId: send.sessionId, lineageRootId: send.lineageRootId ?? null,
        floorRowId: send.floorRowId ?? null, posted: send.posted ?? null, textDigest: send.textDigest,
      } : {}),
    });
    for (const [key, value] of this.retired) {
      if (this.retired.size <= this.limits.maxRetired && now - value.at <= RETIRED_KEY_MS) break;
      this.retired.delete(key);
    }
  }

  /**
   * A send pruned from the send map within Hermes' idempotency window (24 h, while the table has
   * room): its session key. A resend under its key is answered as settled, as the send itself would
   * have been, unless its POST got no answer (`unanswered`): that one is sent again.
   */
  retiredSend(key: string): RetiredSend | null {
    const entry = this.retired.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > RETIRED_KEY_MS) {
      this.retired.delete(key);
      return null;
    }
    const { at: _at, ...retired } = entry;
    void _at;
    return retired;
  }

  /** Mappings that count against the limit: every one but the main conversations. */
  private countedSessions(): number {
    let count = 0;
    for (const key of this.sessions.keys()) if (!isMainKey(key)) count += 1;
    return count;
  }

  /** Evict the oldest idle mapping Hermes can give back; false when there is none. */
  private evictSession(): boolean {
    const busy = new Set([...this.sends.values()].filter((s) => !SETTLED_SEND_STATUSES.has(s.status)).map((s) => s.sessionKey));
    let oldest: SessionMapEntry | null = null;
    for (const entry of this.sessions.values()) {
      if (!isReconstructibleKey(entry.key) || busy.has(entry.key)) continue;
      if (!oldest || entry.updatedAt < oldest.updatedAt) oldest = entry;
    }
    if (!oldest) return false;
    this.sessions.delete(oldest.key);
    return true;
  }

  // ─── Persistence ───────────────────────────────────────────────────────────

  /** The serialized state (tests, and the writer). */
  serialize(): string {
    return JSON.stringify({
      version: STATE_VERSION,
      lastCreatedAt: this.lastCreatedAt,
      sessions: Object.fromEntries(this.sessions),
      sends: Object.fromEntries(this.sends),
      runs: Object.fromEntries(this.runs),
      ...(this.retired.size > 0 ? { retired: Object.fromEntries(this.retired) } : {}),
      ...(this.extensions.size + this.extensionsRaw.size > 0 ? {
        ext: {
          ...Object.fromEntries(this.extensionsRaw),
          ...Object.fromEntries([...this.extensions].map(([owner, slot]) => [owner, Object.fromEntries(slot.table)])),
        },
      } : {}),
    });
  }

  private changed(): void {
    this.dirty = true;
    if (this.closed || this.closing || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch((err) => this.log.error('state write failed', { error: err }));
    }, this.debounceMs);
    this.timer.unref();
  }

  /**
   * Write now (after any write already under way). Once close has begun no new write is admitted:
   * a flush then waits for close's last write, and after close nothing is written.
   */
  flush(): Promise<void> {
    if (this.closed) {
      if (this.dirty) this.log.warn('a state change after close was not written');
      this.dirty = false;
      return Promise.resolve();
    }
    if (this.closing) return this.closing;
    return this.write();
  }

  private write(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.writing = this.writing.catch(() => {}).then(async () => {
      // Admitted before close began, so written before close's last write; never after close
      if (!this.dirty || this.closed) return;
      this.dirty = false;
      try {
        await this.writer(this.file, this.serialize());
      } catch (err) {
        this.dirty = true;
        throw err;
      }
    });
    return this.writing;
  }

  /**
   * Write a last time, after every write admitted before; from then on nothing is written (a change
   * after that last write began is dropped, with a warning). A second call returns the first's promise.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      try {
        await this.write();
      } finally {
        this.closed = true;
        if (this.dirty) this.log.warn('a state change made while closing was not written');
        this.dirty = false;
      }
    })();
    return this.closing;
  }
}
