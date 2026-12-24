import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { formatDuration, formatRunningClock } from '@/lib/timeWords';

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

/** Ticks for a clock that stands outside a running chat, such as another chat's on a card. */
function useOwnTicks(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

export function RunTime({ startedAt, after = 0 }: {
  /** Counts from here instead of the start of the run. */
  startedAt?: number;
  /** Say nothing before this many milliseconds. */
  after?: number;
}) {
  const clock = useContext(Clock);
  const own = useOwnTicks(clock === null && startedAt !== undefined);
  const elapsedMs = startedAt !== undefined ? (clock?.now ?? own) - startedAt : clock?.elapsedMs ?? 0;
  return elapsedMs < after ? null : <>{formatRunningClock(elapsedMs)}</>;
}

export function RunSilence({ lastEvent }: { lastEvent: number }) {
  const clock = useContext(Clock);
  if (!clock || !lastEvent) return null;
  const seconds = Math.floor((clock.now - lastEvent) / 1000);
  if (seconds <= 30) return null;
  return (
    <p className="run-silence type-small">Still working, last update {formatDuration(seconds * 1000)} ago</p>
  );
}
