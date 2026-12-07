import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { GatewayEvent } from '@/types';
import { useQuestions, type UseQuestionsInput } from './useQuestions';
import { pendingForSession, resolvedForSession } from './questionModel';
import { lifestyleRecord } from './testFixtures';

const SESSION = 'agent:lifestyle:main';

function setup(options: { list?: unknown[]; resolve?: (params: Record<string, unknown>) => unknown; now?: number } = {}) {
  const handlers = new Set<(msg: GatewayEvent) => void>();
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'question.list') return { questions: options.list ?? [] };
    if (method === 'question.resolve') {
      if (options.resolve) return options.resolve(params ?? {});
      return 'cancel' in (params ?? {}) ? { status: 'cancelled' } : { status: 'answered', answers: params?.answers };
    }
    throw new Error(`unexpected ${method}`);
  });
  const subscribe = (h: (msg: GatewayEvent) => void) => { handlers.add(h); return () => { handlers.delete(h); }; };
  const emit = (event: string, payload: unknown) => act(() => {
    for (const h of handlers) h({ type: 'event', event, payload });
  });
  const clock = { t: options.now ?? 10_000 };
  const initialProps: UseQuestionsInput = {
    rpc,
    subscribe,
    connectionState: 'connected',
    currentSessionKey: SESSION,
    now: () => clock.t,
  };
  const hook = renderHook((props: UseQuestionsInput) => useQuestions(props), { initialProps });
  return { hook, rpc, calls, emit, clock, initialProps };
}

describe('useQuestions', () => {
  it('recovers pending questions with question.list on connect', async () => {
    const { hook, calls } = setup({ list: [lifestyleRecord()] });
    await waitFor(() => expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1));
    expect(calls[0]).toEqual({ method: 'question.list', params: {} });
  });

  it('lists again on reconnect and on session switch', async () => {
    const { hook, calls, initialProps } = setup();
    await waitFor(() => expect(calls).toHaveLength(1));
    hook.rerender({ ...initialProps, connectionState: 'reconnecting' });
    hook.rerender({ ...initialProps, connectionState: 'connected' });
    await waitFor(() => expect(calls).toHaveLength(2));
    hook.rerender({ ...initialProps, currentSessionKey: 'agent:main:main' });
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.every((c) => c.method === 'question.list')).toBe(true);
  });

  it('shows a requested question and dismisses it on question.resolved', async () => {
    const { hook, emit, calls } = setup();
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', lifestyleRecord());
    expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);
    emit('question.resolved', { id: 'q-1', status: 'answered', answers: { answers: { use_moment: ['Evenings'] } } });
    expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(0);
    expect(resolvedForSession(hook.result.current.state, SESSION)[0].answers).toEqual({ use_moment: ['Evenings'] });
  });

  it('submits every answer through question.resolve', async () => {
    const { hook, emit, calls } = setup();
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', lifestyleRecord());
    act(() => {
      hook.result.current.toggleOption('q-1', 'use_moment', 'Evenings');
      hook.result.current.toggleOption('q-1', 'glance_job', 'Weather');
      hook.result.current.setFreeText('q-1', 'glance_job', 'Tides');
      hook.result.current.setFreeText('q-1', 'tuna_identity', 'Yellowfin');
    });
    await act(() => hook.result.current.submit('q-1'));
    expect(calls[1]).toEqual({
      method: 'question.resolve',
      params: {
        id: 'q-1',
        answers: { answers: { use_moment: ['Evenings'], glance_job: ['Weather', 'Tides'], tuna_identity: ['Yellowfin'] } },
      },
    });
    const [ended] = resolvedForSession(hook.result.current.state, SESSION);
    expect(ended.status).toBe('answered');
    expect(ended.answers?.tuna_identity).toEqual(['Yellowfin']);
  });

  it('does not submit while a question has no answer', async () => {
    const { hook, emit, calls } = setup();
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', lifestyleRecord());
    act(() => { hook.result.current.toggleOption('q-1', 'use_moment', 'Evenings'); });
    await act(() => hook.result.current.submit('q-1'));
    expect(calls).toHaveLength(1);
    expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);
  });

  it('skips with cancel: true', async () => {
    const { hook, emit, calls } = setup();
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', lifestyleRecord());
    await act(() => hook.result.current.skip('q-1'));
    expect(calls[1]).toEqual({ method: 'question.resolve', params: { id: 'q-1', cancel: true } });
    expect(resolvedForSession(hook.result.current.state, SESSION)[0].status).toBe('cancelled');
  });

  it('keeps the draft and shows the gateway error when an answer is rejected', async () => {
    const { hook, emit, calls } = setup({
      resolve: () => { throw new Error("question 'glance_job' requires an answer"); },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', lifestyleRecord({ questions: lifestyleRecord().questions.slice(0, 1) }));
    act(() => { hook.result.current.toggleOption('q-1', 'use_moment', 'Evenings'); });
    await act(() => hook.result.current.submit('q-1'));
    const s = hook.result.current.state;
    expect(s.errors['q-1']).toBe("The answer was not accepted: question 'glance_job' requires an answer");
    expect(s.submitting['q-1']).toBeUndefined();
    expect(s.drafts['q-1'].use_moment.selected).toEqual(['Evenings']);
  });

  it('routes a composer message into the dock instead of sending it', async () => {
    const { hook, emit, calls } = setup();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(hook.result.current.routeComposerMessage(SESSION, 'hello')).toBe(false);
    emit('question.requested', lifestyleRecord());
    let routed = false;
    act(() => { routed = hook.result.current.routeComposerMessage(SESSION, 'use_moment: 2\nglance_job: Weather'); });
    expect(routed).toBe(true);
    const s = hook.result.current.state;
    expect(s.drafts['q-1'].use_moment.selected).toEqual(['Evenings']);
    expect(s.drafts['q-1'].glance_job.selected).toEqual(['Weather']);
    expect(s.notices['q-1']).toMatch(/filled in the answers/);
    // another session's composer is not affected
    expect(hook.result.current.routeComposerMessage('agent:main:main', 'hi')).toBe(false);
  });

  it('routes into the question the caller names, when the session has more than one', async () => {
    const { hook, emit, calls } = setup();
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', lifestyleRecord());
    emit('question.requested', lifestyleRecord({ id: 'q-2', createdAtMs: lifestyleRecord().createdAtMs + 1000 }));
    act(() => { hook.result.current.routeComposerMessage(SESSION, 'glance_job: Weather', 'q-2'); });
    const s = hook.result.current.state;
    expect(s.drafts['q-2'].glance_job.selected).toEqual(['Weather']);
    expect(s.drafts['q-1']?.glance_job?.selected ?? []).toEqual([]);
    // A named question that has ended takes nothing, and no other question stands in for it.
    let routed = true;
    act(() => { routed = hook.result.current.routeComposerMessage(SESSION, 'glance_job: Weather', 'q-gone'); });
    expect(routed).toBe(false);
    expect(hook.result.current.state.drafts['q-1']?.glance_job?.selected ?? []).toEqual([]);
  });

  it('clears stuck submitting state when connectionState transitions connected -> reconnecting', async () => {
    const handlers = new Set<(msg: GatewayEvent) => void>();
    const rpc = vi.fn((method: string) => {
      if (method === 'question.list') return Promise.resolve({ questions: [lifestyleRecord({ questions: lifestyleRecord().questions.slice(0, 1) })] });
      if (method === 'question.resolve') return new Promise(() => {});
      return Promise.resolve({});
    });
    const subscribe = (fn: (msg: GatewayEvent) => void) => {
      handlers.add(fn);
      return () => { handlers.delete(fn); };
    };
    const { result, rerender } = renderHook(
      ({ connectionState }: { connectionState: UseQuestionsInput['connectionState'] }) =>
        useQuestions({ rpc, subscribe, connectionState, currentSessionKey: SESSION, now: () => 10_000 }),
      { initialProps: { connectionState: 'connected' as UseQuestionsInput['connectionState'] } },
    );
    await waitFor(() => expect(pendingForSession(result.current.state, SESSION)).toHaveLength(1));

    act(() => { result.current.toggleOption('q-1', 'use_moment', 'Evenings'); });
    act(() => { void result.current.submit('q-1'); });
    expect(result.current.state.submitting['q-1']).toBe(true);

    rerender({ connectionState: 'reconnecting' });
    await waitFor(() => expect(result.current.state.submitting['q-1']).toBeFalsy());
  });

  it('expires a question when its time runs out', async () => {
    vi.useFakeTimers();
    try {
      const { hook, emit, clock } = setup({ now: 10_000 });
      emit('question.requested', lifestyleRecord({ expiresAtMs: 20_000 }));
      expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);
      clock.t = 23_000;
      await act(async () => { vi.advanceTimersByTime(13_000); });
      expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(0);
      expect(resolvedForSession(hook.result.current.state, SESSION)[0].status).toBe('expired');
    } finally {
      vi.useRealTimers();
    }
  });
});
