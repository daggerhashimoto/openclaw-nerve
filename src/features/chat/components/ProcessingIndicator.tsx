import { nameHueStyle } from '@/lib/agentColors';
import type { ProcessingStage } from '@/contexts/ChatContext';
import { Pane } from '@/components/ui/Pane';
import { ThinkingDots } from './ThinkingDots';
import { RunSilence, RunTime } from './RunClock';

interface ProcessingIndicatorProps {
  stage?: ProcessingStage;
  elapsedMs?: number;
  lastEventTimestamp: number;
  isRecovering?: boolean;
  recoveryReason?: string | null;
  /** Agent display name for the header line. */
  agentName?: string;
  /** Identity hue of the agent family; colours the name. */
  agentHue?: string;
}

/**
 * Processing status shown in the transcript while the agent works and before
 * any prose streams in. It reads like the head of the agent's next message:
 *
 * - Header line: live pane, agent name, run state ("Thinking", "Running",
 *   "Writing") and the elapsed clock
 * - Recovery and stale notes as plain muted text
 *
 * What the agent is doing follows on its own line (LiveToolLine).
 */
export function ProcessingIndicator({
  stage,
  elapsedMs,
  lastEventTimestamp,
  isRecovering = false,
  recoveryReason = null,
  agentName = 'Agent',
  agentHue,
}: ProcessingIndicatorProps) {
  return (
    <div className="relative flex flex-col gap-1.5 pb-1 pl-6 pt-2" aria-label={`${agentName} is working`} role="group">
      <div className="flex min-h-[var(--row-unit)] items-center gap-2 text-[0.867rem]">
        <Pane state="live" size="sm" className="absolute left-0 top-[1.1rem]" />
        <span className={`min-w-0 truncate font-display font-semibold text-foreground ${agentHue ? 'name-hued' : ''}`} style={nameHueStyle(agentHue)}>{agentName}</span>
        <ThinkingDots stage={stage} />
        <span className="shrink-0 font-mono text-[0.8rem] tabular text-live-text"><RunTime fallback={elapsedMs} /></span>
      </div>

      {isRecovering && (
        <div className="text-[0.8rem] text-muted-foreground">
          Resyncing transcript{recoveryReason ? `: ${recoveryReason}` : ''}
        </div>
      )}

      <RunSilence lastEvent={lastEventTimestamp} />
    </div>
  );
}
