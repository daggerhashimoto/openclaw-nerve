import { useEffect, useRef, useState } from 'react';
import type { ActivityLogEntry } from '@/contexts/ChatContext';
import { Pane } from '@/components/ui/Pane';
import { formatClock, formatDuration } from '../utils';
import { RunTime } from './RunClock';

/** The least time one text stays up, so a burst of quick calls can still be read. */
const HOLD_MS = 700;
/** How long to wait for a next call, which usually starts within it, before going dark or back to an older one. */
const LINGER_MS = 900;
/** A call shorter than this shows no clock, so quick ones do not flash 00:00. */
const CLOCK_AFTER_MS = 2000;
/** A script can run to pages; the tooltip shows its start. */
const TOOLTIP_LIMIT = 300;

/** The newest call still out, or the one that ended last. */
function currentCall(entries: ActivityLogEntry[]): ActivityLogEntry | null {
  return entries.filter((entry) => entry.phase === 'running').at(-1)
    ?? entries.reduce<ActivityLogEntry | null>(
      (last, entry) => ((entry.completedAt ?? 0) >= (last?.completedAt ?? 0) ? entry : last),
      null,
    );
}

/**
 * The call whose words are up. Each text stays for HOLD_MS, and a burst skips to its latest call.
 * Going back to an older call that is still out waits a little longer: the next one often comes first.
 */
function useSteadyCall(entries: ActivityLogEntry[], due: ActivityLogEntry | null): ActivityLogEntry | null {
  const [shown, setShown] = useState(due);
  const shownAt = useRef(0);
  const latest = useRef(due);
  const dueId = due?.id;
  const shownId = shown?.id;
  const position = (id: string | undefined) => entries.findIndex((entry) => entry.id === id);
  const goesBack = position(dueId) < position(shownId);

  useEffect(() => {
    latest.current = due;
  });

  useEffect(() => {
    shownAt.current = Date.now();
  }, [shownId]);

  useEffect(() => {
    if (dueId === shownId) return;
    const wait = Math.max(goesBack ? LINGER_MS : 0, HOLD_MS - (Date.now() - shownAt.current));
    const timer = setTimeout(() => setShown(latest.current), wait);
    return () => clearTimeout(timer);
  }, [dueId, shownId, goesBack]);

  // As the log has it now: it may have ended since its words went up
  return entries.find((entry) => entry.id === shownId) ?? shown;
}

/** Lit while a call is out, and for LINGER_MS after each one ends, so it does not blink between two. */
function useLight(due: ActivityLogEntry | null): boolean {
  const running = due?.phase === 'running';
  const ended = `${due?.id} ${due?.completedAt}`;
  const [settled, setSettled] = useState(running ? '' : ended);

  useEffect(() => {
    if (running || settled === ended) return;
    const timer = setTimeout(() => setSettled(ended), LINGER_MS);
    return () => clearTimeout(timer);
  }, [running, settled, ended]);

  return running || settled !== ended;
}

/** A running call's clock, or how long an ended one took; its clock stands still while the light is on. */
function CallTime({ entry, lit }: { entry: ActivityLogEntry; lit: boolean }) {
  if (entry.phase === 'running') return <RunTime startedAt={entry.startedAt} after={CLOCK_AFTER_MS} />;
  const took = Math.max(0, (entry.completedAt ?? entry.startedAt) - entry.startedAt);
  if (!lit) return <>{formatDuration(took)}</>;
  return took < CLOCK_AFTER_MS ? null : <>{formatClock(took)}</>;
}

/**
 * What the agent is doing right now, on one line that changes as it works. Lit, with a light
 * crossing the words and the call's own clock, while a call is out; dark and still, with how long
 * it took, once the last one ends. The call itself is in the tooltip, and the transcript keeps
 * every call as a tool row. Screen readers hear each new text, not the clock.
 */
export function LiveToolLine({ entries }: { entries: ActivityLogEntry[] }) {
  const due = currentCall(entries);
  const lit = useLight(due);
  const entry = useSteadyCall(entries, due);
  if (!entry) return null;

  // What else is out now: all but the call whose words are up, or about to be while those of an ended
  // one still hold. A script and the call it is making are one thing.
  const out = entries.filter((call) => call.phase === 'running');
  const others = Math.max(0, out.filter((call) => !out.some((child) => child.parentId === call.id)).length - 1);
  const raw = entry.description.length > TOOLTIP_LIMIT ? `${entry.description.slice(0, TOOLTIP_LIMIT)}…` : entry.description;

  return (
    <div
      className="ml-6 flex min-h-[var(--row-unit)] min-w-0 items-center gap-2 text-[0.867rem]"
      role="group"
      aria-label="Current tool call"
      aria-live="off"
      data-state={lit ? 'live' : 'off'}
    >
      <Pane state={lit ? 'live' : 'off'} size="sm" />
      <span className="min-w-0" aria-live="polite" aria-atomic="true">
        <span
          key={entry.id}
          className={`live-tool-text block truncate ${lit ? 'live-tool-shimmer' : 'text-muted-foreground'}`}
          title={raw}
        >
          {entry.explanation}
        </span>
      </span>
      {others > 0 && <span className="shrink-0 text-muted-foreground">+{others} more</span>}
      <span className={`shrink-0 font-mono text-[0.8rem] tabular ${lit ? 'text-live-text' : 'text-muted-foreground'}`}>
        <CallTime entry={entry} lit={lit} />
      </span>
    </div>
  );
}
