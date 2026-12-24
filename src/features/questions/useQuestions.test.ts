import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { GatewayEvent } from '@/types';
import { useQuestions, type UseQuestionsInput } from './useQuestions';
import { leftForSession, pendingForSession, resolvedForSession, type QuestionsState } from './questionModel';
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
  it('says whether the open questions were read since the line came up', async () => {
    const { hook, initialProps: props } = setup({ list: [lifestyleRecord()] });
    const initialProps = { ...props, connectionEpoch: 1 };
    hook.rerender(initialProps);
    expect(hook.result.current.listed).toBe(false);
    await waitFor(() => expect(hook.result.current.listed).toBe(true));
    expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);
    // The line hangs and is back on the same connection: what was let go is not known until the next answer
    hook.rerender({ ...initialProps, connectionState: 'reconnecting' });
    expect(hook.result.current.listed).toBe(false);
    hook.rerender({ ...initialProps, connectionState: 'connected' });
    expect(hook.result.current.listed).toBe(false);
    await waitFor(() => expect(hook.result.current.listed).toBe(true));
  });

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

  it('says whether the list was read over this connection, also when it could not be', async () => {
    const { hook, initialProps } = setup();
    hook.rerender({ ...initialProps, connectionEpoch: 1 });
    expect(hook.result.current.listed).toBe(false);
    await waitFor(() => expect(hook.result.current.listed).toBe(true));
    hook.rerender({ ...initialProps, connectionEpoch: 2, rpc: async () => { throw new Error('timed out'); } });
    expect(hook.result.current.listed).toBe(false);
    await waitFor(() => expect(hook.result.current.listed).toBe(true));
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

  it('moves a private answer to its masked field and keeps the notice free of its contents', async () => {
    const { hook, emit, calls } = setup();
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', lifestyleRecord({ questions: [
      { questionId: 'code', question: 'Enter your code', isSecret: true, options: [] },
    ] }));
    act(() => { hook.result.current.routeComposerMessage(SESSION, ' private-example ', 'q-1'); });
    const state = hook.result.current.state;
    expect(state.drafts['q-1'].code.freeText).toBe(' private-example ');
    expect(state.notices['q-1']).toMatch(/masked field/);
    expect(state.notices['q-1']).not.toContain('private-example');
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
    act(() => {
      void result.current.submit('q-1');
      expect(result.current.routeComposerMessage(SESSION, 'Mornings', 'q-1')).toBe(false);
    });
    expect(result.current.state.submitting['q-1']).toBe(true);
    expect(result.current.routeComposerMessage(SESSION, 'Mornings', 'q-1')).toBe(false);
    expect(result.current.state.drafts['q-1'].use_moment.selected).toEqual(['Evenings']);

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

  it('reschedules local expiry when the timer wakes up early', async () => {
    vi.useFakeTimers();
    try {
      const { hook, emit, clock } = setup({ now: 10_000 });
      emit('question.requested', lifestyleRecord({ expiresAtMs: 20_000 }));
      expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);

      // Wake up 1ms before the grace-adjusted deadline (22_000).
      clock.t = 21_999;
      await act(async () => { vi.advanceTimersByTime(12_000); });
      expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);

      clock.t = 22_000;
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(0);
      expect(resolvedForSession(hook.result.current.state, SESSION)[0].status).toBe('expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reschedules local expiry past the 24.8-day setTimeout clamp', async () => {
    vi.useFakeTimers();
    try {
      const clamp = 2_147_000_000;
      const start = 10_000;
      const expiresAtMs = start + clamp + 5_000;
      const { hook, emit, clock } = setup({ now: start });
      emit('question.requested', lifestyleRecord({ expiresAtMs }));
      expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);

      clock.t = start + clamp;
      await act(async () => { vi.advanceTimersByTime(clamp); });
      expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);

      clock.t = expiresAtMs + 2_000;
      await act(async () => { vi.advanceTimersByTime(7_000); });
      expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(0);
      expect(resolvedForSession(hook.result.current.state, SESSION)[0].status).toBe('expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers a missed renewal on reconnect after a local timeout, with fresh drafts and a new timer', async () => {
    vi.useFakeTimers();
    try {
      const list = [lifestyleRecord({ expiresAtMs: 20_000 })];
      const { hook, clock, initialProps } = setup({ list });
      await act(async () => { await Promise.resolve(); });
      act(() => { hook.result.current.setFreeText('q-1', 'use_moment', 'Old answer'); });
      hook.rerender({ ...initialProps, connectionState: 'reconnecting' });
      clock.t = 23_000;
      act(() => { vi.advanceTimersByTime(13_000); });
      expect(resolvedForSession(hook.result.current.state, SESSION)[0].status).toBe('expired');

      list[0] = lifestyleRecord({ expiresAtMs: 40_000 });
      await act(async () => { hook.rerender(initialProps); });
      const state = hook.result.current.state;
      expect(pendingForSession(state, SESSION)[0]?.expiresAtMs).toBe(40_000);
      expect(resolvedForSession(state, SESSION)).toEqual([]);
      expect(state.drafts['q-1'].use_moment.freeText).toBe('');
      expect(state.steps['q-1']).toBe(0);

      clock.t = 43_000;
      act(() => { vi.advanceTimersByTime(20_000); });
      expect(resolvedForSession(hook.result.current.state, SESSION)[0].status).toBe('expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restore a question resolved before the initial list returns', async () => {
    const { hook, emit } = setup({ list: [lifestyleRecord()] });
    emit('question.resolved', { id: 'q-1', status: 'expired' });
    await act(async () => { await Promise.resolve(); });
    expect(pendingForSession(hook.result.current.state, SESSION)).toEqual([]);
  });

  it('keeps a renewal event when an older list returns with the same id', async () => {
    const { hook, emit } = setup({ list: [lifestyleRecord({ expiresAtMs: 20_000 })] });
    emit('question.requested', lifestyleRecord({ expiresAtMs: 40_000 }));
    await act(async () => { await Promise.resolve(); });
    expect(hook.result.current.state.prompts['q-1'].expiresAtMs).toBe(40_000);
  });

  it('routes hyphenated questionId keys and clears stale submit error on composer route', async () => {
    const record = lifestyleRecord({
      id: 'q-hyphen',
      questions: [
        { questionId: 'deploy-env', question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
        { questionId: 'rollback-mode', question: 'Rollback strategy?', options: [{ label: 'Auto' }, { label: 'Manual' }] },
      ],
    });
    const { hook, emit, calls } = setup({
      resolve: () => Promise.reject(new Error('temporary validation error')),
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', record);

    // Trigger a submit error first
    act(() => {
      hook.result.current.toggleOption('q-hyphen', 'deploy-env', 'Staging');
      hook.result.current.toggleOption('q-hyphen', 'rollback-mode', 'Auto');
    });
    await act(async () => { await hook.result.current.submit('q-hyphen'); });
    expect(hook.result.current.state.errors['q-hyphen']).toContain('temporary validation error');

    // Routing a composer message with hyphenated keys fills both answers and clears the stale error
    act(() => {
      hook.result.current.routeComposerMessage(SESSION, 'deploy-env: Prod\nrollback-mode: Manual');
    });
    expect(hook.result.current.state.drafts['q-hyphen']['deploy-env'].selected).toEqual(['Prod']);
    expect(hook.result.current.state.drafts['q-hyphen']['rollback-mode'].selected).toEqual(['Manual']);
    expect(hook.result.current.state.errors['q-hyphen']).toBeUndefined();
  });

  it('sends the answer it is given, whatever was picked since', async () => {
    const record = lifestyleRecord({ id: 'q-late', questions: [{ questionId: 'env', question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] });
    const sent: unknown[] = [];
    const { hook, emit, calls } = setup({ resolve: (params: unknown) => { sent.push(params); return Promise.resolve({ status: 'answered' }); } });
    await waitFor(() => expect(calls).toHaveLength(1));
    emit('question.requested', record);
    act(() => hook.result.current.toggleOption('q-late', 'env', 'Staging'));
    const decided = hook.result.current.state.drafts['q-late'];
    act(() => hook.result.current.toggleOption('q-late', 'env', 'Prod'));
    await act(async () => { expect(await hook.result.current.submit('q-late', decided)).toBe(true); });
    expect(JSON.stringify([sent, calls])).toContain('Staging');
    expect(JSON.stringify([sent, calls])).not.toContain('Prod');
  });

  it('ignores out-of-order question.list responses from older refresh calls', async () => {
    const pendingLists: Array<(res: { questions: unknown[] }) => void> = [];
    const rpc = vi.fn((method: string) => {
      if (method === 'question.list') {
        return new Promise((resolve) => {
          pendingLists.push(resolve as (res: { questions: unknown[] }) => void);
        });
      }
      return Promise.resolve({});
    });
    const subscribe = () => () => {};
    const { result } = renderHook(() =>
      useQuestions({ rpc, subscribe, connectionState: 'connected', currentSessionKey: SESSION, now: () => 10_000 }),
    );
    await waitFor(() => expect(pendingLists).toHaveLength(1));

    // Trigger a second refresh while the first is still in flight
    act(() => { void result.current.refresh(); });
    await waitFor(() => expect(pendingLists).toHaveLength(2));

    // Second (newer) list returns q-new first
    await act(async () => {
      pendingLists[1]({ questions: [lifestyleRecord({ id: 'q-new' })] });
      await Promise.resolve();
    });
    expect(pendingForSession(result.current.state, SESSION).map((p) => p.id)).toEqual(['q-new']);

    // First (stale) list resolves later with q-old: must be ignored
    await act(async () => {
      pendingLists[0]({ questions: [lifestyleRecord({ id: 'q-old' })] });
      await Promise.resolve();
    });
    expect(pendingForSession(result.current.state, SESSION).map((p) => p.id)).toEqual(['q-new']);
  });

  it('still applies an earlier refresh recovery when a newer overlapping refresh fails', async () => {
    const pendingLists: Array<{ resolve: (res: { questions: unknown[] }) => void; reject: (err: Error) => void }> = [];
    const rpc = vi.fn((method: string) => {
      if (method === 'question.list') {
        return new Promise((resolve, reject) => {
          pendingLists.push({
            resolve: resolve as (res: { questions: unknown[] }) => void,
            reject,
          });
        });
      }
      return Promise.resolve({});
    });
    const subscribe = () => () => {};
    const { result } = renderHook(() =>
      useQuestions({ rpc, subscribe, connectionState: 'connected', currentSessionKey: SESSION, now: () => 10_000 }),
    );
    await waitFor(() => expect(pendingLists).toHaveLength(1));

    // Trigger a second refresh while the first is still in flight
    act(() => { void result.current.refresh(); });
    await waitFor(() => expect(pendingLists).toHaveLength(2));

    // Newer refresh fails
    await act(async () => {
      pendingLists[1].reject(new Error('transient network failure'));
      await Promise.resolve();
    });
    expect(pendingForSession(result.current.state, SESSION)).toEqual([]);

    // Earlier refresh succeeds and must still populate pending questions
    await act(async () => {
      pendingLists[0].resolve({ questions: [lifestyleRecord({ id: 'q-recovered' })] });
      await Promise.resolve();
    });
    expect(pendingForSession(result.current.state, SESSION).map((p) => p.id)).toEqual(['q-recovered']);
  });
});

describe('requester-scoped questions', () => {
  const parent = 'agent:main:main';
  const delegated = lifestyleRecord({ requesterSessionKey: parent, message: 'Choose a destination',
    questions: [{ questionId: 'key', question: 'Private key?', isSecret: true, options: [] }] });

  it('shares one prompt, one masked draft and one resolution in both rooms', async () => {
    const { hook, emit, calls } = setup();
    emit('question.requested', delegated);
    const api = hook.result.current;
    expect(pendingForSession(api.state, parent)[0]).toBe(pendingForSession(api.state, SESSION)[0]);
    expect(pendingForSession(api.state, parent)[0]).toMatchObject({ message: delegated.message, sessionKey: SESSION });
    expect(pendingForSession(api.state, 'agent:main:other')).toEqual([]);
    act(() => { api.routeComposerMessage(parent, 'private answer'); });
    await act(async () => {
      const accepted = api.submit('q-1');
      expect(await api.skip('q-1')).toBe(false);
      expect(await accepted).toBe(true);
    });
    expect(calls.filter(call => call.method === 'question.resolve')).toHaveLength(1);
    const state = hook.result.current.state;
    expect(JSON.stringify(state)).not.toContain('private answer');
    for (const room of [parent, SESSION]) {
      expect(pendingForSession(state, room)).toEqual([]);
      expect(resolvedForSession(state, room)[0]).toMatchObject({ id: 'q-1', status: 'answered' });
    }
  });

  it('drops the parent and its draft if the next authorized list revokes the requester', async () => {
    const list = [delegated];
    const { hook } = setup({ list });
    await waitFor(() => expect(pendingForSession(hook.result.current.state, parent)).toHaveLength(1));
    act(() => { hook.result.current.routeComposerMessage(parent, 'private answer'); });
    list[0] = { ...delegated, requesterSessionKey: null } as typeof delegated;
    await act(async () => { await hook.result.current.refresh(); });
    expect(pendingForSession(hook.result.current.state, parent)).toEqual([]);
    expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);
    expect(JSON.stringify(hook.result.current.state)).not.toContain('private answer');
  });

  it('forgets requester context on denial and ignores a late successful list', async () => {
    const { hook, rpc, emit } = setup();
    emit('question.requested', delegated);
    act(() => { hook.result.current.routeComposerMessage(parent, 'private answer'); });
    let finish!: (value: unknown) => void;
    rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    act(() => { void hook.result.current.refresh(); });
    rpc.mockRejectedValueOnce(new Error('forbidden'));
    await act(async () => { await hook.result.current.refresh(); });
    await act(async () => finish({ questions: [delegated] }));
    expect(hook.result.current.state.prompts).toEqual({});
    expect(JSON.stringify(hook.result.current.state)).not.toContain('private answer');
  });

  it('leaves composer text alone and says why when this connection cannot answer', async () => {
    const { hook, initialProps, emit, calls } = setup();
    hook.rerender({ ...initialProps, canResolve: false, connectionEpoch: 1 });
    emit('question.requested', lifestyleRecord());
    expect(hook.result.current.canResolve).toBe(false);
    const before = hook.result.current.state;
    act(() => { expect(hook.result.current.routeComposerMessage(SESSION, 'hello')).toBe(false); });
    expect(hook.result.current.state).toBe(before);
    await act(async () => { expect(await hook.result.current.skip('q-1')).toBe(false); });
    expect(hook.result.current.state.errors['q-1']).toMatch(/cannot answer/);
    expect(calls.some(call => call.method === 'question.resolve')).toBe(false);
  });

  it('keeps answered questions over a reconnect, without the requester link, and drops what still waited', async () => {
    const { hook, initialProps, emit } = setup();
    hook.rerender({ ...initialProps, connectionEpoch: 1 });
    emit('question.requested', delegated);
    emit('question.resolved', { id: 'q-1', status: 'answered', answers: { key: ['private answer'] } });
    emit('question.requested', lifestyleRecord({ id: 'q-2' }));
    for (const epoch of [1, 2, 3]) {
      hook.rerender({ ...initialProps, connectionState: 'reconnecting', connectionEpoch: epoch });
      hook.rerender({ ...initialProps, connectionEpoch: epoch + 1 });
    }
    const state = hook.result.current.state;
    expect(Object.keys(state.prompts)).toEqual(['q-1']);
    expect(resolvedForSession(state, SESSION).map(p => p.id)).toEqual(['q-1']);
    expect(resolvedForSession(state, parent)).toEqual([]);
    expect(state.drafts).toEqual({});
    expect(state.historyRedactions).toHaveLength(1);
    expect(JSON.stringify(state)).not.toContain('private answer');
  });

  describe('a half-written answer over a dropped line', () => {
    const secretKey = { questionId: 'key', question: 'Private key?', isSecret: true, options: [] };
    const asked = lifestyleRecord({ questions: [...lifestyleRecord().questions, secretKey] });

    async function writeThenDrop() {
      const options = { list: [asked] as unknown[] };
      const kit = setup(options);
      const { hook, initialProps } = kit;
      hook.rerender({ ...initialProps, connectionEpoch: 1, viewerEpoch: 1 });
      await waitFor(() => expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1));
      act(() => {
        const api = hook.result.current;
        api.setFreeText('q-1', 'use_moment', 'Tuesday, after the release');
        api.toggleOption('q-1', 'glance_job', 'Calendar');
        api.toggleOption('q-1', 'glance_job', 'commute_time');
        api.setFreeText('q-1', 'key', 'hunter2');
        api.setStep('q-1', 2);
      });
      // Several failed attempts, each a change of its own.
      hook.rerender({ ...initialProps, connectionState: 'reconnecting', connectionEpoch: 1, viewerEpoch: 1, requesterEnabled: false });
      hook.rerender({ ...initialProps, connectionState: 'reconnecting', connectionEpoch: 1, viewerEpoch: 1 });
      const back = (viewerEpoch = 1) => hook.rerender({ ...initialProps, connectionEpoch: 2, viewerEpoch });
      return { ...kit, options, back };
    }
    const settled = async (calls: Array<{ method: string }>, lists: number) => {
      await waitFor(() => expect(calls.filter(call => call.method === 'question.list')).toHaveLength(lists));
      await act(async () => {});
    };

    it('comes back with the same question: typed, picked and the step reached, but no private answer', async () => {
      const { hook, back, calls } = await writeThenDrop();
      expect(pendingForSession(hook.result.current.state, SESSION)).toEqual([]);
      expect(JSON.stringify(hook.result.current.state)).not.toContain('hunter2');
      back();
      await settled(calls, 3);
      const { state } = hook.result.current;
      expect(state.drafts['q-1']).toEqual({
        use_moment: { selected: [], freeText: 'Tuesday, after the release' },
        glance_job: { selected: ['Calendar', 'commute_time'], freeText: '' },
        tuna_identity: { selected: [], freeText: '' },
        key: { selected: [], freeText: '' },
      });
      expect(state.steps['q-1']).toBe(2);
      expect(state.submitting).toEqual({});
      // Only once: the next list hands back nothing old.
      act(() => { hook.result.current.setFreeText('q-1', 'use_moment', 'Wednesday'); });
      await act(async () => { await hook.result.current.refresh(); });
      expect(hook.result.current.state.drafts['q-1'].use_moment.freeText).toBe('Wednesday');
      expect(JSON.stringify(hook.result.current.state)).not.toContain('Tuesday');
    });

    it('comes back with a request the gateway repeats before the list answers', async () => {
      const { hook, back, emit } = await writeThenDrop();
      back();
      emit('question.requested', asked);
      expect(hook.result.current.state.drafts['q-1'].use_moment.freeText).toBe('Tuesday, after the release');
      await act(async () => {});
      expect(hook.result.current.state.drafts['q-1'].use_moment.freeText).toBe('Tuesday, after the release');
    });

    const [first, ...rest] = asked.questions as Array<Record<string, unknown>>;
    /** The words wait for the message box of the chat, and are in no question. */
    const waitsForTheBox = (state: QuestionsState) => {
      expect(leftForSession(state, SESSION)).toEqual([{ id: 'q-1', text: 'Tuesday, after the release' }]);
      expect(JSON.stringify([state.prompts, state.drafts, state.kept])).not.toContain('Tuesday');
    };
    const inNoQuestion = (state: QuestionsState) => {
      for (const draft of Object.values(state.drafts['q-1'] ?? {})) expect(draft).toEqual({ selected: [], freeText: '' });
      expect(state.steps['q-1'] ?? 0).toBe(0);
    };

    it.each([
      ['is gone', []],
      ['has other options', [lifestyleRecord({ questions: [{ ...first, options: [{ label: 'Nights' }] }, ...rest] })]],
      ['has other fields', [lifestyleRecord({ questions: [first, secretKey] })]],
    ])('leaves its words to the message box when the question %s', async (_name, list) => {
      const { hook, back, calls, options } = await writeThenDrop();
      options.list = list;
      back();
      await settled(calls, 3);
      waitsForTheBox(hook.result.current.state);
      inNoQuestion(hook.result.current.state);
      act(() => { hook.result.current.takeLeft('q-1'); });
      expect(JSON.stringify(hook.result.current.state)).not.toContain('Tuesday');
    });

    it.each([
      ['became private', [lifestyleRecord({ questions: [{ ...first, isSecret: true }, ...rest] })]],
      ['belongs to another chat', [{ ...asked, sessionKey: 'agent:lifestyle:other' }]],
    ])('is dropped when the question %s', async (_name, list) => {
      const { hook, back, calls, options } = await writeThenDrop();
      options.list = list;
      back();
      await settled(calls, 3);
      expect(JSON.stringify(hook.result.current.state)).not.toContain('Tuesday');
      inNoQuestion(hook.result.current.state);
    });

    it('leaves its words to the message box when the question was answered elsewhere before the list came', async () => {
      const { hook, back, emit } = await writeThenDrop();
      back();
      emit('question.resolved', { id: 'q-1', status: 'answered', answers: { answers: { use_moment: ['Mornings (Recommended)'] } } });
      waitsForTheBox(hook.result.current.state);
      await act(async () => {});
      waitsForTheBox(hook.result.current.state);
    });

    it('stays when the line drops again before the list came, whatever else was asked meanwhile', async () => {
      const { hook, back, calls, emit, initialProps, options, rpc } = await writeThenDrop();
      rpc.mockRejectedValueOnce(new Error('WebSocket disconnected'));
      back();
      const other = lifestyleRecord({ id: 'q-2' });
      emit('question.requested', other);
      act(() => { hook.result.current.setFreeText('q-2', 'use_moment', 'Sunday'); });
      hook.rerender({ ...initialProps, connectionState: 'reconnecting', connectionEpoch: 2, viewerEpoch: 1 });
      options.list = [asked, other];
      hook.rerender({ ...initialProps, connectionEpoch: 3, viewerEpoch: 1 });
      await settled(calls, 3);
      const { drafts } = hook.result.current.state;
      expect([drafts['q-1'].use_moment.freeText, drafts['q-2'].use_moment.freeText]).toEqual(['Tuesday, after the release', 'Sunday']);
    });

    it('stays through a list that never came, and is dropped with one that was refused', async () => {
      const { hook, back, rpc } = await writeThenDrop();
      rpc.mockRejectedValueOnce(new Error('Timeout'));
      back();
      await act(async () => {});
      expect(JSON.stringify(hook.result.current.state)).toContain('Tuesday');
      rpc.mockRejectedValueOnce(new Error('missing scope: operator.questions'));
      await act(async () => { await hook.result.current.refresh(); });
      expect(JSON.stringify(hook.result.current.state)).not.toContain('Tuesday');
    });

    it('is dropped at once for another viewer or gateway, and on a disconnect', async () => {
      for (const next of [
        { connectionState: 'reconnecting' as const, viewerEpoch: 2 },
        { connectionState: 'connected' as const, connectionEpoch: 2, viewerEpoch: 2 },
        { connectionState: 'connecting' as const, viewerEpoch: 1 },
        { connectionState: 'disconnected' as const, viewerEpoch: 1 },
      ]) {
        const { hook, initialProps } = await writeThenDrop();
        expect(JSON.stringify(hook.result.current.state)).toContain('Tuesday');
        hook.rerender({ ...initialProps, connectionEpoch: 1, ...next });
        expect(JSON.stringify(hook.result.current.state)).not.toContain('Tuesday');
        await act(async () => {});
        hook.unmount();
      }
    });

    it('can be sent again when the line dropped before the gateway took it', async () => {
      const { hook, back, calls } = await writeThenDrop();
      back();
      await settled(calls, 3);
      act(() => {
        hook.result.current.toggleOption('q-1', 'tuna_identity', 'Albacore');
        hook.result.current.setFreeText('q-1', 'key', 'again');
      });
      await act(async () => { expect(await hook.result.current.submit('q-1')).toBe(true); });
      expect(calls.at(-1)).toMatchObject({ method: 'question.resolve', params: { answers: { answers: { use_moment: ['Tuesday, after the release'] } } } });
    });
  });

  it('still sends an answer in the moment between the deadline and the local expiry', async () => {
    const { hook, emit, clock, calls } = setup({ now: 10_000 });
    emit('question.requested', lifestyleRecord({ expiresAtMs: 20_000 }));
    clock.t = 20_500;
    await act(async () => { expect(await hook.result.current.skip('q-1')).toBe(true); });
    expect(calls.filter(call => call.method === 'question.resolve')).toHaveLength(1);
  });

  it('reopens a locally expired question when its renewal comes as an event during the list read', async () => {
    vi.useFakeTimers();
    try {
      const { hook, rpc, emit, clock } = setup({ now: 10_000 });
      emit('question.requested', lifestyleRecord({ expiresAtMs: 20_000 }));
      clock.t = 23_000;
      await act(async () => { vi.advanceTimersByTime(13_000); });
      expect(hook.result.current.state.prompts['q-1'].status).toBe('expired');
      const renewed = lifestyleRecord({ expiresAtMs: 60_000 });
      let finish!: (value: unknown) => void;
      rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      act(() => { void hook.result.current.refresh(); });
      emit('question.requested', renewed);
      await act(async () => finish({ questions: [renewed] }));
      expect(hook.result.current.state.prompts['q-1'].status).toBe('pending');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not route a requester from a service connection or a noncanonical key', async () => {
    const { hook, initialProps, emit } = setup();
    hook.rerender({ ...initialProps, requesterEnabled: false, connectionEpoch: 1 });
    emit('question.requested', delegated);
    expect(pendingForSession(hook.result.current.state, parent)).toEqual([]);
    hook.rerender({ ...initialProps, connectionEpoch: 2 });
    emit('question.requested', { ...delegated, requesterSessionKey: 'main' });
    expect(pendingForSession(hook.result.current.state, parent)).toEqual([]);
    expect(pendingForSession(hook.result.current.state, SESSION)).toHaveLength(1);
  });
});
