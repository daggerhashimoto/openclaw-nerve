import type { StepState } from '@/components/ui/Steps';
import { useSessionContext } from '@/contexts/SessionContext';
import { summarizeProgress, type StepState as PlanState } from '@/features/progress/cardModel';
import { useProgressCard } from '@/features/progress/useProgressCard';
import { getSessionDisplayLabel, getSessionAgentId } from '@/features/sessions/sessionKeys';
import { sessionPaneState } from '@/lib/paneState';
import { getSessionKey } from '@/types';
import { useTranscriptEnv, type HandedWorkProps } from './transcript/env';
import { HandedCard } from './transcript/HandedWork';

const STEP: Record<PlanState, StepState> = { completed: 'done', in_progress: 'now', pending: 'next' };

/** The card of a chat this one started, as the list of chats and the plan of that chat tell it. */
export function HandedChat({ sessionKey, title, agentId, onOpen }: HandedWorkProps) {
  const { sessions, busyState, agentStatus } = useSessionContext();
  const { describeParty } = useTranscriptEnv();
  const owner = getSessionAgentId(sessionKey) ?? agentId;
  const { card } = useProgressCard(sessionKey, { agentId: owner });
  const session = sessions.find((row) => getSessionKey(row) === sessionKey);
  const name = describeParty?.({ sessionKey, agentId: owner }).name ?? owner ?? 'Another agent';
  // A chat that is gone keeps its name on the card, and nothing opens
  const state = session ? sessionPaneState(session, { busyState, agentStatus }) : 'off';
  const plan = card && summarizeProgress(card);
  const steps = card?.steps.map(({ status }) => (state === 'live' || status !== 'in_progress' ? STEP[status] : 'stopped')) ?? [];
  return (
    <HandedCard
      agentId={owner}
      agentName={name}
      title={title ?? (session ? getSessionDisplayLabel(session, name) : 'A task')}
      state={state}
      steps={steps}
      words={state === 'off' && plan?.complete ? 'Done' : plan?.headline ?? (state === 'live' ? 'Working' : undefined)}
      startedAt={session?.startedAt}
      onOpen={session && onOpen ? () => onOpen(sessionKey) : undefined}
    />
  );
}
