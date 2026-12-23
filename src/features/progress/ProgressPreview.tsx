import { useGatewayOptional } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { getChatRoomNames, getSessionAgentId } from '@/features/sessions/sessionKeys';
import { getSessionKey, type Session } from '@/types';
import { summarizeProgress } from './cardModel';
import { useProgressCard } from './useProgressCard';

export function ProgressPreview({ session }: { session: Session }) {
  const gateway = useGatewayOptional();
  const sessionKey = getSessionKey(session);
  if (!sessionKey || !gateway?.nativeAttention?.progress) return null;
  const key = JSON.stringify([gateway.connectionEpoch, sessionKey, session.sessionId]);
  if (!getSessionAgentId(sessionKey) && gateway.nativeAttention.progressAgentScope) {
    return <OwnedPreview key={key} sessionKey={sessionKey} startedAt={session.startedAt} />;
  }
  return <Preview key={key} sessionKey={sessionKey} startedAt={session.startedAt} />;
}

interface PreviewProps {
  sessionKey: string;
  startedAt?: number;
  agentId?: string | null;
}

function OwnedPreview({ sessionKey, startedAt }: PreviewProps) {
  const { sessions } = useSessionContext();
  const { agentId } = getChatRoomNames(sessionKey, sessions);
  return <Preview key={agentId} sessionKey={sessionKey} startedAt={startedAt} agentId={agentId} />;
}

function Preview({ sessionKey, startedAt, agentId }: PreviewProps) {
  const { card, stale } = useProgressCard(sessionKey, { agentId });
  if (!card || stale || (startedAt && card.updatedAt && card.updatedAt < startedAt)) return null;
  const { headline, done } = summarizeProgress(card);
  return (
    <div className="type-small mt-[0.4rem] border-t border-border pt-[0.4rem] text-foreground">
      <div className="flex justify-between gap-2 text-muted-foreground">
        Progress
        {card.steps.length > 0 && <span className="type-mono">{done}/{card.steps.length}</span>}
      </div>
      <div className="mt-0.5 line-clamp-2 [overflow-wrap:anywhere]">{headline}</div>
    </div>
  );
}
