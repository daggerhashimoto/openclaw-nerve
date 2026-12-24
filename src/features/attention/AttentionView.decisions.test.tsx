/**
 * What becomes of a decision made on the Desk: it is sent as it was made, at once when the Desk is left, and
 * its line says what really happened.
 */

import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import { makeTask } from '@/features/kanban/testTasks';
import { questionGateway } from '@/features/questions/testQuestions';
import type { GatewayEvent, Session } from '@/types';
import { setAttentionSegment } from './attentionSegment';
import { AttentionView } from './AttentionView';
import { UNDO_WINDOW_MS } from './deferredActions';
import { lead, rowOf } from './testDesk';
import type { SourceStatus } from './types';

const NOW = Date.UTC(2026, 10, 27, 8, 22);
const MINUTE = 60_000;
const CHAT = 'agent:scout:main';

const sourcesMock = vi.fn();
const gatewayMock = vi.fn();
const sessions = [
  { key: 'agent:forge:main', identityName: 'Forge', updatedAt: NOW - 60 * MINUTE },
  { key: CHAT, identityName: 'Scout', updatedAt: NOW - 60 * MINUTE },
] as Session[];
const session = { sessions, sessionsLoading: false, agentStatus: {}, busyState: {} };

vi.mock('./desk/Dictation', () => ({ Dictation: () => null }));
vi.mock('./useAttentionSummaries', () => ({ useAttentionSummaries: () => ({}) }));
vi.mock('./useAttentionSources', () => ({ useAttentionSources: () => sourcesMock() }));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => session }));
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gatewayMock() }));

const listeners = new Set<(event: GatewayEvent) => void>();
let approvals: unknown[] = [];
let answer: (method: string, params?: Record<string, unknown>) => unknown = () => ({});
const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
  if (method === 'exec.approval.list') return approvals;
  const result = answer(method, params);
  if (result instanceof Error) throw result;
  return result;
});
const subscribe = (listener: (event: GatewayEvent) => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const emit = (event: string, payload: unknown) => act(async () => { for (const listener of [...listeners]) listener({ type: 'event', event, payload } as GatewayEvent); });
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

const command = (id: string) => ({
  id, createdAtMs: NOW - 5 * MINUTE, expiresAtMs: NOW + 30 * MINUTE,
  request: { command: 'npm run deploy', agentId: 'forge', sessionKey: 'agent:forge:main', allowedDecisions: ['allow-once', 'deny'] },
});
const review = (over: Partial<KanbanTask> = {}) => makeTask({
  id: 't1', title: 'Rotate the keys', status: 'review', assignee: 'agent:forge', result: 'Rotated.', resultAt: NOW - 9 * MINUTE, updatedAt: NOW - 9 * MINUTE, version: 3, ...over,
});

let live: SourceStatus = { state: 'live', checkedAt: NOW };
function setTasks(tasks: KanbanTask[]) {
  sourcesMock.mockReturnValue({ tasks, proposals: [], crons: [], sources: { tasks: live, proposals: live, crons: live }, refresh: vi.fn() });
}
function setLine(connectionState: 'connected' | 'reconnecting') {
  gatewayMock.mockReturnValue({ connectionState, rpc, subscribe, methods: new Set(['exec.approval.list', 'exec.approval.resolve']) });
}

function open(wrap: (view: ReactNode) => ReactNode = (view) => view) {
  const onOpen = vi.fn();
  const view = (active: boolean) => wrap(<AttentionView active={active} compact={false} kanbanEnabled onOpen={(target) => onOpen(target)} />);
  const drawn = render(view(true));
  return { onOpen, draw: (active = true) => act(async () => drawn.rerender(view(active))) };
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sent = (method: string) => rpc.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const posts = () => fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && url.startsWith('/api/kanban')).map(([url, init]) => [url, JSON.parse(String(init?.body ?? 'null'))]);
const press = (button: string, within_: HTMLElement) => act(async () => { fireEvent.click(within(within_).getByRole('button', { name: button })); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  setAttentionSegment('now');
  listeners.clear();
  live = { state: 'live', checkedAt: NOW };
  approvals = [];
  answer = () => ({});
  rpc.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  setTasks([]);
  setLine('connected');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('leaving the Desk', () => {
  it('sends what waits for Undo at once, as it stood at the press', async () => {
    const gateway = questionGateway([{
      id: 'q1', agentId: 'scout', sessionKey: CHAT, createdAtMs: NOW - MINUTE, expiresAtMs: NOW + 20 * MINUTE, status: 'pending',
      questions: [{ questionId: 'db', header: 'Database', question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'Another' }] }],
    }] as never);
    setTasks([review()]);
    const { draw } = open((view) => <gateway.Provider sessionKey={CHAT}>{view}</gateway.Provider>);
    await pass(0);
    await act(async () => { fireEvent.click(screen.getByRole('radio', { name: /Postgres/ })); });
    await press('Submit answer', lead()!);
    await press('Approve', rowOf('Rotate the keys'));
    expect(gateway.sent()).toEqual([]);
    expect(posts()).toEqual([]);

    await draw(false);
    expect(gateway.sent()).toHaveLength(1);
    expect(JSON.stringify(gateway.sent()[0])).toContain('Postgres');
    expect(posts()).toEqual([['/api/kanban/tasks/t1/approve', { version: 3 }]]);
    await pass(UNDO_WINDOW_MS * 2);
    expect(gateway.sent()).toHaveLength(1);
    expect(posts()).toHaveLength(1);
  });
});

describe('an action that did not go through', () => {
  it('says so where its row stood, and keeps saying it until it was seen', async () => {
    approvals = [command('d1')];
    setTasks([review()]);
    answer = (method) => (method === 'exec.approval.resolve' ? new Error('unknown or expired approval id') : {});
    open();
    await pass(50);
    fireEvent.pointerOver(rowOf('Rotate the keys'), { pointerType: 'mouse' });
    await press('Allow once', lead()!);
    expect(screen.getByText('Allowed once.')).toBeInTheDocument();

    approvals = [];
    await emit('exec.approval.resolved', { id: 'd1', decision: 'deny' });
    await pass(UNDO_WINDOW_MS);
    expect(screen.queryByText('Allowed once.')).toBeNull();
    expect(screen.getByTestId('attention-failed')).toHaveTextContent('Could not allow “npm run deploy”. The command was denied elsewhere.');

    fireEvent.pointerLeave(document.querySelector('.desk-grid')!);
    await pass(UNDO_WINDOW_MS);
    await press('Dismiss', screen.getByTestId('attention-failed'));
    expect(screen.queryByTestId('attention-failed')).toBeNull();
  });

  it('gives the note back that a task was to be sent back with', async () => {
    setTasks([review()]);
    fetchMock.mockImplementation(async (url) => (url.endsWith('/reject') ? new Response(JSON.stringify({ error: 'internal', details: 'Disk full.' }), { status: 500 }) : new Response('{}', { status: 200 })));
    open();
    await pass(0);
    await press('Send back', lead()!);
    fireEvent.change(screen.getByRole('textbox', { name: 'What needs to change' }), { target: { value: 'Shorter.' } });
    await act(async () => { fireEvent.submit(screen.getByRole('textbox', { name: 'What needs to change' })); });
    expect(screen.getByText('Sent back.')).toBeInTheDocument();
    await pass(UNDO_WINDOW_MS);
    expect(posts()).toEqual([['/api/kanban/tasks/t1/reject', { note: 'Shorter.', start: true, version: 3 }]]);
    expect(screen.getByRole('alert')).toHaveTextContent('Disk full.');
    await press('Send back', document.querySelector<HTMLElement>('.desk-lead')!);
    expect(screen.getByRole('textbox', { name: 'What needs to change' })).toHaveValue('Shorter.');
  });

  it('is told as what it was when only half of it worked', async () => {
    setTasks([review()]);
    fetchMock.mockImplementation(async (url) => new Response(JSON.stringify(url.endsWith('/reject')
      ? { ...review({ status: 'todo', version: 5 }), startError: { error: 'invalid_execution_target', details: 'No such agent.' } } : {}), { status: 200 }));
    open();
    await pass(0);
    await press('Send back', lead()!);
    fireEvent.pointerOver(lead()!, { pointerType: 'mouse' });
    fireEvent.change(screen.getByRole('textbox', { name: 'What needs to change' }), { target: { value: 'Shorter.' } });
    await act(async () => { fireEvent.submit(screen.getByRole('textbox', { name: 'What needs to change' })); });
    live = { state: 'live', checkedAt: NOW + UNDO_WINDOW_MS };
    await pass(UNDO_WINDOW_MS);
    expect(screen.getByTestId('attention-gone')).toHaveTextContent('Sent back ‘Rotate the keys’, but its agent did not start: No such agent.');
  });
});

describe('while the line is down', () => {
  it('a decision stays as not sent, counts as waiting, and goes out with a press once the line is back', async () => {
    approvals = [command('d2')];
    const { draw } = open();
    await pass(50);
    await press('Allow once', lead()!);
    setLine('reconnecting');
    await draw();
    await pass(UNDO_WINDOW_MS);
    expect(sent('exec.approval.resolve')).toEqual([]);
    const line = () => screen.getByTestId('attention-receipt');
    expect(line()).toHaveTextContent('Not sent, because the line is down. “Allow once” for npm run deploy is kept here.');
    expect(screen.queryByText(/Could not/)).toBeNull();

    setLine('connected');
    await draw();
    await pass(UNDO_WINDOW_MS);
    expect(sent('exec.approval.resolve')).toEqual([]);
    // The keys reach it like any other row, and `a` sends it
    act(() => within(line()).getByRole('button', { name: 'Undo' }).focus());
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'a' }); });
    expect(sent('exec.approval.resolve')).toEqual([{ id: 'd2', decision: 'allow-once' }]);
  });
});

describe('the order', () => {
  it('has the command to allow first, though the pointer lay on the page while it was read', async () => {
    let ready: (list: unknown[]) => void = () => {};
    rpc.mockImplementationOnce(() => new Promise((resolve) => { ready = resolve; }));
    setTasks([review()]);
    open();
    await pass(0);
    fireEvent.pointerOver(document.querySelector('[data-column="left"]')!, { pointerType: 'mouse' });
    expect(lead()).toHaveTextContent('Rotate the keys');
    await act(async () => { ready([command('d3')]); });
    await pass(50);
    expect(lead()).toHaveTextContent('Forge wants to run a command');
    expect([...document.querySelectorAll('[data-held-key]')].map((row) => row.getAttribute('data-held-key'))).toEqual(['approvals:d3:approval', expect.stringContaining('tasks:t1')]);
  });
});
