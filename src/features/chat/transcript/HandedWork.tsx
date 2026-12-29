import { ChevronRight } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { StepLine, type StepState } from '@/components/ui/Steps';
import type { PaneState } from '@/lib/paneState';
import { RunTime } from '../components/RunClock';

export interface HandedCardProps {
  agentId?: string;
  agentName: string;
  title: string;
  state: PaneState;
  steps?: readonly StepState[];
  /** The step it is at, or what became of it. */
  words?: string;
  /** Epoch ms; the clock counts from it while the work goes on. */
  startedAt?: number | null;
  onOpen?: () => void;
}

const STANDS: Record<PaneState, string> = { live: 'works on it', operator: 'waits for you', error: 'failed', off: 'at rest' };

/** The card of work handed to another agent. Pressing it opens that chat. */
export function HandedCard({ agentId, agentName, title, state, steps = [], words, startedAt, onOpen }: HandedCardProps) {
  return (
    <button type="button" className="handed surface-plate" data-edge={state === 'off' ? undefined : state} disabled={!onOpen} onClick={onOpen}
      aria-label={[title, `${agentName} ${STANDS[state]}`, words].filter(Boolean).join(', ')}>
      <AgentKey agentId={agentId} name={agentName} state={state} decorative />
      <span className="min-w-0 flex-1">
        <span className="type-card block truncate">{title}</span>
        <span className="flex items-center gap-[0.8rem]">
          {steps.length > 0 && steps.length <= 8 && <StepLine steps={steps} gap={10} still />}
          {words && <span className="type-small min-w-0 truncate">{words}</span>}
        </span>
      </span>
      {state === 'live' && startedAt != null && <span className="type-mono text-live-text"><RunTime startedAt={startedAt} /></span>}
      <ChevronRight className="handed-arrow" aria-hidden="true" />
    </button>
  );
}
