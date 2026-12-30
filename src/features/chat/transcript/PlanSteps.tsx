import { Fragment, lazy, Suspense, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { StepLine, Step, Steps, type StepState } from '@/components/ui/Steps';
import { WordButton } from '@/components/ui/WordButton';
import type { ProgressCard } from '@/features/progress/cardModel';
import { summarizeProgress } from '@/features/progress/cardModel';
import type { SessionPlan } from '@/features/progress/SessionPlan';
import { formatWhen, formatDuration } from '@/lib/timeWords';
import { RunTime } from '../components/RunClock';
import { useFoldDisclosure, useStepNames } from './keptSteps';
import { measureInWords, placeOnPlan, type PlannedStep } from './planSteps';
import type { StepDecision } from './run';
import { useChanges } from './stepDetails';
import { Edits, StepRow, type StepSearch } from './StepRow';
import { isRunning, subjectOf, type WorkStep } from './steps';
import { ToolInUse } from './ToolInUse';

// It strips the HTML and the pictures of whoever wrote the plan
const ProgressNote = lazy(() => import('@/features/progress/ProgressNote'));

/** A step shows the changes of this many edits by itself; more of them wait inside. */
const EDITS_SHOWN = 2;

interface PlanStepsProps {
  plan: SessionPlan & { card: ProgressCard };
  work: readonly WorkStep[];
  searchOf: (step: WorkStep) => StepSearch | undefined;
  decisionOf: (step: WorkStep) => StepDecision | undefined;
  /** Words in place of the current step while the line or the model recovers. */
  instead?: React.ReactNode;
  waiting?: 'command' | 'question';
  onOpened: () => void;
  /** Listens for what the operator opens and where they stand (`useKeptSteps`). */
  watch?: React.HTMLAttributes<HTMLElement>;
}

/** The running turn's steps when the agent wrote a plan: the plan's own, with the work done under each. */
export function PlanSteps({ plan, work, searchOf, decisionOf, instead, waiting, onOpened, watch }: PlanStepsProps) {
  const { card, seen } = plan;
  const { steps, before, added } = placeOnPlan(card.steps, work, seen);
  // What the operator said on the way is no part of the plan, and stands beside its steps where it came in
  const addedRow = (step: WorkStep) => <StepRow key={step.key} step={step} search={searchOf(step)} />;
  return (
    <div className="work-steps" aria-live="off" {...watch}>
      {before.length > 0 && <Earlier steps={before} searchOf={searchOf} decisionOf={decisionOf} onOpened={onOpened} />}
      {(steps.length > 0 || added.length > 0) && (
        <Steps label="Plan">
          {added.map(addedRow)}
          {steps.map((step) => (
            <Fragment key={step.key}>
              <Planned step={step} searchOf={searchOf} decisionOf={decisionOf} instead={instead} waiting={waiting} onOpened={onOpened} />
              {step.added.map(addedRow)}
            </Fragment>
          ))}
        </Steps>
      )}
      <PlanNotes card={card} />
      <PlanTrouble plan={plan} />
      <PlanActions plan={plan} />
    </div>
  );
}

type PlannedProps = Omit<PlanStepsProps, 'plan' | 'work' | 'watch'> & { step: PlannedStep };

function Planned({ step, searchOf, decisionOf, instead, waiting, onOpened }: PlannedProps) {
  const now = step.status === 'in_progress';
  const done = step.work.filter((entry) => !isRunning(entry));
  const running = step.work.filter(isRunning);
  const reveal = step.work.map((entry) => searchOf(entry)?.reveal).find(Boolean) ?? null;
  const nameOf = useStepNames();
  const { open, toggle } = useFoldDisclosure(step.key, step.work, reveal);
  const edits = done.filter((entry) => /edit|patch|replace/i.test(entry.call?.name ?? ''));
  const state: StepState = !now ? (step.status === 'completed' ? 'done' : 'next') : waiting ? 'needs' : 'now';
  const [only] = done;
  const subject = done.length === 1 && edits.length === 0 ? subjectOf(only) : '';
  const time = now
    ? (step.startedAt !== undefined ? <RunTime startedAt={step.startedAt} /> : running.length > 0 && running[0].live && <RunTime startedAt={running[0].live.startedAt} />)
    : step.startedAt !== undefined && step.endedAt !== undefined ? formatDuration(step.endedAt - step.startedAt) : undefined;

  const on = now
    ? waiting
      ? <span className="type-small">{waiting === 'command' ? 'needs your OK' : 'asks you'}</span>
      // Open, the call stands below with all there is to it
      : open ? undefined : <ToolInUse calls={running} />
    : subject && !open ? <span className="step-subject">{subject}</span> : undefined;
  const words = now && instead ? <span className="text-live-text">{instead}</span> : step.text;
  return (
    <Step state={state} className="turn-step" time={time || undefined}
      below={(open || (edits.length > 0 && edits.length <= EDITS_SHOWN)) && (
        <div className="step-below">
          {open
            ? <Steps label={`${now ? 'Work on' : 'What was done for'} ${step.text}`}>{step.work.map((entry) => <StepRow key={nameOf(entry)} step={entry} search={searchOf(entry)} decision={decisionOf(entry)} onOpened={onOpened} />)}</Steps>
            : edits.map((entry) => <EditsAlone key={entry.key} step={entry} />)}
        </div>
      )}>
      {step.work.length > 0
        ? <button type="button" data-step-name={step.key} className="step-open reach" aria-expanded={open} onClick={() => { onOpened(); toggle(); }}>{words}</button>
        : words}
      {on && !(now && instead) && <> {on}</>}
      {step.work.length > 0 && <ChevronRight className="step-arrow" data-open={open || undefined} aria-hidden="true" />}
    </Step>
  );
}

/** The changes of one edit; an edit that failed says so when the step is opened. */
function EditsAlone({ step }: { step: WorkStep }) {
  const { edits } = useChanges(step);
  return edits.length > 0 && !step.failed ? <Edits step={step} /> : null;
}

/** Steps from further up, folded to their number. */
export function Earlier({ steps, searchOf, decisionOf, onOpened }: Pick<PlanStepsProps, 'searchOf' | 'decisionOf' | 'onOpened'> & { steps: readonly WorkStep[] }) {
  const reveal = steps.map((step) => searchOf(step)?.reveal).find(Boolean) ?? null;
  const nameOf = useStepNames();
  const { open, toggle } = useFoldDisclosure('earlier', steps, reveal);
  return (
    <div className="work-earlier" data-open={open || undefined}>
      <WordButton data-step-name="earlier" onClick={() => { onOpened(); toggle(); }} aria-expanded={open}>
        {steps.length} earlier {steps.length === 1 ? 'step' : 'steps'}
      </WordButton>
      {open && (
        <Steps label="Earlier steps">
          {steps.map((step) => <StepRow key={nameOf(step)} step={step} search={searchOf(step)} decision={decisionOf(step)} onOpened={onOpened} />)}
        </Steps>
      )}
    </div>
  );
}

/** What the agent wrote under its plan, and what it counts. */
function PlanNotes({ card: { note, measure } }: { card: ProgressCard }) {
  if (!note && !measure) return null;
  return (
    <div className="plan-notes">
      {measure && <p>{measureInWords(measure)}</p>}
      {note && <Suspense fallback={<span className="whitespace-pre-wrap">{note}</span>}><ProgressNote text={note} /></Suspense>}
    </div>
  );
}

/** What became of asking for an update, and a plan that could not be read. */
function PlanTrouble({ plan }: { plan: SessionPlan }) {
  const { ask, stale, reload, card } = plan;
  if (!stale && !ask?.message) return null;
  return (
    <p role="status" className="plan-notes">
      {stale ? <>{card ? 'The plan may be out of date.' : 'The plan could not be read.'} <WordButton onClick={reload}>Retry</WordButton></> : ask?.message}
    </p>
  );
}

/** What one can do about a plan: ask for an update, dismiss it. It shows with the pointer or the focus. */
function PlanActions({ plan }: { plan: SessionPlan }) {
  const { ask, clears, dismiss } = plan;
  return (
    <span className="plan-actions">
      {ask && (
        <WordButton onClick={ask.send} disabled={ask.disabled}
          aria-label={ask.busy ? 'Waiting for an update of the plan' : ask.again ? 'Ask again for an update of the plan' : 'Ask the agent for an update of the plan'}>
          {ask.busy ? 'Waiting' : ask.again ? 'Ask again' : 'Ask for an update'}
        </WordButton>
      )}
      <WordButton onClick={dismiss} aria-label="Dismiss the plan" title={clears ? 'Clears this plan on all your devices' : 'Hides this plan'}>Dismiss</WordButton>
    </span>
  );
}

const PAUSED: Record<ProgressCard['steps'][number]['status'], StepState> = { completed: 'done', in_progress: 'stopped', pending: 'next' };

/** The unfinished plan of a run that is over: one line that opens to its steps. */
export function PausedPlan({ plan }: { plan: SessionPlan }) {
  const [open, setOpen] = useState(false);
  const [openedAt] = useState(() => Date.now());
  const { card } = plan;
  if (!card) return <PlanTrouble plan={plan} />;
  const { done, current, headline } = summarizeProgress(card);
  const word = plan.paused ? 'Paused' : 'Plan';
  const states = card.steps.map((step) => PAUSED[step.status]);
  const count = card.steps.length > 0 ? `${done} of ${card.steps.length} done` : '';
  return (
    <section className="turn-plan" aria-label={plan.paused ? 'Paused plan' : 'Plan'}>
      <div className="work-head">
        <button type="button" className="work-line" aria-expanded={open} onClick={() => setOpen(!open)}>
          {states.length > 0 && states.length <= 8 && <StepLine steps={states} gap={9} still />}
          <span className="min-w-0 truncate">{word}{headline && <>, {headline}</>}</span>
          {count && <span className="type-mono shrink-0">{count}</span>}
          <ChevronRight className="work-arrow" data-open={open || undefined} aria-hidden="true" />
        </button>
        <PlanActions plan={plan} />
      </div>
      <span className="sr-only" role="status">{[word, count, current?.step].filter(Boolean).join('. ')}</span>
      {open && (
        <div className="work-steps">
          {card.steps.length > 0 && (
            <Steps label="Plan">
              {card.steps.map(({ step, status }, i) => <Step key={i} state={PAUSED[status]} className="turn-step">{step}</Step>)}
            </Steps>
          )}
          <PlanNotes card={card} />
          {card.updatedAt !== undefined && <p className="plan-notes">Updated {formatWhen(card.updatedAt, openedAt)}</p>}
        </div>
      )}
      <PlanTrouble plan={plan} />
    </section>
  );
}
