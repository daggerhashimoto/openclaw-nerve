import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SessionList } from './SessionList';

const root = 'agent:main:main';
const worker = 'agent:main:subagent:report';
const running = 'agent:atlas:main';
const failed = 'agent:kai:main';
const waiting = 'agent:mira:main';
const props = {
  sessions: [
    { sessionKey: root, label: 'Studio' },
    { sessionKey: worker, label: 'Report', parentSessionKey: root },
    { sessionKey: running, label: 'Atlas' },
    { sessionKey: failed, label: 'Kai', status: 'failed' },
    { sessionKey: waiting, label: 'Mira' },
  ],
  currentSession: running,
  busyState: { [running]: true },
  unreadSessions: { [worker]: true },
  replyMarkers: new Map([[worker, { preview: 'Report is ready', received: 123 }]]),
  awaitingSessions: { [waiting]: true },
  onSelect: vi.fn(), onRefresh: vi.fn(), onMarkRead: vi.fn(), nextUnread: worker,
};

it('finds an unread descendant under a folded parent and preserves the original tree', () => {
  render(<SessionList {...props} night />);
  const button = (name: string) => screen.getByRole('button', { name });
  fireEvent.click(button('Collapse'));
  expect(screen.queryByText('Report is ready')).toBeNull();
  fireEvent.click(button('Unread sessions, 1'));
  expect(screen.getByText('Report is ready')).toBeVisible();
  expect(button('Collapse')).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(button('Mark as read'));
  expect(props.onMarkRead).toHaveBeenCalledWith(worker);
  expect(props.onSelect).not.toHaveBeenCalled();
  fireEvent.click(button('Next unread reply'));
  expect(props.onSelect).toHaveBeenCalledWith(worker);
  fireEvent.click(button('Running sessions, 1'));
  expect(document.querySelector('.night-preview')).toHaveTextContent('Running');
  fireEvent.click(button('Waiting sessions, 1'));
  expect(screen.getByText('Waiting for your answer')).toBeVisible();
  fireEvent.click(button('Failed sessions, 1'));
  expect(screen.getByText('error')).toBeVisible();
  fireEvent.click(button('All sessions, 5'));
  expect(button('Expand')).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByText('Report is ready')).toBeNull();
});

it('starts large groups folded with activity counts and opens the selected child', () => {
  const sessions = [...props.sessions, ...Array.from({ length: 6 }, (_, i) => ({
    sessionKey: 'agent:main:subagent:' + i, label: 'Job ' + i, parentSessionKey: root,
  }))];
  const view = render(<SessionList {...props} sessions={sessions} night />);
  expect(screen.getByText('1 unread')).toBeVisible();
  expect(screen.queryByText('Job 2')).toBeNull();
  view.rerender(<SessionList {...props} sessions={sessions} currentSession={worker} night />);
  expect(screen.getByText('Job 2')).toBeVisible();
  expect(screen.getByText('Report is ready')).toBeVisible();
});

it('leaves the standard rows and controls intact in other themes', () => {
  render(<SessionList {...props} />);
  expect(screen.queryByLabelText('Filter sessions')).toBeNull();
  expect(screen.queryByText('Report is ready')).toBeNull();
  expect(screen.queryByLabelText('Next unread reply')).toBeNull();
});
