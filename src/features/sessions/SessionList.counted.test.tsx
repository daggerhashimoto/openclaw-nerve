/** A count of the top bar and the list it opens are about the same things. */
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publishBackgroundFleet, resetBoardFleet, type FleetThings } from '@/features/attention/boardFleet';
import { resetSidePanelState, useSidePanelState } from '@/features/workspace/sidePanelState';
import { SessionList } from './SessionList';

const cronKey = 'agent:kai:cron:nightly';
const props = {
  sessions: [
    { sessionKey: 'agent:atlas:main', identityName: 'Atlas' },
    { sessionKey: 'agent:kai:main', identityName: 'Kai' },
    { sessionKey: cronKey, label: 'Nightly', status: 'failed', endedAt: new Date(2026, 10, 23, 10, 15).getTime() },
  ],
  currentSession: 'agent:atlas:main', busyState: {}, onSelect: vi.fn(), onOpenCron: vi.fn(), onOpenTask: vi.fn(),
};
const nightly = { key: 'crons:nightly', title: 'Nightly', agentId: 'kai', cronId: 'nightly', open: { type: 'cron', id: 'nightly' } } as const;
const retry = { key: 'tasks:t1', title: 'Retry the import', agentId: 'atlas', open: { type: 'task', id: 't1' } } as const;

const rows = () => Array.from(document.querySelectorAll('[data-row] .row-title')).map((row) => row.textContent);
function count(things: FleetThings) {
  act(() => publishBackgroundFleet({ total: 2, waiting: 0, failed: things.failed.length, running: things.working.length }, things));
}
function press(kind: 'failed' | 'working') {
  const { result } = renderHook(() => useSidePanelState());
  act(() => result.current.showOnly(kind));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  act(resetSidePanelState);
});
afterEach(() => act(resetBoardFleet));

it('shows a failed cron although crons are hidden', () => {
  localStorage.setItem('nerve:agentsHidden', JSON.stringify({ subagents: false, channels: [], crons: true, cronKeys: [] }));
  render(<SessionList {...props} />);
  count({ failed: [nightly], working: [] });
  press('failed');
  expect(rows()).toEqual(['Kai', 'Nightly']);
});

it('opens a failure without a chat where it is, and says as many as the count', () => {
  render(<SessionList {...props} sessions={props.sessions.slice(0, 2)} />);
  count({ failed: [nightly, retry], working: [] });
  press('failed');
  expect(rows()).toEqual(['Atlas', 'Retry the import', 'Kai', 'Nightly']);
  // Without a level the row has no padding and runs into the edge
  for (const row of document.querySelectorAll<HTMLElement>('.agents-row')) expect(row.style.getPropertyValue('--row-level')).toBe('0');
  fireEvent.click(screen.getByRole('button', { name: /^Nightly/ }));
  expect(props.onOpenCron).toHaveBeenCalledWith('nightly');
  fireEvent.click(screen.getByRole('button', { name: /^Retry the import/ }));
  expect(props.onOpenTask).toHaveBeenCalledWith('t1');
});

it('leaves out a failure that the count leaves out, such as one marked as seen on the Desk', () => {
  render(<SessionList {...props} />);
  count({ failed: [], working: [{ ...retry, key: 'tasks:t1:task-running' }] });
  press('failed');
  expect(rows()).toEqual([]);
  expect(screen.getByRole('status')).toHaveTextContent('Nothing failed');
  press('working');
  expect(rows()).toEqual(['Atlas', 'Retry the import']);
});
