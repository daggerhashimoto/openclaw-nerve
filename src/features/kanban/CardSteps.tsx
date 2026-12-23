import { useEffect, useRef, useState } from 'react';
import { StepLine, type StepState } from '@/components/ui/Steps';
import { useSessionContext } from '@/contexts/SessionContext';
import type { ProgressStep, StepState as PlanState } from '@/features/progress/cardModel';
import { useProgressCard } from '@/features/progress/useProgressCard';
import { RunRetryText } from '@/features/sessions/RunRetryText';
import { getStatusMeta } from '@/features/sessions/statusUtils';
import { isGranularLive } from '@/lib/paneState';
import type { TaskRunLink } from './types';

/** More steps than this are said in words, "4 of 12". */
export const MOST_STEPS = 8;

const DRAWN: Record<PlanState, StepState> = { completed: 'done', in_progress: 'now', pending: 'next' };

/**
 * What each run's plan said last. A card that comes back on screen has its line at once, and does
 * not grow under the pointer. A few hundred runs are more than one evening has.
 */
const lastPlans = new Map<string, readonly ProgressStep[]>();
const MOST_PLANS = 300;

function remember(sessionKey: string, steps: readonly ProgressStep[]) {
  lastPlans.delete(sessionKey);
  lastPlans.set(sessionKey, steps);
  if (lastPlans.size > MOST_PLANS) lastPlans.delete(lastPlans.keys().next().value ?? '');
}

/** Whether an element is on screen, or close to it. */
function useOnScreen() {
  const element = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (!element.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => setSeen(entries.some((entry) => entry.isIntersecting)), { rootMargin: '80px' });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  return { element, seen };
}

/** Asks for the plan as long as it is on screen, and hands it up. It draws nothing. */
function PlanReader({ sessionKey, onSteps }: { sessionKey: string; onSteps: (steps: readonly ProgressStep[]) => void }) {
  const steps = useProgressCard(sessionKey).card?.steps;
  useEffect(() => {
    if (!steps) return;
    remember(sessionKey, steps);
    onSteps(steps);
  }, [steps, sessionKey, onSteps]);
  return null;
}

/** The tool an agent uses now, or what it waits for, when its run has no plan. */
function LiveStep({ run }: { run: TaskRunLink }) {
  const { agentStatus } = useSessionContext();
  const state = (run.childSessionKey && agentStatus[run.childSessionKey]) || agentStatus[run.sessionKey];
  if (!state || !isGranularLive(state)) return null;
  if (state.retry) return <RunRetryText retry={state.retry} short className="type-small truncate" />;
  const { name, text } = getStatusMeta(state);
  const words = [name, text].filter(Boolean).join(' ');
  return <span className="type-small truncate" title={words}>{words}</span>;
}

/** The steps of a run lying on their line, with the name of the current one. */
export function CardSteps({ run, stopping = false }: { run: TaskRunLink; stopping?: boolean }) {
  const { element, seen } = useOnScreen();
  const key = run.childSessionKey;
  const [steps, setSteps] = useState<readonly ProgressStep[]>(() => (key && lastPlans.get(key)) || []);
  const at = steps.findIndex((step) => step.status === 'in_progress');
  const current = at === -1 ? steps.findIndex((step) => step.status === 'pending') : at;
  const place = current === -1 ? steps.length : current + 1;
  return (
    <div ref={element} className="card-steps">
      {key && seen && <PlanReader sessionKey={key} onSteps={setSteps} />}
      {steps.length === 0 && <LiveStep run={run} />}
      {steps.length > 0 && steps.length <= MOST_STEPS && (
        <StepLine
          gap={10}
          still
          label={`Step ${place} of ${steps.length}`}
          steps={steps.map((step) => (stopping && step.status === 'in_progress' ? 'done' : DRAWN[step.status]))}
        />
      )}
      {steps.length > MOST_STEPS && <span className="type-mono shrink-0">{place} of {steps.length}</span>}
      {steps.length > 0 && <span className="type-small min-w-0 truncate" title={steps[current]?.step}>{steps[current]?.step ?? 'All steps are done'}</span>}
    </div>
  );
}
