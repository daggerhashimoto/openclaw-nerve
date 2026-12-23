import { act, render, renderHook } from '@testing-library/react';
import { resetSignals, usePanelSignals } from '@/features/workspace/panel/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { SourceStatus } from './types';

const T0 = new Date(2026, 11, 9, 15, 0).getTime();

const review: KanbanTask = {
  id: 'r1',
  title: 'Usage panel',
  status: 'review',
  priority: 'normal',
  assignee: 'agent:main',
  createdBy: 'operator',
  createdAt: T0 - 3_600_000,
  updatedAt: T0 - 600_000,
  version: 1,
  labels: [],
  columnOrder: 0,
  feedback: [],
  result: 'Done.',
  resultAt: T0 - 600_000,
};

const LOADING: SourceStatus = { state: 'loading' };
const live = (checkedAt: number): SourceStatus => ({ state: 'live', checkedAt });

const world = vi.hoisted(() => ({
  polled: { tasks: { state: 'loading' }, proposals: { state: 'loading' }, crons: { state: 'loading' } } as Record<string, { state: string; checkedAt?: number }>,
  tasks: [] as unknown[],
  approvals: { state: 'loading' } as { state: string; checkedAt?: number },
  later: { state: 'loading' } as { state: string; checkedAt?: number },
  seen: { state: 'loading' } as { state: string; checkedAt?: number },
  connection: 'connected',
  gateway: {} as Record<string, unknown>,
  sessionsLoading: false,
  sourceArgs: [] as Array<{ active: boolean; kanbanPollMs?: number }>,
  version: 0,
  listeners: new Set<() => void>(),
}));

/** The stand-in sources answer: every hook that reads `world` renders again, as the real ones would. */
function answer(change: () => void) {
  act(() => {
    change();
    world.version += 1;
    for (const listener of world.listeners) listener();
  });
}

vi.mock('@/contexts/GatewayContext', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    world.listeners.add(listener);
    return () => { world.listeners.delete(listener); };
  };
  return {
    useGateway: () => {
      useSyncExternalStore(subscribe, () => world.version);
      return { connectionState: world.connection, ...world.gateway };
    },
  };
});

vi.mock('./useAttentionSources', () => ({
  useAttentionSources: (args: { active: boolean; kanbanPollMs?: number }) => {
    world.sourceArgs.push(args);
    return { tasks: world.tasks, proposals: [], crons: [{ enabled: true }, { enabled: false }], sources: world.polled, refresh: () => {} };
  },
}));
vi.mock('./execApprovals', () => ({
  useExecApprovals: () => ({ approvals: [], status: world.approvals, reload: () => {}, forget: () => {} }),
}));
vi.mock('./useLater', () => ({
  useLater: () => ({ entries: new Map(), status: world.later, put: () => {}, bringBack: () => {}, reload: () => {} }),
}));
vi.mock('./useSeen', () => ({
  useSeen: () => ({ seen: new Set(), status: world.seen, mark: () => {} }),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    sessions: [{ key: 'agent:main:main', identityName: 'Kim', updatedAt: T0 - 1_800_000 }],
    sessionsLoading: world.sessionsLoading,
    agentStatus: {},
    busyState: {},
  }),
}));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useQuestionsContext: () => null,
}));

import { BACKGROUND_KANBAN_POLL_MS, BoardFleetReader } from './BoardFleetReader';
import { publishBoardFleet, resetBoardFleet, useBoardFleet } from './boardFleet';

function Probe() {
  const fleet = useBoardFleet();
  return <output data-testid="fleet">{fleet ? `${fleet.failed}:${fleet.waiting}:${fleet.running}` : 'none'}</output>;
}

function answerAll(at: number) {
  world.polled = { tasks: live(at), proposals: live(at), crons: live(at) };
  world.approvals = live(at);
  world.later = live(at);
  world.seen = live(at);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  world.polled = { tasks: LOADING, proposals: LOADING, crons: LOADING };
  world.tasks = [];
  world.approvals = LOADING;
  world.later = LOADING;
  world.seen = LOADING;
  world.connection = 'connected';
  world.gateway = {};
  world.sessionsLoading = false;
  world.sourceArgs = [];
  world.listeners.clear();
});

afterEach(() => {
  act(() => {
    resetBoardFleet();
    resetSignals();
  });
  vi.useRealTimers();
});

describe('BoardFleetReader', () => {
  it('leaves for the side panel which tabs need a lamp, and its last word when a source fails', () => {
    const { result } = renderHook(() => usePanelSignals());
    render(<BoardFleetReader active kanbanEnabled />);
    expect(result.current).toMatchObject({ failingCrons: null, tasks: null });
    world.tasks = [review];
    answer(() => {
      world.polled.crons = live(T0);
      world.polled.tasks = live(T0);
    });
    expect(result.current.failingCrons).toBe(0);
    expect(result.current.tasks).toEqual([expect.objectContaining({ id: review.id, review: true })]);
    answer(() => { world.polled.tasks = { state: 'error' }; });
    expect(result.current.tasks).toHaveLength(1);
    answer(() => { world.polled.tasks = { state: 'off' }; });
    expect(result.current.tasks).toEqual([]);
  });

  it('publishes nothing until every source has answered, then the board counts', () => {
    world.tasks = [review];
    const view = render(<><BoardFleetReader active kanbanEnabled /><Probe /></>);
    expect(view.getByTestId('fleet').textContent).toBe('none');
    answer(() => { world.polled = { tasks: live(T0 + 100), proposals: live(T0 + 100), crons: LOADING }; });
    expect(view.getByTestId('fleet').textContent).toBe('none');
    answer(() => answerAll(T0 + 200));
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
  });

  it('reads tasks and proposals on the slower background clock', () => {
    render(<BoardFleetReader active kanbanEnabled />);
    expect(world.sourceArgs.at(-1)).toMatchObject({ active: true, kanbanEnabled: true, kanbanPollMs: BACKGROUND_KANBAN_POLL_MS });
  });

  it('reads nothing and publishes nothing while the Desk is on screen', () => {
    world.tasks = [review];
    answerAll(T0 + 200);
    const view = render(<><BoardFleetReader active={false} kanbanEnabled /><Probe /></>);
    expect(world.sourceArgs).toHaveLength(0);
    expect(view.getByTestId('fleet').textContent).toBe('none');
  });

  it("holds the Desk's last counts until its own sources have answered since the Desk left", () => {
    world.tasks = [review];
    answerAll(T0 + 200);
    const view = render(<><BoardFleetReader active kanbanEnabled /><Probe /></>);
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');

    // The Desk comes on screen and the review is approved there.
    act(() => publishBoardFleet({ total: 1, running: 0, waiting: 0, failed: 0 }));
    view.rerender(<><BoardFleetReader active={false} kanbanEnabled /><Probe /></>);
    expect(view.getByTestId('fleet').textContent).toBe('0:0:0');

    // The Desk leaves. What the sources last answered still holds the review: it must not be counted.
    vi.setSystemTime(T0 + 60_000);
    act(() => publishBoardFleet(null));
    view.rerender(<><BoardFleetReader active kanbanEnabled /><Probe /></>);
    expect(view.getByTestId('fleet').textContent).toBe('0:0:0');

    // One source answers: still not all of them.
    answer(() => { world.polled = { ...world.polled, tasks: live(T0 + 60_300) }; });
    expect(view.getByTestId('fleet').textContent).toBe('0:0:0');
    // A second review arrived meanwhile; once every source has answered, the reader counts it.
    answer(() => {
      world.tasks = [{ ...review, id: 'r2' }];
      answerAll(T0 + 60_500);
    });
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
  });

  it('holds the last counts until the plugin and system approvals were read, and no longer than that', async () => {
    let finish: (value: unknown) => void = () => {};
    const rpc = vi.fn((method: string) => method === 'openclaw.approval.list' ? Promise.resolve([])
      : new Promise((resolve, reject) => { finish = (value) => (value instanceof Error ? reject(value) : resolve(value)); }));
    world.gateway = {
      rpc, subscribe: () => () => {}, connectionEpoch: 1, nativeAttention: { approvals: true },
      methods: new Set(['plugin.approval.list', 'openclaw.approval.list']),
    };
    act(() => {
      publishBoardFleet({ total: 1, running: 0, waiting: 1, failed: 0 });
      publishBoardFleet(null);
    });
    answerAll(T0 + 200);
    const view = render(<><BoardFleetReader active kanbanEnabled /><Probe /></>);
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
    const request = { title: 'Send draft', description: 'Send the text', pluginId: 'mail' };
    await act(async () => finish([{ id: 'plugin:one', createdAtMs: T0, expiresAtMs: T0 + 3_600_000, request }]));
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => finish(new Error('gone')));
    // The list cannot be read: its known request still counts, and so does a review that comes in.
    answer(() => {
      world.tasks = [review];
      answerAll(T0 + 31_000);
    });
    expect(view.getByTestId('fleet').textContent).toBe('0:2:0');
  });

  it('keeps the last counts while the gateway is not connected', () => {
    world.tasks = [review];
    answerAll(T0 + 200);
    const view = render(<><BoardFleetReader active kanbanEnabled /><Probe /></>);
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
    answer(() => {
      world.connection = 'disconnected';
      world.tasks = [];
    });
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
    answer(() => { world.connection = 'connected'; });
    expect(view.getByTestId('fleet').textContent).toBe('0:0:0');
  });

  it('still publishes TopBar counts from healthy sources when a single source errors', () => {
    world.tasks = [review];
    const view = render(<><BoardFleetReader active kanbanEnabled /><Probe /></>);
    expect(view.getByTestId('fleet').textContent).toBe('none');

    answer(() => {
      world.polled = { tasks: live(T0 + 200), proposals: live(T0 + 200), crons: { state: 'error' } };
      world.approvals = live(T0 + 200);
      world.later = live(T0 + 200);
      world.seen = live(T0 + 200);
    });
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
  });

  it("keeps the Desk's counts when a source fails its first read, until it keeps failing", async () => {
    act(() => {
      publishBoardFleet({ total: 1, running: 0, waiting: 1, failed: 0 });
      publishBoardFleet(null);
    });
    const view = render(<><BoardFleetReader active kanbanEnabled /><Probe /></>);
    answer(() => {
      answerAll(T0 + 200);
      world.polled = { ...world.polled, tasks: { state: 'error' } };
    });
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(view.getByTestId('fleet').textContent).toBe('0:0:0');
  });

  it('counts what arrives at once while another source fails', () => {
    act(() => {
      publishBoardFleet({ total: 1, running: 0, waiting: 0, failed: 0 });
      publishBoardFleet(null);
    });
    const view = render(<><BoardFleetReader active kanbanEnabled /><Probe /></>);
    answer(() => {
      world.tasks = [review];
      answerAll(T0 + 200);
      world.polled = { ...world.polled, crons: { state: 'error' } };
    });
    expect(view.getByTestId('fleet').textContent).toBe('0:1:0');
  });

  it('pauses its 30s clock timer while hidden or offline and resumes on return', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
    try {
      render(<BoardFleetReader active kanbanEnabled />);
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);

      act(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

      act(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(setIntervalSpy).toHaveBeenCalledTimes(2);

      act(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
        window.dispatchEvent(new Event('offline'));
      });
      expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
      Reflect.deleteProperty(navigator, 'onLine');
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });
});
