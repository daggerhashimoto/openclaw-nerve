import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { KanbanProposal } from '@/features/kanban/hooks/useProposals';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { Session } from '@/types';
import { formatClock } from './briefCopy';
import type { OpenTarget, SourceStatus } from './types';
import type { ThreadSummary } from './useAttentionSummaries';
import { AttentionView } from './AttentionView';
import { UNDO_WINDOW_MS } from './deferredActions';
import { publishBackgroundFleet, resetBoardFleet, useBoardFleet } from './boardFleet';
import { fleetWords, type FleetCounts } from '@/lib/paneState';
import { startOfWorkingDay } from './today/buildDay';
import { REPLY_TIMEOUT_MS, TIMEOUT_MESSAGE } from './useInlineReplies';

// Midday in most zones, so the 04:00 working day never splits the fixtures.
const NOW = Date.UTC(2026, 10, 27, 14, 22);
const MINUTE = 60_000;
const HOUR = 3_600_000;

type Polled = 'tasks' | 'proposals' | 'crons';

interface SourcesMock {
  tasks: KanbanTask[];
  proposals: KanbanProposal[];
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
const gatewayMock = vi.fn(() => ({ connectionState: 'connected' as string }));

interface SummariesArgs {
  active: boolean;
  sessionKeys: string[];
  signal: string;
}
const summariesMock = vi.fn<(args: SummariesArgs) => Record<string, ThreadSummary>>(() => ({}));

/** The board's own summaries request (the desktop's Today parts ask separately, for open Done rows). */
function boardSummaryCall(): SummariesArgs {
  return summariesMock.mock.calls.filter(([args]) => args.signal.split('|').length > 2).at(-1)![0];
}

vi.mock('./useAttentionSummaries', () => ({
  useAttentionSummaries: (args: SummariesArgs) => summariesMock(args),
}));
// The Later and Seen HTTP sync have their own tests (AttentionView.later.test.tsx, useLater.test.ts, useSeen.test.ts).
const NO_LATER = { entries: new Map(), status: { state: 'live' as const }, put: vi.fn(), bringBack: vi.fn(), reload: vi.fn() };
vi.mock('./useLater', () => ({ useLater: () => NO_LATER }));
vi.mock('./useSeen', async () => {
  const React = await import('react');
  const { addSeen, readSeen } = await import('./attentionStorage');
  return {
    useSeen: () => {
      const [seen, setSeen] = React.useState<ReadonlySet<string>>(readSeen);
      const mark = React.useCallback((keys: string[]) => { setSeen(addSeen(keys)); }, []);
      return { seen, status: { state: 'live' as const }, mark };
    },
  };
});
vi.mock('./today/useDaySummary', () => ({ useDaySummary: () => undefined }));
vi.mock('./useAttentionSources', () => ({
  useAttentionSources: () => sourcesMock(),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => sessionMock(),
}));
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => gatewayMock(),
}));

function task(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 't1',
    title: 'Fix the flaky retry test',
    status: 'review',
    priority: 'normal',
    assignee: 'agent:forge',
    createdBy: 'operator',
    createdAt: NOW - 20 * HOUR,
    updatedAt: NOW - 90 * MINUTE,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    result: 'Patched the retry backoff and reran the suite.',
    resultAt: NOW - 90 * MINUTE,
    run: {
      sessionKey: 'agent:forge:subagent:fix',
      startedAt: NOW - 3 * HOUR,
      endedAt: NOW - 90 * MINUTE,
      status: 'done',
    },
    ...overrides,
  };
}

function cron(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'c1',
    name: 'Morning brief',
    enabled: true,
    scheduleKind: 'cron',
    schedule: '0 7 * * *',
    payloadKind: 'agentTurn',
    lastStatus: 'ok',
    lastRun: new Date(NOW - HOUR).toISOString(),
    ...overrides,
  };
}

function live(): SourceStatus {
  return { state: 'live', checkedAt: NOW };
}

function allLive(): Record<Polled, SourceStatus> {
  return { tasks: live(), proposals: live(), crons: live() };
}

function setSources(overrides: Partial<SourcesMock> = {}) {
  const value: SourcesMock = {
    tasks: [],
    proposals: [],
    crons: [],
    sources: allLive(),
    refresh: vi.fn(),
    ...overrides,
  };
  sourcesMock.mockReturnValue(value);
  return value;
}

function renderView(props: Partial<Parameters<typeof AttentionView>[0]> = {}) {
  const onOpen = vi.fn<(target: OpenTarget) => void>();
  const all = { active: true, compact: false, kanbanEnabled: true, onOpen, ...props };
  const utils = render(<AttentionView {...all} />);
  return {
    ...utils,
    onOpen,
    rerenderWith: (next: Partial<typeof all>) => utils.rerender(<AttentionView {...all} onOpen={(target) => onOpen(target)} {...next} />),
  };
}

/** Fakes timers as well as the clock, for the undo window. */
function fakeTimers() {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
}

/** Lets `ms` pass (all of the undo window by default) and settles what it started. */
async function pass(ms = UNDO_WINDOW_MS) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** A fresh live answer from every polled source, checked now. */
function answered(): Record<Polled, SourceStatus> {
  const at = Date.now();
  return { tasks: { state: 'live', checkedAt: at }, proposals: { state: 'live', checkedAt: at }, crons: { state: 'live', checkedAt: at } };
}

/** Matches the innermost element whose whole text is `text`, across monospace clock spans. */
function hasText(text: string | RegExp) {
  const matches = (node: Element) => (
    typeof text === 'string' ? node.textContent === text : text.test(node.textContent ?? '')
  );
  return (_content: string, element: Element | null) => (
    Boolean(element) && matches(element!) && Array.from(element!.children).every((child) => !matches(child))
  );
}

/** The items in Needs you in DOM order: Start here plate and rows. */
function decideTitles(): string[] {
  const section = screen.getByRole('region', { name: 'Needs you' });
  return [...section.querySelectorAll<HTMLElement>('h3, [data-testid="attention-row-title"]')]
    .map((el) => el.textContent ?? '');
}

/** The whole row (toggle, actions, open detail) whose title is `title`. */
function itemOf(title: string): HTMLElement {
  const titleEl = screen.getAllByTestId('attention-row-title').find((el) => el.textContent === title);
  if (!titleEl) throw new Error(`No row titled ${title}`);
  return titleEl.closest('[data-testid="attention-item"]') as HTMLElement;
}

function toggleOf(title: string): HTMLElement {
  return within(itemOf(title)).getByTestId('attention-row');
}

function failedTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return task({
    id: 'f1',
    title: 'Rebuild the index',
    status: 'todo',
    result: undefined,
    run: {
      sessionKey: 'agent:forge:subagent:fix',
      startedAt: NOW - 3 * HOUR,
      endedAt: NOW - 2 * HOUR,
      status: 'error',
      error: 'Tests failed',
    },
    ...overrides,
  });
}

function runningTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return task({
    id: 'r1',
    title: 'Index the archive',
    status: 'in-progress',
    result: undefined,
    updatedAt: NOW - 10 * MINUTE,
    run: { sessionKey: 'agent:forge:subagent:index', startedAt: NOW - 10 * MINUTE, status: 'running' },
    ...overrides,
  });
}

function proposal(overrides: Partial<KanbanProposal> = {}): KanbanProposal {
  return {
    id: 'p1',
    type: 'create',
    payload: { title: 'Write release notes' },
    proposedBy: 'agent:kim',
    proposedAt: NOW - 3 * HOUR,
    status: 'pending',
    version: 1,
    ...overrides,
  };
}

function finishedTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return task({
    id: 'd1',
    title: 'Write the changelog',
    status: 'in-progress',
    result: 'Wrote it.',
    run: { sessionKey: 'agent:forge:subagent:log', startedAt: NOW - 2 * HOUR, endedAt: NOW - HOUR, status: 'done' },
    ...overrides,
  });
}

const FLEET = [
  { key: 'agent:forge:main', identityName: 'Forge', updatedAt: NOW - HOUR },
  { key: 'agent:kim:main', identityName: 'Kim', updatedAt: NOW - HOUR },
  { key: 'agent:tuna:main', identityName: 'Tuna', updatedAt: NOW - HOUR },
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  sessionMock.mockReturnValue({ sessions: [], sessionsLoading: false, agentStatus: {}, busyState: {} });
  gatewayMock.mockReturnValue({ connectionState: 'connected' });
  summariesMock.mockReset();
  summariesMock.mockImplementation(() => ({}));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AttentionView', () => {
  it('on desktop is the Switchboard: counts, Needs you and completed trail on the left, Working slots on the right', () => {
    sessionMock.mockReturnValue({
      sessions: FLEET,
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
    } as never);
    setSources({
      tasks: [task(), task({ id: 't2', title: 'Second review', resultAt: NOW - 20 * MINUTE }), failedTask(), runningTask(), finishedTask()],
      crons: [cron({ id: 'c2', name: 'Nightly backup', lastStatus: 'error', lastError: 'AccessDenied' })],
    });
    renderView();

    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('2 failing · 2 waiting on you · 1 working');
    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(headings.map((heading) => heading?.replace(/\d+$/, ''))).toEqual([
      'Needs you',
      'Done today',
      'Chats today',
      'Since you looked',
      'Working',
    ]);
    // No phone segment tabs and no bare clock on desktop: Refresh and shortcuts share the heading row.
    expect(screen.queryByRole('group', { name: 'Attention view' })).toBeNull();
    expect(screen.queryByTitle(`Checked ${formatClock(NOW)}`)).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
    // Working slots shows the active slot and collapses idle agents into one quiet footer.
    const slots = screen.getByRole('region', { name: 'Working' });
    expect(within(slots).getAllByTestId('working-slot')).toHaveLength(1);
    expect(within(slots).getByTestId('slot-idle-roster')).toHaveTextContent('2 idle:');
    // The Ask box docks after the board.
    const ask = screen.getByRole('region', { name: 'Ask the agent' });
    const since = screen.getByRole('region', { name: 'Since you looked' });
    expect(since.compareDocumentPosition(ask) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No "In the last 24 hours", no always-on caveat, no kickers.
    expect(screen.queryByText(/In the last 24 hours/)).toBeNull();
    expect(screen.queryByText(/session failures show from when this page opened/i)).toBeNull();
    expect(screen.queryByText('Then')).toBeNull();
    expect(screen.queryByText(/^Ranked/)).toBeNull();
    expect(screen.getByTestId('attention-needs-you-count')).not.toHaveAttribute('title');
  });

  it('says where things come from only when a source is not live', () => {
    setSources({ tasks: [task()], crons: [cron({ lastStatus: 'error', lastRun: new Date(NOW - HOUR).toISOString() })] });
    const { unmount } = renderView();
    expect(screen.queryByText(/tasks · live|crons · live|proposals · live/)).toBeNull();
    expect(screen.queryByText(/stale/)).toBeNull();
    unmount();

    setSources({ tasks: [task()], sources: { ...allLive(), tasks: { state: 'error', error: 'HTTP 503' } } });
    renderView();
    expect(screen.getByTestId('attention-source-line')).toHaveTextContent('Tasks (HTTP 503) could not be read, so this may be incomplete.');
    expect(within(screen.getByRole('region', { name: 'Start here' })).getByText(/stale/)).toBeInTheDocument();
  });

  it('names a running subagent in words, under its agent in Working slots', () => {
    sessionMock.mockReturnValue({
      sessions: [
        { key: 'agent:linus:main', identityName: 'Linus', updatedAt: NOW - HOUR },
        { key: 'agent:linus:subagent:abc', label: 'Research worker', updatedAt: NOW - 10 * MINUTE },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:linus:subagent:abc': true },
    } as never);
    setSources();
    renderView();

    const group = screen.getByTestId('slot-agent-group');
    expect(group).toHaveTextContent('Linus');
    expect(within(group).getByTestId('working-slot')).toHaveTextContent('Research worker');
    expect(screen.queryByText(/pick something you like/)).not.toBeInTheDocument();
    expect(screen.queryByText(/agent:linus/)).toBeNull();
  });

  it('a run that ended failed is one row in Needs you, counted in the heading, that opens its chat as its main action', () => {
    sessionMock.mockReturnValue({
      sessions: [
        { key: 'agent:linus:main', identityName: 'Linus', updatedAt: NOW - HOUR },
        {
          key: 'agent:linus:subagent:push',
          label: 'Wire web push',
          spawnedBy: 'agent:linus:main',
          status: 'failed',
          startedAt: NOW - 40 * MINUTE,
          endedAt: NOW - 20 * MINUTE,
          updatedAt: NOW - 20 * MINUTE,
          lastRunError: 'Rate limited by the provider',
        },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
    } as never);
    setSources();
    const { onOpen } = renderView();

    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 failing');
    const needsYou = screen.getByRole('region', { name: 'Needs you' });
    const lead = within(needsYou).getByRole('region', { name: 'Start here' });
    expect(lead).toHaveTextContent('Wire web push');
    expect(lead).toHaveTextContent('Rate limited by the provider');
    expect(screen.getAllByText('Wire web push')).toHaveLength(1);
    expect(screen.queryByText(/while this page was open/)).toBeNull();
    // No retry exists for a bare run: opening its chat is the main action on the promoted plate.
    const open = within(lead).getByRole('button', { name: 'Open in chat' });
    fireEvent.click(open);
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: 'agent:linus:subagent:push' });
    expect(within(lead).getByRole('button', { name: 'Later' })).toBeInTheDocument();
    expect(within(lead).getByRole('button', { name: 'Mark Wire web push seen' })).toBeInTheDocument();
  });

  it('falls back to the agent id when a root session carries placeholder identity text', () => {
    sessionMock.mockReturnValue({
      sessions: [
        { key: 'agent:linus:main', identityName: '_ (pick something you like) _', updatedAt: NOW - HOUR },
        { key: 'agent:linus:subagent:abc', label: 'Research worker', updatedAt: NOW - 10 * MINUTE },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:linus:subagent:abc': true },
    } as never);
    setSources();
    renderView();

    expect(screen.getByTestId('slot-agent-group')).toHaveTextContent('linus');
    expect(screen.queryByText(/pick something you like/)).not.toBeInTheDocument();
  });

  it('groups active slots by agent with idle agents collapsed below, and opens an agent main chat', () => {
    sessionMock.mockReturnValue({
      sessions: [
        ...FLEET,
        { key: 'agent:kim:telegram:direct:9', channel: 'telegram', updatedAt: NOW - MINUTE },
        { key: 'agent:forge:subagent:x1', label: 'kb-r1-1795864537794', updatedAt: NOW - MINUTE },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:kim:telegram:direct:9': true },
    } as never);
    setSources({ tasks: [runningTask({ run: { sessionKey: 'agent:forge:subagent:x1', startedAt: NOW - 32 * MINUTE, status: 'running' } })] });
    const { onOpen } = renderView();

    const groups = screen.getAllByTestId('slot-agent-group');
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveTextContent('Forge');
    expect(groups[0]).toHaveTextContent('Index the archive');
    expect(groups[0]).toHaveTextContent('32m');
    expect(groups[1]).toHaveTextContent('Kim');
    expect(groups[1]).toHaveTextContent('Replying on Telegram');
    const idleRoster = screen.getByTestId('slot-idle-roster');
    expect(idleRoster).toHaveTextContent('1 idle:');
    expect(idleRoster).toHaveTextContent('Tuna');
    for (const group of groups) expect(group.textContent).not.toMatch(/agent:|kb-/);
    // Names are set in the names face, in the agent's hue.
    const name = within(groups[0]).getByText('Forge');
    expect(name.className).toContain('font-display');
    expect(name.className).toContain('name-hued');
    expect(within(groups[1]).getByText('Kim').className).toContain('name-hued');

    fireEvent.click(within(groups[1]).getByRole('button', { name: "Open Kim's chat" }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: 'agent:kim:main' });
  });

  it('counts working slots from the session list run fields, as the top bar does', () => {
    sessionMock.mockReturnValue({
      sessions: [
        { key: 'agent:kim:main', identityName: 'Kim', label: 'Shaun (@shaunfi) id:42', lastChannel: 'telegram', status: 'running', hasActiveRun: true, startedAt: NOW - MINUTE },
        { key: 'agent:linus:main', identityName: 'Linus', hasActiveRun: true },
        { key: 'agent:tuna:main', identityName: 'Tuna', status: 'done' },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
    } as never);
    setSources();
    renderView();

    const groups = screen.getAllByTestId('slot-agent-group');
    expect(groups).toHaveLength(2);
    const kim = groups.find((group) => group.textContent?.includes('Kim'))!;
    expect(kim).toHaveTextContent('Replying on Telegram');
    expect(kim).toHaveTextContent('1m');
    expect(kim.textContent).not.toContain('Shaun');
    expect(groups.find((group) => group.textContent?.includes('Linus'))).toHaveTextContent('Main chat');
    expect(screen.getByTestId('slot-idle-roster')).toHaveTextContent('Tuna');
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('2 working');
  });

  it('a working slot renders its live MorphPane and names the tool it is on once', () => {
    sessionMock.mockReturnValue({
      sessions: [
        { key: 'agent:kim:main', identityName: 'Kim', totalTokens: 5_000 },
        // Working by the session list alone: no granular status says what the work is.
        { key: 'agent:linus:main', identityName: 'Linus', hasActiveRun: true },
      ],
      sessionsLoading: false,
      agentStatus: {
        // The gateway's description repeats the tool's name; the slot says it once.
        'agent:kim:main': { status: 'THINKING', toolName: 'exec', toolDescription: 'exec: gh pr list', toolSeq: 2, since: NOW - MINUTE },
      },
      busyState: {},
    } as never);
    setSources();
    renderView();

    const groups = screen.getAllByTestId('slot-agent-group');
    const kimSlot = within(groups.find((group) => group.textContent?.includes('Kim'))!).getByTestId('working-slot');
    expect(kimSlot.querySelector('.pane-morph')).toHaveAttribute('data-activity', 'tool');
    expect(within(kimSlot).getByText('exec')).toBeInTheDocument();
    expect(kimSlot).toHaveTextContent('gh pr list');
    expect(kimSlot.textContent).not.toContain('exec: gh pr list');

    const linusSlot = within(groups.find((group) => group.textContent?.includes('Linus'))!).getByTestId('working-slot');
    expect(linusSlot.querySelector('.pane-morph')).toBeNull();
    expect(linusSlot.querySelector('.pane[data-state="live"]')).not.toBeNull();
  });

  it('the pill in a writing slot stretches with the text it streams, which the session total does not report yet', () => {
    const context = (streamedTokens: Record<string, number>) => ({
      sessions: [{ key: 'agent:kim:main', identityName: 'Kim', totalTokens: 5_000 }],
      sessionsLoading: false,
      agentStatus: { 'agent:kim:main': { status: 'STREAMING', since: NOW - MINUTE } },
      streamedTokens,
      busyState: {},
    } as never);
    sessionMock.mockReturnValue(context({}));
    setSources();
    const view = renderView();
    const pill = () => screen.getByTestId('working-slot').querySelector<HTMLElement>('.pane-morph')!;
    expect(pill()).toHaveAttribute('data-activity', 'streaming');
    expect(pill().style.getPropertyValue('--pane-rate')).toBe('');

    sessionMock.mockReturnValue(context({ 'agent:kim:main': 40 }));
    view.rerenderWith({});

    expect(Number(pill().style.getPropertyValue('--pane-rate'))).toBeGreaterThan(0.5);
  });

  it('a running channel chat counts from its list status too', () => {
    sessionMock.mockReturnValue({
      sessions: [
        { key: 'agent:kim:main', identityName: 'Kim' },
        { key: 'agent:kim:telegram:direct:9', channel: 'telegram', status: 'running' },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
    } as never);
    setSources();
    renderView();
    expect(screen.getByTestId('working-slot')).toHaveTextContent('Replying on Telegram');
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 working');
  });

  it('a review with no assignee is named after the agent whose session ran it', () => {
    sessionMock.mockReturnValue({ sessions: [{ key: 'agent:linus:main', identityName: 'Linus' }], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    setSources({
      tasks: [
        task(),
        task({
          id: 't2',
          title: 'Check the backup log',
          assignee: undefined,
          resultAt: NOW - HOUR,
          run: { sessionKey: 'agent:linus:main', childSessionKey: 'agent:linus:subagent:bk', startedAt: NOW - 2 * HOUR, endedAt: NOW - HOUR, status: 'done' },
        }),
      ],
    });
    renderView();
    expect(itemOf('Check the backup log')).toHaveTextContent('Linus · 1h · Review');
  });

  it('on phones the date and Refresh take one row and the counts their own line, with titles over two lines', () => {
    setSources({ tasks: [task(), task({ id: 't2', title: 'A long review title that needs more than one line on a phone', resultAt: NOW - 20 * MINUTE })] });
    const { unmount } = renderView({ compact: true });
    const heading = screen.getByRole('heading', { level: 1 });
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    // One scroll: no tabs, the date and Refresh first, the counts under them.
    expect(screen.queryByRole('group', { name: 'Attention view' })).toBeNull();
    expect(refresh.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(refresh.parentElement).toHaveTextContent(/^Today, /);
    expect(heading).toHaveAccessibleName('2 waiting on you');
    const title = within(itemOf('A long review title that needs more than one line on a phone')).getByTestId('attention-row-title');
    expect(title.className).toContain('line-clamp-2');
    expect(title.className).not.toContain('truncate');
    expect(itemOf('A long review title that needs more than one line on a phone').querySelector('svg.lucide-chevron-right')).toBeNull();
    unmount();

    // The desktop keeps the counts first on one row, with Refresh after them and no tabs.
    renderView();
    const deskHeading = screen.getByRole('heading', { level: 1 });
    expect(deskHeading.compareDocumentPosition(screen.getByRole('button', { name: 'Refresh' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Attention view' })).toBeNull();
  });

  it('a quiet task run is marked on its agent slot and can be stopped with a confirm', async () => {
    fakeTimers();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    const value = setSources({
      tasks: [runningTask({ updatedAt: NOW - 5 * HOUR, run: { sessionKey: 'agent:forge:subagent:index', startedAt: NOW - 5 * HOUR, status: 'running' } })],
    });
    const { onOpen } = renderView();

    const group = screen.getByTestId('slot-agent-group');
    const slot = within(group).getByTestId('working-slot');
    expect(slot).toHaveAttribute('data-slot-state', 'quiet');
    expect(slot).toHaveTextContent('quiet 5h');
    // Gone quiet is not a failure.
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveAccessibleName(/failing/);

    // The board reads the seen list on its own; only the abort is the Stop.
    const urls = () => (fetchMock.mock.calls as unknown as [string][]).map(([url]) => url);
    fireEvent.click(within(group).getByRole('button', { name: 'Stop' }));
    expect(urls()).not.toContain('/api/kanban/tasks/r1/abort');
    fireEvent.click(within(group).getByRole('button', { name: 'Confirm' }));
    // The slot says what will happen and offers Undo until the window closes.
    expect(within(group).getByTestId('attention-receipt')).toHaveTextContent('Stopped ‘Index the archive’');
    expect(urls()).not.toContain('/api/kanban/tasks/r1/abort');
    await pass();
    expect(value.refresh).toHaveBeenCalledTimes(1);
    expect(urls()).toContain('/api/kanban/tasks/r1/abort');
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('Start here is a warm plate with the full summary, real evidence and the agent name', () => {
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation(() => ({ 'agent:forge:subagent:fix': { status: 'ready', text: 'You asked for a retry fix. Forge patched it and waits for review.' } }));
    setSources({ tasks: [task({ result: 'Patched the retry backoff. https://github.com/acme/app/pull/460' })] });
    const { onOpen } = renderView();

    const start = screen.getByRole('region', { name: 'Start here' });
    expect(start.className).toContain('plate-operator');
    expect(within(start).getByRole('heading', { level: 3 })).toHaveTextContent('Fix the flaky retry test');
    expect(within(start).getByText('Forge')).toHaveClass('font-display');
    const summary = within(start).getByText('You asked for a retry fix. Forge patched it and waits for review.');
    expect(summary.className).toContain('text-foreground');
    expect(summary.className).toContain('max-w-[72ch]');
    expect(within(start).queryByText(/What happened/)).toBeNull();
    expect(within(start).queryByText('No evidence attached')).toBeNull();
    expect(within(start).getByText(/Patched the retry backoff/)).toBeInTheDocument();
    expect(within(start).getByRole('link', { name: 'PR #460' })).toHaveAttribute('href', 'https://github.com/acme/app/pull/460');

    fireEvent.click(within(start).getByRole('button', { name: 'Open review' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'task', id: 't1' });
    fireEvent.click(within(start).getByRole('button', { name: 'Run session' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: 'agent:forge:subagent:fix' });
  });

  it('shows no evidence line when an item carries none', () => {
    setSources({ proposals: [proposal()] });
    renderView();
    const start = screen.getByRole('region', { name: 'Start here' });
    expect(within(start).queryByTestId('attention-evidence')).toBeNull();
    expect(within(start).queryByText('No evidence attached')).toBeNull();
  });

  describe('a review whose agent reported in a note', () => {
    const NOTE = [
      '## Ready for review',
      '',
      'The retry waits **twice as long** each time. Opened [PR #460](https://github.com/acme/app/pull/460).',
      '',
      ...Array.from({ length: 12 }, (_, i) => `- Point ${i + 1}`),
    ].join('\n');
    const noted = (overrides: Partial<KanbanTask> = {}) => task({
      result: undefined, resultAt: undefined, run: undefined, reviewAt: NOW - HOUR, assignee: undefined,
      feedback: [
        { at: NOW - 3 * HOUR, by: 'agent:forge', note: 'Started on it.' },
        { at: NOW - 2 * HOUR, by: 'agent:kim', note: NOTE },
        { at: NOW - 90 * MINUTE, by: 'operator', note: 'Mind the logs.' },
      ],
      ...overrides,
    });

    beforeEach(() => {
      sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    });

    it('shows it on the plate as Markdown, under who wrote it and when, held to six lines until Show all', async () => {
      setSources({ tasks: [noted()] });
      renderView();
      const evidence = within(screen.getByRole('region', { name: 'Start here' })).getByTestId('attention-evidence');
      expect(evidence).toHaveTextContent('Note from Kim · 2h ago');
      expect(await within(evidence).findByRole('heading', { name: 'Ready for review' })).toBeInTheDocument();
      expect(within(evidence).getByText('twice as long').tagName).toBe('STRONG');
      expect(evidence).not.toHaveTextContent(/Started on it|Mind the logs/);

      const body = evidence.querySelector('.msg-body')!;
      expect(body).toHaveAttribute('data-clamped');
      expect(body.className).toContain('overflow-hidden');
      fireEvent.click(within(evidence).getByRole('button', { name: 'Show all' }));
      expect(body).not.toHaveAttribute('data-clamped');
      expect(body.className).not.toContain('overflow-hidden');
      expect(within(evidence).getByRole('button', { name: 'Show less' })).toBeInTheDocument();
    });

    it('shows its first sentence in plain words on a closed row, and the note once it opens', () => {
      setSources({ tasks: [task(), noted({ id: 't2', title: 'Second review' })] });
      renderView();
      const row = itemOf('Second review');
      expect(within(row).getByTestId('attention-row-text')).toHaveTextContent(/^The retry waits twice as long each time\.$/);
      expect(row).toHaveTextContent('PR #460');
      expect(row).not.toHaveTextContent('Note from');
      fireEvent.click(within(row).getByTestId('attention-row'));
      expect(within(row).getByTestId('attention-evidence')).toHaveTextContent('Note from Kim · 2h ago');
    });

    it('on a phone keeps that sentence on the lead card while Details is closed', () => {
      setSources({ tasks: [noted(), task({ id: 't2', title: 'Second review', resultAt: NOW - 20 * MINUTE, reviewAt: NOW - 20 * MINUTE })] });
      renderView({ compact: true });
      const lead = screen.getByRole('region', { name: 'Start here' });
      expect(within(lead).getByTestId('attention-lead-line')).toHaveTextContent(/^The retry waits twice as long each time\.$/);
      expect(within(lead).queryByTestId('attention-evidence')).toBeNull();
      fireEvent.click(within(lead).getByRole('button', { name: 'Details' }));
      expect(within(lead).queryByTestId('attention-lead-line')).toBeNull();
      expect(within(lead).getByTestId('attention-evidence')).toHaveTextContent('Note from Kim · 2h ago');
    });
  });

  it('action tiers: one warm button on the plate, outline main actions on rows, muted text for the rest', () => {
    setSources({
      tasks: [task(), task({ id: 't2', title: 'Second review', resultAt: NOW - 20 * MINUTE }), failedTask()],
    });
    renderView();

    const start = screen.getByRole('region', { name: 'Start here' });
    const approve = within(start).getByRole('button', { name: 'Approve' });
    expect(approve.className).toContain('bg-primary');
    const reject = within(start).getByRole('button', { name: 'Request changes' });
    expect(reject.className).toContain('text-muted-foreground');
    expect(reject.className).toContain('underline');
    expect(reject.className).not.toContain('bg-primary');

    const filled = screen.getAllByRole('button').filter((button) => button.className.includes('bg-primary'));
    expect(filled).toEqual([approve]);

    for (const title of ['Second review', 'Rebuild the index']) {
      const main = within(itemOf(title)).getByRole('button', { name: title === 'Second review' ? 'Approve' : 'Retry' });
      expect(main.className).toContain('border-input');
      expect(main.className).toContain('text-foreground');
      expect(main.className).not.toContain('shell-chip');
      expect(main.className).not.toContain('bg-primary');
    }
    // A failure keeps Open beside its main action.
    expect(within(itemOf('Rebuild the index')).getByRole('button', { name: 'Open task' }).className).toContain('underline');
  });

  it('rows open in place with the summary, evidence, every action, Reply and an explicit Open', () => {
    summariesMock.mockImplementation(() => ({ 'agent:forge:subagent:second': { status: 'ready', text: 'Forge tidied the changelog.' } }));
    setSources({
      tasks: [
        task(),
        task({
          id: 't2',
          title: 'Second review',
          resultAt: NOW - 20 * MINUTE,
          result: 'Tidied the changelog.',
          run: { sessionKey: 'agent:forge:subagent:second', startedAt: NOW - HOUR, endedAt: NOW - 20 * MINUTE, status: 'done' },
        }),
      ],
    });
    const { onOpen } = renderView();

    const toggle = toggleOf('Second review');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(itemOf('Second review')).queryByTestId('attention-row-detail')).toBeNull();
    // Collapsed: title, then agent, age and kind; the main action stays in reach.
    expect(itemOf('Second review')).toHaveTextContent('forge · 20m · Review');

    fireEvent.click(toggle);
    expect(onOpen).not.toHaveBeenCalled();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const detail = within(itemOf('Second review')).getByTestId('attention-row-detail');
    expect(within(detail).getByText('Forge tidied the changelog.')).toBeInTheDocument();
    expect(within(detail).getByText('Tidied the changelog.')).toBeInTheDocument();
    // The main action keeps its slot on the row; the others sit under the evidence.
    expect(within(detail).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(itemOf('Second review')).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(within(detail).getByRole('button', { name: 'Request changes' })).toBeInTheDocument();
    expect(within(detail).getByRole('button', { name: 'Reply' })).toBeInTheDocument();
    fireEvent.click(within(detail).getByRole('button', { name: 'Open review' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'task', id: 't2' });

    fireEvent.click(toggle);
    expect(within(itemOf('Second review')).queryByTestId('attention-row-detail')).toBeNull();
  });

  it('rows open in place on phones too, with 44px targets', () => {
    setSources({ tasks: [task(), task({ id: 't2', title: 'Second review', resultAt: NOW - 20 * MINUTE }), failedTask()] });
    const { onOpen } = renderView({ compact: true });

    for (const row of screen.getAllByTestId('attention-row')) {
      expect(row.tagName).toBe('BUTTON');
      expect(row.className).toContain('min-h-[60px]');
    }
    expect(within(itemOf('Second review')).getByRole('button', { name: 'Approve' }).className).toContain('min-h-[44px]');
    fireEvent.click(toggleOf('Rebuild the index'));
    expect(onOpen).not.toHaveBeenCalled();
    const detail = within(itemOf('Rebuild the index')).getByTestId('attention-row-detail');
    expect(within(detail).getByRole('button', { name: 'Mark Rebuild the index seen' })).toBeInTheDocument();

    // On phones Start here has one filled button, the decision; every second action is muted
    // underlined text (Action Tier Rule). With more waiting, its details fold behind one toggle.
    const start = screen.getByRole('region', { name: 'Start here' });
    const startButtons = within(start).getAllByRole('button');
    expect(startButtons.filter((button) => button.className.includes('bg-primary')).map((b) => b.textContent)).toEqual(['Approve']);
    expect(startButtons.map((button) => button.textContent)).toEqual(['Details', 'Approve', 'Request changes', 'Reply', 'Open review', 'Later', 'Dismiss']);
    expect(within(start).getByRole('button', { name: 'Request changes' }).className).toContain('underline');
    expect(within(start).getByRole('button', { name: 'Request changes' }).className).not.toContain('border-input');
    for (const button of startButtons) expect(button.className).toMatch(/min-h-\[(2\.933rem|44px|46px)\]/);
    fireEvent.click(within(start).getByRole('button', { name: 'Details' }));
    expect(within(start).getByRole('button', { name: 'Hide details' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(start).getByRole('button', { name: 'Run session' })).toBeInTheDocument();
  });

  it('with Tasks hidden the board can still be all clear, and says what it checked', () => {
    const off = { state: 'off' } as const;
    setSources({ tasks: [task()], sources: { ...allLive(), tasks: off, proposals: off } });
    const { unmount } = renderView({ kanbanEnabled: false });
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
    expect(screen.getByText('Nothing needs you right now.')).toBeInTheDocument();
    expect(screen.queryByText(/Checked .* at dd:dd/)).toBeNull();
    // A task read before Tasks was hidden does not come back as an item.
    expect(screen.queryByText('Fix the flaky retry test')).toBeNull();
    unmount();

    renderView({ kanbanEnabled: false, compact: true });
    expect(screen.getByTestId('attention-clear')).toHaveTextContent('Nothing needs you right now.');
    expect(screen.getByTestId('attention-clear')).not.toHaveTextContent(/Checked .* at dd:dd/);
  });

  it('empty state only when every source is live', () => {
    setSources();
    const { unmount } = renderView();
    expect(screen.getByText('Nothing needs you right now.')).toBeInTheDocument();
    expect(screen.queryByText(/Checked .* at dd:dd/)).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
    unmount();

    setSources({ sources: { ...allLive(), crons: { state: 'loading' } } });
    const loading = renderView();
    expect(screen.queryByText(/Nothing needs you/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/Loading crons/i).length).toBeGreaterThan(0);
    loading.unmount();

    setSources({ sources: { ...allLive(), crons: { state: 'error', error: 'HTTP 502' } } });
    renderView();
    expect(screen.queryByText(/Nothing needs you/)).not.toBeInTheDocument();
  });

  it('errored crons source shows its message and an Open Crons link', () => {
    setSources({ sources: { ...allLive(), crons: { state: 'error', error: 'HTTP 502' } } });
    const { onOpen } = renderView();

    // Said once, in the line under the heading, not again in every section.
    expect(screen.getByTestId('attention-source-line')).toHaveTextContent('Crons (HTTP 502) could not be read, so this may be incomplete.');
    expect(screen.getAllByText(/could not be read/)).toHaveLength(1);
    const links = screen.getAllByRole('button', { name: 'Open Crons' });
    expect(links).toHaveLength(1);
    fireEvent.click(links[0]);
    expect(onOpen).toHaveBeenCalledWith({ type: 'source', source: 'crons' });
  });

  it('a failing cron is listed; one whose later run went fine is not, and reads as recovered since you looked', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/crons/c2/runs') {
        return new Response(JSON.stringify({
          ok: true,
          result: { entries: [{ ts: NOW - 5 * HOUR, status: 'error', error: 'AccessDenied' }, { ts: NOW - 2 * HOUR, status: 'ok' }] },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { entries: [] } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    setSources({
      crons: [
        cron({ id: 'c1', name: 'Morning brief', lastStatus: 'ok', lastRun: new Date(NOW - HOUR).toISOString() }),
        cron({ id: 'c2', name: 'Nightly backup', lastStatus: 'error', lastError: 'AccessDenied', lastRun: new Date(NOW - 5 * HOUR).toISOString() }),
      ],
    });
    const { unmount } = renderView({ compact: true });

    // Before the history answers, the job's own last status says failing.
    expect(within(screen.getByRole('region', { name: 'Needs you' })).getByText('Nightly backup')).toBeInTheDocument();

    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Needs you' })).queryByText('Nightly backup')).toBeNull());
    // The phone is one scroll like the desktop: the recovery is today's, so Done today holds it.
    const done = screen.getByRole('region', { name: 'Done today' });
    expect(within(done).getByText('Nightly backup')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Since you looked' })).toBeNull();
    // A successful cron run is not news on Now.
    expect(screen.queryByText('Morning brief')).toBeNull();
    unmount();

    // On desktop the recovery is today's, so Done today holds it and Since you looked does not list it again.
    renderView();
    await waitFor(() => expect(screen.queryByRole('region', { name: /^Nothing needs you/ })).not.toBeNull());
    expect(within(screen.getByRole('region', { name: 'Done today' })).getByText('Nightly backup')).toBeInTheDocument();
    // With nothing else finished, the desktop shows no empty Since you looked beside Done.
    expect(screen.queryByRole('region', { name: 'Since you looked' })).toBeNull();
  });

  it('Since you looked is one collapsed line with a count, Mark all seen, and per-row Mark seen', () => {
    setSources({ tasks: [finishedTask(), finishedTask({ id: 'd2', title: 'Prune the cache', run: { sessionKey: 'agent:forge:subagent:p', startedAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR, status: 'done' } })] });
    renderView();

    const since = screen.getByRole('region', { name: 'Since you looked' });
    const count = within(since).getByRole('button', { name: /2 finished/ });
    expect(count).toHaveAttribute('aria-expanded', 'false');
    expect(within(since).queryByText('Write the changelog')).toBeNull();

    fireEvent.click(count);
    expect(within(since).getByText('Write the changelog')).toBeInTheDocument();
    // Finished history is dark: no family hue in the pane.
    expect(within(itemOf('Write the changelog')).getByRole('img', { name: 'Finished' })).not.toHaveClass('pane-hued');
    const mark = within(itemOf('Write the changelog')).getByRole('button', { name: 'Mark Write the changelog seen' });
    // It waits with the row's quiet actions, which come forward on hover or focus without moving anything.
    expect(within(itemOf('Write the changelog')).getByTestId('attention-row-quiet')).toContainElement(mark);
    expect(within(itemOf('Write the changelog')).getByTestId('attention-row-quiet').className).toContain('group-hover/head:opacity-100');
    fireEvent.click(mark);
    expect(within(since).queryByText('Write the changelog')).toBeNull();
    expect(within(since).getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();

    fireEvent.click(within(since).getByRole('button', { name: 'Mark all seen' }));
    expect(within(since).queryByText('Prune the cache')).toBeNull();
    expect(within(since).getByRole('button', { name: 'Seen (2)' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('nerve:attention:seen') ?? '[]')).toHaveLength(2);
  });

  it('disconnected keeps the board readable, says since when, and never shows the all clear', () => {
    setSources({ tasks: [task()] });
    const { rerenderWith, container } = renderView();
    expect(screen.queryByText(hasText(/Not connected since/))).not.toBeInTheDocument();

    vi.setSystemTime(NOW + 7 * MINUTE);
    gatewayMock.mockReturnValue({ connectionState: 'reconnecting' });
    rerenderWith({});

    expect(
      screen.getByText(hasText(new RegExp(`Not connected since ${formatClock(NOW + 7 * MINUTE)}`))),
    ).toBeInTheDocument();
    expect(screen.getByText('Fix the flaky retry test')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing needs you/)).not.toBeInTheDocument();
    expect(container.querySelector('.opacity-60')).toBeNull();
    // Kanban actions go over HTTP and stay available.
    expect(within(screen.getByRole('region', { name: 'Start here' })).getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('disconnected never shows the all clear', () => {
    setSources();
    const { rerenderWith } = renderView();
    expect(screen.getByText('Nothing needs you right now.')).toBeInTheDocument();

    gatewayMock.mockReturnValue({ connectionState: 'reconnecting' });
    rerenderWith({});

    expect(screen.getByText(hasText(/Not connected since/))).toBeInTheDocument();
    expect(screen.queryByText(/Nothing needs you/)).not.toBeInTheDocument();
  });

  it('a first connect that fails reads as not connected', () => {
    gatewayMock.mockReturnValue({ connectionState: 'connecting' });
    sessionMock.mockReturnValue({ sessions: [], sessionsLoading: true, agentStatus: {}, busyState: {} });
    setSources({ tasks: [task()] });
    const { rerenderWith } = renderView();

    gatewayMock.mockReturnValue({ connectionState: 'disconnected' });
    rerenderWith({});
    expect(screen.getByText(hasText(/Not connected since/))).toBeInTheDocument();
    expect(screen.getByText('Fix the flaky retry test')).toBeInTheDocument();
  });

  it('after an outage, sessions are not treated as live and the brief cannot read as clear', () => {
    setSources();
    const { rerenderWith } = renderView();
    expect(screen.getByText(hasText(/^Nothing needs you right now\./))).toBeInTheDocument();

    gatewayMock.mockReturnValue({ connectionState: 'disconnected' });
    rerenderWith({});
    expect(screen.getByText(hasText(/Not connected since/))).toBeInTheDocument();
    expect(screen.queryByText(/Nothing needs you/)).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing to show');
  });

  it('a page load before the socket connects is not an outage and takes sessions into the baseline', () => {
    gatewayMock.mockReturnValue({ connectionState: 'disconnected' });
    sessionMock.mockReturnValue({ sessions: [], sessionsLoading: true, agentStatus: {}, busyState: {} });
    setSources({ tasks: [task()] });
    const { rerenderWith } = renderView();
    expect(screen.queryByText(hasText(/Not connected since/))).not.toBeInTheDocument();

    gatewayMock.mockReturnValue({ connectionState: 'connecting' });
    rerenderWith({});
    expect(screen.queryByText(hasText(/Not connected since/))).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Start here' })).toBeInTheDocument();

    gatewayMock.mockReturnValue({ connectionState: 'connected' });
    sessionMock.mockReturnValue({
      sessions: [{ key: 'agent:kim:main', identityName: 'Kim' }, { key: 'agent:kim:subagent:abc', label: 'Research worker', updatedAt: NOW - 10 * MINUTE }],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:kim:subagent:abc': true },
    });
    rerenderWith({});

    expect(within(screen.getByRole('region', { name: 'Working' })).getByText('Research worker')).toBeInTheDocument();
    expect(screen.queryByText('New')).not.toBeInTheDocument();
    expect(screen.queryByText(hasText(/Not connected since/))).not.toBeInTheDocument();

    // The baseline now holds the board, so a later arrival is the only New item.
    setSources({ tasks: [task(), task({ id: 't9', title: 'Later review', resultAt: NOW - MINUTE })] });
    rerenderWith({});
    fireEvent.click(screen.getByTestId('attention-new-pill'));
    expect(screen.getAllByText('New')).toHaveLength(1);
  });

  it('writes last look when deactivated', () => {
    setSources();
    const { rerenderWith } = renderView();
    expect(localStorage.getItem('nerve:attention:lastLook')).toBeNull();

    vi.setSystemTime(NOW + 5 * MINUTE);
    rerenderWith({ active: false });
    expect(localStorage.getItem('nerve:attention:lastLook')).toBe(String(NOW + 5 * MINUTE));
  });

  it('keeps the last look across leaving the view and coming back in one page session', () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 5 * HOUR));
    // A run that finished since the last look and is not in Done today keeps the section up.
    setSources({ tasks: [finishedTask()] });
    const { rerenderWith } = renderView({ compact: true });

    const since = () => screen.getByRole('heading', { level: 2, name: 'Since you looked' }).getAttribute('title');
    const before = since();
    expect(before).toBe(`Since ${formatClock(NOW - 5 * HOUR)}`);

    vi.setSystemTime(NOW + 5 * MINUTE);
    rerenderWith({ active: false });
    // The next page load gets the new time, but this session keeps the one it started with.
    expect(localStorage.getItem('nerve:attention:lastLook')).toBe(String(NOW + 5 * MINUTE));
    rerenderWith({ active: true });

    expect(since()).toBe(before);
  });

  it('marking every failure seen keeps a Seen count in the all-clear block', () => {
    setSources({ tasks: [failedTask({ title: 'Fix the flaky retry test' })] });
    renderView({ compact: false });

    expect(screen.getByText('Fix the flaky retry test')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing needs you/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mark Fix the flaky retry test seen' }));

    expect(screen.getByText('Nothing needs you right now.')).toBeInTheDocument();
    const seenLine = screen.getByRole('button', { name: 'Seen (1)' });
    expect(seenLine).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Fix the flaky retry test')).not.toBeInTheDocument();

    fireEvent.click(seenLine);
    expect(screen.getByText('Fix the flaky retry test')).toBeInTheDocument();
  });

  it('cold load waits for every source, then Start here is the top-ranked item without New tags', () => {
    const loading: Record<Polled, SourceStatus> = {
      tasks: { state: 'loading' },
      proposals: { state: 'loading' },
      crons: { state: 'loading' },
    };
    const newer = task({ id: 't2', title: 'Newer review', resultAt: NOW - 10 * MINUTE });
    const older = task({ id: 't1', title: 'Older review', resultAt: NOW - 2 * HOUR });

    setSources({ sources: loading });
    const { rerenderWith } = renderView();
    expect(screen.queryByText(/Nothing needs you/)).not.toBeInTheDocument();
    expect(screen.queryByText('New')).not.toBeInTheDocument();

    setSources({ tasks: [newer], sources: { ...loading, tasks: live() } });
    rerenderWith({});
    expect(screen.queryByText(/Nothing needs you/)).not.toBeInTheDocument();
    expect(screen.queryByText('New')).not.toBeInTheDocument();

    setSources({ tasks: [newer, older], sources: allLive() });
    rerenderWith({});
    const start = screen.getByRole('region', { name: 'Start here' });
    expect(within(start).getByText('Older review')).toBeInTheDocument();
    expect(screen.queryByText('New')).not.toBeInTheDocument();
  });

  it('reactivation keeps the old order until the sources answer again, then re-ranks without New', () => {
    const first = task({ id: 't1', title: 'First review', resultAt: NOW - HOUR });
    const second = task({ id: 't2', title: 'Second review', resultAt: NOW - 30 * MINUTE });
    const status = allLive();
    setSources({ tasks: [first, second], sources: status });
    const { rerenderWith } = renderView();
    expect(decideTitles()).toEqual(['First review', 'Second review']);

    rerenderWith({ active: false });

    const earlier = task({ id: 't3', title: 'Earlier review', resultAt: NOW - 3 * HOUR });
    setSources({ tasks: [first, second, earlier], sources: status });
    rerenderWith({ active: true });
    expect(decideTitles()).toEqual(['First review', 'Second review', 'Earlier review']);
    expect(screen.queryByText('New')).not.toBeInTheDocument();

    setSources({ tasks: [first, second, earlier], sources: allLive() });
    rerenderWith({});
    expect(decideTitles()).toEqual(['Earlier review', 'First review', 'Second review']);
    expect(screen.queryByText('New')).not.toBeInTheDocument();
  });

  it('coming back keeps the last board on screen while the sources are asked again', () => {
    const status = allLive();
    setSources({ sources: status });
    const { rerenderWith } = renderView();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');

    rerenderWith({ active: false });
    rerenderWith({ active: true });
    // Asked again, not yet answered: the board is the one the operator left, not a loading state.
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
    expect(screen.getByRole('region', { name: /^Nothing needs you/ })).toBeInTheDocument();
    expect(screen.queryByText(/^Loading /)).toBeNull();

    setSources({ sources: allLive() });
    rerenderWith({});
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
  });

  it('says it is loading, not that there is nothing to show, while a first load is out', () => {
    setSources({ sources: { ...allLive(), crons: { state: 'loading' } } });
    const { rerenderWith } = renderView();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Loading');
    expect(within(screen.getByRole('region', { name: 'Needs you' })).getByText('Loading crons.')).toBeInTheDocument();

    setSources();
    rerenderWith({});
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
  });

  it('holds items that arrive while the board is open behind a pill, then shows them as New and keeps the plate', () => {
    const first = task({ id: 't1', title: 'First review', resultAt: NOW - HOUR });
    setSources({ tasks: [first] });
    const { rerenderWith } = renderView();

    const earlier = task({ id: 't3', title: 'Earlier review', resultAt: NOW - 3 * HOUR });
    setSources({ tasks: [first, earlier] });
    rerenderWith({});
    expect(decideTitles()).toEqual(['First review']);
    expect(screen.getByTestId('attention-new-pill')).toHaveTextContent('1 new · Show');
    // The heading matches the rendered Needs you count while the arrival is held behind the pill.
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 waiting on you');

    fireEvent.click(screen.getByTestId('attention-new-pill'));
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('2 waiting on you');
    expect(decideTitles()).toEqual(['First review', 'Earlier review']);
    expect(screen.getByText('New')).toBeInTheDocument();
    expect(screen.queryByTestId('attention-new-pill')).toBeNull();
  });

  it('Refresh re-ranks once the sources answer', () => {
    const first = task({ id: 't1', title: 'First review', resultAt: NOW - HOUR });
    const status = allLive();
    const value = setSources({ tasks: [first], sources: status });
    const { rerenderWith } = renderView();

    const earlier = task({ id: 't3', title: 'Earlier review', resultAt: NOW - 3 * HOUR });
    setSources({ tasks: [first, earlier], sources: status, refresh: value.refresh });
    rerenderWith({});
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(value.refresh).toHaveBeenCalled();
    // The board stays as it was, so the button says the read is out
    expect(screen.getByRole('button', { name: 'Refresh' })).toHaveAttribute('aria-busy', 'true');

    setSources({ tasks: [first, earlier], sources: allLive(), refresh: value.refresh });
    rerenderWith({});
    expect(screen.getByRole('button', { name: 'Refresh' })).not.toHaveAttribute('aria-busy');
    expect(decideTitles()).toEqual(['Earlier review', 'First review']);
    expect(screen.queryByText('New')).not.toBeInTheDocument();
  });

  it('the phone Refresh button says the read is out too', () => {
    const first = task({ id: 't1', title: 'First review', resultAt: NOW - HOUR });
    const value = setSources({ tasks: [first], sources: allLive() });
    const { rerenderWith } = renderView({ compact: true });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(value.refresh).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Refresh' })).toHaveAttribute('aria-busy', 'true');

    setSources({ tasks: [first], sources: allLive(), refresh: value.refresh });
    rerenderWith({});
    expect(screen.getByRole('button', { name: 'Refresh' })).not.toHaveAttribute('aria-busy');
  });

  describe('per-item Mark seen', () => {
    it('per-item Mark seen hides only that failure', () => {
      setSources({
        tasks: [
          failedTask({ id: 'f1', title: 'Rebuild the index' }),
          failedTask({ id: 'f2', title: 'Rotate the logs' }),
        ],
      });
      renderView();

      expect(within(screen.getByRole('region', { name: 'Start here' })).getByRole('heading', { level: 3 })).toHaveTextContent('Rebuild the index');
      expect(itemOf('Rotate the logs')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Mark Rebuild the index seen' }));

      expect(within(screen.getByRole('region', { name: 'Start here' })).getByRole('heading', { level: 3 })).toHaveTextContent('Rotate the logs');
      expect(screen.queryAllByTestId('attention-row-title')).toHaveLength(0);
      expect(screen.getByRole('button', { name: 'Mark Rotate the logs seen' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem('nerve:attention:seen') ?? '[]')).toHaveLength(1);
    });

    it('per-item Mark seen does not open the item', () => {
      setSources({ tasks: [failedTask({ id: 'f1', title: 'Rebuild the index' }), finishedTask()] });
      const { onOpen } = renderView();

      fireEvent.click(screen.getByRole('button', { name: 'Mark Rebuild the index seen' }));
      fireEvent.click(screen.getByRole('button', { name: /1 finished/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Mark Write the changelog seen' }));

      expect(onOpen).not.toHaveBeenCalled();
      // One Seen line under Failing (now in the all-clear block), one under Since you looked.
      expect(screen.getAllByRole('button', { name: 'Seen (1)' })).toHaveLength(2);
    });

    it('is absent from decisions', () => {
      setSources({ tasks: [task(), task({ id: 't2', title: 'Write the ship notes', resultAt: NOW - 30 * MINUTE })] });
      renderView();
      fireEvent.click(toggleOf('Write the ship notes'));
      expect(screen.queryByRole('button', { name: /^Mark .+ seen$/ })).toBeNull();
    });
  });

  describe('item actions', () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

    function respond(status: number, body: unknown) {
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }

    beforeEach(() => {
      fakeTimers();
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => respond(200, { ok: true }));
      vi.stubGlobal('fetch', fetchMock);
    });

    function calls() {
      return fetchMock.mock.calls
        // The Later and seen lists are read on their own; only a write to them is an action.
        .filter(([url, init]) => !/\/api\/crons\/[^/]+\/runs$/.test(url) && url !== '/api/attention/summaries' && !(['/api/attention/later', '/api/attention/seen'].includes(url) && !init?.method))
        .map(([url, init]) => ({
          url,
          method: init?.method,
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        }));
    }

    it('Approve on Start here applies at once as a receipt and is sent when the undo window closes', async () => {
      const value = setSources({ tasks: [task()] });
      const { onOpen } = renderView();

      const start = screen.getByRole('region', { name: 'Start here' });
      fireEvent.click(within(start).getByRole('button', { name: 'Approve' }));

      expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();
      const receipt = screen.getByTestId('attention-receipt');
      expect(receipt).toHaveTextContent('Approved \u2018Fix the flaky retry test\u2019');
      expect(within(receipt).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
      expect(within(receipt).getByTestId('receipt-countdown')).toHaveTextContent('6s');
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');

      await pass(UNDO_WINDOW_MS - 1000);
      expect(within(screen.getByTestId('attention-receipt')).getByTestId('receipt-countdown')).toHaveTextContent('1s');
      expect(calls()).toEqual([]);
      expect(value.refresh).not.toHaveBeenCalled();

      await pass(1000);
      expect(calls()).toEqual([{ url: '/api/kanban/tasks/t1/approve', method: 'POST', body: { version: 1 } }]);
      expect(value.refresh).toHaveBeenCalledTimes(1);
      // Sent: out of sight until the source answers again, and listed as handled.
      expect(screen.queryByTestId('attention-receipt')).toBeNull();
      expect(screen.queryByText('Fix the flaky retry test')).toBeNull();
      expect(screen.getByRole('button', { name: /Handled this visit/ })).toHaveTextContent('Handled this visit (1)');
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('Request changes opens a note, needs text, and sends it as the rejection note after the window', async () => {
      const value = setSources({ tasks: [task()] });
      const { onOpen } = renderView();
      const start = screen.getByRole('region', { name: 'Start here' });

      fireEvent.click(within(start).getByRole('button', { name: 'Request changes' }));
      const field = within(start).getByRole('textbox', { name: 'What needs to change' });
      // The decision stays in sight above the note.
      expect(within(start).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
      expect(within(start).getByRole('button', { name: 'Request changes' })).toHaveAttribute('aria-expanded', 'true');
      const send = within(start).getByRole('button', { name: 'Send' });
      expect(send).toBeDisabled();
      expect(calls()).toEqual([]);

      fireEvent.change(field, { target: { value: 'Cover the timeout path' } });
      fireEvent.click(send);
      expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Asked for changes on \u2018Fix the flaky retry test\u2019');
      expect(calls()).toEqual([]);

      await pass();
      expect(value.refresh).toHaveBeenCalledTimes(1);
      expect(calls()).toEqual([
        { url: '/api/kanban/tasks/t1/reject', method: 'POST', body: { note: 'Cover the timeout path' } },
      ]);
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('Cancel closes the note without a request', () => {
      setSources({ tasks: [task()] });
      renderView();
      const start = screen.getByRole('region', { name: 'Start here' });

      fireEvent.click(within(start).getByRole('button', { name: 'Request changes' }));
      fireEvent.click(within(start).getByRole('button', { name: 'Cancel' }));

      expect(within(start).queryByRole('textbox')).not.toBeInTheDocument();
      expect(within(start).getByRole('button', { name: 'Approve' })).toBeEnabled();
      expect(calls()).toEqual([]);
    });

    it('a failed send brings the item back with the server error and the buttons enabled', async () => {
      fetchMock.mockImplementation(async (url: string) => (
        url.endsWith('/approve') ? respond(400, { error: 'invalid_transition', details: 'Task is not in review' }) : respond(200, { ok: true })
      ));
      const value = setSources({ tasks: [task()] });
      renderView();

      fireEvent.click(within(screen.getByRole('region', { name: 'Start here' })).getByRole('button', { name: 'Approve' }));
      await pass();

      const start = screen.getByRole('region', { name: 'Start here' });
      expect(within(start).getByRole('alert')).toHaveTextContent('Could not approve: Task is not in review');
      expect(within(start).getByRole('button', { name: 'Approve' })).toBeEnabled();
      expect(within(start).getByRole('button', { name: 'Request changes' })).toBeEnabled();
      // The source is read again: it may hold a newer result than the one refused
      expect(value.refresh).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('attention-announcer')).toHaveTextContent('Could not approve \u2018Fix the flaky retry test\u2019: Task is not in review');

      fireEvent.click(screen.getByRole('button', { name: /Handled this visit/ }));
      expect(screen.getByTestId('handled-receipt')).toHaveTextContent('Could not approve \u2018Fix the flaky retry test\u2019');
    });

    it('a pending proposal can be approved from its row, or rejected once opened', async () => {
      const value = setSources({
        tasks: [task({ resultAt: NOW - 5 * HOUR })],
        proposals: [proposal(), proposal({ id: 'p2', payload: { title: 'Prune old branches' }, proposedAt: NOW - 2 * HOUR })],
      });
      const { onOpen } = renderView();

      fireEvent.click(within(itemOf('Write release notes')).getByRole('button', { name: 'Approve' }));
      await pass();
      expect(value.refresh).toHaveBeenCalledTimes(1);

      fireEvent.click(toggleOf('Prune old branches'));
      fireEvent.click(within(itemOf('Prune old branches')).getByRole('button', { name: 'Reject' }));
      await pass();
      expect(value.refresh).toHaveBeenCalledTimes(2);

      expect(calls()).toEqual([
        { url: '/api/kanban/proposals/p1/approve', method: 'POST', body: undefined },
        { url: '/api/kanban/proposals/p2/reject', method: 'POST', body: {} },
      ]);
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('a failed run can be retried from its plate', async () => {
      const value = setSources({ tasks: [failedTask({ version: 7 })] });
      const { onOpen } = renderView();

      const lead = screen.getByRole('region', { name: 'Start here' });
      expect(lead).toHaveTextContent('Rebuild the index');
      fireEvent.click(within(lead).getByRole('button', { name: 'Retry' }));
      expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Retried \u2018Rebuild the index\u2019');
      await pass();

      expect(value.refresh).toHaveBeenCalledTimes(1);
      expect(calls()).toEqual([{ url: '/api/kanban/tasks/f1/execute', method: 'POST', body: { version: 7 } }]);
      expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('a failed cron can be run now from its plate or paused', async () => {
      const crons = [
        cron({ id: 'c2', name: 'Nightly backup', lastStatus: 'error', lastError: 'AccessDenied' }),
        cron({ id: 'c3', name: 'Weekly digest', lastStatus: 'error', lastError: 'Timeout' }),
      ];
      const value = setSources({ crons });
      const { onOpen } = renderView();
      const firstLead = screen.getByRole('region', { name: 'Start here' });
      expect(firstLead).toHaveTextContent('Nightly backup');
      expect(firstLead).toHaveTextContent('AccessDenied');

      fireEvent.click(within(firstLead).getByRole('button', { name: 'Run now' }));
      await pass();
      expect(value.refresh).toHaveBeenCalledTimes(1);

      const nextLead = screen.getByRole('region', { name: 'Start here' });
      expect(nextLead).toHaveTextContent('Weekly digest');
      fireEvent.click(within(nextLead).getByRole('button', { name: 'Pause' }));
      await pass();
      expect(value.refresh).toHaveBeenCalledTimes(2);

      expect(calls()).toEqual([
        { url: '/api/crons/c2/run', method: 'POST', body: undefined },
        { url: '/api/crons/c3/toggle', method: 'POST', body: { enabled: false } },
      ]);
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('after Run now the cron comes back once the source answers, with Run now locked and Pause working', async () => {
      const crons = [cron({ id: 'c2', name: 'Nightly backup', lastStatus: 'error' })];
      const value = setSources({ crons });
      const { rerenderWith } = renderView();

      fireEvent.click(within(screen.getByRole('region', { name: 'Start here' })).getByRole('button', { name: 'Run now' }));
      await pass();
      expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();

      // The re-read, a moment later, still lists the cron as failed until its run reports.
      await pass(500);
      setSources({ crons, sources: answered(), refresh: value.refresh });
      rerenderWith({});
      const lead = screen.getByRole('region', { name: 'Start here' });
      expect(within(lead).getByRole('button', { name: 'Started' })).toBeDisabled();
      expect(within(lead).getByRole('button', { name: 'Pause' })).toBeEnabled();

      fireEvent.click(within(lead).getByRole('button', { name: 'Pause' }));
      await pass();
      expect(value.refresh).toHaveBeenCalledTimes(2);
      expect(calls().map((call) => call.url)).toEqual(['/api/crons/c2/run', '/api/crons/c2/toggle']);
    });

    it('a failed cron run shows the gateway error on the plate', async () => {
      fetchMock.mockImplementation(async (url: string) => (
        url === '/api/crons/c2/run' ? respond(502, { ok: false, error: 'gateway down' }) : respond(200, { ok: true })
      ));
      const value = setSources({ crons: [cron({ id: 'c2', name: 'Nightly backup', lastStatus: 'error' })] });
      renderView();

      fireEvent.click(within(screen.getByRole('region', { name: 'Start here' })).getByRole('button', { name: 'Run now' }));
      await pass();

      const lead = screen.getByRole('region', { name: 'Start here' });
      expect(within(lead).getByRole('alert')).toHaveTextContent('Could not run: gateway down');
      expect(within(lead).getByRole('button', { name: 'Run now' })).toBeEnabled();
      expect(value.refresh).toHaveBeenCalledTimes(1);
    });

    it('a review that comes back after Request changes starts clean', async () => {
      const value = setSources({ tasks: [task()] });
      const { rerenderWith } = renderView();
      fireEvent.click(within(screen.getByRole('region', { name: 'Start here' })).getByRole('button', { name: 'Request changes' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'What needs to change' }), { target: { value: 'Add a test' } });
      fireEvent.click(within(screen.getByRole('region', { name: 'Start here' })).getByRole('button', { name: 'Send' }));
      await pass();

      await pass(500);
      setSources({ tasks: [task({ status: 'in-progress' })], sources: answered(), refresh: value.refresh });
      rerenderWith({});
      await pass(500);
      setSources({ tasks: [task()], sources: answered(), refresh: value.refresh });
      rerenderWith({});
      const start = screen.getByRole('region', { name: 'Start here' });
      expect(within(start).getByRole('button', { name: 'Approve' })).toBeEnabled();
      expect(within(start).getByRole('button', { name: 'Request changes' })).toBeEnabled();
    });

    it('a failing cron card on a phone takes the same deferred Run now, with Undo in its place', async () => {
      fetchMock.mockImplementation(async (url: string) => {
        if (/\/api\/crons\/c2\/runs$/.test(url)) {
          return respond(200, { ok: true, result: { entries: [{ ts: NOW - HOUR, status: 'error', error: 'AccessDenied' }] } });
        }
        return respond(200, { ok: true });
      });
      const value = setSources({ crons: [cron({ id: 'c2', name: 'Nightly backup', lastStatus: 'error', lastError: 'AccessDenied' })] });
      renderView({ compact: true });
      await pass(0);

      const runs = () => calls().filter((call) => call.url === '/api/crons/c2/run');
      const lead = () => screen.getByTestId('attention-lead');
      expect(lead()).toHaveTextContent('Nightly backup');
      fireEvent.click(within(lead()).getByRole('button', { name: 'Run now' }));
      const receipt = screen.getByTestId('attention-receipt');
      expect(receipt).toHaveTextContent('Started \u2018Nightly backup\u2019');
      expect(runs()).toEqual([]);
      // Said as the board says it on desktop.
      expect(screen.getByTestId('attention-announcer')).toHaveTextContent('Started \u2018Nightly backup\u2019. Nothing else waiting.');

      fireEvent.click(within(receipt).getByRole('button', { name: 'Undo' }));
      expect(within(lead()).getByRole('button', { name: 'Run now' })).toBeEnabled();
      await pass();
      expect(runs()).toEqual([]);

      fireEvent.click(within(lead()).getByRole('button', { name: 'Run now' }));
      await pass();
      expect(runs()).toEqual([{ url: '/api/crons/c2/run', method: 'POST', body: undefined }]);
      expect(value.refresh).toHaveBeenCalledTimes(1);
    });

    it('offers no task or proposal actions with kanban off', () => {
      setSources({
        tasks: [task(), failedTask(), runningTask()],
        proposals: [proposal({ proposedAt: NOW - 30 * MINUTE })],
        crons: [cron({ id: 'c2', name: 'Nightly backup', lastStatus: 'error' })],
      });
      renderView({ kanbanEnabled: false });

      const start = screen.getByRole('region', { name: 'Start here' });
      // Later and Dismiss are the board's, not the item's: they stay with the tasks turned off.
      expect(within(start).getAllByRole('button').map((button) => button.textContent)).toEqual(['Run session', 'Open review', 'Reply', 'Later', 'Dismiss']);
      for (const name of ['Approve', 'Reject', 'Request changes', 'Retry', 'Stop']) {
        expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
      }
      expect(screen.getByRole('button', { name: 'Run now' })).toBeInTheDocument();
    });

    it('session failures have no actions, only Open', () => {
      sessionMock.mockReturnValue({
        sessions: [{ key: 'agent:kim:subagent:abc', label: 'Research worker', updatedAt: NOW - 10 * MINUTE }],
        sessionsLoading: false,
        agentStatus: { 'agent:kim:subagent:abc': { status: 'ERROR', since: NOW - MINUTE } },
        busyState: {},
      } as never);
      setSources();
      renderView();

      const lead = screen.getByRole('region', { name: 'Start here' });
      expect(lead).toHaveTextContent('Research worker');
      const buttons = within(lead).getAllByRole('button').map((button) => button.textContent);
      // Reply, Later and Mark seen are the board's, not the item's; the session itself has nothing to act on.
      expect(buttons).toEqual(['Open in chat', 'Reply', 'Later', 'Mark seen']);
    });
  });

  describe('exec approvals', () => {
    const MAIN = 'agent:kim:main';
    const APPROVAL = {
      id: 'ap_1',
      approvalKind: 'exec',
      createdAtMs: NOW - 2 * MINUTE,
      expiresAtMs: NOW + 28 * MINUTE,
      request: {
        command: 'rm -rf build',
        cwd: '/srv/app',
        agentId: 'kim',
        sessionKey: MAIN,
        allowedDecisions: ['allow-once', 'allow-always', 'deny'],
      },
    };
    const handlers = new Set<(event: { type: 'event'; event: string; payload: unknown }) => void>();
    const subscribe = (handler: (event: { type: 'event'; event: string; payload: unknown }) => void) => {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    };

    function gatewayWith(rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>) {
      gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe } as never);
    }

    beforeEach(() => {
      handlers.clear();
      sessionMock.mockReturnValue({ sessions: [{ key: MAIN, identityName: 'Kim' }], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    });

    it('lists pending approvals first, with the command, the agent and Allow, Deny and Allow always', async () => {
      const rpc = vi.fn(async (method: string) => (method === 'exec.approval.list' ? [APPROVAL] : {}));
      gatewayWith(rpc);
      setSources({ tasks: [task({ priority: 'critical' })] });
      renderView();

      const plate = () => screen.getByRole('region', { name: 'Start here' });
      await waitFor(() => expect(within(plate()).getByRole('heading', { level: 3 })).toHaveTextContent('rm -rf build'));
      const start = plate();
      expect(within(start).getByText('Kim')).toBeInTheDocument();
      expect(within(start).getByText('in /srv/app from Kim')).toBeInTheDocument();
      expect(within(start).getByRole('button', { name: 'Allow' }).className).toContain('bg-primary');
      expect(within(start).getByRole('button', { name: 'Deny' })).toBeInTheDocument();
      expect(within(start).getByRole('button', { name: 'Allow always' })).toBeInTheDocument();
      expect(decideTitles()).toEqual(['rm -rf build', 'Fix the flaky retry test']);
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('2 waiting on you');
    });

    it('Allow and Deny resolve with the right decision over the socket once the window closes', async () => {
      fakeTimers();
      const rpc = vi.fn(async (method: string) => (method === 'exec.approval.list' ? [APPROVAL, { ...APPROVAL, id: 'ap_2', createdAtMs: NOW - MINUTE, request: { ...APPROVAL.request, command: 'git push --force' } }] : {}));
      gatewayWith(rpc);
      setSources();
      renderView();
      await pass(0);

      const plateTitle = () => within(screen.getByRole('region', { name: 'Start here' })).getByRole('heading', { level: 3 });
      expect(plateTitle()).toHaveTextContent('rm -rf build');
      fireEvent.click(within(screen.getByRole('region', { name: 'Start here' })).getByRole('button', { name: 'Allow' }));
      expect(rpc).not.toHaveBeenCalledWith('exec.approval.resolve', expect.anything());
      // The board moves on: the next approval takes the plate.
      expect(plateTitle()).toHaveTextContent('git push --force');
      await pass();
      expect(rpc).toHaveBeenCalledWith('exec.approval.resolve', { id: 'ap_1', decision: 'allow-once' });

      fireEvent.click(within(screen.getByRole('region', { name: 'Start here' })).getByRole('button', { name: 'Deny' }));
      await pass();
      expect(rpc).toHaveBeenCalledWith('exec.approval.resolve', { id: 'ap_2', decision: 'deny' });
    });

    it('a request event adds an approval and a resolved event reads the list again', async () => {
      let pending: unknown[] = [];
      const rpc = vi.fn(async (method: string) => (method === 'exec.approval.list' ? pending : {}));
      gatewayWith(rpc);
      setSources();
      renderView();
      await waitFor(() => expect(rpc).toHaveBeenCalledWith('exec.approval.list', {}));
      expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();

      act(() => {
        for (const handler of [...handlers]) handler({ type: 'event', event: 'exec.approval.requested', payload: APPROVAL });
      });
      expect(within(screen.getByRole('region', { name: 'Start here' })).getByRole('heading', { level: 3 })).toHaveTextContent('rm -rf build');

      pending = [];
      act(() => {
        for (const handler of [...handlers]) handler({ type: 'event', event: 'exec.approval.resolved', payload: { id: 'ap_1', decision: 'deny' } });
      });
      await waitFor(() => expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull());
    });

    it('an approval that arrives mid-look waits behind the pill, then leads the rows under the plate, tagged New', async () => {
      const rpc = vi.fn(async (method: string) => (method === 'exec.approval.list' ? [] : {}));
      gatewayWith(rpc);
      setSources({ tasks: [task(), task({ id: 't2', title: 'Second review', resultAt: NOW - 20 * MINUTE })] });
      renderView();
      await waitFor(() => expect(rpc).toHaveBeenCalledWith('exec.approval.list', {}));
      await waitFor(() => expect(decideTitles()).toEqual(['Fix the flaky retry test', 'Second review']));

      act(() => {
        for (const handler of [...handlers]) handler({ type: 'event', event: 'exec.approval.requested', payload: APPROVAL });
      });
      expect(decideTitles()).toEqual(['Fix the flaky retry test', 'Second review']);
      fireEvent.click(screen.getByTestId('attention-new-pill'));
      expect(decideTitles()).toEqual(['Fix the flaky retry test', 'rm -rf build', 'Second review']);
      expect(within(itemOf('rm -rf build')).getByText('New')).toBeInTheDocument();
      expect(within(itemOf('rm -rf build')).getByRole('button', { name: 'Allow' }).className).toContain('border-input');
    });

    it('a row whose title is only the preview keeps Allow until the full command shows', async () => {
      const long = { ...APPROVAL, request: { ...APPROVAL.request, command: 'rm -rf /srv/app/build /srv/app/cache', commandPreview: 'rm -rf build' } };
      const rpc = vi.fn(async (method: string) => (method === 'exec.approval.list' ? [] : {}));
      gatewayWith(rpc);
      setSources({ tasks: [task()] });
      renderView();
      await waitFor(() => expect(rpc).toHaveBeenCalledWith('exec.approval.list', {}));
      await waitFor(() => expect(decideTitles()).toEqual(['Fix the flaky retry test']));
      act(() => {
        for (const handler of [...handlers]) handler({ type: 'event', event: 'exec.approval.requested', payload: long });
      });
      fireEvent.click(screen.getByTestId('attention-new-pill'));
      expect(within(itemOf('rm -rf build')).queryByRole('button', { name: 'Allow' })).toBeNull();
      fireEvent.click(toggleOf('rm -rf build'));
      expect(within(itemOf('rm -rf build')).getByText('rm -rf /srv/app/build /srv/app/cache')).toBeInTheDocument();
      expect(within(itemOf('rm -rf build')).getByRole('button', { name: 'Allow' })).toBeInTheDocument();
    });

    it('a gateway without approvals leaves the board as it was, all clear included', async () => {
      const rpc = vi.fn(async (method: string) => {
        if (method === 'exec.approval.list') throw new Error('unknown method: exec.approval.list');
        return {};
      });
      gatewayWith(rpc);
      setSources();
      renderView();
      await waitFor(() => expect(screen.getByText('Nothing needs you right now.')).toBeInTheDocument());
      expect(screen.queryByText(/Approvals/)).toBeNull();
    });

    it('an approvals read that fails for another reason is said, and holds the all clear', async () => {
      const rpc = vi.fn(async (method: string) => {
        if (method === 'exec.approval.list') throw new Error('Timeout');
        return {};
      });
      gatewayWith(rpc);
      setSources();
      renderView();
      await waitFor(() => expect(screen.getByTestId('attention-source-line')).toHaveTextContent('Approvals (Timeout) could not be read, so this may be incomplete.'));
      expect(screen.queryByText(/Nothing needs you/)).toBeNull();
    });
  });
});

describe('prompting from the brief', () => {
  const MAIN = 'agent:main:main';
  const handlers = new Set<(event: { type: 'event'; event: string; payload: unknown }) => void>();
  const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => (
    method === 'chat.send' ? { runId: params.idempotencyKey, status: 'started' } : {}
  ));
  const subscribe = vi.fn((handler: (event: { type: 'event'; event: string; payload: unknown }) => void) => {
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  });
  const setCurrentSession = vi.fn();

  function emit(payload: Record<string, unknown>) {
    act(() => {
      for (const handler of [...handlers]) handler({ type: 'event', event: 'chat', payload });
    });
  }

  function sends() {
    return rpc.mock.calls.filter(([method]) => method === 'chat.send').map(([, params]) => params);
  }

  beforeEach(() => {
    handlers.clear();
    rpc.mockClear();
    subscribe.mockClear();
    setCurrentSession.mockClear();
    gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe } as never);
    sessionMock.mockReturnValue({
      sessions: [{ key: MAIN, identityName: 'Kim', updatedAt: NOW - HOUR }],
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
      currentSession: 'agent:forge:main',
      setCurrentSession,
    } as never);
  });

  it('the box sends to the main session and shows the reply under it', async () => {
    const value = setSources({ tasks: [task()] });
    const { onOpen } = renderView();

    const box = screen.getByRole('textbox', { name: 'Ask Kim' });
    expect(box).toHaveAttribute('placeholder', 'Ask Kim...');
    fireEvent.change(box, { target: { value: 'What needs me first?' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(sends()).toHaveLength(0);
    fireEvent.keyDown(box, { key: 'Enter' });

    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({ sessionKey: MAIN, message: 'What needs me first?' });
    expect(box).toHaveValue('');
    const runId = sends()[0].idempotencyKey as string;

    const ask = screen.getByRole('region', { name: 'Ask the agent' });
    expect(within(ask).getByText('Working')).toBeInTheDocument();
    expect(within(ask).getByRole('button', { name: 'Send' })).toBeDisabled();

    emit({ sessionKey: MAIN, runId, state: 'delta', seq: 1, deltaText: 'Start with the **review**.' });
    const reply = within(ask).getByTestId('inline-reply');
    expect(within(reply).getByText('review').tagName).toBe('STRONG');
    expect(within(reply).getByText('Writing')).toBeInTheDocument();

    emit({ sessionKey: MAIN, runId, state: 'final', seq: 2, message: 'Start with the review.' });
    expect(within(reply).getByText(/Replied at/)).toBeInTheDocument();
    expect(within(reply).getByText('You: What needs me first?')).toBeInTheDocument();

    fireEvent.click(within(reply).getByRole('button', { name: 'Open in chat' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: MAIN });

    // Sending is not an action on the brief: no refresh, no session switch.
    expect(value.refresh).not.toHaveBeenCalled();
    expect(setCurrentSession).not.toHaveBeenCalled();

    fireEvent.click(within(reply).getByRole('button', { name: 'Dismiss' }));
    expect(within(ask).queryByTestId('inline-reply')).toBeNull();
  });

  it('a Reply on a task with no owner is named after its session agent', () => {
    const failed = task({
      id: 'f2',
      title: 'Renew the certificate',
      status: 'todo',
      assignee: undefined,
      result: undefined,
      run: { sessionKey: `${MAIN.replace(/:main$/, '')}:subagent:renew`, startedAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR, status: 'error', error: 'DNS failed' },
    });
    setSources({ tasks: [failed] });
    renderView();

    const lead = screen.getByRole('region', { name: 'Start here' });
    expect(lead).toHaveTextContent('Renew the certificate');
    fireEvent.click(within(lead).getByRole('button', { name: 'Reply' }));
    expect(within(lead).getByRole('textbox', { name: 'Reply to Kim' })).toBeInTheDocument();
  });

  it('a row Reply sends into its own session and keeps the ranking', async () => {
    const failed = task({
      id: 'f1',
      title: 'Rebuild the index',
      status: 'todo',
      result: undefined,
      run: { sessionKey: 'agent:forge:subagent:rebuild', startedAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR, status: 'error', error: 'Tests failed' },
    });
    const value = setSources({ tasks: [task(), task({ id: 't2', title: 'Second review', resultAt: NOW - 20 * MINUTE }), failed] });
    const { onOpen } = renderView();
    const before = decideTitles();

    fireEvent.click(toggleOf('Rebuild the index'));
    const row = itemOf('Rebuild the index');
    fireEvent.click(within(row).getByRole('button', { name: 'Reply' }));
    const field = within(row).getByRole('textbox', { name: 'Reply to forge' });
    expect(within(row).getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.change(field, { target: { value: 'Why did the tests fail?' } });
    fireEvent.click(within(row).getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({ sessionKey: 'agent:forge:subagent:rebuild', message: 'Why did the tests fail?' });
    expect(onOpen).not.toHaveBeenCalled();

    const runId = sends()[0].idempotencyKey as string;
    emit({ sessionKey: 'agent:forge:subagent:rebuild', runId, state: 'final', seq: 1, message: 'A fixture was missing.' });
    const reply = within(itemOf('Rebuild the index')).getByTestId('inline-reply');
    expect(within(reply).getByText('A fixture was missing.')).toBeInTheDocument();
    // The box shows nothing for a reply asked from a row.
    expect(within(screen.getByRole('region', { name: 'Ask the agent' })).queryByTestId('inline-reply')).toBeNull();

    fireEvent.click(within(reply).getByRole('button', { name: 'Open in chat' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: 'agent:forge:subagent:rebuild' });
    expect(decideTitles()).toEqual(before);
    expect(value.refresh).not.toHaveBeenCalled();
    expect(setCurrentSession).not.toHaveBeenCalled();
  });

  it('Start here Reply sends into the review run session', async () => {
    setSources({ tasks: [task()] });
    renderView();

    const start = screen.getByRole('region', { name: 'Start here' });
    fireEvent.click(within(start).getByRole('button', { name: 'Reply' }));
    const field = within(start).getByRole('textbox', { name: 'Reply to forge' });
    fireEvent.change(field, { target: { value: 'Did you rerun the full suite?' } });
    fireEvent.keyDown(field, { key: 'Enter' });

    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({ sessionKey: 'agent:forge:subagent:fix' });
    expect(within(start).queryByRole('textbox')).toBeNull();
    expect(within(start).getByTestId('inline-reply')).toBeInTheDocument();
  });

  it('a run error shows on the box with its reason', async () => {
    setSources();
    renderView();

    const box = screen.getByRole('textbox', { name: 'Ask Kim' });
    fireEvent.change(box, { target: { value: 'Hello' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(sends()).toHaveLength(1));

    emit({ sessionKey: MAIN, runId: sends()[0].idempotencyKey, state: 'error', seq: 1, errorMessage: 'model overloaded' });
    expect(screen.getByRole('alert')).toHaveTextContent('model overloaded');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.change(box, { target: { value: 'Try again' } });
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('disconnected keeps sending off and says why', () => {
    gatewayMock.mockReturnValue({ connectionState: 'disconnected', rpc, subscribe } as never);
    setSources({ tasks: [task()] });
    renderView();

    const box = screen.getByRole('textbox', { name: 'Ask Kim' });
    fireEvent.change(box, { target: { value: 'Anyone there?' } });
    const ask = screen.getByRole('region', { name: 'Ask the agent' });
    expect(within(ask).getByText('Not connected')).toBeInTheDocument();
    expect(within(ask).getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(sends()).toHaveLength(0);
  });

  it('while the socket is still coming up the box says Connecting', () => {
    gatewayMock.mockReturnValue({ connectionState: 'connecting', rpc, subscribe } as never);
    setSources();
    renderView();

    const ask = screen.getByRole('region', { name: 'Ask the agent' });
    expect(within(ask).getByText('Connecting')).toBeInTheDocument();
    expect(within(ask).getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('on phones the box says its state on a line of its own, so the field keeps its width', () => {
    gatewayMock.mockReturnValue({ connectionState: 'connecting', rpc, subscribe } as never);
    setSources();
    for (const compact of [true, false]) {
      const { unmount } = renderView({ compact });
      const [ask] = screen.getAllByRole('region', { name: 'Ask the agent' });
      const status = within(ask).getByText('Connecting');
      const form = within(ask).getByRole('textbox').closest('form')!;
      // Beside the field on desktop; above it on phones, where the row has no room to spare.
      expect(form.contains(status)).toBe(!compact);
      unmount();
    }
  });

  it('falls back to the agent in the placeholder when the main agent has no name', () => {
    sessionMock.mockReturnValue({
      sessions: [{ key: MAIN, identityName: 'Agent', updatedAt: NOW - HOUR }],
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
    } as never);
    setSources();
    renderView();

    expect(screen.getByRole('textbox', { name: 'Ask the agent' })).toHaveAttribute('placeholder', 'Ask the agent...');
  });

  it('the box docks at the bottom, one line at rest', () => {
    setSources({ tasks: [task()] });
    renderView();
    const ask = screen.getByRole('region', { name: 'Ask the agent' });
    expect(ask.closest('.sticky')).not.toBeNull();
    expect(within(ask).getByRole('textbox', { name: 'Ask Kim' })).toHaveAttribute('rows', '1');
  });

  it('phones keep the box with a 44px Send', () => {
    setSources({ tasks: [task()] });
    renderView({ compact: true });

    const ask = screen.getByRole('region', { name: 'Ask the agent' });
    expect(within(ask).getByRole('button', { name: 'Send' }).className).toContain('min-h-[44px]');
  });
});

describe('What happened summaries', () => {
  const REVIEW = 'agent:forge:subagent:review';
  const THEN = 'agent:forge:subagent:then';
  const FAILED = 'agent:forge:subagent:failed';
  const RUNNING = 'agent:forge:subagent:running';

  function board() {
    return [
      task({ id: 't1', title: 'Fix the flaky retry test', priority: 'high', run: { sessionKey: REVIEW, startedAt: NOW - 3 * HOUR, endedAt: NOW - 90 * MINUTE, status: 'done' } }),
      task({ id: 't2', title: 'Tidy the changelog', run: { sessionKey: THEN, startedAt: NOW - 3 * HOUR, endedAt: NOW - 80 * MINUTE, status: 'done' } }),
      task({
        id: 'f1',
        title: 'Rebuild the index',
        status: 'todo',
        result: undefined,
        run: { sessionKey: FAILED, startedAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR, status: 'error', error: 'Tests failed' },
      }),
      task({
        id: 'r1',
        title: 'Index the archive',
        status: 'in-progress',
        result: undefined,
        updatedAt: NOW - 10 * MINUTE,
        run: { sessionKey: RUNNING, startedAt: NOW - 10 * MINUTE, status: 'running' },
      }),
    ];
  }

  function lastKeys(): string[] {
    return [...boardSummaryCall().sessionKeys].sort();
  }

  it('asks only for Start here until a row is opened, then for that row too', () => {
    setSources({ tasks: board() });
    renderView();
    expect(lastKeys()).toEqual([REVIEW]);
    expect(boardSummaryCall().active).toBe(true);

    fireEvent.click(toggleOf('Rebuild the index'));
    expect(lastKeys()).toEqual([FAILED, REVIEW].sort());
    fireEvent.click(toggleOf('Tidy the changelog'));
    expect(lastKeys()).toEqual([FAILED, REVIEW, THEN].sort());
    // A running task lives on its agent's line, not as a row.
    expect(lastKeys()).not.toContain(RUNNING);
  });

  it('on phones asks the same way', () => {
    setSources({ tasks: board() });
    renderView({ compact: true });
    expect(lastKeys()).toEqual([REVIEW]);
  });

  it('shows ready text in full on Start here and an open row, and Summarizing while pending', () => {
    summariesMock.mockImplementation(() => ({
      [REVIEW]: { status: 'ready', text: 'You asked for a retry fix. Forge patched it and waits for review.' },
      [THEN]: { status: 'pending' },
      [FAILED]: { status: 'error' },
    }));
    setSources({ tasks: board() });
    renderView();

    const start = screen.getByRole('region', { name: 'Start here' });
    expect(within(start).getByText(/Forge patched it and waits for review/)).toBeInTheDocument();
    expect(screen.queryByText(/Summarizing\.\.\./)).toBeNull();
    fireEvent.click(toggleOf('Tidy the changelog'));
    expect(within(itemOf('Tidy the changelog')).getByText(/Summarizing\.\.\./)).toBeInTheDocument();
    expect(within(itemOf('Tidy the changelog')).getByTestId('what-happened-shimmer')).toBeInTheDocument();
    fireEvent.click(toggleOf('Rebuild the index'));
    expect(within(itemOf('Rebuild the index')).queryByText(/Summarizing/)).toBeNull();
  });

  it('keeps the old text while a summary is refreshed and says nothing for an empty thread', () => {
    summariesMock.mockImplementation(() => ({
      [REVIEW]: { status: 'pending', text: 'Earlier summary.' },
      [THEN]: { status: 'empty' },
    }));
    setSources({ tasks: board() });
    renderView();
    fireEvent.click(toggleOf('Tidy the changelog'));
    expect(screen.getByText(/Earlier summary\./)).toBeInTheDocument();
    // Neither row shimmers: one keeps its old text, the other has nothing to say.
    expect(screen.queryByText(/Summarizing\.\.\./)).not.toBeInTheDocument();
    expect(screen.queryByTestId('what-happened-shimmer')).not.toBeInTheDocument();
  });

  it("shimmers where an open row's summary will land until the first answer, never for an error", () => {
    // Nothing has answered yet for any session: the open row's summary is asked for and awaited.
    setSources({ tasks: board() });
    renderView();
    fireEvent.click(toggleOf('Tidy the changelog'));
    const shimmer = within(itemOf('Tidy the changelog')).getByTestId('what-happened-shimmer');
    expect(shimmer).toHaveAttribute('aria-busy', 'true');
    expect(within(shimmer).getByText('Summarizing...')).toHaveClass('sr-only');
    expect(within(shimmer).getByTestId('summary-shimmer')).toHaveAttribute('aria-hidden', 'true');
  });

  it('asks for nothing when the brief is all clear', () => {
    setSources();
    renderView();
    expect(lastKeys()).toEqual([]);
  });

  it('does not shimmer pending summaries while offline', () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    try {
      summariesMock.mockImplementation(() => ({
        [THEN]: { status: 'pending' },
      }));
      setSources({ tasks: board() });
      renderView();
      fireEvent.click(toggleOf('Tidy the changelog'));
      expect(within(itemOf('Tidy the changelog')).queryByTestId('what-happened-shimmer')).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'onLine');
    }
  });
});

describe('agent questions and evidence', () => {
  const KIM_TELEGRAM = { key: 'agent:kim:telegram:bot:direct:42', channel: 'telegram', updatedAt: NOW - 20 * MINUTE };
  const asked = (ask: string, lastAt = NOW - 20 * MINUTE): ThreadSummary => ({ status: 'ready', text: 'Drafted the notes.', lastSpeaker: 'agent', lastAt, judged: true, ask });
  const reply = (map: Record<string, ThreadSummary>) => (args: SummariesArgs) => Object.fromEntries(
    args.sessionKeys.map((key) => [key, map[key] ?? { status: 'empty' }]),
  );

  it('lays the desktop out by whose turn it is, each item once on the page', () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 3 * HOUR));
    const sessions = [
      ...FLEET,
      KIM_TELEGRAM,
      { key: 'agent:linus:main', identityName: 'Linus', updatedAt: NOW - 30 * MINUTE },
      { key: 'agent:linus:subagent:w', label: 'Draft the release', spawnedBy: 'agent:linus:main', updatedAt: NOW - MINUTE },
      // The review's run: the review itself waits on the operator, so its chat is not listed again.
      { key: 'agent:forge:subagent:fix', label: 'fix-retry', spawnedBy: 'agent:forge:main', status: 'done', endedAt: NOW - 90 * MINUTE, updatedAt: NOW - 90 * MINUTE },
    ];
    sessionMock.mockReturnValue({ sessions, sessionsLoading: false, agentStatus: {}, busyState: { 'agent:linus:subagent:w': true } } as never);
    summariesMock.mockImplementation(reply({
      [KIM_TELEGRAM.key]: asked('Should I post the release notes to the channel?'),
      'agent:tuna:main': { status: 'ready', text: 'Tuna labelled the gym near the park.', lastSpeaker: 'agent', judged: true },
      'agent:forge:main': { status: 'ready', text: 'Forge set up the retry fix.', lastSpeaker: 'agent', judged: true },
    }));
    const shipped = task({ id: 'd9', title: 'Ship the notes', status: 'done', result: 'Shipped.', updatedAt: NOW - 30 * MINUTE, resultAt: NOW - 30 * MINUTE, run: undefined });
    setSources({ tasks: [task(), shipped] });
    renderView();

    // Needs you holds the review and the question, and nothing else lists them.
    expect(decideTitles()).toEqual(['Fix the flaky retry test', 'Kim']);
    expect(screen.getAllByText('Should I post the release notes to the channel?')).toHaveLength(1);
    // Working holds the active subagent under Linus, without duplicating a Working chats section.
    const slots = screen.getByRole('region', { name: 'Working' });
    expect(within(slots).getByTestId('slot-agent-group')).toHaveTextContent('Linus');
    expect(within(slots).getByTestId('working-slot')).toHaveTextContent('Draft the release');
    expect(screen.getAllByRole('region', { name: 'Working' })).toHaveLength(1);
    // Chats today is folded with its count, and opens in place to the other chats with their gist.
    const earlierToggle = within(screen.getByRole('region', { name: 'Chats today' })).getByRole('button', { expanded: false });
    fireEvent.click(earlierToggle);
    const earlier = screen.getByRole('region', { name: 'Chats today' });
    const earlierRows = within(earlier).getAllByTestId('today-chat').map((row) => row.textContent ?? '');
    expect(earlierRows.some((text) => text.includes('Tuna labelled the gym near the park.'))).toBe(true);
    expect(earlierRows.some((text) => text.includes('fix-retry'))).toBe(false);
    expect(earlierRows.some((text) => text.includes('Kim on telegram'))).toBe(false);
    expect(within(earlier).queryByText(/Draft the release/)).toBeNull();
    // A task done today is in Done today and not again in Since you looked.
    expect(within(screen.getByRole('region', { name: 'Done today' })).getByText('Ship the notes')).toBeInTheDocument();
    expect(screen.getAllByText('Ship the notes')).toHaveLength(1);
    // The plate holds the warm decision, so Send stays an outline.
    expect(screen.getByRole('button', { name: 'Send' })).not.toHaveAttribute('data-warm');
  });

  describe('the phone board is one scroll; a Since clause (on desktop) lights the one row it names', () => {
    const scrolled = vi.fn();
    const scrolledTo = () => scrolled.mock.contexts as HTMLElement[];
    const announcement = () => screen.getByTestId('attention-announcer');

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame'] });
      vi.setSystemTime(NOW);
      scrolled.mockClear();
      Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
    });

    afterEach(() => {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    });

    it('puts the decision, In motion and Landed today on one page, with live counts in the heading', () => {
      const sessions = [
        ...FLEET,
        { key: 'agent:linus:main', identityName: 'Linus', updatedAt: NOW - 30 * MINUTE },
        { key: 'agent:linus:subagent:w', label: 'Draft the release', spawnedBy: 'agent:linus:main', updatedAt: NOW - MINUTE },
      ];
      sessionMock.mockReturnValue({ sessions, sessionsLoading: false, agentStatus: {}, busyState: { 'agent:linus:subagent:w': true } } as never);
      summariesMock.mockImplementation(reply({}));
      setSources({ tasks: [task()] });
      renderView({ compact: true });

      expect(screen.queryByRole('group', { name: 'Attention view' })).toBeNull();
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 waiting on you · 1 working');
      const start = screen.getByRole('region', { name: 'Start here' });
      const motion = screen.getByTestId('attention-slots');
      expect(within(motion).getByTestId('attention-slots-count')).toHaveTextContent('1');
      expect(within(motion).getByText('Draft the release')).toBeInTheDocument();
      const done = screen.getByRole('region', { name: 'Done today' });
      expect(start.compareDocumentPosition(motion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(motion.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('heads the phone with the date and the counts alone, while the desktop keeps its Since line', () => {
      localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
      sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
      summariesMock.mockImplementation(reply({}));
      setSources({ tasks: [task()] });
      const { unmount } = renderView({ compact: true });
      expect(screen.queryByTestId('attention-since-line')).toBeNull();
      expect(screen.getByRole('region', { name: 'Start here' })).toBeInTheDocument();
      unmount();

      // Looking moved the last look on; the desktop is checked from the same one.
      localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
      renderView();
      expect(screen.getByTestId('attention-since-line')).toHaveTextContent('Forge sent a review');
    });

    it('a tasks clause goes to Done and lights the task row, which the count was of', () => {
      localStorage.setItem('nerve:attention:lastLook', String(NOW - 90 * MINUTE));
      const shipped = task({ id: 'd9', title: 'Ship the notes', status: 'done', result: 'Shipped.', updatedAt: NOW - 30 * MINUTE, resultAt: NOW - 30 * MINUTE, run: undefined });
      setSources({ tasks: [shipped] });
      renderView();

      fireEvent.click(within(screen.getByTestId('attention-since-line')).getByRole('button', { name: '1 task done' }));
      act(() => { vi.advanceTimersByTime(20); });

      const done = screen.getByRole('region', { name: 'Done today' });
      const rows = document.querySelectorAll<HTMLElement>('[data-jump="tasks:d9"]');
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(done).toContainElement(row);
      expect(row).toHaveClass('attention-hit');
      expect(scrolledTo()).toEqual([row]);
      expect(announcement()).toHaveTextContent('1 task done: 1 row.');
    });

    it('a tasks clause shows the tasks again when the completed filter is on Chats', () => {
      localStorage.setItem('nerve:attention:lastLook', String(NOW - 90 * MINUTE));
      sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
      const shipped = task({ id: 'd9', title: 'Ship the notes', status: 'done', result: 'Shipped.', updatedAt: NOW - 30 * MINUTE, resultAt: NOW - 30 * MINUTE, run: undefined });
      setSources({ tasks: [shipped] });
      renderView();
      fireEvent.click(within(screen.getByRole('group', { name: 'Completed filter' })).getByRole('button', { name: 'Chats' }));
      expect(document.querySelector('[data-jump="tasks:d9"]')).toBeNull();

      fireEvent.click(within(screen.getByTestId('attention-since-line')).getByRole('button', { name: '1 task done' }));
      act(() => { vi.advanceTimersByTime(20); });

      const row = document.querySelector<HTMLElement>('[data-jump="tasks:d9"]');
      expect(row).toHaveClass('attention-hit');
      expect(within(screen.getByRole('group', { name: 'Completed filter' })).getByRole('button', { name: 'All' })).toHaveAttribute('data-active', 'true');
      expect(announcement()).toHaveTextContent('1 task done: 1 row.');
    });

    it('a review clause stays on Needs you, though its row is a task too', () => {
      localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
      sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
      summariesMock.mockImplementation(reply({}));
      setSources({ tasks: [task()] });
      renderView();

      fireEvent.click(within(screen.getByTestId('attention-since-line')).getByRole('button', { name: 'Forge sent a review' }));
      act(() => { vi.advanceTimersByTime(20); });

      const start = screen.getByRole('region', { name: 'Start here' });
      expect(start).toHaveClass('attention-hit');
      expect(scrolledTo()).toEqual([start]);
      expect(announcement()).toHaveTextContent('Forge sent a review: 1 row.');
    });

    it('a recovered clause lights its one row, in Done today, as the job recovered today', async () => {
      // The job failed after the last look and ran fine again since.
      localStorage.setItem('nerve:attention:lastLook', String(NOW - 6 * HOUR));
      vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify({
        ok: true,
        result: { entries: url === '/api/crons/c2/runs' ? [{ ts: NOW - 5 * HOUR, status: 'error', error: 'AccessDenied' }, { ts: NOW - 2 * HOUR, status: 'ok' }] : [] },
      }), { status: 200 })));
      setSources({ crons: [cron({ id: 'c2', name: 'Nightly backup', lastStatus: 'error', lastError: 'AccessDenied', lastRun: new Date(NOW - 5 * HOUR).toISOString() })] });
      renderView();
      await waitFor(() => expect(within(screen.getByRole('region', { name: 'Needs you' })).queryByText('Nightly backup')).toBeNull());

      fireEvent.click(within(screen.getByTestId('attention-since-line')).getByRole('button', { name: 'Nightly backup recovered' }));
      act(() => { vi.advanceTimersByTime(20); });

      // Listed once on the page: Done today holds it, Since you looked does not repeat it.
      const rows = document.querySelectorAll<HTMLElement>('[data-jump="crons:c2"]');
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(screen.getByRole('region', { name: 'Done today' })).toContainElement(row);
      expect(row).toHaveClass('attention-hit');
      expect(scrolledTo()).toEqual([row]);
      expect(announcement()).toHaveTextContent('Nightly backup recovered: 1 row.');
      vi.unstubAllGlobals();
    });
  });

  it('reports all working slots idle when nothing fails or waits, and Send takes the warm fill back', () => {
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation(reply({}));
    setSources();
    renderView();
    expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();
    const slots = screen.getByRole('region', { name: 'Working' });
    expect(within(slots).getByText('Nothing is running.')).toBeInTheDocument();
    expect(within(slots).getByTestId('slot-idle-roster')).toHaveTextContent('3 idle:');
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toHaveAttribute('data-warm', 'true');
    expect(send.className).toContain('bg-primary');
  });

  it('lists a chat whose agent asked the operator something, with Reply as its main action', () => {
    sessionMock.mockReturnValue({ sessions: [...FLEET, KIM_TELEGRAM], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: asked('Should I post the release notes to the channel?') }));
    setSources({ tasks: [task()] });
    const { onOpen } = renderView();

    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('2 waiting on you');
    // The review is older, so it leads; the question is a row titled with its agent.
    expect(decideTitles()).toEqual(['Fix the flaky retry test', 'Kim']);
    const row = itemOf('Kim');
    expect(within(row).getByTestId('attention-row-title').className).toContain('font-display');
    expect(within(row).getByTestId('attention-row-text')).toHaveTextContent(/^Should I post the release notes to the channel\?$/);
    expect(row).toHaveTextContent('Kim on telegram · 20m');
    expect(row).not.toHaveTextContent(/Question:|Asks:/);
    const main = within(row).getByRole('button', { name: 'Reply' });
    expect(main.className).toContain('border-input');

    fireEvent.click(main);
    const detail = within(row).getByTestId('attention-row-detail');
    expect(within(detail).getByRole('textbox', { name: /Reply to Kim/ })).toBeInTheDocument();
    fireEvent.click(within(detail).getByRole('button', { name: 'Open in chat' }));
    expect(onOpen).toHaveBeenCalledWith({ type: 'session', key: KIM_TELEGRAM.key });
  });

  it('puts an agent question on the Start here plate with Reply as the one warm button', () => {
    sessionMock.mockReturnValue({ sessions: [...FLEET, KIM_TELEGRAM], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: asked('Should I post the release notes?') }));
    setSources();
    renderView();
    const start = screen.getByRole('region', { name: 'Start here' });
    expect(within(start).getByRole('heading', { level: 3 })).toHaveTextContent('Should I post the release notes?');
    expect(within(start).getByText('Kim')).toHaveClass('font-display');
    expect(start).toHaveTextContent(/Question\s*·\s*20m ago\s*·\s*Kim on telegram/);
    const warm = within(start).getByRole('button', { name: 'Reply' });
    expect(warm.className).toContain('bg-primary');
    expect(screen.getAllByRole('button').filter((button) => button.className.includes('bg-primary'))).toEqual([warm]);
  });

  describe('a reply to the question', () => {
    const handlers = new Set<(event: { type: 'event'; event: string; payload: unknown }) => void>();
    const started = async (method: string, params: Record<string, unknown>) => (
      method === 'chat.send' ? { runId: params.idempotencyKey, status: 'started' } : {}
    );
    const rpc = vi.fn(started);
    const subscribe = (handler: (event: { type: 'event'; event: string; payload: unknown }) => void) => {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    };
    const emit = (payload: Record<string, unknown>) => act(() => {
      for (const handler of [...handlers]) handler({ type: 'event', event: 'chat', payload });
    });
    const QUESTION = 'Should I post the release notes?';

    beforeEach(() => {
      handlers.clear();
      rpc.mockReset();
      rpc.mockImplementation(started);
      gatewayMock.mockReturnValue({ connectionState: 'connected', rpc, subscribe } as never);
    });

    /** Sends a reply from the Start here plate; returns the run id and a way to move the chat on. */
    async function replyFromPlate(compact: boolean) {
      const chats = (busy: boolean, at = NOW - 20 * MINUTE) => sessionMock.mockReturnValue({
        sessions: [...FLEET, { ...KIM_TELEGRAM, updatedAt: at }],
        sessionsLoading: false,
        agentStatus: {},
        busyState: busy ? { [KIM_TELEGRAM.key]: true } : {},
      } as never);
      chats(false);
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: asked(QUESTION) }));
      setSources();
      const view = renderView({ compact });
      const start = screen.getByRole('region', { name: 'Start here' });
      fireEvent.click(within(start).getByRole('button', { name: 'Reply' }));
      const field = within(start).getByRole('textbox', { name: /Reply to Kim/ });
      fireEvent.change(field, { target: { value: 'Yes, post them.' } });
      fireEvent.keyDown(field, { key: 'Enter' });
      await waitFor(() => expect(rpc.mock.calls.some(([method]) => method === 'chat.send')).toBe(true));
      const runId = rpc.mock.calls.find(([method]) => method === 'chat.send')![1].idempotencyKey as string;
      return { ...view, runId, chats };
    }

    /** The answered question's row: the agent's ordinary pane and an outline Reply, never the warm look of what waits. */
    function expectAnsweredRow() {
      const row = itemOf('Kim');
      expect(within(row).getByTestId('attention-row-text')).toHaveTextContent(QUESTION);
      expect(row.querySelector('.pane')).toHaveAttribute('data-state', 'off');
      expect(row.querySelector('.pane[data-state="operator"]')).toBeNull();
      const replyButton = within(row).getByRole('button', { name: 'Reply' });
      expect(replyButton.className).toContain('border-input');
      expect(replyButton.className).not.toContain('bg-primary');
      return row;
    }

    for (const compact of [false, true]) {
      it(`keeps the answered question in sight with its reply, as a row that no longer waits (${compact ? 'phone' : 'desk'})`, async () => {
        const { runId, chats, rerenderWith } = await replyFromPlate(compact);
        // Answered, it gives up the plate at once: nothing else waits, so the plate is gone.
        expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();
        expect(within(expectAnsweredRow()).getByTestId('inline-reply')).toBeInTheDocument();

        // The chat works on the answer, and its summary now ends on the operator's words.
        chats(true, NOW);
        summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: { status: 'ready', text: 'Asked about the notes.', lastSpeaker: 'operator', lastAt: NOW, judged: true } }));
        rerenderWith({});
        expect(within(expectAnsweredRow()).getByTestId('inline-reply')).toBeInTheDocument();
        expect(screen.getByRole('heading', { level: 1 }).textContent).not.toMatch(/waiting on you/);
        expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();

        emit({ sessionKey: KIM_TELEGRAM.key, runId, state: 'delta', seq: 1, deltaText: 'Posting them now.' });
        emit({ sessionKey: KIM_TELEGRAM.key, runId, state: 'final', seq: 2, message: 'Posted them to the channel.' });
        // Done: the agent spoke last and asks nothing more. The board is all clear, Send takes the
        // warm fill back, and the answer stays readable under its question.
        chats(false, NOW);
        summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: { status: 'ready', text: 'Posted the notes.', lastSpeaker: 'agent', lastAt: NOW, judged: true } }));
        rerenderWith({});
        const row = expectAnsweredRow();
        if (compact) {
          // The phone's all-clear card asks what should happen next; the answer stays under it.
          const clear = screen.getByTestId('attention-clear');
          expect(clear).toHaveTextContent('Nothing needs you right now.');
          expect(clear.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
          expect(screen.getByRole('heading', { level: 2, name: 'Answered' })).toBeInTheDocument();
        } else {
          expect(screen.getByRole('region', { name: /^Nothing needs you/ })).toContainElement(row);
        }
        expect(within(within(row).getByTestId('inline-reply')).getByText('Posted them to the channel.')).toBeInTheDocument();
        expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
        expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('data-warm', 'true');
        expect(screen.getAllByRole('button').filter((button) => button.className.includes('bg-primary'))).toEqual([screen.getByRole('button', { name: 'Send' })]);

        // Reply stays usable for a follow-up.
        fireEvent.click(within(row).getByRole('button', { name: 'Reply' }));
        expect(within(itemOf('Kim')).getByRole('textbox', { name: /Reply to Kim/ })).toBeInTheDocument();

        // Dismissed, the question has had its answer and leaves.
        fireEvent.click(within(itemOf('Kim')).getByRole('button', { name: 'Dismiss' }));
        expect(screen.queryByText(QUESTION)).toBeNull();
      });
    }

    it('stays in sight while the agent runs a long command, and shows the answer that comes after it', async () => {
      const { runId, chats, rerenderWith } = await replyFromPlate(false);
      rpc.mockImplementation(async (method, params) => (method === 'chat.history'
        ? { messages: [], sessionInfo: { hasActiveRun: true, activeRunIds: [runId] } }
        : started(method, params)));
      chats(true, NOW);
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: { status: 'ready', text: 'Asked about the notes.', lastSpeaker: 'operator', lastAt: NOW, judged: true } }));
      // The next frame starts the reply's clock under the test's own timers.
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
      emit({ sessionKey: KIM_TELEGRAM.key, runId, state: 'delta', seq: 1, deltaText: 'Checking the draft.' });
      await act(async () => { await vi.advanceTimersByTimeAsync(REPLY_TIMEOUT_MS + 1_000); });
      rerenderWith({});
      expect(rpc.mock.calls.some(([method]) => method === 'chat.history')).toBe(true);
      const row = expectAnsweredRow();
      expect(within(row).getByTestId('inline-reply')).toHaveTextContent('Writing');
      expect(within(row).queryByText(TIMEOUT_MESSAGE)).toBeNull();

      emit({ sessionKey: KIM_TELEGRAM.key, runId, state: 'final', seq: 2, message: 'Posted them to the channel.' });
      expect(within(within(expectAnsweredRow()).getByTestId('inline-reply')).getByText('Posted them to the channel.')).toBeInTheDocument();
    });

    it('a reply that could not be sent leaves the question waiting on the plate, with the error under it', async () => {
      rpc.mockImplementation(async (method, params) => {
        if (method === 'chat.send') throw new Error('gateway closed');
        return started(method, params);
      });
      sessionMock.mockReturnValue({ sessions: [...FLEET, KIM_TELEGRAM], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: asked(QUESTION) }));
      setSources();
      renderView();
      let start = screen.getByRole('region', { name: 'Start here' });
      fireEvent.click(within(start).getByRole('button', { name: 'Reply' }));
      const field = within(start).getByRole('textbox', { name: /Reply to Kim/ });
      fireEvent.change(field, { target: { value: 'Yes, post them.' } });
      fireEvent.keyDown(field, { key: 'Enter' });
      await waitFor(() => expect(screen.getByText(/gateway closed/)).toBeInTheDocument());
      start = screen.getByRole('region', { name: 'Start here' });
      expect(within(start).getByRole('heading', { level: 3 })).toHaveTextContent(QUESTION);
      expect(within(start).getByRole('button', { name: 'Reply' }).className).toContain('bg-primary');
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 waiting on you');
    });

    it('gives way to the agent\'s next question, which waits on the operator with the reply under it', async () => {
      const { runId, chats, rerenderWith } = await replyFromPlate(false);
      emit({ sessionKey: KIM_TELEGRAM.key, runId, state: 'final', seq: 1, message: 'Which channel, #news or #releases?' });
      chats(false, NOW);
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: asked('Which channel, #news or #releases?', NOW) }));
      rerenderWith({});
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 waiting on you');
      const start = screen.getByRole('region', { name: 'Start here' });
      expect(within(start).getByRole('heading', { level: 3 })).toHaveTextContent('Which channel, #news or #releases?');
      expect(within(start).getByTestId('inline-reply')).toBeInTheDocument();
      expect(screen.queryByText(QUESTION)).toBeNull();
    });

    it('as a row among other decisions: counted out of Waiting, the next question shows at once, and an answered one never comes back', async () => {
      const NEXT = 'Which channel, #news or #releases?';
      const chats = (busy: boolean, at = NOW - 20 * MINUTE) => sessionMock.mockReturnValue({
        sessions: [...FLEET, { ...KIM_TELEGRAM, updatedAt: at }],
        sessionsLoading: false,
        agentStatus: {},
        busyState: busy ? { [KIM_TELEGRAM.key]: true } : {},
      } as never);
      const answer = (text: string) => {
        const row = itemOf('Kim');
        if (!within(row).queryByRole('textbox')) fireEvent.click(within(row).getByRole('button', { name: 'Reply' }));
        const field = within(row).getByRole('textbox', { name: /Reply to Kim/ });
        fireEvent.change(field, { target: { value: text } });
        fireEvent.keyDown(field, { key: 'Enter' });
      };
      const runIds = () => rpc.mock.calls.filter(([method]) => method === 'chat.send').map(([, params]) => params.idempotencyKey as string);
      chats(false);
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: asked(QUESTION) }));
      setSources({ tasks: [task()] });
      const { rerenderWith } = renderView();
      expect(decideTitles()).toEqual(['Fix the flaky retry test', 'Kim']);

      answer('Yes, post them.');
      await waitFor(() => expect(runIds()).toHaveLength(1));
      chats(true, NOW);
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: { status: 'ready', text: 'Asked about the notes.', lastSpeaker: 'operator', lastAt: NOW, judged: true } }));
      rerenderWith({});
      expect(decideTitles()).toEqual(['Fix the flaky retry test', 'Kim']);
      expect(within(expectAnsweredRow()).getByTestId('inline-reply')).toBeInTheDocument();
      // The review keeps the plate, the one warm control.
      expect(within(screen.getByRole('region', { name: 'Start here' })).getByRole('heading', { level: 3 })).toHaveTextContent('Fix the flaky retry test');
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 waiting on you · 1 working');
      expect(screen.getByTestId('attention-needs-you-count')).toHaveTextContent('1');

      // The answer asks again: the new question waits, in sight with the reply under it.
      emit({ sessionKey: KIM_TELEGRAM.key, runId: runIds()[0], state: 'final', seq: 1, message: NEXT });
      chats(false, NOW);
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: asked(NEXT, NOW) }));
      rerenderWith({});
      expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('2 waiting on you');
      expect(within(itemOf('Kim')).getByTestId('attention-row-text')).toHaveTextContent(NEXT);
      expect(within(itemOf('Kim')).getByTestId('inline-reply')).toBeInTheDocument();
      // The new question waits, so it looks it.
      expect(itemOf('Kim').querySelector('.pane')).toHaveAttribute('data-state', 'operator');
      expect(screen.queryByText(QUESTION)).toBeNull();

      // Answered in the chat itself: neither question is left, and the first does not come back.
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: { status: 'ready', text: 'Asked which channel.', lastSpeaker: 'operator', lastAt: NOW + MINUTE, judged: true } }));
      rerenderWith({});
      expect(decideTitles()).toEqual(['Fix the flaky retry test']);
      expect(screen.queryByText(QUESTION)).toBeNull();

      // Asked again and answered from the board in the same words: the newest question is the one held.
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: asked(NEXT, NOW + 2 * MINUTE) }));
      rerenderWith({});
      // The first reply still shows, so the question is in sight at once, not behind the new-items pill.
      expect(within(itemOf('Kim')).getByTestId('attention-row-text')).toHaveTextContent(NEXT);
      answer('Yes, post them.');
      await waitFor(() => expect(runIds()).toHaveLength(2));
      chats(true, NOW + 2 * MINUTE);
      summariesMock.mockImplementation(reply({ [KIM_TELEGRAM.key]: { status: 'ready', text: 'Asked which channel.', lastSpeaker: 'operator', lastAt: NOW + 2 * MINUTE, judged: true } }));
      rerenderWith({});
      expect(within(itemOf('Kim')).getByTestId('attention-row-text')).toHaveTextContent(NEXT);
      expect(screen.queryByText(QUESTION)).toBeNull();
    });
  });

  it('never lists a chat whose subagent still works, nor a subagent\'s own question', () => {
    sessionMock.mockReturnValue({
      sessions: [
        ...FLEET,
        { key: 'agent:forge:subagent:run', spawnedBy: 'agent:forge:main', updatedAt: NOW - 5 * MINUTE },
        { key: 'agent:kim:subagent:done', spawnedBy: 'agent:kim:main', status: 'done', updatedAt: NOW - 5 * MINUTE },
      ],
      sessionsLoading: false,
      agentStatus: {},
      busyState: { 'agent:forge:subagent:run': true },
    } as never);
    summariesMock.mockImplementation(reply({
      'agent:forge:main': asked('Should I merge both once they finish?'),
      'agent:kim:subagent:done': asked('Want me to bump the timeout too?'),
    }));
    setSources();
    renderView();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 working');
    expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();
  });

  it('holds the all-clear while today\'s chats are being read, and says so only then', () => {
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation(reply({ 'agent:kim:main': { status: 'pending', text: 'Old.', lastSpeaker: 'agent' } }));
    setSources();
    const { unmount } = renderView();
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveAccessibleName('Nothing needs you');
    expect(screen.queryByRole('region', { name: /^Nothing needs you/ })).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Needs you' })).getByText('Loading chats.')).toBeInTheDocument();
    unmount();

    summariesMock.mockImplementation(reply({ 'agent:kim:main': { status: 'error' } }));
    const second = renderView();
    expect(screen.queryByRole('region', { name: /^Nothing needs you/ })).toBeNull();
    expect(screen.queryByText('Loading chats.')).toBeNull();
    expect(screen.getByText('Chats could not be read, so this may be incomplete.')).toBeInTheDocument();
    second.unmount();

    summariesMock.mockImplementation(reply({ 'agent:kim:main': { status: 'ready', text: 'Shipped.', lastSpeaker: 'agent', judged: true } }));
    renderView();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
    expect(screen.queryByText('Loading chats.')).toBeNull();
  });

  it('keeps the all-clear while a chat it has read is read again after a new reply', () => {
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation(reply({ 'agent:kim:main': { status: 'ready', text: 'Shipped.', lastSpeaker: 'agent', lastAt: NOW - HOUR, judged: true } }));
    setSources();
    const { rerenderWith } = renderView();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');

    // Kim's run ends with a new reply; its summary is written again, which can take minutes.
    sessionMock.mockReturnValue({
      sessions: FLEET.map((session) => (session.key === 'agent:kim:main' ? { ...session, updatedAt: NOW } : session)),
      sessionsLoading: false,
      agentStatus: {},
      busyState: {},
    } as never);
    summariesMock.mockImplementation(reply({ 'agent:kim:main': { status: 'pending', text: 'Shipped.', lastSpeaker: 'agent', lastAt: NOW } }));
    rerenderWith({});
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
    expect(screen.getByRole('region', { name: /^Nothing needs you/ })).toBeInTheDocument();
    expect(screen.queryByText('Loading chats.')).toBeNull();

    // The new reply asks something: it comes in as the summary lands.
    summariesMock.mockImplementation(reply({ 'agent:kim:main': asked('Post them now or after review?', NOW) }));
    rerenderWith({});
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 waiting on you');
  });

  it('a question asked before the working day still waits, its chat asked for ahead of a long day of runs', () => {
    const lastNight = { key: 'agent:linus:main', identityName: 'Linus', updatedAt: startOfWorkingDay(NOW) - 6 * HOUR };
    // More of today's runs than one summaries request answers.
    const runs = Array.from({ length: 60 }, (_, i) => ({
      key: `agent:forge:subagent:run-${i}`,
      spawnedBy: 'agent:forge:main',
      status: 'done',
      endedAt: NOW - HOUR,
      updatedAt: NOW - HOUR,
    }));
    sessionMock.mockReturnValue({ sessions: [...FLEET, ...runs, lastNight], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation(reply({ [lastNight.key]: asked('Merge it or wait for CI?', lastNight.updatedAt) }));
    setSources();
    renderView();

    expect(boardSummaryCall().sessionKeys).toContain(lastNight.key);
    expect(within(screen.getByRole('region', { name: 'Needs you' })).getByText('Merge it or wait for CI?')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName(/1 waiting on you/);
  });

  it('asks one summaries request for today\'s chats as well as the shown items', () => {
    sessionMock.mockReturnValue({ sessions: [...FLEET, KIM_TELEGRAM], sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    setSources({ tasks: [task()] });
    renderView();
    const keys = boardSummaryCall().sessionKeys;
    expect(keys).toEqual(expect.arrayContaining(['agent:forge:subagent:fix', ...FLEET.map((session) => session.key), KIM_TELEGRAM.key]));
  });

  it('carries a proposal\'s change before and after, and its description, onto the plate', () => {
    setSources({
      tasks: [task({ id: 'x1', title: 'Rotate the API keys', status: 'todo', priority: 'high', result: undefined, run: undefined })],
      proposals: [proposal({
        type: 'update',
        payload: { id: 'x1', priority: 'critical', description: 'The old keys leaked in a public log on Tuesday. Rotating them closes it.' },
      })],
    });
    renderView();
    const start = screen.getByRole('region', { name: 'Start here' });
    expect(within(start).getByRole('heading', { level: 3 })).toHaveTextContent('Rotate the API keys');
    expect(within(start).getByText('Priority high to critical')).toBeInTheDocument();
    expect(within(start).getByText('The old keys leaked in a public log on Tuesday. Rotating them closes it.')).toBeInTheDocument();
    // Age and kind, not "Kim proposes this": the name is on the plate already.
    expect(start).toHaveTextContent(/Change proposal\s*·\s*3h ago/);
    expect(start).not.toHaveTextContent('proposes this');
  });

  it('shows a decision\'s deciding sentence whole on its row with one mono measure, and the whole text on the plate', () => {
    const long = `Opened PR #460 with the fix and all 212 tests pass. ${'It also rewrote the retry docs and the changelog entry for the release. '.repeat(8)}`;
    setSources({
      tasks: [
        task({ result: long.trim() }),
        task({ id: 't2', title: 'Second review', resultAt: NOW - 20 * MINUTE, result: 'Checks are green on the branch. Nothing else changed.' }),
      ],
    });
    renderView();
    const row = itemOf('Second review');
    expect(within(row).getByTestId('attention-row-text')).toHaveTextContent(/^Checks are green on the branch\.$/);
    expect(within(row).getByText('· checks passing')).toHaveClass('font-mono');

    const start = screen.getByRole('region', { name: 'Start here' });
    expect(within(start).getByText('· PR #460')).toHaveClass('font-mono');
    // Long evidence is clamped in place, never cut with an ellipsis.
    const text = within(start).getByText(/^Opened PR #460 with the fix/);
    expect(text.textContent).toBe(long.trim());
    expect(text.className).toContain('line-clamp-6');
    fireEvent.click(within(start).getByRole('button', { name: 'Show all' }));
    expect(text.className).not.toContain('line-clamp-6');
  });

  it('gives the top bar the counts its heading shows while it is on screen, and leaves them standing when it goes', () => {
    const seen: Array<FleetCounts | null> = [];
    function Probe() {
      seen.push(useBoardFleet());
      return null;
    }
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    summariesMock.mockImplementation(reply({}));
    setSources({ tasks: [task(), failedTask()] });
    const onOpen = vi.fn();
    const { rerender } = render(<><AttentionView active compact={false} kanbanEnabled onOpen={onOpen} /><Probe /></>);
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 failing · 1 waiting on you');
    expect(seen.at(-1)).toEqual({ total: 3, running: 0, waiting: 1, failed: 1 });
    expect(fleetWords(seen.at(-1)!)).toBe('1 failing, 1 waiting on you');
    // Off screen its last counts stand until the background reader has read the board again.
    rerender(<><AttentionView active={false} compact={false} kanbanEnabled onOpen={onOpen} /><Probe /></>);
    expect(seen.at(-1)).toEqual({ total: 3, running: 0, waiting: 1, failed: 1 });
    act(() => publishBackgroundFleet({ total: 3, running: 0, waiting: 0, failed: 1 }));
    expect(fleetWords(seen.at(-1)!)).toBe('1 failing');
    act(() => resetBoardFleet());
  });
});

describe('asks after a reopen', () => {
  it('keeps the last look\'s board while the summaries are read again, then updates it in place', () => {
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    const quiet = Object.fromEntries(FLEET.map((session) => [session.key, { status: 'ready', text: 'Done.', lastSpeaker: 'agent', judged: true } as ThreadSummary]));
    summariesMock.mockImplementation(() => quiet);
    setSources();
    const { rerenderWith } = renderView();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');

    rerenderWith({ active: false });
    rerenderWith({ active: true });
    // The polled sources answer again; the summaries are still the ones from the last look.
    setSources({ sources: answered() });
    rerenderWith({ active: true });
    expect(screen.queryByText(/^Loading (tasks|proposals|crons)/)).toBeNull();
    // The same answers as before stand until the chats are read again: no loading in between.
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Nothing needs you');
    expect(screen.queryByText('Loading chats.')).toBeNull();

    const fresh = { ...quiet, 'agent:kim:main': { status: 'ready', text: 'Drafted it.', lastSpeaker: 'agent', lastAt: NOW, judged: true, ask: 'Should I send it?' } as ThreadSummary };
    summariesMock.mockImplementation(() => fresh);
    rerenderWith({ active: true });
    expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('1 waiting on you');
  });
});

describe('Desk fault tolerance: initial WS outage, unified offline line, and hidden-tab tick pause', () => {
  afterEach(() => {
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(navigator, 'onLine');
  });

  it('does not stay stuck showing "Loading sessions and chats." when initial WS connection fails', () => {
    gatewayMock.mockReturnValue({ connectionState: 'connecting' });
    sessionMock.mockReturnValue({ sessions: [], sessionsLoading: true, agentStatus: {}, busyState: {} });
    setSources({ tasks: [task()] });
    const { rerenderWith } = renderView();

    gatewayMock.mockReturnValue({ connectionState: 'disconnected' });
    rerenderWith({});

    expect(screen.getByText(hasText(/Not connected since/))).toBeInTheDocument();
    expect(screen.queryByText(/Loading.*sessions/i)).toBeNull();
    expect(screen.getByText('Fix the flaky retry test')).toBeInTheDocument();
  });

  it('shows ONE unified quiet offline line on Desk (desktop and phone) instead of stacking SourceLine and Not connected', () => {
    setSources({
      tasks: [task()],
      sources: {
        tasks: { state: 'error', error: 'Failed to fetch' },
        proposals: { state: 'live', checkedAt: NOW },
        crons: { state: 'live', checkedAt: NOW },
      },
    });
    gatewayMock.mockReturnValue({ connectionState: 'reconnecting' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });

    const { rerenderWith } = renderView({ compact: false });
    expect(screen.getByText(/Offline\./i)).toBeInTheDocument();
    expect(screen.queryByText(hasText(/Not connected since/))).toBeNull();
    expect(screen.queryByTestId('attention-source-line')).toBeNull();

    // Phone layout too
    rerenderWith({ compact: true });
    expect(screen.getByText(/Offline\./i)).toBeInTheDocument();
    expect(screen.queryByText(hasText(/Not connected since/))).toBeNull();
    expect(screen.queryByTestId('attention-source-line')).toBeNull();
  });

  it('bumps summaries signal immediately when WS reconnects after an outage', () => {
    sessionMock.mockReturnValue({ sessions: FLEET, sessionsLoading: false, agentStatus: {}, busyState: {} } as never);
    setSources({ tasks: [task()] });
    const { rerenderWith } = renderView();

    gatewayMock.mockReturnValue({ connectionState: 'reconnecting' });
    rerenderWith({});
    const signalWhileDown = boardSummaryCall().signal;

    gatewayMock.mockReturnValue({ connectionState: 'connected' });
    rerenderWith({});
    const signalAfterReconnect = boardSummaryCall().signal;

    expect(signalAfterReconnect).not.toBe(signalWhileDown);
  });

  it('pauses the 30s tick interval while the tab is hidden and catches up on return to visible', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    setSources({ tasks: [task({ resultAt: NOW - 2 * MINUTE })] });
    renderView();
    expect(screen.getByText(/Ready 2m ago/)).toBeInTheDocument();

    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // Advance 5 minutes while hidden: UI tick must NOT advance while hidden
    act(() => { vi.advanceTimersByTime(5 * MINUTE); });
    expect(screen.getByText(/Ready 2m ago/)).toBeInTheDocument();

    // Return to visible: tick immediately catches up
    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByText(/Ready 7m ago/)).toBeInTheDocument();
  });

  it('fires exact 04:00 working-day rollover promptly at 04:00 even without 5s kanban polls', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const T_035950 = new Date(2026, 11, 5, 3, 59, 50).getTime();
    vi.setSystemTime(T_035950);
    setSources({
      tasks: [
        task({ id: 't-done', title: 'Friday deploy', status: 'done', completedAt: T_035950 - 30 * MINUTE, updatedAt: T_035950 - 30 * MINUTE }),
      ],
      sources: {
        tasks: { state: 'live', checkedAt: T_035950 },
        proposals: { state: 'live', checkedAt: T_035950 },
        crons: { state: 'live', checkedAt: T_035950 },
      },
    });
    renderView();
    expect(document.querySelector('#today-done-title')?.textContent).toMatch(/Friday/i);

    // Advance only 12s (03:59:50 -> 04:00:02), well before 30s TICK_MS
    act(() => { vi.advanceTimersByTime(12_000); });
    expect(document.querySelector('#today-done-title')?.textContent).toMatch(/today/i);
  });
});
