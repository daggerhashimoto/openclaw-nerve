/** A live question store for tests: the real rules, with a gateway made of two functions. */
import { act } from '@testing-library/react';
import { useLayoutEffect, useMemo, type ReactNode } from 'react';
import { vi } from 'vitest';
import { useKept } from '@/features/workspace/panel/useKept';
import type { GatewayEvent } from '@/types';
import { QuestionsContext } from './QuestionsContext';
import { useQuestions, type QuestionsApi } from './useQuestions';

type Answer = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export function questionGateway(records: Record<string, unknown>[] = [], resolve: Answer = async (_method, params) => ({ status: 'answered', id: params?.id })) {
  const listeners = new Set<(event: GatewayEvent) => void>();
  const listed = [...records];
  const rpc = vi.fn<Answer>(async (method, params) => (method === 'question.list' ? { questions: listed } : resolve(method, params)));
  const emit = (event: string, payload: unknown) => {
    act(() => { for (const listener of [...listeners]) listener({ type: 'event', event, payload } as GatewayEvent); });
  };
  const latest: { api: QuestionsApi | null } = { api: null };

  function Provider({ children, sessionKey, canResolve, connection = 'connected', epoch }: {
    children: ReactNode;
    sessionKey: string;
    canResolve?: boolean;
    connection?: 'connected' | 'reconnecting';
    /** Moves with every new connection. */
    epoch?: number;
  }) {
    const live = useQuestions({ rpc, subscribe, connectionState: connection, connectionEpoch: epoch, viewerEpoch: 1, currentSessionKey: sessionKey, canResolve });
    const known = useKept(live.state.prompts, connection === 'reconnecting');
    const api = useMemo(() => ({ ...live, known }), [live, known]);
    useLayoutEffect(() => { latest.api = api; });
    return <QuestionsContext.Provider value={api}>{children}</QuestionsContext.Provider>;
  }
  const subscribe = (listener: (event: GatewayEvent) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  return {
    rpc,
    Provider,
    api: () => latest.api as QuestionsApi,
    /** What the gateway was told, without the reads. */
    sent: () => rpc.mock.calls.filter(([method]) => method !== 'question.list').map(([, params]) => params),
    ask: (record: Record<string, unknown>) => emit('question.requested', record),
    over: (id: string, status = 'answered', answers?: Record<string, string[]>) => emit('question.resolved', { id, status, ...(answers ? { answers: { answers } } : {}) }),
  };
}
