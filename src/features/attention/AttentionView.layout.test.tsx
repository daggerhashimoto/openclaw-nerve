import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import type { CronJob } from '@/features/workspace/tabs/cronTypes';
import type { Session } from '@/types';
import { jumpAttention, setAttentionSegment } from './attentionSegment';
import { AttentionView } from './AttentionView';
import { countsInTopBar, lead, mainButtons, rowOf, titlesInOrder } from './testDesk';
import type { SourceStatus } from './types';

const NOW = Date.UTC(2026, 11, 7, 14, 30);
const MINUTE = 60_000;
const HOUR = 3_600_000;

const sourcesMock = vi.fn();
const sessionMock = vi.fn(() => ({
  sessions: [] as Session[],
  sessionsLoading: false,
  agentStatus: {},
  busyState: {},
}));
const gatewayMock = vi.fn(() => ({
  connectionState: 'connected' as string,
  rpc: vi.fn(async () => ({})),
  subscribe: vi.fn(() => () => {}),
}));
const questionsMock = vi.fn<() => QuestionsApi | null>(() => null);
const daySummaryMock = vi.fn(() => ({
  status: 'ready',
  text: 'All systems healthy.',
  updatedAt: NOW - 5 * MINUTE,
}));
const laterMock = vi.fn(() => ({
  entries: new Map(),
  status: { state: 'live' as const },
  put: vi.fn(),
  bringBack: vi.fn(),
  reload: vi.fn(),
}));
const summariesMock = vi.fn<(args: { sessionKeys: string[] }) => Record<string, unknown>>((args) => {
  const out: Record<string, unknown> = {};
  for (const key of args.sessionKeys) {
    out[key] = {
      status: 'ready',
      text: 'Checked workspace state.',
      updatedAt: NOW - 10 * MINUTE,
      lastSpeaker: 'agent',
      lastAt: NOW - 10 * MINUTE,
      judged: true,
    };
  }
  return out;
});
const approvalsMock = vi.fn(() => ({
  approvals: [],
  status: { state: 'live' as const, checkedAt: NOW },
  reload: vi.fn(),
  forget: vi.fn(),
}));

// The microphone has tests of its own (desk/Dictation.test.tsx).
vi.mock('./desk/Dictation', () => ({ Dictation: () => null }));
vi.mock('./useLater', () => ({ useLater: () => laterMock() }));
vi.mock('./execApprovals', () => ({ useExecApprovals: () => approvalsMock() }));
vi.mock('./useAttentionSummaries', () => ({
  useAttentionSummaries: (args: { sessionKeys: string[] }) => summariesMock(args),
}));
vi.mock('./today/useDaySummary', () => ({
  useDaySummary: () => daySummaryMock(),
}));
vi.mock('./useAttentionSources', () => ({ useAttentionSources: () => sourcesMock() }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => sessionMock() }));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gatewayMock() }));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useQuestionsContext: () => questionsMock(),
}));

function live(): SourceStatus {
  return { state: 'live', checkedAt: NOW };
}

function setSources(overrides: { tasks?: KanbanTask[]; crons?: CronJob[] } = {}) {
  sourcesMock.mockReturnValue({
    tasks: overrides.tasks ?? [],
    proposals: [],
    crons: overrides.crons ?? [],
    sources: { tasks: live(), proposals: live(), crons: live() },
    refresh: vi.fn(),
  });
}

function baseSessions(): Session[] {
  return [
    {
      sessionKey: 'agent:linus:main',
      key: 'agent:linus:main',
      identityName: 'Linus',
      label: 'Linus',
      updatedAt: NOW - 5 * MINUTE,
      lastActivityAt: NOW - 5 * MINUTE,
    },
    {
      sessionKey: 'agent:forge:main',
      key: 'agent:forge:main',
      identityName: 'Forge',
      label: 'Forge',
      updatedAt: NOW - 10 * MINUTE,
      lastActivityAt: NOW - 10 * MINUTE,
    },
  ];
}

function failedTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 't-fail-1',
    title: 'Deploy nightly search index',
    status: 'todo',
    priority: 'high',
    assignee: 'forge',
    createdBy: 'operator',
    createdAt: NOW - 2 * HOUR,
    updatedAt: NOW - 10 * MINUTE,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    run: {
      status: 'error',
      startedAt: NOW - 25 * MINUTE,
      endedAt: NOW - 10 * MINUTE,
      error: 'ECONNREFUSED 127.0.0.1:9200',
      sessionKey: 'agent:forge:sub:fail1',
    },
    ...overrides,
  };
}

function failedCron(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'c-fail-1',
    name: 'Nightly backup',
    enabled: true,
    schedule: { kind: 'cron', expr: '0 3 * * *' },
    payload: { kind: 'agentTurn', message: 'Run backup' },
    lastStatus: 'error',
    lastError: 'AccessDenied',
    lastRun: new Date(NOW - 30 * MINUTE).toISOString(),
    ...overrides,
  };
}

function reviewTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 't-rev-1',
    title: 'Review API migration',
    status: 'review',
    priority: 'normal',
    assignee: 'linus',
    createdBy: 'operator',
    createdAt: NOW - 3 * HOUR,
    updatedAt: NOW - 20 * MINUTE,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    result: 'Migrated routes cleanly.',
    resultAt: NOW - 20 * MINUTE,
    run: {
      status: 'done',
      startedAt: NOW - 40 * MINUTE,
      endedAt: NOW - 20 * MINUTE,
      sessionKey: 'agent:linus:sub:rev1',
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  localStorage.clear();
  localStorage.setItem('nerve:attention:lastLook', String(NOW - 5 * MINUTE));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ok: true, keys: [], result: { entries: [] } }), { status: 200 })),
  );
  setSources();
  sessionMock.mockReturnValue({
    sessions: baseSessions(),
    sessionsLoading: false,
    agentStatus: {},
    busyState: {},
  });
  gatewayMock.mockReturnValue({
    connectionState: 'connected',
    rpc: vi.fn(async () => ({})),
    subscribe: vi.fn(() => () => {}),
  });
  questionsMock.mockReturnValue(null);
  laterMock.mockReturnValue({
    entries: new Map(),
    status: { state: 'live' as const },
    put: vi.fn(),
    bringBack: vi.fn(),
    reload: vi.fn(),
  });
  summariesMock.mockImplementation((args) => {
    const out: Record<string, unknown> = {};
    for (const key of args.sessionKeys) {
      out[key] = {
        status: 'ready',
        text: 'Checked workspace state.',
        updatedAt: NOW - 10 * MINUTE,
        lastSpeaker: 'agent',
        lastAt: NOW - 10 * MINUTE,
        judged: true,
      };
    }
    return out;
  });
  approvalsMock.mockReturnValue({
    approvals: [],
    status: { state: 'live' as const, checkedAt: NOW },
    reload: vi.fn(),
    forget: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  act(() => setAttentionSegment('now'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const run = (key: string, label: string, minutes: number): Session => ({
  sessionKey: key, key, parentSessionKey: 'agent:linus:main', spawnedBy: 'agent:linus:main', label, state: 'running', busy: true,
  updatedAt: NOW - minutes * MINUTE, lastActivityAt: NOW - 10_000,
});
const show = (compact = false, onOpen = vi.fn()) => ({ onOpen, ...render(<AttentionView active compact={compact} kanbanEnabled onOpen={onOpen} />) });
const comesBefore = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('the phone board', () => {
  it('is one scroll in the order of the work, with the box at its foot, and the counts in the top bar', () => {
    sessionMock.mockReturnValue({
      sessions: [...baseSessions(), run('agent:linus:sub:work1', 'Run tests', 2), run('agent:linus:sub:work2', 'Build bundle', 3)],
      sessionsLoading: false, agentStatus: {}, busyState: { 'agent:linus:sub:work1': true, 'agent:linus:sub:work2': true },
    });
    setSources({ tasks: [failedTask(), reviewTask(), reviewTask({ id: 't-done-1', status: 'done', title: 'Shipped audit fix', updatedAt: NOW - 10 * MINUTE })] });
    show(true);

    expect(countsInTopBar()).toBe('1 failing · 1 waiting on you · 2 working');
    expect(titlesInOrder()).toEqual(['Review API migration', 'Deploy nightly search index']);
    const inOrder = [
      lead()!, rowOf('Deploy nightly search index'), screen.getByTestId('attention-slots'), screen.getByTestId('desk-done'), screen.getByTestId('attention-ask-dock'),
    ];
    for (let i = 1; i < inOrder.length; i += 1) expect(comesBefore(inOrder[i - 1], inOrder[i])).toBe(true);
    // Nobody waits for a sentence here, and crons have no place on it
    expect(screen.queryByRole('region', { name: 'Up next' })).toBeNull();
    expect(screen.queryByTestId('attention-brief-toggle')).toBeNull();
  });

  it('shows every board there is when storage cannot be read', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    setSources({ tasks: [reviewTask()] });
    show(true);
    expect(lead()).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Done today' })).toBeInTheDocument();
    getItem.mockRestore();
  });

  it('goes to what is done when the palette asks for the day', () => {
    const scrolled = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    try {
      setSources({ tasks: [reviewTask({ status: 'done' })] });
      show(true);
      expect(scrolled).not.toHaveBeenCalled();
      act(() => jumpAttention('today'));
      act(() => { vi.advanceTimersByTime(50); });
      expect(scrolled.mock.contexts.at(-1)).toBe(document.getElementById('attention-completed'));
    } finally {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('folds what a decision rests on while more waits, and never a command', () => {
    setSources({ tasks: [reviewTask(), reviewTask({ id: 't-rev-2', title: 'Second review', resultAt: NOW - 10 * MINUTE })] });
    const { unmount } = show(true);
    expect(within(lead()!).getByTestId('attention-lead-line')).toHaveTextContent('Migrated routes cleanly.');
    fireEvent.click(within(lead()!).getByRole('button', { name: 'Details' }));
    expect(within(lead()!).getByRole('button', { name: 'Hide details' })).toHaveAttribute('aria-expanded', 'true');
    unmount();
    setSources({ tasks: [reviewTask()] });
    show(true);
    expect(within(lead()!).queryByRole('button', { name: 'Details' })).toBeNull();
  });
});

describe('the desktop board', () => {
  it('opens the chats of the day when the palette asks for it', () => {
    setSources({ tasks: [reviewTask({ status: 'done' })] });
    show();
    expect(screen.queryAllByTestId('today-chat')).toHaveLength(0);
    act(() => jumpAttention('today'));
    act(() => { vi.advanceTimersByTime(50); });
    expect(screen.getAllByTestId('today-chat').length).toBeGreaterThan(0);
  });

  it('says nothing about when it was read or how it is ranked while all is well', () => {
    setSources({ tasks: [reviewTask(), failedTask()] });
    const { container } = show();
    expect(container.textContent).not.toMatch(/Checked (?:tasks|proposals|crons|chats)|Ranked/);
    expect(container.querySelector('[title*="Ranked"]')).toBeNull();
    expect(screen.queryByTestId('attention-source-line')).toBeNull();
  });
});

describe('a failure with nothing else waiting is large', () => {
  it.each([[false], [true]])('with its one blue button, and Mark seen beside it (phone: %s)', async (compact) => {
    setSources({ tasks: [failedTask()] });
    show(compact);
    expect(screen.queryByTestId('attention-clear')).toBeNull();
    expect(titlesInOrder()).toEqual(['Deploy nightly search index']);
    expect(mainButtons()).toEqual([within(lead()!).getByRole('button', { name: 'Retry' })]);
    fireEvent.click(within(lead()!).getByRole('button', { name: 'Mark Deploy nightly search index seen' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
    expect(screen.getByRole('button', { name: 'Failed and seen, 1' })).toBeInTheDocument();
  });

  it('the others are rows under it, with one word to mark all of them', () => {
    setSources({
      tasks: [
        failedTask({ id: 'f1', title: 'Deploy nightly search index', updatedAt: NOW - 20 * MINUTE }),
        failedTask({ id: 'f2', title: 'Sync analytics warehouse', updatedAt: NOW - 10 * MINUTE }),
      ],
    });
    show(true);
    expect(titlesInOrder()).toEqual(['Deploy nightly search index', 'Sync analytics warehouse']);
    expect(screen.getByRole('button', { name: 'Mark both failures as seen' })).toBeInTheDocument();
  });

  it('a cron can be run now', () => {
    setSources({ crons: [failedCron()] });
    show();
    expect(titlesInOrder()).toEqual(['Nightly backup']);
    expect(mainButtons()).toEqual([within(lead()!).getByRole('button', { name: 'Run now' })]);
  });

  it('a chat that cannot be tried again is opened, by the button and by its key', () => {
    sessionMock.mockReturnValue({
      sessions: [...baseSessions(), {
        sessionKey: 'agent:forge:sub:crashed', key: 'agent:forge:sub:crashed', parentSessionKey: 'agent:forge:main', spawnedBy: 'agent:forge:main',
        label: 'Build index shard', state: 'error', updatedAt: NOW - 5 * MINUTE, lastActivityAt: NOW - 5 * MINUTE,
      }],
      sessionsLoading: false,
      agentStatus: { 'agent:forge:sub:crashed': { status: 'ERROR', error: 'OOM killed', since: NOW - 5 * MINUTE } },
      busyState: {},
    });
    setSources();
    const { onOpen } = show();
    expect(mainButtons()).toEqual([within(lead()!).getByRole('button', { name: /^Open/ })]);
    lead()!.focus();
    fireEvent.keyDown(lead()!, { key: 'a' });
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: 'agent:forge:sub:crashed' });
  });

  it('takes the large place once the question before it was answered from here', async () => {
    gatewayMock.mockReturnValue({
      connectionState: 'connected',
      rpc: vi.fn(async (method: string, params?: Record<string, unknown>) => (method === 'chat.send' ? { runId: params?.idempotencyKey ?? 'run-1', status: 'started' } : {})),
      subscribe: vi.fn(() => () => {}),
    } as never);
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, {
      status: 'ready', text: 'Drafted the release notes.', lastSpeaker: 'agent', lastAt: NOW - 5 * MINUTE, judged: true,
      ...(key === 'agent:linus:main' ? { ask: 'Should I ship the release notes?' } : {}),
    }])));
    setSources({ tasks: [failedTask()] });
    show(true);
    expect(lead()).toHaveTextContent('Should I ship the release notes?');
    const field = within(lead()!).getByRole('textbox', { name: 'Reply to Linus' });
    fireEvent.change(field, { target: { value: 'Yes, ship them.' } });
    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter' });
      await Promise.resolve();
    });
    expect(lead()).toHaveTextContent('Deploy nightly search index');
    // The question stays for its answer, as a row that waits no longer
    expect(rowOf('Linus')).toHaveTextContent('Should I ship the release notes?');
    expect(rowOf('Linus').querySelector('.agent-key')).toHaveAttribute('data-state', 'off');
  });
});

describe('what was set aside', () => {
  it('is not counted as waiting, and stands folded with its count', () => {
    laterMock.mockReturnValue({
      entries: new Map([['tasks:t-later-1:review', { key: 'tasks:t-later-1:review', wake: 'time', until: NOW + HOUR, parkedAt: NOW - 5 * MINUTE }]]),
      status: { state: 'live' as const }, put: vi.fn(), bringBack: vi.fn(), reload: vi.fn(),
    } as never);
    setSources({ tasks: [reviewTask({ id: 't-later-1', title: 'Parked review' }), reviewTask({ id: 't-active-1', title: 'Active review' })] });
    show(true);
    expect(countsInTopBar()).toBe('1 waiting on you');
    expect(titlesInOrder()).toEqual(['Active review']);
    expect(screen.getByRole('button', { name: 'Later, 1' })).toBeInTheDocument();
  });
});
