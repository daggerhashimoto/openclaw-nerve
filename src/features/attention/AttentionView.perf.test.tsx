/**
 * What the Desk may cost: how often it draws, what it asks the server for, and what it measures.
 *
 * Everything of the Desk is real here. Only the network and the contexts around it are stood in for
 * (globalThis.fetch, GatewayContext, SessionContext, QuestionsContext).
 */

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { KanbanProposal } from '@/features/kanban/hooks/useProposals';
import type { QuestionPrompt, QuestionsState } from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import type { GatewayEvent, Session } from '@/types';
import { AttentionView } from './AttentionView';
import { useBoardFleet } from './boardFleet';
import { createAttentionSummaries } from '../../../server/lib/attention-summaries';

// Midday UTC so the 04:00 working day never splits fixtures
const BASE_NOW = Date.UTC(2026, 10, 27, 14, 22, 0);
const MIN = 60_000;
const HOUR = 3_600_000;

// ── Mocked context boundaries only (all attention hooks stay REAL) ────
const gatewayMock = vi.fn();
const sessionMock = vi.fn();
const questionsMock = vi.fn<() => QuestionsApi | null>();
// The view calls it once each time it is drawn, and nothing else does
const keptScroll = vi.fn();

// The microphone has tests of its own (desk/Dictation.test.tsx).
vi.mock('./desk/Dictation', () => ({ Dictation: () => null }));
vi.mock('./useKeptScroll', () => ({ useKeptScroll: () => keptScroll() }));
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => gatewayMock(),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => sessionMock(),
}));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useQuestionsContext: () => questionsMock(),
}));

interface SeededFixture {
  tasks: KanbanTask[];
  proposals: KanbanProposal[];
  cronsRaw: Record<string, unknown>[];
  cronRunsById: Record<string, Record<string, unknown>[]>;
  sessions: Session[];
  summaries: Record<string, Record<string, unknown>>;
  approvals: Record<string, unknown>[];
  asks: QuestionPrompt[];
}

function buildSeededFixture(now: number): SeededFixture {
  const agents = [
    { id: 'main', name: 'Nerve' },
    { id: 'forge', name: 'Forge' },
    { id: 'linus', name: 'Linus' },
    { id: 'scout', name: 'Scout' },
    { id: 'vergil', name: 'Vergil' },
    { id: 'atlas', name: 'Atlas' },
  ];

  // 60 tasks: 6 review, 4 failed, 6 running, 20 done today, 14 todo/backlog, 10 prior done
  const tasks: KanbanTask[] = [];
  for (let i = 0; i < 6; i++) {
    const ag = agents[(i % 4) + 1];
    const at = now - (10 + i * 5) * MIN;
    tasks.push({
      id: `task-review-${i}`,
      title: `Review PR #${410 + i}`,
      status: 'review',
      priority: i === 0 ? 'high' : 'normal',
      assignee: `agent:${ag.id}`,
      createdBy: 'operator',
      createdAt: at - 2 * HOUR,
      updatedAt: at,
      version: 2,
      labels: ['desk'],
      columnOrder: i,
      feedback: [],
      result: `Opened PR #${410 + i}.`,
      resultAt: at,
      run: { sessionKey: `agent:${ag.id}:subagent:review-${i}`, startedAt: at - 30 * MIN, endedAt: at, status: 'done' },
    });
  }
  for (let i = 0; i < 4; i++) {
    const ag = agents[(i % 4) + 1];
    const at = now - (6 + i * 7) * MIN;
    tasks.push({
      id: `task-failed-${i}`,
      title: `Deploy worker shard ${i + 1}`,
      status: 'todo',
      priority: 'high',
      assignee: `agent:${ag.id}`,
      createdBy: 'operator',
      createdAt: at - 2 * HOUR,
      updatedAt: at,
      version: 1,
      labels: ['ops'],
      columnOrder: 10 + i,
      feedback: [],
      run: { sessionKey: `agent:${ag.id}:subagent:fail-${i}`, startedAt: at - 15 * MIN, endedAt: at, status: 'error', error: 'Exit code 1' },
    });
  }
  for (let i = 0; i < 6; i++) {
    const ag = agents[(i % 3) + 1];
    const startedAt = now - (4 + i * 4) * MIN;
    tasks.push({
      id: `task-running-${i}`,
      title: `Benchmark partition ${i + 1}`,
      status: 'in-progress',
      priority: 'normal',
      assignee: `agent:${ag.id}`,
      createdBy: 'operator',
      createdAt: startedAt - HOUR,
      updatedAt: startedAt,
      version: 1,
      labels: ['perf'],
      columnOrder: 20 + i,
      feedback: [],
      run: { sessionKey: `agent:${ag.id}:subagent:task-run-${i}`, startedAt, status: 'running' },
    });
  }
  for (let i = 0; i < 20; i++) {
    const ag = agents[(i % 5) + 1];
    const at = now - (20 + i * 10) * MIN;
    tasks.push({
      id: `task-done-today-${i}`,
      title: `Ship increment #${100 + i}`,
      status: 'done',
      priority: 'normal',
      assignee: `agent:${ag.id}`,
      createdBy: 'operator',
      createdAt: at - HOUR,
      updatedAt: at,
      completedAt: at,
      resultAt: at,
      result: 'Verified and closed.',
      version: 2,
      labels: ['done'],
      columnOrder: 30 + i,
      feedback: [],
    });
  }
  for (let i = 0; i < 14; i++) {
    const ag = agents[(i % 5) + 1];
    tasks.push({
      id: `task-todo-${i}`,
      title: `Backlog item #${200 + i}`,
      status: i < 8 ? 'todo' : 'backlog',
      priority: 'normal',
      assignee: `agent:${ag.id}`,
      createdBy: 'operator',
      createdAt: now - 16 * HOUR,
      updatedAt: now - 15 * HOUR,
      version: 1,
      labels: [],
      columnOrder: 60 + i,
      feedback: [],
    });
  }
  for (let i = 0; i < 10; i++) {
    const ag = agents[(i % 5) + 1];
    const at = now - (24 + i) * HOUR;
    tasks.push({
      id: `task-old-done-${i}`,
      title: `Older task #${300 + i}`,
      status: 'done',
      priority: 'low',
      assignee: `agent:${ag.id}`,
      createdBy: 'operator',
      createdAt: at - HOUR,
      updatedAt: at,
      completedAt: at,
      resultAt: at,
      version: 2,
      labels: [],
      columnOrder: 80 + i,
      feedback: [],
    });
  }

  // 10 proposals
  const proposals: KanbanProposal[] = Array.from({ length: 10 }, (_, i) => {
    const agId = i < 4 ? 'forge' : i < 7 ? 'linus' : i < 9 ? 'scout' : 'vergil';
    return {
      id: `prop-${i}`,
      type: 'create',
      payload: { title: `Propose audit #${i + 1}` },
      sourceSessionKey: `agent:${agId}:main`,
      proposedBy: `agent:${agId}`,
      proposedAt: now - (12 + i * 3) * MIN,
      status: 'pending',
      version: 1,
    };
  });

  // 20 crons
  const cronsRaw: Record<string, unknown>[] = [];
  const cronRunsById: Record<string, Record<string, unknown>[]> = {};
  for (let i = 0; i < 20; i++) {
    const id = `cron-${i}`;
    const isFailed = i < 2;
    const ranToday = i < 12;
    const lastRunAtMs = ranToday ? now - (15 + i * 8) * MIN : now - (24 + i) * HOUR;
    cronsRaw.push({
      id,
      name: isFailed ? `Failing sync #${i + 1}` : `Sweep #${i + 1}`,
      enabled: true,
      schedule: { kind: 'cron', expr: '0 * * * *' },
      payload: { kind: 'agentTurn', message: 'check' },
      agentId: agents[(i % 4) + 1].id,
      state: {
        lastRunAtMs,
        nextRunAtMs: now + 30 * MIN,
        lastStatus: isFailed ? 'error' : 'ok',
        ...(isFailed ? { lastError: 'HTTP 502' } : {}),
      },
    });
    if (ranToday) {
      cronRunsById[id] = [{ ts: lastRunAtMs, runAtMs: lastRunAtMs, status: isFailed ? 'error' : 'ok', durationMs: 1200 }];
    }
  }

  // 30 sessions + summaries
  const sessions: Session[] = [];
  const summaries: Record<string, Record<string, unknown>> = {};
  for (let i = 0; i < 6; i++) {
    const ag = agents[i];
    const key = `agent:${ag.id}:main`;
    const isRunning = ag.id === 'main';
    const act = now - (3 + i * 6) * MIN;
    sessions.push({
      sessionKey: key,
      key,
      id: `sess-main-${ag.id}`,
      identityName: ag.name,
      label: ag.name,
      state: isRunning ? 'running' : 'idle',
      busy: isRunning,
      hasActiveRun: isRunning,
      updatedAt: act,
      lastActivityAt: act,
      ...(isRunning ? { startedAt: now - 5 * MIN } : {}),
    });
    summaries[key] = ag.id === 'scout'
      ? { status: 'ready', text: 'Scout checked staging.', updatedAt: act, lastSpeaker: 'agent', lastAt: act, judged: true, ask: 'Roll out canary to eu-west?' }
      : { status: 'ready', text: `${ag.name} synced.`, updatedAt: act, lastSpeaker: 'operator', lastAt: act, judged: true };
  }
  for (let i = 0; i < 6; i++) {
    const ag = agents[(i % 3) + 1];
    const key = `agent:${ag.id}:subagent:task-run-${i}`;
    sessions.push({
      sessionKey: key,
      key,
      id: `sess-tr-${i}`,
      parentSessionKey: `agent:${ag.id}:main`,
      state: 'running',
      busy: true,
      hasActiveRun: true,
      startedAt: now - (4 + i * 4) * MIN,
      updatedAt: now - MIN,
      lastActivityAt: now - MIN,
    });
  }
  for (let i = 0; i < 6; i++) {
    const ag = agents[(i % 3) + 1];
    const running = i < 3;
    const key = `agent:${ag.id}:subagent:worker-${i}`;
    const act = running ? now - (2 + i) * MIN : now - (40 + i * 10) * MIN;
    sessions.push({
      sessionKey: key,
      key,
      id: `sess-w-${i}`,
      parentSessionKey: `agent:${ag.id}:main`,
      state: running ? 'running' : 'idle',
      busy: running,
      hasActiveRun: running,
      startedAt: act - 10 * MIN,
      ...(running ? {} : { endedAt: act }),
      updatedAt: act,
      lastActivityAt: act,
    });
    summaries[key] = { status: 'ready', text: `Worker ${i}`, updatedAt: act, lastSpeaker: 'agent', lastAt: act, judged: true };
  }
  for (let i = 0; i < 6; i++) {
    const ag = agents[(i % 4) + 2];
    const key = `agent:${ag.id}:chat:topic-${i}`;
    const act = now - (9 + i * 6) * MIN;
    sessions.push({
      sessionKey: key,
      key,
      id: `sess-chat-${i}`,
      label: `Topic #${i + 1}`,
      state: 'idle',
      busy: false,
      updatedAt: act,
      lastActivityAt: act,
    });
    summaries[key] = i < 2
      ? { status: 'ready', text: 'Prepared migration plan.', updatedAt: act, lastSpeaker: 'agent', lastAt: act, judged: true, ask: `Confirm migration step #${i + 1}?` }
      : { status: 'ready', text: 'Synced notes.', updatedAt: act, lastSpeaker: 'operator', lastAt: act, judged: true };
  }
  for (let i = 0; i < 4; i++) {
    const key = `agent:main:cron:cron-${i + 2}:run:r1`;
    const act = now - (30 + i * 10) * MIN;
    sessions.push({ sessionKey: key, key, id: `sess-cr-${i}`, state: 'idle', busy: false, startedAt: act - 2 * MIN, endedAt: act, updatedAt: act, lastActivityAt: act });
  }
  for (let i = 0; i < 2; i++) {
    const ag = agents[i + 1];
    const key = `agent:${ag.id}:subagent:crash-${i}`;
    const act = now - (11 + i * 5) * MIN;
    sessions.push({
      sessionKey: key,
      key,
      id: `sess-crash-${i}`,
      parentSessionKey: `agent:${ag.id}:main`,
      state: 'failed',
      status: 'failed',
      busy: false,
      startedAt: act - 8 * MIN,
      endedAt: act,
      updatedAt: act,
      lastActivityAt: act,
      lastRunError: 'Gateway timeout',
    });
  }

  // 3 exec approvals
  const approvals = [0, 1, 2].map((i) => ({
    id: `appr-${i}`,
    approvalKind: 'exec',
    createdAtMs: now - (4 + i * 2) * MIN,
    expiresAtMs: now + 12 * MIN,
    request: {
      command: `systemctl reload service-${i}`,
      agentId: agents[i + 1].id,
      sessionKey: `agent:${agents[i + 1].id}:main`,
      allowedDecisions: ['allow-once', 'deny'],
    },
  }));

  // 2 ask_user prompts
  const asks: QuestionPrompt[] = [0, 1].map((i) => ({
    id: `ask-${i}`,
    agentId: i === 0 ? 'forge' : 'linus',
    sessionKey: i === 0 ? 'agent:forge:main' : 'agent:linus:main',
    createdAtMs: now - (3 + i * 3) * MIN,
    expiresAtMs: now + 12 * MIN,
    status: 'pending',
    questions: [
      {
        questionId: 'q1',
        header: `Choice ${i + 1}`,
        question: `Confirm rollout cadence #${i + 1}?`,
        options: [{ label: 'Canary' }, { label: 'Immediate' }],
      },
    ],
  }));

  return { tasks, proposals, cronsRaw, cronRunsById, sessions, summaries, approvals, asks };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeQuestionsApi(asks: QuestionPrompt[]): QuestionsApi {
  const prompts: Record<string, QuestionPrompt> = {};
  for (const p of asks) prompts[p.id] = p;
  const state: QuestionsState = {
    prompts,
    drafts: {},
    steps: {},
    submitting: {},
    errors: {},
    notices: {},
  };
  return {
    state,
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

describe('what the Desk may cost', () => {
  let fixture: SeededFixture;
  let tasksPayload: KanbanTask[];
  let proposalsDelayMs: number;
  let fetchCounts: Record<string, number>;
  let summaryRequestedKeys: string[];
  let rpcCounts: Record<string, number>;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW);
    localStorage.clear();

    fixture = buildSeededFixture(BASE_NOW);
    tasksPayload = fixture.tasks;
    proposalsDelayMs = 0;
    fetchCounts = {};
    summaryRequestedKeys = [];
    rpcCounts = {};

    const rpc = vi.fn(async (method: string) => {
      rpcCounts[method] = (rpcCounts[method] || 0) + 1;
      if (method === 'exec.approval.list') return { approvals: fixture.approvals };
      if (method === 'chat.send') return { status: 'ok', runId: 'r1' };
      return {};
    });
    const subscribe = vi.fn<(_cb: (ev: GatewayEvent) => void) => () => void>(() => () => {});
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe });

    const stableSessionValue = {
      sessions: fixture.sessions,
      sessionsLoading: false,
      agentStatus: {},
      streamedTokens: {},
      busyState: {},
    };
    sessionMock.mockReturnValue(stableSessionValue);

    const stableQuestionsApi = makeQuestionsApi(fixture.asks);
    questionsMock.mockReturnValue(stableQuestionsApi);

    origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('/api/kanban/tasks')) {
        fetchCounts.tasks = (fetchCounts.tasks || 0) + 1;
        return jsonResponse({ items: tasksPayload, total: tasksPayload.length, limit: 200, offset: 0, hasMore: false });
      }
      if (url.startsWith('/api/kanban/proposals')) {
        fetchCounts.proposals = (fetchCounts.proposals || 0) + 1;
        if (proposalsDelayMs > 0) {
          await new Promise((r) => setTimeout(r, proposalsDelayMs));
        }
        return jsonResponse({ proposals: fixture.proposals });
      }
      if (url === '/api/crons') {
        fetchCounts.crons = (fetchCounts.crons || 0) + 1;
        return jsonResponse({ ok: true, result: { jobs: fixture.cronsRaw } });
      }
      const cronRunMatch = url.match(/^\/api\/crons\/([^/]+)\/runs$/);
      if (cronRunMatch) {
        fetchCounts.cronRuns = (fetchCounts.cronRuns || 0) + 1;
        return jsonResponse({ ok: true, result: { entries: fixture.cronRunsById[decodeURIComponent(cronRunMatch[1])] ?? [] } });
      }
      if (url === '/api/attention/summaries') {
        fetchCounts.summaries = (fetchCounts.summaries || 0) + 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { sessionKeys?: string[] };
        const keys = body.sessionKeys ?? [];
        summaryRequestedKeys.push(...keys);
        const out: Record<string, unknown> = {};
        for (const k of keys) out[k] = fixture.summaries[k] ?? { status: 'empty' };
        return jsonResponse({ summaries: out });
      }
      if (url === '/api/attention/day-summary') {
        fetchCounts.daySummary = (fetchCounts.daySummary || 0) + 1;
        return jsonResponse({ summary: { status: 'ready', text: 'Two questions wait. Twenty tasks landed today.', updatedAt: BASE_NOW - 2 * MIN } });
      }
      if (url.startsWith('/api/attention/later')) {
        fetchCounts.later = (fetchCounts.later || 0) + 1;
        return jsonResponse({ later: [] });
      }
      if (url.startsWith('/api/attention/seen')) {
        fetchCounts.seen = (fetchCounts.seen || 0) + 1;
        return jsonResponse({ seen: [] });
      }
      return jsonResponse({});
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  /** How often the Desk was worked out and drawn. The clocks in it tick by themselves. */
  const timesDrawn = () => keptScroll.mock.calls.length;
  const startCounting = () => keptScroll.mockClear();

  async function flushAsync() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('is not drawn again by a poll that brings nothing new', async () => {
    render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    await flushAsync();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await flushAsync();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await flushAsync();
    expect(screen.getByTestId('attention-phone')).toBeTruthy();

    // Reset after initial load settles; trigger one steady 5s poll with realistic stagger
    proposalsDelayMs = 20;
    startCounting();
    const tasksBefore = fetchCounts.tasks ?? 0;
    const propsBefore = fetchCounts.proposals ?? 0;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await flushAsync();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });
    await flushAsync();

    expect(fetchCounts.tasks).toBeGreaterThan(tasksBefore);
    expect(fetchCounts.proposals).toBeGreaterThan(propsBefore);
    expect(timesDrawn()).toBe(0);
  });

  it('nor by two minutes of every other poll', async () => {
    render(
      <AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />,
    );
    await flushAsync();

    // Test specifically across a 30s approvals poll + 60s crons poll + 120s later/seen poll
    startCounting();
    const approvalsBefore = rpcCounts['exec.approval.list'] ?? 0;
    const cronsBefore = fetchCounts.crons ?? 0;
    const laterBefore = fetchCounts.later ?? 0;
    const seenBefore = fetchCounts.seen ?? 0;

    // Advance in 5s steps (separate commits, matching real browser macrotasks) across 120s
    for (let i = 0; i < 24; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushAsync();
    }

    expect(rpcCounts['exec.approval.list']).toBeGreaterThan(approvalsBefore);
    expect(fetchCounts.crons).toBeGreaterThan(cronsBefore);
    expect(fetchCounts.later).toBeGreaterThan(laterBefore);
    expect(fetchCounts.seen).toBeGreaterThan(seenBefore);
    expect(timesDrawn()).toBe(0);
  });

  it('is drawn at most twice when one source has changed, the shell that reads its counts included', async () => {
    const onOpen = vi.fn();

    // As the app does it: the shell reads the counts and draws the Desk
    function ShellWithFleet() {
      const fleet = useBoardFleet();
      return (
        <div data-fleet={fleet ? `${fleet.waiting}` : ''}>
          <AttentionView active compact={false} kanbanEnabled onOpen={onOpen} />
        </div>
      );
    }

    render(<ShellWithFleet />);
    await flushAsync();

    // Stagger proposals by 25ms (realistic network timing) and mutate ONLY 1 task
    proposalsDelayMs = 25;
    tasksPayload = fixture.tasks.map((t) =>
      t.id === 'task-todo-0'
        ? { ...t, status: 'review', updatedAt: BASE_NOW + 5_000, version: 2, result: 'Ready for review.' }
        : t,
    );

    startCounting();
    // Tasks resolves at +5000ms (triggers AttentionView commit + publishBoardFleet -> ShellWithFleet -> AttentionView)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await flushAsync();
    // Unchanged proposals resolves 25ms later (triggers yet another AttentionView commit)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });
    await flushAsync();

    expect(timesDrawn()).toBeLessThanOrEqual(2);
  });

  it('is not drawn for the focus of a press on a phone', async () => {
    render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    await flushAsync();

    const replyBtn = screen.getAllByRole('button', { name: 'Reply' })[0];
    expect(replyBtn).toBeTruthy();

    startCounting();
    act(() => {
      fireEvent.focusIn(replyBtn);
    });

    // Phones show no keys, so the focus changes nothing that is drawn
    expect(timesDrawn()).toBe(0);
  });

  it('measures no field that is empty', async () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const scrollHeightSpy = vi.fn(() => 44);
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get: scrollHeightSpy,
    });

    try {
      render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);
      await flushAsync();

      // An empty field needs no measuring
      expect(scrollHeightSpy).not.toHaveBeenCalled();
    } finally {
      if (desc) Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', desc);
      else delete (HTMLTextAreaElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    }
  });

  it('asks for no summary again when Reply is opened', async () => {
    render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    await flushAsync();

    const summariesBefore = fetchCounts.summaries ?? 0;
    startCounting();

    const replyBtn = screen.getAllByRole('button', { name: 'Reply' })[0];
    await act(async () => {
      fireEvent.focusIn(replyBtn);
      fireEvent.click(replyBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Clicking Reply on a chat ask whose summary is already loaded should NOT re-POST all sessions to /api/attention/summaries
    expect(fetchCounts.summaries ?? 0).toBe(summariesBefore);
    expect(timesDrawn()).toBeLessThanOrEqual(1);
  });

  it('draws only the time left every second, not the question it stands on', async () => {
    let reads = 0;
    // Drawing the question reads it, so the reads tell whether it was drawn
    const watched = fixture.asks.map((ask) => new Proxy({ ...ask, expiresAtMs: BASE_NOW + 100_000 }, {
      get(target, key, receiver) {
        reads += 1;
        return Reflect.get(target, key, receiver);
      },
    }));
    questionsMock.mockReturnValue(makeQuestionsApi(watched));
    render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    await flushAsync();
    const countdown = within(screen.getAllByTestId('attention-question-card')[0]).getByText(/^\d:\d\d left$/);
    const before = countdown.textContent;

    reads = 0;
    for (let s = 0; s < 3; s += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }
    expect(countdown.textContent).not.toBe(before);
    expect(reads).toBe(0);
  });

  it('reads and draws nothing while the tab is hidden', async () => {
    render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    await flushAsync();

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    const tasksBefore = fetchCounts.tasks ?? 0;
    const propsBefore = fetchCounts.proposals ?? 0;
    const approvalsBefore = rpcCounts['exec.approval.list'] ?? 0;
    startCounting();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await flushAsync();

    expect(fetchCounts.tasks ?? 0).toBe(tasksBefore);
    expect(fetchCounts.proposals ?? 0).toBe(propsBefore);
    expect(rpcCounts['exec.approval.list'] ?? 0).toBe(approvalsBefore);
    expect(timesDrawn()).toBe(0);
  });

  it('gathers nothing for the sentence of the day on a phone', async () => {
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);
    await flushAsync();

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    await act(async () => {
      // Trigger a single render via row toggle
      const toggle = screen.getAllByTestId('attention-row')[0];
      fireEvent.click(toggle);
    });

    // Phones have no sentence of the day, so nothing is gathered for one
    const dayFactsCalls = stringifySpy.mock.calls.filter(([arg]) => {
      if (!arg || typeof arg !== 'object') return false;
      return 'day' in arg && 'done' in arg && 'waiting' in arg;
    });
    expect(dayFactsCalls).toHaveLength(0);
  });

  it('asks for the summary of each chat once while it opens', async () => {
    render(<AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />);
    await flushAsync();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await flushAsync();

    // Client chunks requests by SUMMARY_CLIENT_BATCH_SIZE = 8, but must never re-fetch any key on gate open
    const unique = new Set(summaryRequestedKeys);
    expect(unique.size).toBeGreaterThan(0);
    expect(summaryRequestedKeys.length).toBe(unique.size);
  });

  it('is drawn once for a press on Dismiss', async () => {
    render(
      <AttentionView active compact={true} kanbanEnabled onOpen={vi.fn()} />,
    );
    await flushAsync();

    // Expand a review row first so Dismiss is visible on compact layout
    const reviewTitle = screen.getByText('Review PR #410 is ready to review');
    const toggleBtn = reviewTitle.closest('button')!;
    act(() => {
      fireEvent.click(toggleBtn);
    });
    await flushAsync();

    const dismissBtn = screen.getByRole('button', { name: 'Dismiss' });
    startCounting();
    // Real mobile tap sequence: pointerdown -> focusin -> click (in separate events)
    act(() => {
      fireEvent.pointerDown(dismissBtn);
      fireEvent.focusIn(dismissBtn);
    });
    act(() => {
      fireEvent.click(dismissBtn);
    });

    expect(timesDrawn()).toBeLessThanOrEqual(1);
  });

  it('reads a few chats at a time on the server, however many are asked for', async () => {
    vi.useRealTimers();
    let inFlight = 0;
    let maxInFlight = 0;
    const rpc = vi.fn(async (method: string) => {
      if (method !== 'chat.history') return {};
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return { messages: [] };
    });

    const service = createAttentionSummaries({ rpc });
    const keys = Array.from({ length: 50 }, (_, i) => `agent:main:chat:s${i}`);
    await service.get(keys);

    expect(maxInFlight).toBeLessThanOrEqual(8);
  });

  it('works nothing out while hidden, however fast a chat streams, and catches up when it is shown', async () => {
    const buildDayMod = await import('./today/buildDay');
    const buildSlotsMod = await import('./slots/buildWorkingSlots');
    const buildDaySpy = vi.spyOn(buildDayMod, 'buildDay');
    const buildSlotsSpy = vi.spyOn(buildSlotsMod, 'buildWorkingSlots');

    const { rerender } = render(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    await flushAsync();

    // Hide Desk (user switched to Chat).
    rerender(<AttentionView active={false} compact={false} kanbanEnabled onOpen={vi.fn()} />);
    await flushAsync();

    buildDaySpy.mockClear();
    buildSlotsSpy.mockClear();

    // Simulate 10 streaming token updates at 500ms cadence while Desk stays hidden.
    for (let tick = 1; tick <= 10; tick += 1) {
      sessionMock.mockReturnValue({
        sessions: fixture.sessions,
        sessionsLoading: false,
        agentStatus: { 'agent:main:main': { status: 'STREAMING', since: BASE_NOW } },
        streamedTokens: { 'agent:main:main': tick * 40 },
        busyState: { 'agent:main:main': true },
      });
      rerender(<AttentionView active={false} compact={false} kanbanEnabled onOpen={vi.fn()} />);
    }

    expect(buildDaySpy).not.toHaveBeenCalled();
    expect(buildSlotsSpy).not.toHaveBeenCalled();

    // Returning to Desk immediately resumes derivations with the latest context.
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    await flushAsync();
    expect(buildDaySpy).toHaveBeenCalled();
    expect(buildSlotsSpy).toHaveBeenCalled();
  });
});
