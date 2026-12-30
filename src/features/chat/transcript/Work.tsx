import { memo, useEffect, useState, type HTMLAttributes, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { Step, StepLine, Steps } from '@/components/ui/Steps';
import type { ProgressCard } from '@/features/progress/cardModel';
import type { SessionPlan } from '@/features/progress/SessionPlan';
import { RunRetryText } from '@/features/sessions/RunRetryText';
import { motionMs } from '@/lib/motion';
import { formatDuration } from '@/lib/timeWords';
import type { WorkPart } from '@/utils/finishedWork';
import type { ChatMsg } from '../types';
import { holdsQuery } from '../useMessageSearch';
import { runStateLabel } from '../utils';
import { RunSilence, RunTime } from '../components/RunClock';
import { agentNameFrom, useTranscriptEnv } from './env';
import { Earlier, PlanSteps } from './PlanSteps';
import type { StepDecision, TranscriptRun, TranscriptWaits } from './run';
import { StepRow, Words, type StepSearch } from './StepRow';
import { KeptStepsContext, useFoldDisclosure, useKeptSteps, useStepNames } from './keptSteps';
import { groupSteps, summarizeProbeGroup, type StepItem } from './stepGroups';
import { decisionsFor, diamondsOf, didNotFinish, isRunning, namesOf, sentenceOf, stepsOf, withDecisions, withLiveCalls, withOpenEnds, type WorkStep } from './steps';
import { useDisclosure } from './useDisclosure';

/** A running turn, and one that ended badly, shows this many steps; the rest are counted above them. */
const STEPS_SHOWN = 5;
/** How long to wait for a next call, which usually comes within it, before the agent is said to think. */
const LINGER_MS = 900;

export interface TurnSearch {
  /** The words to mark. */
  query: string;
  /** Names the visit while the search stands at a row of this turn. */
  reveal: string | null;
  /** The row it stands at. */
  at: ChatMsg | null;
}

interface WorkProps {
  /** Where the work stands on the page, for the reading place. */
  id: string;
  rows: readonly ChatMsg[];
  elapsed: number | null;
  /** The run that is adding to this work. */
  run?: TranscriptRun | null;
  plan?: SessionPlan | null;
  waits?: TranscriptWaits;
  /** This is how the chat stands: the steps show without a line to press when they ended badly. */
  last: boolean;
  /** Something came after this work, so every call of it came back. */
  followed: boolean;
  search?: TurnSearch;
}

function useStepSearch(search: TurnSearch | undefined): (step: WorkStep) => StepSearch | undefined {
  return (step) => (search && step.row && holdsQuery(step.row, search.query) ? { query: search.query, reveal: search.at === step.row ? search.reveal : null } : undefined);
}


/** The work behind an answer: open while the agent works, one line once it is done. */
export const Work = memo(function Work({ id, rows, elapsed, run, plan, waits, last, followed, search }: WorkProps) {
  const recorded = stepsOf(rows);
  const [phase, setPhase] = useState<'rest' | 'run' | 'fold'>(run ? 'run' : 'rest');
  // While the run is on, and for the moment until its last words are in, nobody can say that a call never came back
  const found = run ? withLiveCalls(recorded, run.activityLog) : withOpenEnds(recorded, followed || phase !== 'rest');
  const decisions = decisionsFor(found, waits?.commands);
  const steps = withDecisions(found, decisions);
  const { kept, isHeld, watch } = useKeptSteps(namesOf(steps));
  const [opened, setOpened] = useState(false);
  // When the answer is complete the steps fold into the line, unless somebody opened one
  if (run && phase !== 'run') setPhase('run');
  else if (!run && phase === 'run') setPhase(opened || steps.length === 0 ? 'rest' : 'fold');
  useEffect(() => {
    if (phase !== 'fold') return;
    const timer = setTimeout(() => setPhase('rest'), motionMs('fold'));
    return () => clearTimeout(timer);
  }, [phase]);

  const searchOf = useStepSearch(search);
  const decisionOf = (step: WorkStep) => decisions.get(step.key);
  const common = { searchOf, decisionOf, isHeld, watch, onOpened: () => setOpened(true) };
  if (run) return <KeptStepsContext value={kept}><RunningSteps steps={steps} run={run} plan={plan} waits={waits} {...common} /></KeptStepsContext>;
  if (steps.length === 0) return null;

  const waiting = [...decisions.values()].some((state) => state === 'waiting');
  const lastCall = steps.filter((step) => step.kind === 'call').at(-1);
  const badly = last && (decisions.size > 0 || lastCall?.failed || (lastCall && didNotFinish(lastCall)) || steps.at(-1)?.kind === 'stopped');
  if (badly && phase === 'rest' && (waiting || !opened || !search)) {
    return <KeptStepsContext value={kept}><div className="work-steps" {...watch}><LatestSteps steps={steps} {...common} /></div></KeptStepsContext>;
  }
  return (
    <KeptStepsContext value={kept}>
      <FinishedWork id={id} steps={steps} elapsed={elapsed} folding={phase === 'fold'} startsOpen={opened} reveal={search?.at && rows.includes(search.at) ? search.reveal : null} {...common} />
    </KeptStepsContext>
  );
});

interface RowProps {
  searchOf: (step: WorkStep) => StepSearch | undefined;
  decisionOf: (step: WorkStep) => StepDecision | undefined;
  onOpened: () => void;
}

interface StepsProps extends RowProps {
  steps: readonly WorkStep[];
  /** Whether the operator opened a step or a group, or stands on it, by its name. */
  isHeld: (name: string) => boolean;
  /** For the element around the steps (`useKeptSteps`). */
  watch: HTMLAttributes<HTMLElement>;
}

/** One folded milestone of consecutive read-only probe steps (and their thoughts). */
function ProbeGroupRow({ groupKey, steps, searchOf, decisionOf, onOpened }: RowProps & { groupKey: string; steps: readonly WorkStep[] }) {
  const { describeParty } = useTranscriptEnv();
  const nameOf = useStepNames();
  const reveal = steps.map((step) => searchOf(step)?.reveal).find(Boolean) ?? null;
  const { open, toggle } = useFoldDisclosure(groupKey, steps, reveal);
  const label = summarizeProbeGroup(steps, { agentName: agentNameFrom(describeParty) });
  return (
    <Step
      state="done"
      className="turn-step step-group"
      below={open && (
        <div className="step-below">
          <Steps label={label}>
            {steps.map((step) => <StepRow key={nameOf(step)} step={step} search={searchOf(step)} decision={decisionOf(step)} onOpened={onOpened} />)}
          </Steps>
        </div>
      )}
    >
      <button type="button" data-row-key={groupKey} data-step-name={groupKey} className="step-open reach" aria-expanded={open}
        onClick={() => { onOpened(); toggle(); }}>
        {label}
        <span className="type-small step-count" aria-hidden="true"> · {steps.length} steps</span>
        <ChevronRight className="step-arrow" data-open={open || undefined} aria-hidden="true" />
      </button>
    </Step>
  );
}

function renderItem(item: StepItem, nameOf: (step: WorkStep) => string, { searchOf, decisionOf, onOpened }: RowProps) {
  if (item.kind === 'group') {
    return <ProbeGroupRow key={item.key} groupKey={item.key} steps={item.steps} searchOf={searchOf} decisionOf={decisionOf} onOpened={onOpened} />;
  }
  return <StepRow key={nameOf(item.step)} step={item.step} search={searchOf(item.step)} decision={decisionOf(item.step)} onOpened={onOpened} />;
}

/** The last five grouped items, with "12 earlier steps" above them. What the operator added, opened or stands on is never among those. */
function LatestSteps({ steps, searchOf, decisionOf, onOpened, isHeld, children }: Omit<StepsProps, 'watch'> & { children?: ReactNode }) {
  const nameOf = useStepNames();
  const items = groupSteps(steps, decisionOf, { nameOf, isHeld: (step) => isHeld(nameOf(step)) });
  // One item more takes no more room than the line that would stand for it
  const cut = items.length > STEPS_SHOWN + 1 ? items.length - STEPS_SHOWN : 0;
  const stays = (item: StepItem) => (item.kind === 'group' ? isHeld(item.key) : item.step.kind === 'added' || isHeld(nameOf(item.step)));
  const earlier = items.slice(0, cut).filter((item) => !stays(item)).flatMap((item) => (item.kind === 'group' ? item.steps : [item.step]));
  const shown = items.filter((item, i) => i >= cut || stays(item));
  return (
    <>
      {earlier.length > 0 && <Earlier steps={earlier} searchOf={searchOf} decisionOf={decisionOf} onOpened={onOpened} />}
      <Steps label="Steps">
        {shown.map((item) => renderItem(item, nameOf, { searchOf, decisionOf, onOpened }))}
        {children}
      </Steps>
    </>
  );
}

interface FinishedProps extends StepsProps {
  id: string;
  elapsed: number | null;
  folding: boolean;
  startsOpen: boolean;
  reveal: string | null;
}

/** Takes ", 1 failed" off the end of the sentence, so that a narrow line cuts the words before it instead. */
function withoutFailures(parts: readonly WorkPart[], failed: number): { words: readonly WorkPart[]; end: string } {
  const last = parts[parts.length - 1];
  const end = `, ${failed} failed`;
  if (failed === 0 || last?.kind !== 'text' || !last.text.endsWith(end)) return { words: parts, end: '' };
  return { words: [...parts.slice(0, -1), { ...last, text: last.text.slice(0, -end.length) }], end };
}

/** One line: a diamond per step, what was done, how long it took. It opens to every step. */
function FinishedWork({ id, steps, elapsed, folding, startsOpen, reveal, isHeld, watch, ...common }: FinishedProps) {
  const { describeParty } = useTranscriptEnv();
  const nameOf = useStepNames();
  const { open, toggle } = useDisclosure(startsOpen, reveal);
  const { parts, text, failed } = sentenceOf(steps, { agentName: agentNameFrom(describeParty) });
  const { words, end: failures } = withoutFailures(parts, failed);
  const stop = !text.startsWith('Stopped') && steps.some((step) => step.kind === 'stopped') ? ', stopped' : '';
  const end = failures + stop;
  const time = elapsed === null ? '' : formatDuration(elapsed);
  // The operator's own words are no work to fold away. Folded, they stand under the line
  const added = steps.filter((step) => step.kind === 'added');
  return (
    <>
      <div className="work-head" data-row-key={id}>
        {/* The press lies under the whole line, so that a file named on it can be a link of its own */}
        <div className="work-line">
          <button type="button" className="work-press" aria-expanded={open} aria-label={`${text}${stop}${time && `, ${time}`}`} onClick={toggle} />
          <StepLine steps={diamondsOf(steps)} gap={9} />
          <span className="flex min-w-0 whitespace-pre">
            <span className="min-w-0 truncate"><Words parts={words} spoken={false} /></span>
            {end && <span className="shrink-0" aria-hidden="true">{end}</span>}
          </span>
          {time && <span className="type-mono shrink-0" aria-hidden="true">{time}</span>}
          <ChevronRight className="work-arrow" data-open={open || undefined} aria-hidden="true" />
        </div>
      </div>
      {(open || folding) && (
        <div className="work-steps" data-folding={(folding && !open) || undefined} {...watch}>
          <div className="min-h-0 min-w-0">
            <Steps label="Steps">
              {groupSteps(steps, common.decisionOf, { minCalls: 3, avoidSingleGroup: true, nameOf, isHeld: (step) => isHeld(nameOf(step)) }).map((item) => renderItem(item, nameOf, common))}
            </Steps>
          </div>
        </div>
      )}
      {!open && added.length > 0 && (
        <div className="work-steps">
          <Steps label="What you added">{added.map((step) => <StepRow key={step.key} step={step} search={common.searchOf(step)} />)}</Steps>
        </div>
      )}
    </>
  );
}

/** True once nothing has been out for a moment, so that the step between two calls does not blink. */
function useQuiet(quiet: boolean): boolean {
  const [settled, setSettled] = useState(quiet);
  if (!quiet && settled) setSettled(false);
  useEffect(() => {
    if (!quiet || settled) return;
    const timer = setTimeout(() => setSettled(true), LINGER_MS);
    return () => clearTimeout(timer);
  }, [quiet, settled]);
  return quiet && settled;
}

type RunningProps = StepsProps & Pick<WorkProps, 'plan' | 'waits'> & { run: TranscriptRun };

/** The steps while the agent works: its plan's, or its calls. */
function RunningSteps({ steps, run, plan, waits, ...common }: RunningProps) {
  const { agentName } = useTranscriptEnv();
  const { stream, retry, stage, lastEventAt } = run;
  const out = steps.some(isRunning);
  const waitingCommand = steps.some((step) => common.decisionOf(step) === 'waiting');
  const waiting = waitingCommand ? 'command' as const : waits?.asks ? 'question' as const : undefined;
  const writes = run.text !== '' && stage === 'streaming';
  const quiet = useQuiet(!out);
  const instead = stream.isRecovering
    ? <>Resyncing transcript{stream.recoveryReason ? `: ${stream.recoveryReason}` : ''}</>
    : retry ? <RunRetryText retry={retry} /> : undefined;
  // While it waits for somebody it does not work, so its silence is no news
  const silence = waiting ? null : <RunSilence lastEvent={Math.max(lastEventAt, retry?.retryAt ?? 0)} />;

  if (plan?.card && !plan.over && plan.card.steps.length > 0) {
    return (
      <div role="group" aria-label={`${agentName} is working`}>
        <PlanSteps plan={{ ...plan, card: plan.card as ProgressCard }} work={steps} instead={instead} waiting={waiting} {...common} />
        {silence}
      </div>
    );
  }

  const ended = steps.map((step) => step.live?.completedAt ?? (step.row ? step.at : 0)).reduce((a, b) => Math.max(a, b), run.startedAt ?? 0);
  const thinks = !out && !writes && !waiting && (quiet || steps.length === 0);
  if (steps.length === 0 && waiting === 'question') return null;
  return (
    <div role="group" aria-label={`${agentName} is working`} className="work-steps" aria-live="off" {...common.watch}>
      {(steps.length > 0 || thinks || instead) && (
        <LatestSteps steps={steps} {...common}>
          {(instead || thinks) && (
            <Step state="now" className="turn-step" time={<RunTime startedAt={ended || undefined} />}>
              <span aria-live="polite">{instead ?? runStateLabel(stage)}</span>
            </Step>
          )}
          {waiting === 'question' && !out && <Step state="needs" className="turn-step" on="asks you">A question</Step>}
        </LatestSteps>
      )}
      {plan?.card && !plan.over && <PlanSteps plan={{ ...plan, card: plan.card }} work={[]} {...common} watch={undefined} />}
      {silence}
    </div>
  );
}
