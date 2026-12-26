import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferredActions, UNDO_WINDOW_MS } from '../deferredActions';
import type { AgentSlotGroup, WorkingSlot, WorkingSlotsBoard } from '../slots/buildWorkingSlots';
import type { AttentionItem } from '../types';
import type { DeskEnv } from './deskEnv';
import { InDesk } from './InDesk';
import { testEnv } from './testEnv';
import { Working, WorkingBar } from './Working';

const NOW = Date.UTC(2026, 11, 7, 14, 30);
const MINUTE = 60_000;
vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => ({}) }));

const slot = (title: string, minutes: number, over: Partial<WorkingSlot> = {}): WorkingSlot => ({
  key: title, title, agentId: 'forge', kind: 'subagent', state: 'live', since: NOW - minutes * MINUTE, sessionKey: `agent:forge:subagent:${title}`,
  open: { type: 'session', key: `agent:forge:subagent:${title}` }, rank: 2, ...over,
});
const group = (agentId: string, name: string, slots: WorkingSlot[]): AgentSlotGroup => ({ key: agentId, agentId, name, roomOpen: null, contextPct: null, slots });
const board = (groups: AgentSlotGroup[], idle: WorkingSlotsBoard['idle'] = []): WorkingSlotsBoard => ({
  slotCount: groups.reduce((n, { slots }) => n + slots.length, 0), agentCount: groups.length, groups, idle, waiting: 0,
});
const IDLE = [{ key: 'scout', agentId: 'scout', name: 'Scout', open: { type: 'session', key: 'agent:scout:main' } }] as unknown as WorkingSlotsBoard['idle'];

type Props = ComponentProps<typeof Working>;
function view(over: Partial<Props>, env: DeskEnv = testEnv()) {
  const props: Props = { board: board([]), now: NOW, held: false, still: over.held ?? false, fresh: 0, unknown: false, statusOf: () => undefined, onSteer: vi.fn(), canSteer: () => true, ...over };
  return <InDesk env={env}><Working {...props} /></InDesk>;
}
const runs = () => screen.getAllByTestId('working-slot');
const titles = () => runs().map((run) => run.querySelector('.desk-run-title')?.textContent);
const openRuns = () => runs().filter((run) => run.dataset.open).map((run) => run.querySelector('.desk-run-title')?.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => { vi.useRealTimers(); });

describe('the work under way', () => {
  it('has the first run open and the others closed, until another one is opened, or none', () => {
    render(view({ board: board([group('forge', 'Forge', [slot('Audit', 20), slot('Notes', 5)])]) }));
    expect(openRuns()).toEqual(['Audit']);
    fireEvent.click(within(runs()[1]).getByRole('button', { name: /Notes/ }));
    expect(openRuns()).toEqual(['Notes']);
    fireEvent.click(within(runs()[1]).getByRole('button', { name: /Notes/ }));
    expect(openRuns()).toEqual([]);
  });

  it('puts what went quiet first, and says since when', () => {
    render(view({ board: board([
      group('forge', 'Forge', [slot('Audit', 20)]),
      group('scout', 'Scout', [slot('Notes', 400, { agentId: 'scout', state: 'quiet', quietSince: NOW - 5 * 60 * MINUTE })]),
    ]) }));
    expect(titles()).toEqual(['Notes', 'Audit']);
    expect(runs()[0]).toHaveTextContent('quiet for 5 hours');
    expect(within(runs()[0]).getByRole('img', { name: 'Scout, waits for you' })).toBeInTheDocument();
  });

  it('shows six of many, and the others on request', () => {
    const nine = Array.from({ length: 9 }, (_, i) => slot(`Run ${i + 1}`, 90 - i));
    render(view({ board: board([group('forge', 'Forge', nine)]) }));
    expect(runs()).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: '3 more' }));
    expect(runs()).toHaveLength(9);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(runs()).toHaveLength(6);
  });

  it.each([
    [{ status: 'THINKING' }, 'thinking'],
    [{ status: 'STREAMING' }, 'writing'],
    [{ status: 'THINKING', toolName: 'exec', toolDescription: 'running command' }, 'running command'],
    [{ status: 'THINKING', toolName: 'read', toolCall: 'reading notes' }, 'reading notes'],
  ] as const)('shows activity beside %s in open and closed runs', (status, words) => {
    const work = board([group('forge', 'Forge', [slot('Audit', 20), slot('Notes', 5)])]);
    render(view({ board: work, statusOf: () => ({ ...status, since: NOW }) }));
    for (const run of runs()) {
      const line = within(run).getByTestId('run-doing');
      expect(line).toHaveTextContent(words);
      expect(line.querySelector('.desk-run-dots')).toHaveAttribute('aria-hidden', 'true');
    }
  });

  it('keeps the dots outside a long command’s ellipsis and reveals the whole command when opened', () => {
    const command = `npm test ${'very-long-path/'.repeat(30)}spec.ts`;
    const work = board([group('forge', 'Forge', [slot('Audit', 20), slot('Notes', 5)])]);
    render(view({ board: work, statusOf: () => ({ status: 'THINKING', toolName: 'exec', toolCall: command, since: NOW }) }));
    const closed = within(runs()[1]);
    expect(closed.getByText(command)).toHaveClass('truncate');
    expect(closed.getByText(command).nextElementSibling).toHaveClass('desk-run-dots');
    fireEvent.click(closed.getByRole('button', { name: /Notes/ }));
    expect(closed.getByText(command)).not.toHaveClass('truncate');
    expect(closed.getByText(command).nextElementSibling).toHaveClass('desk-run-dots');
  });

  it('stops signaling activity on a retry, a terminal frame with stale tool data, or a quiet run', () => {
    const work = board([group('forge', 'Forge', [slot('Audit', 20)])]);
    const tool = { status: 'THINKING' as const, since: NOW, toolName: 'exec', toolDescription: 'running command' };
    const { rerender } = render(view({ board: work, statusOf: () => tool }));
    expect(document.querySelector('.desk-run-dots')).toBeInTheDocument();
    rerender(view({ board: work, statusOf: () => ({ ...tool, retry: { message: 'Waiting to retry' } }) }));
    expect(document.querySelector('.desk-run-dots')).toBeNull();
    for (const status of ['IDLE', 'DONE', 'ERROR'] as const) {
      rerender(view({ board: work, statusOf: () => ({ ...tool, status }) }));
      expect(document.querySelector('.desk-run-dots')).toBeNull();
    }
    const quiet = board([group('forge', 'Forge', [slot('Audit', 20, { state: 'quiet' })])]);
    rerender(view({ board: quiet, statusOf: () => tool }));
    expect(document.querySelector('.desk-run-dots')).toBeNull();
  });

  it('shows one connection note, preserves summaries and resumes live activity on reconnect', () => {
    const one = board([group('forge', 'Forge', [slot('Audit', 20, { gist: 'running command' })])]);
    const status = () => ({ status: 'THINKING' as const, toolName: 'exec', toolCall: 'npm test', since: NOW });
    const { rerender } = render(view({ board: one, statusOf: status }));
    expect(screen.getByTestId('run-doing')).toHaveTextContent('npm test');
    rerender(view({ board: one }));
    expect(screen.getByTestId('run-doing')).toHaveTextContent('running command');
    expect(document.querySelector('.desk-run-dots')).toBeNull();
    const two = board([group('forge', 'Forge', [slot('Audit', 20, { gist: 'Checking the release.' }), slot('Notes', 5)])]);
    rerender(view({ board: two, statusOf: status }, testEnv({ actions: { kanbanEnabled: true, onDone: vi.fn(), connected: false } })));
    expect(screen.getByRole('status')).toHaveTextContent('Not connected. Showing last known work.');
    expect(screen.getByTestId('run-doing')).toHaveTextContent('Checking the release.');
    expect(screen.queryByText('npm test')).toBeNull();
    expect(document.querySelector('.desk-run-dots')).toBeNull();
    expect(document.querySelector('.desk-run-clock')).toBeNull();
    rerender(view({ board: two, statusOf: status }));
    expect(screen.queryByText(/Not connected/)).toBeNull();
    expect(screen.getAllByText('npm test')).toHaveLength(2);
    expect(document.querySelectorAll('.desk-run-dots')).toHaveLength(2);
  });

  it('steers its agent, shows its chat, and opens where it lives', () => {
    const env = testEnv();
    const onSteer = vi.fn();
    render(view({ board: board([group('forge', 'Forge', [slot('Audit', 20, { kind: 'task', open: { type: 'task', id: 't1' } })])]), onSteer }, env));
    fireEvent.click(screen.getByRole('button', { name: 'Steer' }));
    expect(onSteer).toHaveBeenCalledWith('forge');
    fireEvent.click(screen.getByRole('button', { name: 'Show the chat' }));
    expect(env.showChat).toHaveBeenCalledWith('agent:forge:subagent:Audit');
    fireEvent.click(screen.getByRole('button', { name: 'Open task' }));
    expect(env.onOpen).toHaveBeenCalledWith({ type: 'task', id: 't1' });
  });

  it('names who is at rest, and says so when nobody works', () => {
    const { rerender } = render(view({ board: board([], IDLE) }));
    expect(screen.getByText('Nothing is running.')).toBeInTheDocument();
    expect(screen.getByTestId('slot-idle-roster')).toHaveTextContent('Idle: Scout');
    // Nobody knows yet who runs, so nothing is said about it
    rerender(view({ board: board([]), unknown: true }));
    expect(screen.queryByText('Nothing is running.')).toBeNull();
  });
});

describe('a run that ends under the pointer', () => {
  const two = board([group('forge', 'Forge', [slot('Audit', 20), slot('Notes', 5)])]);
  const left = board([group('forge', 'Forge', [slot('Notes', 5)])]);

  it('drops ended runs even on idle hover and keeps focus on the surviving row', () => {
    const { rerender } = render(view({ board: two, held: true }));
    const kept = within(runs()[1]).getByRole('button', { name: /Notes/ });
    kept.focus();
    rerender(view({ board: left, held: true }));
    expect(screen.queryByText('Ended.')).toBeNull();
    expect(kept).toHaveFocus();
    expect(openRuns()).toEqual([]);
    rerender(view({ board: left }));
    expect(openRuns()).toEqual(['Notes']);
  });

  it.each(['pointerup', 'pointercancel', 'blur'])('retains the agent, not an opaque chat id, only until %s', (event) => {
    const initial = board([group('forge', 'Forge', [slot('paperclip:issue:123', 20, { kind: 'chat' }), slot('Notes', 5)])]);
    const { rerender } = render(view({ board: initial, held: true }));
    fireEvent.pointerDown(within(runs()[1]).getByRole('button', { name: /Notes/ }));
    rerender(view({ board: left, held: true }));
    expect(screen.getByText('Ended.')).toHaveTextContent('Forge Ended.');
    expect(screen.queryByText(/paperclip:issue/)).toBeNull();
    fireEvent(window, new Event(event));
    expect(screen.queryByText('Ended.')).toBeNull();
    expect(titles()).toEqual(['Notes']);
  });

  it('is forgotten when the list starts over, so that the first run is open', () => {
    const { rerender } = render(view({ board: two, held: true }));
    rerender(view({ board: left, held: true, fresh: 1 }));
    expect(openRuns()).toEqual(['Notes']);
  });
});

describe('a run that is stopped', () => {
  it('reserves height during a press, not during the undo window or idle hover', async () => {
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function height(this: HTMLElement) {
      return { height: this.querySelector('[data-open]') ? 320 : 69 } as DOMRect;
    });
    const stopItem: AttentionItem = {
      key: 'tasks:t1:running', source: 'tasks', sourceId: 't1', kind: 'task-running', section: 'progress', title: 'Audit', ownerId: 'forge', updatedAt: NOW,
      priority: 'normal', freshness: 'live', open: null, detail: {},
    };
    const deferred = createDeferredActions({ send: async () => {} });
    const runsNow = board([group('forge', 'Forge', [slot('Audit', 20, { stopItem }), slot('Notes', 5)])]);
    const env = testEnv({ actions: { kanbanEnabled: true, onDone: vi.fn(), connected: true, deferred } });
    const { rerender } = render(view({ board: runsNow, held: true }, env));
    const place = () => screen.getByText(/Audit/).closest<HTMLElement>('[data-held-key]')!;

    fireEvent.pointerDown(within(runs()[1]).getByRole('button', { name: /Notes/ }));
    act(() => { deferred.commit(stopItem, 'stop'); });
    expect(place()).toHaveTextContent('Stopped. Forge ends its run of Audit.');
    expect(place().style.minHeight).toBe('320px');
    fireEvent.pointerUp(window);
    expect(place().style.minHeight).toBe('');
    expect(screen.getByRole('button', { name: /Undo/ })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    rerender(view({ board: board([group('forge', 'Forge', [slot('Notes', 5)])]), held: true }, env));
    expect(screen.queryByText('Stopped.')).toBeNull();
    expect(titles()).toEqual(['Notes']);
    bounds.mockRestore();
  });
});

describe('the bar above a chat', () => {
  it('has who runs for how long, and brings the runs back', () => {
    const onClose = vi.fn();
    render(<InDesk><WorkingBar board={board([group('forge', 'Forge', [slot('Audit', 5)]), group('scout', 'Scout', [slot('Notes', 1, { agentId: 'scout' })])])} onClose={onClose} /></InDesk>);
    const bar = screen.getByRole('button', { name: /Working/ });
    expect(bar).toHaveTextContent(/Forge\s*5:00/);
    expect(bar).toHaveTextContent(/Scout\s*1:00/);
    fireEvent.click(bar);
    expect(onClose).toHaveBeenCalled();
  });
});
