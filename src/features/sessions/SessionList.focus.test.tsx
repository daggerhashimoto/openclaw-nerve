/** What closes or goes away gives the keyboard its place back in the list. */
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { resetSidePanelState, useSidePanelState } from '@/features/workspace/sidePanelState';
import { SessionList } from './SessionList';

const sessions = [
  { sessionKey: 'agent:atlas:main', identityName: 'Atlas' },
  { sessionKey: 'agent:atlas:subagent:a', label: 'First', parentSessionKey: 'agent:atlas:main' },
  { sessionKey: 'agent:atlas:subagent:b', label: 'Second', parentSessionKey: 'agent:atlas:main' },
];
const props = { sessions, currentSession: 'agent:atlas:main', busyState: {}, onSelect: vi.fn() };
const row = (key: string) => document.querySelector<HTMLElement>(`[data-row="${key}"]`)!;
const actions = (key: string) => within(row(key).closest<HTMLElement>('.agents-row')!);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  act(resetSidePanelState);
});

it.each(['Enter', 'Escape'])('goes back to the row when a rename ends with %s', async (key) => {
  render(<SessionList {...props} onRename={vi.fn().mockResolvedValue(undefined)} />);
  fireEvent.click(actions('agent:atlas:subagent:a').getByRole('button', { name: 'Rename' }));
  const field = await screen.findByRole('textbox', { name: 'New name for First' });
  await waitFor(() => expect(field).toHaveFocus());
  fireEvent.change(field, { target: { value: 'Other' } });
  fireEvent.keyDown(field, { key });
  await waitFor(() => expect(row('agent:atlas:subagent:a')).toHaveFocus());
});

it('stays on the pin when it turns into its opposite', () => {
  render(<SessionList {...props} />);
  const pin = actions('agent:atlas:subagent:a').getByRole('button', { name: 'Pin' });
  pin.focus();
  fireEvent.click(pin);
  expect(actions('agent:atlas:subagent:a').getByRole('button', { name: 'Unpin' })).toHaveFocus();
});

it('goes to the row when its reply is marked as read', () => {
  render(<SessionList {...props} unreadSessions={{ 'agent:atlas:subagent:a': true }} onMarkRead={vi.fn()} />);
  const read = actions('agent:atlas:subagent:a').getByRole('button', { name: 'Mark as read' });
  read.focus();
  fireEvent.click(read);
  expect(row('agent:atlas:subagent:a')).toHaveFocus();
});

it('goes to the open chat after Show all', () => {
  render(<SessionList {...props} />);
  const { result } = renderHook(() => useSidePanelState());
  act(() => result.current.showOnly('failed'));
  const all = screen.getByRole('button', { name: 'Show all' });
  all.focus();
  fireEvent.click(all);
  expect(row('agent:atlas:main')).toHaveFocus();
});

it('goes to the row below when a chat is deleted, and back to its own row when it is not', async () => {
  const onDelete = vi.fn().mockResolvedValue(undefined);
  const { rerender } = render(<SessionList {...props} onDelete={onDelete} />);
  const remove = actions('agent:atlas:subagent:a').getByRole('button', { name: 'Delete' });
  remove.focus();
  fireEvent.click(remove);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(row('agent:atlas:subagent:a')).toHaveFocus());

  fireEvent.click(remove);
  onDelete.mockImplementation(async () => {
    rerender(<SessionList {...props} sessions={sessions.filter(({ sessionKey }) => sessionKey !== 'agent:atlas:subagent:a')} onDelete={onDelete} />);
  });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(row('agent:atlas:subagent:b')).toHaveFocus());
});
