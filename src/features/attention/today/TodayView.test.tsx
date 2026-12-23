import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { Session } from '@/types';
import { EMPTY_QUESTIONS_STATE, type QuestionPrompt } from '@/features/questions/questionModel';
import type { QuestionsApi } from '@/features/questions/useQuestions';
import type { OpenTarget, SourceStatus } from '../types';
import type { ThreadSummary } from '../useAttentionSummaries';
import { jumpAttention, setAttentionSegment } from '../attentionSegment';
import { AttentionView } from '../AttentionView';
import { createInlineReplies } from '../useInlineReplies';
import type { AttentionActionsConfig } from '../useAttentionActions';
import { TodayView, type TodayParts, type TodayViewProps } from './TodayView';
import { TODAY_SECTIONS_KEY } from './todaySections';
import { buildBoard, chatKeysToday } from '../buildBoard';
import { useAttentionSummaries } from '../useAttentionSummaries';
import { useCronRuns } from '@/features/workspace/hooks/useCronRuns';
import { startOfLocalDay } from './buildDay';

const NOW = new Date(2026, 10, 28, 15, 0).getTime();
const HOUR = 3_600_000;
const at = (h: number, m = 0) => new Date(2026, 10, 28, h, m).getTime();
const SEGMENT_KEY = 'nerve:attention:segment';

type Polled = 'tasks' | 'proposals' | 'crons';

interface SourcesMock {
  tasks: KanbanTask[];
  proposals: never[];
  crons: CronJob[];
  sources: Record<Polled, SourceStatus>;
  refresh: () => void;
}

const sourcesMock = vi.fn<() => SourcesMock>();
const sessionMock = vi.fn(() => ({
  sessions: [] as Session[],
  sessionsLoading: false,
  agentStatus: {},
  busyState: {},
}));
const handlers = new Set<(event: { type: 'event'; event: string; payload: unknown }) => void>();
const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => (
  method === 'chat.send' ? { runId: params.idempotencyKey, status: 'started' } : {}
));
const subscribe = vi.fn((handler: (event: { type: 'event'; event: string; payload: unknown }) => void) => {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
});
const gatewayMock = vi.fn(() => ({ connectionState: 'connected' as string, rpc, subscribe }));
const questionsMock = vi.fn<() => QuestionsApi | null>(() => null);

interface SummariesArgs {
  active: boolean;
  sessionKeys: string[];
  signal: string;
}
const summariesMock = vi.fn<(args: SummariesArgs) => Record<string, ThreadSummary>>(() => ({}));

vi.mock('../useAttentionSummaries', () => ({
  useAttentionSummaries: (args: SummariesArgs) => summariesMock(args),
}));
vi.mock('../useAttentionSources', () => ({
  useAttentionSources: () => sourcesMock(),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => sessionMock(),
}));
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => gatewayMock(),
}));
vi.mock('@/features/questions/QuestionsContext', () => ({
  useQuestionsContext: () => questionsMock(),
}));

function task(overrides: Partial<KanbanTask> = {}): KanbanTask {
  const built: KanbanTask = {
    id: 't1',
    title: 'Fix the flaky retry test',
    status: 'done',
    priority: 'normal',
    assignee: 'agent:forge',
    createdBy: 'operator',
    createdAt: NOW - 20 * HOUR,
    updatedAt: at(14, 12),
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    result: 'Patched the retry backoff and reran the suite.',
    run: { sessionKey: 'agent:forge:main', startedAt: at(13), endedAt: at(14), status: 'done' },
    ...overrides,
  };
  // Fixtures pass their finish time as updatedAt; the store stamps completedAt on entering done.
  if (built.status === 'done' && !('completedAt' in overrides)) built.completedAt = built.updatedAt;
  return built;
}

function cron(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'c1',
    name: 'Morning brief',
    enabled: true,
    scheduleKind: 'cron',
    payloadKind: 'agentTurn',
    lastStatus: 'ok',
    lastRun: new Date(at(7)).toISOString(),
    ...overrides,
  };
}

const live = (): SourceStatus => ({ state: 'live', checkedAt: NOW });

function setSources(overrides: Partial<SourcesMock> = {}) {
  const value: SourcesMock = {
    tasks: [],
    proposals: [],
    crons: [],
    sources: { tasks: live(), proposals: live(), crons: live() },
    refresh: vi.fn(),
    ...overrides,
  };
  sourcesMock.mockReturnValue(value);
  return value;
}

const FORGE_MAIN: Session = { key: 'agent:forge:main', identityName: 'Forge', updatedAt: at(14, 30) };
const SUBAGENT: Session = {
  key: 'agent:forge:subagent:fix',
  label: 'fix-retry',
  spawnedBy: 'agent:forge:main',
  status: 'done',
  endedAt: at(13, 40),
  updatedAt: at(13, 40),
};

function setSessions(sessions: Session[]) {
  sessionMock.mockReturnValue({ sessions, sessionsLoading: false, agentStatus: {}, busyState: {} });
}

interface FetchPlan {
  runs?: Record<string, unknown[] | 'fail'>;
  day?: { status: string; text?: string; updatedAt?: number; stale?: boolean } | 'fail';
}

function stubFetch(plan: FetchPlan = {}) {
  const fetchMock = vi.fn(async (url: string) => {
    const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 502, json: async () => body });
    const runs = /^\/api\/crons\/([^/]+)\/runs$/.exec(url);
    if (runs) {
      const entries = plan.runs?.[decodeURIComponent(runs[1])] ?? [];
      if (entries === 'fail') return reply({ ok: false, error: 'gateway down' }, false);
      return reply({ ok: true, result: { entries, partial: false } });
    }
    if (/^\/api\/crons\/[^/]+\/run$/.exec(url)) return reply({ ok: true });
    if (url === '/api/attention/day-summary') {
      if (plan.day === 'fail') return reply({}, false);
      return reply({ summary: plan.day ?? { status: 'error' } });
    }
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderView(props: Partial<Parameters<typeof AttentionView>[0]> = {}) {
  const onOpen = vi.fn<(target: OpenTarget) => void>();
  const all = { active: true, compact: false, kanbanEnabled: true, onOpen, ...props };
  const utils = render(<AttentionView {...all} />);
  return { ...utils, onOpen };
}

function section(name: string) {
  return screen.getByRole('heading', { level: 2, name: new RegExp(`^${name}`) }).closest('section') as HTMLElement;
}

function rowFor(text: string) {
  return [...screen.queryAllByTestId('today-row'), ...screen.queryAllByTestId('today-chat'), ...screen.queryAllByTestId('today-cron-ok-row')]
    .find((row) => row.textContent?.includes(text)) as HTMLElement;
}

/** The row's own block: its toggle, its open detail and its reply. */
function blockOf(row: HTMLElement) {
  return (row.closest('[data-testid="today-chat-row"]') ?? row.closest('[data-testid="today-failing"]') ?? row.parentElement) as HTMLElement;
}

const NAMES = new Map([['main', 'Kim'], ['forge', 'Forge'], ['linus', 'Linus']]);
const LIVE_SOURCES = { tasks: live(), crons: live(), sessions: live() };

type HarnessProps = Partial<Omit<TodayViewProps, 'board' | 'counts' | 'summaries' | 'cronRuns'>> & {
  /** Titles of failing items the operator marked seen on Now. */
  seenFailing?: string[];
};

/** Today on its own, as the Attention view hands it its data: the board, its summaries and runs. */
function Harness({ seenFailing = [], ...props }: HarnessProps) {
  const [store] = useState(() => createInlineReplies({ rpc, subscribe } as unknown as Parameters<typeof createInlineReplies>[0]));
  const replies = {
    store,
    connected: true,
    connecting: false,
    nameOf: (key: string) => NAMES.get(key.split(':')[1]) ?? key.split(':')[1],
  };
  const tasks = props.tasks ?? [];
  const crons = props.crons ?? [];
  const sessions = props.sessions ?? [];
  const sources = props.sources ?? LIVE_SOURCES;
  const agentStatus = props.agentStatus ?? {};
  const busyState = props.busyState ?? {};
  // One clock for the view and everything handed to it.
  const now = props.now ?? NOW;
  const cronRuns = useCronRuns({ active: true, crons, cronsStatus: sources.crons, dayStart: startOfLocalDay(now) });
  const summaries = useAttentionSummaries({ active: true, sessionKeys: chatKeysToday(sessions, now), signal: '0' });
  const boardInput = {
    now,
    lastLook: null,
    tasks,
    proposals: [],
    crons,
    cronRuns: cronRuns.runs,
    sessions,
    agentStatus,
    busyState,
    sources: { tasks: sources.tasks, proposals: sources.tasks, crons: sources.crons, sessions: sources.sessions },
    summaries,
    agentNames: NAMES,
  };
  const unseen = buildBoard({ ...boardInput, seen: new Set() });
  const seen = new Set(unseen.lanes.failing.filter((item) => seenFailing.includes(item.title)).map((item) => item.key));
  const board = seen.size > 0 ? buildBoard({ ...boardInput, seen }) : unseen;
  return (
    <TodayView
      active
      compact={false}
      now={now}
      agentNames={NAMES}
      replies={replies}
      disconnectedSince={null}
      onOpen={() => {}}
      onRefresh={() => {}}
      refreshSignal={0}
      askedSummaries={new Set(chatKeysToday(sessions, now))}
      {...props}
      tasks={tasks}
      crons={crons}
      sessions={sessions}
      sources={sources}
      agentStatus={agentStatus}
      busyState={busyState}
      board={board}
      counts={{ failing: board.counts.failing, waiting: board.counts.waiting }}
      summaries={summaries}
      cronRuns={cronRuns}
    />
  );
}

function renderToday(props: HarnessProps = {}) {
  const onOpen = vi.fn<(target: OpenTarget) => void>();
  const onRefresh = vi.fn();
  const all = { onOpen, onRefresh, ...props };
  const utils = render(<Harness {...all} />);
  return { ...utils, onOpen, onRefresh, rerenderToday: (next: HarnessProps) => utils.rerender(<Harness {...all} {...next} />) };
}

const summaries = (map: Record<string, ThreadSummary>) => (args: SummariesArgs) => (
  Object.fromEntries(args.sessionKeys.filter((key) => map[key]).map((key) => [key, map[key]]))
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  handlers.clear();
  rpc.mockClear();
  setSessions([]);
  gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe });
  questionsMock.mockReturnValue(null);
  summariesMock.mockReset();
  summariesMock.mockImplementation(() => ({}));
  stubFetch();
});

afterEach(() => {
  setAttentionSegment('now');
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the phone board, one scroll', () => {
  it('holds the decision, what is in motion and what landed today on one page, with no tabs', () => {
    sessionMock.mockReturnValue({ sessions: [FORGE_MAIN], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    setSources({ tasks: [task({ status: 'review' }), task({ id: 't2', title: 'Ship notes' })] });
    renderView({ compact: true });
    expect(screen.queryByRole('group', { name: 'Attention view' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Today' })).toBeNull();
    const start = screen.getByRole('region', { name: 'Start here' });
    const done = screen.getByRole('heading', { level: 2, name: /^Done today/ });
    expect(start.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The date leads the page; Done today is open at its foot.
    expect(screen.getByText('Today, Sat 28 Nov')).toBeInTheDocument();
    expect(within(section('Done today')).getAllByTestId('today-row')).toHaveLength(1);
  });

  it('follows a request from outside the view, as the palette sends: it scrolls to what landed', () => {
    sessionMock.mockReturnValue({ sessions: [FORGE_MAIN], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    setSources({ tasks: [task()] });
    const scrolled = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
    try {
      renderView({ compact: true });
      expect(scrolled).not.toHaveBeenCalled();
      act(() => jumpAttention('today'));
      expect(scrolled.mock.contexts.at(-1)).toBe(document.getElementById('attention-completed'));
    } finally {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
      vi.unstubAllGlobals();
    }
  });

  it('still shows the whole board when storage cannot be read', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      setSources({ tasks: [task({ status: 'review' })] });
      renderView({ compact: true });
      expect(screen.getByRole('region', { name: 'Start here' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name: /^Done today/ })).toBeInTheDocument();
    } finally {
      getItem.mockRestore();
    }
  });

  it('gives the header and the all-clear card 44px targets', async () => {
    sessionMock.mockReturnValue({ sessions: [FORGE_MAIN], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation((args) => Object.fromEntries(args.sessionKeys.map((key) => [key, { status: 'empty' }])));
    setSources();
    renderView({ compact: true });
    expect(screen.getByRole('button', { name: 'Refresh' }).className).toContain('min-h-[2.933rem]');
    // All clear once the approvals list has answered too.
    const clear = await screen.findByTestId('attention-clear');
    expect(within(clear).getByRole('button', { name: 'Give Forge work' }).className).toContain('min-h-[44px]');
  });
});

describe('the desktop board', () => {
  it('shows Now and Today as one page, and a jump from the palette opens Chats today', () => {
    sessionMock.mockReturnValue({ sessions: [FORGE_MAIN], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    setSources({ tasks: [task()] });
    renderView();
    // No tabs; Today's Done sits in the rail beside Now's sections.
    expect(screen.queryByRole('group', { name: 'Attention view' })).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: /^Done today/ })).toBeInTheDocument();
    const earlier = section('Chats today');
    expect(within(earlier).queryAllByTestId('today-chat')).toHaveLength(0);

    act(() => jumpAttention('today'));
    expect(within(section('Chats today')).getAllByTestId('today-chat')).toHaveLength(1);
  });

  it('a completed filter holds only while both sides are there to pick from', () => {
    sessionMock.mockReturnValue({ sessions: [FORGE_MAIN], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    setSources({ tasks: [task()] });
    const { rerender } = renderView();
    const filter = screen.getByRole('group', { name: 'Completed filter' });
    expect(within(filter).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(filter).getByRole('button', { name: 'Chats' }));
    expect(screen.queryByRole('heading', { level: 2, name: /^Done today/ })).toBeNull();
    // The chosen filter is said, not only shown.
    expect(within(filter).getByRole('button', { name: 'Chats' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(filter).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'false');

    // Forge's chat goes to work, so only finished tasks are left: the filter goes, and Done comes back.
    sessionMock.mockReturnValue({ sessions: [FORGE_MAIN], sessionsLoading: false, agentStatus: {}, busyState: { [FORGE_MAIN.key]: true } } as never);
    rerender(<AttentionView active kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.queryByRole('group', { name: 'Completed filter' })).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: /^Done today/ })).toBeInTheDocument();
  });
});

describe('Today: facts and paragraph', () => {
  it('shows one line of facts, without cron runs ok, and a recovered failure is not failing', async () => {
    const fetchMock = stubFetch({
      runs: {
        c1: [{ ts: at(12, 3), status: 'ok' }, { ts: at(9), status: 'error', error: 'AccessDenied' }],
        c2: [{ ts: at(13), status: 'error', error: 'Timeout' }],
      },
      day: { status: 'ready', text: 'The nightly backup is failing. Forge fixed the retry test.' },
    });
    renderToday({
      sessions: [FORGE_MAIN],
      tasks: [task(), task({ id: 't2', title: 'Ship notes', feedback: [{ at: at(14, 20), by: 'agent:forge', note: 'Merged #458 as 5edad4f.' }], updatedAt: at(14, 20) })],
      crons: [cron({ lastRun: new Date(at(12, 3)).toISOString() }), cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error' })],
    });

    const facts = screen.getByTestId('today-facts');
    // What fails leads; the counts are the board's.
    await waitFor(() => expect(facts).toHaveTextContent('1 failing·1 chat·2 tasks done·1 PR merged'));
    expect(facts).not.toHaveTextContent('cron');
    expect(await screen.findByTestId('today-paragraph')).toHaveTextContent('The nightly backup is failing.');
    // No checked time on a normal day.
    expect(screen.queryByText(/Checked/)).toBeNull();

    const dayCall = fetchMock.mock.calls.find(([url]) => url === '/api/attention/day-summary');
    const body = JSON.parse(String((dayCall as unknown as [string, RequestInit])[1].body)) as { facts: { day: string; counts: unknown; done: string[]; failing: string[]; waiting: string[] } };
    expect(body.facts.counts).toEqual({ sessions: 1, done: 2, merged: 1, cronFailed: 1 });
    expect(body.facts.failing).toEqual(['Cron Nightly backup is failing: Timeout']);
    expect(body.facts.waiting).toEqual([]);
    expect(body.facts.done).toContain('14:20 PR #458 merged (Ship notes)');
    expect(body.facts.done.join('\n')).not.toContain('Morning brief');
  });

  it('counts only unseen failures once some are marked seen, and folds the seen ones under Seen (n)', async () => {
    const fetchMock = stubFetch({
      runs: {
        c2: [{ ts: at(13), status: 'error', error: 'Timeout' }],
        c3: [{ ts: at(13, 30), status: 'error', error: 'AccessDenied' }],
        c4: [{ ts: at(14), status: 'error', error: 'Quota' }],
      },
      day: { status: 'ready', text: 'The backup is failing.' },
    });
    renderToday({
      seenFailing: ['Nightly backup', 'Mail sync'],
      crons: [
        cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error' }),
        cron({ id: 'c3', name: 'Mail sync', lastRun: new Date(at(13, 30)).toISOString(), lastStatus: 'error' }),
        cron({ id: 'c4', name: 'Photo upload', lastRun: new Date(at(14)).toISOString(), lastStatus: 'error' }),
      ],
    });
    const failing = await screen.findByTestId('today-fact-failing');
    // The facts line and the Failing section say the same number: Now's, the unseen ones.
    expect(failing).toHaveTextContent('1 failing');
    expect(screen.getByTestId('today-failing-count')).toHaveTextContent('1');
    expect(within(section('Failing')).getAllByTestId('today-row').map((row) => row.textContent)).toEqual([expect.stringContaining('Photo upload')]);

    // The seen ones are folded, still failing and red when opened.
    const fold = within(section('Failing')).getByRole('button', { name: 'Seen (2)' });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(fold);
    expect(within(section('Failing')).getAllByTestId('today-row').map((row) => row.textContent)).toEqual([
      expect.stringContaining('Photo upload'),
      expect.stringContaining('Mail sync'),
      expect.stringContaining('Nightly backup'),
    ]);
    expect(within(section('Failing')).getAllByTestId('today-row')[1].querySelector('[data-state]')).toHaveAttribute('data-state', 'error');

    // The day paragraph's facts name only what the board still counts as failing.
    const dayCall = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => url === '/api/attention/day-summary');
      expect(call).toBeDefined();
      return call as unknown as [string, RequestInit];
    });
    const body = JSON.parse(String(dayCall[1].body)) as { facts: { failing: string[] } };
    expect(body.facts.failing).toEqual(['Cron Photo upload is failing: Quota']);
  });

  it('does not call a chat failing in the day paragraph once its failure is marked seen, and still does for one not seen', async () => {
    const fetchMock = stubFetch({ day: { status: 'ready', text: 'Forge had a rough day.' } });
    const failedRun = (key: string, label: string): Session => ({
      ...SUBAGENT, key: `agent:forge:subagent:${key}`, label, status: 'failed', startedAt: at(13), lastRunError: 'Rate limited',
    });
    renderToday({
      seenFailing: ['Wire web push'],
      sessions: [FORGE_MAIN, failedRun('push', 'Wire web push'), failedRun('docs', 'Index the docs')],
    });
    const dayCall = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => url === '/api/attention/day-summary');
      expect(call).toBeDefined();
      return call as unknown as [string, RequestInit];
    });
    const body = JSON.parse(String(dayCall[1].body)) as { facts: { failing: string[]; chats: string[] } };
    expect(body.facts.failing).toEqual(['Index the docs failed: Rate limited']);
    const chatLine = (title: string) => body.facts.chats.find((line) => line.startsWith(title));
    expect(chatLine('Index the docs')).toContain('failing');
    expect(chatLine('Wire web push')).toBeDefined();
    expect(chatLine('Wire web push')).not.toContain('failing');
  });

  it('keeps the Failing section, with its Seen fold, when every failure is marked seen', async () => {
    stubFetch({ runs: { c2: [{ ts: at(13), status: 'error', error: 'Timeout' }] } });
    renderToday({
      seenFailing: ['Nightly backup'],
      crons: [cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error' })],
    });
    await screen.findByTestId('today-failing-count');
    expect(screen.queryByTestId('today-fact-failing')).toBeNull();
    expect(screen.getByTestId('today-failing-count')).toHaveTextContent('0');
    expect(within(section('Failing')).queryAllByTestId('today-row')).toHaveLength(0);
    fireEvent.click(within(section('Failing')).getByRole('button', { name: 'Seen (1)' }));
    expect(within(section('Failing')).getAllByTestId('today-row')).toEqual([expect.objectContaining({ textContent: expect.stringContaining('Nightly backup') })]);
  });

  it('shows the facts alone when the paragraph cannot be written', async () => {
    stubFetch({ day: { status: 'error' } });
    renderToday({ tasks: [task()] });
    await waitFor(() => expect(screen.getByTestId('today-facts')).toHaveTextContent('0 chats·1 task done'));
    expect(screen.queryByTestId('today-paragraph')).toBeNull();
    expect(screen.queryByText('Summarizing the day...')).toBeNull();
  });

  it('orders the facts failing, waiting on you, then the day, and counts chats apart from the runs under them', async () => {
    stubFetch();
    const failedRun: Session = { ...SUBAGENT, key: 'agent:forge:subagent:push', label: 'Wire web push', status: 'failed', startedAt: at(13), lastRunError: 'Rate limited' };
    renderToday({
      sessions: [FORGE_MAIN, SUBAGENT, failedRun, { key: 'agent:kim:main', identityName: 'Kim', updatedAt: at(12) }],
      tasks: [
        task(),
        task({ id: 't2', title: 'Ship notes', feedback: [{ at: at(14, 20), by: 'agent:forge', note: 'Merged #458 as 5edad4f.' }], updatedAt: at(14, 20) }),
        task({ id: 'r1', title: 'Review the facade', status: 'review', run: undefined, resultAt: at(14) }),
      ],
    });
    await waitFor(() => expect(screen.getByTestId('today-facts'))
      .toHaveTextContent('1 failing·1 waiting on you·2 chats·2 runs·2 tasks done·1 PR merged'));
    // The failed run is the one failure, and it reads in the facts' failing count.
    expect(within(screen.getByTestId('today-facts')).getByTestId('today-fact-failing')).toHaveTextContent('1 failing');
  });

  it('shows the last paragraph muted, as of when it was written, while a new one is written', async () => {
    const written = at(13, 5);
    stubFetch({ day: { status: 'pending', text: 'Forge fixed the retry test.', updatedAt: written } });
    renderToday({ sessions: [FORGE_MAIN], tasks: [task()] });
    const paragraph = await screen.findByTestId('today-paragraph');
    expect(paragraph).toHaveClass('text-muted-foreground');
    expect(paragraph).toHaveAttribute('data-stale', 'true');
    expect(screen.getByTestId('today-paragraph-as-of')).toHaveTextContent('as of 13:05');
    expect(screen.getByTestId('today-paragraph-as-of')).toHaveClass('font-mono');
  });

  it("shimmers the paragraph's lines at the reading measure until the first one lands", async () => {
    stubFetch({ day: { status: 'pending' } });
    renderToday({ sessions: [FORGE_MAIN], tasks: [task()] });
    const shimmer = await screen.findByTestId('today-paragraph-shimmer');
    expect(shimmer).toHaveClass('max-w-[72ch]');
    expect(within(shimmer).getByRole('status')).toHaveTextContent('Summarizing the day...');
    expect(within(shimmer).getByTestId('summary-shimmer').children).toHaveLength(3);
    expect(screen.queryByTestId('today-paragraph')).toBeNull();
  });

  it('stops shimmering when the paragraph request fails', async () => {
    let fail: ((error: Error) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/attention/day-summary') return new Promise((_, reject) => { fail = reject; });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    }));
    renderToday({ sessions: [FORGE_MAIN], tasks: [task()] });
    // The request is out and the shimmer holds the paragraph's place.
    await waitFor(() => expect(fail).toBeDefined());
    expect(screen.getByTestId('today-paragraph-shimmer')).toBeInTheDocument();
    await act(async () => { fail!(new Error('offline')); });
    await waitFor(() => expect(screen.queryByTestId('today-paragraph-shimmer')).toBeNull());
    expect(screen.queryByTestId('today-paragraph')).toBeNull();
  });

  it('shows a paragraph the server could not write again as the previous reading too', async () => {
    stubFetch({ day: { status: 'ready', stale: true, text: 'Forge fixed the retry test.', updatedAt: at(13, 5) } });
    renderToday({ sessions: [FORGE_MAIN], tasks: [task()] });
    const paragraph = await screen.findByTestId('today-paragraph');
    expect(paragraph).toHaveClass('text-muted-foreground');
    expect(screen.getByTestId('today-paragraph-as-of')).toHaveTextContent('as of 13:05');
  });

  it('tells the desktop when no paragraph will fill its slot, and keeps the slot while one is written', async () => {
    const parts = (p: TodayParts) => (
      <>
        <span data-testid="no-paragraph">{String(p.noParagraph)}</span>
        {p.paragraph}
      </>
    );
    stubFetch({ day: { status: 'pending' } });
    const { unmount } = renderToday({ tasks: [task()], render: parts });
    await screen.findByText('Summarizing the day...');
    expect(screen.getByTestId('no-paragraph')).toHaveTextContent('false');
    unmount();

    stubFetch({ day: { status: 'error' } });
    renderToday({ tasks: [task()], render: parts });
    await waitFor(() => expect(screen.getByTestId('no-paragraph')).toHaveTextContent('true'));
  });

  it('shows a ready paragraph at full strength, with no time', async () => {
    stubFetch({ day: { status: 'ready', text: 'Forge fixed the retry test.', updatedAt: at(13, 5) } });
    renderToday({ sessions: [FORGE_MAIN], tasks: [task()] });
    const paragraph = await screen.findByTestId('today-paragraph');
    expect(paragraph).toHaveClass('text-foreground');
    expect(paragraph).not.toHaveAttribute('data-stale');
    expect(screen.queryByTestId('today-paragraph-as-of')).toBeNull();
  });

  it('does not ask for the paragraph while a source is still loading', async () => {
    const fetchMock = stubFetch({ day: { status: 'ready', text: 'Never asked.' } });
    renderToday({ sources: { ...LIVE_SOURCES, tasks: { state: 'loading' } } });
    expect(within(section('Done today')).getByText('Loading tasks.')).toBeInTheDocument();
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/attention/day-summary')).toBe(false);
  });

  it('filters Done to what a fact counts, the same fact clears it, and failing jumps to Failing', async () => {
    stubFetch({ runs: { c2: [{ ts: at(13), status: 'error', error: 'Timeout' }] } });
    renderToday({
      sessions: [FORGE_MAIN],
      tasks: [task(), task({ id: 't2', title: 'Ship notes', feedback: [{ at: at(14, 20), by: 'agent:forge', note: 'Merged #458 as 5edad4f.' }], updatedAt: at(14, 20) })],
      crons: [cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error' })],
    });
    await screen.findByTestId('today-failing');
    const titles = () => within(section('Done today')).queryAllByTestId('today-row').map((row) => row.textContent ?? '');

    const merged = screen.getByTestId('today-fact-merged');
    fireEvent.click(merged);
    expect(merged).toHaveAttribute('aria-pressed', 'true');
    expect(titles()).toEqual([expect.stringContaining('Ship notes')]);

    fireEvent.click(merged);
    expect(merged).toHaveAttribute('aria-pressed', 'false');
    expect(titles()).toHaveLength(2);

    // Failing is its own section, never inside Done; its fact is not a filter.
    expect(within(section('Failing')).getAllByTestId('today-row')).toEqual([expect.objectContaining({ textContent: expect.stringContaining('Nightly backup') })]);
    expect(screen.getByTestId('today-fact-failing')).not.toHaveAttribute('aria-pressed');

    fireEvent.click(screen.getByTestId('today-fact-done'));
    expect(titles()).toEqual([expect.stringContaining('Ship notes'), expect.stringContaining('Fix the flaky retry test')]);
    // Chats are never hidden by a Done filter.
    expect(within(section('Chats today')).getAllByTestId('today-chat')).toHaveLength(1);
    fireEvent.click(within(section('Done today')).getByRole('button', { name: 'Show all' }));
    expect(titles()).toHaveLength(2);
  });

  it('the chats fact opens Chats today and jumps to it', () => {
    localStorage.setItem(TODAY_SECTIONS_KEY, JSON.stringify({ desk: { chats: false } }));
    renderToday({ sessions: [FORGE_MAIN] });
    expect(within(section('Chats today')).queryAllByTestId('today-chat')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('today-fact-chats'));
    expect(within(section('Chats today')).getAllByTestId('today-chat')).toHaveLength(1);
  });
});

describe('Today: sections', () => {
  it('puts Chats in the wide column and Done in the rail, both open on desktop', () => {
    renderToday({ sessions: [FORGE_MAIN], tasks: [task()] });
    const grid = section('Chats today').closest('.attention-grid') as HTMLElement;
    expect(grid).not.toBeNull();
    expect(grid.contains(section('Done today'))).toBe(true);
    expect(section('Chats today').compareDocumentPosition(section('Done today')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(section('Done today')).getAllByTestId('today-row')).toHaveLength(1);
    expect(within(section('Chats today')).getAllByTestId('today-chat')).toHaveLength(1);
  });

  it('a Working chat on a phone says how long ago it last moved', () => {
    renderToday({ compact: true, sessions: [{ ...FORGE_MAIN, hasActiveRun: true }] });
    const forge = rowFor('Forge');
    expect(within(forge).getByTestId('today-turn')).toHaveTextContent('Working');
    expect(forge).toHaveTextContent(/30m ago/);
  });

  it('opens Chats and Done today on phones and desktop, with counts and 44px targets', () => {
    renderToday({ compact: true, sessions: [FORGE_MAIN], tasks: [task()] });
    expect(within(section('Chats today')).getAllByTestId('today-chat')).toHaveLength(1);
    const done = section('Done today');
    const header = within(done).getByRole('button', { expanded: true });
    expect(header.className).toContain('min-h-[2.933rem]');
    expect(within(done).getByTestId('today-done-count')).toHaveTextContent('1');
    const rows = within(done).getAllByTestId('today-row');
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].className.match(/min-h-\[(\d+)px\]/)![1])).toBeGreaterThanOrEqual(44);

    fireEvent.click(header);
    expect(within(done).queryAllByTestId('today-row')).toHaveLength(0);
  });

  it('remembers a toggled section per layout across reloads, and survives storage that throws', () => {
    const phone = renderToday({ compact: true, tasks: [task()] });
    fireEvent.click(within(section('Done today')).getByRole('button', { expanded: true }));
    expect(JSON.parse(localStorage.getItem(TODAY_SECTIONS_KEY)!)).toEqual({ phone: { done: false } });
    phone.unmount();

    const again = renderToday({ compact: true, tasks: [task()] });
    expect(within(section('Done today')).queryAllByTestId('today-row')).toHaveLength(0);
    again.unmount();

    // The desktop keeps its own default.
    const desk = renderToday({ tasks: [task()] });
    fireEvent.click(within(section('Chats today')).getByRole('button', { expanded: true }));
    desk.unmount();
    expect(JSON.parse(localStorage.getItem(TODAY_SECTIONS_KEY)!)).toEqual({ phone: { done: false }, desk: { chats: false } });

    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    renderToday({ compact: true, tasks: [task()] });
    const done = section('Done today');
    expect(within(done).getAllByTestId('today-row')).toHaveLength(1);
    fireEvent.click(within(done).getByRole('button', { expanded: true }));
    expect(within(done).queryAllByTestId('today-row')).toHaveLength(0);
    getItem.mockRestore();
    setItem.mockRestore();
  });

  it('keeps open rows while it stays mounted', () => {
    const view = renderToday({ tasks: [task()] });
    fireEvent.click(rowFor('Fix the flaky retry test'));
    view.rerenderToday({ active: false });
    view.rerenderToday({ active: true });
    expect(rowFor('Fix the flaky retry test')).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('Today: chats', () => {
  const KIM: Session = { key: 'agent:main:main', channel: 'telegram', updatedAt: at(14, 50) };
  const TUNA: Session = { key: 'agent:main:telegram:tuna:direct:42', channel: 'telegram', updatedAt: at(14, 40) };

  it("shimmers a chat's gist line while its summary is written, and shows the sentence once it lands", () => {
    summariesMock.mockImplementation(summaries({ 'agent:forge:main': { status: 'pending' } }));
    const { rerenderToday } = renderToday({ sessions: [FORGE_MAIN, KIM] });
    // Forge is being summarized; Kim's summary has not answered yet either: both wait in place.
    expect(within(rowFor('Forge')).getByTestId('summary-shimmer')).toHaveAttribute('aria-hidden', 'true');
    expect(within(rowFor('Forge')).queryByTestId('today-gist')).toBeNull();
    expect(within(rowFor('Kim')).getByTestId('summary-shimmer')).toBeInTheDocument();

    summariesMock.mockImplementation(summaries({
      'agent:forge:main': { status: 'ready', text: 'Forge patched the backoff. Tests pass.' },
      'agent:main:main': { status: 'error' },
    }));
    rerenderToday({ sessions: [FORGE_MAIN, KIM] });
    expect(within(rowFor('Forge')).getByTestId('today-gist')).toHaveTextContent('Forge patched the backoff.');
    expect(within(rowFor('Forge')).queryByTestId('summary-shimmer')).toBeNull();
    // An error never shimmers: the row simply has no gist.
    expect(within(rowFor('Kim')).queryByTestId('summary-shimmer')).toBeNull();
  });

  it('never shimmers a chat whose summary was not asked for', () => {
    summariesMock.mockImplementation(() => ({}));
    renderToday({ sessions: [FORGE_MAIN], askedSummaries: new Set() });
    expect(within(rowFor('Forge')).queryByTestId('summary-shimmer')).toBeNull();
  });

  it('asks every chat\'s summary in one call', () => {
    renderToday({ sessions: [KIM, FORGE_MAIN, SUBAGENT, TUNA] });
    const all = ['agent:forge:main', 'agent:forge:subagent:fix', 'agent:main:main', 'agent:main:telegram:tuna:direct:42'];
    expect(summariesMock.mock.calls.some(([args]) => [...args.sessionKeys].sort().join() === all.join())).toBe(true);
  });

  it('says what each chat is about in its first whole sentence, and whose turn it is', () => {
    const long = `Kim rewrote the deploy script for v1.6.0, moved the health check behind the restart and tested it on staging twice, so the rollback path is covered. ${'It also cleaned the logs. '.repeat(10)}Should it ship to production now?`;
    summariesMock.mockImplementation(summaries({
      'agent:main:main': { status: 'ready', text: 'Kim rewrote the deploy script. Should it ship?', lastSpeaker: 'agent', judged: true, ask: 'Should I ship the deploy script to production now?' },
      'agent:forge:main': { status: 'ready', text: 'Forge is fixing the retry test. It is still running.', lastSpeaker: 'operator', judged: true },
      'agent:forge:subagent:fix': { status: 'ready', text: 'Patched the backoff. Want me to also bump the timeout?', lastSpeaker: 'agent', judged: true, ask: 'Want me to also bump the timeout?' },
      'agent:main:telegram:tuna:direct:42': { status: 'ready', text: long, lastSpeaker: 'agent', judged: true },
    }));
    renderToday({
      sessions: [KIM, { ...FORGE_MAIN, hasActiveRun: true }, SUBAGENT, TUNA],
    });
    const chat = (text: string) => rowFor(text);

    // A chat that waits says what its agent asks.
    const kim = chat('Kim');
    expect(within(kim).getByTestId('today-gist')).toHaveTextContent('Should I ship the deploy script to production now?');
    expect(within(kim).getByTestId('today-turn')).toHaveTextContent('Waiting on you');
    expect(within(kim).getByText('Telegram')).toBeInTheDocument();

    expect(within(chat('Forge')).getByTestId('today-turn')).toHaveTextContent('Working');
    // A working chat says how long since it last moved, never a wall clock that reads as elapsed time.
    expect(within(chat('Forge')).getByTestId('today-chat-when')).toHaveTextContent(/^\d+[mh] ago$|^just now$/);
    expect(within(chat('Forge')).getByTestId('today-chat-when')).not.toHaveClass('text-live-text');
    expect(within(kim).getByTestId('today-chat-when')).toHaveTextContent(/^\d{2}:\d{2}$/);
    // The agent answered without asking anything: the first sentence of what happened, whole, and no marker.
    const tuna = chat('Kim on telegram');
    expect(within(tuna).getByTestId('today-gist')).toHaveTextContent(/^Kim rewrote the deploy script for v1\.6\.0, .* so the rollback path is covered\.$/);
    expect(within(tuna).queryByTestId('today-turn')).toBeNull();
    // A subagent's question is to its parent agent: it never waits, and having finished it folds away.
    fireEvent.click(screen.getByRole('button', { name: '1 run finished 13:40' }));
    const sub = chat('fix-retry');
    expect(within(sub).queryByTestId('today-turn')).toBeNull();
    expect(sub).toHaveTextContent('Finished 13:40');
  });

  it('marks a chat the Now board holds as waiting, naming why, without a row of its own', () => {
    renderToday({
      sessions: [FORGE_MAIN],
      tasks: [task({ status: 'review', run: { sessionKey: 'agent:forge:main', startedAt: at(13), endedAt: at(14), status: 'done' } })],
    });
    const row = rowFor('Forge');
    expect(within(row).getByTestId('today-turn')).toHaveTextContent('Waiting on you');
    expect(row).toHaveTextContent('Review on Now');
    expect(screen.getAllByTestId('today-chat')).toHaveLength(1);
    expect(screen.queryAllByTestId('today-row')).toHaveLength(0);
  });

  it('opens to the whole summary, and Reply on a waiting chat sends into it', async () => {
    const text = 'Kim drafted the release notes. It wants a yes before posting them. Should it post?';
    summariesMock.mockImplementation(summaries({ 'agent:main:main': { status: 'ready', text, lastSpeaker: 'agent', judged: true, ask: 'Should it post?' } }));
    const { onOpen } = renderToday({ sessions: [KIM] });
    const block = blockOf(rowFor('Kim'));
    fireEvent.click(within(block).getByRole('button', { name: 'Reply' }));
    const detail = within(block).getByTestId('today-row-detail');
    expect(within(detail).getByText(text)).toBeInTheDocument();
    expect(within(block).queryByTestId('today-gist')).toBeNull();
    const field = within(detail).getByRole('textbox', { name: 'Reply to Kim' });
    fireEvent.change(field, { target: { value: 'Yes, post them.' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(rpc.mock.calls.some(([method]) => method === 'chat.send')).toBe(true));
    const send = rpc.mock.calls.find(([method]) => method === 'chat.send')![1];
    expect(send.sessionKey).toBe('agent:main:main');
    expect(String(send.message)).toBe('Yes, post them.');
    expect(within(block).getByTestId('inline-reply')).toBeInTheDocument();

    fireEvent.click(within(detail).getByRole('button', { name: 'Open in chat' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: 'agent:main:main' });
  });

  it('folds a finished subagent under its parent, asks the parent, and never repeats it in Done', async () => {
    renderToday({ sessions: [FORGE_MAIN, SUBAGENT] });
    expect(within(section('Chats today')).getAllByTestId('today-chat')).toHaveLength(1);
    const fold = screen.getByRole('button', { name: '1 run finished 13:40' });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(fold);
    const chats = within(section('Chats today')).getAllByTestId('today-chat');
    expect(chats.map((row) => row.textContent)).toEqual([expect.stringContaining('Forge'), expect.stringContaining('fix-retry')]);
    expect(within(section('Done today')).queryAllByTestId('today-row')).toHaveLength(0);
    expect(within(section('Done today')).getByText('Nothing has finished yet today.')).toBeInTheDocument();

    const sub = rowFor('fix-retry');
    fireEvent.click(sub);
    const detail = within(blockOf(sub)).getByTestId('today-row-detail');
    fireEvent.click(within(detail).getByRole('button', { name: 'Ask Forge' }));
    const field = within(detail).getByRole('textbox', { name: 'Ask Forge' });
    fireEvent.change(field, { target: { value: 'Did it pass on CI?' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(rpc.mock.calls.some(([method]) => method === 'chat.send')).toBe(true));
    const send = rpc.mock.calls.find(([method]) => method === 'chat.send')![1];
    expect(send.sessionKey).toBe('agent:forge:main');
    expect(String(send.message)).toMatch(/^About the subagent "fix-retry" \(agent:forge:subagent:fix\), which finished at 13:40\.\n\nDid it pass on CI\?$/);
    expect(screen.getAllByTestId('inline-reply')).toHaveLength(1);
  });
});

describe('Today: done', () => {
  it('pins a failing cron with Run now, which runs through the actions it is given', async () => {
    const fetchMock = stubFetch({ runs: { c2: [{ ts: at(13), status: 'error', error: 'Timeout', summary: 'Gave up after 3 tries', durationMs: 65_000 }] } });
    const onDone = vi.fn();
    const actions: AttentionActionsConfig = { kanbanEnabled: true, onDone };
    renderToday({
      tasks: [task({ updatedAt: at(14, 30) })],
      crons: [cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error', nextRun: new Date(at(16)).toISOString() })],
      actions,
    });
    const failing = await screen.findByTestId('today-failing');
    // Still failing: its own Failing section above Done, never inside it.
    const rows = within(section('Failing')).getAllByTestId('today-row');
    expect(rows[0]).toHaveTextContent('Nightly backup');
    expect(rows[0]).toHaveTextContent('Failed 13:00');
    expect(within(section('Done today')).queryByText('Nightly backup')).toBeNull();
    expect(section('Failing').compareDocumentPosition(section('Done today')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(failing).getByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cron-failed', sourceId: 'c2' }), 'run-cron'));
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/crons/c2/run')).toBe(true);

    fireEvent.click(rows[0]);
    const detail = within(failing).getByTestId('today-row-detail');
    expect(detail).toHaveTextContent('Timeout');
    expect(detail).toHaveTextContent('Gave up after 3 tries');
    expect(detail).toHaveTextContent('Failed run 13:00 · took 1m 5s · next 16:00');
    expect(within(detail).getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    // Run now keeps its slot on the row while it is open.
    expect(within(failing).getAllByRole('button', { name: /Run now|Started|Starting/ })).toHaveLength(1);
  });

  it('without actions from the view, Run now refreshes Today when it lands', async () => {
    stubFetch({ runs: { c2: [{ ts: at(13), status: 'error' }] } });
    const { onRefresh } = renderToday({
      crons: [cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error' })],
    });
    fireEvent.click(within(await screen.findByTestId('today-failing')).getByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });

  it('says when a later check of a failed job was fine', async () => {
    stubFetch({ runs: { c1: [{ ts: at(9), status: 'error', error: 'Trigger script timed out' }] } });
    renderToday({
      crons: [cron({ scheduleKind: 'every', lastStatus: 'error', lastRun: new Date(at(9)).toISOString(), consecutiveErrors: 0, lastTriggerEvalAtMs: at(12, 10) })],
    });
    await waitFor(() => expect(rowFor('Morning brief')).toHaveTextContent('Failed 09:00, check at 12:10 was fine'));
    expect(screen.queryByTestId('today-failing')).toBeNull();
  });

  it('shows a failure that recovered as one quiet line', async () => {
    stubFetch({ runs: { c1: [
      { ts: at(12, 3), status: 'ok', deliveryStatus: 'delivered' },
      { ts: at(9), status: 'error', error: 'AccessDenied', deliveryStatus: 'not-delivered' },
    ] } });
    renderToday({ crons: [cron({ lastRun: new Date(at(12, 3)).toISOString() })] });
    await waitFor(() => expect(rowFor('Morning brief')).toBeDefined());
    expect(screen.queryByTestId('today-failing')).toBeNull();
    const rows = within(section('Done today')).getAllByTestId('today-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Failed 09:00, recovered 12:03');
    fireEvent.click(rows[0]);
    const failed = screen.getByTestId('today-row-detail');
    expect(failed).toHaveTextContent('Failed run 09:00');
    expect(failed).toHaveTextContent('Execution: Failed');
    expect(failed).not.toHaveTextContent('Execution: Completed');
    expect(failed).toHaveTextContent('Scheduler delivery: Not delivered');
    expect(failed).not.toHaveTextContent('Scheduler delivery: Delivered');
    expect(rows[0].querySelector('[data-state]')).toHaveAttribute('data-state', 'off');
  });

  it('shows all twelve receipts including an early failure, without assuming silent delivery', async () => {
    const runs = Array.from({ length: 12 }, (_, i) => ({
      ts: at(13 - i), runId: String(i), status: i === 11 ? 'error' : 'ok', triggerFired: false,
    }));
    stubFetch({ runs: { c1: runs } });
    renderToday({ crons: [cron({ lastRun: new Date(at(13)).toISOString() })] });
    const fold = await screen.findByTestId('today-crons-ok');
    fireEvent.click(within(fold).getByRole('button', { name: 'Cron receipts · 11 completed · 1 failed' }));
    fireEvent.click(within(fold).getByTestId('today-cron-ok-row'));
    const detail = within(fold).getByTestId('today-row-detail');
    expect(detail).toHaveTextContent('Trigger did not fire');
    expect(detail).toHaveTextContent('Scheduler delivery: Unknown');
    expect(detail).toHaveTextContent('Result: Unknown');
  });

  it('folds successful cron runs into one line that opens to a row per job with its last run', async () => {
    stubFetch({
      runs: {
        c1: [{ ts: at(7), status: 'ok', summary: 'Brief sent to Telegram', durationMs: 4_200, completionStatus: 'failed', deliveryStatus: 'not-delivered', result: { outcome: 'done' } }, { ts: at(6), status: 'ok' }],
        c3: [{ ts: at(14), status: 'ok' }],
      },
    });
    renderToday({
      crons: [cron({ nextRun: new Date(at(19)).toISOString() }), cron({ id: 'c3', name: 'Merge watch', lastRun: new Date(at(14)).toISOString() })],
    });
    const fold = await screen.findByTestId('today-crons-ok');
    const toggle = within(fold).getByRole('button', { name: 'Cron receipts · 3 completed' });
    expect(within(fold).queryAllByTestId('today-cron-ok-row')).toHaveLength(0);
    fireEvent.click(toggle);
    const jobs = within(fold).getAllByTestId('today-cron-ok-row');
    expect(jobs.map((row) => row.textContent)).toEqual([expect.stringContaining('Merge watch1 completed'), expect.stringContaining('Morning brief2 completed')]);
    fireEvent.click(jobs[1]);
    const detail = within(fold).getByTestId('today-row-detail');
    expect(within(detail).getByTestId('today-cron-output')).toHaveTextContent('Brief sent to Telegram');
    expect(detail).toHaveTextContent('Execution: Completed');
    expect(detail).toHaveTextContent('Result: Reported done · unverified');
    expect(detail).toHaveTextContent('Scheduler delivery: Not delivered');
    expect(detail).toHaveTextContent('Overall completion: failed');
    expect(detail).toHaveTextContent('Last run 07:00 · took 4s · next 19:00');
  });

  it('with only the cron line under Done, the heading has no count and the line starts where the chats\' titles start', async () => {
    stubFetch({ runs: { c1: [{ ts: at(7), status: 'ok' }] } });
    renderToday({ crons: [cron({ nextRun: new Date(at(19)).toISOString() })] });
    const fold = await screen.findByTestId('today-crons-ok');
    expect(within(section('Done today')).queryByTestId('today-done-count')).toBeNull();
    // 4px row inset + pane + gap: no time column above it to line up with.
    const toggle = within(fold).getByRole('button', { name: 'Cron receipts · 1 completed' });
    expect(toggle.style.paddingLeft).toBe(`${0.25 + 0.667 + 0.625}rem`);
  });

  it('prints a shared time once and lines an open row\'s detail up with its title', () => {
    renderToday({
      tasks: [task({ id: 'a', title: 'First', updatedAt: at(14, 12) }), task({ id: 'b', title: 'Second', updatedAt: at(14, 12) }), task({ id: 'c', title: 'Third', updatedAt: at(11) })],
    });
    const rows = within(section('Done today')).getAllByTestId('today-row');
    const clocks = rows.map((row) => row.querySelector('.font-mono')?.textContent);
    expect(clocks).toEqual(['14:12', '', '11:00']);
    fireEvent.click(rows[0]);
    const detail = within(blockOf(rows[0])).getByTestId('today-row-detail');
    // 4px row inset + time column + gap + pane + gap.
    expect(detail.style.paddingLeft).toBe(`${0.25 + 2.75 + 0.625 + 0.667 + 0.625}rem`);
  });

  it('a task carries the pull requests it merged, and Nudge goes to its agent', async () => {
    renderToday({
      sessions: [{ key: 'agent:linus:main', identityName: 'Linus', updatedAt: at(14) }],
      tasks: [task({
        assignee: undefined,
        run: undefined,
        result: undefined,
        feedback: [{ at: at(14, 12), by: 'agent:linus', note: 'Merged #456 as 8a0b787 (https://github.com/acme/app/pull/456). Closing card.' }],
      })],
    });
    const row = rowFor('Fix the flaky retry test');
    expect(row).toHaveTextContent('Linus · merged #456');
    expect(within(section('Done today')).getAllByTestId('today-row')).toHaveLength(1);
    fireEvent.click(row);
    const detail = within(blockOf(row)).getByTestId('today-row-detail');
    expect(within(detail).getByRole('link', { name: 'Open PR #456' })).toHaveAttribute('href', 'https://github.com/acme/app/pull/456');
    fireEvent.click(within(detail).getByRole('button', { name: 'Nudge' }));
    const field = within(detail).getByRole('textbox', { name: 'Nudge Linus' });
    fireEvent.change(field, { target: { value: 'Is the device test done?' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(rpc.mock.calls.some(([method]) => method === 'chat.send')).toBe(true));
    const send = rpc.mock.calls.find(([method]) => method === 'chat.send')![1];
    expect(send.sessionKey).toBe('agent:linus:main');
    expect(String(send.message)).toBe('About the task "Fix the flaky retry test", done at 14:12.\n\nIs the device test done?');
  });

  it('asks the thread summary of an open task row with the chats', () => {
    summariesMock.mockImplementation(summaries({ 'agent:forge:main': { status: 'ready', text: 'Forge patched the backoff.' } }));
    renderToday({ tasks: [task()] });
    expect(summariesMock.mock.calls.at(-1)![0].sessionKeys).toEqual([]);
    const row = rowFor('Fix the flaky retry test');
    fireEvent.click(row);
    expect(summariesMock.mock.calls.at(-1)![0].sessionKeys).toEqual(['agent:forge:main']);
    const detail = within(blockOf(row)).getByTestId('today-row-detail');
    expect(within(detail).getByText('Patched the retry backoff and reran the suite.')).toBeInTheDocument();
    expect(within(detail).getByText('Forge patched the backoff.')).toBeInTheDocument();
  });

  it('names each source that could not be read and never reads as an empty day', async () => {
    stubFetch({ runs: { c1: 'fail' } });
    const { onOpen } = renderToday({
      crons: [cron()],
      sources: { ...LIVE_SOURCES, tasks: { state: 'error', error: 'HTTP 500' } },
    });
    const done = section('Done today');
    expect(within(done).getByText('Tasks could not be read (HTTP 500).')).toBeInTheDocument();
    expect(await within(done).findByText('Cron runs could not be read (Morning brief).')).toBeInTheDocument();
    expect(within(done).queryByText('Nothing has finished yet today.')).toBeNull();
    expect(screen.getByText(/Tasks and Cron runs could not be read, so this day may be incomplete\./)).toBeInTheDocument();
    fireEvent.click(within(done).getByRole('button', { name: 'Open Tasks' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'source', source: 'tasks' });
  });

  it('says a quiet day is quiet once every source has answered', () => {
    renderToday();
    expect(within(section('Done today')).getByText('Nothing has finished yet today.')).toBeInTheDocument();
    expect(within(section('Chats today')).getByText('No chats yet today.')).toBeInTheDocument();
  });

  it('keeps an open row in place when a newer row arrives, and re-sorts once it closes', () => {
    const view = renderToday({ tasks: [task({ id: 'a', title: 'Older task', updatedAt: at(10) })] });
    fireEvent.click(rowFor('Older task'));
    view.rerenderToday({ tasks: [task({ id: 'a', title: 'Older task', updatedAt: at(10) }), task({ id: 'b', title: 'Newer task', updatedAt: at(14) })] });
    const titles = () => screen.getAllByTestId('today-row').map((row) => row.textContent ?? '');
    expect(titles()[0]).toContain('Older task');
    expect(titles()[1]).toContain('Newer task');
    expect(titles()[1]).toContain('New');
    fireEvent.click(rowFor('Older task'));
    expect(titles()[0]).toContain('Newer task');
  });
});

describe('Today: the working day and the rail', () => {
  it('an open Done row shows six lines of its detail at most, with Show all in place', () => {
    const long = Array.from({ length: 12 }, (_, index) => `Shipped part ${index + 1} of the mobile shell with its icons and theme colour.`).join(' ');
    renderToday({ tasks: [task({ result: long })] });
    const row = rowFor('Fix the flaky retry test');
    fireEvent.click(row);
    const detail = within(blockOf(row)).getByTestId('today-row-detail');
    const text = within(detail).getByText(long);
    expect(text.className).toContain('line-clamp-6');
    fireEvent.click(within(detail).getByRole('button', { name: 'Show all' }));
    expect(within(detail).getByText(long).className).not.toContain('line-clamp-6');
    // A short detail is shown whole, with nothing to open.
    cleanup();
    renderToday({ tasks: [task({ result: 'Patched it.' })] });
    fireEvent.click(rowFor('Fix the flaky retry test'));
    expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull();
  });

  it('before 04:00 the day is still the one before, and says so by its weekday', () => {
    // Saturday 01:30: the working day is Friday's.
    const lateNight = new Date(2026, 10, 28, 1, 30).getTime();
    renderToday({
      now: lateNight,
      hideHeading: false,
      tasks: [task({ title: 'Done before midnight', updatedAt: new Date(2026, 10, 27, 23, 10).getTime() })],
      sessions: [{ ...FORGE_MAIN, updatedAt: new Date(2026, 10, 27, 22, 40).getTime() }],
    });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Friday, 27 Nov');
    expect(screen.getByRole('heading', { level: 2, name: /^Done Friday/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: /^Chats Friday/ })).toBeInTheDocument();
    expect(rowFor('Done before midnight')).toBeTruthy();
    // A Friday-evening chat belongs to that day for the view and for the summaries it asks for.
    expect(rowFor('Forge')).toBeTruthy();
    expect(summariesMock.mock.calls.some(([args]) => args.sessionKeys.includes('agent:forge:main'))).toBe(true);
  });

  it('from 04:00 it is today again', () => {
    renderToday({ hideHeading: false });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Today, Sat 28 Nov');
    expect(screen.getByRole('heading', { level: 2, name: /^Done today/ })).toBeInTheDocument();
  });
});

describe('Today with the gateway lost', () => {
  it('keeps the view and says it is not connected', () => {
    localStorage.setItem(SEGMENT_KEY, 'today');
    setSources({ tasks: [task()] });
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe });
  questionsMock.mockReturnValue(null);
    const view = renderView();
    gatewayMock.mockReturnValue({ connectionState: 'disconnected', rpc, subscribe });
    view.rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(screen.getByText(/Not connected since/)).toBeInTheDocument();
    expect(within(section('Done today')).getAllByTestId('today-row')).toHaveLength(1);
  });
});

describe('Today: failing on a phone', () => {
  it('counts what the board fails, and the failing fact opens the Failing section', async () => {
    localStorage.setItem(TODAY_SECTIONS_KEY, JSON.stringify({ phone: { failing: false } }));
    stubFetch({ runs: { c2: [{ ts: at(13), status: 'error' }] } });
    renderToday({
      compact: true,
      sessions: [FORGE_MAIN, { ...SUBAGENT, status: undefined, endedAt: undefined }],
      agentStatus: { 'agent:forge:subagent:fix': { status: 'ERROR', since: at(14) } },
      crons: [cron({ id: 'c2', name: 'Nightly backup', lastRun: new Date(at(13)).toISOString(), lastStatus: 'error' })],
    });
    const failing = screen.getByTestId('today-fact-failing');
    expect(failing).toHaveTextContent('2 failing');
    expect(within(section('Failing')).queryAllByTestId('today-row')).toHaveLength(0);
    fireEvent.click(failing);
    expect(within(section('Failing')).getAllByTestId('today-row').map((row) => row.textContent)).toEqual([
      expect.stringContaining('fix-retry'),
      expect.stringContaining('Nightly backup'),
    ]);
    // The failing chat shows under its parent, red, and lifts its family.
    expect(within(section('Chats today')).getAllByTestId('today-chat').map((row) => row.textContent)).toEqual([
      expect.stringContaining('Forge'),
      expect.stringContaining('fix-retry'),
    ]);
  });
});

describe('Day Brief wiring and fault surfacing in AttentionView (D-05, D-46)', () => {
  function makeQuestionPrompt(overrides: Partial<QuestionPrompt> = {}): QuestionPrompt {
    return {
      id: 'q-kim',
      agentId: 'main',
      sessionKey: 'agent:main:main',
      createdAtMs: NOW - 5 * 60_000,
      expiresAtMs: NOW + 25 * 60_000,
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

  function stubAttentionFetch(dayHandler: (url: string, init?: RequestInit) => Promise<Response>) {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
      if (url === '/api/attention/later') return json({ later: [] });
      if (url === '/api/attention/seen') return json({ seen: [] });
      if (/^\/api\/crons\/[^/]+\/runs$/.test(url)) return json({ ok: true, result: { entries: [] } });
      if (url === '/api/attention/day-summary') return dayHandler(url, init);
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('D-05c: includes active ask_user prompts in dayFacts.waiting and excludes suppressed yieldsToPrompt stale chat asks', async () => {
    const kimMain: Session = { key: 'agent:main:main', identityName: 'Kim', updatedAt: at(14, 30) };
    setSessions([kimMain]);
    setSources({ tasks: [task()] });
    questionsMock.mockReturnValue(makeQuestionsApi([makeQuestionPrompt()]));
    summariesMock.mockImplementation(() => ({
      'agent:main:main': {
        status: 'ready',
        text: 'Prior turn summary.',
        updatedAt: NOW - 20 * 60_000,
        lastSpeaker: 'agent',
        lastAt: NOW - 20 * 60_000,
        judged: true,
        ask: 'Stale prior-turn question that must be suppressed.',
      },
    }));
    const fetchMock = stubAttentionFetch(async () => new Response(
      JSON.stringify({ summary: { status: 'ready', text: 'Kim asks about deploying.', updatedAt: NOW } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));

    renderView();
    const dayCall = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/attention/day-summary');
      expect(call).toBeDefined();
      return call!;
    });
    const body = JSON.parse(String(dayCall[1]?.body)) as { facts: { waiting: string[] } };
    expect(body.facts.waiting.some((line) => line.includes('Should Kim deploy the production build now?'))).toBe(true);
    expect(body.facts.waiting.some((line) => line.includes('Stale prior-turn question'))).toBe(false);
  });

  it('D-05d: waits until proposals, approvals, asks, and later finish loading before requesting Day Brief', async () => {
    const kimMain: Session = { key: 'agent:main:main', identityName: 'Kim', updatedAt: at(14, 30) };
    setSessions([kimMain]);
    sourcesMock.mockReturnValue({
      tasks: [],
      proposals: [],
      crons: [],
      sources: { tasks: live(), proposals: { state: 'loading' }, crons: live() },
      refresh: vi.fn(),
    });
    gatewayMock.mockReturnValue({
      connectionState: 'connected',
      rpc: vi.fn((method: string) => (method === 'exec.approval.list' ? new Promise(() => {}) : Promise.resolve({}))),
      subscribe,
    });
    summariesMock.mockImplementation(() => ({}));
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/attention/later') return new Promise<Response>(() => {});
      return new Response(JSON.stringify({ seen: [], summary: { status: 'ready', text: 'Premature brief.' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderView();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/attention/day-summary')).toBe(false);
  });

  it('D-46e: HTTP 500 on /api/attention/day-summary shows quiet SourceLine while preserving brief, and clears on recovery', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.setItem('nerve:attention:introduced', '1');
    setSessions([FORGE_MAIN]);
    setSources({ tasks: [task()] });
    summariesMock.mockImplementation(() => ({ 'agent:forge:main': { status: 'empty' } }));
    let dayMode: 'ok' | '500' | 'recovered' = 'ok';
    stubAttentionFetch(async () => {
      if (dayMode === '500') return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      const text = dayMode === 'recovered' ? 'Recovered brief.' : 'Initial brief.';
      return new Response(JSON.stringify({ summary: { status: 'ready', text, updatedAt: NOW } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    renderView();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByTestId('today-paragraph')).toHaveTextContent('Initial brief.');
    expect(screen.queryByTestId('attention-source-line')).toBeNull();

    dayMode = '500';
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByTestId('today-paragraph')).toHaveTextContent('Initial brief.');
    expect(screen.getByTestId('attention-source-line')).toHaveTextContent(/day brief/i);

    dayMode = 'recovered';
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
    expect(screen.getByTestId('today-paragraph')).toHaveTextContent('Recovered brief.');
    expect(screen.queryByTestId('attention-source-line')).toBeNull();
  });

  it('D-46f: initial 200 OK {} on /api/attention/day-summary stops shimmer and surfaces quiet SourceLine', async () => {
    localStorage.setItem('nerve:attention:introduced', '1');
    setSessions([FORGE_MAIN]);
    setSources({ tasks: [task()] });
    summariesMock.mockImplementation(() => ({ 'agent:forge:main': { status: 'empty' } }));
    stubAttentionFetch(async () => new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    renderView();
    await waitFor(() => {
      expect(screen.getByTestId('attention-source-line')).toHaveTextContent(/day brief/i);
    });
    expect(screen.queryByTestId('today-paragraph-shimmer')).toBeNull();
  });
});
