/* eslint-disable react-refresh/only-export-components -- provider and hook are intentionally co-located */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { useOnTheWay } from '@/features/attention/onTheWay';
import { useKept } from '@/features/workspace/panel/useKept';
import type { QuestionsState } from './questionModel';
import { useQuestions, type QuestionsApi } from './useQuestions';

export const QuestionsContext = createContext<QuestionsApi | null>(null);

/**
 * What is asked, without what is being written: it stays the same object while somebody types. A question that
 * was answered on the Desk, where the answer waits for Undo, is not asked any more. The Desk itself reads the store.
 */
export interface AskedQuestions extends Pick<QuestionsState, 'prompts' | 'historyRedactions'> {
  /** As they were when the line dropped, until it is back. Only for showing and counting them. */
  known: QuestionsState['prompts'];
  canResolve: boolean;
  /** False while the open questions of this connection were not read yet, so nobody can say that nothing is asked. */
  listed?: boolean;
}
const AskedContext = createContext<AskedQuestions | null>(null);

/** An answer that is out is known here first: the question is then only left out until it has ended. */
function withoutDecided(prompts: QuestionsState['prompts'], decided: ReadonlySet<string>): QuestionsState['prompts'] {
  const open = Object.entries(prompts).filter(([id, { status }]) => !(status === 'pending' && decided.has(id)));
  return open.length === Object.keys(prompts).length ? prompts : Object.fromEntries(open);
}

/** OpenClaw ask_user questions for every session, answered from the message box of their chat, a task's page or the Desk. */
export function QuestionsProvider({ children }: { children: ReactNode }) {
  const { rpc, subscribe, connectionState, connectionEpoch, viewerEpoch, nativeAttention, methods } = useGateway();
  const { currentSession } = useSessionContext();
  const api = useQuestions({
    rpc, subscribe, connectionState, connectionEpoch, viewerEpoch, currentSessionKey: currentSession,
    requesterEnabled: nativeAttention?.requester === true,
    canResolve: (!methods || methods.has('question.resolve')) && (nativeAttention?.questions ?? true),
  });
  // Back on the line the store is empty until it has read the list, and that is not to be seen
  const known = useKept(api.state.prompts, connectionState === 'reconnecting' || (connectionState === 'connected' && api.listed === false));
  const value = useMemo(() => ({ ...api, known }), [api, known]);
  return <ProvideQuestions api={value}>{children}</ProvideQuestions>;
}

/** Hands a store to everything below it, whole and as {@link AskedQuestions}. */
export function ProvideQuestions({ api, children }: { api: QuestionsApi; children: ReactNode }) {
  const { prompts, historyRedactions } = api.state;
  const known = api.known ?? prompts;
  const canResolve = api.canResolve !== false;
  const decided = useOnTheWay('questions');
  const asked = useMemo(
    () => ({ prompts: withoutDecided(prompts, decided), known: withoutDecided(known, decided), historyRedactions, canResolve, listed: api.listed }),
    [prompts, known, decided, historyRedactions, canResolve, api.listed],
  );
  return (
    <QuestionsContext.Provider value={api}>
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
