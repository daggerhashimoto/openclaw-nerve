import { useEffect, useRef, useState } from 'react';
import type { ActivityLogEntry } from '@/contexts/ChatContext';
import { Pane } from '@/components/ui/Pane';
import { formatDuration } from '../utils';
import { RunTime } from './RunClock';

/** The least time one text stays up, so a burst of quick calls can still be read. */
const HOLD_MS = 700;
/** How long the line stays lit after a call ends: the next one usually starts within it. */
const LINGER_MS = 900;
/** A call shorter than this shows no clock, so quick ones do not flash 00:00. */
const CLOCK_AFTER_MS = 2000;
/** A script can run to pages; the tooltip shows its start. */
const TOOLTIP_LIMIT = 300;

interface Line {
  entry: ActivityLogEntry;
  running: boolean;
  /** Other calls out at the same time. */
  others: number;
}

/** The newest call still out, or the last one that ended. */
function currentLine(entries: ActivityLogEntry[]): Line | null {
  const running = entries.filter((entry) => entry.phase === 'running');
  const entry = running.at(-1) ?? entries.at(-1);
  return entry ? { entry, running: running.length > 0, others: Math.max(0, running.length - 1) } : null;
}

/**
 * The line to show for the line that is due: each text stays up for HOLD_MS, a burst skips to its
 * latest call, and the light stays on through the short gap between two calls.
 */
function useSteadyLine(due: Line | null): Line | null {
  const [shown, setShown] = useState(due);
  const shownAt = useRef(0);
  const latest = useRef(due);
  const dueId = due?.entry.id;
  const dueRunning = due?.running;
  const dueOthers = due?.others;
  const shownId = shown?.entry.id;
  const shownRunning = shown?.running;
  const shownOthers = shown?.others;
  const upToDate = dueId === shownId && dueRunning === shownRunning;

  useEffect(() => {
    latest.current = due;
  });

  useEffect(() => {
    shownAt.current = Date.now();
  }, [shownId]);

  useEffect(() => {
    if (upToDate && dueOthers === shownOthers) return;
    const held = Date.now() - shownAt.current;
    const sameCall = upToDate || (dueRunning && dueId === shownId);
    const wait = sameCall ? 0 : Math.max(dueRunning ? 0 : LINGER_MS, HOLD_MS - held);
    const timer = setTimeout(() => setShown(latest.current), wait);
    return () => clearTimeout(timer);
  }, [dueId, dueRunning, dueOthers, shownId, shownOthers, upToDate]);

  if (due && upToDate) return due;
  // Held over with nothing out any more: the light may linger, the count may not.
  return shown && !dueRunning ? { ...shown, others: 0 } : shown;
}

/**
 * What the agent is doing right now, on one line that changes as it works. Lit, with a light
 * crossing the words and the call's own clock, while a call is out; dark and still, with how long
 * it took, once the last one ends. The call itself is in the tooltip, and the transcript keeps
 * every call as a tool row.
 */
export function LiveToolLine({ entries }: { entries: ActivityLogEntry[] }) {
  const line = useSteadyLine(currentLine(entries));
  if (!line) return null;

  const { entry, running, others } = line;
  const raw = entry.description.length > TOOLTIP_LIMIT ? `${entry.description.slice(0, TOOLTIP_LIMIT)}…` : entry.description;
  const took = entry.completedAt ? formatDuration(entry.completedAt - entry.startedAt) : null;

  return (
    <div
      className="ml-6 flex min-h-[var(--row-unit)] min-w-0 items-center gap-2 text-[0.867rem]"
      role="group"
      aria-label="Current tool call"
      aria-live="off"
      data-state={running ? 'live' : 'off'}
    >
      <Pane state={running ? 'live' : 'off'} size="sm" />
      <span
        key={entry.id}
        className={`live-tool-text min-w-0 truncate ${running ? 'live-tool-shimmer' : 'text-muted-foreground'}`}
        title={raw}
      >
        {entry.explanation}
      </span>
      {running && others > 0 && <span className="shrink-0 text-muted-foreground">+{others} more</span>}
      <span className={`shrink-0 font-mono text-[0.8rem] tabular ${running ? 'text-live-text' : 'text-muted-foreground'}`}>
        {running && entry.phase === 'running' ? <RunTime startedAt={entry.startedAt} after={CLOCK_AFTER_MS} /> : took}
      </span>
    </div>
  );
}
