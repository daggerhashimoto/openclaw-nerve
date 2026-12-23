/* eslint-disable react-refresh/only-export-components -- provider and hook are intentionally co-located */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { useKept } from '@/features/workspace/panel/useKept';
import type { QuestionsState } from './questionModel';
import { useQuestions, type QuestionsApi } from './useQuestions';

export const QuestionsContext = createContext<QuestionsApi | null>(null);

/** What is asked, without what is being written: it stays the same object while somebody types. */
export interface AskedQuestions extends Pick<QuestionsState, 'prompts' | 'historyRedactions'> {
  /** As they were when the line dropped, until it is back. Only for showing and counting them. */
  known: QuestionsState['prompts'];
  canResolve: boolean;
}
const AskedContext = createContext<AskedQuestions | null>(null);

/** OpenClaw ask_user questions for every session, answered from the message box of their chat, a task's page or the Desk. */
export function QuestionsProvider({ children }: { children: ReactNode }) {
  const { rpc, subscribe, connectionState, connectionEpoch, viewerEpoch, nativeAttention, methods } = useGateway();
  const { currentSession } = useSessionContext();
  const api = useQuestions({
    rpc, subscribe, connectionState, connectionEpoch, viewerEpoch, currentSessionKey: currentSession,
    requesterEnabled: nativeAttention?.requester === true,
    canResolve: (!methods || methods.has('question.resolve')) && (nativeAttention?.questions ?? true),
  });
  const { prompts, historyRedactions } = api.state;
  // Back on the line the store is empty until it has read the list, and that is not to be seen
  const known = useKept(prompts, connectionState === 'reconnecting' || (connectionState === 'connected' && api.listed === false));
  const value = useMemo(() => ({ ...api, known }), [api, known]);
  const canResolve = api.canResolve !== false;
  const asked = useMemo(() => ({ prompts, known, historyRedactions, canResolve }), [prompts, known, historyRedactions, canResolve]);
  return (
    <QuestionsContext.Provider value={value}>
      <AskedContext.Provider value={asked}>{children}</AskedContext.Provider>
    </QuestionsContext.Provider>
  );
}

/** The questions alone, for whoever shows that something is asked. Null outside a QuestionsProvider. */
export function useAskedQuestions(): AskedQuestions | null {
  return useContext(AskedContext);
}

/** The question store, or null outside a QuestionsProvider (tests that render the app shell bare). */
export function useQuestionsContext(): QuestionsApi | null {
  return useContext(QuestionsContext);
}
