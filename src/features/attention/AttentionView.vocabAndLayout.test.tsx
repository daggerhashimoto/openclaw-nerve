import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import type { CronJob } from '@/features/workspace/tabs/cronTypes';
import type { Session } from '@/types';
import { AttentionView } from './AttentionView';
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

function warmButtonsIn(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('button.send-btn, button[data-warm="true"]')];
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('D-34 (UX-08): unified Desk vocabulary across desktop, TopBar, and phone', () => {
  it('uses waiting on you, working, done, Working, Idle, and Done today on phone', () => {
    sessionMock.mockReturnValue({
      sessions: [
        ...baseSessions(),
        {
          sessionKey: 'agent:linus:sub:work1',
          key: 'agent:linus:sub:work1',
          parentSessionKey: 'agent:linus:main',
          spawnedBy: 'agent:linus:main',
          label: 'Run tests',
          state: 'running',
          busy: true,
          updatedAt: NOW - 2 * MINUTE,
          lastActivityAt: NOW - 10_000,
        },
        {
          sessionKey: 'agent:linus:sub:work2',
          key: 'agent:linus:sub:work2',
          parentSessionKey: 'agent:linus:main',
          spawnedBy: 'agent:linus:main',
          label: 'Build bundle',
          state: 'running',
          busy: true,
          updatedAt: NOW - 3 * MINUTE,
          lastActivityAt: NOW - 15_000,
        },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:linus:sub:work1': true, 'agent:linus:sub:work2': true },
    });
    setSources({
      tasks: [
        failedTask(),
        reviewTask(),
        reviewTask({ id: 't-done-1', status: 'done', title: 'Shipped audit fix', updatedAt: NOW - 10 * MINUTE }),
      ],
    });

    const { unmount } = render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    const headline = screen.getByTestId('attention-headline');
    expect(headline).toHaveAccessibleName('1 failing · 1 waiting on you · 2 working · 1 done');
    expect(headline.textContent).not.toMatch(/need(s)? you|in motion|landed/i);

    expect(screen.getByRole('heading', { level: 2, name: /^Working\s*\d*$/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: /^Idle/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: /^Done today/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /In motion|Free now|Landed today/i })).toBeNull();
    unmount();

    // Singular working slot
    sessionMock.mockReturnValue({
      sessions: [
        ...baseSessions(),
        {
          sessionKey: 'agent:linus:sub:work1',
          key: 'agent:linus:sub:work1',
          parentSessionKey: 'agent:linus:main',
          spawnedBy: 'agent:linus:main',
          label: 'Run tests',
          state: 'running',
          busy: true,
          updatedAt: NOW - 2 * MINUTE,
          lastActivityAt: NOW - 10_000,
        },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:linus:sub:work1': true },
    });
    setSources({ tasks: [reviewTask()] });
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-headline')).toHaveAccessibleName('1 waiting on you · 1 working');
  });

  it('reconciles DESIGN.md phone paragraph to the single unified Desk vocabulary', () => {
    const designMd = fs.readFileSync(path.resolve(process.cwd(), 'DESIGN.md'), 'utf8');
    const phoneLine = designMd.split('\n').find((line) => line.startsWith('- **On phones')) ?? '';
    expect(phoneLine).not.toBe('');
    expect(phoneLine).toContain('waiting on you');
    expect(phoneLine).toContain('`Working` with its count');
    expect(phoneLine).toContain('Also needs you');
    expect(phoneLine).toContain('Done today');
    expect(phoneLine).not.toMatch(/in motion|Free now|Landed today|need you|working slot|Also waiting/i);
  });
});

describe('D-13 (UX-10, UX-14): failing-only Desk promotes lead failure to StartHerePlate', () => {
  it('on phone with 1 active failure and 0 decisions, promotes lead failure to StartHerePlate and never shows No questions waiting', () => {
    setSources({ tasks: [failedTask()] });
    const { container } = render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    expect(screen.queryByTestId('attention-clear')).toBeNull();
    expect(container.textContent).not.toContain('No questions waiting.');

    const lead = screen.getByTestId('attention-lead');
    expect(within(lead).getByRole('heading', { level: 3 })).toHaveTextContent('Deploy nightly search index');
    const retryBtn = within(lead).getByRole('button', { name: 'Retry' });
    expect(retryBtn.className).toContain('send-btn');
    expect(warmButtonsIn(container)).toEqual([retryBtn]);

    // AskBox stays docked at the bottom (not warm)
    const ask = screen.getByRole('region', { name: 'Ask the agent' });
    expect(within(ask).getByRole('button', { name: 'Send' })).not.toHaveAttribute('data-warm', 'true');

    // Mark seen remains directly reachable on the promoted lead failure
    fireEvent.click(within(lead).getByRole('button', { name: 'Mark Deploy nightly search index seen' }));
    expect(screen.getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();
  });

  it('on phone with 2 failures and 0 decisions, puts lead failure on StartHerePlate and remaining failure under Failing below', () => {
    setSources({
      tasks: [
        failedTask({ id: 'f1', title: 'Deploy nightly search index', updatedAt: NOW - 20 * MINUTE }),
        failedTask({ id: 'f2', title: 'Sync analytics warehouse', updatedAt: NOW - 10 * MINUTE }),
      ],
    });
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    expect(screen.queryByTestId('attention-clear')).toBeNull();
    const lead = screen.getByTestId('attention-lead');
    expect(within(lead).getByRole('heading', { level: 3 })).toHaveTextContent('Deploy nightly search index');
    expect(screen.getByRole('heading', { level: 2, name: /^Failing/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark all seen' })).toBeInTheDocument();
    expect(screen.getByText('Sync analytics warehouse')).toBeInTheDocument();
  });

  it('on desktop with 1 task failure and 0 decisions, promotes lead failure to StartHerePlate with exactly 1 warm control', () => {
    setSources({ tasks: [failedTask()] });
    const { container } = render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    const plate = screen.getByRole('region', { name: 'Start here' });
    expect(within(plate).getByRole('heading', { level: 3 })).toHaveTextContent('Deploy nightly search index');
    const retryBtn = within(plate).getByRole('button', { name: 'Retry' });
    expect(retryBtn.className).toContain('send-btn');
    expect(warmButtonsIn(container)).toEqual([retryBtn]);
  });

  it('on desktop with 1 cron failure and 0 decisions, promotes lead failure with warm Run now', () => {
    setSources({ crons: [failedCron()] });
    const { container } = render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    const plate = screen.getByRole('region', { name: 'Start here' });
    expect(within(plate).getByRole('heading', { level: 3 })).toHaveTextContent('Nightly backup');
    const runNowBtn = within(plate).getByRole('button', { name: 'Run now' });
    expect(runNowBtn.className).toContain('send-btn');
    expect(warmButtonsIn(container)).toEqual([runNowBtn]);
  });

  it('on desktop with a session failure (no retry) and 0 decisions, promotes lead failure with warm Open', () => {
    sessionMock.mockReturnValue({
      sessions: [
        ...baseSessions(),
        {
          sessionKey: 'agent:forge:sub:crashed',
          key: 'agent:forge:sub:crashed',
          parentSessionKey: 'agent:forge:main',
          spawnedBy: 'agent:forge:main',
          label: 'Build index shard',
          state: 'error',
          updatedAt: NOW - 5 * MINUTE,
          lastActivityAt: NOW - 5 * MINUTE,
        },
      ],
      sessionsLoading: false,
      agentStatus: { 'agent:forge:sub:crashed': { status: 'ERROR', error: 'OOM killed', since: NOW - 5 * MINUTE } },
      busyState: {},
    });
    setSources();
    const onOpen = vi.fn();
    const { container } = render(<AttentionView active compact={false} kanbanEnabled onOpen={onOpen} />);

    const plate = screen.getByRole('region', { name: 'Start here' });
    const openBtn = within(plate).getByRole('button', { name: /^Open/ });
    expect(openBtn.className).toContain('send-btn');
    expect(warmButtonsIn(container)).toEqual([openBtn]);

    plate.focus();
    fireEvent.keyDown(plate, { key: 'a' });
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: 'agent:forge:sub:crashed' });
  });

  it('on phone, labels a remaining answered chat row "Answered" (not "Failing") when a sole failure holds StartHerePlate', async () => {
    const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) =>
      method === 'chat.send' ? { runId: params?.idempotencyKey ?? 'run-1', status: 'started' } : {},
    );
    gatewayMock.mockReturnValue({
      connectionState: 'connected',
      rpc,
      subscribe: vi.fn(() => () => {}),
    });
    summariesMock.mockImplementation((args) => {
      const out: Record<string, unknown> = {};
      for (const key of args.sessionKeys) {
        if (key === 'agent:linus:main') {
          out[key] = {
            status: 'ready',
            text: 'Drafted the release notes.',
            updatedAt: NOW - 5 * MINUTE,
            lastSpeaker: 'agent',
            lastAt: NOW - 5 * MINUTE,
            judged: true,
            ask: 'Should I ship the release notes?',
          };
        } else {
          out[key] = {
            status: 'ready',
            text: 'Checked workspace state.',
            updatedAt: NOW - 10 * MINUTE,
            lastSpeaker: 'agent',
            lastAt: NOW - 10 * MINUTE,
            judged: true,
          };
        }
      }
      return out;
    });
    setSources({ tasks: [failedTask()] });

    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    // Lead starts on the chat question; answer it so it becomes an answered row and the sole failure takes StartHerePlate.
    const initialLead = screen.getByTestId('attention-lead');
    expect(initialLead).toHaveTextContent('Should I ship the release notes?');
    fireEvent.click(within(initialLead).getByRole('button', { name: 'Reply' }));
    const field = within(initialLead).getByRole('textbox', { name: 'Reply to Linus' });
    fireEvent.change(field, { target: { value: 'Yes, ship them.' } });
    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter' });
      await Promise.resolve();
    });

    const lead = screen.getByTestId('attention-lead');
    expect(lead).toHaveTextContent('Deploy nightly search index');
    expect(screen.getByRole('heading', { level: 2, name: 'Answered' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2, name: /^Failing/ })).toBeNull();
  });
});

describe('D-33 (UX-17b): phone headline appends quiet · n later', () => {
  it('appends quiet · n later when items are parked alongside active work or done items', () => {
    const parkedReview = reviewTask({ id: 't-later-1', title: 'Parked review' });
    const activeReview = reviewTask({ id: 't-active-1', title: 'Active review' });
    const doneTask = reviewTask({ id: 't-done-1', status: 'done', title: 'Finished task', updatedAt: NOW - 5 * MINUTE });
    setSources({ tasks: [parkedReview, activeReview, doneTask] });
    laterMock.mockReturnValue({
      entries: new Map([
        ['tasks:t-later-1:review', { key: 'tasks:t-later-1:review', wake: 'time', until: NOW + HOUR, parkedAt: NOW - 5 * MINUTE }],
      ]),
      status: { state: 'live' as const },
      put: vi.fn(),
      bringBack: vi.fn(),
      reload: vi.fn(),
    });

    const { unmount } = render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-headline')).toHaveAccessibleName('1 waiting on you · 1 done · 1 later');
    unmount();

    // All clear except 1 done and 1 parked
    setSources({ tasks: [parkedReview, doneTask] });
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-headline')).toHaveAccessibleName('1 done · 1 later');
  });
});

describe('D-36 (UX-42): Default Chrome Rule on healthy Desk', () => {
  it('shows no Checked ... at HH:MM line and no Ranked: title on healthy desktop or phone', () => {
    setSources();

    const { container: deskContainer, unmount } = render(
      <AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />,
    );
    expect(deskContainer.textContent).not.toMatch(/Checked\s+.*at\s+\d{2}:\d{2}/);
    expect(deskContainer.querySelector('[title*="Ranked"]')).toBeNull();
    unmount();

    const { container: phoneContainer, unmount: unmountPhone } = render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    expect(phoneContainer.textContent).not.toMatch(/Checked\s+.*at\s+\d{2}:\d{2}/);
    expect(phoneContainer.querySelector('[title*="Ranked"]')).toBeNull();
    unmountPhone();

    setSources({ tasks: [reviewTask(), failedTask()] });
    const { container: busyContainer } = render(
      <AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />,
    );
    expect(busyContainer.querySelector('[title*="Ranked"]')).toBeNull();
  });
});
