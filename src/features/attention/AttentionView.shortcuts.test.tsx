/**
 * Regression tests for Desk keyboard shortcuts (D-50 / UX-07a, UX-12, UX-13)
 * and prefers-reduced-motion scrolling (D-51 / UX-07b, UX-37).
 */
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import {
  EMPTY_QUESTIONS_STATE,
  toggleOption,
  updateDraft,
  type QuestionPrompt,
  type QuestionsState,
} from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import type { Session } from '@/types';
import { AttentionView } from './AttentionView';
import { buildBoard } from './buildBoard';
import { startOfLocalDay } from './today/buildDay';
import { TodayView } from './today/TodayView';
import type { SourceStatus } from './types';
import { createInlineReplies } from './useInlineReplies';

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
vi.mock('./today/useDaySummary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./today/useDaySummary')>();
  return {
    ...actual,
    useDaySummary: () => daySummaryMock(),
  };
});
vi.mock('./useAttentionSources', () => ({ useAttentionSources: () => sourcesMock() }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => sessionMock() }));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gatewayMock() }));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useQuestionsContext: () => questionsMock(),
}));

function live(): SourceStatus {
  return { state: 'live', checkedAt: NOW };
}

function setSources(tasks: KanbanTask[] = []) {
  sourcesMock.mockReturnValue({
    tasks,
    proposals: [],
    crons: [],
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

function makePrompt(overrides: Partial<QuestionPrompt> = {}): QuestionPrompt {
  return {
    id: 'q1',
    agentId: 'linus',
    sessionKey: 'agent:linus:main',
    createdAtMs: NOW - 5 * MINUTE,
    expiresAtMs: NOW + 15 * MINUTE,
    status: 'pending',
    questions: [
      {
        questionId: 'opt1',
        header: 'Target',
        question: 'Which research option should I run?',
        options: [
          { label: 'Run all four', value: 'all', description: 'Fastest', recommended: true },
          { label: 'Run two only', value: 'two' },
        ],
      },
    ],
    ...overrides,
  };
}

function makeQuestionsApi(prompts: QuestionPrompt[]) {
  let state: QuestionsState = {
    ...EMPTY_QUESTIONS_STATE,
    prompts: Object.fromEntries(prompts.map((p) => [p.id, p])),
  };
  const toggleSpy = vi.fn((promptId: string, questionId: string, value: string) => {
    const prompt = state.prompts[promptId];
    const q = prompt?.questions.find((item) => item.questionId === questionId);
    if (!q) return;
    state = updateDraft(state, promptId, questionId, toggleOption(q, state.drafts[promptId]?.[questionId], value));
  });
  const setStepSpy = vi.fn((promptId: string, step: number) => {
    state = { ...state, steps: { ...state.steps, [promptId]: step } };
  });
  const api: QuestionsApi = {
    get state() {
      return state;
    },
    refresh: vi.fn(async () => {}),
    submit: vi.fn(async () => true),
    skip: vi.fn(async () => true),
    toggleOption: toggleSpy,
    setFreeText: vi.fn(),
    setStep: setStepSpy,
    dismissNotice: vi.fn(),
    routeComposerMessage: vi.fn(() => false),
  };
  return { api, toggleSpy, setStepSpy };
}

function mockReducedMotion(reduced: boolean) {
  const orig = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: reduced && query.includes('prefers-reduced-motion: reduce'),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
    onchange: null,
  }));
  return () => {
    window.matchMedia = orig;
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  localStorage.clear();
  localStorage.setItem('nerve:attention:lastLook', String(NOW - 5 * MINUTE));
  setSources([]);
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
  vi.restoreAllMocks();
});

describe('Desk keyboard shortcuts & reduced motion', () => {
  it('UX-07a (desktop): g t moves keyboard focus to the completed trail landmark', () => {
    setSources([
      reviewTask(),
      reviewTask({ id: 't-done', status: 'done', title: 'Finished work', updatedAt: NOW - 15 * MINUTE }),
    ]);
    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    fireEvent.keyDown(window, { key: 'g' });
    fireEvent.keyDown(window, { key: 's' });
    expect(document.activeElement?.id).toBe('attention-slots-title');

    fireEvent.keyDown(window, { key: 'g' });
    fireEvent.keyDown(window, { key: 't' });
    act(() => {
      vi.runOnlyPendingTimers();
    });

    const focusedId = document.activeElement?.id ?? '';
    expect(['attention-completed', 'today-done', 'today-done-title', 'today-earlier']).toContain(focusedId);
  });

  it('UX-07a (phone): g t moves keyboard focus to the completed trail landmark on compact layout', () => {
    setSources([
      reviewTask(),
      reviewTask({ id: 't-done', status: 'done', title: 'Finished work', updatedAt: NOW - 15 * MINUTE }),
    ]);
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    fireEvent.keyDown(window, { key: 'g' });
    fireEvent.keyDown(window, { key: 's' });
    expect(document.activeElement?.id).toBe('attention-slots-title');

    fireEvent.keyDown(window, { key: 'g' });
    fireEvent.keyDown(window, { key: 't' });
    act(() => {
      vi.runOnlyPendingTimers();
    });

    const focusedId = document.activeElement?.id ?? '';
    expect(['attention-completed', 'today-done', 'today-done-title', 'today-earlier']).toContain(focusedId);
  });

  it('UX-12 (phone): pressing ? opens ShortcutsPanel on compact layout and Escape / ? / Close dismiss it', () => {
    setSources([reviewTask()]);
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    expect(screen.queryByTestId('attention-shortcuts')).toBeNull();

    fireEvent.keyDown(window, { key: '?', shiftKey: true });
    expect(screen.getByTestId('attention-shortcuts')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('attention-shortcuts')).toBeNull();

    fireEvent.keyDown(window, { key: '?', shiftKey: true });
    expect(screen.getByTestId('attention-shortcuts')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: '?', shiftKey: true });
    expect(screen.queryByTestId('attention-shortcuts')).toBeNull();

    fireEvent.keyDown(window, { key: '?', shiftKey: true });
    const panel = screen.getByTestId('attention-shortcuts');
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('attention-shortcuts')).toBeNull();
  });

  it('UX-13 (desktop): pressing 1-9 from body selects lead ask_user option without double-toggle and respects focused card', () => {
    const secondPrompt = makePrompt({
      id: 'q2',
      agentId: 'forge',
      sessionKey: 'agent:forge:main',
      createdAtMs: NOW - 2 * MINUTE,
      questions: [
        {
          questionId: 'opt2',
          header: 'Deploy',
          question: 'Which environment?',
          options: [
            { label: 'Staging', value: 'staging' },
            { label: 'Production', value: 'prod' },
          ],
        },
      ],
    });
    const { api, toggleSpy } = makeQuestionsApi([makePrompt(), secondPrompt]);
    questionsMock.mockReturnValue(api);
    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: '1' });
    expect(toggleSpy).toHaveBeenCalledTimes(1);
    expect(toggleSpy).toHaveBeenLastCalledWith('q1', 'opt1', 'all');

    fireEvent.keyDown(document.body, { key: '2' });
    expect(toggleSpy).toHaveBeenCalledTimes(2);
    expect(toggleSpy).toHaveBeenLastCalledWith('q1', 'opt1', 'two');

    // Focusing inside the lead card and pressing 1 should still fire exactly once (no double-toggle)
    const cards = screen.getAllByTestId('attention-question-card');
    const leadHeading = cards[0].querySelector<HTMLElement>('[data-nav-head]')!;
    act(() => {
      leadHeading.focus();
    });
    fireEvent.keyDown(leadHeading, { key: '1' });
    expect(toggleSpy).toHaveBeenCalledTimes(3);
    expect(toggleSpy).toHaveBeenLastCalledWith('q1', 'opt1', 'all');

    // Focusing inside the second card and pressing 1 selects option 1 on the second card, not the lead
    const secondHeading = cards[1].querySelector<HTMLElement>('[data-nav-head]')!;
    act(() => {
      secondHeading.focus();
    });
    fireEvent.keyDown(secondHeading, { key: '1' });
    expect(toggleSpy).toHaveBeenCalledTimes(4);
    expect(toggleSpy).toHaveBeenLastCalledWith('q2', 'opt2', 'staging');
  });

  it('UX-13 (phone): pressing 1 from document body selects option 1 on lead ask_user card and skips collapsed cards', () => {
    const secondPrompt = makePrompt({
      id: 'q2',
      agentId: 'forge',
      sessionKey: 'agent:forge:main',
      createdAtMs: NOW - 2 * MINUTE,
      questions: [
        {
          questionId: 'opt2',
          header: 'Deploy',
          question: 'Which environment?',
          options: [{ label: 'Staging', value: 'staging' }],
        },
      ],
    });
    const { api, toggleSpy } = makeQuestionsApi([makePrompt(), secondPrompt]);
    questionsMock.mockReturnValue(api);
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: '1' });
    expect(toggleSpy).toHaveBeenCalledTimes(1);
    expect(toggleSpy).toHaveBeenCalledWith('q1', 'opt1', 'all');

    // Focusing the collapsed second question's Answer button does not fire 1-9
    const answerBtn = screen.getByRole('button', { name: 'Answer' });
    act(() => {
      answerBtn.focus();
    });
    fireEvent.keyDown(answerBtn, { key: '1' });
    expect(toggleSpy).toHaveBeenCalledTimes(1);
  });

  it('UX-13 (guards): ignores 1-9 while typing, inactive, with ShortcutsPanel open, or with a modal dialog open, then works from body', () => {
    const { api, toggleSpy } = makeQuestionsApi([makePrompt()]);
    questionsMock.mockReturnValue(api);
    const { rerender } = render(
      <div>
        <AttentionView active={false} compact={false} kanbanEnabled onOpen={vi.fn()} />
      </div>,
    );

    // Inactive Desk ignores 1-9
    fireEvent.keyDown(document.body, { key: '1' });
    expect(toggleSpy).not.toHaveBeenCalled();

    rerender(
      <div>
        <AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />
        <input data-testid="ext-input" type="text" />
        <select data-testid="ext-select">
          <option value="a">A</option>
        </select>
        <div data-testid="ext-editable" contentEditable suppressContentEditableWarning tabIndex={0}>
          Edit
        </div>
      </div>,
    );

    // AskBox textarea
    const askBox = screen.getByRole('textbox', { name: /Reply to|Ask/i });
    act(() => {
      askBox.focus();
    });
    fireEvent.keyDown(askBox, { key: '1' });
    expect(toggleSpy).not.toHaveBeenCalled();

    // Text input
    const input = screen.getByTestId('ext-input');
    act(() => {
      input.focus();
    });
    fireEvent.keyDown(input, { key: '1' });
    expect(toggleSpy).not.toHaveBeenCalled();

    // Select
    const select = screen.getByTestId('ext-select');
    act(() => {
      select.focus();
    });
    fireEvent.keyDown(select, { key: '1' });
    expect(toggleSpy).not.toHaveBeenCalled();

    // contentEditable
    const editable = screen.getByTestId('ext-editable');
    act(() => {
      editable.focus();
    });
    fireEvent.keyDown(editable, { key: '1' });
    expect(toggleSpy).not.toHaveBeenCalled();

    // ShortcutsPanel open
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur?.();
    });
    fireEvent.keyDown(window, { key: '?', shiftKey: true });
    expect(screen.getByTestId('attention-shortcuts')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: '1' });
    expect(toggleSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('attention-shortcuts')).toBeNull();

    // Modal dialog open while focus is on body
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    try {
      fireEvent.keyDown(document.body, { key: '1' });
      expect(toggleSpy).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }

    // Once overlays are closed and focus is on body, 1 selects option 1
    fireEvent.keyDown(document.body, { key: '1' });
    expect(toggleSpy).toHaveBeenCalledTimes(1);
    expect(toggleSpy).toHaveBeenCalledWith('q1', 'opt1', 'all');
  });

  it('UX-07b / UX-37: g n, g s, and g t avoid smooth scrolling under prefers-reduced-motion: reduce and keep smooth otherwise', () => {
    let restoreMatchMedia = mockReducedMotion(true);
    const scrollIntoViewSpy = vi.fn();
    const scrollToSpy = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoViewSpy });
    Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, value: scrollToSpy });

    try {
      setSources([
        reviewTask(),
        reviewTask({ id: 't-done', status: 'done', title: 'Finished work', updatedAt: NOW - 15 * MINUTE }),
      ]);
      render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

      fireEvent.keyDown(window, { key: 'g' });
      fireEvent.keyDown(window, { key: 'n' });
      expect(scrollToSpy).toHaveBeenCalled();
      expect((scrollToSpy.mock.calls.at(-1)?.[0] as ScrollToOptions | undefined)?.behavior).not.toBe('smooth');

      fireEvent.keyDown(window, { key: 'g' });
      fireEvent.keyDown(window, { key: 's' });
      expect(scrollIntoViewSpy).toHaveBeenCalled();
      expect((scrollIntoViewSpy.mock.calls.at(-1)?.[0] as ScrollIntoViewOptions | undefined)?.behavior).not.toBe('smooth');

      scrollIntoViewSpy.mockClear();
      fireEvent.keyDown(window, { key: 'g' });
      fireEvent.keyDown(window, { key: 't' });
      act(() => {
        vi.runOnlyPendingTimers();
      });
      expect(scrollIntoViewSpy).toHaveBeenCalled();
      expect((scrollIntoViewSpy.mock.calls.at(-1)?.[0] as ScrollIntoViewOptions | undefined)?.behavior).not.toBe('smooth');

      // Under normal motion, smooth scrolling is preserved
      restoreMatchMedia();
      restoreMatchMedia = mockReducedMotion(false);
      scrollToSpy.mockClear();
      scrollIntoViewSpy.mockClear();

      fireEvent.keyDown(window, { key: 'g' });
      fireEvent.keyDown(window, { key: 'n' });
      expect((scrollToSpy.mock.calls.at(-1)?.[0] as ScrollToOptions | undefined)?.behavior).toBe('smooth');

      fireEvent.keyDown(window, { key: 'g' });
      fireEvent.keyDown(window, { key: 's' });
      expect((scrollIntoViewSpy.mock.calls.at(-1)?.[0] as ScrollIntoViewOptions | undefined)?.behavior).toBe('smooth');
    } finally {
      restoreMatchMedia();
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
      Reflect.deleteProperty(Element.prototype, 'scrollTo');
    }
  });

  it('UX-37: Since you looked clause jump avoids smooth scrolling under prefers-reduced-motion: reduce', () => {
    const restoreMatchMedia = mockReducedMotion(true);
    const scrollIntoViewSpy = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoViewSpy });

    try {
      localStorage.setItem('nerve:attention:lastLook', String(NOW - 90 * MINUTE));
      setSources([reviewTask({ updatedAt: NOW - 10 * MINUTE })]);
      render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

      const sinceLine = screen.getByTestId('attention-since-line');
      const clauseButton = within(sinceLine).getAllByRole('button')[0];
      fireEvent.click(clauseButton);

      expect(scrollIntoViewSpy).toHaveBeenCalled();
      expect((scrollIntoViewSpy.mock.calls.at(-1)?.[0] as ScrollIntoViewOptions | undefined)?.behavior).not.toBe('smooth');
    } finally {
      restoreMatchMedia();
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('UX-37: TodayView section jump avoids smooth scrolling under prefers-reduced-motion: reduce', () => {
    const restoreMatchMedia = mockReducedMotion(true);
    const scrollIntoViewSpy = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoViewSpy });

    function TodayHarness() {
      const [store] = useState(() =>
        createInlineReplies({
          rpc: vi.fn(async () => ({})),
          subscribe: vi.fn(() => () => {}),
        } as unknown as Parameters<typeof createInlineReplies>[0]),
      );
      const tasks = [
        reviewTask({
          id: 't-done',
          status: 'done',
          title: 'Shipped patch',
          updatedAt: NOW - 10 * MINUTE,
          completedAt: NOW - 10 * MINUTE,
        }),
      ];
      const sessions = baseSessions();
      const sources = { tasks: live(), crons: live(), sessions: live() };
      const agentNames = new Map([['linus', 'Linus'], ['forge', 'Forge']]);
      const board = buildBoard({
        tasks,
        proposals: [],
        crons: [],
        sessions,
        sources: { tasks: live(), proposals: live(), crons: live(), sessions: live(), approvals: live(), asks: live() },
        agentStatus: {},
        busyState: {},
        approvals: [],
        summaries: {},
        agentNames,
        lastLook: NOW - 5 * MINUTE,
        now: NOW,
        seen: new Set(),
      });
      return (
        <TodayView
          active
          compact={false}
          now={NOW}
          tasks={tasks}
          crons={[]}
          sources={sources}
          sessions={sessions}
          agentStatus={{}}
          busyState={{}}
          board={board}
          counts={{ failing: 0, waiting: 0 }}
          summaries={{}}
          cronRuns={{ runs: new Map(), status: live(), dayStart: startOfLocalDay(NOW) }}
          agentNames={agentNames}
          replies={{
            store,
            connected: true,
            connecting: false,
            nameOf: (key: string) => key,
          }}
          disconnectedSince={null}
          onOpen={vi.fn()}
          onRefresh={vi.fn()}
          refreshSignal={0}
        />
      );
    }

    try {
      render(<TodayHarness />);
      const doneFactButton = screen.getByRole('button', { name: /1 task done/i });
      fireEvent.click(doneFactButton);
      act(() => {
        vi.runOnlyPendingTimers();
      });

      expect(scrollIntoViewSpy).toHaveBeenCalled();
      expect((scrollIntoViewSpy.mock.calls.at(-1)?.[0] as ScrollIntoViewOptions | undefined)?.behavior).not.toBe('smooth');
    } finally {
      restoreMatchMedia();
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('blocks board shortcuts behind open modal overlays and allows only Escape or ? while shortcuts panel is open', () => {
    setSources([reviewTask({ id: 't-rev-1', title: 'Review API migration' })]);
    sessionMock.mockReturnValue({
      sessions: baseSessions(),
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
    });

    const { container } = render(
      <div>
        <AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />
        <div role="dialog" aria-modal="true" data-testid="blocking-modal">
          Modal content
        </div>
      </div>,
    );

    const lead = container.querySelector<HTMLElement>('[data-nav-key="tasks:t-rev-1:review"]');
    expect(lead).not.toBeNull();
    lead?.focus();

    // Mutating shortcut 'a' and '?' must be blocked while a modal dialog is open
    fireEvent.keyDown(lead!, { key: 'a' });
    expect(screen.queryByTestId('attention-receipt')).toBeNull();
    fireEvent.keyDown(document.body, { key: '?' });
    expect(screen.queryByTestId('attention-shortcuts')).toBeNull();

    // Remove external modal, open shortcuts panel via '?'
    screen.getByTestId('blocking-modal').remove();
    fireEvent.keyDown(document.body, { key: '?' });
    const shortcuts = screen.getByTestId('attention-shortcuts');
    expect(shortcuts).toBeInTheDocument();
    expect(shortcuts.parentElement).toHaveAttribute('data-owns-escape', '');

    // While shortcuts panel is open, mutating shortcuts must not fire
    fireEvent.keyDown(lead!, { key: 'a' });
    expect(screen.queryByTestId('attention-receipt')).toBeNull();

    // Outside pointerdown closes the shortcuts panel
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('attention-shortcuts')).toBeNull();

    // An explicitly non-modal alertdialog (e.g. IncomingCallSheet) must not block board shortcuts or Escape
    const callSheet = document.createElement('div');
    callSheet.setAttribute('role', 'alertdialog');
    callSheet.setAttribute('aria-modal', 'false');
    document.body.appendChild(callSheet);
    try {
      fireEvent.keyDown(document.body, { key: '?' });
      expect(screen.getByTestId('attention-shortcuts')).toBeInTheDocument();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByTestId('attention-shortcuts')).toBeNull();
    } finally {
      callSheet.remove();
    }
  });
});
