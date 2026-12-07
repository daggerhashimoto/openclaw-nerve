/**
 * Per-session run start clock tracking.
 *
 * Switching between agent/subagent rooms or views clears ChatContext's transient
 * room state. Keeping the active run's start timestamp per session lets the
 * thinking/processing clock resume smoothly instead of resetting to 00:00 when
 * returning to a room mid-flight (especially when `chat.history` only reports
 * `sessionInfo.hasActiveRun: true` without an `inFlightRun.startedAt` snapshot,
 * or when a live frame arrives before the history read finishes).
 */
import { isSessionLive } from '@/lib/paneState';
import type { Session } from '@/types';

/**
 * How a session's active run start timestamp was learned, in increasing order
 * of authority:
 * - `observed`: first seen mid-run (a live frame or bare `hasActiveRun: true`)
 * - `session`: `sessions.list` row's `startedAt` while the session is live
 * - `send`: optimistic prompt send from this tab before gateway start frames
 * - `start`: explicit run start frame (`lifecycle_start` / `chat_started`)
 * - `snapshot`: gateway's `inFlightRun.startedAt` from `chat.history`
 */
export type RunStartSource = 'observed' | 'session' | 'send' | 'start' | 'snapshot';

export interface RunClockEntry {
  startedAt: number;
  source: RunStartSource;
  /** Snapshot or event run id, when known. */
  runId: string | null;
  /** Timestamp of the most recent activity/poll confirming this run is still live. */
  lastTouchedAt: number;
}

const CRON_RUN_RE = /^(.+:cron:[^:]+):run:.+$/;
const MAX_TRACKED_SESSIONS = 64;
/** Window within which a gateway start frame adopts an optimistic `handleSend` clock instead of resetting it. */
const SEND_HANDOFF_MS = 15_000;
/** Prune abandoned entries that have received no activity or poll updates. */
const MAX_CLOCK_IDLE_MS = 12 * 60 * 60 * 1000;

const SOURCE_RANK: Record<RunStartSource, number> = {
  observed: 1,
  session: 2,
  send: 3,
  start: 4,
  snapshot: 5,
};

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Every room key a frame reported under `frameKey` belongs to: the frame's own
 * key, plus its parent cron room key for isolated cron runs (`<cron>:run:<id>`).
 */
export function roomKeysForFrame(frameKey: string | undefined): string[] {
  if (!frameKey) return [];
  const cronRoom = frameKey.match(CRON_RUN_RE)?.[1];
  return cronRoom && cronRoom !== frameKey ? [frameKey, cronRoom] : [frameKey];
}

/**
 * The active run's start timestamp from a `sessions.list` row, or null when
 * the session is not live or its `startedAt` belongs to a finished run.
 */
export function activeSessionStartedAt(session: Session | undefined): number | null {
  if (!session || !isSessionLive(session)) return null;
  if (!isValidTimestamp(session.startedAt)) return null;
  if (isValidTimestamp(session.endedAt) && session.endedAt >= session.startedAt) return null;
  return session.startedAt;
}

/** Extract a numeric `startedAt` from an agent lifecycle start payload, if present. */
export function extractLifecycleStartedAt(data: unknown): number | null {
  if (!data || typeof data !== 'object') return null;
  const candidate = (data as { startedAt?: unknown }).startedAt;
  return isValidTimestamp(candidate) ? candidate : null;
}

export class RunClocks {
  private readonly active = new Map<string, RunClockEntry>();
  /** Timestamp through which a session's previous run was cleared, so stale `sessions.list` rows are ignored. */
  private readonly clearedThrough = new Map<string, number>();

  /** Read the tracked active run clock for `sessionKey` (pruning inactive entries). */
  get(sessionKey: string, now = Date.now()): RunClockEntry | null {
    if (!sessionKey) return null;
    const entry = this.active.get(sessionKey);
    if (!entry) return null;
    if (now - entry.lastTouchedAt > MAX_CLOCK_IDLE_MS) {
      this.active.delete(sessionKey);
      return null;
    }
    return entry;
  }

  /** Record an optimistic send starting a fresh turn on `sessionKey`. */
  noteSend(sessionKey: string, now = Date.now(), runId: string | null = null): number {
    if (!sessionKey) return now;
    this.setEntry(sessionKey, { startedAt: now, source: 'send', runId, lastTouchedAt: now });
    return now;
  }

  /**
   * Record an explicit run start (`lifecycle_start` or `chat_started`).
   * If this tab just sent a prompt into the session, keep its optimistic start
   * timestamp so the clock does not jump; otherwise start fresh.
   */
  noteStart(
    sessionKey: string,
    startedAt: number,
    runId: string | null = null,
    now = Date.now(),
  ): number {
    const at = isValidTimestamp(startedAt) ? startedAt : now;
    if (!sessionKey) return at;
    const existing = this.get(sessionKey, now);
    if (
      existing
      && (existing.source === 'send' || existing.source === 'start')
      && now - existing.startedAt >= 0
      && now - existing.startedAt < SEND_HANDOFF_MS
    ) {
      this.setEntry(sessionKey, {
        startedAt: existing.startedAt,
        source: 'start',
        runId: runId ?? existing.runId,
        lastTouchedAt: now,
      });
      return existing.startedAt;
    }
    this.setEntry(sessionKey, { startedAt: at, source: 'start', runId, lastTouchedAt: now });
    return at;
  }

  /**
   * Record an active run observed mid-flight (a `chat_status`, `tool`, `delta`,
   * active `agent_state`, or bare `hasActiveRun: true`). Keeps any existing
   * active clock untouched so switching back and forth never resets the timer.
   */
  noteActive(sessionKey: string, now = Date.now(), runId: string | null = null): number {
    if (!sessionKey) return now;
    const existing = this.get(sessionKey, now);
    if (existing) {
      this.setEntry(sessionKey, {
        ...existing,
        runId: existing.runId ?? runId,
        lastTouchedAt: now,
      });
      return existing.startedAt;
    }
    this.setEntry(sessionKey, { startedAt: now, source: 'observed', runId, lastTouchedAt: now });
    return now;
  }

  /**
   * Record a `startedAt` reported by a live `sessions.list` row.
   * Seeds empty or mid-flight `observed` entries, updates an earlier `session`
   * entry when a strictly newer run starts, and ignores rows whose `startedAt`
   * is at or before the last cleared run on this session.
   */
  noteSession(sessionKey: string, startedAt: number, now = Date.now()): number | null {
    if (!sessionKey || !isValidTimestamp(startedAt)) return null;
    const cutoff = this.clearedThrough.get(sessionKey);
    if (cutoff !== undefined && startedAt <= cutoff) return null;
    const existing = this.get(sessionKey, now);
    if (existing) {
      if (existing.source === 'session' && startedAt > existing.startedAt) {
        this.setEntry(sessionKey, { startedAt, source: 'session', runId: null, lastTouchedAt: now });
        return startedAt;
      }
      if (SOURCE_RANK[existing.source] >= SOURCE_RANK.session) {
        this.setEntry(sessionKey, { ...existing, lastTouchedAt: now });
        return existing.startedAt;
      }
    }
    this.setEntry(sessionKey, {
      startedAt,
      source: 'session',
      runId: existing?.runId ?? null,
      lastTouchedAt: now,
    });
    return startedAt;
  }

  /**
   * Record the gateway's authoritative `inFlightRun.startedAt` from `chat.history`.
   * Always supersedes local observations and earlier runs.
   */
  noteSnapshot(sessionKey: string, startedAt: number, runId: string, now = Date.now()): number {
    const at = isValidTimestamp(startedAt) ? startedAt : now;
    if (!sessionKey) return at;
    this.setEntry(sessionKey, { startedAt: at, source: 'snapshot', runId, lastTouchedAt: now });
    return at;
  }

  /**
   * Resolve the start timestamp for a snapshot that has no `startedAt`:
   * keeps the current clock unless the snapshot names a different gateway run
   * than an earlier snapshot, in which case a fresh clock begins.
   */
  noteSnapshotWithoutStart(sessionKey: string, runId: string, now = Date.now()): number {
    if (!sessionKey) return now;
    const existing = this.get(sessionKey, now);
    if (existing && !(existing.source === 'snapshot' && existing.runId !== null && existing.runId !== runId)) {
      this.setEntry(sessionKey, {
        ...existing,
        runId: existing.runId ?? runId,
        lastTouchedAt: now,
      });
      return existing.startedAt;
    }
    this.setEntry(sessionKey, { startedAt: now, source: 'observed', runId, lastTouchedAt: now });
    return now;
  }

  /**
   * Clear the active run clock for `sessionKey` (run ended, aborted, reset, or confirmed idle).
   * When `runId` is provided and the stored clock belongs to a different known `runId`,
   * leaves both the entry and `clearedThrough` untouched so a late terminal frame
   * from an earlier run cannot reset a newer run's timer.
   */
  clear(sessionKey: string, now = Date.now(), runId: string | null = null): void {
    if (!sessionKey) return;
    const prev = this.active.get(sessionKey);
    if (runId !== null && prev && prev.runId !== null && prev.runId !== runId) {
      return;
    }
    this.active.delete(sessionKey);
    const prevCutoff = this.clearedThrough.get(sessionKey) ?? 0;
    const cutoff = Math.max(prevCutoff, now, prev?.startedAt ?? 0);
    this.clearedThrough.set(sessionKey, cutoff);
    this.pruneCleared();
  }

  /** Clear all tracked clocks (e.g. disconnected from gateway). */
  clearAll(): void {
    this.active.clear();
    this.clearedThrough.clear();
  }

  /** Apply `noteStart` to every room key matched by `frameKey` (plus `roomKey` if provided). */
  noteStartForFrame(
    frameKey: string | undefined,
    roomKey: string | undefined,
    startedAt: number,
    runId: string | null = null,
    now = Date.now(),
  ): number {
    const keys = this.collectKeys(frameKey, roomKey);
    if (keys.length === 0) return isValidTimestamp(startedAt) ? startedAt : now;
    // Prefer the roomKey's resulting timestamp when present so send handoff applies cleanly.
    let result = isValidTimestamp(startedAt) ? startedAt : now;
    for (const key of keys) {
      const at = this.noteStart(key, startedAt, runId, now);
      if (key === roomKey || !roomKey) result = at;
    }
    return result;
  }

  /** Apply `noteActive` to every room key matched by `frameKey` (plus `roomKey` if provided). */
  noteActiveForFrame(
    frameKey: string | undefined,
    roomKey: string | undefined,
    now = Date.now(),
    runId: string | null = null,
  ): number {
    const keys = this.collectKeys(frameKey, roomKey);
    if (keys.length === 0) return now;
    // If any associated key already tracks this run, reuse its start timestamp across all of them.
    for (const key of keys) {
      const existing = this.get(key, now);
      if (existing) {
        const refreshed: RunClockEntry = {
          ...existing,
          runId: existing.runId ?? runId,
          lastTouchedAt: now,
        };
        for (const other of keys) {
          const otherExisting = this.get(other, now);
          this.setEntry(
            other,
            otherExisting
              ? { ...otherExisting, runId: otherExisting.runId ?? runId, lastTouchedAt: now }
              : { ...refreshed },
          );
        }
        return refreshed.startedAt;
      }
    }
    for (const key of keys) {
      this.setEntry(key, { startedAt: now, source: 'observed', runId, lastTouchedAt: now });
    }
    return now;
  }

  /** Clear every room key matched by `frameKey` (plus `roomKey` if provided). */
  clearForFrame(
    frameKey: string | undefined,
    roomKey?: string,
    now = Date.now(),
    runId: string | null = null,
  ): void {
    for (const key of this.collectKeys(frameKey, roomKey)) {
      this.clear(key, now, runId);
    }
  }

  private collectKeys(frameKey: string | undefined, roomKey: string | undefined): string[] {
    const keys = roomKeysForFrame(frameKey);
    if (roomKey && !keys.includes(roomKey)) keys.push(roomKey);
    return keys;
  }

  private setEntry(sessionKey: string, entry: RunClockEntry): void {
    // Refresh insertion order so the most recently used sessions stay retained.
    this.active.delete(sessionKey);
    this.active.set(sessionKey, entry);
    while (this.active.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.active.keys().next().value as string;
      this.active.delete(oldest);
    }
  }

  private pruneCleared(): void {
    while (this.clearedThrough.size > MAX_TRACKED_SESSIONS * 2) {
      const oldest = this.clearedThrough.keys().next().value as string;
      this.clearedThrough.delete(oldest);
    }
  }
}
