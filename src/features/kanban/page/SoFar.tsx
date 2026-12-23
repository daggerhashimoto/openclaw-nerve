import { Step, Steps, type StepState } from '@/components/ui/Steps';
import { useSessionContext } from '@/contexts/SessionContext';
import type { StepState as PlanState } from '@/features/progress/cardModel';
import { useProgressCard } from '@/features/progress/useProgressCard';
import { RunRetryText } from '@/features/sessions/RunRetryText';
import { getStatusMeta } from '@/features/sessions/statusUtils';
import { PanelPart } from '@/features/workspace/panel';
import { isGranularLive } from '@/lib/paneState';
import type { TaskRunLink } from '../types';

const DRAWN: Record<PlanState, StepState> = { completed: 'done', in_progress: 'now', pending: 'next' };

function useLiveStep(run: TaskRunLink) {
  const { agentStatus } = useSessionContext();
  const state = (run.childSessionKey && agentStatus[run.childSessionKey]) || agentStatus[run.sessionKey];
  return state && isGranularLive(state) ? state : null;
}

/** The plan of the run, or the tool it uses now. A plan records no times, so none are shown. */
export function SoFar({ run, agentName }: { run: TaskRunLink; agentName: string }) {
  const steps = useProgressCard(run.childSessionKey ?? run.sessionKey).card?.steps ?? [];
  const live = useLiveStep(run);
  if (steps.length === 0 && !live) return null;
  const { name, text } = live ? getStatusMeta(live) : { name: undefined, text: '' };
  return (
    <PanelPart name="So far">
      <Steps label={`What ${agentName} did`} className="pt-[0.2667rem]">
        {steps.length > 0
          ? steps.map((step, i) => <Step key={i} state={DRAWN[step.status]}>{step.step}</Step>)
          : <Step state="now" on={text || undefined} mono={Boolean(name)}>{live?.retry ? <RunRetryText retry={live.retry} /> : name ?? 'At work'}</Step>}
      </Steps>
    </PanelPart>
  );
}
