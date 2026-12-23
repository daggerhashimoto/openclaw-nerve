import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVALS_POLL_MS, isUnsupportedError, normalizeApproval, normalizeApprovalList, resolveApproval, useExecApprovals } from './execApprovals';

const gatewayRpcMock = vi.fn(async () => ({ approvals: [] }));
const gatewayListeners = new Set<(event: { type?: string; event: string; payload?: unknown }) => void>();
const gatewaySubscribeMock = vi.fn((cb: (event: { type?: string; event: string; payload?: unknown }) => void) => {
  gatewayListeners.add(cb);
  return () => {
    gatewayListeners.delete(cb);
  };
});
let gatewayHasRpc = true;
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({
    rpc: gatewayHasRpc ? gatewayRpcMock : undefined,
    subscribe: gatewaySubscribeMock,
  }),
}));

const NOW = 1_795_865_000_000;

/** The shape `exec.approval.list` answers on OpenClaw 2026.11 (read from its dist). */
const LISTED = {
  id: 'ap_1',
  approvalKind: 'exec',
  createdAtMs: NOW - 60_000,
  expiresAtMs: NOW + 1_740_000,
  request: {
    command: 'rm -rf /srv/app/build',
    commandPreview: 'rm -rf build',
    cwd: '/srv/app',
    host: 'gateway',
    agentId: 'kim',
    sessionKey: 'agent:kim:main',
    warningText: 'Deletes files',
    allowedDecisions: ['allow-once', 'allow-always', 'deny'],
  },
};

describe('normalizeApproval', () => {
  it('reads the full command and its preview, where it runs, who asks and the decisions allowed', () => {
    expect(normalizeApproval(LISTED, NOW)).toEqual({
      id: 'ap_1',
      command: 'rm -rf /srv/app/build',
      preview: 'rm -rf build',
      cwd: '/srv/app',
      host: 'gateway',
      agentId: 'kim',
      sessionKey: 'agent:kim:main',
      warning: 'Deletes files',
      decisions: ['allow-once', 'allow-always', 'deny'],
      createdAt: NOW - 60_000,
      expiresAt: NOW + 1_740_000,
    });
  });

  it('drops a preview that says the same as the command, and reads a node run plan', () => {
    expect(normalizeApproval({ ...LISTED, request: { ...LISTED.request, commandPreview: 'rm -rf /srv/app/build' } }, NOW)?.preview).toBeUndefined();
    const node = normalizeApproval({ id: 'n1', request: { host: 'node', systemRunPlan: { commandText: 'make deploy', commandPreview: 'make' } } }, NOW);
    expect(node).toMatchObject({ command: 'make deploy', preview: 'make' });
  });

  it('offers allow always only when the gateway allows it', () => {
    const once = normalizeApproval({ ...LISTED, request: { ...LISTED.request, allowedDecisions: ['allow-once', 'deny'] } }, NOW);
    expect(once?.decisions).toEqual(['allow-once', 'deny']);
  });

  it('drops entries without an id or a command', () => {
    expect(normalizeApproval({ request: { command: 'ls' } })).toBeNull();
    expect(normalizeApproval({ id: 'x', request: {} })).toBeNull();
  });
});

describe('normalizeApprovalList', () => {
  it('takes a bare array or { approvals }, and only exec approvals', () => {
    expect(normalizeApprovalList([LISTED], NOW)).toHaveLength(1);
    expect(normalizeApprovalList({ approvals: [LISTED] }, NOW)).toHaveLength(1);
    expect(normalizeApprovalList([{ ...LISTED, approvalKind: 'plugin' }], NOW)).toEqual([]);
    expect(normalizeApprovalList({}, NOW)).toEqual([]);
  });
});

describe('resolveApproval', () => {
  it('sends only the id and the decision', async () => {
    const rpc = vi.fn(async () => ({ ok: true }));
    await resolveApproval(rpc, 'ap_1', 'deny');
    expect(rpc).toHaveBeenCalledWith('exec.approval.resolve', { id: 'ap_1', decision: 'deny' });
  });

  it('refuses without a socket', async () => {
    await expect(resolveApproval(undefined, 'ap_1', 'allow-once')).rejects.toThrow('Not connected');
  });
});

describe('isUnsupportedError', () => {
  it('reads an unknown method as a gateway without approvals', () => {
    expect(isUnsupportedError(new Error('unknown method: exec.approval.list'))).toBe(true);
    expect(isUnsupportedError(new Error('Timeout'))).toBe(false);
  });
});

describe('useExecApprovals hidden-tab and offline gating', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    gatewayRpcMock.mockClear();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(navigator, 'onLine');
  });

  it('pauses exec.approval.list polling while hidden and catches up once on visible', async () => {
    renderHook(() => useExecApprovals({ active: true, connected: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(gatewayRpcMock).toHaveBeenCalledTimes(1);

    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    gatewayRpcMock.mockClear();

    await act(async () => { await vi.advanceTimersByTimeAsync(APPROVALS_POLL_MS * 3 + 5_000); });
    expect(gatewayRpcMock).toHaveBeenCalledTimes(0);

    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(gatewayRpcMock).toHaveBeenCalledTimes(1);
  });

  it('pauses exec.approval.list polling while offline and catches up once on online', async () => {
    renderHook(() => useExecApprovals({ active: true, connected: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(gatewayRpcMock).toHaveBeenCalledTimes(1);

    act(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
      window.dispatchEvent(new Event('offline'));
    });
    gatewayRpcMock.mockClear();

    await act(async () => { await vi.advanceTimersByTimeAsync(APPROVALS_POLL_MS * 2 + 5_000); });
    expect(gatewayRpcMock).toHaveBeenCalledTimes(0);

    act(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
      window.dispatchEvent(new Event('online'));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(gatewayRpcMock).toHaveBeenCalledTimes(1);
  });
});

describe('useExecApprovals forced reload generation guard (CR #564)', () => {
  it('ignores a stale older read that resolves after a forced reload completes', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    gatewayRpcMock.mockReset();
    gatewayRpcMock.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve); }));
    const { result, rerender } = renderHook(
      ({ signal }) => useExecApprovals({ active: true, connected: true, signal }),
      { initialProps: { signal: 0 } },
    );
    expect(gatewayRpcMock).toHaveBeenCalledTimes(1);

    // Trigger a forced reload while request #1 is still in flight.
    rerender({ signal: 1 });
    expect(gatewayRpcMock).toHaveBeenCalledTimes(2);

    // Request #2 resolves first with empty approvals, then stale request #1 resolves with an old approval.
    await act(async () => {
      resolvers[1]({ approvals: [] });
      await Promise.resolve();
    });
    expect(result.current.approvals).toHaveLength(0);

    await act(async () => {
      resolvers[0]({ approvals: [{ id: 'stale-1', command: 'echo stale', createdAtMs: Date.now() }] });
      await Promise.resolve();
    });
    expect(result.current.approvals).toHaveLength(0);
  });

  it('fences per-ID forget and WS requested/resolved events across an in-flight read', async () => {
    gatewayHasRpc = true;
    gatewayListeners.clear();
    const resolvers: Array<(value: unknown) => void> = [];
    gatewayRpcMock.mockReset();
    gatewayRpcMock.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve); }));

    const { result } = renderHook(() => useExecApprovals({ active: true, connected: true }));
    expect(resolvers).toHaveLength(1);

    // Seed initial approval via first read.
    await act(async () => {
      resolvers[0]({
        approvals: [
          { id: 'ap_keep', createdAtMs: NOW, request: { command: 'git status' } },
          { id: 'ap_drop', createdAtMs: NOW, request: { command: 'rm -rf tmp' } },
        ],
      });
      await Promise.resolve();
    });
    expect(result.current.approvals.map((a) => a.id)).toEqual(['ap_keep', 'ap_drop']);

    // Start a second read, then while it is in flight forget ap_drop and receive WS event for ap_new.
    act(() => { result.current.reload(); });
    expect(resolvers).toHaveLength(2);

    act(() => {
      result.current.forget('ap_drop');
      for (const listener of gatewayListeners) {
        listener({
          event: 'exec.approval.requested',
          payload: { id: 'ap_new', createdAtMs: NOW + 1_000, request: { command: 'npm test' } },
        });
      }
    });

    // Resolve the stale in-flight read containing ap_drop and missing ap_new.
    await act(async () => {
      resolvers[1]({
        approvals: [
          { id: 'ap_keep', createdAtMs: NOW, request: { command: 'git status' } },
          { id: 'ap_drop', createdAtMs: NOW, request: { command: 'rm -rf tmp' } },
        ],
      });
      await Promise.resolve();
    });

    expect(result.current.approvals.map((a) => a.id)).toEqual(['ap_keep', 'ap_new']);
  });

  it('takes in a request that arrives while the Desk is off screen', () => {
    gatewayListeners.clear();
    gatewayHasRpc = true;
    const { result } = renderHook(() => useExecApprovals({ active: false, connected: true }));

    act(() => {
      for (const listener of gatewayListeners) {
        listener({
          event: 'exec.approval.requested',
          payload: { id: 'ap_away', createdAtMs: NOW, request: { command: 'npm test' } },
        });
      }
    });

    expect(result.current.approvals.map((a) => a.id)).toEqual(['ap_away']);
  });

  it('listens for approvals on and off screen, and only on a gateway that has them', () => {
    gatewayListeners.clear();
    gatewaySubscribeMock.mockClear();
    gatewayHasRpc = true;

    const { rerender, unmount } = renderHook(
      ({ active }) => useExecApprovals({ active, connected: true }),
      { initialProps: { active: false } },
    );
    expect(gatewayListeners.size).toBe(1);

    rerender({ active: true });
    expect(gatewayListeners.size).toBe(1);
    unmount();
    expect(gatewayListeners.size).toBe(0);

    gatewayHasRpc = false;
    const noRpc = renderHook(() => useExecApprovals({ active: true, connected: true }));
    expect(gatewayListeners.size).toBe(0);
    noRpc.unmount();
    gatewayHasRpc = true;
  });
});

describe('one list for the whole app', () => {
  const at = (id: string, more: Record<string, unknown> = {}) => ({ id, createdAtMs: NOW, request: { command: `run ${id}`, sessionKey: 'agent:ada:main' }, ...more });
  const emit = (event: string, payload: unknown) => act(() => { for (const listener of [...gatewayListeners]) listener({ event, payload }); });
  const two = async (list: unknown[]) => {
    gatewayListeners.clear();
    gatewayHasRpc = true;
    gatewayRpcMock.mockReset();
    gatewayRpcMock.mockImplementation(async (method: string) => (method === 'exec.approval.list' ? list : {}));
    const chat = renderHook(() => useExecApprovals({ active: true, connected: true }));
    const desk = renderHook(() => useExecApprovals({ active: true, connected: true }));
    await act(async () => {});
    return { chat: chat.result, desk: desk.result };
  };

  it('reads and listens once for every view of it', async () => {
    const { chat, desk } = await two([at('a')]);
    expect(gatewayRpcMock).toHaveBeenCalledTimes(1);
    expect(gatewayListeners.size).toBe(1);
    expect(desk.current.approvals).toBe(chat.current.approvals);
  });

  it('reads again for a view that opens later, so that it has an answer of its own', async () => {
    const { chat } = await two([at('a')]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    const opened = Date.now();
    const bar = renderHook(() => useExecApprovals({ active: true, connected: true }));
    await act(async () => {});
    expect(gatewayRpcMock).toHaveBeenCalledTimes(2);
    expect(bar.result.current.status.checkedAt).toBeGreaterThanOrEqual(opened);
    expect(bar.result.current.approvals).toBe(chat.current.approvals);
  });

  it('lets go everywhere at once, and remembers how each request ended', async () => {
    const { chat, desk } = await two([at('a'), at('b'), at('c'), at('d')]);
    await act(async () => { await resolveApproval(gatewayRpcMock, 'a', 'allow-once'); chat.current.forget('a'); });
    await act(async () => { await resolveApproval(gatewayRpcMock, 'b', 'deny', 'withdrawn'); });
    emit('exec.approval.resolved', { id: 'b', decision: 'deny' });
    emit('exec.approval.resolved', { id: 'c', decision: 'deny' });
    expect(desk.current.approvals.map(({ id }) => id)).toEqual(['d']);
    expect(desk.current.ended.map(({ approval, end, here }) => [approval.id, end, here])).toEqual([['a', 'allowed', true], ['b', 'withdrawn', true], ['c', 'denied', false]]);
  });

  it('keeps no answer that the gateway refused', async () => {
    const { chat } = await two([at('a')]);
    await expect(resolveApproval(async () => { throw new Error('no'); }, 'a', 'allow-once')).rejects.toThrow('no');
    emit('exec.approval.resolved', { id: 'a' });
    expect(chat.current.ended.map(({ end, here }) => [end, here])).toEqual([['answered', false]]);
  });

  it('remembers what was pressed here when the line was lost before the answer', async () => {
    const list = [at('a'), at('b'), at('c'), at('d')];
    const { chat } = await two(list);
    const lost = async () => { throw new Error('WebSocket disconnected'); };
    await expect(resolveApproval(lost, 'a', 'allow-once')).rejects.toThrow('WebSocket disconnected');
    await expect(resolveApproval(lost, 'b', 'allow-once')).rejects.toThrow('WebSocket disconnected');
    await expect(resolveApproval(lost, 'c', 'allow-once')).rejects.toThrow('WebSocket disconnected');
    // The next list says that one arrived, and another waits on. The gateway tells of a third that somebody said no
    list.splice(0, 1);
    emit('exec.approval.resolved', { id: 'c', decision: 'deny' });
    list.splice(1, 1);
    await act(async () => { chat.current.reload(); });
    expect(chat.current.approvals.map(({ id }) => id)).toEqual(['b', 'd']);
    // It was only late
    emit('exec.approval.resolved', { id: 'b', decision: 'allow-once' });
    expect(chat.current.ended.map(({ approval, end, here }) => [approval.id, end, here])).toEqual([['c', 'denied', false], ['a', 'allowed', true], ['b', 'allowed', true]]);
  });

  it('says of a request that is gone without a word only that it is gone', async () => {
    const list = [at('a')];
    const { chat } = await two(list);
    list.length = 0;
    await act(async () => { chat.current.reload(); });
    expect(chat.current.ended.map(({ end, here }) => [end, here])).toEqual([['gone', false]]);
  });

  it('drops a request at the moment its time is over', async () => {
    vi.useFakeTimers();
    try {
      const { chat } = await two([at('a', { expiresAtMs: Date.now() + 5_000 }), at('b')]);
      act(() => { vi.advanceTimersByTime(4_900); });
      expect(chat.current.approvals).toHaveLength(2);
      act(() => { vi.advanceTimersByTime(200); });
      expect(chat.current.approvals.map(({ id }) => id)).toEqual(['b']);
      expect(chat.current.ended.map(({ approval, end }) => [approval.id, end])).toEqual([['a', 'expired']]);
    } finally {
      vi.useRealTimers();
    }
  });
});
