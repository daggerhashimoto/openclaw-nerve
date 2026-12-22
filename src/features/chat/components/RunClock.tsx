import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { formatClock } from '../utils';

const Clock = createContext<{ now: number; elapsedMs: number } | null>(null);

/** The clock owns its ticks. The transcript passes through as the same children on every tick. */
export function RunClock({ start, visible, children }: {
  start: number | null;
  visible: boolean;
  children: ReactNode;
}) {
  const [now, setNow] = useState(() => Date.now());
  useLayoutEffect(() => {
    if (start === null || !visible) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = () => setNow(Date.now());
    const sync = () => {
      clearInterval(timer);
      if (document.visibilityState === 'hidden') return;
      tick();
      timer = setInterval(tick, 1000);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [start, visible]);

  return (
    <Clock.Provider value={start === null ? null : { now, elapsedMs: Math.max(0, now - start) }}>
      {children}
    </Clock.Provider>
  );
}

export function RunTime({ fallback = 0, startedAt, after = 0 }: {
  fallback?: number;
  startedAt?: number;
  /** Say nothing before this many milliseconds. */
  after?: number;
}) {
  const clock = useContext(Clock);
  const elapsedMs = clock && startedAt !== undefined ? clock.now - startedAt : clock?.elapsedMs;
  const shownMs = elapsedMs ?? fallback;
  return shownMs < after ? null : <>{formatClock(shownMs)}</>;
}

export function RunSilence({ lastEvent }: { lastEvent: number }) {
  const clock = useContext(Clock);
  if (!clock || !lastEvent) return null;
  const seconds = Math.floor((clock.now - lastEvent) / 1000);
  if (seconds <= 30) return null;
  return (
    <div className="text-[0.8rem] text-muted-foreground">
      Still working, last update <span className="font-mono tabular">{seconds}s</span> ago
    </div>
  );
}
