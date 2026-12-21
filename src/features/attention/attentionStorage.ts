/**
 * Browser-held state for the Attention view: when the operator last looked,
 * which items they marked seen, and a one-time intro flag. The seen keys are
 * this browser's copy of the list the server keeps (see useSeen), the stand-in
 * until it answers. Every accessor is wrapped so a blocked or full storage
 * behaves as empty and never throws.
 */

const LAST_LOOK_KEY = 'nerve:attention:lastLook';
const SEEN_KEY = 'nerve:attention:seen';
const SEEN_PENDING_KEY = 'nerve:attention:seenPending';
const INTRO_KEY = 'nerve:attention:introduced';

/** Most seen keys kept; the newest win when the cap is hit. The server keeps the same number. */
export const SEEN_CAP = 500;

export function readLastLook(): number | null {
  try {
    const raw = localStorage.getItem(LAST_LOOK_KEY);
    if (raw === null) return null;
    const ts = Number(raw);
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  } catch {
    return null;
  }
}

export function writeLastLook(ts: number): void {
  try {
    localStorage.setItem(LAST_LOOK_KEY, String(ts));
  } catch {
    // Storage unavailable: the next open falls back to the 24 hour window.
  }
}

function readKeyList(storageKey: string): string[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((key): key is string => typeof key === 'string');
  } catch {
    return [];
  }
}

function writeKeyList(storageKey: string, keys: string[]): string[] {
  const deduped = new Set<string>();
  for (const key of keys) {
    if (!key) continue;
    deduped.delete(key);
    deduped.add(key);
  }
  const next = [...deduped].slice(-SEEN_CAP);
  try {
    if (next.length === 0) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Not persisted: the keys still count in memory for this page load.
  }
  return next;
}

export function readSeen(): Set<string> {
  return new Set(readKeyList(SEEN_KEY));
}

/** Replaces the browser's seen list with `keys` (oldest first), trimmed to the cap. */
export function writeSeen(keys: string[]): Set<string> {
  const next = writeKeyList(SEEN_KEY, keys);
  return new Set(next);
}

/** Adds keys as the newest entries, trims to the cap, and returns the result. */
export function addSeen(keys: string[]): Set<string> {
  const incoming = new Set(keys);
  const kept = readKeyList(SEEN_KEY).filter((key) => !incoming.has(key));
  const next = [...kept, ...incoming].slice(-SEEN_CAP);
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(next));
  } catch {
    // Not persisted: the keys still count as seen for this page load.
  }
  return new Set(next);
}

/** Pending local seen keys waiting for server confirmation, oldest first. */
export function readPendingSeen(): string[] {
  return readKeyList(SEEN_PENDING_KEY);
}

/** Appends keys to the pending seen upload queue as the newest entries. */
export function addPendingSeen(keys: string[]): string[] {
  const incoming = new Set(keys.filter(Boolean));
  const kept = readKeyList(SEEN_PENDING_KEY).filter((key) => !incoming.has(key));
  return writeKeyList(SEEN_PENDING_KEY, [...kept, ...incoming]);
}

/** Drops confirmed keys from the pending seen upload queue. */
export function removePendingSeen(keys: Iterable<string>): string[] {
  const drop = new Set(keys);
  if (drop.size === 0) return readKeyList(SEEN_PENDING_KEY);
  const kept = readKeyList(SEEN_PENDING_KEY).filter((key) => !drop.has(key));
  return writeKeyList(SEEN_PENDING_KEY, kept);
}

/** True the first time it is called on this device, false after. */
export function consumeIntroFlag(): boolean {
  try {
    if (localStorage.getItem(INTRO_KEY) !== null) return false;
    localStorage.setItem(INTRO_KEY, '1');
    return true;
  } catch {
    // Without storage the flag cannot be remembered, so never claim it fresh.
    return false;
  }
}
