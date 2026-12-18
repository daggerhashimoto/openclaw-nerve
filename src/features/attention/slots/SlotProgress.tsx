import { useGateway } from '@/contexts/GatewayContext';
import { summarizeProgress } from '@/features/progress/cardModel';
import { ProgressDetails, ProgressReadError } from '@/features/progress/ProgressDetails';
import { useProgressCard } from '@/features/progress/useProgressCard';
import type { WorkingSlot } from './buildWorkingSlots';

export function SlotProgress({ slot }: { slot: WorkingSlot }) {
  const { nativeAttention } = useGateway();
  const target = slot.progress;
  if (!target || !slot.sessionKey) return null;
  const agentId = nativeAttention?.progressAgentScope ? slot.agentId : undefined;
  return <PlanDetails key={JSON.stringify([target.epoch, slot.sessionKey, target.sessionId, slot.agentId, agentId])}
    sessionKey={slot.sessionKey} agentId={agentId} refresh={target.refresh} />;
}

function PlanDetails({ sessionKey, agentId, refresh }: { sessionKey: string; agentId?: string; refresh: number }) {
  const { card, stale, reload } = useProgressCard(sessionKey, { agentId, refresh });
  if (!card) return stale ? <ProgressReadError reload={reload} /> : null;
  const { done, headline } = summarizeProgress(card);
  return (
    <details className="min-w-0 break-words text-[0.867rem] text-muted-foreground">
      <summary className="min-h-[44px] cursor-pointer py-2.5 leading-snug [overflow-wrap:anywhere]">
        Agent plan{card.steps.length ? ` · ${done}/${card.steps.length}` : ''} · {headline.slice(0, 120)}
        {stale && ' · May be out of date'}
      </summary>
      <div className="mt-1 rounded border border-border p-2">
        {stale && <button type="button" className="min-h-8 cursor-pointer underline" onClick={reload}>Retry</button>}
        <ProgressDetails card={card} />
      </div>
    </details>
  );
}
