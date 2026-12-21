/**
 * Later: items the operator parked on the Attention board, kept on the server so a Later set
 * from the phone also holds at the desk.
 *
 * An entry names the board item by its key and says when it comes back: at a time (`wake:
 * 'time'`, `until` in ms) or when the item changes (`wake: 'change'`). For a change the client
 * sends `stamp`, the item's newest activity when it was parked (its thread's last message, its
 * task's update, its failing run); the board brings it back once the item shows anything newer.
 * Bringing an item back by hand wakes its entry now, as a time entry whose time has come.
 * Entries expire, so keys of items that are long gone do not pile up: a time entry three days
 * after it woke, a change entry a week after it was parked. A woken time entry stays listed (the
 * board reads it as back) because it is all that keeps an agent's question parked past the three
 * days a question waits on the board: the question then waits three days from when it came back.
 *
 * Entries live in memory and in `${NERVE_DATA_DIR:-~/.nerve}/attention/later.json`, written
 * atomically after each change.
 * @module
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type LaterWake = 'time' | 'change';

export interface LaterEntry {
  /** The board item's key. */
  key: string;
  wake: LaterWake;
  /** When a time entry comes back, in ms. */
  until?: number;
  /** A change entry: the item's newest activity when it was parked, in ms. */
  stamp?: number;
  /** When it was parked, by the server's clock. */
  parkedAt: number;
}

export interface LaterRequest {
  key: string;
  wake: LaterWake;
  until?: number;
  stamp?: number;
}

export interface AttentionLater {
  /** Every entry still parked or woken in the last three days, oldest first. */
  list: () => Promise<LaterEntry[]>;
  /** Parks an item, replacing any entry it had. */
  park: (request: LaterRequest) => Promise<LaterEntry>;
  /** Brings an item back: its entry wakes now. False when it was not parked. */
  remove: (key: string) => Promise<boolean>;
  whenIdle: () => Promise<void>;
}

export interface AttentionLaterOptions {
  filePath?: string;
  now?: () => number;
}

/** A change entry is dropped this long after it was parked. */
export const LATER_CHANGE_TTL_MS = 7 * 24 * 3_600_000;
/** A time entry is dropped this long after it woke: as long as an agent's question waits on the board. */
export const LATER_WOKEN_TTL_MS = 3 * 24 * 3_600_000;
/** A time entry may not be set further ahead than this. */
export const LATER_MAX_AHEAD_MS = 7 * 24 * 3_600_000;
/** Most entries kept; the oldest go first. */
export const LATER_MAX_ENTRIES = 500;
/** A dismissal's stamp: exempt from the 7-day change TTL so dismissed reviews and proposals stay out. */
export const DISMISS_STAMP = Number.MAX_SAFE_INTEGER;

export function defaultLaterPath(): string {
  const root = process.env.NERVE_DATA_DIR || path.join(os.homedir() || process.cwd(), '.nerve');
  return path.join(root, 'attention', 'later.json');
}

function isDismissal(entry: Pick<LaterEntry, 'wake' | 'stamp'>): boolean {
  return entry.wake === 'change' && entry.stamp === DISMISS_STAMP;
}

function expiresAt(entry: LaterEntry): number {
  if (isDismissal(entry)) return Number.POSITIVE_INFINITY;
  return entry.wake === 'time' ? (entry.until ?? entry.parkedAt) + LATER_WOKEN_TTL_MS : entry.parkedAt + LATER_CHANGE_TTL_MS;
}

function isEntry(value: unknown): value is LaterEntry {
  const entry = value as Partial<LaterEntry> | null;
  return Boolean(entry)
    && typeof entry!.key === 'string'
    && (entry!.wake === 'time' || entry!.wake === 'change')
    && typeof entry!.parkedAt === 'number'
    && (entry!.wake !== 'time' || typeof entry!.until === 'number');
}

export function createAttentionLater({ filePath, now = Date.now }: AttentionLaterOptions = {}): AttentionLater {
  const entries = new Map<string, LaterEntry>();
  let loaded: Promise<void> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const load = () => {
    loaded ??= (async () => {
      if (!filePath) return;
      try {
        const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf-8')) as { entries?: unknown } | null;
        if (!raw || typeof raw !== 'object') throw new Error('Expected JSON object');
        for (const entry of Array.isArray(raw.entries) ? raw.entries : []) {
          if (isEntry(entry)) entries.set(entry.key, entry);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn('[attention-later] could not read:', err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return loaded;
  };

  const writeToDisk = async () => {
    if (!filePath) return;
    const body = JSON.stringify({ version: 1, entries: [...entries.values()] });
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(tmp, body);
      await fs.promises.rename(tmp, filePath);
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => {});
      console.warn('[attention-later] could not save:', (err as Error).message);
      throw err;
    }
  };

  const restoreEntries = (snapshot: Map<string, LaterEntry>) => {
    entries.clear();
    for (const [k, v] of snapshot) entries.set(k, v);
  };

  /** Serializes mutation, pruning, snapshot, persistence, and rollback on writeChain. */
  const serialize = <T>(op: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(op);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  };

  /** Drops what has expired; true when anything went. */
  const prune = (): boolean => {
    const at = now();
    let changed = false;
    for (const [key, entry] of entries) {
      if (expiresAt(entry) <= at) {
        entries.delete(key);
        changed = true;
      }
    }
    return changed;
  };

  return {
    list: async () => {
      await load();
      return serialize(async () => {
        const snapshot = new Map(entries);
        if (prune()) {
          try {
            await writeToDisk();
          } catch {
            restoreEntries(snapshot);
          }
        }
        const at = now();
        return [...entries.values()]
          .filter((entry) => expiresAt(entry) > at)
          .sort((a, b) => a.parkedAt - b.parkedAt || a.key.localeCompare(b.key));
      });
    },
    park: async ({ key, wake, until, stamp }) => {
      await load();
      return serialize(async () => {
        const snapshot = new Map(entries);
        const parkedAt = now();
        const entry: LaterEntry = wake === 'time'
          ? { key, wake, until: Math.min(until ?? parkedAt, parkedAt + LATER_MAX_AHEAD_MS), parkedAt }
          : { key, wake, ...(stamp !== undefined ? { stamp } : {}), parkedAt };
        entries.delete(key);
        entries.set(key, entry);
        prune();
        // The oldest go first when the cap is hit (Map keeps insertion order).
        for (const old of [...entries.keys()].slice(0, Math.max(0, entries.size - LATER_MAX_ENTRIES))) entries.delete(old);
        try {
          await writeToDisk();
        } catch (err) {
          restoreEntries(snapshot);
          throw err;
        }
        return entry;
      });
    },
    remove: async (key) => {
      await load();
      return serialize(async () => {
        const entry = entries.get(key);
        const at = now();
        if (!entry || (entry.wake === 'time' && (entry.until ?? 0) <= at)) return false;
        const snapshot = new Map(entries);
        entries.set(key, { key, wake: 'time', until: at, parkedAt: entry.parkedAt });
        try {
          await writeToDisk();
        } catch (err) {
          restoreEntries(snapshot);
          throw err;
        }
        return true;
      });
    },
    whenIdle: async () => {
      await writeChain;
    },
  };
}
