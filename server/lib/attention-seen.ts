/**
 * Seen: the items the operator marked seen on the Attention board, kept on the server so a mark
 * made on the phone also leaves Failing at the desk, as a Later set on the phone also holds there.
 *
 * A key is the board item's key, which for a failure names its run, so a job failing again is a
 * new item and never arrives already seen. Nothing un-sees a key: the list only grows, and the
 * newest {@link SEEN_MAX_KEYS} are kept, so keys of items that are long gone do not pile up.
 *
 * Keys live in memory and in `${NERVE_DATA_DIR:-~/.nerve}/attention/seen.json`, written
 * atomically after each change.
 * @module
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AttentionSeen {
  /** Every key marked seen, oldest first. */
  list: () => Promise<string[]>;
  /** Marks keys seen: they become the newest, and a key already listed is not listed twice. */
  add: (keys: string[]) => Promise<void>;
  whenIdle: () => Promise<void>;
}

export interface AttentionSeenOptions {
  filePath?: string;
}

/** Most keys kept; the oldest go first. */
export const SEEN_MAX_KEYS = 500;

export function defaultSeenPath(): string {
  const root = process.env.NERVE_DATA_DIR || path.join(os.homedir() || process.cwd(), '.nerve');
  return path.join(root, 'attention', 'seen.json');
}

export function createAttentionSeen({ filePath }: AttentionSeenOptions = {}): AttentionSeen {
  let keys: string[] = [];
  let loaded: Promise<void> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const load = () => {
    loaded ??= (async () => {
      if (!filePath) return;
      try {
        const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf-8')) as { keys?: unknown } | null;
        if (!raw || typeof raw !== 'object') throw new Error('Expected JSON object');
        keys = (Array.isArray(raw.keys) ? raw.keys : []).filter((key): key is string => typeof key === 'string').slice(-SEEN_MAX_KEYS);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn('[attention-seen] could not read:', err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return loaded;
  };

  const writeToDisk = async () => {
    if (!filePath) return;
    const body = JSON.stringify({ version: 1, keys });
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(tmp, body);
      await fs.promises.rename(tmp, filePath);
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => {});
      console.warn('[attention-seen] could not save:', (err as Error).message);
      throw err;
    }
  };

  /** Serializes snapshot, mutation, persistence, and rollback on writeChain. */
  const serialize = <T>(op: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(op);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  };

  return {
    list: async () => {
      await load();
      return serialize(async () => [...keys]);
    },
    add: async (incoming) => {
      await load();
      return serialize(async () => {
        const snapshot = keys;
        const added = new Set(incoming);
        keys = [...keys.filter((key) => !added.has(key)), ...added].slice(-SEEN_MAX_KEYS);
        try {
          await writeToDisk();
        } catch (err) {
          keys = snapshot;
          throw err;
        }
      });
    },
    whenIdle: async () => {
      await writeChain;
    },
  };
}
