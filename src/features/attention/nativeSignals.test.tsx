import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayEvent } from '@/types';
import { PluginRow } from './desk/PluginRow';
import { InDesk } from './desk/InDesk';
import { Working } from './desk/Working';
import { parseNativeApproval, pluginReview } from './nativeApproval';
import { rosterAttention } from './rosterAttention';
import type { WorkingSlot } from './slots/buildWorkingSlots';
import { useNativeApprovals } from './useNativeApprovals';

const listeners = new Set<(event: GatewayEvent) => void>();
const rpc = vi.fn<(method: string, params?: unknown) => Promise<unknown>>();
const gateway = {
  connectionEpoch: 1, connectionState: 'connected', rpc,
  methods: new Set(['approval.get', 'plugin.approval.resolve', 'plugin.approval.list', 'openclaw.approval.list', 'progressCard.get']),
  nativeAttention: { approvals: true, progress: true, progressAgentScope: false, controlUi: 'https://gw.test/control' },
  subscribe: (fn: (event: GatewayEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
};
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gateway }));
function emit(event: string, payload: unknown) {
  act(() => { for (const fn of listeners) fn({ type: 'event', event, payload }); });
}

const key = 'agent:main:main';
const now = Date.now();
const request = { title: 'Send draft', description: 'Send the reviewed text', detail: 'Full body',
  pluginId: 'mail', toolName: 'send', severity: 'warning', allowedDecisions: ['allow-once', 'deny'] };
const plugin = { id: 'plugin:one', approvalKind: 'plugin', createdAtMs: now, expiresAtMs: now + 600_000, request };
const system = { id: 'system-agent:two', createdAtMs: now, expiresAtMs: now + 600_000,
  request: { title: 'OpenClaw change', description: 'Change runtime', command: 'not an exec approval' } };
const review = { approval: { id: plugin.id, status: 'pending', presentation: { kind: 'plugin', ...request },
  createdAtMs: now, expiresAtMs: plugin.expiresAtMs }, reviewEvidence: 'Reviewed evidence' };
const row = parseNativeApproval('plugin', plugin, now)!;
beforeEach(() => {
  rpc.mockReset();
  gateway.connectionEpoch = 1;
  gateway.nativeAttention = { approvals: true, progress: true, progressAgentScope: false, controlUi: 'https://gw.test/control' };
});
afterEach(() => { vi.useRealTimers(); listeners.clear(); });

describe('approval isolation', () => {
  it('loads bare lists, routes each event and forgets a denied or disconnected queue', async () => {
    rpc.mockImplementation(async method => method === 'plugin.approval.list' ? [plugin, system] : [system, plugin]);
    const { result, rerender } = renderHook(() => useNativeApprovals(true));
    await waitFor(() => expect(result.current.count).toBe(2));
    expect(result.current.system.rows[0].id).toBe(system.id);
    expect(result.current.plugins.rows[0].id).toBe(plugin.id);
    rpc.mockResolvedValue([]);
    emit('plugin.approval.resolved', { id: plugin.id });
    await waitFor(() => expect(result.current.count).toBe(1));
    rpc.mockResolvedValue([plugin]);
    emit('plugin.approval.requested', plugin);
    await waitFor(() => expect(result.current.count).toBe(2));
    rpc.mockRejectedValue(new Error('denied'));
    emit('openclaw.approval.resolved', { id: system.id });
    expect(result.current.count).toBe(1);
    act(() => result.current.system.reload());
    await waitFor(() => expect(result.current.system.failed).toBe(true));
    gateway.nativeAttention.approvals = false;
    rerender();
    expect(result.current.count).toBe(0);
  });
  it('does not resurrect a resolved approval or lose a live arrival to a late snapshot', async () => {
    let finish!: (value: unknown) => void;
    rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue([]);
    const { result } = renderHook(() => useNativeApprovals(true));
    emit('plugin.approval.resolved', { id: plugin.id });
    emit('plugin.approval.requested', { ...plugin, id: 'plugin:other' });
    await act(async () => finish([plugin]));
    expect(result.current.plugins.rows.map(item => item.id)).toEqual(['plugin:other']);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
  it('keeps saying a list could not be read while events arrive, until a read succeeds', async () => {
    rpc.mockRejectedValue(new Error('gone'));
    const { result } = renderHook(() => useNativeApprovals(true));
    await waitFor(() => expect(result.current.plugins.failed).toBe(true));
    emit('plugin.approval.requested', plugin);
    expect(result.current.plugins).toMatchObject({ failed: true, rows: [{ id: plugin.id }] });
    emit('plugin.approval.resolved', { id: plugin.id });
    expect(result.current.plugins).toMatchObject({ failed: true, rows: [] });
    rpc.mockResolvedValue([]);
    act(() => result.current.plugins.reload());
    await waitFor(() => expect(result.current.plugins.failed).toBe(false));
  });
  it('is not ready until both lists were read, and keeps a failure and a new request over a reload', async () => {
    const pending: { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
    rpc.mockImplementation(method => new Promise((resolve, reject) => { pending.push({ method, resolve, reject }); }));
    const { result } = renderHook(() => useNativeApprovals(true));
    expect(result.current.ready).toBe(false);
    emit('plugin.approval.requested', plugin);
    expect(result.current).toMatchObject({ ready: false, count: 1 });
    await act(async () => { pending[0].reject(new Error('gone')); pending[1].resolve([]); });
    expect(result.current).toMatchObject({ ready: true, failed: true, count: 1 });

    act(() => result.current.plugins.reload());
    emit('plugin.approval.requested', { ...plugin, id: 'plugin:other' });
    expect(result.current).toMatchObject({ failed: true, count: 2 });
    await act(async () => pending[2].resolve([]));
    expect(result.current).toMatchObject({ ready: true, failed: false, count: 1 });
  });
  it('keeps known requests over a failed read and for the next reader, but not over a refusal', async () => {
    rpc.mockImplementation(async method => method === 'plugin.approval.list' ? [plugin] : []);
    const desk = renderHook(() => useNativeApprovals(true));
    await waitFor(() => expect(desk.result.current).toMatchObject({ ready: true, count: 1 }));
    rpc.mockRejectedValue(new Error('timeout'));
    act(() => desk.result.current.plugins.reload());
    await waitFor(() => expect(desk.result.current).toMatchObject({ failed: true, count: 1 }));
    desk.unmount();

    const reader = renderHook(() => useNativeApprovals(true));
    expect(reader.result.current).toMatchObject({ ready: true, count: 1 });
    rpc.mockRejectedValue(Object.assign(new Error('no'), { code: 'FORBIDDEN' }));
    act(() => reader.result.current.plugins.reload());
    await waitFor(() => expect(reader.result.current.count).toBe(0));
    expect(reader.result.current.failed).toBe(true);
  });
  it('keeps known requests while the page is hidden and when the next read fails', async () => {
    rpc.mockImplementation(async method => method === 'plugin.approval.list' ? [plugin] : []);
    const { result } = renderHook(() => useNativeApprovals(true));
    await waitFor(() => expect(result.current).toMatchObject({ ready: true, count: 1 }));
    const show = (state: string) => act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    try {
      await show('hidden');
      expect(result.current).toMatchObject({ ready: false, count: 1 });
      rpc.mockRejectedValue(new Error('timeout'));
      await show('visible');
      await waitFor(() => expect(result.current).toMatchObject({ ready: true, failed: true, count: 1 }));
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
    }
  });
  it('does not call unadvertised APIs or read the shared relay queue', async () => {
    gateway.nativeAttention.approvals = false;
    const { result } = renderHook(() => useNativeApprovals(true));
    expect(rpc).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ ready: true, failed: false });
  });
  it('requires full exact review twice, shows evidence and sends only one decision', async () => {
    rpc.mockResolvedValueOnce(review).mockResolvedValueOnce(review).mockResolvedValueOnce({ ok: true });
    render(<InDesk><PluginRow row={row} reload={() => {}} /></InDesk>);
    expect(screen.queryByText('Allow once')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(await screen.findByText('Reviewed evidence')).toBeInTheDocument();
    const allow = screen.getByText('Allow once');
    fireEvent.click(allow);
    fireEvent.click(allow);
    await screen.findByText(/Decision sent/);
    expect(rpc.mock.calls).toEqual([
      ['approval.get', { id: plugin.id, includeReviewEvidence: true }],
      ['approval.get', { id: plugin.id, includeReviewEvidence: true }],
      ['plugin.approval.resolve', { id: plugin.id, decision: 'allow-once' }],
    ]);
  });
  it('does not resolve when review evidence changed or the reviewed row was removed', async () => {
    rpc.mockResolvedValueOnce(review).mockResolvedValueOnce({ ...review, reviewEvidence: 'different' });
    render(<InDesk><PluginRow row={row} reload={() => {}} /></InDesk>);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    fireEvent.click(await screen.findByText('Allow once'));
    await screen.findByRole('alert');
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['approval.get', 'approval.get']);
  });
  it('hands off missing evidence and renders the full scope as words, not JSON', async () => {
    const scope = { kind: 'message-send', target: 'team', recipientCount: 2, recipients: ['A', 'B'], audience: 'external' };
    const entry = parseNativeApproval('plugin', { ...plugin, request: { ...request, scope } }, now)!;
    rpc.mockResolvedValueOnce({ approval: { ...review.approval, presentation: { ...review.approval.presentation, scope } } });
    render(<InDesk><PluginRow row={entry} reload={() => {}} /></InDesk>);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(screen.getByText(/Send to team/)).toHaveTextContent('Audience: external Recipient: A Recipient: B');
    await screen.findByRole('link');
    expect(screen.queryByText('Allow once')).toBeNull();
  });
  it('hands off system changes without ever treating them as commands', () => {
    render(<InDesk><PluginRow row={parseNativeApproval('openclaw', system, now)!} reload={() => {}} /></InDesk>);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
expect(screen.getByRole('link')).toHaveAttribute('href', 'https://gw.test/control/approve/system-agent%3Atwo');
    expect(screen.queryByRole('button', { name: /Allow|Deny|Review/ })).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });
  it('rejects unrecognized, external, hidden, expired, mismatched and malformed reviews', () => {
    expect(pluginReview(row, review, now)).toMatchObject({ allowOnce: true, deny: true });
    for (const change of [{ detail: 'changed' }, { externalResolution: {} }, { unknown: true }, { kind: 'exec' },
      { allowedDecisions: ['allow-forever'] }, { title: '' }]) {
      expect(pluginReview(row, { ...review, approval: { ...review.approval,
        presentation: { ...review.approval.presentation, ...change } } }, now)).toBeNull();
    }
    expect(pluginReview(row, review, plugin.expiresAtMs)).toBeNull();
    for (const change of [{ canDecide: false }, { request: { ...request, scope: { kind: 'future' } } },
      { request: { ...request, detail: '…[truncated]' } }]) {
      expect(parseNativeApproval('plugin', { ...plugin, ...change }, now)?.reviewable).toBe(false);
    }
  });
});

describe('the plan of a run', () => {
  const slot = { key, sessionKey: key, state: 'live', title: 'Task', kind: 'chat', rank: 1, open: null,
    progress: { epoch: 1, sessionId: 'one', refresh: 0 } } as const;
  const run = (one: object) => (
    <InDesk>
      <Working
        board={{ slotCount: 1, agentCount: 1, idle: [], waiting: 0, groups: [{ key: 'main', agentId: 'main', name: 'Main', roomOpen: null, contextPct: null, slots: [one as WorkingSlot] }] }}
        now={now} held={false} fresh={0} unknown={false} statusOf={() => undefined} onSteer={() => {}} canSteer={() => true}
      />
    </InDesk>
  );
  const plan = () => screen.queryByRole('list', { name: 'The plan of Main' });
  const card = (revision: number) => ({ card: { sessionKey: key, revision, steps: [
    { step: 'Prepare', status: 'completed' }, { step: 'Phase ' + revision, status: 'in_progress' },
  ] } });
  it('keeps exact-key Desk reads on older gateways and scopes them when supported', async () => {
    const raw = { ...slot, sessionKey: 'global', agentId: 'research' };
    rpc.mockResolvedValueOnce({ card: { ...card(1).card, sessionKey: 'global' } })
      .mockResolvedValueOnce({ card: { ...card(2).card, sessionKey: 'agent:research:global' } });
    const { rerender } = render(run(raw));
    await screen.findByText('Phase 1');
    expect(rpc.mock.calls[0][1]).toEqual({ sessionKey: 'global' });
    gateway.nativeAttention.progressAgentScope = true;
    rerender(run(raw));
    expect(screen.queryByText('Phase 1')).toBeNull();
    await screen.findByText('Phase 2');
    expect(rpc.mock.calls[1][1]).toEqual({ sessionKey: 'global', agentId: 'research' });
  });

  it('allows a Desk read to be retried without a previous snapshot', async () => {
    rpc.mockRejectedValueOnce(new Error('Timeout')).mockResolvedValueOnce(card(1));
    render(run(slot));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByText('Phase 1');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['progressCard.get', 'progressCard.get']);
  });

  it('subscribes before recovery, ignores stale and foreign events, clears on null and access loss', async () => {
    let finish!: (value: unknown) => void;
    rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(card(2));
    const { rerender } = render(run(slot));
    emit('progressCard.changed', { sessionKey: 'agent:other:main', revision: 2 });
    expect(rpc).toHaveBeenCalledTimes(1);
    emit('progressCard.changed', { sessionKey: key, revision: 2 });
    await screen.findByText('Phase 2');
    await act(async () => finish(card(1)));
    emit('progressCard.changed', { sessionKey: key, revision: 1 });
    expect(rpc).toHaveBeenCalledTimes(2);
    rpc.mockResolvedValueOnce({ card: null });
    await act(async () => emit('progressCard.changed', { sessionKey: key, revision: null }));
    expect(plan()).toBeNull();
    rpc.mockResolvedValueOnce(card(1));
    emit('progressCard.changed', { sessionKey: key, revision: 1 });
    await screen.findByText('Phase 1');
    rpc.mockRejectedValueOnce(new Error('forbidden'));
    await act(async () => rerender(run({ ...slot, progress: { ...slot.progress, epoch: 2 } })));
    expect(plan()).toBeNull();
  });
  it('expires current data, and will not render an old incarnation after replacement', async () => {
    vi.useFakeTimers();
    rpc.mockResolvedValueOnce({ card: { ...card(1).card, expiresAt: Date.now() + 100 } });
    const { rerender } = render(run(slot));
    await act(async () => {});
    expect(plan()).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(101));
    expect(plan()).toBeNull();
    rpc.mockResolvedValueOnce(card(3));
    await act(async () => rerender(run({ ...slot, progress: { ...slot.progress, sessionId: 'new' } })));
    expect(screen.getByText('Phase 3')).toBeInTheDocument();
    rerender(run({ ...slot, progress: undefined }));
    expect(plan()).toBeNull();
  });
  it('removes a plan at its deadline while a refresh is still waiting', async () => {
    vi.useFakeTimers();
    const card = { sessionKey: key, revision: 1, steps: [{ step: 'Old step', status: 'in_progress' }], expiresAt: Date.now() + 60_000 };
    rpc.mockResolvedValueOnce({ card }).mockImplementation(() => new Promise(() => {}));
    const slot = (refresh: number) => ({ sessionKey: key, progress: { epoch: 1, sessionId: 's', refresh } }) as never;
    const { rerender } = render(run(slot(0)));
    await act(async () => {});
    expect(screen.getAllByText(/Old step/).length).toBeGreaterThan(0);
    rerender(run(slot(1)));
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
