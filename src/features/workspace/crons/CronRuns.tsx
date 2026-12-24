import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Lamp } from '@/components/ui/Lamp';
import { WordButton } from '@/components/ui/WordButton';
import type { PaneState } from '@/lib/paneState';
import { daysFrom, formatClock, formatDuration } from '@/lib/timeWords';
import { cn } from '@/lib/utils';
import { loadMarkdown, preloadMarkdown } from '../config/loadMarkdown';
import type { CronRunEntry } from '../cronReceipts';
import type { StartedRun } from '../hooks/useCrons';
import { PanelPart } from '../panel';
import { runDay } from '../schedule';
import { RUN_WORDS, runKey, runKind, runLine, runText, startOfRun, usualTime, wasStartedHere, type RunKind, type StepContext } from './cronRun';
import { RunBars } from './RunBars';
import { CHART_FROM, CHART_RUNS } from './runChart';
import { RunSteps } from './RunSteps';
import type { CronHistory } from './useCronHistory';

// The side panel starts without it: a run's text is read long after
const MarkdownRenderer = lazy(loadMarkdown);

/** How many runs show at first, and how many more a press adds. */
const FIRST_RUNS = 8;
const MORE_RUNS = 20;

const LAMPS: Record<RunKind, PaneState | 'ran'> = {
  failed: 'error', lost: 'error', needs: 'operator', skipped: 'off', quiet: 'off', record: 'off', ran: 'ran',
};

function lineColor(kind: RunKind): string {
  if (kind === 'failed' || kind === 'lost') return 'text-red-text';
  return kind === 'skipped' || kind === 'quiet' || kind === 'record' ? 'text-muted-foreground' : 'text-foreground';
}

function dayName(at: number, now: number, zone: string): string {
  const days = daysFrom(at, now);
  return days === 0 ? 'Today' : days === -1 ? 'Yesterday' : runDay(at, now, zone);
}

const showMore = (count: number) => `Show ${count} earlier ${count === 1 ? 'run' : 'runs'}`;

interface CronRunsProps {
  history: CronHistory;
  context: Omit<StepContext, 'startedHere'>;
  started: StartedRun | undefined;
  now: number;
  zone: string;
  onOpenChat?: (sessionKey: string) => void;
}

/** How long the last runs took, then every run by day, one of them open at a time. */
export function CronRuns({ history, context, started, now, zone, onOpenChat }: CronRunsProps) {
  const { runs, known, note, unavailable } = history;
  const [picked, setPicked] = useState<string | null>();
  const [most, setMost] = useState(FIRST_RUNS);
  useEffect(preloadMarkdown, []);

  const newest = runs[0];
  // The newest one is open by itself when it failed, or when there is hardly anything else to see
  const byItself = newest && (runKind(newest) === 'failed' || runs.length < 4) ? runKey(newest) : null;
  const open = picked !== undefined && (picked === null || runs.some((run) => runKey(run) === picked)) ? picked : byItself;

  const chart = useMemo(() => runs.filter((run) => !run.manual).slice(0, CHART_RUNS).reverse(), [runs]);
  const usual = useMemo(() => usualTime(chart), [chart]);
  const days = useMemo(() => {
    const groups: { name: string; runs: CronRunEntry[] }[] = [];
    for (const run of runs.slice(0, most)) {
      const name = dayName(startOfRun(run), now, zone);
      const last = groups[groups.length - 1];
      if (last?.name === name) last.runs.push(run);
      else groups.push({ name, runs: [run] });
    }
    return groups;
  }, [runs, most, now, zone]);

  const showRun = (key: string) => {
    if (key === open) return setPicked(null);
    setPicked(key);
    const at = runs.findIndex((run) => runKey(run) === key);
    if (at >= most) setMost(at + 1);
    // Its row may only come now
    requestAnimationFrame(() => document.getElementById(`cron-run-${key}`)?.scrollIntoView?.({ block: 'nearest' }));
  };

  const notes: ReactNode[] = [];
  if (unavailable && runs.length === 0) notes.push('Run history is not available on this gateway.');
  else {
    if (known && runs.length === 0 && !note) notes.push('No runs yet.');
    if (note) notes.push(note);
  }
  const left = runs.length - most;

  return (
    <>
      <PanelPart name="Runs" className="cron-past" margin={usual !== null && <p className="type-small">Usually {formatDuration(usual)}</p>} aria-busy={!known && !note && !unavailable}>
        {chart.length >= CHART_FROM && <RunBars runs={chart} timeoutSeconds={context.timeoutSeconds} open={open} now={now} onOpen={showRun} />}
        {runs.length === 0 && notes.map((text, index) => <p key={index} className="type-small">{text}</p>)}
      </PanelPart>
      {days.map((day, index) => (
        <div key={day.name} className="panel-part cron-daypart" data-last={index === days.length - 1 ? '' : undefined}>
          <h4 className="type-small">{day.name}</h4>
          <ol className="min-w-0">
            {day.runs.map((run) => {
              const key = runKey(run);
              const kind = runKind(run);
              const isOpen = key === open;
              return (
                <li key={key} id={`cron-run-${key}`} className="cron-run">
                  <button type="button" className="cron-run-row focus-inside" aria-expanded={isOpen} onClick={() => showRun(key)}>
                    <span className="type-mono">{formatClock(startOfRun(run))}</span>
                    <Lamp state={LAMPS[kind]} label={RUN_WORDS[kind]} />
                    <span className={cn('type-text line-clamp-2 [overflow-wrap:anywhere]', lineColor(kind))}>{runLine(run)}</span>
                    <span className="type-mono">{kind === 'skipped' ? '' : formatDuration(run.durationMs)}</span>
                  </button>
                  {isOpen && <OpenedRun run={run} context={{ ...context, startedHere: wasStartedHere({ runId: run.runId, startedAt: startOfRun(run) }, started) }} onOpenChat={onOpenChat} />}
                </li>
              );
            })}
          </ol>
        </div>
      ))}
      {runs.length > 0 && (left > 0 || notes.length > 0) && (
        <div className="panel-part cron-daypart pt-[0.9333rem]">
          <span />
          <div>
            {left > 0 && (
              <p><WordButton onClick={() => setMost((shown) => Math.min(runs.length, shown + MORE_RUNS))}>{showMore(Math.min(MORE_RUNS, left))}</WordButton></p>
            )}
            {left <= 0 && notes.map((text, index) => <p key={index} className="type-small">{text}</p>)}
          </div>
        </div>
      )}
    </>
  );
}

function OpenedRun({ run, context, onOpenChat }: { run: CronRunEntry; context: StepContext; onOpenChat?: (sessionKey: string) => void }) {
  const text = runText(run);
  const { sessionKey } = run;
  return (
    <div className="cron-run-more">
      <RunSteps run={run} context={context} />
      {text && (
        <div className="cron-run-text type-reading">
          <Suspense fallback={<p className="whitespace-pre-wrap">{text}</p>}><MarkdownRenderer content={text} suppressImages /></Suspense>
        </div>
      )}
      {sessionKey && onOpenChat && <p className="mt-[0.6667rem]"><WordButton tone="info" onClick={() => onOpenChat(sessionKey)}>Open this run in the chat</WordButton></p>}
    </div>
  );
}
