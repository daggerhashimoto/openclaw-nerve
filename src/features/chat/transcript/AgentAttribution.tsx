import { AgentKey } from '@/components/ui/AgentKey';
import type { AgentParty } from '../agentMessages';
import { useTranscriptEnv, type DescribeParty } from './env';

export function PartyIcon({ party }: { party?: AgentParty }) {
  if (!party?.agentId) return null;
  return <AgentKey className="turn-party-icon" name={party.name} agentId={party.agentId} size={22} decorative />;
}

export function AgentAttribution({ who, fallback }: { who?: Parameters<DescribeParty>[0]; fallback: string }) {
  const { describeParty, onOpenSession, sessionKey } = useTranscriptEnv();
  const party = who && describeParty?.(who);
  const from = who?.sessionKey;
  const words = party ? `From ${party.name}${party.chat ? `, ${party.chat}` : ''}` : fallback;
  const label = <><PartyIcon party={party} />{words}</>;
  return (
    <p className="turn-under">
      {from && party?.listed && from !== sessionKey && onOpenSession
        ? <button type="button" className="turn-from reach" onClick={() => onOpenSession(from)} title={`Open ${party.name}’s chat`}>{label}</button>
        : label}
    </p>
  );
}
