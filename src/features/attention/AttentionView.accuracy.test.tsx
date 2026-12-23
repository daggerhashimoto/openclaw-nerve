/**
 * Count accuracy and Since-line regression tests for AttentionView (F10, F11, F12b, F12c, F17, F24).
 */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import { EMPTY_QUESTIONS_STATE, type QuestionPrompt } from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import type { Session } from '@/types';
import { AttentionView } from './AttentionView';
import { publishBackgroundFleet, resetBoardFleet, useBoardFleet } from './boardFleet';
import { AWAY_MS } from './sinceLine';
import type { SourceStatus } from './types';
import type { ThreadSummary } from './useAttentionSummaries';

const NOW = new Date(2026, 11, 7, 15, 0, 0).getTime();
const MINUTE = 60_000;
const HOUR = 3_600_000;

const LIVE: SourceStatus = { state: 'live', checkedAt: NOW };

const sourcesMock = vi.fn();
const sessionMock = vi.fn();
const gatewayMock = vi.fn();
const questionsMock = vi.fn<() => QuestionsApi | null>();
const summariesMock = vi.fn<(args: { active: boolean; sessionKeys: string[]; signal: string }) => Record<string, ThreadSummary>>();
const daySummaryMock = vi.fn<(args: { active: boolean; facts: unknown; signal: string }) => unknown>();
const laterMock = vi.fn();
const seenMock = vi.fn();
const approvalsMock = vi.fn();
const cronRunsMock = vi.fn();

vi.mock('./useAttentionSources', () => ({ useAttentionSources: () => sourcesMock() }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => sessionMock() }));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gatewayMock() }));
vi.mock('@/features/questions/QuestionsContext', () => ({ useQuestionsContext: () => questionsMock() }));
vi.mock('./useAttentionSummaries', () => ({
  useAttentionSummaries: (args: { active: boolean; sessionKeys: string[]; signal: string }) => summariesMock(args),
}));
vi.mock('./today/useDaySummary', () => ({
  useDaySummary: (args: { active: boolean; facts: unknown; signal: string }) => daySummaryMock(args),
}));
vi.mock('./useLater', () => ({ useLater: () => laterMock() }));
vi.mock('./useSeen', () => ({ useSeen: () => seenMock() }));
vi.mock('./execApprovals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execApprovals')>();
  return { ...actual, useExecApprovals: () => approvalsMock() };
});
vi.mock('@/features/workspace/hooks/useCronRuns', () => ({ useCronRuns: () => cronRunsMock() }));

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 't1',
    title: 'Review API migration',
    status: 'review',
    priority: 'normal',
    assignee: 'agent:linus',
    createdBy: 'operator',
    createdAt: NOW - 4 * HOUR,
    updatedAt: NOW - 10 * MINUTE,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    result: 'Completed review item.',
    resultAt: NOW - 10 * MINUTE,
    ...overrides,
  };
}

function makePrompt(overrides: Partial<QuestionPrompt> = {}): QuestionPrompt {
  return {
    id: 'q1',
    agentId: 'kim',
    sessionKey: 'agent:kim:main',
    createdAtMs: NOW - 5 * MINUTE,
    expiresAtMs: NOW + 25 * MINUTE,
    status: 'pending',
    questions: [
      {
        questionId: 'deploy',
        header: 'Deploy',
        question: 'Should Kim deploy the production build now?',
        options: [
          { label: 'Deploy now', recommended: true },
          { label: 'Wait' },
        ],
      },
    ],
    ...overrides,
  };
}

function makeQuestionsApi(prompts: QuestionPrompt[]): QuestionsApi {
  return {
    state: {
      ...EMPTY_QUESTIONS_STATE,
      prompts: Object.fromEntries(prompts.map((p) => [p.id, p])),
    },
    toggleOption: vi.fn(),
    setFreeText: vi.fn(),
    setStep: vi.fn(),
    submit: vi.fn(async () => true),
    skip: vi.fn(async () => true),
    routeComposerMessage: vi.fn(() => false),
    dismissNotice: vi.fn(),
    refresh: vi.fn(async () => {}),
  };
}

function FleetProbe() {
  const fleet = useBoardFleet();
  return <div data-testid="fleet-probe">{fleet ? JSON.stringify(fleet) : 'null'}</div>;
}

describe('AttentionView count accuracy and Since-line regressions', () => {
  let seenSet: Set<string>;
  let markSeenSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.clear();
    localStorage.setItem('nerve:attention:introduced', '1');
    resetBoardFleet();

    seenSet = new Set<string>();
    markSeenSpy = vi.fn((keys: string[]) => {
      for (const k of keys) seenSet.add(k);
    });

    sourcesMock.mockReturnValue({
      tasks: [],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });
    sessionMock.mockReturnValue({
      sessions: [
        { key: 'agent:linus:main', identityName: 'Linus', updatedAt: NOW - HOUR } as Session,
        { key: 'agent:kim:main', identityName: 'Kim', updatedAt: NOW - HOUR } as Session,
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
      streamedTokens: {},
    });
    gatewayMock.mockReturnValue({
      connectionState: 'connected',
      rpc: vi.fn(async () => ({})),
      subscribe: vi.fn(() => () => {}),
    });
    questionsMock.mockReturnValue(null);
    summariesMock.mockReturnValue({
      'agent:linus:main': { status: 'empty' },
      'agent:kim:main': { status: 'empty' },
    });
    daySummaryMock.mockReturnValue({ status: 'ready', text: 'Quiet morning.', updatedAt: NOW });
    laterMock.mockReturnValue({
      entries: new Map(),
      status: LIVE,
      put: vi.fn(),
      bringBack: vi.fn(),
      reload: vi.fn(),
    });
    seenMock.mockImplementation(() => ({ seen: new Set(seenSet), mark: markSeenSpy }));
    approvalsMock.mockReturnValue({ approvals: [], status: LIVE, reload: vi.fn(), forget: vi.fn() });
    cronRunsMock.mockReturnValue({ runs: {}, status: LIVE, dayStatus: LIVE });
  });

  afterEach(() => {
    cleanup();
    resetBoardFleet();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows Since HH:MM when returning to mounted AttentionView after >= 30m in another view (F10)', () => {
    const { rerender } = render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    rerender(<AttentionView active={false} compact={false} kanbanEnabled onOpen={vi.fn()} />);

    act(() => {
      vi.advanceTimersByTime(45 * MINUTE);
    });
    sourcesMock.mockReturnValue({
      tasks: [makeTask({ id: 't-new', title: 'New PR review', updatedAt: NOW + 30 * MINUTE, resultAt: NOW + 30 * MINUTE })],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });

    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    expect(screen.queryByTestId('attention-since-line')).not.toBeNull();
  });

  it('keeps an open question, its chat and the counts while the line is down, and its controls wait', () => {
    const asked = makePrompt();
    sessionMock.mockReturnValue({ ...sessionMock(), sessions: [{ sessionKey: asked.sessionKey, status: 'running' }] });
    const view = () => <><AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} /><FleetProbe /></>;
    questionsMock.mockReturnValue(makeQuestionsApi([asked]));
    const { rerender } = render(view());
    const counts = screen.getByTestId('fleet-probe').textContent;
    expect(screen.getByText(asked.questions[0].question)).toBeInTheDocument();

    // The store lets go of the question, and still knows that it was asked
    gatewayMock.mockReturnValue({ ...gatewayMock(), connectionState: 'reconnecting' });
    questionsMock.mockReturnValue({ ...makeQuestionsApi([]), known: { [asked.id]: asked } });
    rerender(view());
    expect(screen.getByText(asked.questions[0].question)).toBeInTheDocument();
    expect(screen.getByTestId('fleet-probe').textContent).toBe(counts);
    expect(screen.getByRole('button', { name: /skip/i })).toBeDisabled();

    // The next list decides: here it was answered elsewhere
    gatewayMock.mockReturnValue({ ...gatewayMock(), connectionState: 'connected' });
    questionsMock.mockReturnValue(makeQuestionsApi([]));
    rerender(view());
    expect(screen.queryByText(asked.questions[0].question)).not.toBeInTheDocument();
  });

  it('leaves the last known counts alone when it is opened while the line is down', () => {
    publishBackgroundFleet({ total: 3, running: 3, waiting: 3, failed: 1 });
    gatewayMock.mockReturnValue({ ...gatewayMock(), connectionState: 'reconnecting' });
    const view = () => <><AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} /><FleetProbe /></>;
    const { rerender } = render(view());
    expect(JSON.parse(screen.getByTestId('fleet-probe').textContent!)).toEqual({ total: 3, running: 3, waiting: 3, failed: 1 });

    gatewayMock.mockReturnValue({ ...gatewayMock(), connectionState: 'connected' });
    rerender(view());
    expect(JSON.parse(screen.getByTestId('fleet-probe').textContent!).running).not.toBe(3);
  });

  it('names a failed cron history read without calling a whole Today partial', () => {
    const failed = { state: 'error', error: 'Health ping' };
    sourcesMock.mockReturnValue({
      tasks: [],
      proposals: [],
      crons: [{ id: 'one', name: 'Health ping', enabled: true, scheduleKind: 'every', payloadKind: 'agentTurn', lastRun: new Date(NOW - MINUTE).toISOString(), lastStatus: 'ok' }],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });
    const cronRuns = { runs: { one: [{ at: NOW - MINUTE, status: 'ok' }] }, status: failed, partialJobs: new Set(), missingJobs: false };
    cronRunsMock.mockReturnValue({ ...cronRuns, dayStatus: LIVE });
    const { container, rerender } = render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(container.textContent).toMatch(/Cron runs[^.]*Health ping/);
    expect(screen.getByTestId('today-crons-ok').textContent).not.toContain('partial');

    cronRunsMock.mockReturnValue({ ...cronRuns, dayStatus: failed });
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('today-crons-ok').textContent).toContain('partial');
  });

  it('prefers recorded inactiveAt over a slightly later stored lastLook timestamp at exact AWAY_MS boundary', () => {
    const { rerender } = render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    rerender(<AttentionView active={false} compact={false} kanbanEnabled onOpen={vi.fn()} />);
    // Simulate cleanup writing lastLook 5ms after inactiveAt was captured.
    localStorage.setItem('nerve:attention:lastLook', String(NOW + 5));

    act(() => {
      vi.advanceTimersByTime(AWAY_MS);
    });
    sourcesMock.mockReturnValue({
      tasks: [makeTask({ id: 't-exact-away', title: 'Boundary PR review', updatedAt: NOW + 10 * MINUTE, resultAt: NOW + 10 * MINUTE })],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });

    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    expect(screen.queryByTestId('attention-since-line')).not.toBeNull();
  });

  it('reports newly arrived ask_user prompts in Since HH:MM and jumps to their card (F11)', () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - AWAY_MS - 15 * MINUTE));

    sessionMock.mockReturnValue({
      sessions: [{ key: 'agent:kim:main', identityName: 'Kim', hasActiveRun: true, updatedAt: NOW - 5 * MINUTE } as Session],
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
      streamedTokens: {},
    });
    questionsMock.mockReturnValue(
      makeQuestionsApi([makePrompt({ id: 'q-away', agentId: 'kim', sessionKey: 'agent:kim:main', createdAtMs: NOW - 5 * MINUTE })]),
    );

    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    const sinceEl = screen.queryByTestId('attention-since-line');
    expect(sinceEl).not.toBeNull();
    expect(sinceEl?.textContent).toMatch(/Kim/i);

    fireEvent.click(screen.getByRole('button', { name: 'Kim asked a question' }));
    expect(screen.getByTestId('attention-question-card')).toHaveClass('attention-hit');
  });

  it('dismisses Since HH:MM and restores Day Brief on single-item Mark seen (F12b)', () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - AWAY_MS - 15 * MINUTE));
    sourcesMock.mockReturnValue({
      tasks: [
        makeTask({
          id: 't-fail',
          title: 'Build broke on main',
          status: 'todo',
          updatedAt: NOW - 5 * MINUTE,
          run: { sessionKey: 'agent:forge:sub:1', startedAt: NOW - 10 * MINUTE, endedAt: NOW - 5 * MINUTE, status: 'error', error: 'exit 1' },
        }),
      ],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });

    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-since-line')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Mark .* seen/i }));

    expect(screen.queryByTestId('attention-since-line')).toBeNull();
  });

  it('does not link held arrivals in Since HH:MM before they are shown on the board (F12c)', () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - AWAY_MS - 15 * MINUTE));
    const item1 = makeTask({ id: 't-1', title: 'First review', assignee: 'agent:linus', updatedAt: NOW - 10 * MINUTE, resultAt: NOW - 10 * MINUTE });
    sourcesMock.mockReturnValue({
      tasks: [item1],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });

    const { rerender } = render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-since-line')).toBeInTheDocument();

    const item2 = makeTask({ id: 't-2', title: 'Held Kim review', assignee: 'agent:kim', updatedAt: NOW - 1 * MINUTE, resultAt: NOW - 1 * MINUTE });
    sourcesMock.mockReturnValue({
      tasks: [item1, item2],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    expect(screen.getByTestId('attention-new-pill')).toHaveTextContent(/1 new/i);
    expect(screen.getByTestId('attention-since-line').textContent).not.toMatch(/Kim/i);
  });

  it('aligns Desktop header, Phone header, TopBar fleet, and Needs you count while arrivals are held (F17)', () => {
    const item1 = makeTask({ id: 't-1', title: 'Initial review', updatedAt: NOW - 10 * MINUTE, resultAt: NOW - 10 * MINUTE });
    sourcesMock.mockReturnValue({
      tasks: [item1],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });

    const { rerender } = render(
      <>
        <FleetProbe />
        <AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />
      </>,
    );
    expect(screen.getByTestId('attention-needs-you-count')).toHaveTextContent('1');

    const item2 = makeTask({ id: 't-2', title: 'Arrived review', updatedAt: NOW - MINUTE, resultAt: NOW - MINUTE });
    sourcesMock.mockReturnValue({
      tasks: [item1, item2],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });
    rerender(
      <>
        <FleetProbe />
        <AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />
      </>,
    );

    const headlineLabel = screen.getByTestId('attention-headline').getAttribute('aria-label') ?? '';
    const headerWaitingMatch = headlineLabel.match(/(\d+)\s+waiting on you/);
    const headerWaiting = headerWaitingMatch ? Number(headerWaitingMatch[1]) : 0;
    const needsYouCount = Number(screen.getByTestId('attention-needs-you-count').textContent?.trim());
    const publishedFleet = JSON.parse(screen.getByTestId('fleet-probe').textContent ?? 'null') as { waiting: number };

    expect(headerWaiting).toBe(needsYouCount);
    expect(publishedFleet.waiting).toBe(needsYouCount);

    fireEvent.click(screen.getByTestId('attention-new-pill'));
    expect(screen.getByTestId('attention-needs-you-count')).toHaveTextContent('2');
    expect(screen.getByTestId('attention-headline')).toHaveAttribute('aria-label', '2 waiting on you');
    expect(JSON.parse(screen.getByTestId('fleet-probe').textContent ?? 'null')).toMatchObject({ waiting: 2 });

    cleanup();
    sourcesMock.mockReturnValue({
      tasks: [item1],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });
    const phone = render(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-headline')).toHaveAttribute('aria-label', '1 waiting on you');
    sourcesMock.mockReturnValue({
      tasks: [item1, item2],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });
    phone.rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-new-pill')).toHaveTextContent(/1 new/i);
    expect(screen.getByTestId('attention-headline')).toHaveAttribute('aria-label', '1 waiting on you');
  });

  it('keeps "Nothing needs you" in the headline during the undo window of the sole waiting item (F24)', () => {
    const onlyReview = makeTask({
      id: 't-only',
      title: 'Final PR review',
      status: 'review',
      updatedAt: NOW - 10 * MINUTE,
      resultAt: NOW - 10 * MINUTE,
    });
    sourcesMock.mockReturnValue({
      tasks: [onlyReview],
      proposals: [],
      crons: [],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });

    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-headline').getAttribute('aria-label')).toBe('1 waiting on you');

    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));

    expect(screen.getByTestId('attention-receipt')).toBeInTheDocument();
    expect(screen.getByTestId('attention-headline')).toHaveAttribute('aria-label', 'Nothing needs you');
  });

  it('includes cronRuns.status.checkedAt in now so fresh receipts are not delayed behind TICK_MS', () => {
    const freshAt = NOW + 120_000;
    sourcesMock.mockReturnValue({
      tasks: [],
      proposals: [],
      crons: [{ id: 'c-fresh', name: 'Health ping', enabled: true, scheduleKind: 'every', payloadKind: 'agentTurn', lastRun: new Date(freshAt).toISOString(), lastStatus: 'ok' }],
      sources: { tasks: LIVE, proposals: LIVE, crons: LIVE },
      refresh: vi.fn(),
    });
    cronRunsMock.mockReturnValue({
      runs: { 'c-fresh': [{ at: freshAt, status: 'ok' }] },
      status: { state: 'live', checkedAt: freshAt },
      dayStatus: { state: 'live', checkedAt: freshAt },
      partialJobs: new Set(),
      missingJobs: false,
    });

    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('today-crons-ok')).toHaveTextContent(/1/i);
  });
});
