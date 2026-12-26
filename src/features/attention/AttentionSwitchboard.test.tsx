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
import { countsInTopBar, mainButtons, pickAgent } from './testDesk';
import { formatClock } from '@/lib/timeWords';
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

// The microphone has tests of its own (desk/Dictation.test.tsx).
vi.mock('./desk/Dictation', () => ({ Dictation: () => null }));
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
  const submit = vi.fn(async () => true);
  const api = (): QuestionsApi => ({
    state: qState,
    toggleOption: toggle,
    setFreeText: vi.fn(),
    setStep,
    submit,
    readTyped: () => false,
    hear: () => false,
    takeLeft: vi.fn(),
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
      readTyped: () => false,
      hear: () => false,
      takeLeft: vi.fn(),
      skip,
      routeComposerMessage: () => false,
      dismissNotice: vi.fn(),
      refresh: vi.fn(async () => {}),
    });
    questionsMock.mockImplementation(() => makeApi());
    setSources([reviewTask()]);

    const { rerender } = renderSwitchboard();

    // The top bar counts both the question and the review.
    expect(countsInTopBar()).toBe('2 waiting on you');

    const card = screen.getByTestId('attention-question-card');
    expect(within(card).getByText('Linus asks')).toHaveClass('type-card');
    expect(within(card).getByText('Which attention layout should we ship?')).toBeInTheDocument();
    expect(within(card).getByText('Recommended.')).toBeInTheDocument();

    // One blue button: Submit answer of the first question. The review is a row.
    expect(screen.queryByTestId('attention-lead')).toBeNull();
    const submitBtn = within(card).getByRole('button', { name: /^Submit/ });
    expect(mainButtons()).toEqual([submitBtn]);

    // Select option 1 ("Switchboard") and submit.
    fireEvent.click(within(card).getByRole('radio', { name: /Switchboard/ }));
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    // The answer waits its time for Undo, like every other action.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: /^Submit/ }));
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Answer sent. Linus can go on.');
    expect(submit).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(6_000); });
    expect(submit).toHaveBeenCalledExactlyOnceWith('q1', { arch: { selected: ['Switchboard'], freeText: '' } });
  });

  it('an answer with less than half a minute left goes out at once, and Undo takes any other one back', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    for (const [left, sentAtOnce] of [[29_000, true], [31_000, false]] as const) {
      questionsWith([makePrompt({ expiresAtMs: NOW + left })]);
      const { rerender } = renderSwitchboard();
      fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('radio', { name: /Switchboard/ }));
      rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
      const { submit } = questionsMock()!;
      fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: /^Submit/ }));
      expect(vi.mocked(submit)).toHaveBeenCalledTimes(sentAtOnce ? 1 : 0);
      if (!sentAtOnce) {
        fireEvent.keyDown(window, { key: 'u' });
        act(() => { vi.advanceTimersByTime(10_000); });
        expect(vi.mocked(submit)).not.toHaveBeenCalled();
        expect(screen.getByTestId('attention-question-card')).toBeInTheDocument();
      }
      cleanup();
    }
  });

  it('lists every run of an agent together, the first one open, and "2 more" after the sixth', () => {
    const subagents: Session[] = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
      key: `agent:forge:subagent:shard-${n}`, label: `Audit shard ${n}`, spawnedBy: 'agent:forge:main', startedAt: NOW - n * MINUTE, updatedAt: NOW - MINUTE,
    }) as Session);
    sessionMock.mockReturnValue({
      sessions: [...FLEET, ...subagents], sessionsLoading: false, agentStatus: {}, busyState: Object.fromEntries(subagents.map(({ key }) => [key, true])),
    });
    renderSwitchboard();

    expect(countsInTopBar()).toBe('8 working');
    expect(screen.getByRole('heading', { level: 2, name: /^Working/ })).toBeInTheDocument();
    expect(screen.getByTestId('attention-slots-count')).toHaveTextContent(/^8$/);
    const runs = () => screen.getAllByTestId('working-slot');
    expect(runs()).toHaveLength(6);
    const openOnes = () => runs().filter((run) => run.dataset.open).map((run) => run.getAttribute('aria-label'));
    expect(openOnes()).toEqual(['Forge: Audit shard 1']);
    // A press opens one and closes the last
    fireEvent.click(within(runs()[2]).getByRole('button', { name: /Audit shard 3/ }));
    expect(openOnes()).toEqual(['Forge: Audit shard 3']);
    fireEvent.click(within(runs()[2]).getByRole('button', { name: /Audit shard 3/ }));
    expect(openOnes()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: '2 more' }));
    expect(runs()).toHaveLength(8);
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
    const kimGroup = screen.getByTestId('working-slot');
    // Beside Steer, the run's chat opens in place.
    expect(within(kimGroup).getByRole('button', { name: 'Show the chat' })).toBeInTheDocument();
    fireEvent.click(within(kimGroup).getByRole('button', { name: 'Steer' }));
    act(() => {
      vi.advanceTimersByTime(20);
    });

    const input = screen.getByRole('textbox', { name: 'Ask Kim' });
    expect(document.activeElement).toBe(input);
  });

  it('searches agent names and IDs without sending or changing the draft owner until Enter', async () => {
    const rpc = vi.fn(async () => ({}));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: () => () => {} });
    sessionMock.mockReturnValue({
      sessions: [FLEET[0], { ...FLEET[1], identityName: 'Board Steward' }, { ...FLEET[2], identityName: 'Board Editor' }],
      sessionsLoading: false, agentStatus: {}, busyState: {},
    });
    renderSwitchboard();
    const draft = screen.getByRole('textbox', { name: 'Ask Forge' });
    fireEvent.change(draft, { target: { value: 'Keep this draft' } });
    const trigger = screen.getByRole('button', { name: 'Ask Forge, change agent' });
    fireEvent.keyDown(trigger, { key: 'B' });
    const search = screen.getByRole('combobox', { name: 'Search agents' });
    expect(search).toHaveFocus();
    expect(search).toHaveValue('B');
    fireEvent.change(search, { target: { value: '  bOArD ' } });
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(2);
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(search).toHaveAttribute('aria-activedescendant', options[1].id);
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(search).toHaveAttribute('aria-activedescendant', options[0].id);
    fireEvent.change(search, { target: { value: 'LINus' } });
    expect(screen.getByRole('option', { name: 'Board Steward' })).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
    expect(draft).toHaveAccessibleName('Ask Forge');
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.getByRole('textbox', { name: 'Ask Board Steward' })).toHaveValue('Keep this draft');
    expect(screen.queryByRole('combobox', { name: 'Search agents' })).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(rpc).not.toHaveBeenCalledWith('chat.send', expect.anything());
  });

  it('clears an empty agent search, cancels on Escape and reopens with the current agent on a phone', async () => {
    const { route } = questionsWith([makePrompt()]);
    renderSwitchboard(true);
    const draft = screen.getByRole('textbox', { name: 'Reply to Linus' });
    fireEvent.change(draft, { target: { value: 'Still an answer' } });
    const trigger = screen.getByRole('button', { name: 'Reply to Linus, change agent' });
    fireEvent.click(trigger);
    const search = screen.getByRole('combobox', { name: 'Search agents' });
    fireEvent.change(search, { target: { value: 'missing' } });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.getByText('No matching agents')).toBeVisible();
    expect(search).not.toHaveAttribute('aria-activedescendant');
    fireEvent.click(screen.getByRole('button', { name: 'Clear agent search' }));
    expect(search).toHaveFocus();
    expect(screen.getByRole('option', { name: 'Linus' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.change(search, { target: { value: 'forge' } });
    fireEvent.keyDown(search, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(draft).toHaveValue('Still an answer');
    expect(draft).toHaveAccessibleName('Reply to Linus');
    fireEvent.click(trigger);
    expect(screen.getByRole('combobox', { name: 'Search agents' })).toHaveValue('');
    expect(screen.getAllByRole('option')).toHaveLength(3);
    fireEvent.click(screen.getByRole('option', { name: 'Kim' }));
    expect(screen.getByRole('textbox', { name: 'Ask Kim' })).toHaveValue('Still an answer');
    expect(route).not.toHaveBeenCalled();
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
      readTyped: () => false,
      hear: () => false,
      takeLeft: vi.fn(),
      skip: vi.fn(async () => true),
      routeComposerMessage: route,
      dismissNotice: vi.fn(),
      refresh: vi.fn(async () => {}),
    });
    renderSwitchboard(true);

    const box = screen.getByRole('textbox', { name: 'Reply to Linus' });
    expect(box).toHaveAttribute('placeholder', 'Reply to Linus');
    fireEvent.change(box, { target: { value: 'Ship the Switchboard.' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(route).toHaveBeenCalledWith('agent:linus:main', 'Ship the Switchboard.', 'q1');

    // With another agent picked, the box asks that agent as before.
    pickAgent('Forge');
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toHaveAttribute('placeholder', 'Ask Forge');
  });

  it('a question parked in Later does not take the box: what is typed goes to its agent as new work', () => {
    const prompt = makePrompt();
    const { route } = questionsWith([prompt]);
    renderSwitchboard();

    // At the desk too, the box says when what is typed goes into a waiting question.
    pickAgent('Linus');
    expect(screen.getByRole('textbox', { name: 'Reply to Linus' })).toBeInTheDocument();
    cleanup();

    NO_LATER.entries.set(questionNavKey(prompt.id), { key: questionNavKey(prompt.id), wake: 'time', until: NOW + HOUR, parkedAt: NOW - MINUTE });
    const rpc = vi.fn(async () => ({ status: 'started' }));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: vi.fn(() => () => {}) } as never);
    try {
      renderSwitchboard();
      pickAgent('Linus');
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
    pickAgent('Linus');
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask Linus' }), { target: { value: 'Private notes' } });
    sessionMock.mockReturnValue({ sessions: [FLEET[0]], sessionsLoading: false, agentStatus: {}, busyState: {} });
    rerender(<AttentionView active compact={compact} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByText(/Linus is not there any more/)).toBeInTheDocument();
    const original = screen.getByRole('textbox', { name: 'Ask Linus' });
    expect(original).toHaveValue('Private notes');
    fireEvent.keyDown(original, { key: 'Enter' });
    expect(rpc).not.toHaveBeenCalledWith('chat.send', expect.anything());
    pickAgent('Forge');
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
    expect(screen.getByRole('button', { name: 'Use it as a new message' })).toBeInTheDocument();
    expect(gatewayMock().rpc).not.toHaveBeenCalledWith('chat.send', expect.anything());

    // An empty box follows the board again.
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask Linus' }), { target: { value: '' } });
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBeInTheDocument();
  });

  it('what is typed while nothing waits stays when a question arrives', async () => {
    questionsWith([]);
    // Every chat has been read and holds no question, so the board can say all is clear.
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, { status: 'empty' }])));
    const { rerender } = renderSwitchboard(true);
    await screen.findByTestId('attention-clear');
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask Forge' }), { target: { value: 'Plan the 1.8 release' } });

    questionsWith([makePrompt()]);
    rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.queryByTestId('attention-clear')).toBeNull();
    // Still Forge's: the text was written for Forge, though Linus's question now leads.
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toHaveValue('Plan the 1.8 release');
    expect(screen.getAllByRole('textbox', { name: /^(Ask|Reply to) / })).toHaveLength(1);
  });

  it('the clear Desk and its box stay put, focus and all, while the board is read again', async () => {
    questionsWith([]);
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, { status: 'empty' }])));
    const { rerender } = renderSwitchboard(true);
    const clear = await screen.findByTestId('attention-clear');
    const box = screen.getByRole('textbox', { name: 'Ask Forge' });
    box.focus();
    fireEvent.change(box, { target: { value: 'Plan the 1.8' } });
    const stays = () => {
      expect(screen.getByTestId('attention-clear')).toBe(clear);
      expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBe(box);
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
      expect(within(card).getByRole('button', { name: /^Skip/ })).toBeInTheDocument();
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
    expect(countsInTopBar()).toBe('1 waiting on you');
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
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refreshSessions).toHaveBeenCalledTimes(1);
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} });
    rerender(<AttentionView active compact={compact} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.queryByText(/Can’t load agents/)).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Ask Forge' })).toBeInTheDocument();
    sessionMock.mockReturnValue({ ...sessionMock(), sessionsError: 'Can’t load agents', sessionsUpdatedAt: NOW - MINUTE } as never);
    rerender(<AttentionView active compact={compact} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByText(/This is the list from/)).toHaveTextContent(formatClock(NOW - MINUTE));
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

  it('a question from a subagent points the box at its agent, and what is typed is its answer', () => {
    const { route } = questionsWith([makePrompt({ sessionKey: 'agent:linus:subagent:audit' })]);
    renderSwitchboard(true);
    const box = screen.getByRole('textbox', { name: 'Reply to Linus' });
    fireEvent.change(box, { target: { value: 'Ship it.' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(route).toHaveBeenCalledWith('agent:linus:subagent:audit', 'Ship it.', 'q1');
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
    expect(first).toHaveClass('desk-hit');
    expect(second).not.toHaveClass('desk-hit');
    expect(screen.getByTestId('attention-announcer')).toHaveTextContent('Linus asked a question: 1 row.');
  });

  it('a since clause names the question that came in while away, not an older one of the same room', () => {
    awayWhileLinusAsked();
    summariesMock.mockReturnValue({});
    questionsWith([makePrompt({ createdAtMs: NOW - 3 * HOUR }), makePrompt({ id: 'q2', createdAtMs: NOW - MINUTE })]);
    renderSwitchboard();

    fireEvent.click(within(screen.getByTestId('attention-since-line')).getByRole('button', { name: 'Linus asked a question' }));

    const [older, newer] = screen.getAllByTestId('attention-question-card');
    expect(older).not.toHaveClass('desk-hit');
    expect(newer).toHaveClass('desk-hit');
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
    pickAgent('Forge');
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
    const group = screen.getByTestId('working-slot');
    expect(group).toHaveTextContent('Compare gyms');
    expect(within(group).queryByRole('button', { name: 'Steer' })).toBeNull();
  });

  it('says "N still to answer" for several questions only, and the key of Submit answer stands on it', () => {
    questionsWith([makePrompt()]);
    const single = renderSwitchboard();
    const card = () => screen.getByTestId('attention-question-card');
    expect(card()).not.toHaveTextContent(/still to answer/);
    expect(within(card()).getByRole('button', { name: /^Submit/ })).toHaveTextContent('⌘⏎');
    single.unmount();

    const two = makePrompt({
      questions: [
        makePrompt().questions[0],
        { questionId: 'when', header: 'When', question: 'When should it ship?', options: [{ label: 'Today' }, { label: 'Monday' }] },
      ],
    });
    for (const compact of [false, true]) {
      questionsWith([two], undefined, { q1: 1 });
      const several = renderSwitchboard(compact);
      expect(card()).toHaveTextContent('2 of 2');
      expect(card()).toHaveTextContent('2 still to answer');
      several.unmount();
    }
  });

  it('the arrows walk over the options of a question, and neither pick one nor go on to the next question', () => {
    const { toggle, setStep } = questionsWith([
      makePrompt({
        questions: [
          makePrompt().questions[0],
          { questionId: 'when', header: 'When', question: 'When should it ship?', options: [{ label: 'Today' }, { label: 'Monday' }] },
        ],
      }),
    ]);
    renderSwitchboard();
    const [first, second] = within(screen.getByTestId('attention-question-card')).getAllByRole('radio');
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    expect(toggle).not.toHaveBeenCalled();
    expect(setStep).not.toHaveBeenCalled();
    fireEvent.click(second);
    expect(toggle).toHaveBeenCalledWith('q1', 'arch', 'Stations');
  });

  it('on a phone j moves from the large question to the row of the next one', () => {
    questionsWith([
      makePrompt(),
      makePrompt({ id: 'q2', agentId: 'kim', sessionKey: 'agent:kim:main', createdAtMs: NOW - 2 * MINUTE }),
    ]);
    renderSwitchboard(true);
    const cards = screen.getAllByTestId('attention-question-card');
    expect(cards).toHaveLength(2);
    within(cards[0]).getAllByRole('radio')[0].focus();
    fireEvent.keyDown(window, { key: 'j' });
    expect(document.activeElement).toBe(within(cards[1]).getByTestId('attention-row'));
  });

  it('on a phone Answer opens the row of a question and the focus goes to its options', () => {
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
    expect(document.activeElement).toBe(within(opened).getAllByRole('radio')[0]);
  });

  describe('Skip on a question', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(NOW);
    });

    it('waits out the Undo window before the question is skipped', async () => {
      const { skip } = questionsWith([makePrompt()]);
      renderSwitchboard();

      fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: /^Skip/ }));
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

      fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: /^Skip/ }));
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
      fireEvent.click(within(screen.getByTestId('attention-question-card')).getByRole('button', { name: /^Skip/ }));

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

      fireEvent.click(within(screen.getAllByTestId('attention-question-card')[0]).getByRole('button', { name: /^Skip/ }));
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

  it('puts the day\'s sentence away and brings it back, and remembers it', () => {
    const text = 'Forge finished two migrations while Linus is auditing shard 4.';
    daySummaryMock.mockReturnValue({ status: 'ready', text } as never);
    renderSwitchboard();

    expect(screen.getByText(text)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide the day’s sentence' }));
    expect(localStorage.getItem('nerve:attention:briefHidden')).toBe('1');
    expect(screen.queryByText(text)).toBeNull();
    // The head is one line with the date then.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^\w+day \d+ \w+$/);

    fireEvent.click(screen.getByRole('button', { name: 'Show the day’s sentence' }));
    expect(localStorage.getItem('nerve:attention:briefHidden')).toBeNull();
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});

describe('the quiet desktop', () => {
  /** Every chat read and none asks, so nothing waits on the operator. */
  function quiet() {
    questionsWith([]);
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, { status: 'empty' }])));
  }
  const askBoxes = () => screen.getAllByRole('textbox', { name: /^(Ask|Reply to) / });

  it('says that nothing waits and who works, and Send is the blue button', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame'] });
    vi.setSystemTime(NOW);
    quiet();
    renderSwitchboard();

    const clear = await screen.findByTestId('attention-clear');
    expect(within(screen.getByRole('region', { name: /^Needs you/ })).getByTestId('attention-clear')).toBe(clear);
    expect(within(clear).getByRole('heading', { level: 2 })).toHaveTextContent('Nothing is waiting on you.');
    expect(clear).toHaveTextContent('Nobody is at work. What should happen next?');
    const dock = screen.getByTestId('attention-ask-dock');
    expect(askBoxes()).toEqual([within(dock).getByRole('textbox', { name: 'Ask Forge' })]);
    expect(mainButtons()).toEqual([within(dock).getByRole('button', { name: 'Send' })]);

    // Who rests is one line at the end of Working; a name gives that agent the box.
    const roster = screen.getByTestId('slot-idle-roster');
    expect(roster).toHaveTextContent('Idle: Forge, Kim, Linus');
    fireEvent.click(within(roster).getByRole('button', { name: 'Linus' }));
    act(() => { vi.advanceTimersByTime(20); });
    expect(document.activeElement).toBe(within(dock).getByRole('textbox', { name: 'Ask Linus' }));

    // `/` leads to the same box.
    within(roster).getByRole('button', { name: 'Linus' }).focus();
    fireEvent.keyDown(window, { key: '/' });
    expect(document.activeElement).toBe(within(dock).getByRole('textbox', { name: 'Ask Linus' }));
  });

  it('is clear while an agent works too, and names it', async () => {
    quiet();
    sessionMock.mockReturnValue({
      sessions: [...FLEET, { key: 'agent:kim:subagent:sync', label: 'Sync webhooks', spawnedBy: 'agent:kim:main', updatedAt: NOW - MINUTE } as Session],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:kim:subagent:sync': true },
    });
    renderSwitchboard();

    expect(await screen.findByTestId('attention-clear')).toHaveTextContent('Kim has work. What should happen next?');
    expect(screen.getByTestId('slot-idle-roster')).toHaveTextContent('Idle: Forge, Linus');
    expect(within(screen.getByTestId('working-slot')).getByText('Sync webhooks')).toBeInTheDocument();
  });

  it('is not clear while something needs you, and Send steps back', () => {
    quiet();
    setSources([reviewTask()]);
    renderSwitchboard();

    expect(screen.queryByTestId('attention-clear')).toBeNull();
    const dock = screen.getByTestId('attention-ask-dock');
    expect(askBoxes()).toEqual([within(dock).getByRole('textbox', { name: 'Ask Forge' })]);
    expect(mainButtons()).toEqual([within(screen.getByTestId('attention-lead')).getByRole('button', { name: /^Approve/ })]);
  });

  it('a question that arrives while the box is in use leaves its text and its focus alone', async () => {
    quiet();
    const { rerender } = renderSwitchboard();
    await screen.findByTestId('attention-clear');
    const box = screen.getByRole('textbox', { name: 'Ask Forge' });
    box.focus();
    fireEvent.change(box, { target: { value: 'Plan the 1.8 release' } });

    questionsWith([makePrompt()]);
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.queryByTestId('attention-clear')).toBeNull();
    expect(askBoxes()).toEqual([box]);
    expect(box).toHaveValue('Plan the 1.8 release');
    expect(box).toHaveFocus();
  });

  it('a send answered after a question arrived leaves what was typed since', async () => {
    quiet();
    let answer: (value: { status: string }) => void = () => {};
    // Only the send is held open; every other call answers at once, as the gateway would.
    const rpc = vi.fn((method: string) => (method === 'chat.send'
      ? new Promise<{ status: string }>((resolve) => { answer = resolve; })
      : Promise.resolve({})));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: vi.fn(() => () => {}) } as never);
    const { rerender } = renderSwitchboard();
    await screen.findByTestId('attention-clear');
    const box = screen.getByRole('textbox', { name: 'Ask Forge' });
    fireEvent.change(box, { target: { value: 'Plan the 1.8 release' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(rpc).toHaveBeenCalledWith('chat.send', expect.objectContaining({ message: 'Plan the 1.8 release' })));

    // A question arrives before the gateway answers: more is typed.
    questionsWith([makePrompt()]);
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    const docked = within(screen.getByTestId('attention-ask-dock')).getByRole('textbox', { name: 'Ask Forge' });
    fireEvent.change(docked, { target: { value: 'Plan the 1.8 release, and list what slipped' } });

    await act(async () => { answer({ status: 'started' }); });
    expect(docked).toHaveValue('Plan the 1.8 release, and list what slipped');
  });

  it('a send answered after a question arrived still clears text that was not changed', async () => {
    quiet();
    let answer: (value: { status: string }) => void = () => {};
    // Only the send is held open; every other call answers at once, as the gateway would.
    const rpc = vi.fn((method: string) => (method === 'chat.send'
      ? new Promise<{ status: string }>((resolve) => { answer = resolve; })
      : Promise.resolve({})));
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe: vi.fn(() => () => {}) } as never);
    const { rerender } = renderSwitchboard();
    await screen.findByTestId('attention-clear');
    const box = screen.getByRole('textbox', { name: 'Ask Forge' });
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
  expect(screen.queryByText(/Nothing is waiting on you/)).toBeNull();
  expect(countsInTopBar()).toMatch(/1 waiting/);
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
  const heading = countsInTopBar;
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
    pickAgent(FLEET[0].identityName!);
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
  // It is masked, so it has no role of its own.
  fireEvent.input(screen.getByLabelText('Reply to Linus', { selector: 'input[type="password"]' }), { target: { value: '1234' } });
  questionsWith([]);
  rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);

  const box = screen.getByLabelText('Ask Linus', { selector: 'input[type="password"]' });
  expect(box).toHaveValue('1234');
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Use it as a new message' })).toBeNull();
  pickAgent('Forge');
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Clear the private answer' }));
  expect(screen.getByRole('textbox', { name: /^Ask / })).toHaveValue('');
  expect(screen.queryByText(/Your draft is still here/)).toBeNull();
});

describe('a private answer typed on Desk', () => {
  const secret = [{ questionId: 'pin', header: 'PIN', question: 'PIN?', isSecret: true, options: [] }];
  const box = () => screen.getByLabelText(/^(Ask|Reply to) /, { selector: '[data-ask-input]' });
  const type = (value: string) => fireEvent.input(box(), { target: { value } });
  const onlyClear = () => {
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
    expect(screen.getByRole('button', { name: 'Clear the private answer' })).toBeInTheDocument();
  };
  const show = (rerender: (ui: React.ReactElement) => void, prompts: QuestionPrompt[]) => {
    questionsWith(prompts);
    rerender(<AttentionView active compact kanbanEnabled onOpen={vi.fn()} />);
  };

  it('is private also when the draft was started before the question came', () => {
    questionsWith([]);
    const { rerender } = renderSwitchboard(true);
    pickAgent('Linus');
    type('Morning');
    show(rerender, [makePrompt({ questions: secret })]);
    type('1234');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    show(rerender, []);
    onlyClear();
  });

  it('never moves to the private question of another agent', () => {
    const other = makePrompt({ id: 'q2', agentId: 'kim', sessionKey: 'agent:kim:main', questions: secret, createdAtMs: NOW - MINUTE });
    questionsWith([makePrompt({ questions: secret }), other]);
    const { rerender } = renderSwitchboard(true);
    type('1234');
    show(rerender, [other]);
    pickAgent('Kim');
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
  expect(screen.queryByText(/Nothing is waiting on you/)).toBeNull();
  const fleet = renderHook(() => useBoardFleet());
  expect(fleet.result.current).toBeNull();
  await act(async () => finish([]));
  expect(fleet.result.current).toMatchObject({ waiting: 0 });
  act(() => resetBoardFleet());
  expect(screen.getAllByText(/Nothing is waiting on you/).length).toBeGreaterThan(0);
});
