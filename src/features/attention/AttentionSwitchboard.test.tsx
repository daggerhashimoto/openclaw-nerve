import { act, fireEvent, render, screen, within } from '@testing-library/react';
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
import type { OpenTarget, SourceStatus } from './types';

const NOW = Date.UTC(2026, 10, 27, 14, 22);
const MINUTE = 60_000;
const HOUR = 3_600_000;

const sourcesMock = vi.fn();
const sessionMock = vi.fn(() => ({
  sessions: [] as Session[],
  sessionsLoading: false,
  agentStatus: {},
  busyState: {},
}));
const gatewayMock = vi.fn(() => ({ connectionState: 'connected' as string, rpc: vi.fn(async () => ({})) }));
const questionsMock = vi.fn<() => QuestionsApi | null>(() => null);
const daySummaryMock = vi.fn<() => { text: string; loading: boolean } | undefined>(() => undefined);

const NO_LATER = {
  entries: new Map(),
  status: { state: 'live' as const },
  put: vi.fn(),
  bringBack: vi.fn(),
  reload: vi.fn(),
};

vi.mock('./useLater', () => ({ useLater: () => NO_LATER }));
vi.mock('./useAttentionSummaries', () => ({ useAttentionSummaries: () => ({}) }));
vi.mock('./today/useDaySummary', () => ({ useDaySummary: () => daySummaryMock() }));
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

function reviewTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 't1',
    title: 'Review API migration',
    status: 'review',
    priority: 'normal',
    assignee: 'agent:forge',
    createdBy: 'operator',
    createdAt: NOW - 4 * HOUR,
    updatedAt: NOW - 40 * MINUTE,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    result: 'Migrated routes and ran integration suite.',
    resultAt: NOW - 40 * MINUTE,
    run: {
      sessionKey: 'agent:forge:subagent:mig',
      startedAt: NOW - HOUR,
      endedAt: NOW - 40 * MINUTE,
      status: 'done',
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
    expiresAtMs: NOW + 25 * MINUTE,
    status: 'pending',
    questions: [
      {
        questionId: 'arch',
        header: 'Architecture',
        question: 'Which attention layout should we ship?',
        options: [
          { label: 'Switchboard', description: 'Triage on left, live Working slots on right.', recommended: true },
          { label: 'Stations', description: 'One card per agent.' },
        ],
      },
    ],
    ...overrides,
  };
}

const FLEET: Session[] = [
  { key: 'agent:forge:main', identityName: 'Forge', updatedAt: NOW - HOUR } as Session,
  { key: 'agent:linus:main', identityName: 'Linus', updatedAt: NOW - HOUR } as Session,
  { key: 'agent:kim:main', identityName: 'Kim', updatedAt: NOW - HOUR } as Session,
];

function renderSwitchboard(compact = false) {
  const onOpen = vi.fn<(target: OpenTarget) => void>();
  const utils = render(<AttentionView active compact={compact} kanbanEnabled onOpen={onOpen} />);
  return { ...utils, onOpen };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} });
  gatewayMock.mockReturnValue({ connectionState: 'connected', rpc: vi.fn(async () => ({})) });
  questionsMock.mockReturnValue(null);
  daySummaryMock.mockReturnValue(undefined);
  setSources();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Attention Switchboard features', () => {
  it('renders inline ask_user prompts first in Needs you, claims the one warm button, and submits chosen options', () => {
    const prompt = makePrompt();
    let qState: QuestionsState = {
      ...EMPTY_QUESTIONS_STATE,
      prompts: { [prompt.id]: prompt },
    };
    const submit = vi.fn(async () => {});
    const skip = vi.fn(async () => {});
    const makeApi = (): QuestionsApi => ({
      state: qState,
      toggleOption: (promptId, questionId, value) => {
        const q = qState.prompts[promptId]?.questions.find((item) => item.questionId === questionId);
        if (!q) return;
        qState = updateDraft(qState, promptId, questionId, toggleOption(q, qState.drafts[promptId]?.[questionId], value));
      },
      setFreeText: vi.fn(),
      setStep: vi.fn(),
      submit,
      skip,
      routeComposerMessage: () => false,
      dismissNotice: vi.fn(),
      refresh: vi.fn(async () => {}),
    });
    questionsMock.mockImplementation(() => makeApi());
    setSources([reviewTask()]);

    const { rerender } = renderSwitchboard();

    // Headline counts both the inline ask_user prompt and the waiting review.
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('2 waiting on you');

    const card = screen.getByTestId('attention-question-card');
    expect(within(card).getByText('Linus')).toHaveClass('font-display');
    expect(within(card).getByText('Which attention layout should we ship?')).toBeInTheDocument();
    expect(within(card).getByText('Recommended')).toBeInTheDocument();

    // One Warm Control Rule: Submit on the #1 question card owns bg-primary; StartHerePlate yields to an outline row.
    expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();
    const submitBtn = within(card).getByRole('button', { name: /^Submit/ });
    expect(submitBtn.className).toContain('bg-primary');
    const allWarm = screen.getAllByRole('button').filter((btn) => btn.className.includes('bg-primary'));
    expect(allWarm).toEqual([submitBtn]);

    // Select option 1 ("Switchboard") and submit.
    fireEvent.click(within(card).getByRole('radio', { name: /Switchboard/ }));
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: /^Submit/ }));
    expect(submit).toHaveBeenCalledWith('q1');
  });

  it('auto-switches Working slots to a 2-up shard grid at 4+ concurrent slots and persists List | Grid density', () => {
    const subagents: Session[] = [1, 2, 3, 4].map(
      (n) =>
        ({
          key: `agent:forge:subagent:shard-${n}`,
          label: `Audit shard ${n}`,
          spawnedBy: 'agent:forge:main',
          startedAt: NOW - n * MINUTE,
          updatedAt: NOW - MINUTE,
        }) as Session,
    );
    const busy = Object.fromEntries(subagents.map((s) => [s.key, true]));
    sessionMock.mockReturnValue({
      sessions: [...FLEET, ...subagents],
      sessionsLoading: false,
      agentStatus: {},
      busyState: busy,
    });

    renderSwitchboard();

    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('4 working slots');
    const group = screen.getByTestId('slot-agent-group');
    expect(within(group).getAllByTestId('working-slot')).toHaveLength(4);
    const slotContainer = within(group).getAllByTestId('working-slot')[0].parentElement!;
    expect(slotContainer.className).toContain('sm:grid-cols-2');

    // Operator switches to Detailed slot list -> persists in localStorage and switches to 1-column list.
    const listBtn = screen.getByRole('button', { name: 'Detailed slot list' });
    fireEvent.click(listBtn);
    expect(localStorage.getItem('nerve:attention:slotDensity')).toBe('list');
    expect(within(screen.getByTestId('slot-agent-group')).getAllByTestId('working-slot')[0].parentElement!.className).toContain('divide-y');
  });

  it('Steer in Working slots selects that agent in AskBox and focuses the composer', () => {
    vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame'] });
    vi.setSystemTime(NOW);
    sessionMock.mockReturnValue({
      sessions: [
        ...FLEET,
        { key: 'agent:kim:subagent:sync', label: 'Sync webhooks', spawnedBy: 'agent:kim:main', updatedAt: NOW - MINUTE } as Session,
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:kim:subagent:sync': true },
    });

    renderSwitchboard();

    // Initially AskBox targets the first top-level agent (Forge).
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBeInTheDocument();
    expect(screen.getByTestId('attention-ask-target')).toBeInTheDocument();

    // Clicking Steer on Kim's active slot card switches AskBox to Kim and focuses the input.
    const kimGroup = screen.getByTestId('slot-agent-group');
    fireEvent.click(within(kimGroup).getByRole('button', { name: 'Steer' }));
    act(() => {
      vi.advanceTimersByTime(20);
    });

    const input = screen.getByRole('textbox', { name: 'Ask Kim' });
    expect(document.activeElement).toBe(input);
  });

  it('on a phone the box at the foot replies to the lead question: what is typed goes into its answer', () => {
    const route = vi.fn<(key: string, text: string) => boolean>(() => true);
    const prompt = makePrompt();
    questionsMock.mockReturnValue({
      state: { ...EMPTY_QUESTIONS_STATE, prompts: { [prompt.id]: prompt } },
      toggleOption: vi.fn(),
      setFreeText: vi.fn(),
      setStep: vi.fn(),
      submit: vi.fn(async () => {}),
      skip: vi.fn(async () => {}),
      routeComposerMessage: route,
      dismissNotice: vi.fn(),
      refresh: vi.fn(async () => {}),
    });
    renderSwitchboard(true);

    const box = screen.getByRole('textbox', { name: 'Reply to Linus' });
    expect(box).toHaveAttribute('placeholder', 'Reply to Linus...');
    fireEvent.change(box, { target: { value: 'Ship the Switchboard.' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(route).toHaveBeenCalledWith('agent:linus:main', 'Ship the Switchboard.');

    // With another agent picked, the box asks that agent as before.
    fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:forge:main' } });
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBeInTheDocument();
  });

  it('collapses and restores the Day Brief paragraph with Hide/Show day brief', () => {
    daySummaryMock.mockReturnValue({
      text: 'Forge finished two migrations while Linus is auditing shard 4.',
      loading: false,
    });

    renderSwitchboard();

    expect(screen.getByText('Forge finished two migrations while Linus is auditing shard 4.')).toBeInTheDocument();
    const toggle = screen.getByTestId('attention-brief-toggle');
    expect(toggle).toHaveTextContent('Hide day brief');

    fireEvent.click(toggle);
    expect(localStorage.getItem('nerve:attention:briefHidden')).toBe('1');
    expect(screen.queryByTestId('attention-day-slot')).toBeNull();
    expect(screen.getByTestId('attention-brief-toggle')).toHaveTextContent('Show day brief');

    fireEvent.click(screen.getByTestId('attention-brief-toggle'));
    expect(localStorage.getItem('nerve:attention:briefHidden')).toBeNull();
    expect(screen.getByTestId('attention-day-slot')).toBeInTheDocument();
  });
});
