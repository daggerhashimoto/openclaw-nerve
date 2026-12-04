/**
 * Slice 3 on the board: Later (stored on the server, through the undo window, the Later group,
 * the heading and the facade), Mark seen (stored on the server beside it), folded same-kind
 * requests with Approve all, the phone swipe,
 * Since you looked as one line, the phone's first screen, and the working day's 04:00 start.
 * Today is a stub that hands the desk board a day paragraph.
 */

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { KanbanProposal } from '@/features/kanban/hooks/useProposals';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { Session } from '@/types';
import { setAttentionSegment } from './attentionSegment';
import { batchUndoWindowMs, UNDO_WINDOW_MS } from './deferredActions';
import type { LaterEntry } from './later';
import type { OpenTarget, SourceStatus } from './types';
import type { ThreadSummary } from './useAttentionSummaries';
import { AttentionView } from './AttentionView';

const NOW = new Date(2026, 10, 27, 11, 22).getTime();
const MINUTE = 60_000;
const HOUR = 3_600_000;

type Polled = 'tasks' | 'proposals' | 'crons';

const sourcesMock = vi.fn();
const sessionMock = vi.fn();
const gatewayMock = vi.fn();
const summariesMock = vi.fn<() => Record<string, ThreadSummary>>(() => ({}));

vi.mock('./useAttentionSummaries', () => ({ useAttentionSummaries: () => summariesMock() }));
vi.mock('./useAttentionSources', () => ({ useAttentionSources: () => sourcesMock() }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => sessionMock() }));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gatewayMock() }));
vi.mock('./today/TodayView', () => ({
  // The desk board takes Today's parts; the paragraph is the one the since line stands in for.
  TodayView: ({ render: renderParts }: { render?: (parts: unknown) => React.ReactNode }) => (renderParts ? (
    <>{renderParts({
      paragraph: <p data-testid="day-paragraph">Kim waits on your review.</p>,
      working: null,
      earlier: null,
      done: null,
      doneTaskIds: new Set(),
      doneCronIds: new Set(),
    })}</>
  ) : <section aria-label="Today stub" />),
}));

const defaultRpc = async (method: string, params?: Record<string, unknown>): Promise<unknown> => (
  method === 'chat.send' ? { runId: params?.idempotencyKey, status: 'started' } : method === 'exec.approval.list' ? [] : {}
);
const rpcMock = vi.fn(defaultRpc);
const subscribe = () => () => {};
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

/** The server's Later list, as the fake route keeps it. */
let parked: LaterEntry[] = [];
/** The server's seen keys, as the fake route keeps them (oldest first). */
let seenOnServer: string[] = [];
/** Urls the fake server answers with 409. */
let failing = new Set<string>();
let activityStarts: number[] = [];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function fakeServer(url: string, init?: RequestInit): Response {
  if (url === '/api/attention/later' && !init?.method) return json({ later: parked });
  if (url === '/api/attention/later' && init?.method === 'POST') {
    const body = JSON.parse(String(init.body)) as LaterEntry;
    const entry = { ...body, parkedAt: Date.now() };
    parked = [...parked.filter((other) => other.key !== body.key), entry];
    return json({ entry });
  }
  if (url.startsWith('/api/attention/later?key=')) {
    const key = decodeURIComponent(url.slice('/api/attention/later?key='.length));
    parked = parked.filter((entry) => entry.key !== key);
    return json({ ok: true, removed: true });
  }
  if (url === '/api/attention/seen' && !init?.method) return json({ seen: seenOnServer });
  if (url === '/api/attention/seen' && init?.method === 'POST') {
    const { keys } = JSON.parse(String(init.body)) as { keys: string[] };
    seenOnServer = [...seenOnServer.filter((key) => !keys.includes(key)), ...keys];
    return json({ ok: true });
  }
  if (url.startsWith('/api/attention/activity')) {
    activityStarts.push(Number(new URL(url, 'http://x').searchParams.get('start')));
    return json({ agents: [] });
  }
  if (failing.has(url)) return json({ error: 'Task changed' }, 409);
  return json({ ok: true });
}

function task(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 't1',
    title: 'Rotate the API keys',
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
    result: 'Rotated them.',
    resultAt: NOW - 90 * MINUTE,
    run: { sessionKey: 'agent:forge:subagent:keys', startedAt: NOW - 3 * HOUR, endedAt: NOW - 90 * MINUTE, status: 'done' },
    ...overrides,
  };
}

const review = (id: string, title: string, minutesAgo: number) => task({ id, title, resultAt: NOW - minutesAgo * MINUTE, updatedAt: NOW - minutesAgo * MINUTE });

function failedTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return task({
    id: 'f1',
    title: 'Rebuild the index',
    status: 'todo',
    result: undefined,
    run: { sessionKey: 'agent:forge:subagent:index', startedAt: NOW - 3 * HOUR, endedAt: NOW - 40 * MINUTE, status: 'error', error: 'Tests failed' },
    ...overrides,
  });
}

function proposal(overrides: Partial<KanbanProposal> = {}): KanbanProposal {
  return { id: 'p1', type: 'create', payload: { title: 'Write release notes' }, proposedBy: 'agent:kim', proposedAt: NOW - 30 * MINUTE, status: 'pending', version: 1, ...overrides };
}

function cron(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'c1',
    name: 'location-watch',
    enabled: true,
    scheduleKind: 'cron',
    schedule: '*/10 * * * *',
    payloadKind: 'agentTurn',
    lastStatus: 'error',
    lastError: 'timed out',
    lastRun: new Date(NOW - 15 * MINUTE).toISOString(),
    ...overrides,
  };
}

function live(): Record<Polled, SourceStatus> {
  return { tasks: { state: 'live', checkedAt: NOW }, proposals: { state: 'live', checkedAt: NOW }, crons: { state: 'live', checkedAt: NOW } };
}

function setSources(overrides: { tasks?: KanbanTask[]; proposals?: KanbanProposal[]; crons?: CronJob[] } = {}) {
  const value = { tasks: [], proposals: [], crons: [], sources: live(), refresh: vi.fn(), ...overrides };
  sourcesMock.mockReturnValue(value);
  return value;
}

const FORGE: Session = { key: 'agent:forge:main', identityName: 'Forge', updatedAt: NOW - HOUR } as Session;
const KIM: Session = { key: 'agent:kim:main', identityName: 'Kim', updatedAt: NOW - HOUR } as Session;

function setSessions(sessions: Session[] = [FORGE], busyState: Record<string, boolean> = {}) {
  sessionMock.mockReturnValue({ sessions, sessionsLoading: false, agentStatus: {}, busyState });
}

/** Every main chat's summary has answered and nothing asks: the board can be all clear. */
function settledChats(keys: string[] = [FORGE.key, KIM.key]) {
  summariesMock.mockImplementation(() => Object.fromEntries(keys.map((key) => [key, { status: 'ready', text: 'Done.', lastSpeaker: 'operator', judged: true }])));
}

async function renderView(props: Partial<Parameters<typeof AttentionView>[0]> = {}) {
  const onOpen = vi.fn<(target: OpenTarget) => void>();
  const utils = render(<AttentionView active compact={false} kanbanEnabled onOpen={onOpen} {...props} />);
  // The Later list and the hours answer.
  await pass(0);
  return { ...utils, onOpen };
}

async function pass(ms = UNDO_WINDOW_MS) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function itemOf(title: string): HTMLElement {
  const el = screen.getAllByTestId('attention-row-title').find((node) => node.textContent === title);
  if (!el) throw new Error(`No row titled ${title}`);
  return el.closest('[data-testid="attention-item"]') as HTMLElement;
}

const plate = () => screen.getByRole('region', { name: 'Start here' });
const heading = () => screen.getByRole('heading', { level: 1 });
const posts = () => fetchMock.mock.calls
  .filter(([, init]) => init?.method === 'POST' || init?.method === 'DELETE')
  .map(([url, init]) => ({ url, body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined, method: init?.method }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  setAttentionSegment('now');
  parked = [];
  seenOnServer = [];
  failing = new Set();
  activityStarts = [];
  rpcMock.mockReset();
  rpcMock.mockImplementation(defaultRpc);
  summariesMock.mockReset();
  summariesMock.mockImplementation(() => ({}));
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, init) => fakeServer(url, init));
  vi.stubGlobal('fetch', fetchMock);
  gatewayMock.mockReturnValue({ connectionState: 'connected', rpc: rpcMock, subscribe });
  setSessions();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Later', () => {
  it('parks a row through the undo window, keeps it on the server, and lists it in the Later group', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView();

    fireEvent.click(within(itemOf('Second review')).getByRole('button', { name: 'Later' }));
    const menu = screen.getByRole('menu', { name: 'Later' });
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'In 1 hour12:22',
      'This evening18:00',
      'Tomorrow morningSat 09:00',
      'When it changes',
    ]);
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^This evening/ }));

    const receipt = screen.getByTestId('attention-receipt');
    expect(receipt).toHaveTextContent('Later until 18:00');
    expect(within(receipt).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(heading()).toHaveAccessibleName('1 waiting on you');
    expect(posts()).toEqual([]);

    await pass();
    expect(posts()).toEqual([{ url: '/api/attention/later', method: 'POST', body: { key: 'tasks:t2:review', wake: 'time', until: new Date(2026, 10, 27, 18, 0).getTime() } }]);
    expect(screen.queryByTestId('attention-receipt')).toBeNull();
    expect(screen.queryAllByTestId('attention-row-title').map((node) => node.textContent)).not.toContain('Second review');
    expect(heading()).toHaveAccessibleName('1 waiting on you · 1 later');

    const group = screen.getByRole('button', { name: 'Later (1)' });
    expect(group).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(group);
    const line = screen.getByTestId('later-line');
    expect(line).toHaveTextContent('Second review');
    expect(within(line).getByText('until 18:00').className).toContain('font-mono');
  });

  it('Undo before the window closes sends nothing', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView();
    fireEvent.click(within(itemOf('Second review')).getByRole('button', { name: 'Later' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^When it changes/ }));
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Later until it changes');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await pass();
    expect(posts()).toEqual([]);
    expect(itemOf('Second review')).toBeInTheDocument();
  });

  it('a Later set elsewhere holds here: not counted, the facade not warm, and the heading says so', async () => {
    parked = [{ key: 'tasks:t1:review', wake: 'time', until: NOW + HOUR, parkedAt: NOW - MINUTE }];
    setSessions([FORGE, KIM]);
    settledChats();
    setSources({ tasks: [task()] });
    await renderView();

    expect(heading()).toHaveAccessibleName('Nothing needs you now · 1 later');
    expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();
    const facade = screen.getByTestId('attention-facade');
    expect(facade).toHaveAttribute('data-lights-out', 'true');
    expect(facade.querySelector('.pane[data-state="operator"]')).toBeNull();
    // Send takes the warm fill back.
    expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('data-warm', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Later (1)' }));
    expect(screen.getByTestId('later-line')).toHaveTextContent('until 12:22');
  });

  it('a reload keeps a parked item parked while the list is still being read', async () => {
    localStorage.setItem('nerve:attention:later', JSON.stringify([{ key: 'tasks:t1:review', wake: 'time', until: NOW + HOUR, parkedAt: NOW - MINUTE }]));
    fetchMock.mockImplementation(async (url, init) => (url === '/api/attention/later' && !init?.method ? new Promise<Response>(() => {}) : fakeServer(url, init)));
    setSources({ tasks: [task()] });
    await renderView();
    expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Later (1)' })).toBeInTheDocument();
  });

  it('a Later list that cannot be read parks nothing', async () => {
    localStorage.setItem('nerve:attention:later', JSON.stringify([{ key: 'tasks:t1:review', wake: 'time', until: NOW + HOUR, parkedAt: NOW - MINUTE }]));
    fetchMock.mockImplementation(async (url, init) => (url === '/api/attention/later' && !init?.method ? json({ error: 'down' }, 500) : fakeServer(url, init)));
    setSources({ tasks: [task()] });
    await renderView();
    expect(within(plate()).getByRole('heading', { level: 3 })).toHaveTextContent('Rotate the API keys');
  });

  it('Bring back returns the item at once and tells the server', async () => {
    parked = [{ key: 'tasks:t1:review', wake: 'change', stamp: NOW - 90 * MINUTE, parkedAt: NOW - MINUTE }];
    setSources({ tasks: [task()] });
    await renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Later (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bring back Rotate the API keys' }));
    expect(within(plate()).getByRole('heading', { level: 3 })).toHaveTextContent('Rotate the API keys');
    expect(heading()).toHaveAccessibleName('1 waiting on you');
    await pass(0);
    expect(posts()).toEqual([{ url: '/api/attention/later?key=tasks%3At1%3Areview', method: 'DELETE', body: undefined }]);
  });

  it('Bring back returns an item parked until a time at once, though the board\'s clock last ticked before the click', async () => {
    parked = [{ key: 'tasks:t1:review', wake: 'time', until: NOW + HOUR, parkedAt: NOW - MINUTE }];
    setSources({ tasks: [task()] });
    await renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Later (1)' }));
    // Twenty seconds on, the 30 s tick has not come yet.
    vi.setSystemTime(NOW + 20_000);
    fireEvent.click(screen.getByRole('button', { name: 'Bring back Rotate the API keys' }));
    expect(within(plate()).getByRole('heading', { level: 3 })).toHaveTextContent('Rotate the API keys');
    expect(screen.queryByRole('button', { name: /^Later \(/ })).toBeNull();
  });

  it('Bring back shows an item parked before this look in Waiting on you, not behind the new pill, while something else waits', async () => {
    // Parked before a reload: the list is already known when the look begins, so the item is not in
    // the look's baseline.
    parked = [{ key: 'tasks:t1:review', wake: 'change', stamp: NOW - 90 * MINUTE, parkedAt: NOW - MINUTE }];
    localStorage.setItem('nerve:attention:later', JSON.stringify(parked));
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView();
    expect(screen.queryByTestId('attention-new-pill')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Later (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bring back Rotate the API keys' }));
    expect(screen.queryByTestId('attention-new-pill')).toBeNull();
    expect(itemOf('Rotate the API keys')).toBeInTheDocument();
    expect(within(plate()).getByRole('heading', { level: 3 })).toHaveTextContent('Second review');
    expect(heading()).toHaveAccessibleName('2 waiting on you');
  });

  it('a parked item comes back by itself once it changes', async () => {
    parked = [{ key: 'tasks:t1:review', wake: 'change', stamp: NOW - 90 * MINUTE, parkedAt: NOW - MINUTE }];
    settledChats();
    setSources({ tasks: [task()] });
    const { rerender } = await renderView();
    expect(heading()).toHaveAccessibleName('Nothing needs you now · 1 later');
    setSources({ tasks: [task({ updatedAt: NOW - 5 * MINUTE })] });
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    expect(heading()).toHaveAccessibleName('1 waiting on you');
  });

  it('h opens the menu on the focused item; Escape closes it and gives focus back', async () => {
    setSources({ crons: [cron()] });
    await renderView();
    const row = itemOf('location-watch');
    within(row).getByTestId('attention-row').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'h' });
    const menu = screen.getByRole('menu', { name: 'Later' });
    expect(document.activeElement).toBe(within(menu).getAllByRole('menuitem')[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toHaveTextContent(/^This evening/);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(within(row).getByRole('button', { name: 'Later' }));
  });

  it('the plate offers Later among its quiet actions', async () => {
    setSources({ tasks: [task()] });
    await renderView();
    fireEvent.click(within(plate()).getByRole('button', { name: 'Later' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^In 1 hour/ }));
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Later until 12:22');
    expect(screen.getByTestId('attention-announcer')).toHaveTextContent('Later until 12:22: ‘Rotate the API keys’.');
  });
});

describe('Mark seen', () => {
  const FAILED_KEY = `tasks:f1:task-failed:${NOW - 3 * HOUR}`;
  const SEEN_URL = '/api/attention/seen';
  const seenReads = () => fetchMock.mock.calls.filter(([url, init]) => url === SEEN_URL && !init?.method);

  it('a failure marked seen on another device leaves Failing here, when the board next reads the list', async () => {
    setSessions([FORGE, KIM]);
    settledChats();
    setSources({ tasks: [failedTask()] });
    await renderView();
    expect(heading()).toHaveAccessibleName('1 failing');

    // Marked on the phone while this page stayed open: the list is read again every two minutes.
    seenOnServer = [FAILED_KEY];
    await pass(2 * MINUTE);
    expect(heading()).not.toHaveAccessibleName(/failing/);
    expect(screen.getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('nerve:attention:seen') ?? '[]')).toEqual([FAILED_KEY]);
  });

  it('is read again on Refresh', async () => {
    setSources({ tasks: [failedTask()] });
    await renderView();
    expect(seenReads()).toHaveLength(1);
    seenOnServer = [FAILED_KEY];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await pass(0);
    expect(seenReads()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();
  });

  it('is read again when the window gets focus, but not while the page is hidden', async () => {
    setSources({ tasks: [failedTask()] });
    await renderView();
    expect(seenReads()).toHaveLength(1);
    seenOnServer = [FAILED_KEY];
    act(() => { window.dispatchEvent(new Event('focus')); });
    await pass(0);
    expect(seenReads()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      act(() => { window.dispatchEvent(new Event('focus')); });
      await pass(0);
      expect(seenReads()).toHaveLength(2);
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
    }
  });

  it('Mark seen leaves Failing at once and tells the server', async () => {
    setSources({ tasks: [failedTask(), failedTask({ id: 'f2', title: 'Rebuild the cache' })] });
    await renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Mark Rebuild the index seen' }));
    expect(screen.getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();
    await pass(0);
    expect(posts()).toEqual([{ url: SEEN_URL, method: 'POST', body: { keys: [FAILED_KEY] } }]);
    expect(seenOnServer).toEqual([FAILED_KEY]);
  });

  it('Mark all seen is one request with every key', async () => {
    setSources({ tasks: [failedTask(), failedTask({ id: 'f2', title: 'Rebuild the cache' })] });
    await renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Mark all seen' }));
    await pass(0);
    expect(posts()).toEqual([{ url: SEEN_URL, method: 'POST', body: { keys: [FAILED_KEY, `tasks:f2:task-failed:${NOW - 3 * HOUR}`] } }]);
  });

  it('keys marked in this browser before the server kept any are sent up, and what other devices marked joins them', async () => {
    localStorage.setItem('nerve:attention:seen', JSON.stringify(['tasks:old:task-failed:1']));
    seenOnServer = ['tasks:phone:task-failed:2'];
    setSources({ tasks: [failedTask()] });
    await renderView();
    expect(posts()).toEqual([{ url: SEEN_URL, method: 'POST', body: { keys: ['tasks:old:task-failed:1'] } }]);
    expect(seenOnServer).toEqual(['tasks:phone:task-failed:2', 'tasks:old:task-failed:1']);
    expect(JSON.parse(localStorage.getItem('nerve:attention:seen') ?? '[]')).toEqual(['tasks:old:task-failed:1', 'tasks:phone:task-failed:2']);
    // Both are known now: the next read sends nothing.
    await pass(2 * MINUTE);
    expect(posts()).toHaveLength(1);
  });

  it('does not send back a key a full server list has dropped, which would push newer marks out', async () => {
    const full = Array.from({ length: 500 }, (_, index) => `tasks:k${index}:task-failed:1`);
    localStorage.setItem('nerve:attention:seen', JSON.stringify(['tasks:aged:task-failed:1']));
    seenOnServer = full;
    setSources({ tasks: [failedTask()] });
    await renderView();
    await pass(2 * MINUTE);
    expect(posts()).toEqual([]);
    expect(seenOnServer).toEqual(full);
  });

  it('a reload keeps a failure seen while the list is still being read', async () => {
    localStorage.setItem('nerve:attention:seen', JSON.stringify([FAILED_KEY]));
    fetchMock.mockImplementation(async (url, init) => (url === SEEN_URL && !init?.method ? new Promise<Response>(() => {}) : fakeServer(url, init)));
    setSources({ tasks: [failedTask()] });
    await renderView();
    expect(screen.getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();
    expect(heading()).not.toHaveAccessibleName(/failing/);
  });

  it('a list that cannot be read leaves this browser\'s own marks', async () => {
    localStorage.setItem('nerve:attention:seen', JSON.stringify([FAILED_KEY]));
    fetchMock.mockImplementation(async (url, init) => (url === SEEN_URL && !init?.method ? json({ error: 'down' }, 500) : fakeServer(url, init)));
    setSources({ tasks: [failedTask()] });
    await renderView();
    expect(screen.getByRole('button', { name: 'Seen (1)' })).toBeInTheDocument();
    expect(posts()).toEqual([]);
  });
});

describe('folding same-kind requests', () => {
  const four = () => [task(), review('t2', 'Index the archive', 40), review('t3', 'Tighten backups', 30), review('t4', 'Ship the PWA', 20)];

  it('three or more reviews from one agent fold into one row; the plate keeps its own', async () => {
    setSources({ tasks: four() });
    await renderView();

    expect(within(plate()).getByRole('heading', { level: 3 })).toHaveTextContent('Rotate the API keys');
    const fold = screen.getByTestId('attention-fold');
    expect(within(fold).getByTestId('attention-fold-title')).toHaveTextContent('Forge · 3 reviews ready');
    expect(fold).toHaveTextContent('Ship the PWA, Tighten backups, Index the archive');
    expect(within(fold).getByRole('button', { name: 'Approve all 3' }).className).toContain('border-input');
    expect(screen.queryAllByTestId('attention-row')).toHaveLength(0);

    fireEvent.click(within(fold).getByTestId('attention-fold-toggle'));
    const items = within(fold).getByTestId('attention-fold-items');
    expect(within(items).getAllByTestId('attention-row-title').map((node) => node.textContent)).toEqual(['Index the archive', 'Tighten backups', 'Ship the PWA']);
    expect(within(items).getAllByRole('button', { name: 'Approve' })).toHaveLength(3);
  });

  it('two do not fold', async () => {
    setSources({ tasks: [task(), review('t2', 'Index the archive', 40), review('t3', 'Tighten backups', 30)] });
    await renderView();
    expect(screen.queryByTestId('attention-fold')).toBeNull();
    expect(screen.getAllByTestId('attention-row')).toHaveLength(2);
  });

  it('Approve all is one action with one undo receipt, and sends each request when the window closes', async () => {
    const value = setSources({ tasks: four() });
    await renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Approve all 3' }));

    const receipt = screen.getByTestId('attention-receipt');
    expect(receipt).toHaveTextContent('Approved 3 from Forge');
    expect(within(receipt).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(heading()).toHaveAccessibleName('1 waiting on you');
    expect(screen.getByTestId('attention-announcer')).toHaveTextContent('Approved 3 from Forge. 1 left');
    expect(posts()).toEqual([]);

    // The receipt opens to list what it covers.
    const toggle = within(receipt).getByRole('button', { name: /Approved 3 from Forge/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(receipt).getByTestId('receipt-items')).toHaveTextContent('Index the archive');
    expect(within(receipt).getAllByRole('listitem').map((node) => node.textContent)).toEqual(['Index the archive', 'Tighten backups', 'Ship the PWA']);

    // A group's window is longer than one action's: 6s and 2s per item.
    await pass();
    expect(posts()).toEqual([]);
    expect(screen.getByTestId('receipt-countdown')).toHaveTextContent('6s');
    await pass(batchUndoWindowMs(3) - UNDO_WINDOW_MS);
    expect(posts().map((call) => call.url)).toEqual(['/api/kanban/tasks/t2/approve', '/api/kanban/tasks/t3/approve', '/api/kanban/tasks/t4/approve']);
    expect(value.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('attention-fold')).toBeNull();
  });

  it('a failure restores that one item with its error', async () => {
    failing = new Set(['/api/kanban/tasks/t3/approve']);
    setSources({ tasks: four() });
    await renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Approve all 3' }));
    await pass(batchUndoWindowMs(3));

    expect(screen.queryByTestId('attention-fold')).toBeNull();
    expect(screen.getAllByTestId('attention-row-title').map((node) => node.textContent)).toEqual(['Tighten backups']);
    expect(itemOf('Tighten backups')).toHaveTextContent('Could not approve: Task changed');
    expect(within(itemOf('Tighten backups')).getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('a on a closed fold opens it first; a second a approves them all', async () => {
    setSources({ tasks: four() });
    await renderView();
    const toggle = within(screen.getByTestId('attention-fold')).getByTestId('attention-fold-toggle');
    toggle.focus();
    fireEvent.keyDown(toggle, { key: 'a' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByTestId('attention-receipt')).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'a' });
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Approved 3 from Forge');
    await pass(batchUndoWindowMs(3));
    expect(posts()).toHaveLength(3);
  });

  it('Undo gives the fold back whole', async () => {
    setSources({ tasks: four() });
    await renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Approve all 3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('button', { name: 'Approve all 3' })).toBeInTheDocument();
    // Past the batch's own send time, so a send Undo failed to cancel would show.
    await pass(batchUndoWindowMs(3) + 1_000);
    expect(posts()).toEqual([]);
  });

  it('approvals of one command family fold, and Allow all waits until every command shows', async () => {
    const approval = (id: string, command: string, minutesAgo: number) => ({
      id,
      createdAtMs: NOW - minutesAgo * MINUTE,
      request: { command, agentId: 'forge', allowedDecisions: ['allow-once', 'deny'] },
    });
    rpcMock.mockImplementation(async (method: string) => (method === 'exec.approval.list'
      ? [approval('a1', 'git status', 9), approval('a2', 'git push', 8), approval('a3', 'git fetch', 7), approval('a4', 'git log', 6)]
      : {}));
    setSources();
    await renderView();
    await pass(0);

    const fold = screen.getByTestId('attention-fold');
    expect(fold).toHaveTextContent('Forge · 3 git commands to allow');
    expect(within(fold).queryByRole('button', { name: /^Allow all/ })).toBeNull();
    fireEvent.click(within(fold).getByTestId('attention-fold-toggle'));
    expect(within(fold).getByRole('button', { name: 'Allow all 3' })).toBeInTheDocument();
    // Deny is never the fold's action.
    expect(within(fold).queryByRole('button', { name: /^Deny all/ })).toBeNull();
  });

  it("a fold with a command its row cannot show whole holds Allow all; a opens that item, then a takes them all", async () => {
    const approval = (id: string, command: string, minutesAgo: number) => ({
      id,
      createdAtMs: NOW - minutesAgo * MINUTE,
      request: { command, agentId: 'forge', allowedDecisions: ['allow-once', 'deny'] },
    });
    const long = `git commit -m "${'x'.repeat(240)}"`;
    rpcMock.mockImplementation(async (method: string) => (method === 'exec.approval.list'
      ? [approval('a1', 'git status', 9), approval('a2', long, 8), approval('a3', 'git fetch', 7), approval('a4', 'git log', 6)]
      : {}));
    setSources();
    await renderView();
    await pass(0);

    const fold = screen.getByTestId('attention-fold');
    const toggle = within(fold).getByTestId('attention-fold-toggle');
    toggle.focus();
    fireEvent.keyDown(toggle, { key: 'a' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // The long command's row is collapsed, so Allow all waits and a does not close the fold.
    expect(within(fold).queryByRole('button', { name: /^Allow all/ })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'a' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(fold).getByText(long, { selector: 'pre, code, [data-testid="attention-command"]' })).toBeInTheDocument();
    expect(within(fold).getByRole('button', { name: 'Allow all 3' })).toBeInTheDocument();
  });

  it('a held key acts once: its repeats never take what the first press only opened', async () => {
    setSources({ tasks: four() });
    await renderView();
    const toggle = within(screen.getByTestId('attention-fold')).getByTestId('attention-fold-toggle');
    toggle.focus();
    fireEvent.keyDown(toggle, { key: 'a' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'a', repeat: true });
    expect(screen.queryByTestId('attention-receipt')).toBeNull();
  });
});

describe('phone swipe', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 300, height: 60, top: 0, left: 0, right: 300, bottom: 60, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
  });

  const swipeRow = (title: string) => within(itemOf(title)).getByTestId('swipe-row');
  const drag = (el: HTMLElement, points: Array<[number, number]>, release = true) => {
    const [[x0, y0], ...rest] = points;
    fireEvent.pointerDown(el, { pointerId: 1, pointerType: 'touch', clientX: x0, clientY: y0 });
    for (const [x, y] of rest) fireEvent.pointerMove(el, { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y });
    const [x, y] = points[points.length - 1];
    if (release) fireEvent.pointerUp(el, { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y });
  };

  it('swipe right past half the row applies the main action, with its word revealed behind the row', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView({ compact: true });
    const row = swipeRow('Second review');
    expect(row.className).toContain('touch-pan-y');

    drag(row, [[10, 100], [30, 101], [200, 102]], false);
    const reveal = within(row).getByTestId('swipe-reveal');
    expect(reveal).toHaveTextContent('Approve');
    expect(reveal).toHaveAttribute('data-armed', 'true');
    expect(within(row).getByTestId('swipe-front').style.transform).toBe('translateX(190px)');
    fireEvent.pointerUp(row, { pointerId: 1, pointerType: 'touch', clientX: 200, clientY: 102 });

    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Approved ‘Second review’');
    // The buttons stay.
    expect(within(plate()).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('a drag survives the button under the finger losing its capture to the row (real touch)', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView({ compact: true });
    const row = swipeRow('Second review');
    const toggle = within(row).getByTestId('attention-row');
    fireEvent.pointerDown(toggle, { pointerId: 1, pointerType: 'touch', clientX: 250, clientY: 100 });
    fireEvent.pointerMove(toggle, { pointerId: 1, pointerType: 'touch', clientX: 230, clientY: 100 });
    // The browser had captured the touch on the button; the row taking it fires this on the button.
    fireEvent(toggle, new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1 }));
    fireEvent.pointerMove(toggle, { pointerId: 1, pointerType: 'touch', clientX: 60, clientY: 100 });
    expect(within(row).getByTestId('swipe-front').style.transform).toBe('translateX(-190px)');
    fireEvent.pointerUp(toggle, { pointerId: 1, pointerType: 'touch', clientX: 60, clientY: 100 });
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Later until 12:22');
  });

  it('swipe left past half parks it Later for an hour', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView({ compact: true });
    const row = swipeRow('Second review');
    drag(row, [[250, 100], [230, 100], [80, 100]], false);
    expect(within(row).getByTestId('swipe-reveal')).toHaveTextContent('Later in 1 hour');
    fireEvent.pointerUp(row, { pointerId: 1, pointerType: 'touch', clientX: 80, clientY: 100 });
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Later until 12:22');
    await pass();
    expect(posts()).toEqual([{ url: '/api/attention/later', method: 'POST', body: { key: 'tasks:t2:review', wake: 'time', until: NOW + HOUR } }]);
  });

  it('springs back short of half, and the release does not open the row', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView({ compact: true });
    const row = swipeRow('Second review');
    drag(row, [[10, 100], [30, 100], [120, 100]]);
    fireEvent.click(within(row).getByTestId('attention-row'));
    expect(screen.queryByTestId('attention-receipt')).toBeNull();
    const front = within(row).getByTestId('swipe-front');
    expect(front.style.transform).toBe('');
    expect(front.style.transition).toContain('transform 200ms');
    expect(within(row).getByTestId('attention-row')).toHaveAttribute('aria-expanded', 'false');
  });

  it('after a swipe that sprang back, the next tap on the row\'s button still works', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView({ compact: true });
    const row = swipeRow('Second review');
    // A touch drag ends without a click.
    drag(row, [[10, 100], [30, 100], [120, 100]]);
    const approve = within(itemOf('Second review')).getByRole('button', { name: 'Approve' });
    fireEvent.pointerDown(approve, { pointerId: 3, pointerType: 'touch', clientX: 250, clientY: 100 });
    fireEvent.pointerUp(approve, { pointerId: 3, pointerType: 'touch', clientX: 250, clientY: 100 });
    fireEvent.click(approve);
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Approved ‘Second review’');
  });

  it('a vertical drag across the rows does nothing: scrolling wins', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20), review('t3', 'Third review', 10)] });
    await renderView({ compact: true });
    const row = swipeRow('Second review');
    // Mostly down: it lets go after the first 10px, then even a long sideways move is ignored.
    drag(row, [[10, 100], [14, 130], [260, 400]]);
    expect(within(row).getByTestId('swipe-front').style.transform).toBe('');
    expect(within(row).queryByTestId('swipe-reveal')).toBeNull();
    expect(screen.queryByTestId('attention-receipt')).toBeNull();
    // A cancelled gesture (the browser took it to scroll) resets too.
    const other = swipeRow('Third review');
    fireEvent.pointerDown(other, { pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 100 });
    fireEvent.pointerMove(other, { pointerId: 2, pointerType: 'touch', clientX: 60, clientY: 102 });
    fireEvent.pointerCancel(other, { pointerId: 2, pointerType: 'touch' });
    expect(within(other).getByTestId('swipe-front').style.transform).toBe('');
    expect(screen.queryByTestId('attention-receipt')).toBeNull();
  });

  it('never rejects, denies, stops or pauses: a proposal swipes to Approve, a failing cron to Run now', async () => {
    setSources({ tasks: [task()], proposals: [proposal()], crons: [cron()] });
    await renderView({ compact: true });
    const proposalRow = swipeRow('Write release notes');
    drag(proposalRow, [[10, 100], [30, 100], [100, 100]], false);
    expect(within(proposalRow).getByTestId('swipe-reveal')).toHaveTextContent(/^Approve$/);
    fireEvent.pointerCancel(proposalRow, { pointerId: 1 });
    const cronRow = swipeRow('location-watch');
    drag(cronRow, [[10, 100], [30, 100], [100, 100]], false);
    expect(within(cronRow).getByTestId('swipe-reveal')).toHaveTextContent(/^Run now$/);
  });

  it('on an agent question, swipe right opens the Reply field instead of sending', async () => {
    const chat = { key: 'agent:kim:telegram:direct:1', channel: 'telegram', updatedAt: NOW - 20 * MINUTE } as Session;
    setSessions([FORGE, KIM, chat]);
    summariesMock.mockImplementation(() => ({ [chat.key]: { status: 'ready', text: 'Asked.', lastSpeaker: 'agent', lastAt: NOW - 20 * MINUTE, judged: true, ask: 'Should I post the notes?' } }));
    setSources({ tasks: [task()] });
    await renderView({ compact: true });
    const row = swipeRow('Kim');
    drag(row, [[10, 100], [30, 100], [220, 100]]);
    expect(screen.getByRole('textbox', { name: /Reply to Kim/ })).toBeInTheDocument();
    expect(rpcMock).not.toHaveBeenCalledWith('chat.send', expect.anything());
  });

  it('under reduced motion the row springs back at once', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView({ compact: true });
    const row = swipeRow('Second review');
    drag(row, [[10, 100], [30, 100], [90, 100]]);
    expect(within(row).getByTestId('swipe-front').style.transition).toBe('none');
  });

  it('the desk has no swipe', async () => {
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView();
    expect(within(itemOf('Second review')).queryByTestId('swipe-row')).toBeNull();
  });
});

describe('since you looked, as one line', () => {
  it('back after being away, says what changed in place of the day paragraph, each clause a jump', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
    setSources({ tasks: [task(), review('t2', 'Second review', 20), failedTask()] });
    await renderView();

    const line = screen.getByTestId('attention-since-line');
    expect(line).toHaveTextContent('Since 09:22: Forge sent 2 reviews, Rebuild the index started failing. Done');
    expect(screen.queryByTestId('day-paragraph')).toBeNull();
    // The slot takes only the line's own height, not the paragraph's four lines.
    expect(screen.getByTestId('attention-day-slot')).toContainElement(line);
    expect(screen.getByTestId('attention-day-slot').className).not.toContain('min-h-');

    fireEvent.click(within(line).getByRole('button', { name: 'Forge sent 2 reviews' }));
    expect(plate()).toHaveClass('facade-hit');
    expect(itemOf('Second review')).toHaveClass('facade-hit');
    expect(itemOf('Rebuild the index')).not.toHaveClass('facade-hit');
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(plate()).not.toHaveClass('facade-hit');

    fireEvent.click(within(line).getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('attention-since-line')).toBeNull();
    expect(screen.getByTestId('day-paragraph')).toBeInTheDocument();
    // The paragraph's four lines come back with it.
    expect(screen.getByTestId('attention-day-slot').className).toContain('min-h-[calc(4*1.625rem+1.25rem)]');
  });

  it('counts the tasks agents closed while the operator was away', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
    const closed = (id: string, minutesAgo: number) => task({ id, title: id, status: 'done', completedAt: NOW - minutesAgo * MINUTE, updatedAt: NOW - minutesAgo * MINUTE });
    setSources({ tasks: [closed('d1', 50), closed('d2', 20), closed('older', 200), review('t2', 'Second review', 20)] });
    await renderView();
    expect(screen.getByTestId('attention-since-line')).toHaveTextContent('Since 09:22: Forge sent a review, 2 tasks done. Done');
  });

  it('gives way once the operator acts on an item', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    await renderView();
    expect(screen.getByTestId('attention-since-line')).toBeInTheDocument();
    fireEvent.click(within(itemOf('Second review')).getByRole('button', { name: 'Approve' }));
    expect(screen.queryByTestId('attention-since-line')).toBeNull();
    expect(screen.getByTestId('day-paragraph')).toBeInTheDocument();
  });

  it('gives way once the operator marks all seen', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
    setSources({ tasks: [failedTask(), failedTask({ id: 'f2', title: 'Rebuild the cache' })] });
    await renderView();
    expect(screen.getByTestId('attention-since-line')).toHaveTextContent('Rebuild the index started failing, Rebuild the cache started failing');
    fireEvent.click(screen.getByRole('button', { name: 'Mark all seen' }));
    expect(screen.queryByTestId('attention-since-line')).toBeNull();
  });

  it('never appears mid-look as the clock runs past 30 minutes since the last look', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 20 * MINUTE));
    setSources({ tasks: [task(), review('t2', 'Second review', 5)] });
    await renderView();
    expect(screen.queryByTestId('attention-since-line')).toBeNull();
    await pass(15 * MINUTE);
    expect(screen.queryByTestId('attention-since-line')).toBeNull();
  });

  it('says nothing after a short absence', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 10 * MINUTE));
    setSources({ tasks: [task(), review('t2', 'Second review', 5)] });
    await renderView();
    expect(screen.queryByTestId('attention-since-line')).toBeNull();
    expect(screen.getByTestId('day-paragraph')).toBeInTheDocument();
  });

  /** The tab goes to the background or comes back, as the browser reports it. */
  function setPageVisibility(state: 'hidden' | 'visible') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  }

  /** The sources answer again after the page is back: new status objects, checked now. */
  function answerAgain(overrides: Parameters<typeof setSources>[0]) {
    const at = Date.now();
    const sources: Record<Polled, SourceStatus> = {
      tasks: { state: 'live', checkedAt: at },
      proposals: { state: 'live', checkedAt: at },
      crons: { state: 'live', checkedAt: at },
    };
    sourcesMock.mockReturnValue({ ...setSources(overrides), sources });
  }

  afterEach(() => {
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('a tab kept open through a night away starts a new look when it comes back', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 10 * MINUTE));
    const sources = setSources({ tasks: [task()] });
    const { rerender } = await renderView();
    expect(screen.queryByTestId('attention-since-line')).toBeNull();
    sources.refresh.mockClear();

    // The operator leaves the tab at 11:27 and returns in the evening; a review came in meanwhile.
    vi.setSystemTime(NOW + 5 * MINUTE);
    setPageVisibility('hidden');
    vi.setSystemTime(NOW + 10 * HOUR);
    setPageVisibility('visible');
    // Like Refresh, it asks the sources again and holds the line until they answer.
    expect(sources.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('attention-since-line')).toBeNull();
    answerAgain({ tasks: [task(), review('t2', 'Second review', -9 * 60)] });
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    await pass(0);

    expect(screen.getByTestId('attention-since-line')).toHaveTextContent('Since 11:27: Forge sent a review.');
    expect(screen.queryByTestId('day-paragraph')).toBeNull();
  });

  it('a new look brings the line back for an operator who had already dismissed it', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 2 * HOUR));
    setSources({ tasks: [task(), review('t2', 'Second review', 20)] });
    const { rerender } = await renderView();
    fireEvent.click(within(screen.getByTestId('attention-since-line')).getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('attention-since-line')).toBeNull();

    vi.setSystemTime(NOW + 5 * MINUTE);
    setPageVisibility('hidden');
    vi.setSystemTime(NOW + 10 * HOUR);
    setPageVisibility('visible');
    answerAgain({ tasks: [task(), review('t2', 'Second review', 20), failedTask({ updatedAt: NOW + 9 * HOUR, run: { sessionKey: 'agent:forge:subagent:index', startedAt: NOW + 8 * HOUR, endedAt: NOW + 9 * HOUR, status: 'error', error: 'Tests failed' } })] });
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    await pass(0);

    expect(screen.getByTestId('attention-since-line')).toHaveTextContent('Since 11:27: Rebuild the index started failing.');
  });

  it('a short hop to another tab keeps the look and asks the sources for nothing', async () => {
    localStorage.setItem('nerve:attention:lastLook', String(NOW - 10 * MINUTE));
    const sources = setSources({ tasks: [task()] });
    const { rerender } = await renderView();
    sources.refresh.mockClear();

    vi.setSystemTime(NOW + 5 * MINUTE);
    setPageVisibility('hidden');
    vi.setSystemTime(NOW + 20 * MINUTE);
    setPageVisibility('visible');
    expect(sources.refresh).not.toHaveBeenCalled();
    answerAgain({ tasks: [task(), review('t2', 'Second review', -15)] });
    rerender(<AttentionView active compact={false} kanbanEnabled onOpen={vi.fn()} />);
    await pass(0);

    expect(screen.queryByTestId('attention-since-line')).toBeNull();
    expect(screen.getByTestId('day-paragraph')).toBeInTheDocument();
  });
});

describe('the phone first screen', () => {
  it('leads with the heading, Failing and Waiting on you; the facade follows as Agents, then Since you looked', async () => {
    setSessions([FORGE, KIM], { 'agent:forge:main': true });
    setSources({ tasks: [task(), failedTask()] });
    await renderView({ compact: true });
    const now = screen.getByTestId('attention-now-pane');
    const sections = within(now).getAllByRole('heading', { level: 2 }).map((node) => node.textContent);
    expect(sections.slice(0, 4)).toEqual(['Failing', 'Waiting on you', 'Agents', 'Since you looked']);
    // The heading wraps between counts, never inside one.
    // Each count carries its dot in front, hidden from assistive tech and clipped at a line start.
    const counts = [...heading().querySelectorAll('.whitespace-nowrap')].map((node) => node.textContent?.replace(/^·/, ''));
    expect(counts).toEqual(['1 failing', '1 waiting on you', '1 working']);
    for (const node of heading().querySelectorAll('.whitespace-nowrap')) {
      expect(node.firstElementChild).toHaveAttribute('aria-hidden', 'true');
    }
  });

  it('a facade row is one line on a phone: name, the last six hours, and the words only while the agent works', async () => {
    setSessions([FORGE, KIM], { 'agent:forge:main': true });
    setSources();
    await renderView({ compact: true });
    const rows = screen.getAllByTestId('agent-line');
    const forge = rows.find((row) => row.textContent?.startsWith('Forge'))!;
    const kim = rows.find((row) => row.textContent?.startsWith('Kim'))!;
    expect(forge.querySelectorAll('.facade-cell')).toHaveLength(6);
    expect(forge.querySelector('.facade-end')).not.toBeNull();
    expect(kim.querySelector('.facade-end')).toBeNull();
    expect(kim).not.toHaveTextContent('idle');
  });
});

describe('the desk facade', () => {
  it('lays name, hour cells and words out as one grid per row, the ruler on the same cells', async () => {
    setSessions([FORGE, KIM]);
    setSources();
    await renderView();
    const facade = screen.getByTestId('attention-facade');
    const ruler = facade.querySelector('.facade-ruler')!;
    const marks = ruler.querySelectorAll('.facade-label');
    for (const row of facade.querySelectorAll('.facade-row')) {
      const parts = [...row.children].map((child) => child.className);
      expect(parts[0]).toContain('facade-name');
      expect(parts[1]).toContain('facade-cells');
      expect(parts[2]).toContain('facade-end');
      expect(row.querySelectorAll('.facade-cell')).toHaveLength(marks.length);
    }
    // The words sit in their own column at the row's end: "idle" too.
    expect(facade.querySelectorAll('.facade-end')).toHaveLength(2);
  });
});

describe('the working day', () => {
  it('starts at 04:00: at 01:30 the facade still asks for the day before, from 04:00', async () => {
    vi.setSystemTime(new Date(2026, 10, 28, 1, 30).getTime());
    setSources();
    await renderView();
    expect(activityStarts.at(-1)).toBe(new Date(2026, 10, 27, 4, 0).getTime());
  });

  it('after 04:00 it asks for today from 04:00', async () => {
    setSources();
    await renderView();
    expect(activityStarts.at(-1)).toBe(new Date(2026, 10, 27, 4, 0).getTime());
  });
});
