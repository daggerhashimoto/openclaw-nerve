/**
 * Which half of the Attention view is showing: Now (the brief) or Today (the day digest).
 * Remembered per browser; every storage access is wrapped so a blocked storage falls back to
 * memory for this page load. The palette's "Go to Today" jumps to it from outside the view.
 */

import { useCallback, useSyncExternalStore } from 'react';

export type AttentionSegment = 'now' | 'slots' | 'today';

const SEGMENT_KEY = 'nerve:attention:segment';
const listeners = new Set<() => void>();
/** Used only while storage cannot be read. */
let fallback: AttentionSegment = 'now';

export function readAttentionSegment(): AttentionSegment {
  try {
    const raw = localStorage.getItem(SEGMENT_KEY);
    if (raw === 'today' || raw === 'slots' || raw === 'now') return raw;
    return 'now';
  } catch {
    return fallback;
  }
}

/** Bumped by every jump, so asking for the same half twice still moves the desktop board. */
let jumpNonce = 0;

/**
 * A jump from outside the view (the palette's "Go to Today") or from `g t` / `g n`. Phones show
 * that half; the desktop board, which shows both at once, scrolls to it.
 */
export function jumpAttention(segment: AttentionSegment): void {
  jumpNonce += 1;
  setAttentionSegment(segment);
}

function readJump(): number {
  return jumpNonce;
}

export function setAttentionSegment(segment: AttentionSegment): void {
  fallback = segment;
  try {
    localStorage.setItem(SEGMENT_KEY, segment);
  } catch {
    // Not persisted: the choice holds for this page load.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAttentionSegment(): [AttentionSegment, (segment: AttentionSegment) => void] {
  const segment = useSyncExternalStore(subscribe, readAttentionSegment, () => 'now' as const);
  const set = useCallback((next: AttentionSegment) => setAttentionSegment(next), []);
  return [segment, set];
}

/** The latest jump's number; it changes on every jump, even to the half already chosen. */
export function useAttentionJump(): number {
  return useSyncExternalStore(subscribe, readJump, () => 0);
}
