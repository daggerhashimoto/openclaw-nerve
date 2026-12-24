import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeleteSessionsOpts, DeleteSessionsResult } from '@/contexts/SessionContext';
import type { Session } from '@/types';
import { resetHiddenRowsCache } from './hiddenRows';
import { SessionList } from './SessionList';

const DAY = 24 * 3_600_000;
const chat = (sessionKey: string, label: string, daysAgo: number): Session => ({ sessionKey, label, updatedAt: Date.now() - daysAgo * DAY });
const SESSIONS = [
  chat('agent:ada:main', 'Ada', 0), chat('agent:ada:subagent:1', 'Read the logs', 3), chat('agent:ada:subagent:2', 'Count the lines', 9), chat('agent:ada:subagent:3', 'Just now', 0),
  chat('agent:bo:main', 'Bo', 0), chat('agent:bo:subagent:4', 'Paint the wall', 2),
  chat('agent:cy:main', 'Cy', 0),
];
const remove = vi.fn<(keys: readonly string[], opts: DeleteSessionsOpts) => Promise<DeleteSessionsResult>>();
const show = () => render(<SessionList sessions={SESSIONS} currentSession="agent:ada:main" busyState={{}} onSelect={() => {}} onDelete={async () => {}} onDeleteMany={remove} />);
const window_ = () => screen.getByRole('dialog', { name: 'Delete old subagents' });
const listed = () => within(within(window_()).getByRole('list', { name: 'Will be deleted' })).getAllByRole('listitem').map((item) => item.firstChild?.textContent);

beforeEach(() => {
  localStorage.clear();
  resetHiddenRowsCache();
  remove.mockReset().mockResolvedValue({ deleted: 2, failed: [], isCut: false });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('deleting old subagents together', () => {
  it('opens for an agent that has some, says which will go, and deletes them', async () => {
    show();
    // Only agents with something to delete offer it
    expect(screen.getAllByRole('button', { name: 'Delete old subagents' })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete old subagents' })[0]);
    expect(listed().sort()).toEqual(['Count the lines', 'Read the logs']);
    fireEvent.click(within(window_()).getByRole('radio', { name: 'A week' }));
    expect(listed()).toEqual(['Count the lines']);
    fireEvent.click(within(window_()).getByRole('radio', { name: 'A day' }));
    fireEvent.click(within(window_()).getByRole('button', { name: 'Delete 2 chats' }));
    expect(remove.mock.calls[0][0].toSorted()).toEqual(['agent:ada:subagent:1', 'agent:ada:subagent:2']);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('opens from the window that hides rows, for every agent, and gives the focus back to its button', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Hide crons and subagents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete old ones' }));
    expect(listed().sort()).toEqual(['Count the lines', 'Paint the wall', 'Read the logs']);
    fireEvent.click(within(window_()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hide crons and subagents' })).toHaveFocus());
  });

  it('counts while it works, can be stopped, and says what stayed and why', async () => {
    let finish: (result: DeleteSessionsResult) => void = () => {};
    remove.mockImplementation((_keys, { onProgress }) => new Promise((resolve) => { onProgress?.(1); finish = resolve; }));
    show();
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete old subagents' })[0]);
    fireEvent.click(within(window_()).getByRole('button', { name: 'Delete 2 chats' }));
    expect(await within(window_()).findByText('Deleting 2 of 2')).toBeInTheDocument();
    // It cannot be put away while it works
    fireEvent.keyDown(window_(), { key: 'Escape' });
    fireEvent.click(within(window_()).getByRole('button', { name: 'Stop' }));
    expect(remove.mock.calls[0][1].signal?.aborted).toBe(true);
    finish({ deleted: 1, failed: [{ key: 'agent:ada:subagent:1', reason: 'It was used again.' }], isCut: false });
    expect(await within(window_()).findByRole('alert')).toHaveTextContent('1 chat deleted. Then it was stopped. 1 chat stayed:Read the logs: It was used again.');
  });
});
