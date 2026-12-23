import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { resetSidePanelState, useSidePanelState } from '@/features/workspace/sidePanelState';
import { SessionList } from './SessionList';

const root = 'agent:main:main';
const worker = 'agent:main:subagent:report';
const running = 'agent:atlas:main';
const failed = 'agent:kai:cron:nightly:run:1';
const props = {
  sessions: [
    { sessionKey: root, label: 'Studio' },
    { sessionKey: worker, label: 'Report', parentSessionKey: root },
    { sessionKey: running, label: 'Atlas' },
    { sessionKey: 'agent:kai:main', label: 'Kai' },
    { sessionKey: 'agent:kai:cron:nightly', label: 'Nightly' },
    { sessionKey: failed, label: 'Run of today', status: 'failed' },
  ],
  currentSession: running,
  busyState: { [running]: true },
  unreadSessions: { [worker]: true },
  onSelect: vi.fn(), onMarkRead: vi.fn(), nextUnread: worker,
};

/** Presses a count in the top bar. */
function press(kind: 'failed' | 'working') {
  const { result } = renderHook(() => useSidePanelState());
  act(() => result.current.showOnly(kind));
}
const rows = () => Array.from(document.querySelectorAll('[data-row] .row-title')).map((row) => row.textContent);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  act(resetSidePanelState);
});

it('shows only what a count in the top bar asks for, under its agent and through every fold', () => {
  render(<SessionList {...props} />);
  expect(screen.queryByText('Run of today')).toBeNull();
  press('failed');
  expect(rows()).toEqual(['Kai', 'Nightly', 'Run of today']);
  expect(screen.getByRole('status')).toHaveTextContent(/^Only what failed ?Show all$/);
  press('working');
  expect(rows()).toEqual(['Atlas']);
  // The same count again
  press('working');
  expect(rows()).toEqual(['Studio', 'Report', 'Atlas', 'Kai', 'Nightly']);
});

it('leads back to the whole list when nothing is left to show', () => {
  render(<SessionList {...props} sessions={props.sessions.slice(0, 2)} busyState={{}} />);
  press('failed');
  expect(rows()).toEqual([]);
  expect(screen.getByRole('status')).toHaveTextContent('Nothing failed');
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  expect(rows()).toEqual(['Studio', 'Report']);
});

it('marks a reply as read without opening it, and goes to the next one', () => {
  render(<SessionList {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
  expect(props.onMarkRead).toHaveBeenCalledWith(worker);
  expect(props.onSelect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Next unread reply' }));
  expect(props.onSelect).toHaveBeenCalledWith(worker);
});
