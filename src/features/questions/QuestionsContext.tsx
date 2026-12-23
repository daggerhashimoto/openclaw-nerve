/* eslint-disable react-refresh/only-export-components -- provider and hook are intentionally co-located */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { useKept } from '@/features/workspace/panel/useKept';
import { useQuestions, type QuestionsApi } from './useQuestions';

export const QuestionsContext = createContext<QuestionsApi | null>(null);

/** OpenClaw ask_user questions for every session, answered from the dock above the composer. */
export function QuestionsProvider({ children }: { children: ReactNode }) {
  const { rpc, subscribe, connectionState, connectionEpoch, viewerEpoch, nativeAttention, methods } = useGateway();
  const { currentSession } = useSessionContext();
  const api = useQuestions({
    rpc, subscribe, connectionState, connectionEpoch, viewerEpoch, currentSessionKey: currentSession,
    requesterEnabled: nativeAttention?.requester === true,
    canResolve: (!methods || methods.has('question.resolve')) && (nativeAttention?.questions ?? true),
  });
  const known = useKept(api.state.prompts, connectionState === 'reconnecting');
  const value = useMemo(() => ({ ...api, known }), [api, known]);
  return <QuestionsContext.Provider value={value}>{children}</QuestionsContext.Provider>;
}

/** The question store, or null outside a QuestionsProvider (tests that render the app shell bare). */
export function useQuestionsContext(): QuestionsApi | null {
  return useContext(QuestionsContext);
}
