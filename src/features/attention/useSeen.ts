/**
 * The board's seen keys, kept on the server beside Later (`/api/attention/seen`) so a failure
 * marked seen on the phone also leaves Failing at the desk. The list is read when the view shows,
 * every two minutes while it is on screen and the page is visible, when the page or window comes
 * back, and again on Refresh. Marking is immediate and tells the server.
 *
 * This browser's own copy (localStorage) stands in until the server answers, so a reload does not
 * flash seen failures back. An answer is joined to it, never swapped in, because a key is only
 * ever added: what this browser marked before the server kept any, or while it could not be
 * reached, is sent up on the next answer instead of lost. When the list cannot be read, this
 * browser's own marks stand.
 */

import { useCallback, useEffect, useState } from 'react';
import { addSeen, readSeen, SEEN_CAP } from './attentionStorage';

const SEEN_URL = '/api/attention/seen';
const SEEN_POLL_MS = 2 * 60_000;

async function fetchSeen(signal: AbortSignal): Promise<string[]> {
  const res = await fetch(SEEN_URL, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as { seen?: unknown };
  if (!Array.isArray(data?.seen)) throw new Error('Unexpected answer');
  return data.seen.filter((key): key is string => typeof key === 'string');
}

async function postSeen(keys: string[]): Promise<void> {
  const res = await fetch(SEEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keys }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export interface SeenList {
  seen: ReadonlySet<string>;
  /** Marks board item keys seen now, and tells the server. */
  mark: (keys: string[]) => void;
}

export function useSeen({ active, signal = 0 }: { active: boolean; signal?: number }): SeenList {
  const [seen, setSeen] = useState<ReadonlySet<string>>(readSeen);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    const ask = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      controller?.abort();
      controller = new AbortController();
      try {
        const keys = await fetchSeen(controller.signal);
        if (cancelled) return;
        const onServer = new Set(keys);
        // A key the server lacks was marked here before it kept any, or while it was out of reach.
        // Once its list is full, a missing key has aged out instead: sending it back would push
        // newer marks out, and two devices would trade them on every read.
        const unsent = keys.length < SEEN_CAP ? [...readSeen()].filter((key) => !onServer.has(key)) : [];
        setSeen(addSeen(keys));
        if (unsent.length > 0) postSeen(unsent).catch(() => {});
      } catch {
        // Unread: this browser's own marks stand.
      }
    };
    void ask();
    const timer = setInterval(() => { void ask(); }, SEEN_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void ask();
    };
    // Coming back to the window (a desktop window switch does not change visibility) reads too.
    const onFocus = () => { void ask(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      controller?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [active, signal]);

  const mark = useCallback((keys: string[]) => {
    setSeen(addSeen(keys));
    // If this fails the keys stay marked here, and the next answer sends them up.
    postSeen(keys).catch(() => {});
  }, []);

  return { seen, mark };
}
