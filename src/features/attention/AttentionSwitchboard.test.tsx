import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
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
import { questionNavKey } from './itemCommands';
import { resetBoardFleet, useBoardFleet } from './boardFleet';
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
const summariesMock = vi.fn<(args: { sessionKeys: string[] }) => Record<string, unknown>>(() => ({}));
vi.mock('./useAttentionSummaries', () => ({ useAttentionSummaries: (args: { sessionKeys: string[] }) => summariesMock(args) }));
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

/** A questions API over the given prompts; options toggle for real, routing is a spy. */
function questionsWith(
  prompts: QuestionPrompt[],
  route = vi.fn<(key: string, text: string) => boolean>(() => true),
  steps: Record<string, number> = {},
) {
  let qState: QuestionsState = { ...EMPTY_QUESTIONS_STATE, prompts: Object.fromEntries(prompts.map((p) => [p.id, p])), steps };
  const toggle = vi.fn((promptId: string, questionId: string, value: string) => {
    const q = qState.prompts[promptId]?.questions.find((item) => item.questionId === questionId);
    if (!q) return;
    qState = updateDraft(qState, promptId, questionId, toggleOption(q, qState.drafts[promptId]?.[questionId], value));
  });
  const setStep = vi.fn();
  // A skip the gateway takes ends the question, as the real one does.
  const skip = vi.fn<(promptId: string) => Promise<boolean>>(async (promptId) => {
    const ended = qState.prompts[promptId];
    if (ended) qState = { ...qState, prompts: { ...qState.prompts, [promptId]: { ...ended, status: 'cancelled' } } };
    return true;
  });
  const api = (): QuestionsApi => ({
    state: qState,
    toggleOption: toggle,
    setFreeText: vi.fn(),
    setStep,
    submit: vi.fn(async () => true),
    skip,
    routeComposerMessage: route,
    dismissNotice: vi.fn(),
    refresh: vi.fn(async () => {}),
  });
  questionsMock.mockImplementation(api);
  return { route, toggle, setStep, skip };
}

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
  summariesMock.mockImplementation(() => ({}));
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
    const submit = vi.fn(async () => true);
    const skip = vi.fn(async () => true);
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

    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('4 working');
    const group = screen.getByTestId('slot-agent-group');
    expect(within(group).getAllByTestId('working-slot')).toHaveLength(4);
    // The panel is titled Working with what runs; the agent says how many it runs.
    expect(screen.getByRole('heading', { level: 2, name: 'Working' })).toBeInTheDocument();
    expect(screen.getByTestId('attention-slots-count')).toHaveTextContent(/^4$/);
    expect(group).toHaveTextContent('4 running');
    expect(group).not.toHaveTextContent(/slots?\b/);
    const slotContainer = within(group).getAllByTestId('working-slot')[0].parentElement!;
    expect(slotContainer.className).toContain('@[28rem]:grid-cols-2');

    // Operator switches to the detailed list -> persists in localStorage and switches to 1-column list.
    const listBtn = screen.getByRole('button', { name: 'Detailed list' });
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
    // Beside Steer, the agent's chat opens from "Open chat", in the words the rest of the UI uses.
    expect(within(kimGroup).getByRole('button', { name: "Open Kim's chat" })).toHaveTextContent(/^Open chat$/);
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
      submit: vi.fn(async () => true),
      skip: vi.fn(async () => true),
      routeComposerMessage: route,
      dismissNotice: vi.fn(),
      refresh: vi.fn(async () => {}),
    });
    renderSwitchboard(true);

    const box = screen.getByRole('textbox', { name: 'Reply to Linus' });
    expect(box).toHaveAttribute('placeholder', 'Reply to Linus...');
    fireEvent.change(box, { target: { value: 'Ship the Switchboard.' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(route).toHaveBeenCalledWith('agent:linus:main', 'Ship the Switchboard.', 'q1');

    // With another agent picked, the box asks that agent as before.
    fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:forge:main' } });
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBeInTheDocument();
  });

  it('a question parked in Later does not take the box: what is typed goes to its agent as new work', () => {
    const prompt = makePrompt();
    const { route } = questionsWith([prompt]);
    renderSwitchboard();

    // At the desk too, the box says when what is typed goes into a waiting question.
    fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:linus:main' } });
    expect(screen.getByRole('textbox', { name: 'Reply to Linus' })).toBeInTheDocument();
    cleanup();

    NO_LATER.entries.set(questionNavKey(prompt.id), { key: questionNavKey(prompt.id), wake: 'time', until: NOW + HOUR, parkedAt: NOW - MINUTE });
    const rpc = vi.fn(async () => ({ status: 'started' }));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: vi.fn(() => () => {}) } as never);
    try {
      renderSwitchboard();
      fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:linus:main' } });
      const box = screen.getByRole('textbox', { name: 'Ask Linus' });
      fireEvent.change(box, { target: { value: 'Draft the 1.7 notes.' } });
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(route).not.toHaveBeenCalled();
      expect(rpc).toHaveBeenCalledWith('chat.send', expect.objectContaining({ sessionKey: 'agent:linus:main', message: 'Draft the 1.7 notes.' }));
    } finally {
      NO_LATER.entries.clear();
    }
  });

  it('with an older question of the agent parked, the text goes to the question on the board', () => {
    const parked = makePrompt({ id: 'q0', createdAtMs: NOW - 20 * MINUTE });
    const { route } = questionsWith([parked, makePrompt()]);
    NO_LATER.entries.set(questionNavKey('q0'), { key: questionNavKey('q0'), wake: 'time', until: NOW + HOUR, parkedAt: NOW - MINUTE });
    try {
      renderSwitchboard(true);
      const box = screen.getByRole('textbox', { name: 'Reply to Linus' });
      fireEvent.change(box, { target: { value: 'Stations' } });
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(route).toHaveBeenCalledWith('agent:linus:main', 'Stations', 'q1');
    } finally {
      NO_LATER.entries.clear();
    }
  });

  it.each([false, true])('requires an explicit replacement when the selected agent disappears (compact %s)', (compact) => {
    const rpc = vi.fn(async () => ({ status: 'started' }));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: vi.fn(() => () => {}) } as never);
    const { rerender } = renderSwitchboard(compact);
    fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:linus:main' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask Linus' }), { target: { value: 'Private notes' } });
    sessionMock.mockReturnValue({ sessions: [FLEET[0]], sessionsLoading: false, agentStatus: {}, busyState: {} });
    rerender(<AttentionView active compact={compact} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByText(/Linus is unavailable/)).toBeInTheDocument();
    const original = screen.getByRole('textbox', { name: 'Ask Linus' });
    expect(original).toHaveValue('Private notes');
    fireEvent.keyDown(original, { key: 'Enter' });
    expect(rpc).not.toHaveBeenCalledWith('chat.send', expect.anything());
    const picker = screen.getByTestId('attention-ask-target');
    expect(picker).toHaveValue('');
    fireEvent.change(picker, { target: { value: 'agent:forge:main' } });
    const replacement = screen.getByRole('textbox', { name: 'Ask Forge' });
    expect(replacement).toHaveValue('Private notes');
    fireEvent.keyDown(replacement, { key: 'Enter' });
    expect(rpc).toHaveBeenCalledWith('chat.send', expect.objectContaining({ sessionKey: 'agent:forge:main', message: 'Private notes' }));
  });

  it('a draft keeps the agent it was written for when the lead question ends, and lets go once cleared', () => {
    const prompt = makePrompt();
    questionsWith([prompt]);
    const { rerender } = renderSwitchboard(true);

    const box = screen.getByRole('textbox', { name: 'Reply to Linus' });
    fireEvent.change(box, { target: { value: 'Use the left one' } });
    // Linus's question ends before the text is sent: the box still addresses Linus, with the text.
    questionsWith([]);
    rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByRole('textbox', { name: 'Ask Linus' })).toHaveValue('Use the left one');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Ask Linus' }), { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Use as a new message' })).toBeInTheDocument();
    expect(gatewayMock().rpc).not.toHaveBeenCalledWith('chat.send', expect.anything());

    // An empty box follows the board again.
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask Linus' }), { target: { value: '' } });
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBeInTheDocument();
  });

  it('what is typed in the all-clear card stays when a question arrives and the box moves to the foot', async () => {
    questionsWith([]);
    // Every chat has been read and holds no question, so the board can say all is clear.
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, { status: 'empty' }])));
    const { rerender } = renderSwitchboard(true);
    const clear = await screen.findByTestId('attention-clear');
    fireEvent.change(within(clear).getByRole('textbox', { name: 'Ask Forge' }), { target: { value: 'Plan the 1.8 release' } });

    questionsWith([makePrompt()]);
    rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.queryByTestId('attention-clear')).toBeNull();
    // Still Forge's: the text was written for Forge, though Linus's question now leads.
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toHaveValue('Plan the 1.8 release');
    expect(screen.getAllByRole('textbox', { name: /^(Ask|Reply to) / })).toHaveLength(1);
  });

  it('the all-clear card and its box stay put, focus and all, while the board is read again', async () => {
    questionsWith([]);
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, { status: 'empty' }])));
    const { rerender } = renderSwitchboard(true);
    const clear = await screen.findByTestId('attention-clear');
    const box = within(clear).getByRole('textbox', { name: 'Ask Forge' });
    box.focus();
    fireEvent.change(box, { target: { value: 'Plan the 1.8' } });
    const stays = () => {
      expect(screen.getByTestId('attention-clear')).toBe(clear);
      expect(within(clear).getByRole('textbox', { name: 'Ask Forge' })).toBe(box);
      expect(box).toHaveFocus();
      expect(screen.getAllByRole('textbox', { name: /^(Ask|Reply to) / })).toHaveLength(1);
    };

    // Forge's reply lands: its chat is summarized again, which can take a minute.
    sessionMock.mockReturnValue({
      sessions: FLEET.map((session) => (session.key === 'agent:forge:main' ? { ...session, updatedAt: NOW } : session)),
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
    });
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [
      key,
      key === 'agent:forge:main' ? { status: 'pending', text: 'Planned.', lastSpeaker: 'agent', lastAt: NOW } : { status: 'empty' },
    ])));
    rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
    stays();

    // Away to Chat and back: the sources are asked again and have not answered yet.
    rerender(<AttentionView active={false} compact kanbanEnabled onOpen={vi.fn()} />);
    rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByTestId('attention-clear')).toBe(clear);
    expect(box).toHaveValue('Plan the 1.8');
  });

  it('a question card does not pass its chat\'s summary, which tells the turn before it, as its context', () => {
    questionsWith([makePrompt()]);
    const before = 'The audit subagent finished and returned 40 typography facts.';
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [
      key,
      key === 'agent:linus:main'
        ? { status: 'ready', text: before, lastSpeaker: 'agent', lastAt: NOW - 30 * MINUTE, judged: true }
        : { status: 'empty' },
    ])));
    for (const compact of [false, true]) {
      renderSwitchboard(compact);
      const card = screen.getByTestId('attention-question-card');
      expect(within(card).getByText('Which attention layout should we ship?')).toBeInTheDocument();
      expect(within(card).queryByText(before)).toBeNull();
      cleanup();
    }
  });

  it('a question card offers no Later, which would outlast the question, on either layout or key', () => {
    questionsWith([makePrompt()]);
    for (const compact of [false, true]) {
      renderSwitchboard(compact);
      const card = screen.getByTestId('attention-question-card');
      expect(within(card).queryByRole('button', { name: /^Later/ })).toBeNull();
      expect(within(card).getByRole('button', { name: 'Skip' })).toBeInTheDocument();
      if (!compact) {
        fireEvent.keyDown(document.body, { key: 'j' });
        expect(card.contains(document.activeElement)).toBe(true);
        fireEvent.keyDown(document.activeElement!, { key: 'h' });
        expect(screen.queryByTestId('later-menu')).toBeNull();
        expect(screen.getByTestId('attention-question-card')).toBeInTheDocument();
      }
      cleanup();
    }
  });

  it('an agent waiting on its question counts as waiting only, not as working too', () => {
    questionsWith([makePrompt()]);
    // The ask_user call keeps Linus's run open while it waits.
    sessionMock.mockReturnValue({
      sessions: FLEET,
      sessionsLoading: false,
      agentStatus: { 'agent:linus:main': { status: 'THINKING', since: NOW - MINUTE, toolName: 'ask_user' } },
      busyState: { 'agent:linus:main': true },
    } as never);
    renderSwitchboard();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 waiting on you');
    expect(screen.getByTestId('attention-slots-count')).toHaveTextContent(/^0$/);
    // Not free either: the idle roster offers work to the other two only.
    expect(screen.getByTestId('slot-idle-roster')).not.toHaveTextContent('Linus');
  });

  it('a lone agent waiting on its question is not taken for a fleet with no chat yet', () => {
    questionsWith([makePrompt()]);
    sessionMock.mockReturnValue({
      sessions: FLEET.filter((session) => session.key === 'agent:linus:main'),
      sessionsLoading: false,
      agentStatus: { 'agent:linus:main': { status: 'THINKING', since: NOW - MINUTE, toolName: 'ask_user' } },
      busyState: { 'agent:linus:main': true },
    } as never);
    for (const compact of [false, true]) {
      renderSwitchboard(compact);
      expect(screen.getByTestId('attention-question-card')).toBeInTheDocument();
      expect(screen.queryByText('Your agent is ready. Ask it something to start.')).toBeNull();
      cleanup();
    }
  });

  it.each([false, true])('distinguishes a failed session list from an empty gateway and lets the operator retry (compact %s)', (compact) => {
    const refreshSessions = vi.fn();
    sessionMock.mockReturnValue({
      ...sessionMock(), sessions: [], sessionsReady: false, sessionsError: 'Can’t load agents', refreshSessions,
    } as never);
    const { rerender } = renderSwitchboard(compact);
    expect(screen.getAllByText(/Can’t load agents/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('attention-clear')).not.toBeInTheDocument();
    expect(screen.queryByText('Your agent is ready. Ask it something to start.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refreshSessions).toHaveBeenCalledTimes(1);
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} });
    rerender(<AttentionView active compact={compact} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.queryByText(/Can’t load agents/)).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBeInTheDocument();
    sessionMock.mockReturnValue({ ...sessionMock(), sessionsError: 'Can’t load agents', sessionsUpdatedAt: NOW - MINUTE } as never);
    rerender(<AttentionView active compact={compact} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByText(/Showing the list from/)).toHaveTextContent(new Date(NOW - MINUTE).toLocaleString());
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBeInTheDocument();
  });

  it('on a new gateway with no chat yet, the box reaches the default agent and the slots say so', () => {
    sessionMock.mockReturnValue({ sessions: [], sessionsLoading: false, agentStatus: {}, busyState: {} });
    const rpc = vi.fn(async () => ({ status: 'started' }));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: vi.fn(() => () => {}) } as never);
    for (const compact of [false, true]) {
      renderSwitchboard(compact);
      expect(screen.getByText('Your agent is ready. Ask it something to start.')).toBeInTheDocument();
      expect(screen.queryByText('No agent to ask yet')).toBeNull();
      const box = screen.getByRole('textbox', { name: 'Ask the agent' });
      fireEvent.change(box, { target: { value: 'Hello there.' } });
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(rpc).toHaveBeenCalledWith('chat.send', expect.objectContaining({ sessionKey: 'agent:main:main', message: 'Hello there.' }));
      rpc.mockClear();
      cleanup();
    }

    // Until the list has loaded there is no agent to name yet.
    sessionMock.mockReturnValue({ sessions: [], sessionsLoading: true, agentStatus: {}, busyState: {} });
    renderSwitchboard();
    expect(screen.getByText('Loading agents')).toBeInTheDocument();
  });

  it('a question from a subagent points the box at its agent, not at the first agent listed', () => {
    questionsWith([makePrompt({ sessionKey: 'agent:linus:subagent:audit' })]);
    renderSwitchboard(true);
    expect(screen.getByRole('textbox', { name: 'Ask Linus' })).toBeInTheDocument();
  });

  /** Back after two hours: Linus's chat is read as asking the question its prompt holds. */
  function awayWhileLinusAsked() {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
    const asking = { status: 'ready', text: 'Compared both layouts.', lastSpeaker: 'agent', lastAt: NOW - 5 * MINUTE, judged: true, ask: 'Which attention layout should we ship?' };
    summariesMock.mockImplementation((args) => Object.fromEntries(
      args.sessionKeys.map((key) => [key, key === 'agent:linus:main' ? asking : { status: 'empty' }]),
    ));
    setSources([reviewTask()]);
  }

  it('a since clause for a chat ask that yields to its prompt lights the first question card', () => {
    awayWhileLinusAsked();
    questionsWith([makePrompt(), makePrompt({ id: 'q2', createdAtMs: NOW - MINUTE })]);
    renderSwitchboard();

    fireEvent.click(within(screen.getByTestId('attention-since-line')).getByRole('button', { name: 'Linus asked a question' }));

    const [first, second] = screen.getAllByTestId('attention-question-card');
    expect(first).toHaveClass('attention-hit');
    expect(second).not.toHaveClass('attention-hit');
    expect(screen.getByTestId('attention-announcer')).toHaveTextContent('Linus asked a question: 1 row.');
  });

  it('a since clause names the question that came in while away, not an older one of the same room', () => {
    awayWhileLinusAsked();
    summariesMock.mockReturnValue({});
    questionsWith([makePrompt({ createdAtMs: NOW - 3 * HOUR }), makePrompt({ id: 'q2', createdAtMs: NOW - MINUTE })]);
    renderSwitchboard();

    fireEvent.click(within(screen.getByTestId('attention-since-line')).getByRole('button', { name: 'Linus asked a question' }));

    const [older, newer] = screen.getAllByTestId('attention-question-card');
    expect(older).not.toHaveClass('attention-hit');
    expect(newer).toHaveClass('attention-hit');
  });

  it('the since line leaves that chat ask out while its prompt is parked in Later', () => {
    awayWhileLinusAsked();
    const prompt = makePrompt();
    questionsWith([prompt]);
    NO_LATER.entries.set(questionNavKey(prompt.id), { key: questionNavKey(prompt.id), wake: 'time', until: NOW + HOUR, parkedAt: NOW - MINUTE });
    try {
      renderSwitchboard();
      const line = screen.getByTestId('attention-since-line');
      expect(line).toHaveTextContent('Forge sent a review');
      expect(line).not.toHaveTextContent('Linus asked a question');
    } finally {
      NO_LATER.entries.clear();
    }
  });

  it('Send answers a waiting question as Enter does, even while a plain send could not go', () => {
    gatewayMock.mockReturnValue({ connectionState: 'disconnected', rpc: vi.fn(async () => ({})) });
    const { route } = questionsWith([makePrompt()]);
    renderSwitchboard(true);

    const box = screen.getByRole('textbox', { name: 'Reply to Linus' });
    fireEvent.change(box, { target: { value: 'Ship the Switchboard.' } });
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(route).toHaveBeenCalledWith('agent:linus:main', 'Ship the Switchboard.', 'q1');

    // Asking an agent with no question still needs the connection.
    fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:forge:main' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask Forge' }), { target: { value: 'Next task' } });
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('an idle agent in the strip steers the box on Enter, and o opens its room', () => {
    sessionMock.mockReturnValue({
      sessions: [...FLEET, { key: 'agent:kim:subagent:sync', label: 'Sync webhooks', spawnedBy: 'agent:kim:main', updatedAt: NOW - MINUTE } as Session],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:kim:subagent:sync': true },
    });
    const { onOpen } = renderSwitchboard();
    const linus = within(screen.getByTestId('slot-idle-roster')).getByRole('button', { name: /Linus/ });
    linus.focus();
    fireEvent.keyDown(window, { key: 'o' });
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: 'agent:linus:main' });
  });

  it('Steer shows only for an agent the box can address', () => {
    sessionMock.mockReturnValue({
      // Tuna's run has no main room among the sessions, so the box could not address Tuna.
      sessions: [...FLEET, { key: 'agent:tuna:subagent:gyms', label: 'Compare gyms', spawnedBy: 'agent:tuna:main', updatedAt: NOW - MINUTE } as Session],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:tuna:subagent:gyms': true },
    });
    renderSwitchboard();
    const group = screen.getByTestId('slot-agent-group');
    expect(group).toHaveTextContent('Compare gyms');
    expect(within(group).queryByRole('button', { name: 'Steer' })).toBeNull();
  });

  it('beside Submit: nothing for a single question, "N still to answer" for several, and the key hint sits just before Submit', () => {
    questionsWith([makePrompt()]);
    const single = renderSwitchboard();
    const submit = within(screen.getByTestId('attention-question-card')).getByRole('button', { name: /^Submit/ });
    expect(submit.parentElement).not.toHaveTextContent(/left|still to answer/);
    // The hint reads as Submit's shortcut, not Skip's.
    expect(submit.previousElementSibling).toHaveTextContent(/Enter submit$/);
    single.unmount();

    const two = makePrompt({
      questions: [
        makePrompt().questions[0],
        { questionId: 'when', header: 'When', question: 'When should it ship?', options: [{ label: 'Today' }, { label: 'Monday' }] },
      ],
    });
    questionsWith([two], undefined, { q1: 1 });
    const several = renderSwitchboard();
    const lastStep = within(screen.getByTestId('attention-question-card')).getByRole('button', { name: /^Submit/ });
    expect(lastStep.parentElement).toHaveTextContent('2 still to answer');
    expect(lastStep.parentElement).not.toHaveTextContent(/\d left/);
    several.unmount();

    // The phone card says it the same way.
    questionsWith([two], undefined, { q1: 1 });
    renderSwitchboard(true);
    expect(screen.getByTestId('attention-question-card')).toHaveTextContent('2 still to answer');
  });

  it('the arrows move a single-select choice without stepping on, and the group is one Tab stop', () => {
    const { toggle, setStep } = questionsWith([
      makePrompt({
        questions: [
          makePrompt().questions[0],
          { questionId: 'when', header: 'When', question: 'When should it ship?', options: [{ label: 'Today' }, { label: 'Monday' }] },
        ],
      }),
    ]);
    const { rerender } = renderSwitchboard();
    const card = screen.getByTestId('attention-question-card');
    const [first, second] = within(card).getAllByRole('radio');
    expect(first).toHaveAttribute('tabindex', '0');
    expect(second).toHaveAttribute('tabindex', '-1');

    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(toggle).toHaveBeenCalledWith('q1', 'arch', 'Stations');
    expect(setStep).not.toHaveBeenCalled();
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    const stations = within(screen.getByTestId('attention-question-card')).getByRole('radio', { name: /Stations/ });
    expect(document.activeElement).toBe(stations);
    expect(stations).toHaveAttribute('aria-checked', 'true');
    expect(stations).toHaveAttribute('tabindex', '0');
  });

  it('on a phone j moves from the lead question to a folded one, whose Answer takes the focus', () => {
    questionsWith([
      makePrompt(),
      makePrompt({ id: 'q2', agentId: 'kim', sessionKey: 'agent:kim:main', createdAtMs: NOW - 2 * MINUTE }),
    ]);
    renderSwitchboard(true);
    const cards = screen.getAllByTestId('attention-question-card');
    expect(cards).toHaveLength(2);
    within(cards[0]).getAllByRole('radio')[0].focus();
    fireEvent.keyDown(window, { key: 'j' });
    expect(document.activeElement).toBe(within(cards[1]).getByRole('button', { name: 'Answer' }));
  });

  it('on a phone Answer opens a folded question and focus moves to its question', () => {
    questionsWith([
      makePrompt(),
      makePrompt({ id: 'q2', agentId: 'kim', sessionKey: 'agent:kim:main', createdAtMs: NOW - 2 * MINUTE }),
    ]);
    renderSwitchboard(true);
    const answer = within(screen.getAllByTestId('attention-question-card')[1]).getByRole('button', { name: 'Answer' });
    answer.focus();
    fireEvent.click(answer);

    const opened = screen.getAllByTestId('attention-question-card')[1];
    expect(within(opened).getAllByRole('radio')).toHaveLength(2);
    expect(document.activeElement).toBe(within(opened).getByRole('heading', { name: 'Which attention layout should we ship?' }));
  });

  describe('Skip on a question', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(NOW);
    });

    it('waits out the Undo window before the question is skipped', async () => {
      const { skip } = questionsWith([makePrompt()]);
      renderSwitchboard();

      fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: 'Skip' }));
      expect(skip).not.toHaveBeenCalled();
      expect(screen.queryByTestId('attention-question-card')).toBeNull();
      expect(screen.getByTestId('attention-announcer')).toHaveTextContent('Skipped ‘Which attention layout should we ship?’.');
      expect(screen.getByRole('button', { name: /Undo/ })).toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      expect(skip).toHaveBeenCalledWith('q1');
      expect(screen.queryByTestId('attention-question-card')).toBeNull();
    });

    it('a Skip the gateway refuses brings the question back and says so', async () => {
      const { skip } = questionsWith([makePrompt()]);
      skip.mockResolvedValue(false);
      renderSwitchboard();

      fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: 'Skip' }));
      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      expect(skip).toHaveBeenCalledWith('q1');
      expect(screen.getByTestId('attention-question-card')).toBeInTheDocument();
      expect(screen.getByTestId('attention-announcer')).toHaveTextContent(
        'Could not skip ‘Which attention layout should we ship?’: the gateway did not take it',
      );
    });

    it('a question answered elsewhere during the window is not reported as still waiting', async () => {
      const prompt = makePrompt();
      questionsWith([prompt]);
      const { rerender } = renderSwitchboard();
      fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: 'Skip' }));

      // Another client answers it before the window closes, so the skip finds nothing to skip.
      const { skip } = questionsWith([{ ...prompt, status: 'answered' }]);
      skip.mockResolvedValue(false);
      rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      expect(skip).toHaveBeenCalledWith('q1');
      expect(screen.getByTestId('attention-announcer')).toHaveTextContent(
        'Could not skip ‘Which attention layout should we ship?’: the question had already ended',
      );
    });

    it('the Skip announcement names the question that waits next', () => {
      const next = makePrompt({
        id: 'q2',
        agentId: 'kim',
        sessionKey: 'agent:kim:main',
        createdAtMs: NOW - 2 * MINUTE,
        questions: [{ ...makePrompt().questions[0], questionId: 'name', question: 'Which name should the release get?' }],
      });
      questionsWith([makePrompt(), next]);
      renderSwitchboard();

      fireEvent.click(within(screen.getAllByTestId('attention-question-card')[0]).getByRole('button', { name: 'Skip' }));
      expect(screen.getByTestId('attention-announcer')).toHaveTextContent(
        'Skipped ‘Which attention layout should we ship?’. 1 left, next: Question, Which name should the release get?',
      );
    });

    it('x skips the focused question with Undo, and u takes it back before anything is sent', () => {
      const { skip } = questionsWith([makePrompt()]);
      renderSwitchboard();

      within(screen.getByTestId('attention-question-card')).getAllByRole('radio')[0].focus();
      fireEvent.keyDown(window, { key: 'x' });
      expect(skip).not.toHaveBeenCalled();
      expect(screen.queryByTestId('attention-question-card')).toBeNull();

      fireEvent.keyDown(window, { key: 'u' });
      expect(screen.getByTestId('attention-question-card')).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(skip).not.toHaveBeenCalled();
    });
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

describe('the quiet desktop', () => {
  /** Every chat read and none asks, so nothing waits on the operator. */
  function quiet() {
    questionsWith([]);
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, { status: 'empty' }])));
  }
  const askBoxes = () => screen.getAllByRole('textbox', { name: /^(Ask|Reply to) / });

  it('shows the phone\'s card in Needs you, with its Ask box and Give work, and no dock at the foot', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame'] });
    vi.setSystemTime(NOW);
    quiet();
    renderSwitchboard();

    const clear = await screen.findByTestId('attention-clear');
    expect(within(screen.getByRole('region', { name: /^Needs you/ })).getByTestId('attention-clear')).toBe(clear);
    expect(within(clear).getByRole('heading', { level: 3 })).toHaveTextContent('Nothing needs you right now.');
    expect(clear).toHaveTextContent('Forge, Kim and Linus are idle.');
    expect(clear).toHaveTextContent('What should happen next?');
    const box = within(clear).getByRole('textbox', { name: 'Ask Forge' });
    expect(askBoxes()).toEqual([box]);
    expect(screen.queryByTestId('attention-ask-dock')).toBeNull();
    // Send is the one warm control; Give work is an outline button at the desktop row height.
    expect(within(clear).getByRole('button', { name: 'Send' })).toHaveAttribute('data-warm', 'true');
    const give = within(clear).getByRole('button', { name: 'Give Linus work' });
    expect(give.className).toContain('min-h-[var(--row-unit)]');
    expect(give.className).not.toContain('min-h-[44px]');
    expect(within(clear).getAllByRole('button', { name: /^Give .* work$/ }).map((button) => button.textContent)).toEqual([
      'Give Forge work',
      'Give Kim work',
      'Give Linus work',
    ]);

    fireEvent.click(give);
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(document.activeElement).toBe(within(clear).getByRole('textbox', { name: 'Ask Linus' }));

    // `/` focuses the same box, wherever it stands.
    give.focus();
    fireEvent.keyDown(window, { key: '/' });
    expect(document.activeElement).toBe(within(clear).getByRole('textbox', { name: 'Ask Linus' }));
  });

  it('keeps the card while an agent works, and names who works and who is idle', async () => {
    quiet();
    sessionMock.mockReturnValue({
      sessions: [...FLEET, { key: 'agent:kim:subagent:sync', label: 'Sync webhooks', spawnedBy: 'agent:kim:main', updatedAt: NOW - MINUTE } as Session],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:kim:subagent:sync': true },
    });
    renderSwitchboard();

    const clear = await screen.findByTestId('attention-clear');
    expect(clear).toHaveTextContent('Kim is working. Forge and Linus are idle.');
    expect(within(clear).queryByRole('button', { name: 'Give Kim work' })).toBeNull();
    expect(askBoxes()).toHaveLength(1);
    expect(screen.queryByTestId('attention-ask-dock')).toBeNull();
    // The working slot stays on the right as before.
    expect(within(screen.getByTestId('slot-agent-group')).getByText('Sync webhooks')).toBeInTheDocument();
  });

  it('keeps the dock at the foot, and no card, while something needs you', () => {
    quiet();
    setSources([reviewTask()]);
    renderSwitchboard();

    expect(screen.queryByTestId('attention-clear')).toBeNull();
    const dock = screen.getByTestId('attention-ask-dock');
    expect(askBoxes()).toEqual([within(dock).getByRole('textbox', { name: 'Ask Forge' })]);
  });

  it('a question that arrives while the card\'s box is in use moves it to the dock with its text and focus', async () => {
    quiet();
    const { rerender } = renderSwitchboard();
    const clear = await screen.findByTestId('attention-clear');
    const box = within(clear).getByRole('textbox', { name: 'Ask Forge' });
    box.focus();
    fireEvent.change(box, { target: { value: 'Plan the 1.8 release' } });

    questionsWith([makePrompt()]);
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.queryByTestId('attention-clear')).toBeNull();
    const docked = within(screen.getByTestId('attention-ask-dock')).getByRole('textbox', { name: 'Ask Forge' });
    expect(docked).toHaveValue('Plan the 1.8 release');
    expect(docked).toHaveFocus();
    expect(askBoxes()).toEqual([docked]);
  });

  it('a send answered after the box has moved to the dock leaves what was typed there since', async () => {
    quiet();
    let answer: (value: { status: string }) => void = () => {};
    // Only the send is held open; every other call answers at once, as the gateway would.
    const rpc = vi.fn((method: string) => (method === 'chat.send'
      ? new Promise<{ status: string }>((resolve) => { answer = resolve; })
      : Promise.resolve({})));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: vi.fn(() => () => {}) } as never);
    const { rerender } = renderSwitchboard();
    const clear = await screen.findByTestId('attention-clear');
    const box = within(clear).getByRole('textbox', { name: 'Ask Forge' });
    fireEvent.change(box, { target: { value: 'Plan the 1.8 release' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(rpc).toHaveBeenCalledWith('chat.send', expect.objectContaining({ message: 'Plan the 1.8 release' })));

    // A question arrives before the gateway answers: the box moves to the dock, and more is typed.
    questionsWith([makePrompt()]);
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    const docked = within(screen.getByTestId('attention-ask-dock')).getByRole('textbox', { name: 'Ask Forge' });
    fireEvent.change(docked, { target: { value: 'Plan the 1.8 release, and list what slipped' } });

    await act(async () => { answer({ status: 'started' }); });
    expect(docked).toHaveValue('Plan the 1.8 release, and list what slipped');
  });

  it('a send answered after the box has moved still clears text that was not changed', async () => {
    quiet();
    let answer: (value: { status: string }) => void = () => {};
    // Only the send is held open; every other call answers at once, as the gateway would.
    const rpc = vi.fn((method: string) => (method === 'chat.send'
      ? new Promise<{ status: string }>((resolve) => { answer = resolve; })
      : Promise.resolve({})));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: vi.fn(() => () => {}) } as never);
    const { rerender } = renderSwitchboard();
    const clear = await screen.findByTestId('attention-clear');
    const box = within(clear).getByRole('textbox', { name: 'Ask Forge' });
    fireEvent.change(box, { target: { value: 'Plan the 1.8 release' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(rpc).toHaveBeenCalled());

    questionsWith([makePrompt()]);
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    const docked = within(screen.getByTestId('attention-ask-dock')).getByRole('textbox', { name: 'Ask Forge' });
    expect(docked).toHaveValue('Plan the 1.8 release');
    await act(async () => { answer({ status: 'started' }); });
    await waitFor(() => expect(docked).toHaveValue(''));
  });
});

it.each([false, true])('does not show an empty state beside native attention (compact=%s)', compact => {
  sessionMock.mockReturnValue({
    sessions: [{ ...FLEET[0], agentStatus: { note: 'Choose the rollout', attention: 'hand', expiresAt: NOW + MINUTE } }],
    sessionsLoading: false, agentStatus: {}, busyState: {},
  });
  renderSwitchboard(compact);
  expect(screen.getByText('Choose the rollout')).toBeInTheDocument();
  expect(screen.queryByText(/Nothing waits on you|Nothing needs you/)).toBeNull();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/1 waiting/);
  expect(summariesMock.mock.calls.at(-1)?.[0].sessionKeys).not.toContain(FLEET[0].key);
});

it.each([false, true])('says in a working slot that its model fails, in the gateway’s words (compact=%s)', compact => {
  const message = 'Provider temporarily unavailable. Retrying in 90s (6/8).';
  const key = FLEET[0].key!;
  sessionMock.mockReturnValue({
    sessions: FLEET, sessionsLoading: false, busyState: { [key]: true },
    agentStatus: { [key]: { status: 'THINKING', since: NOW, retry: { message, retryAt: Date.now() + 30_000 } } },
  } as never);
  renderSwitchboard(compact);
  const slot = screen.getAllByTestId('working-slot').find(item => item.textContent?.includes('Retrying'))!;
  expect(slot).toHaveTextContent('Provider temporarily unavailable. Retrying in 30s (6/8).');
});

it.each([false, true])('counts the same over a dropped line, until the new list is in (compact=%s)', compact => {
  const rows = [{ ...FLEET[0], agentStatus: { note: 'Choose the rollout', attention: 'hand', expiresAt: NOW + MINUTE } }, ...FLEET.slice(1)];
  const list = { sessions: rows, sessionsLoading: false, agentStatus: {}, busyState: {} };
  sessionMock.mockReturnValue({ ...list, sessionsReady: true } as never);
  const { rerender } = renderSwitchboard(compact);
  const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
  const before = heading();
  expect(before).toMatch(/1 waiting/);
  for (const connectionState of ['reconnecting', 'connected']) {
    gatewayMock.mockReturnValue({ connectionState, rpc: vi.fn(async () => ({})) });
    sessionMock.mockReturnValue({ ...list, sessionsReady: false, sessionsStale: true, sessionsUpdatedAt: NOW } as never);
    rerender(<AttentionView active compact={compact} kanbanEnabled onOpen={vi.fn()} />);
    expect(heading()).toBe(before);
    expect(screen.getByText('Choose the rollout')).toBeInTheDocument();
    expect(screen.queryByText(/Can’t load agents/)).toBeNull();
  }
});

it('reaches a raised flag with the board keys and opens its chat', () => {
  sessionMock.mockReturnValue({
    sessions: [{ ...FLEET[0], agentStatus: { note: 'Choose the rollout', attention: 'hand', expiresAt: NOW + MINUTE } }],
    sessionsLoading: false, agentStatus: {}, busyState: {},
  });
  const { onOpen } = renderSwitchboard();
  fireEvent.keyDown(document.body, { key: 'j' });
  const card = screen.getByText('Choose the rollout').closest('button')!;
  expect(card).toHaveFocus();
  fireEvent.keyDown(card, { key: 'a' });
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.keyDown(card, { key: 'o' });
  expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: FLEET[0].key });
});

describe('a question a worker asks for another chat', () => {
  const delegated = () => makePrompt({ sessionKey: 'agent:linus:subagent:audit', requesterSessionKey: FLEET[0].key });

  it('leaves the requester its own flag', () => {
    sessionMock.mockReturnValue({
      sessions: [{ ...FLEET[0], agentStatus: { note: 'Choose the rollout', attention: 'hand', expiresAt: NOW + MINUTE } }, ...FLEET.slice(1)],
      sessionsLoading: false, agentStatus: {}, busyState: {},
    });
    questionsWith([delegated()]);
    renderSwitchboard();
    expect(screen.getByText('Choose the rollout')).toBeInTheDocument();
    expect(screen.getAllByTestId('attention-question-card')).toHaveLength(1);
  });

  it.each([true, false])('takes text for the requester as the answer only when this connection can answer (%s)', (canResolve) => {
    const rpc = vi.fn(async () => ({}));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: () => () => {} });
    const { route } = questionsWith([delegated()]);
    questionsMock.mockReturnValue({ ...questionsMock(), canResolve });
    renderSwitchboard(true);
    const name = FLEET[0].identityName;
    fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: FLEET[0].key } });
    fireEvent.change(screen.getByRole('textbox', { name: `${canResolve ? 'Reply to' : 'Ask'} ${name}` }), { target: { value: 'Ship it.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    if (canResolve) expect(route).toHaveBeenCalledWith(FLEET[0].key, 'Ship it.', 'q1');
    else {
      expect(route).not.toHaveBeenCalled();
      expect(rpc).toHaveBeenCalledWith('chat.send', expect.objectContaining({ sessionKey: FLEET[0].key, message: 'Ship it.' }));
    }
  });
});

it('never offers a private answer as a new message once its question is gone', () => {
  const secret = { questionId: 'pin', header: 'PIN', question: 'PIN?', isSecret: true, options: [] };
  questionsWith([makePrompt({ questions: [secret] })]);
  const { rerender } = renderSwitchboard(true);
  fireEvent.change(screen.getByRole('textbox', { name: 'Reply to Linus' }), { target: { value: '1234' } });
  questionsWith([]);
  rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);

  const box = screen.getByRole('textbox', { name: 'Ask Linus' });
  expect(box).toHaveValue('1234');
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Use as a new message' })).toBeNull();
  fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:forge:main' } });
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Clear private answer' }));
  expect(screen.getByRole('textbox', { name: /^Ask / })).toHaveValue('');
  expect(screen.queryByText(/Your draft is still here/)).toBeNull();
});

describe('a private answer typed on Desk', () => {
  const secret = [{ questionId: 'pin', header: 'PIN', question: 'PIN?', isSecret: true, options: [] }];
  const box = () => screen.getByRole('textbox', { name: /^(Ask|Reply to) / });
  const onlyClear = () => {
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
    expect(screen.getByRole('button', { name: 'Clear private answer' })).toBeInTheDocument();
  };
  const show = (rerender: (ui: React.ReactElement) => void, prompts: QuestionPrompt[]) => {
    questionsWith(prompts);
    rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
  };

  it('is private also when the draft was started before the question came', () => {
    questionsWith([]);
    const { rerender } = renderSwitchboard(true);
    fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:linus:main' } });
    fireEvent.change(box(), { target: { value: 'Morning' } });
    show(rerender, [makePrompt({ questions: secret })]);
    fireEvent.change(box(), { target: { value: '1234' } });
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    show(rerender, []);
    onlyClear();
  });

  it('never moves to the private question of another agent', () => {
    const other = makePrompt({ id: 'q2', agentId: 'kim', sessionKey: 'agent:kim:main', questions: secret, createdAtMs: NOW - MINUTE });
    questionsWith([makePrompt({ questions: secret }), other]);
    const { rerender } = renderSwitchboard(true);
    fireEvent.change(box(), { target: { value: '1234' } });
    show(rerender, [other]);
    fireEvent.change(screen.getByTestId('attention-ask-target'), { target: { value: 'agent:kim:main' } });
    onlyClear();
  });
});

it.each([false, true])('does not call the board clear before the OpenClaw approvals were read (compact=%s)', async (compact) => {
  act(() => resetBoardFleet());
  let finish: (value: unknown) => void = () => {};
  const rpc = vi.fn((method: string) => method === 'plugin.approval.list' ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({}));
  gatewayMock.mockReturnValue({
    connectionState: 'connected', connectionEpoch: 1, rpc, subscribe: () => () => {},
    nativeAttention: { approvals: true }, methods: new Set(['plugin.approval.list']),
  } as never);
  summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, { status: 'empty' }])));
  renderSwitchboard(compact);
  // Everything else has answered by now.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.queryByText(/Nothing waits on you|Nothing needs you/)).toBeNull();
  const fleet = renderHook(() => useBoardFleet());
  expect(fleet.result.current).toBeNull();
  await act(async () => finish([]));
  expect(fleet.result.current).toMatchObject({ waiting: 0 });
  act(() => resetBoardFleet());
  expect(screen.getAllByText(/Nothing waits on you|Nothing needs you/).length).toBeGreaterThan(0);
});
