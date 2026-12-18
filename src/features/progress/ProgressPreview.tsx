import { useGatewayOptional } from '@/contexts/GatewayContext';
import { getSessionKey, type Session } from '@/types';
import { summarizeProgress } from './cardModel';
import { useProgressCard } from './useProgressCard';

export function ProgressPreview({ session }: { session: Session }) {
  const gateway = useGatewayOptional();
  const sessionKey = getSessionKey(session);
  if (!sessionKey || !gateway?.nativeAttention?.progress) return null;
  return <Preview key={JSON.stringify([gateway.connectionEpoch, sessionKey, session.sessionId])}
    sessionKey={sessionKey} startedAt={session.startedAt} />;
}

function Preview({ sessionKey, startedAt }: { sessionKey: string; startedAt?: number }) {
  const { card, stale } = useProgressCard(sessionKey);
  if (!card || stale || (startedAt && card.updatedAt && card.updatedAt < startedAt)) return null;
  const { headline, done } = summarizeProgress(card);
  return (
    <div className="mt-1 border-t border-border pt-2 text-[0.8rem]">
      <div className="flex justify-between gap-2 text-muted-foreground">
        Progress
        {card.steps.length > 0 && <span className="font-mono tabular">{done}/{card.steps.length}</span>}
      </div>
      <div className="mt-0.5 line-clamp-2 [overflow-wrap:anywhere]">{headline}</div>
    </div>
  );
}
