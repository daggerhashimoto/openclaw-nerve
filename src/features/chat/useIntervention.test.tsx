import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { useGateway } from '@/contexts/GatewayContext';
import type { GatewayEvent, InterventionRead, Session } from '@/types';
import { readInterventionAccess } from '@/lib/interventionAccess';
import { actionsFor, reconcileInputs } from './intervention';
import { WaitingMessages } from './box/WaitingMessages';
import { ProcessList } from './ProcessList';
import { useIntervention } from './useIntervention';

const key = 'agent:main:main';
const sessionId = 'physical-1';
const session = { key, sessionId, activeRunIds: ['unrelated', 'visible'] };
const methods = ['chat.history', 'chat.abort', 'chat.steerNow', 'chat.pendingInputs.dismiss', 'chat.pendingInputs.own',
  'sessions.processes.list', 'sessions.processes.stop'];
const hello = {
  auth: { role: 'operator', method: 'token', scopes: ['operator.write'], profileActivityViewerId: 'self' },
  features: { capabilities: ['chat-input-custody-v1'], methods },
};
const owned = {
  id: 'input', runId: 'submission', state: 'queued', queued: true,
  message: { role: 'user', content: [{ type: 'text', text: 'Original' }, { type: 'image' }],
    __openclaw: { senderIdentity: { type: 'profile', id: 'self' } } },
};
const history = (items: unknown[] = [owned]) => ({
  sessionKey: key, sessionId, sessionInfo: { hasActiveRun: true }, inFlightRun: { runId: 'visible' },
  pendingInputs: { items, total: items.length },
});
function setup({ viewer = true, relay = false, listed = methods, modern = true } = {}) {
  const rpc = vi.fn<(method: string, params?: Record<string, unknown>, options?: unknown) => Promise<unknown>>()
    .mockResolvedValue(history());
  let event!: (msg: GatewayEvent) => void;
  const gateway = {
    rpc, connectionEpoch: 1, connectionState: 'connected', methods: new Set(listed),
    interventionAccess: readInterventionAccess(modern ? hello : {}, viewer, relay),
    subscribe: (fn: typeof event) => { event = fn; return () => {}; },
  } as unknown as ReturnType<typeof useGateway>;
  let run: string | null = 'visible';
  const selected = () => run;
  const ended = new Set<string>();
  // Session list reads as SessionContext reports them: every chat counts as read by each one.
  let reads = 1;
  const listeners = new Set<() => void>();
  const evidence = {
    started: () => reads, readAt: () => reads,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const rosterRead = () => act(() => { reads += 1; listeners.forEach(listener => listener()); });
  const hook = renderHook(({ row, epoch }: { row: Session; epoch: number }) =>
    useIntervention({ ...gateway, connectionEpoch: epoch }, row.key!, row, selected, true, id => ended.has(id), evidence),
  { initialProps: { row: session as Session, epoch: 1 } });
  const read = async (result: unknown = history()) => {
    rpc.mockResolvedValueOnce(result);
    await act(async () => { await hook.result.current.historyRpc('chat.history', { sessionKey: key }); });
  };
  return { ...hook, rpc, read, ended, rosterRead, emit: (msg: GatewayEvent) => event(msg), select: (id: string | null) => { run = id; } };
}

/** The button is there once the first quiet read says that something runs. */
const openProcesses = async (running: number) => {
  fireEvent.click(await screen.findByRole('button', { name: running === 1 ? '1 background process' : `${running} background processes` }));
};

afterEach(() => vi.useRealTimers());

describe('native intervention', () => {
  it('restricts the shared relay to its existing stop right, without queue/process access', async () => {
    const h = setup({ viewer: false, relay: true });
    await h.read();
    expect(h.result.current.intervention).toMatchObject({ rows: [], canStop: true, processes: undefined });
    await act(async () => { await h.result.current.stop(); await h.result.current.stop(); });
    expect(h.rpc.mock.calls.filter(([m]) => m === 'chat.abort')).toEqual([
      ['chat.abort', { sessionKey: key, sessionId, runId: 'visible' }],
    ]);
    expect(readInterventionAccess(hello, false).stop).toBe(false);
    expect(readInterventionAccess({ ...hello, auth: { ...hello.auth, sessionCap: 'view' } }, true))
      .toMatchObject({ read: true, write: false, stop: false });
  });

  it('keeps legacy Stop but never widens exact empty, unrelated or stale modern targets', async () => {
    const old = setup({ modern: false, listed: ['chat.abort'] });
    old.rerender({ row: { key }, epoch: 1 });
    await act(async () => old.result.current.stop());
    expect(old.rpc).toHaveBeenCalledWith('chat.abort', { sessionKey: key });
    old.unmount();
    const h = setup();
    await h.read();
    const oldStop = h.result.current.stop;
    for (const activeRunIds of [[], ['unrelated']]) {
      h.rerender({ row: { ...session, activeRunIds }, epoch: 1 });
      expect(h.result.current.intervention?.canStop).toBe(false);
      await act(async () => { await oldStop(); await h.result.current.stop(); });
    }
    h.rerender({ row: session, epoch: 1 });
    h.select('new-run');
    await act(async () => oldStop());
    expect(h.rpc.mock.calls.filter(([m]) => m === 'chat.abort')).toHaveLength(0);
  });

  const activeRunIds = ['active-123'];
  const roster = { key, sessionId, hasActiveRun: true, activeRunIds };
  const exact = { sessionKey: key, sessionId, sessionInfo: { hasActiveRun: true, activeRunIds } };

  it.each(['viewer', 'relay'])('stops the one corroborated Thinking reply before any snapshot or frame (%s)', async mode => {
    const h = setup({ viewer: mode === 'viewer', relay: mode === 'relay' });
    h.select(null);
    h.rerender({ row: roster, epoch: 1 });
    expect(h.result.current.intervention?.canStop).toBe(false);
    const disabled = h.result.current.stop;
    await h.read(exact);
    expect(h.result.current.intervention?.canStop).toBe(true);
    await act(async () => disabled());
    expect(h.rpc).not.toHaveBeenCalledWith('chat.abort', expect.anything());
    const stop = h.result.current.stop;
    await act(async () => { await stop(); await stop(); });
    expect(h.rpc.mock.calls.filter(([m]) => m === 'chat.abort')).toEqual([
      ['chat.abort', { sessionKey: key, sessionId, runId: 'active-123' }],
    ]);
    expect(h.result.current.intervention?.canStop).toBe(false);
  });

  it('never infers a target from conflicting, partial, malformed, stale or denied evidence', async () => {
    const h = setup();
    h.select(null);
    h.rerender({ row: roster, epoch: 1 });
    await h.read(exact);
    const old = h.result.current.stop;
    const blocked = async () => {
      expect(h.result.current.intervention?.canStop).toBe(false);
      await act(async () => { await old(); await h.result.current.stop(); });
    };
    for (const ids of [undefined, [], ['other'], ['active-123', 'other'], ['active-123', 'active-123']]) {
      await h.read({ ...exact, sessionInfo: { activeRunIds: ids } });
      await blocked();
      h.rerender({ row: { ...roster, activeRunIds: ids }, epoch: 1 });
      await h.read(exact);
      await blocked();
      h.rerender({ row: roster, epoch: 1 });
    }
    for (const id of ['run-local:123', '', ' bad ']) {
      h.rerender({ row: { ...roster, activeRunIds: [id] }, epoch: 1 });
      await h.read({ ...exact, sessionInfo: { activeRunIds: [id] } });
      await blocked();
    }
    h.rerender({ row: roster, epoch: 1 });
    for (const patch of [{ sessionId: 'old' }, { sessionId: undefined }, { sessionKey: 'other' },
      { inFlightRun: { runId: 'other' } }, { inFlightRun: { runId: 'run-local:1' } },
      ...[{ sessionId: 'old' }, { hasActiveRun: false }, { invitedAccess: 'read' }, { sendDisabledReason: 'lost' },
        { sharingRole: 'viewer' }].map(info => ({ sessionInfo: { ...exact.sessionInfo, ...info } }))]) {
      await h.read({ ...exact, ...patch });
      await blocked();
    }
    for (const patch of [{ hasActiveRun: false }, { invitedAccess: 'read' as const }, { sessionId: 'new' }]) {
      h.rerender({ row: { ...roster, ...patch }, epoch: 1 });
      await h.read(exact);
      await blocked();
    }
    expect(h.rpc.mock.calls.every(([m]) => m === 'chat.history')).toBe(true);
  });

  it('rechecks live selection and terminal refs on click, retiring callbacks after evidence changes', async () => {
    const h = setup();
    h.select(null);
    h.rerender({ row: roster, epoch: 1 });
    await h.read(exact);
    const old = h.result.current.stop;
    expect(h.result.current.intervention?.canStop).toBe(true);
    for (const selected of ['other', 'run-local:1']) {
      h.select(selected);
      await act(async () => old());
    }
    h.select(null);
    h.ended.add('active-123');
    await act(async () => old());
    h.rerender({ row: roster, epoch: 1 });
    expect(h.result.current.intervention?.canStop).toBe(false);
    h.ended.clear();
    h.rerender({ row: roster, epoch: 1 });
    expect(h.result.current.intervention?.canStop).toBe(true);
    await act(async () => old());
    const beforeLoss = h.result.current.stop;
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, accessChanged: true } }));
    expect(h.result.current.intervention?.canStop).toBe(false);
    await h.read(exact);
    expect(h.result.current.intervention?.canStop).toBe(false);
    await act(async () => { await beforeLoss(); await h.result.current.stop(); });
    h.rerender({ row: roster, epoch: 2 });
    await h.read(exact);
    await act(async () => beforeLoss());
    expect(h.rpc.mock.calls.every(([m]) => m === 'chat.history')).toBe(true);
  });

  it('rejects previous singleton callbacks after a run switch and stale history after replacement', async () => {
    const h = setup();
    h.select(null);
    h.rerender({ row: roster, epoch: 1 });
    await h.read(exact);
    const previous = h.result.current.stop;
    const next = { ...roster, activeRunIds: ['next'] };
    const read = { ...exact, sessionInfo: { activeRunIds: ['next'] } };
    h.rerender({ row: next, epoch: 1 });
    await h.read(read);
    expect(h.result.current.intervention?.canStop).toBe(true);
    await act(async () => previous());
    const old = h.result.current.stop;
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, sessionId: 'replacement' } }));
    h.rerender({ row: { ...next }, epoch: 1 });
    await h.read(read);
    expect(h.result.current.intervention?.canStop).toBe(false);
    await act(async () => { await old(); await h.result.current.stop(); });
    expect(h.rpc.mock.calls.every(([m]) => m === 'chat.history')).toBe(true);
  });

  it('only acts on owned input, never offers Cancel, and never substitutes the current run or resends attachments', async () => {
    const h = setup();
    await h.read(history([owned, { ...owned, id: 'theirs', runId: 'foreign',
      message: { ...owned.message, __openclaw: { senderIdentity: { type: 'profile', id: 'other' } } } }]));
    const q = h.result.current.intervention!;
    expect(q.rows).toHaveLength(1);
    expect(q.rows[0].attachments).toBe(1);
    expect(q.actions(q.rows[0])).toEqual(['steer']);
    const view = render(<WaitingMessages value={q} />);
    expect(screen.queryByText('Cancel')).toBeNull();
    h.rpc.mockResolvedValueOnce({ status: 'accepted' });
    await act(async () => { fireEvent.click(screen.getByText('Steer')); q.act(q.rows[0], 'steer'); });
    expect(h.rpc.mock.calls.filter(([m]) => m !== 'chat.history')).toEqual([['chat.steerNow', {
      sessionKey: key, sessionId, runId: 'submission', retryQueued: true,
    }]]);
    view.rerender(<WaitingMessages value={h.result.current.intervention!} />);
    expect(screen.getByText(/Steer accepted/)).toBeInTheDocument();
    // The transcript puts it into the reply it steered, also after it left this list
    expect(h.result.current.intervention?.steered).toEqual(new Set(['submission']));
    await h.read({ ...history([]), inputReceipts: [] });
    expect(h.result.current.intervention?.rows[0].state).toBe('unknown');
    expect(h.rpc.mock.calls.at(-1)?.[1]).toMatchObject({ inputRunIds: ['submission'] });
    await h.read({ ...history([]), inputReceipts: [{ runId: 'other', state: 'consumed', consumedByEventId: 'x' }] });
    expect(h.result.current.intervention?.rows).toHaveLength(1);
    await h.read({ ...history([]), inputReceipts: [{ runId: 'submission', state: 'consumed', consumedByEventId: 'event' }] });
    expect(h.result.current.intervention?.rows).toHaveLength(0);
    expect(h.result.current.intervention?.notice).toMatch(/consumed/);
  });

  it('only interrupts a projected available steer; interrupted is not consumption', async () => {
    const h = setup();
    for (const status of ['blocked', 'available']) {
      await h.read(history([{ ...owned, queued: undefined, steerNow: { status, tools: ['exec'] } }]));
      const q = h.result.current.intervention!;
      expect(q.actions(q.rows[0])).toEqual(status === 'blocked' ? [] : ['now']);
      if (status === 'available') h.rpc.mockResolvedValueOnce({ status: 'interrupted', tools: ['exec'] });
      await act(async () => q.act(q.rows[0], 'now'));
      expect(h.rpc.mock.calls.filter(([m]) => m === 'chat.steerNow')).toHaveLength(status === 'available' ? 1 : 0);
    }
    expect(h.rpc).toHaveBeenCalledWith('chat.steerNow', { sessionKey: key, sessionId, runId: 'submission' });
    expect(h.result.current.intervention?.rows[0].note).toMatch(/Interruption requested/);
    expect(h.result.current.intervention?.notice).toBeUndefined();
  });

  it('does not infer ownership from access; retained cancelled rows alone can be dismissed', async () => {
    const h = setup({ listed: ['chat.history', 'chat.pendingInputs.dismiss'] });
    await h.read(history([{ ...owned, message: { role: 'user', content: 'unknown' } }]));
    expect(h.result.current.intervention?.rows).toEqual([]);
    act(() => h.result.current.track('submission'));
    await h.read(history([{ ...owned, message: { role: 'user', content: 'mine' } }]));
    expect(h.result.current.intervention?.rows[0].preview).toBe('mine');
    expect(h.result.current.intervention?.canStop).toBe(false);
    expect(h.result.current.intervention?.actions(h.result.current.intervention.rows[0])).toEqual([]);
    await h.read(history([{ ...owned, state: 'cancelled' }]));
    const q = h.result.current.intervention!;
    expect(q.actions(q.rows[0])).toEqual(['dismiss']);
    h.rpc.mockResolvedValueOnce({ dismissedIds: ['input'] });
    await act(async () => q.act(q.rows[0], 'dismiss'));
    expect(h.rpc).toHaveBeenCalledWith('chat.pendingInputs.dismiss', { sessionKey: key, sessionId, inputIds: ['input'] });
    expect(h.result.current.intervention?.rows).toEqual([]);
    const hidden = { ...owned, message: { ...owned.message, display: false } };
    const read = history([hidden, { ...owned, id: 'old', state: 'interrupted' }]) as InterventionRead;
    expect(reconcileInputs(read, [], new Set(), 'self').rows).toEqual([]);
    expect(actionsFor({ ...q.rows[0], state: 'revoked' }, new Set(methods), true)).toEqual([]);
  });

  it('invalidates late answers and old controls across access changes, reconnects and replacements', async () => {
    const h = setup();
    await h.read();
    const stale = h.result.current.intervention!;
    let resolve!: (result: unknown) => void;
    h.rpc.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const pending = h.result.current.historyRpc('chat.history', { sessionKey: key });
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, reason: 'members' } }));
    await act(async () => { resolve(history()); await pending; });
    expect(h.result.current.intervention?.rows).toEqual([]);
    h.rerender({ row: { ...session, sessionId: 'new' }, epoch: 2 });
    await h.read();
    act(() => stale.act(stale.rows[0], 'steer'));
    expect(h.result.current.intervention?.rows).toEqual([]);
    expect(h.rpc.mock.calls.every(([m]) => m === 'chat.history')).toBe(true);
  });

  it('recovers only revoked cancellations with .own after permission loss, never live work', async () => {
    const h = setup();
    h.rpc.mockRejectedValueOnce({ code: 'FORBIDDEN' }).mockResolvedValueOnce(history([
      owned, { ...owned, id: 'retired', runId: 'old', state: 'cancelled', endCause: 'revoked' },
    ]));
    await act(async () => { await h.result.current.historyRpc('chat.history', { sessionKey: key }).catch(() => {}); });
    expect(h.rpc).toHaveBeenCalledWith('chat.pendingInputs.own', { sessionKey: key });
    const q = h.result.current.intervention!;
    expect(q.rows.map(r => r.state)).toEqual(['revoked']);
    expect(q.actions(q.rows[0])).toEqual([]);
    expect(q.canStop).toBe(false);
  });

  it('drops stale history, including an exact empty set, without granting write on a shared read-only session', async () => {
    const h = setup();
    await h.read({ ...history(), sessionInfo: { activeRunIds: [] } });
    expect(h.result.current.intervention?.canStop).toBe(false);
    h.rerender({ row: { ...session, invitedAccess: 'read' }, epoch: 1 });
    await h.read();
    const q = h.result.current.intervention!;
    expect(q.actions(q.rows[0])).toEqual([]);
    expect(q.processes?.canStop).toBe(false);
    expect(q.canStop).toBe(false);
  });

  it('refreshes on steering events and rejects a late receipt after switching away and back', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.read();
    let release!: (value: unknown) => void;
    h.rpc.mockReturnValueOnce(new Promise(done => { release = done; }));
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, reason: 'agent.input.steering' } }));
    await act(async () => vi.advanceTimersByTimeAsync(110));
    expect(h.rpc.mock.calls.at(-1)?.[1]?.inputRunIds).toEqual(['submission']);
    h.rerender({ row: { key: 'other', sessionId: 'other-id' }, epoch: 1 });
    h.rerender({ row: session, epoch: 1 });
    await h.read();
    await act(async () => release({ ...history([]), inputReceipts: [
      { runId: 'submission', state: 'consumed', consumedByEventId: 'old-event' },
    ] }));
    expect(h.result.current.intervention?.rows[0].runId).toBe('submission');
    expect(h.result.current.intervention?.notice).toBeUndefined();
  });

  it('does not let a late steer acknowledgment resurrect consumed input or trigger a replay', async () => {
    const h = setup();
    await h.read();
    const q = h.result.current.intervention!;
    let release!: (result: unknown) => void;
    h.rpc.mockReturnValueOnce(new Promise(done => { release = done; }));
    act(() => q.act(q.rows[0], 'steer'));
    await h.read({ ...history([]), inputReceipts: [
      { runId: 'submission', state: 'consumed', consumedByEventId: 'receipt' },
    ] });
    await act(async () => release({ status: 'queued', reason: 'busy' }));
    expect(h.result.current.intervention?.rows).toEqual([]);
    expect(h.result.current.intervention?.notice).toMatch(/consumed/);
    expect(h.rpc.mock.calls.filter(([method]) => method !== 'chat.history')).toHaveLength(1);
  });

  it('offers Stop again after an unconfirmed attempt, once a newer read still shows the reply', async () => {
    const h = setup();
    await h.read();
    const aborts = () => h.rpc.mock.calls.filter(([m]) => m === 'chat.abort').length;
    let release!: (value: unknown) => void;
    h.rpc.mockReturnValueOnce(new Promise(done => { release = done; }));
    const earlier = h.result.current.historyRpc('chat.history', { sessionKey: key });
    h.rpc.mockRejectedValueOnce(new Error('timeout'));
    await act(async () => h.result.current.stop());
    expect(h.result.current.intervention).toMatchObject({ canStop: false, notice: 'Stop not confirmed.' });
    await act(async () => { release(history()); await earlier; });
    expect(h.result.current.intervention?.canStop).toBe(false);
    await h.read();
    expect(h.result.current.intervention?.canStop).toBe(true);
    h.rpc.mockResolvedValueOnce({ aborted: true });
    await act(async () => h.result.current.stop());
    expect(aborts()).toBe(2);
    await h.read();
    expect(h.result.current.intervention?.canStop).toBe(false);
  });

  it('keeps newer inputs as they are when an older page or a cut list leaves them out', async () => {
    const h = setup();
    await h.read();
    const older = { ...owned, id: 'older', runId: 'older-run' };
    h.rpc.mockResolvedValueOnce(history([older]));
    await act(async () => { await h.result.current.historyRpc('chat.history', { sessionKey: key, pendingBefore: 5 }); });
    const states = () => Object.fromEntries(h.result.current.intervention!.rows.map(row => [row.id, [row.state, row.locked]]));
    expect(states()).toEqual({ older: ['queued', false], input: ['queued', false] });
    await h.read({ ...history(), pendingInputs: { items: [owned], nextBefore: 5 } });
    expect(states()).toEqual({ older: ['queued', false], input: ['queued', false] });
    await h.read();
    expect(states()).toEqual({ older: ['unknown', true], input: ['queued', false] });
  });

  it('keeps a retained cancellation over an older page, and lets a failed dismissal be repeated', async () => {
    const h = setup();
    await h.read(history([{ ...owned, state: 'cancelled' }]));
    h.rpc.mockResolvedValueOnce(history([{ ...owned, id: 'older', runId: 'older-run' }]));
    await act(async () => { await h.result.current.historyRpc('chat.history', { sessionKey: key, pendingBefore: 5 }); });
    const cancelled = () => h.result.current.intervention!.rows.find(row => row.id === 'input')!;
    const dismiss = () => act(async () => h.result.current.intervention!.act(cancelled(), 'dismiss'));
    h.rpc.mockRejectedValueOnce(new Error('timeout'));
    await dismiss();
    expect(cancelled().note).toMatch(/Not dismissed/);
    expect(h.result.current.intervention!.actions(cancelled())).toEqual(['dismiss']);
    h.rpc.mockResolvedValueOnce({ missingIds: ['input'] });
    await dismiss();
    expect(cancelled()).toBeUndefined();
    await h.read(history([]));
    expect(h.result.current.intervention!.rows.map(row => row.id)).toEqual(['older']);
  });

  it('keeps the controls busy for a newer action when an older one settles late', async () => {
    const h = setup();
    const two = history([owned, { ...owned, id: 'second', runId: 'second-run' }]);
    await h.read(two);
    const settle: (() => void)[] = [];
    const pending = () => h.rpc.mockReturnValueOnce(new Promise(resolve => { settle.push(() => resolve({ status: 'accepted' })); }));
    const steer = (id: string) => act(() => {
      const q = h.result.current.intervention!;
      q.act(q.rows.find(row => row.id === id)!, 'steer');
    });
    pending();
    steer('input');
    // A read of another conversation clears the queue and cancels what was in flight
    await h.read({ ...two, sessionId: 'other' });
    await h.read(two);
    pending();
    steer('second');
    expect(h.result.current.intervention?.busy).toBe(true);
    await act(async () => settle[0]());
    expect(h.result.current.intervention?.busy).toBe(true);
    await act(async () => settle[1]());
    expect(h.result.current.intervention?.busy).toBe(false);
  });

  it('does not take Stop from the open room when another room refuses one late', async () => {
    const h = setup();
    await h.read();
    let refuse!: () => void;
    h.rpc.mockReturnValueOnce(new Promise((_resolve, reject) => { refuse = () => reject({ code: 'FORBIDDEN' }); }));
    act(() => { void h.result.current.stop(); });
    const other = { key: 'other', sessionId: 'other-id', activeRunIds: ['visible'] };
    h.rerender({ row: other, epoch: 1 });
    h.rpc.mockResolvedValueOnce({ ...history([]), sessionKey: 'other', sessionId: 'other-id' });
    await act(async () => { await h.result.current.historyRpc('chat.history', { sessionKey: 'other' }); });
    expect(h.result.current.intervention?.canStop).toBe(true);
    await act(async () => refuse());
    h.rerender({ row: other, epoch: 1 });
    expect(h.result.current.intervention?.canStop).toBe(true);
  });

  it('keeps a way to check again when neither history nor the own inputs can be read', async () => {
    const h = setup();
    await h.read();
    h.rpc.mockRejectedValueOnce({ code: 'FORBIDDEN' }).mockRejectedValueOnce(new Error('timeout'));
    await act(async () => { await h.result.current.historyRpc('chat.history', { sessionKey: key }).catch(() => {}); });
    const q = h.result.current.intervention!;
    expect(q).toMatchObject({ rows: [], canStop: false, notice: 'Could not check pending inputs.' });
    render(<WaitingMessages value={q} />);
    expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled();
  });

  it.each([[{ status: 'queued', reason: 'busy' }, /Another operation/, false], [new Error('timeout'), /Outcome unknown/, true]] as const)(
    'shows a steer result although a read finished meanwhile (%j)', async (outcome, note, locked) => {
      const h = setup();
      await h.read();
      const q = h.result.current.intervention!;
      let settle!: () => void;
      h.rpc.mockReturnValueOnce(new Promise((resolve, reject) => {
        settle = () => (outcome instanceof Error ? reject(outcome) : resolve(outcome));
      }));
      act(() => q.act(q.rows[0], 'steer'));
      await h.read();
      await act(async () => settle());
      const row = h.result.current.intervention!.rows[0];
      expect(row.note).toMatch(note);
      expect(row.locked).toBe(locked);
    });

  it('remembers a message for the room it was sent from, unless access there changed', async () => {
    const h = setup();
    await h.read(history([]));
    const mine = history([{ ...owned, message: { role: 'user', content: 'mine' } }]);
    const track = h.result.current.track;
    h.rerender({ row: { key: 'other', sessionId: 'other-id' }, epoch: 1 });
    act(() => track('submission'));
    h.rerender({ row: session, epoch: 1 });
    await h.read(mine);
    expect(h.result.current.intervention?.rows.map(row => row.preview)).toEqual(['mine']);

    const again = h.result.current.track;
    h.rerender({ row: { key: 'other', sessionId: 'other-id' }, epoch: 1 });
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, accessChanged: true } }));
    act(() => again('submission'));
    h.rerender({ row: { ...session }, epoch: 1 });
    await h.read(mine);
    expect(h.result.current.intervention?.rows).toEqual([]);
  });

  it('leaves the notice of the open room alone when an older Stop of another room fails', async () => {
    const h = setup({ modern: false, listed: ['chat.abort'] });
    h.rerender({ row: { key: 'first' }, epoch: 1 });
    let fail!: () => void;
    h.rpc.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = () => reject(new Error('late')); }));
    act(() => { void h.result.current.stop(); });
    h.rerender({ row: { key: 'second' }, epoch: 1 });
    h.rpc.mockRejectedValueOnce(new Error('now'));
    await act(async () => h.result.current.stop());
    expect(h.result.current.intervention?.notice).toBe('Stop not confirmed.');
    await act(async () => fail());
    expect(h.result.current.intervention?.notice).toBe('Stop not confirmed.');
  });

  it('keeps Stop after a failed read, and settles a queued steer that answers after one', async () => {
    const h = setup();
    await h.read();
    expect(h.result.current.intervention?.canStop).toBe(true);
    const q = h.result.current.intervention!;
    let answer!: (value: unknown) => void;
    h.rpc.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    act(() => q.act(q.rows[0], 'steer'));
    h.rpc.mockRejectedValueOnce(new Error('timeout'));
    await act(async () => { await h.result.current.historyRpc('chat.history', { sessionKey: key }).catch(() => {}); });
    expect(h.result.current.intervention?.canStop).toBe(true);
    await h.read();
    expect(h.result.current.intervention!.rows[0].locked).toBe(true);
    await act(async () => answer({ status: 'queued', reason: 'busy' }));
    const row = h.result.current.intervention!.rows[0];
    expect(row).toMatchObject({ locked: false, note: 'Another operation is in progress.' });
    expect(h.result.current.intervention!.actions(row)).toEqual(['steer']);
  });

  it('keeps an unanswered steer locked when a failed read clears the rows', async () => {
    const h = setup();
    await h.read();
    const q = h.result.current.intervention!;
    h.rpc.mockReturnValueOnce(new Promise(() => {}));
    act(() => q.act(q.rows[0], 'steer'));
    h.rpc.mockRejectedValueOnce(new Error('timeout'));
    await act(async () => { await h.result.current.historyRpc('chat.history', { sessionKey: key }).catch(() => {}); });
    await h.read();
    const row = h.result.current.intervention!.rows[0];
    expect(row.locked).toBe(true);
    expect(h.result.current.intervention!.actions(row)).toEqual([]);
  });

  it('announces a consumption from a compatibility receipt once', async () => {
    const h = setup();
    act(() => h.result.current.track('submission'));
    const read = { ...history([]), inputConsumptions: [{ runId: 'submission', consumedByEventId: 'event' }] };
    await h.read(read);
    expect(h.result.current.intervention?.notice).toMatch(/consumed/);
    act(() => h.result.current.intervention!.hideNotice());
    await h.read(read);
    expect(h.result.current.intervention?.notice).toBeUndefined();
  });

  it('offers no Stop when history says the reply has ended, and keeps Stop free of a pending dismissal', async () => {
    const h = setup();
    await h.read({ ...history(), sessionInfo: { hasActiveRun: false } });
    expect(h.result.current.intervention?.canStop).toBe(false);
    await h.read(history([{ ...owned, state: 'cancelled' }]));
    const q = h.result.current.intervention!;
    h.rpc.mockReturnValueOnce(new Promise(() => {}));
    act(() => q.act(q.rows[0], 'dismiss'));
    expect(h.result.current.intervention?.canStop).toBe(true);
    h.rpc.mockResolvedValueOnce({ aborted: true });
    await act(async () => h.result.current.stop());
    expect(h.rpc).toHaveBeenCalledWith('chat.abort', { sessionKey: key, sessionId, runId: 'visible' });
  });

  it('keeps asking for the receipt of a steered input that a failed read removed', async () => {
    const h = setup();
    await h.read();
    const q = h.result.current.intervention!;
    h.rpc.mockReturnValueOnce(new Promise(() => {}));
    act(() => q.act(q.rows[0], 'steer'));
    h.rpc.mockRejectedValueOnce(new Error('timeout'));
    await act(async () => { await h.result.current.historyRpc('chat.history', { sessionKey: key }).catch(() => {}); });
    await h.read({ ...history([]), inputReceipts: [{ runId: 'submission', state: 'consumed', consumedByEventId: 'event' }] });
    expect(h.rpc.mock.calls.at(-1)?.[1]).toMatchObject({ inputRunIds: ['submission'] });
    expect(h.result.current.intervention?.notice).toMatch(/consumed/);
  });

  it('keeps an unanswered steer locked after leaving the chat and coming back', async () => {
    const h = setup();
    await h.read();
    const q = h.result.current.intervention!;
    h.rpc.mockReturnValueOnce(new Promise(() => {}));
    act(() => q.act(q.rows[0], 'steer'));
    h.rerender({ row: { key: 'other', sessionId: 'other-id' }, epoch: 1 });
    h.rerender({ row: session, epoch: 1 });
    await h.read();
    const row = h.result.current.intervention!.rows[0];
    expect(row.locked).toBe(true);
    expect(h.result.current.intervention!.actions(row)).toEqual([]);
  });

  it('keeps an unanswered steer locked after visiting many other chats', async () => {
    const h = setup();
    await h.read();
    const q = h.result.current.intervention!;
    h.rpc.mockReturnValueOnce(new Promise(() => {}));
    act(() => q.act(q.rows[0], 'steer'));
    for (let i = 0; i < 40; i++) h.rerender({ row: { key: `agent:main:room-${i}`, sessionId: `id-${i}` }, epoch: 1 });
    h.rerender({ row: session, epoch: 1 });
    await h.read();
    expect(h.result.current.intervention!.rows[0].locked).toBe(true);
  });

  it('unlocks the row once a steer sent before leaving the chat answers "still queued"', async () => {
    const h = setup();
    await h.read();
    const q = h.result.current.intervention!;
    let answer!: (value: unknown) => void;
    h.rpc.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    act(() => q.act(q.rows[0], 'steer'));
    h.rerender({ row: { key: 'other', sessionId: 'other-id' }, epoch: 1 });
    h.rerender({ row: session, epoch: 1 });
    await h.read();
    expect(h.result.current.intervention!.rows[0].locked).toBe(true);
    await act(async () => answer({ status: 'queued', reason: 'busy' }));
    await h.read();
    const row = h.result.current.intervention!.rows[0];
    expect(row.locked).toBe(false);
    expect(h.result.current.intervention!.actions(row)).toEqual(['steer']);
  });

  it('keeps an unanswered Send now locked when the runtime changes what it can do, until it answers definitely', async () => {
    const h = setup();
    const waiting = (status: string) => history([{ ...owned, queued: undefined, steerNow: { status, tools: ['exec'] } }]);
    await h.read(waiting('available'));
    let q = h.result.current.intervention!;
    h.rpc.mockRejectedValueOnce(new Error('timeout'));
    await act(async () => q.act(q.rows[0], 'now'));
    for (const status of ['blocked', 'available']) {
      await h.read(waiting(status));
      const row = h.result.current.intervention!.rows[0];
      expect(row.locked).toBe(true);
      expect(h.result.current.intervention!.actions(row)).toEqual([]);
    }
    expect(h.rpc.mock.calls.at(-1)?.[1]).toMatchObject({ inputRunIds: ['submission'] });

    const g = setup();
    await g.read(waiting('available'));
    q = g.result.current.intervention!;
    g.rpc.mockResolvedValueOnce({ status: 'blocked', tools: ['exec'] });
    await act(async () => q.act(q.rows[0], 'now'));
    await g.read(waiting('blocked'));
    await g.read(waiting('available'));
    expect(g.result.current.intervention!.actions(g.result.current.intervention!.rows[0])).toEqual(['now']);
  });

  it('keeps an unanswered steer locked through an access change of the same conversation', async () => {
    const h = setup();
    await h.read();
    const q = h.result.current.intervention!;
    h.rpc.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => { void q.act(q.rows[0], 'steer'); });
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, reason: 'members' } }));
    h.rerender({ row: { ...session }, epoch: 1 });
    await h.read();
    const row = h.result.current.intervention!.rows[0];
    expect(row).toMatchObject({ locked: true, note: 'Outcome unknown. Do not resend.' });
    expect(h.result.current.intervention!.actions(row)).toEqual([]);
    // A replaced conversation takes the attempt with it.
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, reason: 'reset' } }));
    h.rerender({ row: { ...session }, epoch: 1 });
    await h.read();
    expect(h.result.current.intervention!.rows[0].locked).toBe(false);
  });

  it('leaves Send now available after a definite refusal when the next read still offers it', async () => {
    const h = setup();
    const waiting = history([{ ...owned, queued: undefined, steerNow: { status: 'available', tools: ['exec'] } }]);
    await h.read(waiting);
    const q = h.result.current.intervention!;
    h.rpc.mockResolvedValueOnce({ status: 'blocked', tools: ['exec'] });
    await act(async () => q.act(q.rows[0], 'now'));
    await h.read(waiting);
    const row = h.result.current.intervention!.rows[0];
    expect(row.locked).toBe(false);
    expect(h.result.current.intervention!.actions(row)).toEqual(['now']);
  });

  it('ignores a late answer to the Stop of an earlier reply', async () => {
    const h = setup();
    h.select(null);
    h.rerender({ row: roster, epoch: 1 });
    await h.read(exact);
    let first!: (value: unknown) => void;
    h.rpc.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }));
    await act(async () => { void h.result.current.stop(); });
    // That reply ends and the next one starts.
    const next = { ...roster, activeRunIds: ['next-1'] };
    const nextRead = { ...exact, sessionInfo: { hasActiveRun: true, activeRunIds: ['next-1'] } };
    h.rerender({ row: next, epoch: 1 });
    await h.read(nextRead);
    expect(h.result.current.intervention?.canStop).toBe(true);
    h.rpc.mockResolvedValueOnce({ aborted: true });
    await act(async () => h.result.current.stop());
    await act(async () => first({ aborted: false }));
    await h.read(nextRead);
    expect(h.result.current.intervention?.canStop).toBe(false);
    expect(h.result.current.intervention?.notice).toBe('Stop requested for this reply.');
  });

  it('does not keep a process confirmation when a refresh replaces the instance or session', async () => {
    const h = setup({ listed: ['sessions.processes.list', 'sessions.processes.stop'] });
    const item = { name: 'Build', status: 'running', processId: 'process', instanceId: 'old', canStop: true };
    h.rpc.mockResolvedValueOnce({ sessionId, processes: [item], truncated: false })
      .mockResolvedValueOnce({ sessionId, processes: [item], truncated: false })
      .mockResolvedValueOnce({ sessionId, processes: [{ ...item, instanceId: 'new', canStop: false }], truncated: false })
      .mockResolvedValueOnce({ sessionId: 'other', processes: [item], truncated: false });
    render(<ProcessList target={h.result.current.intervention!.processes!} />);
    await openProcesses(1);
    fireEvent.click(await screen.findByText('Stop process'));
    expect(screen.getByText('Confirm stop')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Refresh'));
    expect(await screen.findByText('Build')).toBeInTheDocument();
    expect(screen.queryByText('Confirm stop')).not.toBeInTheDocument();
    expect(screen.queryByText('Stop process')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Refresh'));
    expect(await screen.findByText(/Process list changed/)).toBeInTheDocument();
    expect(screen.queryByText('Build')).not.toBeInTheDocument();
    expect(h.rpc.mock.calls.every(([method]) => method === 'sessions.processes.list')).toBe(true);
  });

  it('requires explicit confirmation and targets exactly one process instance', async () => {
    const h = setup({ listed: ['sessions.processes.list', 'sessions.processes.stop'] });
    const item = { name: 'Build', status: 'running', processId: 'process', instanceId: 'instance', canStop: true };
    h.rpc.mockResolvedValueOnce({ sessionId, processes: [item], truncated: true })
      .mockResolvedValueOnce({ sessionId, processes: [item], truncated: true })
      .mockResolvedValueOnce({ requested: true }).mockResolvedValueOnce({ sessionId, processes: [], truncated: false });
    render(<ProcessList target={h.result.current.intervention!.processes!} />);
    await openProcesses(1);
    fireEvent.click(await screen.findByText('Stop process'));
    expect(h.rpc).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByText('Confirm stop'));
    await waitFor(() => expect(h.rpc).toHaveBeenCalledTimes(4));
    expect(h.rpc.mock.calls[2]).toEqual(['sessions.processes.stop', {
      key, sessionId, processId: 'process', instanceId: 'instance',
    }]);
    expect(await screen.findByText(/Stop requested/)).toBeInTheDocument();
  });

  it.each([new Error('timeout'), {}])('lets a process stop that was not confirmed be tried again from a fresh list (%j)', async (outcome) => {
    const h = setup({ listed: ['sessions.processes.list', 'sessions.processes.stop'] });
    const list = { sessionId, truncated: false,
      processes: [{ name: 'Build', status: 'running', processId: 'process', instanceId: 'instance', canStop: true }] };
    let stops = 0;
    h.rpc.mockImplementation(async method => {
      if (method === 'sessions.processes.list') return list;
      stops += 1;
      if (stops > 1) return { requested: true };
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    render(<ProcessList target={h.result.current.intervention!.processes!} />);
    await openProcesses(1);
    fireEvent.click(await screen.findByText('Stop process'));
    fireEvent.click(screen.getByText('Confirm stop'));
    expect(await screen.findByText(/Stop not confirmed/)).toBeInTheDocument();
    if (outcome instanceof Error) fireEvent.click(screen.getByText('Refresh'));
    fireEvent.click(await screen.findByText('Stop process'));
    expect(stops).toBe(1);
    fireEvent.click(screen.getByText('Confirm stop'));
    expect(await screen.findByText(/Stop requested/)).toBeInTheDocument();
    expect(stops).toBe(2);
    expect(screen.queryByText('Stop process')).not.toBeInTheDocument();
  });

  it('keeps the process list for a viewer whose gateway offers own inputs but no history', async () => {
    vi.useFakeTimers();
    const h = setup({ listed: ['sessions.processes.list', 'chat.pendingInputs.own'] });
    h.rpc.mockResolvedValue({ ...history([]), pendingInputs: { items: [] } });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(h.rpc).toHaveBeenCalledWith('chat.pendingInputs.own', { sessionKey: key });
    const before = h.result.current.intervention?.processes?.revision;
    expect(before).toBeDefined();
    // An access change starts the list over under a new revision, which closes an open dialog.
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, accessChanged: true } }));
    expect(h.result.current.intervention?.processes?.revision).not.toBe(before);
  });

  it('keeps the process list when an own-input read fails', async () => {
    vi.useFakeTimers();
    const h = setup({ listed: ['sessions.processes.list', 'chat.pendingInputs.own'] });
    h.rpc.mockRejectedValue(new Error('timeout'));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(h.rpc).toHaveBeenCalledWith('chat.pendingInputs.own', { sessionKey: key });
    expect(h.result.current.intervention?.processes).toBeDefined();
  });

  it('offers no process stop after an access change until a session list read begun after it lands', async () => {
    const h = setup();
    await h.read();
    expect(h.result.current.intervention?.processes?.canStop).toBe(true);
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, accessChanged: true } }));
    expect(h.result.current.intervention?.processes?.canStop).toBe(false);
    await h.read();
    h.rerender({ row: session, epoch: 1 });
    expect(h.result.current.intervention?.processes?.canStop).toBe(false);
    // A chat event patches the row into a new object; that is no list read.
    h.rerender({ row: { ...session }, epoch: 1 });
    expect(h.result.current.intervention?.processes?.canStop).toBe(false);
    h.rosterRead();
    expect(h.result.current.intervention?.processes?.canStop).toBe(true);
  });

  it('names each process stop and moves focus into the confirmation and back', async () => {
    const h = setup({ listed: ['sessions.processes.list', 'sessions.processes.stop'] });
    const build = { name: 'Build', status: 'running', processId: 'p-build', instanceId: 'build', canStop: true };
    const watch = { name: 'Watch', status: 'running', processId: 'p-watch', instanceId: 'watch', canStop: true };
    h.rpc.mockResolvedValue({ sessionId, processes: [build, watch], truncated: false });
    render(<ProcessList target={h.result.current.intervention!.processes!} />);
    await openProcesses(2);
    const stopWatch = await screen.findByRole('button', { name: 'Stop process Watch (p-watch)' });
    expect(screen.getByRole('button', { name: 'Stop process Build (p-build)' })).toBeInTheDocument();
    fireEvent.click(stopWatch);
    const prompt = screen.getByRole('group', { name: 'Stop Watch (p-watch)?' });
    expect(prompt).toContainElement(screen.getByRole('button', { name: 'Confirm stop of Watch (p-watch)' }));
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Stop process Watch (p-watch)' })).toHaveFocus();
  });

  it("keeps each chat's voided Stop until a list read lifts it, also across room switches", async () => {
    const h = setup();
    h.select(null);
    h.rerender({ row: roster, epoch: 1 });
    await h.read(exact);
    expect(h.result.current.intervention?.canStop).toBe(true);
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: key, accessChanged: true } }));
    const other = { key: 'agent:main:other', sessionId: 'other-1', hasActiveRun: true, activeRunIds: ['other-run'] };
    h.rerender({ row: other, epoch: 1 });
    act(() => h.emit({ type: 'event', event: 'sessions.changed', payload: { sessionKey: other.key, accessChanged: true } }));
    h.rerender({ row: { ...roster }, epoch: 1 });
    await h.read(exact);
    expect(h.result.current.intervention?.canStop).toBe(false);
    h.rosterRead();
    await h.read(exact);
    expect(h.result.current.intervention?.canStop).toBe(true);
  });
});
