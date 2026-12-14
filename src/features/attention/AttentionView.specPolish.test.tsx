/**
 * Spec-polish regression tests for PR 7 (fix/desk-design-spec-polish):
 * D-12 (UX-11), D-35 (UX-30), D-37 (UX-44), D-38 (UX-21, UX-28, UX-43),
 * D-52 (UX-33, UX-36), and D-53 (UX-09, UX-26, UX-31, UX-38, UX-39, UX-41).
 */
import fs from 'node:fs';
import path from 'node:path';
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
import { OUTLINE_BUTTON, PRIMARY_BUTTON, TEXT_BUTTON, variantClass } from './actionStyles';
import { ClampedText } from './AttentionCard';
import { createComposer } from './triage';
import { ReplyPanel } from './AttentionReply';
import { AttentionView } from './AttentionView';
import { PhoneMotion, SlotRack } from './slots/SlotRack';
import { ReasonText } from './textBits';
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

function setSources(tasks: KanbanTask[] = [], proposals: unknown[] = []) {
  sourcesMock.mockReturnValue({
    tasks,
    proposals,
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

function makeQuestionsApi(prompts: QuestionPrompt[]): QuestionsApi {
  let state: QuestionsState = {
    ...EMPTY_QUESTIONS_STATE,
    prompts: Object.fromEntries(prompts.map((p) => [p.id, p])),
  };
  return {
    get state() {
      return state;
    },
    refresh: vi.fn(async () => {}),
    submit: vi.fn(async () => true),
    skip: vi.fn(async () => true),
    toggleOption: vi.fn((promptId: string, questionId: string, value: string) => {
      const prompt = state.prompts[promptId];
      const q = prompt?.questions.find((item) => item.questionId === questionId);
      if (!q) return;
      state = updateDraft(state, promptId, questionId, toggleOption(q, state.drafts[promptId]?.[questionId], value));
    }),
    setFreeText: vi.fn(),
    setStep: vi.fn(),
    dismissNotice: vi.fn(),
    routeComposerMessage: vi.fn(() => false),
  };
}

function readIndexCss(): string {
  return fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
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
  daySummaryMock.mockReturnValue({
    status: 'ready',
    text: 'All systems healthy.',
    updatedAt: NOW - 5 * MINUTE,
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

describe('Desk DESIGN.md spec polish (PR 7)', () => {
  it('D-12 / UX-11a: .seg-track .shell-chip preserves >= 44px height and width on phone viewports (<= 640px)', () => {
    const css = readIndexCss();
    const segChipIdx = css.indexOf('.seg-track .shell-chip {');
    expect(segChipIdx).toBeGreaterThan(-1);
    const afterSegChip = css.slice(segChipIdx);
    expect(afterSegChip).toMatch(
      /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.seg-track\s+\.shell-chip\s*\{[\s\S]*?min-height:\s*(44px|2\.933rem)/,
    );
    expect(afterSegChip).toMatch(
      /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.seg-track\s+\.shell-chip\s*\{[\s\S]*?min-width:\s*(44px|2\.933rem)/,
    );
  });

  it('D-12 / UX-11b: phone AttentionQuestionCard options, Other textarea, and secret input meet >= 44px (2.933rem) height', () => {
    questionsMock.mockReturnValue(makeQuestionsApi([makePrompt()]));
    const { unmount } = render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    const optionBtn = screen.getByRole('radio', { name: /Run two only/i });
    const otherField = screen.getByPlaceholderText(/Or write your own answer/i);
    expect(optionBtn.className).toMatch(/min-h-\[(44px|2\.933rem)\]/);
    expect(optionBtn.className).not.toMatch(/\bmin-h-11\b/);
    expect(otherField.className).toMatch(/min-h-\[(44px|2\.933rem)\]/);
    expect(otherField.className).not.toMatch(/\bmin-h-11\b/);
    unmount();

    questionsMock.mockReturnValue(
      makeQuestionsApi([
        makePrompt({
          id: 'q-secret',
          questions: [
            {
              questionId: 'sec1',
              header: 'Token',
              question: 'Paste API key',
              isSecret: true,
              options: [],
            },
          ],
        }),
      ]),
    );
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);
    const secretField = screen.getByPlaceholderText(/Enter secret value/i);
    expect(secretField.className).toMatch(/min-h-\[(44px|2\.933rem)\]/);
    expect(secretField.className).not.toMatch(/\bh-11\b/);
  });

  it('restores focus to the decision if the Reply button was collapsed', () => {
    const fallback = vi.fn();
    const composer = createComposer(fallback);
    const view = render(<div><button>Reply</button></div>);
    composer.open('decision', 'reply', screen.getByRole('button', { name: 'Reply' }));
    view.rerender(<div hidden><button>Reply</button></div>);
    composer.close('decision', 'reply');
    expect(fallback).toHaveBeenCalledWith('decision');
  });

  it('rechecks a clamped excerpt when it becomes narrower', () => {
    let resize = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect = disconnect;
    });
    try {
      const view = render(<ClampedText measure text="Short excerpt" />);
      const excerpt = screen.getByText('Short excerpt');
      Object.defineProperties(excerpt, { clientHeight: { value: 80 }, scrollHeight: { value: 140 } });
      expect(screen.queryByText('Show all')).toBeNull();
      act(() => resize());
      expect(screen.getByText('Show all')).toBeVisible();
      view.unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('D-12 / UX-11c: ClampedText Show all button meets >= 44px touch target minimum on compact/phone', () => {
    const longText = 'A'.repeat(500);
    render(<ClampedText text={longText} />);
    const btn = screen.getByRole('button', { name: 'Show all' });
    expect(btn.className).toMatch(/min-h-\[(44px|2\.933rem)\]|max-sm:min-h-\[44px\]/);
  });

  it('D-12 / UX-11d: phone StartHerePlate Details toggle enforces >= 44px width and height', () => {
    setSources([reviewTask(), failedTask()]);
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    const detailsBtn = screen.getByRole('button', { name: 'Details' });
    expect(detailsBtn.className).toMatch(/min-h-\[(44px|2\.933rem)\]/);
    expect(detailsBtn.className).toMatch(/min-w-\[(44px|2\.933rem)\]/);
  });

  it('D-35 / UX-30: desktop .attention-row-quiet spans full row head height (inset-y-0) without vertical bleed', () => {
    setSources([reviewTask(), failedTask()]);
    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    const quiet = screen.getByTestId('attention-row-quiet');
    expect(quiet.className).toContain('inset-y-0');
    expect(quiet.className).not.toContain('top-1/2');
    expect(quiet.className).not.toContain('-translate-y-1/2');
  });

  it('D-37 / UX-44a: Names Rule forbids .attention-serif on headings, titles, and prose across phone Desk', () => {
    setSources([reviewTask(), failedTask()]);
    const { container: busyContainer, unmount: unmountBusy } = render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    expect(busyContainer.querySelectorAll('.attention-serif').length).toBe(0);
    unmountBusy();

    setSources([]);
    const { container: clearContainer, unmount: unmountClear } = render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    expect(clearContainer.querySelectorAll('.attention-serif').length).toBe(0);
    unmountClear();

    questionsMock.mockReturnValue(makeQuestionsApi([makePrompt()]));
    const { container: questionContainer, unmount: unmountQuestion } = render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    expect(questionContainer.querySelectorAll('.attention-serif').length).toBe(0);
    unmountQuestion();

    expect(readIndexCss()).not.toContain('.attention-serif {');
  });

  it('D-37 / UX-44b: Names Rule applies font-display to agent names in ReplyPanel and ReasonText', () => {
    const { unmount } = render(
      <ReplyPanel
        reply={{
          id: 'r1',
          sessionKey: 'agent:linus:main',
          prompt: 'Status?',
          origin: 'board',
          status: 'done',
          text: 'All green.',
          startedAt: NOW - 10_000,
          endedAt: NOW - 2_000,
        }}
        name="Linus"
        hue="#7CC99A"
        compact={false}
        onOpen={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.getByText('Linus').className).toContain('font-display');
    unmount();

    render(<ReasonText text="Forge failed at 14:20" ownerName="Forge" hue="#7CC99A" />);
    expect(screen.getByText('Forge').className).toContain('font-display');
  });

  it('D-38 / UX-21: Since you looked catch-up line uses 1rem on the 3-step Desk scale', () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 90 * MINUTE));
    setSources([reviewTask({ updatedAt: NOW - 10 * MINUTE })]);
    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    const sinceLine = screen.getByTestId('attention-since-line');
    expect(sinceLine.className).not.toContain('text-[0.933rem]');
    expect(sinceLine.className).toContain('text-[1rem]');
  });

  it('D-38 / UX-43: 3-step Desk typography scale eliminates off-scale sizes on desktop and phone and gives phone h1 1.2rem 600', () => {
    const OFF_SCALE = /\btext-\[(0\.767|0\.9|0\.933|1\.067|1\.133|1\.267|1\.333|1\.6|1\.867)rem\]/;

    setSources([reviewTask(), failedTask()]);
    const { container: deskContainer, unmount: unmountDesk } = render(
      <AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />,
    );
    const deskBad = [...deskContainer.querySelectorAll('*')].filter((el) =>
      OFF_SCALE.test(el.className?.toString?.() ?? ''),
    );
    expect(deskBad.map((el) => el.className)).toEqual([]);
    unmountDesk();

    const { container: phoneStartContainer, unmount: unmountPhoneStart } = render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    const phoneStartBad = [...phoneStartContainer.querySelectorAll('*')].filter((el) =>
      OFF_SCALE.test(el.className?.toString?.() ?? ''),
    );
    expect(phoneStartBad.map((el) => el.className)).toEqual([]);
    const phoneH1 = screen.getByTestId('attention-headline');
    expect(phoneH1.className).toContain('text-[1.2rem]');
    expect(phoneH1.className).toContain('font-semibold');
    unmountPhoneStart();

    setSources([]);
    const { container: phoneClearContainer, unmount: unmountPhoneClear } = render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    const phoneClearBad = [...phoneClearContainer.querySelectorAll('*')].filter((el) =>
      OFF_SCALE.test(el.className?.toString?.() ?? ''),
    );
    expect(phoneClearBad.map((el) => el.className)).toEqual([]);
    unmountPhoneClear();

    const { container: motionContainer } = render(
      <PhoneMotion
        slotsBoard={{
          slotCount: 1,
          agentCount: 1,
          groups: [
            {
              key: 'linus',
              agentId: 'linus',
              name: 'Linus',
              roomOpen: null,
              contextPct: 40,
              slots: [
                {
                  key: 's1',
                  kind: 'task',
                  state: 'live',
                  title: 'Audit CSS',
                  gist: 'Reviewing design scale tokens.',
                  sessionKey: 'agent:linus:sub:s1',
                  since: NOW - 5 * MINUTE,
                  open: { type: 'session', key: 'agent:linus:sub:s1' },
                  rank: 1,
                },
              ],
            },
          ],
          idle: [],
          waiting: 0,
        }}
        now={NOW}
        sessionsLoading={false}
        hasAgentError={false}
        hueFor={() => '#7CC99A'}
        actions={{ kanbanEnabled: true }}
        onOpen={vi.fn()}
        showFree={false}
        lastActiveOf={() => 'Free'}
        onGiveWork={vi.fn()}
      />,
    );
    const motionBad = [...motionContainer.querySelectorAll('*')].filter((el) =>
      OFF_SCALE.test(el.className?.toString?.() ?? ''),
    );
    expect(motionBad.map((el) => el.className)).toEqual([]);
  });

  it('D-38 / UX-28: Two-Line Row keeps desktop proposals to <= 2 vertical lines and avoids padding inflation above 44px', () => {
    setSources(
      [
        reviewTask({ priority: 'critical' }),
        reviewTask({ id: 't-done-1', status: 'done', title: 'Merged PR #557', updatedAt: NOW - 15 * MINUTE }),
      ],
      [
        {
          id: 'prop-1',
          type: 'create',
          status: 'pending',
          proposedBy: 'agent:linus',
          proposedAt: NOW - 28 * MINUTE,
          payload: {
            title: 'Consolidate Desk typography to 3-step scale',
            description: 'Remove intermediate 0.933rem sizes across desktop and phone views.',
            priority: 'high',
          },
          version: 1,
        },
      ],
    );

    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    const proposalRow = screen.getByTestId('attention-row');
    const textStack = proposalRow.querySelector('span.flex-col');
    expect(textStack?.children.length).toBeLessThanOrEqual(2);
    expect(within(proposalRow).getByTestId('attention-row-text')).toHaveTextContent(
      'Remove intermediate 0.933rem sizes across desktop and phone views.',
    );
    expect(proposalRow.className).not.toMatch(/\bpy-1\.5\b/);
    expect(proposalRow.className).toMatch(/min-h-\[(2\.933rem|44px)\]/);

    const todayRow = screen.getByTestId('today-row');
    expect(todayRow.className).not.toMatch(/\bpy-2\b/);
    expect(todayRow.className).toMatch(/min-h-\[(2\.933rem|44px)\]/);
  });

  it('D-52 / UX-33: Switch Rule enforces 120ms cubic-bezier(0.2, 0, 0, 1) across action styles, AskBox picker, quiet overlay, and Desk CSS', () => {
    expect(PRIMARY_BUTTON).toContain('ease-[var(--switch-ease)]');
    expect(OUTLINE_BUTTON).toContain('ease-[var(--switch-ease)]');
    expect(TEXT_BUTTON).toContain('ease-[var(--switch-ease)]');

    setSources([reviewTask(), failedTask()]);
    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);

    const quiet = screen.getByTestId('attention-row-quiet');
    expect(quiet.className).toContain('ease-[var(--switch-ease)]');

    const askPicker = screen.getByTestId('attention-ask-target').closest('label');
    expect(askPicker?.className).toContain('duration-[120ms]');
    expect(askPicker?.className).toContain('ease-[var(--switch-ease)]');

    const css = readIndexCss();
    expect(css).toMatch(/\.attention-board\s*\{[\s\S]*?--default-transition-timing-function:\s*var\(--switch-ease\)/);
  });

  it('D-52 / UX-36: Switch Rule removes unauthorized 7s infinite .attention-gauge animation on phone In motion', () => {
    const { container } = render(
      <PhoneMotion
        slotsBoard={{
          slotCount: 1,
          agentCount: 1,
          groups: [
            {
              key: 'linus',
              agentId: 'linus',
              name: 'Linus',
              roomOpen: null,
              contextPct: 40,
              slots: [
                {
                  key: 's1',
                  kind: 'task',
                  state: 'live',
                  title: 'Audit CSS',
                  sessionKey: 'agent:linus:sub:s1',
                  since: NOW - 5 * MINUTE,
                  open: { type: 'session', key: 'agent:linus:sub:s1' },
                  rank: 1,
                },
              ],
            },
          ],
          idle: [],
          waiting: 0,
        }}
        now={NOW}
        sessionsLoading={false}
        hasAgentError={false}
        hueFor={() => '#7CC99A'}
        liveOf={() => ({
          status: { status: 'THINKING', toolName: 'exec', toolDescription: 'gh pr list', since: NOW - 10_000 },
          tokens: 1000,
        })}
        actions={{ kanbanEnabled: true }}
        onOpen={vi.fn()}
        showFree={false}
        lastActiveOf={() => 'Free'}
        onGiveWork={vi.fn()}
      />,
    );

    expect(container.querySelector('.attention-gauge')).toBeNull();
    expect(readIndexCss()).not.toContain('@keyframes attention-gauge');
  });

  it('D-53 / UX-38: Action Tier Rule sets desktop outline main actions to 28px (var(--row-unit) / 1.867rem), not min-h-7', () => {
    const cls = variantClass('outline', false);
    expect(cls).not.toMatch(/\bmin-h-7\b/);
    expect(cls).toMatch(/min-h-\[(var\(--row-unit\)|1\.867rem|28px)\]/);
  });

  it('D-53 / UX-39: Action Tier Rule renders phone StartHerePlate secondary action as muted underlined text, not outline button', () => {
    setSources([reviewTask()]);
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    const lead = screen.getByTestId('attention-lead');
    const secondaryBtn = within(lead).getByRole('button', { name: 'Request changes' });
    expect(secondaryBtn.className).toContain('underline');
    expect(secondaryBtn.className).not.toContain('border-input');
  });

  it('D-53 / UX-09 & UX-41: Action Tier Rule renders phone Refresh as a quiet shell-chip, not underlined text', () => {
    setSources([reviewTask()]);
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);

    const refreshBtn = screen.getByRole('button', { name: 'Refresh' });
    expect(refreshBtn.className).toContain('shell-chip');
    expect(refreshBtn.className).not.toContain('underline');
  });

  it('D-53 / UX-26: SlotRack List | Grid toggle shows text labels, reflects auto layout in aria-pressed/data-active, and uses container breakpoint', () => {
    const mkSlot = (i: number) => ({
      key: `s${i}`,
      kind: 'subagent' as const,
      state: 'live' as const,
      title: `Worker ${i}`,
      since: NOW - i * MINUTE,
      open: { type: 'session' as const, key: `agent:linus:sub:s${i}` },
      rank: 2,
    });

    const { unmount } = render(
      <SlotRack
        slotsBoard={{
          slotCount: 2,
          agentCount: 1,
          groups: [
            {
              key: 'linus',
              agentId: 'linus',
              name: 'Linus',
              roomOpen: null,
              contextPct: 40,
              slots: [mkSlot(1), mkSlot(2)],
            },
          ],
          idle: [],
          waiting: 0,
        }}
        now={NOW}
        compact={false}
        sessionsLoading={false}
        hasAgentError={false}
        hueFor={() => '#7CC99A'}
        actions={{ kanbanEnabled: true }}
        onOpen={vi.fn()}
      />,
    );
    const listBtn2 = screen.getByRole('button', { name: 'Detailed list' });
    const gridBtn2 = screen.getByRole('button', { name: 'Compact two-column grid' });
    expect(listBtn2.textContent?.trim()).toBe('List');
    expect(gridBtn2.textContent?.trim()).toBe('Grid');
    expect(listBtn2.getAttribute('aria-pressed')).toBe('true');
    expect(listBtn2.getAttribute('data-active')).toBe('true');
    expect(gridBtn2.getAttribute('aria-pressed')).toBe('false');
    expect(gridBtn2.getAttribute('data-active')).toBe('false');
    unmount();

    render(
      <SlotRack
        slotsBoard={{
          slotCount: 4,
          agentCount: 1,
          groups: [
            {
              key: 'linus',
              agentId: 'linus',
              name: 'Linus',
              roomOpen: null,
              contextPct: 40,
              slots: [mkSlot(1), mkSlot(2), mkSlot(3), mkSlot(4)],
            },
          ],
          idle: [],
          waiting: 0,
        }}
        now={NOW}
        compact={false}
        sessionsLoading={false}
        hasAgentError={false}
        hueFor={() => '#7CC99A'}
        actions={{ kanbanEnabled: true }}
        onOpen={vi.fn()}
      />,
    );
    const listBtn4 = screen.getByRole('button', { name: 'Detailed list' });
    const gridBtn4 = screen.getByRole('button', { name: 'Compact two-column grid' });
    expect(listBtn4.getAttribute('aria-pressed')).toBe('false');
    expect(listBtn4.getAttribute('data-active')).toBe('false');
    expect(gridBtn4.getAttribute('aria-pressed')).toBe('true');
    expect(gridBtn4.getAttribute('data-active')).toBe('true');

    const group = screen.getByTestId('slot-agent-group');
    const slotContainer = within(group).getAllByTestId('working-slot')[0].parentElement!;
    expect(slotContainer.className).not.toContain('sm:grid-cols-2');
    expect(slotContainer.className).toMatch(/@\[.*?\]:grid-cols-2/);
  });

  it('D-53 / UX-31: Since you looked applies .attention-rail-column and collapses empty main slot so chevrons align with Done today', () => {
    const d04 = new Date(NOW);
    d04.setHours(4, 0, 0, 0);
    const pre04 = d04.getTime() - 30 * MINUTE;
    localStorage.setItem('nerve:attention:lastLook', String(pre04 - HOUR));
    setSources([
      {
        ...reviewTask({ id: 't-pre04', status: 'in_progress', title: 'Overnight finish' }),
        updatedAt: pre04,
        run: { status: 'done', startedAt: pre04 - 20 * MINUTE, endedAt: pre04 },
      },
    ]);

    const { container } = render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    const sinceSection = container.querySelector('section[aria-labelledby="attention-since"]');
    expect(sinceSection).toBeTruthy();
    expect(sinceSection?.className).toContain('attention-rail-column');

    const toggle = within(sinceSection as HTMLElement).getByRole('button', { name: /1 finished/i });
    fireEvent.click(toggle);
    const head = sinceSection?.querySelector('.attention-row-head');
    expect(head).toBeTruthy();
    expect(head?.className).toContain('grid-cols-[minmax(0,1fr)]');
    expect(head?.className).not.toContain('gap-2');
    expect(head?.className).not.toContain('pr-1');
    expect(head?.querySelector('[data-testid="attention-row-main"]')).toBeNull();

    const css = readIndexCss();
    expect(css).toMatch(/\.attention-rail-column\s+\.attention-row-head[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
});
