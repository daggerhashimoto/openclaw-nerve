import { useRef, type KeyboardEvent } from 'react';
import { countOf } from '@/lib/text/lists';
import { daysFrom, durationInWords, formatClock, formatDate, formatDuration, formatWhen } from '@/lib/timeWords';
import type { CronRunEntry } from '../cronReceipts';
import { runInShort, runKey, runKind, startOfRun } from './cronRun';
import { chartScale } from './runChart';

interface RunBarsProps {
  /** The runs to draw, the oldest first. */
  runs: readonly CronRunEntry[];
  timeoutSeconds?: number;
  open: string | null;
  now: number;
  onOpen: (key: string) => void;
}

/** One bar for each of the last runs: how long it took, and how it ended. Pressing one opens that run. */
export function RunBars({ runs, timeoutSeconds, open, now, onOpen }: RunBarsProps) {
  const bars = useRef<HTMLDivElement>(null);
  const { longest, limit, heights } = chartScale(runs, timeoutSeconds);
  const first = startOfRun(runs[0]);
  const last = startOfRun(runs[runs.length - 1]);
  // Runs at the same time of day are told apart by their days
  const steady = runs.every((run) => formatClock(startOfRun(run)) === formatClock(first));
  const end = (at: number) => (steady ? (daysFrom(at, now) === 0 ? 'today' : formatDate(at, now, 'short')) : formatWhen(at, now));
  const width = `${Math.max(110, runs.length * 13 - 3) / 15}rem`;
  const reachable = Math.max(0, open === null ? runs.length - 1 : runs.findIndex((run) => runKey(run) === open));

  // One Tab press reaches the chart, the arrows move through its bars
  const move = (event: KeyboardEvent) => {
    const all = Array.from(bars.current?.querySelectorAll<HTMLElement>('.cron-bar') ?? []);
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: all.length - 1 }[event.key];
    if (at < 0 || to === undefined) return;
    event.preventDefault();
    all[Math.min(all.length - 1, Math.max(0, to))]?.focus();
  };

  return (
    <>
      <div
        ref={bars}
        className="cron-chart"
        role="group"
        aria-label={`How long the last ${countOf(runs.length, 'run')} took. The longest took ${durationInWords(longest)}.`}
        style={{ width }}
        onKeyDown={move}
      >
        {limit !== null && (
          <>
            <i className="cron-limit" />
            <span className="cron-limit-word type-mono">{formatDuration(limit)}</span>
          </>
        )}
        {runs.map((run, index) => {
          const key = runKey(run);
          const words = runInShort(run, formatWhen(startOfRun(run), now));
          return (
            <button
              key={key}
              type="button"
              className="cron-bar focus-inside"
              data-kind={runKind(run)}
              aria-pressed={open === key}
              aria-label={words}
              title={words}
              tabIndex={index === reachable ? 0 : -1}
              onClick={() => onOpen(key)}
            >
              <i style={{ height: `${heights[index] / 15}rem` }} />
            </button>
          );
        })}
      </div>
      <p className="cron-chart-ends type-mono" style={{ width }}>
        <span>{end(first)}</span>
        <span>{end(last)}</span>
      </p>
    </>
  );
}
