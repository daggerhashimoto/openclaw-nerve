import { lazy, Suspense, useLayoutEffect, useRef } from 'react';
import { Check, Circle, CircleDot, Pause } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ProgressCard, StepState } from './cardModel';
import './progress.css';

const ProgressNote = lazy(() => import('./ProgressNote').catch(() => ({ default: PlainNote })));

function PlainNote({ text }: { text: string }) {
  return <span className="whitespace-pre-wrap">{text}</span>;
}

function StepIcon({ state, paused }: { state: StepState; paused: boolean }) {
  const [Icon, label] = state === 'completed' ? [Check, 'Complete']
    : state === 'pending' ? [Circle, 'Pending']
    : paused ? [Pause, 'Paused'] : [CircleDot, 'In progress'];
  return (
    <span className="mt-[0.2em] grid size-3.5 shrink-0 place-items-center">
      <Icon aria-hidden="true" size={state === 'pending' ? 10 : 14} strokeWidth={state === 'completed' ? 2.25 : 1.75} />
      <span className="sr-only">{label}</span>
    </span>
  );
}

export function ProgressReadError({ reload, hasCard = false }: { reload: () => void; hasCard?: boolean }) {
  return (
    <div role="status" className="flex items-center gap-2 px-3 text-[0.867rem] text-muted-foreground">
      {hasCard ? 'Progress may be out of date.' : 'Couldn’t load task progress.'}
      <button type="button" className="min-h-8 cursor-pointer underline" onClick={reload}>Retry</button>
    </div>
  );
}

export function ProgressDetails({ id, card, paused = false }: { id?: string; card: ProgressCard; paused?: boolean }) {
  const { steps, note, measure } = card;
  const viewport = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLLIElement>(null);
  const current = steps.findIndex(row => row.status === 'in_progress');
  const index = current < 0 ? steps.findIndex(row => row.status === 'pending') : current;

  // Move only the checklist, never the surrounding transcript or the page.
  useLayoutEffect(() => {
    const list = viewport.current;
    const row = active.current;
    if (!list || !row || !list.clientHeight) return;
    const offset = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (offset < 0 || offset + row.offsetHeight > list.clientHeight) {
      list.scrollTop += offset - Math.max(0, (list.clientHeight - row.offsetHeight) / 2);
    }
  }, [index]);

  return (
    <div className="progress-details" id={id} ref={viewport}>
      {measure && <div className="grid gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="min-w-0">{measure.label}</span>
          {!measure.label.includes(measure.value + '/' + measure.max) && (
            <span className="shrink-0 font-mono tabular">{measure.value}/{measure.max}</span>
          )}
        </div>
        <progress className="progress-measure" value={measure.value} max={measure.max} aria-label={measure.label} />
      </div>}
      {note && <div className="progress-note">
        <Suspense fallback={<PlainNote text={note} />}>
          <ProgressNote text={note} />
        </Suspense>
      </div>}
      {steps.length > 0 && <ol className="grid gap-1" aria-label="Steps">
        {steps.map(({ step, status }, i) => (
          <li key={i} ref={i === index ? active : undefined}
            className={cn('flex gap-2', status === 'in_progress' && !paused ? 'font-medium text-live-text'
              : status === 'completed' ? 'text-muted-foreground' : 'text-foreground')}>
            <StepIcon state={status} paused={paused} />
            <span>{step}</span>
          </li>
        ))}
      </ol>}
    </div>
  );
}
