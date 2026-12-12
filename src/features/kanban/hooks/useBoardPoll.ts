import { useCallback, useEffect, useRef, useState } from 'react';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { BOARD_TIMEOUT_MS, type BoardReads } from '../lib/boardReads';

export type FetchTasksOutcome = 'ok' | 'superseded' | 'failed';

export function canReadBoard() {
  return document.visibilityState !== 'hidden' && readOnlineStatus();
}

/** Shared Tasks and Proposals polling. Explicit refreshes may supersede a request, ticks never do. */
export function useBoardPoll<T>(reader: BoardReads<T>, url: string, active = true) {
  const [rows, setRows] = useState<T[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [displayedUrl, setDisplayedUrl] = useState(url);
  if (displayedUrl !== url) {
    setDisplayedUrl(url);
    setRows([]);
    setLoading(true);
    setError(null);
  }
  const pending = useRef<AbortController | null>(null);
  const current = useRef<string | null>(null);
  const healthy = useRef(false);

  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setLoading(false);
  }, []);

  const refresh = useCallback(async ({ silent = false, automatic = false } = {}): Promise<FetchTasksOutcome> => {
    const query = current.current;
    if (!query || !canReadBoard() || (automatic && pending.current)) return 'superseded';
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    if (!silent) setLoading(true);

    const deadline = setTimeout(() => request.abort(new Error('Timed out')), BOARD_TIMEOUT_MS);
    try {
      const stop = new Promise<never>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      });
      const next = await Promise.race([reader.read(query, request.signal), stop]);
      if (pending.current !== request || request.signal.aborted) return 'superseded';
      setRows(next);
      healthy.current = true;
      setError(null);
      return 'ok';
    } catch (err) {
      if (pending.current !== request || (err instanceof Error && err.name === 'AbortError')) return 'superseded';
      healthy.current = false;
      setError(err instanceof Error ? err.message : 'Could not load the board');
      return 'failed';
    } finally {
      clearTimeout(deadline);
      if (pending.current === request) {
        pending.current = null;
        setLoading(false);
      }
    }
  }, [reader]);

  useEffect(() => {
    if (!active) return;
    current.current = url;
    healthy.current = false;
    const unsubscribe = reader.observe(url, (next) => {
      if (!pending.current && canReadBoard()) {
        healthy.current = true;
        setRows(next);
        setError(null);
        setLoading(false);
      }
    });

    void refresh();
    const poll = () => { void refresh({ silent: true, automatic: true }); };
    const id = setInterval(() => {
      if (!healthy.current || !reader.recentlyChecked(url)) poll();
    }, 5_000);
    const onChange = () => {
      if (!canReadBoard()) cancel();
      else poll();
    };
    document.addEventListener('visibilitychange', onChange);
    const unsubscribeOnline = subscribeToOnlineStatus(onChange);
    return () => {
      current.current = null;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onChange);
      unsubscribeOnline();
      cancel();
      unsubscribe();
    };
  }, [reader, url, active, cancel, refresh]);

  return { rows, setRows, loading, error, refresh, cancel };
}
