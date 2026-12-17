import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayEvent } from '@/types';
import { rosterAttention } from './rosterAttention';
import { SlotProgress } from './slots/SlotProgress';

const listeners = new Set<(event: GatewayEvent) => void>();
const rpc = vi.fn<(method: string, params?: unknown) => Promise<unknown>>();
const gateway = {
  connectionEpoch: 1, connectionState: 'connected', rpc,
  methods: new Set(['progressCard.get']),
  nativeAttention: { progress: true },
  subscribe: (fn: (event: GatewayEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
};
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gateway }));
function emit(event: string, payload: unknown) {
  act(() => { for (const fn of listeners) fn({ type: 'event', event, payload }); });
}

const key = 'agent:main:main';
const now = Date.now();
beforeEach(() => {
  rpc.mockReset();
  gateway.connectionEpoch = 1;
});
afterEach(() => { vi.useRealTimers(); listeners.clear(); });

describe('slot progress', () => {
  const slot = { key, sessionKey: key, state: 'live', title: 'Task', kind: 'chat', rank: 1, open: null,
    progress: { epoch: 1, sessionId: 'one', refresh: 0 } } as const;
  const card = (revision: number) => ({ card: { sessionKey: key, revision, steps: [
    { step: 'Prepare', status: 'completed' }, { step: 'Phase ' + revision, status: 'in_progress' },
  ] } });
  it('subscribes before recovery, ignores stale and foreign events, clears on null and access loss', async () => {
    let finish!: (value: unknown) => void;
    rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(card(2));
    const { rerender } = render(<SlotProgress slot={slot} />);
    emit('progressCard.changed', { sessionKey: 'agent:other:main', revision: 2 });
    expect(rpc).toHaveBeenCalledTimes(1);
    emit('progressCard.changed', { sessionKey: key, revision: 2 });
    await screen.findByText(/Agent plan · 1\/2 · Phase 2/);
    await act(async () => finish(card(1)));
    emit('progressCard.changed', { sessionKey: key, revision: 1 });
    expect(rpc).toHaveBeenCalledTimes(2);
    rpc.mockResolvedValueOnce({ card: null });
    await act(async () => emit('progressCard.changed', { sessionKey: key, revision: null }));
    expect(screen.queryByText(/Agent plan/)).toBeNull();
    rpc.mockResolvedValueOnce(card(1));
    emit('progressCard.changed', { sessionKey: key, revision: 1 });
    await screen.findByText(/Agent plan · 1\/2 · Phase 1/);
    rpc.mockRejectedValueOnce(new Error('forbidden'));
    await act(async () => rerender(<SlotProgress slot={{ ...slot, progress: { ...slot.progress, epoch: 2 } }} />));
    expect(screen.queryByText(/Agent plan/)).toBeNull();
  });
  it('expires current data, and will not render an old incarnation after replacement', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce({ card: { ...card(1).card, expiresAt: Date.now() + 100 } });
    const { rerender } = render(<SlotProgress slot={slot} />);
    await act(async () => {});
    expect(screen.getByText(/Agent plan/)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(101));
    expect(screen.queryByText(/Agent plan/)).toBeNull();
    rpc.mockResolvedValueOnce(card(3));
    await act(async () => rerender(<SlotProgress slot={{ ...slot, progress: { ...slot.progress, sessionId: 'new' } }} />));
    expect(screen.getByText(/Agent plan · 1\/2 · Phase 3/)).toBeInTheDocument();
    rerender(<SlotProgress slot={{ ...slot, progress: undefined }} />);
    expect(screen.queryByText(/Agent plan/)).toBeNull();
  });
  it('removes a plan at its deadline while a refresh is still waiting', async () => {
    vi.useFakeTimers();
    const card = { sessionKey: key, revision: 1, steps: [{ step: 'Old step', status: 'in_progress' }], expiresAt: Date.now() + 60_000 };
    rpc.mockResolvedValueOnce({ card }).mockImplementation(() => new Promise(() => {}));
    const slot = (refresh: number) => ({ sessionKey: key, progress: { epoch: 1, sessionId: 's', refresh } }) as never;
    const { rerender } = render(<SlotProgress slot={slot(0)} />);
    await act(async () => {});
    expect(screen.getAllByText(/Old step/).length).toBeGreaterThan(0);
    rerender(<SlotProgress slot={slot(1)} />);
    expect(rpc).toHaveBeenCalledTimes(2);
    act(() => { vi.advanceTimersByTime(59_000); });
    expect(screen.getAllByText(/Old step/).length).toBeGreaterThan(0);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.queryByText(/Old step/)).toBeNull();
  });
  it('only promotes current explicit status, never a note by itself', () => {
    const agentStatus = { attention: 'hand', note: 'Pick a direction', expiresAt: now + 1 } as const;
    expect(rosterAttention([{ key, agentStatus }, { key: 'other', agentStatus: { note: 'Waiting?' } }], now))
      .toEqual([{ key, label: 'Hand raised', note: agentStatus.note }]);
    expect(rosterAttention([{ key, agentStatus }], now + 1)).toEqual([]);
  });
});
